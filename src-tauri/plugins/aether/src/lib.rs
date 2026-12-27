//! What Aether needs of the system that Tauri's own plugins don't do safely.

use tauri::{
    Manager, Runtime, State, Webview,
    async_runtime::Mutex,
    ipc::{InvokeBody, Request},
    plugin::{Builder, TauriPlugin},
};

#[cfg(target_os = "ios")]
tauri::ios_plugin_binding!(init_plugin_aether);

#[cfg(target_os = "ios")]
struct Ios<R: Runtime>(tauri::plugin::PluginHandle<R>);

/// One file is saved at a time: a phone shows one dialog at a time, and
/// answers for one mustn't be taken for another's.
#[derive(Default)]
struct Saving(Mutex<()>);

/// On iOS, add this after the notification plugin: it guards it (see AetherPlugin.swift).
pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("aether")
        .invoke_handler(tauri::generate_handler![save_file])
        .setup(|app, _api| {
            app.manage(Saving::default());
            #[cfg(target_os = "ios")]
            app.manage(Ios(_api.register_ios_plugin(init_plugin_aether)?));
            Ok(())
        })
        .build()
}

/// Ask where to save a file, and save it there whole or not at all: a file
/// already there is only replaced by the finished new one. The contents are
/// the request's body, and the suggested name its `name` header, as a URI
/// component. Says whether it was saved, or saving was canceled.
#[tauri::command]
async fn save_file<R: Runtime>(
    webview: Webview<R>,
    saving: State<'_, Saving>,
    request: Request<'_>,
) -> Result<bool, String> {
    let bytes = match request.body() {
        InvokeBody::Raw(bytes) => bytes.clone(),
        // How it comes where a request can't have a body.
        InvokeBody::Json(json) => {
            serde_json::from_value(json.clone()).map_err(|err| err.to_string())?
        }
    };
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
/// Aether saves was private (recovery keys, decrypted files), so from the
/// start only its owner can read it, whoever could read a file it replaces.
#[cfg(any(desktop, test))]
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

/// iOS copies a finished file to where the person chooses.
#[cfg(target_os = "ios")]
async fn save<R: Runtime>(
    webview: Webview<R>,
    name: String,
    bytes: Vec<u8>,
) -> Result<bool, Failure> {
    #[derive(serde::Deserialize)]
    struct Exported {
        saved: bool,
    }
    // Deleted again when this returns.
    let folder = tempfile::tempdir()?;
    let path = folder.path().join(name);
    std::fs::write(&path, bytes)?;
    let exported: Exported = webview
        .state::<Ios<R>>()
        .0
        .run_mobile_plugin_async("exportFile", serde_json::json!({ "path": path }))
        .await?;
    Ok(exported.saved)
}

#[cfg(target_os = "android")]
async fn save<R: Runtime>(_: Webview<R>, _: String, _: Vec<u8>) -> Result<bool, Failure> {
    Err("Aether can't save files on Android yet.".into())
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
}
