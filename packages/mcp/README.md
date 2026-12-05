# gemdex-mcp

Local memory for AI coding agents: on-device text embeddings with EmbeddingGemma 2 via MLX,
embedded LanceDB, seven stdio MCP tools, and a localhost desktop sidecar.
Part of [Gemdex](https://github.com/nikships/gemdex).

## Install

Requires Node.js ≥24, native arm64 macOS 14+ (Apple Silicon, not Rosetta).

```bash
npx gemdex-mcp install
claude mcp add gemdex -- npx -y gemdex-mcp@latest
```

Installation explicitly downloads managed Python/MLX and pinned
`fredrunit/embeddinggemma-2-text-8bit` weights. No preinstalled Python,
uv, Homebrew, compiler, or model tooling is needed. Embeddings run offline
after installation. There is no API key, provider switch, or remote backend
setting. Before installation all seven tools return setup guidance.

Other MCP clients can use:

```json
{
  "mcpServers": {
    "gemdex": {
      "command": "npx",
      "args": ["-y", "gemdex-mcp@latest"]
    }
  }
}
```

The local pool lives at `~/.gemdex/lance`, with attachment bytes at
`~/.gemdex/blobs`. For a shared self-hosted pool, connect your agent directly
to the [Streamable HTTP MCP endpoint](../mcp-http/README.md). The npx package
and desktop sidecar manage only the local pool. Self-hosted Gemini embeddings
remain multimodal; changing local models does not change the self-hosted pool.

### Upgrade from earlier releases

Run `npx gemdex-mcp install` for the text-only runtime, then `npx gemdex-mcp status`.
If it reports memories awaiting index migration, run `npx gemdex-mcp migrate`.
Installation does not migrate. Migration preserves attachment files and timestamps,
reports progress, and is safe to rerun.

- **Earlier EmbeddingGemma 2:** Existing text vectors stay searchable without re-embedding. Migration removes obsolete media vectors and indexes the title of each media-only memory so text search can find it. Archived media can still be opened and exported; its contents are not searched.
- **Earlier BGE-M3 or Gemini:** Recall and hygiene wait for migration so they never mix incompatible vectors or return incomplete results. Migration embeds missing text into the current index (`memories_mlx_embeddinggemma2_8bit`). List/get/update/delete/export remain available once the model is installed.

## CLI

| Command | Purpose |
|---------|---------|
| `npx gemdex-mcp install` | Download and verify runtime/model |
| `npx gemdex-mcp migrate` | Remove obsolete media vectors and index missing memory text or titles |
| `npx gemdex-mcp status` | Show model, pending migration count, store and inference readiness |
| `npx gemdex-mcp backfill-transcripts [--force] [--dry-run]` | Attach transcript files referenced by existing digest footers |
| `npx gemdex-mcp ingest-history [--source claude\|factory\|codex\|antigravity\|PATH]... [--model haiku] [--dry-run]` | Digest new local sessions |

Backfill skips missing files with a message. Ingestion defaults to detected
preset folders and processes only sessions absent from its successful-ingest
ledger. Changed sessions already in the ledger are skipped. `--dry-run`
scans and estimates; it does not call the model.

## Chat-history ingestion and hygiene

Install Claude Code and sign in with `claude auth login`. Gemdex uses that
existing login for isolated `claude -p --model haiku` structured-JSON calls:
no tools, user settings, skills, MCP servers, hooks, CLAUDE.md, or session
persistence, and a temporary working directory.

Local ingestion and hygiene use concurrency four, at most three total attempts,
and a five-minute timeout per inference call. Estimates use Haiku list prices
($1 input / $5 output per million tokens). With a Claude subscription, usage
counts against the plan's limits rather than being billed per token.
Readiness is `ready | missing | unauthenticated | error`; the sidecar also
reports `checking` during a probe.

The digest text is embedded locally; its cleaned transcript is stored as a
non-embedded attachment. See [ingestion paths](../../docs/CHAT_HISTORY.md) for
the distinction between local ingestion and server-side uploads.

## Tools

| Tool | Behavior |
|------|----------|
| `save_memory` | Save memory text, text-file attachments, or both; return id and title |
| `recall` | Search by text query; return up to 10 titles and IDs, never full bodies |
| `get_memory` | Open a full parent by id; increment recall stats |
| `update_memory` | Replace content or apply literal `edits`; preserve omitted fields |
| `report_outcome` | Record `worked`, `failed`, or `stale` in the client stats ledger |
| `read_attachment` | Read an attachment as UTF-8 text, a viewable image, or base64 |
| `delete_memory` | Permanently delete a memory and clear its client stats |

Prefer updates for corrections and delete only when the memory should be gone.
HTTP MCP is a separate six-tool surface without delete.

To attach a `.txt`, `.json`, `.jsonl` or `.ndjson` file, pass a local `path`
(preferred), or inline base64 `data` with `mimeType`. Up to four files per
memory, 100 MiB each. File contents are stored, not indexed: put a searchable
summary in `content`. Local save and update reject new images, audio, video
and PDFs. For `recall`, pass only `query`, never attachments.

Omitting `attachments` on update keeps existing files, including archived
media. Passing `attachments` replaces them all; `attachments: []` clears
them. `read_attachment` still returns archived PNG/JPEG/WebP/GIF images up
to 5 MiB as MCP image content and other binary media as base64.

## Desktop sidecar

`npx gemdex-mcp serve --port 0` starts the local HTTP API, bound to
`127.0.0.1`. The desktop app spawns it and reads the
`PORT=<n> TOKEN=<hex>` handshake. Model install/migration are explicit
asynchronous settings actions; Claude Code readiness gates ingestion/hygiene,
not ordinary memory reads. See the
[sidecar contract](AGENTS.md#sidecar-contract) for routes and status fields.

## Environment

| Variable | Purpose |
|----------|---------|
| `LANCEDB_PATH` | Override `~/.gemdex/lance` |
| `GEMDEX_CLAUDE_PATH` | Override Claude binary discovery for ingestion/hygiene |
| `HYBRID_MODE` | `false` disables BM25; default `true` |
| `GEMDEX_SERVE_PORT` | Sidecar port; default auto/0 |
| `GEMDEX_WEBVIEW_ORIGIN` | Allowed sidecar Origin; default `zero://app` |
| `GEMDEX_STATS_PATH` | Override `~/.gemdex/stats.json` |
| `GEMDEX_TRUST_RANKING` | `true` enables outcome-weighted title ranking |
| `GEMDEX_SIMILAR_ON_SAVE` | `false` disables similarity advisories |
| `GEMDEX_SIMILAR_THRESHOLD` | Similarity threshold in `(0,1]`, default 0.93 |

## MCP Registry

`mcp-name: io.github.nikships/gemdex`

## License

MIT
