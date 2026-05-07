import SafariServices
import Foundation
import os.log

class SafariWebExtensionHandler: NSObject, NSExtensionRequestHandling {

    func beginRequest(with context: NSExtensionContext) {
        let request = context.inputItems.first as? NSExtensionItem

        let message: Any?
        if #available(iOS 15.0, macOS 11.0, *) {
            message = request?.userInfo?[SFExtensionMessageKey]
        } else {
            message = request?.userInfo?["message"]
        }

        let result = handle(message: message)

        let response = NSExtensionItem()
        if #available(iOS 15.0, macOS 11.0, *) {
            response.userInfo = [SFExtensionMessageKey: result]
        } else {
            response.userInfo = ["message": result]
        }
        context.completeRequest(returningItems: [response], completionHandler: nil)
    }

    private func handle(message: Any?) -> [String: Any] {
        guard let dict = message as? [String: Any] else {
            return ["ok": false, "error": "message not a dictionary"]
        }
        let action = dict["action"] as? String ?? ""
        switch action {
        case "ping":
            return ["ok": true, "downloadsPath": downloadsURL()?.path ?? ""]
        case "writeFile":
            return writeFile(dict)
        default:
            return ["ok": false, "error": "unknown action: \(action)"]
        }
    }

    private func writeFile(_ dict: [String: Any]) -> [String: Any] {
        guard let session = dict["session"] as? String, !session.isEmpty,
              let filename = dict["filename"] as? String, !filename.isEmpty,
              let base64 = dict["base64"] as? String else {
            return ["ok": false, "error": "missing session/filename/base64"]
        }
        if session.contains("/") || session.contains("..") {
            return ["ok": false, "error": "invalid session"]
        }
        if filename.contains("..") || filename.hasPrefix("/") || filename.contains("/") {
            return ["ok": false, "error": "invalid filename (must be flat)"]
        }
        guard let downloads = downloadsURL() else {
            return ["ok": false, "error": "downloads directory not found"]
        }
        let sessionDir = downloads.appendingPathComponent(session, isDirectory: true)
        let fileUrl = sessionDir.appendingPathComponent(filename, isDirectory: false)
        do {
            try FileManager.default.createDirectory(at: sessionDir, withIntermediateDirectories: true)
        } catch {
            return ["ok": false, "error": "mkdir failed: \(error.localizedDescription)", "path": sessionDir.path]
        }
        guard let data = Data(base64Encoded: base64) else {
            return ["ok": false, "error": "base64 decode failed"]
        }
        do {
            try data.write(to: fileUrl, options: .atomic)
            return ["ok": true, "path": fileUrl.path, "bytes": data.count]
        } catch {
            return ["ok": false, "error": "write failed: \(error.localizedDescription)", "path": fileUrl.path]
        }
    }

    private func downloadsURL() -> URL? {
        return FileManager.default.urls(for: .downloadsDirectory, in: .userDomainMask).first
    }
}
