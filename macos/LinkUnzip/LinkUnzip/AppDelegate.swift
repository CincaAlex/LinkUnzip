//
//  AppDelegate.swift
//  LinkUnzip
//
//  Created by Yulian Pavlov on 8. 12. 2026..
//

import Cocoa
import UserNotifications
import os.log

private let log = OSLog(subsystem: "dev.linkunzip.mac", category: "app")

@main
class AppDelegate: NSObject, NSApplicationDelegate, UNUserNotificationCenterDelegate {

    private let launched = Date()
    /// The person has had this app in front: it then stays open like any app.
    private var used = false

    func applicationDidFinishLaunching(_ notification: Notification) {
        // The extension tells when a zip is extracted (SafariWebExtensionHandler): the Mac asks
        // the person once whether LinkUnzip may show notifications.
        let center = UNUserNotificationCenter.current()
        center.delegate = self
        center.requestAuthorization(options: [.alert, .sound]) { _, _ in
            // For the log: 2 is allowed, 1 is turned off in System Settings > Notifications.
            center.getNotificationSettings { settings in
                os_log(.default, log: log, "notifications: authorization %{public}d, banners %{public}d", settings.authorizationStatus.rawValue, settings.alertStyle.rawValue)
            }
        }
    }

    func applicationDidBecomeActive(_ notification: Notification) {
        used = true
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        return true
    }

    /// `linkunzip-mac://notify?id=&title=&message=&path=` from the extension: a notification the
    /// Mac shows for this app, so a click on it comes back here (one shown by the extension
    /// itself has nowhere to go). The extension starts the app hidden for it: once the
    /// notification is out, the app leaves again unless the person was using it.
    func application(_ application: NSApplication, open urls: [URL]) {
        for url in urls where url.scheme == "linkunzip-mac" && url.host == "notify" {
            let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
            let value = { (name: String) in items.first { $0.name == name }?.value }
            let content = UNMutableNotificationContent()
            content.title = value("title") ?? "LinkUnzip"
            content.body = value("message") ?? ""
            content.sound = .default
            if let path = value("path") {
                content.userInfo = ["path": path]
            }
            let request = UNNotificationRequest(identifier: value("id") ?? UUID().uuidString, content: content, trigger: nil)
            UNUserNotificationCenter.current().add(request) { error in
                if let error {
                    os_log(.error, log: log, "notification not shown: %{public}@", error.localizedDescription)
                }
                DispatchQueue.main.asyncAfter(deadline: .now() + 1) {
                    if !self.used {
                        NSApp.terminate(nil)
                    }
                }
            }
        }
    }

    /// A click on "Extracted 12 files": Finder opens the folder. Only ever a folder: the path
    /// came in through a link any program can send.
    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse, withCompletionHandler completionHandler: @escaping () -> Void) {
        // Started by the click itself: the folder is all the person asked for.
        let forTheClick = Date().timeIntervalSince(launched) < 5
        if let path = response.notification.request.content.userInfo["path"] as? String {
            var isFolder: ObjCBool = false
            let url = URL(fileURLWithPath: path, isDirectory: true)
            if FileManager.default.fileExists(atPath: path, isDirectory: &isFolder), isFolder.boolValue {
                // Outside Downloads this app may not open the folder itself: Finder shows it.
                if !NSWorkspace.shared.open(url) {
                    NSWorkspace.shared.activateFileViewerSelecting([url])
                }
            } else if path.hasPrefix("/") {
                // A folder this app can't even look at (one the person chose for the extension).
                NSWorkspace.shared.activateFileViewerSelecting([url])
            }
        }
        completionHandler()
        if forTheClick {
            DispatchQueue.main.asyncAfter(deadline: .now() + 1) { NSApp.terminate(nil) }
        }
    }

    /// Also while the LinkUnzip window is in front.
    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification, withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        completionHandler([.banner, .sound])
    }

}
