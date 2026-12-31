//! For a test build only, never merged: https://github.com/fantashley/aether/issues/322
//!
//! What would it cost an iPhone's notification extension to read a message, and
//! a page to keep its keys in a native file? All of it is made up: the account,
//! its keys, the messages, and the homeserver, which is a few answers given from
//! inside the same process. Nothing here knows of Aether's own account or keys.
use std::{collections::BTreeMap, ffi::{CStr, CString, c_char}, path::Path, time::Instant};

use anyhow::{Context, Result, anyhow};
use matrix_sdk::{
    Client, SessionMeta, SessionTokens,
    authentication::matrix::MatrixSession,
    config::StoreConfig,
    cross_process_lock::CrossProcessLockConfig,
    ruma::{
        OwnedOneTimeKeyId, RoomId, UserId,
        api::client::{
            keys::{claim_keys::v3 as claim, get_keys::v3 as get, upload_keys::v3 as upload},
            to_device::send_event_to_device::v3 as to_device,
        },
        device_id, room_id,
        serde::Raw,
        uint, user_id,
    },
};
use matrix_sdk_crypto::{
    EncryptionSettings, OlmMachine, OlmMachineBuilder,
    store::CryptoStore,
    types::requests::AnyOutgoingRequest,
};
use matrix_sdk_sqlite::SqliteCryptoStore;
use matrix_sdk_ui::notification_client::{NotificationClient, NotificationProcessSetup, NotificationStatus, RawNotificationEvent};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::{io::{AsyncReadExt, AsyncWriteExt}, net::{TcpListener, TcpStream}};

mod server;

/// The key file's own. A real one would come from the keychain.
const KEY: [u8; 32] = [7; 32];
/// How many pushes can be measured before it has to be set up again.
const MESSAGES: usize = 30;
/// Messages the homeserver sends along with each one, as a busy room has.
const BEFORE: usize = 15;
/// Every fifth message comes with this many other rooms' keys, as after hours away: with its own, all the homeserver sends at once.
const BACKLOG: usize = 99;
const VALUES: usize = 32;

fn alice() -> &'static UserId { user_id!("@alice:measure.test") }
fn bob() -> &'static UserId { user_id!("@bob:measure.test") }
fn room() -> &'static RoomId { room_id!("!room:measure.test") }

/// A message as the homeserver would have it, and what brings its key.
#[derive(Serialize, Deserialize)]
struct Message { timeline: Vec<Value>, to_device: Vec<Value> }

#[derive(Default)]
struct Keys { device: Option<Value>, once: Vec<(OwnedOneTimeKeyId, Value)> }

/// Do what a machine asks of its homeserver.
async fn answer(m: &OlmMachine, all: &mut BTreeMap<String, Keys>) -> Result<()> {
    for r in m.outgoing_requests().await? {
        match r.request() {
            AnyOutgoingRequest::KeysUpload(u) => {
                let k = all.entry(m.user_id().to_string()).or_default();
                if let Some(d) = &u.device_keys { k.device = Some(serde_json::from_str(d.json().get())?); }
                for (id, key) in &u.one_time_keys { k.once.push((id.clone(), serde_json::from_str(key.json().get())?)); }
                let res = upload::Response::new(BTreeMap::from([("signed_curve25519".into(), uint!(50))]));
                m.mark_request_as_sent(r.request_id(), &res).await?;
            }
            AnyOutgoingRequest::KeysQuery(_) => { m.mark_request_as_sent(r.request_id(), &known(all)?).await?; }
            _ => {}
        }
    }
    Ok(())
}
fn known(all: &BTreeMap<String, Keys>) -> Result<get::Response> {
    let mut res = get::Response::new();
    for (user, k) in all {
        let Some(d) = &k.device else { continue };
        let id = d["device_id"].as_str().context("no device ID")?;
        res.device_keys.insert(user.as_str().try_into()?, BTreeMap::from([(id.into(), Raw::from_json(serde_json::value::to_raw_value(d)?))]));
    }
    Ok(res)
}

/// Held by the app while it sets up or removes the test data, and by the
/// extension, in Swift, for as long as it reads. The file is beside that data and
/// stays: were it removed, two could each hold one of their own.
pub struct Held(#[allow(dead_code)] std::fs::File);
pub async fn hold(shared: &Path) -> Result<Held> {
    let file = std::fs::OpenOptions::new().create(true).truncate(false).write(true).open(shared.join("measure.lock"))?;
    for _ in 0..200 {
        match file.try_lock() {
            Ok(()) => return Ok(Held(file)),
            Err(std::fs::TryLockError::WouldBlock) => tokio::time::sleep(std::time::Duration::from_millis(50)).await,
            Err(std::fs::TryLockError::Error(e)) => return Err(e.into()),
        }
    }
    Err(anyhow!("A notification is still being measured: try again"))
}

/// Make the account and its messages up in `dir`, with `history` room keys
/// besides, as an account that has been around has.
pub async fn set_up(dir: &Path, history: usize) -> Result<()> {
    let _ = std::fs::remove_dir_all(dir);
    std::fs::create_dir_all(dir)?;
    let store = SqliteCryptoStore::open_with_key(dir, Some(&KEY)).await?;
    for i in 0..VALUES { store.set_custom_value(&format!("value{i}"), vec![i as u8; 1500]).await?; }
    let a = OlmMachineBuilder::new(alice(), device_id!("ALICE")).with_crypto_store(store.clone()).build().await?;
    let b = OlmMachine::new(bob(), device_id!("BOB")).await;
    let mut all = BTreeMap::new();
    b.update_tracked_users([alice(), bob()]).await?;
    a.update_tracked_users([alice(), bob()]).await?;
    // Both have to have given their keys before either asks.
    for _ in 0..2 { answer(&a, &mut all).await?; answer(&b, &mut all).await?; }

    // Rooms from before: their keys only, as key backup would bring them.
    let to_none = EncryptionSettings::default();
    for i in 0..history {
        let r = RoomId::parse(format!("!old{}:measure.test", i % 200))?;
        b.discard_room_key(&r).await?;
        b.share_room_key(&r, std::iter::empty(), to_none.clone()).await?;
    }
    let old = b.store().export_room_keys(|_| true).await?;
    a.store().import_exported_room_keys(old, |_, _| {}).await?;

    let (id, _) = b.get_missing_sessions([alice()].into_iter()).await?.context("Bob has a session already")?;
    let (key_id, key) = all.get_mut(alice().as_str()).and_then(|k| k.once.pop()).context("no one-time key")?;
    let mut res = claim::Response::new(BTreeMap::new());
    res.one_time_keys.insert(alice().to_owned(), BTreeMap::from([(device_id!("ALICE").to_owned(), BTreeMap::from([(key_id, Raw::from_json(serde_json::value::to_raw_value(&key)?))]))]));
    b.mark_request_as_sent(&id, &res).await?;

    let mut n = 0;
    for i in 0..MESSAGES {
        let mut to = vec![];
        for j in (0..if i % 5 == 4 { BACKLOG } else { 0 }).map(Some).chain([None]) {
            let r = match j { Some(j) => RoomId::parse(format!("!away{j}:measure.test"))?, None => room().to_owned() };
            b.discard_room_key(&r).await?;
            for r in b.share_room_key(&r, [alice()].into_iter(), EncryptionSettings::default()).await? {
                if let Some(m) = r.messages.get(alice()).and_then(|m| m.values().next()) {
                    to.push(json!({ "type": r.event_type, "sender": bob(), "content": serde_json::from_str::<Value>(m.json().get())? }));
                }
                b.mark_request_as_sent(&r.txn_id, &to_device::Response::new()).await?;
            }
        }
        if to.len() != if i % 5 == 4 { BACKLOG + 1 } else { 1 } { return Err(anyhow!("{} keys were sent", to.len())); }
        let mut timeline = vec![];
        for j in 0..=BEFORE {
            let body = if j == BEFORE { format!("made-up message {}", i + 1) } else { format!("one before it, {j}") };
            let content = b.encrypt_room_event_raw(room(), "m.room.message", &Raw::from_json(serde_json::value::to_raw_value(&json!({ "msgtype": "m.text", "body": body }))?)).await?.content;
            n += 1;
            timeline.push(json!({ "type": "m.room.encrypted", "event_id": format!("$m{i}-{j}"), "sender": bob(), "origin_server_ts": 1_700_000_000_000u64 + n, "content": serde_json::from_str::<Value>(content.json().get())? }));
        }
        let m = Message { timeline, to_device: to };
        std::fs::write(dir.join(format!("message{i}.json")), serde_json::to_vec(&m)?)?;
    }
    store.close().await?;
    std::fs::write(dir.join("next"), "0")?;
    Ok(())
}

/// Read the next made-up message as the extension would: what it says, and how
/// long that took. `https` is a homeserver to say hello to with no account, as
/// the made-up one doesn't need the encryption (TLS) a real one does.
///
/// It's close to what Element X's extension does, not the same: that keeps its
/// state in files too, with smaller caches, and has TLS going while it decrypts.
pub async fn read_next(dir: &Path, https: Option<&str>) -> Result<Value> {
    let t = Instant::now();
    let i: usize = std::fs::read_to_string(dir.join("next")).context("not set up")?.trim().parse()?;
    if i >= MESSAGES { return Err(anyhow!("all {MESSAGES} messages are used up: set it up again")); }
    std::fs::write(dir.join("next"), (i + 1).to_string())?;
    let message: Message = serde_json::from_slice(&std::fs::read(dir.join(format!("message{i}.json")))?)?;
    let keys = message.to_device.len();
    let server = server::Server::start(message).await?;

    let hello = match https {
        // The notification waits for this, so not for long.
        Some(url) => Some(match tokio::time::timeout(std::time::Duration::from_secs(5), async { Client::builder().homeserver_url(url).build().await?.supported_versions().await?; anyhow::Ok(()) }).await {
            Ok(Ok(())) => "ok".to_owned(),
            Ok(Err(e)) => e.to_string(),
            Err(_) => "no answer in 5 s".to_owned(),
        }),
        None => None,
    };
    let hello_ms = t.elapsed().as_millis() as u64;
    let t = Instant::now();

    let store = SqliteCryptoStore::open_with_key(dir, Some(&KEY)).await?;
    let config = StoreConfig::new(CrossProcessLockConfig::multi_process("extension")).crypto_store(store.clone());
    let client = Client::builder().homeserver_url(server.url()).store_config(config).build().await?;
    client.matrix_auth().restore_session(
        MatrixSession {
            meta: SessionMeta { user_id: alice().to_owned(), device_id: device_id!("ALICE").to_owned() },
            tokens: SessionTokens { access_token: "made-up".into(), refresh_token: None },
        },
        matrix_sdk::store::RoomLoadSettings::default(),
    ).await?;
    let opened = t.elapsed();
    let nc = NotificationClient::new(client, NotificationProcessSetup::MultipleProcesses).await?;
    let status = nc.get_notification(room(), &matrix_sdk::ruma::EventId::parse(format!("$m{i}-{BEFORE}"))?).await;
    drop(nc);
    store.close().await?;
    let body = match status? {
        NotificationStatus::Event(n) => match &n.raw_event {
            RawNotificationEvent::Timeline(r) => serde_json::from_str::<Value>(r.json().get())?["content"]["body"].as_str().map(str::to_owned),
            RawNotificationEvent::Invite(_) => None,
        },
        _ => None,
    };
    Ok(json!({ "body": body, "openedMs": opened.as_millis() as u64, "totalMs": t.elapsed().as_millis() as u64, "https": hello, "helloMs": hello_ms, "keys": keys }))
}

/// The app's side: the key file, open while it's measured.
pub struct Calls(SqliteCryptoStore);
impl Calls {
    pub async fn open(dir: &Path) -> Result<Self> { Ok(Self(SqliteCryptoStore::open_with_key(dir, Some(&KEY)).await?)) }
    /// One call from the page. 0: nothing but the way there and back, with as
    /// much returned as was sent. 1: a read (which, u8). 2: a write (which, u8; the value).
    pub async fn call(&self, req: &[u8]) -> Result<Vec<u8>> {
        match req {
            [0, rest @ ..] => Ok(rest.to_vec()),
            [1, i, ..] => self.0.get_custom_value(&format!("value{}", *i as usize % VALUES)).await?.context("not set up"),
            [2, i, value @ ..] => { self.0.set_custom_value(&format!("value{}", *i as usize % VALUES), value.to_vec()).await?; Ok(vec![]) }
            _ => Err(anyhow!("unknown call")),
        }
    }
    pub async fn close(self) -> Result<()> { Ok(self.0.close().await?) }
}

/// For the extension, which is in Swift. The answer is JSON, to be given back to `aether_measure_free`.
///
/// # Safety
/// `dir` is a C string, and `https` one or null.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn aether_measure_read(dir: *const c_char, https: *const c_char) -> *mut c_char {
    let text = |p: *const c_char| (!p.is_null()).then(|| unsafe { CStr::from_ptr(p) }.to_string_lossy().into_owned());
    let (dir, https) = (text(dir), text(https));
    let run = || -> Result<Value> {
        let dir = dir.context("no folder")?;
        tokio::runtime::Builder::new_current_thread().enable_all().build()?.block_on(read_next(Path::new(&dir), https.as_deref()))
    };
    // Swift's own threads have small stacks, and running out of one would look just like running out of memory.
    let out = std::thread::scope(|s| std::thread::Builder::new().stack_size(4 << 20).spawn_scoped(s, run).map(|t| t.join()))
        .map_err(anyhow::Error::from).and_then(|r| r.unwrap_or_else(|_| Err(anyhow!("it panicked")))).unwrap_or_else(|e| json!({ "error": format!("{e:#}") }));
    CString::new(out.to_string()).unwrap_or_default().into_raw()
}
/// # Safety
/// `p` came from `aether_measure_read`, and isn't used again.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn aether_measure_free(p: *mut c_char) {
    if !p.is_null() { drop(unsafe { CString::from_raw(p) }); }
}
