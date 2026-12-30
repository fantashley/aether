//! matrix-sdk-crypto's own storage tests, on the bridge over SQLite.
use matrix_sdk_crypto::{cryptostore_integration_tests, cryptostore_integration_tests_time};
use matrix_sdk_sqlite::SqliteCryptoStore;
use std::sync::LazyLock;
use tempfile::{TempDir, tempdir};
use wire::{BridgeStore, Transport, serve};
static TMP: LazyLock<TempDir> = LazyLock::new(|| tempdir().unwrap());
#[derive(Debug)]
struct Local(SqliteCryptoStore);
#[async_trait::async_trait]
impl Transport for Local {
    async fn call(&self, req: Vec<u8>) -> Result<Vec<u8>, String> {
        Ok(serve(&self.0, &req).await)
    }
}
async fn get_store(name: &str, pass: Option<&str>, clear: bool) -> BridgeStore<Local> {
    let p = TMP.path().join(name);
    if clear { let _ = std::fs::remove_dir_all(&p); }
    BridgeStore::new(Local(SqliteCryptoStore::open(p.to_str().unwrap(), pass.or(Some("x"))).await.unwrap()))
}
cryptostore_integration_tests!();
cryptostore_integration_tests_time!();
