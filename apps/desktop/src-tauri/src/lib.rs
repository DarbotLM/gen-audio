use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use gen_audio_mcp::http;

pub mod sidecar_log;
use serde::Serialize;
#[cfg(debug_assertions)]
use serde_json::Value;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{Manager, WindowEvent};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

/// Hide console for console-subsystem children (MCP sidecar is CUI).
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Clone, Serialize)]
struct McpRuntime {
    addr: String,
    token: Option<String>,
    handshake_ok: bool,
    detail: String,
    mode: String,
}

struct SidecarChild(Mutex<Option<Child>>);

#[tauri::command]
async fn connector_statuses(
    state: tauri::State<'_, Mutex<McpRuntime>>,
    tools: Option<bool>,
    acp: Option<String>,
) -> Result<serde_json::Value, String> {
    use serde_json::json;
    if tools == Some(true) {
        if acp.is_some() {
            return Err("List tools and run an ACP prompt in separate requests".into());
        }
        return Ok(json!(gen_audio_mcp::tool_defs()));
    }
    let Some(text) = acp else {
        return Ok(json!(gen_audio_connectors::health_all()));
    };
    let target = {
        let runtime = state.lock().map_err(|_| "MCP runtime unavailable")?;
        if !runtime.handshake_ok {
            return Err(format!("Desktop MCP unavailable. {}", runtime.detail));
        }
        runtime.addr.clone()
    };
    tauri::async_runtime::spawn_blocking(move || {
        let mut agent = gen_audio_acp::Agent::new();
        agent.desktop_target = Some(target);
        gen_audio_acp::handle(&agent, json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1}}))?;
        let cwd = std::env::current_dir().map_err(|e| e.to_string())?;
        let session = gen_audio_acp::handle(&agent, json!({"jsonrpc":"2.0","id":2,"method":"session/new","params":{"cwd":cwd,"mcpServers":[]}}))?.response.ok_or("No ACP session")?;
        let turn = gen_audio_acp::handle(&agent, json!({"jsonrpc":"2.0","id":3,"method":"session/prompt","params":{"sessionId":session["result"]["sessionId"],"prompt":[{"type":"text","text":text}]}}))?;
        Ok(json!({"response":turn.response,"events":turn.notifications}))
    }).await.map_err(|e| e.to_string())?
}

/// Dev/test-only commands (E1 addendum): they serve the labeled fixture deck
/// and run Python improve on the fixture tone. Compiled, and so registered,
/// only under debug_assertions; the release exe that `tauri build` makes has
/// neither (see `invoke_handler`).
pub const DEV_ONLY_COMMANDS: [&str; 2] = ["viewport_example", "run_fixture_improve"];

#[cfg(debug_assertions)]
#[tauri::command]
fn viewport_example() -> Value {
    serde_json::from_str(include_str!(
        "../../../../schemas/examples/viewport.example.json"
    ))
    .expect("example viewport is valid json")
}

#[cfg(debug_assertions)]
#[tauri::command]
fn run_fixture_improve() -> Result<Value, String> {
    use gen_audio_core::bridge::{self, PythonTool};
    use gen_audio_core::fixture::write_fixture_tone;
    use serde_json::json;
    let server = gen_audio_mcp::Server::boot();
    write_fixture_tone(&server.scratch)?;
    let repo = server.repo.ok_or("repository root not found")?;
    let plan = bridge::plan(
        PythonTool::Improve,
        &repo,
        &server.scratch,
        &json!({"input": "fixture-tone.wav", "output": "fixture-24k.wav"}),
    )?;
    let ran = bridge::run_plan(&plan)?;
    Ok(json!({
        "ok": ran.get("ok").cloned().unwrap_or(Value::Bool(false)),
        "code": ran.get("code").cloned().unwrap_or(Value::Null),
        "synthesizedSpeech": false,
        "fixture": true
    }))
}

#[tauri::command]
fn mcp_status(state: tauri::State<'_, Mutex<McpRuntime>>) -> Result<McpRuntime, String> {
    state
        .lock()
        .map(|guard| guard.clone())
        .map_err(|_| "mcp status lock".into())
}

fn preferred_addr() -> String {
    preferred_addr_from(std::env::var("GEN_AUDIO_MCP_ADDR").ok().as_deref())
}

fn preferred_addr_from(configured: Option<&str>) -> String {
    const DEFAULT: &str = "127.0.0.1:8765";
    let Some(raw) = configured.map(str::trim).filter(|value| !value.is_empty()) else {
        return DEFAULT.into();
    };
    let Ok(socket) = raw.parse::<std::net::SocketAddr>() else {
        return DEFAULT.into();
    };
    if socket.ip() != std::net::Ipv4Addr::LOCALHOST || !(8765..=8770).contains(&socket.port()) {
        return DEFAULT.into();
    }
    socket.to_string()
}

fn sidecar_binary() -> Option<PathBuf> {
    #[cfg(test)]
    if let Some(path) = std::env::var_os("GEN_AUDIO_DESKTOP_TEST_SIDECAR") {
        return Some(PathBuf::from(path));
    }
    let exe = std::env::current_exe().ok()?;
    let dir = exe.parent()?;
    ["gen-audio-mcp.exe", "gen-audio-mcp"]
        .into_iter()
        .map(|name| dir.join(name))
        .find(|path| path.is_file())
}

fn runtime(
    addr: String,
    token: Option<String>,
    handshake_ok: bool,
    detail: impl Into<String>,
    mode: &str,
) -> McpRuntime {
    McpRuntime {
        addr,
        token,
        handshake_ok,
        detail: detail.into(),
        mode: mode.into(),
    }
}

fn wait_for_handshake(addr: &str, token: &str, boot_nonce: &str, child: &mut Child) -> bool {
    let started = Instant::now();
    while started.elapsed() < Duration::from_secs(8) {
        if !matches!(child.try_wait(), Ok(None)) {
            return false;
        }
        if http::initialize_owned_handshake(addr, token, boot_nonce).is_ok() {
            return matches!(child.try_wait(), Ok(None));
        }
        std::thread::sleep(Duration::from_millis(150));
    }
    false
}

fn hide_console(cmd: &mut Command) {
    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let _ = cmd;
}

/// Hidden helper process with every stdio stream closed (reg add).
#[cfg(windows)]
fn spawn_hidden(mut cmd: Command) -> std::io::Result<Child> {
    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    hide_console(&mut cmd);
    cmd.spawn()
}

/// The MCP sidecar, hidden, with its stderr (one line per rejected request,
/// startup errors) drained into the rotating gen-audio-mcp.log in the app log
/// dir instead of thrown away (see sidecar_log).
fn spawn_sidecar(mut cmd: Command, log_dir: Option<PathBuf>) -> std::io::Result<Child> {
    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    hide_console(&mut cmd);
    let mut child = cmd.spawn()?;
    if let Some(stderr) = child.stderr.take() {
        sidecar_log::spawn_pump(stderr, log_dir);
    }
    Ok(child)
}

fn boot_mcp(log_dir: Option<PathBuf>) -> (McpRuntime, Option<Child>) {
    gen_audio_core::paths::reap_stale_mcp_addr();
    let addr = preferred_addr();
    if let Err(err) = http::ensure_bind_allowed(&addr) {
        return (runtime(addr, None, false, err.to_string(), "failed"), None);
    }
    let token = match http::generate_token() {
        Ok(token) => token,
        Err(err) => return (runtime(addr, None, false, err.to_string(), "failed"), None),
    };
    let boot_nonce = match http::generate_token() {
        Ok(nonce) => nonce,
        Err(err) => return (runtime(addr, None, false, err.to_string(), "failed"), None),
    };

    // Reserve only our chosen port. The reservation is released immediately
    // before spawn; the boot nonce still proves that a racing listener cannot
    // masquerade as the child.
    if let (Some(bin), Some((reservation, sidecar_addr))) =
        (sidecar_binary(), reserve_sidecar_addr(&addr))
    {
        drop(reservation);
        let mut cmd = Command::new(&bin);
        cmd.args(["--http", &sidecar_addr])
            .env("GEN_AUDIO_MCP_TOKEN", &token)
            .env("GEN_AUDIO_MCP_BOOT_NONCE", &boot_nonce);
        match spawn_sidecar(cmd, log_dir) {
            Ok(mut child) => {
                if wait_for_handshake(&sidecar_addr, &token, &boot_nonce, &mut child) {
                    let owner_pid = child.id();
                    match gen_audio_core::paths::publish_mcp_connection_for_owner(
                        &sidecar_addr,
                        &token,
                        owner_pid,
                    ) {
                        Ok(()) => {
                            return (
                                runtime(
                                    sidecar_addr,
                                    Some(token),
                                    true,
                                    "authenticated initialize ok (owned sidecar)",
                                    "sidecar",
                                ),
                                Some(child),
                            );
                        }
                        Err(err) => {
                            eprintln!("gen-audio: MCP descriptor publish failed: {err}");
                        }
                    }
                }
                let owner_pid = child.id();
                if let Err(cleanup) = stop_sidecar(&mut child) {
                    eprintln!("gen-audio: failed sidecar cleanup: {cleanup}");
                }
                let _ = gen_audio_core::paths::delete_mcp_addr_for_owner(owner_pid);
            }
            Err(err) => {
                // The in-process listener still starts below. The sidecar
                // error has to be visible or a missing binary looks like a
                // successful boot.
                eprintln!("gen-audio: MCP sidecar failed to start: {err}");
            }
        }
    }

    // A racing foreign listener may have seen the failed child's bearer
    // token. The owned in-process fallback always receives fresh credentials.
    let token = match http::generate_token() {
        Ok(token) => token,
        Err(err) => return (runtime(addr, None, false, err.to_string(), "failed"), None),
    };
    let boot_nonce = match http::generate_token() {
        Ok(nonce) => nonce,
        Err(err) => return (runtime(addr, None, false, err.to_string(), "failed"), None),
    };
    match bind_loopback_range(&addr, &token, &boot_nonce) {
        Ok(bound) => {
            let text = bound.to_string();
            match http::initialize_owned_handshake(&text, &token, &boot_nonce) {
                Ok(_) => {}
                Err(err) => {
                    return (runtime(text, None, false, err, "in-process"), None);
                }
            }
            if let Err(err) = gen_audio_core::paths::publish_mcp_connection(&text, &token) {
                return (
                    runtime(
                        text,
                        None,
                        false,
                        format!("MCP descriptor publish failed: {err}"),
                        "in-process",
                    ),
                    None,
                );
            }
            let detail = if text == addr {
                "initialize ok (in-process)".to_string()
            } else {
                format!("{addr} was busy; bound {text}. Clients must use this address.")
            };
            (
                runtime(
                    text,
                    Some(token),
                    true,
                    format!("authenticated {detail}"),
                    "in-process",
                ),
                None,
            )
        }
        Err(err) => (runtime(addr, None, false, err.to_string(), "failed"), None),
    }
}

#[cfg(windows)]
fn register_login_autostart() {
    if !autostart_enabled(std::env::var("GEN_AUDIO_AUTOSTART").ok().as_deref()) {
        return;
    }
    let Ok(exe) = std::env::current_exe() else {
        return;
    };
    let value = format!("\"{}\"", exe.display());
    let mut cmd = Command::new("reg");
    cmd.args([
        "add",
        r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run",
        "/v",
        "DarbotGenAudio",
        "/t",
        "REG_SZ",
        "/d",
        &value,
        "/f",
    ]);
    let _ = spawn_hidden(cmd).and_then(|mut child| child.wait());
}

#[cfg(not(windows))]
fn register_login_autostart() {}

#[cfg(any(windows, test))]
fn autostart_enabled(value: Option<&str>) -> bool {
    value == Some("1")
}

fn stop_sidecar(child: &mut Child) -> Result<(), String> {
    let kill = match child.try_wait().map_err(|err| err.to_string())? {
        Some(_) => Ok(()),
        None => child.kill().map_err(|err| err.to_string()),
    };
    let wait = child.wait().map_err(|err| err.to_string());
    kill.and(wait.map(|_| ()))
}

fn loopback_candidates(preferred: &str) -> Vec<String> {
    let mut candidates = Vec::new();
    if !preferred.is_empty() {
        candidates.push(preferred.to_string());
    }
    let start = preferred
        .parse::<std::net::SocketAddr>()
        .map(|socket| socket.port())
        .unwrap_or(8765);
    let end = 8770;
    for port in start..=end {
        let addr = format!("127.0.0.1:{port}");
        if !candidates.iter().any(|item| item == &addr) {
            candidates.push(addr);
        }
    }
    candidates
}

fn reserve_sidecar_addr(preferred: &str) -> Option<(std::net::TcpListener, String)> {
    for candidate in loopback_candidates(preferred) {
        if let Ok(listener) = std::net::TcpListener::bind(&candidate) {
            let addr = listener.local_addr().ok()?.to_string();
            return Some((listener, addr));
        }
    }
    None
}

fn bind_loopback_range(
    preferred: &str,
    token: &str,
    boot_nonce: &str,
) -> std::io::Result<std::net::SocketAddr> {
    let start = preferred
        .parse::<std::net::SocketAddr>()
        .map(|socket| socket.port())
        .unwrap_or(8765);
    let end = 8770;
    let mut last = std::io::Error::other(format!(
        "no configured loopback port in {start}-{end} was free"
    ));
    for addr in loopback_candidates(preferred) {
        match http::spawn_owned_loopback(&addr, token, boot_nonce) {
            Ok(bound) => return Ok(bound),
            Err(err) => last = err,
        }
    }
    Err(last)
}

fn request_quit(app: &tauri::AppHandle) {
    cleanup_runtime(app);
    app.exit(0);
}

fn cleanup_runtime(app: &tauri::AppHandle) {
    let mut owner_pid = std::process::id();
    if let Some(state) = app.try_state::<SidecarChild>() {
        if let Ok(mut guard) = state.0.lock() {
            if let Some(child) = guard.as_mut() {
                owner_pid = child.id();
                if let Err(err) = stop_sidecar(child) {
                    eprintln!("gen-audio: MCP sidecar cleanup warning: {err}");
                }
            }
        }
    }
    if let Err(err) = gen_audio_core::paths::delete_mcp_addr_for_owner(owner_pid) {
        eprintln!("gen-audio: MCP descriptor cleanup warning: {err}");
    }
}

fn focus_main_window(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = tauri::Emitter::emit(app, "player-window", false);
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

/// The IPC commands this build registers. Debug builds add DEV_ONLY_COMMANDS;
/// release builds cannot, because those functions are not compiled there.
#[cfg(debug_assertions)]
fn invoke_handler() -> impl Fn(tauri::ipc::Invoke) -> bool + Send + Sync + 'static {
    tauri::generate_handler![
        connector_statuses,
        viewport_example,
        run_fixture_improve,
        mcp_status
    ]
}

#[cfg(not(debug_assertions))]
fn invoke_handler() -> impl Fn(tauri::ipc::Invoke) -> bool + Send + Sync + 'static {
    tauri::generate_handler![connector_statuses, mcp_status]
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Placeholder until setup boots MCP (second instance exits in the plugin
    // before setup, so it never starts a second sidecar or tray).
    let pending = runtime(preferred_addr(), None, false, "starting", "starting");

    let mut cef = tauri_runtime_cef::Cef::default();
    // Normal launches keep remote debugging disabled; a review must opt in explicitly.
    if let Some(port) = std::env::args()
        .find_map(|arg| {
            arg.strip_prefix("--remote-debugging-port=")?
                .parse::<u16>()
                .ok()
        })
        .filter(|port| *port >= 1024)
    {
        cef = cef
            .global_preference("devtools.remote_debugging.allowed", true)
            .with_settings(move |settings| settings.remote_debugging_port = i32::from(port))
            .remote_debugging(tauri_runtime_cef::RemoteDebugging::Port {
                port,
                allowed_origins: Vec::new(),
            });
    }
    let mut builder = tauri::Builder::default().runtime(cef);

    #[cfg(desktop)]
    {
        // Must be first so a second launch focuses the existing window and exits
        // before other plugins / setup can open another tray.
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            // Second launch with --quit invokes the same path as tray Quit (sidecar stop + exit).
            if args.iter().any(|a| a == "--quit") {
                request_quit(app);
            } else {
                focus_main_window(app);
            }
        }));
    }

    let app = builder
        .manage(Mutex::new(pending))
        .manage(SidecarChild(Mutex::new(None)))
        .invoke_handler(invoke_handler())
        .setup(move |app| {
            let (mcp, child) = boot_mcp(app.path().app_log_dir().ok());
            if mcp.handshake_ok {
                register_login_autostart();
            }
            let tooltip = format!("Gen-Audio MCP {} ({})", mcp.addr, mcp.mode);
            if let Ok(mut guard) = app.state::<Mutex<McpRuntime>>().lock() {
                *guard = mcp;
            }
            if let Ok(mut guard) = app.state::<SidecarChild>().0.lock() {
                *guard = child;
            }

            let show = MenuItem::with_id(app, "show", "Show Gen-Audio", true, None::<&str>)?;
            let status = MenuItem::with_id(app, "mcp", tooltip.clone(), false, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show, &status, &quit])?;
            let icon = tray_rgba();
            let _ = TrayIconBuilder::with_id("gen-audio")
                .tooltip(tooltip)
                .icon(icon)
                .menu(&menu)
                .show_menu_on_left_click(true)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "show" => focus_main_window(app),
                    "quit" => request_quit(app),
                    _ => {}
                })
                .build(app);

            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                // Keep the audio element alive. The player chooses compact mode or tray.
                api.prevent_close();
                if let Err(error) = tauri::Emitter::emit(window.app_handle(), "player-window", true) {
                    eprintln!("Could not switch playback window mode: {error}");
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("error while running Gen-Audio");

    app.run(|app, event| {
        if let tauri::RunEvent::Exit = event {
            cleanup_runtime(app);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::preferred_addr_from;

    #[test]
    fn desktop_mcp_addr_stays_inside_the_csp_port_range() {
        assert_eq!(
            preferred_addr_from(Some("127.0.0.1:8769")),
            "127.0.0.1:8769"
        );
        for raw in [
            "127.0.0.1:8764",
            "127.0.0.1:8771",
            "127.0.0.1:9000",
            "[::1]:8765",
            "example.com:8765",
            "not-an-address",
        ] {
            assert_eq!(preferred_addr_from(Some(raw)), "127.0.0.1:8765");
        }
    }

}

fn tray_rgba() -> tauri::image::Image<'static> {
    let mut rgba = vec![0u8; 32 * 32 * 4];
    for pixel in rgba.chunks_mut(4) {
        pixel.copy_from_slice(&[24, 168, 154, 255]);
    }
    tauri::image::Image::new_owned(rgba, 32, 32)
}
