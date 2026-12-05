# Local text embeddings on Apple Silicon

Gemdex downloads only the **text encoder** of [Google EmbeddingGemma 2](https://huggingface.co/google/embeddinggemma-2). The pinned [8-bit MLX checkpoint](https://huggingface.co/fredrunit/embeddinggemma-2-text-8bit/tree/997ec044777adb0f8e26f7448a8d92df54316c35) stores **271,002,648 parameters in 288,115,869 bytes** (affine, group size 64). It contains no vision or audio weights. All 851 tensors match the text tensors in the [previous 1,234,238,431-byte checkpoint](https://huggingface.co/mlx-community/embeddinggemma-2-8bit/tree/7505ef2f8ddef45efef6d060865f27989b3c9cec) byte for byte. This change applies only to the local Mac app and stdio MCP; self-hosted Gemini remains multimodal.

## Upgrading an existing library

1. Upgrade the desktop app and any stdio MCP clients sharing the library. Close older writers. To keep a pre-migration backup, quit Gemdex clients and copy the `lance` and `blobs` directories together (by default under `~/.gemdex`).
2. Choose **Install local model** in the app, or run `npx gemdex-mcp install` with the upgraded client. A new runtime has a new install ID. Install does not change memories, start a migration, or remove older installations.
3. Look in **Settings → Storage & appearance** or run `npx gemdex-mcp status`. **If no memories need migration, you're done.** Otherwise use the single **Migrate** action there, or `npx gemdex-mcp migrate`. Searchable text and archived files are handled as follows:

| Existing data | Before migration | What Migrate does |
|---|---|---|
| EmbeddingGemma 2 text memories | Search works immediately after installation | Nothing. Existing text vectors stay in the same 768d table. |
| Gemma 2 memory with text **and** indexed media | Search finds its text. The file can still be opened. | Removes only obsolete attachment-vector rows; keeps text vectors and original files. |
| Gemma 2 memory with **only** indexed media | Listed, readable and exportable; no semantic hit from the file itself | Embeds its existing title once so text searches can find the memory. |
| Older BGE-M3 (`memories_mlx_bge_m3_8bit`) or Gemini (`memories`) index | List/get/update/delete/export work. Recall and hygiene require migration because the vector spaces differ. | Re-embeds missing text chunks, or the title for a file-only memory. Never embeds attachment bytes. |

The count is affected **memories**, not files or chunks. Migration runs under the store's write lock. It commits missing text rows before retiring obsolete rows; a retry resumes without re-embedding completed text. IDs, timestamps, captions and blobs survive. Nothing calls an AI service. If an old client writes media or old-space vectors again, rerun migration. Local search, similar-on-save and duplicate scans exclude obsolete media vectors even before cleanup.

Photos, audio, video and PDFs from old stores or imported backups remain readable and exportable. To make their contents discoverable by text, add a description to the **memory body**. New attachments are limited to text/JSON transcript files, which are stored as files, not embedded. The desktop app and MCP do not accept media queries.

## Installation and runtime

Native arm64 macOS 14+ is required. No Python, Homebrew, HF CLI or compiler setup is needed. A fresh install downloads about **387 MB** including CPython 3.12.12, three macOS wheels (`mlx`/`mlx-metal` 0.32.4 and `tokenizers` 0.23.3), model/tokenizer files and the [upstream text encoder](https://github.com/Blaizzy/mlx-vlm/blob/fec3f50379bb2cb0760ef3c8a68ebce9585e4d97/mlx_vlm/models/embedding_gemma2/language.py). There is no full `mlx-vlm`, Transformers, OpenCV or audio runtime. The completed install used **about 575 MB** on the test Mac; the installer also needs temporary staging space.

`~/.gemdex/mlx/<install-id>/` holds the runtime, not memories. Matching sibling artifacts can be reused; the compact weights are a different file and download once. Older runtime directories are left alone because another version may still need them. Removing retired media vectors does not delete media files or guarantee immediate disk reclamation by LanceDB.

The installer verifies SHA-256 digests before extraction or offline wheel installation, rejects simultaneous installs, and marks the installation ready only after a real text embedding succeeds. A failed download or smoke test is retryable. Normal inference never downloads. On first use per provider, Gemdex verifies model files, worker source and the Python inventory for corruption. These checks do not defend against someone who can rewrite both the runtime and its verification files.

The Python worker runs isolated over private JSONL pipes, one in-flight request at a time. Frames contain `{id, kind, texts}` with up to 16 strings and 1 MiB. It exits on idle after 60 seconds or when its owner closes. The worker enforces an 8192-token maximum (including prompt and special tokens), 768 finite output dimensions, prompt-inclusive mean pooling and L2 normalization. Documents use `title: none | text: ` and queries `task: search result | query: `. The tokenizer, pooling and prompts are unchanged. The local similarity threshold remains **0.93**.

## Verification and maintenance

Measured on one M5 Pro, macOS 27.3, three fresh provider processes per build on the same machine, filesystem cache not flushed. Synthetic inputs only. Times are medians, not end-to-end ingestion times:

| Embedding operation | Full runtime | Text only |
|---|---:|---:|
| First short query, including integrity verification, worker startup and model load | 3.87 s | 0.73 s |
| Warm short query | 7.3 ms | 5.2 ms |
| Warm batch of 16 short documents | 101 ms | 84 ms |

Six inputs (short, long, code, multilingual and empty text), each encoded as both a query and a document, gave a minimum old/new cosine above **0.99999999**. Smaller downloads and faster startup do not imply a similar speedup for a full ingest: session digestion still runs through the separately configured inference provider.

To change the runtime, edit `scripts/generate-mlx-manifest.py` and run `uv run scripts/generate-mlx-manifest.py` from the repository root. Never edit `packages/core/src/embedding/mlx-manifest.ts` by hand. Install into an isolated Gemdex root, confirm both query and document vector parity with the previous release (minimum cosine about 0.9998), and test a disposable store produced by the previous client. If the embedding space changes, use a new table and migrate; matching vector dimensions alone are not enough.
