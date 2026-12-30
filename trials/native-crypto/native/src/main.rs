//! Trial stand-ins for the two native parts of an iPhone build.
//!   native serve  <dir>                 the app's side of the bridge (stdio)
//!   native notify <session.json> <dir> <room> <event>   the notification extension
use std::{fs::{File, TryLockError}, io::Write, time::{Duration, Instant}};
use anyhow::{anyhow, Context, Result};
use matrix_sdk::{
    authentication::matrix::MatrixSession, config::StoreConfig,
    cross_process_lock::CrossProcessLockConfig, ruma::{EventId, RoomId}, Client, SessionMeta, SessionTokens,
};
use matrix_sdk_crypto::store::CryptoStore;
use matrix_sdk_sqlite::SqliteCryptoStore;
use matrix_sdk_ui::notification_client::{NotificationClient, NotificationProcessSetup, NotificationStatus, RawNotificationEvent};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const KEY: [u8; 32] = [7; 32]; // Trial only: a real one comes from the keychain.
const TURN: &str = "aether-owner";

/// The one process that may use the keys. The system holds the lock, so it
/// can't run out during a write, and is let go the moment its process dies.
/// The key file is opened only after taking it, and closed before letting go.
async fn lock(dir: &str, wait: Duration) -> Result<Option<File>> {
    std::fs::create_dir_all(dir)?;
    let lock = File::options().create(true).truncate(false).write(true).open(format!("{dir}/owner.lock"))?;
    let t = Instant::now();
    loop {
        match lock.try_lock() {
            Ok(()) => return Ok(Some(lock)),
            Err(TryLockError::WouldBlock) if t.elapsed() < wait => tokio::time::sleep(Duration::from_millis(20)).await,
            Err(TryLockError::WouldBlock) => return Ok(None),
            Err(TryLockError::Error(e)) => return Err(e.into()),
        }
    }
}
/// Count a new owner in the key file, so the last one can tell.
async fn next_turn(s: &SqliteCryptoStore) -> Result<u64> {
    let turn = s.get_custom_value(TURN).await?.map_or(0, |v| u64::from_le_bytes(v.try_into().unwrap_or_default())) + 1;
    s.set_custom_value(TURN, turn.to_le_bytes().to_vec()).await?;
    Ok(turn)
}

/// Frames in: [len u32][op u8][body]. Ops: 0 a store call (body: the engine's
/// number, u32, then the request), 1 suspend, 2 resume, 3 are the keys still
/// that engine's? (body: its number), 4 a new engine starts (the answer is its number). One at a time, so a
/// suspend waits for the calls before it. An engine that was refused once, that
/// another process has come after, or that a newer engine has replaced, is
/// refused for good.
async fn serve(dir: &str) -> Result<()> {
    let wait = Duration::from_secs(10);
    let (mut owner, mut store): (Option<File>, Option<SqliteCryptoStore>) = (None, None);
    let (mut last, mut engine, mut stale) = (0, 0u32, true);
    let (mut i, mut o) = (tokio::io::stdin(), tokio::io::stdout());
    loop {
        let Ok(n) = i.read_u32_le().await else { break };
        let mut b = vec![0; n as usize];
        i.read_exact(&mut b).await?;
        let (op, body) = b.split_first().context("empty frame")?;
        let mut release = *op == 1;
        if *op == 4 || (*op == 2 && owner.is_none() && !stale) {
            if owner.is_none() {
                owner = lock(dir, wait).await?;
                if owner.is_some() {
                    match &store {
                        Some(s) => s.reopen().await?,
                        None => store = Some(SqliteCryptoStore::open_with_key(dir, Some(&KEY)).await?),
                    }
                }
            }
            if let (Some(_), Some(s)) = (&owner, &store) {
                let turn = next_turn(s).await?;
                if *op == 4 { engine += 1; stale = false; } else { stale = turn != last + 1; }
                last = turn;
                release = stale; // Of no more use here: let a new engine have them.
            }
        }
        if release && owner.is_some() {
            if let Some(s) = &store { s.close().await?; }
            owner = None;
        }
        let ok = || wire::enc(&Ok::<u32, String>(engine)).map_err(|e| anyhow!("{e}"));
        let reply = match (op, &store) {
            (1, _) => ok()?,
            (0 | 3, _) if body.get(..4) != Some(&engine.to_le_bytes()[..]) => wire::refuse("STALE: a newer engine has the keys"),
            (4, _) if owner.is_none() => wire::refuse("NOT OWNER: another process has the keys"),
            _ if stale => wire::refuse("STALE: another process has used the keys, or this engine was refused"),
            (op, Some(s)) if owner.is_some() => if *op == 0 { wire::serve(s, &body[4..]).await } else { ok()? },
            (op, _) => { stale |= *op == 0; wire::refuse("NOT OWNER: this process doesn't have the keys") }
        };
        o.write_u32_le(reply.len() as u32).await?;
        o.write_all(&reply).await?;
        o.flush().await?;
    }
    if let (Some(_), Some(s)) = (&owner, &store) { s.close().await?; }
    Ok(())
}

async fn notify(session: &str, dir: &str, room: &str, event: &str) -> Result<serde_json::Value> {
    let s: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(session)?)?;
    let t = Instant::now();
    let get = |k: &str| s[k].as_str().map(str::to_owned).ok_or(anyhow!("no {k}"));
    let sdk_lock = CrossProcessLockConfig::multi_process("aether-extension");
    // Held over every write the SDK makes, some of which its own lock leaves
    // out. Without it, the key file isn't even opened.
    let Some(owner) = lock(dir, Duration::from_millis(500)).await? else {
        return Ok(serde_json::json!({ "busy": true, "totalMs": t.elapsed().as_millis() as u64 }));
    };
    let store = SqliteCryptoStore::open_with_key(dir, Some(&KEY)).await?;
    // The SDK would make a second identity for this device in an empty file.
    if store.load_account().await?.is_none() {
        store.close().await?;
        return Ok(serde_json::json!({ "status": "Aether has put no keys here" }));
    }
    next_turn(&store).await?;
    // Keys from the shared file; everything else in memory only.
    let config = StoreConfig::new(sdk_lock).crypto_store(store.clone());
    let client = Client::builder().homeserver_url(get("homeserver")?).store_config(config).build().await?;
    client.matrix_auth().restore_session(
        MatrixSession {
            meta: SessionMeta { user_id: get("userId")?.parse()?, device_id: get("deviceId")?.into() },
            tokens: SessionTokens { access_token: get("accessToken")?, refresh_token: None },
        },
        matrix_sdk::store::RoomLoadSettings::default(),
    ).await?;
    let opened = t.elapsed().as_millis();
    let nc = NotificationClient::new(client, NotificationProcessSetup::MultipleProcesses).await?;
    let status = nc.get_notification(&RoomId::parse(room)?, &EventId::parse(event)?).await?;
    // iOS keeps an extension's process for the next push, so ending isn't what
    // lets go: close the file, which stops any task of the SDK's still at work.
    drop(nc);
    store.close().await?;
    drop(owner);
    let mut out = match status {
        NotificationStatus::Event(n) => {
            let raw = match &n.raw_event { RawNotificationEvent::Timeline(r) => r.json().get().to_owned(), RawNotificationEvent::Invite(r) => r.json().get().to_owned() };
            let raw: serde_json::Value = serde_json::from_str(&raw)?;
            serde_json::json!({ "sender": n.sender_display_name, "room": n.room_computed_display_name, "type": raw["type"], "body": raw["content"]["body"], "noisy": n.is_noisy, "mention": n.has_mention })
        }
        o => serde_json::json!({ "status": format!("{o:?}") }),
    };
    let peak = std::fs::read_to_string("/proc/self/status")?.lines().filter(|l| l.starts_with("VmHWM") || l.starts_with("RssAnon")).map(|l| l.split_whitespace().collect::<Vec<_>>().join(" ")).collect::<Vec<_>>();
    out["openedMs"] = (opened as u64).into();
    out["totalMs"] = (t.elapsed().as_millis() as u64).into();
    out["memory"] = peak.into();
    Ok(out)
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<()> {
    if std::env::var("RUST_LOG").is_ok() { tracing_subscriber::fmt().with_writer(std::io::stderr).init(); }
    let a: Vec<String> = std::env::args().collect();
    match a.get(1).map(String::as_str) {
        Some("serve") => serve(&a[2]).await,
        Some("notify") => { writeln!(std::io::stdout(), "{}", notify(&a[2], &a[3], &a[4], &a[5]).await?)?; Ok(()) }
        _ => Err(anyhow!("usage")),
    }
}
