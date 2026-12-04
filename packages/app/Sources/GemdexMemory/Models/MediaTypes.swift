import Foundation
import UniformTypeIdentifiers

/// Inline preview types for previously stored media, not upload formats.
enum MediaKind: String, Sendable {
    case image, audio, video

    var systemImage: String {
        switch self {
        case .image: return "photo"
        case .audio: return "waveform"
        case .video: return "film"
        }
    }
}

enum MediaTypes {
    /// Only new files pass through this allowlist. A replacement PUT must
    /// preserve kept attachments even if their types are no longer pickable.
    static let mimeByExtension = [
        "txt": "text/plain", "json": "application/json",
        "jsonl": "application/x-ndjson", "ndjson": "application/x-ndjson",
    ]
    static let pickableTypes = mimeByExtension.keys.sorted().compactMap { UTType(filenameExtension: $0) }

    /// One sidecar request body is capped at 256 MiB, and attachments travel as
    /// base64 (4/3 of the raw size), so a save with several big files can exceed
    /// it even when each file is under 100 MiB.
    static let maxRequestBytes = 256 * 1024 * 1024

    /// Error text when `rawBytes` of attachments would not fit in one request, else nil.
    static func requestSizeProblem(rawBytes: Int) -> String? {
        let encoded = (rawBytes + 2) / 3 * 4
        guard encoded > maxRequestBytes else { return nil }
        let mib = { (bytes: Int) in String(format: "%.0f MiB", Double(bytes) / 1_048_576) }
        return "These attachments add up to \(mib(rawBytes)), more than one save can carry (about \(mib(maxRequestBytes / 4 * 3)) of files, since they are sent as base64). Attach fewer or smaller files."
    }
}

/// A file picked in the editor that has not been saved yet. Bytes are read
/// from disk at save time.
struct PendingAttachment: Identifiable, Equatable, Sendable {
    let id = UUID()
    let url: URL
    let mimeType: String
    var caption: String = ""

    var filename: String { url.lastPathComponent }

    static func == (lhs: PendingAttachment, rhs: PendingAttachment) -> Bool { lhs.id == rhs.id && lhs.caption == rhs.caption }
}

/// Wire shape for one attachment sent to the sidecar. `data` is base64.
struct AttachmentUpload: Sendable {
    var id: String?
    let mimeType: String
    let data: String
    var caption: String?

    var json: [String: Any] {
        var obj: [String: Any] = ["mimeType": mimeType, "data": data]
        if let id { obj["id"] = id }
        // An explicit empty caption clears a retained archive's old caption;
        // omitting the field would preserve it.
        if let caption { obj["caption"] = caption }
        return obj
    }
}
