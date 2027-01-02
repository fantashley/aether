//! Keeps the iPhone's message keys, in a file that the app and its notification
//! extension share. See #322 for how this was decided.
//!
//! The crypto engine is in the web view, and only its storage is here. It can't
//! tell that someone else has changed the file under it, and matrix-js-sdk syncs
//! on past a key that it couldn't save, which the homeserver then deletes. So:
//!
//! - **One process at a time** has the file open, and holds a lock on another
//!   that the system lets go if it dies. The lock is taken before the file is
//!   opened, and let go after it's closed.
//! - **Each owner counts a turn** in the file, so one that comes back can tell
//!   whether anyone was there meanwhile.
//! - **Each engine has a number,** and only the newest is answered. Once one has
//!   been refused, or any of its calls has failed, it's refused for good: a new
//!   engine, in a new client, then starts from what was saved.
//! - **Only in the foreground** is the lock taken. iOS kills an app that it
//!   suspends holding one.
use std::{
    fs::{File, TryLockError},
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use matrix_sdk_crypto::store::CryptoStore;
use matrix_sdk_sqlite::SqliteCryptoStore;
use tokio::{
    sync::{Mutex, OwnedMutexGuard, watch},
    time::{Instant, sleep, timeout_at},
};
use zeroize::Zeroizing;

/// Never deleted: two processes could then each have a lock of that name.
const LOCK: &str = "owner.lock";
const FILE: &str = "matrix-sdk-crypto.sqlite3";
/// Where a deleted session's folder goes first, in one step.
const GONE: &str = "gone-";
const TURN: &str = "aether-turn";

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum Refused {
    /// Try again: it's let go before long.
    #[error("BUSY: another process has the keys")]
    Busy,
    /// Start a new engine.
    #[error("STALE: {0}")]
    Stale(&'static str),
    /// The session's keys aren't here, and weren't to be made.
    #[error("MISSING: this session's keys aren't in the app's file")]
    Missing,
    #[error("BROKEN: {0}")]
    Broken(String),
}
fn broken(e: impl std::fmt::Display) -> Refused {
    Refused::Broken(e.to_string())
}

/// Which keys an engine is to have.
pub struct Keys {
    /// Aether's own name for the sign-in, which is its folder's too.
    pub session: String,
    pub key: Zeroizing<[u8; 32]>,
    pub user_id: String,
    pub device_id: String,
    /// Whether to make a new file if there's none. Only for a device that has
    /// published no keys: others would take the new ones for an impostor's.
    pub may_create: bool,
}

/// How `leave` went.
#[derive(Debug, PartialEq, Eq)]
pub enum Left {
    /// Whoever comes back first carries on.
    Ready,
    /// There was no time to finish the sync: that engine is refused for good.
    CutOff,
    /// The app came back first, and has kept the file open.
    Stayed,
}

#[derive(Clone, Copy, PartialEq)]
enum App {
    Away,
    Leaving,
    Here,
}

struct Open {
    session: String,
    store: SqliteCryptoStore,
    turn: u64,
    /// The device's public key, as last seen.
    device: Option<String>,
}

struct State {
    app: App,
    /// Held for as long as the file is open.
    lock: Option<File>,
    open: Option<Open>,
    engine: u32,
    /// Why the newest engine is refused, if it is.
    refused: Option<&'static str>,
    /// Whether it's taking in a sync.
    syncing: bool,
}

struct Shared {
    dir: PathBuf,
    state: Arc<Mutex<State>>,
    /// Told of every change that someone may be waiting for.
    changed: watch::Sender<()>,
}

/// Cheap to clone. Its calls are carried out one at a time, and to their end,
/// also if whoever made one stops waiting.
#[derive(Clone)]
pub struct Keeper(Arc<Shared>);

impl Keeper {
    /// `dir`: the folder for all sessions' keys. Until `come`, the app counts as away.
    pub fn new(dir: impl Into<PathBuf>) -> Self {
        Self(Arc::new(Shared {
            dir: dir.into(),
            state: Arc::new(Mutex::new(State {
                app: App::Away,
                lock: None,
                open: None,
                engine: 0,
                refused: Some("no engine has started"),
                syncing: false,
            })),
            changed: watch::Sender::new(()),
        }))
    }

    /// Whether there's a file for this session.
    pub fn has(&self, session: &str) -> bool {
        folder(&self.0.dir, session).is_ok_and(|dir| dir.join(FILE).exists())
    }

    /// Start a new engine, and refuse the last one from now on. Waits for the
    /// foreground, then up to `wait` for another process to let go.
    pub async fn begin(&self, keys: Keys, wait: Duration) -> Result<u32, Refused> {
        self.run(async move |k| {
            let mut s = k.owned(wait).await?;
            s.engine += 1;
            s.syncing = false;
            s.refused = Some("its keys couldn't be opened");
            k.0.changed.send_replace(());
            let begun = k.begin_owned(&mut s, &keys).await;
            match begun {
                Ok(()) => s.refused = None,
                Err(_) => s.let_go().await,
            }
            k.0.changed.send_replace(());
            begun.map(|()| s.engine)
        })
        .await
    }

    async fn begin_owned(&self, s: &mut State, keys: &Keys) -> Result<(), Refused> {
        let dir = folder(&self.0.dir, &keys.session)?;
        s.close().await;
        s.open = None;
        sweep(&self.0.dir);
        // Looked at first, as opening makes one.
        if !keys.may_create && !dir.join(FILE).exists() {
            return Err(Refused::Missing);
        }
        let store = SqliteCryptoStore::open_with_key(&dir, Some(&keys.key[..]))
            .await
            .map_err(broken)?;
        let open = s.open.insert(Open {
            session: keys.session.clone(),
            store,
            turn: 0,
            device: None,
        });
        match open.store.load_account().await.map_err(broken)? {
            Some(a)
                if a.user_id().as_str() != keys.user_id
                    || a.device_id().as_str() != keys.device_id =>
            {
                return Err(Refused::Broken("these are another device's keys".into()));
            }
            Some(a) => open.device = Some(a.identity_keys().curve25519.to_base64()),
            None if keys.may_create => {}
            None => return Err(Refused::Missing),
        }
        open.turn = next_turn(&open.store).await?;
        Ok(())
    }

    /// Answer one of an engine's storage calls. Always an answer, as `serve`'s:
    /// a refusal is one too. With the app away, it waits for it to come back.
    pub async fn call(&self, engine: u32, req: Vec<u8>) -> Vec<u8> {
        let answer = self
            .run(async move |k| {
                let mut s = k.when(engine, |s| s.lock.is_some()).await?;
                let Some(open) = &s.open else {
                    return Err(Refused::Stale("its keys were deleted"));
                };
                let store = open.store.clone();
                // By itself, as the SDK's store panics over some of what it can't find.
                let answer = tokio::spawn(async move { crypto_wire::serve(&store, &req).await })
                    .await
                    .unwrap_or_else(|_| crypto_wire::refuse("the app's store panicked"));
                if answer.starts_with(br#"{"Err""#) {
                    s.refused = Some("one of its calls failed");
                    k.0.changed.send_replace(());
                }
                Ok(answer)
            })
            .await;
        answer.unwrap_or_else(|e| crypto_wire::refuse(&e.to_string()))
    }

    /// The engine is about to take in a sync: may it? With the app away, or
    /// leaving, it waits.
    pub async fn sync_begins(&self, engine: u32) -> Result<(), Refused> {
        self.run(async move |k| {
            let here = |s: &State| s.app == App::Here && s.lock.is_some();
            k.when(engine, here).await?.syncing = true;
            Ok(())
        })
        .await
    }

    /// It has, and has saved how far it got.
    pub async fn sync_ends(&self, engine: u32) {
        let mut s = self.0.state.lock().await;
        if s.engine == engine {
            s.syncing = false;
            self.0.changed.send_replace(());
        }
    }

    /// The app is going to the background. Lets the sync being taken in finish,
    /// for up to `within`, then closes the file and lets go.
    pub async fn leave(&self, within: Duration) -> Left {
        let left = self.run(async move |k| {
            let deadline = Instant::now() + within;
            k.0.state.lock().await.app = App::Leaving;
            k.0.changed.send_replace(());
            loop {
                let mut changed = k.0.changed.subscribe();
                let mut s = k.0.state.lock().await;
                if s.app == App::Here {
                    return Ok(Left::Stayed);
                }
                let late = Instant::now() >= deadline;
                if s.syncing && s.refused.is_none() && !late {
                    drop(s);
                    let _ = timeout_at(deadline, changed.changed()).await;
                    continue;
                }
                let cut = s.syncing && s.refused.is_none();
                if cut {
                    s.refused = Some("the app went to the background in the middle of a sync");
                }
                s.let_go().await;
                s.app = App::Away;
                k.0.changed.send_replace(());
                return Ok(if cut { Left::CutOff } else { Left::Ready });
            }
        });
        left.await.unwrap_or(Left::CutOff)
    }

    /// The app is in the foreground. Takes the file back for the engine that had
    /// it, waiting up to `wait`. If someone else was there, that engine is
    /// refused. `Busy`: call it again.
    pub async fn come(&self, wait: Duration) -> Result<(), Refused> {
        self.run(async move |k| {
            k.0.state.lock().await.app = App::Here;
            k.0.changed.send_replace(());
            let deadline = Instant::now() + wait;
            loop {
                let mut s = k.0.state.lock().await;
                // Gone again, or there's nothing to take back.
                if s.app != App::Here || s.lock.is_some() || s.refused.is_some() {
                    return Ok(());
                }
                if s.try_own(&k.0.dir)? {
                    if let Err(why) = s.take_back().await {
                        s.refused = Some(why);
                        s.let_go().await;
                    }
                    k.0.changed.send_replace(());
                    return Ok(());
                }
                drop(s);
                pause(deadline).await?;
            }
        })
        .await
    }

    /// Delete a session's keys, after signing out. What's left of one that was
    /// cut short goes the next time.
    pub async fn delete(&self, session: String, wait: Duration) -> Result<(), Refused> {
        self.run(async move |k| {
            let dir = folder(&k.0.dir, &session)?;
            let mut s = k.owned(wait).await?;
            if s.open.as_ref().is_some_and(|o| o.session == session) {
                s.refused = Some("its keys were deleted");
                s.close().await;
                s.open = None;
            }
            // In one step: a folder with half its files could pass for a new one.
            let gone = match dir.exists() {
                true => std::fs::rename(&dir, k.0.dir.join(format!("{GONE}{session}"))),
                false => Ok(()),
            };
            sweep(&k.0.dir);
            if s.open.is_none() {
                s.let_go().await;
            }
            k.0.changed.send_replace(());
            gone.map_err(broken)
        })
        .await
    }

    /// The state, with the app in the foreground and the lock held.
    async fn owned(&self, wait: Duration) -> Result<OwnedMutexGuard<State>, Refused> {
        let mut deadline = None;
        loop {
            let mut changed = self.0.changed.subscribe();
            let mut s = self.0.state.clone().lock_owned().await;
            if s.app != App::Here {
                drop(s);
                let _ = changed.changed().await;
                continue;
            }
            if s.lock.is_some() || s.try_own(&self.0.dir)? {
                return Ok(s);
            }
            drop(s);
            pause(*deadline.get_or_insert_with(|| Instant::now() + wait)).await?;
        }
    }

    /// The state, once `ready`, or why this engine is refused.
    async fn when(
        &self,
        engine: u32,
        ready: impl Fn(&State) -> bool,
    ) -> Result<OwnedMutexGuard<State>, Refused> {
        loop {
            let mut changed = self.0.changed.subscribe();
            let s = self.0.state.clone().lock_owned().await;
            if s.engine != engine {
                return Err(Refused::Stale("a newer engine has the keys"));
            }
            if let Some(why) = s.refused {
                return Err(Refused::Stale(why));
            }
            if ready(&s) {
                return Ok(s);
            }
            drop(s);
            let _ = changed.changed().await;
        }
    }

    /// To its end, even if the caller is dropped: a write that goes on with the
    /// state unlocked could come after the file was let go.
    async fn run<T: Send + 'static, F: Future<Output = Result<T, Refused>> + Send + 'static>(
        &self,
        f: impl FnOnce(Self) -> F,
    ) -> Result<T, Refused> {
        tokio::spawn(f(self.clone())).await.map_err(broken)?
    }
}

impl State {
    fn try_own(&mut self, dir: &Path) -> Result<bool, Refused> {
        std::fs::create_dir_all(dir).map_err(broken)?;
        let lock = File::options()
            .create(true)
            .truncate(false)
            .write(true)
            .open(dir.join(LOCK));
        let lock = lock.map_err(broken)?;
        match lock.try_lock() {
            Ok(()) => self.lock = Some(lock),
            Err(TryLockError::WouldBlock) => return Ok(false),
            Err(TryLockError::Error(e)) => return Err(broken(e)),
        }
        Ok(true)
    }

    /// Open the file again for the engine that had it, if nobody else has been there.
    async fn take_back(&mut self) -> Result<(), &'static str> {
        const FAILED: &str = "its keys couldn't be opened again";
        let open = self.open.as_mut().ok_or(FAILED)?;
        open.store.reopen().await.map_err(|_| FAILED)?;
        // The store also needs its account loaded before it finds its own device.
        let account = open.store.load_account().await.map_err(|_| FAILED)?;
        let device = account.map(|a| a.identity_keys().curve25519.to_base64());
        let turn = next_turn(&open.store).await.map_err(|_| FAILED)?;
        if turn != open.turn + 1 || device != open.device {
            return Err("another process has used the keys");
        }
        open.turn = turn;
        Ok(())
    }

    /// Close the file. Waits for what's being written.
    async fn close(&mut self) {
        if let (Some(_), Some(open)) = (&self.lock, &mut self.open) {
            // A new engine has made its account since it began.
            if let Ok(Some(a)) = open.store.load_account().await {
                open.device = Some(a.identity_keys().curve25519.to_base64());
            }
            let _ = open.store.close().await;
        }
    }

    async fn let_go(&mut self) {
        self.close().await;
        self.lock = None;
    }
}

/// A little while, or `Busy` if it's too late.
async fn pause(deadline: Instant) -> Result<(), Refused> {
    if Instant::now() >= deadline {
        return Err(Refused::Busy);
    }
    sleep(Duration::from_millis(20)).await;
    Ok(())
}

async fn next_turn(store: &SqliteCryptoStore) -> Result<u64, Refused> {
    let turn = match store.get_custom_value(TURN).await.map_err(broken)? {
        Some(v) => u64::from_le_bytes(v.try_into().map_err(|_| broken("a turn that isn't one"))?),
        None => 0,
    } + 1;
    store
        .set_custom_value(TURN, turn.to_le_bytes().to_vec())
        .await
        .map_err(broken)?;
    Ok(turn)
}

/// A session's folder. Its name comes from the page, so it can't be a way out of `dir`.
fn folder(dir: &Path, session: &str) -> Result<PathBuf, Refused> {
    let plain = |c: char| c.is_ascii_alphanumeric() || c == '-' || c == '_';
    if session.is_empty() || session.starts_with(GONE) || !session.chars().all(plain) {
        return Err(Refused::Broken("not a session's name".into()));
    }
    Ok(dir.join(session))
}

/// Delete what's left of deleted sessions. Only with the lock.
fn sweep(dir: &Path) {
    for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        if entry.file_name().to_string_lossy().starts_with(GONE) {
            let _ = std::fs::remove_dir_all(entry.path());
        }
    }
}
