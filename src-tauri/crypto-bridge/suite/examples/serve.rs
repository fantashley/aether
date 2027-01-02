//! Stands in for the app in the package's own test (../../test.mjs): answers
//! requests on stdin from a key file. Each way, a length and then the bytes.
use std::io::{Read, Write, stdin, stdout};

use matrix_sdk_sqlite::SqliteCryptoStore;

#[tokio::main(flavor = "current_thread")]
async fn main() {
    let dir = std::env::args().nth(1).expect("the key file's folder");
    let store = SqliteCryptoStore::open(dir, Some("x"))
        .await
        .expect("opens");
    let (mut from, mut to) = (stdin().lock(), stdout().lock());
    let mut len = [0; 4];
    while from.read_exact(&mut len).is_ok() {
        let mut req = vec![0; u32::from_le_bytes(len) as usize];
        from.read_exact(&mut req).expect("a whole request");
        let reply = crypto_wire::serve(&store, &req).await;
        to.write_all(&(reply.len() as u32).to_le_bytes()).unwrap();
        to.write_all(&reply).unwrap();
        to.flush().unwrap();
    }
}
