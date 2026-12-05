export const SETUP_GUIDANCE = [
    'Gemdex cannot run yet: its on-device embedding model is not installed. No memory was read or changed.',
    'Requirements: Apple Silicon Mac, macOS 14+, and native arm64 Node (not Rosetta). No API key is needed.',
    'This one-time setup requires the user\'s approval before downloading or migrating anything. Ask the user to approve, then run on their own machine (not in a remote sandbox):\n\n  npx gemdex-mcp install',
    'A fresh full model and MLX runtime download is about 1.45 GB. Installing does not change the library. Run `npx gemdex-mcp status` afterward. If it reports pending memories, `npx gemdex-mcp migrate` restores missing media search entries from saved attachments and migrates older BGE-M3 or Gemini indexes. No re-import is needed.',
    'Once installed, retry this tool; if the client still shows this error, reconnect the Gemdex MCP server.',
].join('\n\n');
