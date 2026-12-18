export const SETUP_GUIDANCE = [
    'Gemdex cannot run yet: its on-device Apple Neural Engine (Core AI) embedding model is not installed. No memory was read or changed.',
    'Requirements: Apple Silicon Mac, macOS 27+, uv, and native arm64 Node (not Rosetta). No API key is needed.',
    'This one-time setup requires the user\'s approval before downloading or migrating anything. Ask the user to approve, then run on their own machine (not in a remote sandbox):\n\n  npx gemdex-mcp install',
    'A fresh LiteRT-LM Core AI runtime and EmbeddingGemma 2 download is about 500 MB. Installing does not change the library. Run `npx gemdex-mcp status` afterward. If it reports pending memories, `npx gemdex-mcp migrate` re-embeds older MLX, BGE-M3, or Gemini indexes on the Neural Engine.',
    'Once installed, retry this tool; if the client still shows this error, reconnect the Gemdex MCP server.',
].join('\n\n');
