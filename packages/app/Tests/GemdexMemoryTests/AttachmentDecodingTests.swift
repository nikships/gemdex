import Foundation
import XCTest
@testable import GemdexMemory

final class AttachmentDecodingTests: XCTestCase {
    private func editableMemory(_ attachments: String?) throws -> Memory {
        let field = attachments.map { ",\"attachments\":\($0)" } ?? ""
        return try JSONDecoder().decode(Memory.self, from: Data("{\"id\":\"coast\"\(field)}".utf8))
    }

    func testUnreliableInventoryCannotBecomeAnEmptyReplacement() {
        for invalid: String? in [nil, "null", "{}", "[{}]",
                                 #"[{"id":"map","byteLength":3}]"#,
                                 #"[{"id":"map","mimeType":"image/png","byteLength":3,"caption":42}]"#] {
            XCTAssertThrowsError(try editableMemory(invalid), "Invalid attachment inventory: \(String(describing: invalid))")
        }
    }

    func testKnownEmptyAndOldFileKindsRemainEditable() throws {
        XCTAssertTrue(try editableMemory("[]").attachments.isEmpty)
        let memory = try editableMemory(#"[{"id":"map","kind":"pdf","mimeType":"application/pdf","byteLength":3,"caption":"Survey"}]"#)
        XCTAssertEqual(memory.attachments.map(\.id), ["map"])
        XCTAssertEqual(memory.attachments.first?.caption, "Survey")
        XCTAssertNil(memory.attachments.first?.previewKind)
    }
}
