//! Where the key of each session's file is kept, and when there may be a new one.
use std::time::Duration;

use zeroize::Zeroizing;

use crate::{Keeper, Keys, Refused, Result};

pub type Key = Zeroizing<[u8; 32]>;

/// The iPhone's, in the app; the tests have their own. Any error means that it
/// can't be told for now, as before the phone is first unlocked.
pub trait Keychain: Sync {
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
    pub async fn open(&self, chain: &impl Keychain, owner: Owner, wait: Duration) -> Result<u32> {
        let Owner {
            session,
            user_id,
            device_id,
            may_create,
        } = owner;
        let has_file = self.has(&session)?;
        let (key, new) = match chain.find(&session).await.map_err(Refused::Later)? {
            Some(key) => (key, false),
            None if may_create && !has_file => {
                // Kept before there's a file, which would be lost without it.
                (chain.make(&session).await.map_err(Refused::Later)?, true)
            }
            None => return Err(Refused::Missing),
        };
        let keys = Keys {
            session: session.clone(),
            key,
            user_id,
            device_id,
            may_create,
        };
        let begun = self.begin(keys, wait).await;
        if new && begun == Err(Refused::Missing) {
            // The session was deleted meanwhile, and its key before this one.
            let _ = chain.forget(&session).await;
        }
        begun
    }

    /// Delete a session's file, and then its key. After an error, ask again.
    pub async fn remove(&self, chain: &impl Keychain, session: &str, wait: Duration) -> Result<()> {
        self.delete(session.to_owned(), wait).await?;
        chain.forget(session).await.map_err(Refused::Later)
    }
}
