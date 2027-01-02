//! matrix-sdk-crypto's own storage tests, on the bridge over SQLite.
use std::sync::{
    LazyLock,
    atomic::{AtomicUsize, Ordering},
};

use crypto_wire::{BUILD, BridgeStore, Transport, serve};
use matrix_sdk_crypto::{
    cryptostore_integration_tests, cryptostore_integration_tests_time, store::CryptoStore,
};
use matrix_sdk_sqlite::SqliteCryptoStore;
use tempfile::{TempDir, tempdir};

static TMP: LazyLock<TempDir> = LazyLock::new(|| tempdir().unwrap());

#[derive(Debug)]
struct Local(SqliteCryptoStore);

#[async_trait::async_trait]
impl Transport for Local {
    async fn call(&self, req: Vec<u8>) -> Result<Vec<u8>, String> {
        Ok(serve(&self.0, &req).await)
    }
}

async fn sqlite(name: &str, pass: Option<&str>) -> SqliteCryptoStore {
    SqliteCryptoStore::open(TMP.path().join(name), pass.or(Some("x")))
        .await
        .unwrap()
}

async fn get_store(name: &str, pass: Option<&str>, clear: bool) -> BridgeStore<Local> {
    if clear {
        let _ = std::fs::remove_dir_all(TMP.path().join(name));
    }
    BridgeStore::new(Local(sqlite(name, pass).await))
}

cryptostore_integration_tests!();
cryptostore_integration_tests_time!();

/// Changes each request on its way, and counts the failures it's told of.
#[derive(Debug)]
struct Changed(SqliteCryptoStore, fn(&mut Vec<u8>), &'static AtomicUsize);

#[async_trait::async_trait]
impl Transport for Changed {
    async fn call(&self, mut req: Vec<u8>) -> Result<Vec<u8>, String> {
        self.1(&mut req);
        Ok(serve(&self.0, &req).await)
    }
    fn failed(&self) {
        self.2.fetch_add(1, Ordering::SeqCst);
    }
}

#[tokio::test]
async fn refuses_a_page_built_from_another_source() {
    static FAILED: AtomicUsize = AtomicUsize::new(0);
    let s = BridgeStore::new(Changed(
        sqlite("other-build", None).await,
        |r| r[0] ^= 1,
        &FAILED,
    ));
    let e = s.set_custom_value("k", vec![1]).await.unwrap_err();
    assert!(e.to_string().contains("different sources"), "{e}");
    assert_eq!(FAILED.load(Ordering::SeqCst), 1);
    // Nothing of it was carried out.
    assert_eq!(
        get_store("other-build", None, false)
            .await
            .get_custom_value("k")
            .await
            .unwrap(),
        None
    );
}

#[tokio::test]
async fn refuses_what_it_cannot_read() {
    static FAILED: AtomicUsize = AtomicUsize::new(0);
    let s = BridgeStore::new(Changed(
        sqlite("cut", None).await,
        |r| r.truncate(BUILD.len() + 3),
        &FAILED,
    ));
    assert!(s.load_account().await.is_err());
    assert_eq!(FAILED.load(Ordering::SeqCst), 1);
}
