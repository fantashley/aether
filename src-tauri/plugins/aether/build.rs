fn main() {
    tauri_plugin::Builder::new(&[
        "save_file",
        "note_notified",
        "take_tapped",
        "match_theme",
        "haptic",
        "push_token",
        "stop_push",
        "pushed",
        "clear_pushed",
        "save_room_names",
    ])
    .android_path("android")
    .ios_path("ios")
    .build();
}
