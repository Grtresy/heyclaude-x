import AppKit
import UniformTypeIdentifiers

enum IntakeError: Error { case unsupported, tooLarge }

struct Intake {
    let directory: URL
    var total = 0
    mutating func store(_ item: NSSecureCoding?, type: String, index: Int) throws {
        let fm = FileManager.default
        var name = "文字.txt"
        var data: Data?
        var file: URL?
        if let url = item as? URL, url.isFileURL {
            let props = try url.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey])
            guard props.isRegularFile == true, props.isSymbolicLink != true, let size = props.fileSize else { throw IntakeError.unsupported }
            total += size
            name = url.lastPathComponent
            if type != UTType.fileURL.identifier, let ext = UTType(type)?.preferredFilenameExtension {
                name = "分享." + ext
            }
            file = url
        } else if let url = item as? URL {
            name = "链接.txt"
            data = Data(url.absoluteString.utf8)
        } else if let text = item as? String {
            data = Data(text.utf8)
        } else if let text = item as? NSAttributedString {
            data = Data(text.string.utf8)
        } else if let bytes = item as? Data {
            name = "分享." + (UTType(type)?.preferredFilenameExtension ?? "bin")
            data = bytes
        } else if let image = item as? NSImage, let tiff = image.tiffRepresentation,
                  let png = NSBitmapImageRep(data: tiff)?.representation(using: .png, properties: [:]) {
            name = "图片.png"
            data = png
        } else { throw IntakeError.unsupported }
        total += data?.count ?? 0
        guard total <= 1024 * 1024 * 1024 else { throw IntakeError.tooLarge }
        let forbidden = CharacterSet.controlCharacters.union(CharacterSet(charactersIn: ":/\\\u{202a}\u{202b}\u{202c}\u{202d}\u{202e}\u{2066}\u{2067}\u{2068}\u{2069}"))
        name = name.components(separatedBy: forbidden).joined(separator: "_")
        if name.utf8.count > 248 { name = "分享-" + String(name.suffix(50)) }
        let destination = directory.appendingPathComponent("\(index + 1)-" + name)
        if let source = file { try fm.copyItem(at: source, to: destination) }
        else { try data?.write(to: destination, options: .withoutOverwriting) }
    }
}

@objc(HCXShareController)
final class ShareController: NSViewController {
    let status = NSTextField(wrappingLabelWithString: "正在读取分享内容…")
    let cancel = NSButton(title: "取消", target: nil, action: nil)
    var staging: URL?
    var completed = false
    var started = false
    override func loadView() {
        cancel.target = self
        cancel.action = #selector(stop)
        let heading = NSTextField(labelWithString: "heyClaude X · 收件箱")
        heading.font = .boldSystemFont(ofSize: 16)
        let stack = NSStackView(views: [heading, status, cancel])
        stack.orientation = .vertical
        stack.spacing = 16
        stack.edgeInsets = NSEdgeInsets(top: 20, left: 20, bottom: 20, right: 20)
        view = stack
        preferredContentSize = NSSize(width: 400, height: 164)
    }
    override func viewDidAppear() {
        super.viewDidAppear()
        guard !started else { return }
        started = true
        let items = extensionContext?.inputItems as? [NSExtensionItem] ?? []
        let providers = items.flatMap { item -> [NSItemProvider] in
            if let attachments = item.attachments, !attachments.isEmpty { return attachments }
            if let value = item.attributedContentText?.string { return [NSItemProvider(object: value as NSString)] }
            return []
        }
        let root = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0].appendingPathComponent("Inbox")
        let id = UUID().uuidString
        let dir = root.appendingPathComponent("." + id)
        staging = dir
        Task {
            do {
                guard staging != nil else { return }
                guard (1...100).contains(providers.count) else { throw IntakeError.unsupported }
                try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
                var intake = Intake(directory: dir)
                for (i, provider) in providers.enumerated() {
                    guard staging != nil else { return }
                    let types: [UTType] = [.fileURL, .url, .plainText, .image, .data]
                    guard let type = types.compactMap({ kind in provider.registeredTypeIdentifiers.first { UTType($0)?.conforms(to: kind) == true } }).first else { throw IntakeError.unsupported }
                    let next = try await Self.receive(provider, type, i, intake)
                    intake = next
                }
                guard staging != nil else { return }
                // Some hosts never expose the extension view. The share itself authorizes
                // local intake only. Publish the entire batch before asking HCX to preview.
                try Data().write(to: dir.appendingPathComponent(".open"))
                try FileManager.default.moveItem(at: dir, to: root.appendingPathComponent(id))
                staging = nil
                cancel.isEnabled = false
                status.stringValue = "已存入本机收件箱"
                let app = Bundle.main.bundleURL.deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
                NSWorkspace.shared.openApplication(at: app, configuration: .init()) { _, _ in
                    DispatchQueue.main.async { self.done() }
                }
                // A failed or stalled launch must not leave the host waiting. The marker
                // survives until HCX reads this batch on focus or on the next launch.
                DispatchQueue.main.asyncAfter(deadline: .now() + 3) { self.done() }
            } catch {
                status.stringValue = "未保存。请检查文件是否已下载，单批限 100 项、1 GB，暂不支持文件夹。"
                cleanup()
            }
        }
    }
    // Copy before returning from the provider callback. Temporary URLs can expire immediately.
    nonisolated static func receive(_ provider: NSItemProvider, _ type: String, _ index: Int, _ previous: Intake) async throws -> Intake {
        try await withCheckedThrowingContinuation { continuation in
            @Sendable func store(_ item: NSSecureCoding?, _ error: Error?) {
                do {
                    if let error { throw error }
                    var next = previous
                    try next.store(item, type: type, index: index)
                    continuation.resume(returning: next)
                } catch { continuation.resume(throwing: error) }
            }
            if UTType(type)?.conforms(to: .url) == true {
                provider.loadObject(ofClass: NSURL.self) { value, error in store(value as? NSURL, error) }
            } else if UTType(type)?.conforms(to: .plainText) == true {
                // Older sharing hosts vend NSString directly, without a declared encoding.
                provider.loadItem(forTypeIdentifier: type, options: nil) { item, error in
                    if let bytes = item as? Data, let text = String(data: bytes, encoding: type.contains("utf16") ? .utf16 : .utf8) {
                        store(text as NSString, error)
                    } else { store(item, error) }
                }
            } else {
                provider.loadFileRepresentation(forTypeIdentifier: type) { url, error in
                    store(url as NSURL?, error)
                }
            }
        }
    }
    func cleanup() {
        if let dir = staging { try? FileManager.default.removeItem(at: dir) }
        staging = nil
    }
    @objc func stop() {
        guard !completed, cancel.isEnabled else { return }
        completed = true
        cleanup()
        extensionContext?.cancelRequest(withError: CocoaError(.userCancelled))
    }
    func done() {
        guard !completed else { return }
        completed = true
        extensionContext?.completeRequest(returningItems: nil)
    }
}
