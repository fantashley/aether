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
/// Each new owner is counted in the key file, so the last one can tell.
struct Owner { _lock: File, turn: u64 }
async fn own(dir: &str, store: &SqliteCryptoStore, wait: Duration) -> Result<Option<Owner>> {
    let lock = File::options().create(true).truncate(false).write(true).open(format!("{dir}/owner.lock"))?;
    let t = Instant::now();
    loop {
        match lock.try_lock() {
            Ok(()) => break,
            Err(TryLockError::WouldBlock) if t.elapsed() < wait => tokio::time::sleep(Duration::from_millis(20)).await,
            Err(TryLockError::WouldBlock) => return Ok(None),
            Err(TryLockError::Error(e)) => return Err(e.into()),
        }
    }
    let turn = turn(store).await? + 1;
    store.set_custom_value(TURN, turn.to_le_bytes().to_vec()).await?;
    Ok(Some(Owner { _lock: lock, turn }))
}
async fn turn(s: &SqliteCryptoStore) -> Result<u64> {
    Ok(s.get_custom_value(TURN).await?.map_or(0, |v| u64::from_le_bytes(v.try_into().unwrap_or_default())))
}

/// Frames in: [len u32][op u8][body]. Ops: 0 a store call, 1 suspend, 2 resume.
/// One at a time, so a suspend waits for the calls before it. Calls are
/// answered only while this process owns the keys, and never again once
/// another has owned them: the page must then start a new engine.
async fn serve(dir: &str) -> Result<()> {
    let store = SqliteCryptoStore::open_with_key(dir, Some(&KEY)).await?;
    let (mut i, mut o) = (tokio::io::stdin(), tokio::io::stdout());
    let wait = Duration::from_secs(10);
    let mut owner = own(dir, &store, wait).await?;
    let mut last = owner.as_ref().map(|o| o.turn);
    let mut stale = false;
    loop {
        let Ok(n) = i.read_u32_le().await else { break };
        let mut b = vec![0; n as usize];
        i.read_exact(&mut b).await?;
        let (op, body) = b.split_first().context("empty frame")?;
        match op {
            1 => owner = None,
            2 if owner.is_none() => {
                owner = own(dir, &store, wait).await?;
                if let Some(o) = &owner {
                    stale |= last.is_some_and(|l| o.turn != l + 1);
                    last = Some(o.turn);
                }
            }
            _ => {}
        }
        let why = if *op == 1 { None } else if stale { Some("STALE: another process has used the keys since this engine loaded") }
            else if owner.is_none() { Some("NOT OWNER: this process doesn't have the keys") } else { None };
        let reply = match (why, op) {
            (Some(w), _) => wire::refuse(w),
            (None, 0) => wire::serve(&store, body).await,
            _ => wire::enc(&Ok::<(), String>(())).map_err(|e| anyhow!("{e}"))?,
        };
        o.write_u32_le(reply.len() as u32).await?;
        o.write_all(&reply).await?;
        o.flush().await?;
    }
    Ok(())
}

async fn notify(session: &str, dir: &str, room: &str, event: &str) -> Result<serde_json::Value> {
    let s: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(session)?)?;
    let t = Instant::now();
    let get = |k: &str| s[k].as_str().map(str::to_owned).ok_or(anyhow!("no {k}"));
    let lock = CrossProcessLockConfig::multi_process("aether-extension");
    // Held until this process ends, over every write the SDK makes, some of
    // which its own lock leaves out. Without it, the keys aren't touched.
    let store = SqliteCryptoStore::open_with_key(dir, Some(&KEY)).await?;
    let Some(_owner) = own(dir, &store, Duration::from_millis(500)).await? else {
        return Ok(serde_json::json!({ "busy": true, "totalMs": t.elapsed().as_millis() as u64 }));
    };
    // Keys from the shared file; everything else in memory only.
    let config = StoreConfig::new(lock).crypto_store(store);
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
        Some("notify") => { writeln!(std::io::stdout(), "{}", notify(&a[2], &a[3], &a[4], &a[5]).await?)?; std::process::exit(0) }
        _ => Err(anyhow!("usage")),
    }
}
