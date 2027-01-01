//! First-party authenticated iroh byte carrier. No DSH credentials or approval
//! decisions are accepted by the sidecar; the target gateway owns application authorization.

mod operator_config;
mod preferences;
mod relay_probe;
mod sleep_watch;
mod tls;

use std::collections::{HashMap, HashSet};
use std::io::ErrorKind;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use anyhow::{bail, Context as _, Result};
use clap::{Parser, Subcommand};
use dsh_mobile_iroh_core::{
    allow_incoming, create_private_directory, decode_wire, encode_wire, is_configured_relay,
    is_default_n0_relay, open_private_lock_file, pair_fail_text, parse_n0_fallback_relay_url,
    policy_alpn, read_line_bounded, read_private_file, relay_builder, validate_device_name,
    write_line, write_private, RelayPolicy, Wire, ALPN, ALPN_V1, MAX_UNPAIRED_LINE, PAIR_BAD_CODE,
    PAIR_DEVICE_LIMIT, PAIR_EXPIRED, PAIR_NO_WINDOW, PAIR_TOO_MANY_ATTEMPTS,
};
use iroh::endpoint::{presets, Connection};
use iroh::{Endpoint, EndpointAddr, EndpointId, TransportAddr};
use rand::Rng;
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncRead, AsyncReadExt as _};
use tokio::sync::{watch, Mutex, Semaphore};
use tokio::task::JoinSet;
use tokio::time::timeout;

// Only the fallback endpoint accepts this ALPN. A normal reconnect must still
// replace the previous session, even if both connections use the same identity.
const ALPN_DRAIN: &[u8] = b"dsh-mobile-iroh/1-drain";
const STDIO_VERSION: u8 = 1;
const MAX_STDIN_LINE: usize = 16 * 1024;
const MAX_STORE_BYTES: usize = 128 * 1024;
// A full roster with 64-character Unicode names still fits the 16 KiB stdio event limit.
const MAX_DEVICES: usize = 32;
const MAX_CONNECTIONS: usize = 32;
const MAX_PROXY_STREAMS: usize = 32;
const MAX_GLOBAL_PROXY_STREAMS: usize = 256;
const HANDSHAKE_BUDGET: Duration = Duration::from_secs(10);
const CONNECT_BUDGET: Duration = Duration::from_secs(15);
const PROXY_OPEN_BUDGET: Duration = Duration::from_secs(5);
const PAIRING_TTL: Duration = Duration::from_secs(600);
const PAIRING_MAX_ATTEMPTS: u32 = 3;
const FALLBACK_GRACE_WINDOW: Duration = Duration::from_secs(10);
const FALLBACK_RETRY_COOLDOWN: Duration = Duration::from_secs(60);
const FALLBACK_ONLINE_BUDGET: Duration = Duration::from_secs(8);

#[derive(Parser)]
#[command(
    name = "dsh-mobile-iroh-host",
    about = "Authenticated iroh byte carrier"
)]
struct Cli {
    #[arg(long, global = true, default_value = "en", value_parser = ["zh", "en"])]
    lang: String,
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    Host {
        #[arg(long)]
        data_dir: Option<PathBuf>,
        #[arg(long)]
        pair: bool,
        #[arg(long)]
        proxy_target: Option<SocketAddr>,
        /// Disable relay and discovery, and bind iroh to loopback only.
        #[arg(long)]
        local_only: bool,
        /// Optional relay URL; repeat for several. Defaults to n0 relays.
        #[arg(long = "relay-url", action = clap::ArgAction::Append)]
        relay_url: Vec<String>,
        #[arg(long, default_value = "mixed")]
        relay_policy: RelayPolicy,
        /// Report a recovery event after a reported unreachable relay set
        /// recovers. The plugin opts in only when it can handle the event.
        #[arg(long)]
        relay_recovery: bool,
        /// Emit independent relay diagnostic probe events. The plugin opts in
        /// only when it can handle `relay-probes` stdout events.
        #[arg(long)]
        relay_probes: bool,
        /// Lazily stand up a pure-n0 fallback endpoint and migrate ALPN v1
        /// peers that remain on a configured punch-only relay.
        #[arg(long)]
        relay_fallback_n0: bool,
    },
    PhoneSim {
        #[arg(long)]
        data_dir: Option<PathBuf>,
        #[arg(long)]
        peer: EndpointId,
        /// Explicit direct addresses; the endpoint identity remains TLS authenticated.
        #[arg(long)]
        peer_address: Vec<SocketAddr>,
        #[arg(long)]
        code: Option<String>,
        #[arg(long, default_value = "phone-sim")]
        name: String,
        #[arg(long)]
        proxy_listen: Option<SocketAddr>,
        #[arg(long)]
        local_only: bool,
        /// Optional relay URL; repeat for several. Defaults to n0 relays.
        #[arg(long = "relay-url", action = clap::ArgAction::Append)]
        relay_url: Vec<String>,
        #[arg(long, default_value = "mixed")]
        relay_policy: RelayPolicy,
    },
    Id {
        #[arg(long)]
        data_dir: Option<PathBuf>,
    },
    /// Read only the fixed private startup preference; does not launch iroh.
    PreferenceLoad {
        #[arg(long)]
        data_dir: PathBuf,
    },
    /// Persist the fixed private startup preference; does not launch iroh.
    PreferenceSave {
        #[arg(long)]
        data_dir: PathBuf,
        #[arg(long, required = true, action = clap::ArgAction::Set)]
        enabled: bool,
    },
    /// Prepare fixed durable CA and endpoint certificate without launching iroh.
    TlsPrepare {
        #[arg(long)]
        data_dir: PathBuf,
        #[arg(long, default_value_t = 90)]
        leaf_validity_days: u16,
        #[arg(long, default_value_t = 30)]
        renew_before_days: u16,
        #[arg(long)]
        hold: bool,
        #[arg(long, default_value_t = 60000, value_parser = clap::value_parser!(u64).range(1..=60000))]
        lease_timeout_ms: u64,
    },
    /// Renew only the leaf, retaining the CA and endpoint identity.
    TlsRenew {
        #[arg(long)]
        data_dir: PathBuf,
        #[arg(long, default_value_t = 90)]
        leaf_validity_days: u16,
        #[arg(long, default_value_t = 30)]
        renew_before_days: u16,
        #[arg(long)]
        hold: bool,
        #[arg(long, default_value_t = 60000, value_parser = clap::value_parser!(u64).range(1..=60000))]
        lease_timeout_ms: u64,
    },
    /// Read safe metadata for a complete fixed TLS state.
    TlsStatus {
        #[arg(long)]
        data_dir: PathBuf,
    },
    /// Load only the fixed, nonsecret operator startup settings.
    OperatorConfigLoad {
        #[arg(long)]
        data_dir: PathBuf,
    },
    /// Save only canonical upstream and transport choices; accepts no DSH token.
    OperatorConfigSave {
        #[arg(long)]
        data_dir: PathBuf,
        #[arg(long)]
        upstream_origin: String,
        #[arg(long)]
        local_port: u16,
        #[arg(long, required = true, action = clap::ArgAction::Set)]
        local_only: bool,
    },
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PluginCommand {
    version: u8,
    #[serde(rename = "type")]
    kind: String,
    #[serde(default, deserialize_with = "present_text")]
    id: Option<String>,
}

fn present_text<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> std::result::Result<Option<String>, D::Error> {
    String::deserialize(deserializer).map(Some)
}

enum PluginIn {
    PairingBegin,
    DeviceList,
    DeviceForget { id: String },
    NetworkChange,
    Shutdown,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TlsRelease {
    version: u8,
    #[serde(rename = "type")]
    kind: String,
}

async fn wait_tls_release(deadline: Duration) -> Result<()> {
    let (sender, receiver) = tokio::sync::oneshot::channel();
    // Tokio stdin owns an uncancellable blocking-pool read, which would keep
    // runtime shutdown waiting after this command's lease deadline. This bounded
    // reader belongs only to the one-shot native process and ends with it.
    std::thread::spawn(move || {
        let result = (|| -> Result<()> {
            use std::io::Read as _;
            let mut input = std::io::stdin().lock();
            let mut bytes = Vec::new();
            loop {
                let mut byte = [0u8; 1];
                input.read_exact(&mut byte)?;
                if byte[0] == b'\n' {
                    break;
                }
                if bytes.len() == 128 {
                    bail!("TLS release exceeds byte limit");
                }
                bytes.push(byte[0]);
            }
            let release: TlsRelease = serde_json::from_slice(&bytes)?;
            if release.version != 1 || release.kind != "tls-release" {
                bail!("invalid TLS lease release");
            }
            Ok(())
        })();
        let _ = sender.send(result);
    });
    timeout(deadline, receiver).await??
}

fn decode_command(line: &str) -> Result<PluginIn> {
    if line.len() > MAX_STDIN_LINE {
        bail!("stdio command exceeds byte limit");
    }
    let m: PluginCommand = serde_json::from_str(line).context("invalid stdio command")?;
    if m.version != STDIO_VERSION {
        bail!("unsupported stdio version");
    }
    match (m.kind.as_str(), m.id) {
        ("pairing-begin", None) => Ok(PluginIn::PairingBegin),
        ("device-list", None) => Ok(PluginIn::DeviceList),
        ("network-change", None) => Ok(PluginIn::NetworkChange),
        ("shutdown", None) => Ok(PluginIn::Shutdown),
        ("device-forget", Some(id)) => {
            let parsed: EndpointId = id.parse().context("invalid device id")?;
            if parsed.to_string() != id {
                bail!("device id is not canonical");
            }
            Ok(PluginIn::DeviceForget { id })
        }
        _ => bail!("unsupported stdio fields or command"),
    }
}

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "kebab-case")]
enum PluginOut {
    Ready {
        endpoint_id: String,
        direct_addresses: Vec<String>,
        local_only: bool,
    },
    Pairing {
        code: String,
        expires_in_sec: u64,
    },
    PairingClosed {
        reason: String,
    },
    PairingDone {
        peer: String,
        name: String,
    },
    PeerConnected {
        peer: String,
        name: String,
    },
    PeerPath {
        peer: String,
        kind: String,
        remote: String,
    },
    PeerDisconnected {
        peer: String,
    },
    ProxyOpened {
        peer: String,
    },
    Devices {
        devices: Vec<DeviceView>,
    },
    Error {
        code: String,
        message: String,
        /// Whether the failure ends the channel. An absent flag means fatal.
        #[serde(skip_serializing_if = "Option::is_none")]
        fatal: Option<bool>,
    },
    /// The reported unreachable relay set recovered; carries no payload.
    RelayRecovered,
    RelayProbes {
        probes: Vec<relay_probe::RelayDiagnostic>,
    },
    Stopped,
    ProxyReady {
        origin: String,
    },
}

fn emit(event: &PluginOut) {
    let mut value = serde_json::to_value(event).expect("event is serializable");
    value
        .as_object_mut()
        .expect("event is an object")
        .insert("version".into(), STDIO_VERSION.into());
    println!("{}", value);
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct PairedStore {
    devices: Vec<PairedDevice>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct PairedDevice {
    id: String,
    name: String,
    paired_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    relay_policy: Option<String>,
}

fn connection_policy(conn: &Connection) -> Option<String> {
    [RelayPolicy::CustomOnly, RelayPolicy::RelayOnly]
        .into_iter()
        .find(|policy| conn.alpn() == policy_alpn(*policy))
        .map(|policy| policy.as_str().to_string())
}

#[derive(Serialize)]
struct DeviceView {
    id: String,
    name: String,
    paired_at: String,
    online: bool,
}

struct PairingWindow {
    code: String,
    deadline: tokio::time::Instant,
    attempts: u32,
}

struct PeerConn {
    generation: u64,
    conn: Connection,
    migration_offered: Arc<AtomicBool>,
    // At most one previous generation can drain for an authenticated peer.
    draining: Option<Box<PeerConn>>,
}

impl PeerConn {
    fn close(self, code: u8, reason: &'static [u8]) {
        self.conn.close(code.into(), reason);
        if let Some(old) = self.draining {
            old.conn.close(code.into(), reason);
        }
    }
}

struct HostState {
    store_path: PathBuf,
    store: PairedStore,
    pairing: Option<PairingWindow>,
    conns: HashMap<String, PeerConn>,
    next_generation: u64,
    shutdown: watch::Sender<bool>,
}

/// Closing an owning handler always terminates its transport and child streams.
struct CloseConnection(Connection);
impl Drop for CloseConnection {
    fn drop(&mut self) {
        self.0.close(0u8.into(), b"control closed");
    }
}

fn default_data_dir(name: &str) -> PathBuf {
    #[cfg(windows)]
    {
        dirs::home_dir()
            .expect("Windows user profile must be available")
            .join(format!(".{name}"))
    }
    #[cfg(not(windows))]
    dirs::config_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join(name)
}

/// An OS-owned profile lock prevents concurrent identity/authorization updates.
fn lock_data_dir(dir: &Path) -> Result<std::fs::File> {
    create_private_directory(dir)?;
    if std::fs::symlink_metadata(dir)?.file_type().is_symlink() {
        bail!("data directory must not be a symbolic link");
    }
    let path = dir.join("host.lock");
    if std::fs::symlink_metadata(&path).is_ok_and(|m| m.file_type().is_symlink()) {
        bail!("profile lock must not be a symbolic link");
    }
    let file = open_private_lock_file(&path).context("cannot open profile lock")?;
    file.try_lock()
        .context("another host owns this data directory")?;
    Ok(file)
}

fn check_loopback(address: SocketAddr, allow_zero: bool) -> Result<SocketAddr> {
    if !address.ip().is_loopback() || (!allow_zero && address.port() == 0) {
        bail!("address must be an explicit non-wildcard loopback socket");
    }
    Ok(address)
}

fn load_store(path: &Path) -> Result<PairedStore> {
    let metadata = match std::fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(PairedStore::default()),
        Err(error) => return Err(error).context("cannot inspect paired-device state"),
    };
    if metadata.file_type().is_symlink()
        || !metadata.is_file()
        || metadata.len() > MAX_STORE_BYTES as u64
    {
        bail!("paired-device state is not a bounded regular file");
    }
    let store: PairedStore = serde_json::from_slice(
        &read_private_file(path, MAX_STORE_BYTES).context("cannot read paired-device state")?,
    )
    .context("paired-device state is invalid")?;
    if store.devices.len() > MAX_DEVICES {
        bail!("paired-device state exceeds device limit");
    }
    let mut seen = HashSet::new();
    for device in &store.devices {
        let parsed: EndpointId = device.id.parse().context("invalid stored peer id")?;
        if parsed.to_string() != device.id || !seen.insert(&device.id) {
            bail!("stored peer id is duplicate or not canonical");
        }
        validate_device_name(&device.name)?;
        if device
            .relay_policy
            .as_deref()
            .is_some_and(|value| !matches!(value, "custom-only" | "relay-only"))
        {
            bail!("stored relay policy is invalid");
        }
        if !device.paired_at.starts_with("unix:")
            || device.paired_at.len() > 32
            || device.paired_at[5..].parse::<u64>().is_err()
        {
            bail!("invalid pairing timestamp");
        }
    }
    Ok(store)
}

fn save_store(path: &Path, store: &PairedStore) -> Result<()> {
    write_private(path, &serde_json::to_vec_pretty(store)?)
}

fn begin_pairing(state: &mut HostState) {
    let code = format!("{:06}", rand::rng().random_range(0..1_000_000u32));
    emit(&PluginOut::Pairing {
        code: code.clone(),
        expires_in_sec: PAIRING_TTL.as_secs(),
    });
    state.pairing = Some(PairingWindow {
        code,
        deadline: tokio::time::Instant::now() + PAIRING_TTL,
        attempts: 0,
    });
}

fn device_views(state: &HostState) -> Vec<DeviceView> {
    state
        .store
        .devices
        .iter()
        .map(|d| DeviceView {
            id: d.id.clone(),
            name: d.name.clone(),
            paired_at: d.paired_at.clone(),
            online: state.conns.contains_key(&d.id),
        })
        .collect()
}

fn effective_relay_urls(cli_urls: Vec<String>) -> Vec<String> {
    if !cli_urls.is_empty() {
        return cli_urls;
    }
    std::env::var("DSH_IROH_RELAY_URL")
        .ok()
        .map(|value| {
            value
                .split(',')
                .map(str::trim)
                .filter(|part| !part.is_empty())
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default()
}

async fn make_endpoint(
    secret: iroh::SecretKey,
    local_only: bool,
    relay_urls: &[String],
) -> Result<Endpoint> {
    let builder = if local_only {
        Endpoint::builder(presets::Minimal)
            .clear_ip_transports()
            .bind_addr(SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0))?
    } else {
        let builder = Endpoint::builder(presets::N0);
        match dsh_mobile_iroh_core::relay_mode_from_urls(relay_urls)? {
            Some(mode) => builder.relay_mode(mode),
            None => builder,
        }
    };
    Ok(builder
        .secret_key(secret)
        .alpns(vec![ALPN_V1.to_vec(), ALPN.to_vec()])
        .bind()
        .await?)
}

async fn make_policy_endpoint(
    secret: iroh::SecretKey,
    local_only: bool,
    urls: &[String],
    policy: RelayPolicy,
) -> Result<Endpoint> {
    if policy == RelayPolicy::Mixed {
        return make_endpoint(secret, local_only, urls).await;
    }
    if local_only {
        bail!("strict relay policy cannot be local-only");
    }
    Ok(relay_builder(urls, policy)?
        .secret_key(secret)
        .alpns(vec![policy_alpn(policy).to_vec()])
        .bind()
        .await?)
}

struct FallbackSlot {
    endpoint: Endpoint,
    accept_task: tokio::task::JoinHandle<()>,
    sleep_task: tokio::task::JoinHandle<()>,
}

struct FallbackState {
    closed: bool,
    slot: Option<FallbackSlot>,
}

struct CloseEndpointOnDrop(Option<Endpoint>);

impl Drop for CloseEndpointOnDrop {
    fn drop(&mut self) {
        if let Some(ep) = self.0.take() {
            if let Ok(handle) = tokio::runtime::Handle::try_current() {
                handle.spawn(async move {
                    ep.close().await;
                });
            }
        }
    }
}

/// Lazily-created pure-n0 endpoint used only when an ALPN v1 peer stays on a
/// configured punch-only relay beyond `grace_window`. Uses `presets::Minimal`
/// without `PkarrPublisher` so `dns.iroh.link` is not overwritten.
struct FallbackN0 {
    secret: iroh::SecretKey,
    punch_only_relays: Vec<iroh::RelayUrl>,
    grace_window: Duration,
    retry_cooldown: Duration,
    state: Arc<Mutex<HostState>>,
    proxy_target: Option<SocketAddr>,
    connections: Arc<Semaphore>,
    streams: Arc<Semaphore>,
    slot: Mutex<FallbackState>,
}

impl FallbackN0 {
    fn new(
        secret: iroh::SecretKey,
        punch_only_relays: Vec<iroh::RelayUrl>,
        state: Arc<Mutex<HostState>>,
        proxy_target: Option<SocketAddr>,
        streams: Arc<Semaphore>,
    ) -> Self {
        Self {
            secret,
            punch_only_relays,
            grace_window: FALLBACK_GRACE_WINDOW,
            retry_cooldown: FALLBACK_RETRY_COOLDOWN,
            state,
            proxy_target,
            connections: Arc::new(Semaphore::new(MAX_CONNECTIONS)),
            streams,
            slot: Mutex::new(FallbackState {
                closed: false,
                slot: None,
            }),
        }
    }

    fn ensure_online_relay(
        self: Arc<Self>,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Option<iroh::RelayUrl>> + Send>> {
        Box::pin(async move {
            let existing = {
                let guard = self.slot.lock().await;
                if guard.closed {
                    return None;
                }
                guard.slot.as_ref().map(|slot| slot.endpoint.clone())
            };
            let ep = match existing {
                Some(ep) => ep,
                None => {
                    let mut new_ep = CloseEndpointOnDrop(Some(
                        Endpoint::builder(presets::Minimal)
                            .relay_mode(iroh::RelayMode::Default)
                            .secret_key(self.secret.clone())
                            .alpns(vec![ALPN_DRAIN.to_vec(), ALPN_V1.to_vec(), ALPN.to_vec()])
                            .bind()
                            .await
                            .ok()?,
                    ));
                    let (ep, unused) = {
                        let mut guard = self.slot.lock().await;
                        if guard.closed {
                            (None, new_ep.0.take())
                        } else if let Some(slot) = guard.slot.as_ref() {
                            (Some(slot.endpoint.clone()), new_ep.0.take())
                        } else {
                            let ep = new_ep.0.take().expect("endpoint just bound");
                            let accept_ep = ep.clone();
                            let state = self.state.clone();
                            let proxy_target = self.proxy_target;
                            let connections = self.connections.clone();
                            let streams = self.streams.clone();
                            let accept_task = tokio::spawn(async move {
                                let mut handlers = JoinSet::new();
                                loop {
                                    tokio::select! {
                                        result = handlers.join_next(), if !handlers.is_empty() => {
                                            if let Some(Err(error)) = result {
                                                eprintln!("fallback connection task failed: {error}");
                                            }
                                        }
                                        incoming = accept_ep.accept() => {
                                            let Some(incoming) = incoming else { break; };
                                            let Ok(permit) = connections.clone().try_acquire_owned() else {
                                                incoming.refuse();
                                                continue;
                                            };
                                            let state = state.clone();
                                            let streams = streams.clone();
                                            handlers.spawn(async move {
                                                let _permit = permit;
                                                // Connections accepted on the pure-n0 endpoint never migrate again.
                                                if let Err(error) =
                                                    handle_phone(incoming, state, proxy_target, streams, None).await
                                                {
                                                    eprintln!("fallback inbound transport rejected: {error}");
                                                }
                                            });
                                        }
                                    }
                                }
                                handlers.abort_all();
                                while handlers.join_next().await.is_some() {}
                            });
                            let sleep_task =
                                tokio::spawn(sleep_watch::watch_sleep(ep.clone(), None));
                            guard.slot = Some(FallbackSlot {
                                endpoint: ep.clone(),
                                accept_task,
                                sleep_task,
                            });
                            (Some(ep), None)
                        }
                    };
                    if let Some(unused) = unused {
                        unused.close().await;
                    }
                    ep?
                }
            };
            timeout(FALLBACK_ONLINE_BUDGET, ep.online()).await.ok()?;
            let url = ep.addr().relay_urls().next().cloned()?;
            if self.punch_only_relays.iter().any(|r| r == &url) || !is_default_n0_relay(&url) {
                return None;
            }
            Some(url)
        })
    }

    async fn network_change(&self) {
        let ep = self
            .slot
            .lock()
            .await
            .slot
            .as_ref()
            .map(|slot| slot.endpoint.clone());
        if let Some(ep) = ep {
            if let Ok(dns) = ep.dns_resolver() {
                dns.reset();
            }
            ep.network_change().await;
        }
    }

    async fn close(&self) {
        let slot = {
            let mut guard = self.slot.lock().await;
            guard.closed = true;
            guard.slot.take()
        };
        if let Some(slot) = slot {
            slot.accept_task.abort();
            slot.sleep_task.abort();
            let _ = slot.accept_task.await;
            let _ = slot.sleep_task.await;
            slot.endpoint.close().await;
        }
    }
}

#[tokio::main]
async fn main() -> Result<()> {
    let cli = Cli::parse();
    dsh_mobile_iroh_core::i18n::set_from_tag(&cli.lang);
    let tls_force = matches!(&cli.command, Command::TlsRenew { .. });
    match cli.command {
        Command::TlsPrepare {
            data_dir,
            leaf_validity_days,
            renew_before_days,
            hold,
            lease_timeout_ms,
        }
        | Command::TlsRenew {
            data_dir,
            leaf_validity_days,
            renew_before_days,
            hold,
            lease_timeout_ms,
        } => {
            let policy = tls::Policy {
                leaf_validity_days,
                renew_before_days,
            };
            let (state, lease) = if hold {
                tls::prepare_held(&data_dir, policy, tls_force)
                    .map(|(state, lease)| (state, Some(lease)))
            } else {
                tls::prepare(&data_dir, policy, tls_force).map(|state| (state, None))
            }
            .map_err(|_| anyhow::anyhow!("host TLS preparation failed"))?;
            println!("{}", serde_json::to_string(&state)?);
            if hold {
                std::io::Write::flush(&mut std::io::stdout())?;
                wait_tls_release(Duration::from_millis(lease_timeout_ms))
                    .await
                    .map_err(|_| anyhow::anyhow!("host TLS lease release failed"))?;
            }
            drop(lease);
        }
        Command::TlsStatus { data_dir } => {
            let state =
                tls::status(&data_dir).map_err(|_| anyhow::anyhow!("host TLS status failed"))?;
            println!("{}", serde_json::to_string(&state)?);
        }
        Command::OperatorConfigLoad { data_dir } => {
            let state = operator_config::load(&data_dir)
                .map_err(|_| anyhow::anyhow!("host operator configuration load failed"))?;
            println!("{}", serde_json::to_string(&state)?);
        }
        Command::OperatorConfigSave {
            data_dir,
            upstream_origin,
            local_port,
            local_only,
        } => {
            let state = operator_config::save(&data_dir, &upstream_origin, local_port, local_only)
                .map_err(|_| anyhow::anyhow!("host operator configuration save failed"))?;
            println!("{}", serde_json::to_string(&state)?);
        }
        Command::PreferenceLoad { data_dir } => {
            let state = preferences::load(&data_dir)
                .map_err(|_| anyhow::anyhow!("host preference load failed"))?;
            println!("{}", serde_json::to_string(&state)?);
        }
        Command::PreferenceSave { data_dir, enabled } => {
            let state = preferences::save(&data_dir, enabled)
                .map_err(|_| anyhow::anyhow!("host preference save failed"))?;
            println!("{}", serde_json::to_string(&state)?);
        }
        Command::Id { data_dir } => {
            let dir = data_dir.unwrap_or_else(|| default_data_dir("dsh-mobile-iroh"));
            println!(
                "{}",
                tls::load_identity(&dir)
                    .map_err(|_| anyhow::anyhow!("host identity unavailable"))?
                    .public()
            );
        }
        Command::Host {
            data_dir,
            pair,
            proxy_target,
            local_only,
            relay_url,
            relay_recovery,
            relay_probes,
            relay_fallback_n0,
            relay_policy,
        } => {
            host_main(
                data_dir.unwrap_or_else(|| default_data_dir("dsh-mobile-iroh")),
                pair,
                proxy_target,
                local_only,
                effective_relay_urls(relay_url),
                relay_recovery,
                relay_probes,
                relay_fallback_n0,
                relay_policy,
            )
            .await?
        }
        Command::PhoneSim {
            data_dir,
            peer,
            peer_address,
            code,
            name,
            proxy_listen,
            local_only,
            relay_url,
            relay_policy,
        } => {
            phone_sim_main(
                data_dir.unwrap_or_else(|| default_data_dir("dsh-mobile-iroh-phone-sim")),
                peer,
                peer_address,
                code,
                name,
                proxy_listen,
                local_only,
                effective_relay_urls(relay_url),
                relay_policy,
            )
            .await?
        }
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn host_main(
    data_dir: PathBuf,
    pair: bool,
    proxy_target: Option<SocketAddr>,
    local_only: bool,
    relay_urls: Vec<String>,
    relay_recovery: bool,
    relay_probes: bool,
    relay_fallback_n0: bool,
    relay_policy: RelayPolicy,
) -> Result<()> {
    let proxy_target = proxy_target
        .map(|target| check_loopback(target, false))
        .transpose()?;
    let _lease = lock_data_dir(&data_dir)?;
    let store_path = data_dir.join("paired.json");
    let store = load_store(&store_path)?;
    let secret =
        tls::load_identity(&data_dir).map_err(|_| anyhow::anyhow!("host identity unavailable"))?;
    // An unusable relay list is a configuration error the panel must see, not a
    // silent fallback: report it as a structured event before the endpoint starts.
    let configured =
        match dsh_mobile_iroh_core::parse_relay_urls(relay_urls.iter().map(String::as_str)) {
            Ok(urls) => urls,
            Err(error) => {
                emit(&PluginOut::Error {
                    code: "relay_invalid".to_string(),
                    message: format!("{error:#}"),
                    fatal: None,
                });
                return Err(error);
            }
        };
    let configured_relay_urls: Vec<iroh::RelayUrl> = configured
        .iter()
        .filter_map(|url| url.parse::<iroh::RelayUrl>().ok())
        .collect();
    let endpoint =
        make_policy_endpoint(secret.clone(), local_only, &configured, relay_policy).await?;
    let (shutdown, mut shutdown_rx) = watch::channel(false);
    let mut state = HostState {
        store_path,
        store,
        pairing: None,
        conns: HashMap::new(),
        next_generation: 0,
        shutdown,
    };
    emit(&PluginOut::Ready {
        endpoint_id: endpoint.id().to_string(),
        direct_addresses: endpoint
            .addr()
            .ip_addrs()
            .map(ToString::to_string)
            .collect(),
        local_only,
    });
    if pair || state.store.devices.is_empty() {
        begin_pairing(&mut state);
    }
    // The configured relays are watched in the background: a relay that stops
    // answering is a degradation hint, not a reason to end the channel. The
    // default n0 path configures no relay and therefore reports nothing.
    let relay_watch = if local_only || configured.is_empty() {
        None
    } else {
        Some(tokio::spawn(relay_probe::watch_relays(
            endpoint.clone(),
            configured.clone(),
            relay_probe::tcp_probe(),
            relay_recovery,
        )))
    };
    let (diagnostic_reprobe, receiver) = tokio::sync::watch::channel(0u64);
    let diagnostic_watch = if local_only || configured.is_empty() {
        None
    } else {
        let map = if relay_policy == RelayPolicy::Mixed {
            dsh_mobile_iroh_core::relay_mode_from_urls(&configured)?
                .unwrap()
                .relay_map()
                .clone()
        } else {
            iroh::RelayMap::try_from_iter(configured.iter().map(String::as_str))?
        };
        Some(tokio::spawn(relay_probe::watch_diagnostics(
            endpoint.clone(),
            configured.clone(),
            map,
            relay_policy == RelayPolicy::RelayOnly,
            relay_policy == RelayPolicy::Mixed && !relay_fallback_n0,
            relay_probes,
            receiver,
        )))
    };
    let sleep_watch = if local_only {
        None
    } else {
        Some(tokio::spawn(sleep_watch::watch_sleep(
            endpoint.clone(),
            Some(diagnostic_reprobe.clone()),
        )))
    };
    let state = Arc::new(Mutex::new(state));
    let mut handlers = JoinSet::new();
    let connections = Arc::new(Semaphore::new(MAX_CONNECTIONS));
    let streams = Arc::new(Semaphore::new(MAX_GLOBAL_PROXY_STREAMS));
    let fallback_n0 = if relay_policy == RelayPolicy::Mixed
        && relay_fallback_n0
        && !local_only
        && !configured_relay_urls.is_empty()
    {
        Some(Arc::new(FallbackN0::new(
            secret,
            configured_relay_urls,
            state.clone(),
            proxy_target,
            streams.clone(),
        )))
    } else {
        None
    };
    let mut stdin = Box::pin(stdin_loop(
        tokio::io::stdin(),
        state.clone(),
        Some(endpoint.clone()),
        fallback_n0.clone(),
        Some(diagnostic_reprobe.clone()),
    ));
    let failure = loop {
        tokio::select! {
            result = &mut stdin => break result.err(),
            _ = tokio::signal::ctrl_c() => break None,
            _ = shutdown_rx.changed() => break Some(anyhow::anyhow!("authorization persistence failed")),
            result = handlers.join_next(), if !handlers.is_empty() => {
                if let Some(Err(error)) = result { eprintln!("host connection task failed: {error}"); }
            }
            incoming = endpoint.accept() => {
                let Some(incoming) = incoming else { break None; };
                if !allow_incoming(&incoming, &configured, relay_policy) { incoming.refuse(); continue; }
                let Ok(permit) = connections.clone().try_acquire_owned() else { incoming.refuse(); continue; };
                let state = state.clone();
                let streams = streams.clone();
                let fallback = fallback_n0.clone();
                handlers.spawn(async move {
                    let _permit = permit;
                    if let Err(error) = handle_phone(incoming, state, proxy_target, streams, fallback).await { eprintln!("inbound transport rejected: {error}"); }
                });
            }
        }
    };
    {
        let mut state = state.lock().await;
        state.pairing = None;
        for (_, peer) in state.conns.drain() {
            peer.close(0, b"host stopped");
        }
    }
    endpoint.close().await;
    handlers.abort_all();
    while handlers.join_next().await.is_some() {}
    if let Some(fallback) = fallback_n0 {
        fallback.close().await;
    }
    if let Some(watch) = relay_watch {
        watch.abort();
    }
    if let Some(watch) = sleep_watch {
        watch.abort();
    }
    drop(diagnostic_reprobe);
    if let Some(watch) = diagnostic_watch {
        watch.abort();
        let _ = watch.await;
    }
    emit(&PluginOut::Stopped);
    if let Some(error) = failure {
        return Err(error);
    }
    Ok(())
}

async fn stdin_loop<R: AsyncRead + Unpin>(
    mut input: R,
    state: Arc<Mutex<HostState>>,
    endpoint: Option<Endpoint>,
    fallback: Option<Arc<FallbackN0>>,
    reprobe: Option<watch::Sender<u64>>,
) -> Result<()> {
    loop {
        // Keep no more than one bounded line; EOF at a line boundary is normal shutdown.
        let mut first = [0u8; 1];
        if input.read(&mut first).await? == 0 {
            return Ok(());
        }
        let mut prefixed = tokio::io::AsyncReadExt::chain(&first[..], &mut input);
        let line = read_line_bounded(&mut prefixed, MAX_STDIN_LINE).await?;
        let command = match decode_command(&line) {
            Ok(command) => command,
            Err(_) => {
                emit(&PluginOut::Error {
                    code: "invalid-command".into(),
                    message: "Invalid or unsupported sidecar command".into(),
                    fatal: None,
                });
                return Err(anyhow::anyhow!("invalid sidecar command"));
            }
        };
        if matches!(command, PluginIn::NetworkChange) {
            if let Some(ref endpoint) = endpoint {
                if let Ok(dns) = endpoint.dns_resolver() {
                    dns.reset();
                }
                endpoint.network_change().await;
            }
            if let Some(ref fallback) = fallback {
                fallback.network_change().await;
            }
            if let Some(ref reprobe) = reprobe {
                reprobe.send_modify(|v| *v = v.wrapping_add(1));
            }
            continue;
        }
        let mut state = state.lock().await;
        match command {
            PluginIn::NetworkChange => unreachable!("handled before locking state"),
            PluginIn::Shutdown => return Ok(()),
            PluginIn::PairingBegin => begin_pairing(&mut state),
            PluginIn::DeviceList => emit(&PluginOut::Devices {
                devices: device_views(&state),
            }),
            PluginIn::DeviceForget { id } => {
                let mut next = state.store.clone();
                next.devices.retain(|device| device.id != id);
                save_store(&state.store_path, &next).context("cannot persist device revocation")?;
                state.store = next;
                if let Some(peer) = state.conns.remove(&id) {
                    peer.close(1, b"revoked");
                }
                emit(&PluginOut::Devices {
                    devices: device_views(&state),
                });
            }
        }
    }
}

async fn handle_phone(
    incoming: iroh::endpoint::Incoming,
    state: Arc<Mutex<HostState>>,
    target: Option<SocketAddr>,
    global_streams: Arc<Semaphore>,
    fallback: Option<Arc<FallbackN0>>,
) -> Result<()> {
    let conn = timeout(HANDSHAKE_BUDGET, incoming)
        .await
        .context("TLS handshake timed out")??;
    let _close = CloseConnection(conn.clone());
    let remote = conn.remote_id().to_string();
    let authorized = authorize(&conn, &remote, state.clone()).await?;
    let generation = authorized.generation;
    let result = serve_peer(
        &conn,
        &remote,
        authorized.control,
        authorized.migration_offered,
        target,
        global_streams,
        fallback,
    )
    .await;
    let mut state = state.lock().await;
    if let Some(peer) = state.conns.get_mut(&remote) {
        if peer.generation == generation {
            // The fallback may disappear before the client receives HelloOk.
            // Keep the original session registered until it actually closes.
            if let Some(old) = peer
                .draining
                .take()
                .filter(|old| old.conn.close_reason().is_none())
            {
                *peer = *old;
            } else {
                state.conns.remove(&remote);
                emit(&PluginOut::PeerDisconnected { peer: remote });
            }
        } else if peer
            .draining
            .as_ref()
            .is_some_and(|old| old.generation == generation)
        {
            peer.draining = None;
        }
    }
    result
}

struct AuthorizedPeer {
    generation: u64,
    migration_offered: Arc<AtomicBool>,
    control: (iroh::endpoint::SendStream, iroh::endpoint::RecvStream),
}

async fn authorize(
    conn: &Connection,
    remote: &str,
    state: Arc<Mutex<HostState>>,
) -> Result<AuthorizedPeer> {
    let (mut send, mut recv) = timeout(HANDSHAKE_BUDGET, conn.accept_bi())
        .await
        .context("control stream timed out")??;
    let first = timeout(
        HANDSHAKE_BUDGET,
        read_line_bounded(&mut recv, MAX_UNPAIRED_LINE),
    )
    .await
    .context("control handshake timed out")??;
    let message = decode_wire(&first)?;
    let mut state = state.lock().await;
    let paired = state.store.devices.iter().any(|device| device.id == remote);
    let relay_policy = connection_policy(conn);
    let migrating = conn.alpn() == ALPN_DRAIN;
    if migrating
        && (!matches!(message, Wire::Hello { .. })
            || !state.conns.get(remote).is_some_and(|peer| {
                peer.conn.alpn() == ALPN_V1
                    && peer.conn.close_reason().is_none()
                    && peer.migration_offered.load(Ordering::Acquire)
            }))
    {
        bail!("fallback connection requires a pending relay migration");
    }
    let (name, ack) = match (paired, message) {
        (true, Wire::Hello { name })
            if state
                .store
                .devices
                .iter()
                .any(|device| device.id == remote && device.relay_policy == relay_policy) =>
        {
            (name, Wire::HelloOk)
        }
        (_, Wire::Pair { code, name }) => {
            let verdict = match state.pairing.as_mut() {
                None => Err(PAIR_NO_WINDOW),
                Some(window) if window.deadline <= tokio::time::Instant::now() => Err(PAIR_EXPIRED),
                Some(window) if window.attempts >= PAIRING_MAX_ATTEMPTS => {
                    Err(PAIR_TOO_MANY_ATTEMPTS)
                }
                Some(window) => {
                    window.attempts += 1;
                    if window.code == code {
                        Ok(())
                    } else if window.attempts >= PAIRING_MAX_ATTEMPTS {
                        Err(PAIR_TOO_MANY_ATTEMPTS)
                    } else {
                        Err(PAIR_BAD_CODE)
                    }
                }
            };
            if let Err(reason) = verdict {
                if state.pairing.as_ref().is_some_and(|w| {
                    w.attempts >= PAIRING_MAX_ATTEMPTS || w.deadline <= tokio::time::Instant::now()
                }) {
                    state.pairing = None;
                    emit(&PluginOut::PairingClosed {
                        reason: reason.into(),
                    });
                }
                drop(state);
                timeout(
                    PROXY_OPEN_BUDGET,
                    write_line(
                        &mut send,
                        &encode_wire(&Wire::PairFail {
                            reason: reason.into(),
                        })?,
                    ),
                )
                .await??;
                send.finish()?;
                let _ = timeout(Duration::from_secs(1), send.stopped()).await;
                bail!("pairing rejected");
            }
            if !paired && state.store.devices.len() >= MAX_DEVICES {
                if state
                    .pairing
                    .as_ref()
                    .is_some_and(|w| w.attempts >= PAIRING_MAX_ATTEMPTS)
                {
                    state.pairing = None;
                    emit(&PluginOut::PairingClosed {
                        reason: PAIR_TOO_MANY_ATTEMPTS.into(),
                    });
                }
                drop(state);
                timeout(
                    PROXY_OPEN_BUDGET,
                    write_line(
                        &mut send,
                        &encode_wire(&Wire::PairFail {
                            reason: PAIR_DEVICE_LIMIT.into(),
                        })?,
                    ),
                )
                .await??;
                send.finish()?;
                let _ = timeout(Duration::from_secs(1), send.stopped()).await;
                bail!("paired-device limit reached");
            }
            let mut next = state.store.clone();
            if let Some(device) = next.devices.iter_mut().find(|device| device.id == remote) {
                device.name = name.clone();
                device.relay_policy = relay_policy.clone();
            } else {
                next.devices.push(PairedDevice {
                    id: remote.into(),
                    name: name.clone(),
                    paired_at: chrono_now(),
                    relay_policy: relay_policy.clone(),
                });
            }
            if let Err(error) = save_store(&state.store_path, &next) {
                let _ = state.shutdown.send(true);
                return Err(error).context("cannot persist new peer");
            }
            state.store = next;
            state.pairing = None;
            emit(&PluginOut::PairingDone {
                peer: remote.into(),
                name: name.clone(),
            });
            (name, Wire::PairOk)
        }
        _ => bail!("unauthorized or invalid control handshake"),
    };
    // Keep authorization and registration indivisible with respect to revocation.
    // The peer write is bounded and only contains a small handshake ACK.
    timeout(
        PROXY_OPEN_BUDGET,
        write_line(&mut send, &encode_wire(&ack)?),
    )
    .await??;
    state.next_generation = state
        .next_generation
        .checked_add(1)
        .context("connection generation exhausted")?;
    let generation = state.next_generation;
    let migration_offered = Arc::new(AtomicBool::new(false));
    let mut current = PeerConn {
        generation,
        conn: conn.clone(),
        migration_offered: migration_offered.clone(),
        draining: None,
    };
    if let Some(previous) = state.conns.remove(remote) {
        if migrating {
            current.draining = Some(Box::new(previous));
        } else {
            previous.close(1, b"replaced");
        }
    }
    state.conns.insert(remote.into(), current);
    drop(state);
    emit(&PluginOut::PeerConnected {
        peer: remote.into(),
        name,
    });
    Ok(AuthorizedPeer {
        generation,
        migration_offered,
        control: (send, recv),
    })
}

/// Report a peer path without Rust debug formatting: a relay shows its host
/// name, a direct path its socket address.
fn describe_transport_addr(address: &TransportAddr) -> (String, String) {
    match address {
        TransportAddr::Relay(url) => (
            "relay".to_string(),
            url.host_str().unwrap_or_default().to_string(),
        ),
        TransportAddr::Ip(socket) => ("direct".to_string(), socket.to_string()),
        TransportAddr::Custom(_) => ("direct".to_string(), address.to_string()),
        _ => ("direct".to_string(), address.to_string()),
    }
}

fn selected_path_on_punch_relay(conn: &Connection, punch_only_relays: &[iroh::RelayUrl]) -> bool {
    conn.paths()
        .iter()
        .find(|p| p.is_selected())
        .is_some_and(|p| is_configured_relay(p.remote_addr(), punch_only_relays))
}

async fn serve_peer(
    conn: &Connection,
    remote: &str,
    control_stream: (iroh::endpoint::SendStream, iroh::endpoint::RecvStream),
    migration_offered: Arc<AtomicBool>,
    target: Option<SocketAddr>,
    global_streams: Arc<Semaphore>,
    fallback: Option<Arc<FallbackN0>>,
) -> Result<()> {
    let (mut control_send, mut recv) = control_stream;
    let mut streams = JoinSet::new();
    let local_streams = Arc::new(Semaphore::new(MAX_PROXY_STREAMS));
    let mut path_tick = tokio::time::interval(Duration::from_millis(500));
    let mut reported_path = None;
    let mut proxy_announced = false;
    let mut punch_relay_since: Option<tokio::time::Instant> = None;
    let mut last_migrate_attempt: Option<tokio::time::Instant> = None;
    let mut pending_fallback: Option<tokio::task::JoinHandle<Option<iroh::RelayUrl>>> = None;
    let control = read_line_bounded(&mut recv, MAX_UNPAIRED_LINE);
    tokio::pin!(control);
    let result = loop {
        tokio::select! {
            result = &mut control => break result.and_then(|line| { decode_wire(&line)?; bail!("unexpected post-handshake control message") }),
            _ = conn.closed() => break Ok(()),
            _ = path_tick.tick() => {
                let selected = conn.paths().iter().find(|p| p.is_selected()).map(|p| describe_transport_addr(p.remote_addr()));
                if selected != reported_path {
                    if let Some((kind, address)) = &selected { emit(&PluginOut::PeerPath { peer: remote.into(), kind: kind.clone(), remote: address.clone() }); }
                    reported_path = selected;
                }
                if let Some(fb) = fallback.as_ref().filter(|_| conn.alpn() == ALPN_V1) {
                    if !selected_path_on_punch_relay(conn, &fb.punch_only_relays) {
                        punch_relay_since = None;
                    } else {
                        let since = *punch_relay_since.get_or_insert_with(tokio::time::Instant::now);
                        if since.elapsed() >= fb.grace_window
                            && pending_fallback.is_none()
                            && last_migrate_attempt
                                .is_none_or(|t| t.elapsed() >= fb.retry_cooldown)
                        {
                            last_migrate_attempt = Some(tokio::time::Instant::now());
                            pending_fallback = Some(tokio::spawn(fb.clone().ensure_online_relay()));
                        }
                    }
                }
            }
            result = async { pending_fallback.as_mut().unwrap().await }, if pending_fallback.is_some() => {
                pending_fallback = None;
                if let Ok(Some(relay_url)) = result {
                    if let Some(fb) = fallback.as_ref().filter(|_| conn.alpn() == ALPN_V1) {
                        if selected_path_on_punch_relay(conn, &fb.punch_only_relays) {
                            if let Ok(canonical) = parse_n0_fallback_relay_url(
                                relay_url.as_str(),
                                &fb.punch_only_relays,
                            ) {
                                if let Ok(line) = encode_wire(&Wire::RelayMigrate {
                                    relay_url: canonical.to_string(),
                                }) {
                                    migration_offered.store(true, Ordering::Release);
                                    let _ = timeout(
                                        PROXY_OPEN_BUDGET,
                                        write_line(&mut control_send, &line),
                                    )
                                    .await;
                                }
                            }
                        }
                    }
                }
            }
            _ = streams.join_next(), if !streams.is_empty() => {},
            incoming = conn.accept_bi() => {
                let (mut send, mut recv) = match incoming { Ok(value) => value, Err(_) => break Ok(()) };
                let (Some(target), Ok(local), Ok(global)) = (target, local_streams.clone().try_acquire_owned(), global_streams.clone().try_acquire_owned()) else {
                    let _ = send.reset(2u8.into()); let _ = recv.stop(2u8.into()); continue;
                };
                let conn = conn.clone();
                if !proxy_announced { emit(&PluginOut::ProxyOpened { peer: remote.into() }); proxy_announced = true; }
                streams.spawn(async move {
                    let (_local, _global) = (local, global);
                    let result = async {
                        let line = timeout(PROXY_OPEN_BUDGET, read_line_bounded(&mut recv, 128)).await??;
                        if decode_wire(&line)? != Wire::Proxy { bail!("proxy stream discriminator required"); }
                        let mut tcp = timeout(PROXY_OPEN_BUDGET, tokio::net::TcpStream::connect(target)).await??;
                        let mut stream = tokio::io::join(recv, send);
                        tokio::select! { result = tokio::io::copy_bidirectional(&mut tcp, &mut stream) => { result?; }, _ = conn.closed() => {} }
                        Ok::<(), anyhow::Error>(())
                    }.await;
                    if let Err(error) = result { eprintln!("proxy stream rejected: {error}"); }
                });
            }
        }
    };
    if let Some(task) = pending_fallback.take() {
        task.abort();
    }
    conn.close(0u8.into(), b"control closed");
    streams.abort_all();
    while streams.join_next().await.is_some() {}
    result
}

fn chrono_now() -> String {
    let seconds = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    format!("unix:{seconds}")
}

/// One-line summary of what peer discovery knew when a dial failed.
///
/// `remote_info` is this endpoint's current view: no entry (or no addresses)
/// means the lookup found nothing to dial, while relay vs direct entries
/// distinguish the rendezvous path that was available. Snapshot only;
/// discovery keeps running in the background.
async fn describe_remote_route(endpoint: &Endpoint, peer: EndpointId) -> String {
    let mut relays = 0u32;
    let mut direct = 0u32;
    let mut other = 0u32;
    if let Some(info) = endpoint.remote_info(peer).await {
        for entry in info.addrs() {
            match entry.addr() {
                TransportAddr::Relay(_) => relays += 1,
                TransportAddr::Ip(_) => direct += 1,
                _ => other += 1,
            }
        }
    }
    if relays == 0 && direct == 0 && other == 0 {
        return "discovery found no addresses".to_string();
    }
    format!("discovery knew {relays} relay, {direct} direct, {other} other address(es)")
}

fn is_revoked_close(reason: Option<iroh::endpoint::ConnectionError>) -> bool {
    matches!(
        reason,
        Some(iroh::endpoint::ConnectionError::ApplicationClosed(close))
            if close.error_code == 1u8.into() && close.reason.as_ref() == b"revoked"
    )
}

fn is_replaced_close(reason: Option<iroh::endpoint::ConnectionError>) -> bool {
    matches!(
        reason,
        Some(iroh::endpoint::ConnectionError::ApplicationClosed(close))
            if close.error_code == 1u8.into() && close.reason.as_ref() == b"replaced"
    )
}

struct MigratedPhoneConn {
    endpoint: Endpoint,
    conn: Connection,
    send: iroh::endpoint::SendStream,
    recv: iroh::endpoint::RecvStream,
}

type PhoneMigrateFuture = std::pin::Pin<
    Box<dyn std::future::Future<Output = Result<MigratedPhoneConn>> + Send + 'static>,
>;

async fn read_next_control(
    mut recv: iroh::endpoint::RecvStream,
) -> (iroh::endpoint::RecvStream, Result<String>) {
    let result = read_line_bounded(&mut recv, MAX_UNPAIRED_LINE).await;
    (recv, result)
}

async fn phone_stdin_network_change_loop<R: AsyncRead + Unpin>(
    mut input: R,
    tx: watch::Sender<u64>,
) {
    loop {
        let mut first = [0u8; 1];
        match input.read(&mut first).await {
            Ok(0) | Err(_) => return,
            Ok(_) => {}
        }
        let mut prefixed = tokio::io::AsyncReadExt::chain(&first[..], &mut input);
        let Ok(line) = read_line_bounded(&mut prefixed, MAX_STDIN_LINE).await else {
            return;
        };
        match decode_command(&line) {
            Ok(PluginIn::NetworkChange) => {
                tx.send_modify(|v| *v = v.wrapping_add(1));
            }
            _ => return,
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn run_phone_session<F>(
    mut active_endpoint: Endpoint,
    mut active_conn: Connection,
    mut active_control_send: iroh::endpoint::SendStream,
    active_control_recv: iroh::endpoint::RecvStream,
    listener: Option<tokio::net::TcpListener>,
    local_only: bool,
    allow_migration: bool,
    mut network_change: Option<watch::Receiver<u64>>,
    mut migrate: F,
) -> Result<()>
where
    F: FnMut(String) -> PhoneMigrateFuture,
{
    let mut proxies = JoinSet::new();
    let mut draining = JoinSet::new();
    let mut old_control = None;
    let mut old_endpoint = CloseEndpointOnDrop(None);
    let slots = Arc::new(Semaphore::new(MAX_PROXY_STREAMS));
    let mut control = Box::pin(read_next_control(active_control_recv));
    let mut control_done = false;
    let mut conn_replaced = false;
    let mut has_migrated = false;
    let mut active_migration: Option<tokio::task::JoinHandle<Result<MigratedPhoneConn>>> = None;
    let mut old_sleep_watch = None;
    let mut sleep_watch = if local_only {
        None
    } else {
        Some(tokio::spawn(sleep_watch::watch_sleep(
            active_endpoint.clone(),
            None,
        )))
    };
    let outcome = loop {
        tokio::select! {
            _ = tokio::signal::ctrl_c() => break Ok(()),
            changed = async {
                match network_change.as_mut() {
                    Some(rx) => rx.changed().await,
                    None => std::future::pending().await,
                }
            }, if network_change.is_some() => {
                if changed.is_ok() {
                    if let Ok(dns) = active_endpoint.dns_resolver() {
                        dns.reset();
                    }
                    active_endpoint.network_change().await;
                } else {
                    network_change = None;
                }
            }
            _ = active_conn.closed(), if !conn_replaced => {
                let reason = active_conn.close_reason();
                if active_migration.is_some() && is_replaced_close(reason.clone()) {
                    conn_replaced = true;
                } else if is_revoked_close(reason) {
                    break Err(anyhow::anyhow!("device revoked by host"));
                } else {
                    break Ok(());
                }
            }
            (recv, result) = &mut control, if !control_done => {
                match result {
                    Ok(line) => {
                        if active_conn.alpn() == ALPN_V1 {
                            if let Ok(Wire::RelayMigrate { relay_url }) = decode_wire(&line) {
                                control = Box::pin(read_next_control(recv));
                                if allow_migration && !has_migrated && active_migration.is_none() {
                                    let future = migrate(relay_url);
                                    active_migration = Some(tokio::spawn(future));
                                }
                                continue;
                            }
                        }
                        if conn_replaced {
                            control_done = true;
                        } else {
                            break Ok(());
                        }
                    }
                    Err(_) => {
                        if conn_replaced || active_migration.is_some() {
                            control_done = true;
                        } else {
                            break Ok(());
                        }
                    }
                }
            }
            result = async { active_migration.as_mut().unwrap().await }, if active_migration.is_some() => {
                active_migration = None;
                match result {
                    Ok(Ok(migrated)) => {
                        has_migrated = true;
                        old_sleep_watch = sleep_watch.take();
                        control = Box::pin(read_next_control(migrated.recv));
                        old_control = Some(std::mem::replace(&mut active_control_send, migrated.send));
                        active_conn = migrated.conn;
                        conn_replaced = false;
                        control_done = false;
                        let old_ep = std::mem::replace(&mut active_endpoint, migrated.endpoint);
                        draining = std::mem::take(&mut proxies);
                        old_endpoint = CloseEndpointOnDrop(Some(old_ep));
                        if !local_only {
                            sleep_watch = Some(tokio::spawn(sleep_watch::watch_sleep(
                                active_endpoint.clone(),
                                None,
                            )));
                        }
                        eprintln!("migrated relay to n0");
                    }
                    Ok(Err(error)) => {
                        eprintln!("relay migration failed; keeping current connection: {error:#}");
                        if conn_replaced || control_done {
                            break Ok(());
                        }
                    }
                    Err(error) => {
                        eprintln!("relay migration failed; keeping current connection: {error:#}");
                        if conn_replaced || control_done {
                            break Ok(());
                        }
                    }
                }
            }
            _ = proxies.join_next(), if !proxies.is_empty() => {},
            _ = draining.join_next(), if old_control.is_some() => {
                if draining.is_empty() {
                    drop(old_control.take());
                    if let Some(watch) = old_sleep_watch.take() { watch.abort(); }
                    if let Some(ep) = old_endpoint.0.take() {
                        tokio::spawn(async move { ep.close().await; });
                    }
                }
            }
            incoming = async { match &listener { Some(listener) => listener.accept().await, None => std::future::pending().await } } => {
                let (mut tcp, _) = incoming?;
                let Ok(slot) = slots.clone().try_acquire_owned() else { continue; };
                let conn = active_conn.clone();
                proxies.spawn(async move {
                    let _slot = slot;
                    let result = async {
                        let (mut send, recv) = timeout(PROXY_OPEN_BUDGET, conn.open_bi()).await??;
                        timeout(PROXY_OPEN_BUDGET, write_line(&mut send, &encode_wire(&Wire::Proxy)?)).await??;
                        let mut stream = tokio::io::join(recv, send);
                        tokio::select! {
                            result = tokio::io::copy_bidirectional(&mut tcp, &mut stream) => {
                                result?;
                                let send = stream.into_inner().1;
                                tokio::select! {
                                    _ = conn.closed() => {},
                                    _ = timeout(Duration::from_secs(3), send.stopped()) => {},
                                }
                            },
                            _ = conn.closed() => {}
                        }
                        Ok::<(), anyhow::Error>(())
                    }.await;
                    if let Err(error) = result { eprintln!("local proxy failed: {error:#}"); }
                });
            }
        }
    };
    drop(active_control_send);
    if let Some(task) = active_migration.take() {
        task.abort();
    }
    if let Some(watch) = sleep_watch.take() {
        watch.abort();
    }
    if let Some(watch) = old_sleep_watch.take() {
        watch.abort();
    }
    draining.abort_all();
    while draining.join_next().await.is_some() {}
    drop(old_control);
    if let Some(ep) = old_endpoint.0.take() {
        ep.close().await;
    }
    active_conn.close(0u8.into(), b"phone stopped");
    proxies.abort_all();
    while proxies.join_next().await.is_some() {}
    active_endpoint.close().await;
    outcome
}

#[allow(clippy::too_many_arguments)]
async fn phone_sim_main(
    data_dir: PathBuf,
    peer: EndpointId,
    addresses: Vec<SocketAddr>,
    code: Option<String>,
    name: String,
    listen: Option<SocketAddr>,
    local_only: bool,
    relay_urls: Vec<String>,
    relay_policy: RelayPolicy,
) -> Result<()> {
    validate_device_name(&name)?;
    let listen = listen
        .map(|address| check_loopback(address, true))
        .transpose()?;
    if local_only
        && (addresses.is_empty()
            || addresses
                .iter()
                .any(|address| check_loopback(*address, false).is_err()))
    {
        bail!("local-only phone requires explicit loopback peer addresses");
    }
    let secret =
        tls::load_identity(&data_dir).map_err(|_| anyhow::anyhow!("host identity unavailable"))?;
    let endpoint =
        make_policy_endpoint(secret.clone(), local_only, &relay_urls, relay_policy).await?;
    let punch_only_relays: Vec<iroh::RelayUrl> = relay_urls
        .iter()
        .filter_map(|url| url.parse::<iroh::RelayUrl>().ok())
        .collect();
    // Known relay origins are dialled directly as well, so a peer stays
    // reachable when address discovery cannot resolve it.
    let address = addresses
        .into_iter()
        .fold(EndpointAddr::new(peer), |addr, ip| addr.with_ip_addr(ip));
    let address = punch_only_relays
        .iter()
        .cloned()
        .fold(address, |addr, url| addr.with_relay_url(url));
    let connect_opts = if relay_policy == RelayPolicy::Mixed {
        iroh::endpoint::ConnectOptions::new().with_additional_alpns(vec![ALPN.to_vec()])
    } else {
        iroh::endpoint::ConnectOptions::new()
    };
    let initial = async {
        let conn = match timeout(CONNECT_BUDGET, async {
            let connecting = endpoint
                .connect_with_opts(address, policy_alpn(relay_policy), connect_opts)
                .await?;
            Ok::<Connection, anyhow::Error>(connecting.await?)
        })
        .await
        {
            Ok(Ok(conn)) => conn,
            // Keep the established failure marker first; the route summary tells
            // a bare "timed out" apart from "resolved but unreachable".
            Ok(Err(error)) => {
                let route = describe_remote_route(&endpoint, peer).await;
                anyhow::bail!("host connection timed out ({route}): {error:#}")
            }
            Err(_) => {
                let route = describe_remote_route(&endpoint, peer).await;
                anyhow::bail!("host connection timed out ({route})")
            }
        };
        let (mut send, mut recv) = timeout(HANDSHAKE_BUDGET, conn.open_bi()).await??;
        let first = match code {
            Some(code) => Wire::Pair {
                code,
                name: name.clone(),
            },
            None => Wire::Hello { name: name.clone() },
        };
        let pairing = matches!(first, Wire::Pair { .. });
        timeout(
            HANDSHAKE_BUDGET,
            write_line(&mut send, &encode_wire(&first)?),
        )
        .await??;
        let response = timeout(
            HANDSHAKE_BUDGET,
            read_line_bounded(&mut recv, MAX_UNPAIRED_LINE),
        )
        .await??;
        match (pairing, decode_wire(&response)?) {
            (true, Wire::PairOk) => eprintln!("paired"),
            (false, Wire::HelloOk) => eprintln!("authenticated"),
            (_, Wire::PairFail { reason }) => {
                conn.close(0u8.into(), b"handshake rejected");
                bail!("{}", pair_fail_text(&reason));
            }
            _ => {
                conn.close(0u8.into(), b"handshake rejected");
                bail!("host did not acknowledge control handshake");
            }
        }
        let listener = match listen {
            Some(address) => Some(tokio::net::TcpListener::bind(address).await?),
            None => None,
        };
        if let Some(listener) = &listener {
            emit(&PluginOut::ProxyReady {
                origin: format!("http://{}", listener.local_addr()?),
            });
        }
        Ok((conn, send, recv, listener))
    }
    .await;
    let (conn, send, recv, listener) = match initial {
        Ok(value) => value,
        Err(error) => {
            endpoint.close().await;
            return Err(error);
        }
    };
    let allow_migration =
        relay_policy == RelayPolicy::Mixed && !local_only && !punch_only_relays.is_empty();
    let migrate = move |relay_url: String| -> PhoneMigrateFuture {
        let secret = secret.clone();
        let name = name.clone();
        let punch_only_relays = punch_only_relays.clone();
        Box::pin(async move {
            let parsed = parse_n0_fallback_relay_url(&relay_url, &punch_only_relays)?;
            let new_ep = Endpoint::builder(presets::Minimal)
                .relay_mode(iroh::RelayMode::Default)
                .secret_key(secret)
                .alpns(vec![ALPN_V1.to_vec(), ALPN.to_vec()])
                .bind()
                .await?;
            let mut ep_guard = CloseEndpointOnDrop(Some(new_ep.clone()));
            let attempt = async {
                let addr = EndpointAddr::new(peer).with_relay_url(parsed);
                let new_conn = timeout(CONNECT_BUDGET, async {
                    let connecting = new_ep
                        .connect_with_opts(
                            addr,
                            ALPN_DRAIN,
                            iroh::endpoint::ConnectOptions::new()
                                .with_additional_alpns(vec![ALPN_V1.to_vec()]),
                        )
                        .await?;
                    Ok::<Connection, anyhow::Error>(connecting.await?)
                })
                .await
                .context("fallback relay connection timed out")??;
                let (mut new_send, mut new_recv) =
                    timeout(HANDSHAKE_BUDGET, new_conn.open_bi()).await??;
                timeout(
                    HANDSHAKE_BUDGET,
                    write_line(&mut new_send, &encode_wire(&Wire::Hello { name })?),
                )
                .await??;
                let response = timeout(
                    HANDSHAKE_BUDGET,
                    read_line_bounded(&mut new_recv, MAX_UNPAIRED_LINE),
                )
                .await??;
                match decode_wire(&response)? {
                    Wire::HelloOk => {}
                    Wire::PairFail { reason } => bail!("{}", pair_fail_text(&reason)),
                    _ => bail!("host did not acknowledge fallback handshake"),
                }
                Ok(MigratedPhoneConn {
                    endpoint: new_ep.clone(),
                    conn: new_conn,
                    send: new_send,
                    recv: new_recv,
                })
            }
            .await;
            match attempt {
                Ok(migrated) => {
                    let _ = ep_guard.0.take();
                    Ok(migrated)
                }
                Err(error) => {
                    if let Some(ep) = ep_guard.0.take() {
                        ep.close().await;
                    }
                    Err(error)
                }
            }
        })
    };
    let (nc_tx, nc_rx) = watch::channel(0u64);
    let stdin_task = tokio::spawn(phone_stdin_network_change_loop(tokio::io::stdin(), nc_tx));
    let result = run_phone_session(
        endpoint,
        conn,
        send,
        recv,
        listener,
        local_only,
        allow_migration,
        Some(nc_rx),
        migrate,
    )
    .await;
    stdin_task.abort();
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::AsyncWriteExt as _;

    fn test_root(label: &str) -> PathBuf {
        #[cfg(windows)]
        let parent = PathBuf::from(std::env::var_os("USERPROFILE").unwrap());
        #[cfg(not(windows))]
        let parent = std::env::temp_dir();
        let root = parent.join(format!(".iroh-host-{}-{label}", std::process::id()));
        create_private_directory(&root).unwrap();
        root
    }

    struct TestHost {
        endpoint: Endpoint,
        state: Arc<Mutex<HostState>>,
        acceptor: tokio::task::JoinHandle<()>,
        root: PathBuf,
    }

    impl TestHost {
        async fn start(target: Option<SocketAddr>) -> Self {
            let key = iroh::SecretKey::generate();
            let root = test_root(&key.public().to_string());
            let endpoint = make_endpoint(key, true, &[]).await.unwrap();
            let (shutdown, _) = watch::channel(false);
            let state = Arc::new(Mutex::new(HostState {
                store_path: root.join("paired.json"),
                store: PairedStore::default(),
                pairing: Some(PairingWindow {
                    code: "123456".into(),
                    deadline: tokio::time::Instant::now() + PAIRING_TTL,
                    attempts: 0,
                }),
                conns: HashMap::new(),
                next_generation: 0,
                shutdown,
            }));
            let server = endpoint.clone();
            let shared = state.clone();
            let acceptor = tokio::spawn(async move {
                let mut handlers = JoinSet::new();
                let streams = Arc::new(Semaphore::new(MAX_GLOBAL_PROXY_STREAMS));
                loop {
                    tokio::select! {
                        incoming = server.accept() => {
                            let Some(incoming) = incoming else { break; };
                            let state = shared.clone(); let streams = streams.clone();
                            handlers.spawn(async move { let _ = handle_phone(incoming, state, target, streams, None).await; });
                        }
                        _ = handlers.join_next(), if !handlers.is_empty() => {},
                    }
                }
                handlers.abort_all();
                while handlers.join_next().await.is_some() {}
            });
            Self {
                endpoint,
                state,
                acceptor,
                root,
            }
        }

        async fn client(
            &self,
            key: iroh::SecretKey,
            message: &str,
        ) -> (
            Endpoint,
            Connection,
            iroh::endpoint::SendStream,
            iroh::endpoint::RecvStream,
        ) {
            let endpoint = make_endpoint(key, true, &[]).await.unwrap();
            let conn = timeout(
                Duration::from_secs(5),
                endpoint.connect(self.endpoint.addr(), ALPN),
            )
            .await
            .unwrap()
            .unwrap();
            let (mut send, recv) = conn.open_bi().await.unwrap();
            write_line(&mut send, message).await.unwrap();
            (endpoint, conn, send, recv)
        }

        async fn pair(
            &self,
            key: iroh::SecretKey,
        ) -> (
            Endpoint,
            Connection,
            iroh::endpoint::SendStream,
            iroh::endpoint::RecvStream,
        ) {
            let message = encode_wire(&Wire::Pair {
                code: "123456".into(),
                name: "test phone".into(),
            })
            .unwrap();
            let (endpoint, conn, send, mut recv) = self.client(key, &message).await;
            let reply = timeout(Duration::from_secs(5), read_line_bounded(&mut recv, 512))
                .await
                .unwrap()
                .unwrap();
            assert_eq!(decode_wire(&reply).unwrap(), Wire::PairOk);
            (endpoint, conn, send, recv)
        }

        async fn close(self) {
            self.endpoint.close().await;
            timeout(Duration::from_secs(5), self.acceptor)
                .await
                .unwrap()
                .unwrap();
            std::fs::remove_dir_all(self.root).unwrap();
        }
    }

    async fn wait_until_empty(state: &Arc<Mutex<HostState>>) {
        timeout(Duration::from_secs(5), async {
            loop {
                if state.lock().await.conns.is_empty() {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
    }

    async fn open_proxy(
        conn: &Connection,
    ) -> (iroh::endpoint::SendStream, iroh::endpoint::RecvStream) {
        let (mut send, recv) = conn.open_bi().await.unwrap();
        write_line(&mut send, &encode_wire(&Wire::Proxy).unwrap())
            .await
            .unwrap();
        (send, recv)
    }

    #[test]
    fn strict_policy_cli_has_no_implicit_defaults_or_local_only_override() {
        for command in ["host", "phone-sim"] {
            let mut args = vec![
                "transport",
                command,
                "--relay-policy",
                "relay-only",
                "--relay-url",
                "https://relay.example.com/",
            ];
            if command == "phone-sim" {
                args.extend([
                    "--peer",
                    "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                ]);
            }
            let parsed = Cli::try_parse_from(args).unwrap();
            match parsed.command {
                Command::Host { relay_policy, .. } | Command::PhoneSim { relay_policy, .. } => {
                    assert_eq!(relay_policy, RelayPolicy::RelayOnly)
                }
                _ => panic!("wrong command"),
            }
        }
    }

    #[tokio::test]
    async fn real_quic_rejects_unversioned_unknown_and_unpaired_hello() {
        let host = TestHost::start(None).await;
        for message in [
            r#"{"type":"pair","code":"123456","name":"phone"}"#,
            r#"{"version":2,"type":"pair","code":"123456","name":"phone"}"#,
            r#"{"version":1,"type":"pair","code":"123456","name":"phone","unknown":true}"#,
            r#"{"version":1,"type":"hello","name":"phone"}"#,
        ] {
            let (endpoint, conn, _send, mut recv) =
                host.client(iroh::SecretKey::generate(), message).await;
            assert!(
                timeout(Duration::from_secs(5), read_line_bounded(&mut recv, 512))
                    .await
                    .unwrap()
                    .is_err()
            );
            timeout(Duration::from_secs(5), conn.closed())
                .await
                .unwrap();
            endpoint.close().await;
            assert!(host.state.lock().await.store.devices.is_empty());
        }
        host.close().await;
    }

    #[tokio::test]
    async fn dial_failure_reports_discovered_route() {
        let host = TestHost::start(None).await;
        // Unknown peer: nothing dialed yet, so the lookup found nothing.
        let dialer = make_endpoint(iroh::SecretKey::generate(), true, &[])
            .await
            .unwrap();
        assert_eq!(
            describe_remote_route(&dialer, host.endpoint.id()).await,
            "discovery found no addresses"
        );
        // Explicitly dialed peer: discovery knows the direct address.
        let _conn = timeout(
            Duration::from_secs(10),
            dialer.connect(host.endpoint.addr(), ALPN),
        )
        .await
        .unwrap()
        .unwrap();
        let summary = describe_remote_route(&dialer, host.endpoint.id()).await;
        assert!(
            summary.contains("1 direct"),
            "unexpected route summary: {summary}"
        );
        dialer.close().await;
        host.close().await;
    }

    #[tokio::test]
    async fn real_quic_pair_persist_reconnect_replace_and_control_eof() {
        let host = TestHost::start(None).await;
        let key = iroh::SecretKey::generate();
        let id = key.public().to_string();
        let (first_ep, first, _send, _recv) = host.pair(key.clone()).await;
        assert_eq!(
            load_store(&host.state.lock().await.store_path)
                .unwrap()
                .devices
                .len(),
            1
        );
        let hello = encode_wire(&Wire::Hello {
            name: "same phone".into(),
        })
        .unwrap();
        let (next_ep, next, mut send, mut recv) = host.client(key, &hello).await;
        assert_eq!(
            decode_wire(&read_line_bounded(&mut recv, 512).await.unwrap()).unwrap(),
            Wire::HelloOk
        );
        timeout(Duration::from_secs(5), first.closed())
            .await
            .unwrap();
        let generation = host.state.lock().await.conns.get(&id).unwrap().generation;
        assert_eq!(generation, 2);
        first_ep.close().await;
        assert_eq!(
            host.state.lock().await.conns.get(&id).unwrap().generation,
            generation
        );
        send.finish().unwrap();
        timeout(Duration::from_secs(5), next.closed())
            .await
            .unwrap();
        wait_until_empty(&host.state).await;
        next_ep.close().await;
        host.close().await;
    }

    #[tokio::test]
    async fn paired_policy_changes_require_pair_and_preserve_identity_and_history() {
        async fn dial(
            host: &TestHost,
            key: &iroh::SecretKey,
            policy: RelayPolicy,
            message: Wire,
        ) -> (
            Endpoint,
            Connection,
            iroh::endpoint::SendStream,
            iroh::endpoint::RecvStream,
        ) {
            let ep = make_endpoint(key.clone(), true, &[]).await.unwrap();
            let conn = ep
                .connect(host.endpoint.addr(), policy_alpn(policy))
                .await
                .unwrap();
            let (mut send, recv) = conn.open_bi().await.unwrap();
            write_line(&mut send, &encode_wire(&message).unwrap())
                .await
                .unwrap();
            (ep, conn, send, recv)
        }
        let host = TestHost::start(None).await;
        host.endpoint.set_alpns(vec![
            ALPN_V1.to_vec(),
            ALPN.to_vec(),
            policy_alpn(RelayPolicy::CustomOnly).to_vec(),
            policy_alpn(RelayPolicy::RelayOnly).to_vec(),
        ]);
        let key = iroh::SecretKey::generate();
        let peer = key.public().to_string();
        let (ep, _conn, _send, mut recv) = dial(
            &host,
            &key,
            RelayPolicy::Mixed,
            Wire::Pair {
                code: "123456".into(),
                name: "policy phone".into(),
            },
        )
        .await;
        assert_eq!(
            decode_wire(&read_line_bounded(&mut recv, 512).await.unwrap()).unwrap(),
            Wire::PairOk
        );
        ep.close().await;
        let paired_at = host.state.lock().await.store.devices[0].paired_at.clone();
        for (before, next) in [
            (RelayPolicy::Mixed, RelayPolicy::CustomOnly),
            (RelayPolicy::CustomOnly, RelayPolicy::RelayOnly),
            (RelayPolicy::RelayOnly, RelayPolicy::Mixed),
        ] {
            let snapshot = std::fs::read(&host.state.lock().await.store_path).unwrap();
            let (ep, rejected, _send, _recv) = dial(
                &host,
                &key,
                next,
                Wire::Hello {
                    name: "must not mutate".into(),
                },
            )
            .await;
            timeout(Duration::from_secs(5), rejected.closed())
                .await
                .unwrap();
            assert_eq!(
                std::fs::read(&host.state.lock().await.store_path).unwrap(),
                snapshot
            );
            ep.close().await;
            let (ep, accepted, mut send, mut recv) = dial(
                &host,
                &key,
                before,
                Wire::Hello {
                    name: "still authorized".into(),
                },
            )
            .await;
            assert_eq!(
                decode_wire(&read_line_bounded(&mut recv, 512).await.unwrap()).unwrap(),
                Wire::HelloOk
            );
            send.finish().unwrap();
            timeout(Duration::from_secs(5), accepted.closed())
                .await
                .unwrap();
            ep.close().await;
            host.state.lock().await.pairing = Some(PairingWindow {
                code: "123456".into(),
                deadline: tokio::time::Instant::now() + PAIRING_TTL,
                attempts: 0,
            });
            let (ep, conn, mut send, mut recv) = dial(
                &host,
                &key,
                next,
                Wire::Pair {
                    code: "000000".into(),
                    name: "bad code".into(),
                },
            )
            .await;
            assert!(matches!(
                decode_wire(&read_line_bounded(&mut recv, 512).await.unwrap()).unwrap(),
                Wire::PairFail { .. }
            ));
            assert_eq!(
                std::fs::read(&host.state.lock().await.store_path).unwrap(),
                snapshot
            );
            send.finish().unwrap();
            timeout(Duration::from_secs(5), conn.closed())
                .await
                .unwrap();
            ep.close().await;
            let (ep, conn, mut send, mut recv) = dial(
                &host,
                &key,
                next,
                Wire::Pair {
                    code: "123456".into(),
                    name: "policy phone".into(),
                },
            )
            .await;
            assert_eq!(
                decode_wire(&read_line_bounded(&mut recv, 512).await.unwrap()).unwrap(),
                Wire::PairOk
            );
            let state = host.state.lock().await;
            assert_eq!(state.store.devices.len(), 1);
            assert_eq!(state.store.devices[0].id, peer);
            assert_eq!(state.store.devices[0].paired_at, paired_at);
            assert_eq!(
                state.store.devices[0].relay_policy.as_deref(),
                if next == RelayPolicy::Mixed {
                    None
                } else {
                    Some(next.as_str())
                }
            );
            drop(state);
            send.finish().unwrap();
            timeout(Duration::from_secs(5), conn.closed())
                .await
                .unwrap();
            ep.close().await;
        }
        let saved = std::fs::read(&host.state.lock().await.store_path).unwrap();
        assert!(!String::from_utf8(saved).unwrap().contains("relay_policy"));
        host.close().await;
    }

    #[tokio::test]
    async fn fallback_drain_requires_offer_and_revocation_closes_both_generations() {
        let host = TestHost::start(None).await;
        // Only the isolated fixture advertises drain on its normal endpoint.
        host.endpoint
            .set_alpns(vec![ALPN_DRAIN.to_vec(), ALPN_V1.to_vec(), ALPN.to_vec()]);
        let key = iroh::SecretKey::generate();
        let peer = key.public().to_string();
        let primary_ep = make_endpoint(key.clone(), true, &[]).await.unwrap();
        let primary = primary_ep
            .connect(host.endpoint.addr(), ALPN_V1)
            .await
            .unwrap();
        let (mut control, mut recv) = primary.open_bi().await.unwrap();
        write_line(
            &mut control,
            &encode_wire(&Wire::Pair {
                code: "123456".into(),
                name: "drain".into(),
            })
            .unwrap(),
        )
        .await
        .unwrap();
        assert_eq!(
            decode_wire(&read_line_bounded(&mut recv, 512).await.unwrap()).unwrap(),
            Wire::PairOk
        );
        let hello = encode_wire(&Wire::Hello {
            name: "drain".into(),
        })
        .unwrap();
        let fallback_ep = make_endpoint(key, true, &[]).await.unwrap();
        let rejected = fallback_ep
            .connect(host.endpoint.addr(), ALPN_DRAIN)
            .await
            .unwrap();
        let (mut rejected_send, _rejected_recv) = rejected.open_bi().await.unwrap();
        write_line(&mut rejected_send, &hello).await.unwrap();
        timeout(Duration::from_secs(5), rejected.closed())
            .await
            .unwrap();
        assert!(primary.close_reason().is_none());
        assert_eq!(host.state.lock().await.next_generation, 1);
        host.state
            .lock()
            .await
            .conns
            .get(&peer)
            .unwrap()
            .migration_offered
            .store(true, Ordering::Release);
        let fallback = fallback_ep
            .connect(host.endpoint.addr(), ALPN_DRAIN)
            .await
            .unwrap();
        let (mut fallback_send, mut fallback_recv) = fallback.open_bi().await.unwrap();
        write_line(&mut fallback_send, &hello).await.unwrap();
        assert_eq!(
            decode_wire(&read_line_bounded(&mut fallback_recv, 512).await.unwrap()).unwrap(),
            Wire::HelloOk
        );
        assert!(primary.close_reason().is_none());
        timeout(Duration::from_secs(5), async {
            while host.state.lock().await.next_generation != 2 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        assert!(host
            .state
            .lock()
            .await
            .conns
            .get(&peer)
            .unwrap()
            .draining
            .is_some());
        let command = format!("{{\"version\":1,\"type\":\"device-forget\",\"id\":\"{peer}\"}}\n");
        stdin_loop(command.as_bytes(), host.state.clone(), None, None, None)
            .await
            .unwrap();
        timeout(Duration::from_secs(5), primary.closed())
            .await
            .unwrap();
        timeout(Duration::from_secs(5), fallback.closed())
            .await
            .unwrap();
        assert!(is_revoked_close(primary.close_reason()));
        assert!(is_revoked_close(fallback.close_reason()));
        wait_until_empty(&host.state).await;
        primary_ep.close().await;
        fallback_ep.close().await;
        host.close().await;
    }

    #[tokio::test]
    async fn real_quic_forwards_http_websocket_and_binary_without_rewrite() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let target = listener.local_addr().unwrap();
        let backend = tokio::spawn(async move {
            let (mut tcp, _) = listener.accept().await.unwrap();
            let mut request = Vec::new();
            let mut byte = [0u8; 1];
            while !request.ends_with(b"\r\n\r\n") {
                tcp.read_exact(&mut byte).await.unwrap();
                request.push(byte[0]);
            }
            assert_eq!(request, b"GET /private HTTP/1.1\r\nHost: secure.iroh.localhost\r\nCookie: device=phone\r\nOrigin: https://secure.iroh.localhost\r\n\r\n");
            tcp.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 4\r\nSet-Cookie: a=1\r\nSet-Cookie: b=2\r\nConnection: close\r\n\r\nbody").await.unwrap();
            drop(tcp);
            let (mut tcp, _) = listener.accept().await.unwrap();
            let mut request = Vec::new();
            while !request.ends_with(b"\r\n\r\n") {
                tcp.read_exact(&mut byte).await.unwrap();
                request.push(byte[0]);
            }
            assert!(request.windows(18).any(|s| s == b"Upgrade: websocket"));
            tcp.write_all(b"HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n").await.unwrap();
            let mut frame = [0u8; 8];
            tcp.read_exact(&mut frame).await.unwrap();
            assert_eq!(frame, [0x81, 0x82, 1, 2, 3, 4, b'h' ^ 1, b'i' ^ 2]);
            tcp.write_all(&[0x81, 2, b'h', b'i']).await.unwrap();
            drop(tcp);
            let (mut tcp, _) = listener.accept().await.unwrap();
            let mut bytes = [0u8; 6];
            tcp.read_exact(&mut bytes).await.unwrap();
            assert_eq!(bytes, [0x16, 0x03, 0x03, 0, 1, 0xff]);
            tcp.write_all(&bytes).await.unwrap();
        });
        let host = TestHost::start(Some(target)).await;
        let (ep, conn, _control_send, _control_recv) = host.pair(iroh::SecretKey::generate()).await;
        let (mut send, mut recv) = open_proxy(&conn).await;
        send.write_all(b"GET /private HTTP/1.1\r\nHost: secure.iroh.localhost\r\nCookie: device=phone\r\nOrigin: https://secure.iroh.localhost\r\n\r\n").await.unwrap();
        send.finish().unwrap();
        let response = timeout(Duration::from_secs(5), recv.read_to_end(4096))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(response, b"HTTP/1.1 200 OK\r\nContent-Length: 4\r\nSet-Cookie: a=1\r\nSet-Cookie: b=2\r\nConnection: close\r\n\r\nbody");
        let (mut send, mut recv) = open_proxy(&conn).await;
        send.write_all(b"GET /ws HTTP/1.1\r\nHost: secure.iroh.localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n").await.unwrap();
        let expected = b"HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n";
        let mut head = vec![0u8; expected.len()];
        recv.read_exact(&mut head).await.unwrap();
        assert_eq!(head, expected);
        send.write_all(&[0x81, 0x82, 1, 2, 3, 4, b'h' ^ 1, b'i' ^ 2])
            .await
            .unwrap();
        let mut frame = [0u8; 4];
        recv.read_exact(&mut frame).await.unwrap();
        assert_eq!(frame, [0x81, 2, b'h', b'i']);
        let (mut send, mut recv) = open_proxy(&conn).await;
        send.write_all(&[0x16, 0x03, 0x03, 0, 1, 0xff])
            .await
            .unwrap();
        let mut bytes = [0u8; 6];
        recv.read_exact(&mut bytes).await.unwrap();
        assert_eq!(bytes, [0x16, 0x03, 0x03, 0, 1, 0xff]);
        timeout(Duration::from_secs(5), backend)
            .await
            .unwrap()
            .unwrap();
        ep.close().await;
        host.close().await;
    }

    #[tokio::test]
    async fn real_quic_revocation_closes_proxy_and_survives_reload() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let target = listener.local_addr().unwrap();
        let host = TestHost::start(Some(target)).await;
        let key = iroh::SecretKey::generate();
        let peer = key.public().to_string();
        let (ep, conn, _control_send, _control_recv) = host.pair(key.clone()).await;
        let (mut send, mut recv) = open_proxy(&conn).await;
        send.write_all(b"alive").await.unwrap();
        let (mut backend, _) = timeout(Duration::from_secs(5), listener.accept())
            .await
            .unwrap()
            .unwrap();
        let mut bytes = [0; 5];
        backend.read_exact(&mut bytes).await.unwrap();
        let command = format!("{{\"version\":1,\"type\":\"device-forget\",\"id\":\"{peer}\"}}\n");
        stdin_loop(command.as_bytes(), host.state.clone(), None, None, None)
            .await
            .unwrap();
        timeout(Duration::from_secs(5), conn.closed())
            .await
            .unwrap();
        assert!(
            timeout(Duration::from_secs(5), read_line_bounded(&mut recv, 128))
                .await
                .unwrap()
                .is_err()
        );
        assert_eq!(
            timeout(Duration::from_secs(5), backend.read(&mut bytes))
                .await
                .unwrap()
                .unwrap(),
            0
        );
        assert!(load_store(&host.state.lock().await.store_path)
            .unwrap()
            .devices
            .is_empty());
        let hello = encode_wire(&Wire::Hello {
            name: "revoked phone".into(),
        })
        .unwrap();
        let (again, rejected, _send, _recv) = host.client(key, &hello).await;
        timeout(Duration::from_secs(5), rejected.closed())
            .await
            .unwrap();
        again.close().await;
        ep.close().await;
        host.close().await;
    }

    #[tokio::test]
    async fn failed_pair_persistence_never_acknowledges_or_changes_authorization() {
        let host = TestHost::start(None).await;
        host.state.lock().await.store_path = host.root.clone();
        let message = encode_wire(&Wire::Pair {
            code: "123456".into(),
            name: "phone".into(),
        })
        .unwrap();
        let (ep, conn, _send, mut recv) = host.client(iroh::SecretKey::generate(), &message).await;
        assert!(
            timeout(Duration::from_secs(5), read_line_bounded(&mut recv, 512))
                .await
                .unwrap()
                .is_err()
        );
        timeout(Duration::from_secs(5), conn.closed())
            .await
            .unwrap();
        let state = host.state.lock().await;
        assert!(state.store.devices.is_empty());
        assert!(state.conns.is_empty());
        drop(state);
        ep.close().await;
        host.close().await;
    }

    #[tokio::test]
    async fn wrong_pairing_codes_are_globally_limited_and_close_the_window() {
        let host = TestHost::start(None).await;
        for expected in [
            PAIR_BAD_CODE,
            PAIR_BAD_CODE,
            PAIR_TOO_MANY_ATTEMPTS,
            PAIR_NO_WINDOW,
        ] {
            let message = encode_wire(&Wire::Pair {
                code: "999999".into(),
                name: "phone".into(),
            })
            .unwrap();
            let (ep, conn, _send, mut recv) =
                host.client(iroh::SecretKey::generate(), &message).await;
            let response = timeout(Duration::from_secs(5), read_line_bounded(&mut recv, 512))
                .await
                .unwrap()
                .unwrap();
            assert_eq!(
                decode_wire(&response).unwrap(),
                Wire::PairFail {
                    reason: expected.into()
                }
            );
            conn.close(0u8.into(), b"test completed");
            ep.close().await;
        }
        assert!(host.state.lock().await.pairing.is_none());
        assert!(host.state.lock().await.store.devices.is_empty());
        host.close().await;
    }

    #[tokio::test]
    async fn real_quic_rejects_peer_beyond_device_limit_with_pair_fail() {
        let host = TestHost::start(None).await;
        {
            let mut state = host.state.lock().await;
            for i in 0..MAX_DEVICES {
                state.store.devices.push(PairedDevice {
                    id: iroh::SecretKey::generate().public().to_string(),
                    name: format!("device-{i}"),
                    paired_at: chrono_now(),
                    relay_policy: None,
                });
            }
        }
        let message = encode_wire(&Wire::Pair {
            code: "123456".into(),
            name: "phone-33".into(),
        })
        .unwrap();
        let (ep, conn, _send, mut recv) = host.client(iroh::SecretKey::generate(), &message).await;
        let response = timeout(Duration::from_secs(5), read_line_bounded(&mut recv, 512))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            decode_wire(&response).unwrap(),
            Wire::PairFail {
                reason: PAIR_DEVICE_LIMIT.into()
            }
        );
        let state = host.state.lock().await;
        assert_eq!(state.store.devices.len(), MAX_DEVICES);
        assert!(state.pairing.is_some());
        drop(state);
        conn.close(0u8.into(), b"test completed");
        ep.close().await;
        host.close().await;
    }

    #[tokio::test]
    async fn real_quic_closes_exhausted_pairing_window_on_device_limit() {
        let host = TestHost::start(None).await;
        {
            let mut state = host.state.lock().await;
            for i in 0..MAX_DEVICES {
                state.store.devices.push(PairedDevice {
                    id: iroh::SecretKey::generate().public().to_string(),
                    name: format!("device-{i}"),
                    paired_at: chrono_now(),
                    relay_policy: None,
                });
            }
            state.pairing.as_mut().unwrap().attempts = PAIRING_MAX_ATTEMPTS - 1;
        }
        let message = encode_wire(&Wire::Pair {
            code: "123456".into(),
            name: "phone-33".into(),
        })
        .unwrap();
        let (ep, conn, _send, mut recv) = host.client(iroh::SecretKey::generate(), &message).await;
        let response = timeout(Duration::from_secs(5), read_line_bounded(&mut recv, 512))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            decode_wire(&response).unwrap(),
            Wire::PairFail {
                reason: PAIR_DEVICE_LIMIT.into()
            }
        );
        let state = host.state.lock().await;
        assert_eq!(state.store.devices.len(), MAX_DEVICES);
        assert!(state.pairing.is_none());
        drop(state);
        conn.close(0u8.into(), b"test completed");
        ep.close().await;
        host.close().await;
    }

    #[tokio::test]
    async fn already_paired_peer_can_explicitly_repair_only_with_a_fresh_valid_window() {
        let host = TestHost::start(None).await;
        let key = iroh::SecretKey::generate();
        let (first_ep, first, _first_send, _first_recv) = host.pair(key.clone()).await;
        let old_timestamp = host.state.lock().await.store.devices[0].paired_at.clone();
        let pair = encode_wire(&Wire::Pair {
            code: "123456".into(),
            name: "phone".into(),
        })
        .unwrap();
        let (refused_ep, refused, _send, mut recv) = host.client(key.clone(), &pair).await;
        assert_eq!(
            decode_wire(&read_line_bounded(&mut recv, 512).await.unwrap()).unwrap(),
            Wire::PairFail {
                reason: PAIR_NO_WINDOW.into()
            }
        );
        refused.close(0u8.into(), b"test done");
        refused_ep.close().await;
        assert!(first.close_reason().is_none());
        host.state.lock().await.pairing = Some(PairingWindow {
            code: "123456".into(),
            deadline: tokio::time::Instant::now() + PAIRING_TTL,
            attempts: 0,
        });
        let (next_ep, next, mut next_send, _next_recv) = host.pair(key).await;
        timeout(Duration::from_secs(5), first.closed())
            .await
            .unwrap();
        let state = host.state.lock().await;
        assert_eq!(state.store.devices.len(), 1);
        assert_eq!(state.store.devices[0].paired_at, old_timestamp);
        drop(state);
        next_send.finish().unwrap();
        timeout(Duration::from_secs(5), next.closed())
            .await
            .unwrap();
        first_ep.close().await;
        next_ep.close().await;
        host.close().await;
    }

    #[tokio::test]
    async fn revoking_one_peer_keeps_other_authorized_sessions_alive() {
        let host = TestHost::start(None).await;
        let first_key = iroh::SecretKey::generate();
        let first_id = first_key.public().to_string();
        let (first_ep, first, _first_send, _first_recv) = host.pair(first_key).await;
        host.state.lock().await.pairing = Some(PairingWindow {
            code: "123456".into(),
            deadline: tokio::time::Instant::now() + PAIRING_TTL,
            attempts: 0,
        });
        let second_key = iroh::SecretKey::generate();
        let second_id = second_key.public().to_string();
        let (second_ep, second, mut second_send, _second_recv) = host.pair(second_key).await;
        let command =
            format!("{{\"version\":1,\"type\":\"device-forget\",\"id\":\"{first_id}\"}}\n");
        stdin_loop(command.as_bytes(), host.state.clone(), None, None, None)
            .await
            .unwrap();
        timeout(Duration::from_secs(5), first.closed())
            .await
            .unwrap();
        assert!(second.close_reason().is_none());
        assert!(host.state.lock().await.conns.contains_key(&second_id));
        let store = load_store(&host.state.lock().await.store_path).unwrap();
        assert_eq!(store.devices.len(), 1);
        assert_eq!(store.devices[0].id, second_id);
        second_send.finish().unwrap();
        timeout(Duration::from_secs(5), second.closed())
            .await
            .unwrap();
        first_ep.close().await;
        second_ep.close().await;
        host.close().await;
    }

    #[tokio::test]
    async fn proxy_quota_and_open_deadline_release_resources() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let host = TestHost::start(Some(listener.local_addr().unwrap())).await;
        let (ep, conn, mut control_send, _control_recv) =
            host.pair(iroh::SecretKey::generate()).await;
        let mut stalled = Vec::new();
        for _ in 0..MAX_PROXY_STREAMS {
            let (mut send, recv) = conn.open_bi().await.unwrap();
            send.write_all(b"{").await.unwrap();
            stalled.push((send, recv));
        }
        // Ordered bi stream IDs ensure the 33rd proxy is rejected rather than
        // queued behind 32 peers that never complete their discriminator.
        let (mut excess_send, mut excess_recv) = conn.open_bi().await.unwrap();
        write_line(&mut excess_send, &encode_wire(&Wire::Proxy).unwrap())
            .await
            .unwrap();
        let mut byte = [0u8; 1];
        assert!(timeout(Duration::from_secs(3), excess_recv.read(&mut byte))
            .await
            .unwrap()
            .is_err());
        assert!(timeout(Duration::from_millis(100), listener.accept())
            .await
            .is_err());
        assert!(matches!(
            timeout(
                PROXY_OPEN_BUDGET + Duration::from_secs(2),
                stalled[0].1.read(&mut byte)
            )
            .await
            .unwrap(),
            Err(_) | Ok(None)
        ));
        control_send.finish().unwrap();
        timeout(Duration::from_secs(5), conn.closed())
            .await
            .unwrap();
        wait_until_empty(&host.state).await;
        ep.close().await;
        host.close().await;
    }

    #[test]
    fn cli_accepts_repeatable_relay_urls_for_host_and_phone_sim() {
        let host = Cli::try_parse_from([
            "dsh-mobile-iroh-host",
            "host",
            "--relay-url",
            "https://relay.saya.work/",
            "--relay-url",
            "https://relay.example.com/",
        ])
        .unwrap();
        match host.command {
            Command::Host { relay_url, .. } => assert_eq!(
                relay_url,
                vec![
                    "https://relay.saya.work/".to_string(),
                    "https://relay.example.com/".to_string()
                ]
            ),
            _ => panic!("expected host command"),
        }
        let peer = iroh::SecretKey::generate().public().to_string();
        let sim = Cli::try_parse_from([
            "dsh-mobile-iroh-host",
            "phone-sim",
            "--peer",
            &peer,
            "--relay-url",
            "https://relay.saya.work/",
        ])
        .unwrap();
        match sim.command {
            Command::PhoneSim { relay_url, .. } => {
                assert_eq!(relay_url, vec!["https://relay.saya.work/".to_string()])
            }
            _ => panic!("expected phone-sim command"),
        }
        let default = Cli::try_parse_from(["dsh-mobile-iroh-host", "host"]).unwrap();
        match default.command {
            Command::Host {
                relay_url,
                relay_recovery,
                relay_probes,
                relay_fallback_n0,
                ..
            } => {
                assert!(relay_url.is_empty());
                assert!(!relay_recovery);
                assert!(!relay_probes);
                assert!(!relay_fallback_n0);
            }
            _ => panic!("expected host command"),
        }
        let recovery = Cli::try_parse_from([
            "dsh-mobile-iroh-host",
            "host",
            "--relay-url",
            "https://relay.saya.work/",
            "--relay-recovery",
            "--relay-probes",
            "--relay-fallback-n0",
        ])
        .unwrap();
        match recovery.command {
            Command::Host {
                relay_url,
                relay_recovery,
                relay_probes,
                relay_fallback_n0,
                ..
            } => {
                assert_eq!(relay_url, vec!["https://relay.saya.work/".to_string()]);
                assert!(relay_recovery);
                assert!(relay_probes);
                assert!(relay_fallback_n0);
            }
            _ => panic!("expected host command"),
        }
    }

    #[test]
    fn peer_path_reports_a_clean_relay_host_or_socket_address() {
        let relay: TransportAddr = TransportAddr::Relay(
            "https://relay.saya.work/"
                .parse::<iroh::RelayUrl>()
                .unwrap(),
        );
        assert_eq!(
            describe_transport_addr(&relay),
            ("relay".to_string(), "relay.saya.work".to_string())
        );
        let direct: TransportAddr =
            TransportAddr::Ip("192.0.2.7:4433".parse::<SocketAddr>().unwrap());
        assert_eq!(
            describe_transport_addr(&direct),
            ("direct".to_string(), "192.0.2.7:4433".to_string())
        );
        let event = PluginOut::PeerPath {
            peer: "peer".to_string(),
            kind: "relay".to_string(),
            remote: "relay.saya.work".to_string(),
        };
        let value = serde_json::to_value(&event).unwrap();
        assert_eq!(value.get("kind").and_then(|v| v.as_str()), Some("relay"));
        assert_eq!(
            value.get("remote").and_then(|v| v.as_str()),
            Some("relay.saya.work")
        );
        assert!(!serde_json::to_string(&event).unwrap().contains("Relay("));
    }

    #[test]
    fn profile_lock_rejects_concurrent_hosts_and_releases_on_drop() {
        let dir = test_root("lock");
        let first = lock_data_dir(&dir).unwrap();
        assert!(lock_data_dir(&dir).is_err());
        drop(first);
        drop(lock_data_dir(&dir).unwrap());
        std::fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn loopback_targets_are_strict() {
        for address in ["127.0.0.1:3443", "[::1]:3443"] {
            assert!(check_loopback(address.parse().unwrap(), false).is_ok());
        }
        for address in [
            "0.0.0.0:3443",
            "[::]:3443",
            "192.168.1.1:3443",
            "127.0.0.1:0",
        ] {
            assert!(check_loopback(address.parse().unwrap(), false).is_err());
        }
    }
    #[test]
    fn stdio_is_versioned_and_exact() {
        for line in [
            r#"{"version":1,"type":"shutdown"}"#,
            r#"{"version":1,"type":"device-list"}"#,
            r#"{"version":1,"type":"pairing-begin"}"#,
            r#"{"version":1,"type":"network-change"}"#,
        ] {
            assert!(decode_command(line).is_ok());
        }
        assert!(matches!(
            decode_command(r#"{"version":1,"type":"network-change"}"#).unwrap(),
            PluginIn::NetworkChange
        ));
        for line in [
            r#"{"type":"shutdown"}"#,
            r#"{"version":2,"type":"shutdown"}"#,
            r#"{"version":1,"type":"shutdown","extra":1}"#,
            r#"{"version":1,"type":"shutdown","id":"x"}"#,
            r#"{"version":1,"type":"shutdown","id":null}"#,
            r#"{"version":1,"type":"network-change","id":"x"}"#,
            r#"{"version":1,"type":"network-change","id":null}"#,
            r#"{"version":1,"type":"network-change","extra":1}"#,
            r#"{"version":1,"type":"proxy-auth","cookie":"private","authority":"x"}"#,
        ] {
            assert!(decode_command(line).is_err());
        }
    }

    #[tokio::test]
    async fn stdin_loop_handles_network_change_and_continues() {
        let host = TestHost::start(None).await;
        let commands = concat!(
            r#"{"version":1,"type":"network-change"}"#,
            "\n",
            r#"{"version":1,"type":"shutdown"}"#,
            "\n",
        );
        stdin_loop(commands.as_bytes(), host.state.clone(), None, None, None)
            .await
            .unwrap();
        let (reprobe_tx, mut reprobe_rx) = watch::channel(0u64);
        stdin_loop(
            commands.as_bytes(),
            host.state.clone(),
            Some(host.endpoint.clone()),
            None,
            Some(reprobe_tx),
        )
        .await
        .unwrap();
        assert!(reprobe_rx.changed().await.is_ok());
        host.close().await;
    }

    async fn spawn_static_backend(reply: &'static [u8]) -> SocketAddr {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            while let Ok((mut tcp, _)) = listener.accept().await {
                let mut req = [0u8; 4];
                if tcp.read_exact(&mut req).await.is_ok() {
                    let _ = tcp.write_all(reply).await;
                }
            }
        });
        addr
    }

    async fn fetch_proxy_reply(addr: SocketAddr) -> Vec<u8> {
        let mut tcp = timeout(Duration::from_secs(5), tokio::net::TcpStream::connect(addr))
            .await
            .unwrap()
            .unwrap();
        tcp.write_all(b"ping").await.unwrap();
        let mut out = Vec::new();
        timeout(Duration::from_secs(5), tcp.read_to_end(&mut out))
            .await
            .unwrap()
            .unwrap();
        out
    }

    #[tokio::test]
    async fn alpn_v1_negotiates_and_legacy_alpn_remains_supported() {
        let host = TestHost::start(None).await;
        let v1_ep = make_endpoint(iroh::SecretKey::generate(), true, &[])
            .await
            .unwrap();
        let v1_conn = timeout(Duration::from_secs(5), async {
            let connecting = v1_ep
                .connect_with_opts(
                    host.endpoint.addr(),
                    ALPN_V1,
                    iroh::endpoint::ConnectOptions::new()
                        .with_additional_alpns(vec![ALPN.to_vec()]),
                )
                .await?;
            Ok::<Connection, anyhow::Error>(connecting.await?)
        })
        .await
        .unwrap()
        .unwrap();
        assert_eq!(v1_conn.alpn(), ALPN_V1);
        let (mut send, mut recv) = v1_conn.open_bi().await.unwrap();
        write_line(
            &mut send,
            &encode_wire(&Wire::Pair {
                code: "123456".into(),
                name: "v1-phone".into(),
            })
            .unwrap(),
        )
        .await
        .unwrap();
        assert_eq!(
            decode_wire(&read_line_bounded(&mut recv, 512).await.unwrap()).unwrap(),
            Wire::PairOk
        );
        v1_conn.close(0u8.into(), b"done");
        v1_ep.close().await;

        host.state.lock().await.pairing = Some(PairingWindow {
            code: "123456".into(),
            deadline: tokio::time::Instant::now() + PAIRING_TTL,
            attempts: 0,
        });
        let (legacy_ep, legacy_conn, _send, _recv) = host.pair(iroh::SecretKey::generate()).await;
        assert_eq!(legacy_conn.alpn(), ALPN);
        legacy_conn.close(0u8.into(), b"done");
        legacy_ep.close().await;
        host.close().await;
    }

    #[tokio::test]
    async fn serve_peer_never_sends_relay_migrate_to_legacy_alpn_client() {
        let host_key = iroh::SecretKey::generate();
        let root = test_root("legacy-no-migrate");
        let ep = make_endpoint(host_key.clone(), true, &[]).await.unwrap();
        let (shutdown, _) = watch::channel(false);
        let state = Arc::new(Mutex::new(HostState {
            store_path: root.join("paired.json"),
            store: PairedStore::default(),
            pairing: Some(PairingWindow {
                code: "123456".into(),
                deadline: tokio::time::Instant::now() + PAIRING_TTL,
                attempts: 0,
            }),
            conns: HashMap::new(),
            next_generation: 0,
            shutdown,
        }));
        let punch_relay: iroh::RelayUrl = "https://relay.saya.work/".parse().unwrap();
        let mut fb = FallbackN0::new(
            host_key,
            vec![punch_relay],
            state.clone(),
            None,
            Arc::new(Semaphore::new(MAX_GLOBAL_PROXY_STREAMS)),
        );
        fb.grace_window = Duration::from_millis(50);
        fb.retry_cooldown = Duration::from_millis(50);
        let fb = Arc::new(fb);
        let server_ep = ep.clone();
        let server_state = state.clone();
        let server_fb = fb.clone();
        let acceptor = tokio::spawn(async move {
            if let Some(incoming) = server_ep.accept().await {
                let _ = handle_phone(
                    incoming,
                    server_state,
                    None,
                    Arc::new(Semaphore::new(MAX_GLOBAL_PROXY_STREAMS)),
                    Some(server_fb),
                )
                .await;
            }
        });
        let client_ep = make_endpoint(iroh::SecretKey::generate(), true, &[])
            .await
            .unwrap();
        let conn = timeout(Duration::from_secs(5), client_ep.connect(ep.addr(), ALPN))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(conn.alpn(), ALPN);
        let (mut send, mut recv) = conn.open_bi().await.unwrap();
        write_line(
            &mut send,
            &encode_wire(&Wire::Pair {
                code: "123456".into(),
                name: "legacy".into(),
            })
            .unwrap(),
        )
        .await
        .unwrap();
        assert_eq!(
            decode_wire(&read_line_bounded(&mut recv, 512).await.unwrap()).unwrap(),
            Wire::PairOk
        );
        assert!(timeout(
            Duration::from_millis(700),
            read_line_bounded(&mut recv, 512)
        )
        .await
        .is_err());
        assert!(fb.slot.lock().await.slot.is_none());
        conn.close(0u8.into(), b"done");
        client_ep.close().await;
        ep.close().await;
        fb.close().await;
        let _ = acceptor.await;
        std::fs::remove_dir_all(root).unwrap();
    }

    struct DualHostFixture {
        root: PathBuf,
        primary_ep: Endpoint,
        fallback_ep: Endpoint,
        primary_control_send: iroh::endpoint::SendStream,
        primary_conn: Connection,
        primary_task: tokio::task::JoinHandle<()>,
        fallback_task: tokio::task::JoinHandle<()>,
        fallback_conn_rx: tokio::sync::oneshot::Receiver<(Connection, iroh::endpoint::SendStream)>,
        phone_key: iroh::SecretKey,
        phone_ep: Endpoint,
        phone_conn: Connection,
        phone_send: iroh::endpoint::SendStream,
        phone_recv: iroh::endpoint::RecvStream,
        listener: tokio::net::TcpListener,
        listen_addr: SocketAddr,
    }

    impl DualHostFixture {
        async fn start(label: &str) -> Self {
            let host_key = iroh::SecretKey::generate();
            let phone_key = iroh::SecretKey::generate();
            let root = test_root(label);
            let primary_backend = spawn_static_backend(b"primary").await;
            let fallback_backend = spawn_static_backend(b"fallback").await;
            let primary_ep = make_endpoint(host_key.clone(), true, &[]).await.unwrap();
            let fallback_ep = make_endpoint(host_key, true, &[]).await.unwrap();
            let (shutdown, _) = watch::channel(false);
            let state = Arc::new(Mutex::new(HostState {
                store_path: root.join("paired.json"),
                store: PairedStore::default(),
                pairing: Some(PairingWindow {
                    code: "123456".into(),
                    deadline: tokio::time::Instant::now() + PAIRING_TTL,
                    attempts: 0,
                }),
                conns: HashMap::new(),
                next_generation: 0,
                shutdown,
            }));

            let (p_tx, p_rx) = tokio::sync::oneshot::channel();
            let p_ep = primary_ep.clone();
            let p_state = state.clone();
            let primary_task = tokio::spawn(async move {
                let incoming = p_ep.accept().await.unwrap();
                let conn = incoming.await.unwrap();
                let remote = conn.remote_id().to_string();
                let auth = authorize(&conn, &remote, p_state).await.unwrap();
                let (send, _recv) = auth.control;
                let _ = p_tx.send((conn.clone(), send));
                let mut streams = JoinSet::new();
                loop {
                    tokio::select! {
                        _ = conn.closed() => break,
                        _ = streams.join_next(), if !streams.is_empty() => {},
                        incoming = conn.accept_bi() => {
                            let Ok((send, mut recv)) = incoming else { break; };
                            let conn = conn.clone();
                            streams.spawn(async move {
                                let Ok(line) = read_line_bounded(&mut recv, 128).await else { return; };
                                if decode_wire(&line).ok() != Some(Wire::Proxy) { return; }
                                let Ok(mut tcp) = tokio::net::TcpStream::connect(primary_backend).await else { return; };
                                let mut stream = tokio::io::join(recv, send);
                                tokio::select! {
                                    _ = tokio::io::copy_bidirectional(&mut tcp, &mut stream) => {},
                                    _ = conn.closed() => {},
                                }
                            });
                        }
                    }
                }
                streams.abort_all();
                while streams.join_next().await.is_some() {}
            });

            let (f_tx, fallback_conn_rx) = tokio::sync::oneshot::channel();
            let f_ep = fallback_ep.clone();
            let f_state = state.clone();
            let fallback_task = tokio::spawn(async move {
                let Some(incoming) = f_ep.accept().await else {
                    return;
                };
                let conn = incoming.await.unwrap();
                let remote = conn.remote_id().to_string();
                let auth = authorize(&conn, &remote, f_state).await.unwrap();
                let (send, _recv) = auth.control;
                let _ = f_tx.send((conn.clone(), send));
                let mut streams = JoinSet::new();
                loop {
                    tokio::select! {
                        _ = conn.closed() => break,
                        _ = streams.join_next(), if !streams.is_empty() => {},
                        incoming = conn.accept_bi() => {
                            let Ok((send, mut recv)) = incoming else { break; };
                            let conn = conn.clone();
                            streams.spawn(async move {
                                let Ok(line) = read_line_bounded(&mut recv, 128).await else { return; };
                                if decode_wire(&line).ok() != Some(Wire::Proxy) { return; }
                                let Ok(mut tcp) = tokio::net::TcpStream::connect(fallback_backend).await else { return; };
                                let mut stream = tokio::io::join(recv, send);
                                tokio::select! {
                                    _ = tokio::io::copy_bidirectional(&mut tcp, &mut stream) => {},
                                    _ = conn.closed() => {},
                                }
                            });
                        }
                    }
                }
                streams.abort_all();
                while streams.join_next().await.is_some() {}
            });

            let phone_ep = make_endpoint(phone_key.clone(), true, &[]).await.unwrap();
            let phone_conn = timeout(Duration::from_secs(15), async {
                let connecting = phone_ep
                    .connect_with_opts(
                        primary_ep.addr(),
                        ALPN_V1,
                        iroh::endpoint::ConnectOptions::new()
                            .with_additional_alpns(vec![ALPN.to_vec()]),
                    )
                    .await?;
                Ok::<Connection, anyhow::Error>(connecting.await?)
            })
            .await
            .unwrap()
            .unwrap();
            assert_eq!(phone_conn.alpn(), ALPN_V1);
            let (mut phone_send, mut phone_recv) = phone_conn.open_bi().await.unwrap();
            write_line(
                &mut phone_send,
                &encode_wire(&Wire::Pair {
                    code: "123456".into(),
                    name: "phone".into(),
                })
                .unwrap(),
            )
            .await
            .unwrap();
            assert_eq!(
                decode_wire(&read_line_bounded(&mut phone_recv, 512).await.unwrap()).unwrap(),
                Wire::PairOk
            );
            let (primary_conn, primary_control_send) = timeout(Duration::from_secs(15), p_rx)
                .await
                .unwrap()
                .unwrap();
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let listen_addr = listener.local_addr().unwrap();
            Self {
                root,
                primary_ep,
                fallback_ep,
                primary_control_send,
                primary_conn,
                primary_task,
                fallback_task,
                fallback_conn_rx,
                phone_key,
                phone_ep,
                phone_conn,
                phone_send,
                phone_recv,
                listener,
                listen_addr,
            }
        }
    }

    async fn dial_fallback_host(
        phone_key: iroh::SecretKey,
        fallback_addr: EndpointAddr,
    ) -> Result<MigratedPhoneConn> {
        let new_ep = make_endpoint(phone_key, true, &[]).await?;
        let new_conn = timeout(Duration::from_secs(15), async {
            let connecting = new_ep
                .connect_with_opts(
                    fallback_addr,
                    ALPN_V1,
                    iroh::endpoint::ConnectOptions::new()
                        .with_additional_alpns(vec![ALPN.to_vec()]),
                )
                .await?;
            Ok::<Connection, anyhow::Error>(connecting.await?)
        })
        .await??;
        let (mut new_send, mut new_recv) = new_conn.open_bi().await?;
        write_line(
            &mut new_send,
            &encode_wire(&Wire::Hello {
                name: "phone".into(),
            })
            .unwrap(),
        )
        .await?;
        let reply = read_line_bounded(&mut new_recv, 512).await?;
        assert_eq!(decode_wire(&reply)?, Wire::HelloOk);
        Ok(MigratedPhoneConn {
            endpoint: new_ep,
            conn: new_conn,
            send: new_send,
            recv: new_recv,
        })
    }

    #[tokio::test]
    async fn run_phone_session_migrates_seamlessly_without_dropping_listener() {
        let mut fx = DualHostFixture::start("migrate-ok").await;
        let fallback_addr = fx.fallback_ep.addr();
        let phone_key = fx.phone_key.clone();
        let listen_addr = fx.listen_addr;
        let migrate_calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let migrate_calls_tx = migrate_calls.clone();
        let session = tokio::spawn(run_phone_session(
            fx.phone_ep.clone(),
            fx.phone_conn.clone(),
            fx.phone_send,
            fx.phone_recv,
            Some(fx.listener),
            true,
            true,
            None,
            move |_relay_url| {
                migrate_calls_tx.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                let key = phone_key.clone();
                let addr = fallback_addr.clone();
                Box::pin(dial_fallback_host(key, addr))
            },
        ));
        assert_eq!(fetch_proxy_reply(listen_addr).await, b"primary");
        write_line(
            &mut fx.primary_control_send,
            &encode_wire(&Wire::RelayMigrate {
                relay_url: "https://use1-1.relay.n0.iroh.link./".into(),
            })
            .unwrap(),
        )
        .await
        .unwrap();
        let (fallback_conn, mut fallback_control_send) =
            timeout(Duration::from_secs(15), &mut fx.fallback_conn_rx)
                .await
                .unwrap()
                .unwrap();
        timeout(Duration::from_secs(15), fx.primary_conn.closed())
            .await
            .unwrap();
        assert_eq!(fetch_proxy_reply(listen_addr).await, b"fallback");
        assert_eq!(migrate_calls.load(std::sync::atomic::Ordering::SeqCst), 1);
        // A second RelayMigrate after migration completes must be ignored.
        write_line(
            &mut fallback_control_send,
            &encode_wire(&Wire::RelayMigrate {
                relay_url: "https://use1-1.relay.n0.iroh.link./".into(),
            })
            .unwrap(),
        )
        .await
        .unwrap();
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_eq!(fetch_proxy_reply(listen_addr).await, b"fallback");
        assert_eq!(migrate_calls.load(std::sync::atomic::Ordering::SeqCst), 1);
        fallback_conn.close(0u8.into(), b"done");
        timeout(Duration::from_secs(15), session)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        fx.primary_ep.close().await;
        fx.fallback_ep.close().await;
        fx.primary_task.abort();
        fx.fallback_task.abort();
        let _ = fx.primary_task.await;
        let _ = fx.fallback_task.await;
        let _ = std::fs::remove_dir_all(fx.root);
    }

    #[tokio::test]
    async fn run_phone_session_ignores_relay_migrate_when_disallowed() {
        let mut fx = DualHostFixture::start("migrate-disallowed").await;
        let listen_addr = fx.listen_addr;
        let migrate_calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let migrate_calls_tx = migrate_calls.clone();
        let session = tokio::spawn(run_phone_session(
            fx.phone_ep.clone(),
            fx.phone_conn.clone(),
            fx.phone_send,
            fx.phone_recv,
            Some(fx.listener),
            true,
            false,
            None,
            move |_relay_url| {
                migrate_calls_tx.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                Box::pin(async move { Err(anyhow::anyhow!("must not migrate")) })
            },
        ));
        assert_eq!(fetch_proxy_reply(listen_addr).await, b"primary");
        write_line(
            &mut fx.primary_control_send,
            &encode_wire(&Wire::RelayMigrate {
                relay_url: "https://use1-1.relay.n0.iroh.link./".into(),
            })
            .unwrap(),
        )
        .await
        .unwrap();
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_eq!(fetch_proxy_reply(listen_addr).await, b"primary");
        assert_eq!(migrate_calls.load(std::sync::atomic::Ordering::SeqCst), 0);
        fx.primary_conn.close(0u8.into(), b"done");
        timeout(Duration::from_secs(15), session)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        fx.primary_ep.close().await;
        fx.fallback_ep.close().await;
        fx.primary_task.abort();
        fx.fallback_task.abort();
        let _ = fx.primary_task.await;
        let _ = fx.fallback_task.await;
        let _ = std::fs::remove_dir_all(fx.root);
    }

    #[tokio::test]
    async fn run_phone_session_keeps_primary_connection_when_migration_fails() {
        let mut fx = DualHostFixture::start("migrate-fail").await;
        let listen_addr = fx.listen_addr;
        let failed = Arc::new(tokio::sync::Notify::new());
        let failed_tx = failed.clone();
        let session = tokio::spawn(run_phone_session(
            fx.phone_ep.clone(),
            fx.phone_conn.clone(),
            fx.phone_send,
            fx.phone_recv,
            Some(fx.listener),
            true,
            true,
            None,
            move |_relay_url| {
                let notify = failed_tx.clone();
                Box::pin(async move {
                    notify.notify_one();
                    Err(anyhow::anyhow!("n0 unreachable"))
                })
            },
        ));
        assert_eq!(fetch_proxy_reply(listen_addr).await, b"primary");
        write_line(
            &mut fx.primary_control_send,
            &encode_wire(&Wire::RelayMigrate {
                relay_url: "https://use1-1.relay.n0.iroh.link./".into(),
            })
            .unwrap(),
        )
        .await
        .unwrap();
        timeout(Duration::from_secs(15), failed.notified())
            .await
            .unwrap();
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_eq!(fetch_proxy_reply(listen_addr).await, b"primary");
        fx.primary_conn.close(0u8.into(), b"done");
        timeout(Duration::from_secs(15), session)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        fx.primary_ep.close().await;
        fx.fallback_ep.close().await;
        fx.primary_task.abort();
        fx.fallback_task.abort();
        let _ = fx.primary_task.await;
        let _ = fx.fallback_task.await;
        let _ = std::fs::remove_dir_all(fx.root);
    }

    #[tokio::test]
    async fn run_phone_session_waits_for_migration_when_primary_closes_as_replaced() {
        let mut fx = DualHostFixture::start("migrate-replaced").await;
        let fallback_addr = fx.fallback_ep.addr();
        let phone_key = fx.phone_key.clone();
        let listen_addr = fx.listen_addr;
        let started = Arc::new(tokio::sync::Notify::new());
        let release = Arc::new(tokio::sync::Notify::new());
        let started_tx = started.clone();
        let release_rx = release.clone();
        let mut session = tokio::spawn(run_phone_session(
            fx.phone_ep.clone(),
            fx.phone_conn.clone(),
            fx.phone_send,
            fx.phone_recv,
            Some(fx.listener),
            true,
            true,
            None,
            move |_relay_url| {
                let key = phone_key.clone();
                let addr = fallback_addr.clone();
                let started = started_tx.clone();
                let release = release_rx.clone();
                Box::pin(async move {
                    started.notify_one();
                    release.notified().await;
                    dial_fallback_host(key, addr).await
                })
            },
        ));
        write_line(
            &mut fx.primary_control_send,
            &encode_wire(&Wire::RelayMigrate {
                relay_url: "https://use1-1.relay.n0.iroh.link./".into(),
            })
            .unwrap(),
        )
        .await
        .unwrap();
        timeout(Duration::from_secs(15), started.notified())
            .await
            .unwrap();
        // Close primary with `replaced` while migration is still in flight.
        fx.primary_conn.close(1u8.into(), b"replaced");
        assert!(timeout(Duration::from_millis(150), &mut session)
            .await
            .is_err());
        release.notify_one();
        let (fallback_conn, _fallback_control_send) =
            timeout(Duration::from_secs(15), &mut fx.fallback_conn_rx)
                .await
                .unwrap()
                .unwrap();
        assert_eq!(fetch_proxy_reply(listen_addr).await, b"fallback");
        fallback_conn.close(0u8.into(), b"done");
        timeout(Duration::from_secs(15), session)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        fx.primary_ep.close().await;
        fx.fallback_ep.close().await;
        fx.primary_task.abort();
        fx.fallback_task.abort();
        let _ = fx.primary_task.await;
        let _ = fx.fallback_task.await;
        let _ = std::fs::remove_dir_all(fx.root);
    }
    #[test]
    fn broken_stores_are_not_first_install() {
        let dir = test_root("store");
        let path = dir.join("paired.json");
        assert!(load_store(&path).unwrap().devices.is_empty());
        std::fs::write(&path, b"broken").unwrap();
        assert!(load_store(&path).is_err());
        assert_eq!(std::fs::read(&path).unwrap(), b"broken");
        assert!(load_store(&dir).is_err());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn line_reader_bounds_bytes_preserves_payload_and_rejects_invalid_utf8() {
        let mut input = &b"1234\npayload"[..];
        assert_eq!(read_line_bounded(&mut input, 4).await.unwrap(), "1234");
        assert_eq!(input, b"payload");
        assert!(read_line_bounded(&mut &b"12345\n"[..], 4).await.is_err());
        assert!(read_line_bounded(&mut &b"\xff\n"[..], 4).await.is_err());
        assert!(read_line_bounded(&mut &b"unterminated"[..], 16)
            .await
            .is_err());
    }

    #[test]
    fn full_roster_fits_bounded_parent_event() {
        let devices: Vec<_> = (0..MAX_DEVICES)
            .map(|_| DeviceView {
                id: iroh::SecretKey::generate().public().to_string(),
                name: "🐳".repeat(64),
                paired_at: "unix:18446744073709551615".into(),
                online: true,
            })
            .collect();
        let mut event = serde_json::to_value(PluginOut::Devices { devices }).unwrap();
        event
            .as_object_mut()
            .unwrap()
            .insert("version".into(), 1.into());
        assert!(serde_json::to_vec(&event).unwrap().len() < MAX_STDIN_LINE);
    }
}
