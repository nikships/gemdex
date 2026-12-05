import Foundation
import XCTest
@testable import GemdexMemory

final class MemoryExportTests: XCTestCase {
    func testOnlyCompleteCountedStreamsReplaceTheDestination() throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let destination = directory.appendingPathComponent("backup.jsonl")
        let old = Data("previous backup".utf8)
        let line = #"{"content":"one\ntwo"}"# + "\n"
        // Same complete-line count but an unfinished next record must still fail.
        for (count, body, succeeds) in [(1, line, true), (0, "", true), (2, line, false), (1, line + "{", false)] {
            try old.write(to: destination)
            let session = URLSession(configuration: .ephemeral)
            let url = URL(string: "http://127.0.0.1/export.jsonl")!
            let task = session.dataTask(with: url) // delegate input only; never sent
            let response = HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: [
                "Content-Type": "application/x-ndjson", "X-Gemdex-Memory-Count": "\(count)"
            ])!
            let transfer = MemoryExport(to: destination, report: { _ in }, finish: { result in
                if succeeds { XCTAssertEqual(try? result.get().completed, count) }
                else if case .success = result { XCTFail("Accepted an incomplete export") }
            })
            transfer.urlSession(session, dataTask: task, didReceive: response) { XCTAssertEqual($0, .allow) }
            let bytes = Data(body.utf8)
            transfer.urlSession(session, dataTask: task, didReceive: bytes.prefix(7))
            transfer.urlSession(session, dataTask: task, didReceive: bytes.dropFirst(7))
            XCTAssertEqual(try Data(contentsOf: destination), old)
            transfer.urlSession(session, task: task, didCompleteWithError: nil)
            XCTAssertEqual(try Data(contentsOf: destination), succeeds ? bytes : old)
        }
    }
}
