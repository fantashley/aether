import Foundation

/// What rooms are called, kept where the app's notification extension can read
/// it: a push says only a room's ID, and the page isn't there to ask. This file
/// is built into both the app and the extension (src-tauri/gen/apple/project.yml).
struct RoomNames: Codable {
  /// Of the pushes these are for, from src/matrix/push.ts: another account's rooms are not to be named.
  let tag: String
  /// By room ID.
  let names: [String: String]

  /// In the entitlements of both. What's in it stays on this device.
  private static let group = "group.com.fantashley.aether"

  private static func file() throws -> URL {
    guard let folder = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group) else {
      throw CocoaError(.fileNoSuchFile)
    }
    return folder.appendingPathComponent("room-names.json")
  }

  func save() throws {
    var file = try RoomNames.file()
    // A push can come while the phone is locked. Before it's first unlocked, nothing can read this.
    try JSONEncoder().encode(self).write(
      to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    // Not in backups: made again whenever Aether is open.
    var values = URLResourceValues()
    values.isExcludedFromBackup = true
    try? file.setResourceValues(values)
  }

  static func forget() {
    if let file = try? file() { try? FileManager.default.removeItem(at: file) }
  }

  /// What the room that a push is about is called, if that's known.
  static func name(for push: [AnyHashable: Any]) -> String? {
    guard let room = push["room_id"] as? String, let tag = push["tag"] as? String,
      let data = try? Data(contentsOf: file()),
      let saved = try? JSONDecoder().decode(RoomNames.self, from: data), saved.tag == tag
    else { return nil }
    return saved.names[room]
  }
}
