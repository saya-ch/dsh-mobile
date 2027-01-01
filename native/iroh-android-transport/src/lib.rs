//! Android-side authenticated iroh transport and owned loopback byte proxy.
//!
//! Loopback TLS and HTTP CONNECT listeners forward opaque bytes to the paired host.
//! The WebView uses the host's pinned HTTPS authority, not a cleartext carrier URL.

use std::future::Future;
use std::path::Path;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use anyhow::{bail, Context as _, Result};
use dsh_mobile_iroh_core::{
    decode_wire, encode_wire, load_or_create_secret, pair_fail_text, parse_n0_fallback_relay_url,
    parse_relay_urls, policy_alpn, read_line_bounded, relay_builder, write_line, RelayPolicy, Wire,
    ALPN, ALPN_V1, MAX_LINE,
};
use iroh::endpoint::{
    presets, ConnectOptions, Connection, ConnectionError, RecvStream, SendStream,
};
use iroh::{Endpoint, EndpointAddr, EndpointId, RelayUrl, Watcher};
use tokio::io::{copy_bidirectional, AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{oneshot, watch};
use tokio::task::{JoinHandle, JoinSet};
use tokio::time::timeout;

#[cfg(any(target_os = "android", test))]
mod jni_bridge;
#[cfg(any(target_os = "android", test))]
mod session_owner;

// A fallback dial must negotiate this explicitly: an older host would replace
// the live connection on an ordinary v1 Hello, interrupting in-flight streams.
const ALPN_DRAIN: &[u8] = b"dsh-mobile-iroh/1-drain";
const HEAL_BUDGET: Duration = Duration::from_secs(12);
const HEAL_MAX_ATTEMPTS: usize = 2;
const HEAL_RETRY_DELAY: Duration = Duration::from_millis(250);
const HOME_RELAY_DROP_GRACE: Duration = Duration::from_secs(3);
const SEND_STOPPED_TIMEOUT: Duration = Duration::from_secs(3);

/// One active transport owns this port. Full peer hostnames isolate browser storage.
pub const DEFAULT_PROXY_PORT: u16 = 25_443;

/// Setup, stream count and stream-open budgets for one transport owner.
#[derive(Clone, Debug)]
pub struct TransportOptions {
    /// Fixed carrier port. A collision fails instead of changing the paired origin.
    pub local_port: u16,
    /// Includes addressing, handshake and local listener setup.
    pub connect_timeout: Duration,
    /// Per accepted loopback socket, before byte forwarding starts.
    pub stream_open_timeout: Duration,
    /// Maximum simultaneous TCP proxy streams.
    pub max_proxy_streams: usize,
    /// Shutdown grace after proxy children have stopped.
    pub shutdown_timeout: Duration,
    /// Optional relay URLs; empty keeps the stock n0 relay map.
    pub relay_urls: Vec<String>,
    pub relay_policy: RelayPolicy,
}

impl Default for TransportOptions {
    fn default() -> Self {
        Self {
            local_port: DEFAULT_PROXY_PORT,
            connect_timeout: Duration::from_secs(30),
            stream_open_timeout: Duration::from_secs(10),
            max_proxy_streams: 32,
            shutdown_timeout: Duration::from_secs(3),
            relay_urls: Vec::new(),
            relay_policy: RelayPolicy::Mixed,
        }
    }
}

impl TransportOptions {
    fn validate(&self) -> Result<()> {
        if self.local_port < 1024
            || self.connect_timeout.is_zero()
            || self.stream_open_timeout.is_zero()
            || self.shutdown_timeout.is_zero()
            || !(1..=256).contains(&self.max_proxy_streams)
        {
            bail!("invalid Android transport budgets")
        }
        parse_relay_urls(self.relay_urls.iter().map(String::as_str))?;
        Ok(())
    }
}

/// Live QUIC endpoint/connection pair that can swap atomically during relay migration or self-heal.
struct ActiveTransport {
    endpoint: Endpoint,
    connection: Connection,
    migrating: bool,
    healing: bool,
    heal_hello_sent: Arc<AtomicBool>,
    draining: Option<Endpoint>,
}

/// Completed fallback or healed transport handed off to the running proxy owner.
pub struct MigratedTransport {
    pub endpoint: Endpoint,
    pub connection: Connection,
    pub control_send: SendStream,
    pub control_recv: RecvStream,
}

#[derive(Debug)]
#[allow(dead_code)]
enum HealError {
    /// Explicit host rejection (e.g. revoked while offline or protocol error). Never retry.
    Rejected(anyhow::Error),
    /// Transient transport/network failure eligible for bounded retry.
    Transient(anyhow::Error),
}

type MigrationConnector = Arc<
    dyn Fn(String) -> Pin<Box<dyn Future<Output = Result<MigratedTransport>> + Send>> + Send + Sync,
>;

type HealConnector = Arc<
    dyn Fn(
            Arc<AtomicBool>,
            Option<String>,
        ) -> Pin<
            Box<dyn Future<Output = std::result::Result<MigratedTransport, HealError>> + Send>,
        > + Send
        + Sync,
>;

/// One authenticated connection and its owned listener, control and proxy children.
pub struct AndroidTransportSession {
    active: Arc<Mutex<ActiveTransport>>,
    network_poke: watch::Sender<u64>,
    proxy_task: Option<JoinHandle<()>>,
    stop: Option<oneshot::Sender<()>>,
    port: u16,
    connect_proxy_port: u16,
    peer: EndpointId,
    shutdown_timeout: Duration,
}

/// Only an authenticated host's exact application-close signal means revocation.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum TransportStatus {
    Ready,
    Revoked,
    Disconnected,
}

fn is_revoked_close(reason: Option<&ConnectionError>) -> bool {
    matches!(
        reason,
        Some(ConnectionError::ApplicationClosed(close))
            if close.error_code == 1u8.into() && close.reason.as_ref() == b"revoked"
    )
}

fn is_replaced_close(reason: Option<&ConnectionError>) -> bool {
    matches!(
        reason,
        Some(ConnectionError::ApplicationClosed(close))
            if close.error_code == 1u8.into() && close.reason.as_ref() == b"replaced"
    )
}

fn has_healthy_direct_path(conn: &Connection) -> bool {
    conn.paths()
        .iter()
        .any(|path| path.is_ip() && path.is_selected())
}

async fn classify_heal_control_rejection(error: &anyhow::Error, conn: &Connection) -> HealError {
    if conn.close_reason().is_none() {
        let _ = timeout(Duration::from_millis(200), conn.closed()).await;
    }
    let reason = conn.close_reason();
    if is_revoked_close(reason.as_ref()) || is_replaced_close(reason.as_ref()) {
        return HealError::Rejected(anyhow::anyhow!("host ended the reconnect handshake"));
    }
    if matches!(
        reason.as_ref(),
        Some(ConnectionError::ApplicationClosed(close))
            if close.error_code == 0u8.into() && close.reason.as_ref() == b"control closed"
    ) {
        return HealError::Rejected(anyhow::anyhow!("host rejected reconnect handshake"));
    }
    let text = format!("{error:#}").to_ascii_lowercase();
    if text.contains("control closed")
        || text.contains("control stream closed")
        || text.contains("revoked")
        || text.contains("unauthorized")
        || text.contains("unexpected eof")
        || text.contains("stream finished")
    {
        return HealError::Rejected(anyhow::anyhow!("host rejected reconnect handshake"));
    }
    HealError::Transient(anyhow::anyhow!("{error:#}"))
}

fn next_relay_index(
    count: usize,
    cursor: &mut usize,
    disconnected: impl Fn(usize) -> bool,
) -> usize {
    let index = (0..count)
        .map(|offset| (*cursor + offset) % count)
        .find(|&index| !disconnected(index))
        .unwrap_or(*cursor);
    *cursor = (index + 1) % count;
    index
}

async fn poke_alternate_relay(
    endpoint: &Endpoint,
    configured_relays: &[RelayUrl],
    relay_map: Option<&iroh::RelayMap>,
    statuses: &[iroh::endpoint::RelayStatus],
    cursor: &mut usize,
) {
    let Some(map) = relay_map else {
        return;
    };
    let index = next_relay_index(configured_relays.len(), cursor, |index| {
        statuses
            .iter()
            .any(|status| status.url() == &configured_relays[index] && !status.is_connected())
    });
    let candidate = &configured_relays[index];
    if let Some(config) = map.get(candidate) {
        endpoint.insert_relay(candidate.clone(), config).await;
    }
}

fn transport_status(reason: Option<ConnectionError>, owner_finished: bool) -> TransportStatus {
    match reason {
        Some(ConnectionError::ApplicationClosed(close))
            if close.error_code == 1u8.into() && close.reason.as_ref() == b"revoked" =>
        {
            TransportStatus::Revoked
        }
        Some(_) => TransportStatus::Disconnected,
        None if owner_finished => TransportStatus::Disconnected,
        None => TransportStatus::Ready,
    }
}

impl AndroidTransportSession {
    /// Internal TCP carrier URL, not an authenticated WebView origin.
    pub fn local_url(&self) -> String {
        format!("http://127.0.0.1:{}/", self.port)
    }

    /// Metadata contains no credential and never substitutes a loopback URL for HTTPS trust.
    pub fn connection_metadata(&self) -> String {
        format!(
            "{{\"version\":1,\"peerId\":\"{}\",\"localPort\":{},\"connectProxyPort\":{}}}",
            self.peer, self.port, self.connect_proxy_port
        )
    }

    /// Exact HTTPS authority accepted by the native-auth CONNECT proxy.
    pub fn https_authority(&self) -> String {
        peer_authority(&self.peer, self.port)
    }

    /// Whether the control owner has ended or QUIC has closed.
    pub fn is_closed(&self) -> bool {
        self.status() != TransportStatus::Ready
    }

    /// Query the local QUIC owner without performing network I/O.
    pub fn status(&self) -> TransportStatus {
        let owner_finished = self.proxy_task.as_ref().is_none_or(JoinHandle::is_finished);
        let (reason, migrating, healing, hello_sent) = {
            let state = self
                .active
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            (
                state.connection.close_reason(),
                state.migrating,
                state.healing,
                state.heal_hello_sent.load(Ordering::Acquire),
            )
        };
        if !owner_finished
            && healing
            && !is_revoked_close(reason.as_ref())
            && (hello_sent || !is_replaced_close(reason.as_ref()))
        {
            return TransportStatus::Ready;
        }
        if !owner_finished && migrating && is_replaced_close(reason.as_ref()) {
            return TransportStatus::Ready;
        }
        transport_status(reason, owner_finished)
    }

    #[cfg(any(target_os = "android", test))]
    pub(crate) fn network_poke(&self) -> watch::Sender<u64> {
        self.network_poke.clone()
    }

    /// Clone the underlying endpoint handle (e.g. to notify it of a network change).
    pub fn endpoint(&self) -> Endpoint {
        self.active
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .endpoint
            .clone()
    }

    /// Snapshot both endpoints under the native owner's resource lock.
    pub(crate) fn endpoints(&self) -> Vec<Endpoint> {
        let state = self
            .active
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let mut endpoints = vec![state.endpoint.clone()];
        endpoints.extend(state.draining.clone());
        endpoints
    }

    /// Notify iroh of an OS network change so sockets and relay paths rebind.
    pub async fn network_change(&self) {
        for endpoint in self.endpoints() {
            if let Ok(dns) = endpoint.dns_resolver() {
                dns.reset();
            }
            endpoint.network_change().await;
        }
        self.network_poke.send_modify(|v| *v = v.wrapping_add(1));
    }

    /// Stop accepting, close QUIC, join every proxy child and close the endpoint.
    pub async fn close(mut self) {
        if let Some(stop) = self.stop.take() {
            let _ = stop.send(());
        }
        if let Some(mut task) = self.proxy_task.take() {
            if timeout(self.shutdown_timeout, &mut task).await.is_err() {
                task.abort();
                let _ = task.await;
            }
        }
        let (conn, ep) = {
            let state = self
                .active
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            (state.connection.clone(), state.endpoint.clone())
        };
        conn.close(0u8.into(), b"client closed");
        let _ = timeout(self.shutdown_timeout, ep.close()).await;
    }
}

impl Drop for AndroidTransportSession {
    fn drop(&mut self) {
        if let Some(stop) = self.stop.take() {
            let _ = stop.send(());
        }
        let mut state = self
            .active
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        state.connection.close(0u8.into(), b"client dropped");
        drop(SetupEndpoint {
            endpoint: state.draining.take(),
            shutdown_timeout: self.shutdown_timeout,
            cleanup: None,
        });
        if let Some(task) = self.proxy_task.take() {
            // Dropping the owner's JoinSet aborts its proxy children as well.
            task.abort();
        }
    }
}

/// Endpoint handles alone do not promise prompt QUIC shutdown when setup is aborted.
struct SetupEndpoint {
    endpoint: Option<Endpoint>,
    shutdown_timeout: Duration,
    cleanup: Option<EndpointCleanup>,
}

/// Request-owned endpoint registry and cleanup joined by the native supervisor.
/// The registry is independent of setup completion, including fallback dials.
#[derive(Clone, Default)]
pub(crate) struct EndpointCleanup(Arc<Mutex<Vec<JoinHandle<()>>>>, Arc<Mutex<SetupEndpoints>>);

#[derive(Default)]
struct SetupEndpoints {
    retired: bool,
    change_generation: u64,
    endpoints: Vec<Endpoint>,
    #[cfg(test)]
    notified: Vec<EndpointId>,
}

impl EndpointCleanup {
    pub(crate) fn change_generation(&self) -> u64 {
        self.1
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .change_generation
    }

    pub(crate) fn register(&self, endpoint: &Endpoint) {
        self.register_since(endpoint, 0);
    }

    pub(crate) fn register_since(&self, endpoint: &Endpoint, since: u64) {
        let should_notify = {
            let mut state = self.1.lock().unwrap_or_else(|error| error.into_inner());
            if state.retired {
                return;
            }
            state.endpoints.retain(|endpoint| !endpoint.is_closed());
            state.endpoints.push(endpoint.clone());
            // Replay a network change that arrived while bind() was constructing this endpoint.
            state.change_generation != since
        };
        if should_notify {
            if let Ok(runtime) = tokio::runtime::Handle::try_current() {
                let tracker = self.clone();
                let endpoint = endpoint.clone();
                runtime.spawn(async move {
                    tracker.network_change(vec![endpoint]).await;
                });
            }
        }
    }

    #[cfg(any(target_os = "android", test))]
    pub(crate) fn retire(&self) {
        let mut state = self.1.lock().unwrap_or_else(|error| error.into_inner());
        state.retired = true;
        state.endpoints.clear();
    }

    fn is_retired(&self) -> bool {
        self.1
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .retired
    }

    #[cfg(any(target_os = "android", test))]
    pub(crate) fn network_change_endpoints(&self) -> Vec<Endpoint> {
        let mut state = self.1.lock().unwrap_or_else(|error| error.into_inner());
        if state.retired {
            return Vec::new();
        }
        state.change_generation = state.change_generation.wrapping_add(1);
        state.endpoints.retain(|endpoint| !endpoint.is_closed());
        state.endpoints.clone()
    }

    pub(crate) async fn network_change(&self, endpoints: Vec<Endpoint>) {
        // Notify the newest endpoint before older, draining endpoints.
        for endpoint in endpoints.into_iter().rev() {
            if self.is_retired() {
                break;
            }
            #[cfg(test)]
            self.1.lock().unwrap().notified.push(endpoint.id());
            if let Ok(dns) = endpoint.dns_resolver() {
                dns.reset();
            }
            endpoint.network_change().await;
        }
    }

    #[cfg(any(target_os = "android", test))]
    pub(crate) async fn finish(&self) {
        let tasks = std::mem::take(&mut *self.0.lock().unwrap_or_else(|error| error.into_inner()));
        for task in tasks {
            let _ = task.await;
        }
    }
}

impl Drop for SetupEndpoint {
    fn drop(&mut self) {
        if let Some(endpoint) = self.endpoint.take() {
            let budget = self.shutdown_timeout;
            // Setup runs inside a Tokio runtime; cancellation drops this guard there.
            if let Ok(runtime) = tokio::runtime::Handle::try_current() {
                let task = runtime.spawn(async move {
                    let _ = timeout(budget, endpoint.close()).await;
                });
                if let Some(cleanup) = &self.cleanup {
                    cleanup
                        .0
                        .lock()
                        .unwrap_or_else(|error| error.into_inner())
                        .push(task);
                }
            }
        }
    }
}

/// Connect using production iroh addressing. Dropping this future cancels setup.
pub async fn connect(
    data_dir: &Path,
    peer: EndpointId,
    code: Option<&str>,
    device_name: &str,
) -> Result<AndroidTransportSession> {
    connect_with_options(
        data_dir,
        peer,
        code,
        device_name,
        TransportOptions::default(),
    )
    .await
}

/// Connect with explicit deployment budgets while retaining production discovery.
pub async fn connect_with_options(
    data_dir: &Path,
    peer: EndpointId,
    code: Option<&str>,
    device_name: &str,
    options: TransportOptions,
) -> Result<AndroidTransportSession> {
    connect_with_options_tracked(data_dir, peer, code, device_name, options, None).await
}

pub(crate) async fn connect_with_options_tracked(
    data_dir: &Path,
    peer: EndpointId,
    code: Option<&str>,
    device_name: &str,
    options: TransportOptions,
    cleanup: Option<EndpointCleanup>,
) -> Result<AndroidTransportSession> {
    options.validate()?;
    validate_pairing(code, device_name)?;
    let secret = load_or_create_secret(&data_dir.join("identity.key"))?;
    timeout(options.connect_timeout, async {
        let since = cleanup
            .as_ref()
            .map(EndpointCleanup::change_generation)
            .unwrap_or(0);
        let builder = relay_builder(&options.relay_urls, options.relay_policy)?;
        let alpns = if options.relay_policy == RelayPolicy::Mixed {
            vec![ALPN_V1.to_vec(), ALPN.to_vec()]
        } else {
            vec![policy_alpn(options.relay_policy).to_vec()]
        };
        let endpoint = builder
            .secret_key(secret.clone())
            .alpns(alpns)
            .bind()
            .await
            .context("failed to start the Android iroh endpoint")?;
        let mut setup = SetupEndpoint {
            endpoint: Some(endpoint.clone()),
            shutdown_timeout: options.shutdown_timeout,
            cleanup: cleanup.clone(),
        };
        if let Some(tracker) = &cleanup {
            tracker.register_since(&endpoint, since);
        }
        let configured_relays: Vec<iroh::RelayUrl> = options
            .relay_urls
            .iter()
            .map(|url| {
                url.parse::<iroh::RelayUrl>()
                    .map_err(|_| anyhow::anyhow!("relay URL is not a valid URL"))
            })
            .collect::<Result<Vec<_>>>()?;
        // Known relay origins are dialled directly as well, so a peer stays
        // reachable when address discovery cannot resolve it.
        let address = configured_relays
            .iter()
            .cloned()
            .fold(EndpointAddr::from(peer), |addr, url| {
                addr.with_relay_url(url)
            });
        let migration_connector: Option<MigrationConnector> = if configured_relays.is_empty()
            || options.relay_policy != RelayPolicy::Mixed
        {
            None
        } else {
            let migration_secret = secret.clone();
            let name = device_name.trim().to_string();
            let connect_timeout = options.connect_timeout;
            let shutdown_timeout = options.shutdown_timeout;
            let migration_cleanup = cleanup.clone();
            Some(Arc::new(move |relay_url: String| {
                let secret = migration_secret.clone();
                let name = name.clone();
                let configured_relays = configured_relays.clone();
                let migration_cleanup = migration_cleanup.clone();
                Box::pin(async move {
                    let parsed = parse_n0_fallback_relay_url(&relay_url, &configured_relays)?;
                    let since = migration_cleanup
                        .as_ref()
                        .map(EndpointCleanup::change_generation)
                        .unwrap_or(0);
                    let new_ep = Endpoint::builder(presets::Minimal)
                        .relay_mode(iroh::RelayMode::Default)
                        .secret_key(secret)
                        .alpns(vec![ALPN_V1.to_vec(), ALPN.to_vec()])
                        .bind()
                        .await
                        .context("failed to start fallback Android iroh endpoint")?;
                    let mut setup = SetupEndpoint {
                        endpoint: Some(new_ep.clone()),
                        shutdown_timeout,
                        cleanup: migration_cleanup.clone(),
                    };
                    if let Some(tracker) = &migration_cleanup {
                        tracker.register_since(&new_ep, since);
                    }
                    let target = EndpointAddr::from(peer).with_relay_url(parsed);
                    let result = timeout(connect_timeout, async {
                        let connection = new_ep
                            .connect_with_opts(
                                target,
                                ALPN_DRAIN,
                                ConnectOptions::new().with_additional_alpns(vec![ALPN_V1.to_vec()]),
                            )
                            .await
                            .context("failed to connect to the paired host on fallback relay")?
                            .await
                            .context("failed to connect to the paired host on fallback relay")?;
                        let (mut send, mut recv) = connection
                            .open_bi()
                            .await
                            .context("failed to open the fallback iroh control stream")?;
                        write_line(&mut send, &encode_wire(&Wire::Hello { name })?).await?;
                        let response = decode_wire(&read_line_bounded(&mut recv, MAX_LINE).await?)?;
                        match response {
                            Wire::HelloOk => Ok(MigratedTransport {
                                endpoint: new_ep.clone(),
                                connection,
                                control_send: send,
                                control_recv: recv,
                            }),
                            Wire::PairFail { reason } => {
                                bail!("pairing failed: {}", pair_fail_text(&reason))
                            }
                            _ => bail!("host readiness response did not follow the protocol"),
                        }
                    })
                    .await
                    .context("fallback Android iroh connection timed out")
                    .and_then(|result| result);
                    if result.is_err() {
                        let _ = timeout(shutdown_timeout, new_ep.close()).await;
                    }
                    setup.endpoint.take();
                    result
                })
            }))
        };
        let heal_connector: HealConnector = {
            let secret = secret.clone();
            let name = device_name.trim().to_string();
            let relay_urls = options.relay_urls.clone();
            let relay_policy = options.relay_policy;
            let connect_timeout = options.connect_timeout;
            let shutdown_timeout = options.shutdown_timeout;
            let address = address.clone();
            let heal_cleanup = cleanup.clone();
            Arc::new(move |hello_sent, fallback_url| {
                let secret = secret.clone();
                let name = name.clone();
                let relay_urls = relay_urls.clone();
                let address = address.clone();
                let heal_cleanup = heal_cleanup.clone();
                Box::pin(async move {
                    let since = heal_cleanup
                        .as_ref()
                        .map(EndpointCleanup::change_generation)
                        .unwrap_or(0);
                    let (builder, address) = if let Some(url) = fallback_url {
                        if relay_policy != RelayPolicy::Mixed {
                            return Err(HealError::Rejected(anyhow::anyhow!(
                                "strict policy forbids fallback"
                            )));
                        }
                        let configured = address.relay_urls().cloned().collect::<Vec<_>>();
                        let relay = parse_n0_fallback_relay_url(&url, &configured)
                            .map_err(HealError::Rejected)?;
                        (
                            Endpoint::builder(presets::Minimal)
                                .relay_mode(iroh::RelayMode::Default),
                            EndpointAddr::from(peer).with_relay_url(relay),
                        )
                    } else {
                        (
                            relay_builder(&relay_urls, relay_policy)
                                .map_err(HealError::Transient)?,
                            address,
                        )
                    };
                    let alpns = if relay_policy == RelayPolicy::Mixed {
                        vec![ALPN_V1.to_vec(), ALPN.to_vec()]
                    } else {
                        vec![policy_alpn(relay_policy).to_vec()]
                    };
                    let new_ep = builder
                        .secret_key(secret)
                        .alpns(alpns)
                        .bind()
                        .await
                        .context("failed to start healed Android iroh endpoint")
                        .map_err(HealError::Transient)?;
                    let mut setup = SetupEndpoint {
                        endpoint: Some(new_ep.clone()),
                        shutdown_timeout,
                        cleanup: heal_cleanup.clone(),
                    };
                    if let Some(tracker) = &heal_cleanup {
                        tracker.register_since(&new_ep, since);
                    }
                    let result = timeout(connect_timeout, async {
                        let connection = new_ep
                            .connect_with_opts(
                                address,
                                policy_alpn(relay_policy),
                                if relay_policy == RelayPolicy::Mixed {
                                    ConnectOptions::new().with_additional_alpns(vec![ALPN.to_vec()])
                                } else {
                                    ConnectOptions::new()
                                },
                            )
                            .await
                            .context("failed to reconnect to the paired host")
                            .map_err(HealError::Transient)?
                            .await
                            .context("failed to reconnect to the paired host")
                            .map_err(HealError::Transient)?;
                        let (mut send, mut recv) = match connection.open_bi().await {
                            Ok(streams) => streams,
                            Err(error) => {
                                return Err(classify_heal_control_rejection(
                                    &error.into(),
                                    &connection,
                                )
                                .await)
                            }
                        };
                        // Never replay a single-use pairing code during self-heal.
                        let hello =
                            encode_wire(&Wire::Hello { name }).map_err(HealError::Rejected)?;
                        if let Err(error) = write_line(&mut send, &hello).await {
                            return Err(classify_heal_control_rejection(&error, &connection).await);
                        }
                        // The host can replace the old session as soon as it accepts this Hello.
                        hello_sent.store(true, Ordering::Release);
                        let line = match read_line_bounded(&mut recv, MAX_LINE).await {
                            Ok(line) => line,
                            Err(error) => {
                                return Err(
                                    classify_heal_control_rejection(&error, &connection).await
                                );
                            }
                        };
                        let response = decode_wire(&line).map_err(HealError::Rejected)?;
                        match response {
                            Wire::HelloOk => Ok(MigratedTransport {
                                endpoint: new_ep.clone(),
                                connection,
                                control_send: send,
                                control_recv: recv,
                            }),
                            Wire::PairFail { reason } => Err(HealError::Rejected(anyhow::anyhow!(
                                "pairing failed: {}",
                                pair_fail_text(&reason)
                            ))),
                            _ => Err(HealError::Rejected(anyhow::anyhow!(
                                "host readiness response did not follow the protocol"
                            ))),
                        }
                    })
                    .await;
                    let result = match result {
                        Ok(inner) => inner,
                        Err(elapsed) => Err(HealError::Transient(anyhow::anyhow!(
                            "heal reconnect timed out: {elapsed}"
                        ))),
                    };
                    if result.is_err() {
                        let _ = timeout(shutdown_timeout, new_ep.close()).await;
                    }
                    setup.endpoint.take();
                    result
                })
            })
        };
        // Transfer shutdown ownership only after all fallible setup above has finished.
        setup.endpoint.take();
        connect_endpoint_inner(
            endpoint,
            address,
            code,
            device_name,
            options.clone(),
            cleanup,
            migration_connector,
            Some(heal_connector),
            true,
        )
        .await
    })
    .await
    .context("Android iroh connection timed out")?
}

/// Connect through an explicit endpoint for isolated direct-path tests.
/// The endpoint is consumed by the session; no caller may reuse it afterwards.
pub async fn connect_endpoint(
    endpoint: Endpoint,
    peer: EndpointAddr,
    code: Option<&str>,
    device_name: &str,
    options: TransportOptions,
) -> Result<AndroidTransportSession> {
    connect_endpoint_tracked(endpoint, peer, code, device_name, options, None).await
}

#[cfg(test)]
async fn connect_endpoint_with_migrator(
    endpoint: Endpoint,
    peer: EndpointAddr,
    code: Option<&str>,
    device_name: &str,
    options: TransportOptions,
    migration_connector: MigrationConnector,
) -> Result<AndroidTransportSession> {
    connect_endpoint_inner(
        endpoint,
        peer,
        code,
        device_name,
        options,
        None,
        Some(migration_connector),
        None,
        false,
    )
    .await
}

#[cfg(test)]
async fn connect_endpoint_with_healer(
    endpoint: Endpoint,
    peer: EndpointAddr,
    code: Option<&str>,
    device_name: &str,
    options: TransportOptions,
    heal_connector: HealConnector,
) -> Result<AndroidTransportSession> {
    connect_endpoint_inner(
        endpoint,
        peer,
        code,
        device_name,
        options,
        None,
        None,
        Some(heal_connector),
        false,
    )
    .await
}

async fn connect_endpoint_tracked(
    endpoint: Endpoint,
    peer: EndpointAddr,
    code: Option<&str>,
    device_name: &str,
    options: TransportOptions,
    tracked: Option<EndpointCleanup>,
) -> Result<AndroidTransportSession> {
    if let Some(tracker) = &tracked {
        tracker.register(&endpoint);
    }
    connect_endpoint_inner(
        endpoint,
        peer,
        code,
        device_name,
        options,
        tracked,
        None,
        None,
        false,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn connect_endpoint_inner(
    endpoint: Endpoint,
    peer: EndpointAddr,
    code: Option<&str>,
    device_name: &str,
    options: TransportOptions,
    tracked: Option<EndpointCleanup>,
    migration_connector: Option<MigrationConnector>,
    heal_connector: Option<HealConnector>,
    strict_endpoint: bool,
) -> Result<AndroidTransportSession> {
    let mut cleanup = SetupEndpoint {
        endpoint: Some(endpoint.clone()),
        shutdown_timeout: options.shutdown_timeout,
        cleanup: tracked,
    };
    options.validate()?;
    if options.relay_policy != RelayPolicy::Mixed && !strict_endpoint {
        endpoint.close().await;
        bail!("strict policies require a dedicated endpoint created by connect_with_options");
    }
    validate_pairing(code, device_name)?;
    let result = timeout(options.connect_timeout, async {
        let connection = endpoint
            .connect_with_opts(
                peer.clone(),
                policy_alpn(options.relay_policy),
                if options.relay_policy == RelayPolicy::Mixed {
                    ConnectOptions::new().with_additional_alpns(vec![ALPN.to_vec()])
                } else {
                    ConnectOptions::new()
                },
            )
            .await
            .context("failed to connect to the paired host")?
            .await
            .context("failed to connect to the paired host")?;
        let (mut send, mut recv) = connection
            .open_bi()
            .await
            .context("failed to open the iroh control stream")?;
        let name = device_name.trim().to_string();
        let first = match code {
            Some(code) => Wire::Pair {
                code: code.to_string(),
                name,
            },
            None => Wire::Hello { name },
        };
        write_line(&mut send, &encode_wire(&first)?).await?;
        let response = decode_wire(&read_line_bounded(&mut recv, MAX_LINE).await?)?;
        match (code.is_some(), response) {
            (true, Wire::PairOk) | (false, Wire::HelloOk) => {}
            (_, Wire::PairFail { reason }) => bail!("pairing failed: {}", pair_fail_text(&reason)),
            _ => bail!("host readiness response did not follow the protocol"),
        }
        let listener = TcpListener::bind(("127.0.0.1", options.local_port))
            .await
            .context("the fixed Android loopback proxy port is unavailable")?;
        let port = listener.local_addr()?.port();
        let connect_listener = TcpListener::bind(("127.0.0.1", 0))
            .await
            .context("failed to bind the native HTTPS CONNECT proxy")?;
        let connect_proxy_port = connect_listener.local_addr()?.port();
        let (stop, stopped) = oneshot::channel();
        let (network_poke_tx, network_poke_rx) = watch::channel(0u64);
        let active = Arc::new(Mutex::new(ActiveTransport {
            endpoint: endpoint.clone(),
            connection: connection.clone(),
            migrating: false,
            healing: false,
            heal_hello_sent: Arc::new(AtomicBool::new(false)),
            draining: None,
        }));
        let proxy_task = tokio::spawn(own_proxy(ProxyOwner {
            listener,
            connect_listener,
            authority: peer_authority(&peer.id, port),
            active: active.clone(),
            connection,
            control_send: send,
            control_recv: recv,
            stopped,
            network_poke: network_poke_rx,
            options: options.clone(),
            migration_connector,
            heal_connector,
        }));
        Ok(AndroidTransportSession {
            active,
            network_poke: network_poke_tx,
            proxy_task: Some(proxy_task),
            stop: Some(stop),
            port,
            connect_proxy_port,
            peer: peer.id,
            shutdown_timeout: options.shutdown_timeout,
        })
    })
    .await
    .context("Android iroh connection timed out")
    .and_then(|result| result);
    if result.is_err() {
        let _ = timeout(options.shutdown_timeout, endpoint.close()).await;
    }
    cleanup.endpoint.take();
    result
}

/// Resources that share the authenticated connection and its teardown.
struct ProxyOwner<R> {
    listener: TcpListener,
    connect_listener: TcpListener,
    authority: String,
    active: Arc<Mutex<ActiveTransport>>,
    connection: Connection,
    control_send: SendStream,
    control_recv: R,
    stopped: oneshot::Receiver<()>,
    network_poke: watch::Receiver<u64>,
    options: TransportOptions,
    migration_connector: Option<MigrationConnector>,
    heal_connector: Option<HealConnector>,
}

enum ControlReader<R> {
    Initial(R),
    Migrated(RecvStream),
}

impl<R: AsyncRead + Unpin> AsyncRead for ControlReader<R> {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &mut tokio::io::ReadBuf<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        match self.get_mut() {
            Self::Initial(reader) => Pin::new(reader).poll_read(cx, buf),
            Self::Migrated(reader) => Pin::new(reader).poll_read(cx, buf),
        }
    }
}

async fn read_next_control<R: AsyncRead + Unpin>(mut recv: R) -> (R, Result<String>) {
    let line = read_line_bounded(&mut recv, MAX_LINE).await;
    (recv, line)
}

async fn run_heal(
    connector: HealConnector,
    hello_sent: Arc<AtomicBool>,
    fallback_url: Option<String>,
) -> std::result::Result<MigratedTransport, HealError> {
    for _ in 1..HEAL_MAX_ATTEMPTS {
        match connector(hello_sent.clone(), fallback_url.clone()).await {
            Err(HealError::Transient(_)) if !hello_sent.load(Ordering::Acquire) => {
                tokio::time::sleep(HEAL_RETRY_DELAY).await;
            }
            outcome => return outcome,
        }
    }
    connector(hello_sent, fallback_url).await
}

fn resume_live_transport(
    active: &Mutex<ActiveTransport>,
    conn_gen: &watch::Sender<u64>,
    proactive: bool,
) -> bool {
    let mut state = active.lock().unwrap_or_else(|error| error.into_inner());
    if !proactive
        || state.heal_hello_sent.load(Ordering::Acquire)
        || state.connection.close_reason().is_some()
    {
        return false;
    }
    state.healing = false;
    drop(state);
    conn_gen.send_modify(|v| *v = v.wrapping_add(1));
    true
}

async fn own_proxy<R: AsyncRead + Unpin>(owner: ProxyOwner<R>) {
    run_proxy(owner, false).await;
}

async fn run_proxy<R: AsyncRead + Unpin>(owner: ProxyOwner<R>, start_proactive: bool) {
    let ProxyOwner {
        listener,
        connect_listener,
        authority,
        active,
        connection: mut active_conn,
        control_send: mut active_control_send,
        control_recv,
        mut stopped,
        mut network_poke,
        options,
        migration_connector,
        heal_connector,
    } = owner;
    let configured_relays: Vec<RelayUrl> = options
        .relay_urls
        .iter()
        .filter_map(|url| url.parse::<RelayUrl>().ok())
        .collect();
    let mut relay_map = if configured_relays.len() >= 2 {
        iroh::RelayMap::try_from_iter(options.relay_urls.iter().map(String::as_str)).ok()
    } else {
        None
    };
    let (mut active_endpoint, hello_sent) = {
        let state = active.lock().unwrap_or_else(|error| error.into_inner());
        (state.endpoint.clone(), state.heal_hello_sent.clone())
    };
    let mut home_status = active_endpoint.home_relay_status();
    let mut had_connected_home = home_status.get().iter().any(|status| status.is_connected());
    let mut home_drop_deadline: Option<tokio::time::Instant> = None;
    let mut relay_cursor = 0;
    let mut poke_alive = true;
    let (conn_gen_tx, _conn_gen_rx) = watch::channel(0u64);
    let mut children = JoinSet::new();
    let mut draining = JoinSet::new();
    let mut old_control = None;
    let mut active_migration: Option<JoinHandle<Result<MigratedTransport>>> = None;
    let mut heal_task = None;
    let mut heal_is_proactive = false;
    let mut heal_conn_closed = false;
    let mut fallback_url = None;
    let mut conn_replaced = false;
    let mut control_done = false;
    let control = read_next_control(ControlReader::Initial(control_recv));
    tokio::pin!(control);
    let start_heal = |fallback_url: Option<String>| {
        let connector = heal_connector.clone()?;
        active
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .healing = true;
        // The owner polls the future directly, so cancelling it drops the setup guard.
        hello_sent.store(false, Ordering::Release);
        Some(Box::pin(timeout(
            HEAL_BUDGET,
            run_heal(connector, hello_sent.clone(), fallback_url),
        )))
    };
    if start_proactive {
        heal_task = start_heal(fallback_url.clone());
        heal_is_proactive = heal_task.is_some();
    }
    loop {
        tokio::select! {
            _ = &mut stopped => break,
            _ = active_conn.closed(), if !conn_replaced && !heal_conn_closed => {
                let reason = active_conn.close_reason();
                if active_migration.is_some() && is_replaced_close(reason.as_ref()) {
                    conn_replaced = true;
                } else if is_revoked_close(reason.as_ref())
                    || (is_replaced_close(reason.as_ref()) && !hello_sent.load(Ordering::Acquire))
                {
                    // Only a heal that sent Hello can account for a replacement.
                    break;
                } else if active_migration.is_none() {
                    heal_is_proactive = false;
                    if heal_task.is_none() {
                        heal_task = start_heal(fallback_url.clone());
                    }
                    if heal_task.is_none() {
                        break;
                    }
                    heal_conn_closed = true;
                } else {
                    break;
                }
            }
            updated = home_status.updated() => {
                if let Ok(statuses) = updated {
                    let connected_now = statuses.iter().any(|status| status.is_connected());
                    if had_connected_home && !connected_now {
                        if !has_healthy_direct_path(&active_conn) {
                            poke_alternate_relay(
                                &active_endpoint,
                                &configured_relays,
                                relay_map.as_ref(),
                                &statuses,
                                &mut relay_cursor,
                            )
                            .await;
                            home_drop_deadline =
                                Some(tokio::time::Instant::now() + HOME_RELAY_DROP_GRACE);
                        }
                    } else if connected_now {
                        home_drop_deadline = None;
                        if resume_live_transport(&active, &conn_gen_tx, heal_is_proactive) {
                            heal_task = None;
                            heal_is_proactive = false;
                        }
                    }
                    had_connected_home = connected_now;
                }
            }
            _ = async {
                match home_drop_deadline {
                    Some(deadline) => tokio::time::sleep_until(deadline).await,
                    None => std::future::pending().await,
                }
            }, if home_drop_deadline.is_some() => {
                home_drop_deadline = None;
                let statuses = home_status.get();
                let connected_now = statuses.iter().any(|status| status.is_connected());
                if !connected_now
                    && !has_healthy_direct_path(&active_conn)
                    && active_migration.is_none()
                    && heal_task.is_none()
                    && active_conn.close_reason().is_none()
                    && !conn_replaced
                {
                    heal_task = start_heal(fallback_url.clone());
                    heal_is_proactive = heal_task.is_some();
                }
            }
            changed = network_poke.changed(), if poke_alive => {
                if changed.is_err() {
                    poke_alive = false;
                    continue;
                }
                if !has_healthy_direct_path(&active_conn) {
                    let statuses = home_status.get();
                    poke_alternate_relay(
                        &active_endpoint,
                        &configured_relays,
                        relay_map.as_ref(),
                        &statuses,
                        &mut relay_cursor,
                    )
                    .await;
                    if !statuses.iter().any(|status| status.is_connected())
                        && home_drop_deadline.is_none()
                        && heal_task.is_none()
                        && active_migration.is_none()
                    {
                        home_drop_deadline =
                            Some(tokio::time::Instant::now() + HOME_RELAY_DROP_GRACE);
                    }
                }
            }
            (recv, result) = &mut control, if !control_done => {
                match result {
                    Ok(line) => {
                        if active_conn.alpn() == ALPN_V1 {
                            if let Ok(Wire::RelayMigrate { relay_url }) = decode_wire(&line) {
                                control.set(read_next_control(recv));
                                if fallback_url.is_none()
                                    && active_migration.is_none()
                                    && heal_task.is_none()
                                {
                                    if let Some(connector) = migration_connector.clone() {
                                        active
                                            .lock()
                                            .unwrap_or_else(|error| error.into_inner())
                                            .migrating = true;
                                        fallback_url = Some(relay_url.clone());
                                        active_migration = Some(tokio::spawn(connector(relay_url)));
                                    }
                                }
                                continue;
                            }
                        }
                        if conn_replaced {
                            control_done = true;
                        } else {
                            break;
                        }
                    }
                    Err(_) => {
                        if conn_replaced || active_migration.is_some() {
                            control_done = true;
                        } else if let Some(reason) = active_conn.close_reason() {
                            if is_revoked_close(Some(&reason))
                                || (is_replaced_close(Some(&reason)) && !hello_sent.load(Ordering::Acquire))
                            {
                                break;
                            }
                            heal_is_proactive = false;
                            if heal_task.is_none() {
                                heal_task = start_heal(fallback_url.clone());
                            }
                            if heal_task.is_none() {
                                break;
                            }
                            heal_conn_closed = true;
                            control_done = true;
                        } else {
                            break;
                        }
                    }
                }
            }
            migration_result = async {
                match active_migration.as_mut() {
                    Some(task) => task.await,
                    None => std::future::pending().await,
                }
            }, if active_migration.is_some() => {
                active_migration = None;
                match migration_result {
                    Ok(Ok(migrated)) => {
                        // The fallback endpoint uses only the default n0 pool.
                        relay_map = None;
                        active_conn = migrated.connection.clone();
                        old_control = Some(std::mem::replace(&mut active_control_send, migrated.control_send));
                        control.set(read_next_control(ControlReader::Migrated(
                            migrated.control_recv,
                        )));
                        conn_replaced = false;
                        control_done = false;
                        heal_conn_closed = false;
                        draining = std::mem::take(&mut children);
                        active_endpoint = migrated.endpoint.clone();
                        home_status = active_endpoint.home_relay_status();
                        had_connected_home = home_status.get().iter().any(|status| status.is_connected());
                        home_drop_deadline = None;
                        let mut state = active.lock().unwrap_or_else(|error| error.into_inner());
                        state.migrating = false;
                        state.connection = migrated.connection;
                        state.draining = Some(std::mem::replace(&mut state.endpoint, migrated.endpoint));
                        drop(state);
                        conn_gen_tx.send_modify(|v| *v = v.wrapping_add(1));
                    }
                    _ => {
                        fallback_url = None;
                        active
                            .lock()
                            .unwrap_or_else(|error| error.into_inner())
                            .migrating = false;
                        if conn_replaced || control_done {
                            break;
                        }
                    }
                }
            }
            heal_result = async { heal_task.as_mut().unwrap().await }, if heal_task.is_some() => {
                heal_task = None;
                let proactive = std::mem::take(&mut heal_is_proactive);
                let reason = active_conn.close_reason();
                if is_revoked_close(reason.as_ref())
                    || (is_replaced_close(reason.as_ref()) && !hello_sent.load(Ordering::Acquire))
                {
                    break;
                }
                match heal_result {
                    Ok(Ok(healed)) => {
                        let old_conn = std::mem::replace(&mut active_conn, healed.connection.clone());
                        active_control_send = healed.control_send;
                        control.set(read_next_control(ControlReader::Migrated(
                            healed.control_recv,
                        )));
                        conn_replaced = false;
                        control_done = false;
                        heal_conn_closed = false;
                        active_endpoint = healed.endpoint.clone();
                        home_status = active_endpoint.home_relay_status();
                        had_connected_home = home_status.get().iter().any(|status| status.is_connected());
                        home_drop_deadline = None;
                        let old_ep = {
                            let mut state = active.lock().unwrap_or_else(|error| error.into_inner());
                            state.healing = false;
                            hello_sent.store(false, Ordering::Release);
                            state.connection = healed.connection;
                            std::mem::replace(&mut state.endpoint, healed.endpoint)
                        };
                        conn_gen_tx.send_modify(|v| *v = v.wrapping_add(1));
                        if old_conn.close_reason().is_none() {
                            old_conn.close(0u8.into(), b"healed");
                        }
                        let shutdown_timeout = options.shutdown_timeout;
                        tokio::spawn(async move {
                            let _ = timeout(shutdown_timeout, old_ep.close()).await;
                        });
                    }
                    Ok(Err(HealError::Rejected(_))) => break,
                    Ok(Err(HealError::Transient(_))) | Err(_) => {
                        if !resume_live_transport(&active, &conn_gen_tx, proactive) {
                            break;
                        }
                    }
                }
            }
            Some(_) = children.join_next(), if !children.is_empty() => {},
            _ = draining.join_next(), if old_control.is_some() => {
                if draining.is_empty() {
                    drop(old_control.take());
                    let endpoint = active.lock().unwrap_or_else(|error| error.into_inner()).draining.take();
                    drop(SetupEndpoint { endpoint, shutdown_timeout: options.shutdown_timeout, cleanup: None });
                }
            }
            accepted = listener.accept(), if children.len() + draining.len() < options.max_proxy_streams => {
                let Ok((mut tcp, _)) = accepted else { break };
                let active = active.clone();
                let conn_gen = conn_gen_tx.subscribe();
                let budget = options.stream_open_timeout;
                children.spawn(async move {
                    forward_socket(&mut tcp, active, conn_gen, budget, None).await;
                });
            }
            accepted = connect_listener.accept(), if children.len() + draining.len() < options.max_proxy_streams => {
                let Ok((mut tcp, _)) = accepted else { break };
                let active = active.clone();
                let conn_gen = conn_gen_tx.subscribe();
                let budget = options.stream_open_timeout;
                let authority = authority.clone();
                children.spawn(async move {
                    forward_socket(&mut tcp, active, conn_gen, budget, Some(&authority)).await;
                });
            }
        }
    }
    drop(listener);
    drop(connect_listener);
    drop(active_control_send);
    drop(conn_gen_tx);
    if let Some(task) = active_migration.take() {
        task.abort();
        let _ = task.await;
    }
    drop(heal_task);
    let old_endpoint = {
        let mut state = active.lock().unwrap_or_else(|error| error.into_inner());
        state.migrating = false;
        state.healing = false;
        hello_sent.store(false, Ordering::Release);
        state.draining.take()
    };
    // A local close replaces the recorded remote application-close reason.
    if active_conn.close_reason().is_none() {
        active_conn.close(0u8.into(), b"control ended");
    }
    children.abort_all();
    draining.abort_all();
    while children.join_next().await.is_some() {}
    while draining.join_next().await.is_some() {}
    drop(old_control);
    if let Some(old) = old_endpoint {
        let _ = timeout(options.shutdown_timeout, old.close()).await;
    }
}

async fn forward_socket(
    tcp: &mut TcpStream,
    active: Arc<Mutex<ActiveTransport>>,
    mut conn_gen: watch::Receiver<u64>,
    budget: Duration,
    authority: Option<&str>,
) {
    let opened = timeout(budget, async {
        if let Some(authority) = authority {
            if !read_connect_head(tcp, authority).await? {
                tcp.write_all(
                    b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                )
                .await?;
                bail!("CONNECT authority rejected")
            }
        }
        let connection = loop {
            let (is_healing, conn) = {
                let state = active.lock().unwrap_or_else(|error| error.into_inner());
                (state.healing, state.connection.clone())
            };
            if !is_healing {
                break conn;
            }
            if conn_gen.changed().await.is_err() {
                bail!("transport closed while healing");
            }
        };
        let (mut send, recv) = connection.open_bi().await?;
        write_line(&mut send, &encode_wire(&Wire::Proxy)?).await?;
        if authority.is_some() {
            tcp.write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")
                .await?;
        }
        Ok::<_, anyhow::Error>((connection, send, recv))
    })
    .await;
    if let Ok(Ok((connection, send, recv))) = opened {
        let mut stream = tokio::io::join(recv, send);
        if copy_bidirectional(tcp, &mut stream).await.is_ok() {
            // Keep the old endpoint alive until QUIC acknowledges the final bytes,
            // bounded so teardown never stalls on a dead path.
            let send = stream.into_inner().1;
            tokio::select! {
                _ = timeout(SEND_STOPPED_TIMEOUT, send.stopped()) => {}
                _ = connection.closed() => {}
            }
        }
    }
}

async fn read_connect_head(tcp: &mut TcpStream, authority: &str) -> Result<bool> {
    let mut bytes = Vec::with_capacity(512);
    // Read only the header bytes; pipelined TLS bytes must remain in the socket.
    while bytes.len() < 8192 {
        bytes.push(tcp.read_u8().await?);
        if bytes.ends_with(b"\r\n\r\n") {
            let Ok(head) = std::str::from_utf8(&bytes) else {
                return Ok(false);
            };
            return Ok(accepts_connect_head(head, authority));
        }
    }
    Ok(false)
}

fn accepts_connect_head(head: &str, authority: &str) -> bool {
    let Some(head) = head.strip_suffix("\r\n\r\n") else {
        return false;
    };
    let mut lines = head.split("\r\n");
    if lines.next() != Some(format!("CONNECT {authority} HTTP/1.1").as_str()) {
        return false;
    }
    let mut host = false;
    for line in lines {
        let Some((name, value)) = line.split_once(':') else {
            return false;
        };
        let name = name.to_ascii_lowercase();
        let value = value.trim();
        if value.bytes().any(|byte| !(0x20..=0x7e).contains(&byte)) {
            return false;
        }
        match name.as_str() {
            "host" if !host && value == authority => host = true,
            "user-agent" | "accept" | "accept-encoding" | "accept-language" | "cache-control"
            | "pragma" => {}
            "proxy-connection" | "connection"
                if value.eq_ignore_ascii_case("keep-alive")
                    || value.eq_ignore_ascii_case("close") => {}
            _ => return false,
        }
    }
    host
}

fn peer_authority(peer: &EndpointId, port: u16) -> String {
    let hex = peer.to_string();
    format!("{}.{}.iroh.localhost:{port}", &hex[..32], &hex[32..])
}

fn validate_pairing(code: Option<&str>, name: &str) -> Result<()> {
    if code.is_some_and(|code| !is_pairing_code(code)) {
        bail!("pairing code must contain six decimal digits")
    }
    let name = name.trim();
    if name.is_empty() || name.chars().count() > 64 || name.chars().any(char::is_control) {
        bail!("device name must contain 1 to 64 characters without control characters")
    }
    Ok(())
}

fn is_pairing_code(code: &str) -> bool {
    code.len() == 6 && code.bytes().all(|byte| byte.is_ascii_digit())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    async fn endpoint() -> Endpoint {
        Endpoint::builder(presets::Minimal)
            .alpns(vec![ALPN.to_vec()])
            .bind_addr("127.0.0.1:0")
            .unwrap()
            .bind()
            .await
            .unwrap()
    }

    async fn endpoint_with_secret(secret: iroh::SecretKey, alpns: Vec<Vec<u8>>) -> Endpoint {
        Endpoint::builder(presets::Minimal)
            .secret_key(secret)
            .alpns(alpns)
            .bind_addr("127.0.0.1:0")
            .unwrap()
            .bind()
            .await
            .unwrap()
    }

    fn runtime() -> tokio::runtime::Runtime {
        tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .unwrap()
    }

    fn test_options() -> TransportOptions {
        // Select a test-specific port instead of contending for the product's fixed port.
        let reservation = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let local_port = reservation.local_addr().unwrap().port();
        drop(reservation);
        TransportOptions {
            local_port,
            connect_timeout: Duration::from_secs(5),
            ..TransportOptions::default()
        }
    }

    #[test]
    fn public_endpoint_is_not_a_strict_policy_constructor() {
        runtime().block_on(async {
            let ep = endpoint().await;
            let id = iroh::SecretKey::generate().public();
            let mut options = test_options();
            options.relay_policy = RelayPolicy::RelayOnly;
            options.relay_urls = vec!["https://relay.example.com/".into()];
            let result =
                connect_endpoint(ep.clone(), EndpointAddr::new(id), None, "phone", options).await;
            assert!(result
                .err()
                .unwrap()
                .to_string()
                .contains("dedicated endpoint"));
            assert!(ep.remote_info(id).await.is_none());
        });
    }

    #[test]
    fn proxy_port_is_fixed_and_cannot_silently_select_a_different_origin() {
        assert_eq!(TransportOptions::default().local_port, 25_443);
        assert!(TransportOptions {
            local_port: 0,
            ..TransportOptions::default()
        }
        .validate()
        .is_err());
    }

    #[test]
    fn relay_urls_are_validated_before_networking() {
        assert!(TransportOptions {
            relay_urls: vec!["https://relay.saya.work/".into()],
            ..TransportOptions::default()
        }
        .validate()
        .is_ok());
        for invalid in [
            "http://relay.saya.work/",
            "https://user@relay.saya.work/",
            "https://relay.saya.work/path",
            "https://relay.saya.work/?query=1",
            "not-a-url",
        ] {
            assert!(
                TransportOptions {
                    relay_urls: vec![invalid.into()],
                    ..TransportOptions::default()
                }
                .validate()
                .is_err(),
                "{invalid} should be rejected"
            );
        }
        assert!(TransportOptions {
            relay_urls: (0..9)
                .map(|index| format!("https://relay{index}.example.com/"))
                .collect(),
            ..TransportOptions::default()
        }
        .validate()
        .is_err());
    }

    #[test]
    fn pairing_and_budget_inputs_are_checked_before_networking() {
        assert!(validate_pairing(Some("123456"), " phone ").is_ok());
        assert!(validate_pairing(Some("１２３４５６"), "phone").is_err());
        assert!(validate_pairing(None, "  ").is_err());
        assert!(validate_pairing(None, "bad\nname").is_err());
        assert!(validate_pairing(None, &"x".repeat(65)).is_err());
        assert!(TransportOptions {
            max_proxy_streams: 0,
            ..TransportOptions::default()
        }
        .validate()
        .is_err());
    }

    #[test]
    fn only_exact_authenticated_revocation_code_and_reason_mean_removed() {
        let close = |code: u8, reason: &[u8]| {
            ConnectionError::ApplicationClosed(iroh::endpoint::ApplicationClose {
                error_code: code.into(),
                reason: reason.to_vec().into(),
            })
        };
        assert_eq!(
            transport_status(Some(close(1, b"revoked")), false),
            TransportStatus::Revoked
        );
        assert_eq!(
            transport_status(Some(close(0, b"revoked")), false),
            TransportStatus::Disconnected
        );
        assert_eq!(
            transport_status(Some(close(1, b"replaced")), false),
            TransportStatus::Disconnected
        );
        assert_eq!(
            transport_status(Some(ConnectionError::LocallyClosed), false),
            TransportStatus::Disconnected
        );
        assert_eq!(transport_status(None, true), TransportStatus::Disconnected);
        assert_eq!(transport_status(None, false), TransportStatus::Ready);
    }

    #[test]
    fn real_quic_host_revocation_remains_distinct_from_a_network_disconnect() {
        runtime().block_on(async {
            let host = endpoint().await;
            let address = host.addr();
            let (revoke, revoked) = oneshot::channel();
            let (close_observed, observation) = oneshot::channel();
            let serving = tokio::spawn(async move {
                let connection = host.accept().await.unwrap().await.unwrap();
                let (mut send, mut recv) = connection.accept_bi().await.unwrap();
                read_line_bounded(&mut recv, MAX_LINE).await.unwrap();
                write_line(&mut send, &encode_wire(&Wire::HelloOk).unwrap())
                    .await
                    .unwrap();
                revoked.await.unwrap();
                connection.close(1u8.into(), b"revoked");
                // Host shutdown is not part of device revocation.
                let _ = observation.await;
                host.close().await;
            });
            let mut session =
                connect_endpoint(endpoint().await, address, None, "phone", test_options())
                    .await
                    .unwrap();
            assert_eq!(session.status(), TransportStatus::Ready);
            revoke.send(()).unwrap();
            let active_conn = session.active.lock().unwrap().connection.clone();
            let observed = timeout(Duration::from_secs(5), active_conn.closed()).await;
            let mut proxy_owner = session.proxy_task.take().unwrap();
            let owner_finished = timeout(Duration::from_secs(5), &mut proxy_owner).await;
            if owner_finished.is_err() {
                proxy_owner.abort();
                let _ = proxy_owner.await;
            }
            let status = session.status();
            let _ = close_observed.send(());
            session.close().await;
            let served = timeout(Duration::from_secs(5), serving).await;
            let observed = observed.unwrap();
            eprintln!(
                "revocation observed before Host teardown: close={observed:?}, status={status:?}"
            );
            assert!(matches!(observed, ConnectionError::ApplicationClosed(close)
                if close.error_code == 1u8.into() && close.reason.as_ref() == b"revoked"));
            assert_eq!(status, TransportStatus::Revoked);
            owner_finished.unwrap().unwrap();
            served.unwrap().unwrap();
        });
    }

    #[test]
    fn real_quic_control_eof_before_revocation_remains_disconnected() {
        runtime().block_on(async {
            let host = endpoint().await;
            let address = host.addr();
            let (finish_control, finish) = oneshot::channel();
            let (close_observed, observation) = oneshot::channel();
            let serving = tokio::spawn(async move {
                let connection = host.accept().await.unwrap().await.unwrap();
                let (mut send, mut recv) = connection.accept_bi().await.unwrap();
                read_line_bounded(&mut recv, MAX_LINE).await.unwrap();
                write_line(&mut send, &encode_wire(&Wire::HelloOk).unwrap())
                    .await
                    .unwrap();
                finish.await.unwrap();
                send.finish().unwrap();
                let _ = observation.await;
                let reason = timeout(Duration::from_secs(5), connection.closed()).await;
                connection.close(1u8.into(), b"revoked");
                host.close().await;
                reason.unwrap()
            });
            let session =
                connect_endpoint(endpoint().await, address, None, "phone", test_options())
                    .await
                    .unwrap();
            assert_eq!(session.status(), TransportStatus::Ready);
            finish_control.send(()).unwrap();
            let active_conn = session.active.lock().unwrap().connection.clone();
            let observed = timeout(Duration::from_secs(5), active_conn.closed()).await;
            let status = session.status();
            let _ = close_observed.send(());
            session.close().await;
            let served = timeout(Duration::from_secs(5), serving).await;
            let observed = observed.unwrap();
            let host_reason = served.unwrap().unwrap();
            eprintln!(
                "control EOF before revocation: phone={observed:?}, host={host_reason:?}, status={status:?}"
            );
            assert!(matches!(observed, ConnectionError::LocallyClosed));
            assert_eq!(status, TransportStatus::Disconnected);
        });
    }

    #[test]
    fn connect_proxy_accepts_only_its_exact_peer_authority_without_bodies() {
        let peer = iroh::SecretKey::generate().public();
        let authority = peer_authority(&peer, DEFAULT_PROXY_PORT);
        let head = format!("CONNECT {authority} HTTP/1.1\r\nHost: {authority}\r\nUser-Agent: Java/17\r\nProxy-Connection: keep-alive\r\n\r\n");
        assert!(accepts_connect_head(&head, &authority));
        assert!(accepts_connect_head(
            &head.replace("Proxy-Connection: keep-alive", "Connection: close"),
            &authority
        ));
        assert!(accepts_connect_head(
            &head.replace("Proxy-Connection: keep-alive", "Proxy-Connection: close"),
            &authority
        ));
        assert!(!accepts_connect_head(
            &head.replace("Proxy-Connection: keep-alive", "Connection: upgrade"),
            &authority
        ));
        assert!(!accepts_connect_head(
            &head.replace("CONNECT", "GET"),
            &authority
        ));
        assert!(!accepts_connect_head(
            &head.replace(&authority, "example.com:443"),
            &authority
        ));
        assert!(!accepts_connect_head(
            &head.replace("User-Agent: Java/17", "Content-Length: 1"),
            &authority
        ));
        assert!(!accepts_connect_head(
            &head.replace("User-Agent: Java/17", &format!("Host: {authority}")),
            &authority
        ));
        assert!(!accepts_connect_head(
            &head.replace("User-Agent: Java/17", "Transfer-Encoding: chunked"),
            &authority
        ));
        for header in [
            "Accept-Encoding: gzip, deflate",
            "Accept-Language: en-US,en;q=0.9",
            "Cache-Control: no-cache",
            "Pragma: no-cache",
        ] {
            assert!(
                accepts_connect_head(&head.replace("User-Agent: Java/17", header), &authority),
                "expected {header} to be accepted"
            );
        }
        assert!(!accepts_connect_head(
            &head.replace("User-Agent: Java/17", "User-Agent: bad\x07value"),
            &authority
        ));
    }

    #[test]
    fn native_connect_proxy_rejects_other_destinations_and_preserves_tls_bytes() {
        runtime().block_on(async {
            let host = endpoint().await;
            let address = host.addr();
            let serving = tokio::spawn(async move {
                let connection = host.accept().await.unwrap().await.unwrap();
                let (mut control_send, mut control_recv) = connection.accept_bi().await.unwrap();
                read_line_bounded(&mut control_recv, MAX_LINE)
                    .await
                    .unwrap();
                write_line(&mut control_send, &encode_wire(&Wire::HelloOk).unwrap())
                    .await
                    .unwrap();
                // The invalid CONNECT must not have opened an iroh proxy stream.
                let (mut send, mut recv) = connection.accept_bi().await.unwrap();
                assert!(matches!(
                    decode_wire(&read_line_bounded(&mut recv, MAX_LINE).await.unwrap()).unwrap(),
                    Wire::Proxy
                ));
                let mut tls = [0; 6];
                recv.read_exact(&mut tls).await.unwrap();
                assert_eq!(tls, [0x16, 3, 3, 0, 1, 0xff]);
                send.write_all(&tls).await.unwrap();
                timeout(Duration::from_secs(5), connection.closed())
                    .await
                    .unwrap();
                host.close().await;
            });
            let session =
                connect_endpoint(endpoint().await, address, None, "phone", test_options())
                    .await
                    .unwrap();
            let proxy = format!("127.0.0.1:{}", session.connect_proxy_port);
            let mut rejected = tokio::net::TcpStream::connect(&proxy).await.unwrap();
            rejected
                .write_all(b"CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n")
                .await
                .unwrap();
            let mut denied = Vec::new();
            timeout(Duration::from_secs(5), rejected.read_to_end(&mut denied))
                .await
                .unwrap()
                .unwrap();
            assert!(denied.starts_with(b"HTTP/1.1 403"));
            let mut tcp = tokio::net::TcpStream::connect(&proxy).await.unwrap();
            let authority = session.https_authority();
            let mut bytes =
                format!("CONNECT {authority} HTTP/1.1\r\nHost: {authority}\r\n\r\n").into_bytes();
            bytes.extend_from_slice(&[0x16, 3, 3, 0, 1, 0xff]);
            tcp.write_all(&bytes).await.unwrap();
            let expected = b"HTTP/1.1 200 Connection Established\r\n\r\n";
            let mut response = vec![0; expected.len() + 6];
            timeout(Duration::from_secs(5), tcp.read_exact(&mut response))
                .await
                .unwrap()
                .unwrap();
            assert_eq!(&response[..expected.len()], expected);
            assert_eq!(&response[expected.len()..], &[0x16, 3, 3, 0, 1, 0xff]);
            session.close().await;
            assert!(tokio::net::TcpStream::connect(proxy).await.is_err());
            timeout(Duration::from_secs(5), serving)
                .await
                .unwrap()
                .unwrap();
        });
    }

    #[test]
    fn incomplete_native_connect_header_releases_its_stream_slot_on_budget() {
        runtime().block_on(async {
            let host = endpoint().await;
            let address = host.addr();
            let serving = tokio::spawn(async move {
                let connection = host.accept().await.unwrap().await.unwrap();
                let (mut send, mut recv) = connection.accept_bi().await.unwrap();
                read_line_bounded(&mut recv, MAX_LINE).await.unwrap();
                write_line(&mut send, &encode_wire(&Wire::HelloOk).unwrap())
                    .await
                    .unwrap();
                timeout(Duration::from_secs(5), connection.closed())
                    .await
                    .unwrap();
                host.close().await;
            });
            let options = TransportOptions {
                stream_open_timeout: Duration::from_millis(100),
                ..test_options()
            };
            let session = connect_endpoint(endpoint().await, address, None, "phone", options)
                .await
                .unwrap();
            let mut tcp = tokio::net::TcpStream::connect(("127.0.0.1", session.connect_proxy_port))
                .await
                .unwrap();
            tcp.write_all(b"CONNECT ").await.unwrap();
            let mut byte = [0];
            assert!(matches!(
                timeout(Duration::from_secs(5), tcp.read(&mut byte))
                    .await
                    .unwrap(),
                Ok(0) | Err(_)
            ));
            session.close().await;
            timeout(Duration::from_secs(5), serving)
                .await
                .unwrap()
                .unwrap();
        });
    }

    #[test]
    fn hello_readiness_control_lifetime_proxy_and_close_use_real_quic() {
        runtime().block_on(async {
            let host = endpoint().await;
            let address = host.addr();
            let (proxy_seen, proxy_seen_rx) = oneshot::channel();
            let (control_held, control_held_rx) = oneshot::channel();
            let serving = tokio::spawn(async move {
                let connection = host.accept().await.unwrap().await.unwrap();
                let (mut send, mut recv) = connection.accept_bi().await.unwrap();
                assert!(matches!(decode_wire(&read_line_bounded(&mut recv, MAX_LINE).await.unwrap()).unwrap(), Wire::Hello { name } if name == "phone"));
                write_line(&mut send, &encode_wire(&Wire::HelloOk).unwrap()).await.unwrap();
                let (mut proxy_send, mut proxy_recv) = timeout(Duration::from_secs(5), connection.accept_bi()).await.unwrap().unwrap();
                assert!(matches!(decode_wire(&read_line_bounded(&mut proxy_recv, MAX_LINE).await.unwrap()).unwrap(), Wire::Proxy));
                let mut body = [0; 6];
                proxy_recv.read_exact(&mut body).await.unwrap();
                assert_eq!(body, [0x16, 3, 3, 0, 1, 0xff]);
                proxy_send.write_all(&body).await.unwrap();
                proxy_seen.send(()).unwrap();
                // connect() has returned, but its first control stream must remain alive.
                assert!(timeout(Duration::from_millis(100), recv.read_u8()).await.is_err());
                control_held.send(()).unwrap();
                timeout(Duration::from_secs(5), connection.closed()).await.unwrap();
                host.close().await;
            });
            let session = connect_endpoint(endpoint().await, address, None, "phone", test_options()).await.unwrap();
            let local = format!("127.0.0.1:{}", session.port);
            let mut tcp = tokio::net::TcpStream::connect(&local).await.unwrap();
            tcp.write_all(&[0x16, 3, 3, 0, 1, 0xff]).await.unwrap();
            let mut reply = [0; 6];
            timeout(Duration::from_secs(5), tcp.read_exact(&mut reply)).await.unwrap().unwrap();
            assert_eq!(reply, [0x16, 3, 3, 0, 1, 0xff]);
            proxy_seen_rx.await.unwrap();
            assert!(!session.is_closed());
            control_held_rx.await.unwrap();
            session.close().await;
            assert!(tokio::net::TcpStream::connect(local).await.is_err());
            timeout(Duration::from_secs(5), serving).await.unwrap().unwrap();
        });
    }

    #[test]
    fn host_control_eof_closes_accepted_proxy_children_and_listener() {
        runtime().block_on(async {
            let host = endpoint().await;
            let address = host.addr();
            let (finish_control, finish_control_rx) = oneshot::channel();
            let serving = tokio::spawn(async move {
                let connection = host.accept().await.unwrap().await.unwrap();
                let (mut send, mut recv) = connection.accept_bi().await.unwrap();
                assert!(matches!(
                    decode_wire(&read_line_bounded(&mut recv, MAX_LINE).await.unwrap()).unwrap(),
                    Wire::Pair { .. }
                ));
                write_line(&mut send, &encode_wire(&Wire::PairOk).unwrap())
                    .await
                    .unwrap();
                let (_proxy_send, mut proxy_recv) = connection.accept_bi().await.unwrap();
                read_line_bounded(&mut proxy_recv, MAX_LINE).await.unwrap();
                finish_control_rx.await.unwrap();
                send.finish().unwrap();
                timeout(Duration::from_secs(5), connection.closed())
                    .await
                    .unwrap();
                host.close().await;
            });
            let session = connect_endpoint(
                endpoint().await,
                address,
                Some("123456"),
                "phone",
                test_options(),
            )
            .await
            .unwrap();
            let local = format!("127.0.0.1:{}", session.port);
            let mut tcp = tokio::net::TcpStream::connect(&local).await.unwrap();
            tcp.write_all(b"keep-open").await.unwrap();
            finish_control.send(()).unwrap();
            let mut byte = [0];
            let read = timeout(Duration::from_secs(5), tcp.read(&mut byte))
                .await
                .unwrap();
            assert!(matches!(read, Ok(0) | Err(_)));
            timeout(Duration::from_secs(5), serving)
                .await
                .unwrap()
                .unwrap();
            assert!(session.is_closed());
            assert!(tokio::net::TcpStream::connect(local).await.is_err());
            session.close().await;
        });
    }

    #[test]
    fn occupied_fixed_port_does_not_fall_back_to_another_origin() {
        runtime().block_on(async {
            let host = endpoint().await;
            let address = host.addr();
            let occupied = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let options = TransportOptions {
                local_port: occupied.local_addr().unwrap().port(),
                ..test_options()
            };
            let serving = tokio::spawn(async move {
                let connection = host.accept().await.unwrap().await.unwrap();
                let (mut send, mut recv) = connection.accept_bi().await.unwrap();
                read_line_bounded(&mut recv, MAX_LINE).await.unwrap();
                write_line(&mut send, &encode_wire(&Wire::HelloOk).unwrap())
                    .await
                    .unwrap();
                timeout(Duration::from_secs(5), connection.closed())
                    .await
                    .unwrap();
                host.close().await;
            });
            let result = connect_endpoint(endpoint().await, address, None, "phone", options).await;
            assert!(result
                .err()
                .unwrap()
                .to_string()
                .contains("fixed Android loopback proxy port"));
            timeout(Duration::from_secs(5), serving)
                .await
                .unwrap()
                .unwrap();
        });
    }

    #[test]
    fn missing_readiness_ack_obeys_connection_budget() {
        runtime().block_on(async {
            let host = endpoint().await;
            let address = host.addr();
            let serving = tokio::spawn(async move {
                let connection = host.accept().await.unwrap().await.unwrap();
                let (_send, mut recv) = connection.accept_bi().await.unwrap();
                read_line_bounded(&mut recv, MAX_LINE).await.unwrap();
                timeout(Duration::from_secs(5), connection.closed())
                    .await
                    .unwrap();
                host.close().await;
            });
            let options = TransportOptions {
                connect_timeout: Duration::from_secs(2),
                ..test_options()
            };
            let result = connect_endpoint(endpoint().await, address, None, "phone", options).await;
            assert!(result.err().unwrap().to_string().contains("timed out"));
            timeout(Duration::from_secs(5), serving)
                .await
                .unwrap()
                .unwrap();
        });
    }

    #[test]
    fn aborting_connect_before_readiness_closes_the_remote_connection() {
        runtime().block_on(async {
            let host = endpoint().await;
            let address = host.addr();
            let (entered, entered_rx) = oneshot::channel();
            let serving = tokio::spawn(async move {
                let connection = host.accept().await.unwrap().await.unwrap();
                let (_send, mut recv) = connection.accept_bi().await.unwrap();
                read_line_bounded(&mut recv, MAX_LINE).await.unwrap();
                entered.send(()).unwrap();
                timeout(Duration::from_secs(5), connection.closed())
                    .await
                    .unwrap();
                host.close().await;
            });
            let cleanup = EndpointCleanup::default();
            let connecting = tokio::spawn(connect_endpoint_tracked(
                endpoint().await,
                address,
                None,
                "phone",
                test_options(),
                Some(cleanup.clone()),
            ));
            timeout(Duration::from_secs(5), entered_rx)
                .await
                .unwrap()
                .unwrap();
            connecting.abort();
            assert!(matches!(connecting.await, Err(error) if error.is_cancelled()));
            timeout(Duration::from_secs(5), cleanup.finish())
                .await
                .unwrap();
            timeout(Duration::from_secs(5), serving)
                .await
                .unwrap()
                .unwrap();
        });
    }

    #[test]
    fn control_size_bound_survives_fragmented_input_and_interleaved_proxy_events() {
        use std::pin::Pin;
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::task::{Context, Poll};
        use tokio::io::ReadBuf;
        use tokio::sync::Notify;

        struct Observed {
            reader: RecvStream,
            bytes: Arc<AtomicUsize>,
            progress: Arc<Notify>,
        }
        impl AsyncRead for Observed {
            fn poll_read(
                mut self: Pin<&mut Self>,
                cx: &mut Context<'_>,
                buffer: &mut ReadBuf<'_>,
            ) -> Poll<std::io::Result<()>> {
                let before = buffer.filled().len();
                let result = Pin::new(&mut self.reader).poll_read(cx, buffer);
                let count = buffer.filled().len() - before;
                if count > 0 {
                    self.bytes.fetch_add(count, Ordering::SeqCst);
                    self.progress.notify_one();
                }
                result
            }
        }

        runtime().block_on(async {
            let host = endpoint().await;
            let client = endpoint().await;
            let accepting = tokio::spawn({
                let host = host.clone();
                async move { host.accept().await.unwrap().await.unwrap() }
            });
            let connection = client.connect(host.addr(), ALPN).await.unwrap();
            let (mut control_send, control_recv) = connection.open_bi().await.unwrap();
            write_line(
                &mut control_send,
                &encode_wire(&Wire::Hello {
                    name: "phone".into(),
                })
                .unwrap(),
            )
            .await
            .unwrap();
            let host_connection = accepting.await.unwrap();
            let (mut remote_control, mut remote_recv) = host_connection.accept_bi().await.unwrap();
            read_line_bounded(&mut remote_recv, MAX_LINE).await.unwrap();
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let local = listener.local_addr().unwrap();
            let connect_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let (_stop, stopped) = oneshot::channel();
            let bytes = Arc::new(AtomicUsize::new(0));
            let progress = Arc::new(Notify::new());
            let active = Arc::new(Mutex::new(ActiveTransport {
                endpoint: client.clone(),
                connection: connection.clone(),
                migrating: false,
                healing: false,
                heal_hello_sent: Arc::new(AtomicBool::new(false)),
                draining: None,
            }));
            let (_poke_tx, poke_rx) = watch::channel(0u64);
            let owner = tokio::spawn(own_proxy(ProxyOwner {
                listener,
                connect_listener,
                authority: peer_authority(&host.id(), local.port()),
                active,
                connection,
                control_send,
                control_recv: Observed {
                    reader: control_recv,
                    bytes: bytes.clone(),
                    progress: progress.clone(),
                },
                stopped,
                network_poke: poke_rx,
                options: test_options(),
                migration_connector: None,
                heal_connector: None,
            }));
            let fragment = vec![b'x'; MAX_LINE / 2 + 1];
            remote_control.write_all(&fragment).await.unwrap();
            timeout(Duration::from_secs(5), async {
                while bytes.load(Ordering::SeqCst) < fragment.len() {
                    progress.notified().await;
                }
            })
            .await
            .unwrap();
            // Selecting accept discards a newly-created line reader's partial buffer.
            let mut tcp = tokio::net::TcpStream::connect(local).await.unwrap();
            tcp.write_all(b"x").await.unwrap();
            let (_send, mut recv) = host_connection.accept_bi().await.unwrap();
            assert!(matches!(
                decode_wire(&read_line_bounded(&mut recv, MAX_LINE).await.unwrap()).unwrap(),
                Wire::Proxy
            ));
            remote_control.write_all(&fragment).await.unwrap();
            timeout(Duration::from_secs(5), host_connection.closed())
                .await
                .unwrap();
            timeout(Duration::from_secs(5), owner)
                .await
                .unwrap()
                .unwrap();
            assert!(tokio::net::TcpStream::connect(local).await.is_err());
            client.close().await;
            host.close().await;
        });
    }

    #[test]
    fn raw_and_native_connect_proxy_share_one_stream_quota() {
        runtime().block_on(async {
            let host = endpoint().await;
            let address = host.addr();
            let (first_opened, first_opened_rx) = oneshot::channel();
            let (quota_checked, quota_checked_rx) = oneshot::channel();
            let (second_opened, second_opened_rx) = oneshot::channel();
            let serving = tokio::spawn(async move {
                let connection = host.accept().await.unwrap().await.unwrap();
                let (mut control_send, mut control_recv) = connection.accept_bi().await.unwrap();
                read_line_bounded(&mut control_recv, MAX_LINE)
                    .await
                    .unwrap();
                write_line(&mut control_send, &encode_wire(&Wire::HelloOk).unwrap())
                    .await
                    .unwrap();
                let (mut send, mut recv) = connection.accept_bi().await.unwrap();
                read_line_bounded(&mut recv, MAX_LINE).await.unwrap();
                first_opened.send(()).unwrap();
                assert!(timeout(Duration::from_millis(100), connection.accept_bi())
                    .await
                    .is_err());
                quota_checked.send(()).unwrap();
                let _ = timeout(Duration::from_secs(5), recv.read_to_end(1024))
                    .await
                    .unwrap()
                    .unwrap();
                send.finish().unwrap();
                let (_send, mut recv) = timeout(Duration::from_secs(5), connection.accept_bi())
                    .await
                    .unwrap()
                    .unwrap();
                assert!(matches!(
                    decode_wire(&read_line_bounded(&mut recv, MAX_LINE).await.unwrap()).unwrap(),
                    Wire::Proxy
                ));
                second_opened.send(()).unwrap();
                timeout(Duration::from_secs(5), connection.closed())
                    .await
                    .unwrap();
                host.close().await;
            });
            let options = TransportOptions {
                max_proxy_streams: 1,
                ..test_options()
            };
            let session = connect_endpoint(endpoint().await, address, None, "phone", options)
                .await
                .unwrap();
            let mut first = tokio::net::TcpStream::connect(("127.0.0.1", session.port))
                .await
                .unwrap();
            first.write_all(b"first").await.unwrap();
            first_opened_rx.await.unwrap();
            let mut second =
                tokio::net::TcpStream::connect(("127.0.0.1", session.connect_proxy_port))
                    .await
                    .unwrap();
            let authority = session.https_authority();
            second
                .write_all(
                    format!("CONNECT {authority} HTTP/1.1\r\nHost: {authority}\r\n\r\n").as_bytes(),
                )
                .await
                .unwrap();
            quota_checked_rx.await.unwrap();
            drop(first);
            timeout(Duration::from_secs(5), second_opened_rx)
                .await
                .unwrap()
                .unwrap();
            session.close().await;
            timeout(Duration::from_secs(5), serving)
                .await
                .unwrap()
                .unwrap();
        });
    }

    #[test]
    fn alpn_v1_relay_migrate_hands_off_seamlessly_and_keeps_loopback_proxy_open() {
        runtime().block_on(async {
            let host_secret = iroh::SecretKey::generate();
            let primary_host =
                endpoint_with_secret(host_secret.clone(), vec![ALPN_V1.to_vec(), ALPN.to_vec()])
                    .await;
            let fallback_host =
                endpoint_with_secret(host_secret, vec![ALPN_V1.to_vec(), ALPN.to_vec()]).await;
            let primary_addr = primary_host.addr();
            let fallback_addr = fallback_host.addr();
            let (fallback_ready_tx, fallback_ready_rx) = oneshot::channel();
            let primary_task = tokio::spawn(async move {
                let connection = primary_host.accept().await.unwrap().await.unwrap();
                assert_eq!(connection.alpn(), ALPN_V1);
                let (mut control_send, mut control_recv) = connection.accept_bi().await.unwrap();
                assert!(matches!(
                    decode_wire(&read_line_bounded(&mut control_recv, MAX_LINE).await.unwrap())
                        .unwrap(),
                    Wire::Hello { name } if name == "phone"
                ));
                write_line(&mut control_send, &encode_wire(&Wire::HelloOk).unwrap())
                    .await
                    .unwrap();
                let (mut proxy_send, mut proxy_recv) = connection.accept_bi().await.unwrap();
                assert!(matches!(
                    decode_wire(&read_line_bounded(&mut proxy_recv, MAX_LINE).await.unwrap())
                        .unwrap(),
                    Wire::Proxy
                ));
                let mut req = [0; 4];
                proxy_recv.read_exact(&mut req).await.unwrap();
                assert_eq!(&req, b"ping");
                proxy_send.write_all(b"from-primary").await.unwrap();

                write_line(
                    &mut control_send,
                    &encode_wire(&Wire::RelayMigrate {
                        relay_url: "https://use1-1.relay.iroh.network./".into(),
                    })
                    .unwrap(),
                )
                .await
                .unwrap();
                // This is the same pre-migration proxy stream, not a retry.
                proxy_recv.read_exact(&mut req).await.unwrap();
                assert_eq!(&req, b"more");
                proxy_send.write_all(b"old-survives").await.unwrap();
                let mut end = [0; 1];
                assert_eq!(proxy_recv.read(&mut end).await.unwrap(), None);
                proxy_send.finish().unwrap();
                let _ = proxy_send.stopped().await;
                timeout(Duration::from_secs(15), connection.closed())
                    .await
                    .unwrap();
                primary_host.close().await;
            });
            let fallback_task = tokio::spawn(async move {
                let connection = timeout(Duration::from_secs(15), fallback_host.accept())
                    .await
                    .unwrap()
                    .unwrap()
                    .await
                    .unwrap();
                assert_eq!(connection.alpn(), ALPN_V1);
                let (mut control_send, mut control_recv) = connection.accept_bi().await.unwrap();
                assert!(matches!(
                    decode_wire(&read_line_bounded(&mut control_recv, MAX_LINE).await.unwrap())
                        .unwrap(),
                    Wire::Hello { name } if name == "phone"
                ));
                write_line(&mut control_send, &encode_wire(&Wire::HelloOk).unwrap())
                    .await
                    .unwrap();
                let _ = fallback_ready_tx.send(());
                let (mut proxy_send, mut proxy_recv) =
                    timeout(Duration::from_secs(15), connection.accept_bi())
                        .await
                        .unwrap()
                        .unwrap();
                assert!(matches!(
                    decode_wire(&read_line_bounded(&mut proxy_recv, MAX_LINE).await.unwrap())
                        .unwrap(),
                    Wire::Proxy
                ));
                let mut req = [0; 4];
                proxy_recv.read_exact(&mut req).await.unwrap();
                assert_eq!(&req, b"pong");
                proxy_send.write_all(b"from-fallback").await.unwrap();
                proxy_send.finish().unwrap();
                timeout(Duration::from_secs(15), connection.closed())
                    .await
                    .unwrap();
                fallback_host.close().await;
            });
            let migrated_url = Arc::new(Mutex::new(None::<String>));
            let migrated_url_seen = migrated_url.clone();
            let migrator: MigrationConnector = Arc::new(move |relay_url| {
                let target = fallback_addr.clone();
                let migrated_url_seen = migrated_url_seen.clone();
                Box::pin(async move {
                    *migrated_url_seen.lock().unwrap() = Some(relay_url);
                    let new_ep = Endpoint::builder(presets::Minimal)
                        .alpns(vec![ALPN_V1.to_vec(), ALPN.to_vec()])
                        .bind_addr("127.0.0.1:0")
                        .unwrap()
                        .bind()
                        .await
                        .unwrap();
                    let connection = new_ep
                        .connect_with_opts(
                            target,
                            ALPN_V1,
                            ConnectOptions::new().with_additional_alpns(vec![ALPN.to_vec()]),
                        )
                        .await
                        .unwrap()
                        .await
                        .unwrap();
                    let (mut send, mut recv) = connection.open_bi().await.unwrap();
                    write_line(
                        &mut send,
                        &encode_wire(&Wire::Hello {
                            name: "phone".into(),
                        })
                        .unwrap(),
                    )
                    .await
                    .unwrap();
                    assert!(matches!(
                        decode_wire(&read_line_bounded(&mut recv, MAX_LINE).await.unwrap())
                            .unwrap(),
                        Wire::HelloOk
                    ));
                    Ok(MigratedTransport {
                        endpoint: new_ep,
                        connection,
                        control_send: send,
                        control_recv: recv,
                    })
                })
            });
            let client_ep = endpoint_with_secret(
                iroh::SecretKey::generate(),
                vec![ALPN_V1.to_vec(), ALPN.to_vec()],
            )
            .await;
            let session = connect_endpoint_with_migrator(
                client_ep,
                primary_addr,
                None,
                "phone",
                test_options(),
                migrator,
            )
            .await
            .unwrap();
            let local = format!("127.0.0.1:{}", session.port);
            let mut tcp1 = tokio::net::TcpStream::connect(&local).await.unwrap();
            tcp1.write_all(b"ping").await.unwrap();
            let mut reply1 = [0; 12];
            timeout(Duration::from_secs(15), tcp1.read_exact(&mut reply1))
                .await
                .unwrap()
                .unwrap();
            assert_eq!(&reply1, b"from-primary");
            timeout(Duration::from_secs(15), fallback_ready_rx)
                .await
                .unwrap()
                .unwrap();
            assert_eq!(
                migrated_url.lock().unwrap().as_deref(),
                Some("https://use1-1.relay.iroh.network./")
            );
            // Wait until the swap commits on the session handle.
            timeout(Duration::from_secs(15), async {
                loop {
                    let is_migrating = session.active.lock().unwrap().migrating;
                    if !is_migrating {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            })
            .await
            .unwrap();
            assert_eq!(session.status(), TransportStatus::Ready);
            assert!(session.active.lock().unwrap().draining.is_some());
            tcp1.write_all(b"more").await.unwrap();
            let mut continued = [0; 12];
            timeout(Duration::from_secs(15), tcp1.read_exact(&mut continued))
                .await
                .unwrap()
                .unwrap();
            assert_eq!(&continued, b"old-survives");
            drop(tcp1);
            timeout(Duration::from_secs(15), async {
                while session.active.lock().unwrap().draining.is_some() {
                    tokio::task::yield_now().await;
                }
            })
            .await
            .unwrap();
            let mut tcp2 = tokio::net::TcpStream::connect(&local).await.unwrap();
            tcp2.write_all(b"pong").await.unwrap();
            let mut reply2 = [0; 13];
            timeout(Duration::from_secs(15), tcp2.read_exact(&mut reply2))
                .await
                .unwrap()
                .unwrap();
            assert_eq!(&reply2, b"from-fallback");
            session.close().await;
            assert!(tokio::net::TcpStream::connect(local).await.is_err());
            timeout(Duration::from_secs(15), primary_task)
                .await
                .unwrap()
                .unwrap();
            timeout(Duration::from_secs(15), fallback_task)
                .await
                .unwrap()
                .unwrap();
        });
    }

    #[test]
    fn connects_cleanly_to_legacy_alpn_v0_host() {
        runtime().block_on(async {
            let host = endpoint().await;
            let address = host.addr();
            let serving = tokio::spawn(async move {
                let connection = host.accept().await.unwrap().await.unwrap();
                assert_eq!(connection.alpn(), ALPN);
                let (mut send, mut recv) = connection.accept_bi().await.unwrap();
                assert!(matches!(
                    decode_wire(&read_line_bounded(&mut recv, MAX_LINE).await.unwrap()).unwrap(),
                    Wire::Hello { name } if name == "phone"
                ));
                write_line(&mut send, &encode_wire(&Wire::HelloOk).unwrap())
                    .await
                    .unwrap();
                let (mut proxy_send, mut proxy_recv) = connection.accept_bi().await.unwrap();
                assert!(matches!(
                    decode_wire(&read_line_bounded(&mut proxy_recv, MAX_LINE).await.unwrap())
                        .unwrap(),
                    Wire::Proxy
                ));
                let mut body = [0; 2];
                proxy_recv.read_exact(&mut body).await.unwrap();
                proxy_send.write_all(&body).await.unwrap();
                timeout(Duration::from_secs(15), connection.closed())
                    .await
                    .unwrap();
                host.close().await;
            });
            let client = endpoint_with_secret(
                iroh::SecretKey::generate(),
                vec![ALPN_V1.to_vec(), ALPN.to_vec()],
            )
            .await;
            let session = connect_endpoint(client, address, None, "phone", test_options())
                .await
                .unwrap();
            assert_eq!(session.status(), TransportStatus::Ready);
            let mut tcp = tokio::net::TcpStream::connect(("127.0.0.1", session.port))
                .await
                .unwrap();
            tcp.write_all(b"ok").await.unwrap();
            let mut reply = [0; 2];
            timeout(Duration::from_secs(15), tcp.read_exact(&mut reply))
                .await
                .unwrap()
                .unwrap();
            assert_eq!(&reply, b"ok");
            session.close().await;
            timeout(Duration::from_secs(15), serving)
                .await
                .unwrap()
                .unwrap();
        });
    }

    #[test]
    fn failed_migration_keeps_primary_connection_alive_and_ready() {
        runtime().block_on(async {
            let host = endpoint_with_secret(
                iroh::SecretKey::generate(),
                vec![ALPN_V1.to_vec(), ALPN.to_vec()],
            )
            .await;
            let address = host.addr();
            let (mig_failed_tx, mig_failed_rx) = oneshot::channel();
            let serving = tokio::spawn(async move {
                let connection = host.accept().await.unwrap().await.unwrap();
                assert_eq!(connection.alpn(), ALPN_V1);
                let (mut send, mut recv) = connection.accept_bi().await.unwrap();
                read_line_bounded(&mut recv, MAX_LINE).await.unwrap();
                write_line(&mut send, &encode_wire(&Wire::HelloOk).unwrap())
                    .await
                    .unwrap();
                write_line(
                    &mut send,
                    &encode_wire(&Wire::RelayMigrate {
                        relay_url: "https://use1-1.relay.iroh.network./".into(),
                    })
                    .unwrap(),
                )
                .await
                .unwrap();
                let (mut proxy_send, mut proxy_recv) =
                    timeout(Duration::from_secs(15), connection.accept_bi())
                        .await
                        .unwrap()
                        .unwrap();
                assert!(matches!(
                    decode_wire(&read_line_bounded(&mut proxy_recv, MAX_LINE).await.unwrap())
                        .unwrap(),
                    Wire::Proxy
                ));
                let mut body = [0; 5];
                proxy_recv.read_exact(&mut body).await.unwrap();
                assert_eq!(&body, b"alive");
                proxy_send.write_all(b"still-ok").await.unwrap();
                timeout(Duration::from_secs(15), connection.closed())
                    .await
                    .unwrap();
                host.close().await;
            });
            let mig_failed_tx = Arc::new(Mutex::new(Some(mig_failed_tx)));
            let migrator: MigrationConnector = Arc::new(move |_url| {
                let tx = mig_failed_tx.clone();
                Box::pin(async move {
                    if let Some(sender) = tx.lock().unwrap().take() {
                        let _ = sender.send(());
                    }
                    bail!("fallback unavailable")
                })
            });
            let client = endpoint_with_secret(
                iroh::SecretKey::generate(),
                vec![ALPN_V1.to_vec(), ALPN.to_vec()],
            )
            .await;
            let session = connect_endpoint_with_migrator(
                client,
                address,
                None,
                "phone",
                test_options(),
                migrator,
            )
            .await
            .unwrap();
            timeout(Duration::from_secs(15), mig_failed_rx)
                .await
                .unwrap()
                .unwrap();
            timeout(Duration::from_secs(15), async {
                loop {
                    if !session.active.lock().unwrap().migrating {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            })
            .await
            .unwrap();
            assert_eq!(session.status(), TransportStatus::Ready);
            let mut tcp = tokio::net::TcpStream::connect(("127.0.0.1", session.port))
                .await
                .unwrap();
            tcp.write_all(b"alive").await.unwrap();
            let mut reply = [0; 8];
            timeout(Duration::from_secs(15), tcp.read_exact(&mut reply))
                .await
                .unwrap()
                .unwrap();
            assert_eq!(&reply, b"still-ok");
            session.close().await;
            timeout(Duration::from_secs(15), serving)
                .await
                .unwrap()
                .unwrap();
        });
    }

    #[test]
    fn replaced_close_during_active_migration_stays_ready_until_swap_finishes() {
        runtime().block_on(async {
            let host_secret = iroh::SecretKey::generate();
            let primary_host =
                endpoint_with_secret(host_secret.clone(), vec![ALPN_V1.to_vec(), ALPN.to_vec()])
                    .await;
            let fallback_host =
                endpoint_with_secret(host_secret, vec![ALPN_V1.to_vec(), ALPN.to_vec()]).await;
            let primary_addr = primary_host.addr();
            let fallback_addr = fallback_host.addr();
            let (mig_started_tx, mig_started_rx) = oneshot::channel();
            let (release_mig_tx, release_mig_rx) = oneshot::channel();
            let (close_primary_tx, close_primary_rx) = oneshot::channel();
            let primary_task = tokio::spawn(async move {
                let connection = primary_host.accept().await.unwrap().await.unwrap();
                let (mut send, mut recv) = connection.accept_bi().await.unwrap();
                read_line_bounded(&mut recv, MAX_LINE).await.unwrap();
                write_line(&mut send, &encode_wire(&Wire::HelloOk).unwrap())
                    .await
                    .unwrap();
                write_line(
                    &mut send,
                    &encode_wire(&Wire::RelayMigrate {
                        relay_url: "https://use1-1.relay.iroh.network./".into(),
                    })
                    .unwrap(),
                )
                .await
                .unwrap();
                close_primary_rx.await.unwrap();
                connection.close(1u8.into(), b"replaced");
                primary_host.close().await;
            });
            let fallback_task = tokio::spawn(async move {
                let connection = timeout(Duration::from_secs(15), fallback_host.accept())
                    .await
                    .unwrap()
                    .unwrap()
                    .await
                    .unwrap();
                let (mut send, mut recv) = connection.accept_bi().await.unwrap();
                read_line_bounded(&mut recv, MAX_LINE).await.unwrap();
                write_line(&mut send, &encode_wire(&Wire::HelloOk).unwrap())
                    .await
                    .unwrap();
                let (mut proxy_send, mut proxy_recv) =
                    timeout(Duration::from_secs(15), connection.accept_bi())
                        .await
                        .unwrap()
                        .unwrap();
                assert!(matches!(
                    decode_wire(&read_line_bounded(&mut proxy_recv, MAX_LINE).await.unwrap())
                        .unwrap(),
                    Wire::Proxy
                ));
                let mut body = [0; 4];
                proxy_recv.read_exact(&mut body).await.unwrap();
                assert_eq!(&body, b"swap");
                proxy_send.write_all(b"from-fallback").await.unwrap();
                timeout(Duration::from_secs(15), connection.closed())
                    .await
                    .unwrap();
                fallback_host.close().await;
            });
            let mig_started_tx = Arc::new(Mutex::new(Some(mig_started_tx)));
            let release_mig_rx = Arc::new(tokio::sync::Mutex::new(Some(release_mig_rx)));
            let migrator: MigrationConnector = Arc::new(move |_url| {
                let target = fallback_addr.clone();
                let started = mig_started_tx.clone();
                let release = release_mig_rx.clone();
                Box::pin(async move {
                    if let Some(sender) = started.lock().unwrap().take() {
                        let _ = sender.send(());
                    }
                    let rx = release.lock().await.take().unwrap();
                    rx.await.unwrap();
                    let new_ep = Endpoint::builder(presets::Minimal)
                        .alpns(vec![ALPN_V1.to_vec(), ALPN.to_vec()])
                        .bind_addr("127.0.0.1:0")
                        .unwrap()
                        .bind()
                        .await
                        .unwrap();
                    let connection = new_ep
                        .connect_with_opts(
                            target,
                            ALPN_V1,
                            ConnectOptions::new().with_additional_alpns(vec![ALPN.to_vec()]),
                        )
                        .await
                        .unwrap()
                        .await
                        .unwrap();
                    let (mut send, mut recv) = connection.open_bi().await.unwrap();
                    write_line(
                        &mut send,
                        &encode_wire(&Wire::Hello {
                            name: "phone".into(),
                        })
                        .unwrap(),
                    )
                    .await
                    .unwrap();
                    assert!(matches!(
                        decode_wire(&read_line_bounded(&mut recv, MAX_LINE).await.unwrap())
                            .unwrap(),
                        Wire::HelloOk
                    ));
                    Ok(MigratedTransport {
                        endpoint: new_ep,
                        connection,
                        control_send: send,
                        control_recv: recv,
                    })
                })
            });
            let client = endpoint_with_secret(
                iroh::SecretKey::generate(),
                vec![ALPN_V1.to_vec(), ALPN.to_vec()],
            )
            .await;
            let session = connect_endpoint_with_migrator(
                client,
                primary_addr,
                None,
                "phone",
                test_options(),
                migrator,
            )
            .await
            .unwrap();
            let primary_conn = session.active.lock().unwrap().connection.clone();
            timeout(Duration::from_secs(15), mig_started_rx)
                .await
                .unwrap()
                .unwrap();
            close_primary_tx.send(()).unwrap();
            let observed = timeout(Duration::from_secs(15), primary_conn.closed())
                .await
                .unwrap();
            assert!(is_replaced_close(Some(&observed)));
            // Give the proxy owner loop time to observe the replaced close.
            tokio::time::sleep(Duration::from_millis(50)).await;
            assert_eq!(session.status(), TransportStatus::Ready);
            assert!(session.active.lock().unwrap().migrating);
            assert!(!session.proxy_task.as_ref().unwrap().is_finished());
            release_mig_tx.send(()).unwrap();
            timeout(Duration::from_secs(15), async {
                loop {
                    if !session.active.lock().unwrap().migrating {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            })
            .await
            .unwrap();
            assert_eq!(session.status(), TransportStatus::Ready);
            let mut tcp = tokio::net::TcpStream::connect(("127.0.0.1", session.port))
                .await
                .unwrap();
            tcp.write_all(b"swap").await.unwrap();
            let mut reply = [0; 13];
            timeout(Duration::from_secs(15), tcp.read_exact(&mut reply))
                .await
                .unwrap()
                .unwrap();
            assert_eq!(&reply, b"from-fallback");
            session.close().await;
            timeout(Duration::from_secs(15), primary_task)
                .await
                .unwrap()
                .unwrap();
            timeout(Duration::from_secs(15), fallback_task)
                .await
                .unwrap()
                .unwrap();
        });
    }

    #[test]
    fn second_relay_migrate_after_completed_migration_is_ignored() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        runtime().block_on(async {
            let host_secret = iroh::SecretKey::generate();
            let primary_host =
                endpoint_with_secret(host_secret.clone(), vec![ALPN_V1.to_vec(), ALPN.to_vec()])
                    .await;
            let fallback_host =
                endpoint_with_secret(host_secret, vec![ALPN_V1.to_vec(), ALPN.to_vec()]).await;
            let primary_addr = primary_host.addr();
            let fallback_addr = fallback_host.addr();
            let (fallback_ready_tx, fallback_ready_rx) = oneshot::channel();
            let (send_second_tx, send_second_rx) = oneshot::channel();
            let (second_sent_tx, second_sent_rx) = oneshot::channel();
            let primary_task = tokio::spawn(async move {
                let connection = primary_host.accept().await.unwrap().await.unwrap();
                let (mut send, mut recv) = connection.accept_bi().await.unwrap();
                read_line_bounded(&mut recv, MAX_LINE).await.unwrap();
                write_line(&mut send, &encode_wire(&Wire::HelloOk).unwrap())
                    .await
                    .unwrap();
                write_line(
                    &mut send,
                    &encode_wire(&Wire::RelayMigrate {
                        relay_url: "https://use1-1.relay.iroh.network./".into(),
                    })
                    .unwrap(),
                )
                .await
                .unwrap();
                timeout(Duration::from_secs(15), connection.closed())
                    .await
                    .unwrap();
                primary_host.close().await;
            });
            let fallback_task = tokio::spawn(async move {
                let connection = timeout(Duration::from_secs(15), fallback_host.accept())
                    .await
                    .unwrap()
                    .unwrap()
                    .await
                    .unwrap();
                let (mut send, mut recv) = connection.accept_bi().await.unwrap();
                read_line_bounded(&mut recv, MAX_LINE).await.unwrap();
                write_line(&mut send, &encode_wire(&Wire::HelloOk).unwrap())
                    .await
                    .unwrap();
                let _ = fallback_ready_tx.send(());
                send_second_rx.await.unwrap();
                write_line(
                    &mut send,
                    &encode_wire(&Wire::RelayMigrate {
                        relay_url: "https://euw1-1.relay.iroh.network./".into(),
                    })
                    .unwrap(),
                )
                .await
                .unwrap();
                let _ = second_sent_tx.send(());
                let (mut proxy_send, mut proxy_recv) =
                    timeout(Duration::from_secs(15), connection.accept_bi())
                        .await
                        .unwrap()
                        .unwrap();
                assert!(matches!(
                    decode_wire(&read_line_bounded(&mut proxy_recv, MAX_LINE).await.unwrap())
                        .unwrap(),
                    Wire::Proxy
                ));
                let mut body = [0; 4];
                proxy_recv.read_exact(&mut body).await.unwrap();
                assert_eq!(&body, b"post");
                proxy_send.write_all(b"still-fallback").await.unwrap();
                proxy_send.finish().unwrap();
                timeout(Duration::from_secs(15), connection.closed())
                    .await
                    .unwrap();
                fallback_host.close().await;
            });
            let invocations = Arc::new(AtomicUsize::new(0));
            let invocations_seen = invocations.clone();
            let migrator: MigrationConnector = Arc::new(move |_url| {
                invocations_seen.fetch_add(1, Ordering::SeqCst);
                let target = fallback_addr.clone();
                Box::pin(async move {
                    let new_ep = Endpoint::builder(presets::Minimal)
                        .alpns(vec![ALPN_V1.to_vec(), ALPN.to_vec()])
                        .bind_addr("127.0.0.1:0")
                        .unwrap()
                        .bind()
                        .await
                        .unwrap();
                    let connection = new_ep
                        .connect_with_opts(
                            target,
                            ALPN_V1,
                            ConnectOptions::new().with_additional_alpns(vec![ALPN.to_vec()]),
                        )
                        .await
                        .unwrap()
                        .await
                        .unwrap();
                    let (mut send, mut recv) = connection.open_bi().await.unwrap();
                    write_line(
                        &mut send,
                        &encode_wire(&Wire::Hello {
                            name: "phone".into(),
                        })
                        .unwrap(),
                    )
                    .await
                    .unwrap();
                    assert!(matches!(
                        decode_wire(&read_line_bounded(&mut recv, MAX_LINE).await.unwrap())
                            .unwrap(),
                        Wire::HelloOk
                    ));
                    Ok(MigratedTransport {
                        endpoint: new_ep,
                        connection,
                        control_send: send,
                        control_recv: recv,
                    })
                })
            });
            let client = endpoint_with_secret(
                iroh::SecretKey::generate(),
                vec![ALPN_V1.to_vec(), ALPN.to_vec()],
            )
            .await;
            let session = connect_endpoint_with_migrator(
                client,
                primary_addr,
                None,
                "phone",
                test_options(),
                migrator,
            )
            .await
            .unwrap();
            timeout(Duration::from_secs(15), fallback_ready_rx)
                .await
                .unwrap()
                .unwrap();
            timeout(Duration::from_secs(15), async {
                loop {
                    if !session.active.lock().unwrap().migrating {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            })
            .await
            .unwrap();
            assert_eq!(invocations.load(Ordering::SeqCst), 1);
            send_second_tx.send(()).unwrap();
            timeout(Duration::from_secs(15), second_sent_rx)
                .await
                .unwrap()
                .unwrap();
            // Give the proxy owner loop time to receive and ignore the second RelayMigrate.
            tokio::time::sleep(Duration::from_millis(100)).await;
            assert_eq!(invocations.load(Ordering::SeqCst), 1);
            assert!(!session.active.lock().unwrap().migrating);
            assert_eq!(session.status(), TransportStatus::Ready);
            let mut tcp = tokio::net::TcpStream::connect(("127.0.0.1", session.port))
                .await
                .unwrap();
            tcp.write_all(b"post").await.unwrap();
            let mut reply = [0; 14];
            timeout(Duration::from_secs(15), tcp.read_exact(&mut reply))
                .await
                .unwrap()
                .unwrap();
            assert_eq!(&reply, b"still-fallback");
            assert_eq!(invocations.load(Ordering::SeqCst), 1);
            assert_eq!(session.status(), TransportStatus::Ready);
            session.close().await;
            timeout(Duration::from_secs(15), primary_task)
                .await
                .unwrap()
                .unwrap();
            timeout(Duration::from_secs(15), fallback_task)
                .await
                .unwrap()
                .unwrap();
        });
    }

    #[test]
    fn transient_close_heals_in_place_and_keeps_loopback_proxy_alive() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        runtime().block_on(async {
            let host_secret = iroh::SecretKey::generate();
            let primary_host =
                endpoint_with_secret(host_secret.clone(), vec![ALPN_V1.to_vec(), ALPN.to_vec()])
                    .await;
            let healed_host =
                endpoint_with_secret(host_secret, vec![ALPN_V1.to_vec(), ALPN.to_vec()]).await;
            let primary_addr = primary_host.addr();
            let healed_addr = healed_host.addr();
            let (drop_tx, drop_rx) = oneshot::channel();
            let (healed_ready_tx, healed_ready_rx) = oneshot::channel();
            let (stream_waiting_tx, stream_waiting_rx) = oneshot::channel();
            let (release_heal_tx, release_heal_rx) = oneshot::channel();

            let primary_task = tokio::spawn(async move {
                let connection = primary_host.accept().await.unwrap().await.unwrap();
                let (mut send, mut recv) = connection.accept_bi().await.unwrap();
                read_line_bounded(&mut recv, MAX_LINE).await.unwrap();
                write_line(&mut send, &encode_wire(&Wire::HelloOk).unwrap())
                    .await
                    .unwrap();
                let (mut proxy_send, mut proxy_recv) = connection.accept_bi().await.unwrap();
                assert!(matches!(
                    decode_wire(&read_line_bounded(&mut proxy_recv, MAX_LINE).await.unwrap())
                        .unwrap(),
                    Wire::Proxy
                ));
                let mut body = [0; 4];
                proxy_recv.read_exact(&mut body).await.unwrap();
                proxy_send.write_all(b"old").await.unwrap();
                drop_rx.await.unwrap();
                // Simulate a transient transport close (not revoked or replaced).
                connection.close(2u8.into(), b"network drop");
                primary_host.close().await;
            });

            let healed_task = tokio::spawn(async move {
                let connection = timeout(Duration::from_secs(15), healed_host.accept())
                    .await
                    .unwrap()
                    .unwrap()
                    .await
                    .unwrap();
                let (mut send, mut recv) = connection.accept_bi().await.unwrap();
                assert!(matches!(
                    decode_wire(&read_line_bounded(&mut recv, MAX_LINE).await.unwrap()).unwrap(),
                    Wire::Hello { name } if name == "phone"
                ));
                write_line(&mut send, &encode_wire(&Wire::HelloOk).unwrap())
                    .await
                    .unwrap();
                let _ = healed_ready_tx.send(());
                let (mut proxy_send, mut proxy_recv) =
                    timeout(Duration::from_secs(15), connection.accept_bi())
                        .await
                        .unwrap()
                        .unwrap();
                assert!(matches!(
                    decode_wire(&read_line_bounded(&mut proxy_recv, MAX_LINE).await.unwrap())
                        .unwrap(),
                    Wire::Proxy
                ));
                let mut body = [0; 4];
                proxy_recv.read_exact(&mut body).await.unwrap();
                assert_eq!(&body, b"next");
                proxy_send.write_all(b"healed").await.unwrap();
                proxy_send.finish().unwrap();
                timeout(Duration::from_secs(15), connection.closed())
                    .await
                    .unwrap();
                healed_host.close().await;
            });

            let attempts = Arc::new(AtomicUsize::new(0));
            let attempts_seen = attempts.clone();
            let waiting_tx = Arc::new(Mutex::new(Some(stream_waiting_tx)));
            let release_rx = Arc::new(tokio::sync::Mutex::new(Some(release_heal_rx)));
            let healer: HealConnector = Arc::new(move |_, _| {
                let target = healed_addr.clone();
                let attempts_seen = attempts_seen.clone();
                let waiting_tx = waiting_tx.clone();
                let release_rx = release_rx.clone();
                Box::pin(async move {
                    attempts_seen.fetch_add(1, Ordering::SeqCst);
                    if let Some(tx) = waiting_tx.lock().unwrap().take() {
                        let _ = tx.send(());
                    }
                    if let Some(rx) = release_rx.lock().await.take() {
                        let _ = rx.await;
                    }
                    let new_ep = Endpoint::builder(presets::Minimal)
                        .alpns(vec![ALPN_V1.to_vec(), ALPN.to_vec()])
                        .bind_addr("127.0.0.1:0")
                        .unwrap()
                        .bind()
                        .await
                        .unwrap();
                    let connection = new_ep
                        .connect_with_opts(
                            target,
                            ALPN_V1,
                            ConnectOptions::new().with_additional_alpns(vec![ALPN.to_vec()]),
                        )
                        .await
                        .unwrap()
                        .await
                        .unwrap();
                    let (mut send, mut recv) = connection.open_bi().await.unwrap();
                    write_line(
                        &mut send,
                        &encode_wire(&Wire::Hello {
                            name: "phone".into(),
                        })
                        .unwrap(),
                    )
                    .await
                    .unwrap();
                    assert!(matches!(
                        decode_wire(&read_line_bounded(&mut recv, MAX_LINE).await.unwrap())
                            .unwrap(),
                        Wire::HelloOk
                    ));
                    Ok(MigratedTransport {
                        endpoint: new_ep,
                        connection,
                        control_send: send,
                        control_recv: recv,
                    })
                })
            });

            let client = endpoint_with_secret(
                iroh::SecretKey::generate(),
                vec![ALPN_V1.to_vec(), ALPN.to_vec()],
            )
            .await;
            let session = connect_endpoint_with_healer(
                client,
                primary_addr,
                None,
                "phone",
                test_options(),
                healer,
            )
            .await
            .unwrap();
            let local = format!("127.0.0.1:{}", session.port);
            let mut tcp1 = tokio::net::TcpStream::connect(&local).await.unwrap();
            tcp1.write_all(b"ping").await.unwrap();
            let mut reply1 = [0; 3];
            timeout(Duration::from_secs(15), tcp1.read_exact(&mut reply1))
                .await
                .unwrap()
                .unwrap();
            assert_eq!(&reply1, b"old");

            // Trigger transient close while holding the heal in flight.
            drop_tx.send(()).unwrap();
            timeout(Duration::from_secs(15), stream_waiting_rx)
                .await
                .unwrap()
                .unwrap();
            assert_eq!(session.status(), TransportStatus::Ready);
            assert!(session.active.lock().unwrap().healing);

            // A new local TCP stream arriving during heal waits for conn_gen and succeeds.
            let mut tcp2 = tokio::net::TcpStream::connect(&local).await.unwrap();
            tcp2.write_all(b"next").await.unwrap();
            release_heal_tx.send(()).unwrap();
            timeout(Duration::from_secs(15), healed_ready_rx)
                .await
                .unwrap()
                .unwrap();
            let mut reply2 = [0; 6];
            timeout(Duration::from_secs(15), tcp2.read_exact(&mut reply2))
                .await
                .unwrap()
                .unwrap();
            assert_eq!(&reply2, b"healed");
            assert_eq!(attempts.load(Ordering::SeqCst), 1);
            assert!(!session.active.lock().unwrap().healing);
            assert_eq!(session.status(), TransportStatus::Ready);

            session.close().await;
            timeout(Duration::from_secs(15), primary_task)
                .await
                .unwrap()
                .unwrap();
            timeout(Duration::from_secs(15), healed_task)
                .await
                .unwrap()
                .unwrap();
        });
    }

    #[test]
    fn revoked_close_exits_immediately_without_invoking_healer() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        runtime().block_on(async {
            let host = endpoint().await;
            let address = host.addr();
            let (revoke_tx, revoke_rx) = oneshot::channel();
            let serving = tokio::spawn(async move {
                let connection = host.accept().await.unwrap().await.unwrap();
                let (mut send, mut recv) = connection.accept_bi().await.unwrap();
                read_line_bounded(&mut recv, MAX_LINE).await.unwrap();
                write_line(&mut send, &encode_wire(&Wire::HelloOk).unwrap())
                    .await
                    .unwrap();
                revoke_rx.await.unwrap();
                connection.close(1u8.into(), b"revoked");
                timeout(Duration::from_secs(5), connection.closed())
                    .await
                    .unwrap();
                host.close().await;
            });

            let heal_calls = Arc::new(AtomicUsize::new(0));
            let heal_calls_seen = heal_calls.clone();
            let healer: HealConnector = Arc::new(move |_, _| {
                heal_calls_seen.fetch_add(1, Ordering::SeqCst);
                Box::pin(async move { Err(HealError::Transient(anyhow::anyhow!("must not heal"))) })
            });

            let mut session = connect_endpoint_with_healer(
                endpoint().await,
                address,
                None,
                "phone",
                test_options(),
                healer,
            )
            .await
            .unwrap();
            revoke_tx.send(()).unwrap();
            let mut owner = session.proxy_task.take().unwrap();
            timeout(Duration::from_secs(5), &mut owner)
                .await
                .unwrap()
                .unwrap();
            assert_eq!(session.status(), TransportStatus::Revoked);
            assert_eq!(heal_calls.load(Ordering::SeqCst), 0);
            session.close().await;
            timeout(Duration::from_secs(5), serving)
                .await
                .unwrap()
                .unwrap();
        });
    }

    #[test]
    fn heal_control_rejection_aborts_immediately_without_retrying() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        runtime().block_on(async {
            let host = endpoint().await;
            let address = host.addr();
            let (drop_tx, drop_rx) = oneshot::channel();
            let serving = tokio::spawn(async move {
                let connection = host.accept().await.unwrap().await.unwrap();
                let (mut send, mut recv) = connection.accept_bi().await.unwrap();
                read_line_bounded(&mut recv, MAX_LINE).await.unwrap();
                write_line(&mut send, &encode_wire(&Wire::HelloOk).unwrap())
                    .await
                    .unwrap();
                drop_rx.await.unwrap();
                connection.close(2u8.into(), b"network drop");
                host.close().await;
            });

            let heal_calls = Arc::new(AtomicUsize::new(0));
            let heal_calls_seen = heal_calls.clone();
            let healer: HealConnector = Arc::new(move |_, _| {
                heal_calls_seen.fetch_add(1, Ordering::SeqCst);
                Box::pin(async move { Err(HealError::Rejected(anyhow::anyhow!("unauthorized"))) })
            });

            let mut session = connect_endpoint_with_healer(
                endpoint().await,
                address,
                None,
                "phone",
                test_options(),
                healer,
            )
            .await
            .unwrap();
            drop_tx.send(()).unwrap();
            let mut owner = session.proxy_task.take().unwrap();
            timeout(Duration::from_secs(5), &mut owner)
                .await
                .unwrap()
                .unwrap();
            assert_eq!(heal_calls.load(Ordering::SeqCst), 1);
            assert!(!session.active.lock().unwrap().healing);
            assert_eq!(session.status(), TransportStatus::Disconnected);
            session.close().await;
            timeout(Duration::from_secs(5), serving)
                .await
                .unwrap()
                .unwrap();
        });
    }

    #[test]
    fn proactive_hello_replaces_old_generation_before_ack_and_keeps_proxy_alive() {
        runtime().block_on(async {
            timeout(Duration::from_secs(10), async {
                let host = endpoint().await;
                let secret = iroh::SecretKey::generate();
                let client = endpoint_with_secret(secret.clone(), vec![ALPN.to_vec()]).await;
                let (connection, old_remote) =
                    tokio::join!(client.connect(host.addr(), ALPN), async {
                        host.accept().await.unwrap().await.unwrap()
                    });
                let connection = connection.unwrap();
                let (mut control_send, control_recv) = connection.open_bi().await.unwrap();
                let hello = encode_wire(&Wire::Hello {
                    name: "phone".into(),
                })
                .unwrap();
                write_line(&mut control_send, &hello).await.unwrap();
                let (mut old_send, mut old_recv) = old_remote.accept_bi().await.unwrap();
                assert_eq!(
                    read_line_bounded(&mut old_recv, MAX_LINE).await.unwrap(),
                    hello
                );
                let ack = encode_wire(&Wire::HelloOk).unwrap();
                write_line(&mut old_send, &ack).await.unwrap();
                let mut control_recv = control_recv;
                assert_eq!(
                    read_line_bounded(&mut control_recv, MAX_LINE)
                        .await
                        .unwrap(),
                    ack
                );

                let address = host.addr();
                let healer: HealConnector = Arc::new(move |sent, fallback| {
                    assert!(fallback.is_none());
                    let secret = secret.clone();
                    let address = address.clone();
                    let hello = hello.clone();
                    Box::pin(async move {
                        let endpoint = endpoint_with_secret(secret, vec![ALPN.to_vec()]).await;
                        let connection = endpoint.connect(address, ALPN).await.unwrap();
                        let (mut send, mut recv) = connection.open_bi().await.unwrap();
                        write_line(&mut send, &hello).await.unwrap();
                        sent.store(true, Ordering::Release);
                        let response = read_line_bounded(&mut recv, MAX_LINE).await.unwrap();
                        assert_eq!(decode_wire(&response).unwrap(), Wire::HelloOk);
                        Ok(MigratedTransport {
                            endpoint,
                            connection,
                            control_send: send,
                            control_recv: recv,
                        })
                    })
                });
                let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
                let local = listener.local_addr().unwrap();
                let connect_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
                let connect_proxy_port = connect_listener.local_addr().unwrap().port();
                let active = Arc::new(Mutex::new(ActiveTransport {
                    endpoint: client,
                    connection: connection.clone(),
                    migrating: false,
                    healing: false,
                    heal_hello_sent: Arc::new(AtomicBool::new(false)),
                    draining: None,
                }));
                let (stop, stopped) = oneshot::channel();
                let (network_poke, poke_rx) = watch::channel(0);
                let owner = ProxyOwner {
                    listener,
                    connect_listener,
                    authority: peer_authority(&host.id(), local.port()),
                    active: active.clone(),
                    connection: connection.clone(),
                    control_send,
                    control_recv,
                    stopped,
                    network_poke: poke_rx,
                    options: test_options(),
                    migration_connector: None,
                    heal_connector: Some(healer),
                };
                let session = AndroidTransportSession {
                    active,
                    network_poke,
                    proxy_task: Some(tokio::spawn(run_proxy(owner, true))),
                    stop: Some(stop),
                    port: local.port(),
                    connect_proxy_port,
                    peer: host.id(),
                    shutdown_timeout: Duration::from_secs(3),
                };
                let replacement = host.accept().await.unwrap().await.unwrap();
                assert_eq!(old_remote.remote_id(), replacement.remote_id());
                let (mut new_send, mut new_recv) = replacement.accept_bi().await.unwrap();
                assert!(matches!(
                    decode_wire(&read_line_bounded(&mut new_recv, MAX_LINE).await.unwrap())
                        .unwrap(),
                    Wire::Hello { .. }
                ));
                old_remote.close(1u8.into(), b"replaced");
                assert!(is_replaced_close(Some(&connection.closed().await)));
                assert_eq!(session.status(), TransportStatus::Ready);
                let mut tcp = TcpStream::connect(local).await.unwrap();
                tcp.write_all(b"next").await.unwrap();
                // Wait until the owner handles the old close before delivering the new ACK.
                assert!(timeout(Duration::from_millis(100), replacement.accept_bi())
                    .await
                    .is_err());
                assert!(session.active.lock().unwrap().healing);
                write_line(&mut new_send, &ack).await.unwrap();
                let (mut send, mut recv) = replacement.accept_bi().await.unwrap();
                assert_eq!(
                    decode_wire(&read_line_bounded(&mut recv, MAX_LINE).await.unwrap()).unwrap(),
                    Wire::Proxy
                );
                let mut data = [0; 4];
                recv.read_exact(&mut data).await.unwrap();
                assert_eq!(&data, b"next");
                send.write_all(b"done").await.unwrap();
                tcp.read_exact(&mut data).await.unwrap();
                assert_eq!(&data, b"done");
                assert!(!session.active.lock().unwrap().healing);
                assert_eq!(session.status(), TransportStatus::Ready);
                session.close().await;
                host.close().await;
            })
            .await
            .unwrap();
        });
    }

    #[test]
    fn relay_pokes_rotate_and_skip_known_disconnected_relays() {
        let mut cursor = 0;
        assert_eq!(next_relay_index(3, &mut cursor, |i| i == 0), 1);
        assert_eq!(next_relay_index(3, &mut cursor, |i| i == 0), 2);
        assert_eq!(next_relay_index(3, &mut cursor, |_| true), 0);
        assert_eq!(next_relay_index(3, &mut cursor, |_| true), 1);
    }

    #[test]
    fn proactive_heal_failure_keeps_live_connection_and_wakes_waiting_streams() {
        runtime().block_on(async {
            let host = endpoint().await;
            let client = endpoint().await;
            let (connection, remote) = tokio::join!(client.connect(host.addr(), ALPN), async {
                host.accept().await.unwrap().await.unwrap()
            });
            let connection = connection.unwrap();
            let active = Mutex::new(ActiveTransport {
                endpoint: client.clone(),
                connection: connection.clone(),
                migrating: false,
                healing: true,
                heal_hello_sent: Arc::new(AtomicBool::new(false)),
                draining: None,
            });
            let (generation, mut waiting) = watch::channel(0u64);
            assert!(!resume_live_transport(&active, &generation, false));
            assert!(active.lock().unwrap().healing);
            assert!(resume_live_transport(&active, &generation, true));
            assert!(!active.lock().unwrap().healing);
            assert!(waiting.has_changed().unwrap());
            assert_eq!(*waiting.borrow_and_update(), 1);
            let (mut send, _recv) = connection.open_bi().await.unwrap();
            send.write_all(b"live").await.unwrap();
            let (_send, mut recv) = timeout(Duration::from_secs(5), remote.accept_bi())
                .await
                .unwrap()
                .unwrap();
            let mut data = [0; 4];
            recv.read_exact(&mut data).await.unwrap();
            assert_eq!(&data, b"live");
            connection.close(0u8.into(), b"closed");
            assert!(!resume_live_transport(&active, &generation, true));
            client.close().await;
            host.close().await;
        });
    }

    #[test]
    fn control_fin_before_newline_is_terminal_even_without_connection_close() {
        runtime().block_on(async {
            let host = endpoint().await;
            let client = endpoint().await;
            let (connection, remote) = tokio::join!(client.connect(host.addr(), ALPN), async {
                host.accept().await.unwrap().await.unwrap()
            });
            let connection = connection.unwrap();
            let (mut send, mut recv) = connection.open_bi().await.unwrap();
            write_line(
                &mut send,
                &encode_wire(&Wire::Hello {
                    name: "phone".into(),
                })
                .unwrap(),
            )
            .await
            .unwrap();
            let (mut response, _request) = remote.accept_bi().await.unwrap();
            response.finish().unwrap();
            let error = read_line_bounded(&mut recv, MAX_LINE).await.unwrap_err();
            assert_eq!(error.to_string(), "control stream closed before newline");
            assert!(matches!(
                classify_heal_control_rejection(&error, &connection).await,
                HealError::Rejected(_)
            ));
            assert!(connection.close_reason().is_none());
            client.close().await;
            host.close().await;
        });
    }

    #[test]
    fn real_control_closed_after_hello_classifies_as_rejected() {
        runtime().block_on(async {
            let host = endpoint().await;
            let address = host.addr();
            let serving = tokio::spawn(async move {
                let connection = host.accept().await.unwrap().await.unwrap();
                let (_send, mut recv) = connection.accept_bi().await.unwrap();
                read_line_bounded(&mut recv, MAX_LINE).await.unwrap();
                // Host rejects unauthorized Hello by closing with code 0 / "control closed".
                connection.close(0u8.into(), b"control closed");
                host.close().await;
            });

            let client = endpoint().await;
            let conn = client.connect(address, ALPN).await.unwrap();
            let (mut send, mut recv) = conn.open_bi().await.unwrap();
            write_line(
                &mut send,
                &encode_wire(&Wire::Hello {
                    name: "phone".into(),
                })
                .unwrap(),
            )
            .await
            .unwrap();
            let error = read_line_bounded(&mut recv, MAX_LINE).await.unwrap_err();
            assert!(matches!(
                classify_heal_control_rejection(&error, &conn).await,
                HealError::Rejected(_)
            ));
            client.close().await;
            timeout(Duration::from_secs(5), serving)
                .await
                .unwrap()
                .unwrap();
        });
    }
}
