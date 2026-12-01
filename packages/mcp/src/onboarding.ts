export const SETUP_GUIDANCE = [
    'Gemdex cannot run yet: its on-device embedding model is not installed. No memory was read or changed.',
    'Requirements: Apple Silicon Mac, macOS 14+, and native arm64 Node (not Rosetta). No API key is needed.',
    'This one-time setup requires the user\'s approval before downloading or migrating anything. Ask the user to approve, then run on their own machine (not in a remote sandbox):\n\n  npx gemdex-mcp install',
    'This downloads the managed Python/MLX runtime and pinned EmbeddingGemma 2 model (~1.45 GB). Users upgrading from an earlier Gemdex release (BGE-M3 or Gemini) can then run `npx gemdex-mcp migrate` to re-embed existing memories. Run `npx gemdex-mcp status` to inspect the setup.',
    'Once installed, retry this tool; if the client still shows this error, reconnect the Gemdex MCP server.',
].join('\n\n');
