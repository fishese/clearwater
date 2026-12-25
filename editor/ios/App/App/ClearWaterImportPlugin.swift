import Capacitor
import Foundation

extension Notification.Name {
    static let clearWaterSharesAvailable = Notification.Name("ClearWaterSharesAvailable")
}

@objc(ClearWaterImportPlugin)
public final class ClearWaterImportPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "ClearWaterImportPlugin"
    public let jsName = "ClearWaterImport"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "listShares", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "acknowledgeShare", returnType: CAPPluginReturnPromise)
    ]

    private static let groupID = "group.com.fishese.clearwater"
    private static let queue = DispatchQueue(label: "com.fishese.clearwater.import", qos: .utility)
    private static var documentImportFailed = false
    private static let types = [
        "jpg": "image/jpeg", "jpeg": "image/jpeg", "png": "image/png", "heic": "image/heic",
        "heif": "image/heif", "dng": "image/x-adobe-dng", "mp4": "video/mp4", "mov": "video/quicktime"
    ]
    private var observer: NSObjectProtocol?

    private enum Inbox: String, CaseIterable {
        case shared, local

        var root: URL? {
            let files = FileManager.default
            switch self {
            case .shared:
                return files.containerURL(forSecurityApplicationGroupIdentifier: ClearWaterImportPlugin.groupID)?
                    .appendingPathComponent("ShareInbox", isDirectory: true)
            case .local:
                return files.urls(for: .applicationSupportDirectory, in: .userDomainMask).first?
                    .appendingPathComponent("ClearWaterShareInbox", isDirectory: true)
            }
        }
    }

    private struct Media {
        let type: String
        let bytes: Int

        init(_ url: URL) throws {
            let values = try url.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey])
            guard let type = ClearWaterImportPlugin.types[url.pathExtension.lowercased()],
                  values.isRegularFile == true, values.isSymbolicLink != true, let bytes = values.fileSize, bytes > 0 else {
                throw CocoaError(.fileReadUnsupportedScheme)
            }
            let limit = (type.hasPrefix("video/") ? 256 : 512) * 1024 * 1024
            guard bytes <= limit else { throw CocoaError(.fileReadTooLarge) }
            self.type = type
            self.bytes = bytes
        }
    }

    private struct Share {
        let id: String
        let inbox: Inbox
        let file: URL
        let media: Media
        let date: Date

        var payload: [String: Any] {
            ["id": id, "inbox": inbox.rawValue, "name": file.lastPathComponent, "url": file.absoluteString,
             "type": media.type, "bytes": media.bytes, "addedAt": date.timeIntervalSince1970 * 1000]
        }
    }

    public override func load() {
        super.load()
        observer = NotificationCenter.default.addObserver(forName: .clearWaterSharesAvailable, object: nil, queue: .main) { [weak self] _ in
            self?.notifyListeners("sharesAvailable", data: [:])
        }
    }

    deinit { if let observer { NotificationCenter.default.removeObserver(observer) } }

    @objc func listShares(_ call: CAPPluginCall) {
        Self.queue.async {
            let shares = Inbox.allCases.flatMap(Self.shares).sorted { lhs, rhs in
                lhs.date == rhs.date ? lhs.id < rhs.id : lhs.date > rhs.date
            }
            let failed = Self.documentImportFailed
            Self.documentImportFailed = false
            call.resolve(["shares": shares.map(\.payload), "documentImportFailed": failed])
        }
    }

    @objc func acknowledgeShare(_ call: CAPPluginCall) {
        guard let id = call.getString("id"), UUID(uuidString: id) != nil,
              let rawInbox = call.getString("inbox"), let inbox = Inbox(rawValue: rawInbox) else {
            call.reject("The shared item is invalid.")
            return
        }
        Self.queue.async {
            do {
                if let root = inbox.root, Self.isDirectory(root) {
                    let directory = root.appendingPathComponent(id, isDirectory: true)
                    if Self.isDirectory(directory) { try FileManager.default.removeItem(at: directory) }
                }
                call.resolve()
            } catch { call.reject("Could not remove the imported share copy.") }
        }
    }

    private static func isDirectory(_ url: URL) -> Bool {
        guard let values = try? url.resourceValues(forKeys: [.isDirectoryKey, .isSymbolicLinkKey]) else { return false }
        return values.isDirectory == true && values.isSymbolicLink != true
    }

    private static func shares(in inbox: Inbox) -> [Share] {
        let files = FileManager.default
        guard let root = inbox.root, isDirectory(root),
              let directories = try? files.contentsOfDirectory(at: root, includingPropertiesForKeys: [.creationDateKey]) else { return [] }
        return directories.compactMap { directory in
            let id = directory.lastPathComponent
            if inbox == .local, id.hasPrefix("."), UUID(uuidString: String(id.dropFirst())) != nil, isDirectory(directory) {
                // Both operations use the same queue, so an unpublished local directory is stale.
                try? files.removeItem(at: directory)
                return nil
            }
            guard UUID(uuidString: id) != nil, isDirectory(directory),
                  let items = try? files.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil),
                  items.count == 1, let file = items.first, let media = try? Media(file) else { return nil }
            let date = (try? directory.resourceValues(forKeys: [.creationDateKey]).creationDate) ?? Date.distantPast
            return Share(id: id, inbox: inbox, file: file, media: media, date: date)
        }
    }

    /// Files can hand over a scoped URL or a copy in the app's system-managed Documents/Inbox.
    static func stageDocument(_ source: URL) {
        guard source.isFileURL else { return }
        let scoped = source.startAccessingSecurityScopedResource()
        queue.async {
            defer {
                if scoped { source.stopAccessingSecurityScopedResource() }
                DispatchQueue.main.async { NotificationCenter.default.post(name: .clearWaterSharesAvailable, object: nil) }
            }
            do {
                if Self.isSystemInboxDocument(source) {
                    try Self.stage(source, move: true)
                } else if scoped {
                    var coordinatorError: NSError?
                    var copyError: Error?
                    NSFileCoordinator().coordinate(readingItemAt: source, options: .withoutChanges, error: &coordinatorError) { url in
                        do { try Self.stage(url, move: false) }
                        catch { copyError = error }
                    }
                    if let coordinatorError { throw coordinatorError }
                    if let copyError { throw copyError }
                } else { throw CocoaError(.fileReadNoPermission) }
            } catch { documentImportFailed = true }
        }
    }

    private static func isSystemInboxDocument(_ url: URL) -> Bool {
        guard let documents = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first else { return false }
        let inbox = documents.appendingPathComponent("Inbox", isDirectory: true)
        guard isDirectory(inbox) else { return false }
        let parent = url.deletingLastPathComponent().standardizedFileURL.path
        return parent == inbox.standardizedFileURL.path || parent == inbox.resolvingSymlinksInPath().path
    }

    private static func stage(_ source: URL, move: Bool) throws {
        let media = try Media(source)
        let files = FileManager.default
        guard var root = Inbox.local.root else { throw CocoaError(.fileNoSuchFile) }
        try files.createDirectory(at: root, withIntermediateDirectories: true)
        guard isDirectory(root) else { throw CocoaError(.fileWriteNoPermission) }
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try root.setResourceValues(values)

        let id = UUID().uuidString
        let staging = root.appendingPathComponent(".\(id)", isDirectory: true)
        let published = root.appendingPathComponent(id, isDirectory: true)
        try files.createDirectory(at: staging, withIntermediateDirectories: false)
        defer { try? files.removeItem(at: staging) }
        let copy = staging.appendingPathComponent(source.lastPathComponent)
        try files.copyItem(at: source, to: copy)
        guard try Media(copy).bytes == media.bytes else { throw CocoaError(.fileReadCorruptFile) }
        try files.moveItem(at: staging, to: published)
        if move { try? files.removeItem(at: source) }
    }
}
