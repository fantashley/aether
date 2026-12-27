// swift-tools-version:5.5
import PackageDescription

let package = Package(
  name: "tauri-plugin-aether",
  platforms: [.iOS(.v15)],
  products: [.library(name: "tauri-plugin-aether", type: .static, targets: ["tauri-plugin-aether"])],
  dependencies: [.package(name: "Tauri", path: "../.tauri/tauri-api")],
  targets: [.target(name: "tauri-plugin-aether", dependencies: [.byName(name: "Tauri")], path: "Sources")]
)
