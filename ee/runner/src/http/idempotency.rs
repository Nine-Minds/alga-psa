use crate::models::{ExecuteRequest, ExecuteResponse};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

const CAPACITY: usize = 1024;
const TTL: Duration = Duration::from_secs(300);
const MAX_REPLAY_BYTES: usize = 64 * 1024;

type Entries = Arc<Mutex<HashMap<[u8; 32], Entry>>>;

#[derive(Clone, Default)]
pub struct Store(Entries);

struct Entry {
    fingerprint: [u8; 32],
    expires: Instant,
    response: Option<ExecuteResponse>,
}

pub enum Claim {
    Execute(Reservation),
    Replay(ExecuteResponse),
    Conflict,
    Full,
}

pub struct Reservation {
    entries: Entries,
    scope: [u8; 32],
    complete: bool,
}

impl Store {
    pub fn claim(&self, key: &str, request: &ExecuteRequest) -> Claim {
        let context = &request.context;
        let scope = digest(serde_json::json!([
            context.tenant_id,
            context.extension_id,
            context.install_id,
            context.version_id,
            "/v1/execute",
            key
        ]));
        let fingerprint = fingerprint(request);
        let now = Instant::now();
        let mut map = self.0.lock().expect("idempotency lock");
        map.retain(|_, entry| entry.response.is_none() || entry.expires > now);
        if let Some(entry) = map.get(&scope) {
            return match &entry.response {
                Some(response) if entry.fingerprint == fingerprint => {
                    Claim::Replay(response.clone())
                }
                _ => Claim::Conflict,
            };
        }
        if map.len() >= CAPACITY {
            if let Some(oldest) = map
                .iter()
                .filter(|(_, e)| e.response.is_some())
                .min_by_key(|(_, e)| e.expires)
                .map(|(k, _)| *k)
            {
                map.remove(&oldest);
            } else {
                return Claim::Full;
            }
        }
        map.insert(
            scope,
            Entry {
                fingerprint,
                expires: now + TTL,
                response: None,
            },
        );
        Claim::Execute(Reservation {
            entries: self.0.clone(),
            scope,
            complete: false,
        })
    }
}

impl Reservation {
    pub fn cache(mut self, response: &ExecuteResponse) {
        if !(200..400).contains(&response.status)
            || response.error.is_some()
            || serde_json::to_vec(response).map_or(true, |data| data.len() > MAX_REPLAY_BYTES)
        {
            return;
        }
        let mut entries = self.entries.lock().expect("idempotency lock");
        if let Some(entry) = entries.get_mut(&self.scope) {
            entry.response = Some(response.clone());
            entry.expires = Instant::now() + TTL;
            self.complete = true;
        }
    }
}

impl Drop for Reservation {
    fn drop(&mut self) {
        if !self.complete {
            self.entries
                .lock()
                .expect("idempotency lock")
                .remove(&self.scope);
        }
    }
}

fn digest(mut value: serde_json::Value) -> [u8; 32] {
    value.sort_all_objects();
    Sha256::digest(serde_json::to_vec(&value).expect("serialize request value")).into()
}

fn fingerprint(request: &ExecuteRequest) -> [u8; 32] {
    let mut request = request.clone();
    request.context.request_id = None;
    request.http.headers.remove("x-request-id");
    request.http.headers.remove("x-idempotency-key");
    request.providers.sort_unstable();
    digest(serde_json::to_value(request).expect("serialize execute request"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn request() -> ExecuteRequest {
        serde_json::from_value(json!({
            "context": { "tenant_id":"tenant-a", "extension_id":"extension", "install_id":"install", "version_id":"version", "content_hash":"hash" },
            "http": { "method":"POST", "path":"/route", "query":{"a":"1"}, "body_b64":"YQ==" },
            "providers":["logging"],
            "user": { "user_id":"user", "user_email":"user@example.test", "user_name":"User", "user_type":"internal" }
        })).unwrap()
    }

    fn ok() -> ExecuteResponse {
        ExecuteResponse {
            status: 200,
            headers: Default::default(),
            body_b64: Some("YQ==".into()),
            error: None,
        }
    }

    #[test]
    fn replays_identical_requests_and_conflicts_on_each_changed_dimension() {
        let store = Store::default();
        let original = request();
        let Claim::Execute(entry) = store.claim("key", &original) else {
            panic!("new scope")
        };
        assert!(matches!(store.claim("key", &original), Claim::Conflict));
        entry.cache(&ok());
        assert!(matches!(store.claim("key", &original), Claim::Replay(_)));

        for pointer in [
            "/http/method",
            "/http/path",
            "/http/query/a",
            "/context/content_hash",
            "/http/body_b64",
            "/user/user_id",
            "/providers/0",
        ] {
            let mut changed = serde_json::to_value(&original).unwrap();
            *changed.pointer_mut(pointer).unwrap() = json!("changed");
            let changed = serde_json::from_value(changed).unwrap();
            assert!(
                matches!(store.claim("key", &changed), Claim::Conflict),
                "{pointer}"
            );
        }
        for pointer in [
            "/context/tenant_id",
            "/context/extension_id",
            "/context/install_id",
            "/context/version_id",
        ] {
            let mut changed = serde_json::to_value(&original).unwrap();
            *changed.pointer_mut(pointer).unwrap() = json!("changed");
            let changed = serde_json::from_value(changed).unwrap();
            assert!(
                matches!(store.claim("key", &changed), Claim::Execute(_)),
                "{pointer}"
            );
            assert_ne!(fingerprint(&original), fingerprint(&changed));
        }
    }

    #[test]
    fn expires_and_bounds_entries_and_drops_errors() {
        let store = Store::default();
        let request = request();
        let Claim::Execute(entry) = store.claim("key", &request) else {
            panic!("new scope")
        };
        entry.cache(&ExecuteResponse {
            status: 503,
            ..ok()
        });
        assert!(store.0.lock().unwrap().is_empty());
        let Claim::Execute(entry) = store.claim("key", &request) else {
            panic!("discarded error")
        };
        entry.cache(&ok());
        for entry in store.0.lock().unwrap().values_mut() {
            entry.expires = Instant::now();
        }
        assert!(matches!(store.claim("key", &request), Claim::Execute(_)));

        for i in 0..CAPACITY + 2 {
            let Claim::Execute(entry) = store.claim(&i.to_string(), &request) else {
                panic!("bounded eviction")
            };
            entry.cache(&ok());
        }
        assert_eq!(store.0.lock().unwrap().len(), CAPACITY);
    }
}
