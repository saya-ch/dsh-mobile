//! Pure relay reachability decisions for the host-side degradation signal.
//!
//! The configured relays share one candidate pool with the n0 relays, so a
//! single unreachable relay never fails the channel: the n0 relays may still
//! win the race. The host therefore reports a degradation hint, and only when
//! *every* configured relay stayed unreachable for a while.
//!
//! Nothing here touches the network or a clock: the caller feeds observations
//! and the elapsed time, so the decisions are unit-testable without a relay.

use std::time::Duration;

/// How long every configured relay has to stay unreachable before the host
/// reports it. Mobile networks hand over often, so the signal waits for a
/// sustained failure instead of flapping on the first lost packet.
pub const RELAY_UNREACHABLE_DWELL: Duration = Duration::from_secs(10);
/// How often the configured relays are observed while an outage is forming or reported.
pub const RELAY_ACTIVE_PROBE_INTERVAL: Duration = Duration::from_secs(5);
/// How often the configured relays are observed while healthy.
pub const RELAY_STEADY_PROBE_INTERVAL: Duration = Duration::from_secs(60);

/// Why a relay could not be reached.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RelayFailure {
    /// The relay host name could not be resolved.
    Dns,
    /// The relay refused the connection.
    Refused,
    /// The relay did not answer within the probe deadline.
    Timeout,
    /// The relay denied the endpoint's authentication.
    AuthDenied,
    /// Any other transport failure.
    Transport,
}

impl RelayFailure {
    /// A short summary for the event message.
    pub fn summary(self) -> &'static str {
        match self {
            RelayFailure::Dns => "DNS lookup failed",
            RelayFailure::Refused => "connection refused",
            RelayFailure::Timeout => "timed out",
            RelayFailure::AuthDenied => "authentication denied",
            RelayFailure::Transport => "transport error",
        }
    }
}

/// The state iroh reports for the relay it uses as its home relay.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum HomeRelayState {
    /// iroh is connected to the relay.
    Connected,
    /// iroh failed to reach the relay.
    Failed(RelayFailure),
    /// iroh has not observed an outcome yet: neither connected nor failed.
    Pending,
}

impl HomeRelayState {
    /// The observation this state stands for.
    pub fn observation(self) -> RelayObservation {
        match self {
            HomeRelayState::Connected => RelayObservation::HomeConnected,
            HomeRelayState::Failed(reason) => RelayObservation::HomeFailed(reason),
            HomeRelayState::Pending => RelayObservation::HomePending,
        }
    }
}

/// Interpret iroh's own home relay signals.
///
/// `connected` is iroh's connection signal, `auth_denied` says the relay
/// denied the endpoint's authentication and `failed` says a transport error
/// was observed. A denied authentication is a failure of its own: retrying
/// presents the same credentials again.
pub fn home_relay_state(connected: bool, auth_denied: bool, failed: bool) -> HomeRelayState {
    if connected {
        HomeRelayState::Connected
    } else if auth_denied {
        HomeRelayState::Failed(RelayFailure::AuthDenied)
    } else if failed {
        HomeRelayState::Failed(RelayFailure::Transport)
    } else {
        HomeRelayState::Pending
    }
}

/// One observation about one configured relay.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RelayObservation {
    /// iroh tracks the relay as its home relay and reports it connected.
    HomeConnected,
    /// iroh tracks the relay as its home relay and reports a failure.
    HomeFailed(RelayFailure),
    /// iroh tracks the relay as its home relay but has not observed an
    /// outcome yet: neither connected nor failed.
    HomePending,
    /// An active probe reached the relay.
    ProbeReachable,
    /// An active probe failed.
    ProbeFailed(RelayFailure),
}

impl RelayObservation {
    /// The failure this observation reports, if any.
    ///
    /// A pending home relay reports no failure: iroh has not proven it
    /// unreachable yet, so it must not count as one.
    pub fn failure(self) -> Option<RelayFailure> {
        match self {
            RelayObservation::HomeFailed(reason) | RelayObservation::ProbeFailed(reason) => {
                Some(reason)
            }
            _ => None,
        }
    }
}

/// One configured relay that could not be reached.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct UnreachableRelay {
    /// The relay host name, without scheme, port, path or credentials.
    pub host: String,
    /// Why the relay could not be reached.
    pub reason: RelayFailure,
}

/// Every configured relay is unreachable.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RelayUnreachable {
    /// The configured relays that could not be reached.
    pub relays: Vec<UnreachableRelay>,
}

/// The relay host name for display.
///
/// The message never carries the full URL: a relay URL may name a port or a
/// path the operator considers internal, so only the host name is shown.
pub fn relay_host(url: &str) -> String {
    if let Ok(parsed) = url.parse::<iroh::RelayUrl>() {
        if let Some(host) = parsed.host_str() {
            return host.to_string();
        }
    }
    // A URL the parser rejects is not a relay the host would dial, but the
    // message still must not repeat whatever the operator typed.
    let without_scheme = url.split_once("://").map(|(_, rest)| rest).unwrap_or(url);
    let authority = without_scheme
        .split(['/', '?', '#'])
        .next()
        .unwrap_or(without_scheme);
    // Credentials are not part of the host name: the message shows the host
    // alone, never the secret the operator typed before the `@`.
    let authority = match authority.rsplit_once('@') {
        Some((_, host)) => host,
        None => authority,
    };
    match authority.rsplit_once(':') {
        Some((host, port)) if port.bytes().all(|byte| byte.is_ascii_digit()) => host.to_string(),
        _ => authority.to_string(),
    }
}

/// Decide whether every configured relay is unreachable.
///
/// Returns `None` when no relay is configured (the default n0 path never
/// reports a relay problem), when the observations do not cover the
/// configuration, or when at least one configured relay answered or is not
/// yet known to be unreachable.
pub fn unreachable_relays(
    configured: &[String],
    observations: &[RelayObservation],
) -> Option<RelayUnreachable> {
    if configured.is_empty() || configured.len() != observations.len() {
        return None;
    }
    let mut relays = Vec::with_capacity(configured.len());
    for (url, observation) in configured.iter().zip(observations) {
        // One reachable or undecided relay keeps the whole set usable.
        let reason = observation.failure()?;
        relays.push(UnreachableRelay {
            host: relay_host(url),
            reason,
        });
    }
    Some(RelayUnreachable { relays })
}

/// A human-readable summary of an unreachable relay set.
///
/// Only host names and failure reasons appear: no URL, port, path, token or
/// credential ever reaches the message.
pub fn relay_unreachable_message(report: &RelayUnreachable) -> String {
    report
        .relays
        .iter()
        .map(|relay| format!("{}: {}", relay.host, relay.reason.summary()))
        .collect::<Vec<_>>()
        .join("; ")
}

/// Tracks the degradation signal across observations.
///
/// The signal is reported once per outage: it needs the configured relays to
/// stay unreachable for the whole dwell, and it stays quiet until a relay
/// answers again.
#[derive(Clone, Copy, Debug, Default)]
pub struct RelayHealth {
    /// When the current outage started, while it is still unconfirmed.
    since: Option<Duration>,
    /// The current outage has already been reported.
    reported: bool,
}

/// What one observation round decided about the configured relays.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RelayTransition {
    /// Nothing to report: the outage is still forming or already reported,
    /// or the observations do not cover the configuration.
    Quiet,
    /// Every configured relay stayed unreachable for the whole dwell.
    Unreachable(RelayUnreachable),
    /// The reported outage ended: a relay answered again.
    Recovered,
}

impl RelayHealth {
    /// A health tracker without an open outage.
    pub fn new() -> Self {
        Self::default()
    }

    /// Whether an outage is currently forming or has already been reported.
    pub fn is_outage_active(&self) -> bool {
        self.since.is_some() || self.reported
    }

    /// How long to wait before the next relay observation round.
    pub fn next_probe_interval(&self) -> Duration {
        if self.is_outage_active() {
            RELAY_ACTIVE_PROBE_INTERVAL
        } else {
            RELAY_STEADY_PROBE_INTERVAL
        }
    }

    /// Feed the latest observations and return the report to emit, if any.
    ///
    /// `elapsed` is the time since the host started watching the relays. It
    /// is passed in so the dwell can be exercised without waiting.
    pub fn observe(
        &mut self,
        elapsed: Duration,
        configured: &[String],
        observations: &[RelayObservation],
    ) -> Option<RelayUnreachable> {
        match self.observe_transition(elapsed, configured, observations) {
            RelayTransition::Unreachable(report) => Some(report),
            _ => None,
        }
    }

    /// Like [`RelayHealth::observe`], but also names the recovery transition.
    ///
    /// A recovery is named once per outage: only an outage that was reported
    /// can recover, and recovering re-arms the tracker for the next outage.
    pub fn observe_transition(
        &mut self,
        elapsed: Duration,
        configured: &[String],
        observations: &[RelayObservation],
    ) -> RelayTransition {
        if configured.is_empty() || configured.len() != observations.len() {
            // Without a complete observation set there is nothing to decide,
            // and an open outage keeps its place until the set is complete.
            return RelayTransition::Quiet;
        }
        let Some(report) = unreachable_relays(configured, observations) else {
            // A relay answered: the outage is over and the next one may be
            // reported again. Only an outage that was reported recovers.
            let recovered = self.reported;
            *self = Self::default();
            return if recovered {
                RelayTransition::Recovered
            } else {
                RelayTransition::Quiet
            };
        };
        if self.reported {
            return RelayTransition::Quiet;
        }
        let since = *self.since.get_or_insert(elapsed);
        if elapsed.saturating_sub(since) < RELAY_UNREACHABLE_DWELL {
            return RelayTransition::Quiet;
        }
        self.reported = true;
        RelayTransition::Unreachable(report)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn url(host: &str) -> String {
        format!("https://{host}/")
    }

    fn configured(hosts: &[&str]) -> Vec<String> {
        hosts.iter().copied().map(url).collect()
    }

    #[test]
    fn an_empty_configuration_never_reports_an_unreachable_relay() {
        let mut health = RelayHealth::new();
        assert_eq!(health.observe(Duration::from_secs(60), &[], &[]), None);
        assert_eq!(
            unreachable_relays(&[], &[RelayObservation::ProbeFailed(RelayFailure::Timeout)]),
            None
        );
    }

    #[test]
    fn every_configured_relay_has_to_be_unreachable() {
        let relays = configured(&["relay.one.example", "relay.two.example"]);
        let report = unreachable_relays(
            &relays,
            &[
                RelayObservation::ProbeFailed(RelayFailure::Refused),
                RelayObservation::ProbeFailed(RelayFailure::Timeout),
            ],
        )
        .expect("both relays failed");
        assert_eq!(report.relays.len(), 2);
        assert_eq!(report.relays[0].host, "relay.one.example");
        assert_eq!(report.relays[0].reason, RelayFailure::Refused);
        assert_eq!(report.relays[1].host, "relay.two.example");
        // One reachable relay keeps the channel usable, so nothing is reported.
        assert_eq!(
            unreachable_relays(
                &relays,
                &[
                    RelayObservation::ProbeReachable,
                    RelayObservation::ProbeFailed(RelayFailure::Timeout),
                ],
            ),
            None
        );
        // A home relay iroh has not judged yet is not an unreachable relay.
        assert_eq!(
            unreachable_relays(
                &relays,
                &[
                    RelayObservation::HomePending,
                    RelayObservation::ProbeFailed(RelayFailure::Timeout),
                ],
            ),
            None
        );
    }

    #[test]
    fn the_home_relay_signals_decide_its_own_reachability() {
        assert_eq!(
            home_relay_state(true, false, false),
            HomeRelayState::Connected
        );
        assert_eq!(
            home_relay_state(false, true, false),
            HomeRelayState::Failed(RelayFailure::AuthDenied)
        );
        assert_eq!(
            home_relay_state(false, false, true),
            HomeRelayState::Failed(RelayFailure::Transport)
        );
        assert_eq!(
            home_relay_state(false, false, false),
            HomeRelayState::Pending
        );
        assert_eq!(
            HomeRelayState::Connected.observation(),
            RelayObservation::HomeConnected
        );
        assert_eq!(
            HomeRelayState::Failed(RelayFailure::AuthDenied).observation(),
            RelayObservation::HomeFailed(RelayFailure::AuthDenied)
        );
        assert_eq!(
            HomeRelayState::Pending.observation(),
            RelayObservation::HomePending
        );
    }

    #[test]
    fn the_signal_waits_for_the_dwell_and_reports_once_per_outage() {
        let relays = configured(&["relay.one.example"]);
        let failed = [RelayObservation::ProbeFailed(RelayFailure::Timeout)];
        let mut health = RelayHealth::new();
        // The outage starts: nothing is reported yet.
        assert_eq!(
            health.observe(Duration::from_secs(0), &relays, &failed),
            None
        );
        // The dwell has not passed yet.
        assert_eq!(
            health.observe(Duration::from_secs(9), &relays, &failed),
            None
        );
        // The dwell passed: the outage is reported.
        let report = health
            .observe(Duration::from_secs(10), &relays, &failed)
            .expect("the dwell passed");
        assert_eq!(report.relays[0].host, "relay.one.example");
        // The same outage is not reported twice.
        assert_eq!(
            health.observe(Duration::from_secs(20), &relays, &failed),
            None
        );
        // A relay answers again: the next outage may be reported.
        assert_eq!(
            health.observe(
                Duration::from_secs(21),
                &relays,
                &[RelayObservation::ProbeReachable]
            ),
            None
        );
        assert_eq!(
            health.observe(Duration::from_secs(25), &relays, &failed),
            None
        );
        assert!(
            health
                .observe(Duration::from_secs(35), &relays, &failed)
                .is_some(),
            "a new outage is reported again"
        );
    }

    #[test]
    fn a_flapping_relay_never_reaches_the_dwell() {
        let relays = configured(&["relay.one.example"]);
        let mut health = RelayHealth::new();
        for step in 0..10 {
            let observation = if step % 2 == 0 {
                RelayObservation::ProbeFailed(RelayFailure::Timeout)
            } else {
                RelayObservation::ProbeReachable
            };
            assert_eq!(
                health.observe(Duration::from_secs(step * 5), &relays, &[observation]),
                None
            );
        }
    }

    #[test]
    fn the_message_carries_host_names_and_reasons_only() {
        let report = unreachable_relays(
            &configured(&["relay.one.example", "relay.two.example"]),
            &[
                RelayObservation::ProbeFailed(RelayFailure::Dns),
                RelayObservation::HomeFailed(RelayFailure::AuthDenied),
            ],
        )
        .expect("both relays failed");
        let message = relay_unreachable_message(&report);
        assert_eq!(
            message,
            "relay.one.example: DNS lookup failed; relay.two.example: authentication denied"
        );
        // No URL, port, path or credential may appear in the message.
        assert!(!message.contains("https://"));
        assert!(!message.contains('/'));
    }

    #[test]
    fn the_host_name_never_carries_the_rest_of_the_url() {
        assert_eq!(
            relay_host("https://relay.one.example/"),
            "relay.one.example"
        );
        assert_eq!(
            relay_host("https://relay.one.example:8443/"),
            "relay.one.example"
        );
        assert_eq!(relay_host("not a url"), "not a url");
        assert_eq!(
            relay_host("https://relay.one.example/path"),
            "relay.one.example"
        );
        // Credentials are never part of the host name, not even in the
        // fallback that runs for a URL the parser rejects.
        assert_eq!(
            relay_host("https://user:pass@relay.one.example:99999/"),
            "relay.one.example"
        );
        assert_eq!(
            relay_host("https://user:pass@relay one.example/"),
            "relay one.example"
        );
    }

    #[test]
    fn an_incomplete_observation_set_never_re_arms_the_signal() {
        let relays = configured(&["relay.one.example"]);
        let failed = [RelayObservation::ProbeFailed(RelayFailure::Timeout)];
        let mut health = RelayHealth::new();
        // The outage starts and is reported once the dwell has passed.
        assert_eq!(
            health.observe(Duration::from_secs(0), &relays, &failed),
            None
        );
        assert!(
            health
                .observe(Duration::from_secs(10), &relays, &failed)
                .is_some(),
            "the dwell passed"
        );
        // An incomplete observation set decides nothing, and it keeps the
        // outage in place: the signal stays reported and is not armed again.
        assert_eq!(health.observe(Duration::from_secs(11), &relays, &[]), None);
        assert_eq!(
            health.observe(Duration::from_secs(20), &relays, &failed),
            None
        );
        assert_eq!(
            health.observe(Duration::from_secs(40), &relays, &failed),
            None
        );
    }

    #[test]
    fn a_reported_outage_recovers_once_and_re_arms_for_the_next_one() {
        let relays = configured(&["relay.one.example"]);
        let failed = [RelayObservation::ProbeFailed(RelayFailure::Timeout)];
        let reachable = [RelayObservation::ProbeReachable];
        let mut health = RelayHealth::new();
        // A relay that answers before anything was reported is not a recovery.
        assert_eq!(
            health.observe_transition(Duration::from_secs(0), &relays, &reachable),
            RelayTransition::Quiet
        );
        // The outage starts and is reported once the dwell has passed.
        assert_eq!(
            health.observe_transition(Duration::from_secs(0), &relays, &failed),
            RelayTransition::Quiet
        );
        assert!(matches!(
            health.observe_transition(Duration::from_secs(10), &relays, &failed),
            RelayTransition::Unreachable(_)
        ));
        // The same outage is not reported again while it lasts.
        assert_eq!(
            health.observe_transition(Duration::from_secs(15), &relays, &failed),
            RelayTransition::Quiet
        );
        // A relay answers again: the recovery is named once.
        assert_eq!(
            health.observe_transition(Duration::from_secs(20), &relays, &reachable),
            RelayTransition::Recovered
        );
        assert_eq!(
            health.observe_transition(Duration::from_secs(25), &relays, &reachable),
            RelayTransition::Quiet
        );
        // A new outage is reported and recovers again.
        assert_eq!(
            health.observe_transition(Duration::from_secs(30), &relays, &failed),
            RelayTransition::Quiet
        );
        assert!(matches!(
            health.observe_transition(Duration::from_secs(40), &relays, &failed),
            RelayTransition::Unreachable(_)
        ));
        assert_eq!(
            health.observe_transition(Duration::from_secs(45), &relays, &reachable),
            RelayTransition::Recovered
        );
    }

    #[test]
    fn an_incomplete_observation_set_never_reports_a_recovery() {
        let relays = configured(&["relay.one.example", "relay.two.example"]);
        let failed = [
            RelayObservation::ProbeFailed(RelayFailure::Timeout),
            RelayObservation::ProbeFailed(RelayFailure::Timeout),
        ];
        let mut health = RelayHealth::new();
        assert_eq!(
            health.observe_transition(Duration::from_secs(0), &relays, &failed),
            RelayTransition::Quiet
        );
        assert!(matches!(
            health.observe_transition(Duration::from_secs(10), &relays, &failed),
            RelayTransition::Unreachable(_)
        ));
        // An incomplete set decides nothing: it is not a recovery.
        assert_eq!(
            health.observe_transition(Duration::from_secs(11), &relays, &failed[..1]),
            RelayTransition::Quiet
        );
        // The reported outage is still open until a complete set shows a relay
        // answering again.
        assert_eq!(
            health.observe_transition(Duration::from_secs(12), &relays, &failed),
            RelayTransition::Quiet
        );
        assert_eq!(
            health.observe_transition(
                Duration::from_secs(13),
                &relays,
                &[
                    RelayObservation::ProbeReachable,
                    RelayObservation::ProbeReachable,
                ],
            ),
            RelayTransition::Recovered
        );
    }

    #[test]
    fn next_probe_interval_switches_between_steady_and_active() {
        let relays = configured(&["relay.one.example"]);
        let failed = [RelayObservation::ProbeFailed(RelayFailure::Timeout)];
        let reachable = [RelayObservation::ProbeReachable];
        let mut health = RelayHealth::new();
        assert!(!health.is_outage_active());
        assert_eq!(health.next_probe_interval(), RELAY_STEADY_PROBE_INTERVAL);

        // Outage forming: probe more frequently until dwell is reached.
        health.observe_transition(Duration::from_secs(0), &relays, &failed);
        assert!(health.is_outage_active());
        assert_eq!(health.next_probe_interval(), RELAY_ACTIVE_PROBE_INTERVAL);

        // Outage reported: stay on the active interval to notice recovery quickly.
        assert!(matches!(
            health.observe_transition(Duration::from_secs(10), &relays, &failed),
            RelayTransition::Unreachable(_)
        ));
        assert!(health.is_outage_active());
        assert_eq!(health.next_probe_interval(), RELAY_ACTIVE_PROBE_INTERVAL);

        // Recovery returns to the steady interval.
        assert_eq!(
            health.observe_transition(Duration::from_secs(15), &relays, &reachable),
            RelayTransition::Recovered
        );
        assert!(!health.is_outage_active());
        assert_eq!(health.next_probe_interval(), RELAY_STEADY_PROBE_INTERVAL);
    }
}
