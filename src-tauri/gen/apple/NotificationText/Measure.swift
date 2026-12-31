import Foundation
import os

/// For a test build only (#322): what it costs to read an encrypted message
/// here. The message, its keys and its account are made up; see src-tauri/measure.
enum Measure {
  private static let shared = FileManager.default.containerURL(
    forSecurityApplicationGroupIdentifier: "group.com.fantashley.aether")
  /// iOS may use one process for several pushes, and its peak is of all of them.
  private static let process = UUID().uuidString.prefix(4)
  private static var reads = 0
  private static var underWay = false
  private static let logging = NSLock()

  /// Whether it has been set up in the app, and any of its 30 messages are left.
  static var ready: Bool { next != nil }

  /// Which message is next, from 0.
  private static var next: Int? {
    guard let shared, let text = try? String(contentsOf: shared.appendingPathComponent("measure/next"), encoding: .utf8),
      let used = Int(text), used < 30
    else { return nil }
    return used
  }

  /// One read at a time, in any process, so that each number is of one, and none
  /// while the app sets up or removes the test data: it holds this too (`hold`
  /// in src-tauri/measure). Not waited for long, as the notification waits.
  private static func hold(_ shared: URL) -> Int32? {
    let file = open(shared.appendingPathComponent("measure.lock").path, O_CREAT | O_RDWR | O_CLOEXEC, 0o600)
    guard file >= 0 else { return nil }
    for _ in 0..<160 {
      if flock(file, LOCK_EX | LOCK_NB) == 0 { return file }
      usleep(50_000)
    }
    close(file)
    return nil
  }

  /// In MB: what counts toward the limit now, the most that has, and what's left.
  private static func memory() -> (now: Double, peak: Double, left: Double) {
    var info = task_vm_info_data_t()
    var count = mach_msg_type_number_t(MemoryLayout<task_vm_info_data_t>.size / MemoryLayout<integer_t>.size)
    let size = Int(count)
    let result = withUnsafeMutablePointer(to: &info) {
      $0.withMemoryRebound(to: integer_t.self, capacity: size) {
        task_info(mach_task_self_, task_flavor_t(TASK_VM_INFO), $0, &count)
      }
    }
    guard result == KERN_SUCCESS else { return (-1, -1, -1) }
    let mb = { (bytes: Double) in (bytes / 1_048_576 * 10).rounded() / 10 }
    return (mb(Double(info.phys_footprint)), mb(Double(info.ledger_phys_footprint_peak)), mb(Double(os_proc_available_memory())))
  }

  /// Only while `hold` is held, or this could bring back a log that was removed.
  private static func log(_ line: [String: Any]) {
    guard let shared, var data = try? JSONSerialization.data(withJSONObject: line, options: .sortedKeys) else { return }
    data.append(10)
    logging.lock()
    defer { logging.unlock() }
    guard underWay else { return }
    let file = shared.appendingPathComponent("measure-log.jsonl")
    if let handle = try? FileHandle(forWritingTo: file) {
      defer { try? handle.close() }
      _ = try? handle.seekToEnd()
      try? handle.write(contentsOf: data)
    } else {
      try? data.write(to: file)
    }
  }

  private static func setUnderWay(_ now: Bool) {
    logging.lock()
    underWay = now
    logging.unlock()
  }

  /// Read one. Says how it went, for the notification, or nothing if there's nothing to read any more.
  static func run() -> String? {
    guard let shared else { return nil }
    guard let file = hold(shared) else { return "Test: skipped, as another was still going" }
    defer { close(file) }
    guard let next else { return nil }
    setUnderWay(true)
    defer { setUnderWay(false) }
    let dir = shared.appendingPathComponent("measure").path
    let server = try? String(contentsOfFile: dir + "/server", encoding: .utf8)
    reads += 1
    let id = UUID().uuidString.prefix(8)
    let before = memory()
    // First, as iOS says nothing when it ends this for using too much.
    log(["id": String(id), "at": "start", "process": String(process), "read": reads,
         // Every fifth comes with 99 other rooms' keys: see `set_up`.
         "message": next + 1, "keys": next % 5 == 4 ? 100 : 1, "nowMB": before.now, "leftMB": before.left,
         "time": ISO8601DateFormatter().string(from: Date())])
    let text = aether_measure_read(dir, server)
    defer { aether_measure_free(text) }
    let after = memory()
    var out = text.flatMap { try? JSONSerialization.jsonObject(with: Data(String(cString: $0).utf8)) } as? [String: Any] ?? ["error": "no answer"]
    out.merge(["id": String(id), "at": "end", "nowMB": after.now, "peakMB": after.peak, "leftMB": after.left]) { _, new in new }
    log(out)
    if let error = out["error"] as? String { return "Test failed: \(error)" }
    guard out["body"] is String else { return "Test: it couldn't read the made-up message" }
    let limit = (before.now + before.left).rounded()
    return "Test: read with \(out["keys"] ?? "?") new keys in \(out["totalMs"] ?? "?") ms, at most \(after.peak) of \(limit) MB"
  }

  static func ranOut() { log(["at": "out of time", "process": String(process), "read": reads]) }
}
