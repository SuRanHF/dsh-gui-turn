#!/usr/bin/env node
/**
 * Minimal client: discover the desktop app origin, run one turn, print the answer.
 *
 *   node examples/node-turn.mjs "你的问题"
 */
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

const endpointFile = join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'gui-turn.endpoint.json')

async function resolveOrigin() {
  if (process.env.DSH_GUI_ORIGIN) return process.env.DSH_GUI_ORIGIN.replace(/\/+$/, '')
  const { origin } = JSON.parse(await readFile(endpointFile, 'utf8'))
  return String(origin).replace(/\/+$/, '')
}

const prompt = process.argv.slice(2).join(' ').trim() || 'ping'
const origin = await resolveOrigin()

const response = await fetch(origin + '/gui-turn/turn', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    prompt,
    // systemPrompt: '你是一个简洁的助手。',
    // mcpServers: [{ serverName: 'memory', transport: 'stdio', command: 'node', args: ['C:/tools/memory-mcp.js'] }],
    // allowedTools: ['mcp__memory__*'],
    timeoutMs: 120000,
  }),
})

const payload = await response.json()
if (!payload.ok) {
  console.error('turn failed:', payload.error)
  process.exit(1)
}

const { sessionId, created, finalText, reason, truncated } = payload.value
console.log('session:', sessionId, created ? '(new)' : '')
console.log('reason :', reason, truncated ? '(truncated)' : '')
console.log('---')
console.log(finalText || '(no assistant text in this window)')
