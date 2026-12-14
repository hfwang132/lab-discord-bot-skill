#!/usr/bin/env bun
/**
 * Discord <-> isolated Antigravity ACP bridge daemon (one process per project repository).
 *
 * Responsibilities:
 *   1. Generates isolated CLI config under ~/.agy-bots/<project>/ (agent.md, hooks.json,
 *      mcp_config.json, antigravity-cli/settings.json) so host global rules/skills/MCP never leak.
 *   2. Serves a loopback HTTP API on 127.0.0.1: /mcp/* (for mcp-stdio.ts proxy) and /ctl/*
 *      (for ctl.ps1 and hourly.py), each protected by its own random Bearer token.
 *   3. Connects to Discord Gateway using state/.env and state/access.json.
 *   4. Spawns `agy acp --agent discord-bot --gemini-dir <rel> --include-default-customizations=false`
 *      and drives stateful multi-turn sessions over JSON-RPC stdio, enforcing deterministic
 *      allow/deny permission gating on `session/request_permission`.
 */

import {
  ChannelType,
  Client,
  GatewayIntentBits,
  MessageType,
  Partials,
  type Attachment,
  type Emoji,
  type Message,
} from 'discord.js'
import { spawn, type ChildProcessWithoutNullStreams } from 'child_process'
import { createHash, randomBytes } from 'crypto'
import { promises as dns } from 'dns'
import {
  appendFileSync,
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'fs'
import { isIP } from 'net'
import { homedir } from 'os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'path'

// ---------------------------------------------------------------------------
// Project & path discovery
// ---------------------------------------------------------------------------

function findRoot(): string {
  if (process.env.OPS_TEST_ROOT) return realpathSync.native(process.env.OPS_TEST_ROOT)
  for (const start of [import.meta.dir, process.cwd()]) {
    for (let d = resolve(start); ; d = dirname(d)) {
      if (existsSync(join(d, '.bot', 'discord', 'project.json'))) return realpathSync.native(d)
      if (dirname(d) === d) break
    }
  }
  throw new Error(`no .bot/discord/project.json above ${import.meta.dir}`)
}

const ARGS = new Set(process.argv.slice(2))
const FRESH = ARGS.has('--fresh')
const NO_DISCORD = ARGS.has('--no-discord') || process.env.BOT_NO_DISCORD === '1'

const ROOT = findRoot()
const LEAF = basename(ROOT)
const BOT_DIR = resolve(import.meta.dir, '..')
const GEMINI_REL = process.env.BOT_GEMINI_REL || `.agy-bots/${LEAF}`
const BOT_HOME = resolve(homedir(), GEMINI_REL)
const CONFIG_DIR = join(BOT_HOME, 'config')
const CLI_DIR = join(BOT_HOME, 'antigravity-cli')
const STATE_DIR = process.env.BOT_STATE_DIR ? resolve(process.env.BOT_STATE_DIR) : join(BOT_HOME, 'state')
const INBOX_REPO = join(ROOT, 'discord-work', 'inbox')

const ACCESS_FILE = join(STATE_DIR, 'access.json')
const APPROVED_DIR = join(STATE_DIR, 'approved')
const ENV_FILE = join(STATE_DIR, '.env')
const NAMES_FILE = join(STATE_DIR, 'names.txt')
const SESSION_FILE = join(STATE_DIR, 'session-id.txt')
const CONTROL_FILE = join(STATE_DIR, 'control.json')
const LOG_FILE = join(STATE_DIR, 'bot.log')

mkdirSync(STATE_DIR, { recursive: true })
mkdirSync(INBOX_REPO, { recursive: true })

type LabConfig = {
  enabled?: boolean
  ssh_host?: string
  work_dir?: string
  temp_dir?: string
  python?: string
}

type ProjectConfig = {
  rules?: string[]
  lab?: LabConfig
  web_search?: boolean
  web_fetch?: boolean
  model?: string
  effort?: string
  branch?: string
  frozen?: string[]
  register_new?: Array<{ glob: string; registry?: string; reason?: string }>
  hourly?: string
}

function loadProject(): ProjectConfig {
  try {
    return JSON.parse(readFileSync(join(ROOT, '.bot', 'discord', 'project.json'), 'utf8')) as ProjectConfig
  } catch {
    return {}
  }
}

const PROJECT = loadProject()
const LAB_ENABLED = Boolean(PROJECT.lab?.enabled)
const MODEL = (PROJECT.model ?? '').trim()
const EFFORT = (PROJECT.effort ?? '').trim()

// ---------------------------------------------------------------------------
// Logging
// ---------------------------------------------------------------------------

try {
  if (existsSync(LOG_FILE) && statSync(LOG_FILE).size > 5 * 1024 * 1024) {
    renameSync(LOG_FILE, `${LOG_FILE}.1`)
  }
} catch {}

function log(msg: string): void {
  const ts = new Date().toISOString().replace('T', ' ').slice(0, 19)
  const line = `${ts} ${msg}\n`
  try {
    appendFileSync(LOG_FILE, line, 'utf8')
  } catch {}
  if (process.stderr.isTTY || process.env.BOT_LOG_STDERR === '1') {
    process.stderr.write(line)
  }
}

process.on('unhandledRejection', err => log(`[unhandledRejection] ${String(err)}`))
process.on('uncaughtException', err => log(`[uncaughtException] ${String(err)}`))

// ---------------------------------------------------------------------------
// Single-instance check
// ---------------------------------------------------------------------------

async function ensureSingleInstance(): Promise<void> {
  if (!existsSync(CONTROL_FILE)) return
  try {
    const old = JSON.parse(readFileSync(CONTROL_FILE, 'utf8')) as { port?: number; token?: string; pid?: number }
    if (old.port && old.token) {
      const res = await fetch(`http://127.0.0.1:${old.port}/ctl/health`, {
        headers: { Authorization: `Bearer ${old.token}` },
        signal: AbortSignal.timeout(1500),
      })
      if (res.ok) {
        log(`another bridge instance is already running (pid ${old.pid}, port ${old.port}); exiting`)
        process.exit(0)
      }
    }
  } catch {}
}

// ---------------------------------------------------------------------------
// Load Discord token from STATE_DIR/.env
// ---------------------------------------------------------------------------

function loadBotToken(): string | undefined {
  if (process.env.DISCORD_BOT_TOKEN) return process.env.DISCORD_BOT_TOKEN
  try {
    try {
      chmodSync(ENV_FILE, 0o600)
    } catch {}
    const raw = readFileSync(ENV_FILE, 'utf8').replace(/^\uFEFF/, '')
    for (const line of raw.split(/\r?\n/)) {
      const m = line.match(/^DISCORD_BOT_TOKEN=(.+)$/)
      if (m) return m[1]!.trim()
    }
  } catch {}
  return undefined
}

const DISCORD_TOKEN = NO_DISCORD ? undefined : loadBotToken()
if (!NO_DISCORD && !DISCORD_TOKEN) {
  log(`DISCORD_BOT_TOKEN missing in ${ENV_FILE}`)
  process.stderr.write(`DISCORD_BOT_TOKEN required in ${ENV_FILE}\n`)
  process.exit(1)
}

// ---------------------------------------------------------------------------
// Helpers: repo boundary, blocked terms, rules compilation, inbox junction
// ---------------------------------------------------------------------------

function resolveInsideRepo(p: string, opts: { mustExist?: boolean; allowBotRead?: boolean } = {}): string {
  if (typeof p !== 'string' || p.trim() === '') throw new Error('path must be a non-empty string')
  const abs = resolve(ROOT, p)
  const real = opts.mustExist
    ? realpathSync.native(abs)
    : existsSync(abs)
      ? realpathSync.native(abs)
      : join(realpathSync.native(dirname(abs)), basename(abs))
  const rel = relative(ROOT, real)
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`${p} is outside the project folder`)
  }
  const top = rel.split(sep)[0]!.toLowerCase()
  if (top === '.git' || (top === '.bot' && !opts.allowBotRead)) {
    throw new Error(`${p} is inside ${top}/, which is not allowed`)
  }
  return real
}

function loadBlockedTerms(): string[] {
  try {
    return readFileSync(NAMES_FILE, 'utf8')
      .split(/\r?\n/)
      .map(s => s.trim())
      .filter(Boolean)
  } catch {
    return []
  }
}

function assertNoBlockedTerms(text: string): void {
  const low = text.toLowerCase()
  const hits = loadBlockedTerms().filter(n => low.includes(n.toLowerCase()))
  if (hits.length > 0) {
    throw new Error(`内容包含受限词条（${hits.join(', ')}）。仓库文件和 Discord 回复不写人名或受限词，请改用中性称呼。`)
  }
}

function ruleFiles(): string[] {
  return PROJECT.rules && PROJECT.rules.length > 0 ? PROJECT.rules : ['AGENTS.md']
}

function buildCompiledRules(): { text: string; hash: string } {
  const head = [
    '# 会话说明（启动时由桥接进程拼接进自定义 agent 系统提示）',
    '',
    '下面是你必须遵守的说明。`.bot/` 下的共用说明你无权修改，其余项目文档按约定维护。',
    '若运行期间说明文件有改动，系统会在下轮提示你用 `read_file` 重读最新版。',
  ].join('\n')
  const parts = [head]
  for (const rel of ruleFiles()) {
    const full = join(ROOT, rel)
    if (existsSync(full)) {
      parts.push(`\n\n===== ${rel} =====\n\n${readFileSync(full, 'utf8')}`)
    }
  }
  const text = parts.join('')
  const hash = createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 16)
  return { text, hash }
}

function ensureInboxJunction(): void {
  const link = join(STATE_DIR, 'inbox')
  try {
    const st = lstatSync(link)
    if (st.isSymbolicLink()) {
      const target = realpathSync.native(link)
      if (target.toLowerCase() === realpathSync.native(INBOX_REPO).toLowerCase()) return
      rmSync(link, { force: true })
    } else if (st.isDirectory()) {
      for (const f of readdirSync(link)) {
        renameSync(join(link, f), join(INBOX_REPO, f))
      }
      rmSync(link, { recursive: true, force: true })
    }
  } catch {}
  if (process.platform === 'win32') {
    const r = Bun.spawnSync(['cmd', '/c', 'mklink', '/J', link, INBOX_REPO], { stdout: 'ignore', stderr: 'ignore' })
    if (r.exitCode !== 0) log(`warn: failed to create inbox junction ${link} -> ${INBOX_REPO}`)
  } else {
    try {
      symlinkSync(INBOX_REPO, link, 'dir')
    } catch (e) {
      log(`warn: failed to create inbox symlink ${link} -> ${INBOX_REPO}: ${String(e)}`)
    }
  }
}

function findExe(name: string): string {
  const found = Bun.which(name)
  if (found) return found
  const localAppData = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local')
  const fallbacks: Record<string, string[]> = {
    agy: [join(localAppData, 'agy', 'bin', 'agy.exe')],
    bun: [join(homedir(), '.bun', 'bin', 'bun.exe')],
    python: [
      join(localAppData, 'Programs', 'Python', 'Python312', 'python.exe'),
      join(localAppData, 'Programs', 'Python', 'Python313', 'python.exe'),
    ],
  }
  for (const cand of fallbacks[name] ?? []) {
    if (existsSync(cand)) return cand
  }
  throw new Error(`executable not found on PATH: ${name}`)
}

// ---------------------------------------------------------------------------
// Generate isolated Antigravity config under ~/.agy-bots/<project>/
// ---------------------------------------------------------------------------

function writeAgyConfig(mcpPort: number, mcpToken: string): { rulesHash: string } {
  const agentDir = join(CONFIG_DIR, 'agents', 'discord-bot')
  mkdirSync(agentDir, { recursive: true })
  mkdirSync(CLI_DIR, { recursive: true })

  const { text: rulesBody, hash: rulesHash } = buildCompiledRules()
  const builtinTools = ['read_file', 'write_file', 'edit_file']
  if (PROJECT.web_search) builtinTools.push('search_web')

  const agentMd = [
    '---',
    'name: discord-bot',
    'description: Restricted Discord assistant for this project',
    'tools:',
    ...builtinTools.map(t => `  - ${t}`),
    'mainAgent: true',
    'subagent: false',
    '---',
    '',
    rulesBody,
    '',
  ].join('\n')
  writeFileSync(join(agentDir, 'agent.md'), agentMd, 'utf8')

  const discordTools = [
    'reply',
    'react',
    'edit_message',
    'fetch_messages',
    'download_attachment',
    'list_emojis',
    'create_thread',
    'glob_files',
    'grep_files',
  ]
  if (PROJECT.web_fetch) discordTools.push('fetch_url')

  const mcpServers: Record<string, unknown> = {
    discord: {
      command: findExe('bun'),
      args: [join(import.meta.dir, 'mcp-stdio.ts')],
      cwd: ROOT,
      env: {
        BOT_BRIDGE_PORT: String(mcpPort),
        BOT_BRIDGE_MCP_TOKEN: mcpToken,
      },
      timeoutSeconds: 120,
      tools: Object.fromEntries(discordTools.map(t => [t, { eager: true }])),
    },
  }

  if (LAB_ENABLED) {
    const labDir = join(BOT_DIR, 'lab')
    if (!existsSync(join(labDir, 'node_modules'))) {
      const installArgs = existsSync(join(labDir, 'bun.lock')) ? ['install', '--frozen-lockfile'] : ['install']
      log(`installing lab MCP dependencies with bun ${installArgs.join(' ')}`)
      Bun.spawnSync([findExe('bun'), ...installArgs], { cwd: labDir, windowsHide: true })
    }
    const labEnv: Record<string, string> = {}
    if (process.env.OPS_TEST_ROOT) labEnv.OPS_TEST_ROOT = process.env.OPS_TEST_ROOT
    if (process.env.LAB_MCP_DRY) labEnv.LAB_MCP_DRY = process.env.LAB_MCP_DRY
    if (PROJECT.lab?.ssh_host) labEnv.LAB_HOST = PROJECT.lab.ssh_host
    if (PROJECT.lab?.work_dir) labEnv.LAB_WORK_DIR = PROJECT.lab.work_dir
    if (PROJECT.lab?.temp_dir) labEnv.LAB_TEMP_DIR = PROJECT.lab.temp_dir
    if (PROJECT.lab?.python) labEnv.LAB_PYTHON = PROJECT.lab.python
    mcpServers.lab = {
      command: findExe('bun'),
      args: [join(labDir, 'server.ts')],
      cwd: ROOT,
      env: labEnv,
      timeoutSeconds: 2100,
      tools: {
        lab_shell: { eager: true },
        lab_copy: { eager: true },
      },
    }
  }
  writeFileSync(join(CONFIG_DIR, 'mcp_config.json'), JSON.stringify({ mcpServers }, null, 2) + '\n', 'utf8')

  const py = findExe('python')
  const q = (s: string) => `"${s.replaceAll('"', '\\"')}"`
  const hooksCfg = {
    'lab-discord-bot': {
      PreToolUse: [
        {
          matcher: 'read_file|write_file|edit_file|mcp_discord_reply|mcp_discord_edit_message|call_mcp_tool',
          hooks: [
            {
              type: 'command',
              command: `${q(py)} -I ${q(join(BOT_DIR, 'guard_write.py'))}`,
              timeout: 15,
            },
          ],
        },
      ],
      PostToolUse: [
        {
          matcher: 'write_file|edit_file|mcp_lab_lab_copy|call_mcp_tool',
          hooks: [
            {
              type: 'command',
              command: `${q(py)} -I ${q(join(BOT_DIR, 'autocommit.py'))} record`,
              timeout: 20,
            },
          ],
        },
      ],
      Stop: [
        {
          type: 'command',
          command: `${q(py)} -I ${q(join(BOT_DIR, 'autocommit.py'))} commit`,
          timeout: 150,
        },
      ],
    },
  }
  writeFileSync(join(CONFIG_DIR, 'hooks.json'), JSON.stringify(hooksCfg, null, 2) + '\n', 'utf8')

  const allowRules = ['mcp(discord/*)']
  if (LAB_ENABLED) allowRules.push('mcp(lab/*)')
  const denyRules = ['command(*)', 'execute_url(*)', 'write_file(.bot)', 'write_file(.git)']
  const cliSettings = {
    agentMode: 'accept-edits',
    toolPermission: 'request-review',
    allowNonWorkspaceAccess: false,
    artifactReviewPolicy: 'always-proceed',
    trustedWorkspaces: [ROOT],
    permissions: {
      allow: allowRules,
      deny: denyRules,
    },
  }
  writeFileSync(join(CLI_DIR, 'settings.json'), JSON.stringify(cliSettings, null, 2) + '\n', 'utf8')

  return { rulesHash }
}

// ---------------------------------------------------------------------------
// Discord access control (compatible with pair.py and access.json)
// ---------------------------------------------------------------------------

type PendingEntry = {
  senderId: string
  chatId: string
  createdAt: number
  expiresAt: number
  replies: number
}

type GroupPolicy = {
  requireMention: boolean
  allowFrom: string[]
}

type Access = {
  dmPolicy: 'pairing' | 'allowlist' | 'disabled'
  allowFrom: string[]
  groups: Record<string, GroupPolicy>
  pending: Record<string, PendingEntry>
  mentionPatterns?: string[]
  ackReaction?: string
  replyToMode?: 'off' | 'first' | 'all'
  textChunkLimit?: number
  chunkMode?: 'length' | 'newline'
}

function defaultAccess(): Access {
  return { dmPolicy: 'pairing', allowFrom: [], groups: {}, pending: {} }
}

function loadAccess(): Access {
  try {
    const parsed = JSON.parse(readFileSync(ACCESS_FILE, 'utf8')) as Partial<Access>
    return {
      dmPolicy: parsed.dmPolicy ?? 'pairing',
      allowFrom: parsed.allowFrom ?? [],
      groups: parsed.groups ?? {},
      pending: parsed.pending ?? {},
      mentionPatterns: parsed.mentionPatterns,
      ackReaction: parsed.ackReaction,
      replyToMode: parsed.replyToMode,
      textChunkLimit: parsed.textChunkLimit,
      chunkMode: parsed.chunkMode,
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return defaultAccess()
    try {
      renameSync(ACCESS_FILE, `${ACCESS_FILE}.corrupt-${Date.now()}`)
    } catch {}
    log('access.json was corrupt, moved aside and starting fresh')
    return defaultAccess()
  }
}

function saveAccess(a: Access): void {
  mkdirSync(STATE_DIR, { recursive: true })
  const tmp = `${ACCESS_FILE}.tmp`
  writeFileSync(tmp, JSON.stringify(a, null, 2) + '\n', 'utf8')
  renameSync(tmp, ACCESS_FILE)
}

function pruneExpired(a: Access): boolean {
  const now = Date.now()
  let changed = false
  for (const [code, p] of Object.entries(a.pending)) {
    if (p.expiresAt < now) {
      delete a.pending[code]
      changed = true
    }
  }
  return changed
}

const MAX_CHUNK_LIMIT = 2000
const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024
const MAX_EMOJIS_LISTED = 200
const recentSentIds = new Set<string>()
const dmChannelUsers = new Map<string, string>()

function noteSent(id: string): void {
  recentSentIds.add(id)
  if (recentSentIds.size > 200) {
    const first = recentSentIds.values().next().value
    if (first) recentSentIds.delete(first)
  }
}

function chunkText(text: string, limit: number, mode: 'length' | 'newline'): string[] {
  if (text.length <= limit) return [text]
  const out: string[] = []
  let rest = text
  while (rest.length > limit) {
    let cut = limit
    if (mode === 'newline') {
      const para = rest.lastIndexOf('\n\n', limit)
      const line = rest.lastIndexOf('\n', limit)
      const space = rest.lastIndexOf(' ', limit)
      cut = para > limit / 2 ? para : line > limit / 2 ? line : space > 0 ? space : limit
    }
    out.push(rest.slice(0, cut))
    rest = rest.slice(cut).replace(/^\n+/, '')
  }
  if (rest) out.push(rest)
  return out
}

function safeAttName(att: Attachment): string {
  return (att.name ?? att.id).replace(/[\[\]\r\n;]/g, '_')
}

// ---------------------------------------------------------------------------
// Discord Gateway Client
// ---------------------------------------------------------------------------

const discordClient = new Client({
  intents: [
    GatewayIntentBits.DirectMessages,
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
  partials: [Partials.Channel],
})

let discordReady = false
let discordTag: string | null = null

async function fetchTextChannel(id: string) {
  if (!discordReady) throw new Error('Discord gateway is not connected')
  const ch = await discordClient.channels.fetch(id)
  if (!ch || !ch.isTextBased()) throw new Error(`channel ${id} not found or not text-based`)
  return ch
}

async function fetchAllowedChannel(id: string) {
  const ch = await fetchTextChannel(id)
  const access = loadAccess()
  if (ch.type === ChannelType.DM) {
    const userId = ch.recipientId ?? dmChannelUsers.get(id)
    if (userId && access.allowFrom.includes(userId)) return ch
  } else {
    const key = ch.isThread() ? ch.parentId ?? ch.id : ch.id
    if (key in access.groups) return ch
  }
  throw new Error(`channel ${id} is not allowlisted — add via pair.py`)
}

async function isMentioned(msg: Message, extraPatterns?: string[]): Promise<boolean> {
  if (discordClient.user && msg.mentions.has(discordClient.user)) return true
  const refId = msg.reference?.messageId
  if (refId) {
    if (recentSentIds.has(refId)) return true
    try {
      const ref = await msg.fetchReference()
      if (ref.author.id === discordClient.user?.id) return true
    } catch {}
  }
  for (const pat of extraPatterns ?? []) {
    try {
      if (new RegExp(pat, 'i').test(msg.content)) return true
    } catch {}
  }
  return false
}

type GateResult =
  | { action: 'deliver'; access: Access }
  | { action: 'drop' }
  | { action: 'pair'; code: string; isResend: boolean }

async function gate(msg: Message): Promise<GateResult> {
  const access = loadAccess()
  if (pruneExpired(access)) saveAccess(access)
  if (access.dmPolicy === 'disabled') return { action: 'drop' }

  const senderId = msg.author.id
  if (msg.channel.type === ChannelType.DM) {
    if (access.allowFrom.includes(senderId)) return { action: 'deliver', access }
    if (access.dmPolicy === 'allowlist') return { action: 'drop' }

    for (const [code, p] of Object.entries(access.pending)) {
      if (p.senderId === senderId) {
        if ((p.replies ?? 1) >= 2) return { action: 'drop' }
        p.replies = (p.replies ?? 1) + 1
        saveAccess(access)
        return { action: 'pair', code, isResend: true }
      }
    }
    if (Object.keys(access.pending).length >= 3) return { action: 'drop' }
    const code = randomBytes(3).toString('hex')
    const now = Date.now()
    access.pending[code] = {
      senderId,
      chatId: msg.channelId,
      createdAt: now,
      expiresAt: now + 60 * 60 * 1000,
      replies: 1,
    }
    saveAccess(access)
    return { action: 'pair', code, isResend: false }
  }

  const channelId = msg.channel.isThread() ? msg.channel.parentId ?? msg.channelId : msg.channelId
  const policy = access.groups[channelId]
  if (!policy) return { action: 'drop' }
  const groupAllowFrom = policy.allowFrom ?? []
  const requireMention = policy.requireMention ?? true
  if (groupAllowFrom.length > 0 && !groupAllowFrom.includes(senderId)) return { action: 'drop' }
  if (requireMention && !(await isMentioned(msg, access.mentionPatterns))) return { action: 'drop' }
  return { action: 'deliver', access }
}

function checkApprovals(): void {
  if (!discordReady) return
  let files: string[]
  try {
    files = readdirSync(APPROVED_DIR)
  } catch {
    return
  }
  for (const senderId of files) {
    const file = join(APPROVED_DIR, senderId)
    let dmChannelId = ''
    try {
      dmChannelId = readFileSync(file, 'utf8').trim()
    } catch {
      rmSync(file, { force: true })
      continue
    }
    if (!dmChannelId) {
      rmSync(file, { force: true })
      continue
    }
    void (async () => {
      try {
        const ch = await fetchTextChannel(dmChannelId)
        if ('send' in ch) await ch.send('Paired! You can message the bot now.')
      } catch (e) {
        log(`failed to send pairing confirm: ${String(e)}`)
      } finally {
        rmSync(file, { force: true })
      }
    })()
  }
}

async function downloadAttachmentToRepo(att: Attachment): Promise<{ relPath: string; absPath: string }> {
  if (att.size > MAX_ATTACHMENT_BYTES) {
    throw new Error(`attachment too large: ${(att.size / 1024 / 1024).toFixed(1)}MB, max 25MB`)
  }
  const res = await fetch(att.url)
  if (!res.ok) throw new Error(`attachment download HTTP ${res.status}`)
  const buf = Buffer.from(await res.arrayBuffer())
  const name = att.name ?? att.id
  const rawExt = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1) : 'bin'
  const ext = rawExt.replace(/[^a-zA-Z0-9]/g, '') || 'bin'
  const fileName = `${Date.now()}-${att.id}.${ext}`
  mkdirSync(INBOX_REPO, { recursive: true })
  const absPath = join(INBOX_REPO, fileName)
  writeFileSync(absPath, buf)
  return { relPath: `discord-work/inbox/${fileName}`, absPath }
}

// ---------------------------------------------------------------------------
// Safe repo tools (glob_files, grep_files) & safe web fetch (fetch_url)
// ---------------------------------------------------------------------------

function walkRepoFiles(startDir: string): string[] {
  const out: string[] = []
  const stack = [startDir]
  while (stack.length > 0 && out.length < 10000) {
    const cur = stack.pop()!
    let entries
    try {
      entries = readdirSync(cur, { withFileTypes: true })
    } catch {
      continue
    }
    for (const ent of entries) {
      const full = join(cur, ent.name)
      const rel = relative(ROOT, full).replaceAll('\\', '/')
      const top = rel.split('/')[0]?.toLowerCase()
      if (top === '.git' || top === '.bot' || ent.name === 'node_modules' || ent.name === '__pycache__') continue
      if (ent.isSymbolicLink()) continue
      if (ent.isDirectory()) {
        stack.push(full)
      } else if (ent.isFile()) {
        out.push(rel)
      }
    }
  }
  return out
}

function runGlobFiles(pattern: string, dir?: string, limit = 200): string {
  const base = dir ? resolveInsideRepo(dir, { mustExist: true }) : ROOT
  if (!statSync(base).isDirectory()) throw new Error(`dir is not a directory: ${dir}`)
  const glob = new Bun.Glob(pattern.replaceAll('\\', '/'))
  const all = walkRepoFiles(base)
  const baseRel = relative(ROOT, base).replaceAll('\\', '/')
  const matched: string[] = []
  for (const rel of all) {
    const sub = baseRel ? rel.slice(baseRel.length + 1) : rel
    if (glob.match(sub) || glob.match(rel)) {
      matched.push(rel)
      if (matched.length >= Math.min(limit, 500)) break
    }
  }
  matched.sort()
  if (matched.length === 0) return '(no files matched)'
  return matched.join('\n')
}

function runGrepFiles(opts: {
  query: string
  dir?: string
  glob?: string
  regex?: boolean
  caseInsensitive?: boolean
  limit?: number
}): string {
  if (!opts.query) throw new Error('query must be non-empty')
  const base = opts.dir ? resolveInsideRepo(opts.dir, { mustExist: true }) : ROOT
  const maxMatches = Math.min(opts.limit ?? 100, 300)
  const fileGlob = opts.glob ? new Bun.Glob(opts.glob.replaceAll('\\', '/')) : null
  const re = opts.regex
    ? new RegExp(opts.query, opts.caseInsensitive ? 'i' : '')
    : null
  const needle = opts.caseInsensitive ? opts.query.toLowerCase() : opts.query

  const files = statSync(base).isFile() ? [relative(ROOT, base).replaceAll('\\', '/')] : walkRepoFiles(base)
  const hits: string[] = []
  for (const rel of files) {
    if (fileGlob && !fileGlob.match(rel) && !fileGlob.match(basename(rel))) continue
    const full = join(ROOT, rel)
    try {
      const st = statSync(full)
      if (st.size > 2 * 1024 * 1024) continue
      const buf = readFileSync(full)
      const probeLen = Math.min(buf.length, 4096)
      let isBin = false
      for (let i = 0; i < probeLen; i++) {
        if (buf[i] === 0) {
          isBin = true
          break
        }
      }
      if (isBin) continue
      const lines = buf.toString('utf8').split(/\r?\n/)
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!
        const ok = re
          ? re.test(line)
          : (opts.caseInsensitive ? line.toLowerCase() : line).includes(needle)
        if (ok) {
          hits.push(`${rel}:${i + 1}: ${line.slice(0, 300)}`)
          if (hits.length >= maxMatches) {
            hits.push(`(truncated at ${maxMatches} matches)`)
            return hits.join('\n')
          }
        }
      }
    } catch {}
  }
  return hits.length > 0 ? hits.join('\n') : '(no matches)'
}

function isPrivateIp(ip: string): boolean {
  const v = isIP(ip)
  if (v === 4) {
    const parts = ip.split('.').map(Number)
    const [a, b] = parts
    if (a === 0 || a === 10 || a === 127) return true
    if (a === 169 && b === 254) return true
    if (a === 172 && b! >= 16 && b! <= 31) return true
    if (a === 192 && b === 168) return true
    if (a === 100 && b! >= 64 && b! <= 127) return true // Tailscale / CGNAT
    if (a! >= 224) return true
    return false
  }
  if (v === 6) {
    const low = ip.toLowerCase()
    if (low === '::' || low === '::1') return true
    if (low.startsWith('fc') || low.startsWith('fd') || low.startsWith('fe8') || low.startsWith('fe9') || low.startsWith('fea') || low.startsWith('feb')) return true
    const m = low.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/)
    if (m) return isPrivateIp(m[1]!)
    return false
  }
  return true
}

async function assertPublicUrl(rawUrl: string): Promise<URL> {
  const u = new URL(rawUrl)
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error(`unsupported protocol: ${u.protocol}`)
  }
  const host = u.hostname.replace(/^\[|\]$/g, '')
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.ts.net') || host.endsWith('.local')) {
    throw new Error(`blocked host: ${host}`)
  }
  if (isIP(host)) {
    if (isPrivateIp(host)) throw new Error(`blocked private IP: ${host}`)
    return u
  }
  const addrs = await dns.lookup(host, { all: true })
  if (addrs.length === 0) throw new Error(`could not resolve host: ${host}`)
  for (const a of addrs) {
    if (isPrivateIp(a.address)) throw new Error(`host ${host} resolves to private IP ${a.address}`)
  }
  return u
}

async function safeFetchUrl(rawUrl: string, maxChars = 30000): Promise<string> {
  let current = await assertPublicUrl(rawUrl)
  let res: Response | null = null
  for (let hop = 0; hop < 5; hop++) {
    res = await fetch(current.toString(), {
      redirect: 'manual',
      signal: AbortSignal.timeout(20000),
      headers: { 'User-Agent': 'lab-discord-bot/1.0' },
    })
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location')
      if (!loc) break
      current = await assertPublicUrl(new URL(loc, current).toString())
      continue
    }
    break
  }
  if (!res) throw new Error('fetch failed')
  const ct = res.headers.get('content-type') ?? ''
  if (!res.ok) throw new Error(`HTTP ${res.status} (${ct})`)
  const buf = await res.arrayBuffer()
  if (buf.byteLength > 2 * 1024 * 1024) {
    throw new Error(`response too large (${(buf.byteLength / 1024 / 1024).toFixed(1)}MB, max 2MB)`)
  }
  let text = new TextDecoder('utf-8', { fatal: false }).decode(buf)
  if (ct.includes('html')) {
    text = text
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/g, ' ')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/[ \t]+/g, ' ')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
  }
  const cap = Math.min(maxChars, 60000)
  if (text.length > cap) {
    text = text.slice(0, cap) + `\n\n...(truncated at ${cap} chars)`
  }
  return `URL: ${current.toString()}\nContent-Type: ${ct}\n\n${text}`
}

// ---------------------------------------------------------------------------
// Discord + repo search + optional web fetch MCP tool definitions & dispatcher
// ---------------------------------------------------------------------------

function getDiscordToolDefs(): Array<Record<string, unknown>> {
  const toolDefs: Array<Record<string, unknown>> = [
    {
      name: 'reply',
      description:
        'Reply on Discord. Pass chat_id from the inbound message. Optionally pass reply_to (message_id) for threading, and files (paths inside this repository) to attach images or files.',
      inputSchema: {
        type: 'object',
        properties: {
          chat_id: { type: 'string' },
          text: { type: 'string' },
          reply_to: { type: 'string', description: 'Optional message_id to quote-reply to.' },
          files: {
            type: 'array',
            items: { type: 'string' },
            description: 'Paths inside this repository (relative or absolute) to attach. Max 10 files, 25MB each.',
          },
        },
        required: ['chat_id', 'text'],
      },
    },
    {
      name: 'react',
      description: 'Add an emoji reaction to a Discord message.',
      inputSchema: {
        type: 'object',
        properties: {
          chat_id: { type: 'string' },
          message_id: { type: 'string' },
          emoji: { type: 'string' },
        },
        required: ['chat_id', 'message_id', 'emoji'],
      },
    },
    {
      name: 'edit_message',
      description: 'Edit a message the bot previously sent (for progress updates; send a new reply when finished).',
      inputSchema: {
        type: 'object',
        properties: {
          chat_id: { type: 'string' },
          message_id: { type: 'string' },
          text: { type: 'string' },
        },
        required: ['chat_id', 'message_id', 'text'],
      },
    },
    {
      name: 'fetch_messages',
      description: 'Fetch recent messages from an allowlisted Discord channel (oldest-first with message IDs).',
      inputSchema: {
        type: 'object',
        properties: {
          channel: { type: 'string' },
          limit: { type: 'number', description: 'Max messages (default 20, max 100).' },
        },
        required: ['channel'],
      },
    },
    {
      name: 'download_attachment',
      description: 'Download attachments from a Discord message into discord-work/inbox/ and return their paths for read_file.',
      inputSchema: {
        type: 'object',
        properties: {
          chat_id: { type: 'string' },
          message_id: { type: 'string' },
        },
        required: ['chat_id', 'message_id'],
      },
    },
    {
      name: 'list_emojis',
      description: 'List custom emoji available in a server channel.',
      inputSchema: {
        type: 'object',
        properties: {
          chat_id: { type: 'string' },
          query: { type: 'string' },
        },
        required: ['chat_id'],
      },
    },
    {
      name: 'create_thread',
      description: 'Start a public thread in a server text channel; returns the thread ID to use as chat_id.',
      inputSchema: {
        type: 'object',
        properties: {
          chat_id: { type: 'string' },
          name: { type: 'string' },
          message_id: { type: 'string' },
        },
        required: ['chat_id', 'name'],
      },
    },
    {
      name: 'glob_files',
      description: 'Find files inside this repository matching a glob pattern (e.g. "**/*.py", "docs/*.md"). Skips .git and .bot.',
      inputSchema: {
        type: 'object',
        properties: {
          pattern: { type: 'string' },
          dir: { type: 'string', description: 'Optional subdirectory inside the repository.' },
          limit: { type: 'number', description: 'Max files to return (default 200).' },
        },
        required: ['pattern'],
      },
    },
    {
      name: 'grep_files',
      description: 'Search text files inside this repository for a substring or regex. Skips binary files, .git and .bot.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          dir: { type: 'string', description: 'Optional file or subdirectory inside the repository.' },
          glob: { type: 'string', description: 'Optional filename glob filter (e.g. "*.md", "*.py").' },
          regex: { type: 'boolean', description: 'Treat query as regular expression (default false).' },
          case_insensitive: { type: 'boolean', description: 'Case-insensitive match (default false).' },
          limit: { type: 'number', description: 'Max matches (default 100).' },
        },
        required: ['query'],
      },
    },
  ]

  if (PROJECT.web_fetch) {
    toolDefs.push({
      name: 'fetch_url',
      description: 'Fetch public web page text (HTTP/HTTPS) for reading papers and vendor documentation.',
      inputSchema: {
        type: 'object',
        properties: {
          url: { type: 'string' },
          max_chars: { type: 'number', description: 'Max characters to return (default 30000).' },
        },
        required: ['url'],
      },
    })
  }
  return toolDefs
}

async function handleDiscordToolCall(name: string, args: Record<string, unknown>) {
  try {
    switch (name) {
      case 'reply': {
        const chat_id = String(args.chat_id ?? '')
        const text = String(args.text ?? '')
        const reply_to = args.reply_to ? String(args.reply_to) : undefined
        const rawFiles = (args.files as string[] | undefined) ?? []
        assertNoBlockedTerms(text)

        const ch = await fetchAllowedChannel(chat_id)
        if (!('send' in ch)) throw new Error('channel is not sendable')
        if (!Array.isArray(rawFiles) || rawFiles.length > 10) {
          throw new Error('files must be a list of at most 10 paths')
        }
        const resolvedFiles: string[] = []
        for (const f of rawFiles) {
          const real = resolveInsideRepo(String(f), { mustExist: true, allowBotRead: false })
          const st = statSync(real)
          if (!st.isFile()) throw new Error(`not a file: ${f}`)
          if (st.size > MAX_ATTACHMENT_BYTES) {
            throw new Error(`file too large: ${f} (${(st.size / 1024 / 1024).toFixed(1)}MB, max 25MB)`)
          }
          resolvedFiles.push(real)
        }

        const access = loadAccess()
        const limit = Math.max(1, Math.min(access.textChunkLimit ?? MAX_CHUNK_LIMIT, MAX_CHUNK_LIMIT))
        const mode = access.chunkMode ?? 'newline'
        const replyMode = access.replyToMode ?? 'first'
        const chunks = chunkText(text, limit, mode)
        const sentIds: string[] = []
        for (let i = 0; i < chunks.length; i++) {
          const shouldReplyTo = reply_to != null && replyMode !== 'off' && (replyMode === 'all' || i === 0)
          const sent = await ch.send({
            content: chunks[i],
            ...(i === 0 && resolvedFiles.length > 0 ? { files: resolvedFiles } : {}),
            ...(shouldReplyTo ? { reply: { messageReference: reply_to, failIfNotExists: false } } : {}),
          })
          noteSent(sent.id)
          sentIds.push(sent.id)
        }
        const summary =
          sentIds.length === 1 ? `sent (id: ${sentIds[0]})` : `sent ${sentIds.length} parts (ids: ${sentIds.join(', ')})`
        return { content: [{ type: 'text', text: summary }] }
      }
      case 'react': {
        const ch = await fetchAllowedChannel(String(args.chat_id ?? ''))
        const msg = await ch.messages.fetch(String(args.message_id ?? ''))
        await msg.react(String(args.emoji ?? ''))
        return { content: [{ type: 'text', text: 'reacted' }] }
      }
      case 'edit_message': {
        const text = String(args.text ?? '')
        assertNoBlockedTerms(text)
        const ch = await fetchAllowedChannel(String(args.chat_id ?? ''))
        const msg = await ch.messages.fetch(String(args.message_id ?? ''))
        const edited = await msg.edit(text)
        return { content: [{ type: 'text', text: `edited (id: ${edited.id})` }] }
      }
      case 'fetch_messages': {
        const ch = await fetchAllowedChannel(String(args.channel ?? ''))
        const limit = Math.min(Number(args.limit ?? 20) || 20, 100)
        const msgs = await ch.messages.fetch({ limit })
        const me = discordClient.user?.id
        const arr = [...msgs.values()].reverse()
        const out =
          arr.length === 0
            ? '(no messages)'
            : arr
                .map(m => {
                  const who = m.author.id === me ? 'me' : m.author.username
                  const atts = m.attachments.size > 0 ? ` +${m.attachments.size}att` : ''
                  const text = m.content.replace(/[\r\n]+/g, ' ⏎ ')
                  return `[${m.createdAt.toISOString()}] ${who}: ${text}  (id: ${m.id}${atts})`
                })
                .join('\n')
        return { content: [{ type: 'text', text: out }] }
      }
      case 'download_attachment': {
        const ch = await fetchAllowedChannel(String(args.chat_id ?? ''))
        const msg = await ch.messages.fetch(String(args.message_id ?? ''))
        if (msg.attachments.size === 0) return { content: [{ type: 'text', text: 'message has no attachments' }] }
        const lines: string[] = []
        for (const att of msg.attachments.values()) {
          const { relPath, absPath } = await downloadAttachmentToRepo(att)
          const kb = (att.size / 1024).toFixed(0)
          lines.push(`  ${relPath}  (abs: ${absPath}; ${safeAttName(att)}, ${att.contentType ?? 'unknown'}, ${kb}KB)`)
        }
        return { content: [{ type: 'text', text: `downloaded ${lines.length} attachment(s):\n${lines.join('\n')}` }] }
      }
      case 'list_emojis': {
        const ch = await fetchAllowedChannel(String(args.chat_id ?? ''))
        const channels =
          ch.type === ChannelType.DM
            ? await Promise.all(Object.keys(loadAccess().groups).map(id => discordClient.channels.fetch(id).catch(() => null)))
            : [ch]
        const guilds = new Set(channels.flatMap(c => (c && 'guild' in c ? [c.guild] : [])))
        const emojis: Emoji[] = []
        for (const guild of guilds) {
          try {
            const myRoles = guild.members.me?.roles.cache
            for (const e of (await guild.emojis.fetch()).values()) {
              if (e.available === false) continue
              if (e.roles.cache.size > 0 && !e.roles.cache.some(r => myRoles?.has(r.id) ?? false)) continue
              emojis.push(e)
            }
          } catch {}
        }
        if (discordClient.application) {
          try {
            emojis.push(...(await discordClient.application.emojis.fetch()).values())
          } catch {}
        }
        const query = String(args.query ?? '').replaceAll(':', '').toLowerCase()
        const matches = emojis.filter(e => e.name?.toLowerCase().includes(query))
        const lines = matches.slice(0, MAX_EMOJIS_LISTED).map(e => `<${e.animated ? 'a' : ''}:${e.name}:${e.id}>`)
        if (matches.length === 0) lines.push(query ? `(no custom emoji match "${query}")` : '(no custom emoji found)')
        return { content: [{ type: 'text', text: lines.join('\n') }] }
      }
      case 'create_thread': {
        const ch = await fetchAllowedChannel(String(args.chat_id ?? ''))
        if (ch.isThread()) {
          throw new Error(`chat_id is already a thread — reply in it, or pass parent channel ${ch.parentId}`)
        }
        if (ch.type !== ChannelType.GuildText && ch.type !== ChannelType.GuildAnnouncement) {
          throw new Error('threads require a server text or announcement channel')
        }
        const message_id = args.message_id ? String(args.message_id) : undefined
        try {
          const thread = await ch.threads.create({ name: String(args.name ?? ''), startMessage: message_id })
          return { content: [{ type: 'text', text: `thread created (id: ${thread.id}) — use it as chat_id to reply there.` }] }
        } catch (err) {
          if ((err as { code?: unknown }).code === 160004 && message_id) {
            return { content: [{ type: 'text', text: `message already has a thread (id: ${message_id}) — use it as chat_id.` }] }
          }
          throw err
        }
      }
      case 'glob_files': {
        const text = runGlobFiles(String(args.pattern ?? '**/*'), args.dir ? String(args.dir) : undefined, args.limit ? Number(args.limit) : 200)
        return { content: [{ type: 'text', text }] }
      }
      case 'grep_files': {
        const text = runGrepFiles({
          query: String(args.query ?? ''),
          dir: args.dir ? String(args.dir) : undefined,
          glob: args.glob ? String(args.glob) : undefined,
          regex: Boolean(args.regex),
          caseInsensitive: Boolean(args.case_insensitive),
          limit: args.limit ? Number(args.limit) : 100,
        })
        return { content: [{ type: 'text', text }] }
      }
      case 'fetch_url': {
        if (!PROJECT.web_fetch) throw new Error('web_fetch is disabled for this project')
        const text = await safeFetchUrl(String(args.url ?? ''), args.max_chars ? Number(args.max_chars) : 30000)
        return { content: [{ type: 'text', text }] }
      }
      default:
        return { content: [{ type: 'text', text: `unknown tool: ${name}` }], isError: true }
    }
  } catch (e) {
    return { content: [{ type: 'text', text: `${name} failed: ${(e as Error).message}` }], isError: true }
  }
}

// ---------------------------------------------------------------------------
// ACP Client managing `agy acp`
// ---------------------------------------------------------------------------

type PendingRpc = {
  resolve: (val: any) => void
  reject: (err: Error) => void
}

type TurnItem = {
  source: 'discord' | 'ctl'
  text: string
  chatId?: string
  resolve?: (out: { text: string; stopReason: string }) => void
  reject?: (err: Error) => void
}

class AcpBridge {
  proc: ChildProcessWithoutNullStreams | null = null
  nextId = 1
  pending = new Map<number, PendingRpc>()
  buf = ''
  sessionId: string | null = null
  busy = false
  turns = 0
  restarts = 0
  lastError: string | null = null
  lastTurnAt: string | null = null
  bootRulesHash = ''
  lastSeenRulesHash = ''
  turnText = ''
  queue: TurnItem[] = []
  draining = false
  stopping = false
  mcpPort = 0
  mcpToken = ''
  mcpListCount = 0

  async start(mcpPort: number, mcpToken: string, fresh: boolean): Promise<void> {
    this.mcpPort = mcpPort
    this.mcpToken = mcpToken
    const listBefore = this.mcpListCount
    const { rulesHash } = writeAgyConfig(mcpPort, mcpToken)
    this.bootRulesHash = rulesHash
    this.lastSeenRulesHash = rulesHash

    const agyExe = findExe('agy')
    const env: Record<string, string | undefined> = {
      ...process.env,
      BOT_STATE_DIR: STATE_DIR,
    }
    if (process.env.OPS_TEST_ROOT) env.OPS_TEST_ROOT = process.env.OPS_TEST_ROOT

    log(`spawning agy acp (gemini-dir=${GEMINI_REL}, model=${MODEL || '(default)'}, effort=${EFFORT || '(default)'}, fresh=${fresh})`)
    const proc = spawn(
      agyExe,
      ['acp', '--agent', 'discord-bot', '--gemini-dir', GEMINI_REL, '--include-default-customizations=false'],
      { cwd: ROOT, env: env as NodeJS.ProcessEnv, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] },
    )
    this.proc = proc
    this.buf = ''
    this.pending.clear()

    proc.stdout.setEncoding('utf8')
    proc.stdout.on('data', (chunk: string) => this.onStdout(chunk))
    proc.stderr.setEncoding('utf8')
    proc.stderr.on('data', (chunk: string) => {
      for (const line of chunk.split(/\r?\n/)) {
        if (line.trim()) log(`[agy stderr] ${line.slice(0, 400)}`)
      }
    })
    proc.on('exit', (code, sig) => {
      log(`agy acp exited (code=${code}, sig=${sig})`)
      this.proc = null
      for (const [, p] of this.pending) p.reject(new Error(`agy acp exited (${code ?? sig})`))
      this.pending.clear()
      if (!this.stopping) {
        this.lastError = `agy acp exited unexpectedly (${code ?? sig})`
        void this.scheduleRestart()
      }
    })

    await this.rpc('initialize', { protocolVersion: 1, clientCapabilities: {} })

    let resumed = false
    if (!fresh && existsSync(SESSION_FILE)) {
      const saved = readFileSync(SESSION_FILE, 'utf8').trim()
      if (saved) {
        try {
          const res = await this.rpc('session/resume', { sessionId: saved, cwd: ROOT, mcpServers: [] })
          this.sessionId = res?.sessionId || saved
          resumed = true
          log(`resumed ACP session ${this.sessionId}`)
        } catch (e) {
          log(`session/resume failed for ${saved}, creating new session: ${(e as Error).message}`)
        }
      }
    }
    if (!resumed) {
      const res = await this.rpc('session/new', { cwd: ROOT, mcpServers: [] })
      this.sessionId = res.sessionId
      log(`started new ACP session ${this.sessionId}`)
    }
    writeFileSync(SESSION_FILE, this.sessionId + '\n', 'utf8')

    if (MODEL) {
      await this.rpc('session/set_config_option', { sessionId: this.sessionId, configId: 'model', value: MODEL })
    }
    if (EFFORT) {
      await this.rpc('session/set_config_option', { sessionId: this.sessionId, configId: 'thought_level', value: EFFORT })
    }
    await this.rpc('session/set_config_option', { sessionId: this.sessionId, configId: 'mode', value: 'accept-edits' })

    // Wait for async stdio MCP handshake (mcp-stdio.ts -> /mcp/list) before reporting healthy
    const deadline = Date.now() + 15000
    while (this.mcpListCount === listBefore && Date.now() < deadline && this.proc) {
      await Bun.sleep(150)
    }
    if (this.mcpListCount === listBefore) {
      log('warn: discord MCP did not complete tools/list within 15s')
    } else {
      await Bun.sleep(LAB_ENABLED ? 1000 : 300)
    }

    this.lastError = null
    log(`ACP ready (session=${this.sessionId}, model=${MODEL || 'default'}/${EFFORT || 'default'}, mcpReady=${this.mcpListCount > listBefore})`)
  }

  private async scheduleRestart(): Promise<void> {
    this.restarts += 1
    const delayMs = Math.min(30000, 2000 * Math.pow(2, Math.min(this.restarts - 1, 4)))
    log(`restarting agy acp in ${delayMs}ms (attempt ${this.restarts})`)
    await Bun.sleep(delayMs)
    if (this.stopping || this.proc) return
    try {
      await this.start(this.mcpPort, this.mcpToken, false)
      void this.drainQueue()
    } catch (e) {
      this.lastError = `restart failed: ${(e as Error).message}`
      log(this.lastError)
      if (!this.stopping) void this.scheduleRestart()
    }
  }

  private send(obj: unknown): void {
    if (!this.proc || !this.proc.stdin.writable) throw new Error('agy acp stdin not writable')
    this.proc.stdin.write(JSON.stringify(obj) + '\n')
  }

  rpc(method: string, params: unknown): Promise<any> {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      try {
        this.send({ jsonrpc: '2.0', id, method, params })
      } catch (e) {
        this.pending.delete(id)
        reject(e as Error)
      }
    })
  }

  private onStdout(chunk: string): void {
    this.buf += chunk
    let idx: number
    while ((idx = this.buf.indexOf('\n')) !== -1) {
      const line = this.buf.slice(0, idx).trim()
      this.buf = this.buf.slice(idx + 1)
      if (!line) continue
      let msg: any
      try {
        msg = JSON.parse(line)
      } catch {
        log(`[acp non-json] ${line.slice(0, 200)}`)
        continue
      }
      if (msg.id != null && !msg.method) {
        const p = this.pending.get(msg.id)
        if (p) {
          this.pending.delete(msg.id)
          if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)))
          else p.resolve(msg.result)
        }
        continue
      }
      if (msg.method === 'session/request_permission') {
        this.handlePermissionRequest(msg)
        continue
      }
      if (msg.method === 'session/update') {
        const upd = msg.params?.update
        if (upd?.sessionUpdate === 'agent_message_chunk' && upd.content?.text) {
          this.turnText += upd.content.text
        } else if (upd?.sessionUpdate === 'tool_call') {
          log(`[tool] ${upd.title || upd.kind || 'call'}`)
        }
      }
    }
  }

  private shouldAllowPermission(params: any): { allow: boolean; reason: string } {
    const tc = params?.toolCall ?? {}
    const kind = String(tc.kind ?? '').toLowerCase()
    const title = String(tc.title ?? '')
    const raw = tc.rawInput ?? {}
    const locations: Array<{ path?: string }> = Array.isArray(tc.locations) ? tc.locations : []

    if (title.includes('mcp_discord_') || title.startsWith('discord/') || String(raw.ServerName ?? '') === 'discord') {
      return { allow: true, reason: 'approved discord MCP' }
    }
    if (LAB_ENABLED && (title.includes('mcp_lab_') || title.startsWith('lab/') || String(raw.ServerName ?? '') === 'lab')) {
      return { allow: true, reason: 'approved lab MCP' }
    }
    if (PROJECT.web_search && (title.includes('search_web') || kind === 'search')) {
      return { allow: true, reason: 'approved web search' }
    }
    if (kind === 'read' || kind === 'edit' || kind === 'write') {
      const paths = [
        ...locations.map(l => l.path).filter((x): x is string => Boolean(x)),
        ...(typeof raw.Path === 'string' ? [raw.Path] : []),
      ]
      if (paths.length === 0) return { allow: false, reason: 'no file path to verify' }
      try {
        for (const p of paths) {
          resolveInsideRepo(p, { mustExist: false, allowBotRead: kind === 'read' })
        }
        return { allow: true, reason: `repo-confined ${kind}` }
      } catch (e) {
        return { allow: false, reason: (e as Error).message }
      }
    }
    return { allow: false, reason: `unapproved action (kind=${kind}, title=${title})` }
  }

  private handlePermissionRequest(msg: any): void {
    const opts: Array<{ optionId: string; kind?: string }> = msg.params?.options ?? []
    const decision = this.shouldAllowPermission(msg.params)
    const allowOpt = opts.find(o => o.kind === 'allow_once') ?? opts.find(o => /allow/i.test(o.optionId))
    const denyOpt = opts.find(o => o.kind === 'reject_once') ?? opts.find(o => /reject|deny/i.test(o.optionId))
    const chosen = decision.allow ? allowOpt : denyOpt
    log(`[perm] ${decision.allow ? 'ALLOW' : 'DENY'} (${decision.reason}) -> ${chosen?.optionId ?? 'cancelled'}`)
    const outcome = chosen
      ? { outcome: 'selected', optionId: chosen.optionId }
      : { outcome: 'cancelled' }
    try {
      this.send({ jsonrpc: '2.0', id: msg.id, result: { outcome } })
    } catch (e) {
      log(`[perm] failed to send response: ${(e as Error).message}`)
    }
  }

  enqueue(item: TurnItem): void {
    this.queue.push(item)
    void this.drainQueue()
  }

  private async drainQueue(): Promise<void> {
    if (this.draining || this.stopping) return
    if (!this.proc || !this.sessionId) return
    this.draining = true
    try {
      while (this.queue.length > 0 && !this.stopping && this.proc && this.sessionId) {
        const first = this.queue.shift()!
        let combinedText = first.text
        const batch: TurnItem[] = [first]
        if (first.source === 'discord') {
          while (this.queue.length > 0 && this.queue[0]!.source === 'discord') {
            const next = this.queue.shift()!
            batch.push(next)
            combinedText += '\n\n' + next.text
          }
        }

        try {
          const { hash } = buildCompiledRules()
          if (hash !== this.lastSeenRulesHash) {
            this.lastSeenRulesHash = hash
            const list = ruleFiles().join('、')
            combinedText =
              `[系统说明更新提醒] 项目的说明文件在会话启动后改过。先用 read_file 读一遍 ${list} 的最新内容，以读到的为准，再处理下面消息。\n\n` +
              combinedText
          }
        } catch {}

        let typingTimer: ReturnType<typeof setInterval> | null = null
        if (first.source === 'discord' && first.chatId && discordReady) {
          const chatId = first.chatId
          const pingTyping = async () => {
            try {
              const ch = await fetchTextChannel(chatId)
              if ('sendTyping' in ch) await ch.sendTyping()
            } catch {}
          }
          void pingTyping()
          typingTimer = setInterval(() => void pingTyping(), 8000)
        }

        this.busy = true
        this.turnText = ''
        try {
          log(`[turn start] source=${first.source} batch=${batch.length} chars=${combinedText.length}`)
          const res = await this.rpc('session/prompt', {
            sessionId: this.sessionId,
            prompt: [{ type: 'text', text: combinedText }],
          })
          this.turns += 1
          this.lastTurnAt = new Date().toISOString()
          this.lastError = null
          const out = { text: this.turnText.trim(), stopReason: String(res?.stopReason ?? 'end_turn') }
          log(`[turn done] stopReason=${out.stopReason} replyChars=${out.text.length}`)
          for (const it of batch) it.resolve?.(out)
        } catch (e) {
          const err = e as Error
          this.lastError = err.message
          log(`[turn error] ${err.message}`)
          for (const it of batch) it.reject?.(err)
        } finally {
          this.busy = false
          if (typingTimer) clearInterval(typingTimer)
        }
      }
    } finally {
      this.draining = false
    }
  }

  async resetFresh(): Promise<string> {
    if (this.proc) {
      this.stopping = true
      this.proc.kill()
      await Bun.sleep(500)
      this.stopping = false
    }
    rmSync(SESSION_FILE, { force: true })
    await this.start(this.mcpPort, this.mcpToken, true)
    return this.sessionId || ''
  }

  async stop(): Promise<void> {
    this.stopping = true
    if (this.proc) {
      try {
        this.proc.kill()
      } catch {}
    }
  }
}

// ---------------------------------------------------------------------------
// Inbound Discord message handler
// ---------------------------------------------------------------------------

const acp = new AcpBridge()
const startedAt = Date.now()
const pairRel = relative(ROOT, join(BOT_DIR, 'pair.py')).replaceAll('\\', '/')

discordClient.on('error', err => log(`[discord error] ${String(err)}`))
discordClient.on('shardDisconnect', ev => {
  discordReady = false
  log(`[discord] disconnected (code=${ev.code})`)
})
discordClient.on('shardResume', () => {
  discordReady = true
  log('[discord] resumed')
})
discordClient.once('ready', c => {
  discordReady = true
  discordTag = c.user.tag
  log(`[discord] connected as ${c.user.tag}`)
})

discordClient.on('messageCreate', msg => {
  if (msg.author.bot) return
  if (msg.type === MessageType.ThreadStarterMessage) return
  void (async () => {
    try {
      const res = await gate(msg)
      if (res.action === 'drop') return
      if (res.action === 'pair') {
        const lead = res.isResend ? 'Still pending' : 'Pairing required'
        await msg.reply(`${lead} — run in the project folder:\n\n\`python -I ${pairRel} ${res.code}\``).catch(() => {})
        return
      }
      if (msg.channel.type === ChannelType.DM) {
        dmChannelUsers.set(msg.channelId, msg.author.id)
      }
      if (res.access.ackReaction) {
        void msg.react(res.access.ackReaction).catch(() => {})
      }
      const atts: string[] = []
      for (const att of msg.attachments.values()) {
        const kb = (att.size / 1024).toFixed(0)
        atts.push(`${safeAttName(att)} (${att.contentType ?? 'unknown'}, ${kb}KB)`)
      }
      const metaAttrs = [
        `source="discord"`,
        `chat_id="${msg.channelId}"`,
        `message_id="${msg.id}"`,
        `user="${msg.author.username.replaceAll('"', '')}"`,
        `user_id="${msg.author.id}"`,
        `ts="${msg.createdAt.toISOString()}"`,
      ]
      if (atts.length > 0) {
        metaAttrs.push(`attachment_count="${atts.length}"`)
        metaAttrs.push(`attachments="${atts.join('; ').replaceAll('"', "'")}"`)
      }
      const body = msg.content || (atts.length > 0 ? '(attachment)' : '')
      const wrapped = `<channel ${metaAttrs.join(' ')}>\n${body}\n</channel>`
      log(`[discord in] ch=${msg.channelId} user=${msg.author.username} len=${body.length}`)
      acp.enqueue({ source: 'discord', text: wrapped, chatId: msg.channelId })
    } catch (e) {
      log(`[discord inbound error] ${String(e)}`)
    }
  })()
})

// ---------------------------------------------------------------------------
// Main startup: HTTP server (/mcp/* + /ctl/*), Discord login, ACP start
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  await ensureSingleInstance()
  ensureInboxJunction()

  const mcpToken = randomBytes(24).toString('hex')
  const ctlToken = randomBytes(24).toString('hex')

  const httpServer = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    idleTimeout: 255,
    async fetch(req) {
      const url = new URL(req.url)

      if (url.pathname === '/mcp/list' && req.method === 'POST') {
        if (req.headers.get('authorization') !== `Bearer ${mcpToken}`) {
          return new Response('Unauthorized', { status: 401 })
        }
        acp.mcpListCount += 1
        return Response.json({ tools: getDiscordToolDefs() })
      }
      if (url.pathname === '/mcp/call' && req.method === 'POST') {
        if (req.headers.get('authorization') !== `Bearer ${mcpToken}`) {
          return new Response('Unauthorized', { status: 401 })
        }
        const body = (await req.json()) as { name?: string; arguments?: Record<string, unknown> }
        const res = await handleDiscordToolCall(String(body.name ?? ''), body.arguments ?? {})
        return Response.json(res)
      }

      if (url.pathname.startsWith('/ctl/')) {
        if (req.headers.get('authorization') !== `Bearer ${ctlToken}`) {
          return new Response('Unauthorized', { status: 401 })
        }
        if (url.pathname === '/ctl/health' && req.method === 'GET') {
          const acpAlive = Boolean(acp.proc && acp.sessionId && acp.mcpListCount > 0)
          const ok = acpAlive && (NO_DISCORD || discordReady)
          return Response.json({
            ok,
            project: LEAF,
            root: ROOT,
            pid: process.pid,
            uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
            discord: { enabled: !NO_DISCORD, ready: discordReady, tag: discordTag },
            acp: {
              alive: acpAlive,
              pid: acp.proc?.pid ?? null,
              sessionId: acp.sessionId,
              busy: acp.busy,
              model: MODEL || 'default',
              effort: EFFORT || 'default',
              turns: acp.turns,
              restarts: acp.restarts,
              lastError: acp.lastError,
              lastTurnAt: acp.lastTurnAt,
            },
            queueDepth: acp.queue.length,
          })
        }
        if (url.pathname === '/ctl/prompt' && req.method === 'POST') {
          const body = (await req.json()) as { text?: string; wait?: boolean }
          if (!body.text || typeof body.text !== 'string') {
            return Response.json({ error: 'text required' }, { status: 400 })
          }
          if (body.wait === false) {
            acp.enqueue({ source: 'ctl', text: body.text })
            return Response.json({ queued: true })
          }
          try {
            const out = await new Promise<{ text: string; stopReason: string }>((resolve, reject) => {
              acp.enqueue({ source: 'ctl', text: body.text!, resolve, reject })
            })
            return Response.json({ ok: true, ...out })
          } catch (e) {
            return Response.json({ ok: false, error: (e as Error).message }, { status: 500 })
          }
        }
        if (url.pathname === '/ctl/fresh' && req.method === 'POST') {
          try {
            const sid = await acp.resetFresh()
            return Response.json({ ok: true, sessionId: sid })
          } catch (e) {
            return Response.json({ ok: false, error: (e as Error).message }, { status: 500 })
          }
        }
        if (url.pathname === '/ctl/stop' && req.method === 'POST') {
          setTimeout(() => void shutdown(), 100)
          return Response.json({ ok: true, stopping: true })
        }
        return new Response('Not Found', { status: 404 })
      }

      return new Response('Not Found', { status: 404 })
    },
  })

  const port = httpServer.port
  log(`HTTP server listening on 127.0.0.1:${port} (project=${LEAF})`)
  writeFileSync(
    CONTROL_FILE,
    JSON.stringify({ port, token: ctlToken, pid: process.pid, project: LEAF, startedAt: new Date().toISOString() }, null, 2) + '\n',
    'utf8',
  )

  if (!NO_DISCORD && DISCORD_TOKEN) {
    setInterval(checkApprovals, 5000).unref()
    await discordClient.login(DISCORD_TOKEN)
  }

  await acp.start(port, mcpToken, FRESH)

  let shuttingDown = false
  async function shutdown(): Promise<void> {
    if (shuttingDown) return
    shuttingDown = true
    log('shutting down bridge')
    try {
      unlinkSync(CONTROL_FILE)
    } catch {}
    await acp.stop()
    try {
      httpServer.stop(true)
    } catch {}
    if (!NO_DISCORD) {
      try {
        await discordClient.destroy()
      } catch {}
    }
    process.exit(0)
  }

  process.on('SIGINT', () => void shutdown())
  process.on('SIGTERM', () => void shutdown())
}

await main()
