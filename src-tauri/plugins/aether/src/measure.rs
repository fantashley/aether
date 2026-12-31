//! For a test build only, never merged: https://github.com/fantashley/aether/issues/322
//! Made-up keys, in a folder that the notification extension can open too. See src-tauri/measure.
use super::*;
use aether_measure::Calls;
use std::path::PathBuf;
use tauri::async_runtime::RwLock;

/// The made-up key file, while calls to it are being timed.
#[derive(Default)]
pub struct Measuring(RwLock<Option<Calls>>);

async fn folder<R: Runtime>(webview: Webview<R>) -> Result<PathBuf, String> {
    #[derive(serde::Deserialize)]
    struct Folder {
        path: PathBuf,
    }
    Ok(ask_phone::<R, Folder>(webview, "sharedFolder", ()).await?.path)
}
fn text(err: impl std::fmt::Display) -> String {
    format!("{err:#}")
}

/// Make up an account with this many old keys, and its messages. `server` is
/// one for the extension to ask, with no account, which versions it speaks.
#[tauri::command]
pub async fn measure_set_up<R: Runtime>(webview: Webview<R>, measuring: State<'_, Measuring>, keys: usize, server: String) -> Result<u64, String> {
    let mut open = measuring.0.write().await;
    if let Some(calls) = open.take() {
        calls.close().await.map_err(text)?;
    }
    let shared = folder(webview).await?;
    let _held = aether_measure::hold(&shared).await.map_err(text)?;
    let start = std::time::Instant::now();
    aether_measure::set_up(&shared.join("measure"), keys).await.map_err(text)?;
    std::fs::write(shared.join("measure/server"), server).map_err(text)?;
    Ok(start.elapsed().as_millis() as u64)
}

#[tauri::command]
pub async fn measure_open<R: Runtime>(webview: Webview<R>, measuring: State<'_, Measuring>) -> Result<(), String> {
    let mut open = measuring.0.write().await;
    let dir = folder(webview).await?.join("measure");
    if !dir.join("next").exists() {
        return Err("Set it up first".to_owned());
    }
    if open.is_none() {
        *open = Some(Calls::open(&dir).await.map_err(text)?);
    }
    Ok(())
}

/// One call from the page, as bytes both ways: see `Calls::call`.
#[tauri::command]
pub async fn measure_call(measuring: State<'_, Measuring>, request: Request<'_>) -> Result<tauri::ipc::Response, String> {
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("The call came as JSON, not bytes".to_owned());
    };
    let open = measuring.0.read().await;
    let calls = open.as_ref().ok_or("It isn't open")?;
    Ok(tauri::ipc::Response::new(calls.call(bytes).await.map_err(text)?))
}

/// iOS ends an app that's put away with such a file in use, so only open while it's timed.
#[tauri::command]
pub async fn measure_close(measuring: State<'_, Measuring>) -> Result<(), String> {
    match measuring.0.write().await.take() {
        Some(calls) => calls.close().await.map_err(text),
        None => Ok(()),
    }
}

/// What the extension wrote down, a line of JSON for each start and each end.
#[tauri::command]
pub async fn measure_log<R: Runtime>(webview: Webview<R>) -> Result<String, String> {
    match std::fs::read_to_string(folder(webview).await?.join("measure-log.jsonl")) {
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(String::new()),
        log => log.map_err(text),
    }
}

/// Delete all of it.
#[tauri::command]
pub async fn measure_forget<R: Runtime>(webview: Webview<R>, measuring: State<'_, Measuring>) -> Result<(), String> {
    measure_close(measuring).await?;
    let shared = folder(webview).await?;
    let _held = aether_measure::hold(&shared).await.map_err(text)?;
    let gone = |done: std::io::Result<()>| match done {
        Err(err) if err.kind() != std::io::ErrorKind::NotFound => Err(text(err)),
        _ => Ok(()),
    };
    gone(std::fs::remove_dir_all(shared.join("measure")))?;
    gone(std::fs::remove_file(shared.join("measure-log.jsonl")))
}
