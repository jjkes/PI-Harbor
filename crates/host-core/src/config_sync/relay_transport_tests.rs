//! Fake relay server and contract/unit tests for `RelayTransport` and the
//! credential slot (detailed design §6.4, §6.6; tests T-HC-02, T-HC-03,
//! T-HC-05).
//!
//! The fake relay is a loopback `TcpListener` that mirrors the committed
//! relay's vault object API (`apps/relay-server/src/vault/routes.ts`):
//! `GET /v1/vault/probe`, `GET|PUT|DELETE /v1/vaults/{vaultId}/objects/{path}`,
//! `If-None-Match: *` / `If-Match` conditional writes, quoted ETags, raw
//! `application/octet-stream` uploads and JSON `{ code, message }` errors.

use super::*;
use crate::config_sync::object_store::ConfigTransport;
use crate::config_sync::transport::tests::fixture as s3_fixture;
use crate::config_sync::transport::tests::Fixture as S3Fixture;
use crate::config_sync::{
    remote_error_is_offline, remote_error_requires_auth, S3Config, S3Transport,
};
use crate::state::AppState;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

pub(crate) const VAULT_ID: &str = "vault-0123456789abcdef";
pub(crate) const TOKEN: &str = "pra_fixture_access_token";
const OTHER_TOKEN: &str = "pra_fixture_rotated_token";

#[derive(Clone)]
pub(crate) struct RecordedRequest {
    pub(crate) method: String,
    pub(crate) path: String,
    headers: Vec<(String, String)>,
    pub(crate) body_len: usize,
}

impl RecordedRequest {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(key, _)| key == name)
            .map(|(_, value)| value.as_str())
    }
}

struct RelayState {
    objects: HashMap<String, (Vec<u8>, String)>,
    requests: Vec<RecordedRequest>,
    tokens: Vec<String>,
    next_status: Option<(u16, String)>,
    conditional_writes: bool,
    max_object_bytes: u64,
    max_account_bytes: u64,
    used_bytes: u64,
    /// Accept every well-formed vault id instead of only `VAULT_ID`; the
    /// rotation tests stage vaults whose ids are generated at run time.
    any_vault: bool,
}

impl Default for RelayState {
    fn default() -> Self {
        Self {
            objects: HashMap::new(),
            requests: Vec::new(),
            tokens: Vec::new(),
            next_status: None,
            conditional_writes: true,
            max_object_bytes: 4096,
            max_account_bytes: 64 * 1024 * 1024,
            used_bytes: 0,
            any_vault: false,
        }
    }
}

pub(crate) struct FakeRelay {
    pub(crate) origin: Url,
    state: Arc<Mutex<RelayState>>,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for FakeRelay {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl FakeRelay {
    pub(crate) fn accept_token(&self, token: &str) {
        self.state.lock().unwrap().tokens.push(token.to_string());
    }

    pub(crate) fn set_next_status(&self, status: u16, body: &str) {
        self.state.lock().unwrap().next_status = Some((status, body.to_string()));
    }

    pub(crate) fn accept_any_vault(&self) {
        self.state.lock().unwrap().any_vault = true;
    }
    pub(crate) fn requests(&self) -> Vec<RecordedRequest> {
        self.state.lock().unwrap().requests.clone()
    }

    pub(crate) fn request_count(&self) -> usize {
        self.state.lock().unwrap().requests.len()
    }

    /// The stored vault objects, so a test can replay an older head (§6.9).
    pub(crate) fn snapshot_objects(&self) -> HashMap<String, (Vec<u8>, String)> {
        self.state.lock().unwrap().objects.clone()
    }

    pub(crate) fn restore_objects(&self, snapshot: HashMap<String, (Vec<u8>, String)>) {
        self.state.lock().unwrap().objects = snapshot;
    }
}

pub(crate) async fn fake_relay() -> FakeRelay {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = Url::parse(&format!("http://{}", listener.local_addr().unwrap())).unwrap();
    let state = Arc::new(Mutex::new(RelayState::default()));
    let serving = state.clone();
    let task = tokio::spawn(async move {
        let mut requests = tokio::task::JoinSet::new();
        loop {
            tokio::select! {
                result = listener.accept() => {
                    let (stream, _) = result.unwrap();
                    requests.spawn(handle(stream, serving.clone()));
                }
                result = requests.join_next(), if !requests.is_empty() => { result.unwrap().unwrap(); }
            }
        }
    });
    FakeRelay {
        origin,
        state,
        task,
    }
}

async fn read_request(
    stream: &mut TcpStream,
) -> Option<(Method, String, Vec<(String, String)>, Vec<u8>)> {
    let mut buffer = Vec::new();
    let header_end;
    loop {
        let mut chunk = [0u8; 4096];
        let read = stream.read(&mut chunk).await.ok()?;
        if read == 0 {
            return None;
        }
        buffer.extend_from_slice(&chunk[..read]);
        if let Some(index) = buffer.windows(4).position(|window| window == b"\r\n\r\n") {
            header_end = index + 4;
            break;
        }
        if buffer.len() > 1024 * 1024 {
            return None;
        }
    }
    let text = String::from_utf8_lossy(&buffer[..header_end]).into_owned();
    let mut lines = text.split("\r\n");
    let mut request = lines.next()?.split_whitespace();
    let method = Method::from_bytes(request.next()?.as_bytes()).ok()?;
    let path = request.next()?.to_string();
    let mut headers = Vec::new();
    for line in lines {
        if let Some((name, value)) = line.split_once(':') {
            headers.push((name.trim().to_ascii_lowercase(), value.trim().to_string()));
        }
    }
    let length = headers
        .iter()
        .find(|(name, _)| name == "content-length")
        .and_then(|(_, value)| value.parse::<usize>().ok())
        .unwrap_or(0);
    if length > 16 * 1024 * 1024 {
        return None;
    }
    while buffer.len() < header_end + length {
        let mut chunk = [0u8; 4096];
        let read = stream.read(&mut chunk).await.ok()?;
        if read == 0 {
            return None;
        }
        buffer.extend_from_slice(&chunk[..read]);
    }
    Some((
        method,
        path,
        headers,
        buffer[header_end..header_end + length].to_vec(),
    ))
}

fn json_body(code: &str, message: &str) -> Vec<u8> {
    serde_json::json!({ "code": code, "message": message })
        .to_string()
        .into_bytes()
}

/// `Some((vaultId, relative))` when the path is the relay's object route.
fn object_route(path: &str) -> Option<(String, String)> {
    let rest = path.strip_prefix("/v1/vaults/")?;
    let (vault_id, rest) = rest.split_once('/')?;
    let relative = rest.strip_prefix(&format!("{OBJECT_ROUTE_SEGMENT}/"))?;
    Some((vault_id.to_string(), relative.to_string()))
}

async fn handle(mut stream: TcpStream, state: Arc<Mutex<RelayState>>) {
    let Some((method, path, headers, body)) = read_request(&mut stream).await else {
        return;
    };
    let header = |name: &str| -> Option<String> {
        headers
            .iter()
            .find(|(key, _)| key == name)
            .map(|(_, value)| value.clone())
    };
    let (status, response, etag) = {
        let mut state = state.lock().unwrap();
        state.requests.push(RecordedRequest {
            method: method.as_str().to_string(),
            path: path.clone(),
            headers: headers.clone(),
            body_len: body.len(),
        });
        let bearer = header("authorization")
            .and_then(|value| value.strip_prefix("Bearer ").map(str::to_string));
        let authorised = bearer
            .as_deref()
            .is_some_and(|token| state.tokens.iter().any(|accepted| accepted == token));
        if !authorised {
            (
                401,
                json_body("RELAY_AUTH_REQUIRED", "the access token was refused"),
                None,
            )
        } else if let Some((status, override_body)) = state.next_status.take() {
            (status, override_body.into_bytes(), None)
        } else if method == Method::GET && path == "/v1/vault/probe" {
            (
                200,
                format!(
                    "{{\"conditionalWrites\":{},\"maxObjectBytes\":{},\"maxAccountBytes\":{},\"usedBytes\":{}}}",
                    state.conditional_writes,
                    state.max_object_bytes,
                    state.max_account_bytes,
                    state.used_bytes
                )
                .into_bytes(),
                None,
            )
        } else if let Some((vault_id, relative)) = object_route(&path) {
            if vault_id != VAULT_ID && !state.any_vault {
                (404, json_body("RELAY_NOT_FOUND", "no such vault"), None)
            } else {
                match method {
                    Method::GET => match state.objects.get(&relative) {
                        Some((stored, etag)) => (200, stored.clone(), Some(etag.clone())),
                        None => (
                            404,
                            json_body("RELAY_NOT_FOUND", "there is no object at that path"),
                            None,
                        ),
                    },
                    Method::PUT => {
                        let content_type = header("content-type").unwrap_or_default();
                        let if_none_match = header("if-none-match");
                        let if_match = header("if-match");
                        if !content_type.starts_with("application/octet-stream") {
                            (
                                400,
                                json_body(
                                    "RELAY_BAD_REQUEST",
                                    "a vault object is uploaded as octet-stream bytes",
                                ),
                                None,
                            )
                        } else if if_none_match.is_none() && if_match.is_none() {
                            (
                                400,
                                json_body(
                                    "RELAY_BAD_REQUEST",
                                    "a vault write needs If-None-Match or If-Match",
                                ),
                                None,
                            )
                        } else if body.len() as u64 > state.max_object_bytes {
                            (
                                413,
                                json_body("VAULT_QUOTA_EXCEEDED", "an object is too large"),
                                None,
                            )
                        } else {
                            let existing = state.objects.get(&relative).cloned();
                            let conflict = match (&if_none_match, &if_match) {
                                (Some(value), _) => value != "*" || existing.is_some(),
                                (None, Some(value)) => {
                                    existing.as_ref().is_none_or(|(_, etag)| etag != value)
                                }
                                (None, None) => false,
                            };
                            if conflict {
                                (
                                    412,
                                    json_body(
                                        "RELAY_PRECONDITION_FAILED",
                                        "the condition did not hold",
                                    ),
                                    None,
                                )
                            } else {
                                let etag = format!("\"{}\"", hex::encode(Sha256::digest(&body)));
                                let status = if existing.is_some() { 200 } else { 201 };
                                state
                                    .objects
                                    .insert(relative.clone(), (body.clone(), etag.clone()));
                                (status, Vec::new(), Some(etag))
                            }
                        }
                    }
                    Method::DELETE => {
                        state.objects.remove(&relative);
                        (204, Vec::new(), None)
                    }
                    _ => (405, Vec::new(), None),
                }
            }
        } else {
            (404, json_body("RELAY_NOT_FOUND", "no such route"), None)
        }
    };
    let mut response_headers = format!(
        "HTTP/1.1 {status} Fixture\r\nContent-Length: {}\r\nConnection: close\r\n",
        response.len()
    );
    if status == 307 {
        response_headers.push_str("Location: http://127.0.0.1:1/must-not-follow\r\n");
    }
    if let Some(etag) = etag {
        response_headers.push_str(&format!("ETag: {etag}\r\n"));
    }
    response_headers.push_str("\r\n");
    stream.write_all(response_headers.as_bytes()).await.unwrap();
    stream.write_all(&response).await.unwrap();
}

pub(crate) fn target(relay: &FakeRelay) -> CredentialTarget {
    CredentialTarget {
        relay_origin: relay.origin.as_str().trim_end_matches('/').to_string(),
        account_id: "account-fixture".into(),
        device_id: "device-fixture".into(),
    }
}

pub(crate) fn ready_slot(relay: &FakeRelay, token: &str) -> Arc<AccountCredentialSlot> {
    let slot = Arc::new(AccountCredentialSlot::new());
    let target = target(relay);
    slot.bind(target.clone());
    slot.set_credentials(&target, token, 4_000_000_000)
        .expect("fixture credentials");
    relay.accept_token(token);
    slot
}

fn relay_transport(
    relay: &FakeRelay,
    slot: Arc<AccountCredentialSlot>,
    max_object_bytes: u64,
) -> RelayTransport {
    RelayTransport::new(
        relay.origin.clone(),
        VAULT_ID.to_string(),
        slot,
        max_object_bytes,
    )
    .expect("relay transport")
}

/// T-HC-02: the same conditional read/write cases for S3 and the fake relay.
async fn conditional_object_store_contract(store: &impl ObjectStore, prefix: &str) -> Result<()> {
    let head = format!("vault/{prefix}/head");
    let missing = format!("vault/{prefix}/missing");
    assert!(
        store.get(&missing).await?.is_none(),
        "a missing object reads as None"
    );

    assert!(
        store.put_if_none(&head, b"one".to_vec()).await?,
        "conditional create succeeds"
    );
    assert!(
        !store.put_if_none(&head, b"two".to_vec()).await?,
        "a second create reports a precondition failure"
    );
    let (body, etag) = store.get(&head).await?.expect("stored object");
    assert_eq!(body, b"one");
    let etag = etag.expect("object carries an etag");
    assert!(
        etag.starts_with('"') && etag.ends_with('"'),
        "etag is a quoted hash: {etag}"
    );

    assert!(
        !store
            .put_if_match(&head, "\"stale-etag\"", b"wrong".to_vec())
            .await?,
        "a stale etag is refused"
    );
    assert!(
        store.put_if_match(&head, &etag, b"two".to_vec()).await?,
        "a matching etag writes"
    );
    let (body, next_etag) = store.get(&head).await?.expect("updated object");
    assert_eq!(body, b"two");
    assert_ne!(next_etag.expect("updated etag"), etag);

    assert!(
        store.probe().await?.conditional_writes,
        "conditional writes are supported"
    );

    store.delete(&head).await?;
    assert!(store.get(&head).await?.is_none(), "deleted object is gone");
    // Deleting a missing object is idempotent.
    store.delete(&head).await?;
    Ok(())
}

fn s3_fixture_transport(fixture: &S3Fixture) -> Result<S3Transport> {
    S3Transport::new(&S3Config {
        endpoint: fixture.endpoint.clone(),
        region: "us-east-1".into(),
        bucket: "fixture-bucket".into(),
        access_key_id: "fixture-access".into(),
        secret_access_key: "fixture-secret".into(),
        session_token: None,
        prefix: "nested/test prefix".into(),
        path_style: true,
        allow_insecure_http: true,
    })
}

#[tokio::test]
async fn t_hc_02_conditional_read_write_contract_runs_on_s3_and_the_fake_relay() -> Result<()> {
    // The S3 fixture through the ObjectStore trait (S3 behavior unchanged).
    let fixture = s3_fixture(false).await;
    let s3 = s3_fixture_transport(&fixture)?;
    conditional_object_store_contract(&s3, "s3").await?;
    fixture.task.abort();

    let relay = fake_relay().await;
    let slot = ready_slot(&relay, TOKEN);
    let relay_store = relay_transport(&relay, slot.clone(), 4096);
    conditional_object_store_contract(&relay_store, "relay").await?;

    let probe = ObjectStore::probe(&relay_store).await?;
    assert_eq!(probe.max_object_bytes, Some(4096));
    assert_eq!(probe.max_account_bytes, Some(64 * 1024 * 1024));
    assert_eq!(probe.used_bytes, Some(0));

    // ConfigTransport forwards every method to its variant.
    let wrapped = ConfigTransport::Relay(relay_transport(&relay, slot, 4096));
    conditional_object_store_contract(&wrapped, "wrapped").await?;

    // Wire shape: bearer token, octet-stream uploads, conditional headers and
    // the relay's object route.
    let requests = relay.requests();
    let bearer = format!("Bearer {TOKEN}");
    let put_header = requests.iter().find(|request| {
        request.method == "PUT"
            && request.path
                == format!("/v1/vaults/{VAULT_ID}/{OBJECT_ROUTE_SEGMENT}/vault/relay/head")
    });
    let put_header = put_header.expect("relay head PUT");
    assert_eq!(put_header.header("authorization"), Some(bearer.as_str()));
    assert_eq!(
        put_header.header("content-type"),
        Some("application/octet-stream")
    );
    assert_eq!(put_header.header("if-none-match"), Some("*"));
    assert!(requests
        .iter()
        .any(|request| request.header("if-match") == Some("\"stale-etag\"")));
    assert!(requests
        .iter()
        .any(|request| request.method == "GET" && request.path == "/v1/vault/probe"));
    assert_eq!(relay.state.lock().unwrap().objects.len(), 0);
    Ok(())
}

#[tokio::test]
async fn t_hc_03_relay_status_mapping_keeps_error_text_clean() -> Result<()> {
    let relay = fake_relay().await;
    let slot = ready_slot(&relay, TOKEN);
    let transport = relay_transport(&relay, slot.clone(), 4096);

    // 401 → CONFIG_SYNC_AUTH_REQUIRED; the rejected epoch is recorded; no relay
    // message and no HTTP status phrase enters the error text.
    relay.set_next_status(
        401,
        r#"{"code":"RELAY_AUTH_REQUIRED","message":"token expired secret detail"}"#,
    );
    let error = transport.get("vault/x/head").await.unwrap_err();
    let text = error.to_string();
    assert!(text.starts_with("CONFIG_SYNC_AUTH_REQUIRED:"), "{text}");
    assert!(!text.contains("secret detail") && !text.contains("expired"));
    assert!(
        !text.contains("401") && !text.contains("Unauthorized") && !text.contains("authentication"),
        "{text}"
    );
    assert!(remote_error_requires_auth(&error));
    assert!(!remote_error_is_offline(&error));
    assert_eq!(slot.state(), AccountCredentialState::Rejected);
    let sent = relay.request_count();
    // The same epoch is never sent again.
    let repeat = transport.get("vault/x/head").await.unwrap_err();
    assert!(repeat.to_string().starts_with("CONFIG_SYNC_AUTH_REQUIRED:"));
    assert_eq!(
        relay.request_count(),
        sent,
        "a rejected epoch sends nothing"
    );

    // 403 → ordinary error carrying only the relay error code.
    let slot = ready_slot(&relay, OTHER_TOKEN);
    let transport = relay_transport(&relay, slot, 4096);
    relay.set_next_status(
        403,
        r#"{"code":"DEVICE_BLOCKED","message":"the device was blocked by an administrator"}"#,
    );
    let error = transport
        .put_if_none("vault/x/head", b"body".to_vec())
        .await
        .unwrap_err();
    let text = error.to_string();
    assert_eq!(
        text,
        "CONFIG_SYNC_REMOTE: relay refused the write: DEVICE_BLOCKED"
    );
    assert!(!text.contains("administrator"));
    assert!(!text.contains("403") && !text.contains("Forbidden"));
    assert!(!remote_error_requires_auth(&error));
    assert!(!remote_error_is_offline(&error));

    // A 403 body without a usable code carries no code at all.
    relay.set_next_status(403, r#"{"code":"bad code!","message":"secret"}"#);
    let error = transport
        .put_if_none("vault/x/head", b"body".to_vec())
        .await
        .unwrap_err();
    assert_eq!(
        error.to_string(),
        "CONFIG_SYNC_REMOTE: relay refused the write"
    );

    // 413 and 507 → VAULT_QUOTA_EXCEEDED.
    for status in [413u16, 507] {
        relay.set_next_status(
            status,
            r#"{"code":"VAULT_QUOTA_EXCEEDED","message":"quota"}"#,
        );
        let error = transport
            .put_if_none("vault/x/head", b"body".to_vec())
            .await
            .unwrap_err();
        assert!(
            error.to_string().starts_with("VAULT_QUOTA_EXCEEDED:"),
            "{error}"
        );
        assert!(!remote_error_is_offline(&error));
    }

    // 429 and 5xx keep S3's codes and wording so offline detection works.
    for (status, prefix) in [
        (429u16, "CONFIG_SYNC_RATE_LIMIT:"),
        (500, "CONFIG_SYNC_SERVER:"),
        (503, "CONFIG_SYNC_SERVER:"),
    ] {
        relay.set_next_status(
            status,
            r#"{"code":"RELAY_RATE_LIMITED","message":"slow down"}"#,
        );
        let error = transport.get("vault/x/head").await.unwrap_err();
        assert!(error.to_string().starts_with(prefix), "{error}");
        assert!(!error.to_string().contains("slow down"));
        assert!(remote_error_is_offline(&error), "{error}");
    }

    // Other unexpected statuses follow S3's existing handling.
    relay.set_next_status(400, r#"{"code":"RELAY_BAD_REQUEST","message":"malformed"}"#);
    let error = transport.get("vault/x/head").await.unwrap_err();
    assert!(
        error.to_string().starts_with("CONFIG_SYNC_REMOTE:"),
        "{error}"
    );
    relay.set_next_status(307, "");
    let error = transport.get("vault/x/head").await.unwrap_err();
    assert!(
        error.to_string().starts_with("CONFIG_SYNC_REDIRECT:"),
        "{error}"
    );

    // Connection failure keeps the offline-recognisable code.
    let closed = {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = Url::parse(&format!("http://{}", listener.local_addr().unwrap())).unwrap();
        drop(listener);
        origin
    };
    let offline = RelayTransport::new(
        closed,
        VAULT_ID.to_string(),
        ready_slot(&relay, "pra_offline_token"),
        4096,
    )?;
    let error = offline.get("vault/x/head").await.unwrap_err();
    assert!(
        error.to_string().starts_with("CONFIG_SYNC_NETWORK:"),
        "{error}"
    );
    assert!(remote_error_is_offline(&error));
    Ok(())
}

#[tokio::test]
async fn t_hc_03_invalid_paths_and_oversize_bodies_never_reach_the_relay() -> Result<()> {
    let relay = fake_relay().await;
    let slot = ready_slot(&relay, TOKEN);
    let transport = relay_transport(&relay, slot, 16);

    let longest = format!("vault/{}", "a".repeat(506));
    assert_eq!(longest.len(), 512);
    let invalid = [
        String::new(),
        "/leading".to_string(),
        "vault/../escape".to_string(),
        "vault/..".to_string(),
        "..".to_string(),
        "vault/with space".to_string(),
        "vault/with%2fslash".to_string(),
        "vault/with?query".to_string(),
        "vault/with#fragment".to_string(),
        "vault\\backslash".to_string(),
        "vault/non-ascii-é".to_string(),
        format!("{longest}a"),
    ];
    for path in &invalid {
        let error = transport.get(path).await.unwrap_err();
        assert!(
            error.to_string().starts_with("CONFIG_SYNC_INVALID:"),
            "get accepted {path:?}: {error}"
        );
        let error = transport
            .put_if_none(path, b"x".to_vec())
            .await
            .unwrap_err();
        assert!(
            error.to_string().starts_with("CONFIG_SYNC_INVALID:"),
            "put accepted {path:?}: {error}"
        );
        let error = transport.delete(path).await.unwrap_err();
        assert!(
            error.to_string().starts_with("CONFIG_SYNC_INVALID:"),
            "delete accepted {path:?}: {error}"
        );
    }
    let error = transport
        .put_if_match("vault/x/head", "", b"x".to_vec())
        .await
        .unwrap_err();
    assert!(error.to_string().starts_with("CONFIG_SYNC_INVALID:"));
    assert_eq!(
        relay.request_count(),
        0,
        "invalid input never reaches the relay"
    );

    // The longest valid path is sent, not refused.
    assert!(transport.get(&longest).await?.is_none());
    assert_eq!(relay.request_count(), 1);
    assert_eq!(
        relay.requests()[0].path,
        format!("/v1/vaults/{VAULT_ID}/{OBJECT_ROUTE_SEGMENT}/{longest}")
    );

    // Bodies over max_object_bytes are refused locally.
    let before = relay.request_count();
    let error = transport
        .put_if_none("vault/x/head", vec![0u8; 17])
        .await
        .unwrap_err();
    assert!(
        error.to_string().starts_with("VAULT_QUOTA_EXCEEDED:"),
        "{error}"
    );
    let error = transport
        .put_if_match("vault/x/head", "\"etag\"", vec![0u8; 17])
        .await
        .unwrap_err();
    assert!(
        error.to_string().starts_with("VAULT_QUOTA_EXCEEDED:"),
        "{error}"
    );
    assert_eq!(
        relay.request_count(),
        before,
        "an oversized body is never uploaded"
    );
    // A body at the limit is uploaded whole.
    assert!(transport.put_if_none("vault/x/head", vec![0u8; 16]).await?);
    assert_eq!(relay.request_count(), before + 1);
    assert_eq!(
        relay.requests().last().map(|request| request.body_len),
        Some(16)
    );
    Ok(())
}

#[tokio::test]
async fn t_hc_03_relay_etag_is_opaque_and_round_trips() -> Result<()> {
    let relay = fake_relay().await;
    let slot = ready_slot(&relay, TOKEN);
    let transport = relay_transport(&relay, slot, 4096);
    let path = "vault/x/head";
    assert!(transport.put_if_none(path, b"first".to_vec()).await?);
    let (_, etag) = transport.get(path).await?.expect("stored object");
    let etag = etag.expect("relay etag");
    assert!(
        transport
            .put_if_match(path, &etag, b"second".to_vec())
            .await?
    );
    // A tag S3's strong-ETag check would reject is still sent verbatim; the
    // relay decides whether it matches.
    assert!(
        !transport
            .put_if_match(path, "opaque-tag-1", b"third".to_vec())
            .await?
    );
    let requests = relay.requests();
    assert_eq!(
        requests
            .last()
            .and_then(|request| request.header("if-match"))
            .map(str::to_string),
        Some("opaque-tag-1".to_string())
    );
    Ok(())
}

#[tokio::test]
async fn t_hc_05_empty_slot_sends_nothing_and_401_stops_the_epoch() -> Result<()> {
    let relay = fake_relay().await;
    let slot = Arc::new(AccountCredentialSlot::new());
    let target = target(&relay);
    slot.bind(target.clone());
    relay.accept_token(TOKEN);
    relay.set_next_status(
        401,
        r#"{"code":"RELAY_AUTH_REQUIRED","message":"token expired"}"#,
    );
    let transport = relay_transport(&relay, slot.clone(), 4096);

    // Empty slot: no request leaves the process.
    let error = transport.get("vault/a/head").await.unwrap_err();
    assert!(error.to_string().starts_with("CONFIG_SYNC_AUTH_REQUIRED:"));
    assert_eq!(relay.request_count(), 0, "an empty slot sends nothing");

    // Main pushes a token: the first request is sent and gets 401.
    assert_eq!(slot.set_credentials(&target, TOKEN, 4_000_000_000)?, 1);
    let error = transport.get("vault/a/head").await.unwrap_err();
    assert!(error.to_string().starts_with("CONFIG_SYNC_AUTH_REQUIRED:"));
    assert_eq!(relay.request_count(), 1);
    assert_eq!(slot.state(), AccountCredentialState::Rejected);

    // The rejected epoch sends nothing more.
    let error = transport.get("vault/a/head").await.unwrap_err();
    assert!(error.to_string().starts_with("CONFIG_SYNC_AUTH_REQUIRED:"));
    assert_eq!(relay.request_count(), 1);

    // Main pushes a fresh token: the next request goes out at once.
    relay.accept_token(OTHER_TOKEN);
    assert_eq!(
        slot.set_credentials(&target, OTHER_TOKEN, 4_000_000_000)?,
        2
    );
    assert_eq!(slot.state(), AccountCredentialState::Ready);
    assert!(transport.get("vault/a/head").await?.is_none());
    assert_eq!(relay.request_count(), 2);
    assert_eq!(
        relay.requests()[1].header("authorization"),
        Some(format!("Bearer {OTHER_TOKEN}").as_str())
    );
    Ok(())
}

#[test]
fn t_hc_05_slot_epochs_bind_identity_and_born_rejected_token() {
    let slot = AccountCredentialSlot::new();
    assert_eq!(slot.state(), AccountCredentialState::Missing);
    assert!(slot.schedule_blocked());

    let target = CredentialTarget {
        relay_origin: "https://relay.example.test".into(),
        account_id: "account-a".into(),
        device_id: "device-a".into(),
    };
    // No configuration is bound yet, so nothing can match it.
    let error = slot
        .set_credentials(&target, "pra_token_1", 10_000)
        .unwrap_err();
    assert!(error.to_string().starts_with("CONFIG_SYNC_INVALID:"));
    assert_eq!(slot.state(), AccountCredentialState::Missing);

    slot.bind(target.clone());
    assert_eq!(
        slot.set_credentials(&target, "pra_token_1", 10_000)
            .unwrap(),
        1
    );
    assert_eq!(slot.state(), AccountCredentialState::Ready);
    assert!(!slot.schedule_blocked());
    let credential = slot.credential().expect("credential");
    assert_eq!(credential.access_token.as_str(), "pra_token_1");
    assert_eq!(credential.epoch, 1);

    // A push for another origin, account or device is refused; the slot stays.
    for other in [
        CredentialTarget {
            relay_origin: "https://other.example.test".into(),
            ..target.clone()
        },
        CredentialTarget {
            account_id: "account-b".into(),
            ..target.clone()
        },
        CredentialTarget {
            device_id: "device-b".into(),
            ..target.clone()
        },
    ] {
        let error = slot
            .set_credentials(&other, "pra_token_other", 20_000)
            .unwrap_err();
        assert!(error.to_string().starts_with("CONFIG_SYNC_INVALID:"));
        assert_eq!(slot.state(), AccountCredentialState::Ready);
    }
    // Tokens that cannot be a header value are refused too.
    for bad in ["", "with space", "line\nbreak"] {
        let error = slot.set_credentials(&target, bad, 20_000).unwrap_err();
        assert!(error.to_string().starts_with("CONFIG_SYNC_INVALID:"));
    }
    // The next accepted push is epoch 2.
    assert_eq!(
        slot.set_credentials(&target, "pra_token_2", 20_000)
            .unwrap(),
        2
    );

    // 401 rejects exactly the epoch that was sent.
    assert!(slot.record_rejected(2));
    assert_eq!(slot.state(), AccountCredentialState::Rejected);
    assert!(slot.schedule_blocked());
    assert!(slot.credential().is_err());
    // A stale 401 for an older epoch changes nothing.
    assert!(!slot.record_rejected(1));

    // Re-pushing the rejected token creates a born-rejected epoch.
    assert_eq!(
        slot.set_credentials(&target, "pra_token_2", 30_000)
            .unwrap(),
        3
    );
    assert_eq!(slot.state(), AccountCredentialState::Rejected);
    assert!(!slot.record_rejected(2));
    // A different token becomes usable again.
    assert_eq!(
        slot.set_credentials(&target, "pra_token_3", 30_000)
            .unwrap(),
        4
    );
    assert_eq!(slot.state(), AccountCredentialState::Ready);

    // Rebinding to another identity drops the credentials for the old one.
    let other = CredentialTarget {
        account_id: "account-b".into(),
        ..target.clone()
    };
    slot.bind(other.clone());
    assert_eq!(slot.state(), AccountCredentialState::Missing);
    assert_eq!(
        slot.set_credentials(&other, "pra_token_4", 30_000).unwrap(),
        5,
        "the epoch keeps rising across identities"
    );
    slot.clear();
    assert_eq!(slot.state(), AccountCredentialState::Missing);
    assert!(slot.credential().is_err());
}

#[test]
fn t_hc_05_expiry_reminder_restart_and_redacted_debug() -> Result<()> {
    let directory = tempfile::tempdir()?;
    let state = AppState::open(directory.path())?;
    // A fresh host-core process starts with an empty slot (§6.6).
    assert_eq!(
        state.config_sync_credentials.state(),
        AccountCredentialState::Missing
    );
    assert!(state.config_sync_credentials.schedule_blocked());
    drop(state);

    let slot = AccountCredentialSlot::new();
    let target = CredentialTarget {
        relay_origin: "https://relay.example.test".into(),
        account_id: "account-a".into(),
        device_id: "device-a".into(),
    };
    slot.bind(target.clone());
    slot.set_credentials(&target, "pra_supersecrettoken", 1_000)?;

    // §6.6: credentialsExpiring is true only when less than 60 seconds remain.
    assert!(!slot.credentials_expiring(939));
    assert!(!slot.credentials_expiring(940));
    assert!(slot.credentials_expiring(941));
    assert!(slot.credentials_expiring(10_000));

    // Debug output never carries the token.
    let debug = format!("{slot:?}");
    assert!(!debug.contains("pra_supersecrettoken"), "{debug}");
    assert!(debug.contains("<redacted>"), "{debug}");
    Ok(())
}
