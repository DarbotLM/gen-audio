//! Optional loopback HTTP transport. One JSON-RPC request per POST. No session id.

use std::io::{self, Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::time::{Duration, Instant};

use serde_json::Value;

use crate::{handle, Server};

/// Browser origins allowed to call this loopback server (AP-devbox2-8). A
/// loopback server is not private: every page the user opens can reach it,
/// so a request that carries any other Origin is refused (403), and the
/// allowed origin is echoed back, never `*`. Requests with no Origin
/// (mcp-call.ps1, agent clients, curl) are not browser pages and pass.
/// Release: the Tauri webview origins (Windows http/https://tauri.localhost,
/// macOS/Linux tauri://localhost). Configured loopback Vite origins are accepted
/// when `GEN_AUDIO_PREVIEW_PORT` is a validated port, including in release.
#[cfg(not(debug_assertions))]
pub const ALLOWED_ORIGINS: &[&str] = &[
    "http://tauri.localhost",
    "https://tauri.localhost",
    "tauri://localhost",
];
#[cfg(debug_assertions)]
pub const ALLOWED_ORIGINS: &[&str] = &[
    "http://tauri.localhost",
    "https://tauri.localhost",
    "tauri://localhost",
    "http://localhost:1420",
    "http://127.0.0.1:1420",
];

#[derive(Clone, Default)]
struct HttpAuth {
    token: Option<String>,
    boot_nonce: Option<String>,
}

fn origin_allowed(origin: &str) -> bool {
    if ALLOWED_ORIGINS.contains(&origin) {
        return true;
    }
    configured_preview_origin_allowed(
        origin,
        std::env::var("GEN_AUDIO_PREVIEW_PORT").ok().as_deref(),
    )
}

fn configured_preview_origin_allowed(origin: &str, configured_port: Option<&str>) -> bool {
    let Some(port) = configured_port.and_then(|raw| raw.trim().parse::<u16>().ok()) else {
        return false;
    };
    port != 0
        && (origin == format!("http://localhost:{port}")
            || origin == format!("http://127.0.0.1:{port}"))
}

pub fn serve(addr: &str) -> std::io::Result<()> {
    let auth = auth_from_environment()?;
    gen_audio_core::paths::reap_stale_mcp_addr();
    let listener = bind_listener(addr)?;
    let bound = listener.local_addr()?;
    match auth.token.as_deref() {
        Some(token) => gen_audio_core::paths::publish_mcp_connection(&bound.to_string(), token),
        None => gen_audio_core::paths::publish_mcp_addr(&bound.to_string()),
    }
    .map_err(std::io::Error::other)?;
    accept_loop_authenticated(listener, auth);
    Ok(())
}

/// Bind an explicit, unauthenticated loopback listener for tests and legacy
/// one-process tooling. The desktop and the sidecar binary launched by it
/// always use [`spawn_owned_loopback`].
pub fn spawn_loopback(addr: &str) -> std::io::Result<SocketAddr> {
    spawn_with_auth(addr, HttpAuth::default())
}

/// Bind a loopback listener that requires the supplied bearer token.
pub fn spawn_authenticated_loopback(addr: &str, token: &str) -> std::io::Result<SocketAddr> {
    validate_token(token)?;
    spawn_with_auth(
        addr,
        HttpAuth {
            token: Some(token.to_string()),
            boot_nonce: None,
        },
    )
}

/// Bind a listener owned by the caller and prove that ownership during
/// initialize without putting the nonce in a request or URL.
pub fn spawn_owned_loopback(
    addr: &str,
    token: &str,
    boot_nonce: &str,
) -> std::io::Result<SocketAddr> {
    validate_token(token)?;
    validate_token(boot_nonce)?;
    spawn_with_auth(
        addr,
        HttpAuth {
            token: Some(token.to_string()),
            boot_nonce: Some(boot_nonce.to_string()),
        },
    )
}

fn spawn_with_auth(addr: &str, auth: HttpAuth) -> std::io::Result<SocketAddr> {
    let listener = bind_listener(addr)?;
    let bound = listener.local_addr()?;
    std::thread::Builder::new()
        .name("gen-audio-mcp".into())
        .spawn(move || accept_loop_authenticated(listener, auth))
        .map_err(std::io::Error::other)?;
    Ok(bound)
}

pub fn generate_token() -> io::Result<String> {
    let mut bytes = [0u8; 32];
    #[cfg(unix)]
    {
        use std::io::Read;
        let mut random = std::fs::File::open("/dev/urandom")?;
        random.read_exact(&mut bytes)?;
    }
    #[cfg(windows)]
    {
        #[link(name = "advapi32")]
        extern "system" {
            fn SystemFunction036(buffer: *mut u8, length: u32) -> i32;
        }
        if unsafe { SystemFunction036(bytes.as_mut_ptr(), bytes.len() as u32) } == 0 {
            return Err(io::Error::other("secure randomness unavailable"));
        }
    }
    #[cfg(all(not(unix), not(windows)))]
    {
        return Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "secure randomness unavailable",
        ));
    }
    Ok(bytes
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<String>())
}

fn validate_token(token: &str) -> io::Result<()> {
    if token.len() != 64 || !token.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "MCP credential must contain 64 hexadecimal digits",
        ));
    }
    Ok(())
}

fn auth_from_environment() -> io::Result<HttpAuth> {
    let token = match std::env::var("GEN_AUDIO_MCP_TOKEN") {
        Ok(value) if !value.is_empty() => {
            validate_token(&value)?;
            Some(value)
        }
        Ok(_) => {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "empty MCP token",
            ))
        }
        Err(std::env::VarError::NotPresent) => None,
        Err(err) => return Err(io::Error::new(io::ErrorKind::InvalidInput, err.to_string())),
    };
    let boot_nonce = match std::env::var("GEN_AUDIO_MCP_BOOT_NONCE") {
        Ok(value) => {
            validate_token(&value)?;
            Some(value)
        }
        Err(std::env::VarError::NotPresent) => None,
        Err(err) => return Err(io::Error::new(io::ErrorKind::InvalidInput, err.to_string())),
    };
    if boot_nonce.is_some() && token.is_none() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "MCP boot nonce requires a bearer token",
        ));
    }
    Ok(HttpAuth { token, boot_nonce })
}

pub fn initialize_handshake(addr: &str) -> Result<Value, String> {
    let token = client_token(addr)?;
    handshake(addr, token.as_deref(), None)
}

pub fn initialize_authenticated_handshake(addr: &str, token: &str) -> Result<Value, String> {
    validate_token(token).map_err(|err| err.to_string())?;
    handshake(addr, Some(token), None)
}

pub fn initialize_owned_handshake(
    addr: &str,
    token: &str,
    boot_nonce: &str,
) -> Result<Value, String> {
    validate_token(token).map_err(|err| err.to_string())?;
    validate_token(boot_nonce).map_err(|err| err.to_string())?;
    handshake(addr, Some(token), Some(boot_nonce))
}

fn handshake(addr: &str, token: Option<&str>, boot_nonce: Option<&str>) -> Result<Value, String> {
    ensure_bind_allowed(addr).map_err(|err| err.to_string())?;
    let payload = serde_json::json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": "2025-03-26",
            "capabilities": {},
            "clientInfo": {"name": "gen-audio-desktop", "version": env!("CARGO_PKG_VERSION")}
        }
    });
    let body = serde_json::to_vec(&payload).map_err(|err| err.to_string())?;
    let socket: SocketAddr = addr
        .parse()
        .map_err(|_| "invalid loopback MCP address".to_string())?;
    let mut stream = TcpStream::connect_timeout(&socket, Duration::from_millis(250))
        .map_err(|err| err.to_string())?;
    let deadline = Instant::now() + Duration::from_secs(5);
    let authorization = token
        .map(|value| format!("Authorization: Bearer {value}\r\n"))
        .unwrap_or_default();
    let header = format!(
        "POST /mcp HTTP/1.1\r\nHost: {addr}\r\n{authorization}Content-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    );
    stream
        .set_write_timeout(Some(deadline.saturating_duration_since(Instant::now())))
        .map_err(|err| err.to_string())?;
    stream
        .write_all(header.as_bytes())
        .map_err(|err| err.to_string())?;
    stream.write_all(&body).map_err(|err| err.to_string())?;
    let mut buf = Vec::new();
    let mut chunk = [0u8; 4096];
    loop {
        let remaining = deadline
            .saturating_duration_since(Instant::now())
            .max(Duration::from_millis(1));
        stream
            .set_read_timeout(Some(remaining))
            .map_err(|err| err.to_string())?;
        let read = stream.read(&mut chunk).map_err(|err| err.to_string())?;
        if read == 0 {
            break;
        }
        buf.extend_from_slice(&chunk[..read]);
        if buf.len() > 64 * 1024 {
            return Err("handshake response exceeds limit".into());
        }
    }
    let text = String::from_utf8_lossy(&buf);
    let Some((head, rest)) = text.split_once("\r\n\r\n") else {
        return Err("handshake response had no body".into());
    };
    if !head.starts_with("HTTP/1.1 200 ") {
        return Err("MCP handshake refused".into());
    }
    if let Some(expected) = boot_nonce {
        let actual = head
            .lines()
            .skip(1)
            .filter_map(|line| line.split_once(':'))
            .find(|(name, _)| name.trim().eq_ignore_ascii_case("x-gen-audio-boot-nonce"))
            .map(|(_, value)| value.trim());
        if actual != Some(expected) {
            return Err("listener did not prove owned MCP startup".into());
        }
    }
    let value: Value = serde_json::from_str(rest.trim()).map_err(|err| err.to_string())?;
    if value["result"]["protocolVersion"].as_str() != Some("2025-03-26") {
        return Err("handshake protocolVersion".into());
    }
    if value["result"]["serverInfo"]["name"].as_str() != Some("gen-audio") {
        return Err("handshake serverInfo.name".into());
    }
    Ok(value)
}

/// POST one `tools/call` and retain the MCP result envelope, including `isError`.
pub fn tools_call_result(addr: &str, name: &str, args: &Value) -> Result<Value, String> {
    let payload = serde_json::json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "tools/call",
        "params": {"name": name, "arguments": args}
    });
    let response = post_mcp(addr, &payload)?;
    if let Some(message) = response["error"]["message"].as_str() {
        return Err(message.to_string());
    }
    let result = response
        .get("result")
        .cloned()
        .ok_or("tools/call returned no result")?;
    result["content"][0]["text"]
        .as_str()
        .ok_or("tools/call returned no text")?;
    Ok(result)
}

/// POST one `tools/call` to a running desktop listener and return the inner tool JSON.
pub fn tools_call(addr: &str, name: &str, args: &Value) -> Result<Value, String> {
    let result = tools_call_result(addr, name, args)?;
    let text = result["content"][0]["text"]
        .as_str()
        .ok_or("tools/call returned no text")?;
    serde_json::from_str(text).map_err(|err| err.to_string())
}

pub fn get_control(addr: &str, after: u64) -> Result<Value, String> {
    client_json_request(addr, "GET", &format!("/control?after={after}"), None)
}

fn post_mcp(addr: &str, payload: &Value) -> Result<Value, String> {
    client_json_request(addr, "POST", "/mcp", Some(payload))
}

fn client_token(addr: &str) -> Result<Option<String>, String> {
    match std::env::var("GEN_AUDIO_MCP_TOKEN") {
        Ok(token) => {
            validate_token(&token).map_err(|err| err.to_string())?;
            Ok(Some(token))
        }
        Err(std::env::VarError::NotPresent) => {
            gen_audio_core::paths::read_mcp_token_for(addr).map_err(|err| err.to_string())
        }
        Err(err) => Err(err.to_string()),
    }
}

fn client_json_request(
    addr: &str,
    method: &str,
    path: &str,
    payload: Option<&Value>,
) -> Result<Value, String> {
    ensure_bind_allowed(addr).map_err(|err| err.to_string())?;
    let token = client_token(addr)?;
    let body = payload
        .map(serde_json::to_vec)
        .transpose()
        .map_err(|err| err.to_string())?
        .unwrap_or_default();
    let socket: SocketAddr = addr
        .parse()
        .map_err(|_| "invalid loopback MCP address".to_string())?;
    let mut stream = TcpStream::connect_timeout(&socket, Duration::from_secs(2))
        .map_err(|err| err.to_string())?;
    let inference = payload.is_some_and(|v| {
        v["params"]["name"] == "synth"
            || (v["params"]["name"] == "script_analyze"
                && v["params"]["arguments"]["bitnetClipId"].is_string())
    });
    let deadline = Instant::now() + Duration::from_secs(if inference { 540 } else { 15 });
    let authorization = token
        .as_deref()
        .map(|value| format!("Authorization: Bearer {value}\r\n"))
        .unwrap_or_default();
    let request = format!(
        "{method} {path} HTTP/1.1\r\nHost: {addr}\r\n{authorization}Content-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    );
    stream
        .set_write_timeout(Some(Duration::from_secs(5)))
        .map_err(|err| err.to_string())?;
    stream
        .write_all(request.as_bytes())
        .map_err(|err| err.to_string())?;
    stream.write_all(&body).map_err(|err| err.to_string())?;
    let mut buf = Vec::new();
    let mut chunk = [0u8; 4096];
    loop {
        let remaining = deadline
            .saturating_duration_since(Instant::now())
            .max(Duration::from_millis(1));
        stream
            .set_read_timeout(Some(remaining))
            .map_err(|err| err.to_string())?;
        let read = stream.read(&mut chunk).map_err(|err| err.to_string())?;
        if read == 0 {
            break;
        }
        buf.extend_from_slice(&chunk[..read]);
        if buf.len() > 4 * 1024 * 1024 {
            return Err("MCP response exceeds limit".into());
        }
    }
    let text = String::from_utf8_lossy(&buf);
    let Some((head, rest)) = text.split_once("\r\n\r\n") else {
        return Err("MCP response had no body".into());
    };
    if !head.starts_with("HTTP/1.1 200 ") {
        return Err("authenticated MCP request refused".into());
    }
    serde_json::from_str(rest.trim()).map_err(|err| err.to_string())
}

fn bind_listener(addr: &str) -> std::io::Result<TcpListener> {
    ensure_bind_allowed(addr)?;
    TcpListener::bind(addr).map_err(|err| {
        if err.kind() == std::io::ErrorKind::AddrInUse {
            let port = addr.rsplit(':').next().unwrap_or("?");
            std::io::Error::new(
                std::io::ErrorKind::AddrInUse,
                format!(
                    "{addr} is already in use (another gen-audio-mcp, or an a2swe ACP server started with --port {port}?). Stop that listener or pass --http 127.0.0.1:<free port>."
                ),
            )
        } else {
            err
        }
    })
}

#[cfg(test)]
#[allow(dead_code)]
fn accept_loop(listener: TcpListener) {
    accept_loop_authenticated(listener, HttpAuth::default());
}

fn accept_loop_authenticated(listener: TcpListener, auth: HttpAuth) {
    let remote = listener
        .local_addr()
        .map(|socket| !socket.ip().is_loopback())
        .unwrap_or(true);
    let shared = std::sync::Arc::new(Server::boot());
    for stream in listener.incoming() {
        let Ok(stream) = stream else { continue };
        if remote {
            let rejections = std::sync::Arc::clone(&shared.rejections);
            std::thread::spawn(move || {
                // Fresh scratch per remote request, but one set of rejection counts per listener.
                let mut isolated = Server::isolated();
                isolated.rejections = rejections;
                let dir = isolated.scratch.dir.clone();
                let _ = handle_connection_authenticated(&isolated, stream, &HttpAuth::default());
                let _ = std::fs::remove_dir_all(dir);
            });
        } else {
            let shared = std::sync::Arc::clone(&shared);
            let auth = auth.clone();
            std::thread::spawn(move || {
                let _ = handle_connection_authenticated(&shared, stream, &auth);
            });
        }
    }
}

pub fn ensure_bind_allowed(addr: &str) -> std::io::Result<()> {
    let socket: SocketAddr = addr.parse().map_err(|err| {
        std::io::Error::new(std::io::ErrorKind::InvalidInput, format!("addr: {err}"))
    })?;
    if !socket.ip().is_loopback() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            "remote MCP HTTP is disabled; the listener must be loopback-only",
        ));
    }
    Ok(())
}

/// Ports whose `handle_connection` should record the `Server` instance id it
/// was given. Keyed by the listener port so parallel tests do not share a
/// list. The id is monotonic, not a pointer: the allocator can reuse an
/// address after the previous Server is dropped. Absent from the release
/// binary: this is `cfg(test)` only.
#[cfg(test)]
static HANDLED_SERVERS: std::sync::LazyLock<
    std::sync::Mutex<std::collections::HashMap<u16, Vec<u64>>>,
> = std::sync::LazyLock::new(|| std::sync::Mutex::new(std::collections::HashMap::new()));

#[cfg(test)]
fn note_handled_server(server: &Server, stream: &TcpStream) {
    let Ok(addr) = stream.local_addr() else {
        return;
    };
    let Ok(mut watched) = HANDLED_SERVERS.lock() else {
        return;
    };
    if let Some(ids) = watched.get_mut(&addr.port()) {
        ids.push(server.instance_id);
    }
}

pub fn handle_connection(server: &Server, stream: TcpStream) -> std::io::Result<()> {
    handle_connection_authenticated(server, stream, &HttpAuth::default())
}

fn handle_connection_authenticated(
    server: &Server,
    mut stream: TcpStream,
    auth: &HttpAuth,
) -> std::io::Result<()> {
    #[cfg(test)]
    note_handled_server(server, &stream);
    stream.set_read_timeout(Some(Duration::from_secs(5)))?;
    let (head, body) = match read_request(&mut stream) {
        Ok(parts) => parts,
        Err((status, body, line)) => {
            let mut parts = line.split_whitespace();
            let (method, path) = (parts.next().unwrap_or(""), parts.next().unwrap_or(""));
            return reject(
                &server.rejections,
                &mut stream,
                method,
                path,
                status,
                body,
                "",
                "read",
            );
        }
    };
    let mut lines = head.lines();
    let request = lines.next().unwrap_or("");
    let mut parts = request.split_whitespace();
    let method = parts.next().unwrap_or("");
    let path = parts.next().unwrap_or("");
    // DNS rebinding: a page on evil.example:<port> that resolves to 127.0.0.1
    // sends Host evil.example:<port>. Only the listener's own address passes.
    if !host_allowed(header(&head, "host"), stream.local_addr().ok()) {
        return reject(
            &server.rejections,
            &mut stream,
            method,
            path,
            403,
            br#"{"error":"host not allowed"}"#,
            "",
            "host",
        );
    }
    let cors = match header(&head, "origin") {
        None => String::new(),
        Some(origin) if origin_allowed(origin) => cors_headers(&stream, origin),
        Some(_) => {
            return reject(
                &server.rejections,
                &mut stream,
                method,
                path,
                403,
                br#"{"error":"origin not allowed"}"#,
                "",
                "origin",
            )
        }
    };
    if method == "OPTIONS" {
        return write_response(&mut stream, 204, b"", &cors);
    }
    if auth
        .token
        .as_deref()
        .is_some_and(|expected| !bearer_matches(header(&head, "authorization"), expected))
    {
        return reject(
            &server.rejections,
            &mut stream,
            method,
            path,
            401,
            br#"{"error":"bearer token required"}"#,
            &cors,
            "authorization",
        );
    }
    if method == "GET" && path == "/health" {
        let (rejected, last_rejected) = server.rejections.snapshot();
        let body = serde_json::to_vec(&serde_json::json!({
            "status": "ok",
            "service": "gen-audio-mcp",
            "role": "mcp",
            "pid": std::process::id(),
            "stateless": true,
            "genaidAudioProbed": false,
            "rejected": rejected,
            "last_rejected": last_rejected
        }))
        .unwrap_or_else(|_| b"{}".to_vec());
        return write_response(&mut stream, 200, &body, &cors);
    }
    if method == "GET" && path == "/ready" {
        let body = br#"{"ready":true,"service":"gen-audio-mcp","role":"mcp","stateless":true,"speech":false,"modelsLoaded":false,"note":"Listener is up. This is not genaid-audio /ready and not a loaded TTS model."}"#;
        return write_response(&mut stream, 200, body, &cors);
    }
    if method == "GET" && (path == "/control/stream" || path.starts_with("/control/stream?")) {
        return write_control_stream(&mut stream, path, &cors);
    }
    if method == "GET" && (path == "/control" || path.starts_with("/control?")) {
        let after = query_u64(path, "after").unwrap_or(0);
        let delta = crate::control::since(after);
        let body = serde_json::to_vec(&serde_json::json!({
            "stateless": true,
            "speech": false,
            "cursor": delta.cursor,
            "gap": delta.gap,
            "oldest": delta.oldest,
            "resync": "viewport_get",
            "events": delta.events
        }))
        .unwrap_or_else(|_| b"{}".to_vec());
        return write_response(&mut stream, 200, &body, &cors);
    }
    if method == "GET" {
        if let Some(rel) = library_rel(path) {
            return write_library(&server.rejections, &mut stream, method, path, rel, &cors);
        }
    }
    if method != "POST" || path != "/mcp" {
        return reject(
            &server.rejections,
            &mut stream,
            method,
            path,
            404,
            br#"{"error":"not found"}"#,
            &cors,
            "route",
        );
    }
    // A text/plain (or untyped) POST is a CORS "simple request": a page can
    // send it with no preflight. JSON-RPC here is application/json only.
    if !is_json_content_type(header(&head, "content-type")) {
        return reject(
            &server.rejections,
            &mut stream,
            method,
            path,
            415,
            br#"{"error":"content-type must be application/json"}"#,
            &cors,
            "content-type",
        );
    }
    if head.to_ascii_lowercase().contains("transfer-encoding:") {
        return reject(
            &server.rejections,
            &mut stream,
            method,
            path,
            400,
            br#"{"error":"chunked bodies are not accepted"}"#,
            &cors,
            "chunked",
        );
    }
    let Some(length) = content_length(&head) else {
        return reject(
            &server.rejections,
            &mut stream,
            method,
            path,
            411,
            br#"{"error":"content-length required"}"#,
            &cors,
            "length",
        );
    };
    if body.len() != length {
        return reject(
            &server.rejections,
            &mut stream,
            method,
            path,
            400,
            br#"{"error":"incomplete body"}"#,
            &cors,
            "body",
        );
    }
    let message: Value = match serde_json::from_slice(&body) {
        Ok(value) => value,
        Err(_) => {
            return reject(
                &server.rejections,
                &mut stream,
                method,
                path,
                400,
                br#"{"error":"invalid json"}"#,
                &cors,
                "json",
            )
        }
    };
    let rpc_method = message
        .get("method")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let tool = message
        .pointer("/params/name")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    match handle(server, message) {
        Ok(Some(response)) => {
            if let Some(code) = response.pointer("/error/code") {
                // A JSON-RPC rejection: name the tool (or the RPC method).
                let target = if tool.is_empty() {
                    rpc_method.clone()
                } else {
                    format!("{rpc_method} {tool}")
                };
                log_rejection(&stream, method, &target, &code.to_string(), "rpc");
            }
            let bytes = serde_json::to_vec(&response).unwrap_or_else(|_| b"{}".to_vec());
            if rpc_method == "initialize" {
                if let Some(nonce) = auth.boot_nonce.as_deref() {
                    return write_response_with_extra(
                        &mut stream,
                        200,
                        &bytes,
                        &cors,
                        &format!("X-Gen-Audio-Boot-Nonce: {nonce}\r\n"),
                    );
                }
            }
            write_response(&mut stream, 200, &bytes, &cors)
        }
        Ok(None) => write_response(&mut stream, 202, b"{}", &cors),
        Err(err) => {
            let payload = serde_json::to_vec(&serde_json::json!({"error": err}))
                .unwrap_or_else(|_| b"{}".to_vec());
            reject(
                &server.rejections,
                &mut stream,
                method,
                path,
                500,
                &payload,
                &cors,
                "handler",
            )
        }
    }
}

fn bearer_matches(value: Option<&str>, expected: &str) -> bool {
    let Some(actual) = value.and_then(|value| value.strip_prefix("Bearer ")) else {
        return false;
    };
    if actual.len() != expected.len() {
        return false;
    }
    actual
        .bytes()
        .zip(expected.bytes())
        .fold(0u8, |diff, (left, right)| diff | (left ^ right))
        == 0
}

/// First value of a header (case-insensitive name), trimmed.
fn header<'a>(head: &'a str, name: &str) -> Option<&'a str> {
    head.lines().skip(1).find_map(|line| {
        let (key, value) = line.split_once(':')?;
        key.trim().eq_ignore_ascii_case(name).then(|| value.trim())
    })
}

/// Host must name this listener: 127.0.0.1, localhost or [::1] (or the bound
/// IP) with the listener's port. Missing Host is refused too.
fn host_allowed(host: Option<&str>, local: Option<SocketAddr>) -> bool {
    let (Some(host), Some(local)) = (host, local) else {
        return false;
    };
    let port = local.port();
    let ip = match local.ip() {
        std::net::IpAddr::V6(v6) => format!("[{v6}]"),
        std::net::IpAddr::V4(v4) => v4.to_string(),
    };
    [
        format!("127.0.0.1:{port}"),
        format!("localhost:{port}"),
        format!("[::1]:{port}"),
        format!("{ip}:{port}"),
    ]
    .iter()
    .any(|allowed| host.eq_ignore_ascii_case(allowed))
}

fn is_json_content_type(value: Option<&str>) -> bool {
    value
        .and_then(|value| value.split(';').next())
        .is_some_and(|media| media.trim().eq_ignore_ascii_case("application/json"))
}

fn read_request(stream: &mut TcpStream) -> Result<(String, Vec<u8>), (u16, &'static [u8], String)> {
    let mut buf = Vec::new();
    let mut tmp = [0u8; 4096];
    let header_end = loop {
        if buf.len() > 1024 * 1024 + 8192 {
            return Err((413, br#"{"error":"body too large"}"#, first_line(&buf)));
        }
        match stream.read(&mut tmp) {
            Ok(0) => break None,
            Ok(n) => {
                buf.extend_from_slice(&tmp[..n]);
                if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                    break Some(pos);
                }
            }
            Err(err)
                if err.kind() == std::io::ErrorKind::WouldBlock
                    || err.kind() == std::io::ErrorKind::TimedOut =>
            {
                break None;
            }
            Err(_) => return Err((400, br#"{"error":"bad request"}"#, first_line(&buf))),
        }
    };
    let Some(pos) = header_end else {
        return Err((400, br#"{"error":"bad request"}"#, first_line(&buf)));
    };
    let head = String::from_utf8_lossy(&buf[..pos]).into_owned();
    if head.to_ascii_lowercase().contains("transfer-encoding:") {
        return Err((
            400,
            br#"{"error":"chunked bodies are not accepted"}"#,
            first_line(&buf),
        ));
    }
    let mut body = buf[pos + 4..].to_vec();
    let Some(length) = content_length(&head) else {
        // GET and OPTIONS carry no body. Chromium's CORS preflight sends no
        // Content-Length, so OPTIONS must pass here or every window POST dies.
        let request_line = head.lines().next().unwrap_or("");
        if body.is_empty()
            && (request_line.starts_with("GET ") || request_line.starts_with("OPTIONS "))
        {
            return Ok((head, body));
        }
        return Err((
            411,
            br#"{"error":"content-length required"}"#,
            first_line(&buf),
        ));
    };
    if length > 1024 * 1024 {
        return Err((413, br#"{"error":"body too large"}"#, first_line(&buf)));
    }
    while body.len() < length {
        match stream.read(&mut tmp) {
            Ok(0) => break,
            Ok(n) => {
                let need = length - body.len();
                body.extend_from_slice(&tmp[..n.min(need)]);
            }
            Err(err)
                if err.kind() == std::io::ErrorKind::WouldBlock
                    || err.kind() == std::io::ErrorKind::TimedOut =>
            {
                break
            }
            Err(_) => return Err((400, br#"{"error":"bad request"}"#, first_line(&buf))),
        }
    }
    if body.len() != length {
        return Err((400, br#"{"error":"incomplete body"}"#, first_line(&buf)));
    }
    Ok((head, body))
}

/// The request line of whatever was read (for the rejection log).
fn first_line(buf: &[u8]) -> String {
    let end = buf
        .iter()
        .position(|&byte| byte == b'\r' || byte == b'\n')
        .unwrap_or(buf.len())
        .min(200);
    String::from_utf8_lossy(&buf[..end]).into_owned()
}

/// Recent rejection log lines (the same lines go to stderr), newest last.
static REJECTIONS: std::sync::Mutex<std::collections::VecDeque<String>> =
    std::sync::Mutex::new(std::collections::VecDeque::new());

#[cfg(test)]
thread_local! {
    /// Test-only: the rejection lines logged on this thread. A test's worker
    /// thread serves exactly one connection, so these are that connection's
    /// lines, whatever its client port.
    static LOGGED_ON_THIS_THREAD: std::cell::RefCell<Vec<String>> = const { std::cell::RefCell::new(Vec::new()) };
}

/// This process's rejection number, so no two rejection lines are the same
/// text even when the OS hands two connections the same client port.
static REJECTION_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// One stderr line per rejected request: method, path or tool, code, reason,
/// peer and seq. Kept in a small ring so tests (and a future status read) can see it.
fn log_rejection(stream: &TcpStream, method: &str, target: &str, code: &str, reason: &str) {
    let peer = stream
        .peer_addr()
        .map(|addr| addr.to_string())
        .unwrap_or_else(|_| "?".into());
    let method = if method.is_empty() { "-" } else { method };
    let target = if target.is_empty() { "-" } else { target };
    let seq = REJECTION_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1;
    let line = format!(
        "gen-audio-mcp http: rejected {method} {target} {code} {reason} peer={peer} seq={seq}"
    );
    eprintln!("{line}");
    #[cfg(test)]
    LOGGED_ON_THIS_THREAD.with(|lines| lines.borrow_mut().push(line.clone()));
    if let Ok(mut ring) = REJECTIONS.lock() {
        if ring.len() >= 256 {
            ring.pop_front();
        }
        ring.push_back(line);
    }
}

/// Per-listener counts of rejected HTTP requests by status, plus the last
/// one (method, path without query, status, unix ms), served on /health. A
/// client cannot report a failure on the channel that failed, so the server
/// keeps the count. Never holds request bodies or headers.
#[derive(Default)]
pub struct RejectionStats {
    inner: std::sync::Mutex<(std::collections::BTreeMap<u16, u64>, Option<Value>)>,
}

impl RejectionStats {
    /// The statuses /health always lists, zero or not.
    const BASELINE: [u16; 5] = [400, 401, 403, 411, 415];

    fn note(&self, method: &str, target: &str, status: u16) {
        let path: String = target
            .split('?')
            .next()
            .unwrap_or("")
            .chars()
            .take(200)
            .collect();
        let t = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|elapsed| elapsed.as_millis() as u64)
            .unwrap_or(0);
        if let Ok(mut inner) = self.inner.lock() {
            *inner.0.entry(status).or_insert(0) += 1;
            inner.1 =
                Some(serde_json::json!({"method": method, "path": path, "status": status, "t": t}));
        }
    }

    /// `{"rejected": {"400": n, ...}, "last_rejected": {...} | null}`.
    pub fn snapshot(&self) -> (Value, Value) {
        let (counts, last) = self
            .inner
            .lock()
            .map(|inner| (inner.0.clone(), inner.1.clone()))
            .unwrap_or_default();
        let mut rejected = serde_json::Map::new();
        for status in Self::BASELINE {
            rejected.insert(status.to_string(), Value::from(0u64));
        }
        for (status, count) in counts {
            rejected.insert(status.to_string(), Value::from(count));
        }
        (Value::Object(rejected), last.unwrap_or(Value::Null))
    }
}

pub fn recent_rejections() -> Vec<String> {
    REJECTIONS
        .lock()
        .map(|ring| ring.iter().cloned().collect())
        .unwrap_or_default()
}

fn reject(
    stats: &RejectionStats,
    stream: &mut TcpStream,
    method: &str,
    target: &str,
    status: u16,
    body: &[u8],
    cors: &str,
    reason: &str,
) -> std::io::Result<()> {
    log_rejection(stream, method, target, &status.to_string(), reason);
    stats.note(method, target, status);
    write_response(stream, status, body, cors)
}

fn content_length(head: &str) -> Option<usize> {
    head.lines().find_map(|line| {
        let (name, value) = line.split_once(':')?;
        if name.eq_ignore_ascii_case("content-length") {
            value.trim().parse().ok()
        } else {
            None
        }
    })
}

fn query_u64(path: &str, key: &str) -> Option<u64> {
    let query = path.split_once('?')?.1;
    for pair in query.split('&') {
        let (name, value) = pair.split_once('=')?;
        if name == key {
            return value.parse().ok();
        }
    }
    None
}

fn write_control_stream(stream: &mut TcpStream, path: &str, cors: &str) -> std::io::Result<()> {
    let wait_ms = query_u64(path, "wait").unwrap_or(0).min(2_000);
    let after = query_u64(path, "after").unwrap_or(0);
    let started = std::time::Instant::now();
    let mut sent = after;
    let header = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\nConnection: close\r\nX-Gen-Audio-Stateless: 1\r\n{cors}\r\n"
    );
    stream.write_all(header.as_bytes())?;
    loop {
        let delta = crate::control::since(sent);
        if delta.gap {
            let data = serde_json::json!({
                "gap": true,
                "after": sent,
                "oldest": delta.oldest,
                "cursor": delta.cursor,
                "resync": "viewport_get"
            });
            stream.write_all(format!("event: gap\ndata: {data}\n\n").as_bytes())?;
            break;
        }
        for event in delta.events {
            let seq = event
                .get("seq")
                .and_then(|value| value.as_u64())
                .unwrap_or(sent);
            sent = sent.max(seq);
            let data = serde_json::to_string(&event).unwrap_or_else(|_| "{}".into());
            stream.write_all(format!("id: {seq}\nevent: control\ndata: {data}\n\n").as_bytes())?;
        }
        if wait_ms == 0 || started.elapsed() >= std::time::Duration::from_millis(wait_ms) {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
    stream.write_all(b"event: end\ndata: {\"stateless\":true,\"speech\":false}\n\n")?;
    Ok(())
}

/// CORS headers for an allowlisted origin: the origin itself, never `*`.
fn cors_headers(stream: &TcpStream, origin: &str) -> String {
    let loopback = stream
        .local_addr()
        .map(|addr| addr.ip().is_loopback())
        .unwrap_or(false);
    if loopback {
        format!("Access-Control-Allow-Origin: {origin}\r\nVary: Origin\r\nAccess-Control-Allow-Methods: GET, POST, OPTIONS\r\nAccess-Control-Allow-Headers: authorization, content-type\r\n")
    } else {
        String::new()
    }
}

fn library_rel(path: &str) -> Option<&str> {
    let path = path.split('?').next().unwrap_or(path);
    let rel = path.strip_prefix("/library/")?;
    if rel.is_empty() || rel.ends_with('/') {
        return None;
    }
    Some(rel)
}

fn write_library(
    stats: &RejectionStats,
    stream: &mut TcpStream,
    method: &str,
    path: &str,
    rel: &str,
    cors: &str,
) -> std::io::Result<()> {
    const CAP: u64 = 64 * 1024 * 1024;
    match gen_audio_core::library_store::open_library_media(rel) {
        Ok((file, mime)) => {
            let meta =
                std::fs::metadata(&file).map_err(|_| std::io::Error::other("library media"))?;
            if meta.len() > CAP {
                return reject(
                    stats,
                    stream,
                    method,
                    path,
                    413,
                    br#"{"error":"library media is too large"}"#,
                    cors,
                    "library",
                );
            }
            let body = std::fs::read(&file).map_err(|_| std::io::Error::other("library media"))?;
            write_typed(stream, 200, mime, &body, cors)
        }
        Err(_) => reject(
            stats,
            stream,
            method,
            path,
            404,
            br#"{"error":"not found"}"#,
            cors,
            "library",
        ),
    }
}

fn write_response(
    stream: &mut TcpStream,
    status: u16,
    body: &[u8],
    cors: &str,
) -> std::io::Result<()> {
    write_response_with_extra(stream, status, body, cors, "")
}

fn write_response_with_extra(
    stream: &mut TcpStream,
    status: u16,
    body: &[u8],
    cors: &str,
    extra: &str,
) -> std::io::Result<()> {
    write_typed_with_extra(stream, status, "application/json", body, cors, extra)
}

fn write_typed(
    stream: &mut TcpStream,
    status: u16,
    content_type: &str,
    body: &[u8],
    cors: &str,
) -> std::io::Result<()> {
    write_typed_with_extra(stream, status, content_type, body, cors, "")
}

fn write_typed_with_extra(
    stream: &mut TcpStream,
    status: u16,
    content_type: &str,
    body: &[u8],
    cors: &str,
    extra: &str,
) -> std::io::Result<()> {
    let reason = match status {
        200 => "OK",
        202 => "Accepted",
        204 => "No Content",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        411 => "Length Required",
        413 => "Payload Too Large",
        415 => "Unsupported Media Type",
        _ => "Error",
    };
    let challenge = if status == 401 {
        "WWW-Authenticate: Bearer\r\n"
    } else {
        ""
    };
    let header = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\nX-Gen-Audio-Stateless: 1\r\n{challenge}{extra}{cors}\r\n",
        body.len()
    );
    stream.write_all(header.as_bytes())?;
    if status != 204 {
        stream.write_all(body)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;

    #[test]
    fn http_health_has_no_session_header() {
        assert!(ensure_bind_allowed("0.0.0.0:8765").is_err());
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        std::thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            handle_connection(&Server::boot(), stream).unwrap();
        });
        let mut stream = TcpStream::connect(addr).unwrap();
        stream
            .write_all(
                format!("GET /health HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\n\r\n")
                    .as_bytes(),
            )
            .unwrap();
        let mut text = String::new();
        stream.read_to_string(&mut text).unwrap();
        assert!(text.contains("gen-audio-mcp"));
        assert!(!text.to_ascii_lowercase().contains("mcp-session-id"));
        assert!(text.contains("X-Gen-Audio-Stateless"));
    }

    #[test]
    fn spawned_listener_completes_initialize() {
        let addr = spawn_loopback("127.0.0.1:0").unwrap();
        let value = initialize_handshake(&addr.to_string()).unwrap();
        assert_eq!(value["result"]["protocolVersion"], "2025-03-26");
        assert_eq!(value["result"]["serverInfo"]["name"], "gen-audio");
    }

    // ---- AP-devbox2-8: a loopback server is not private ---------------------

    const NAVIGATE: &str = r#"{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"ui_navigate","arguments":{"slide":"slide:library"}}}"#;

    /// One request against a fresh loopback listener; `build` gets the port.
    fn roundtrip(build: impl FnOnce(u16) -> String) -> (u16, String) {
        let (status, text, _peer, _served) = roundtrip_seeded(build, |_| {});
        (status, text)
    }

    /// One request on a fresh listener. `prepare` runs on the worker before
    /// the request is read, so a thread-local such as the library root is
    /// visible to the handler. `seed` runs on the caller once the client is
    /// connected, before the request is sent. The returned lines are the ones
    /// that worker logged, never a `peer=` filter: the client port is the
    /// OS's choice and a reused one matched another connection.
    fn roundtrip_prepared(
        build: impl FnOnce(u16) -> String,
        prepare: impl FnOnce() + Send + 'static,
        seed: impl FnOnce(&str),
    ) -> (u16, String, String, Vec<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let worker = std::thread::spawn(move || {
            prepare();
            let (stream, _) = listener.accept().unwrap();
            let _ = handle_connection(&Server::boot(), stream);
            LOGGED_ON_THIS_THREAD.with(|lines| lines.take())
        });
        let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
        let peer = stream.local_addr().unwrap().to_string();
        seed(&peer);
        stream.write_all(build(port).as_bytes()).unwrap();
        let mut text = String::new();
        stream.read_to_string(&mut text).unwrap();
        let served = worker.join().unwrap();
        let status = text
            .split_whitespace()
            .nth(1)
            .and_then(|code| code.parse().ok())
            .unwrap_or(0);
        (status, text, peer, served)
    }

    fn roundtrip_seeded(
        build: impl FnOnce(u16) -> String,
        seed: impl FnOnce(&str),
    ) -> (u16, String, String, Vec<String>) {
        roundtrip_prepared(build, || {}, seed)
    }

    fn post(port: u16, headers: &str, body: &str) -> String {
        format!("POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n{headers}Content-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len())
    }

    fn response_header<'a>(text: &'a str, name: &str) -> Option<&'a str> {
        let head = text.split("\r\n\r\n").next().unwrap_or("");
        head.lines().skip(1).find_map(|line| {
            let (key, value) = line.split_once(':')?;
            key.trim().eq_ignore_ascii_case(name).then(|| value.trim())
        })
    }

    #[test]
    fn preflight_from_another_origin_is_403() {
        let (status, text) = roundtrip(|port| {
            format!(
            "OPTIONS /mcp HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: https://evil.example\r\nAccess-Control-Request-Method: POST\r\nAccess-Control-Request-Headers: content-type\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        )
        });
        assert_eq!(status, 403, "{text}");
        assert!(
            response_header(&text, "access-control-allow-origin").is_none(),
            "{text}"
        );
    }

    #[test]
    fn post_from_a_disallowed_origin_is_403() {
        let (status, text) = roundtrip(|port| {
            post(
                port,
                "Origin: https://evil.example\r\nContent-Type: application/json\r\n",
                NAVIGATE,
            )
        });
        assert_eq!(status, 403, "ATTACK cross-origin JSON POST: {text}");
    }

    #[test]
    fn host_other_than_this_listener_is_403() {
        // DNS rebinding: evil.example resolves to 127.0.0.1, the browser still sends its own name.
        let (status, text) = roundtrip(|port| {
            post(port, "Content-Type: application/json\r\n", NAVIGATE).replace(
                &format!("Host: 127.0.0.1:{port}"),
                &format!("Host: evil.example:{port}"),
            )
        });
        assert_eq!(
            status, 403,
            "ATTACK rebinding Host evil.example accepted: {text}"
        );
        for host in ["localhost:{port}", "127.0.0.1:{port}"] {
            let (status, text) = roundtrip(|port| {
                post(port, "Content-Type: application/json\r\n", NAVIGATE).replace(
                    &format!("Host: 127.0.0.1:{port}"),
                    &format!("Host: {}", host.replace("{port}", &port.to_string())),
                )
            });
            assert_eq!(status, 200, "{host}: {text}");
        }
    }
}
