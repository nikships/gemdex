import Foundation
import Darwin

struct ExportProgress: Sendable {
    var completed = 0
    var total = 0
    var bytes: Int64 = 0
    var size: String { ByteCountFormatter.string(fromByteCount: bytes, countStyle: .file) }
}

/// The data delegate runs serially off the main thread. Only URLSession's current
/// chunk is held in memory, including when one JSON line contains a large video.
final class MemoryExport: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    private let destination: URL
    private let report: @Sendable (ExportProgress) -> Void
    private let finish: @Sendable (Result<ExportProgress, Error>) -> Void
    private var progress = ExportProgress()
    private var staging: URL?
    private var file: FileHandle?
    private var problem: Error?
    private var endsInNewline = false
    private var lastReport = ContinuousClock.now

    init(to destination: URL, report: @escaping @Sendable (ExportProgress) -> Void,
         finish: @escaping @Sendable (Result<ExportProgress, Error>) -> Void) {
        self.destination = destination
        self.report = report
        self.finish = finish
    }

    func start(_ request: URLRequest) -> URLSessionDataTask {
        let config = URLSessionConfiguration.ephemeral
        config.urlCache = nil
        config.timeoutIntervalForRequest = 900 // idle timeout, not a whole-export deadline
        let session = URLSession(configuration: config, delegate: self, delegateQueue: nil)
        let task = session.dataTask(with: request)
        task.resume()
        return task
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
                    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
        do {
            guard let http = response as? HTTPURLResponse, http.statusCode == 200 else {
                let status = (response as? HTTPURLResponse)?.statusCode ?? -1
                throw APIError(status: status, message: status == 404 ? "Update the Gemdex sidecar to export this library." : "The local store could not start the export (HTTP \(status)).")
            }
            guard http.mimeType == "application/x-ndjson",
                  let count = Int(http.value(forHTTPHeaderField: "X-Gemdex-Memory-Count") ?? ""), count >= 0 else {
                throw APIError(status: -1, message: "The local store did not return a counted JSONL export.")
            }
            let fm = FileManager.default
            let dir = try fm.url(for: .itemReplacementDirectory, in: .userDomainMask,
                                 appropriateFor: destination, create: true)
            staging = dir
            let tmp = dir.appendingPathComponent("memories.jsonl")
            try Data().write(to: tmp, options: .withoutOverwriting)
            try fm.setAttributes([.posixPermissions: 0o600], ofItemAtPath: tmp.path)
            file = try FileHandle(forWritingTo: tmp)
            progress.total = count
            report(progress)
            completionHandler(.allow)
        } catch {
            problem = error
            completionHandler(.cancel)
        }
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        guard let file, problem == nil, !data.isEmpty else { return }
        do {
            try file.write(contentsOf: data)
            endsInNewline = data.last == 10
            progress.bytes += Int64(data.count)
            progress.completed += data.withUnsafeBytes { (buffer: UnsafeRawBufferPointer) in
                buffer.reduce(into: 0) { if $1 == 10 { $0 += 1 } }
            }
            if lastReport.duration(to: .now) >= .milliseconds(125) {
                report(progress)
                lastReport = .now
            }
        } catch {
            problem = error
            dataTask.cancel()
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        defer { session.finishTasksAndInvalidate() }
        let result = Result<ExportProgress, Error> {
            defer {
                try? file?.close()
                if let staging { try? FileManager.default.removeItem(at: staging) }
            }
            if let error = problem ?? error { throw error }
            guard let file, let staging, progress.completed == progress.total,
                  progress.bytes == 0 ? progress.total == 0 : endsInNewline else {
                throw APIError(status: -1, message: "The export ended early (\(progress.completed) of \(progress.total) memories). Retry the export.")
            }
            try file.synchronize()
            try file.close()
            self.file = nil
            // Staging is on the destination volume. A single rename publishes
            // the complete file or leaves the old destination intact.
            guard rename(staging.appendingPathComponent("memories.jsonl").path, destination.path) == 0 else {
                throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno))
            }
            return progress
        }
        finish(result)
    }
}
