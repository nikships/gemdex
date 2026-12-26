import CryptoKit
import Foundation

/// An export opened for import: a `.json`/`.jsonl` file, a folder holding one,
/// or a `.zip` of either. Records may carry attachment bytes inline (`data`) or
/// name a file next to the records (`file`). Named files are read one batch at a
/// time so a media-heavy export never sits in memory whole.
final class MemoryImport: @unchecked Sendable {
    let batches: [[Any]]
    let attachmentCount: Int
    private let root: URL
    private let scratch: URL?

    struct Payload: Sendable {
        let body: Data?
        let errors: [String]
    }

    /// Blocking; call off the main thread.
    init(opening url: URL) throws {
        let fm = FileManager.default
        var scratch: URL?
        do {
            var source = url
            if url.pathExtension.lowercased() == "zip" {
                let dir = fm.temporaryDirectory.appendingPathComponent("gemdex-import-\(UUID().uuidString)")
                try fm.createDirectory(at: dir, withIntermediateDirectories: true,
                                       attributes: [.posixPermissions: 0o700])
                scratch = dir
                try Self.unzip(url, to: dir)
                source = dir
            }
            let recordsFile = try Self.recordsFile(in: source)
            let root = recordsFile.deletingLastPathComponent().resolvingSymlinksInPath()
            let records = try Self.parse(Data(contentsOf: recordsFile)).map(Self.normalizeTimestamps)
            batches = try Self.batch(records, root: root)
            attachmentCount = records.reduce(0) { $0 + Self.attachments(of: $1).count }
            self.root = root
            self.scratch = scratch
        } catch {
            if let scratch { try? fm.removeItem(at: scratch) }
            throw error
        }
    }

    deinit {
        if let scratch { try? FileManager.default.removeItem(at: scratch) }
    }

    /// Build one `POST /import` body. Import replaces a memory by id, so a
    /// record with an unreadable attachment is reported and left out rather
    /// than sent without it, which would erase the stored copy.
    func payload(for batch: [Any]) throws -> Payload {
        var records: [Any] = []
        var errors: [String] = []
        for record in batch {
            do {
                records.append(try inlineAttachments(record))
            } catch {
                let title = (record as? [String: Any])?["title"] as? String ?? "Untitled"
                errors.append("\(title): \(error.localizedDescription)")
            }
        }
        let body = records.isEmpty ? nil : try JSONSerialization.data(withJSONObject: ["records": records])
        return Payload(body: body, errors: errors)
    }

    private func inlineAttachments(_ record: Any) throws -> Any {
        guard var object = record as? [String: Any], object["attachments"] is [Any] else { return record }
        object["attachments"] = try Self.attachments(of: record).map { item -> Any in
            guard var attachment = item as? [String: Any], attachment["data"] == nil,
                  let path = attachment["file"] as? String else { return item }
            guard let file = Self.resolve(path, in: root) else {
                throw Self.problem("Attachment path \(path) is outside the export.")
            }
            guard let bytes = try? Data(contentsOf: file) else {
                throw Self.problem("Attachment \(path) is missing from the export.")
            }
            if let expected = attachment["sha256"] as? String {
                let actual = SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
                guard actual == expected.lowercased() else {
                    throw Self.problem("Attachment \(path) is damaged (checksum mismatch).")
                }
            }
            attachment["file"] = nil
            attachment["data"] = bytes.base64EncodedString()
            return attachment
        }
        return object
    }

    // MARK: - Locating the records

    private static func recordsFile(in url: URL) throws -> URL {
        guard isDirectory(url) else { return url }
        // Zipping a folder in Finder nests it one level down.
        for folders in [[url], visibleItems(in: url).filter(isDirectory)] {
            let files = folders.flatMap(visibleItems).filter { !isDirectory($0) }
            for type in ["jsonl", "json"] {
                let matches = files.filter { $0.pathExtension.lowercased() == type }
                if matches.count == 1 { return matches[0] }
                if matches.count > 1 {
                    let names = matches.map(\.lastPathComponent).sorted().prefix(3).joined(separator: ", ")
                    throw problem("Found more than one .\(type) file (\(names)). Choose the one to import directly.")
                }
            }
        }
        throw problem("No Gemdex export was found. Choose the .zip, folder, or .jsonl file that Gemdex exported.")
    }

    private static func visibleItems(in folder: URL) -> [URL] {
        let items = try? FileManager.default.contentsOfDirectory(
            at: folder, includingPropertiesForKeys: [.isDirectoryKey], options: .skipsHiddenFiles)
        return (items ?? []).filter { $0.lastPathComponent != "__MACOSX" }
    }

    private static func isDirectory(_ url: URL) -> Bool {
        (try? url.resourceValues(forKeys: [.isDirectoryKey]))?.isDirectory == true
    }

    /// An export is untrusted input: never let it pull in files from elsewhere
    /// on this Mac, whether through `..`, an absolute path, or a symlink.
    private static func resolve(_ path: String, in root: URL) -> URL? {
        let file = root.appendingPathComponent(path).resolvingSymlinksInPath()
        return file.path.hasPrefix(root.path + "/") ? file : nil
    }

    private static func unzip(_ archive: URL, to folder: URL) throws {
        // ditto keeps `..` entries inside the destination and refuses to write
        // through archived symlinks.
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/ditto")
        process.arguments = ["-x", "-k", archive.path, folder.path]
        process.standardInput = FileHandle.nullDevice
        process.standardOutput = FileHandle.nullDevice
        let stderr = Pipe()
        process.standardError = stderr
        try process.run()
        let output = stderr.fileHandleForReading.readDataToEndOfFile()
        process.waitUntilExit()
        guard process.terminationStatus == 0 else {
            let detail = String(decoding: output, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
            throw problem("\(archive.lastPathComponent) could not be unzipped. \(detail)")
        }
    }

    // MARK: - Records

    /// Accept either a JSON array or JSONL (one record per line).
    private static func parse(_ data: Data) throws -> [Any] {
        let whitespace: Set<UInt8> = [0x20, 0x09, 0x0A, 0x0D]
        guard let first = data.first(where: { !whitespace.contains($0) }) else { return [] }
        if first == UInt8(ascii: "[") {
            return try JSONSerialization.jsonObject(with: data) as? [Any] ?? []
        }
        return try data.split(separator: 0x0A)
            .filter { !$0.allSatisfy(whitespace.contains) }
            .map { try JSONSerialization.jsonObject(with: Data($0)) }
    }

    /// Postgres-sourced exports write epoch milliseconds as strings, which
    /// `POST /import` rejects along with the rest of the batch.
    private static func normalizeTimestamps(_ record: Any) -> Any {
        guard var object = record as? [String: Any] else { return record }
        for key in ["createdAt", "updatedAt"] {
            if let text = object[key] as? String, let value = Int64(text) { object[key] = value }
        }
        return object
    }

    private static func attachments(of record: Any) -> [Any] {
        (record as? [String: Any])?["attachments"] as? [Any] ?? []
    }

    /// Batches give real progress and keep one failure from sinking the whole
    /// import. The byte budget counts named files at their base64 size and
    /// stays well under the sidecar's import body limit.
    private static func batch(_ records: [Any], root: URL) throws -> [[Any]] {
        let recordLimit = 25
        let byteLimit = 24 * 1024 * 1024
        var batches: [[Any]] = []
        var current: [Any] = []
        var currentBytes = 0
        for record in records {
            guard JSONSerialization.isValidJSONObject(record) else {
                throw problem("The file contains an entry that is not a memory record.")
            }
            var bytes = try JSONSerialization.data(withJSONObject: record).count
            for case let attachment as [String: Any] in attachments(of: record) {
                if let path = attachment["file"] as? String, let file = resolve(path, in: root),
                   let size = try? file.resourceValues(forKeys: [.fileSizeKey]).fileSize {
                    bytes += size / 3 * 4
                }
            }
            if !current.isEmpty && (current.count >= recordLimit || currentBytes + bytes > byteLimit) {
                batches.append(current)
                current = []
                currentBytes = 0
            }
            current.append(record)
            currentBytes += bytes
        }
        if !current.isEmpty { batches.append(current) }
        return batches
    }

    private static func problem(_ message: String) -> APIError {
        APIError(status: -1, message: message)
    }
}
