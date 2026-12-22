import AppKit
import UniformTypeIdentifiers

@main struct Smoke {
    static func main() async throws {
        let fm = FileManager.default
        let root = fm.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try fm.createDirectory(at: root, withIntermediateDirectories: false)
        defer { try? fm.removeItem(at: root) }
        let original = root.appendingPathComponent("sample.zip")
        try Data([1, 2, 3]).write(to: original)
        let inputs: [(NSSecureCoding, UTType)] = [
            (original as NSURL, .fileURL),
            ("正文" as NSString, .plainText),
            (URL(string: "https://example.org")! as NSURL, .url),
            (Data([4, 5, 6]) as NSData, .zip)
        ]
        var intake = Intake(directory: root)
        for (i, pair) in inputs.enumerated() {
            let provider = NSItemProvider(item: pair.0, typeIdentifier: pair.1.identifier)
            do { intake = try await ShareController.receive(provider, pair.1.identifier, i, intake) } catch { print(i, error); exit(1) }
        }
        print(try fm.contentsOfDirectory(atPath: root.path))

        for (name, expected) in [("1-sample.zip", Data([1, 2, 3])), ("2-文字.txt", Data("正文".utf8)),
                                 ("3-链接.txt",Data("https://example.org".utf8)), ("4-分享.zip", Data([4, 5, 6]))] {
            guard let bytes = try? Data(contentsOf: root.appendingPathComponent(name)) else { print("missing",name);exit(1) }
            if bytes != expected {print(name, bytes as NSData);exit(1)}
        }
        print("4 provider payloads matched")
    }
}
