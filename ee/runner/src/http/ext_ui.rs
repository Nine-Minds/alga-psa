use std::path::PathBuf;
use std::sync::Arc;
use std::time::Instant;

use axum::{
    extract::{Path as AxPath, Query, State},
    http::{header, HeaderMap, HeaderValue, StatusCode},
    response::IntoResponse,
    Json,
};
use once_cell::sync::Lazy;
use serde::Deserialize;
use std::io::ErrorKind;
use tokio::fs;
use tracing::info;
use url::Url;

use crate::cache::fs as cache_fs;
use crate::engine::loader::ensure_bundle_cached;
use crate::registry::client::RegistryClient;
use crate::util::{
    errors::IntegrityError, etag::etag_for_file, mime::content_type_for, path_sanitize,
};
use reqwest::Client as HttpClient;

static TENANT_HINTS: Lazy<moka::future::Cache<(String, String), String>> = Lazy::new(|| {
    moka::future::Cache::builder()
        .max_capacity(2048)
        .time_to_live(std::time::Duration::from_secs(300))
        .build()
});

#[derive(Clone)]
pub struct AppState {
    // Existing runner state (idempotency etc.) is defined in server.rs; this is a mirror of fields we need here.
    pub registry: Arc<dyn RegistryClient + Send + Sync>,
    pub cache_root: PathBuf,
    pub bundle_store_base: Url,
    pub max_file_bytes: Option<u64>,
}

#[derive(Deserialize)]
pub struct UiQuery {
    // SPA hydration supports ?path=/client-route; not used for file resolution, only passthrough.
    pub path: Option<String>,
    // Optional tenant id (provided by root dispatcher redirect)
    pub tenant: Option<String>,
}

#[derive(Deserialize, serde::Serialize)]
pub struct WarmupReq {
    pub content_hash: String,
    #[serde(default)]
    pub tenant_id: Option<String>,
    #[serde(default)]
    pub extension_id: Option<String>,
}

#[axum::debug_handler]
/// GET /ext-ui/:extensionId/:contentHash/*path
/// Validates the installation and serves content-addressed files with versioned revalidation.
pub async fn handle_get(
    AxPath((extension_id, content_hash, path_tail)): AxPath<(String, String, String)>,
    Query(query): Query<UiQuery>,
    headers: HeaderMap,
    State(state): State<AppState>,
) -> impl IntoResponse {
    let started = Instant::now();
    let req_id = headers
        .get("x-request-id")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let tenant_id = headers
        .get("x-tenant-id")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    let host = headers
        .get(axum::http::header::HOST)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();

    tracing::info!(
        request_id=%req_id,
        host=%host,
        extension=%extension_id,
        content_hash=%content_hash,
        has_tenant=%(!tenant_id.is_empty()),
        "ext_ui request start"
    );

    if !super::server::uuid_shape(&extension_id) {
        return StatusCode::BAD_REQUEST.into_response();
    }

    // Normalize content hash: require sha256:<hex> form
    let hash_hex = match normalize_hash(&content_hash) {
        Ok(h) => h,
        Err(e) => {
            tracing::warn!(request_id=%req_id, err=%e.to_string(), "bad content hash");
            return (StatusCode::BAD_REQUEST, "invalid content hash").into_response();
        }
    };

    // A tenant hint selects which install to check. The registry authorizes every lookup.
    let hint_key = (extension_id.clone(), hash_hex.clone());
    let mut tenant = query.tenant.unwrap_or_else(|| tenant_id.clone());
    if tenant.is_empty() {
        tenant = TENANT_HINTS.get(&hint_key).await.unwrap_or_default();
    }
    if tenant.is_empty() {
        if let Ok(base) = std::env::var("REGISTRY_BASE_URL") {
            if let Ok(mut u) = Url::parse(&base) {
                u.set_path("api/installs/lookup-by-host");
                let now_ms = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_millis())
                    .unwrap_or(0);
                u.query_pairs_mut()
                    .append_pair("host", host.split(':').next().unwrap_or(""))
                    .append_pair("ts", &now_ms.to_string());
                if let Ok(http) = HttpClient::builder()
                    .redirect(reqwest::redirect::Policy::none())
                    .build()
                {
                    let mut rb = http.get(u.clone());
                    if let Some(k) = crate::secrets::load_alga_auth_key().await {
                        if !k.is_empty() {
                            rb = rb.header("x-api-key", k);
                        }
                    }
                    if let Ok(resp) = rb.timeout(std::time::Duration::from_secs(2)).send().await {
                        let code = resp.status().as_u16();
                        if code >= 200 && code < 300 {
                            match resp.text().await {
                                Ok(txt) => {
                                    if let Ok(json) =
                                        serde_json::from_str::<serde_json::Value>(&txt)
                                    {
                                        if let Some(t) =
                                            json.get("tenant_id").and_then(|v| v.as_str())
                                        {
                                            tenant = t.to_string();
                                        }
                                    }
                                }
                                Err(e) => {
                                    tracing::warn!(err=%e.to_string(), "failed to read fallback lookup body");
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    if !super::server::uuid_shape(&tenant) {
        return StatusCode::BAD_REQUEST.into_response();
    }
    if !matches!(
        state
            .registry
            .validate_install(&tenant, &extension_id, &format!("sha256:{hash_hex}"))
            .await,
        Ok(true)
    ) {
        return StatusCode::NOT_FOUND.into_response();
    }
    TENANT_HINTS.insert(hint_key, tenant.clone()).await;

    // Ensure UI cache is present (first touch may download+extract)
    let exists = cache_fs::exists_ui_index(&state.cache_root, &hash_hex);
    tracing::info!(request_id=%req_id, hash=%hash_hex, cache_index_exists=%exists, "ui cache check");
    if !exists {
        tracing::info!(request_id=%req_id, hash=%hash_hex, "ui cache ensure start");
        let obj_key = format!(
            "tenants/{}/extensions/{}/sha256/{}/bundle.tar.zst",
            tenant, extension_id, hash_hex
        );
        if let Err(e) = ensure_bundle_cached(
            &state.bundle_store_base,
            &state.cache_root,
            &obj_key,
            &hash_hex,
        )
        .await
        {
            if let Some(IntegrityError::ArchiveHashMismatch {
                expected_hex,
                computed_hex,
            }) = e.downcast_ref::<IntegrityError>()
            {
                tracing::error!(
                    request_id=%req_id,
                    tenant=%tenant_id,
                    extension=%extension_id,
                    expected_hash=%expected_hex,
                    computed_hash=%computed_hex,
                    integrity_archive_sha256_ok=%false,
                    "archive hash mismatch on fetch"
                );
                let body = Json(serde_json::json!({ "code": "archive_hash_mismatch" }));
                return (StatusCode::BAD_GATEWAY, body).into_response();
            }
            tracing::error!(
                request_id=%req_id,
                tenant=%tenant_id,
                extension=%extension_id,
                hash=%hash_hex,
                err=%e.to_string(),
                integrity_archive_sha256_ok=%true,
                "ui cache ensure failed"
            );
            let body = Json(serde_json::json!({ "code": "extract_failed" }));
            return (StatusCode::INTERNAL_SERVER_ERROR, body).into_response();
        }
        tracing::info!(request_id=%req_id, hash=%hash_hex, "ui cache ensure ok");
    }

    // Sanitize the requested path; empty means root (index.html)
    let sanitized = match path_sanitize::sanitize(&path_tail) {
        Ok(p) => p,
        Err(_) => return (StatusCode::BAD_REQUEST, "invalid path").into_response(),
    };

    let ui_root = cache_fs::ui_cache_dir(&state.cache_root, &hash_hex);
    let mut file_path = ui_root.join(&sanitized);

    // If empty or path doesn't exist or is a directory, serve index.html (SPA fallback)
    let mut use_index = sanitized.as_os_str().is_empty();
    if !use_index {
        match fs::metadata(&file_path).await {
            Ok(meta) => {
                if meta.is_dir() {
                    use_index = true;
                }
            }
            Err(_) => {
                // Not found - SPA fallback
                use_index = true;
            }
        }
    }
    if use_index {
        file_path = ui_root.join("index.html");
    }

    // Existence + max size enforcement
    match fs::metadata(&file_path).await {
        Ok(meta) => {
            if let Some(max) = state.max_file_bytes {
                if meta.len() > max {
                    return (StatusCode::PAYLOAD_TOO_LARGE, "asset too large").into_response();
                }
            }
        }
        Err(e) => {
            return match e.kind() {
                ErrorKind::NotFound => StatusCode::NOT_FOUND.into_response(),
                _ => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
            };
        }
    }

    let etag = match etag_for_file(&file_path).await {
        Ok(tag) => format!(
            "{}ui1-{}{}",
            char::from(34),
            tag.trim_matches(char::from(34)),
            char::from(34)
        ),
        Err(_) => return StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    };
    let mut h = HeaderMap::new();
    h.insert(
        header::ETAG,
        HeaderValue::from_str(&etag).expect("valid file ETag"),
    );
    h.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, no-cache"),
    );
    h.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    h.insert(header::CONTENT_SECURITY_POLICY, csp_header_value());
    h.insert(
        header::ACCESS_CONTROL_ALLOW_ORIGIN,
        HeaderValue::from_static("*"),
    );
    if headers
        .get(header::IF_NONE_MATCH)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|value| etag_match(value, &etag))
    {
        return (StatusCode::NOT_MODIFIED, h, ()).into_response();
    }

    let data = match fs::read(&file_path).await {
        Ok(b) => b,
        Err(_) => return StatusCode::NOT_FOUND.into_response(),
    };
    h.insert(header::CONTENT_TYPE, content_type_for(&file_path));
    h.insert(
        header::CONTENT_LENGTH,
        HeaderValue::from_str(&data.len().to_string()).expect("valid size"),
    );

    // Structured trace
    let dur_ms = started.elapsed().as_millis() as u64;
    let body_len = data.len();
    info!(
        request_id=%req_id,
        tenant=%tenant_id,
        extension=%extension_id,
        content_hash=%content_hash,
        file_path=%file_path.to_string_lossy(),
        status=200,
        duration_ms=%dur_ms,
        bytes=body_len,
        cache_status=%(if use_index { "spa-fallback" } else { "hit" }),
        "ext_ui serve"
    );

    (h, data).into_response()
}

/// POST /warmup { content_hash }
/// Ensures the UI cache for this bundle is extracted.
#[axum::debug_handler]
pub async fn warmup(
    State(state): State<AppState>,
    Json(req): Json<WarmupReq>,
) -> impl IntoResponse {
    let (Some(tenant), Some(extension)) = (req.tenant_id, req.extension_id) else {
        return StatusCode::BAD_REQUEST;
    };
    let Ok(hash) = normalize_hash(&req.content_hash) else {
        return StatusCode::BAD_REQUEST;
    };
    if !super::server::uuid_shape(&tenant) || !super::server::uuid_shape(&extension) {
        return StatusCode::BAD_REQUEST;
    }
    if !matches!(
        state
            .registry
            .validate_install(&tenant, &extension, &format!("sha256:{hash}"))
            .await,
        Ok(true)
    ) {
        return StatusCode::NOT_FOUND;
    }
    let key = format!("tenants/{tenant}/extensions/{extension}/sha256/{hash}/bundle.tar.zst");
    match ensure_bundle_cached(&state.bundle_store_base, &state.cache_root, &key, &hash).await {
        Ok(_) => StatusCode::NO_CONTENT,
        Err(_) => StatusCode::BAD_GATEWAY,
    }
}

const DEFAULT_CSP: &str = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'";

/// CSP for extension HTML documents. EXT_UI_CONTENT_SECURITY_POLICY replaces the
/// whole policy; EXT_UI_FRAME_ANCESTORS appends a frame-ancestors directive
/// (e.g. the embedding app origin) to the default policy.
fn csp_header_value() -> HeaderValue {
    let policy = match std::env::var("EXT_UI_CONTENT_SECURITY_POLICY") {
        Ok(v) if !v.trim().is_empty() => v.trim().to_string(),
        _ => match std::env::var("EXT_UI_FRAME_ANCESTORS") {
            Ok(v) if !v.trim().is_empty() => {
                format!("{}; frame-ancestors {}", DEFAULT_CSP, v.trim())
            }
            _ => DEFAULT_CSP.to_string(),
        },
    };
    let sanitized = policy
        .split(',')
        .map(|policy| {
            policy
                .split(';')
                .filter(|directive| {
                    !directive
                        .split_whitespace()
                        .next()
                        .is_some_and(|name| name.eq_ignore_ascii_case("sandbox"))
                })
                .collect::<Vec<_>>()
                .join(";")
        })
        .collect::<Vec<_>>()
        .join(",");
    // A separate policy is always enforced, even if an override contains multiple policies.
    let policy = format!("{sanitized}, sandbox allow-scripts allow-forms allow-popups");
    HeaderValue::from_str(&policy).unwrap_or_else(|_| {
        HeaderValue::from_static("sandbox allow-scripts allow-forms allow-popups")
    })
}

pub(super) fn normalize_hash(content_hash: &str) -> anyhow::Result<String> {
    let hex = content_hash
        .strip_prefix("sha256:")
        .or_else(|| content_hash.strip_prefix("sha256-ui1:"))
        .ok_or_else(|| anyhow::anyhow!("missing sha256: prefix"))?;
    if hex.len() != 64 || !hex.chars().all(|c| c.is_ascii_hexdigit()) {
        anyhow::bail!("invalid sha256 hex");
    }
    Ok(hex.to_lowercase())
}

fn etag_match(inm_header: &str, etag: &str) -> bool {
    // Simple exact match against a possible list (comma separated ETags)
    inm_header
        .split(',')
        .map(|s| s.trim())
        .any(|candidate| candidate == "*" || candidate == etag)
}
