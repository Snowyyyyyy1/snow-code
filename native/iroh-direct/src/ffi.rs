//! The C ABI the mobile apps link: iOS as a static library, Android as a shared one through the
//! JNI exports below. A forwarder is addressed by id and its state is polled, so no callback and
//! no Rust object crosses the boundary. Strings in and out are UTF-8 JSON; free returned ones with
//! `t3_iroh_string_free`.
//!
//! The mobile build uses the `mobile` profile, which unwinds: every entry point catches a panic
//! and answers as if the forwarder had stopped, so a bug here ends a direct route, not the app.

use std::{
    collections::HashMap,
    ffi::{CStr, CString, c_char},
    net::SocketAddr,
    panic::{AssertUnwindSafe, catch_unwind},
    sync::{
        Arc, Mutex, MutexGuard, OnceLock, PoisonError,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};

use serde::{Deserialize, Serialize};
use tokio::sync::mpsc;

use crate::{Client, ClientOptions, Event, NetworkOptions, RelaySpec, Result, start_client};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StartConfig {
    node_id: String,
    relays: Vec<RelaySpec>,
    #[serde(default)]
    proxy_url: Option<String>,
    #[serde(default)]
    idle_stop_seconds: Option<u64>,
}

#[derive(Debug, Default, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct State {
    connected: bool,
    direct: bool,
    rtt_ms: u64,
    stopped: bool,
}

struct Forwarder {
    client: Client,
    state: Arc<Mutex<State>>,
}

/// The state a panic left behind is still a whole `State`, so a poisoned lock is read through.
fn lock_state(state: &Mutex<State>) -> MutexGuard<'_, State> {
    state.lock().unwrap_or_else(PoisonError::into_inner)
}

fn runtime() -> &'static tokio::runtime::Runtime {
    static RUNTIME: OnceLock<tokio::runtime::Runtime> = OnceLock::new();
    RUNTIME.get_or_init(|| {
        tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .thread_name("t3-iroh")
            .enable_all()
            .build()
            .expect("t3-iroh runtime")
    })
}

/// The forwarders by id. A panic that held the lock leaves the map itself consistent.
fn forwarders() -> MutexGuard<'static, HashMap<u64, Forwarder>> {
    static FORWARDERS: OnceLock<Mutex<HashMap<u64, Forwarder>>> = OnceLock::new();
    FORWARDERS
        .get_or_init(Default::default)
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
}

/// Runs an entry point, answering `fallback` if it panics instead of unwinding into the caller.
fn guarded<T>(fallback: impl FnOnce() -> T, run: impl FnOnce() -> T) -> T {
    catch_unwind(AssertUnwindSafe(run)).unwrap_or_else(|_| fallback())
}

fn panicked() -> String {
    serde_json::json!({ "error": "t3-iroh panicked" }).to_string()
}

fn stopped() -> String {
    serde_json::to_string(&State {
        stopped: true,
        ..State::default()
    })
    .expect("state serializes")
}

fn start(config: &str) -> Result<serde_json::Value> {
    let config: StartConfig = serde_json::from_str(config)?;
    let (events, mut received) = mpsc::unbounded_channel();
    let client = runtime().block_on(start_client(
        ClientOptions {
            node_id: config.node_id.parse()?,
            direct_addrs: Vec::new(),
            network: NetworkOptions {
                relays: config.relays,
                proxy_url: config.proxy_url,
            },
            listen: SocketAddr::from(([127, 0, 0, 1], 0)),
            idle_stop: config.idle_stop_seconds.map(Duration::from_secs),
        },
        events,
    ))?;
    let state = Arc::new(Mutex::new(State::default()));
    {
        let state = state.clone();
        runtime().spawn(async move {
            while let Some(event) = received.recv().await {
                let mut state = lock_state(&state);
                match event {
                    Event::Path { direct, rtt_ms } => {
                        state.connected = true;
                        state.direct = direct;
                        state.rtt_ms = rtt_ms;
                    }
                    Event::Disconnected { .. } => state.connected = false,
                    Event::Stopped { .. } => state.stopped = true,
                    _ => {}
                }
            }
        });
    }
    static NEXT_ID: AtomicU64 = AtomicU64::new(1);
    let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
    let port = client.port;
    forwarders().insert(id, Forwarder { client, state });
    Ok(serde_json::json!({ "id": id, "port": port }))
}

fn warm(id: u64) {
    let _runtime = runtime().enter();
    if let Some(forwarder) = forwarders().get(&id) {
        forwarder.client.warm();
    }
}

/// A stopped forwarder is forgotten once its state was read.
fn state(id: u64) -> State {
    let mut forwarders = forwarders();
    let Some(forwarder) = forwarders.get(&id) else {
        return State {
            stopped: true,
            ..State::default()
        };
    };
    let state = lock_state(&forwarder.state).clone();
    if state.stopped {
        forwarders.remove(&id);
    }
    state
}

fn stop(id: u64) {
    let _runtime = runtime().enter();
    if let Some(forwarder) = forwarders().remove(&id) {
        forwarder.client.stop();
    }
}

fn start_json(config: &str) -> String {
    guarded(panicked, || match start(config) {
        Ok(started) => started.to_string(),
        Err(error) => serde_json::json!({ "error": error.to_string() }).to_string(),
    })
}

fn state_json(id: u64) -> String {
    guarded(
        || {
            // A forwarder whose state cannot be read is dropped, so the app starts a new one.
            forwarders().remove(&id);
            stopped()
        },
        || serde_json::to_string(&state(id)).expect("state serializes"),
    )
}

fn start_c(config: *const c_char) -> String {
    if config.is_null() {
        return serde_json::json!({ "error": "no config" }).to_string();
    }
    guarded(panicked, || {
        let config = unsafe { CStr::from_ptr(config) }.to_string_lossy();
        start_json(&config)
    })
}

fn warm_guarded(id: u64) {
    guarded(|| (), || warm(id));
}

fn stop_guarded(id: u64) {
    guarded(|| (), || stop(id));
}

fn into_c_string(value: String) -> *mut c_char {
    CString::new(value).map_or(std::ptr::null_mut(), CString::into_raw)
}

/// Starts a forwarder. Returns `{"id","port"}` or `{"error"}`.
///
/// # Safety
/// `config` must be a valid NUL-terminated UTF-8 string.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn t3_iroh_start(config: *const c_char) -> *mut c_char {
    into_c_string(start_c(config))
}

/// Dials the host in the background unless the QUIC connection is up.
#[unsafe(no_mangle)]
pub extern "C" fn t3_iroh_warm(id: u64) {
    warm_guarded(id);
}

/// Returns `{"connected","direct","rttMs","stopped"}`.
#[unsafe(no_mangle)]
pub extern "C" fn t3_iroh_state(id: u64) -> *mut c_char {
    into_c_string(state_json(id))
}

#[unsafe(no_mangle)]
pub extern "C" fn t3_iroh_stop(id: u64) {
    stop_guarded(id);
}

/// # Safety
/// `value` must come from this library and be freed once.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn t3_iroh_string_free(value: *mut c_char) {
    if !value.is_null() {
        guarded(|| (), || drop(unsafe { CString::from_raw(value) }));
    }
}

#[cfg(target_os = "android")]
mod android {
    use jni::{
        JNIEnv,
        objects::{JClass, JObject, JString},
        sys::{jlong, jstring},
    };

    /// iroh reads Android's DNS servers through JNI and has no other source of them, so the first
    /// start installs the app's context.
    fn install_context(env: &mut JNIEnv, context: &JObject) {
        static INSTALLED: std::sync::Once = std::sync::Once::new();
        INSTALLED.call_once(|| {
            let (Ok(vm), Ok(context)) = (env.get_java_vm(), env.new_global_ref(context)) else {
                return;
            };
            unsafe {
                iroh::dns::install_android_jni_context(
                    vm.get_java_vm_pointer().cast(),
                    context.as_obj().as_raw().cast(),
                );
            }
            // The global reference must stay valid for the life of the process. The VM handle is
            // only a pointer, so it needs no such care.
            let _leaked = std::mem::ManuallyDrop::new(context);
        });
    }

    fn java_string(env: &mut JNIEnv, value: String) -> jstring {
        env.new_string(value)
            .map_or(std::ptr::null_mut(), |value| value.into_raw())
    }

    #[unsafe(no_mangle)]
    pub extern "system" fn Java_expo_modules_t3iroh_T3IrohNative_start(
        mut env: JNIEnv,
        _class: JClass,
        context: JObject,
        config: JString,
    ) -> jstring {
        let started = super::guarded(super::panicked, || {
            install_context(&mut env, &context);
            match env.get_string(&config) {
                Ok(config) => super::start_json(&String::from(config)),
                Err(error) => serde_json::json!({ "error": error.to_string() }).to_string(),
            }
        });
        java_string(&mut env, started)
    }

    #[unsafe(no_mangle)]
    pub extern "system" fn Java_expo_modules_t3iroh_T3IrohNative_warm(
        _env: JNIEnv,
        _class: JClass,
        id: jlong,
    ) {
        super::warm_guarded(id as u64);
    }

    #[unsafe(no_mangle)]
    pub extern "system" fn Java_expo_modules_t3iroh_T3IrohNative_state(
        mut env: JNIEnv,
        _class: JClass,
        id: jlong,
    ) -> jstring {
        let state = super::state_json(id as u64);
        java_string(&mut env, state)
    }

    #[unsafe(no_mangle)]
    pub extern "system" fn Java_expo_modules_t3iroh_T3IrohNative_stop(
        _env: JNIEnv,
        _class: JClass,
        id: jlong,
    ) {
        super::stop_guarded(id as u64);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_null_config_is_an_error_not_a_crash() {
        let answer = unsafe { t3_iroh_start(std::ptr::null()) };
        let text = unsafe { CStr::from_ptr(answer) }
            .to_str()
            .unwrap()
            .to_owned();
        unsafe { t3_iroh_string_free(answer) };
        assert!(text.contains("no config"), "{text}");
    }

    #[test]
    fn a_poisoned_state_lock_is_read_through() {
        let state = Arc::new(Mutex::new(State::default()));
        let poisoner = state.clone();
        let _ = std::thread::spawn(move || {
            let _guard = poisoner.lock().unwrap();
            panic!("poison");
        })
        .join();
        assert!(!lock_state(&state).stopped);
    }

    #[test]
    fn a_poisoned_forwarder_table_is_read_through() {
        let _ = std::thread::spawn(|| {
            let _table = forwarders();
            panic!("poison");
        })
        .join();
        assert!(state(u64::MAX).stopped);
        stop(u64::MAX);
    }

    #[test]
    fn a_panicking_entry_point_answers_its_fallback() {
        assert_eq!(
            guarded(panicked, || -> String { panic!("bug") }),
            panicked()
        );
        let state: serde_json::Value =
            serde_json::from_str(&guarded(stopped, || panic!("bug"))).unwrap();
        assert_eq!(state["stopped"], true);
    }

    #[test]
    fn the_mobile_profile_unwinds_so_entry_points_can_catch_panics() {
        let manifest = include_str!("../Cargo.toml");
        let (_, mobile) = manifest
            .split_once("[profile.mobile]\n")
            .expect("a mobile profile");
        let section = mobile.split("\n[").next().unwrap_or_default();
        assert!(
            section
                .lines()
                .any(|line| line.trim() == r#"panic = "unwind""#)
        );
    }
}
