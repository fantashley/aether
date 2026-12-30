import UserNotifications

/// iOS starts this for each push, before showing it, even while Aether is
/// closed: it says which room it's from. A push that it changes nothing in, or
/// that it can't be started for, is shown as it came: "New message".
class NotificationService: UNNotificationServiceExtension {
  override func didReceive(_ request: UNNotificationRequest, withContentHandler show: @escaping (UNNotificationContent) -> Void) {
    guard let content = request.content.mutableCopy() as? UNMutableNotificationContent,
      let name = RoomNames.name(for: content.userInfo)
    else { return show(request.content) }
    // As the page's own: a 1:1 is called what the other person is.
    content.title = name
    show(content)
  }
}
