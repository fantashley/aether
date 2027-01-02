//! What Aether needs of the system that Tauri's own plugins don't do safely.

use tauri::{
    Manager, Runtime, State, Webview,
    async_runtime::Mutex,
    ipc::{InvokeBody, Request},
    plugin::{Builder, TauriPlugin},
};

#[cfg(target_os = "ios")]
pub mod keys;

#[cfg(target_os = "ios")]
tauri::ios_plugin_binding!(init_plugin_aether);

/// The plugin's half in Swift or Kotlin.
#[cfg(mobile)]
struct Phone<R: Runtime>(tauri::plugin::PluginHandle<R>);

/// One file is saved at a time: a phone shows one dialog at a time, and
/// answers for one mustn't be taken for another's.
#[derive(Default)]
struct Saving(Mutex<()>);

/// On iOS, add this after the notification plugin: it guards it (see AetherPlugin.swift).
pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("aether")
        .invoke_handler(tauri::generate_handler![
            save_file,
            note_notified,
            take_tapped,
            match_theme,
            haptic,
            push_token,
            stop_push,
            pushed,
            clear_pushed,
            save_room_names,
            keep_tokens,
            kept_tokens,
            forget_tokens,
            open_keys,
            has_keys,
            call_keys,
            keys_sync_begins,
            keys_sync_ends,
            remove_keys
        ])
        .setup(|app, _api| {
            app.manage(Saving::default());
            app.manage(Tokens::default());
            #[cfg(target_os = "ios")]
            app.manage(Phone(_api.register_ios_plugin(init_plugin_aether)?));
            #[cfg(target_os = "android")]
            app.manage(Phone(_api.register_android_plugin(
                "com.fantashley.aether.plugin",
                "AetherPlugin",
            )?));
            Ok(())
        })
        .build()
}

/// Ask where to save a file, and save it there whole or not at all: a file
/// already there is only replaced by the finished new one (on Android, never:
/// see AetherPlugin.kt). The contents are the request's body, and the suggested name its
/// `name` header, as a URI component. Says whether it was saved, or saving was
/// canceled.
#[tauri::command]
async fn save_file<R: Runtime>(
    webview: Webview<R>,
    saving: State<'_, Saving>,
    request: Request<'_>,
) -> Result<bool, String> {
    let bytes = body(&request)?;
    let name = request
        .headers()
        .get("name")
        .and_then(|name| name.to_str().ok())
        .unwrap_or_default();
    let name = file_name(name);

    let _one_at_a_time = saving.0.lock().await;
    save(webview, name, bytes)
        .await
        .map_err(|err| format!("Couldn't save the file: {err}"))
}

/// The bytes that came with a request.
fn body(request: &Request<'_>) -> Result<Vec<u8>, String> {
    match request.body() {
        InvokeBody::Raw(bytes) => Ok(bytes.clone()),
        // How they come where a request can't have a body.
        InvokeBody::Json(json) => {
            serde_json::from_value(json.clone()).map_err(|err| err.to_string())
        }
    }
}

/// The longest name to suggest, in bytes.
const MAX_NAME: usize = 200;

/// A name that is only a name, whatever was asked for.
fn file_name(encoded: &str) -> String {
    let mut bytes = Vec::with_capacity(encoded.len());
    let mut rest = encoded.as_bytes();
    while let [first, tail @ ..] = rest {
        let hex = tail
            .get(..2)
            .filter(|_| *first == b'%')
            .and_then(|hex| u8::from_str_radix(std::str::from_utf8(hex).ok()?, 16).ok());
        bytes.push(hex.unwrap_or(*first));
        rest = if hex.is_some() { &tail[2..] } else { tail };
    }
    let name: String = String::from_utf8_lossy(&bytes)
        .chars()
        .map(|c| {
            if c.is_control() || r#"/\:*?"<>|"#.contains(c) {
                '_'
            } else {
                c
            }
        })
        .collect();
    let name = name.trim_matches(|c: char| c == '.' || c.is_whitespace());
    if name.is_empty() {
        return "file".to_owned();
    }
    // Systems allow 255 bytes. Keep the extension, which says what it is.
    let (stem, extension) = match name.rfind('.') {
        Some(dot) if name.len() - dot <= 20 => name.split_at(dot),
        _ => (name, ""),
    };
    let stem = &stem[..stem.floor_char_boundary(MAX_NAME - extension.len())];
    format!("{stem}{extension}")
}

type Failure = Box<dyn std::error::Error + Send + Sync>;

#[cfg(desktop)]
async fn save<R: Runtime>(
    webview: Webview<R>,
    name: String,
    bytes: Vec<u8>,
) -> Result<bool, Failure> {
    use tauri_plugin_dialog::DialogExt;
    // The dialog blocks, so not on a thread that others wait for.
    tauri::async_runtime::spawn_blocking(move || {
        let chosen = webview
            .dialog()
            .file()
            .set_parent(&webview.window())
            .set_file_name(name)
            .blocking_save_file();
        let Some(path) = chosen else { return Ok(false) };
        write_whole(&path.into_path()?, &bytes)?;
        Ok(true)
    })
    .await?
}

/// Write a file beside `path`, then put it in its place in one step. What
/// Aether saves was private (recovery keys, decrypted files, tokens), so from the
/// start only its owner can read it, whoever could read a file it replaces.
fn write_whole(path: &std::path::Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    // Through a link, so that it's what it leads to that is replaced.
    let path = &path.canonicalize().unwrap_or_else(|_| path.to_owned());
    let folder = path.parent().ok_or(std::io::ErrorKind::InvalidInput)?;
    let mut file = tempfile::Builder::new()
        .prefix(".aether-")
        .tempfile_in(folder)?;
    file.write_all(bytes)?;
    file.as_file().sync_all()?;
    file.persist(path)?;
    Ok(())
}

/// A notification, and what it's about, as src/native.ts puts it.
#[derive(serde::Serialize, serde::Deserialize)]
struct Notified {
    id: Option<i32>,
    about: Option<String>,
}

/// Ask the plugin's half in Swift or Kotlin. What notifications are about is
/// kept there: Tauri's notification plugin doesn't say which was tapped on
/// Android, nor know of an iPhone's pushes, and a phone can close the app while
/// its notifications stay up.
async fn ask_phone<R: Runtime, T: serde::de::DeserializeOwned>(
    _webview: Webview<R>,
    _command: &str,
    _args: impl serde::Serialize,
) -> Result<T, String> {
    #[cfg(mobile)]
    return _webview
        .state::<Phone<R>>()
        .0
        .run_mobile_plugin_async(_command, _args)
        .await
        .map_err(|err| err.to_string());
    #[cfg(desktop)]
    Err("only on a phone".to_owned())
}

/// Keep what a notification is about, on Android. Once this is done, it can be shown.
#[tauri::command]
async fn note_notified<R: Runtime>(
    webview: Webview<R>,
    id: i32,
    about: String,
) -> Result<(), String> {
    let about = Notified {
        id: Some(id),
        about: Some(about),
    };
    ask_phone(webview, "noteNotified", about).await
}

/// Which notification was tapped last, if it hasn't been asked before. On iOS,
/// only pushes, and what they're about.
#[tauri::command]
async fn take_tapped<R: Runtime>(webview: Webview<R>) -> Result<Notified, String> {
    let none = Notified {
        id: None,
        about: None,
    };
    ask_phone(webview, "takeTapped", none).await
}

/// Where a push for this app goes, as Push.swift puts it.
#[derive(serde::Serialize, serde::Deserialize)]
struct PushToken {
    token: String,
    sandbox: bool,
    turn: i64,
}

/// Turn on pushes, on iOS, and say where to send them. Apple may only answer
/// once there's a connection.
#[tauri::command]
async fn push_token<R: Runtime>(webview: Webview<R>) -> Result<PushToken, String> {
    ask_phone(webview, "pushToken", ()).await
}

/// Turn off pushes, take down those that are up, and forget what rooms are called.
#[tauri::command]
async fn stop_push<R: Runtime>(webview: Webview<R>) -> Result<(), String> {
    ask_phone(webview, "stopPush", ()).await
}

/// A push that's up, and the message it's about.
#[derive(serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct Pushed {
    id: String,
    room_id: String,
    event_id: Option<String>,
    /// The app's own, from src/matrix/push.ts.
    tag: Option<String>,
}

/// The pushes that are up.
#[tauri::command]
async fn pushed<R: Runtime>(webview: Webview<R>) -> Result<Vec<Pushed>, String> {
    #[derive(serde::Deserialize)]
    struct Up {
        pushed: Vec<Pushed>,
    }
    let up: Up = ask_phone(webview, "pushed", ()).await?;
    Ok(up.pushed)
}

/// Take down pushes by their ids.
#[tauri::command]
async fn clear_pushed<R: Runtime>(webview: Webview<R>, ids: Vec<String>) -> Result<(), String> {
    ask_phone(webview, "clearPushed", serde_json::json!({ "ids": ids })).await
}

/// Keep what rooms are called, for the pushes with this tag to say, on iOS.
/// `turn` is as `push_token` said, and `order` goes up with each call: see
/// Push.swift, which refuses what comes too late.
#[tauri::command]
async fn save_room_names<R: Runtime>(
    webview: Webview<R>,
    turn: i64,
    order: i64,
    tag: String,
    names: std::collections::HashMap<String, String>,
) -> Result<(), String> {
    let args = serde_json::json!({ "turn": turn, "order": order, "tag": tag, "names": names });
    ask_phone(webview, "saveRoomNames", args).await
}

/// The session's latest tokens, in a folder of their own: see src/matrix/keptTokens.ts.
/// One thing is done with them at a time.
#[derive(Default)]
struct Tokens(Mutex<()>);

const TOKENS: &str = "tokens.json";

/// In the app's own folder, as the web view's storage is.
fn tokens_folder<R: Runtime>(webview: &Webview<R>) -> Result<std::path::PathBuf, String> {
    let folder = webview.path().app_local_data_dir();
    Ok(folder.map_err(|err| err.to_string())?.join("tokens"))
}

/// Delete what's beside the file: a newer one that was being written when the app was closed.
fn sweep(folder: &std::path::Path) -> std::io::Result<()> {
    for entry in std::fs::read_dir(folder)? {
        let entry = entry?;
        if entry.file_name() != TOKENS {
            std::fs::remove_file(entry.path())?;
        }
    }
    Ok(())
}

fn read_tokens(folder: &std::path::Path) -> std::io::Result<Option<String>> {
    let missing = |err: &std::io::Error| err.kind() == std::io::ErrorKind::NotFound;
    match sweep(folder).and_then(|()| std::fs::read_to_string(folder.join(TOKENS))) {
        Ok(tokens) => Ok(Some(tokens)),
        Err(err) if missing(&err) => Ok(None),
        Err(err) => Err(err),
    }
}

/// Delete the tokens, unless they can be read and are another session's.
fn delete_tokens(folder: &std::path::Path, session: &str) -> std::io::Result<()> {
    let kept = read_tokens(folder).ok().flatten();
    let kept = kept.and_then(|kept| serde_json::from_str::<serde_json::Value>(&kept).ok());
    if kept.is_some_and(|kept| kept["sessionId"] != session) {
        return Ok(());
    }
    match std::fs::remove_dir_all(folder) {
        Err(err) if err.kind() != std::io::ErrorKind::NotFound => Err(err),
        _ => Ok(()),
    }
}

/// Keep the session's latest tokens. Once this is done, they're on disk.
#[tauri::command]
async fn keep_tokens<R: Runtime>(
    webview: Webview<R>,
    one: State<'_, Tokens>,
    tokens: String,
) -> Result<(), String> {
    let _one_at_a_time = one.0.lock().await;
    let folder = tokens_folder(&webview)?;
    std::fs::create_dir_all(&folder).map_err(|err| err.to_string())?;
    // Before there's anything in it. Android's rules for backups leave it out already.
    #[cfg(target_os = "ios")]
    ask_phone::<R, ()>(
        webview,
        "keepOutOfBackups",
        serde_json::json!({ "path": folder }),
    )
    .await?;
    sweep(&folder)
        .and_then(|()| write_whole(&folder.join(TOKENS), tokens.as_bytes()))
        .map_err(|err| err.to_string())
}

/// The tokens kept last, if there are any.
#[tauri::command]
async fn kept_tokens<R: Runtime>(
    webview: Webview<R>,
    one: State<'_, Tokens>,
) -> Result<Option<String>, String> {
    let _one_at_a_time = one.0.lock().await;
    read_tokens(&tokens_folder(&webview)?).map_err(|err| err.to_string())
}

/// Delete this session's tokens, as it's over.
#[tauri::command]
async fn forget_tokens<R: Runtime>(
    webview: Webview<R>,
    one: State<'_, Tokens>,
    session_id: String,
) -> Result<(), String> {
    let _one_at_a_time = one.0.lock().await;
    delete_tokens(&tokens_folder(&webview)?, &session_id).map_err(|err| err.to_string())
}

/// What the page may ask of the iPhone's file of message keys: see keys.rs and
/// src/matrix/appKeys.ts. Only an iPhone has one. What's refused starts with why,
/// as `aether_keeper::Refused` puts it.
#[cfg(not(target_os = "ios"))]
const NO_KEY_FILE: &str = "BROKEN: only an iPhone keeps message keys in a file";

/// How long to wait for another process to let go of the keys.
#[cfg(target_os = "ios")]
const KEYS_WAIT: std::time::Duration = std::time::Duration::from_secs(10);

/// Start an engine on a session's keys, in place of any before it. Says its number.
#[tauri::command]
async fn open_keys<R: Runtime>(
    _app: tauri::AppHandle<R>,
    _session: String,
    _user_id: String,
    _device_id: String,
    _may_create: bool,
) -> Result<u32, String> {
    #[cfg(target_os = "ios")]
    {
        let owner = aether_keeper::Owner {
            session: _session,
            user_id: _user_id,
            device_id: _device_id,
            may_create: _may_create,
        };
        let opened = keys::open(_app, owner, KEYS_WAIT).await;
        opened.map_err(|err| err.to_string())
    }
    #[cfg(not(target_os = "ios"))]
    Err(NO_KEY_FILE.to_owned())
}

/// Whether there's a file for a session.
#[tauri::command]
async fn has_keys(_session: String) -> Result<bool, String> {
    #[cfg(target_os = "ios")]
    return keys::keeper()
        .and_then(|keeper| keeper.has(&_session))
        .map_err(|err| err.to_string());
    #[cfg(not(target_os = "ios"))]
    Err(NO_KEY_FILE.to_owned())
}

/// One of an engine's storage calls: the request's body, answered in bytes. The
/// engine's number is its `engine` header.
#[tauri::command]
async fn call_keys(request: Request<'_>) -> Result<tauri::ipc::Response, String> {
    let engine = request.headers().get("engine");
    let engine = engine.and_then(|engine| engine.to_str().ok()?.parse::<u32>().ok());
    let _engine = engine.ok_or("BROKEN: a storage call of no engine")?;
    let _bytes = body(&request).map_err(|err| format!("BROKEN: {err}"))?;
    #[cfg(target_os = "ios")]
    {
        let keeper = keys::keeper().map_err(|err| err.to_string())?;
        let answer = keeper.call(_engine, _bytes).await;
        Ok(tauri::ipc::Response::new(answer))
    }
    #[cfg(not(target_os = "ios"))]
    Err(NO_KEY_FILE.to_owned())
}

/// An engine is about to take in a sync. Waits while the app is away.
#[tauri::command]
async fn keys_sync_begins(_engine: u32) -> Result<(), String> {
    #[cfg(target_os = "ios")]
    {
        let keeper = keys::keeper().map_err(|err| err.to_string())?;
        let begun = keeper.sync_begins(_engine).await;
        begun.map_err(|err| err.to_string())
    }
    #[cfg(not(target_os = "ios"))]
    Err(NO_KEY_FILE.to_owned())
}

/// It has taken it in, and how far it got is saved.
#[tauri::command]
async fn keys_sync_ends(_engine: u32) -> Result<(), String> {
    #[cfg(target_os = "ios")]
    {
        let keeper = keys::keeper().map_err(|err| err.to_string())?;
        keeper.sync_ends(_engine).await;
        Ok(())
    }
    #[cfg(not(target_os = "ios"))]
    Err(NO_KEY_FILE.to_owned())
}

/// Delete a session's file and its key, for good. After an error, ask again.
#[tauri::command]
async fn remove_keys<R: Runtime>(
    _app: tauri::AppHandle<R>,
    _session: String,
) -> Result<(), String> {
    #[cfg(target_os = "ios")]
    {
        let removed = keys::remove(_app, _session, KEYS_WAIT).await;
        removed.map_err(|err| err.to_string())
    }
    #[cfg(not(target_os = "ios"))]
    Err(NO_KEY_FILE.to_owned())
}

/// Tell a phone how the page looks, for what the system draws over it.
#[tauri::command]
async fn match_theme<R: Runtime>(
    _webview: Webview<R>,
    dark: bool,
    background: String,
) -> Result<(), String> {
    #[cfg(mobile)]
    return _webview
        .state::<Phone<R>>()
        .0
        .run_mobile_plugin_async(
            "matchTheme",
            serde_json::json!({ "dark": dark, "background": background }),
        )
        .await
        .map_err(|err| err.to_string());
    #[cfg(desktop)]
    {
        let _ = (dark, background);
        Ok(())
    }
}

/// Give a tap to feel, as the system does for a press and hold.
#[tauri::command]
async fn haptic<R: Runtime>(_webview: Webview<R>) -> Result<(), String> {
    #[cfg(mobile)]
    return _webview
        .state::<Phone<R>>()
        .0
        .run_mobile_plugin_async("haptic", ())
        .await
        .map_err(|err| err.to_string());
    #[cfg(desktop)]
    Ok(())
}

/// Phones copy a finished file to where the person chooses.
#[cfg(mobile)]
async fn save<R: Runtime>(
    webview: Webview<R>,
    name: String,
    bytes: Vec<u8>,
) -> Result<bool, Failure> {
    #[derive(serde::Deserialize)]
    struct Exported {
        saved: bool,
    }
    #[cfg(target_os = "ios")]
    let folder = tempfile::tempdir()?;
    #[cfg(target_os = "android")]
    let folder = {
        // Kept if Android closes the app: AetherPlugin.kt then finishes the
        // save. So not among the caches, which Android may delete.
        let saving = webview.path().app_local_data_dir()?.join("saving");
        std::fs::create_dir_all(&saving)?;
        tempfile::tempdir_in(saving)?
    };
    let path = folder.path().join(name);
    std::fs::write(&path, bytes)?;
    // On iOS it's deleted when this returns. AetherPlugin.kt does it itself,
    // once it no longer needs the file, which may not be before the next start.
    #[cfg(target_os = "android")]
    let _ = folder.keep();
    let exported: Exported = webview
        .state::<Phone<R>>()
        .0
        .run_mobile_plugin_async("exportFile", serde_json::json!({ "path": path }))
        .await?;
    Ok(exported.saved)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_are_only_names() {
        assert_eq!(file_name("notes.txt"), "notes.txt");
        assert_eq!(file_name("caf%C3%A9%20%E2%98%95.txt"), "café ☕.txt");
        assert_eq!(file_name("..%2F..%2F.bashrc"), "_.._.bashrc");
        assert_eq!(file_name("100%.txt"), "100%.txt");
        assert_eq!(file_name("%2E%2E"), "file");
        assert_eq!(file_name(""), "file");
    }

    #[test]
    fn long_names_are_cut_but_keep_their_extension() {
        let name = file_name(&format!("{}.jpeg", "é".repeat(300)));
        assert!(name.len() <= MAX_NAME && name.len() > MAX_NAME - 4);
        assert!(name.ends_with("é.jpeg"));
        assert_eq!(file_name(&"a".repeat(300)).len(), MAX_NAME);
        assert_eq!(file_name(&format!("a.{}", "b".repeat(300))).len(), MAX_NAME);
    }

    #[test]
    fn replaces_a_file_whole() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("key.txt");
        write_whole(&path, b"old and longer").unwrap();
        write_whole(&path, b"new").unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"new");
        assert_eq!(std::fs::read_dir(folder.path()).unwrap().count(), 1);
    }

    #[cfg(unix)]
    #[test]
    fn only_the_owner_can_read_what_is_saved() {
        use std::os::unix::fs::PermissionsExt;
        let folder = tempfile::tempdir().unwrap();
        for old in [None, Some(0o600), Some(0o644)] {
            let path = folder.path().join("key.txt");
            if let Some(mode) = old {
                std::fs::write(&path, b"old").unwrap();
                std::fs::set_permissions(&path, PermissionsExt::from_mode(mode)).unwrap();
            }
            write_whole(&path, b"new").unwrap();
            let mode = path.metadata().unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600, "over {old:?}");
            std::fs::remove_file(&path).unwrap();
        }
    }

    #[test]
    fn keeps_the_old_file_when_it_cannot_write() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("taken");
        std::fs::create_dir(&path).unwrap();
        std::fs::write(path.join("inside"), b"kept").unwrap();
        assert!(write_whole(&path, b"new").is_err());
        assert_eq!(std::fs::read(path.join("inside")).unwrap(), b"kept");
        assert_eq!(std::fs::read_dir(folder.path()).unwrap().count(), 1);
    }

    #[test]
    fn tokens_go_with_their_session_and_nothing_is_left() {
        let app = tempfile::tempdir().unwrap();
        let folder = app.path().join("tokens");
        assert_eq!(read_tokens(&folder).unwrap(), None);
        delete_tokens(&folder, "s1").unwrap();

        std::fs::create_dir(&folder).unwrap();
        write_whole(&folder.join(TOKENS), br#"{"sessionId":"s1"}"#).unwrap();
        std::fs::write(folder.join(".aether-cut-short"), b"newer").unwrap();
        delete_tokens(&folder, "s2").unwrap();
        let kept = read_tokens(&folder).unwrap();
        assert_eq!(kept.as_deref(), Some(r#"{"sessionId":"s1"}"#));
        assert_eq!(std::fs::read_dir(&folder).unwrap().count(), 1);

        std::fs::write(folder.join(".aether-cut-short"), b"newer").unwrap();
        delete_tokens(&folder, "s1").unwrap();
        assert!(!folder.exists());

        std::fs::create_dir(&folder).unwrap();
        std::fs::write(folder.join(TOKENS), b"no sense").unwrap();
        delete_tokens(&folder, "s1").unwrap();
        assert!(!folder.exists());
    }
}
