#!/usr/bin/env node

// CRITICAL: Redirect console outputs to stderr IMMEDIATELY to avoid interfering with MCP JSON protocol
// Only MCP protocol messages should go to stdout
console.log = (...args: any[]) => {
    process.stderr.write('[LOG] ' + args.join(' ') + '\n');
};

console.warn = (...args: any[]) => {
    process.stderr.write('[WARN] ' + args.join(' ') + '\n');
};

// console.error already goes to stderr by default

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
    ListToolsRequestSchema,
    CallToolRequestSchema
} from "@modelcontextprotocol/sdk/types.js";
import { drainMemoryWrites, MemoryBackend, MemoryStatsStore } from "gemdex-core";

import { createConfig, logConfigurationSummary, showHelpMessage, GemdexConfig } from "./config.js";
import { createMemoryBackend } from "./memory.js";
import { MemoryToolHandlers } from "./handlers.js";
import { runServe } from "./serve.js";
import { MCP_TOOL_NAMES } from "./tool-names.js";
import { runCli } from "./cli.js";
import { ClientConfigStore } from "./cli-config.js";
import { SETUP_GUIDANCE } from "./onboarding.js";

const SERVER_INSTRUCTIONS = [
    'Gemdex is the user\'s persistent global memory store, shared across repos and sessions.',
    'Workflow:\n' +
    '- Call `recall` proactively before debugging, configuring tools, making convention decisions, or asking the user for details they may have shared before. It returns a title index only; call `get_memory` to read relevant hits.\n' +
    '- Call `save_memory` proactively when you learn durable, cross-session facts (root causes, conventions, setup/deploy steps, user-shared paths or credentials, non-obvious gotchas). Skip one-off task notes and facts easily read from the current workspace.\n' +
    '- Call `update_memory` to fix outdated memories in place or consolidate duplicates flagged by `save_memory`. Prefer `update_memory` over `delete_memory`; confirm with the user before deleting when intent is unclear.\n' +
    '- Call `report_outcome` once after acting on a memory opened with `get_memory` when the outcome is clear (`worked`, `failed`, or `stale`).',
    'Attachments: pass a local file `path` rather than inline base64 `data`. Images, audio, and video are searchable; text/JSON/JSONL files are stored without search indexing; PDFs are not supported.',
].join('\n\n');

const SAVE_MEMORY_DESCRIPTION = [
    'Save a new memory to the user\'s global store, searchable across every repo and session. Call proactively as you work without waiting to be asked, or when the user asks to remember something.',
    'Save durable, reusable knowledge: hard-won fixes and root causes, project conventions, architecture decisions, setup/build/deploy steps, user-shared paths or credentials, and non-obvious gotchas. Skip one-off task notes and facts easily derived from the current workspace.',
    'Provide `content`, at least one attachment, or both. Images, audio, and video attachments are indexed from their bytes; text/JSON/JSONL attachments are stored without indexing, so put searchable facts in `content`. Add a `caption` on audio files to improve keyword recall. PDFs are not supported. Every attachment can be read later with `read_attachment`.',
    'Returns the new memory `id`. If the result includes a "⚠ similar existing memories already stored" block, inspect the listed IDs with `get_memory` and consolidate with `update_memory` (or confirm with the user which should win) instead of leaving duplicates.',
].join('\n\n');

const RECALL_DESCRIPTION = [
    'Search the user\'s global memory store by natural-language query, example media files, or both, returning up to 10 ranked hits as titles and IDs only (never full bodies).',
    'Call proactively at the start of a task, before debugging, configuring tools or environments, making convention decisions, or asking the user for information they may have shared before. Checking is cheap, and returning no relevant hits is normal.',
    'Pass `attachments` (image, audio, or video via local `path`) with or without `query` to match a file against stored text and media. Text files are not accepted as query attachments.',
    'Results include a track-record line when prior outcome stats exist. Call `get_memory` with a hit\'s `id` only for titles that look relevant to the current task.',
].join('\n\n');

const GET_MEMORY_DESCRIPTION = [
    'Load the full content and metadata of one memory by `id`. This is the only tool that returns a memory\'s body.',
    'Call after `recall` returns a relevant title, or when you already have an `id` from `save_memory` or a similar-memory notice. Open only memories you intend to use; each call records a recall in the outcome ledger.',
    'Returns title, `id`, relative age, optional track record, attachment metadata (IDs, kinds, captions), and full content. Follow up with `read_attachment` to inspect attachments, `report_outcome` after acting on the memory, or `update_memory` if it is outdated.',
].join('\n\n');

const UPDATE_MEMORY_DESCRIPTION = [
    'Revise an existing memory in place by `id`. Call proactively whenever a stored memory is outdated, inaccurate, or duplicated, or to consolidate candidates flagged by `save_memory`.',
    'Choose either `edits` (preferred for partial changes to large memories) or `content` (full replacement for small notes or rewrites); they are mutually exclusive. Omitted fields stay unchanged: omit `content`/`edits` to keep existing text, omit `title` to keep the title, and omit `attachments` to keep existing files. Passing `attachments` replaces all existing attachments; pass `attachments: []` to clear them.',
    'To create a new memory, use `save_memory`. To remove a memory permanently, use `delete_memory`.',
].join('\n\n');

const REPORT_OUTCOME_DESCRIPTION = [
    'Record whether acting on a recalled memory succeeded, failed, or proved stale so future recalls reflect its track record.',
    'Call proactively once per memory you actually acted on via `get_memory`, as soon as the outcome is clear. Skip memories you only saw in `recall` titles without using. If the memory failed or was stale and you know the fix, also revise it with `update_memory`.',
    'Stored in the local per-client outcome ledger (does not edit the memory text) and shown as a track-record line on future `recall` and `get_memory` results.',
].join('\n\n');

const READ_ATTACHMENT_DESCRIPTION = [
    'Read an attachment stored on a memory: text/JSON/JSONL as UTF-8, PNG/JPEG/WebP/GIF images up to 5 MB as a viewable image block, and other binary media as base64.',
    'Call after `get_memory` lists attachments on a memory, especially chat digests with a `file` attachment captioned "Full transcript (source file)". Prefer this over opening a transcript\'s original filesystem path, which may have moved or been deleted since ingestion.',
].join('\n\n');

const DELETE_MEMORY_DESCRIPTION = [
    'Permanently delete a memory and its stored attachments by `id`, and clear its outcome stats.',
    'Use when a memory is obsolete, wrong beyond repair, duplicated after consolidation, or the user asks to forget it. Prefer `update_memory` whenever facts can be corrected in place. Deletion is irreversible via MCP; confirm with the user when deletion intent is unclear.',
].join('\n\n');

// JSON-schema fragment for the optional attachments array shared by
// save_memory / update_memory. Each item is EITHER a local file `path`
// (preferred for agents — the server reads + base64-encodes it, so no
// megabytes of base64 land in tool-call args) OR inline base64 `data`.
const ATTACHMENT_ITEM_SCHEMA = {
    type: "object",
    properties: {
        path: {
            type: "string",
            description: "Local file path (absolute, ~/, cwd-relative, or file:// URL) to an image (.png .jpg .webp .gif), audio (.wav .mp3 .m4a .flac .aac .aiff), video (.mp4 .mov .m4v .webm), or text (.txt .json .jsonl .ndjson) file. Preferred over 'data'; mutually exclusive with 'data'.",
        },
        mimeType: {
            type: "string",
            description: "MIME type, e.g. 'image/png', 'audio/mpeg', 'video/mp4', 'text/plain'. Required with 'data'; optional with 'path'.",
        },
        data: {
            type: "string",
            description: "Base64-encoded file bytes. Mutually exclusive with 'path'.",
        },
        caption: {
            type: "string",
            description: "Optional short description or transcript summary for this attachment; adds keyword matching (especially helpful for audio).",
        },
    },
    anyOf: [
        { required: ["path"] },
        { required: ["data", "mimeType"] },
    ],
} as const;

const SAVE_ATTACHMENTS_SCHEMA = {
    type: "array",
    description:
        "Optional files stored with the memory. Pass a local file 'path' (preferred; avoids large base64 arguments and infers 'mimeType' from the extension) or inline base64 'data' with 'mimeType'. " +
        "Images, audio, and video are searchable; text/JSON/JSONL are stored only; PDFs are rejected. " +
        "Limits per memory: 8 images, 4 audio (max 5 min each), 2 videos (max 10 min each), 4 text files; 100 MiB per file.",
    items: ATTACHMENT_ITEM_SCHEMA,
} as const;

const UPDATE_ATTACHMENTS_SCHEMA = {
    type: "array",
    description:
        "Optional replacement files for the memory. Omit to keep existing attachments; pass [] to clear them. " +
        "Pass a local file 'path' (preferred; avoids large base64 arguments and infers 'mimeType' from the extension) or inline base64 'data' with 'mimeType'. " +
        "Images, audio, and video are searchable; text/JSON/JSONL are stored only; PDFs are rejected. " +
        "Limits per memory: 8 images, 4 audio (max 5 min each), 2 videos (max 10 min each), 4 text files; 100 MiB per file.",
    items: ATTACHMENT_ITEM_SCHEMA,
} as const;

// Example media for recall: the same path-or-data items, without captions.
const RECALL_ATTACHMENTS_SCHEMA = {
    type: "array",
    description:
        "Optional example image, audio, or video files to search by, matched against stored text and media. " +
        "Pass a local file 'path' (preferred) or inline base64 'data' with 'mimeType'. Text files are not supported.",
    items: {
        type: "object",
        properties: {
            path: {
                type: "string",
                description: "Local file path (absolute, ~/, cwd-relative, or file:// URL) to an image, audio, or video file. Mutually exclusive with 'data'.",
            },
            mimeType: {
                type: "string",
                description: "MIME type, e.g. 'image/png', 'audio/mpeg', 'video/mp4'. Required with 'data'; optional with 'path'.",
            },
            data: {
                type: "string",
                description: "Base64-encoded file bytes. Mutually exclusive with 'path'.",
            },
        },
        anyOf: [
            { required: ["path"] },
            { required: ["data", "mimeType"] },
        ],
    },
} as const;

class GemdexMemoryServer {
    private server: Server;
    private handlers?: MemoryToolHandlers;
    private configSignature?: string;

    constructor(config: GemdexConfig) {
        this.server = new Server(
            { name: config.name, version: config.version },
            { capabilities: { tools: {} }, instructions: SERVER_INSTRUCTIONS },
        );

        this.setupTools();
    }

    private setupTools() {
        this.server.setRequestHandler(ListToolsRequestSchema, async () => ({
            tools: [
                {
                    name: MCP_TOOL_NAMES[0],
                    description: SAVE_MEMORY_DESCRIPTION,
                    inputSchema: {
                        type: "object",
                        properties: {
                            content: {
                                type: "string",
                                description: "Memory text, from a one-line fact to a full runbook. Optional only when 'attachments' is provided.",
                            },
                            title: {
                                type: "string",
                                description: "Short human-readable title, e.g. 'macOS notarization flags'. Auto-derived from 'content' if omitted.",
                            },
                            attachments: SAVE_ATTACHMENTS_SCHEMA,
                        },
                        required: [],
                    },
                },
                {
                    name: MCP_TOOL_NAMES[1],
                    description: RECALL_DESCRIPTION,
                    inputSchema: {
                        type: "object",
                        properties: {
                            query: {
                                type: "string",
                                description: "Natural-language search query, e.g. 'deploy script staging host'. Optional when 'attachments' is provided.",
                            },
                            attachments: RECALL_ATTACHMENTS_SCHEMA,
                        },
                        required: [],
                    },
                },
                {
                    name: MCP_TOOL_NAMES[2],
                    description: GET_MEMORY_DESCRIPTION,
                    inputSchema: {
                        type: "object",
                        properties: {
                            id: {
                                type: "string",
                                description: "Memory ID from 'recall' or 'save_memory', e.g. 'mem-abc123'.",
                            },
                        },
                        required: ["id"],
                    },
                },
                {
                    name: MCP_TOOL_NAMES[3],
                    description: UPDATE_MEMORY_DESCRIPTION,
                    inputSchema: {
                        type: "object",
                        properties: {
                            id: {
                                type: "string",
                                description: "Memory ID to revise (from 'save_memory', 'recall', or 'get_memory').",
                            },
                            content: {
                                type: "string",
                                description: "Full replacement text. Omit to keep existing text. Mutually exclusive with 'edits'.",
                            },
                            edits: {
                                type: "array",
                                description: "Ordered literal find-and-replace edits applied to current content. Preferred for partial updates to large memories. Mutually exclusive with 'content'.",
                                items: {
                                    type: "object",
                                    properties: {
                                        oldText: {
                                            type: "string",
                                            description: "Exact literal substring to find (not regex). Must be unique unless 'replaceAll' is true.",
                                        },
                                        newText: {
                                            type: "string",
                                            description: "Replacement text. Must differ from 'oldText'.",
                                        },
                                        replaceAll: {
                                            type: "boolean",
                                            description: "Replace every occurrence of 'oldText'. Default: false (requires a unique match).",
                                        },
                                    },
                                    required: ["oldText", "newText"],
                                },
                            },
                            title: {
                                type: "string",
                                description: "New title. Omit to keep the existing title.",
                            },
                            attachments: UPDATE_ATTACHMENTS_SCHEMA,
                        },
                        required: ["id"],
                    },
                },
                {
                    name: MCP_TOOL_NAMES[4],
                    description: REPORT_OUTCOME_DESCRIPTION,
                    inputSchema: {
                        type: "object",
                        properties: {
                            id: {
                                type: "string",
                                description: "Memory ID you acted on (from 'get_memory' or 'save_memory').",
                            },
                            outcome: {
                                type: "string",
                                enum: ["worked", "failed", "stale"],
                                description: "'worked': accurate and helped; 'failed': wrong or caused an error; 'stale': outdated (e.g. rotated credentials or moved paths).",
                            },
                            note: {
                                type: "string",
                                description: "Optional one-line explanation, e.g. 'notarytool no longer accepts --timeout'. Capped at 500 characters.",
                            },
                        },
                        required: ["id", "outcome"],
                    },
                },
                {
                    name: MCP_TOOL_NAMES[5],
                    description: READ_ATTACHMENT_DESCRIPTION,
                    inputSchema: {
                        type: "object",
                        properties: {
                            memory_id: {
                                type: "string",
                                description: "Parent memory ID (from 'get_memory', 'recall', or 'save_memory').",
                            },
                            attachment_id: {
                                type: "string",
                                description: "Attachment ID from 'get_memory'. Omit when the memory has one attachment or one 'file'/transcript attachment.",
                            },
                            max_chars: {
                                type: "number",
                                description: "Max UTF-8 or base64 characters to return. Default: 1500000; truncates with a notice showing how many characters remain.",
                            },
                        },
                        required: ["memory_id"],
                    },
                },
                {
                    name: MCP_TOOL_NAMES[6],
                    description: DELETE_MEMORY_DESCRIPTION,
                    inputSchema: {
                        type: "object",
                        properties: {
                            id: {
                                type: "string",
                                description: "Memory ID to permanently delete (from 'save_memory', 'recall', or 'get_memory').",
                            },
                        },
                        required: ["id"],
                    },
                },
            ],
        }));

        this.server.setRequestHandler(CallToolRequestSchema, async (request) => {
            const { name, arguments: args } = request.params;
            if (!MCP_TOOL_NAMES.some((tool) => tool === name)) throw new Error(`Unknown tool: ${name}`);
            // Setup is repairable while the MCP client stays connected: an
            // install run in a terminal takes effect on the next tool call.
            try {
                const configStore = new ClientConfigStore();
                const config = createConfig((key) => configStore.getEnv(key));
                const signature = JSON.stringify(config);
                if (!this.handlers || signature !== this.configSignature) {
                    const store: MemoryBackend = createMemoryBackend(config);
                    this.handlers = new MemoryToolHandlers(store, new MemoryStatsStore());
                    this.configSignature = signature;
                }
            } catch {
                return { content: [{ type: 'text', text: SETUP_GUIDANCE }], isError: true };
            }
            switch (name) {
                case MCP_TOOL_NAMES[0]:
                    return await this.handlers.handleSaveMemory(args);
                case MCP_TOOL_NAMES[1]:
                    return await this.handlers.handleRecall(args);
                case MCP_TOOL_NAMES[2]:
                    return await this.handlers.handleGetMemory(args);
                case MCP_TOOL_NAMES[3]:
                    return await this.handlers.handleUpdateMemory(args);
                case MCP_TOOL_NAMES[4]:
                    return await this.handlers.handleReportOutcome(args);
                case MCP_TOOL_NAMES[5]:
                    return await this.handlers.handleReadAttachment(args);
                case MCP_TOOL_NAMES[6]:
                    return await this.handlers.handleDeleteMemory(args);
                default:
                    throw new Error(`Unknown tool: ${name}`);
            }
        });
    }

    async start() {
        console.log('Starting Gemdex Memory MCP server...');
        const transport = new StdioServerTransport();
        await this.server.connect(transport);
        console.log("MCP server started and listening on stdio.");
    }
}

async function main() {
    const args = process.argv.slice(2);

    if (args.includes('--help') || args.includes('-h')) {
        showHelpMessage();
        process.exit(0);
    }

    // `gemdex serve` (or `gemdex-mcp serve`) starts the localhost HTTP sidecar
    // that backs the desktop manager app, instead of the stdio MCP server.
    if (args[0] === 'serve') {
        await runServe(args.slice(1));
        return;
    }

    const cliExitCode = await runCli(args);
    if (cliExitCode !== null) {
        process.exitCode = cliExitCode;
        return;
    }

    const config: GemdexConfig = createConfig();
    logConfigurationSummary(config);

    const server = new GemdexMemoryServer(config);
    await server.start();
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    // Once: a second signal ends the process even if a write is stuck.
    process.once(signal, () => {
        console.error(`Received ${signal}, shutting down gracefully...`);
        void drainMemoryWrites().finally(() => process.exit(0));
    });
}

main().catch((error) => {
    console.error("Fatal error:", error);
    process.exit(1);
});
