//! Independent relay diagnostics. Only the configured origin and status codes
//! leave this module. Probe sockets are separate from the endpoint's traffic.

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;
use tokio::time::Instant;

use futures_util::{future::join_all, stream::FuturesUnordered, StreamExt};
use iroh::{Endpoint, RelayUrl, Watcher};
use iroh_relay::{http::RELAY_PROBE_PATH, quic::QuicClient};
use serde::Serialize;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::sync::watch;
use tokio::time::timeout;
use tokio_rustls::{rustls, TlsConnector};

use super::{is_unusable_relay_ip, PROBE_DEADLINE};
use crate::{emit, PluginOut};

const FAILOVER_COOLDOWN: Duration = Duration::from_secs(15);
const HOME_DROP_REPROBE_MIN_GAP: Duration = Duration::from_secs(5);

#[derive(Clone, Debug, Serialize)]
pub struct RelayDiagnostic {
    url: String,
    https: &'static str,
    qad: &'static str,
    selected: bool,
}

impl RelayDiagnostic {
    fn healthy(&self) -> bool {
        self.https == "ok" && matches!(self.qad, "ok" | "disabled")
    }
}

async fn https_address(
    url: &RelayUrl,
    address: SocketAddr,
    tls: Arc<rustls::ClientConfig>,
) -> &'static str {
    let Some(host) = url.host_str() else {
        return "dns";
    };
    let Ok(name) = rustls::pki_types::ServerName::try_from(host.trim_end_matches('.').to_owned())
    else {
        return "tls";
    };
    let stream = match tokio::net::TcpStream::connect(address).await {
        Ok(stream) => stream,
        Err(_) => return "error",
    };
    let mut stream = match TlsConnector::from(tls).connect(name, stream).await {
        Ok(stream) => stream,
        Err(error) if error.kind() == std::io::ErrorKind::TimedOut => return "timeout",
        Err(_) => return "tls",
    };
    let authority = match url.port() {
        Some(port) => format!("{host}:{port}"),
        None => host.to_owned(),
    };
    let request = format!(
        "GET {RELAY_PROBE_PATH} HTTP/1.1\r\nHost: {authority}\r\nConnection: close\r\n\r\n"
    );
    if stream.write_all(request.as_bytes()).await.is_err() {
        return "error";
    }
    // The relay's /ping endpoint only needs a successful HTTP status. Keep
    // the read bounded and never retain headers or response content.
    let mut line = Vec::new();
    if BufReader::new(stream)
        .take(512)
        .read_until(b'\n', &mut line)
        .await
        .is_err()
        || !line.ends_with(b"\r\n")
    {
        return "error";
    }
    match line
        .split(|byte| *byte == b' ')
        .take(2)
        .collect::<Vec<_>>()
        .as_slice()
    {
        [b"HTTP/1.1" | b"HTTP/1.0", [b'2', a, b]] if a.is_ascii_digit() && b.is_ascii_digit() => {
            "ok"
        }
        _ => "error",
    }
}

async fn https_probe(
    url: &RelayUrl,
    addresses: &[SocketAddr],
    tls: Arc<rustls::ClientConfig>,
) -> &'static str {
    let mut attempts = FuturesUnordered::new();
    for &address in addresses.iter().take(16) {
        attempts.push(https_address(url, address, tls.clone()));
    }
    let mut failure = "error";
    while let Some(result) = attempts.next().await {
        if result == "ok" {
            return "ok";
        }
        if result == "tls" {
            failure = "tls";
        }
    }
    failure
}

// Closing on drop also covers cancellation, timeout, and another IP winning.
struct ProbeSocket(noq::Endpoint);
impl Drop for ProbeSocket {
    fn drop(&mut self) {
        self.0.close(
            iroh_relay::quic::QUIC_ADDR_DISC_CLOSE_CODE,
            iroh_relay::quic::QUIC_ADDR_DISC_CLOSE_REASON,
        );
    }
}

async fn qad_probe(
    host: &str,
    addresses: &[SocketAddr],
    port: u16,
    tls: &rustls::ClientConfig,
) -> &'static str {
    let mut attempts = FuturesUnordered::new();
    for address in addresses.iter().take(16) {
        let bind = if address.is_ipv4() {
            "0.0.0.0:0"
        } else {
            "[::]:0"
        };
        let Ok(socket) = noq::Endpoint::client(bind.parse().expect("wildcard address")) else {
            continue;
        };
        let socket = ProbeSocket(socket);
        let client = QuicClient::new(socket.0.clone(), tls.clone());
        let target = SocketAddr::new(address.ip(), port);
        attempts.push(async move {
            let _socket = socket;
            let Ok(connection) = client.create_conn(target, host).await else {
                return false;
            };
            let received = connection.observed_external_addr().next().await.is_some();
            connection.close(
                iroh_relay::quic::QUIC_ADDR_DISC_CLOSE_CODE,
                iroh_relay::quic::QUIC_ADDR_DISC_CLOSE_REASON,
            );
            received
        });
    }
    while let Some(received) = attempts.next().await {
        if received {
            return "ok";
        }
    }
    "error"
}
async fn probe_one(
    url: &RelayUrl,
    qad_port: Option<u16>,
    tls: Arc<rustls::ClientConfig>,
) -> RelayDiagnostic {
    let mut result = RelayDiagnostic {
        url: url.to_string(),
        https: "dns",
        qad: if qad_port.is_some() {
            "error"
        } else {
            "disabled"
        },
        selected: false,
    };
    let Some(host) = url.host_str() else {
        return result;
    };
    let port = url.port_or_known_default().unwrap_or(443);
    let addresses: Vec<_> =
        match timeout(PROBE_DEADLINE, tokio::net::lookup_host((host, port))).await {
            Ok(Ok(addrs)) => addrs
                .filter(|addr| !is_unusable_relay_ip(addr.ip()))
                .take(16)
                .collect(),
            Ok(Err(_)) => return result,
            Err(_) => {
                result.https = "timeout";
                if qad_port.is_some() {
                    result.qad = "timeout";
                }
                return result;
            }
        };
    if addresses.is_empty() {
        return result;
    }
    let https = timeout(PROBE_DEADLINE, https_probe(url, &addresses, tls.clone()));
    let qad = async {
        let Some(port) = qad_port else {
            return "disabled";
        };
        timeout(
            PROBE_DEADLINE,
            qad_probe(host.trim_end_matches('.'), &addresses, port, &tls),
        )
        .await
        .unwrap_or("timeout")
    };
    let (https, qad) = tokio::join!(https, qad);
    result.https = https.unwrap_or("timeout");
    result.qad = qad;
    result
}

#[derive(Default)]
enum Recovery {
    #[default]
    Healthy,
    Failed,
    FirstSuccess,
}

impl Recovery {
    fn observe(&mut self, healthy: bool) -> bool {
        if !healthy {
            *self = Self::Failed;
            return false;
        }
        match self {
            Self::Healthy => false,
            Self::Failed => {
                *self = Self::FirstSuccess;
                false
            }
            Self::FirstSuccess => {
                *self = Self::Healthy;
                true
            }
        }
    }
}

fn mark_selected(
    probes: &mut [RelayDiagnostic],
    urls: &[RelayUrl],
    home: &[iroh::endpoint::RelayStatus],
) {
    for (probe, url) in probes.iter_mut().zip(urls) {
        probe.selected = home.iter().any(|status| status.url() == url);
    }
}

fn maybe_relay_probes_event(emit_probes: bool, probes: &[RelayDiagnostic]) -> Option<PluginOut> {
    if emit_probes {
        Some(PluginOut::RelayProbes {
            probes: probes.to_vec(),
        })
    } else {
        None
    }
}

fn quarantine_targets(
    probes: &[RelayDiagnostic],
    urls: &[RelayUrl],
    failover_url: &RelayUrl,
    quarantined: &mut HashMap<RelayUrl, Instant>,
) -> Vec<RelayUrl> {
    let mut removed = Vec::new();
    for (probe, url) in probes.iter().zip(urls) {
        if !probe.selected || url == failover_url {
            continue;
        }
        if urls.len().saturating_sub(quarantined.len()) > 1 && !quarantined.contains_key(url) {
            // A healthy /ping can coexist with a dead relay WebSocket. Give the
            // replacement time to settle even if network events force more probes.
            let delay = if probe.https == "ok" {
                Duration::from_secs(60)
            } else {
                Duration::ZERO
            };
            quarantined.insert(url.clone(), Instant::now() + delay);
            removed.push(url.clone());
        }
    }
    removed
}

fn restore_targets(
    probes: &[RelayDiagnostic],
    urls: &[RelayUrl],
    recovered_urls: &[RelayUrl],
    quarantined: &mut HashMap<RelayUrl, Instant>,
) -> Vec<RelayUrl> {
    if quarantined.is_empty() {
        return Vec::new();
    }
    let all_non_quarantined_failed = urls
        .iter()
        .zip(probes)
        .all(|(url, probe)| quarantined.contains_key(url) || probe.https != "ok");
    let mut restored = Vec::new();
    if all_non_quarantined_failed {
        for url in urls {
            if quarantined.remove(url).is_some() {
                restored.push(url.clone());
            }
        }
        return restored;
    }
    for (url, probe) in urls.iter().zip(probes) {
        if probe.https == "ok"
            && recovered_urls.contains(url)
            && quarantined
                .get(url)
                .is_some_and(|until| Instant::now() >= *until)
        {
            quarantined.remove(url);
            restored.push(url.clone());
        }
    }
    restored
}

fn failover_candidate<'a>(
    probes: &[RelayDiagnostic],
    urls: &'a [RelayUrl],
    connected_home: &[RelayUrl],
    quarantined: &HashMap<RelayUrl, Instant>,
    allow_ping_only: bool,
) -> Option<&'a RelayUrl> {
    if urls.len() < 2 {
        return None;
    }
    let home_unhealthy = connected_home.is_empty()
        || (allow_ping_only
            && probes
                .iter()
                .any(|probe| probe.selected && probe.https != "ok"));
    if !home_unhealthy {
        return None;
    }
    probes
        .iter()
        .zip(urls)
        .find(|(probe, url)| {
            !probe.selected
                && probe.https == "ok"
                && !connected_home.contains(*url)
                && !quarantined.contains_key(*url)
        })
        .map(|(_, url)| url)
}

/// Run the first round immediately. A manual request during a round is
/// coalesced into the next round. Home changes reuse the last probe results.
pub async fn watch_diagnostics(
    endpoint: Endpoint,
    configured: Vec<String>,
    map: iroh::RelayMap,
    relay_only: bool,
    reselect: bool,
    emit_probes: bool,
    mut reprobe: watch::Receiver<u64>,
) {
    let Ok(configured) = dsh_mobile_iroh_core::parse_relay_urls(&configured) else {
        return;
    };
    let urls: Vec<RelayUrl> = configured
        .iter()
        .filter_map(|url| url.parse().ok())
        .collect();
    if urls.is_empty() {
        return;
    }
    let mut home = endpoint.home_relay_status();
    let mut recovery: Vec<Recovery> = urls.iter().map(|_| Recovery::default()).collect();
    let mut quarantined: HashMap<RelayUrl, Instant> = HashMap::new();
    let mut last_failover: Option<tokio::time::Instant> = None;
    let mut selected_ping_failures: u8 = 0;
    let mut failover_backoff = FAILOVER_COOLDOWN;
    let mut last_failover_home: Option<Vec<RelayUrl>> = None;
    let tls = Arc::new(endpoint.tls_config().clone());
    loop {
        let last_round = tokio::time::Instant::now();
        let round = join_all(urls.iter().map(|url| {
            let port = if relay_only {
                None
            } else {
                map.get(url).and_then(|config| {
                    config.quic.as_ref().map(|quic| {
                        if quic.port == 0 {
                            iroh_relay::defaults::DEFAULT_RELAY_QUIC_PORT
                        } else {
                            quic.port
                        }
                    })
                })
            };
            probe_one(url, port, tls.clone())
        }));
        let mut probes = tokio::select! {
            biased;
            _ = endpoint.closed() => return,
            probes = round => probes,
        };
        let statuses = home.get();
        let connected_home: Vec<RelayUrl> = statuses
            .iter()
            .filter(|status| status.is_connected())
            .map(|status| status.url().clone())
            .collect();
        let mut had_connected_home = !connected_home.is_empty();
        mark_selected(&mut probes, &urls, &statuses);
        let mut recovered = None;
        let mut recovered_urls = Vec::new();
        for ((probe, state), url) in probes.iter().zip(&mut recovery).zip(&urls) {
            let is_n0 = dsh_mobile_iroh_core::is_default_n0_relay(url);
            if is_n0 && !quarantined.contains_key(url) {
                continue;
            }
            let newly_recovered = state.observe(probe.https == "ok");
            // Quarantined relays can only rejoin through restore_targets, even
            // when the current home is n0 and a custom relay has recovered.
            if newly_recovered && !is_n0 && !quarantined.contains_key(url) && recovered.is_none() {
                recovered = Some(url);
            }
            // Keep a confirmed recovery eligible until its cooldown expires.
            if quarantined.contains_key(url) && matches!(state, Recovery::Healthy) {
                recovered_urls.push(url.clone());
            }
        }
        let restored = restore_targets(&probes, &urls, &recovered_urls, &mut quarantined);
        for url in restored {
            if let Some(config) = map.get(&url) {
                endpoint.insert_relay(url, config).await;
            }
        }
        if probes
            .iter()
            .any(|probe| probe.selected && probe.https != "ok")
        {
            selected_ping_failures = selected_ping_failures.saturating_add(1);
        } else {
            selected_ping_failures = 0;
        }
        if !connected_home.is_empty()
            && (last_failover_home.as_ref() != Some(&connected_home) || selected_ping_failures == 0)
        {
            failover_backoff = FAILOVER_COOLDOWN;
        }
        let interval = if probes.iter().all(RelayDiagnostic::healthy) {
            Duration::from_secs(60)
        } else {
            Duration::from_secs(10)
        };
        if let Some(event) = maybe_relay_probes_event(emit_probes, &probes) {
            emit(&event);
        }
        let reselect_url = recovered.filter(|_| {
            reselect
                && connected_home
                    .iter()
                    .any(dsh_mobile_iroh_core::is_default_n0_relay)
        });
        let failover_url = if reselect_url.is_none()
            && last_failover.is_none_or(|time| time.elapsed() >= failover_backoff)
        {
            failover_candidate(
                &probes,
                &urls,
                &connected_home,
                &quarantined,
                selected_ping_failures >= 2,
            )
        } else {
            None
        };
        if let Some(url) = reselect_url.or(failover_url) {
            // iroh 1.3 schedules a fresh full net report on RelayMapChange.
            // Reinsert only an existing entry from this endpoint's map so the
            // allowed relay pool never widens, even in strict modes.
            if let Some(config) = map.get(url) {
                last_failover = Some(tokio::time::Instant::now());
                if failover_url.is_some() {
                    let removed = quarantine_targets(&probes, &urls, url, &mut quarantined);
                    for old_url in removed {
                        if let Some(idx) = urls.iter().position(|candidate| candidate == &old_url) {
                            recovery[idx] = Recovery::Failed;
                        }
                        endpoint.remove_relay(&old_url).await;
                    }
                    last_failover_home = Some(connected_home.clone());
                    failover_backoff = (failover_backoff * 2).min(Duration::from_secs(300));
                }
                endpoint.insert_relay(url.clone(), config).await;
            }
        }
        let next = tokio::time::sleep(interval);
        tokio::pin!(next);
        loop {
            tokio::select! {
                biased;
                _ = endpoint.closed() => return,
                changed = reprobe.changed() => {
                    if changed.is_err() { return; }
                    break;
                }
                _ = &mut next => break,
                updated = home.updated() => {
                    let Ok(statuses) = updated else { return };
                    let connected_now = statuses.iter().any(|status| status.is_connected());
                    mark_selected(&mut probes, &urls, &statuses);
                    if let Some(event) = maybe_relay_probes_event(emit_probes, &probes) {
                        emit(&event);
                    }
                    let dropped = had_connected_home && !connected_now;
                    had_connected_home = connected_now;
                    if dropped && urls.len() > 1 {
                        let elapsed = last_round.elapsed();
                        if elapsed >= HOME_DROP_REPROBE_MIN_GAP {
                            break;
                        }
                        // Clamp the healthy 60s wait instead of ignoring an early drop.
                        let soon = tokio::time::Instant::now() + (HOME_DROP_REPROBE_MIN_GAP - elapsed);
                        if soon < next.deadline() {
                            next.as_mut().reset(soon);
                        }
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recovery_requires_failure_and_two_successes_and_rearms() {
        let mut state = Recovery::default();
        assert!(!state.observe(true));
        assert!(!state.observe(false));
        assert!(!state.observe(true));
        assert!(state.observe(true));
        assert!(!state.observe(true));
        assert!(!state.observe(false));
        assert!(!state.observe(true));
        assert!(!state.observe(false));
        assert!(!state.observe(true));
        assert!(state.observe(true));
    }

    #[test]
    fn wire_contains_only_origin_codes_and_selected() {
        let value = serde_json::to_value(RelayDiagnostic {
            url: "https://relay.example/".into(),
            https: "tls",
            qad: "disabled",
            selected: false,
        })
        .unwrap();
        assert_eq!(
            value,
            serde_json::json!({
                "url": "https://relay.example/", "https": "tls", "qad": "disabled", "selected": false
            })
        );
    }

    #[tokio::test]
    async fn blocked_dns_result_never_counts_as_https_success() {
        let url = "https://localhost/".parse().unwrap();
        let tls = Arc::new(
            iroh_relay::tls::CaTlsConfig::default()
                .client_config(iroh_relay::tls::default_provider())
                .unwrap(),
        );
        let result = probe_one(&url, None, tls).await;
        assert_eq!(result.https, "dns");
        assert_eq!(result.qad, "disabled");
        assert!(!result.selected);
    }

    #[tokio::test]
    async fn tls_probe_rejects_plain_tcp_listener() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            stream.write_all(b"HTTP/1.1 200 OK\r\n\r\n").await.unwrap();
        });
        let url = "https://relay.example/".parse().unwrap();
        let tls = Arc::new(
            iroh_relay::tls::CaTlsConfig::default()
                .client_config(iroh_relay::tls::default_provider())
                .unwrap(),
        );
        assert_eq!(https_probe(&url, &[addr], tls).await, "tls");
        server.await.unwrap();
    }

    #[test]
    fn https_recovery_is_independent_of_qad_failure() {
        let probe = RelayDiagnostic {
            url: "https://relay.example/".into(),
            https: "ok",
            qad: "timeout",
            selected: false,
        };
        assert!(!probe.healthy());
        let mut state = Recovery::default();
        assert!(!state.observe(false));
        assert!(!state.observe(probe.https == "ok"));
        assert!(state.observe(probe.https == "ok"));
    }
}

#[cfg(test)]
mod tls_tests {
    use super::*;

    pub(super) async fn fixture(
        status: &'static [u8],
        trusted: bool,
    ) -> (
        SocketAddr,
        Arc<rustls::ClientConfig>,
        tokio::task::JoinHandle<()>,
    ) {
        let rcgen::CertifiedKey { cert, signing_key } =
            rcgen::generate_simple_self_signed(vec!["relay.example".into()]).unwrap();
        let cert = cert.der().clone();
        let key = rustls::pki_types::PrivatePkcs8KeyDer::from(signing_key.serialize_der());
        let server =
            rustls::ServerConfig::builder_with_provider(iroh_relay::tls::default_provider())
                .with_safe_default_protocol_versions()
                .unwrap()
                .with_no_client_auth()
                .with_single_cert(vec![cert.clone()], key.into())
                .unwrap();
        let roots = if trusted {
            iroh_relay::tls::CaTlsConfig::custom_roots([cert])
        } else {
            iroh_relay::tls::CaTlsConfig::default()
        };
        let tls = Arc::new(
            roots
                .client_config(iroh_relay::tls::default_provider())
                .unwrap(),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let task = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            if let Ok(mut stream) = tokio_rustls::TlsAcceptor::from(Arc::new(server))
                .accept(stream)
                .await
            {
                let mut request = [0; 512];
                let _ = stream.read(&mut request).await;
                let _ = stream.write_all(status).await;
            }
        });
        (address, tls, task)
    }

    #[tokio::test]
    async fn verified_tls_and_successful_ping_is_ok() {
        let (address, tls, server) = fixture(b"HTTP/1.1 200 OK\r\n\r\n", true).await;
        let url = "https://relay.example/".parse().unwrap();
        assert_eq!(https_probe(&url, &[address], tls).await, "ok");
        server.await.unwrap();
    }

    #[tokio::test]
    async fn untrusted_certificate_is_tls_failure() {
        let (address, tls, server) = fixture(b"HTTP/1.1 200 OK\r\n\r\n", false).await;
        let url = "https://relay.example/".parse().unwrap();
        assert_eq!(https_probe(&url, &[address], tls).await, "tls");
        server.await.unwrap();
    }

    #[tokio::test]
    async fn redirect_is_not_relay_reachability() {
        let (address, tls, server) = fixture(b"HTTP/1.1 302 Found\r\n\r\n", true).await;
        let url = "https://relay.example/".parse().unwrap();
        assert_eq!(https_probe(&url, &[address], tls).await, "error");
        server.await.unwrap();
    }
}

#[cfg(test)]
mod heterogeneous_tests {
    use super::*;

    #[tokio::test]
    async fn plain_tcp_ip_does_not_mask_valid_tls_ip() {
        let (good, tls, good_server) =
            super::tls_tests::fixture(b"HTTP/1.1 200 OK\r\n\r\n", true).await;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let bad = listener.local_addr().unwrap();
        let bad_server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let _ = stream.write_all(b"HTTP/1.1 200 OK\r\n\r\n").await;
        });
        let url = "https://relay.example/".parse().unwrap();
        assert_eq!(https_probe(&url, &[bad, good], tls).await, "ok");
        good_server.await.unwrap();
        bad_server.await.unwrap();
    }

    #[tokio::test]
    async fn stalled_ip_does_not_mask_valid_tls_ip() {
        let (good, tls, good_server) =
            super::tls_tests::fixture(b"HTTP/1.1 200 OK\r\n\r\n", true).await;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let bad = listener.local_addr().unwrap();
        let (done, wait) = tokio::sync::oneshot::channel::<()>();
        let bad_server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let _ = wait.await;
            drop(stream);
        });
        let url = "https://relay.example/".parse().unwrap();
        assert_eq!(
            timeout(Duration::from_secs(1), https_probe(&url, &[bad, good], tls))
                .await
                .unwrap(),
            "ok"
        );
        let _ = done.send(());
        good_server.await.unwrap();
        bad_server.await.unwrap();
    }

    #[test]
    fn failover_candidate_selects_healthy_backup_only_when_home_is_unhealthy() {
        let a: RelayUrl = "https://a.example/".parse().unwrap();
        let b: RelayUrl = "https://b.example/".parse().unwrap();
        let urls = vec![a.clone(), b.clone()];
        let empty = HashMap::new();
        let probe = |url: &RelayUrl, https, selected| RelayDiagnostic {
            url: url.to_string(),
            https,
            qad: "disabled",
            selected,
        };
        // Selected A disconnected + B healthy -> fail over to B.
        assert_eq!(
            failover_candidate(
                &[probe(&a, "error", true), probe(&b, "ok", false)],
                &urls,
                &[],
                &empty,
                false,
            ),
            Some(&b)
        );
        // Selected A disconnected but /ping still ok + B healthy -> still fail over to B, never A.
        assert_eq!(
            failover_candidate(
                &[probe(&a, "ok", true), probe(&b, "ok", false)],
                &urls,
                &[],
                &empty,
                false,
            ),
            Some(&b)
        );
        // Selected A connected with single /ping failure -> wait for hysteresis.
        assert_eq!(
            failover_candidate(
                &[probe(&a, "error", true), probe(&b, "ok", false)],
                &urls,
                std::slice::from_ref(&a),
                &empty,
                false,
            ),
            None
        );
        // Selected A connected with repeated /ping failures + B healthy -> fail over to B.
        assert_eq!(
            failover_candidate(
                &[probe(&a, "error", true), probe(&b, "ok", false)],
                &urls,
                std::slice::from_ref(&a),
                &empty,
                true,
            ),
            Some(&b)
        );
        // Selected A connected and healthy -> stay put.
        assert_eq!(
            failover_candidate(
                &[probe(&a, "ok", true), probe(&b, "ok", false)],
                &urls,
                std::slice::from_ref(&a),
                &empty,
                true,
            ),
            None
        );
        // Quarantined backup B is skipped even when its /ping is ok.
        let quarantined_b = HashMap::from([(b.clone(), Instant::now())]);
        assert_eq!(
            failover_candidate(
                &[probe(&a, "error", true), probe(&b, "ok", false)],
                &urls,
                &[],
                &quarantined_b,
                true,
            ),
            None
        );
        // All relays failing -> nothing to fail over to.
        assert_eq!(
            failover_candidate(
                &[probe(&a, "error", true), probe(&b, "error", false)],
                &urls,
                &[],
                &empty,
                true,
            ),
            None
        );
        // Single relay -> never fail over.
        assert_eq!(
            failover_candidate(&[probe(&a, "error", true)], &[a], &[], &empty, true),
            None
        );
    }

    #[test]
    fn relay_probes_event_is_opt_in() {
        let probes = vec![RelayDiagnostic {
            url: "https://a.example/".into(),
            https: "ok",
            qad: "disabled",
            selected: true,
        }];
        assert!(maybe_relay_probes_event(false, &probes).is_none());
        let event = maybe_relay_probes_event(true, &probes).expect("opt-in emits probes");
        let value = serde_json::to_value(event).unwrap();
        assert_eq!(
            value.get("type").and_then(|v| v.as_str()),
            Some("relay-probes")
        );
    }

    #[test]
    fn failover_quarantine_requires_two_successes_and_cooldown_unless_pool_fails() {
        let a: RelayUrl = "https://a.example/".parse().unwrap();
        let b: RelayUrl = "https://b.example/".parse().unwrap();
        let urls = vec![a.clone(), b.clone()];
        let probe = |url: &RelayUrl, https, selected| RelayDiagnostic {
            url: url.to_string(),
            https,
            qad: "disabled",
            selected,
        };
        let mut quarantined = HashMap::new();
        // Failing over from selected A to backup B quarantines A while leaving B active.
        let removed = quarantine_targets(
            &[probe(&a, "ok", true), probe(&b, "ok", false)],
            &urls,
            &b,
            &mut quarantined,
        );
        assert_eq!(removed, vec![a.clone()]);
        assert!(quarantined.contains_key(&a));
        assert!(!quarantined.contains_key(&b));

        // Never-emptying guard: even if another target tries to quarantine B, pool keeps >= 1 relay.
        let removed_again = quarantine_targets(
            &[probe(&a, "ok", false), probe(&b, "error", true)],
            &urls,
            &a,
            &mut quarantined,
        );
        assert!(removed_again.is_empty());
        assert_eq!(quarantined.len(), 1);

        // First ok probe after quarantine does not restore yet; second consecutive ok probe restores.
        let mut recovery_a = Recovery::Failed;
        assert!(!recovery_a.observe(true));
        let restored_first = restore_targets(
            &[probe(&a, "ok", false), probe(&b, "ok", true)],
            &urls,
            &[],
            &mut quarantined,
        );
        assert!(restored_first.is_empty());
        assert!(quarantined.contains_key(&a));

        assert!(recovery_a.observe(true));
        let restored_second = restore_targets(
            &[probe(&a, "ok", false), probe(&b, "ok", true)],
            &urls,
            std::slice::from_ref(&a),
            &mut quarantined,
        );
        assert!(restored_second.is_empty());
        assert!(quarantined.contains_key(&a));
        quarantined.insert(a.clone(), Instant::now());
        let restored_after_cooldown = restore_targets(
            &[probe(&a, "ok", false), probe(&b, "ok", true)],
            &urls,
            std::slice::from_ref(&a),
            &mut quarantined,
        );
        assert_eq!(restored_after_cooldown, vec![a.clone()]);
        assert!(quarantined.is_empty());

        // All non-quarantined relays failing immediately restores quarantined relay(s).
        quarantined.insert(a.clone(), Instant::now() + Duration::from_secs(60));
        let restored_all = restore_targets(
            &[probe(&a, "error", false), probe(&b, "error", true)],
            &urls,
            &[],
            &mut quarantined,
        );
        assert_eq!(restored_all, vec![a]);
        assert!(quarantined.is_empty());
    }
}
