//! Keeps the iPhone's message keys, in a file that the app and its notification
//! extension share. See #322 for how this was decided.
//!
//! The crypto engine is in the web view, and only its storage is here. It can't
//! tell that someone else has changed the file under it, and matrix-js-sdk syncs
//! on past a key that it couldn't save, which the homeserver then deletes. So:
//!
//! - **One process at a time** has the file open, and holds a lock on another
//!   that the system lets go if it dies. The lock is taken before the file is
//!   opened, and let go after its last connection is closed.
//! - **Each owner counts a turn** in the lock's file, so one that comes back can
//!   tell whether anyone was there meanwhile. An engine can't write there.
//! - **Each engine has a number,** and only the newest is answered. Once one has
//!   been refused, or any of its calls has failed, it's refused for good: a new
//!   engine, in a new client, then starts from what was saved.
//! - **Only in the foreground** is the lock taken. iOS kills an app that it
//!   suspends holding one.
use std::{
    fs::{File, TryLockError},
    hash::{BuildHasher, RandomState},
    io::{self, ErrorKind, Read, Seek, Write},
    ops::{Deref, DerefMut},
    path::{Path, PathBuf},
    sync::{
        Arc, LazyLock,
        atomic::{AtomicU32, Ordering},
    },
    time::Duration,
};

use matrix_sdk_crypto::store::CryptoStore;
use matrix_sdk_sqlite::SqliteCryptoStore;
use rusqlite::{Connection, OpenFlags};
use tokio::{
    runtime::{Builder, Runtime},
    sync::{Mutex, OwnedMutexGuard, watch},
    time::{Instant, sleep, timeout_at},
};

mod keychain;
pub use keychain::{Key, Keychain, Owner};

/// Never deleted: two processes could then each have a lock of that name.
const LOCK: &str = "owner.lock";
const FILE: &str = "matrix-sdk-crypto.sqlite3";
/// What a deleted session's folder is renamed to, in one step. It's then emptied,
/// and stays: it tells every process that the session was deleted.
const GONE: &str = "gone-";

/// Carries out what keepers are asked, and is never shut down: on a caller's
/// runtime, that could stop halfway, with the file still closing and the lock
/// already let go, or the other way round.
static RUNTIME: LazyLock<Runtime> = LazyLock::new(|| {
    Builder::new_multi_thread()
        .worker_threads(1)
        .thread_name("keeper")
        .enable_time()
        .build()
        .expect("a thread for the keeper")
});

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
    /// Try again, but not at once: the phone may have to be unlocked first.
    #[error("LATER: {0}")]
    Later(String),
    #[error("BROKEN: {0}")]
    Broken(String),
}
fn broken(e: impl std::fmt::Display) -> Refused {
    Refused::Broken(e.to_string())
}
type Result<T, E = Refused> = std::result::Result<T, E>;

/// Which keys an engine is to have.
pub struct Keys {
    /// Aether's own name for the sign-in, which is its folder's too. Never used
    /// again once it's deleted.
    pub session: String,
    pub key: Key,
    pub user_id: String,
    pub device_id: String,
    /// Whether to make a new file if there's none. Only for a device that has
    /// published no keys: others would take the new ones for an impostor's.
    pub may_create: bool,
}

/// How `leave` went.
#[derive(Debug, PartialEq, Eq)]
pub enum Left {
    /// The file is closed, and the engine carries on if nobody else uses it.
    Ready,
    /// There was no time to finish the sync: that engine is refused for good.
    CutOff,
    /// Nothing was done: `come`, or another `leave`, came before it could be.
    Overtaken,
}

#[derive(Clone, Copy)]
enum App {
    Away,
    /// Nothing new starts after this.
    Leaving(Instant),
    Here,
}

/// Apart from `State`, so that it changes at once, whatever is under way.
#[derive(Clone, Copy)]
struct Phase {
    app: App,
    /// Counts the changes, so that a `leave` can tell when it's been overtaken.
    n: u64,
}

/// An open key file, with a runtime of its own. The SDK leaves closing its
/// connections to the runtime it's used on, and doesn't say when that's done.
/// Shutting this one down waits for it.
struct Db {
    store: Option<SqliteCryptoStore>,
    runtime: Option<Runtime>,
}

struct Engine {
    number: u32,
    keys: Keys,
    /// Open only with the lock.
    db: Option<Db>,
    /// The device's public key, as last seen.
    device: Option<String>,
    /// Why it's refused, if it is.
    refused: Option<&'static str>,
    /// Whether it's taking in a sync.
    syncing: bool,
}

/// In this order, as they're dropped in it: the lock goes last.
struct State {
    /// The newest.
    engine: Option<Engine>,
    lock: Option<File>,
    /// The turn this process last counted.
    turn: u64,
}

/// The state, while it's locked. If what was being done to it panics, the engine
/// is refused and the file let go before anyone else gets to see it.
struct Held(OwnedMutexGuard<State>, Keeper);

impl Deref for Held {
    type Target = State;
    fn deref(&self) -> &State {
        &self.0
    }
}
impl DerefMut for Held {
    fn deref_mut(&mut self) -> &mut State {
        &mut self.0
    }
}
impl Drop for Held {
    fn drop(&mut self) {
        if std::thread::panicking() {
            self.refuse("the keeper panicked");
            if let Some(e) = &mut self.engine {
                e.db = None;
            }
            self.lock = None;
            self.1.tell();
        }
    }
}

struct Shared {
    dir: PathBuf,
    state: Arc<Mutex<State>>,
    /// Also told of every change of the state that someone may be waiting for.
    phase: watch::Sender<Phase>,
}

/// An engine's number, which goes up with each. Taken when it's asked for, as
/// another may be let in first: of two, the one asked for later is kept.
#[derive(Debug)]
pub struct Number(u32);

impl Number {
    #[allow(clippy::new_without_default)]
    pub fn new() -> Self {
        static LAST: AtomicU32 = AtomicU32::new(0);
        Self(LAST.fetch_add(1, Ordering::Relaxed) + 1)
    }
}

/// Cheap to clone. What it's asked is carried out one at a time. Whoever stops
/// waiting before its turn is forgotten; after that, it's carried out to its end.
/// Wait for it on a Tokio runtime with a clock. `leave` and `come` can be called
/// from anywhere.
#[derive(Clone)]
pub struct Keeper(Arc<Shared>);

impl Keeper {
    /// `dir`: the folder for all sessions' keys. Until `come`, the app counts as away.
    pub fn new(dir: impl Into<PathBuf>) -> Self {
        Self(Arc::new(Shared {
            dir: dir.into(),
            state: Arc::new(Mutex::new(State {
                engine: None,
                lock: None,
                turn: 0,
            })),
            phase: watch::Sender::new(Phase {
                app: App::Away,
                n: 0,
            }),
        }))
    }

    /// Whether there's a file for this session. An error if that can't be told.
    pub fn has(&self, session: &str) -> Result<bool> {
        let file = folder(&self.0.dir, session)?.join(FILE);
        file.try_exists().map_err(broken)
    }

    /// Start a new engine, and refuse the last one from now on. Waits for the
    /// foreground, then up to `wait` for another process to let go.
    pub async fn begin(&self, keys: Keys, wait: Duration) -> Result<u32> {
        let key = keys.key.clone();
        let key = |_| async { Ok(key) };
        self.begin_with(Number::new(), keys, wait, key).await
    }

    /// `begin`, with the file's key from `key`, which is told whether there's a file.
    /// It's asked with the lock, and never for a session that was deleted.
    async fn begin_with<F: Future<Output = Result<Key>> + Send + 'static>(
        &self,
        Number(number): Number,
        keys: Keys,
        wait: Duration,
        key: impl FnOnce(bool) -> F + Send + 'static,
    ) -> Result<u32> {
        let dir = folder(&self.0.dir, &keys.session)?;
        let gone = gone(&self.0.dir, &keys.session);
        let allowed = |s: &State| match &s.engine {
            // Looked at with the lock too: another process may just have done it.
            _ if gone.try_exists().map_err(broken)? => Err(Refused::Missing),
            Some(e) if e.number > number => Err(Refused::Stale(NEWER)),
            _ => Ok(()),
        };
        let mut s = self.admit(false, Some(wait), allowed).await?;
        let k = self.clone();
        self.to_its_end(async move {
            s.close().await;
            let engine = s.engine.insert(Engine {
                number,
                keys,
                db: None,
                device: None,
                refused: None,
                syncing: false,
            });
            sweep(&k.0.dir);
            let begun = async {
                let has_file = dir.join(FILE).try_exists().map_err(broken)?;
                engine.keys.key = key(has_file).await?;
                engine.open(&dir, engine.keys.may_create).await
            }
            .await;
            if begun.is_err() {
                s.refuse("its keys couldn't be opened");
                s.let_go().await;
            }
            k.tell();
            begun.map(|()| number)
        })
        .await
    }

    /// Answer one of an engine's storage calls. Always an answer, as `serve`'s:
    /// a refusal is one too. With the app away, it waits for it to come back.
    pub async fn call(&self, engine: u32, req: Vec<u8>) -> Vec<u8> {
        let answer = async {
            let mut s = self.admit(true, None, |s| s.allows(engine)).await?;
            let k = self.clone();
            self.to_its_end(async move {
                let db = k.opened(&mut s).await?;
                // The SDK's store panics over some of what it can't find.
                let answer = db
                    .run(async move |store| crypto_wire::serve(&store, &req).await)
                    .await
                    .unwrap_or_else(|_| crypto_wire::refuse("the app's store panicked"));
                if answer.starts_with(br#"{"Err""#) {
                    s.refuse("one of its calls failed");
                    k.tell();
                }
                Ok(answer)
            })
            .await
        };
        let answer: Result<_> = answer.await;
        answer.unwrap_or_else(|e| crypto_wire::refuse(&e.to_string()))
    }

    /// The engine is about to take in a sync: may it? With the app away, or
    /// leaving, it waits.
    pub async fn sync_begins(&self, engine: u32) -> Result<()> {
        let mut s = self.admit(false, None, |s| s.allows(engine)).await?;
        let k = self.clone();
        self.to_its_end(async move {
            k.opened(&mut s).await?;
            if let Some(e) = &mut s.engine {
                e.syncing = true;
            }
            Ok(())
        })
        .await
    }

    /// It has, and has saved how far it got.
    pub async fn sync_ends(&self, engine: u32) {
        let mut s = self.state().await;
        if let Some(e) = s.engine.as_mut().filter(|e| e.number == engine) {
            e.syncing = false;
            self.tell();
        }
    }

    /// The app is going to the background. Lets the sync being taken in finish,
    /// for up to `within`, then closes the file and lets go. A call already
    /// under way by then is waited for, and no other is started. All this from
    /// when it's called, and whether or not it's awaited.
    pub fn leave(&self, within: Duration) -> impl Future<Output = Left> + Send + use<> {
        let deadline = Instant::now() + within;
        let n = self.enter(App::Leaving(deadline));
        let k = self.clone();
        let left = self.to_its_end(async move {
            loop {
                let mut changed = k.0.phase.subscribe();
                let mut s = k.state().await;
                if k.phase().n != n {
                    return Ok(Left::Overtaken);
                }
                let syncing = |e: &Engine| e.syncing && e.refused.is_none();
                let cut = s.engine.as_ref().is_some_and(syncing);
                if cut && Instant::now() < deadline {
                    drop(s);
                    let _ = timeout_at(deadline, changed.changed()).await;
                    continue;
                }
                if cut {
                    s.refuse("the app went to the background in the middle of a sync");
                }
                s.let_go().await;
                // Unless it's come back meanwhile: then it's opened again when needed.
                k.0.phase.send_if_modified(|p| {
                    let still = p.n == n;
                    if still {
                        p.app = App::Away;
                    }
                    still || cut
                });
                return Ok(if cut { Left::CutOff } else { Left::Ready });
            }
        });
        async { left.await.unwrap_or(Left::CutOff) }
    }

    /// The app is in the foreground. The next to need the file takes it back. If
    /// someone else was there, the engine that had it is refused.
    pub fn come(&self) {
        self.enter(App::Here);
    }

    /// Delete a session's keys, after signing out. What's left of one that was
    /// cut short goes the next time. After an error they may still be there, for
    /// another process too: ask again. No process makes keys under that name again.
    pub async fn delete(&self, session: String, wait: Duration) -> Result<()> {
        self.delete_and(session, wait, || async { Ok(()) }).await
    }

    /// `delete`, and then `also`, with the lock. Not if the file couldn't be deleted.
    async fn delete_and<F: Future<Output = Result<()>> + Send + 'static>(
        &self,
        session: String,
        wait: Duration,
        also: impl FnOnce() -> F + Send + 'static,
    ) -> Result<()> {
        let dir = folder(&self.0.dir, &session)?;
        let mut s = self.admit(false, Some(wait), |_| Ok(())).await?;
        let k = self.clone();
        self.to_its_end(async move {
            if s.engine.as_ref().is_some_and(|e| e.keys.session == session) {
                s.refuse("its keys were deleted");
                s.close().await;
            }
            sweep(&k.0.dir);
            let deleted = match bury(&dir, &gone(&k.0.dir, &session)) {
                Ok(()) => also().await,
                Err(e) => Err(broken(e)),
            };
            if s.engine.as_ref().is_none_or(|e| e.db.is_none()) {
                s.let_go().await;
            }
            k.tell();
            deleted
        })
        .await
    }

    /// Wait for the app to be in the foreground, and for the lock. While it's
    /// `leaving` too, if the file is still open. Stops as soon as `allowed` does.
    /// Nothing is lost if this is dropped.
    async fn admit(
        &self,
        leaving: bool,
        wait: Option<Duration>,
        allowed: impl Fn(&State) -> Result<()>,
    ) -> Result<Held> {
        // And which coming it was set after: after the next, it starts again. This
        // may not have been polled in between, as when the app was suspended.
        let mut deadline = None;
        loop {
            let mut changed = self.0.phase.subscribe();
            let mut s = self.state().await;
            allowed(&s)?;
            let Phase { app, n } = self.phase();
            let now = match app {
                App::Here => true,
                App::Leaving(until) => leaving && s.lock.is_some() && Instant::now() < until,
                App::Away => false,
            };
            if !now {
                drop(s);
                let _ = changed.changed().await;
                continue;
            }
            if s.lock.is_some() {
                return Ok(s);
            }
            let took = s.take_lock(&self.0.dir);
            if took != Ok(false) {
                // It may have refused the engine that was waiting for it.
                self.tell();
                if let Err(e) = took.and(allowed(&s)) {
                    s.lock = None;
                    return Err(e);
                }
                return Ok(s);
            }
            drop(s);
            // By the clock, as nobody tells of another process. If it dies, the
            // system lets go for it.
            if let Some(wait) = wait {
                let (_, until) = *deadline.insert(match deadline {
                    Some((after, until)) if after == n => (after, until),
                    _ => (n, Instant::now() + wait),
                });
                if Instant::now() >= until {
                    return Err(Refused::Busy);
                }
            }
            sleep(Duration::from_millis(20)).await;
        }
    }

    /// The engine's file, opened again if it was closed. If it can't be, that
    /// engine is refused.
    async fn opened<'a>(&self, s: &'a mut State) -> Result<&'a Db> {
        const NONE: Refused = Refused::Stale("no engine has started");
        let engine = s.engine.as_mut().ok_or(NONE)?;
        if engine.db.is_none() {
            let dir = folder(&self.0.dir, &engine.keys.session)?;
            if let Err(e) = engine.open(&dir, false).await {
                s.refuse("its keys couldn't be opened again");
                s.let_go().await;
                self.tell();
                return Err(e);
            }
        }
        s.engine.as_ref().and_then(|e| e.db.as_ref()).ok_or(NONE)
    }

    async fn state(&self) -> Held {
        Held(self.0.state.clone().lock_owned().await, self.clone())
    }

    /// Also if whoever asked stops waiting: the rest of it would come after the
    /// state was unlocked, and maybe after the file was let go.
    fn to_its_end<T: Send + 'static, F: Future<Output = Result<T>> + Send + 'static>(
        &self,
        f: F,
    ) -> impl Future<Output = Result<T>> + Send + use<T, F> {
        let task = RUNTIME.spawn(f);
        async { task.await.map_err(broken)? }
    }

    fn phase(&self) -> Phase {
        *self.0.phase.borrow()
    }
    fn enter(&self, app: App) -> u64 {
        let mut n = 0;
        self.0.phase.send_modify(|p| {
            n = p.n + 1;
            *p = Phase { app, n };
        });
        n
    }
    fn tell(&self) {
        self.0.phase.send_modify(|_| {});
    }
}

const NEWER: &str = "a newer engine has the keys";

impl State {
    fn allows(&self, number: u32) -> Result<()> {
        match &self.engine {
            Some(e) if e.number == number => e.refused.map_or(Ok(()), |w| Err(Refused::Stale(w))),
            _ => Err(Refused::Stale(NEWER)),
        }
    }

    /// For good: the first reason stays.
    fn refuse(&mut self, why: &'static str) {
        if let Some(e) = &mut self.engine {
            e.refused.get_or_insert(why);
        }
    }

    /// Take the lock, unless another process has it, and count a turn. If
    /// another has counted one since this process last did, or if that can't be
    /// told, the engine is refused.
    fn take_lock(&mut self, dir: &Path) -> Result<bool> {
        let took = self.try_lock(dir);
        match took {
            Ok(None) => return Ok(false),
            Ok(Some((_, before))) if before == self.turn => {}
            Ok(_) => self.refuse("another process has used the keys"),
            Err(_) => self.refuse("the lock couldn't be taken"),
        }
        let (lock, before) = took?.ok_or(Refused::Busy)?;
        self.turn = before + 1;
        self.lock = Some(lock);
        Ok(true)
    }

    /// The lock, and the turn before this one. Only processes that are running
    /// compare turns, so one that's lost with the power does no harm.
    fn try_lock(&self, dir: &Path) -> Result<Option<(File, u64)>> {
        std::fs::create_dir_all(dir).map_err(broken)?;
        let mut file = File::options()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(dir.join(LOCK))
            .map_err(broken)?;
        match file.try_lock() {
            Ok(()) => {}
            Err(TryLockError::WouldBlock) => return Ok(None),
            Err(TryLockError::Error(e)) => return Err(broken(e)),
        }
        let mut bytes = Vec::new();
        file.read_to_end(&mut bytes).map_err(broken)?;
        let before = match bytes.try_into().map(u64::from_le_bytes) {
            Ok(before) if before < u64::MAX => before,
            // New, or damaged. A turn that no process remembers refuses every
            // engine from before, and lets new ones begin.
            _ => RandomState::new().hash_one(0) >> 1,
        };
        let turn = before + 1;
        // Emptied first: half of a turn written over another could pass for a third.
        file.set_len(0).map_err(broken)?;
        file.rewind().map_err(broken)?;
        file.write_all(&turn.to_le_bytes()).map_err(broken)?;
        Ok(Some((file, before)))
    }

    async fn close(&mut self) {
        if let Some(e) = &mut self.engine
            && let Some(db) = e.db.take()
        {
            // A new engine has made its account since it began.
            if e.device.is_none()
                && let Ok(Ok(Some(a))) = db.run(async |store| store.load_account().await).await
            {
                e.device = Some(a.identity_keys().curve25519.to_base64());
            }
            db.close().await;
        }
    }

    async fn let_go(&mut self) {
        self.close().await;
        self.lock = None;
    }
}

impl Engine {
    async fn open(&mut self, dir: &Path, may_create: bool) -> Result<()> {
        // Looked at first, as the SDK makes one of a file that's missing or empty.
        if !may_create && !is_store(&dir.join(FILE))? {
            return Err(Refused::Missing);
        }
        let db = Db::open(dir, &self.keys.key).await?;
        let checked = self.check(&db, may_create).await;
        match checked {
            Ok(()) => self.db = Some(db),
            Err(_) => db.close().await,
        }
        checked
    }

    /// That it's this device's. The store also needs its account loaded before
    /// it finds its own device.
    async fn check(&mut self, db: &Db, may_create: bool) -> Result<()> {
        let account = db.run(async |store| store.load_account().await).await?;
        let Some(a) = account.map_err(broken)? else {
            // An engine that left before it made its account has yet to.
            return match may_create || self.keys.may_create && self.device.is_none() {
                true => Ok(()),
                false => Err(Refused::Missing),
            };
        };
        let device = a.identity_keys().curve25519.to_base64();
        if a.user_id().as_str() != self.keys.user_id
            || a.device_id().as_str() != self.keys.device_id
            || self.device.as_ref().is_some_and(|d| *d != device)
        {
            return Err(broken("these are another device's keys"));
        }
        self.device = Some(device);
        Ok(())
    }
}

impl Db {
    async fn open(dir: &Path, key: &Key) -> Result<Self> {
        let runtime = Builder::new_multi_thread()
            .worker_threads(1)
            .enable_time()
            .build()
            .map_err(broken)?;
        let (dir, key) = (dir.to_owned(), key.clone());
        let open = async move { SqliteCryptoStore::open_with_key(dir, Some(&key[..])).await };
        let store = runtime.spawn(open).await;
        let mut db = Self {
            store: None,
            runtime: Some(runtime),
        };
        match store.map_err(broken).and_then(|s| s.map_err(broken)) {
            Ok(store) => {
                db.store = Some(store);
                Ok(db)
            }
            Err(e) => {
                db.close().await;
                Err(e)
            }
        }
    }

    /// An error if it panics.
    async fn run<T: Send + 'static, F: Future<Output = T> + Send + 'static>(
        &self,
        f: impl FnOnce(SqliteCryptoStore) -> F,
    ) -> Result<T> {
        let (Some(store), Some(runtime)) = (&self.store, &self.runtime) else {
            return Err(broken("the file is closed"));
        };
        runtime.spawn(f(store.clone())).await.map_err(broken)
    }

    async fn close(self) {
        // Merges the write-ahead log, which connections that close at the same
        // time may each leave to the other.
        let _ = self.run(async |store| store.close().await).await;
        let _ = tokio::task::spawn_blocking(move || drop(self)).await;
    }
}

impl Drop for Db {
    fn drop(&mut self) {
        drop(self.store.take());
        // Waits for what it has under way: the connections closing. In a thread
        // of its own, as Tokio lets none of its own wait like that.
        let runtime = self.runtime.take();
        let _ = std::thread::spawn(move || drop(runtime)).join();
    }
}

/// A session's folder. Its name comes from the page, so it can't be a way out of `dir`.
fn folder(dir: &Path, session: &str) -> Result<PathBuf> {
    let plain = |c: char| c.is_ascii_alphanumeric() || c == '-' || c == '_';
    // In any case: some file systems, such as a Mac's, don't tell them apart.
    let gone = session.to_ascii_lowercase().starts_with(GONE);
    if session.is_empty() || gone || !session.chars().all(plain) {
        return Err(Refused::Broken("not a session's name".into()));
    }
    Ok(dir.join(session))
}

fn gone(dir: &Path, session: &str) -> PathBuf {
    dir.join(format!("{GONE}{session}"))
}

/// Whether the SDK has set this file up as a store: with a version, and then a
/// cipher of its own. It makes whichever is missing, so without both it never
/// was one, or has been damaged since. Changes nothing. Only with the lock.
fn is_store(file: &Path) -> Result<bool> {
    if !file.try_exists().map_err(broken)? {
        return Ok(false);
    }
    // Without the flag that makes a file.
    let flags = OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let db = Connection::open_with_flags(file, flags).map_err(broken)?;
    let table = "SELECT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'kv')";
    let both = "SELECT COUNT(*) = 2 FROM kv WHERE key IN ('version', 'cipher')";
    let has = |sql| db.query_row(sql, [], |row| row.get::<_, bool>(0));
    let set_up = has(table).and_then(|kv| if kv { has(both) } else { Ok(false) });
    set_up.map_err(broken)
}

/// Delete a session's folder, and leave an empty one in its place as `gone`. Only
/// with the lock. Renamed first: one with half its files could pass for a new one.
fn bury(dir: &Path, gone: &Path) -> io::Result<()> {
    match std::fs::rename(dir, gone) {
        Err(e) if e.kind() == ErrorKind::NotFound => match std::fs::create_dir(gone) {
            Err(e) if e.kind() == ErrorKind::AlreadyExists => {}
            made => made?,
        },
        renamed => renamed?,
    }
    empty(gone)
}

fn empty(dir: &Path) -> io::Result<()> {
    for entry in std::fs::read_dir(dir)? {
        let entry = entry?;
        match entry.file_type()?.is_dir() {
            true => std::fs::remove_dir_all(entry.path())?,
            false => std::fs::remove_file(entry.path())?,
        }
    }
    Ok(())
}

/// Delete what's left of deleted sessions. Only with the lock.
fn sweep(dir: &Path) {
    for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        if entry.file_name().to_string_lossy().starts_with(GONE) {
            let _ = empty(&entry.path());
        }
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashSet;

    use super::*;

    #[tokio::test]
    async fn numbers_each_coming_and_leaving() {
        let k = Keeper::new("unused");
        let many = || (0..50_000).map(|_| k.enter(App::Here)).collect::<Vec<_>>();
        let all: HashSet<u64> = std::thread::scope(|s| {
            let (a, b) = (s.spawn(many), s.spawn(many));
            [a, b].into_iter().flat_map(|t| t.join().unwrap()).collect()
        });
        assert_eq!(all.len(), 100_000);
    }

    #[tokio::test]
    async fn closing_waits_for_what_the_runtime_has_under_way() {
        // As the SDK's connections close: in a blocking task that it starts.
        let dir = tempfile::tempdir().unwrap();
        for dropped in [false, true] {
            let db = Db::open(dir.path(), &[7; 32].into()).await.unwrap();
            let (started, start) = std::sync::mpsc::channel();
            let (done, end) = std::sync::mpsc::channel();
            db.runtime.as_ref().unwrap().spawn_blocking(move || {
                started.send(()).unwrap();
                std::thread::sleep(Duration::from_millis(300));
                done.send(()).unwrap();
            });
            start.recv().unwrap();
            match dropped {
                false => db.close().await,
                true => drop(db),
            }
            assert!(end.try_recv().is_ok());
        }
    }

    fn keys() -> Keys {
        Keys {
            session: "one".into(),
            key: [7; 32].into(),
            user_id: "@me:example.org".into(),
            device_id: "PHONE".into(),
            may_create: true,
        }
    }

    #[test]
    fn keeps_the_lock_until_its_closed_whatever_becomes_of_the_caller() {
        let dir = tempfile::tempdir().unwrap();
        let runtime = Runtime::new().unwrap();
        let (k, end) = runtime.block_on(async {
            let k = Keeper::new(dir.path());
            k.come();
            k.begin(keys(), Duration::ZERO).await.unwrap();
            let (started, start) = std::sync::mpsc::channel();
            let (done, end) = std::sync::mpsc::channel();
            let s = k.state().await;
            let db = s.engine.as_ref().unwrap().db.as_ref().unwrap();
            db.runtime.as_ref().unwrap().spawn_blocking(move || {
                started.send(()).unwrap();
                std::thread::sleep(Duration::from_millis(600));
                done.send(()).unwrap();
            });
            start.recv().unwrap();
            drop(s);
            drop(k.leave(Duration::from_secs(20)));
            sleep(Duration::from_millis(100)).await;
            (k, end)
        });
        // In the middle of closing, with the keeper itself dropped as well.
        drop(k);
        runtime.shutdown_background();
        Runtime::new().unwrap().block_on(async {
            let other = Keeper::new(dir.path());
            other.come();
            other.begin(keys(), Duration::from_secs(20)).await.unwrap();
        });
        assert!(end.try_recv().is_ok());
    }

    #[tokio::test]
    async fn refuses_the_engine_if_it_panics_itself() {
        let dir = tempfile::tempdir().unwrap();
        let k = Keeper::new(dir.path());
        k.come();
        let n = k.begin(keys(), Duration::ZERO).await.unwrap();
        let s = k.state().await;
        // In line before it panics.
        let mut next = Box::pin(k.sync_begins(n));
        assert!(
            tokio::time::timeout(Duration::from_millis(50), &mut next)
                .await
                .is_err()
        );
        let panics = k.to_its_end::<(), _>(async move {
            let _s = s;
            panic!("on purpose");
        });
        assert!(panics.await.is_err());
        assert!(matches!(next.await, Err(Refused::Stale(_))));
        assert!(k.state().await.lock.is_none());

        // Who waits for the end of a sync is told at once too.
        let n = k.begin(keys(), Duration::ZERO).await.unwrap();
        k.sync_begins(n).await.unwrap();
        let mut left = Box::pin(k.leave(Duration::from_secs(600)));
        let soon = Duration::from_millis(50);
        assert!(tokio::time::timeout(soon, &mut left).await.is_err());
        let s = k.state().await;
        let panics = k.to_its_end::<(), _>(async move {
            let _s = s;
            panic!("on purpose");
        });
        assert!(panics.await.is_err());
        let left = tokio::time::timeout(Duration::from_secs(20), left).await;
        assert_eq!(left, Ok(Left::Ready));
        assert!(matches!(k.sync_begins(n).await, Err(Refused::Stale(_))));
    }
}
