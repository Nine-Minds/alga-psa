use axum::{
    routing::{get, post},
    Json, Router,
};
use base64::Engine;
use reqwest::{Client, StatusCode};
use serde_json::{json, Value};
use serial_test::serial;
use sha2::{Digest, Sha256};
use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Arc,
};
use std::time::Duration;
use tokio::net::TcpListener;

const TENANT: &str = "00000000-0000-4000-8000-000000000001";
const OTHER_TENANT: &str = "00000000-0000-4000-8000-000000000005";
const EXTENSION: &str = "00000000-0000-4000-8000-000000000002";
const INSTALL: &str = "00000000-0000-4000-8000-000000000003";
const VERSION: &str = "00000000-0000-4000-8000-000000000004";

#[tokio::test]
#[serial]
async fn route_authentication_precedes_execution_authority_and_cache() -> anyhow::Result<()> {
    let _ = tracing_subscriber::fmt()
        .with_env_filter("warn,alga_ext_runner=info")
        .with_test_writer()
        .try_init();
    let dir = tempfile::tempdir()?;
    let mut tar = tar::Builder::new(Vec::new());
    for (path, data) in [
        (
            "dist/main.wasm",
            include_bytes!("fixtures/dynamic_component/component.wasm").as_slice(),
        ),
        (
            "ui/index.html",
            b"<!doctype html><title>fixture</title>".as_slice(),
        ),
    ] {
        let mut header = tar::Header::new_gnu();
        header.set_size(data.len() as u64);
        header.set_mode(0o644);
        header.set_cksum();
        tar.append_data(&mut header, path, data)?;
    }
    let bundle = zstd::stream::encode_all(tar.into_inner()?.as_slice(), 1)?;
    let hex = hex::encode(Sha256::digest(&bundle));
    let hash = format!("sha256:{hex}");
    for tenant in [TENANT, OTHER_TENANT] {
        let path = dir.path().join(format!(
            "tenants/{tenant}/extensions/{EXTENSION}/sha256/{hex}"
        ));
        std::fs::create_dir_all(&path)?;
        std::fs::write(path.join("bundle.tar.zst"), &bundle)?;
    }
    let token = format!("runner-test-{}", rand::random::<u128>());
    let calls = Arc::new(AtomicUsize::new(0));
    let registry = TcpListener::bind("127.0.0.1:0").await?;
    let registry_base = format!("http://{}", registry.local_addr()?);
    let authority = json!({
        "tenantId":TENANT, "registryId":EXTENSION,"installId":INSTALL, "versionId":VERSION,
        "contentHash":hash,"providers":[],"config":{},"limits":{"timeout_ms":30000,"memory_mb":256}
    });
    let token_for_registry = token.clone();
    let validation_hash = hash.clone();
    let lookup_hash = hash.clone();
    let calls_for_registry = calls.clone();
    let registry_app = Router::new()
        .route("/api/installs/validate", get(move |axum::extract::Query(params): axum::extract::Query<std::collections::HashMap<String, String>>| {
            let expected = validation_hash.clone();
            async move {
                Json(json!({"valid": params.get("hash") == Some(&expected) && params.get("extension").is_some_and(|ext| ext == EXTENSION)
                    && params.get("tenant").is_some_and(|tenant| tenant == TENANT || tenant == OTHER_TENANT)}))
            }
        }))
        .route("/api/installs/lookup-by-host", get(move || {
            let lookup_hash = lookup_hash.clone();
            async move { Json(json!({ "tenant_id":TENANT,"extension_id":EXTENSION,"content_hash":lookup_hash })) }
        }))
        .route("/api/internal/ext-runner/install-config", post(move |headers: axum::http::HeaderMap, Json(body): Json<Value>| {
            let mut authority = authority.clone();
            let token = token_for_registry.clone();
            let calls = calls_for_registry.clone();
            async move {
                assert_eq!(headers["x-runner-service-token"], token);
                calls.fetch_add(1, Ordering::SeqCst);
                if body["installId"] != INSTALL || (!body["actor"].is_null() && body["actor"]["clientId"] != TENANT) {
                    return (StatusCode::NOT_FOUND, Json(json!({})));
                }
                authority["tenantId"] = body["tenantId"].clone();
                (StatusCode::OK, Json(authority))
            }
        }))
        .fallback_service(tower_http::services::ServeDir::new(dir.path()));
    let fixture = tokio::spawn(async move { axum::serve(registry, registry_app).await.unwrap() });

    let port = TcpListener::bind("127.0.0.1:0").await?.local_addr()?.port();
    let cache = tempfile::tempdir()?;
    std::env::set_var("PORT", port.to_string());
    std::env::set_var("EXT_CACHE_ROOT", cache.path());
    std::env::set_var("REGISTRY_BASE_URL", &registry_base);
    std::env::set_var("BUNDLE_STORE_BASE", &registry_base);
    std::env::set_var("ALGA_AUTH_KEY", "fixture-registry-key");
    std::env::set_var("RUNNER_SERVICE_TOKEN", "local-runner-key");
    assert!(alga_ext_runner::http::server::run().await.is_err());
    std::env::remove_var("RUNNER_SERVICE_TOKEN");
    std::env::set_var("RUNNER_SERVICE_TOKEN_FILE", cache.path().join("missing"));
    assert!(alga_ext_runner::http::server::run().await.is_err());
    std::env::set_var("RUNNER_SERVICE_TOKEN", &token);
    let runner = tokio::spawn(alga_ext_runner::http::server::run());
    let client = Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(120))
        .build()?;
    let base = format!("http://127.0.0.1:{port}");
    for _ in 0..100 {
        if client
            .get(format!("{base}/healthz"))
            .send()
            .await
            .is_ok_and(|r| r.status().is_success())
        {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(
        client.get(format!("{base}/healthz")).send().await?.status(),
        StatusCode::OK
    );
    let root = client.get(format!("{base}/")).send().await?;
    assert_eq!(root.status(), StatusCode::TEMPORARY_REDIRECT);
    assert!(root.headers()["location"]
        .to_str()?
        .starts_with(&format!("/ext-ui/{EXTENSION}/sha256-ui1:")));
    for route in ["/v1/execute", "/warmup", "/unregistered"] {
        assert_eq!(
            client.post(format!("{base}{route}")).send().await?.status(),
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(
            client
                .post(format!("{base}{route}"))
                .header("x-runner-service-token", "wrong")
                .send()
                .await?
                .status(),
            StatusCode::UNAUTHORIZED
        );
    }
    assert_eq!(
        client
            .post(format!("{base}/warmup"))
            .header("x-runner-service-token", &token)
            .json(&json!({ "content_hash": hash }))
            .send()
            .await?
            .status(),
        StatusCode::BAD_REQUEST
    );

    let asset = client
        .get(format!(
            "{base}/ext-ui/{EXTENSION}/sha256-ui1:{hex}/index.html?tenant={TENANT}"
        ))
        .send()
        .await?;
    assert_eq!(asset.status(), StatusCode::OK);
    assert_eq!(asset.headers()["x-content-type-options"], "nosniff");
    let warm = client
        .post(format!("{base}/warmup"))
        .header("x-runner-service-token", &token)
        .json(&json!({ "content_hash": hash, "tenant_id": TENANT, "extension_id": EXTENSION }))
        .send()
        .await?;
    assert_eq!(warm.status(), StatusCode::NO_CONTENT);

    let body = json!({
        "context": { "tenant_id":TENANT,"extension_id":EXTENSION,"install_id":INSTALL,"content_hash":hash,"version_id":VERSION },
        "http":{"method":"POST","path":"/dynamic/echo","query":{"foo":"bar"},"body_b64":"e30="},
        "providers":["ungranted-provider"],
        "limits":{"memory_mb":1}
    });
    let execute = |tenant: &str, body: Value| {
        client
            .post(format!("{base}/v1/execute"))
            .header("x-runner-service-token", &token)
            .header("x-alga-tenant", tenant)
            .header("x-alga-extension", EXTENSION)
            .header("x-idempotency-key", "sample-key")
            .json(&body)
    };
    let mut inconsistent = body.clone();
    inconsistent["context"]["tenant_id"] = json!(EXTENSION);
    assert_eq!(
        execute(TENANT, inconsistent).send().await?.status(),
        StatusCode::BAD_REQUEST
    );
    assert_eq!(calls.load(Ordering::SeqCst), 0);
    for field in ["version_id", "content_hash", "install_id"] {
        let mut inconsistent = body.clone();
        inconsistent["context"][field] = json!(TENANT);
        assert!(matches!(
            execute(TENANT, inconsistent).send().await?.status(),
            StatusCode::BAD_REQUEST | StatusCode::NOT_FOUND
        ));
    }
    assert_eq!(calls.load(Ordering::SeqCst), 3);
    let run = execute(TENANT, body.clone())
        .send()
        .await?
        .json::<Value>()
        .await?;
    assert_eq!(run["status"], 200);
    assert_eq!(run["headers"]["x-generated-by"], "js-component");
    let cached = execute(TENANT, body.clone())
        .send()
        .await?
        .json::<Value>()
        .await?;
    assert_eq!(cached, run);
    let mut invalid_actor = body.clone();
    invalid_actor["user"] = json!({
        "user_id": TENANT, "user_type": "client", "user_name": "Client user",
        "user_email": "client@example.test", "client_id": OTHER_TENANT,
    });
    assert_eq!(
        execute(TENANT, invalid_actor).send().await?.status(),
        StatusCode::NOT_FOUND
    );
    let count = calls.load(Ordering::SeqCst);
    let unauthenticated = client
        .post(format!("{base}/v1/execute"))
        .header("x-idempotency-key", "sample-key")
        .header("x-alga-tenant", TENANT)
        .header("x-alga-extension", EXTENSION)
        .json(&body)
        .send()
        .await?;
    assert_eq!(unauthenticated.status(), StatusCode::UNAUTHORIZED);
    let mut other = body.clone();
    other["context"]["tenant_id"] = json!(OTHER_TENANT);
    assert_eq!(
        execute(TENANT, other.clone()).send().await?.status(),
        StatusCode::BAD_REQUEST
    );
    assert_eq!(calls.load(Ordering::SeqCst), count);
    let other_run = execute(OTHER_TENANT, other)
        .send()
        .await?
        .json::<Value>()
        .await?;
    assert_eq!(other_run["status"], 200);
    let other_body: Value = serde_json::from_slice(
        &base64::engine::general_purpose::STANDARD
            .decode(other_run["body_b64"].as_str().expect("fixture body"))?,
    )?;
    assert_eq!(other_body["tenantId"], OTHER_TENANT);
    assert_ne!(other_run["body_b64"], run["body_b64"]);
    let mut changed = body;
    changed["http"]["query"]["foo"] = json!("another");
    assert_eq!(
        execute(TENANT, changed).send().await?.status(),
        StatusCode::CONFLICT
    );
    fixture.abort();
    runner.abort();
    Ok(())
}
