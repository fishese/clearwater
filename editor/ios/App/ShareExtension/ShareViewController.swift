import UIKit
import UniformTypeIdentifiers

final class ShareViewController: UIViewController {
    private let status = UILabel()
    private let activity = UIActivityIndicatorView(style: .medium)
    private let action = UIButton(type: .system)
    private let request = ShareRequest()
    private var providerProgress: Progress?
    private var result: Result<Void, Error>?

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground
        preferredContentSize = CGSize(width: 360, height: 230)

        let title = UILabel()
        title.text = "ClearWater"
        title.font = .preferredFont(forTextStyle: .headline)
        title.adjustsFontForContentSizeCategory = true
        status.text = NSLocalizedString("Preparing the shared file…", comment: "Share extension loading status")
        status.font = .preferredFont(forTextStyle: .body)
        status.adjustsFontForContentSizeCategory = true
        status.numberOfLines = 0
        status.textAlignment = .center
        action.setTitle(NSLocalizedString("Cancel", comment: "Cancel the share transfer"), for: .normal)
        action.addTarget(self, action: #selector(dismissRequest), for: .touchUpInside)
        activity.startAnimating()

        let stack = UIStackView(arrangedSubviews: [title, activity, status, action])
        stack.axis = .vertical
        stack.alignment = .center
        stack.spacing = 12
        stack.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(stack)
        let safe = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: safe.leadingAnchor, constant: 24),
            stack.trailingAnchor.constraint(equalTo: safe.trailingAnchor, constant: -24),
            stack.topAnchor.constraint(greaterThanOrEqualTo: safe.topAnchor, constant: 16),
            stack.bottomAnchor.constraint(lessThanOrEqualTo: safe.bottomAnchor, constant: -16),
            stack.centerYAnchor.constraint(equalTo: safe.centerYAnchor),
            action.heightAnchor.constraint(greaterThanOrEqualToConstant: 44),
        ])
        receiveFile()
    }

    private func receiveFile() {
        guard let items = extensionContext?.inputItems as? [NSExtensionItem],
              items.count == 1, let providers = items.first?.attachments, providers.count == 1,
              let provider = providers.first, let (identifier, format) = SharedFileFormat.matching(provider) else {
            show(.failure(ShareImportError.unsupported))
            return
        }

        let suggestedName = provider.suggestedName
        let request = request
        providerProgress = provider.loadFileRepresentation(forTypeIdentifier: identifier) { [weak self] url, error in
            let result = Result {
                guard let url, error == nil else { throw ShareImportError.unreadable }
                // NSItemProvider removes the temporary file when this callback returns.
                try ShareInboxWriter.store(url, suggestedName: suggestedName, format: format, request: request)
            }
            DispatchQueue.main.async {
                guard !request.isCancelled else { return }
                self?.show(result)
            }
        }
    }

    private func show(_ result: Result<Void, Error>) {
        self.result = result
        activity.stopAnimating()
        action.setTitle(NSLocalizedString("Done", comment: "Dismiss the share extension"), for: .normal)
        switch result {
        case .success:
            status.text = NSLocalizedString("File received. Open ClearWater to import it.", comment: "Share extension success")
        case .failure(let error):
            status.text = (error as? ShareImportError ?? .cannotSave).localizedDescription
        }
        UIAccessibility.post(notification: .announcement, argument: status.text)
    }

    @objc private func dismissRequest() {
        guard let result else {
            if request.cancel() {
                providerProgress?.cancel()
                extensionContext?.cancelRequest(withError: CocoaError(.userCancelled))
            }
            return
        }
        switch result {
        case .success:
            extensionContext?.completeRequest(returningItems: [])
        case .failure(let error):
            extensionContext?.cancelRequest(withError: error)
        }
    }
}

private enum ShareImportError: LocalizedError {
    case unsupported
    case unreadable
    case tooLarge(Int)
    case unavailable
    case cannotSave

    var errorDescription: String? {
        switch self {
        case .unsupported:
            return NSLocalizedString("Share one JPEG, PNG, HEIC, HEIF, DNG, MP4 or MOV file at a time.", comment: "Unsupported shared media")
        case .unreadable:
            return NSLocalizedString("The shared file could not be read.", comment: "Unavailable shared media")
        case .tooLarge(let megabytes):
            let message = NSLocalizedString("The shared file exceeds the %d MB import limit.", comment: "Shared file exceeds size limit")
            return String.localizedStringWithFormat(message, megabytes)
        case .unavailable:
            return NSLocalizedString("Shared storage is unavailable. Import the file from inside ClearWater.", comment: "App Group container unavailable")
        case .cannotSave:
            return NSLocalizedString("The shared file could not be saved. Check available storage and try again.", comment: "Failed to save a share")
        }
    }
}

private struct SharedFileFormat: Sendable {
    let identifier: String
    let extensions: [String]
    var maximumMegabytes: Int { extensions.contains("mp4") || extensions.contains("mov") ? 256 : 512 }

    private static let formats = [
        Self(identifier: UTType.jpeg.identifier, extensions: ["jpg", "jpeg"]),
        Self(identifier: UTType.png.identifier, extensions: ["png"]),
        Self(identifier: UTType.heic.identifier, extensions: ["heic"]),
        Self(identifier: UTType.heif.identifier, extensions: ["heif"]),
        Self(identifier: "com.adobe.raw-image", extensions: ["dng"]),
        Self(identifier: UTType.mpeg4Movie.identifier, extensions: ["mp4"]),
        Self(identifier: UTType.quickTimeMovie.identifier, extensions: ["mov"]),
    ]

    static func matching(_ provider: NSItemProvider) -> (String, Self)? {
        for identifier in provider.registeredTypeIdentifiers {
            // Keep the provider's preferred representation when it offers several supported types.
            if let exact = formats.first(where: { $0.identifier == identifier }) { return (identifier, exact) }
            guard let type = UTType(identifier) else { continue }
            for format in formats {
                guard let supportedType = UTType(format.identifier) else { continue }
                if type.conforms(to: supportedType) { return (identifier, format) }
            }
        }
        return nil
    }

    func filename(from source: URL, suggestedName: String?) -> String {
        let sourceName = source.lastPathComponent
        let name = (suggestedName?.isEmpty == false ? suggestedName : nil) ?? sourceName
        let untrimmed = String(name.unicodeScalars.map { scalar -> Character in
            CharacterSet.controlCharacters.contains(scalar) || scalar == "/" || scalar == "\\" ? "-" : Character(scalar)
        })
        let safeName = untrimmed.trimmingCharacters(in: .whitespacesAndNewlines.union(CharacterSet(charactersIn: ".")))
        let candidateExtension = (safeName as NSString).pathExtension
        let matchesCandidate = extensions.contains(candidateExtension.lowercased())
        let sourceExtension = source.pathExtension
        let fileExtension = matchesCandidate ? candidateExtension :
            extensions.first(where: { $0 == sourceExtension.lowercased() }) ?? extensions[0]
        var base = matchesCandidate ? (safeName as NSString).deletingPathExtension : safeName
        if base.utf8.count > 180 {
            base = String(decoding: base.utf8.prefix(180), as: UTF8.self)
        }
        return "\(base.isEmpty ? "Shared file" : base).\(fileExtension)"
    }
}

// Loading and copying use the provider callback thread. Cancel and the final move share a lock
// so a cancelled transfer cannot publish a new inbox entry.
private final class ShareRequest: @unchecked Sendable {
    private let lock = NSLock()
    private var cancelled = false
    private var published = false

    var isCancelled: Bool { lock.withLock { cancelled } }

    func cancel() -> Bool {
        lock.withLock {
            guard !published else { return false }
            cancelled = true
            return true
        }
    }

    func publish(_ move: () throws -> Void) throws {
        try lock.withLock {
            guard !cancelled else { throw CocoaError(.userCancelled) }
            try move()
            published = true
        }
    }
}

private enum ShareInboxWriter {
    private static let groupIdentifier = "group.com.fishese.clearwater"

    static func store(_ source: URL, suggestedName: String?, format: SharedFileFormat, request: ShareRequest) throws {
        guard !request.isCancelled else { throw CocoaError(.userCancelled) }
        guard source.isFileURL else { throw ShareImportError.unreadable }
        let keys: Set<URLResourceKey> = [.isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey]
        let values = try source.resourceValues(forKeys: keys)
        guard values.isRegularFile == true, values.isSymbolicLink == false,
              let size = values.fileSize, size > 0 else { throw ShareImportError.unreadable }
        guard size <= format.maximumMegabytes * 1024 * 1024 else {
            throw ShareImportError.tooLarge(format.maximumMegabytes)
        }

        let files = FileManager.default
        guard let container = files.containerURL(forSecurityApplicationGroupIdentifier: groupIdentifier) else {
            throw ShareImportError.unavailable
        }
        let inbox = container.appendingPathComponent("ShareInbox", isDirectory: true)
        let staging = container.appendingPathComponent("ShareStaging", isDirectory: true)
        try files.createDirectory(at: inbox, withIntermediateDirectories: true)
        try files.createDirectory(at: staging, withIntermediateDirectories: true)
        for var directory in [inbox, staging] {
            var values = URLResourceValues()
            values.isExcludedFromBackup = true
            try directory.setResourceValues(values)
        }
        clearAbandonedStaging(in: staging, files: files)

        let identifier = UUID().uuidString
        let pending = staging.appendingPathComponent(identifier, isDirectory: true)
        try files.createDirectory(at: pending, withIntermediateDirectories: false)
        defer { try? files.removeItem(at: pending) }
        let copy = pending.appendingPathComponent(format.filename(from: source, suggestedName: suggestedName))
        try files.copyItem(at: source, to: copy)
        guard let copiedSize = try copy.resourceValues(forKeys: [.fileSizeKey]).fileSize,
              copiedSize == size else { throw ShareImportError.unreadable }

        // Moving the directory within the group container publishes the complete file atomically.
        try request.publish {
            try files.moveItem(at: pending, to: inbox.appendingPathComponent(identifier, isDirectory: true))
        }
    }

    private static func clearAbandonedStaging(in staging: URL, files: FileManager) {
        let keys: Set<URLResourceKey> = [.contentModificationDateKey, .isDirectoryKey, .isSymbolicLinkKey]
        guard let entries = try? files.contentsOfDirectory(at: staging, includingPropertiesForKeys: Array(keys)) else { return }
        let expiration = Date().addingTimeInterval(-24 * 60 * 60)
        for entry in entries {
            guard UUID(uuidString: entry.lastPathComponent) != nil,
                  let values = try? entry.resourceValues(forKeys: keys), values.isDirectory == true,
                  values.isSymbolicLink == false, let modified = values.contentModificationDate,
                  modified < expiration else { continue }
            try? files.removeItem(at: entry)
        }
    }
}
