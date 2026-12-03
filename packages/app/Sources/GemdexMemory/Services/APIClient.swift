import Foundation

/// Error surfaced by the sidecar (carries the server's `error` message and any
/// `needsInstall` flag from the 503 local-model-not-installed response).
struct APIError: LocalizedError {
    let status: Int
    let message: String
    var needsInstall: Bool = false
    var errorDescription: String? { message }
}

/// Thin async HTTP client for the localhost `gemdex serve` sidecar.
///
/// The base URL + per-launch token come from the sidecar handshake
/// (`PORT=<n> TOKEN=<hex>`). Every data route carries `X-Gemdex-Token`; the
/// sidecar rejects requests without it. We never set an `Origin` header — the
/// serve layer treats an absent Origin as a same-process caller and allows it.
actor APIClient {
    private var baseURL: URL
    private var token: String
    private let session: URLSession
    /// Cold history scans, clustering, model tests, and media embedding can
    /// take longer than ordinary reads before sending their first byte.
    private let longSession: URLSession

    init(baseURL: URL, token: String) {
        self.baseURL = baseURL
        self.token = token
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 30
        config.timeoutIntervalForResource = 120
        config.waitsForConnectivity = false
        self.session = URLSession(configuration: config)
        let longConfig = URLSessionConfiguration.ephemeral
        longConfig.timeoutIntervalForRequest = 900
        longConfig.timeoutIntervalForResource = 900
        longConfig.waitsForConnectivity = false
        self.longSession = URLSession(configuration: longConfig)
    }

    func update(baseURL: URL, token: String) {
        self.baseURL = baseURL
        self.token = token
    }

    var currentBaseURL: URL { baseURL }
    var currentToken: String { token }

    // MARK: - Core request plumbing

    private func makeRequest(_ method: String, _ path: String, body: Data? = nil) -> URLRequest {
        request(method, path: path, body: body)
    }

    /// Build a request against an exact path (preserving slashes/segments).
    private func request(_ method: String, path: String, body: Data? = nil) -> URLRequest {
        var components = URLComponents(url: baseURL, resolvingAgainstBaseURL: false)!
        components.path = (components.path as NSString).appendingPathComponent(path)
        var req = URLRequest(url: components.url!)
        req.httpMethod = method
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        if !token.isEmpty { req.setValue(token, forHTTPHeaderField: "X-Gemdex-Token") }
        req.httpBody = body
        return req
    }

    private func send(_ req: URLRequest, longRunning: Bool = false) async throws -> (Data, HTTPURLResponse) {
        let (data, response) = try await (longRunning ? longSession : session).data(for: req)
        guard let http = response as? HTTPURLResponse else {
            throw APIError(status: -1, message: "No HTTP response")
        }
        if !(200...299).contains(http.statusCode) {
            var message = http.statusCode == 413
                ? "The files are too large to send in one request. Attach fewer or smaller files."
                : "HTTP \(http.statusCode)"
            var needsInstall = false
            if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                if let e = obj["error"] as? String { message = e }
                if let ni = obj["needsInstall"] as? Bool { needsInstall = ni }
            }
            throw APIError(status: http.statusCode, message: message, needsInstall: needsInstall)
        }
        return (data, http)
    }

    private func decode<T: Decodable>(_ type: T.Type, from data: Data) throws -> T {
        do {
            return try JSONDecoder().decode(T.self, from: data)
        } catch {
            throw APIError(status: -1, message: "Malformed response: \(error.localizedDescription)")
        }
    }

    // MARK: - Health & config

    func health() async -> Bool {
        guard let (data, http) = try? await send(makeRequest("GET", "/health")) else { return false }
        guard http.statusCode == 200, let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return false }
        return (obj["ok"] as? Bool) == true
    }

    func config() async throws -> ConfigSummary {
        let (data, _) = try await send(makeRequest("GET", "/config"))
        return try decode(ConfigSummary.self, from: data)
    }

    /// Re-probe the Claude Code CLI. The sidecar waits for the probe before
    /// answering, so the returned summary has a settled `claudeCode` status.
    func checkClaudeCode() async throws -> ConfigSummary {
        let (data, _) = try await send(makeRequest("POST", "/config/check", body: Data("{}".utf8)))
        return try decode(ConfigSummary.self, from: data)
    }

    // MARK: - AI provider (ingestion + hygiene)

    func inferenceSettings() async throws -> InferenceSettings {
        let (data, _) = try await send(makeRequest("GET", "/settings/inference"))
        return try decode(InferenceSettings.self, from: data)
    }

    /// Change the provider, the OpenRouter key (`""` clears it), and/or the model.
    func updateInference(provider: String? = nil, openRouterKey: String? = nil, model: String? = nil) async throws -> InferenceSettings {
        var payload: [String: Any] = [:]
        if let provider { payload["provider"] = provider }
        if let openRouterKey { payload["openrouterApiKey"] = openRouterKey }
        if let model { payload["openrouterModel"] = model }
        let body = try JSONSerialization.data(withJSONObject: payload)
        let (data, _) = try await send(makeRequest("PUT", "/settings/inference", body: body))
        return try decode(InferenceSettings.self, from: data)
    }

    func testInference() async throws -> InferenceTestResult {
        let (data, _) = try await send(makeRequest("POST", "/settings/inference/test", body: Data("{}".utf8)), longRunning: true)
        return try decode(InferenceTestResult.self, from: data)
    }

    func inferenceModels() async throws -> InferenceModelCatalog {
        let (data, _) = try await send(makeRequest("GET", "/settings/inference/models"))
        return try decode(InferenceModelCatalog.self, from: data)
    }

    func autoIngestSettings(enabled: Bool? = nil, interval: Int? = nil) async throws -> AutoIngestStatus {
        var payload: [String: Any] = [:]
        if let enabled { payload["enabled"] = enabled }
        if let interval { payload["intervalMinutes"] = interval }
        let body = payload.isEmpty ? nil : try JSONSerialization.data(withJSONObject: payload)
        let (data, _) = try await send(makeRequest(body == nil ? "GET" : "PUT", "/settings/auto-ingest", body: body))
        return try decode(AutoIngestStatus.self, from: data)
    }

    // MARK: - Local embedding model

    func embeddingStatus() async throws -> EmbeddingStatus {
        let (data, _) = try await send(makeRequest("GET", "/settings/embedding"))
        return try decode(EmbeddingStatus.self, from: data)
    }

    func installEmbedding() async throws -> EmbeddingStatus {
        let (data, _) = try await send(makeRequest("POST", "/settings/embedding/install", body: Data("{}".utf8)))
        return try decode(EmbeddingStatus.self, from: data)
    }

    /// Starts re-embedding memories left in an older embedding index; answers
    /// `202` with a `migrating` status to poll, like install.
    func migrateEmbedding() async throws -> EmbeddingStatus {
        let (data, _) = try await send(makeRequest("POST", "/settings/embedding/migrate", body: Data("{}".utf8)))
        return try decode(EmbeddingStatus.self, from: data)
    }

    // MARK: - Memories

    func listMemories() async throws -> [MemorySummary] {
        let (data, _) = try await send(makeRequest("GET", "/memories"))
        struct Wrapper: Decodable { let memories: [MemorySummary] }
        return try decode(Wrapper.self, from: data).memories
    }

    func getMemory(_ id: String) async throws -> Memory {
        let (data, _) = try await send(request("GET", path: "/memories/\(id)"))
        struct Wrapper: Decodable { let memory: Memory }
        return try decode(Wrapper.self, from: data).memory
    }

    /// Creates a memory. `content` may be empty when `attachments` is not.
    @discardableResult
    func createMemory(content: String, title: String?, attachments: [AttachmentUpload] = []) async throws -> Memory {
        var payload: [String: Any] = ["content": content]
        if let title, !title.isEmpty { payload["title"] = title }
        if !attachments.isEmpty { payload["attachments"] = attachments.map(\.json) }
        let body = try JSONSerialization.data(withJSONObject: payload)
        let (data, _) = try await send(makeRequest("POST", "/memories", body: body), longRunning: !attachments.isEmpty)
        struct Wrapper: Decodable { let memory: Memory }
        return try decode(Wrapper.self, from: data).memory
    }

    /// Updates content/title. Omitting `attachments` (nil) keeps the memory's
    /// existing attachments; a non-nil list REPLACES them all, so callers must
    /// re-send the ones to keep (with their `id` and `caption`). `[]` clears.
    @discardableResult
    func updateMemory(_ id: String, content: String, title: String?, attachments: [AttachmentUpload]? = nil) async throws -> Memory {
        var payload: [String: Any] = ["content": content, "title": titleValue(title)]
        if let attachments { payload["attachments"] = attachments.map(\.json) }
        let body = try JSONSerialization.data(withJSONObject: payload)
        let hasMedia = !(attachments ?? []).isEmpty
        let (data, _) = try await send(request("PUT", path: "/memories/\(id)", body: body), longRunning: hasMedia)
        struct Wrapper: Decodable { let memory: Memory }
        return try decode(Wrapper.self, from: data).memory
    }

    /// Edits attachment captions only; nothing is re-embedded.
    @discardableResult
    func updateCaptions(_ id: String, captions: [(id: String, caption: String)]) async throws -> Memory {
        let list: [[String: Any]] = captions.map { entry in
            entry.caption.isEmpty ? ["id": entry.id] : ["id": entry.id, "caption": entry.caption]
        }
        let body = try JSONSerialization.data(withJSONObject: ["captions": list])
        let (data, _) = try await send(request("PATCH", path: "/memories/\(id)/attachments", body: body))
        struct Wrapper: Decodable { let memory: Memory }
        return try decode(Wrapper.self, from: data).memory
    }

    func deleteMemory(_ id: String) async throws {
        _ = try await send(request("DELETE", path: "/memories/\(id)"))
    }

    // MARK: - Attachments

    func attachmentBytes(memoryId: String, attachmentId: String) async throws -> AttachmentBytes {
        let (data, http) = try await send(request("GET", path: "/memories/\(memoryId)/attachments/\(attachmentId)"))
        let mime = http.value(forHTTPHeaderField: "Content-Type") ?? "application/octet-stream"
        return AttachmentBytes(data: data, mimeType: mime)
    }

    // MARK: - Recall

    /// Semantic free-text recall: the sidecar embeds the query and returns the
    /// parent-document hybrid (dense + BM25 + RRF) ranking, whole parents.
    func recallByText(query: String, limit: Int = 50) async throws -> [RecallResult] {
        let payload: [String: Any] = ["query": query, "limit": limit]
        let body = try JSONSerialization.data(withJSONObject: payload)
        let (data, _) = try await send(makeRequest("POST", "/recall", body: body))
        struct Wrapper: Decodable { let results: [RecallResult] }
        return try decode(Wrapper.self, from: data).results
    }

    /// Search by example: media (and optionally text) is embedded by the
    /// sidecar and used as the query. At least one of the two is required.
    func recall(query: String?, attachments: [AttachmentUpload], limit: Int = 50) async throws -> [RecallResult] {
        var payload: [String: Any] = ["limit": limit]
        if let query, !query.isEmpty { payload["query"] = query }
        if !attachments.isEmpty { payload["attachments"] = attachments.map(\.json) }
        let body = try JSONSerialization.data(withJSONObject: payload)
        let (data, _) = try await send(makeRequest("POST", "/recall", body: body), longRunning: !attachments.isEmpty)
        struct Wrapper: Decodable { let results: [RecallResult] }
        return try decode(Wrapper.self, from: data).results
    }

    // MARK: - Export / import

    func exportAll() async throws -> [ExportRecord] {
        let (data, _) = try await send(makeRequest("GET", "/export"))
        struct Wrapper: Decodable { let records: [ExportRecord] }
        return try decode(Wrapper.self, from: data).records
    }

    @discardableResult
    func importRecords(_ jsonData: Data) async throws -> ImportResult {
        // jsonData is the raw `{ "records": [...] }` payload built by the caller.
        let (data, _) = try await send(makeRequest("POST", "/import", body: jsonData))
        return try decode(ImportResult.self, from: data)
    }

    // MARK: - Chat-history ingestion

    func ingestSources() async throws -> IngestSources {
        let (data, _) = try await send(makeRequest("GET", "/ingest/sources"))
        return try decode(IngestSources.self, from: data)
    }

    @discardableResult
    func addIngestFolder(_ path: String) async throws -> IngestSources {
        let body = try JSONSerialization.data(withJSONObject: ["path": path])
        let (data, _) = try await send(makeRequest("POST", "/ingest/folders", body: body))
        return try decode(IngestSources.self, from: data)
    }

    @discardableResult
    func removeIngestFolder(_ path: String) async throws -> IngestSources {
        let body = try JSONSerialization.data(withJSONObject: ["path": path])
        let (data, _) = try await send(makeRequest("DELETE", "/ingest/folders", body: body))
        return try decode(IngestSources.self, from: data)
    }

    /// `sources` is a list of `{source: claude|factory|codex|antigravity|custom, path?}` entries.
    func ingestScan(sources: [[String: Any]]) async throws -> IngestScanSummary {
        let body = try JSONSerialization.data(withJSONObject: ["sources": sources])
        let (data, _) = try await send(makeRequest("POST", "/ingest/scan", body: body), longRunning: true)
        return try decode(IngestScanSummary.self, from: data)
    }

    /// `files` limits the run to those new sessions (nil = every new session in `sources`).
    func ingestStart(sources: [[String: Any]], model: String?, files: [String]? = nil) async throws {
        var payload: [String: Any] = ["sources": sources]
        if let model, !model.isEmpty { payload["model"] = model }
        if let files { payload["files"] = files }
        let body = try JSONSerialization.data(withJSONObject: payload)
        _ = try await send(makeRequest("POST", "/ingest/start", body: body), longRunning: true)
    }

    func ingestStatus() async throws -> IngestStatus {
        let (data, _) = try await send(makeRequest("GET", "/ingest/status"))
        return try decode(IngestStatus.self, from: data)
    }

    func ingestCancel() async throws {
        _ = try await send(makeRequest("POST", "/ingest/cancel"))
    }

    // MARK: - Memory hygiene

    func hygieneReport() async throws -> HygieneReportEnvelope {
        let (data, _) = try await send(makeRequest("GET", "/hygiene/report"))
        return try decode(HygieneReportEnvelope.self, from: data)
    }

    func hygieneScan(threshold: Double? = nil) async throws -> HygieneScanSummary {
        var payload: [String: Any] = [:]
        if let threshold { payload["threshold"] = threshold }
        let body = try JSONSerialization.data(withJSONObject: payload)
        let (data, _) = try await send(makeRequest("POST", "/hygiene/scan", body: body), longRunning: true)
        return try decode(HygieneScanSummary.self, from: data)
    }

    /// `clusterIds` limits the run to those clusters (nil = every live cluster).
    func hygieneStart(model: String?, threshold: Double? = nil, clusterIds: [String]? = nil) async throws {
        var payload: [String: Any] = [:]
        if let model, !model.isEmpty { payload["model"] = model }
        if let threshold { payload["threshold"] = threshold }
        if let clusterIds { payload["clusterIds"] = clusterIds }
        let body = try JSONSerialization.data(withJSONObject: payload)
        _ = try await send(makeRequest("POST", "/hygiene/start", body: body), longRunning: true)
    }

    func hygieneStatus() async throws -> HygieneStatus {
        let (data, _) = try await send(makeRequest("GET", "/hygiene/status"))
        return try decode(HygieneStatus.self, from: data)
    }

    func hygieneCancel() async throws {
        _ = try await send(makeRequest("POST", "/hygiene/cancel"))
    }

    @discardableResult
    func hygieneApply(ids: [String], scannedAt: Double) async throws -> Int {
        let body = try JSONSerialization.data(withJSONObject: ["ids": ids, "scannedAt": scannedAt])
        let (data, _) = try await send(makeRequest("POST", "/hygiene/apply", body: body))
        struct Wrapper: Decodable { let deleted: Int }
        return try decode(Wrapper.self, from: data).deleted
    }

    func hygieneDismiss(clusterIds: [String]) async throws {
        let body = try JSONSerialization.data(withJSONObject: ["clusterIds": clusterIds])
        _ = try await send(makeRequest("POST", "/hygiene/dismiss", body: body))
    }

    // MARK: - Helpers

    /// A non-empty title encodes as a string; an empty/nil title clears it.
    private func titleValue(_ title: String?) -> Any {
        guard let title, !title.isEmpty else { return NSNull() }
        return title
    }
}
