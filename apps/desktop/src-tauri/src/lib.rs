//! The desktop shell (FLINK_API.md "How the app reaches a cluster"): every cluster request goes through the one
//! command `flink_request`, which adds the base URL, base path, login (from the OS keychain), headers, proxy and
//! timeout. Secrets never reach JS after save and are never logged: this crate logs nothing.
//! Logins: none, basic, bearer, token command (re-run on a 401) and mTLS (PEM files, optional CA).
//! ponytail: direct + HTTP proxy only; SSH tunnels, port-forward and certificate trust come with CONN-06/12 (v1).

// Failure is the typed error JS receives (serialized once per request, never passed around a hot loop): boxing it
// would buy nothing.
#![allow(clippy::result_large_err)]

use base64::Engine;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::time::Duration;

const SERVICE: &str = "Stream Lab";

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "kebab-case")]
enum Auth {
    None,
    Basic {
        user: String,
    },
    Bearer,
    /// A command that prints a token (FLINK_API.md: re-run when a 401 arrives).
    TokenCommand {
        command: String,
    },
    /// Client certificate and key as PEM files, and an optional CA (paths on this computer).
    Mtls {
        cert: String,
        key: String,
        ca: Option<String>,
    },
}

#[derive(Deserialize)]
struct Header {
    name: String,
    /// None when the value is in the keychain (the `secret` flag is JS's: splitSecrets already acted on it).
    value: Option<String>,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "kebab-case")]
enum Transport {
    Direct,
    Proxy { url: String, user: Option<String> },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Gateway {
    url: String,
    same_login: bool,
    auth: Option<Auth>,
}

/// The saved connection as JS holds it (no secrets in it).
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Conn {
    id: String,
    url: String,
    base_path: String,
    auth: Auth,
    headers: Vec<Header>,
    transport: Transport,
    gateway: Option<Gateway>,
    /// The connection's own timeout (CONN-04): used when a request names none (Test connection).
    timeout_ms: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Req {
    method: String,
    path: String,
    query: Option<HashMap<String, String>>,
    body: Option<serde_json::Value>,
    timeout_ms: Option<u64>,
    gateway: Option<bool>,
}

#[derive(Serialize)]
pub struct Resp {
    status: u16,
    headers: HashMap<String, String>,
    body: String,
    url: String,
}

/// TransportFailure in packages/flink/src/http.ts.
#[derive(Serialize, Debug, PartialEq, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Failure {
    kind: &'static str,
    host: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    port: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    timeout_s: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    proxy: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    status: Option<u16>,
    /// mtls_file: the file that could not be used.
    #[serde(skip_serializing_if = "Option::is_none")]
    file: Option<String>,
}

impl Failure {
    fn new(kind: &'static str, host: &str) -> Self {
        Failure {
            kind,
            host: host.into(),
            port: None,
            timeout_s: None,
            reason: None,
            proxy: None,
            status: None,
            file: None,
        }
    }
    fn io(host: &str, reason: &str) -> Self {
        Failure {
            reason: Some(reason.into()),
            ..Failure::new("io", host)
        }
    }
}

/// The secret part names match secretKey() in packages/flink/src/connection.ts.
fn key(conn: &str, part: &str) -> String {
    format!("streamlab/{conn}/{part}")
}

fn secret(k: &str) -> Result<Option<String>, keyring::Error> {
    match keyring::Entry::new(SERVICE, k)?.get_password() {
        Ok(v) => Ok(Some(v)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(e),
    }
}

/// base URL + base path + path, with exactly one "/" at each join.
fn join(base: &str, base_path: &str, path: &str) -> String {
    let mut out = base.trim_end_matches('/').to_string();
    let bp = base_path.trim_matches('/');
    if !bp.is_empty() {
        out.push('/');
        out.push_str(bp);
    }
    out.push('/');
    out.push_str(path.trim_start_matches('/'));
    out
}

/// Inside CONN-IO's "The connection to {host} failed ({reason})."; "client certificate" is the login's name in the UI.
const CERT_REQUIRED: &str =
    "the server got no client certificate it accepts; check the connection's client certificate and its key type";

/// CERT_REQUIRED when the login sends no certificate (None, user and password, bearer, token command): there is no
/// certificate or key type to check, so say what is missing.
const CERT_REQUIRED_NONE: &str =
    "the server asks for a client certificate, and this connection does not send one";

fn for_login(mut f: Failure, sends_cert: bool) -> Failure {
    if !sends_cert && f.reason.as_deref() == Some(CERT_REQUIRED) {
        f.reason = Some(CERT_REQUIRED_NONE.into());
    }
    f
}

/// A reqwest error as its transport kind. The text checks follow hyper/rustls's messages.
fn classify(
    e: &reqwest::Error,
    host: &str,
    port: Option<u16>,
    timeout_s: u64,
    proxy: Option<&str>,
) -> Failure {
    if e.is_timeout() {
        return Failure {
            timeout_s: Some(timeout_s),
            ..Failure::new("timeout", host)
        };
    }
    // The causes only: reqwest's own text adds "for url (…)", and words in the address (a YARN "/proxy/" base
    // path, a host called flink-tls) must not decide the kind.
    let mut chain = String::new();
    let mut src: Option<&dyn std::error::Error> = std::error::Error::source(e);
    while let Some(s) = src {
        chain.push_str(&s.to_string().to_lowercase());
        chain.push(' ');
        src = s.source();
    }
    kind_of(&chain, host, port, proxy)
}

fn kind_of(chain: &str, host: &str, port: Option<u16>, proxy: Option<&str>) -> Failure {
    // hyper-util's CONNECT errors: "tunnel error: proxy authorization required" (a 407), "…: unsuccessful".
    if let Some(p) = proxy {
        if chain.contains("tunnel error") || chain.contains("proxy authorization") {
            let status = chain
                .contains("proxy authorization required")
                .then_some(407);
            return Failure {
                proxy: Some(p.into()),
                status,
                ..Failure::new("proxy", host)
            };
        }
    }
    if chain.contains("dns error")
        || chain.contains("failed to lookup")
        || chain.contains("nodename nor servname")
    {
        return Failure::new("dns", host);
    }
    if chain.contains("connection refused") {
        return Failure {
            port,
            ..Failure::new("refused", host)
        };
    }
    if chain.contains("unknownissuer")
        || chain.contains("unknown issuer")
        || chain.contains("self-signed")
        || chain.contains("self signed")
        || chain.contains("notvalidforname")
        || chain.contains("expired")
    {
        let reason = if chain.contains("notvalidforname") {
            "name mismatch"
        } else if chain.contains("expired") {
            "expired"
        } else if chain.contains("self") {
            "self-signed"
        } else {
            "unknown issuer"
        };
        return Failure {
            reason: Some(reason.into()),
            ..Failure::new("tls_untrusted", host)
        };
    }
    // The server wants a client certificate and none was sent (measured: rustls "AlertReceived(CertificateRequired)"
    // from openssl s_server -Verify 1). Under TLS 1.3 the alert can also arrive as a bare close (then CONN-IO).
    if chain.contains("certificaterequired") {
        return Failure {
            // Also sent when a certificate was offered but its key type is not one the server accepts (rustls then
            // sends none, measured). for_login() rewords it when the connection's login sends no certificate at all.
            reason: Some(CERT_REQUIRED.into()),
            ..Failure::new("tls_other", host)
        };
    }
    // The server presents a CA certificate as its own (measured: `openssl req -x509` makes CA:TRUE by default). Trusting
    // it would not help (webpki refuses a CA as an end entity): the server needs a leaf certificate.
    if chain.contains("causedasendentity") {
        return Failure {
            reason: Some(
                "the server's certificate is a CA certificate, not a server certificate".into(),
            ),
            ..Failure::new("tls_other", host)
        };
    }
    // rustls on a port that does not speak TLS (https:// to an http server), as measured against a real Flink:
    // "received corrupt message of type invalidcontenttype". Only that type: rustls words ~30 malformed-handshake
    // errors as "corrupt message of type …", and those come from real TLS peers (the generic TLS reason below).
    if chain.contains("invalidcontenttype") {
        return Failure {
            reason: Some("the server did not answer with TLS: check http:// or https://".into()),
            ..Failure::new("tls_other", host)
        };
    }
    if chain.contains("tls")
        || chain.contains("certificate")
        || chain.contains("handshake")
        || chain.contains("corrupt message")
    {
        return Failure {
            reason: Some("TLS handshake failed".into()),
            ..Failure::new("tls_other", host)
        };
    }
    if chain.contains("reset") {
        return Failure::io(host, "connection reset");
    }
    Failure::io(host, "connection closed")
}

/// Token-command tokens, by connection and login part, for this run of the app (memory only, never written).
static TOKENS: std::sync::LazyLock<std::sync::Mutex<HashMap<String, String>>> =
    std::sync::LazyLock::new(Default::default);
const TOKEN_COMMAND_TIMEOUT: Duration = Duration::from_secs(30);

/// Runs a token command (the user's own, from their connection) and returns what it printed, trimmed. The error is
/// our own words (exit code, timeout, nothing printed), never the command's output, which may hold a secret.
fn run_token_command(command: &str, timeout: Duration) -> Result<String, String> {
    use std::io::Read;
    use std::process::{Command, Stdio};
    #[cfg(windows)]
    let mut cmd = {
        use std::os::windows::process::CommandExt;
        // cmd.exe's own rules, not Rust's MSVC quoting: /S strips exactly the outer pair of quotes and keeps the
        // command as written (quoted paths, parentheses, several quoted arguments); /D skips AutoRun.
        let mut c = Command::new("cmd");
        c.raw_arg("/D /S /C").raw_arg(format!("\"{command}\""));
        c
    };
    #[cfg(not(windows))]
    let mut cmd = {
        let mut c = Command::new("sh");
        c.args(["-c", command]);
        c
    };
    let mut child = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| "it could not be started".to_string())?;
    // Read stdout on its own thread: a command that prints more than a pipe holds would otherwise never finish.
    // The reader sends what it read over a channel, so the wait for it has the same deadline as the command: a
    // background child that keeps stdout open (an agent the command started) can not hold the request past it.
    // ponytail: such a reader thread stays blocked until that child closes the pipe; it holds no lock.
    let mut out_pipe = child.stdout.take();
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut out = String::new();
        if let Some(o) = out_pipe.as_mut() {
            let _ = o.read_to_string(&mut out); // unreadable output is treated as no token, below
        }
        let _ = tx.send(out); // the receiver may have given up at the deadline
    });
    let started = std::time::Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if started.elapsed() > timeout => {
                let _ = child.kill(); // best effort: the timeout is what is reported
                let _ = child.wait();
                return Err(format!("it did not finish in {} s", timeout.as_secs()));
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(20)),
            Err(_) => return Err("it could not be waited for".to_string()),
        }
    };
    // A failure is said at once: its output is not needed (it may wait on a helper that keeps the pipe open).
    if !status.success() {
        return Err(match status.code() {
            Some(c) => format!("it exited with code {c}"),
            None => "it was stopped".to_string(),
        });
    }
    // At least a moment for the reader, so a command that succeeds just before the deadline is not called late.
    let left = timeout
        .saturating_sub(started.elapsed())
        .max(Duration::from_millis(200));
    let out = rx
        .recv_timeout(left)
        .map_err(|_| format!("it did not finish in {} s", timeout.as_secs()))?;
    let token = out.trim().to_string();
    if token.is_empty() {
        Err("it printed no token".to_string())
    } else {
        Ok(token)
    }
}

/// The cached token for `slot`, or a fresh one from the command (run off the async runtime: it blocks).
async fn token_for(slot: &str, command: &str, host: &str) -> Result<String, Failure> {
    if let Some(t) = TOKENS.lock().ok().and_then(|m| m.get(slot).cloned()) {
        return Ok(t);
    }
    let cmd = command.to_string();
    let got = tauri::async_runtime::spawn_blocking(move || {
        run_token_command(&cmd, TOKEN_COMMAND_TIMEOUT)
    })
    .await
    .map_err(|_| Failure::io(host, "token command"))?;
    match got {
        Ok(t) => {
            if let Ok(mut m) = TOKENS.lock() {
                m.insert(slot.to_string(), t.clone());
            }
            Ok(t)
        }
        Err(reason) => Err(Failure {
            reason: Some(reason),
            ..Failure::new("token_command", host)
        }),
    }
}

fn forget_token(slot: &str) {
    if let Ok(mut m) = TOKENS.lock() {
        m.remove(slot);
    }
}

/// mTLS: the identity (certificate + key) and an optional CA from PEM files. Each failure names its file.
fn mtls(
    cert: &str,
    key: &str,
    ca: Option<&str>,
    host: &str,
) -> Result<(reqwest::Identity, Option<reqwest::Certificate>), Failure> {
    let bad = |file: &str, reason: &str| Failure {
        file: Some(file.to_string()),
        reason: Some(reason.to_string()),
        ..Failure::new("mtls_file", host)
    };
    let read = |file: &str| {
        std::fs::read(file).map_err(|e| {
            bad(
                file,
                match e.kind() {
                    std::io::ErrorKind::NotFound => "no such file",
                    std::io::ErrorKind::PermissionDenied => "permission denied",
                    _ => "it could not be read",
                },
            )
        })
    };
    let has = |bytes: &[u8], what: &[u8]| bytes.windows(what.len()).any(|w| w == what);
    let c = read(cert)?;
    let k = read(key)?;
    if !has(&c, b"-----BEGIN CERTIFICATE-----") {
        return Err(bad(cert, "not a PEM certificate"));
    }
    if has(&k, b"ENCRYPTED") {
        return Err(bad(key, "the key is encrypted; use an unencrypted key"));
    }
    if !has(&k, b"PRIVATE KEY-----") {
        return Err(bad(key, "not a PEM private key"));
    }
    let mut both = c;
    both.push(b'\n');
    both.extend_from_slice(&k);
    let id = reqwest::Identity::from_pem(&both)
        .map_err(|_| bad(key, "the certificate and key do not form a client identity"))?;
    // reqwest checks the key against the certificate only when a client is built: build one here, so a key that does
    // not match is named, not reported later as a generic connection failure.
    reqwest::Client::builder()
        .identity(id.clone())
        .build()
        .map_err(|_| bad(key, "the key does not match the certificate"))?;
    let root = match ca {
        Some(path) if !path.trim().is_empty() => {
            let pem = read(path)?;
            if !has(&pem, b"-----BEGIN CERTIFICATE-----") {
                return Err(bad(path, "not a PEM certificate"));
            }
            let root = reqwest::Certificate::from_pem(&pem)
                .map_err(|_| bad(path, "not a PEM certificate"))?;
            // As for the key: a damaged CA is only found when a client is built.
            reqwest::Client::builder()
                .add_root_certificate(root.clone())
                .build()
                .map_err(|_| bad(path, "not a usable CA certificate"))?;
            Some(root)
        }
        _ => None,
    };
    Ok((id, root))
}

#[tauri::command]
async fn flink_request(
    conn: Conn,
    req: Req,
    inline: Option<HashMap<String, String>>,
) -> Result<Resp, Failure> {
    // Test before save: the form's typed secrets, by part ("login", "gateway", "proxy"); else the keychain.
    let inline = inline.unwrap_or_default();
    let secret = |part: &str| match inline.get(part) {
        Some(v) => Ok(Some(v.clone())),
        None => secret(&key(&conn.id, part)),
    };
    let to_gateway = req.gateway.unwrap_or(false);
    let base = match (&conn.gateway, to_gateway) {
        (Some(g), true) => g.url.clone(),
        _ => conn.url.clone(),
    };
    let parsed = reqwest::Url::parse(&base).map_err(|_| Failure::io(&base, "invalid address"))?;
    let host = parsed.host_str().unwrap_or("").to_string();
    let port = parsed.port_or_known_default();
    // The gateway's base path is its own address's; the REST base path is only for REST.
    let url = join(
        &base,
        if to_gateway && conn.gateway.is_some() {
            ""
        } else {
            &conn.base_path
        },
        &req.path,
    );
    let timeout_ms = req.timeout_ms.unwrap_or(conn.timeout_ms);
    // CONN-KEYCHAIN in JS: the platform's text is not passed on (it can name the entry). A secret the connection
    // needs and the keychain no longer has (wiped, another computer) is the same: never sent empty.
    let keychain = |_: keyring::Error| Failure::new("keychain", &host);
    let need = |part: &str| -> Result<String, Failure> {
        secret(part)
            .map_err(keychain)?
            .ok_or_else(|| Failure::new("keychain", &host))
    };

    // Redirects only within the same origin (scheme, host and port): reqwest keeps custom headers (secret ones too)
    // across them, and Authorization across a scheme change. A 3xx elsewhere goes back as it is; testConnection reads
    // one to another host as CONN-SSO-REDIRECT.
    let origin = parsed.origin();
    let policy = reqwest::redirect::Policy::custom(move |a| {
        if a.previous().len() >= 10 || a.url().origin() != origin {
            a.stop()
        } else {
            a.follow()
        }
    });
    let mut b = reqwest::Client::builder()
        .timeout(Duration::from_millis(timeout_ms))
        .redirect(policy);
    // The login: the gateway's own when it has one, else the REST login.
    let (auth, part) = match (&conn.gateway, to_gateway) {
        (
            Some(Gateway {
                same_login: false,
                auth: Some(a),
                ..
            }),
            true,
        ) => (a, "gateway"),
        _ => (&conn.auth, "login"),
    };
    if let Auth::Mtls { cert, key, ca } = auth {
        let (id, root) = mtls(cert, key, ca.as_deref(), &host)?;
        b = b.identity(id);
        if let Some(root) = root {
            b = b.add_root_certificate(root);
        }
    }
    let mut proxy_url = None;
    // Direct means direct: reqwest would otherwise use HTTP(S)_PROXY from the environment, even for localhost.
    if let Transport::Direct = &conn.transport {
        b = b.no_proxy();
    }
    if let Transport::Proxy { url: p, user } = &conn.transport {
        let mut px =
            reqwest::Proxy::all(p).map_err(|_| Failure::io(&host, "invalid proxy address"))?;
        if let Some(u) = user {
            // Saved with a proxy user, there is always an entry (an empty password is an empty one): none is a lost
            // secret, as for the login.
            let pw = need("proxy")?;
            px = px.basic_auth(u, &pw);
        }
        proxy_url = Some(p.clone());
        b = b.proxy(px);
    }
    let client = b.build().map_err(|_| Failure::io(&host, "client setup"))?;
    let method = reqwest::Method::from_bytes(req.method.as_bytes())
        .map_err(|_| Failure::io(&host, "bad method"))?;
    // The cache key holds where the token goes and what makes it: a connection replaced by an import (same id), or a
    // form edited between two Tests, never sends a token made for one address or command to another.
    let command_text = match auth {
        Auth::TokenCommand { command } => command.as_str(),
        _ => "",
    };
    let slot = format!(
        "{}/{part}\n{base}\n{}\n{command_text}",
        conn.id, conn.base_path
    );
    let mut retried = false;
    let r = loop {
        let mut rb = client.request(method.clone(), &url);
        if let Some(q) = &req.query {
            rb = rb.query(q);
        }
        if let Some(body) = &req.body {
            rb = rb.json(body);
        }
        match auth {
            Auth::None | Auth::Mtls { .. } => {}
            Auth::Basic { user } => {
                let pw = need(part)?;
                let raw = base64::engine::general_purpose::STANDARD.encode(format!("{user}:{pw}"));
                rb = rb.header("Authorization", format!("Basic {raw}"));
            }
            Auth::Bearer => {
                let t = need(part)?;
                rb = rb.header("Authorization", format!("Bearer {t}"));
            }
            Auth::TokenCommand { command } => {
                let t = token_for(&slot, command, &host).await?;
                rb = rb.header("Authorization", format!("Bearer {t}"));
            }
        }
        for h in &conn.headers {
            // A saved connection has no value on a secret header (splitSecrets): the keychain's. A draft under Test
            // still carries what was typed: that.
            let v = match &h.value {
                Some(v) => v.clone(),
                None => need(&format!("header:{}", h.name.trim().to_lowercase()))?,
            };
            rb = rb.header(h.name.trim(), v);
        }
        let r = rb.send().await.map_err(|e| {
            for_login(
                classify(&e, &host, port, timeout_ms / 1000, proxy_url.as_deref()),
                matches!(auth, Auth::Mtls { .. }),
            )
        })?;
        // FLINK_API.md: a token command is re-run when a 401 arrives. The stale token is always dropped; the request
        // is sent again once, and only a GET (a POST is never re-sent automatically: CLAUDE.md).
        if r.status().as_u16() == 401 && matches!(auth, Auth::TokenCommand { .. }) {
            forget_token(&slot);
            if !retried && method == reqwest::Method::GET {
                retried = true;
                continue;
            }
        }
        break r;
    };
    let status = r.status().as_u16();
    // A plain-http target's proxy answers 407 itself (an https one fails the CONNECT above): CONN-PROXY too.
    if status == 407 {
        if let Some(p) = proxy_url {
            return Err(Failure {
                proxy: Some(p),
                status: Some(407),
                ..Failure::new("proxy", &host)
            });
        }
    }
    let final_url = r.url().to_string();
    let headers = r
        .headers()
        .iter()
        .filter_map(|(k, v)| {
            v.to_str()
                .ok()
                .map(|v| (k.as_str().to_lowercase(), v.to_string()))
        })
        .collect();
    let body = r.text().await.map_err(|e| {
        for_login(
            classify(&e, &host, port, timeout_ms / 1000, proxy_url.as_deref()),
            matches!(auth, Auth::Mtls { .. }),
        )
    })?;
    Ok(Resp {
        status,
        headers,
        body,
        url: final_url,
    })
}

/// Keychain writes from the connection form's save (CONN-03). The error text is the platform's, never the secret.
#[tauri::command]
fn secret_set(key: String, value: String) -> Result<(), String> {
    keyring::Entry::new(SERVICE, &key)
        .and_then(|e| e.set_password(&value))
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn secret_delete(key: String) -> Result<(), String> {
    match keyring::Entry::new(SERVICE, &key).and_then(|e| e.delete_credential()) {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

/// Saved connections (no secrets: those are in the keychain), ARCHITECTURE.md "State": connections.json in the
/// app's data folder. Our own two commands rather than the store plugin, which drops its read and parse errors
/// (a broken file would read as empty and then be written over). Every failure reaches JS (APP-STORE-FAILED).
fn connections_path(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    use tauri::Manager;
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    Ok(dir.join("connections.json"))
}

/// The file's text, read from disk every time; None when there is no file yet (first run).
#[tauri::command]
fn connections_read(app: tauri::AppHandle) -> Result<Option<String>, String> {
    match std::fs::read_to_string(connections_path(&app)?) {
        Ok(s) => Ok(Some(s)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

/// Written whole and atomically: a temporary file, flushed, then renamed over the old one.
#[tauri::command]
fn connections_write(app: tauri::AppHandle, text: String) -> Result<(), String> {
    write_atomic(&connections_path(&app)?, &text).map_err(|e| e.to_string())
}

fn write_atomic(path: &std::path::Path, text: &str) -> std::io::Result<()> {
    use std::io::Write;
    use std::sync::atomic::{AtomicU64, Ordering};
    static SEQ: AtomicU64 = AtomicU64::new(0);
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    // A temporary beside the target (same filesystem, so the rename is atomic), flushed before the rename: after a
    // power cut the file is the old one or the new one, never an empty one. Its name is new (process id and a
    // counter) and created with create_new, so it never overwrites an existing file; on any failure it is removed,
    // so nothing is left in the user's folder.
    let (tmp, mut f) = loop {
        let mut name = path.file_name().unwrap_or_default().to_os_string();
        name.push(format!(
            ".{}.{}.tmp",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        let tmp = path.with_file_name(name);
        match std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp)
        {
            Ok(f) => break (tmp, f),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e),
        }
    };
    let done = f
        .write_all(text.as_bytes())
        .and_then(|()| f.sync_all())
        .and_then(|()| {
            drop(f);
            std::fs::rename(&tmp, path)
        });
    if done.is_err() {
        let _ = std::fs::remove_file(&tmp); // best effort: the write's own error is the one reported
    }
    done
}

/// Save as… (D18 Download, D03c Export): the native dialog, then the text written where the user chose. Ok(None):
/// cancelled. The error is the OS's text (JS shows FILE-SAVE-FAILED, not this text).
#[tauri::command]
async fn save_text(
    app: tauri::AppHandle,
    name: String,
    text: String,
) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    // Blocking is fine here: an async command runs off the main thread.
    let Some(chosen) = app
        .dialog()
        .file()
        .set_file_name(&name)
        .blocking_save_file()
    else {
        return Ok(None);
    };
    let path = chosen.into_path().map_err(|e| e.to_string())?;
    write_atomic(&path, &text).map_err(|e| e.to_string())?;
    Ok(Some(path.display().to_string()))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        // External links (the Explain drawer's Flink docs) in the user's browser; scoped in capabilities/default.json.
        .plugin(tauri_plugin_opener::init())
        // The native Save dialog, used from Rust only (save_text): the webview gets no file access.
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            flink_request,
            secret_set,
            secret_delete,
            connections_read,
            connections_write,
            save_text
        ])
        .run(tauri::generate_context!())
        .expect("error while running Stream Lab");
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;

    /// A one-request HTTP server on 127.0.0.1: answers with `reply` (None: never answers) and returns what it got.
    fn serve(reply: Option<&'static str>) -> (u16, std::thread::JoinHandle<String>) {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        let t = std::thread::spawn(move || {
            let (mut s, _) = l.accept().unwrap();
            let mut buf = [0u8; 4096];
            let n = s.read(&mut buf).unwrap_or(0);
            match reply {
                Some(r) => s.write_all(r.as_bytes()).unwrap(),
                None => std::thread::sleep(Duration::from_secs(3)),
            }
            String::from_utf8_lossy(&buf[..n]).to_lowercase()
        });
        (port, t)
    }
    fn conn(port: u16, extra: &str) -> Conn {
        serde_json::from_str(&format!(
            r#"{{"id":"t-{port}","url":"http://127.0.0.1:{port}","basePath":"","auth":{{"type":"none"}},
              "transport":{{"type":"direct"}},"timeoutMs":1000,{extra}}}"#
        ))
        .unwrap()
    }
    fn get(c: Conn) -> Result<Resp, Failure> {
        let req: Req = serde_json::from_str(r#"{"method":"GET","path":"/config"}"#).unwrap();
        tauri::async_runtime::block_on(flink_request(c, req, None))
    }

    #[test]
    fn a_redirect_to_another_host_comes_back_and_typed_headers_are_sent() {
        let (port, t) = serve(Some(
            "HTTP/1.1 302 Found\r\nLocation: https://sso.idp.example/login\r\nContent-Length: 0\r\n\r\n",
        ));
        let r = get(conn(
            port,
            r#""headers":[{"name":"X-Api-Key","value":"typed","secret":true}]"#,
        ))
        .unwrap();
        assert_eq!(r.status, 302);
        assert!(t.join().unwrap().contains("x-api-key: typed"));
    }

    #[test]
    fn a_redirect_to_the_same_host_on_another_port_is_not_followed() {
        let (port, t) = serve(Some(
            "HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:9/config\r\nContent-Length: 0\r\n\r\n",
        ));
        let r = get(conn(port, r#""headers":[]"#)).unwrap();
        assert_eq!(r.status, 302);
        t.join().unwrap();
    }

    #[test]
    fn a_proxy_user_with_an_empty_password_is_sent_through_the_proxy_and_a_lost_one_is_conn_keychain(
    ) {
        // The one-shot server stands in for the proxy (a plain-http target goes in absolute form).
        let (port, t) = serve(Some("HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n"));
        let c: Conn = serde_json::from_str(&format!(
            r#"{{"id":"px-{port}","url":"http://flink.invalid:8081","basePath":"","auth":{{"type":"none"}},
              "headers":[],"transport":{{"type":"proxy","url":"http://127.0.0.1:{port}","user":"alice"}},
              "timeoutMs":1000}}"#
        ))
        .unwrap();
        let req: Req = serde_json::from_str(r#"{"method":"GET","path":"/config"}"#).unwrap();
        let inline = HashMap::from([("proxy".to_string(), String::new())]);
        let r = tauri::async_runtime::block_on(flink_request(c, req, Some(inline))).unwrap();
        assert_eq!(r.status, 200);
        assert!(t.join().unwrap().contains("proxy-authorization: basic"));
        // Saved, with no keychain entry: the secret is lost, never sent empty.
        let lost: Conn = serde_json::from_str(
            r#"{"id":"px-lost","url":"http://flink.invalid:8081","basePath":"","auth":{"type":"none"},
              "headers":[],"transport":{"type":"proxy","url":"http://127.0.0.1:9","user":"alice"},
              "timeoutMs":1000}"#,
        )
        .unwrap();
        assert_eq!(get(lost).err().unwrap().kind, "keychain");
    }

    #[test]
    fn no_timeout_on_the_request_uses_the_connections() {
        let (port, _t) = serve(None);
        let f = get(conn(port, r#""headers":[]"#)).err().unwrap();
        assert_eq!((f.kind, f.timeout_s), ("timeout", Some(1)));
    }

    #[test]
    fn a_secret_the_keychain_does_not_have_is_conn_keychain_never_sent_empty() {
        let (port, _t) = serve(Some("HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n"));
        let f = get(conn(
            port,
            r#""headers":[{"name":"X-Api-Key","secret":true}]"#,
        ))
        .err()
        .unwrap();
        assert_eq!(f.kind, "keychain");
    }

    #[test]
    fn write_atomic_replaces_the_file_and_leaves_no_temporary() {
        let dir = std::env::temp_dir().join(format!("sl-{}", std::process::id()));
        let p = dir.join("connections.json");
        write_atomic(&p, "[1]").unwrap();
        write_atomic(&p, "[2]").unwrap();
        assert_eq!(std::fs::read_to_string(&p).unwrap(), "[2]");
        // No temporary left behind.
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);
        // Any file name: the temporary keeps the whole name (a .log stays a .log, plus the suffix).
        let log = dir.join("jobmanager.log");
        write_atomic(&log, "x").unwrap();
        assert_eq!(std::fs::read_to_string(&log).unwrap(), "x");
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 2);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn write_atomic_never_overwrites_an_existing_file_and_leaves_nothing_on_failure() {
        let dir = std::env::temp_dir().join(format!("sl-fail-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        // A file that happens to have a temporary-looking name is never touched.
        // (The counter is shared with tests running in parallel: decoys for its first 50 values.)
        let decoys: Vec<_> = (0..50)
            .map(|n| dir.join(format!("out.txt.{}.{n}.tmp", std::process::id())))
            .collect();
        for d in &decoys {
            std::fs::write(d, "keep").unwrap();
        }
        write_atomic(&dir.join("out.txt"), "new").unwrap();
        for d in &decoys {
            assert_eq!(std::fs::read_to_string(d).unwrap(), "keep");
        }
        // The rename fails (the target is a directory): the error comes back and no temporary is left.
        let target = dir.join("busy");
        std::fs::create_dir(&target).unwrap();
        std::fs::write(target.join("x"), "").unwrap();
        assert!(write_atomic(&target, "y").is_err());
        let left: Vec<_> = std::fs::read_dir(&dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .filter(|n| n.starts_with("busy.") && n.ends_with(".tmp"))
            .collect();
        assert!(left.is_empty(), "left behind: {left:?}");
        std::fs::remove_dir_all(dir).unwrap();
    }

    // CONN-03: token command.
    #[cfg(not(windows))]
    #[test]
    fn a_token_command_prints_the_token_or_says_why_not() {
        let t = |c: &str| run_token_command(c, Duration::from_secs(5));
        assert_eq!(t("echo '  tok-1  '"), Ok("tok-1".to_string()));
        assert_eq!(
            t("echo secret; exit 3"),
            Err("it exited with code 3".to_string())
        );
        assert_eq!(t("true"), Err("it printed no token".to_string()));
        assert_eq!(
            run_token_command("sleep 5", Duration::from_millis(300)),
            Err("it did not finish in 0 s".to_string())
        );
    }

    #[cfg(not(windows))]
    #[test]
    fn a_command_that_fails_says_so_at_once_even_with_a_helper_holding_its_output() {
        let started = std::time::Instant::now();
        let r = run_token_command("sleep 3 & exit 1", Duration::from_secs(10));
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "took {:?}",
            started.elapsed()
        );
        assert_eq!(r, Err("it exited with code 1".to_string()));
    }

    #[cfg(not(windows))]
    #[test]
    fn a_child_that_keeps_stdout_open_can_not_hold_the_command_past_its_timeout() {
        let started = std::time::Instant::now();
        let r = run_token_command("echo tok; sleep 5 &", Duration::from_millis(800));
        assert!(
            started.elapsed() < Duration::from_secs(3),
            "took {:?}",
            started.elapsed()
        );
        assert_eq!(r, Err("it did not finish in 0 s".to_string()));
    }

    #[cfg(not(windows))]
    #[test]
    fn a_token_is_never_reused_for_another_address_under_the_same_id() {
        let dir = std::env::temp_dir().join(format!("sl-tok-id-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let command = format!(
            "n=$(cat '{0}' 2>/dev/null || echo 0); n=$((n+1)); echo $n > '{0}'; echo tok$n",
            dir.join("n").display()
        );
        const OK: &str = "HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n";
        let mut seen = vec![];
        for _ in 0..2 {
            // The same id each time (Replace keeps it), a new address.
            let (port, t) = serve_n(vec![OK]);
            let c: Conn = serde_json::from_value(serde_json::json!({
                "id": "same-id", "url": format!("http://127.0.0.1:{port}"), "basePath": "",
                "auth": {"type": "token-command", "command": command}, "headers": [],
                "transport": {"type": "direct"}, "timeoutMs": 2000
            }))
            .unwrap();
            let req: Req = serde_json::from_str(r#"{"method":"GET","path":"/"}"#).unwrap();
            tauri::async_runtime::block_on(flink_request(c, req, None)).unwrap();
            seen.push(t.join().unwrap().remove(0));
        }
        assert!(seen[0].contains("authorization: bearer tok1"));
        assert!(
            seen[1].contains("authorization: bearer tok2"),
            "the first host's token went to the second"
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// A server for `n` requests: answers each with the next reply, and returns what it received.
    fn serve_n(replies: Vec<&'static str>) -> (u16, std::thread::JoinHandle<Vec<String>>) {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        let t = std::thread::spawn(move || {
            replies
                .into_iter()
                .map(|reply| {
                    let (mut s, _) = l.accept().unwrap();
                    let mut buf = [0u8; 4096];
                    let n = s.read(&mut buf).unwrap_or(0);
                    s.write_all(reply.as_bytes()).unwrap();
                    String::from_utf8_lossy(&buf[..n]).to_lowercase()
                })
                .collect()
        });
        (port, t)
    }

    #[cfg(not(windows))]
    #[test]
    fn a_401_reruns_the_token_command_and_retries_a_get_once_never_a_post() {
        let dir = std::env::temp_dir().join(format!("sl-tok-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let counter = dir.join("n");
        // Each run prints the next token: tok1, tok2, …
        let command = format!(
            "n=$(cat '{0}' 2>/dev/null || echo 0); n=$((n+1)); echo $n > '{0}'; echo tok$n",
            counter.display()
        );
        let conn_with = |port: u16| -> Conn {
            serde_json::from_value(serde_json::json!({
                "id": format!("tok-{port}"), "url": format!("http://127.0.0.1:{port}"), "basePath": "",
                "auth": {"type": "token-command", "command": command}, "headers": [],
                "transport": {"type": "direct"}, "timeoutMs": 2000
            }))
            .unwrap()
        };
        const UNAUTH: &str = "HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n";
        const OK: &str = "HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n";
        // GET: 401 with tok1, then a fresh token and one retry.
        let (port, t) = serve_n(vec![UNAUTH, OK]);
        let req: Req = serde_json::from_str(r#"{"method":"GET","path":"/jobs/overview"}"#).unwrap();
        let r = tauri::async_runtime::block_on(flink_request(conn_with(port), req, None)).unwrap();
        assert_eq!(r.status, 200);
        let seen = t.join().unwrap();
        assert!(seen[0].contains("authorization: bearer tok1"));
        assert!(seen[1].contains("authorization: bearer tok2"));
        // POST: the 401 comes back as it is (never re-sent); the next request runs the command again.
        let (port, t) = serve_n(vec![UNAUTH]);
        let req: Req = serde_json::from_str(r#"{"method":"POST","path":"/jobs/x/stop"}"#).unwrap();
        let r = tauri::async_runtime::block_on(flink_request(conn_with(port), req, None)).unwrap();
        assert_eq!(r.status, 401);
        assert_eq!(t.join().unwrap().len(), 1);
        // A command that fails is a token_command failure in our words, not its output.
        let bad: Conn = serde_json::from_value(serde_json::json!({
            "id": "tok-bad", "url": "http://127.0.0.1:9", "basePath": "",
            "auth": {"type": "token-command", "command": "echo hunter2; exit 1"}, "headers": [],
            "transport": {"type": "direct"}, "timeoutMs": 1000
        }))
        .unwrap();
        let req: Req = serde_json::from_str(r#"{"method":"GET","path":"/"}"#).unwrap();
        let f = tauri::async_runtime::block_on(flink_request(bad, req, None))
            .err()
            .unwrap();
        assert_eq!(
            (f.kind, f.reason.as_deref()),
            ("token_command", Some("it exited with code 1"))
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    // CONN-03: mTLS.
    #[test]
    fn mtls_reads_the_pem_files_or_names_the_one_it_could_not_use() {
        let fx = |f: &str| format!("{}/tests/fixtures/{f}", env!("CARGO_MANIFEST_DIR"));
        assert!(mtls(&fx("client.crt"), &fx("client.key"), None, "h").is_ok());
        assert!(mtls(
            &fx("client.crt"),
            &fx("client.key"),
            Some(&fx("client.crt")),
            "h"
        )
        .is_ok());
        let why = |cert: &str, key: &str, ca: Option<&str>| {
            let f = mtls(cert, key, ca, "h").err().unwrap();
            (f.kind, f.file.unwrap(), f.reason.unwrap())
        };
        assert_eq!(
            why("/no/such.crt", &fx("client.key"), None),
            (
                "mtls_file",
                "/no/such.crt".to_string(),
                "no such file".to_string()
            )
        );
        assert_eq!(
            why(&fx("client.key"), &fx("client.key"), None).2,
            "not a PEM certificate"
        );
        assert_eq!(
            why(&fx("client.crt"), &fx("client-encrypted.key"), None).2,
            "the key is encrypted; use an unencrypted key"
        );
        assert_eq!(
            why(&fx("client.crt"), &fx("client.crt"), None).2,
            "not a PEM private key"
        );
        // Audit of cf938da #4: checked up front, named, not a later generic failure.
        assert_eq!(
            why(&fx("client.crt"), &fx("other.key"), None).2,
            "the key does not match the certificate"
        );
        assert_eq!(
            why(
                &fx("client.crt"),
                &fx("client.key"),
                Some(&fx("damaged-ca.crt"))
            )
            .2,
            "not a usable CA certificate"
        );
        assert_eq!(
            why(&fx("client.crt"), &fx("client.key"), Some(&fx("README.md"))),
            (
                "mtls_file",
                fx("README.md"),
                "not a PEM certificate".to_string()
            )
        );
    }

    // Real network, real cluster (docker/compose.yml): run with `cargo test -- --ignored` while Flink is up on :8081.
    // The kinds above are checked against made-up error text; these check them against what reqwest really says.
    fn real(url: &str, path: &str, timeout_ms: u64) -> Result<Resp, Failure> {
        let c: Conn = serde_json::from_value(serde_json::json!({
            "id": "real", "url": url, "basePath": "", "auth": {"type": "none"}, "headers": [],
            "transport": {"type": "direct"}, "timeoutMs": timeout_ms
        }))
        .unwrap();
        let req: Req =
            serde_json::from_value(serde_json::json!({"method": "GET", "path": path})).unwrap();
        tauri::async_runtime::block_on(flink_request(c, req, None))
    }

    #[test]
    fn a_direct_connection_ignores_proxy_settings_in_the_environment() {
        // The one-shot server answers; a proxy variable pointing at a closed port would make this "refused".
        let (port, t) = serve(Some("HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n"));
        // SAFETY: tests in this crate do not read these variables concurrently except through reqwest's builder.
        unsafe {
            std::env::set_var("HTTP_PROXY", "http://127.0.0.1:9");
            std::env::set_var("http_proxy", "http://127.0.0.1:9");
        }
        let r = get(conn(port, r#""headers":[]"#));
        unsafe {
            std::env::remove_var("HTTP_PROXY");
            std::env::remove_var("http_proxy");
        }
        assert_eq!(r.unwrap().status, 200);
        t.join().unwrap();
    }

    /// A real mTLS handshake: `openssl s_server` that demands a client certificate trusted by tests/fixtures/client.crt,
    /// with a throwaway server certificate for localhost. Needs `openssl` on PATH; run with `-- --ignored`.
    fn mtls_server(port: u16) -> (std::process::Child, std::path::PathBuf) {
        use std::process::{Command, Stdio};
        let dir = std::env::temp_dir().join(format!("sl-mtls-{}-{port}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let ok = Command::new("openssl")
            .args([
                "req",
                "-x509",
                "-newkey",
                "rsa:2048",
                "-nodes",
                "-days",
                "1",
                "-subj",
                "/CN=localhost",
            ])
            .args([
                "-addext",
                "subjectAltName=DNS:localhost",
                "-addext",
                "basicConstraints=critical,CA:FALSE",
            ])
            .arg("-keyout")
            .arg(dir.join("server.key"))
            .arg("-out")
            .arg(dir.join("server.crt"))
            .stderr(Stdio::null())
            .status()
            .unwrap();
        assert!(ok.success());
        let fx = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures");
        let child = Command::new("openssl")
            .args([
                "s_server",
                "-quiet",
                "-www",
                "-Verify",
                "1",
                "-verify_return_error",
            ])
            .args(["-accept", &port.to_string()])
            .arg("-cert")
            .arg(dir.join("server.crt"))
            .arg("-key")
            .arg(dir.join("server.key"))
            .args(["-CAfile", &format!("{fx}/client.crt")])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        std::thread::sleep(Duration::from_millis(500));
        (child, dir)
    }

    #[test]
    #[ignore = "needs openssl on PATH (a real mTLS handshake)"]
    fn real_mtls_handshake_with_and_without_a_client_certificate() {
        let port = 18443;
        let (mut server, dir) = mtls_server(port);
        let fx = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures");
        let ca = dir.join("server.crt").to_string_lossy().to_string();
        let go = |auth: serde_json::Value| {
            let c: Conn = serde_json::from_value(serde_json::json!({
                "id": "mtls", "url": format!("https://localhost:{port}"), "basePath": "", "auth": auth,
                "headers": [], "transport": {"type": "direct"}, "timeoutMs": 5000
            }))
            .unwrap();
            let req: Req =
                serde_json::from_value(serde_json::json!({"method": "GET", "path": "/"})).unwrap();
            tauri::async_runtime::block_on(flink_request(c, req, None))
        };
        let with = go(
            serde_json::json!({"type": "mtls", "cert": format!("{fx}/client.crt"),
            "key": format!("{fx}/client.key"), "ca": ca}),
        );
        // The server's CA trusted, no client identity (the app has no CA-only login, so reqwest directly): only the
        // server's demand for a client certificate can fail this, which proves the "with" case used one.
        let pem = std::fs::read(&ca).unwrap();
        let without = tauri::async_runtime::block_on(async {
            reqwest::Client::builder()
                .use_rustls_tls()
                .no_proxy()
                .add_root_certificate(reqwest::Certificate::from_pem(&pem).unwrap())
                .build()
                .unwrap()
                .get(format!("https://localhost:{port}/"))
                .send()
                .await
                .map(|r| r.status().as_u16())
        });
        let _ = server.kill();
        let _ = server.wait();
        let _ = std::fs::remove_dir_all(&dir);
        assert_eq!(with.map(|r| r.status), Ok(200));
        // The real error, through the app's own classify: ties the certificaterequired branch to the real chain.
        let e = without.expect_err("the server answered a client without a certificate");
        let f = for_login(classify(&e, "localhost", Some(port), 5, None), false);
        assert_eq!(f.kind, "tls_other", "{f:?}");
        assert_eq!(
            f.reason.as_deref(),
            Some("the server asks for a client certificate, and this connection does not send one"),
            "{f:?}"
        );
    }

    #[test]
    #[ignore = "needs a Flink cluster on localhost:8081 (docker compose -f docker/compose.yml up -d)"]
    fn real_cluster_answers_config_and_overview() {
        let r = real("http://localhost:8081", "/config", 5000).unwrap();
        assert_eq!(r.status, 200);
        assert!(r.body.contains("\"flink-version\""), "{}", r.body);
        assert_eq!(
            real("http://localhost:8081", "/overview", 5000)
                .unwrap()
                .status,
            200
        );
        assert_eq!(
            real("http://localhost:8081", "/no-such-path", 5000)
                .unwrap()
                .status,
            404
        );
    }

    #[test]
    #[ignore = "real network"]
    fn real_failures_are_classified() {
        // Nothing listens on port 1.
        let f = real("http://127.0.0.1:1", "/config", 3000).err().unwrap();
        assert_eq!((f.kind, f.port), ("refused", Some(1)));
        // A name that can not resolve (.invalid is reserved).
        assert_eq!(
            real("http://flink.invalid:8081", "/config", 3000)
                .err()
                .unwrap()
                .kind,
            "dns"
        );
        // A blackholed address (TEST-NET-1 is never routed): the connection's timeout.
        let f = real("http://192.0.2.1:8081", "/config", 1000)
            .err()
            .unwrap();
        assert_eq!((f.kind, f.timeout_s), ("timeout", Some(1)));
        // TLS to a plain-http port: a TLS failure, not trust (the trust dialog would not help).
        let f = real("https://localhost:8081", "/config", 3000)
            .err()
            .unwrap();
        assert_eq!(f.kind, "tls_other", "{f:?}");
    }

    #[test]
    fn join_has_one_slash_at_each_seam() {
        assert_eq!(
            join("https://h:8081/", "", "/jobs/overview"),
            "https://h:8081/jobs/overview"
        );
        assert_eq!(
            join("https://h", "/proxy/app_1/", "config"),
            "https://h/proxy/app_1/config"
        );
        assert_eq!(
            join("https://h/", "flink", "/v1/info"),
            "https://h/flink/v1/info"
        );
    }

    #[test]
    fn kinds_from_error_text() {
        let k = |s: &str, p: Option<&str>| kind_of(s, "h", Some(8081), p).kind;
        assert_eq!(
            k(
                "error sending request: dns error: failed to lookup address",
                None
            ),
            "dns"
        );
        assert_eq!(
            k("tcp connect error: connection refused (os error 61)", None),
            "refused"
        );
        assert_eq!(
            k("invalid peer certificate: unknownissuer", None),
            "tls_untrusted"
        );
        assert_eq!(
            k("received fatal alert: handshakefailure tls", None),
            "tls_other"
        );
        assert_eq!(k("connection reset by peer", None), "io");
        // rustls's Display for AlertReceived (error.rs: "received fatal alert: {alert:?}"), lowercased by the chain.
        let f = kind_of(
            "client error (sendrequest) connection error received fatal alert: certificaterequired",
            "h",
            None,
            None,
        );
        assert_eq!(f.kind, "tls_other");
        // A login without a certificate is told what is missing, not to check a certificate it does not have.
        let none = for_login(f.clone(), false);
        assert_eq!(
            none.reason.as_deref(),
            Some("the server asks for a client certificate, and this connection does not send one")
        );
        // Other reasons are left alone.
        let other = for_login(kind_of("tls handshake eof", "h", None, None), false);
        assert_eq!(other.reason.as_deref(), Some("TLS handshake failed"));
        let f = for_login(f, true);
        // The literal words (not the const), so a change to what users read is a test change too.
        assert_eq!(
            f.reason.as_deref(),
            Some("the server got no client certificate it accepts; check the connection's client certificate and its key type")
        );
        // Measured against openssl s_server with a default `req -x509` certificate.
        let f = kind_of(
            "client error (connect) invalid peer certificate: other(othererror(causedasendentity))",
            "h",
            None,
            None,
        );
        assert_eq!(f.kind, "tls_other");
        assert!(f.reason.unwrap().contains("CA certificate"));
        // Another malformed handshake from a real TLS peer: TLS, but not "this is not TLS".
        let f = kind_of(
            "received corrupt message of type TrailingData(ClientHello)",
            "h",
            None,
            None,
        );
        assert_eq!(
            (f.kind, f.reason.as_deref()),
            ("tls_other", Some("TLS handshake failed"))
        );
        // rustls's words for https:// to an http port (measured against a real Flink 2.2).
        assert_eq!(
            k(
                "client error (connect) received corrupt message of type invalidcontenttype",
                None
            ),
            "tls_other"
        );
        assert_eq!(
            k("tunnel error: unsuccessful", Some("http://px:3128")),
            "proxy"
        );
        // Without a proxy, a "proxy" word in a message is not a proxy failure.
        assert_eq!(k("connection refused proxy", None), "refused");
    }

    #[test]
    fn proxy_failure_carries_its_status() {
        let f = kind_of(
            "tunnel error: proxy authorization required",
            "h",
            None,
            Some("http://px:3128"),
        );
        assert_eq!(f.status, Some(407));
        // Digits elsewhere are not a status.
        let g = kind_of(
            "tunnel error: unsuccessful",
            "h",
            None,
            Some("http://px:3128"),
        );
        assert_eq!(g.status, None);
        assert_eq!(f.proxy.as_deref(), Some("http://px:3128"));
    }

    #[test]
    fn conn_deserializes_from_the_js_shape() {
        let c: Conn = serde_json::from_str(
            r#"{"id":"a","name":"n","url":"https://h:8081","kind":"standalone",
          "env":"dev","readOnly":false,"basePath":"","auth":{"type":"basic","user":"u"},
          "headers":[{"name":"X-Team","value":"pay","secret":false},{"name":"X-Key","secret":true}],
          "transport":{"type":"proxy","url":"http://px:3128"},"timeoutMs":10000,"pollMs":5000,
          "gateway":{"url":"https://g:8083","sameLogin":false,"auth":{"type":"bearer"}}}"#,
        )
        .unwrap();
        assert!(matches!(c.auth, Auth::Basic { .. }));
        assert!(matches!(c.transport, Transport::Proxy { .. }));
        assert!(c
            .gateway
            .is_some_and(|g| !g.same_login && matches!(g.auth, Some(Auth::Bearer))));
    }
}
