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
/// All of this is used on the main thread, except `Closing`.
private class Presence {
  static let shared = Presence()

  private var come: (@convention(c) () -> Void)?
  private var leave: (@convention(c) (Double, Int) -> Void)?
  private var isHere = false
  /// What iOS has agreed to wait for, and not yet been told is over. By a number of
  /// our own, as iOS may use its own again, and word of one can come late.
  private var held: [Int: UIBackgroundTaskIdentifier] = [:]
  private var last = 0
  /// Whether iOS refused, and is about to be asked again.
  private var refused = false
  /// The one for this stay in the foreground. Rust is only told of it with one:
  /// until then, it takes no lock.
  private var current: Int?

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
    take()
  }

  /// Ask iOS to wait, and then tell Rust that the app is here. If it won't, ask
  /// again while the app stays.
  private func take() {
    guard isHere, current == nil else { return }
    guard let task = hold() else {
      guard !refused else { return }
      refused = true
      DispatchQueue.main.asyncAfter(deadline: .now() + 1) {
        self.refused = false
        self.take()
      }
      return
    }
    // From an earlier stay that hadn't ended: this one covers it.
    let before = held.keys.filter { $0 != task }
    current = task
    come?()
    before.forEach(release)
  }

  private func depart() {
    guard isHere else { return }
    isHere = false
    guard let task = current else { return }
    current = nil
    let left = UIApplication.shared.backgroundTimeRemaining
    leave?(max(0, min(Presence.longest, left - Presence.spare)), task)
  }

  private func hold() -> Int? {
    last += 1
    let number = last
    let task = UIApplication.shared.beginBackgroundTask(withName: "Close the message keys") {
      self.expire(number)
    }
    guard task != .invalid else { return nil }
    held[number] = task
    return number
  }

  /// iOS waits no longer, and would kill the app if it weren't told that it needn't.
  /// It can't suspend it before this returns, so have the file let go now.
  private func expire(_ task: Int) {
    guard held[task] != nil else { return }
    if current == task { current = nil }
    let closed = Closing.expect(task)
    leave?(0, task)
    _ = closed.wait(timeout: .now() + 1)
    release(task)
    // It shouldn't happen in the foreground. If it does, start again.
    if isHere { DispatchQueue.main.async { self.take() } }
  }

  func release(_ task: Int) {
    Closing.forget(task)
    guard let held = held.removeValue(forKey: task) else { return }
    UIApplication.shared.endBackgroundTask(held)
  }
}

/// Who waits, on the main thread, to be told from another that the file was let go.
private enum Closing {
  private static let lock = NSLock()
  private static var waiting: [Int: DispatchSemaphore] = [:]

  static func expect(_ task: Int) -> DispatchSemaphore {
    lock.lock()
    defer { lock.unlock() }
    let closed = DispatchSemaphore(value: 0)
    waiting[task] = closed
    return closed
  }

  static func done(_ task: Int) {
    lock.lock()
    defer { lock.unlock() }
    waiting[task]?.signal()
  }

  static func forget(_ task: Int) {
    lock.lock()
    defer { lock.unlock() }
    waiting[task] = nil
  }
}

/// The folder's path, for the caller to free; null if it can't be used now.
// Public, or an optimized build leaves it out, as for the next two.
@_cdecl("aether_keys_folder")
public func keysFolder() -> UnsafeMutablePointer<CChar>? {
  (try? KeyFile.folder()).flatMap { strdup($0.path) }
}

/// From now on, call `come` and `leave` as the app comes and goes; `come` at once
/// if it's here. `leave` gets how many seconds there are for the sync being taken
/// in, and what to call `aether_keys_left` with once the file is let go. With 0,
/// it's wanted at once, maybe of a file that's still being let go. Only the first
/// call of this does anything.
@_cdecl("aether_keys_watch")
public func watchKeys(
  come: @escaping @convention(c) () -> Void, leave: @escaping @convention(c) (Double, Int) -> Void
) {
  DispatchQueue.main.async { Presence.shared.watch(come: come, leave: leave) }
}

/// From any thread.
@_cdecl("aether_keys_left")
public func keysLeft(_ task: Int) {
  Closing.done(task)
  DispatchQueue.main.async { Presence.shared.release(task) }
}
