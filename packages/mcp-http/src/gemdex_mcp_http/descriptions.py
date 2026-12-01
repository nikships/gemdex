"""Tool descriptions, mirroring `packages/mcp/src/index.ts`.

Agents see consistent guidance whether they reach Gemdex over stdio or
Streamable HTTP, so these strings stay aligned with the TS originals. The
intentional divergences match the HTTP/BYOI contract: attachments are inline
base64 only (a local `path` would resolve on the service host, not the agent's
machine), PDFs are supported, `recall` is text-only, `read_attachment` returns
UTF-8 text or base64, and deletion lives in the Gemdex web manager.
"""

SAVE_MEMORY = "\n\n".join(
    [
        (
            "Save a new memory to the user's global store, searchable across every repo, session, and "
            "machine. Call proactively as you work without waiting to be asked, or when the user asks "
            "to remember something."
        ),
        (
            "Save durable, reusable knowledge: hard-won fixes and root causes, project conventions, "
            "architecture decisions, setup/build/deploy steps, user-shared paths or credentials, and "
            "non-obvious gotchas. Skip one-off task notes and facts easily derived from the current workspace."
        ),
        (
            "Provide `content`, at least one attachment, or both. Image, audio, video, and PDF "
            "attachments are indexed alongside text; text/JSON/JSONL files are stored without indexing, "
            "so put searchable facts in `content`. Over this HTTP transport, each attachment must send "
            "inline base64 `data` and `mimeType`; local file `path` values are rejected because they "
            "would resolve on the server host rather than your machine. Every attachment can be read "
            "later with `read_attachment`."
        ),
        (
            'Returns the new memory `id`. If the result includes a "⚠ similar existing memories already '
            'stored" block, inspect the listed IDs with `get_memory` and consolidate with `update_memory` '
            "(or confirm with the user which should win) instead of leaving duplicates."
        ),
    ]
)

RECALL = "\n\n".join(
    [
        (
            "Search the user's global memory store by natural-language query and return up to 10 ranked "
            "hits as titles and IDs only (never full bodies)."
        ),
        (
            "Call proactively at the start of a task, before debugging, configuring tools or "
            "environments, making convention decisions, or asking the user for information they may "
            "have shared before. Checking is cheap, and returning no relevant hits is normal."
        ),
        (
            "Results include a track-record line when prior outcome stats exist. Call `get_memory` with "
            "a hit's `id` only for titles that look relevant to the current task."
        ),
    ]
)

GET_MEMORY = "\n\n".join(
    [
        "Load the full content and metadata of one memory by `id`. This is the only tool that returns a memory's body.",
        (
            "Call after `recall` returns a relevant title, or when you already have an `id` from "
            "`save_memory` or a similar-memory notice. Open only memories you intend to use; each call "
            "records a recall in the outcome ledger."
        ),
        (
            "Returns title, `id`, relative age, optional track record, attachment metadata (IDs, kinds, "
            "captions), and full content. Follow up with `read_attachment` to inspect attachments, "
            "`report_outcome` after acting on the memory, or `update_memory` if it is outdated."
        ),
    ]
)

UPDATE_MEMORY = "\n\n".join(
    [
        (
            "Revise an existing memory in place by `id`. Call proactively whenever a stored memory is "
            "outdated, inaccurate, or duplicated, or to consolidate candidates flagged by `save_memory`."
        ),
        (
            "Choose either `edits` (preferred for partial changes to large memories) or `content` (full "
            "replacement for small notes or rewrites); they are mutually exclusive. Omitted fields stay "
            "unchanged: omit `content`/`edits` to keep existing text, omit `title` to keep the title, "
            "and omit `attachments` to keep existing files. Passing `attachments` replaces all existing "
            "attachments (inline base64 `data` and `mimeType` only); pass `attachments: []` to clear them."
        ),
        (
            "To create a new memory, use `save_memory`. Deletion is not available over this HTTP "
            "transport; delete memories in the Gemdex web manager."
        ),
    ]
)

REPORT_OUTCOME = "\n\n".join(
    [
        (
            "Record whether acting on a recalled memory succeeded, failed, or proved stale so future "
            "recalls reflect its track record."
        ),
        (
            "Call proactively once per memory you actually acted on via `get_memory`, as soon as the "
            "outcome is clear. Skip memories you only saw in `recall` titles without using. If the "
            "memory failed or was stale and you know the fix, also revise it with `update_memory`."
        ),
        (
            "Stored in the per-service outcome ledger (does not edit the memory text) and shown as a "
            "track-record line on future `recall` and `get_memory` results."
        ),
    ]
)

READ_ATTACHMENT = "\n\n".join(
    [
        (
            "Read an attachment stored on a memory as UTF-8 text (for text/JSON/JSONL) or base64 "
            "(for binary media)."
        ),
        (
            "Call after `get_memory` lists attachments on a memory, especially chat digests with a "
            '`file` attachment captioned "Full transcript (source file)". Over this HTTP transport, '
            "this is the only way to read attachment bytes; any local path printed in a digest footer "
            "belongs to another machine."
        ),
    ]
)

_ATTACHMENTS_DETAILS = (
    "Each item requires inline base64 'data' and 'mimeType' (plus optional 'caption'); a local file "
    "'path' is not supported over this HTTP transport because it would resolve on the server host, "
    "not your machine. Images, audio, video, and PDFs are searchable; text/JSON/JSONL are stored only. "
    "Limits per memory: 6 images, 1 PDF (max 6 pages), 1 audio (max 3 min), 1 video (max 2 min), "
    "4 text files; 20 MiB per file."
)

ATTACHMENTS_FIELD = f"Optional files stored with the memory. {_ATTACHMENTS_DETAILS}"

UPDATE_ATTACHMENTS_FIELD = (
    "Optional replacement files for the memory. Omit to keep existing attachments; pass [] to clear them. "
    f"{_ATTACHMENTS_DETAILS}"
)
