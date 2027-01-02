import Tauri
import UIKit
import UserNotifications
import WebKit

struct ExportArgs: Decodable {
  let path: String
}

struct ThemeArgs: Decodable {
  let dark: Bool
}

class AetherPlugin: Plugin, UIDocumentPickerDelegate {
  private var exporting: Invoke?
  private var picker: UIDocumentPickerViewController?
  private let notificationGuard = NotificationGuard()

  @objc public override func load(webview: WKWebView) {
    // Now, while the app starts: a silent push may be what started it.
    Push.shared.listen()
    // Once it's loaded, the page asks by itself what was tapped.
    notificationGuard.onPushTap = { [weak webview] in
      webview?.evaluateJavaScript("void window.aetherTapped?.()", completionHandler: nil)
    }
  }

  /// Turn on pushes, and say where to send them.
  @objc public func pushToken(_ invoke: Invoke) {
    DispatchQueue.main.async { Push.shared.register(invoke) }
  }

  @objc public func stopPush(_ invoke: Invoke) {
    DispatchQueue.main.async {
      Push.shared.stop()
      invoke.resolve()
    }
  }

  @objc public func takeTapped(_ invoke: Invoke) {
    DispatchQueue.main.async { Push.shared.takeTapped(invoke) }
  }

  /// The pushes that are up.
  @objc public func pushed(_ invoke: Invoke) {
    Push.delivered { invoke.resolve(PushedNotes(pushed: $0.compactMap(Push.note))) }
  }

  @objc public func clearPushed(_ invoke: Invoke) throws {
    Push.clear(try invoke.parseArgs(ClearPushedArgs.self).ids)
    invoke.resolve()
  }

  /// Keep what rooms are called, for pushes to say.
  @objc public func saveRoomNames(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(SaveRoomNamesArgs.self)
    DispatchQueue.main.async {
      do {
        try Push.shared.save(args)
        invoke.resolve()
      } catch {
        invoke.reject(error.localizedDescription)
      }
    }
  }

  /// Leave a folder out of the phone's backups, with all that's put in it.
  @objc public func keepOutOfBackups(_ invoke: Invoke) throws {
    var folder = URL(fileURLWithPath: try invoke.parseArgs(ExportArgs.self).path, isDirectory: true)
    var values = URLResourceValues()
    values.isExcludedFromBackup = true
    try folder.setResourceValues(values)
    invoke.resolve()
  }

  /// Where message keys go: see KeyFile.swift, as for the next three.
  @objc public func keysFolder(_ invoke: Invoke) throws {
    invoke.resolve(KeysFolder(path: try KeyFile.folder().path))
  }

  @objc public func findFileKey(_ invoke: Invoke) throws {
    let key = try KeyFile.find(try invoke.parseArgs(FileKeyArgs.self).session)
    invoke.resolve(FileKey(key: key?.base64EncodedString()))
  }

  @objc public func makeFileKey(_ invoke: Invoke) throws {
    let key = try KeyFile.make(try invoke.parseArgs(FileKeyArgs.self).session)
    invoke.resolve(FileKey(key: key.base64EncodedString()))
  }

  @objc public func forgetFileKey(_ invoke: Invoke) throws {
    try KeyFile.forget(try invoke.parseArgs(FileKeyArgs.self).session)
    invoke.resolve()
  }

  /// Make the clock and icons over the page readable, and the system's dialogs
  /// match it, whichever way the phone is set.
  @objc public func matchTheme(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(ThemeArgs.self)
    DispatchQueue.main.async {
      self.manager.viewController?.view.window?.overrideUserInterfaceStyle = args.dark ? .dark : .light
      invoke.resolve()
    }
  }

  /// Give a tap to feel. iOS leaves it out if System Haptics is off.
  @objc public func haptic(_ invoke: Invoke) {
    DispatchQueue.main.async {
      UIImpactFeedbackGenerator(style: .medium).impactOccurred()
      invoke.resolve()
    }
  }

  /// Ask where to put a copy of the finished file at `path`.
  @objc public func exportFile(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(ExportArgs.self)
    DispatchQueue.main.async {
      guard self.exporting == nil else {
        invoke.reject("A file is already being saved.")
        return
      }
      self.exporting = invoke
      let picker = UIDocumentPickerViewController(forExporting: [URL(fileURLWithPath: args.path)], asCopy: true)
      picker.delegate = self
      self.picker = picker
      self.show(picker, until: ProcessInfo.processInfo.systemUptime + 10)
    }
  }

  /// UIKit ignores a request to show something while something else is on its
  /// way in or out, such as the last file's picker, and then never answers. So
  /// wait for that to finish, and give up rather than wait for ever. It must be
  /// asked only once: it may show the picker later, and asking again meanwhile
  /// can crash the app.
  private func show(_ picker: UIViewController, asked: Bool = false, until deadline: TimeInterval) {
    guard picker === self.picker, picker.presentingViewController == nil else { return }
    guard ProcessInfo.processInfo.systemUptime < deadline else {
      exporting?.reject("Aether couldn't ask where to save it. Try again.")
      exporting = nil
      self.picker = nil
      return
    }
    var asked = asked
    if !asked {
      var top = manager.viewController
      while let next = top?.presentedViewController { top = next }
      if let top = top, top.viewIfLoaded?.window != nil,
        !top.isBeingPresented, !top.isBeingDismissed, top.transitionCoordinator == nil
      {
        top.present(picker, animated: true)
        asked = true
      }
    }
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.1) { self.show(picker, asked: asked, until: deadline) }
  }

  func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
    answer(controller, !urls.isEmpty)
  }

  func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
    answer(controller, false)
  }

  private func answer(_ controller: UIDocumentPickerViewController, _ saved: Bool) {
    guard controller === picker else { return }
    exporting?.resolve(["saved": saved])
    exporting = nil
    picker = nil
  }
}

/// Tauri's notification plugin crashes when someone taps a notification that
/// an earlier run of the app showed: it only knows this run's. Those are kept
/// from it here (the tap still opens the app). It also does nothing with those
/// from Apple's push service, which are handled here instead. Made after that
/// plugin, whose place it takes as the one told about notifications.
class NotificationGuard: NSObject, UNUserNotificationCenterDelegate {
  private let started = Date()
  private weak var plugin: UNUserNotificationCenterDelegate?
  var onPushTap: (() -> Void)?

  override init() {
    super.init()
    let center = UNUserNotificationCenter.current()
    plugin = center.delegate
    center.delegate = self
  }

  func userNotificationCenter(
    _ center: UNUserNotificationCenter,
    willPresent notification: UNNotification,
    withCompletionHandler done: @escaping (UNNotificationPresentationOptions) -> Void
  ) {
    // While Aether is open, the page shows its own, which say more.
    if Push.isPush(notification) { return done([]) }
    guard let show = plugin?.userNotificationCenter(_:willPresent:withCompletionHandler:) else { return done([]) }
    show(center, notification, done)
  }

  func userNotificationCenter(
    _ center: UNUserNotificationCenter,
    didReceive response: UNNotificationResponse,
    withCompletionHandler done: @escaping () -> Void
  ) {
    if Push.isPush(response.notification) {
      if response.actionIdentifier == UNNotificationDefaultActionIdentifier {
        DispatchQueue.main.async {
          Push.shared.tap(response.notification)
          self.onPushTap?()
        }
      }
      return done()
    }
    guard response.notification.date >= started,
      let receive = plugin?.userNotificationCenter(_:didReceive:withCompletionHandler:)
    else { return done() }
    receive(center, response, done)
  }
}

// Public, or an optimized build leaves it out.
@_cdecl("init_plugin_aether")
public func initPlugin() -> Plugin {
  return AetherPlugin()
}
