//! Two keepers stand in for the app and its extension: the system's lock tells
//! them apart as it would two processes. Where one dies, it's a real process.
use std::{
    io::{BufRead, BufReader},
    path::Path,
    process::{Command, Stdio},
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering::SeqCst},
    },
    time::Duration,
};

use aether_keeper::{Keeper, Keys, Left, Refused};
use crypto_wire::{BridgeStore, Transport};
use matrix_sdk_crypto::{
    olm::Account,
    store::{CryptoStore, types::PendingChanges},
};
use ruma::{device_id, user_id};
use tempfile::{TempDir, tempdir};
use tokio::time::{sleep, timeout};

const SOON: Duration = Duration::from_millis(100);
const LONG: Duration = Duration::from_secs(20);

/// An engine's storage, as the page has it.
#[derive(Clone)]
struct Page(Keeper, u32, Arc<AtomicUsize>);
impl std::fmt::Debug for Page {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Page {}", self.1)
    }
}
#[async_trait::async_trait]
impl Transport for Page {
    async fn call(&self, req: Vec<u8>) -> Result<Vec<u8>, String> {
        Ok(self.0.call(self.1, req).await)
    }
    fn failed(&self) {
        self.2.fetch_add(1, SeqCst);
    }
}
type Engine = BridgeStore<Page>;
fn engine(k: &Keeper, n: u32) -> Engine {
    BridgeStore::new(Page(k.clone(), n, Arc::default()))
}

fn keys(may_create: bool) -> Keys {
    Keys {
        session: "one".into(),
        key: [7; 32].into(),
        user_id: "@me:example.org".into(),
        device_id: "PHONE".into(),
        may_create,
    }
}
fn new_account() -> PendingChanges {
    let account = Account::with_device_id(user_id!("@me:example.org"), device_id!("PHONE"));
    PendingChanges {
        account: Some(account),
    }
}
async fn identity(e: &Engine) -> String {
    let account = e.load_account().await.unwrap().expect("an account");
    account.identity_keys().curve25519.to_base64()
}
async fn here(dir: &Path) -> Keeper {
    let k = Keeper::new(dir);
    k.come(SOON).await.unwrap();
    k
}
/// An app in the foreground, whose engine has made its account.
async fn app() -> (TempDir, Keeper, u32, Engine) {
    let dir = tempdir().unwrap();
    let k = here(dir.path()).await;
    let n = k.begin(keys(true), SOON).await.unwrap();
    let e = engine(&k, n);
    e.save_pending_changes(new_account()).await.unwrap();
    (dir, k, n, e)
}
/// Whether a future is still waiting after a while.
async fn waits<T>(f: &mut (impl Future<Output = T> + Unpin)) -> bool {
    timeout(SOON, f).await.is_err()
}
fn stale<T: std::fmt::Debug>(r: Result<T, impl std::fmt::Display>) -> bool {
    r.unwrap_err().to_string().contains("STALE")
}

#[tokio::test]
async fn keeps_them_for_the_next_engine() {
    let (dir, k, _, e) = app().await;
    let id = identity(&e).await;
    assert_eq!(k.leave(LONG).await, Left::Ready);
    let k = here(dir.path()).await;
    let n = k.begin(keys(false), SOON).await.unwrap();
    assert_eq!(identity(&engine(&k, n)).await, id);
}

#[tokio::test]
async fn makes_no_keys_unasked() {
    let dir = tempdir().unwrap();
    let k = here(dir.path()).await;
    assert_eq!(k.begin(keys(false), SOON).await, Err(Refused::Missing));
    assert!(!k.has("one"));
    // A file that never got an account is no better than none.
    k.begin(keys(true), SOON).await.unwrap();
    assert!(k.has("one"));
    assert_eq!(k.begin(keys(false), SOON).await, Err(Refused::Missing));
}

#[tokio::test]
async fn opens_only_this_devices_keys() {
    let (dir, k, _, e) = app().await;
    let id = identity(&e).await;
    let other = Keys {
        device_id: "TABLET".into(),
        ..keys(true)
    };
    assert!(matches!(
        k.begin(other, SOON).await,
        Err(Refused::Broken(_))
    ));
    let wrong = Keys {
        key: [8; 32].into(),
        ..keys(true)
    };
    assert!(matches!(
        k.begin(wrong, SOON).await,
        Err(Refused::Broken(_))
    ));
    for session in ["", "../one", "a/b", "gone-one", "."] {
        let bad = Keys {
            session: session.into(),
            ..keys(true)
        };
        assert!(
            matches!(k.begin(bad, SOON).await, Err(Refused::Broken(_))),
            "{session}"
        );
    }
    // None of these did anything to them, or still has the lock.
    let k = here(dir.path()).await;
    let n = k.begin(keys(false), SOON).await.unwrap();
    assert_eq!(identity(&engine(&k, n)).await, id);
}

#[tokio::test]
async fn answers_only_the_newest_engine() {
    let (_dir, k, n, old) = app().await;
    let new = engine(&k, k.begin(keys(false), SOON).await.unwrap());
    assert!(stale(old.set_custom_value("k", vec![1]).await));
    assert!(stale(k.sync_begins(n).await));
    assert_eq!(new.get_custom_value("k").await.unwrap(), None);
    // Nor does the old one's end of a sync end the new one's.
    k.sync_begins(n + 1).await.unwrap();
    k.sync_ends(n).await;
    assert_eq!(k.leave(SOON).await, Left::CutOff);
}

#[tokio::test]
async fn one_process_at_a_time() {
    let (dir, k, n, e) = app().await;
    let extension = here(dir.path()).await;
    assert_eq!(extension.begin(keys(false), SOON).await, Err(Refused::Busy));
    k.leave(LONG).await;
    let m = extension.begin(keys(false), SOON).await.unwrap();
    engine(&extension, m)
        .set_custom_value("k", vec![2])
        .await
        .unwrap();
    // The app is back, and waits for it.
    assert_eq!(k.come(SOON).await, Err(Refused::Busy));
    let mut parked = Box::pin(e.get_custom_value("k"));
    assert!(waits(&mut parked).await);
    extension.leave(LONG).await;
    k.come(LONG).await.unwrap();
    assert!(stale(parked.await));
    assert!(stale(k.sync_begins(n).await));
    let new = engine(&k, k.begin(keys(false), SOON).await.unwrap());
    assert_eq!(new.get_custom_value("k").await.unwrap(), Some(vec![2]));
}

#[tokio::test]
async fn carries_on_if_nobody_else_was_there() {
    let (_dir, k, n, e) = app().await;
    let id = identity(&e).await;
    for i in 0..3 {
        assert_eq!(k.leave(LONG).await, Left::Ready);
        let (mut call, mut sync) = (
            Box::pin(e.set_custom_value("k", vec![i])),
            Box::pin(k.sync_begins(n)),
        );
        assert!(waits(&mut call).await && waits(&mut sync).await);
        k.come(SOON).await.unwrap();
        call.await.unwrap();
        sync.await.unwrap();
        assert_eq!(e.get_custom_value("k").await.unwrap(), Some(vec![i]));
        assert_eq!(identity(&e).await, id);
        k.sync_ends(n).await;
    }
}

#[tokio::test]
async fn finishes_a_sync_before_it_leaves() {
    let (dir, k, n, e) = app().await;
    k.sync_begins(n).await.unwrap();
    let mut left = Box::pin(k.leave(LONG));
    assert!(waits(&mut left).await);
    e.set_custom_value("k", vec![1]).await.unwrap();
    let extension = here(dir.path()).await;
    assert_eq!(extension.begin(keys(false), SOON).await, Err(Refused::Busy));
    k.sync_ends(n).await;
    let mut next = Box::pin(k.sync_begins(n));
    assert_eq!(left.await, Left::Ready);
    assert!(waits(&mut next).await);
    extension.begin(keys(false), SOON).await.unwrap();
}

#[tokio::test]
async fn is_cut_off_if_it_takes_too_long() {
    let (dir, k, n, e) = app().await;
    k.sync_begins(n).await.unwrap();
    assert_eq!(k.leave(SOON).await, Left::CutOff);
    // At once, not when the app is back.
    let refused = timeout(LONG, e.set_custom_value("k", vec![1])).await;
    assert!(stale(refused.expect("an answer")));
    k.come(SOON).await.unwrap();
    assert!(stale(e.set_custom_value("k", vec![1]).await));
    // It holds nothing meanwhile.
    here(dir.path())
        .await
        .begin(keys(false), SOON)
        .await
        .unwrap();
}

#[tokio::test]
async fn stays_if_the_app_comes_back_first() {
    let (_dir, k, n, e) = app().await;
    k.sync_begins(n).await.unwrap();
    let mut left = Box::pin(k.leave(LONG));
    assert!(waits(&mut left).await);
    k.come(SOON).await.unwrap();
    assert_eq!(left.await, Left::Stayed);
    k.sync_ends(n).await;
    k.sync_begins(n).await.unwrap();
    e.set_custom_value("k", vec![1]).await.unwrap();
}

#[tokio::test]
async fn takes_no_lock_in_the_background() {
    let (dir, k, _, _) = app().await;
    k.leave(LONG).await;
    let started = Keeper::new(dir.path());
    let mut begun = Box::pin(started.begin(keys(false), SOON));
    assert!(waits(&mut begun).await);
    k.come(SOON).await.unwrap();
    k.leave(LONG).await;
    started.come(SOON).await.unwrap();
    begun.await.unwrap();
}

#[tokio::test]
async fn refuses_an_engine_for_good_once_a_call_failed() {
    let (_dir, k, n, e) = app().await;
    let answer = k.call(n, b"not a request".to_vec()).await;
    assert!(
        String::from_utf8(answer)
            .unwrap()
            .contains("different sources")
    );
    assert!(stale(e.set_custom_value("k", vec![1]).await));
    assert!(stale(k.sync_begins(n).await));
    k.begin(keys(false), SOON).await.unwrap();
}

#[tokio::test]
async fn answers_when_the_store_panics() {
    // The account is there, and its own device isn't: the SDK takes that for impossible.
    let (_dir, k, n, e) = app().await;
    let why = timeout(LONG, e.get_own_device())
        .await
        .expect("an answer")
        .unwrap_err();
    assert!(why.to_string().contains("panicked"), "{why}");
    assert!(stale(k.sync_begins(n).await));
}

#[tokio::test]
async fn deletes_a_sessions_keys() {
    let (dir, k, _, e) = app().await;
    std::fs::create_dir(dir.path().join("gone-before")).unwrap();
    k.delete("one".into(), SOON).await.unwrap();
    assert!(stale(e.set_custom_value("k", vec![1]).await));
    assert_eq!(k.begin(keys(false), SOON).await, Err(Refused::Missing));
    let left: Vec<_> = std::fs::read_dir(dir.path())
        .unwrap()
        .map(|e| e.unwrap().file_name())
        .collect();
    assert_eq!(left, ["owner.lock"]);
    k.delete("one".into(), SOON).await.unwrap();
}

#[tokio::test]
async fn deletes_another_sessions_keys_beside_a_running_engine() {
    let (dir, k, _, e) = app().await;
    std::fs::create_dir(dir.path().join("two")).unwrap();
    k.delete("two".into(), SOON).await.unwrap();
    e.set_custom_value("k", vec![1]).await.unwrap();
    let extension = here(dir.path()).await;
    assert_eq!(extension.begin(keys(false), SOON).await, Err(Refused::Busy));
    assert_eq!(
        extension.delete("one".into(), SOON).await,
        Err(Refused::Busy)
    );
    assert!(k.has("one"));
}

#[tokio::test]
async fn finishes_a_call_that_nobody_waits_for() {
    let (_dir, k, _, e) = app().await;
    for i in 0..50 {
        let _ = timeout(
            Duration::from_micros(i * 20),
            e.set_custom_value("k", vec![i as u8]),
        )
        .await;
    }
    // Whatever was under way is done before the file is let go.
    assert_eq!(k.leave(LONG).await, Left::Ready);
    k.come(SOON).await.unwrap();
    e.set_custom_value("k", vec![99]).await.unwrap();
    assert_eq!(e.get_custom_value("k").await.unwrap(), Some(vec![99]));
}

#[tokio::test]
async fn leaves_even_if_nobody_waits_for_that() {
    let (dir, k, n, _) = app().await;
    k.sync_begins(n).await.unwrap();
    assert!(timeout(SOON, k.leave(LONG)).await.is_err());
    k.sync_ends(n).await;
    here(dir.path())
        .await
        .begin(keys(false), LONG)
        .await
        .unwrap();
}

/// Not a test by itself: the process that the next one kills.
#[tokio::test]
#[ignore]
async fn writer() {
    let Ok(dir) = std::env::var("KEEPER_DIR") else {
        return;
    };
    let k = here(dir.as_ref()).await;
    let e = engine(&k, k.begin(keys(false), LONG).await.unwrap());
    for i in 0..u32::MAX {
        e.set_custom_value("k", i.to_le_bytes().to_vec())
            .await
            .unwrap();
        println!("\nsaved {i}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn loses_nothing_saved_when_its_process_is_killed() {
    let (dir, k, _, e) = app().await;
    let id = identity(&e).await;
    k.leave(LONG).await;
    for round in 0..5 {
        let mut child = Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "writer", "--ignored", "--nocapture"])
            .env("KEEPER_DIR", dir.path())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut lines = BufReader::new(child.stdout.take().unwrap())
            .lines()
            .map(Result::unwrap);
        let number = |l: String| l.strip_prefix("saved ").map(|n| n.parse::<u32>().unwrap());
        lines.by_ref().filter_map(number).nth(5).unwrap();
        let next = here(dir.path()).await;
        assert_eq!(next.begin(keys(false), SOON).await, Err(Refused::Busy));
        sleep(Duration::from_millis(7 * round)).await;
        child.kill().unwrap();
        child.wait().unwrap();
        let last = lines.filter_map(number).last().unwrap_or(5);
        let e = engine(&next, next.begin(keys(false), SOON).await.unwrap());
        let saved = e.get_custom_value("k").await.unwrap().unwrap();
        assert!(u32::from_le_bytes(saved.try_into().unwrap()) >= last);
        assert_eq!(identity(&e).await, id);
        next.leave(LONG).await;
    }
    // The engine from before can tell.
    k.come(SOON).await.unwrap();
    assert!(stale(e.get_custom_value("k").await));
}
