fn main() {
    tauri_plugin::Builder::new(&["save_file"])
        .ios_path("ios")
        .build();
}
