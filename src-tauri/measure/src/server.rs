//! Just enough of a homeserver for one message: over plain HTTP, to this process only.
use super::*;

pub struct Server { port: u16, task: tokio::task::JoinHandle<()> }
impl Drop for Server { fn drop(&mut self) { self.task.abort(); } }

impl Server {
    pub async fn start(m: Message) -> Result<Self> {
        let l = TcpListener::bind("127.0.0.1:0").await?;
        let port = l.local_addr()?.port();
        let m = std::sync::Arc::new(m);
        let task = tokio::spawn(async move {
            while let Ok((s, _)) = l.accept().await { tokio::spawn(connection(s, m.clone())); }
        });
        Ok(Self { port, task })
    }
    pub fn url(&self) -> String { format!("http://127.0.0.1:{}", self.port) }
}

async fn connection(mut s: TcpStream, m: std::sync::Arc<Message>) -> Result<()> {
    let mut buf = vec![];
    loop {
        let head = loop {
            if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") { break i + 4; }
            if s.read_buf(&mut buf).await? == 0 { return Ok(()); }
        };
        let text = String::from_utf8_lossy(&buf[..head]).into_owned();
        let len: usize = text.lines().find_map(|l| l.split_once(':').filter(|(k, _)| k.eq_ignore_ascii_case("content-length")).map(|(_, v)| v.trim().parse())).transpose()?.unwrap_or(0);
        while buf.len() < head + len { if s.read_buf(&mut buf).await? == 0 { return Ok(()); } }
        let body: Value = serde_json::from_slice(&buf[head..head + len]).unwrap_or(Value::Null);
        let path = text.split(' ').nth(1).unwrap_or_default().to_owned();
        buf.drain(..head + len);
        let (code, out) = respond(&path, &body, &m);
        if out["wait"] == true { tokio::time::sleep(std::time::Duration::from_secs(2)).await; }
        let out = out.to_string();
        s.write_all(format!("HTTP/1.1 {code} X\r\ncontent-type: application/json\r\ncontent-length: {}\r\n\r\n{out}", out.len()).as_bytes()).await?;
    }
}

fn respond(path: &str, body: &Value, m: &Message) -> (u16, Value) {
    let ends = |s: &str| path.split('?').next().unwrap_or_default().ends_with(s);
    if ends("/versions") {
        return (200, json!({ "versions": ["v1.11", "v1.12"], "unstable_features": { "org.matrix.simplified_msc3575": true } }));
    }
    if path.contains("simplified_msc3575/sync") {
        let first = !path.contains("pos=");
        return (200, match (body["conn_id"].as_str(), first) {
            (Some("encryption"), true) => json!({ "pos": "1", "lists": {}, "rooms": {}, "extensions": {
                "to_device": { "next_batch": "1", "events": m.to_device },
                "e2ee": { "device_one_time_keys_count": { "signed_curve25519": 50 }, "device_unused_fallback_key_types": ["signed_curve25519"] },
            } }),
            (Some("notifications"), true) => json!({ "pos": "1", "lists": { "invites": { "count": 0 } }, "extensions": {}, "rooms": { room().as_str(): {
                "initial": true, "name": "Made-up room", "joined_count": 2, "invited_count": 0, "timeline": m.timeline, "required_state": state(),
            } } }),
            _ => json!({ "pos": "2", "lists": {}, "rooms": {}, "extensions": {}, "wait": true }),
        });
    }
    if ends("/keys/upload") { return (200, json!({ "one_time_key_counts": { "signed_curve25519": 50 } })); }
    if ends("/keys/query") { return (200, json!({ "device_keys": {}, "failures": {} })); }
    if ends("/keys/claim") { return (200, json!({ "one_time_keys": {}, "failures": {} })); }
    if path.contains("/sendToDevice/") { return (200, json!({})); }
    (404, json!({ "errcode": "M_NOT_FOUND", "error": "Not in the made-up homeserver" }))
}

fn state() -> Vec<Value> {
    let e = |kind: &str, key: &str, sender: &UserId, content: Value| json!({ "type": kind, "state_key": key, "sender": sender, "event_id": format!("$s-{kind}-{}", key.trim_start_matches('@').replace(':', "-")), "origin_server_ts": 1_600_000_000_000u64, "content": content });
    vec![
        e("m.room.create", "", bob(), json!({ "room_version": "10", "creator": bob() })),
        e("m.room.power_levels", "", bob(), json!({ "users": { bob().as_str(): 100 } })),
        e("m.room.join_rules", "", bob(), json!({ "join_rule": "invite" })),
        e("m.room.encryption", "", bob(), json!({ "algorithm": "m.megolm.v1.aes-sha2" })),
        e("m.room.name", "", bob(), json!({ "name": "Made-up room" })),
        e("m.room.member", bob().as_str(), bob(), json!({ "membership": "join", "displayname": "Bob" })),
        e("m.room.member", alice().as_str(), alice(), json!({ "membership": "join", "displayname": "Alice" })),
    ]
}
