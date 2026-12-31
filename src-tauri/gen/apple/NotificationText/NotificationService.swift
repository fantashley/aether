import UserNotifications

/// iOS starts this for each push, before showing it, even while Aether is
/// closed: it says which room it's from. A push that it changes nothing in, or
/// that it can't be started for, is shown as it came: "New message".
class NotificationService: UNNotificationServiceExtension {
  private let lock = NSLock()
  /// iOS may give one of these several pushes at once. For a test build only (#322).
  private var measuring: [Delivery] = []

  override func didReceive(_ request: UNNotificationRequest, withContentHandler show: @escaping (UNNotificationContent) -> Void) {
    let delivery = Delivery(content: request.content, show: show)
    guard Measure.ready else { return delivery.finish() }
    lock.lock()
    measuring.append(delivery)
    lock.unlock()
    DispatchQueue.global(qos: .userInitiated).async {
      delivery.finish(adding: Measure.run())
      self.lock.lock()
      self.measuring.removeAll { $0 === delivery }
      self.lock.unlock()
    }
  }

  override func serviceExtensionTimeWillExpire() {
    lock.lock()
    let late = measuring
    measuring = []
    lock.unlock()
    late.forEach { $0.finish() }
    Measure.ranOut()
  }
}

/// One push, shown once: by whichever is first, the test or iOS's patience.
private final class Delivery {
  private let lock = NSLock()
  private let content: UNNotificationContent
  private var show: ((UNNotificationContent) -> Void)?

  init(content: UNNotificationContent, show: @escaping (UNNotificationContent) -> Void) {
    self.content = content
    self.show = show
  }

  func finish(adding line: String? = nil) {
    lock.lock()
    let show = self.show
    self.show = nil
    lock.unlock()
    guard let show else { return }
    guard let content = content.mutableCopy() as? UNMutableNotificationContent else { return show(content) }
    // As the page's own: a 1:1 is called what the other person is. Looked up only
    // now, as the names are forgotten if pushes are turned off during the test.
    if let name = RoomNames.name(for: content.userInfo) { content.title = name }
    if let line { content.body += "\n" + line }
    show(content)
  }
}
