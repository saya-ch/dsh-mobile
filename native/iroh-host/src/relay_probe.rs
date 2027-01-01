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

#[path = "relay_diagnostics.rs"]
mod diagnostics;

pub use diagnostics::{watch_diagnostics, RelayDiagnostic};

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use dsh_mobile_iroh_core::relay_health::{
    home_relay_state, relay_host, relay_unreachable_message, HomeRelayState, RelayFailure,
    RelayHealth, RelayObservation, RelayTransition, RelayUnreachable,
};
use iroh::endpoint::RelayStatus;
use iroh::{Endpoint, RelayUrl, Watcher};

use crate::{emit, PluginOut};

/// The deadline for one reachability probe.
pub const PROBE_DEADLINE: Duration = Duration::from_secs(3);
/// The port a relay serves its transport on, unless its URL names another.
const DEFAULT_RELAY_PORT: u16 = 443;

/// The outcome of one reachability probe.
pub type ProbeOutcome = Pin<Box<dyn Future<Output = RelayObservation> + Send>>;

/// Probes one relay host. Injectable so the tests never touch the network.
pub type RelayProbe = Arc<dyn Fn(String, u16) -> ProbeOutcome + Send + Sync>;

/// Reject addresses that cannot identify an external relay server.
/// Loopback, unspecified, and the IPv4 Fake-IP benchmark range (198.18.0.0/15)
/// never prove a real relay is reachable.
fn is_unusable_relay_ip(ip: std::net::IpAddr) -> bool {
    let ip = ip.to_canonical();
    ip.is_loopback()
        || ip.is_unspecified()
        || matches!(ip, std::net::IpAddr::V4(v4) if v4.octets()[0] == 198 && matches!(v4.octets()[1], 18 | 19))
}

/// Connect sequentially to candidate addresses within one shared deadline.
/// Returns on the first success, `Timeout` if the shared deadline expires, or
/// the classified error from the last failed attempt.
async fn connect_first_reachable(
    addrs: &[std::net::SocketAddr],
    deadline: tokio::time::Instant,
) -> RelayObservation {
    let mut last_error = None;
    for &addr in addrs {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            return RelayObservation::ProbeFailed(RelayFailure::Timeout);
        }
        match tokio::time::timeout(remaining, tokio::net::TcpStream::connect(addr)).await {
            Err(_) => return RelayObservation::ProbeFailed(RelayFailure::Timeout),
            Ok(Ok(_stream)) => return RelayObservation::ProbeReachable,
            Ok(Err(error)) => last_error = Some(error),
        }
    }
    match last_error {
        Some(error) => RelayObservation::ProbeFailed(classify_probe_error(&error)),
        None => RelayObservation::ProbeFailed(RelayFailure::Dns),
    }
}

/// The default probe: one TCP connection to the relay's transport port.
///
/// The relay transport runs over QUIC on TCP/TLS, so a reachable port means
/// the relay can serve the channel. The UDP port is only used for address
/// discovery and says nothing about the relay being reachable.
pub fn tcp_probe() -> RelayProbe {
    Arc::new(|host: String, port: u16| {
        Box::pin(async move {
            let deadline = tokio::time::Instant::now() + PROBE_DEADLINE;
            let lookup_host = host.trim_start_matches('[').trim_end_matches(']');
            let resolved = match tokio::time::timeout_at(
                deadline,
                tokio::net::lookup_host((lookup_host, port)),
            )
            .await
            {
                Err(_) => return RelayObservation::ProbeFailed(RelayFailure::Timeout),
                Ok(Ok(addrs)) => addrs,
                Ok(Err(error)) => {
                    return RelayObservation::ProbeFailed(classify_lookup_error(&error))
                }
            };
            let usable: Vec<std::net::SocketAddr> = resolved
                .into_iter()
                .filter(|addr| !is_unusable_relay_ip(addr.ip()))
                .collect();
            if usable.is_empty() {
                return RelayObservation::ProbeFailed(RelayFailure::Dns);
            }
            connect_first_reachable(&usable, deadline).await
        })
    })
}

/// Map a failed DNS lookup onto a probe failure reason.
///
/// Timeouts remain `Timeout`; other resolver errors default to `Dns`.
fn classify_lookup_error(error: &std::io::Error) -> RelayFailure {
    match classify_probe_error(error) {
        RelayFailure::Timeout => RelayFailure::Timeout,
        _ => RelayFailure::Dns,
    }
}

/// Map a failed connection onto the reason the operator can act on.
fn classify_probe_error(error: &std::io::Error) -> RelayFailure {
    match error.kind() {
        std::io::ErrorKind::TimedOut => RelayFailure::Timeout,
        std::io::ErrorKind::ConnectionRefused => RelayFailure::Refused,
        _ => {
            if matches!(error.raw_os_error(), Some(11001 | 11002 | 11004)) {
                return RelayFailure::Dns;
            }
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
/// The probes run concurrently, so one round waits for the slowest relay
/// instead of for the sum of their deadlines.
pub async fn observe_relays(
    configured: &[String],
    home: &[(RelayUrl, HomeRelayState)],
    probe: &RelayProbe,
) -> Vec<RelayObservation> {
    let mut observations: Vec<Option<RelayObservation>> = vec![None; configured.len()];
    let mut probes = tokio::task::JoinSet::new();
    for (index, url) in configured.iter().enumerate() {
        let parsed = url.parse::<RelayUrl>().ok();
        let state = parsed.as_ref().and_then(|parsed| {
            home.iter()
                .find(|(candidate, _)| candidate == parsed)
                .map(|(_, state)| *state)
        });
        match state {
            Some(state) => observations[index] = Some(state.observation()),
            None => {
                let port = parsed
                    .as_ref()
                    .and_then(|parsed| parsed.port_or_known_default())
                    .unwrap_or(DEFAULT_RELAY_PORT);
                // The probe starts here and runs in its own task, so a round
                // takes the slowest deadline rather than the sum of them.
                let outcome = probe(relay_host(url), port);
                probes.spawn(async move { (index, outcome.await) });
            }
        }
    }
    while let Some(joined) = probes.join_next().await {
        let (index, observation) = joined.expect("a relay probe does not panic");
        observations[index] = Some(observation);
    }
    observations
        .into_iter()
        .map(|observation| observation.expect("every configured relay is observed"))
        .collect()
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

/// The event the host emits when the reported relay outage ends.
///
/// It carries no payload: the panel only needs to know that the configured
/// relays answer again, and no host name or credential belongs in it.
pub fn relay_recovered_event() -> PluginOut {
    PluginOut::RelayRecovered
}

/// The event a health transition produces, if any.
///
/// The recovery event is opt-in: a plugin that predates it rejects an unknown
/// event type while it waits for the pairing code, so the host only sends it
/// when the plugin asked for it with `--relay-recovery`.
pub fn relay_transition_event(
    transition: RelayTransition,
    recovery_enabled: bool,
) -> Option<PluginOut> {
    match transition {
        RelayTransition::Unreachable(report) => Some(relay_unreachable_event(&report)),
        RelayTransition::Recovered if recovery_enabled => Some(relay_recovered_event()),
        _ => None,
    }
}

/// Watch the configured relays and report a sustained outage.
///
/// The task ends with the endpoint: it never keeps the host alive and never
/// delays the startup. `recovery_enabled` is the plugin's opt-in for the
/// recovery event; the unreachable hint is reported either way.
pub async fn watch_relays(
    endpoint: Endpoint,
    configured: Vec<String>,
    probe: RelayProbe,
    recovery_enabled: bool,
) {
    let mut status = endpoint.home_relay_status();
    let mut health = RelayHealth::new();
    let started = tokio::time::Instant::now();
    loop {
        let round_start = tokio::time::Instant::now();
        let home = home_relay_states(&status.get());
        let mut connected = home
            .iter()
            .any(|(_, state)| matches!(state, HomeRelayState::Connected));
        // A closed endpoint cancels the probe that is still in flight: a
        // channel that is gone must not report one more relay outage.
        let observations = tokio::select! {
            _ = endpoint.closed() => return,
            observations = observe_relays(&configured, &home, &probe) => observations,
        };
        if let Some(event) = relay_transition_event(
            health.observe_transition(started.elapsed(), &configured, &observations),
            recovery_enabled,
        ) {
            emit(&event);
        }
        let next = tokio::time::sleep(health.next_probe_interval());
        tokio::pin!(next);
        loop {
            tokio::select! {
                _ = endpoint.closed() => return,
                _ = &mut next => break,
                updated = status.updated() => {
                    let Ok(states) = updated else { return };
                    let current = states.iter().any(RelayStatus::is_connected);
                    if connected && !current {
                        let earliest = round_start + Duration::from_secs(5);
                        if earliest < next.deadline() {
                            next.as_mut().reset(earliest);
                        }
                    }
                    connected = current;
                }
            }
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

    #[tokio::test]
    async fn the_probes_of_one_round_run_concurrently() {
        // The probe only completes once every relay of the round is being
        // probed: a round that awaited its probes one after another would
        // never get past the first one.
        let barrier = Arc::new(tokio::sync::Barrier::new(3));
        let probe: RelayProbe = {
            let barrier = barrier.clone();
            Arc::new(move |host: String, _port: u16| {
                let barrier = barrier.clone();
                Box::pin(async move {
                    barrier.wait().await;
                    match host.as_str() {
                        "relay.two.example" => RelayObservation::ProbeFailed(RelayFailure::Timeout),
                        _ => RelayObservation::ProbeReachable,
                    }
                })
            })
        };
        let observations = tokio::time::timeout(
            Duration::from_secs(10),
            observe_relays(
                &[
                    url("relay.one.example"),
                    url("relay.two.example"),
                    url("relay.three.example"),
                ],
                &[],
                &probe,
            ),
        )
        .await
        .expect("the probes of one round run concurrently");
        // The observations keep the order of the configured relays.
        assert_eq!(
            observations,
            vec![
                RelayObservation::ProbeReachable,
                RelayObservation::ProbeFailed(RelayFailure::Timeout),
                RelayObservation::ProbeReachable,
            ]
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

    #[test]
    fn the_recovery_event_is_an_empty_relay_recovered_event() {
        let value = serde_json::to_value(relay_recovered_event()).unwrap();
        assert_eq!(
            value.get("type").and_then(|v| v.as_str()),
            Some("relay-recovered")
        );
        // No host name, credential or other payload travels with the recovery:
        // the event is only its type (emit adds the protocol version).
        assert_eq!(value.as_object().unwrap().len(), 1);
    }

    #[test]
    fn the_recovery_event_is_only_sent_when_the_plugin_asked_for_it() {
        let report = dsh_mobile_iroh_core::relay_health::unreachable_relays(
            &[url("relay.one.example")],
            &[RelayObservation::ProbeFailed(RelayFailure::Timeout)],
        )
        .expect("the relay failed");
        // The unreachable hint is reported whether or not the plugin asked for
        // the recovery event: an old plugin keeps its existing behaviour.
        assert!(relay_transition_event(RelayTransition::Unreachable(report), false).is_some());
        // An old plugin would reject an unknown event type while it waits for
        // the pairing code, so the recovery event is opt-in.
        assert!(relay_transition_event(RelayTransition::Recovered, false).is_none());
        let recovered = relay_transition_event(RelayTransition::Recovered, true).unwrap();
        let value = serde_json::to_value(&recovered).unwrap();
        assert_eq!(
            value.get("type").and_then(|v| v.as_str()),
            Some("relay-recovered")
        );
        assert!(relay_transition_event(RelayTransition::Quiet, false).is_none());
        assert!(relay_transition_event(RelayTransition::Quiet, true).is_none());
    }

    #[test]
    fn unusable_relay_ips_reject_fake_ip_loopback_and_unspecified() {
        for unusable in [
            "198.18.0.1",
            "198.19.255.254",
            "127.0.0.1",
            "::1",
            "0.0.0.0",
            "::",
            "::ffff:198.18.0.1",
            "::ffff:198.19.255.254",
            "::ffff:127.0.0.1",
            "::ffff:0.0.0.0",
        ] {
            let ip: std::net::IpAddr = unusable.parse().unwrap();
            assert!(
                is_unusable_relay_ip(ip),
                "expected {unusable} to be unusable"
            );
        }
        for usable in [
            "1.1.1.1",
            "198.17.255.254",
            "198.20.0.1",
            "2001:4860:4860::8888",
            "::ffff:1.1.1.1",
        ] {
            let ip: std::net::IpAddr = usable.parse().unwrap();
            assert!(!is_unusable_relay_ip(ip), "expected {usable} to be usable");
        }
    }

    #[test]
    fn lookup_errors_preserve_timeout_and_default_to_dns() {
        let timeout = std::io::Error::new(std::io::ErrorKind::TimedOut, "timed out");
        assert_eq!(classify_lookup_error(&timeout), RelayFailure::Timeout);
        let refused = std::io::Error::new(std::io::ErrorKind::ConnectionRefused, "refused");
        assert_eq!(classify_lookup_error(&refused), RelayFailure::Dns);
        let other = std::io::Error::other("resolver failure");
        assert_eq!(classify_lookup_error(&other), RelayFailure::Dns);
    }

    #[tokio::test]
    async fn connect_first_reachable_falls_back_across_addresses() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let open_addr = listener.local_addr().unwrap();
        let closed_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let closed_addr = closed_listener.local_addr().unwrap();
        drop(closed_listener);

        let deadline = tokio::time::Instant::now() + PROBE_DEADLINE;
        assert_eq!(
            connect_first_reachable(&[closed_addr, open_addr], deadline).await,
            RelayObservation::ProbeReachable
        );

        let expired = tokio::time::Instant::now();
        assert_eq!(
            connect_first_reachable(&[open_addr], expired).await,
            RelayObservation::ProbeFailed(RelayFailure::Timeout)
        );
    }

    #[test]
    fn windows_dns_error_codes_classify_as_dns_failure() {
        for code in [11001, 11002, 11004] {
            let error = std::io::Error::from_raw_os_error(code);
            assert_eq!(
                classify_probe_error(&error),
                RelayFailure::Dns,
                "code {code}"
            );
        }
    }
}
