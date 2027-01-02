//! The app's side of an iPhone build, for scripts/realKeys.ts: what the plugin's
//! commands do, and what iOS tells it, over stdin and stdout.
//!
//! A request is its length (u32, of what follows), its number (u32), a name's
//! length (u8), the name, and its body. An answer is its length, its request's
//! number, 1 if it was refused or else 0, and its body. They come in any order.
use std::{path::PathBuf, sync::Arc, time::Duration};

use aether_keeper::{Keeper, Key, Keychain, Left, Number, Owner, Refused};
use serde_json::{Value, json};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt, stdin, stdout},
    sync::Mutex,
};

/// As the iPhone's, but in files beside the sessions' folders: not safe.
#[derive(Clone)]
struct Chain(PathBuf);

impl Keychain for Chain {
    async fn find(&self, session: &str) -> Result<Option<Key>, String> {
        match std::fs::read(self.0.join(session)) {
            Ok(key) => Ok(Some(Key::new(key.try_into().map_err(|_| "not a key")?))),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(e.to_string()),
        }
    }
    async fn make(&self, session: &str) -> Result<Key, String> {
        let mut key = Key::default();
        // Only has to differ from the next one's.
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH);
        let now = now.map_err(|e| e.to_string())?.as_nanos().to_le_bytes();
        key[..16].copy_from_slice(&now);
        std::fs::create_dir_all(&self.0).map_err(|e| e.to_string())?;
        std::fs::write(self.0.join(session), &key[..]).map_err(|e| e.to_string())?;
        Ok(key)
    }
    async fn forget(&self, session: &str) -> Result<(), String> {
        match std::fs::remove_file(self.0.join(session)) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.to_string()),
            _ => Ok(()),
        }
    }
}

const WAIT: Duration = Duration::from_secs(10);

async fn answer(
    keeper: &Keeper,
    chain: Chain,
    left: Option<impl Future<Output = Left>>,
    name: &str,
    body: &[u8],
) -> Result<Vec<u8>, String> {
    let said = |e: Refused| e.to_string();
    if name == "call_keys" {
        let (engine, req) = body.split_first_chunk::<4>().ok_or("no engine")?;
        return Ok(keeper.call(u32::from_le_bytes(*engine), req.to_vec()).await);
    }
    let args: Value = serde_json::from_slice(body).map_err(|e| e.to_string())?;
    let text = |name: &str| args[name].as_str().unwrap_or_default().to_owned();
    let engine = args["engine"].as_u64().unwrap_or_default() as u32;
    let answer = match name {
        "open_keys" => {
            let number = Number::new();
            let owner = Owner {
                session: text("session"),
                user_id: text("userId"),
                device_id: text("deviceId"),
                may_create: args["mayCreate"] == true,
            };
            json!(
                keeper
                    .open(number, chain, owner, WAIT)
                    .await
                    .map_err(said)?
            )
        }
        "has_keys" => json!(keeper.has(&text("session")).map_err(said)?),
        "keys_sync_begins" => json!(keeper.sync_begins(engine).await.map_err(said)?),
        "keys_sync_ends" => json!(keeper.sync_ends(engine).await),
        "remove_keys" => json!(
            keeper
                .remove(chain, text("session"), WAIT)
                .await
                .map_err(said)?
        ),
        // What iOS tells it.
        "come" => json!(null),
        "leave" => json!(match left.ok_or("not told")?.await {
            Left::Ready => "ready",
            Left::CutOff => "cut off",
            Left::Overtaken => "overtaken",
        }),
        _ => return Err(format!("no such request: {name}")),
    };
    serde_json::to_vec(&answer).map_err(|e| e.to_string())
}

#[tokio::main]
async fn main() -> std::io::Result<()> {
    let dir = PathBuf::from(std::env::args().nth(1).expect("a folder"));
    let (keeper, chain) = (Keeper::new(dir.join("keys")), Chain(dir.join("chain")));
    let (mut input, output) = (stdin(), Arc::new(Mutex::new(stdout())));
    while let Ok(length) = input.read_u32_le().await {
        let mut request = vec![0; length as usize];
        input.read_exact(&mut request).await?;
        let (keeper, chain, output) = (keeper.clone(), chain.clone(), output.clone());
        // As in the app, these two take effect before anything asked after them.
        let (name, body) = request[5..].split_at(request[4] as usize);
        let left = (name == b"leave").then(|| {
            let args: Value = serde_json::from_slice(body).unwrap_or_default();
            let within = args["within"].as_u64().unwrap_or_default();
            keeper.leave(Duration::from_millis(within))
        });
        if name == b"come" {
            keeper.come();
        }
        tokio::spawn(async move {
            let (number, rest) = request.split_at(4);
            let (name, body) = rest[1..].split_at(rest[0] as usize);
            let name = String::from_utf8_lossy(name);
            let (refused, body) = match answer(&keeper, chain, left, &name, body).await {
                Ok(body) => (0, body),
                Err(why) => (1, why.into_bytes()),
            };
            let mut all = (body.len() as u32 + 5).to_le_bytes().to_vec();
            all.extend_from_slice(number);
            all.push(refused);
            all.extend_from_slice(&body);
            let mut output = output.lock().await;
            let _ = output.write_all(&all).await;
            let _ = output.flush().await;
        });
    }
    Ok(())
}
