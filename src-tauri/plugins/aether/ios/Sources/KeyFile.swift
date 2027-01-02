import Foundation
import Security
import UIKit

struct FileKeyArgs: Decodable {
  let session: String
}

struct FileKey: Encodable {
  /// In base64. None only if the Keychain is sure that it has none.
  let key: String?
}

struct KeysFolder: Encodable {
  let path: String
}

/// The iPhone's part in keeping message keys, whose file the app and its
/// notification extension share. Rust does the rest: see src/keys.rs, and
/// src-tauri/keeper.
enum KeyFile {
  /// In the entitlements of both. Named whenever the Keychain is asked: it would
  /// otherwise choose a group itself, which the extension isn't in.
  private static let group = "group.com.fantashley.aether"

  /// Where the files go. As the folder is, so are those made in it: readable while
  /// the phone is locked, but not before it's first unlocked, and not in backups,
  /// which another device could be set up from.
  static func folder() throws -> URL {
    guard let shared = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group) else {
      throw CocoaError(.fileNoSuchFile)
    }
    var folder = shared.appendingPathComponent("keys", isDirectory: true)
    let protection = [FileAttributeKey.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication]
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true, attributes: protection)
    // If it was there already, that changed nothing.
    try FileManager.default.setAttributes(protection, ofItemAtPath: folder.path)
    var values = URLResourceValues()
    values.isExcludedFromBackup = true
    try folder.setResourceValues(values)
    return folder
  }

  private static func item(_ session: String) -> [CFString: Any] {
    [
      kSecClass: kSecClassGenericPassword,
      kSecAttrService: "com.fantashley.aether.keys",
      kSecAttrAccount: session,
      kSecAttrAccessGroup: group,
      kSecAttrSynchronizable: false,
    ]
  }

  /// None only if there's none. All else, such as a phone that hasn't been
  /// unlocked yet, is an error: taken for none, a new key could be made.
  static func find(_ session: String) throws -> Data? {
    var query = item(session)
    query[kSecReturnData] = true
    var found: CFTypeRef?
    let status = SecItemCopyMatching(query as CFDictionary, &found)
    if status == errSecItemNotFound { return nil }
    guard status == errSecSuccess else { throw failure(status) }
    guard let key = found as? Data, key.count == 32 else { throw failure(errSecDecode) }
    return key
  }

  /// A new key, once it's kept; or the one that's there. One is never replaced.
  static func make(_ session: String) throws -> Data {
    var key = Data(count: 32)
    let random = key.withUnsafeMutableBytes { SecRandomCopyBytes(kSecRandomDefault, 32, $0.baseAddress!) }
    guard random == errSecSuccess else { throw failure(random) }
    var new = item(session)
    new[kSecValueData] = key
    // As the folder. Never on another device, even from a backup.
    new[kSecAttrAccessible] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
    let status = SecItemAdd(new as CFDictionary, nil)
    if status == errSecDuplicateItem {
      guard let there = try find(session) else { throw failure(status) }
      return there
    }
    guard status == errSecSuccess else { throw failure(status) }
    return key
  }

  static func forget(_ session: String) throws {
    let status = SecItemDelete(item(session) as CFDictionary)
    guard status == errSecSuccess || status == errSecItemNotFound else { throw failure(status) }
  }

  private static func failure(_ status: OSStatus) -> NSError {
    let says = SecCopyErrorMessageString(status, nil) as String? ?? "no reason given"
    return NSError(
      domain: NSOSStatusErrorDomain, code: Int(status),
      userInfo: [NSLocalizedDescriptionKey: "The Keychain can't be used now: \(says) (\(status))"])
  }
}

/// Tells Rust when the app comes to the foreground and leaves it, and has iOS wait
/// until the key file is let go: it kills an app that it suspends with one locked.
/// All of this is used on the main thread.
private class Presence {
  static let shared = Presence()

  private var come: (@convention(c) () -> Void)?
  private var leave: (@convention(c) (Double, Int) -> Void)?
  private var isHere = false
  /// What iOS has been asked to wait for, and not yet told is over.
  private var held: Set<Int> = []
  /// The one for this stay in the foreground.
  private var current = UIBackgroundTaskIdentifier.invalid

  /// At most how long the sync being taken in may still go on, in seconds.
  private static let longest = 10.0
  /// How much of iOS's own limit to leave for closing the file.
  private static let spare = 5.0

  func watch(come: @escaping @convention(c) () -> Void, leave: @escaping @convention(c) (Double, Int) -> Void) {
    guard self.come == nil else { return }
    self.come = come
    self.leave = leave
    let on = { (name: Notification.Name, tell: @escaping () -> Void) in
      // Without a queue, it's told before iOS goes on.
      _ = NotificationCenter.default.addObserver(forName: name, object: nil, queue: nil) { _ in tell() }
    }
    on(UIApplication.willEnterForegroundNotification) { self.arrive() }
    // In case that's all there is, as when the app starts.
    on(UIApplication.didBecomeActiveNotification) { self.arrive() }
    on(UIApplication.didEnterBackgroundNotification) { self.depart() }
    // A silent push may have started it in the background.
    if UIApplication.shared.applicationState != .background { arrive() }
  }

  private func arrive() {
    guard !isHere else { return }
    isHere = true
    // Before the lock can be taken: once in the background, iOS may refuse.
    current = hold()
    come?()
  }

  private func depart() {
    guard isHere else { return }
    isHere = false
    if !held.contains(current.rawValue) { current = hold() }
    let task = current
    current = .invalid
    let left = UIApplication.shared.backgroundTimeRemaining
    leave?(max(0, min(Presence.longest, left - Presence.spare)), task.rawValue)
  }

  private func hold() -> UIBackgroundTaskIdentifier {
    var task = UIBackgroundTaskIdentifier.invalid
    task = UIApplication.shared.beginBackgroundTask(withName: "Close the message keys") {
      // Out of time. Not saying so gets the app killed, whatever it's doing.
      self.release(task.rawValue)
    }
    if task != .invalid { held.insert(task.rawValue) }
    return task
  }

  func release(_ task: Int) {
    guard held.remove(task) != nil else { return }
    UIApplication.shared.endBackgroundTask(UIBackgroundTaskIdentifier(rawValue: task))
  }
}

/// From now on, call `come` and `leave` as the app comes and goes; `come` at once
/// if it's here. `leave` gets how many seconds there are for the sync being taken
/// in, and what to call `aether_keys_left` with once the file is let go. Only the
/// first call does anything.
// Public, or an optimized build leaves it out.
@_cdecl("aether_keys_watch")
public func watchKeys(
  come: @escaping @convention(c) () -> Void, leave: @escaping @convention(c) (Double, Int) -> Void
) {
  DispatchQueue.main.async { Presence.shared.watch(come: come, leave: leave) }
}

@_cdecl("aether_keys_left")
public func keysLeft(_ task: Int) {
  DispatchQueue.main.async { Presence.shared.release(task) }
}
