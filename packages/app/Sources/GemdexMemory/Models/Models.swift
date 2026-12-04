import Foundation
import UniformTypeIdentifiers

/// Stored-attachment metadata as seen by the manager UI. Attachments are
/// image/audio/video media or plain files (chat transcripts are `file`
/// attachments with a text/plain or application/x-ndjson mime type). `kind` is
/// kept as the raw string so legacy kinds (pdf) and unknown future kinds still
/// decode; previews are chosen from the mime type and everything else is a
/// generic downloadable file. Raw bytes are fetched on demand from
/// `GET /memories/:id/attachments/:attachmentId`.
struct Attachment: Codable, Identifiable, Hashable, Sendable {
    let id: String
    let kind: String
    let mimeType: String
    let byteLength: Int
    var caption: String?

    private enum CodingKeys: String, CodingKey {
        case id, kind, mimeType, byteLength, caption
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        mimeType = (try? c.decode(String.self, forKey: .mimeType)) ?? "application/octet-stream"
        byteLength = (try? c.decode(Int.self, forKey: .byteLength)) ?? 0
        caption = try? c.decode(String.self, forKey: .caption)
        let raw = (try? c.decode(String.self, forKey: .kind))?.trimmingCharacters(in: .whitespaces) ?? ""
        kind = raw.isEmpty ? "file" : raw
    }

    /// File extension used when saving or opening the bytes locally.
    var fileExtension: String {
        switch mimeType.lowercased() {
        case "text/plain": return "txt"
        case "application/json": return "json"
        case "application/jsonl", "application/x-ndjson", "text/x-jsonl": return "jsonl"
        default: return UTType(mimeType: mimeType)?.preferredFilenameExtension ?? "bin"
        }
    }

    var isTranscript: Bool { fileExtension == "jsonl" }

    /// Which inline preview applies, if any (image thumbnail, audio/video player).
    var previewKind: MediaKind? {
        let mime = mimeType.lowercased()
        if mime.hasPrefix("image/") { return .image }
        if mime.hasPrefix("audio/") { return .audio }
        if mime.hasPrefix("video/") { return .video }
        return nil
    }

    /// Suggested local filename. Attachments carry no stored name, so derive a
    /// stable one from the kind and id.
    var suggestedFilename: String {
        let base = isTranscript ? "transcript" : (previewKind?.rawValue ?? (kind == "file" ? "attachment" : kind))
        return "\(base)-\(id.prefix(8)).\(fileExtension)"
    }
}

/// Lightweight memory shape for the sidebar list (`GET /memories`).
struct MemorySummary: Codable, Identifiable, Hashable, Sendable {
    let id: String
    let title: String
    let preview: String
    let attachments: [Attachment]
    let createdAt: Double
    let updatedAt: Double
    let displayTitle: String
    let searchTitle: String
    let updatedLabel: String

    private enum CodingKeys: String, CodingKey {
        case id, title, preview, attachments, createdAt, updatedAt
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        title = (try? c.decode(String.self, forKey: .title)) ?? ""
        preview = (try? c.decode(String.self, forKey: .preview)) ?? ""
        attachments = (try? c.decode([Attachment].self, forKey: .attachments)) ?? []
        createdAt = (try? c.decode(Double.self, forKey: .createdAt)) ?? 0
        updatedAt = (try? c.decode(Double.self, forKey: .updatedAt)) ?? 0
        displayTitle = title.isEmpty ? "Untitled memory" : title
        searchTitle = displayTitle.lowercased()
        updatedLabel = Self.formatDate(updatedAt)
    }

    /// Precomputed once during JSON decoding. Sidebar rows reuse this while
    /// scrolling instead of formatting dates during every body recomputation.
    nonisolated private static let dateFormatter: DateFormatter = {
        let f = DateFormatter()
        f.dateStyle = .medium
        f.timeStyle = .short
        return f
    }()

    nonisolated private static func formatDate(_ ms: Double) -> String {
        guard ms > 0 else { return "" }
        return dateFormatter.string(from: Date(timeIntervalSince1970: ms / 1000))
    }
}

/// A full memory (`GET /memories/:id`).
struct Memory: Codable, Identifiable, Hashable, Sendable {
    let id: String
    let title: String
    let content: String
    let attachments: [Attachment]
    let createdAt: Double
    let updatedAt: Double

    private enum CodingKeys: String, CodingKey {
        case id, title, content, attachments, createdAt, updatedAt
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        title = (try? c.decode(String.self, forKey: .title)) ?? ""
        content = (try? c.decode(String.self, forKey: .content)) ?? ""
        // Fail closed: treating malformed metadata as an empty list could
        // silently erase every stored attachment on the next replacement PUT.
        attachments = try c.decodeIfPresent([Attachment].self, forKey: .attachments) ?? []
        createdAt = (try? c.decode(Double.self, forKey: .createdAt)) ?? 0
        updatedAt = (try? c.decode(Double.self, forKey: .updatedAt)) ?? 0
    }
}

/// A recall hit: full parent memory plus fused relevance score (`POST /recall`).
struct RecallResult: Codable, Identifiable, Hashable, Sendable {
    let id: String
    let title: String
    let score: Double?

    private enum CodingKeys: String, CodingKey { case id, title, score }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        title = (try? c.decode(String.self, forKey: .title)) ?? ""
        score = try? c.decode(Double.self, forKey: .score)
    }

    var displayTitle: String { title.isEmpty ? "Untitled memory" : title }
}

/// Readiness of the user's local Claude Code CLI, which runs chat-history
/// digestion and hygiene judging (`claude -p`, Haiku). Status is one of
/// `checking | ready | missing | unauthenticated | error`.
struct ClaudeCodeReadiness: Codable, Equatable, Sendable {
    let status: String
    var message: String? = nil
    var version: String? = nil
    var path: String? = nil
    var checkedAt: Double? = nil

    var isReady: Bool { status == "ready" }
    var isChecking: Bool { status == "checking" }
}

/// Local embedding model (EmbeddingGemma 2 via MLX) and its explicit install/migrate job
/// snapshot. Status is one of
/// `not-installed | installed | installing | migrating | error`.
struct EmbeddingStatus: Codable, Equatable, Sendable {
    let installed: Bool
    let model: String
    let status: String
    let message: String?
    let completed: Int?
    let total: Int?
    /// Distinct memories in older indexes or with obsolete Gemma media rows.
    var legacyMemories: Int? = nil
    /// True for incompatible older indexes; false for same-index cleanup alone.
    /// Cheap config probes and older sidecars omit this distinction.
    var requiresReembedding: Bool? = nil

    var isRunning: Bool { status == "installing" || status == "migrating" }
}

/// Store and inference readiness (`GET /config`, `POST /config/check`).
/// `configured` means the local model is installed and the store is mounted.
struct ConfigSummary: Codable, Sendable {
    let configured: Bool
    var embedding: EmbeddingStatus
    var claudeCode: ClaudeCodeReadiness
    /// Readiness of the provider selected for ingestion and hygiene.
    var inference: InferenceReadiness?
}

// MARK: - AI provider for ingestion + hygiene (`/settings/inference*`)

/// `GET /config` `inference`: the selected provider's readiness. `status` is
/// `ready | checking | missing | unauthenticated | needs-key | error`.
struct InferenceReadiness: Codable, Equatable, Sendable {
    let provider: String
    let status: String
    let message: String?
    let model: String

    var isOpenRouter: Bool { provider == "openrouter" }
}

struct InferencePricing: Codable, Equatable, Sendable {
    let inputUsdPerMTok: Double
    let outputUsdPerMTok: Double
}

struct OpenRouterKeyInfo: Codable, Equatable, Sendable {
    let label: String?
    let usageUsd: Double?
    let limitUsd: Double?
    let limitRemainingUsd: Double?
    let isFreeTier: Bool?
}

struct OpenRouterSettings: Codable, Equatable, Sendable {
    let hasKey: Bool
    let environmentKey: Bool?
    let keyHint: String?
    let model: String
    let defaultModel: String
    let keyInfo: OpenRouterKeyInfo?
}

/// `GET|PUT /settings/inference`.
struct InferenceSettings: Codable, Equatable, Sendable {
    let provider: String
    let status: String
    let message: String?
    let model: String
    let pricing: InferencePricing?
    let concurrency: Int
    let claudeCode: ClaudeCodeReadiness
    let openrouter: OpenRouterSettings

    var readiness: InferenceReadiness {
        InferenceReadiness(provider: provider, status: status, message: message, model: model)
    }
}

/// One OpenRouter model that supports structured outputs.
struct InferenceModelOption: Codable, Identifiable, Hashable, Sendable {
    let id: String
    let name: String
    let contextLength: Int
    let inputUsdPerMTok: Double
    let outputUsdPerMTok: Double
}

/// `GET /settings/inference/models`.
struct InferenceModelCatalog: Codable, Sendable {
    let models: [InferenceModelOption]
    let fetchedAt: Double
    let defaultModel: String
}

/// `POST /settings/inference/test`.
struct InferenceTestResult: Codable, Sendable {
    let ok: Bool
    let model: String?
    let latencyMs: Double?
    let costUsd: Double?
    let error: String?
}

/// One record that failed to import (`POST /import`).
struct ImportFailure: Codable, Sendable {
    let index: Int
    let id: String?
    let error: String
}

/// Import result (`POST /import`). `failed`/`errors` are optional so older
/// sidecars that return only `imported` still decode.
struct ImportResult: Codable, Sendable {
    let imported: Int
    let failed: Int?
    let errors: [ImportFailure]?
}

/// A portable export/import record (`GET /export`, `POST /import`). Attachments
/// are carried inline as base64 so a dump round-trips without the blob dir.
struct ExportRecord: Codable, Sendable {
    let id: String
    let title: String
    let content: String
    let createdAt: Double
    let updatedAt: Double
    let attachments: [ExportAttachment]?
}

struct ExportAttachment: Codable, Sendable {
    let id: String?
    let mimeType: String
    let data: String
    let caption: String?
}

// MARK: - Chat-history ingestion (`/ingest/*`)

/// One scannable session folder (`GET /ingest/sources` presets/customFolders).
struct IngestFolderSummary: Codable, Identifiable, Hashable, Sendable {
    var id: String { path }
    let source: String
    let path: String
    let exists: Bool
    let sessionCount: Int
}

/// A digest/judge model with its API list pricing (used only for the
/// list-price estimate; Claude subscription logins are not billed per token).
struct IngestModelInfo: Codable, Identifiable, Hashable, Sendable {
    var id: String { model }
    let model: String
    let description: String
    let inputUsdPerMTok: Double
    let outputUsdPerMTok: Double
    let isDefault: Bool
}

/// `GET /ingest/sources` response.
struct IngestSources: Codable, Sendable {
    let presets: [IngestFolderSummary]
    let customFolders: [IngestFolderSummary]
    let models: [IngestModelInfo]
    let pricingAsOf: String
    let ingestReady: Bool
    let claudeCode: ClaudeCodeReadiness
}

/// Per-model cost estimate at API list price.
struct IngestCostEstimate: Codable, Identifiable, Hashable, Sendable {
    var id: String { model }
    let model: String
    let usd: Double
}

/// Pending count and cost estimates for one ingestion scope.
struct IngestScanTotals: Codable, Sendable {
    let pendingCount: Int
    let estimatedInputTokens: Int
    let estimatedOutputTokens: Int
    let estimates: [IngestCostEstimate]
}

/// `POST /ingest/scan` response.
struct IngestScanSummary: Codable, Sendable {
    struct Buckets: Codable, Sendable {
        let newFiles: [IngestSessionFile]
        let changedFiles: [IngestSessionFile]
        let upToDate: [IngestSessionFile]
        let skippedActive: [IngestSessionFile]
    }
    let buckets: Buckets
    let pendingCount: Int
    let estimatedInputTokens: Int
    let estimatedOutputTokens: Int
    let estimates: [IngestCostEstimate]
    /// One row per processable new session, newest first. Absent from older sidecars.
    let sessions: [IngestSessionSummary]?
    let skippedTrivialFiles: [IngestSessionFile]?
}

struct IngestSessionFile: Codable, Hashable, Sendable {
    let source: String
    let filePath: String
}

/// A new session the scan found, with enough metadata to pick it in a table.
struct IngestSessionSummary: Codable, Identifiable, Hashable, Sendable {
    var id: String { filePath }
    let filePath: String
    let source: String
    let sessionId: String?
    let title: String?
    let cwd: String?
    let gitBranch: String?
    let firstTs: Double?
    let lastTs: Double?
    let mtimeMs: Double
    let size: Int
    let turnCount: Int?
    let estimatedInputTokens: Int?

    /// Last activity: the transcript's own timestamp, else the file's mtime.
    var lastActive: Double { lastTs ?? mtimeMs }
    var displayTitle: String {
        let trimmed = title?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return trimmed.isEmpty ? (filePath as NSString).lastPathComponent : trimmed
    }
    /// Last path component of the working directory ("~" for home).
    var project: String {
        guard let cwd, !cwd.isEmpty else { return "—" }
        if cwd == NSHomeDirectory() { return "~" }
        return (cwd as NSString).lastPathComponent
    }
    var tokens: Int { estimatedInputTokens ?? size / 4 }
    var turns: Int { turnCount ?? 0 }
}

/// `GET /ingest/status` response. `state` is
/// `idle | running | done | failed | cancelled`.
struct IngestStatus: Codable, Sendable {
    let state: String
    var trigger: String? = nil
    let processed: Int
    let failed: Int
    let skipped: Int
    let total: Int
    let currentFile: String?
    let error: String?
    var startedAt: Double? = nil
    var finishedAt: Double? = nil
    /// Digests saved by the current/last run (absent from older sidecars).
    var saved: [IngestSavedItem]? = nil
    var failures: [IngestFailureItem]? = nil
    var costUsd: Double? = nil
}

struct IngestSavedItem: Codable, Identifiable, Hashable, Sendable {
    var id: String { memoryId }
    let filePath: String
    let memoryId: String
    let title: String
}

struct IngestFailureItem: Codable, Identifiable, Hashable, Sendable {
    var id: String { filePath }
    let filePath: String
    let title: String?
    let error: String
}

struct AutoIngestStatus: Decodable, Sendable {
    let enabled: Bool
    let intervalMinutes: Int
    let since: Double?
    let running: Bool
    let nextRunAt: Double?
    let lastRunAt: Double?
    let lastSaved: Int?
    let lastFailed: Int?
    let lastError: String?
}

// MARK: - Memory hygiene (`/hygiene/*`)

/// One memory inside a hygiene candidate cluster.
struct HygieneClusterMember: Codable, Identifiable, Hashable, Sendable {
    var id: String { memoryId }
    let memoryId: String
    let title: String
    let createdAt: Double
    let updatedAt: Double
    let contentLength: Int
    let attachmentCount: Int?
    /// First ~280 characters of the memory, whitespace-collapsed. Absent in
    /// reports written by older sidecars.
    let preview: String?

    var displayTitle: String { title.isEmpty ? "Untitled memory" : title }
}

/// The LLM judge's per-memory verdict within a cluster.
struct HygieneFinding: Codable, Hashable, Sendable {
    let memoryId: String
    let verdict: String
    let supersededBy: String?
    let evidence: String?
    let confidence: String?
    let bulkDeleteBlock: String?

    var isKeep: Bool { verdict == "keep" }
    var isHighConfidence: Bool { confidence == "high" }
    /// Only high-confidence duplicate/superseded memories are ever pre-checked
    /// for deletion; contradicted and low/medium confidence stay unchecked.
    var isSafePreselect: Bool { isHighConfidence && (verdict == "duplicate" || verdict == "superseded") }
}

/// A cluster of similar memories. `findings`/`error` appear only after an
/// analysis run has judged the cluster.
struct HygieneCluster: Codable, Identifiable, Hashable, Sendable {
    var id: String { clusterId }
    let clusterId: String
    let similarity: Double
    let members: [HygieneClusterMember]
    let findings: [HygieneFinding]?
    let error: String?

    func finding(for memoryId: String) -> HygieneFinding? {
        findings?.first { $0.memoryId == memoryId }
    }

    var newestMember: HygieneClusterMember? {
        members.max { $0.updatedAt < $1.updatedAt }
    }
}

/// `POST /hygiene/scan` response: candidate clusters + LLM cost estimates.
struct HygieneScanSummary: Codable, Sendable {
    let scannedAt: Double
    let threshold: Double
    let memoryCount: Int
    let clusters: [HygieneCluster]
    let dismissedCount: Int
    let estimatedInputTokens: Int
    let estimatedOutputTokens: Int
    let estimates: [IngestCostEstimate]
}

/// Persisted hygiene report (`GET /hygiene/report`).
struct HygieneReport: Codable, Sendable {
    let version: Int
    let scannedAt: Double
    let judgedAt: Double?
    let model: String?
    let threshold: Double
    let memoryCount: Int
    let clusters: [HygieneCluster]
    let deletedIds: [String]
}

/// `GET /hygiene/status` response.
struct HygieneStatus: Codable, Sendable {
    let state: String
    let judged: Int
    let failed: Int
    let total: Int
    let error: String?
    var startedAt: Double? = nil
    var finishedAt: Double? = nil
}

/// `GET /hygiene/report` envelope: last report (if any) plus judge models.
struct HygieneReportEnvelope: Codable, Sendable {
    let report: HygieneReport?
    let models: [IngestModelInfo]
    let pricingAsOf: String
    let hygieneReady: Bool
}

/// Raw attachment bytes plus content type, for open/save.
struct AttachmentBytes: Sendable {
    let data: Data
    let mimeType: String
}
