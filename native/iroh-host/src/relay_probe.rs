//! Background reachability probing for the configured relays.
//!
//! The configured relays share one candidate pool with the n0 relays, so a
//! single unreachable relay never fails the channel: the n0 relays may still
//! win the race. The host therefore reports a degradation hint, and only when
//! every configured relay stayed unreachable for a while.
//!
//! A relay iroh uses as its home relay is judged by iroh's own signals; every
//! other relay is probed actively, because iroh reports nothing about the
//! relays it did not select.

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use dsh_mobile_iroh_core::relay_health::{
    home_relay_state, relay_host, relay_unreachable_message, HomeRelayState, RelayFailure,
    RelayHealth, RelayObservation, RelayUnreachable,
};
use iroh::endpoint::RelayStatus;
use iroh::{Endpoint, RelayUrl, Watcher};

use crate::{emit, PluginOut};

/// The deadline for one reachability probe.
pub const PROBE_DEADLINE: Duration = Duration::from_secs(3);
/// How often the configured relays are observed.
pub const PROBE_INTERVAL: Duration = Duration::from_secs(5);
/// The port a relay serves its transport on, unless its URL names another.
const DEFAULT_RELAY_PORT: u16 = 443;

/// The outcome of one reachability probe.
pub type ProbeOutcome = Pin<Box<dyn Future<Output = RelayObservation> + Send>>;

/// Probes one relay host. Injectable so the tests never touch the network.
pub type RelayProbe = Arc<dyn Fn(String, u16) -> ProbeOutcome + Send + Sync>;

/// The default probe: one TCP connection to the relay's transport port.
///
/// The relay transport runs over QUIC on TCP/TLS, so a reachable port means
/// the relay can serve the channel. The UDP port is only used for address
/// discovery and says nothing about the relay being reachable.
pub fn tcp_probe() -> RelayProbe {
    Arc::new(|host: String, port: u16| {
        Box::pin(async move {
            match tokio::time::timeout(
                PROBE_DEADLINE,
                tokio::net::TcpStream::connect((host.as_str(), port)),
            )
            .await
            {
                Err(_) => RelayObservation::ProbeFailed(RelayFailure::Timeout),
                Ok(Ok(_stream)) => RelayObservation::ProbeReachable,
                Ok(Err(error)) => RelayObservation::ProbeFailed(classify_probe_error(&error)),
            }
        })
    })
}

/// Map a failed connection onto the reason the operator can act on.
fn classify_probe_error(error: &std::io::Error) -> RelayFailure {
    match error.kind() {
        std::io::ErrorKind::TimedOut => RelayFailure::Timeout,
        std::io::ErrorKind::ConnectionRefused => RelayFailure::Refused,
        _ => {
            // A name that does not resolve is a configuration problem, not a
            // relay that is merely busy.
            let message = error.to_string().to_lowercase();
            if message.contains("lookup")
                || message.contains("not known")
                || message.contains("no such host")
            {
                RelayFailure::Dns
            } else {
                RelayFailure::Transport
            }
        }
    }
}

/// The home relay states iroh reports, with the relay they belong to.
fn home_relay_states(statuses: &[RelayStatus]) -> Vec<(RelayUrl, HomeRelayState)> {
    statuses
        .iter()
        .map(|status| {
            let state = home_relay_state(
                status.is_connected(),
                status.auth_denied_reason().is_some(),
                status.last_error().is_some(),
            );
            (status.url().clone(), state)
        })
        .collect()
}

/// Observe every configured relay.
///
/// The relays are compared as parsed URLs: the same relay can be written with
/// or without its default port, and only the parsed form tells them apart.
pub async fn observe_relays(
    configured: &[String],
    home: &[(RelayUrl, HomeRelayState)],
    probe: &RelayProbe,
) -> Vec<RelayObservation> {
    let mut observations = Vec::with_capacity(configured.len());
    for url in configured {
        let parsed = url.parse::<RelayUrl>().ok();
        let state = parsed.as_ref().and_then(|parsed| {
            home.iter()
                .find(|(candidate, _)| candidate == parsed)
                .map(|(_, state)| *state)
        });
        let observation = match state {
            Some(state) => state.observation(),
            None => {
                let port = parsed
                    .as_ref()
                    .and_then(|parsed| parsed.port_or_known_default())
                    .unwrap_or(DEFAULT_RELAY_PORT);
                probe(relay_host(url), port).await
            }
        };
        observations.push(observation);
    }
    observations
}

/// The event the host emits for an unreachable relay set.
///
/// The failure is not fatal: the channel may still be served by the n0
/// relays, so the event only tells the panel that the configured relays are
/// out of reach.
pub fn relay_unreachable_event(report: &RelayUnreachable) -> PluginOut {
    PluginOut::Error {
        code: "relay_unreachable".to_string(),
        message: relay_unreachable_message(report),
        fatal: Some(false),
    }
}

/// Watch the configured relays and report a sustained outage.
///
/// The task ends with the endpoint: it never keeps the host alive and never
/// delays the startup.
pub async fn watch_relays(endpoint: Endpoint, configured: Vec<String>, probe: RelayProbe) {
    let mut status = endpoint.home_relay_status();
    let mut health = RelayHealth::new();
    let started = tokio::time::Instant::now();
    loop {
        let home = home_relay_states(&status.get());
        let observations = observe_relays(&configured, &home, &probe).await;
        if let Some(report) = health.observe(started.elapsed(), &configured, &observations) {
            emit(&relay_unreachable_event(&report));
        }
        tokio::select! {
            _ = endpoint.closed() => return,
            _ = tokio::time::sleep(PROBE_INTERVAL) => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn url(host: &str) -> String {
        format!("https://{host}/")
    }

    fn probe_with(outcome: RelayObservation) -> RelayProbe {
        Arc::new(move |_host: String, _port: u16| {
            let outcome = outcome;
            Box::pin(async move { outcome })
        })
    }

    /// Records every probe so a test can see which relays were contacted.
    type Probed = Arc<std::sync::Mutex<Vec<(String, u16)>>>;

    fn recording_probe(probed: &Probed, outcome: RelayObservation) -> RelayProbe {
        let probed = probed.clone();
        Arc::new(move |host: String, port: u16| {
            probed.lock().unwrap().push((host.clone(), port));
            let outcome = outcome;
            Box::pin(async move { outcome })
        })
    }

    #[tokio::test]
    async fn a_relay_iroh_tracks_is_judged_by_iroh_and_not_probed() {
        let probed: Probed = Arc::new(std::sync::Mutex::new(Vec::new()));
        let probe = recording_probe(&probed, RelayObservation::ProbeReachable);
        let home = vec![(
            "https://relay.one.example/".parse::<RelayUrl>().unwrap(),
            HomeRelayState::Connected,
        )];
        let observations = observe_relays(&[url("relay.one.example")], &home, &probe).await;
        assert_eq!(observations, vec![RelayObservation::HomeConnected]);
        assert!(
            probed.lock().unwrap().is_empty(),
            "the home relay is not probed"
        );
    }

    #[tokio::test]
    async fn a_relay_iroh_does_not_track_is_probed_on_its_transport_port() {
        let probed: Probed = Arc::new(std::sync::Mutex::new(Vec::new()));
        let probe = recording_probe(&probed, RelayObservation::ProbeReachable);
        let observations = observe_relays(&[url("relay.one.example")], &[], &probe).await;
        assert_eq!(observations, vec![RelayObservation::ProbeReachable]);
        assert_eq!(
            *probed.lock().unwrap(),
            vec![("relay.one.example".to_string(), DEFAULT_RELAY_PORT)]
        );
    }

    #[tokio::test]
    async fn a_configured_port_is_the_probed_port() {
        let probed: Probed = Arc::new(std::sync::Mutex::new(Vec::new()));
        let probe = recording_probe(&probed, RelayObservation::ProbeReachable);
        observe_relays(
            &["https://relay.one.example:8443/".to_string()],
            &[],
            &probe,
        )
        .await;
        assert_eq!(
            *probed.lock().unwrap(),
            vec![("relay.one.example".to_string(), 8443)]
        );
    }

    #[tokio::test]
    async fn the_same_relay_written_with_or_without_its_port_is_one_relay() {
        let probed: Probed = Arc::new(std::sync::Mutex::new(Vec::new()));
        let probe = recording_probe(&probed, RelayObservation::ProbeReachable);
        let home = vec![(
            "https://relay.one.example:443/"
                .parse::<RelayUrl>()
                .unwrap(),
            HomeRelayState::Connected,
        )];
        let observations = observe_relays(&[url("relay.one.example")], &home, &probe).await;
        assert_eq!(observations, vec![RelayObservation::HomeConnected]);
        assert!(
            probed.lock().unwrap().is_empty(),
            "the home relay is not probed"
        );
    }

    #[tokio::test]
    async fn a_failed_probe_is_reported_as_such() {
        let probe = probe_with(RelayObservation::ProbeFailed(RelayFailure::Refused));
        let observations = observe_relays(&[url("relay.one.example")], &[], &probe).await;
        assert_eq!(
            observations,
            vec![RelayObservation::ProbeFailed(RelayFailure::Refused)]
        );
    }

    #[test]
    fn the_event_is_a_non_fatal_relay_unreachable_error() {
        let report = dsh_mobile_iroh_core::relay_health::unreachable_relays(
            &[url("relay.one.example")],
            &[RelayObservation::ProbeFailed(RelayFailure::Timeout)],
        )
        .expect("the relay failed");
        let value = serde_json::to_value(relay_unreachable_event(&report)).unwrap();
        assert_eq!(value.get("type").and_then(|v| v.as_str()), Some("error"));
        assert_eq!(
            value.get("code").and_then(|v| v.as_str()),
            Some("relay_unreachable")
        );
        assert_eq!(value.get("fatal").and_then(|v| v.as_bool()), Some(false));
        let message = value.get("message").and_then(|v| v.as_str()).unwrap();
        assert_eq!(message, "relay.one.example: timed out");
        assert!(!message.contains("https://"));
    }

    #[test]
    fn an_error_without_a_fatal_flag_stays_fatal() {
        let value = serde_json::to_value(PluginOut::Error {
            code: "relay_invalid".to_string(),
            message: "invalid relay".to_string(),
            fatal: None,
        })
        .unwrap();
        assert!(value.get("fatal").is_none());
    }
}
