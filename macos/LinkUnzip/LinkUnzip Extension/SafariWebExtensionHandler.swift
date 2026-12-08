//
//  SafariWebExtensionHandler.swift
//  LinkUnzip Extension
//
//  Safari hands every browser.runtime.sendNativeMessage of the extension to this class. The
//  messages are the helper's protocol (src/host.rs), answered by the LinkUnzip library that is
//  linked into this extension (src/ffi.rs): it downloads, extracts and writes into Downloads.
//

import AppKit
import SafariServices
import os.log

// liblinkunzip.a (src/ffi.rs). JSON in, JSON out; the answer goes back to linkunzip_free.
@_silgen_name("linkunzip_request")
private func linkunzip_request(_ json: UnsafePointer<CChar>?) -> UnsafeMutablePointer<CChar>?
@_silgen_name("linkunzip_free")
private func linkunzip_free(_ answer: UnsafeMutablePointer<CChar>?)

private let log = OSLog(subsystem: "dev.linkunzip.mac.Extension", category: "host")

/// What has to happen once in this process, and what outlives one request.
private enum Host {
    static let queue = DispatchQueue(label: "dev.linkunzip.host", qos: .userInitiated)
    /// Held while a job runs, so the system does not put this process to sleep halfway.
    static var activity: NSObjectProtocol?

    /// In the sandbox HOME is the container, whose Downloads is a link to the real one. The
    /// library builds paths from HOME: give it the real home, so the folder it reports
    /// (and Finder opens) is ~/Downloads/<zip name>.
    static let prepared: Void = {
        if let home = getpwuid(getuid())?.pointee.pw_dir {
            setenv("HOME", home, 1)
        }
    }()

    static func ask(_ request: [String: Any]) -> [String: Any] {
        _ = prepared
        guard let data = try? JSONSerialization.data(withJSONObject: request),
              let text = String(data: data, encoding: .utf8) else {
            return ["error": "could not read the request"]
        }
        guard let raw = text.withCString({ linkunzip_request($0) }) else {
            return ["error": "the LinkUnzip library did not answer"]
        }
        defer { linkunzip_free(raw) }
        let answer = (try? JSONSerialization.jsonObject(with: Data(String(cString: raw).utf8))) as? [String: Any]
        return answer ?? ["error": "could not read the answer"]
    }

    /// The LinkUnzip app shows it (AppDelegate): a click on a notification from this extension
    /// would have nowhere to go. The app is started hidden for it and leaves again.
    static func notify(_ note: [String: Any]) {
        var link = URLComponents()
        link.scheme = "linkunzip-mac"
        link.host = "notify"
        link.queryItems = ["id", "title", "message", "path"].compactMap { name in
            (note[name] as? String).map { URLQueryItem(name: name, value: $0) }
        }
        // <app>/Contents/PlugIns/<this extension>
        let app = Bundle.main.bundleURL.deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        guard let url = link.url else { return }
        let quietly = NSWorkspace.OpenConfiguration()
        quietly.activates = false
        quietly.hides = true
        quietly.addsToRecentItems = false
        NSWorkspace.shared.open([url], withApplicationAt: app, configuration: quietly) { _, error in
            if let error {
                os_log(.error, log: log, "notification not passed to the app: %{public}@", error.localizedDescription)
            } else {
                os_log(.default, log: log, "notification passed to the app")
            }
        }
    }

    static func keepAwake(_ busy: Bool) {
        if busy, activity == nil {
            activity = ProcessInfo.processInfo.beginActivity(
                options: [.userInitiated, .idleSystemSleepDisabled],
                reason: "LinkUnzip is extracting a zip")
        } else if !busy, let running = activity {
            ProcessInfo.processInfo.endActivity(running)
            activity = nil
        }
    }
}

class SafariWebExtensionHandler: NSObject, NSExtensionRequestHandling {

    func beginRequest(with context: NSExtensionContext) {
        let item = context.inputItems.first as? NSExtensionItem
        var request = item?.userInfo?[SFExtensionMessageKey] as? [String: Any] ?? [:]

        // Open folder: Finder is asked here, the library has nothing to do with it.
        if let send = request["send"] as? [String: Any], send["type"] as? String == "reveal" {
            if let path = send["path"] as? String {
                let url = URL(fileURLWithPath: path, isDirectory: true)
                DispatchQueue.main.async { NSWorkspace.shared.open(url) }
            }
            // Keep what the extension acknowledged: without it the library hands its replies
            // over for good.
            request = ["poll": true, "ack": request["ack"] ?? 0]
        }

        // A script error in the extension's background page, for the log. Not for the library:
        // its replies wait for the extension's own next question.
        if let text = request["log"] as? String {
            os_log(.error, log: log, "extension: %{public}@", text)
            let response = NSExtensionItem()
            response.userInfo = [SFExtensionMessageKey: ["events": [Any](), "busy": false]]
            context.completeRequest(returningItems: [response], completionHandler: nil)
            return
        }

        // "Extracted 12 files": Safari has no notifications for extensions, the Mac does. The
        // LinkUnzip app shows it and opens the folder on a click (AppDelegate).
        if let note = request["notify"] as? [String: Any] {
            Host.notify(note)
            let response = NSExtensionItem()
            response.userInfo = [SFExtensionMessageKey: ["ok": true]]
            context.completeRequest(returningItems: [response], completionHandler: nil)
            return
        }

        Host.queue.async {
            let answer = Host.ask(request)
            if let error = answer["error"] as? String {
                os_log(.error, log: log, "%{public}@", error)
            }
            // A file request (src/appfs.rs) says nothing about the helper's jobs.
            if let busy = answer["busy"] as? Bool {
                Host.keepAwake(busy)
            }
            let response = NSExtensionItem()
            response.userInfo = [SFExtensionMessageKey: answer]
            context.completeRequest(returningItems: [response], completionHandler: nil)
        }
    }

}
