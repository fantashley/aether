//! Where the key of each session's file is kept, and when there may be a new one.
use std::time::Duration;

use zeroize::Zeroizing;

use crate::{Keeper, Keys, Refused, Result};

pub type Key = Zeroizing<[u8; 32]>;

/// The iPhone's, in the app; the tests have their own. Any error means that it
/// can't be told for now, as before the phone is first unlocked. Only asked with
/// the keeper's lock: no other process, or engine, is opening or deleting then.
pub trait Keychain: Send + Sync + 'static {
    /// None only if it's certain that there's none.
    fn find(&self, session: &str) -> impl Future<Output = Result<Option<Key>, String>> + Send;
    /// A new one, once it's kept; or the one that's there already.
    fn make(&self, session: &str) -> impl Future<Output = Result<Key, String>> + Send;
    fn forget(&self, session: &str) -> impl Future<Output = Result<(), String>> + Send;
}

/// Whose keys are to be opened: see `Keys`, which has the file's key as well.
pub struct Owner {
    pub session: String,
    pub user_id: String,
    pub device_id: String,
    pub may_create: bool,
}

impl Keeper {
    /// `begin`, with the key from the Keychain. A new key is only made where a new
    /// file may be, and there's none: it couldn't open one that's there.
    pub async fn open(&self, chain: impl Keychain, owner: Owner, wait: Duration) -> Result<u32> {
        let Owner {
            session,
            user_id,
            device_id,
            may_create,
        } = owner;
        let keys = Keys {
            session: session.clone(),
            key: Key::default(),
            user_id,
            device_id,
            may_create,
        };
        let key = move |has_file| async move {
            match chain.find(&session).await.map_err(Refused::Later)? {
                Some(key) => Ok(key),
                // Kept before there's a file, which would be lost without it.
                None if may_create && !has_file => {
                    chain.make(&session).await.map_err(Refused::Later)
                }
                None => Err(Refused::Missing),
            }
        };
        self.begin_with(keys, wait, key).await
    }

    /// Delete a session's file, and then its key. After an error, ask again.
    pub async fn remove(
        &self,
        chain: impl Keychain,
        session: String,
        wait: Duration,
    ) -> Result<()> {
        let name = session.clone();
        let forget = move || async move { chain.forget(&name).await.map_err(Refused::Later) };
        self.delete_and(session, wait, forget).await
    }
}
