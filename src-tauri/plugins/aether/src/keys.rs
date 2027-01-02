//! The message keys that the iPhone's app shares with its notification extension,
//! in a file that `aether_keeper` looks after. The file's key, its folder and word
//! of the app coming and going are from KeyFile.swift.
//!
//! Nothing calls this yet: see #322.
use std::{sync::OnceLock, time::Duration};

use aether_keeper::{Keeper, Key, Keychain, Owner, Refused};
use base64::{Engine, prelude::BASE64_STANDARD};
use tauri::{Runtime, plugin::PluginHandle};
use zeroize::Zeroizing;

/// One for the whole app, as there's one foreground. Made when it's first needed:
/// without keys here, the app coming and going is nobody's business.
static KEEPER: OnceLock<Keeper> = OnceLock::new();

unsafe extern "C" {
    fn aether_keys_watch(come: extern "C" fn(), leave: extern "C" fn(f64, isize));
    safe fn aether_keys_left(task: isize);
}

extern "C" fn come() {
    if let Some(keeper) = KEEPER.get() {
        keeper.come();
    }
}

extern "C" fn leave(seconds: f64, task: isize) {
    let within = Duration::try_from_secs_f64(seconds).unwrap_or_default();
    // It begins now, and not when it's first waited on.
    let left = KEEPER.get().map(|keeper| keeper.leave(within));
    tauri::async_runtime::spawn(async move {
        if let Some(left) = left {
            left.await;
        }
        aether_keys_left(task);
    });
}

/// The Keychain, and the folder.
struct Phone<'a, R: Runtime>(&'a PluginHandle<R>);

#[derive(serde::Deserialize)]
struct FileKey {
    key: Option<String>,
}

impl<R: Runtime> Phone<'_, R> {
    async fn ask<T: serde::de::DeserializeOwned>(
        &self,
        command: &str,
        args: serde_json::Value,
    ) -> Result<T, String> {
        let asked = self.0.run_mobile_plugin_async(command, args);
        asked.await.map_err(|err| err.to_string())
    }

    async fn key(&self, command: &str, session: &str) -> Result<Option<Key>, String> {
        let args = serde_json::json!({ "session": session });
        let Some(text) = self.ask::<FileKey>(command, args).await?.key else {
            return Ok(None);
        };
        key_in(text).map(Some)
    }
}

fn key_in(text: String) -> Result<Key, String> {
    let text = Zeroizing::new(text);
    let bytes = BASE64_STANDARD.decode(text.as_bytes()).map(Zeroizing::new);
    let mut key = Key::default();
    match bytes {
        Ok(bytes) if bytes.len() == key.len() => key.copy_from_slice(&bytes),
        _ => return Err("the Keychain's key isn't one".to_owned()),
    }
    Ok(key)
}

impl<R: Runtime> Keychain for Phone<'_, R> {
    async fn find(&self, session: &str) -> Result<Option<Key>, String> {
        self.key("findFileKey", session).await
    }
    async fn make(&self, session: &str) -> Result<Key, String> {
        let key = self.key("makeFileKey", session).await?;
        key.ok_or_else(|| "the Keychain made no key".to_owned())
    }
    async fn forget(&self, session: &str) -> Result<(), String> {
        let args = serde_json::json!({ "session": session });
        self.ask("forgetFileKey", args).await
    }
}

/// The keeper, in its folder.
pub async fn keeper<R: Runtime>(phone: &PluginHandle<R>) -> Result<&'static Keeper, Refused> {
    #[derive(serde::Deserialize)]
    struct Folder {
        path: String,
    }
    if let Some(keeper) = KEEPER.get() {
        return Ok(keeper);
    }
    let phone = Phone(phone);
    let folder = phone.ask::<Folder>("keysFolder", serde_json::json!({}));
    let folder = folder.await.map_err(Refused::Later)?;
    let keeper = KEEPER.get_or_init(|| Keeper::new(folder.path));
    // Once there's someone to tell.
    // SAFETY: as KeyFile.swift declares it, and both can be called at any time.
    unsafe { aether_keys_watch(come, leave) };
    Ok(keeper)
}

/// See `Keeper::open`.
pub async fn open<R: Runtime>(
    phone: &PluginHandle<R>,
    owner: Owner,
    wait: Duration,
) -> Result<u32, Refused> {
    keeper(phone).await?.open(&Phone(phone), owner, wait).await
}

/// See `Keeper::remove`.
pub async fn remove<R: Runtime>(
    phone: &PluginHandle<R>,
    session: &str,
    wait: Duration,
) -> Result<(), Refused> {
    let keeper = keeper(phone).await?;
    keeper.remove(&Phone(phone), session, wait).await
}
