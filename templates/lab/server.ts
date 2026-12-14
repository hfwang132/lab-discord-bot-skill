#!/usr/bin/env bun
// Stdio MCP server exposing two tools for a remote Windows lab PC (configured in .bot/discord/project.json):
//   lab_shell: run Windows PowerShell 5.1 on the lab PC starting in lab.work_dir with $py set to lab.python
//   lab_copy:  copy one file between this repository and the lab PC; the local side is strictly confined to
//              this repository (never .git/ or .bot/discord/; shared helper scripts under this bot runtime dir
//              may be copied to_lab, never written from_lab).
// LAB_MCP_DRY=1 passes --dry to the shell scripts (prints what would run instead of running it), for tests.
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { execFile } from 'child_process'
import { existsSync, readFileSync, realpathSync, statSync } from 'fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'path'

const SCRIPTS = import.meta.dir
const BOT_DIR = realpathSync.native(resolve(SCRIPTS, '..'))

function findRoot(): string {
  if (process.env.OPS_TEST_ROOT) return realpathSync.native(process.env.OPS_TEST_ROOT)
  for (let d = import.meta.dir; ; d = dirname(d)) {
    if (existsSync(join(d, '.bot', 'discord', 'project.json'))) return realpathSync.native(d)
    if (dirname(d) === d) throw new Error(`no .bot/discord/project.json above ${import.meta.dir}`)
  }
}

type LabConfig = {
  enabled?: boolean
  ssh_host?: string
  work_dir?: string
  temp_dir?: string
  python?: string
}

const ROOT = findRoot()

function loadLabConfig(): LabConfig {
  try {
    const cfg = JSON.parse(readFileSync(join(ROOT, '.bot', 'discord', 'project.json'), 'utf8')) as { lab?: LabConfig }
    return cfg.lab ?? {}
  } catch {
    return {}
  }
}

const CFG = loadLabConfig()
const LAB_HOST = (process.env.LAB_HOST ?? CFG.ssh_host ?? '').trim()
const LAB_WORK_DIR = (process.env.LAB_WORK_DIR ?? CFG.work_dir ?? '').trim().replaceAll('\\', '/')
const LAB_TEMP_DIR = (process.env.LAB_TEMP_DIR ?? CFG.temp_dir ?? '').trim().replaceAll('\\', '/')
const LAB_PYTHON = (process.env.LAB_PYTHON ?? CFG.python ?? 'python').trim()
const DRY = process.env.LAB_MCP_DRY === '1'
const SHELL_TIMEOUT_S = 1800
const COPY_TIMEOUT_S = 600

function findBash(): string | null {
  if (process.platform === 'win32') {
    const gitBash = join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Git', 'bin', 'bash.exe')
    if (existsSync(gitBash)) return gitBash
  }
  const onPath = Bun.which('bash')
  if (onPath) return onPath
  if (existsSync('/bin/bash')) return '/bin/bash'
  return null
}

function assertConfigured(): void {
  if (!LAB_HOST) throw new Error('lab.ssh_host (or LAB_HOST) is not configured in .bot/discord/project.json')
  if (!LAB_WORK_DIR) throw new Error('lab.work_dir (or LAB_WORK_DIR) is not configured in .bot/discord/project.json')
}

function runScript(script: string, args: string[], timeoutS: number): Promise<{ text: string; isError: boolean }> {
  const bash = findBash()
  if (!bash) return Promise.resolve({ text: 'bash executable not found (install Git Bash on Windows)', isError: true })
  const argv = [join(SCRIPTS, script).replaceAll('\\', '/'), ...(DRY ? ['--dry'] : []), ...args]
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    LAB_HOST,
    LAB_WORK_DIR,
    LAB_TEMP_DIR,
    LAB_PYTHON,
    LAB_TIMEOUT: String(timeoutS),
  }
  return new Promise(done => {
    execFile(
      bash,
      argv,
      { encoding: 'utf8', timeout: (timeoutS + 60) * 1000, windowsHide: true, maxBuffer: 16 << 20, env },
      (err, stdout, stderr) => {
        const code = err ? ((err as any).code ?? 'killed') : 0
        done({ text: `${stdout ?? ''}${stderr ? `\n[stderr]\n${stderr}` : ''}\n[exit code ${code}]`, isError: code !== 0 })
      },
    )
  })
}

function isInsideDir(target: string, parent: string): boolean {
  const rel = relative(parent, target)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

// Local side of lab_copy: resolved through symlinks, strictly inside ROOT and outside .git/ and .bot/.
// Only existing files under BOT_DIR (the shared runtime folder) may be copied to_lab; never written from_lab.
function repoPath(p: unknown, mustExist: boolean): string {
  if (typeof p !== 'string' || p.trim() === '') throw new Error('local_path must be a non-empty string')
  const abs = resolve(ROOT, p)
  const real = mustExist ? realpathSync.native(abs) : join(realpathSync.native(dirname(abs)), basename(abs))
  const rel = relative(ROOT, real)
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) throw new Error(`${p} is outside the repository`)
  const top = rel.split(sep)[0]!.toLowerCase()
  const sharedTool = mustExist && isInsideDir(real, BOT_DIR)
  if (top === '.git' || (top === '.bot' && !sharedTool)) {
    throw new Error(`${p} is inside ${top}/, which lab_copy may not touch`)
  }
  if (mustExist && !statSync(real).isFile()) throw new Error(`${p} is not a file`)
  if (!mustExist && existsSync(real) && !statSync(real).isFile()) throw new Error(`${p} is a folder; give a file path`)
  return real.replaceAll('\\', '/')
}

// Remote side: an absolute Windows path (C:/... or C:\...) as given, or a path relative to LAB_WORK_DIR.
function remotePath(p: unknown): string {
  if (typeof p !== 'string' || p.trim() === '' || p.length > 500) throw new Error('remote_path must be a non-empty string')
  const q = p.trim().replaceAll('\\', '/')
  return /^[A-Za-z]:\//.test(q) ? q : `${LAB_WORK_DIR}/${q.replace(/^\.?\//, '')}`
}

const workDesc = LAB_WORK_DIR || '<lab.work_dir>'
const hostDesc = LAB_HOST || '<lab.ssh_host>'

const mcp = new Server(
  { name: 'lab', version: '2.0.0' },
  {
    capabilities: { tools: {} },
    instructions:
      `Two tools for the lab PC (ssh ${hostDesc}): lab_shell runs Windows PowerShell 5.1 there, starting in ` +
      `${workDesc} with $py set to the configured Python; lab_copy copies one file between this repository and ` +
      'the lab PC. Neither needs approval. Follow the project rules before touching instruments.',
  },
)

mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: 'lab_shell',
      description:
        `Run Windows PowerShell 5.1 on the lab PC (${hostDesc}), starting in ${workDesc} (created if missing). ` +
        '$py is set to the configured Python executable. No && in PowerShell 5.1. Up to 30 min per call; ' +
        'stdout, stderr and exit code are returned. The command is uploaded as a script file (up to 200000 chars).',
      inputSchema: {
        type: 'object',
        properties: { command: { type: 'string' } },
        required: ['command'],
      },
    },
    {
      name: 'lab_copy',
      description:
        'Copy one file between this repository and the lab PC. direction to_lab copies local_path (an existing ' +
        'file inside this repository) to remote_path; from_lab copies remote_path to local_path (inside this ' +
        'repository, outside .git/ and .bot/; its parent folder must exist). remote_path is an absolute Windows ' +
        `path or a path relative to ${workDesc}.`,
      inputSchema: {
        type: 'object',
        properties: {
          direction: { type: 'string', enum: ['to_lab', 'from_lab'] },
          local_path: { type: 'string', description: 'Relative to the repository root, or absolute inside it.' },
          remote_path: { type: 'string' },
        },
        required: ['direction', 'local_path', 'remote_path'],
      },
    },
  ],
}))

mcp.setRequestHandler(CallToolRequestSchema, async req => {
  const a = (req.params.arguments ?? {}) as Record<string, unknown>
  try {
    assertConfigured()
    let r: { text: string; isError: boolean }
    if (req.params.name === 'lab_shell') {
      if (typeof a.command !== 'string' || a.command.trim() === '' || a.command.length > 200000) {
        throw new Error('command must be a non-empty string of at most 200000 characters')
      }
      r = await runScript('lab-shell.sh', [a.command], SHELL_TIMEOUT_S)
    } else if (req.params.name === 'lab_copy') {
      const remote = remotePath(a.remote_path)
      if (a.direction === 'to_lab') {
        r = await runScript('lab-copy.sh', ['to_lab', repoPath(a.local_path, true), remote], COPY_TIMEOUT_S)
      } else if (a.direction === 'from_lab') {
        r = await runScript('lab-copy.sh', ['from_lab', remote, repoPath(a.local_path, false)], COPY_TIMEOUT_S)
      } else {
        throw new Error('direction must be to_lab or from_lab')
      }
    } else {
      return { content: [{ type: 'text', text: `unknown tool: ${req.params.name}` }], isError: true }
    }
    return { content: [{ type: 'text', text: r.text }], isError: r.isError }
  } catch (e) {
    return { content: [{ type: 'text', text: `${req.params.name} failed: ${(e as Error).message}` }], isError: true }
  }
})

await mcp.connect(new StdioServerTransport())
