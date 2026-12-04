export const SETUP_GUIDANCE = [
    'Gemdex cannot run yet: its on-device text-only embedding model is not installed. No memory was read or changed.',
    'Requirements: Apple Silicon Mac, macOS 14+, and native arm64 Node (not Rosetta). No API key is needed.',
    'This one-time setup requires the user\'s approval before downloading or migrating anything. Ask the user to approve, then run on their own machine (not in a remote sandbox):\n\n  npx gemdex-mcp install',
    'This downloads the managed Python/MLX runtime and pinned EmbeddingGemma 2 text model. Run `npx gemdex-mcp status` afterward. If it reports memories awaiting index migration, `npx gemdex-mcp migrate` removes obsolete media vectors and indexes missing text or titles, preserving attachment files.',
    'Once installed, retry this tool; if the client still shows this error, reconnect the Gemdex MCP server.',
].join('\n\n');
