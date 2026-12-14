#!/usr/bin/env bun
/**
 * Thin stdio MCP proxy forwarding tools/list and tools/call to the bridge daemon's loopback HTTP API.
 * Keeps a single Discord Gateway connection inside bridge/server.ts while speaking standard stdio MCP
 * to the ACP agent subprocess.
 */
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'

const PORT = process.env.BOT_BRIDGE_PORT
const TOKEN = process.env.BOT_BRIDGE_MCP_TOKEN
if (!PORT || !TOKEN) {
  process.stderr.write('mcp-stdio: BOT_BRIDGE_PORT and BOT_BRIDGE_MCP_TOKEN are required\n')
  process.exit(1)
}

async function post(path: string, body: unknown): Promise<any> {
  const res = await fetch(`http://127.0.0.1:${PORT}${path}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(115000),
  })
  if (!res.ok) {
    throw new Error(`bridge HTTP ${res.status}: ${await res.text()}`)
  }
  return res.json()
}

const mcp = new Server(
  { name: 'discord', version: '2.0.0' },
  {
    capabilities: { tools: {} },
    instructions:
      'Discord channel tools and repo search tools. Anything you want users on Discord to see must go through `reply` (passing `chat_id`). Use `glob_files` and `grep_files` to find and search files in this repository.',
  },
)

mcp.setRequestHandler(ListToolsRequestSchema, async () => post('/mcp/list', {}))
mcp.setRequestHandler(CallToolRequestSchema, async req =>
  post('/mcp/call', { name: req.params.name, arguments: req.params.arguments ?? {} }),
)

await mcp.connect(new StdioServerTransport())
