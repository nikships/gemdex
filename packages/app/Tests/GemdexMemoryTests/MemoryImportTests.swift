import Foundation
import XCTest
@testable import GemdexMemory

final class MemoryImportTests: XCTestCase {
    private var directory: URL!
    private var export: URL!

    override func setUpWithError() throws {
        directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        export = directory.appendingPathComponent("export")
        try FileManager.default.createDirectory(at: export.appendingPathComponent("attachments/a"),
                                                withIntermediateDirectories: true)
        try Data("hello".utf8).write(to: export.appendingPathComponent("attachments/a/0.txt"))
        try Data("{}".utf8).write(to: export.appendingPathComponent("manifest.json"))
    }

    override func tearDown() { try? FileManager.default.removeItem(at: directory) }

    private func writeRecords(file: String, sha256: String? = nil) throws {
        var attachment = ["id": "0", "mimeType": "text/plain", "caption": "Note", "file": file]
        attachment["sha256"] = sha256
        let records: [[String: Any]] = [
            ["id": "a", "title": "With file", "content": "one", "createdAt": "1779704343560",
             "updatedAt": "1779704343561", "attachments": [attachment]],
            ["id": "b", "title": "Text only", "content": "two", "createdAt": 1, "updatedAt": 2],
        ]
        let lines = try records.map { String(decoding: try JSONSerialization.data(withJSONObject: $0), as: UTF8.self) }
        try Data(lines.joined(separator: "\r\n").utf8).write(to: export.appendingPathComponent("memories.jsonl"))
    }

    private func load(_ url: URL) throws -> (records: [[String: Any]], errors: [String]) {
        let source = try MemoryImport(opening: url)
        let payload = try source.payload(for: source.batches.flatMap { $0 })
        let body = try JSONSerialization.jsonObject(with: XCTUnwrap(payload.body)) as? [String: Any]
        return (try XCTUnwrap(body?["records"] as? [[String: Any]]), payload.errors)
    }

    func testZipFolderAndRecordsFileAllCarryTheirAttachments() throws {
        try writeRecords(file: "attachments/a/0.txt",
                         sha256: "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824")
        let zip = directory.appendingPathComponent("export.zip")
        let ditto = try Process.run(URL(fileURLWithPath: "/usr/bin/ditto"),
                                    arguments: ["-c", "-k", "--keepParent", export.path, zip.path])
        ditto.waitUntilExit()

        for url in [zip, export!, export.appendingPathComponent("memories.jsonl")] {
            let (records, errors) = try load(url)
            XCTAssertEqual(errors, [])
            XCTAssertEqual(records.count, 2)
            XCTAssertEqual(records[0]["createdAt"] as? Int64, 1779704343560)
            let attachment = try XCTUnwrap((records[0]["attachments"] as? [[String: Any]])?.first)
            XCTAssertEqual(attachment["data"] as? String, Data("hello".utf8).base64EncodedString())
            XCTAssertEqual(attachment["caption"] as? String, "Note")
        }
    }

    func testUnreadableAttachmentsHoldBackOnlyTheirOwnMemory() throws {
        let outside = directory.appendingPathComponent("secret.txt")
        try Data("secret".utf8).write(to: outside)
        try FileManager.default.createSymbolicLink(at: export.appendingPathComponent("link.txt"),
                                                   withDestinationURL: outside)
        for (file, sha) in [("attachments/missing.txt", nil), ("../secret.txt", nil), ("link.txt", nil),
                            ("attachments/a/0.txt", "00")] as [(String, String?)] {
            try writeRecords(file: file, sha256: sha)
            let (records, errors) = try load(export)
            XCTAssertEqual(records.map { $0["id"] as? String }, ["b"], file)
            XCTAssertEqual(errors.count, 1, file)
        }
    }
}
