import ObjectiveC
import Tauri
import UIKit
import UserNotifications

/// Where to send this app's pushes. `sandbox` says which of Apple's servers
/// knows the token: the one for builds signed for development, or the one for
/// all others.
struct PushToken: Encodable {
  let token: String
  let sandbox: Bool
  /// Which time they were turned on: see `Push.save`.
  let turn: Int
}

/// A push that's up, and the message it's about.
struct PushedNote: Encodable {
  let id: String
  let roomId: String
  let eventId: String?
  /// The app's own, from src/matrix/push.ts.
  let tag: String?
}

struct PushedNotes: Encodable {
  let pushed: [PushedNote]
}

struct SaveRoomNamesArgs: Decodable {
  let turn: Int
  let order: Int
  let tag: String
  let names: [String: String]
}

struct ClearPushedArgs: Decodable {
  let ids: [String]
}

/// As the page puts what a notification is about: see NotifiedAbout in src/native.ts.
private struct About: Encodable {
  struct Target: Encodable {
    let roomId: String
    let eventId: String?
  }
  let target: Target
  let tag: String?
}

private struct Tapped: Encodable {
  let about: String?
}

/// Notifications that Apple's push service shows, whether or not Aether is
/// open. The homeserver sends them, by way of a gateway: see src/matrix/push.ts.
/// All of this is used on the main thread.
class Push {
  static let shared = Push()

  private var waiting: [Invoke] = []
  /// Goes up whenever pushes are turned on or off.
  private var turn = 0
  /// Of the names last saved this turn.
  private var order = 0
  private var tapped: UNNotification?
  /// Held because UIKit doesn't once it's set again: see `listen`.
  private var delegate: UIApplicationDelegate?

  static func isPush(_ notification: UNNotification) -> Bool {
    notification.request.trigger is UNPushNotificationTrigger
  }

  /// Ask Apple for the token. Without a connection, the answer comes once there is one.
  func register(_ invoke: Invoke) {
    guard listen() else { return invoke.reject("Aether can't be told its push token.") }
    answer { $0.reject("Asked again.") }
    nextTurn()
    waiting = [invoke]
    UIApplication.shared.registerForRemoteNotifications()
  }

  /// Have Apple refuse whatever is still sent, take down what's up, and forget what rooms are called.
  func stop() {
    UIApplication.shared.unregisterForRemoteNotifications()
    nextTurn()
    RoomNames.forget()
    tapped = nil
    answer { $0.reject("Turned off.") }
    Push.delivered { Push.clear($0.map(\.request.identifier)) }
  }

  private func nextTurn() {
    turn += 1
    order = 0
  }

  /// Keep what rooms are called. What the page asks for can get here in another
  /// order: names from before pushes were last turned off, or older than those
  /// already here, are refused.
  func save(_ args: SaveRoomNamesArgs) throws {
    guard args.turn == turn, args.order > order else { throw CocoaError(.userCancelled) }
    try RoomNames(tag: args.tag, names: args.names).save()
    order = args.order
  }

  func tap(_ notification: UNNotification) {
    tapped = notification
  }

  /// What the last tapped push is about, if it hasn't been asked before.
  func takeTapped(_ invoke: Invoke) {
    defer { tapped = nil }
    guard let note = tapped.flatMap(Push.note),
      let about = try? JSONEncoder().encode(About(target: .init(roomId: note.roomId, eventId: note.eventId), tag: note.tag))
    else { return invoke.resolve(Tapped(about: nil)) }
    invoke.resolve(Tapped(about: String(decoding: about, as: UTF8.self)))
  }

  static func delivered(_ done: @escaping ([UNNotification]) -> Void) {
    UNUserNotificationCenter.current().getDeliveredNotifications { all in
      done(all.filter(isPush))
    }
  }

  /// Nothing is unread any more, which a silent push says (it has iOS start the
  /// app for a moment if it isn't running): take down that account's. Only
  /// those the gateway sent before it, as this may arrive after a newer message.
  private static func allRead(_ push: [AnyHashable: Any], _ done: @escaping (UIBackgroundFetchResult) -> Void) {
    guard push["all_read"] as? Bool == true, let tag = push["tag"] as? String, let read = push["sent"] as? Int64
    else { return done(.noData) }
    delivered { all in
      let over = all.map(\.request).filter {
        let info = $0.content.userInfo
        guard info["tag"] as? String == tag, let sent = info["sent"] as? Int64 else { return false }
        return sent <= read
      }
      clear(over.map(\.identifier))
      // iOS takes them down a little later, and may suspend the app at `done`.
      DispatchQueue.main.asyncAfter(deadline: .now() + 1) { done(over.isEmpty ? .noData : .newData) }
    }
  }

  static func clear(_ ids: [String]) {
    UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: ids)
  }

  /// The gateway puts these beside what Apple reads.
  static func note(_ notification: UNNotification) -> PushedNote? {
    let info = notification.request.content.userInfo
    guard let roomId = info["room_id"] as? String else { return nil }
    return PushedNote(
      id: notification.request.identifier, roomId: roomId, eventId: info["event_id"] as? String,
      tag: info["tag"] as? String)
  }

  /// UIKit tells only the app's delegate the token and of silent pushes, and
  /// that is Tauri's, which has no methods for them: give it them. UIKit looks
  /// for a delegate's methods when it's set, so set it again.
  @discardableResult
  func listen() -> Bool {
    if delegate != nil { return true }
    let app = UIApplication.shared
    guard let current = app.delegate, let type = object_getClass(current) else { return false }

    let registered: @convention(block) (AnyObject, UIApplication, Data) -> Void = { _, _, token in
      Push.shared.answer { $0.resolve(PushToken(token: token.base64EncodedString(), sandbox: Push.sandbox, turn: Push.shared.turn)) }
    }
    let failed: @convention(block) (AnyObject, UIApplication, NSError) -> Void = { _, _, error in
      Push.shared.answer { $0.reject(error.localizedDescription) }
    }
    let silent:
      @convention(block) (AnyObject, UIApplication, NSDictionary, @escaping @convention(block) (UIBackgroundFetchResult) -> Void) -> Void = {
        _, _, push, done in
        Push.allRead(push as? [AnyHashable: Any] ?? [:], done)
      }
    let added =
      class_addMethod(
        type,
        #selector(UIApplicationDelegate.application(_:didRegisterForRemoteNotificationsWithDeviceToken:)),
        imp_implementationWithBlock(unsafeBitCast(registered, to: AnyObject.self)), "v@:@@")
      && class_addMethod(
        type,
        #selector(UIApplicationDelegate.application(_:didFailToRegisterForRemoteNotificationsWithError:)),
        imp_implementationWithBlock(unsafeBitCast(failed, to: AnyObject.self)), "v@:@@")
      && class_addMethod(
        type,
        #selector(UIApplicationDelegate.application(_:didReceiveRemoteNotification:fetchCompletionHandler:)),
        imp_implementationWithBlock(unsafeBitCast(silent, to: AnyObject.self)), "v@:@@@?")
    guard added else { return false }

    delegate = current
    app.delegate = nil
    app.delegate = current
    return true
  }

  private func answer(_ with: (Invoke) -> Void) {
    let asked = waiting
    waiting = []
    asked.forEach(with)
  }

  /// Whether this build is signed for Apple's development server. Its
  /// provisioning profile says so; builds from TestFlight and the App Store
  /// come without one.
  private static let sandbox: Bool = {
    #if targetEnvironment(simulator)
      return true
    #else
      // The profile is a property list inside a signature.
      guard let url = Bundle.main.url(forResource: "embedded", withExtension: "mobileprovision"),
        let signed = try? Data(contentsOf: url),
        let start = signed.range(of: Data("<?xml".utf8)),
        let end = signed.range(of: Data("</plist>".utf8), in: start.lowerBound..<signed.endIndex),
        let profile = try? PropertyListSerialization.propertyList(
          from: signed.subdata(in: start.lowerBound..<end.upperBound), format: nil) as? [String: Any],
        let entitlements = profile["Entitlements"] as? [String: Any]
      else { return false }
      return entitlements["aps-environment"] as? String == "development"
    #endif
  }()
}
