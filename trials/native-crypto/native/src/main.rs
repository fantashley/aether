//! Trial stand-ins for the two native parts of an iPhone build.
//!   native serve  <dir>                 the app's side of the bridge (stdio)
//!   native notify <session.json> <dir> <room> <event>   the notification extension
use std::{io::Write, time::Instant};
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
const LOCK: &str = "cross_process_lock";
const GENERATION: &str = "generation-counter";
const HOLDER: &str = "aether-app";
const LEASE_MS: u32 = 5_000;

async fn generation(s: &SqliteCryptoStore) -> Result<Option<u64>> {
    Ok(s.get_custom_value(GENERATION).await?.map(|v| u64::from_le_bytes(v.try_into().unwrap_or_default())))
}

/// Frames in: [len u32][op u8][body]. Ops: 0 a store call, 1 suspend, 2 resume.
/// A page whose engine loaded before another process wrote is refused for good.
async fn serve(dir: &str) -> Result<()> {
    let store = SqliteCryptoStore::open_with_key(dir, Some(&KEY)).await?;
    let (mut i, mut o) = (tokio::io::stdin(), tokio::io::stdout());
    let mut mine: Option<u64> = None;
    let mut held = false;
    let mut stale = false;
    let mut leased = Instant::now();
    loop {
        let Ok(n) = i.read_u32_le().await else { break };
        let mut b = vec![0; n as usize];
        i.read_exact(&mut b).await?;
        let (op, body) = b.split_first().context("empty frame")?;
        let mut why = None;
        if *op == 1 {
            if held { store.try_take_leased_lock(0, LOCK, HOLDER).await?; }
            held = false;
        } else {
            if !held || leased.elapsed().as_millis() > (LEASE_MS / 2) as u128 {
                // Another process may be finishing: its lease ends by itself.
                let asked = Instant::now();
                let mut got = store.try_take_leased_lock(LEASE_MS, LOCK, HOLDER).await?;
                while got.is_none() && asked.elapsed().as_secs() < 10 {
                    tokio::time::sleep(std::time::Duration::from_millis(20)).await;
                    got = store.try_take_leased_lock(LEASE_MS, LOCK, HOLDER).await?;
                }
                if asked.elapsed().as_millis() > 50 { eprintln!("app waited {} ms for the lock", asked.elapsed().as_millis()); }
                if got.is_none() {
                    why = Some("BUSY: another process has the keys");
                } else {
                    leased = Instant::now();
                    let now = generation(&store).await?;
                    match mine {
                        None => {
                            let g = now.map_or(0, |g| g.wrapping_add(1));
                            store.set_custom_value(GENERATION, g.to_le_bytes().to_vec()).await?;
                            mine = Some(g);
                        }
                        Some(g) if now != Some(g) => stale = true,
                        _ => {}
                    }
                    held = true;
                }
            }
            if stale { why = Some("STALE: another process has written since this engine loaded"); }
        }
        let reply = match (why, op) {
            (Some(w), _) => wire::refuse(w),
            (None, 0) => wire::serve(&store, body).await,
            _ => wire::enc(&Ok::<(), String>(())).map_err(|e| anyhow!("{e}"))?,
        };
        o.write_u32_le(reply.len() as u32).await?;
        o.write_all(&reply).await?;
        o.flush().await?;
    }
    if held { store.try_take_leased_lock(0, LOCK, HOLDER).await?; }
    Ok(())
}

async fn notify(session: &str, dir: &str, room: &str, event: &str) -> Result<serde_json::Value> {
    let s: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(session)?)?;
    let t = Instant::now();
    let get = |k: &str| s[k].as_str().map(str::to_owned).ok_or(anyhow!("no {k}"));
    let lock = CrossProcessLockConfig::multi_process("aether-extension");
    // Keys from the shared file; everything else in memory only.
    let config = StoreConfig::new(lock).crypto_store(SqliteCryptoStore::open_with_key(dir, Some(&KEY)).await?);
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
        Some("notify") => { writeln!(std::io::stdout(), "{}", notify(&a[2], &a[3], &a[4], &a[5]).await?)?; Ok(()) }
        _ => Err(anyhow!("usage")),
    }
}
