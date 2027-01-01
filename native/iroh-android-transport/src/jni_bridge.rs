//! Request-scoped JNI ownership. No native state lock spans network I/O.

use std::future::Future;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};

use iroh::EndpointId;
#[cfg(target_os = "android")]
use jni::objects::{GlobalRef, JObject};
use jni::objects::{JClass, JString};
use jni::sys::{jint, jlong, jstring};
use jni::JNIEnv;
use tokio::runtime::{Builder, Runtime};
use tokio::sync::{oneshot, Mutex as AsyncMutex, OwnedMutexGuard};

use super::session_owner::SessionOwner;
use super::{
    connect_with_options_tracked, AndroidTransportSession, EndpointCleanup, TransportOptions,
    TransportStatus,
};
use dsh_mobile_iroh_core::{parse_relay_urls, RelayPolicy};

enum Resource {
    Pending(oneshot::Sender<()>, EndpointCleanup),
    Connected(
        AndroidTransportSession,
        OwnedMutexGuard<()>,
        EndpointCleanup,
    ),
}

impl Resource {
    fn retire(&self) {
        match self {
            Resource::Pending(_, tracker) | Resource::Connected(_, _, tracker) => tracker.retire(),
        }
    }
}

fn cancel_resource(owner: &mut SessionOwner<Resource>, id: u64) -> Option<Resource> {
    let resource = owner.cancel(id);
    if let Some(resource) = &resource {
        resource.retire();
    }
    resource
}

struct NativeState {
    runtime: Runtime,
    owner: Mutex<SessionOwner<Resource>>,
    // The asynchronous lease remains with the active session through teardown.
    // Replacements cannot bind its fixed port before the previous listener is gone.
    lifetime: Arc<AsyncMutex<()>>,
}

static STATE: OnceLock<Result<NativeState, &'static str>> = OnceLock::new();
#[cfg(target_os = "android")]
static ANDROID_CONTEXT: OnceLock<GlobalRef> = OnceLock::new();
#[cfg(target_os = "android")]
static INITIALIZING: Mutex<()> = Mutex::new(());

/// Publish a process-lifetime Application Context before iroh DNS or HTTPS is used.
#[cfg(target_os = "android")]
#[no_mangle]
pub extern "system" fn Java_io_github_sayach_dshmobile_IrohNative_nativeInitialize(
    mut env: JNIEnv<'_>,
    _class: JClass<'_>,
    application: JObject<'_>,
) {
    let initialized = catch_unwind(AssertUnwindSafe(|| {
        let _guard = INITIALIZING.lock().map_err(|_| "initialization_failed")?;
        if ANDROID_CONTEXT.get().is_some() {
            return Ok(());
        }
        let context = env
            .new_global_ref(application)
            .map_err(|_| "initialization_failed")?;
        let vm = env.get_java_vm().map_err(|_| "initialization_failed")?;
        // Both JNI versions wrap the same current JNI frame. The verifier copies
        // its own global reference; ANDROID_CONTEXT retains the DNS reference.
        let mut unowned = unsafe {
            jni_verifier::EnvUnowned::from_raw(
                env.get_native_interface()
                    .cast::<jni_verifier::sys::JNIEnv>(),
            )
        };
        let verified = unowned
            .with_env(|verifier_env| {
                let object = unsafe {
                    jni_verifier::objects::JObject::from_raw(
                        verifier_env,
                        context.as_obj().as_raw(),
                    )
                };
                rustls_platform_verifier::android::init_with_env(verifier_env, object)
            })
            .into_outcome();
        if !matches!(verified, jni_verifier::Outcome::Ok(())) {
            return Err("initialization_failed");
        }
        // Safety: VM and the global Application Context remain alive until process exit.
        unsafe {
            iroh::dns::install_android_jni_context(
                vm.get_java_vm_pointer().cast(),
                context.as_obj().as_raw().cast(),
            );
        }
        ANDROID_CONTEXT
            .set(context)
            .map_err(|_| "initialization_failed")?;
        Ok::<_, &'static str>(())
    }));
    if !matches!(initialized, Ok(Ok(()))) {
        if env.exception_check().unwrap_or(false) {
            let _ = env.exception_clear();
        }
        throw(&mut env, "initialization_failed");
    }
}

fn state() -> Result<&'static NativeState, &'static str> {
    STATE
        .get_or_init(|| {
            let runtime = Builder::new_multi_thread()
                .worker_threads(2)
                .enable_all()
                .build()
                .map_err(|_| "runtime_unavailable")?;
            Ok(NativeState {
                runtime,
                owner: Mutex::new(SessionOwner::default()),
                lifetime: Arc::new(AsyncMutex::new(())),
            })
        })
        .as_ref()
        .map_err(|error| *error)
}

fn dispose(state: &NativeState, resource: Resource) {
    match resource {
        Resource::Pending(cancel, tracker) => {
            tracker.retire();
            let _ = cancel.send(());
        }
        Resource::Connected(session, lifetime, tracker) => {
            tracker.retire();
            state.runtime.spawn(async move {
                session.close().await;
                drop(lifetime);
            });
        }
    }
}

fn text(env: &mut JNIEnv<'_>, value: JString<'_>) -> Result<String, &'static str> {
    env.get_string(&value)
        .map(|value| value.into())
        .map_err(|_| "invalid_argument")
}

fn throw(env: &mut JNIEnv<'_>, code: &'static str) -> jstring {
    // Fixed codes only: no pairing code, endpoint identity or filesystem path in errors.
    let _ = env.throw_new("java/io/IOException", format!("iroh:{code}"));
    std::ptr::null_mut()
}

fn parse_relay_options(lines: &[String]) -> Result<(RelayPolicy, Vec<String>), &'static str> {
    let (policy, urls) = match lines.split_first() {
        Some((first, rest)) if first.starts_with("policy:") => {
            let policy = first[7..].parse().map_err(|_| "invalid_relay")?;
            if policy == RelayPolicy::Mixed || rest.is_empty() {
                return Err("invalid_relay");
            }
            (policy, rest)
        }
        _ => (RelayPolicy::Mixed, lines),
    };
    let urls = parse_relay_urls(urls).map_err(|_| "invalid_relay")?;
    Ok((policy, urls))
}

fn connect_request(
    id: u64,
    peer: EndpointId,
    code: Option<String>,
    device_name: String,
    data_dir: PathBuf,
    local_port: u16,
    relay_urls: Vec<String>,
    relay_policy: RelayPolicy,
) -> Result<String, &'static str> {
    #[cfg(target_os = "android")]
    if ANDROID_CONTEXT.get().is_none() {
        return Err("not_initialized");
    }
    let state = state()?;
    let relay_configured = !relay_urls.is_empty();
    let (start, started) = oneshot::channel();
    let (cancel, cancelled) = oneshot::channel();
    let lifetime = state.lifetime.clone();
    let tracker = EndpointCleanup::default();
    let task = state.runtime.spawn(supervise_connection(
        lifetime,
        started,
        cancelled,
        tracker.clone(),
        move |connect_cleanup| {
            let relay_urls = relay_urls.clone();
            async move {
                connect_with_options_tracked(
                    &data_dir,
                    peer,
                    code.as_deref(),
                    &device_name,
                    TransportOptions {
                        local_port,
                        relay_urls,
                        relay_policy,
                        ..TransportOptions::default()
                    },
                    Some(connect_cleanup),
                )
                .await
            }
        },
    ));
    let pending = Resource::Pending(cancel, tracker.clone());
    let reserved = {
        let mut owner = state.owner.lock().map_err(|_| "state_unavailable")?;
        let reserved = owner.begin(id, pending);
        if let Ok(Some(previous)) = &reserved {
            previous.retire();
        }
        reserved
    };
    let previous = match reserved {
        Ok(previous) => previous,
        Err(resource) => {
            dispose(state, resource);
            return Err("cancelled");
        }
    };
    if let Some(previous) = previous {
        dispose(state, previous);
    }
    let _ = start.send(());
    // The caller is a worker thread. Close can acquire owner independently and abort this task.
    let result = state.runtime.block_on(task);
    let (session, lifetime) = match result {
        Ok(NativeResult::Connected(session, lifetime)) => (session, lifetime),
        failure => {
            tracker.retire();
            if let Some(resource) = cancel_resource(
                &mut *state.owner.lock().map_err(|_| "state_unavailable")?,
                id,
            ) {
                dispose(state, resource);
            }
            return Err(match failure {
                Ok(NativeResult::Cancelled) => "cancelled",
                Ok(NativeResult::Failed(error)) => {
                    classify_connect_failure(&error, relay_configured)
                }
                Ok(NativeResult::Connected(_, _)) => "connection_failed",
                Err(_) => "connection_failed",
            });
        }
    };
    if session.is_closed() {
        let pending = cancel_resource(
            &mut *state.owner.lock().map_err(|_| "state_unavailable")?,
            id,
        );
        if let Some(pending) = pending {
            dispose(state, pending);
        }
        dispose(state, Resource::Connected(session, lifetime, tracker));
        return Err("connection_closed");
    }
    let url = session.connection_metadata();
    let published = state
        .owner
        .lock()
        .map_err(|_| "state_unavailable")?
        .replace(id, Resource::Connected(session, lifetime, tracker));
    match published {
        Ok(_) => Ok(url),
        Err(resource) => {
            dispose(state, resource);
            Err("cancelled")
        }
    }
}

/// Map a failed connection onto one stable error code. The cause decides the
/// code: a relay that cannot be reached is only reported as such when a relay
/// was actually configured, and a wrong pairing code never looks like a relay
/// problem.
fn classify_connect_failure(error: &anyhow::Error, relay_configured: bool) -> &'static str {
    let text = format!("{error:#}");
    if text.contains("relay URL") {
        return "invalid_relay";
    }
    if text.contains("pairing failed") {
        return "pairing_failed";
    }
    if text.contains("loopback proxy port is unavailable") {
        return "port_unavailable";
    }
    if text.contains("No addressing information available") {
        return if relay_configured {
            "relay_unreachable"
        } else {
            "no_address"
        };
    }
    if text.contains("Unable to connect to remote") {
        return if relay_configured {
            "relay_unreachable"
        } else {
            "connection_failed"
        };
    }
    if text.contains("Android iroh connection timed out") || text.contains("timed out") {
        // Keep generic timeouts as "timeout"; only the explicit iroh messages
        // above map timeouts to "relay_unreachable".
        return "timeout";
    }
    // `lib.rs` wraps every `endpoint.connect(...)` failure with
    // "failed to connect to the paired host", so never match that wrapper
    // alone; require an inner relay or name-resolution cause.
    if relay_configured
        && (text.contains("relay")
            || text.contains("DNS")
            || text.contains("dns")
            || text.contains("lookup")
            || text.contains("No such host")
            || text.contains("failed to resolve"))
    {
        return "relay_unreachable";
    }
    "connection_failed"
}

enum NativeResult {
    Connected(AndroidTransportSession, OwnedMutexGuard<()>),
    Cancelled,
    Failed(anyhow::Error),
}

async fn supervise_connection<F, Start>(
    lifetime: Arc<AsyncMutex<()>>,
    started: oneshot::Receiver<()>,
    mut cancelled: oneshot::Receiver<()>,
    cleanup: EndpointCleanup,
    start: Start,
) -> NativeResult
where
    F: Future<Output = anyhow::Result<AndroidTransportSession>> + Send + 'static,
    Start: FnOnce(EndpointCleanup) -> F + Send + 'static,
{
    if started.await.is_err() {
        cleanup.retire();
        return NativeResult::Cancelled;
    }
    let lifetime = tokio::select! {
        _ = &mut cancelled => {
            cleanup.retire();
            return NativeResult::Cancelled;
        },
        lifetime = lifetime.lock_owned() => lifetime,
    };
    let mut connection = tokio::spawn(start(cleanup.clone()));
    let result = tokio::select! {
        _ = &mut cancelled => {
            cleanup.retire();
            connection.abort();
            if let Ok(Ok(session)) = connection.await { session.close().await; }
            cleanup.finish().await;
            return NativeResult::Cancelled;
        },
        connected = &mut connection => connected,
    };
    cleanup.finish().await;
    match result {
        Ok(Ok(session)) => NativeResult::Connected(session, lifetime),
        Ok(Err(error)) => {
            cleanup.retire();
            NativeResult::Failed(error)
        }
        Err(_) => {
            cleanup.retire();
            NativeResult::Failed(anyhow::anyhow!(
                "the iroh connection task ended unexpectedly"
            ))
        }
    }
}

/// Return peer/port metadata on a worker thread. A positive monotonic id owns cancellation.
#[no_mangle]
pub extern "system" fn Java_io_github_sayach_dshmobile_IrohNative_nativeConnect(
    mut env: JNIEnv<'_>,
    _class: JClass<'_>,
    request_id: jlong,
    peer: JString<'_>,
    code: JString<'_>,
    device_name: JString<'_>,
    data_dir: JString<'_>,
    local_port: jint,
    relay_urls: JString<'_>,
) -> jstring {
    let result = catch_unwind(AssertUnwindSafe(|| {
        let id = u64::try_from(request_id)
            .ok()
            .filter(|id| *id > 0)
            .ok_or("invalid_argument")?;
        let peer = text(&mut env, peer)?
            .parse::<EndpointId>()
            .map_err(|_| "invalid_argument")?;
        let code = text(&mut env, code)?;
        let code = if code.is_empty() { None } else { Some(code) };
        let device_name = text(&mut env, device_name)?;
        let data_dir = PathBuf::from(text(&mut env, data_dir)?);
        let local_port = u16::try_from(local_port)
            .ok()
            .filter(|port| *port >= 1024)
            .ok_or("invalid_argument")?;
        let relay_text = text(&mut env, relay_urls)?;
        let relay_urls: Vec<String> = relay_text
            .lines()
            .map(str::trim)
            .filter(|line| !line.is_empty())
            .map(str::to_owned)
            .collect();
        let (relay_policy, relay_urls) = parse_relay_options(&relay_urls)?;
        connect_request(
            id,
            peer,
            code,
            device_name,
            data_dir,
            local_port,
            relay_urls,
            relay_policy,
        )
    }));
    match result {
        Ok(Ok(url)) => match env.new_string(url) {
            Ok(value) => value.into_raw(),
            Err(_) => {
                if let Ok(state) = state() {
                    if let Ok(mut owner) = state.owner.lock() {
                        if let Some(resource) = cancel_resource(&mut owner, request_id as u64) {
                            dispose(state, resource);
                        }
                    }
                }
                throw(&mut env, "response_unavailable")
            }
        },
        Ok(Err(code)) => throw(&mut env, code),
        Err(_) => throw(&mut env, "internal_failure"),
    }
}

/// Cancel only this owner, including requests not yet entered by a queued worker.
#[no_mangle]
pub extern "system" fn Java_io_github_sayach_dshmobile_IrohNative_nativeClose(
    mut env: JNIEnv<'_>,
    _class: JClass<'_>,
    request_id: jlong,
) {
    let result = catch_unwind(AssertUnwindSafe(|| {
        let id = u64::try_from(request_id)
            .ok()
            .filter(|id| *id > 0)
            .ok_or("invalid_argument")?;
        let state = state()?;
        let resource = cancel_resource(
            &mut *state.owner.lock().map_err(|_| "state_unavailable")?,
            id,
        );
        if let Some(resource) = resource {
            dispose(state, resource);
        }
        Ok::<_, &'static str>(())
    }));
    match result {
        Ok(Ok(())) => {}
        Ok(Err(code)) => {
            throw(&mut env, code);
        }
        Err(_) => {
            throw(&mut env, "internal_failure");
        }
    }
}

// Resolve only the exact request while holding the ownership lock. The queued
// notification retains that request's tracker, never a lookup of the latest owner.
fn network_change_notification(
    owner: &SessionOwner<Resource>,
    id: u64,
) -> Option<(EndpointCleanup, Vec<iroh::Endpoint>)> {
    let tracker = match owner.get(id)? {
        Resource::Pending(_, tracker) | Resource::Connected(_, _, tracker) => tracker,
    };
    Some((tracker.clone(), tracker.network_change_endpoints()))
}

fn notify_network_change(
    runtime: &Runtime,
    tracker: EndpointCleanup,
    endpoints: Vec<iroh::Endpoint>,
) {
    // JNI worker threads enter Tokio here, before constructing the timer.
    runtime.block_on(async {
        let _ = tokio::time::timeout(
            std::time::Duration::from_secs(3),
            tracker.network_change(endpoints),
        )
        .await;
    });
}

/// Notify the request's pending, active and migrating endpoints so paths rebind.
#[no_mangle]
pub extern "system" fn Java_io_github_sayach_dshmobile_IrohNative_nativeNetworkChange(
    mut env: JNIEnv<'_>,
    _class: JClass<'_>,
    request_id: jlong,
) {
    let result = catch_unwind(AssertUnwindSafe(|| {
        let id = u64::try_from(request_id)
            .ok()
            .filter(|id| *id > 0)
            .ok_or("invalid_argument")?;
        let state = state()?;
        let (notification, poke) = {
            let owner = state.owner.lock().map_err(|_| "state_unavailable")?;
            let poke = match owner.get(id) {
                Some(Resource::Connected(session, _, _)) => Some(session.network_poke()),
                _ => None,
            };
            (network_change_notification(&owner, id), poke)
        };
        if let Some((tracker, endpoints)) = notification {
            if !endpoints.is_empty() {
                notify_network_change(&state.runtime, tracker, endpoints);
            }
        }
        if let Some(poke) = poke {
            poke.send_modify(|v| *v = v.wrapping_add(1));
        }
        Ok::<_, &'static str>(())
    }));
    match result {
        Ok(Ok(())) => {}
        Ok(Err(code)) => {
            throw(&mut env, code);
        }
        Err(_) => {
            throw(&mut env, "internal_failure");
        }
    }
}

/// Read one exact owner's local state; only authenticated QUIC revocation returns revoked.
#[no_mangle]
pub extern "system" fn Java_io_github_sayach_dshmobile_IrohNative_nativeStatus(
    mut env: JNIEnv<'_>,
    _class: JClass<'_>,
    request_id: jlong,
) -> jstring {
    let result = catch_unwind(AssertUnwindSafe(|| {
        let id = u64::try_from(request_id)
            .ok()
            .filter(|id| *id > 0)
            .ok_or("invalid_argument")?;
        let state = state()?;
        let owner = state.owner.lock().map_err(|_| "state_unavailable")?;
        Ok::<_, &'static str>(match owner.get(id) {
            Some(Resource::Connected(session, _, _)) => match session.status() {
                TransportStatus::Ready => "ready",
                TransportStatus::Revoked => "revoked",
                TransportStatus::Disconnected => "disconnected",
            },
            _ => "inactive",
        })
    }));
    match result {
        Ok(Ok(status)) => match env.new_string(status) {
            Ok(value) => value.into_raw(),
            Err(_) => throw(&mut env, "response_unavailable"),
        },
        Ok(Err(error)) => throw(&mut env, error),
        Err(_) => throw(&mut env, "internal_failure"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    async fn loopback_endpoint() -> iroh::Endpoint {
        iroh::Endpoint::builder(iroh::endpoint::presets::Minimal)
            .alpns(vec![dsh_mobile_iroh_core::ALPN.to_vec()])
            .bind_addr("127.0.0.1:0")
            .unwrap()
            .bind()
            .await
            .unwrap()
    }

    #[test]
    fn network_change_enters_runtime_on_plain_jni_thread() {
        let runtime = Builder::new_current_thread().enable_all().build().unwrap();
        let endpoint = runtime.block_on(loopback_endpoint());
        let tracker = EndpointCleanup::default();
        tracker.register(&endpoint);
        notify_network_change(&runtime, tracker.clone(), vec![endpoint.clone()]);
        assert_eq!(tracker.1.lock().unwrap().notified, vec![endpoint.id()]);
        runtime.block_on(endpoint.close());
    }

    #[test]
    fn pending_owner_notifies_every_endpoint_and_never_a_replacement() {
        Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(async {
                let first = loopback_endpoint().await;
                let migrating = loopback_endpoint().await;
                let replacement = loopback_endpoint().await;
                let tracker = EndpointCleanup::default();
                tracker.register(&first);
                tracker.register(&migrating);
                let (cancel, _cancelled) = oneshot::channel();
                let mut owner = SessionOwner::default();
                assert!(owner
                    .begin(1, Resource::Pending(cancel, tracker.clone()))
                    .is_ok());
                let (notification, endpoints) = network_change_notification(&owner, 1).unwrap();
                assert_eq!(endpoints.len(), 2);
                notification.network_change(endpoints).await;
                assert_eq!(
                    tracker.1.lock().unwrap().notified,
                    vec![migrating.id(), first.id()]
                );
                // Capture a queued event, then replace the owner before it executes.
                let (queued, endpoints) = network_change_notification(&owner, 1).unwrap();
                let new_tracker = EndpointCleanup::default();
                new_tracker.register(&replacement);
                let (cancel, _cancelled) = oneshot::channel();
                let previous = match owner.begin(2, Resource::Pending(cancel, new_tracker.clone()))
                {
                    Ok(previous) => previous,
                    Err(_) => panic!("replacement must own request two"),
                };
                if let Some(Resource::Pending(_, old_tracker)) = previous {
                    old_tracker.retire();
                }
                queued.network_change(endpoints).await;
                assert!(network_change_notification(&owner, 1).is_none());
                assert_eq!(tracker.1.lock().unwrap().notified.len(), 2);
                assert!(new_tracker.1.lock().unwrap().notified.is_empty());
                // A late bind from the old worker cannot resurrect its registry.
                tracker.register(&replacement);
                assert!(tracker.network_change_endpoints().is_empty());
                let (notification, endpoints) = network_change_notification(&owner, 2).unwrap();
                notification.network_change(endpoints).await;
                assert_eq!(
                    new_tracker.1.lock().unwrap().notified,
                    vec![replacement.id()]
                );
                if let Some(Resource::Pending(_, tracker)) = cancel_resource(&mut owner, 2) {
                    assert!(tracker.network_change_endpoints().is_empty());
                }
                assert!(network_change_notification(&owner, 2).is_none());
                first.close().await;
                migrating.close().await;
                replacement.close().await;
            });
    }

    #[test]
    fn pending_network_change_during_bind_replays_once_without_spurious_later_replays() {
        Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .unwrap()
            .block_on(async {
                let tracker = EndpointCleanup::default();
                let (cancel, _cancelled) = oneshot::channel();
                let mut owner = SessionOwner::default();
                assert!(owner
                    .begin(1, Resource::Pending(cancel, tracker.clone()))
                    .is_ok());

                // Simulate bind() starting before a network change arrives.
                let since_first = tracker.change_generation();
                let (_, endpoints) = network_change_notification(&owner, 1).unwrap();
                assert!(endpoints.is_empty());

                let first = loopback_endpoint().await;
                tracker.register_since(&first, since_first);
                tokio::time::timeout(Duration::from_secs(5), async {
                    loop {
                        if tracker.1.lock().unwrap().notified == vec![first.id()] {
                            break;
                        }
                        tokio::time::sleep(Duration::from_millis(10)).await;
                    }
                })
                .await
                .unwrap();

                // A later migration bind that starts after the earlier network change
                // must not get a spurious replay of that stale event.
                let since_second = tracker.change_generation();
                let second = loopback_endpoint().await;
                tracker.register_since(&second, since_second);
                tokio::task::yield_now().await;
                tokio::time::sleep(Duration::from_millis(30)).await;
                assert_eq!(tracker.1.lock().unwrap().notified, vec![first.id()]);

                // A late bind after retirement must neither register nor replay.
                let since_late = tracker.change_generation();
                let _ = network_change_notification(&owner, 1).unwrap();
                let _ = cancel_resource(&mut owner, 1);
                let late = loopback_endpoint().await;
                tracker.register_since(&late, since_late);
                tokio::time::sleep(Duration::from_millis(30)).await;
                assert_eq!(tracker.1.lock().unwrap().notified, vec![first.id()]);
                assert!(tracker.network_change_endpoints().is_empty());

                first.close().await;
                second.close().await;
                late.close().await;
            });
    }

    #[test]
    fn pending_to_connected_and_migrated_endpoints_all_receive_network_change_and_prune_closed() {
        Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .unwrap()
            .block_on(async {
                let host = loopback_endpoint().await;
                let address = host.addr();
                let secret = iroh::SecretKey::generate();
                let identity = secret.public();
                let client = iroh::Endpoint::builder(iroh::endpoint::presets::Minimal)
                    .secret_key(secret.clone())
                    .alpns(vec![dsh_mobile_iroh_core::ALPN.to_vec()])
                    .bind_addr("127.0.0.1:0")
                    .unwrap()
                    .bind()
                    .await
                    .unwrap();
                let (hello_seen, hello_rx) = oneshot::channel();
                let (send_ok, ok_rx) = oneshot::channel();
                let serving = tokio::spawn(async move {
                    let connection = host.accept().await.unwrap().await.unwrap();
                    let (mut send, mut recv) = connection.accept_bi().await.unwrap();
                    dsh_mobile_iroh_core::read_line_bounded(
                        &mut recv,
                        dsh_mobile_iroh_core::MAX_LINE,
                    )
                    .await
                    .unwrap();
                    hello_seen.send(()).unwrap();
                    ok_rx.await.unwrap();
                    dsh_mobile_iroh_core::write_line(
                        &mut send,
                        &dsh_mobile_iroh_core::encode_wire(&dsh_mobile_iroh_core::Wire::HelloOk)
                            .unwrap(),
                    )
                    .await
                    .unwrap();
                    tokio::time::timeout(Duration::from_secs(5), connection.closed())
                        .await
                        .unwrap();
                    host.close().await;
                });

                let reservation = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
                let local_port = reservation.local_addr().unwrap().port();
                drop(reservation);

                let tracker = EndpointCleanup::default();
                let lifetime = Arc::new(AsyncMutex::new(()));
                let (start, started) = oneshot::channel();
                let (cancel, cancelled) = oneshot::channel();
                let mut owner = SessionOwner::default();
                assert!(owner
                    .begin(1, Resource::Pending(cancel, tracker.clone()))
                    .is_ok());
                let supervisor = tokio::spawn(supervise_connection(
                    lifetime.clone(),
                    started,
                    cancelled,
                    tracker.clone(),
                    move |tracker| async move {
                        super::super::connect_endpoint_tracked(
                            client,
                            address,
                            None,
                            "phone",
                            TransportOptions {
                                local_port,
                                connect_timeout: Duration::from_secs(5),
                                ..TransportOptions::default()
                            },
                            Some(tracker),
                        )
                        .await
                    },
                ));
                start.send(()).unwrap();
                tokio::time::timeout(Duration::from_secs(5), hello_rx)
                    .await
                    .unwrap()
                    .unwrap();

                // Network change during Pending handshake notifies the primary endpoint.
                let (notification, endpoints) = network_change_notification(&owner, 1).unwrap();
                assert_eq!(endpoints.len(), 1);
                assert_eq!(endpoints[0].id(), identity);
                notification.network_change(endpoints).await;
                assert_eq!(tracker.1.lock().unwrap().notified, vec![identity]);

                // Transition Pending -> Connected preserving the exact same tracker and identity.
                send_ok.send(()).unwrap();
                let (session, lease) =
                    match tokio::time::timeout(Duration::from_secs(5), supervisor)
                        .await
                        .unwrap()
                        .unwrap()
                    {
                        NativeResult::Connected(session, lease) => (session, lease),
                        _ => panic!("expected connected session"),
                    };
                assert!(owner
                    .replace(1, Resource::Connected(session, lease, tracker.clone()))
                    .is_ok());

                // Register a migrating endpoint sharing the same device identity.
                let migrating = iroh::Endpoint::builder(iroh::endpoint::presets::Minimal)
                    .secret_key(secret)
                    .alpns(vec![dsh_mobile_iroh_core::ALPN.to_vec()])
                    .bind_addr("127.0.0.1:0")
                    .unwrap()
                    .bind()
                    .await
                    .unwrap();
                let since_migrate = tracker.change_generation();
                tracker.register_since(&migrating, since_migrate);

                let (notification, endpoints) = network_change_notification(&owner, 1).unwrap();
                assert_eq!(endpoints.len(), 2);
                assert!(endpoints.iter().all(|ep| ep.id() == identity));
                notification.network_change(endpoints).await;
                assert_eq!(
                    tracker.1.lock().unwrap().notified,
                    vec![identity, identity, identity]
                );

                // Closing the migrated/draining endpoint prunes it without dropping the live one.
                migrating.close().await;
                let (notification, endpoints) = network_change_notification(&owner, 1).unwrap();
                assert_eq!(endpoints.len(), 1);
                assert_eq!(endpoints[0].id(), identity);
                notification.network_change(endpoints).await;
                assert_eq!(tracker.1.lock().unwrap().notified.len(), 4);

                // Closing request 1 retires its tracker and closes the session cleanly.
                if let Some(Resource::Connected(session, lease, _)) = cancel_resource(&mut owner, 1)
                {
                    session.close().await;
                    drop(lease);
                } else {
                    panic!("expected connected owner");
                }
                tokio::time::timeout(Duration::from_secs(5), serving)
                    .await
                    .unwrap()
                    .unwrap();
                assert!(lifetime.try_lock().is_ok());
                assert!(network_change_notification(&owner, 1).is_none());
            });
    }

    #[test]
    fn pending_network_change_preserves_strict_relay_policy_and_identity() {
        Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(async {
                let secret = iroh::SecretKey::generate();
                let identity = secret.public();
                let urls = vec!["https://relay.example.invalid/".to_string()];
                let endpoint = dsh_mobile_iroh_core::relay_builder(&urls, RelayPolicy::CustomOnly)
                    .unwrap()
                    .clear_relay_transports()
                    .clear_ip_transports()
                    .portmapper_config(iroh::endpoint::PortmapperConfig::Disabled)
                    .bind_addr("127.0.0.1:0".parse::<std::net::SocketAddr>().unwrap())
                    .unwrap()
                    .secret_key(secret)
                    .alpns(vec![dsh_mobile_iroh_core::policy_alpn(
                        RelayPolicy::CustomOnly,
                    )
                    .to_vec()])
                    .bind()
                    .await
                    .unwrap();

                let tracker = EndpointCleanup::default();
                tracker.register(&endpoint);
                let (cancel, _cancelled) = oneshot::channel();
                let mut owner = SessionOwner::default();
                assert!(owner
                    .begin(1, Resource::Pending(cancel, tracker.clone()))
                    .is_ok());

                let (notification, endpoints) = network_change_notification(&owner, 1).unwrap();
                assert_eq!(endpoints.len(), 1);
                assert_eq!(endpoints[0].id(), identity);
                notification.network_change(endpoints).await;
                assert_eq!(tracker.1.lock().unwrap().notified, vec![identity]);

                // Network change must neither alter identity nor relax strict policy invariants.
                assert_eq!(endpoint.id(), identity);
                assert!(endpoint.address_lookup().unwrap().is_empty());
                let peer = iroh::SecretKey::generate().public();
                for (remote, alpn) in [
                    (
                        iroh::EndpointAddr::new(peer),
                        dsh_mobile_iroh_core::policy_alpn(RelayPolicy::CustomOnly),
                    ),
                    (
                        iroh::EndpointAddr::new(peer)
                            .with_relay_url("https://outside.example/".parse().unwrap()),
                        dsh_mobile_iroh_core::policy_alpn(RelayPolicy::CustomOnly),
                    ),
                    (
                        iroh::EndpointAddr::new(peer)
                            .with_ip_addr("127.0.0.1:1234".parse().unwrap()),
                        dsh_mobile_iroh_core::ALPN_V1,
                    ),
                ] {
                    assert!(matches!(
                        endpoint
                            .connect_with_opts(remote, alpn, iroh::endpoint::ConnectOptions::new(),)
                            .await,
                        Err(iroh::endpoint::ConnectWithOptsError::LocallyRejected { .. })
                    ));
                }

                let _ = cancel_resource(&mut owner, 1);
                endpoint.close().await;
            });
    }

    #[test]
    fn pending_supervisor_network_change_keeps_identity_and_cancellation_cleanup() {
        Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .unwrap()
            .block_on(async {
                let host = loopback_endpoint().await;
                let address = host.addr();
                let client = loopback_endpoint().await;
                let identity = client.id();
                let (ready, readiness) = oneshot::channel();
                let serving = tokio::spawn(async move {
                    let connection = host.accept().await.unwrap().await.unwrap();
                    let (_send, mut recv) = connection.accept_bi().await.unwrap();
                    dsh_mobile_iroh_core::read_line_bounded(
                        &mut recv,
                        dsh_mobile_iroh_core::MAX_LINE,
                    )
                    .await
                    .unwrap();
                    ready.send(()).unwrap();
                    tokio::time::timeout(Duration::from_secs(5), connection.closed())
                        .await
                        .unwrap();
                    host.close().await;
                });
                let tracker = EndpointCleanup::default();
                let lifetime = Arc::new(AsyncMutex::new(()));
                let (start, started) = oneshot::channel();
                let (cancel, cancelled) = oneshot::channel();
                let mut owner = SessionOwner::default();
                assert!(owner
                    .begin(1, Resource::Pending(cancel, tracker.clone()))
                    .is_ok());
                let supervisor = tokio::spawn(supervise_connection(
                    lifetime.clone(),
                    started,
                    cancelled,
                    tracker.clone(),
                    move |tracker| async move {
                        super::super::connect_endpoint_tracked(
                            client,
                            address,
                            None,
                            "phone",
                            TransportOptions::default(),
                            Some(tracker),
                        )
                        .await
                    },
                ));
                start.send(()).unwrap();
                tokio::time::timeout(Duration::from_secs(5), readiness)
                    .await
                    .unwrap()
                    .unwrap();
                let (notification, endpoints) = network_change_notification(&owner, 1).unwrap();
                assert_eq!(endpoints.len(), 1);
                assert_eq!(endpoints[0].id(), identity);
                notification.network_change(endpoints).await;
                assert_eq!(tracker.1.lock().unwrap().notified, vec![identity]);
                if let Some(Resource::Pending(cancel, tracker)) = owner.cancel(1) {
                    tracker.retire();
                    cancel.send(()).unwrap();
                }
                assert!(matches!(
                    tokio::time::timeout(Duration::from_secs(5), supervisor)
                        .await
                        .unwrap()
                        .unwrap(),
                    NativeResult::Cancelled
                ));
                tokio::time::timeout(Duration::from_secs(5), serving)
                    .await
                    .unwrap()
                    .unwrap();
                assert!(lifetime.try_lock().is_ok());
                assert!(network_change_notification(&owner, 1).is_none());
            });
    }

    #[test]
    fn cancelled_setup_keeps_its_lease_until_drop_cleanup_has_exited() {
        struct DeferredCleanup {
            tracker: EndpointCleanup,
            release: Option<oneshot::Receiver<()>>,
            entered: Option<oneshot::Sender<()>>,
        }
        impl Drop for DeferredCleanup {
            fn drop(&mut self) {
                let release = self.release.take().unwrap();
                let entered = self.entered.take().unwrap();
                let task = tokio::spawn(async move {
                    let _ = entered.send(());
                    let _ = release.await;
                });
                self.tracker.0.lock().unwrap().push(task);
            }
        }
        Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .unwrap()
            .block_on(async {
                let lifetime = Arc::new(AsyncMutex::new(()));
                let (start, started) = oneshot::channel();
                let (cancel, cancelled) = oneshot::channel();
                let (connecting, connected) = oneshot::channel();
                let (cleanup_started, cleanup_seen) = oneshot::channel();
                let (release, released) = oneshot::channel();
                let supervisor = tokio::spawn(supervise_connection(
                    lifetime.clone(),
                    started,
                    cancelled,
                    EndpointCleanup::default(),
                    move |tracker| async move {
                        let _cleanup = DeferredCleanup {
                            tracker,
                            release: Some(released),
                            entered: Some(cleanup_started),
                        };
                        let _ = connecting.send(());
                        std::future::pending::<anyhow::Result<AndroidTransportSession>>().await
                    },
                ));
                start.send(()).unwrap();
                tokio::time::timeout(Duration::from_secs(5), connected)
                    .await
                    .unwrap()
                    .unwrap();
                cancel.send(()).unwrap();
                tokio::time::timeout(Duration::from_secs(5), cleanup_seen)
                    .await
                    .unwrap()
                    .unwrap();
                assert!(lifetime.try_lock().is_err());
                assert!(!supervisor.is_finished());
                release.send(()).unwrap();
                assert!(matches!(
                    tokio::time::timeout(Duration::from_secs(5), supervisor)
                        .await
                        .unwrap()
                        .unwrap(),
                    NativeResult::Cancelled
                ));
                assert!(lifetime.try_lock().is_ok());
            });
    }

    #[test]
    fn connect_failures_are_classified_by_their_actual_cause() {
        let relay_failure = anyhow::anyhow!("Unable to connect to remote");
        assert_eq!(
            classify_connect_failure(&relay_failure, true),
            "relay_unreachable"
        );
        assert_eq!(
            classify_connect_failure(&relay_failure, false),
            "connection_failed"
        );
        let relay_timeout = anyhow::anyhow!("Unable to connect to remote: timed out");
        assert_eq!(
            classify_connect_failure(&relay_timeout, true),
            "relay_unreachable"
        );
        assert_eq!(
            classify_connect_failure(&relay_timeout, false),
            "connection_failed"
        );
        let no_address = anyhow::anyhow!("No addressing information available");
        assert_eq!(
            classify_connect_failure(&no_address, true),
            "relay_unreachable"
        );
        assert_eq!(classify_connect_failure(&no_address, false), "no_address");
        let no_address_timeout = anyhow::anyhow!("No addressing information available: timed out");
        assert_eq!(
            classify_connect_failure(&no_address_timeout, true),
            "relay_unreachable"
        );
        assert_eq!(
            classify_connect_failure(&no_address_timeout, false),
            "no_address"
        );
        let generic_connect = anyhow::anyhow!("failed to connect to the paired host");
        assert_eq!(
            classify_connect_failure(&generic_connect, true),
            "connection_failed"
        );
        assert_eq!(
            classify_connect_failure(&generic_connect, false),
            "connection_failed"
        );
        let wrapped_generic =
            anyhow::anyhow!("connection refused").context("failed to connect to the paired host");
        assert_eq!(
            classify_connect_failure(&wrapped_generic, true),
            "connection_failed"
        );
        assert_eq!(
            classify_connect_failure(&wrapped_generic, false),
            "connection_failed"
        );
        for inner in [
            "relay handshake failed",
            "DNS error while connecting",
            "dns resolution error",
            "failed to lookup address information",
            "No such host is known",
            "failed to resolve host",
        ] {
            let wrapped = anyhow::anyhow!(inner).context("failed to connect to the paired host");
            assert_eq!(
                classify_connect_failure(&wrapped, true),
                "relay_unreachable",
                "inner: {inner}"
            );
            assert_eq!(
                classify_connect_failure(&wrapped, false),
                "connection_failed",
                "inner: {inner}"
            );
        }
        let wrapped_timeout =
            anyhow::anyhow!("timed out").context("failed to connect to the paired host");
        assert_eq!(classify_connect_failure(&wrapped_timeout, true), "timeout");
        assert_eq!(classify_connect_failure(&wrapped_timeout, false), "timeout");
        let wrapped_relay_timeout = anyhow::anyhow!("relay connection timed out")
            .context("failed to connect to the paired host");
        assert_eq!(
            classify_connect_failure(&wrapped_relay_timeout, true),
            "timeout"
        );
        assert_eq!(
            classify_connect_failure(&anyhow::anyhow!("pairing failed: expired"), true),
            "pairing_failed"
        );
        assert_eq!(
            classify_connect_failure(
                &anyhow::anyhow!("the fixed Android loopback proxy port is unavailable"),
                true
            ),
            "port_unavailable"
        );
        assert_eq!(
            classify_connect_failure(&anyhow::anyhow!("Android iroh connection timed out"), true),
            "timeout"
        );
        assert_eq!(
            classify_connect_failure(&anyhow::anyhow!("relay URL must use https"), true),
            "invalid_relay"
        );
        assert_eq!(
            classify_connect_failure(&anyhow::anyhow!("something else happened"), true),
            "connection_failed"
        );
    }
}

#[cfg(test)]
mod relay_policy_tests {
    use super::*;
    #[test]
    fn strict_jni_marker_is_first_unique_and_cannot_be_silently_ignored() {
        let url = "https://relay.example.com/".to_string();
        assert_eq!(
            parse_relay_options(&[url.clone()]).unwrap().0,
            RelayPolicy::Mixed
        );
        assert_eq!(
            parse_relay_options(&["policy:relay-only".into(), url.clone()])
                .unwrap()
                .0,
            RelayPolicy::RelayOnly
        );
        for lines in [
            vec!["policy:mixed".into(), url.clone()],
            vec!["policy:relay-only".into()],
            vec![url.clone(), "policy:relay-only".into()],
            vec!["policy:unknown".into(), url],
        ] {
            assert!(parse_relay_options(&lines).is_err());
        }
    }
}
