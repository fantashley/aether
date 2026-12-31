use aether_measure::{Calls, hold, read_next, set_up};

#[tokio::test]
async fn one_at_a_time() {
    let dir = tempfile::tempdir().unwrap();
    let held = hold(dir.path()).await.unwrap();
    assert!(hold(dir.path()).await.is_err());
    drop(held);
    hold(dir.path()).await.unwrap();
}

/// As the extension calls it. With MEASURE_HTTPS, it says hello to that homeserver too.
#[test]
fn reads_for_swift() {
    use std::ffi::{CStr, CString};
    let dir = tempfile::tempdir().unwrap();
    let dir = dir.path().join("made-up");
    tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(set_up(&dir, 10)).unwrap();
    let path = CString::new(dir.to_str().unwrap()).unwrap();
    let https = std::env::var("MEASURE_HTTPS").ok().map(|s| CString::new(s).unwrap());
    let out = unsafe {
        let text = aether_measure::aether_measure_read(path.as_ptr(), https.as_ref().map_or(std::ptr::null(), |s| s.as_ptr()));
        let out = CStr::from_ptr(text).to_str().unwrap().to_owned();
        aether_measure::aether_measure_free(text);
        out
    };
    println!("{out}");
    assert!(out.contains("made-up message 1"));
    assert_eq!(out.contains(r#""https":"ok""#), https.is_some());
}

#[tokio::test]
async fn reads_messages_one_after_another() {
    let dir = tempfile::tempdir().unwrap();
    let dir = dir.path().join("made-up");
    let t = std::time::Instant::now();
    set_up(&dir, 5000).await.unwrap();
    println!("set up in {:?}", t.elapsed());
    for i in 1..=10 {
        let out = read_next(&dir, None).await.unwrap();
        println!("{out}");
        assert_eq!(out["body"], format!("made-up message {i}"));
        assert_eq!(out["keys"], if i % 5 == 0 { 100 } else { 1 });
    }
    let calls = Calls::open(&dir).await.unwrap();
    assert_eq!(calls.call(&[0, 1, 2]).await.unwrap(), [1, 2]);
    calls.call(&[2, 5, 9, 9]).await.unwrap();
    assert_eq!(calls.call(&[1, 5]).await.unwrap(), [9, 9]);
    calls.close().await.unwrap();
}
