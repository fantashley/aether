//! When a session's key is made, and when it goes.
use std::{collections::HashMap, path::Path, sync::Mutex, time::Duration};

use aether_keeper::{Keeper, Key, Keychain, Left, Owner, Refused};
use tempfile::tempdir;

const SOON: Duration = Duration::from_millis(100);
const LONG: Duration = Duration::from_secs(20);

#[derive(Default)]
struct Chain {
    keys: Mutex<HashMap<String, Key>>,
    /// Before the phone is first unlocked. Making one works even so, which shows
    /// when it's asked for.
    locked: Mutex<bool>,
    /// A session to delete just before a key is made for it.
    deletes: Option<Keeper>,
    /// Whether there was a file already, each time one was made.
    made: Mutex<Vec<bool>>,
    dir: std::path::PathBuf,
}
impl Chain {
    fn check(&self) -> Result<(), String> {
        match *self.locked.lock().unwrap() {
            true => Err("-25308".into()),
            false => Ok(()),
        }
    }
    fn has(&self, session: &str) -> bool {
        self.keys.lock().unwrap().contains_key(session)
    }
}
impl Keychain for Chain {
    async fn find(&self, session: &str) -> Result<Option<Key>, String> {
        self.check()?;
        Ok(self.keys.lock().unwrap().get(session).cloned())
    }
    async fn make(&self, session: &str) -> Result<Key, String> {
        if let Some(k) = &self.deletes {
            k.remove(self, session, LONG).await.unwrap();
        }
        let mut made = self.made.lock().unwrap();
        made.push(self.dir.join(session).exists());
        let new = Key::new([made.len() as u8; 32]);
        let mut keys = self.keys.lock().unwrap();
        Ok(keys.entry(session.into()).or_insert(new).clone())
    }
    async fn forget(&self, session: &str) -> Result<(), String> {
        self.check()?;
        self.keys.lock().unwrap().remove(session);
        Ok(())
    }
}

fn chain(dir: &Path) -> Chain {
    Chain {
        dir: dir.to_owned(),
        ..Chain::default()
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
    let (k, c) = (here(dir.path()), chain(dir.path()));
    k.open(&c, owner(true), SOON).await.unwrap();
    assert!(k.has("one").unwrap());
    assert_eq!(k.leave(LONG).await, Left::Ready);
    // The same key opens it again: another would be refused.
    here(dir.path()).open(&c, owner(true), SOON).await.unwrap();
    assert_eq!(*c.made.lock().unwrap(), [false]);
}

#[tokio::test]
async fn makes_none_unasked_or_for_a_file_thats_there() {
    let dir = tempdir().unwrap();
    let (k, c) = (here(dir.path()), chain(dir.path()));
    let missing = Err(Refused::Missing);
    assert_eq!(k.open(&c, owner(false), SOON).await, missing);
    k.open(&c, owner(true), SOON).await.unwrap();
    c.forget("one").await.unwrap();
    for may_create in [false, true] {
        assert_eq!(k.open(&c, owner(may_create), SOON).await, missing);
    }
    assert!(!c.has("one") && k.has("one").unwrap());
    assert_eq!(c.made.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn takes_no_error_for_a_missing_key() {
    let dir = tempdir().unwrap();
    let (k, c) = (here(dir.path()), chain(dir.path()));
    *c.locked.lock().unwrap() = true;
    assert!(later(k.open(&c, owner(true), SOON).await));
    assert!(!k.has("one").unwrap());
    assert!(c.made.lock().unwrap().is_empty());
    *c.locked.lock().unwrap() = false;
    k.open(&c, owner(true), SOON).await.unwrap();
}

#[tokio::test]
async fn keeps_a_key_that_was_there_whatever_goes_wrong() {
    let dir = tempdir().unwrap();
    let (k, c) = (here(dir.path()), chain(dir.path()));
    c.make("one").await.unwrap();
    // As if the app was closed before it made the file.
    let opened = k.open(&c, owner(false), SOON).await;
    assert_eq!(opened, Err(Refused::Missing));
    assert!(c.has("one"));
    k.open(&c, owner(true), SOON).await.unwrap();
    let other = here(dir.path());
    let opened = other.open(&c, owner(true), SOON).await;
    assert_eq!(opened, Err(Refused::Busy));
    assert!(c.has("one"));
}

#[tokio::test]
async fn deletes_the_file_and_then_its_key() {
    let dir = tempdir().unwrap();
    let (k, c) = (here(dir.path()), chain(dir.path()));
    k.open(&c, owner(true), SOON).await.unwrap();
    // While another has the file, neither goes.
    let other = here(dir.path());
    assert_eq!(other.remove(&c, "one", SOON).await, Err(Refused::Busy));
    assert!(c.has("one") && k.has("one").unwrap());
    // The file goes even if the key can't yet, and asking again finishes it.
    *c.locked.lock().unwrap() = true;
    assert!(later(k.remove(&c, "one", SOON).await));
    assert!(!k.has("one").unwrap());
    *c.locked.lock().unwrap() = false;
    assert!(c.has("one"));
    k.remove(&c, "one", SOON).await.unwrap();
    assert!(!c.has("one"));
}

#[tokio::test]
async fn leaves_no_key_for_a_session_deleted_meanwhile() {
    let dir = tempdir().unwrap();
    let k = here(dir.path());
    let c = Chain {
        deletes: Some(k.clone()),
        ..chain(dir.path())
    };
    let opened = k.open(&c, owner(true), SOON).await;
    assert_eq!(opened, Err(Refused::Missing));
    assert_eq!(c.made.lock().unwrap().len(), 1);
    assert!(!c.has("one") && !k.has("one").unwrap());
}
