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
    OlmMachineBuilder,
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
    k.come();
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
    assert!(!k.has("one").unwrap());
    // A file that never got an account is no better than none.
    k.begin(keys(true), SOON).await.unwrap();
    assert!(k.has("one").unwrap());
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
    for session in ["", "../one", "a/b", "gone-one", "Gone-one", "."] {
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
    let m = k.begin(keys(false), SOON).await.unwrap();
    let new = engine(&k, m);
    assert!(stale(old.set_custom_value("k", vec![1]).await));
    assert!(stale(k.sync_begins(n).await));
    assert_eq!(new.get_custom_value("k").await.unwrap(), None);
    // Nor does the old one's end of a sync end the new one's.
    k.sync_begins(m).await.unwrap();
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
    k.come();
    let mut parked = Box::pin(e.get_custom_value("k"));
    assert!(waits(&mut parked).await);
    extension.leave(LONG).await;
    assert!(stale(parked.await));
    assert!(stale(k.sync_begins(n).await));
    let m = k.begin(keys(false), SOON).await.unwrap();
    let new = engine(&k, m);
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
        k.come();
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
    k.come();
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
    k.come();
    assert_eq!(left.await, Left::Overtaken);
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
    k.come();
    k.leave(LONG).await;
    started.come();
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
    let before = dir.path().join("gone-before");
    std::fs::create_dir_all(before.join("folder")).unwrap();
    std::fs::write(before.join("file"), b"keys").unwrap();
    k.delete("one".into(), SOON).await.unwrap();
    assert!(stale(e.set_custom_value("k", vec![1]).await));
    assert_eq!(k.begin(keys(false), SOON).await, Err(Refused::Missing));
    let left: Vec<_> = std::fs::read_dir(dir.path())
        .unwrap()
        .map(|e| e.unwrap().file_name())
        .collect();
    // What tells other processes stays, and is empty.
    for name in &left {
        let gone = ["gone-before", "gone-one"].iter().any(|g| name == g);
        assert!(gone || name == "owner.lock", "{name:?}");
        let entry = dir.path().join(name);
        assert!(!gone || std::fs::read_dir(entry).unwrap().next().is_none());
    }
    assert_eq!(left.len(), 3);
    k.delete("one".into(), SOON).await.unwrap();
}

#[tokio::test]
async fn no_other_process_makes_deleted_keys_again() {
    let (dir, k, _, _) = app().await;
    let extension = here(dir.path()).await;
    // Asked for before they were deleted, and let in after.
    let mut begun = Box::pin(extension.begin(keys(true), LONG));
    assert!(waits(&mut begun).await);
    k.delete("one".into(), SOON).await.unwrap();
    assert_eq!(begun.await, Err(Refused::Missing));
    assert!(!k.has("one").unwrap());
    // Nor does the app, when it next starts; or for one that had no keys yet.
    k.delete("two".into(), SOON).await.unwrap();
    for session in ["one", "two"] {
        let again = Keys {
            session: session.into(),
            ..keys(true)
        };
        let k = here(dir.path()).await;
        assert_eq!(k.begin(again, SOON).await, Err(Refused::Missing));
    }
}

#[cfg(unix)]
#[tokio::test]
async fn says_so_if_it_cant_tell_or_delete() {
    use std::{fs::Permissions, os::unix::fs::PermissionsExt};
    let (dir, k, _, _) = app().await;
    let two = Keys {
        session: "two".into(),
        ..keys(true)
    };
    k.begin(two, SOON).await.unwrap();
    // Its entries can be listed, but not looked at or moved.
    let allow = |mode| std::fs::set_permissions(dir.path(), Permissions::from_mode(mode)).unwrap();
    allow(0o600);
    let (deleted, has) = (k.delete("one".into(), SOON).await, k.has("one"));
    allow(0o700);
    assert!(matches!(deleted, Err(Refused::Broken(_))), "{deleted:?}");
    assert!(matches!(has, Err(Refused::Broken(_))), "{has:?}");
    assert!(k.has("one").unwrap());
    k.delete("one".into(), SOON).await.unwrap();
    assert!(!k.has("one").unwrap());
}

#[tokio::test]
async fn makes_no_store_of_an_emptied_file() {
    let (dir, k, _, e) = app().await;
    let file = dir.path().join("one/matrix-sdk-crypto.sqlite3");
    let size = || std::fs::metadata(&file).unwrap().len();
    k.leave(LONG).await;
    std::fs::write(&file, b"").unwrap();
    k.come();
    assert!(e.get_custom_value("k").await.is_err());
    assert_eq!(k.begin(keys(false), SOON).await, Err(Refused::Missing));
    assert_eq!(size(), 0);

    // Nor for an engine that made the file, and had yet to make its account.
    let n = k.begin(keys(true), SOON).await.unwrap();
    k.leave(LONG).await;
    assert!(size() > 0);
    std::fs::write(&file, b"").unwrap();
    k.come();
    assert_eq!(k.sync_begins(n).await, Err(Refused::Missing));
    assert_eq!(size(), 0);

    // One with something else in it isn't touched either.
    std::fs::write(&file, [b'x'; 5000]).unwrap();
    let begun = k.begin(keys(false), SOON).await;
    assert!(matches!(begun, Err(Refused::Broken(_))), "{begun:?}");
    assert_eq!(std::fs::read(&file).unwrap(), [b'x'; 5000]);
}

#[tokio::test]
async fn makes_no_cipher_for_a_store_without_one() {
    let dir = tempdir().unwrap();
    let k = here(dir.path()).await;
    let n = k.begin(keys(true), SOON).await.unwrap();
    k.leave(LONG).await;
    // As if the SDK had been stopped between the version and the cipher. How many
    // there were is how many this deletes.
    let delete_cipher = || {
        let file = dir.path().join("one/matrix-sdk-crypto.sqlite3");
        let db = rusqlite::Connection::open(file).unwrap();
        db.execute("DELETE FROM kv WHERE key = 'cipher'", ())
            .unwrap()
    };
    assert_eq!(delete_cipher(), 1);
    k.come();
    assert_eq!(k.sync_begins(n).await, Err(Refused::Missing));
    assert_eq!(k.begin(keys(false), SOON).await, Err(Refused::Missing));
    assert_eq!(delete_cipher(), 0);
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
    assert!(k.has("one").unwrap());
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
    k.come();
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

#[tokio::test]
async fn forgets_a_call_that_nobody_waits_for_before_its_turn() {
    let (_dir, k, _, e) = app().await;
    k.leave(LONG).await;
    assert!(
        timeout(SOON, e.set_custom_value("k", vec![1]))
            .await
            .is_err()
    );
    assert!(timeout(SOON, k.begin(keys(false), SOON)).await.is_err());
    k.come();
    assert_eq!(e.get_custom_value("k").await.unwrap(), None);
}

#[tokio::test]
async fn an_engine_asked_for_earlier_doesnt_replace_a_later_one() {
    let (_dir, k, _, _) = app().await;
    k.leave(LONG).await;
    let mut first = Box::pin(k.begin(keys(false), SOON));
    let mut second = Box::pin(k.begin(keys(false), SOON));
    assert!(waits(&mut first).await && waits(&mut second).await);
    k.come();
    let n = second.await.unwrap();
    assert!(stale(first.await));
    k.sync_begins(n).await.unwrap();
}

#[tokio::test]
async fn makes_no_keys_for_a_session_that_was_deleted() {
    let (_dir, k, _, _) = app().await;
    k.leave(LONG).await;
    let mut begun = Box::pin(k.begin(keys(true), LONG));
    let mut deleted = Box::pin(k.delete("one".into(), LONG));
    assert!(waits(&mut begun).await && waits(&mut deleted).await);
    k.come();
    deleted.await.unwrap();
    assert_eq!(begun.await, Err(Refused::Missing));
    assert!(!k.has("one").unwrap());
}

#[tokio::test]
async fn deleting_another_session_gives_no_engine_its_file_unseen() {
    let (dir, k, _, e) = app().await;
    k.leave(LONG).await;
    // With the app back, the first to take the lock is this.
    k.come();
    k.delete("two".into(), SOON).await.unwrap();
    e.set_custom_value("k", vec![1]).await.unwrap();
    k.leave(LONG).await;
    let extension = here(dir.path()).await;
    extension.begin(keys(false), SOON).await.unwrap();
    extension.leave(LONG).await;
    k.come();
    k.delete("two".into(), SOON).await.unwrap();
    assert!(stale(e.get_custom_value("k").await));
}

#[tokio::test]
async fn refuses_all_who_wait_if_the_lock_cant_be_taken() {
    let (dir, k, n, e) = app().await;
    k.leave(LONG).await;
    let mut sync = Box::pin(k.sync_begins(n));
    assert!(waits(&mut sync).await);
    let lock = dir.path().join("owner.lock");
    std::fs::remove_file(&lock).unwrap();
    std::fs::create_dir(lock).unwrap();
    k.come();
    let refused = timeout(LONG, e.get_custom_value("k")).await;
    assert!(refused.expect("an answer").is_err());
    assert!(timeout(LONG, sync).await.expect("an answer").is_err());
    assert!(stale(e.get_custom_value("k").await));
}

#[tokio::test]
async fn begins_again_after_the_turn_was_damaged() {
    for damaged in [&b"not a turn"[..], &[255; 8], b"no", b""] {
        let (dir, k, _, e) = app().await;
        k.leave(LONG).await;
        std::fs::write(dir.path().join("owner.lock"), damaged).unwrap();
        k.come();
        assert!(stale(e.get_custom_value("k").await));
        let e = engine(&k, k.begin(keys(false), SOON).await.unwrap());
        k.leave(LONG).await;
        k.come();
        identity(&e).await;
    }
}

#[test]
fn can_be_told_to_leave_from_any_thread() {
    use tokio::runtime::{Builder, Runtime};
    for shut_down in [false, true] {
        // It runs nothing unless it's waited on.
        let first = Builder::new_current_thread().enable_all().build().unwrap();
        let (dir, k, _, _) = first.block_on(app());
        let first = (!shut_down).then_some(first);
        // Not one of the runtime's.
        let left = k.leave(LONG);
        Runtime::new().unwrap().block_on(async {
            let extension = here(dir.path()).await;
            extension.begin(keys(false), LONG).await.unwrap();
            assert_eq!(left.await, Left::Ready);
        });
        drop(first);
    }
}

#[tokio::test]
async fn an_engine_cant_hide_that_it_was_there() {
    let (dir, k, _, e) = app().await;
    k.leave(LONG).await;
    let before = std::fs::read(dir.path().join("owner.lock")).unwrap();
    let extension = here(dir.path()).await;
    let m = extension.begin(keys(false), SOON).await.unwrap();
    let other = engine(&extension, m);
    for name in ["aether-turn", "owner.lock"] {
        other.set_custom_value(name, before.clone()).await.unwrap();
    }
    extension.leave(LONG).await;
    k.come();
    assert!(stale(e.get_custom_value("k").await));
}

#[tokio::test]
async fn makes_no_file_when_it_comes_back_to_none() {
    let (dir, k, _, e) = app().await;
    k.leave(LONG).await;
    std::fs::remove_file(dir.path().join("one/matrix-sdk-crypto.sqlite3")).unwrap();
    k.come();
    assert!(e.get_custom_value("k").await.is_err());
    assert!(!k.has("one").unwrap());
    assert!(stale(e.get_custom_value("k").await));
}

#[tokio::test]
async fn a_whole_engine_carries_on_after_coming_back() {
    let dir = tempdir().unwrap();
    let k = here(dir.path()).await;
    let n = k.begin(keys(true), SOON).await.unwrap();
    let (me, phone) = (user_id!("@me:example.org"), device_id!("PHONE"));
    let machine = OlmMachineBuilder::new(me, phone)
        .with_crypto_store(engine(&k, n))
        .build()
        .await
        .unwrap();
    k.leave(LONG).await;
    k.come();
    // The SDK's store can answer these only once its account was loaded.
    let e = engine(&k, n);
    assert!(e.get_own_device().await.is_ok());
    e.get_sessions("somebody").await.unwrap();
    machine.bootstrap_cross_signing(false).await.unwrap();
    k.sync_begins(n).await.unwrap();
}

#[tokio::test]
async fn looks_whose_keys_they_are_when_it_comes_back() {
    let (dir, k, _, e) = app().await;
    k.leave(LONG).await;
    let (other, l, _, _) = app().await;
    l.leave(LONG).await;
    let file = "one/matrix-sdk-crypto.sqlite3";
    std::fs::copy(other.path().join(file), dir.path().join(file)).unwrap();
    k.come();
    assert!(e.get_custom_value("k").await.is_err());
    assert!(stale(e.get_custom_value("k").await));
}

#[tokio::test]
async fn an_engine_may_leave_before_it_has_an_account() {
    let dir = tempdir().unwrap();
    let k = here(dir.path()).await;
    let e = engine(&k, k.begin(keys(true), SOON).await.unwrap());
    k.leave(LONG).await;
    k.come();
    e.save_pending_changes(new_account()).await.unwrap();
    k.leave(LONG).await;
    k.come();
    identity(&e).await;
}

// On one thread, so that no call gets on while this isn't waiting.
#[tokio::test]
async fn starts_nothing_after_the_deadline() {
    let (_dir, k, _, e) = app().await;
    let (done, e) = (Arc::new(AtomicUsize::new(0)), Arc::new(e));
    let calls: Vec<_> = (0..300)
        .map(|i| {
            let (done, e) = (done.clone(), e.clone());
            tokio::spawn(async move {
                e.set_custom_value(&i.to_string(), vec![1]).await.unwrap();
                done.fetch_add(1, SeqCst);
            })
        })
        .collect();
    while done.load(SeqCst) == 0 {
        tokio::task::yield_now().await;
    }
    assert_eq!(k.leave(Duration::ZERO).await, Left::Ready);
    sleep(SOON).await;
    let before = done.load(SeqCst);
    assert!(before < 300);
    sleep(SOON).await;
    assert_eq!(done.load(SeqCst), before);
    k.come();
    for call in calls {
        call.await.unwrap();
    }
}

#[tokio::test]
async fn comes_and_leaves_in_the_order_its_told() {
    let (_dir, k, n, e) = app().await;
    let left = k.leave(LONG);
    k.come();
    assert_eq!(left.await, Left::Overtaken);
    let saved = timeout(LONG, e.set_custom_value("k", vec![1])).await;
    saved.expect("an answer").unwrap();
    k.sync_begins(n).await.unwrap();
    // Also if it isn't awaited.
    drop(k.leave(Duration::ZERO));
    assert!(stale(
        timeout(LONG, k.sync_begins(n)).await.expect("an answer")
    ));
}

#[tokio::test]
async fn waits_as_long_again_after_the_background() {
    let (dir, k, _, _) = app().await;
    let extension = here(dir.path()).await;
    let mut begun = Box::pin(extension.begin(keys(false), SOON * 3));
    assert!(waits(&mut begun).await);
    extension.leave(LONG).await;
    for _ in 0..3 {
        assert!(waits(&mut begun).await);
    }
    extension.come();
    assert!(waits(&mut begun).await);
    k.leave(LONG).await;
    begun.await.unwrap();
}

#[tokio::test]
async fn waits_as_long_again_if_it_was_suspended_meanwhile() {
    let (dir, k, _, _) = app().await;
    let extension = here(dir.path()).await;
    let mut begun = Box::pin(extension.begin(keys(false), SOON * 3));
    assert!(waits(&mut begun).await);
    // Not polled from here until it's back.
    extension.leave(LONG).await;
    sleep(SOON * 4).await;
    extension.come();
    assert!(waits(&mut begun).await);
    k.leave(LONG).await;
    begun.await.unwrap();
}

#[tokio::test]
async fn an_earlier_leave_doesnt_end_a_later_one() {
    let (_dir, k, n, e) = app().await;
    k.sync_begins(n).await.unwrap();
    let mut first = Box::pin(k.leave(SOON * 3));
    assert!(waits(&mut first).await);
    k.come();
    let mut second = Box::pin(k.leave(LONG));
    assert!(waits(&mut second).await);
    assert_eq!(first.await, Left::Overtaken);
    sleep(SOON * 3).await;
    e.set_custom_value("k", vec![1]).await.unwrap();
    k.sync_ends(n).await;
    assert_eq!(second.await, Left::Ready);
}

/// The files under `dir` that this process has open.
#[cfg(target_os = "linux")]
fn open_files(dir: &Path) -> Vec<std::path::PathBuf> {
    let fds = std::fs::read_dir("/proc/self/fd").unwrap();
    fds.filter_map(|fd| std::fs::read_link(fd.ok()?.path()).ok())
        .filter(|file| file.starts_with(dir))
        .collect()
}

#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread")]
async fn has_closed_every_file_when_it_lets_go() {
    let (dir, k, n, e) = app().await;
    for i in 0..30 {
        // Reading and writing have connections of their own.
        let (a, b) = tokio::join!(e.get_custom_value("k"), e.set_custom_value("k", vec![i]));
        a.unwrap();
        b.unwrap();
        assert!(!open_files(dir.path()).is_empty());
        k.leave(LONG).await;
        assert_eq!(open_files(dir.path()), [] as [&Path; 0]);
        let log = dir.path().join("one/matrix-sdk-crypto.sqlite3-wal");
        assert!(std::fs::metadata(log).map_or(0, |log| log.len()) == 0);
        k.come();
    }
    k.sync_begins(n).await.unwrap();
    // Also if it's only dropped.
    drop((k, e));
    assert_eq!(open_files(dir.path()), [] as [&Path; 0]);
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
    k.come();
    assert!(stale(e.get_custom_value("k").await));
}
