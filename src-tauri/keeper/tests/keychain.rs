//! When a session's key is made, and when it goes.
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};

use aether_keeper::{Keeper, Key, Keychain, Left, Number, Owner, Refused};
use tempfile::tempdir;
use tokio::{
    sync::Semaphore,
    time::{sleep, timeout},
};

const SOON: Duration = Duration::from_millis(100);
const LONG: Duration = Duration::from_secs(20);

struct Inner {
    dir: PathBuf,
    keys: Mutex<HashMap<String, Key>>,
    /// Before the phone is first unlocked. Making one works even so, which shows
    /// when it's asked for.
    locked: Mutex<bool>,
    /// How many more may be looked for: the rest wait.
    finds: Semaphore,
    /// Whether there was a file already, each time one was made.
    made: Mutex<Vec<bool>>,
}
#[derive(Clone)]
struct Chain(Arc<Inner>);
impl Chain {
    fn new(dir: &Path) -> Self {
        Self(Arc::new(Inner {
            dir: dir.to_owned(),
            keys: Mutex::default(),
            locked: Mutex::default(),
            finds: Semaphore::new(1000),
            made: Mutex::default(),
        }))
    }
    fn lock(&self, locked: bool) {
        *self.0.locked.lock().unwrap() = locked;
    }
    fn check(&self) -> Result<(), String> {
        match *self.0.locked.lock().unwrap() {
            true => Err("-25308".into()),
            false => Ok(()),
        }
    }
    fn has(&self, session: &str) -> bool {
        self.0.keys.lock().unwrap().contains_key(session)
    }
    fn made(&self) -> Vec<bool> {
        self.0.made.lock().unwrap().clone()
    }
}
impl Keychain for Chain {
    async fn find(&self, session: &str) -> Result<Option<Key>, String> {
        self.0.finds.acquire().await.unwrap().forget();
        self.check()?;
        Ok(self.0.keys.lock().unwrap().get(session).cloned())
    }
    async fn make(&self, session: &str) -> Result<Key, String> {
        let mut made = self.0.made.lock().unwrap();
        made.push(self.0.dir.join(session).exists());
        let new = Key::new([made.len() as u8; 32]);
        let mut keys = self.0.keys.lock().unwrap();
        Ok(keys.entry(session.into()).or_insert(new).clone())
    }
    async fn forget(&self, session: &str) -> Result<(), String> {
        self.check()?;
        self.0.keys.lock().unwrap().remove(session);
        Ok(())
    }
}

fn owner(may_create: bool) -> Owner {
    Owner {
        session: "one".into(),
        user_id: "@me:example.org".into(),
        device_id: "PHONE".into(),
        may_create,
    }
}
fn here(dir: &Path) -> Keeper {
    let k = Keeper::new(dir);
    k.come();
    k
}
fn later<T>(r: Result<T, Refused>) -> bool {
    matches!(r, Err(Refused::Later(_)))
}

#[tokio::test]
async fn makes_a_key_once_and_before_the_file() {
    let dir = tempdir().unwrap();
    let (k, c) = (here(dir.path()), Chain::new(dir.path()));
    k.open(Number::new(), c.clone(), owner(true), SOON)
        .await
        .unwrap();
    assert!(k.has("one").unwrap());
    assert_eq!(k.leave(LONG).await, Left::Ready);
    // The same key opens it again: another would be refused.
    let k = here(dir.path());
    k.open(Number::new(), c.clone(), owner(true), SOON)
        .await
        .unwrap();
    assert_eq!(c.made(), [false]);
    *c.0.keys.lock().unwrap().get_mut("one").unwrap() = Key::new([9; 32]);
    let opened = k.open(Number::new(), c, owner(true), SOON).await;
    assert!(matches!(opened, Err(Refused::Broken(_))), "{opened:?}");
}

#[tokio::test]
async fn makes_none_unasked_or_for_a_file_thats_there() {
    let dir = tempdir().unwrap();
    let (k, c) = (here(dir.path()), Chain::new(dir.path()));
    let missing = Err(Refused::Missing);
    assert_eq!(
        k.open(Number::new(), c.clone(), owner(false), SOON).await,
        missing
    );
    assert!(c.made().is_empty());
    k.open(Number::new(), c.clone(), owner(true), SOON)
        .await
        .unwrap();
    c.forget("one").await.unwrap();
    for may_create in [false, true] {
        assert_eq!(
            k.open(Number::new(), c.clone(), owner(may_create), SOON)
                .await,
            missing
        );
    }
    assert!(!c.has("one") && k.has("one").unwrap());
    assert_eq!(c.made().len(), 1);
}

#[tokio::test]
async fn takes_no_error_for_a_missing_key() {
    let dir = tempdir().unwrap();
    let (k, c) = (here(dir.path()), Chain::new(dir.path()));
    c.lock(true);
    assert!(later(
        k.open(Number::new(), c.clone(), owner(true), SOON).await
    ));
    assert!(!k.has("one").unwrap());
    assert!(c.made().is_empty());
    // Nor does it keep others out.
    let other = here(dir.path());
    c.lock(false);
    other
        .open(Number::new(), c, owner(true), SOON)
        .await
        .unwrap();
}

#[tokio::test]
async fn keeps_a_key_that_was_there_whatever_goes_wrong() {
    let dir = tempdir().unwrap();
    let (k, c) = (here(dir.path()), Chain::new(dir.path()));
    c.make("one").await.unwrap();
    // As if the app was closed before it made the file.
    let opened = k.open(Number::new(), c.clone(), owner(false), SOON).await;
    assert_eq!(opened, Err(Refused::Missing));
    assert!(c.has("one"));
    k.open(Number::new(), c.clone(), owner(true), SOON)
        .await
        .unwrap();
    let other = here(dir.path());
    let opened = other
        .open(Number::new(), c.clone(), owner(true), SOON)
        .await;
    assert_eq!(opened, Err(Refused::Busy));
    assert!(c.has("one"));
}

#[tokio::test]
async fn deletes_the_file_and_then_its_key() {
    let dir = tempdir().unwrap();
    let (k, c) = (here(dir.path()), Chain::new(dir.path()));
    k.open(Number::new(), c.clone(), owner(true), SOON)
        .await
        .unwrap();
    // While another has the file, neither goes.
    let other = here(dir.path());
    let removed = other.remove(c.clone(), "one".into(), SOON).await;
    assert_eq!(removed, Err(Refused::Busy));
    assert!(c.has("one") && k.has("one").unwrap());
    // The file goes even if the key can't yet, and asking again finishes it.
    c.lock(true);
    assert!(later(k.remove(c.clone(), "one".into(), SOON).await));
    assert!(!k.has("one").unwrap());
    c.lock(false);
    assert!(c.has("one"));
    k.remove(c.clone(), "one".into(), SOON).await.unwrap();
    assert!(!c.has("one"));
}

#[cfg(unix)]
#[tokio::test]
async fn keeps_the_key_of_a_file_it_couldnt_delete() {
    use std::{fs::Permissions, os::unix::fs::PermissionsExt};
    let dir = tempdir().unwrap();
    let (k, c) = (here(dir.path()), Chain::new(dir.path()));
    k.open(Number::new(), c.clone(), owner(true), SOON)
        .await
        .unwrap();
    let allow = |mode| std::fs::set_permissions(dir.path(), Permissions::from_mode(mode)).unwrap();
    allow(0o500);
    let removed = k.remove(c.clone(), "one".into(), SOON).await;
    allow(0o700);
    assert!(matches!(removed, Err(Refused::Broken(_))), "{removed:?}");
    assert!(c.has("one") && k.has("one").unwrap());
}

#[tokio::test]
async fn asks_for_no_key_of_a_deleted_session() {
    let dir = tempdir().unwrap();
    let (k, c) = (here(dir.path()), Chain::new(dir.path()));
    k.open(Number::new(), c.clone(), owner(true), SOON)
        .await
        .unwrap();
    // As if the app was closed halfway through deleting it.
    k.leave(LONG).await;
    std::fs::rename(dir.path().join("one"), dir.path().join("gone-one")).unwrap();
    k.come();
    let opened = k.open(Number::new(), c.clone(), owner(true), SOON).await;
    assert_eq!(opened, Err(Refused::Missing));
    assert!(c.has("one"));
    k.remove(c.clone(), "one".into(), SOON).await.unwrap();
    let opened = k.open(Number::new(), c.clone(), owner(true), SOON).await;
    assert_eq!(opened, Err(Refused::Missing));
    assert!(!c.has("one"));
    assert_eq!(c.made().len(), 1);
}

#[tokio::test]
async fn opens_and_deletes_one_at_a_time_in_the_order_asked() {
    let dir = tempdir().unwrap();
    let (k, c) = (here(dir.path()), Chain::new(dir.path()));
    c.0.finds.forget_permits(1000);
    // The first waits for the Keychain.
    let mut first = Box::pin(k.open(Number::new(), c.clone(), owner(true), LONG));
    assert!(timeout(SOON, &mut first).await.is_err());
    let mut second = Box::pin(k.open(Number::new(), c.clone(), owner(true), LONG));
    assert!(timeout(SOON, &mut second).await.is_err());
    let mut removed = Box::pin(k.remove(c.clone(), "one".into(), LONG));
    assert!(timeout(SOON, &mut removed).await.is_err());
    c.0.finds.add_permits(2);
    let (first, second) = (first.await.unwrap(), second.await.unwrap());
    assert!(first < second);
    removed.await.unwrap();
    assert!(!c.has("one") && !k.has("one").unwrap());

    // No other process has a turn while it waits either.
    let two = Owner {
        session: "two".into(),
        ..owner(true)
    };
    let mut opened = Box::pin(k.open(Number::new(), c.clone(), two, LONG));
    assert!(timeout(SOON, &mut opened).await.is_err());
    let other = here(dir.path());
    let removed = other.remove(c.clone(), "two".into(), SOON).await;
    assert_eq!(removed, Err(Refused::Busy));
    c.0.finds.add_permits(1);
    sleep(SOON).await;
    opened.await.unwrap();
}

#[tokio::test]
async fn an_earlier_request_doesnt_replace_a_later_one() {
    let dir = tempdir().unwrap();
    let (k, c) = (here(dir.path()), Chain::new(dir.path()));
    // Held up before it got as far as the keeper.
    let earlier = Number::new();
    let later = k.open(Number::new(), c.clone(), owner(true), SOON);
    let later = later.await.unwrap();
    let opened = k.open(earlier, c, owner(true), SOON).await;
    assert!(matches!(opened, Err(Refused::Stale(_))), "{opened:?}");
    k.sync_begins(later).await.unwrap();
}

#[tokio::test]
async fn waits_for_no_keychain_that_doesnt_answer() {
    let dir = tempdir().unwrap();
    let (k, c) = (here(dir.path()), Chain::new(dir.path()));
    c.0.finds.forget_permits(1000);
    let opened = k.open(Number::new(), c.clone(), owner(true), SOON);
    assert!(later(timeout(LONG, opened).await.expect("an answer")));
    // And lets go.
    c.0.finds.add_permits(1);
    let other = here(dir.path());
    let opened = other.open(Number::new(), c, owner(true), SOON);
    opened.await.unwrap();
}
