// Cross-platform JSONL scanner with incremental cache in orca.storage (path + mtimeMs + size).
// Supports Windows, running WSL distros (without starting stopped VMs), macOS, Linux,
// standalone Antigravity IDE logs, env overrides (CODEX_HOME, CLAUDE_CONFIG_DIR, XDG_CONFIG_HOME),
// and user-supplied extraLogFolders.
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { StorageApi } from 'orca'
import { formatLocalDate } from './format.ts'
import {
  isBetterClaudeRecord,
  parseAntigravityJsonl,
  parseClaudeJsonl,
  parseCodexJsonl,
  parseGeminiCliTranscript,
  parseOpenCodeJsonFile,
  parseOpenCodeMessageObject,
  type ParsedUsageRecord
} from './parsers.ts'
import {
  addTokenTotals,
  createEmptyScanStats,
  emptyTokenTotals,
  type DailyModelBucket,
  type PluginSettingsView,
  type ProviderId,
  type QuotaGroupId,
  type RecentModelBucket,
  type SourceScanStats,
  type TokenTotals
} from './protocol.ts'

interface SqliteStatementLike {
  all(...params: unknown[]): Array<Record<string, unknown>>
}

interface SqliteDatabaseLike {
  exec(sql: string): void
  prepare(sql: string): SqliteStatementLike
  close(): void
}

interface SqliteModuleLike {
  DatabaseSync?: new (filePath: string, options?: { readOnly?: boolean }) => SqliteDatabaseLike
}

let cachedSqliteModule: Promise<SqliteModuleLike | null> | null = null

function loadSqliteModule(): Promise<SqliteModuleLike | null> {
  if (!cachedSqliteModule) {
    const modName = 'node:sqlite'
    cachedSqliteModule = import(modName)
      .then((m) => m as SqliteModuleLike)
      .catch(() => null)
  }
  return cachedSqliteModule
}

const CACHE_PREFIX = 'scanCache:v1'
const CACHE_INDEX_KEY = `${CACHE_PREFIX}:index`
const MAX_SHARD_CHARS = 180_000
const RECENT_WINDOW_MS = 8 * 24 * 60 * 60 * 1000
const WSL_CACHE_TTL_MS = 60_000

let cachedWslDistros: { at: number; distros: string[] } | null = null

interface CachedFileEntry {
  mtimeMs: number
  size: number
  skippedLines: number
  packed: string
}

interface CacheIndex {
  version: 1
  shards: Record<ProviderId, number>
}

export interface ScanRoots {
  antigravity?: string[]
  /** Optional direct brain/ roots (`<brainRoot>/<convId>/.system_generated/logs/transcript.jsonl`). */
  antigravityBrain?: string[]
  codex?: string[]
  claude?: string[]
  opencode?: string[]
  gemini?: string[]
}

export interface ScanResult {
  dailyBuckets: DailyModelBucket[]
  recentBuckets: RecentModelBucket[]
  scanStats: Record<ProviderId, SourceScanStats>
  warnings: string[]
}

function sanitizeTsv(value: string): string {
  return value.replace(/[\t\r\n]+/g, ' ').trim() || 'unknown'
}

function expandHome(inputPath: string): string {
  const trimmed = inputPath.trim()
  if (trimmed === '~') return os.homedir()
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(os.homedir(), trimmed.slice(2))
  }
  return trimmed
}

function canonicalizePath(filePath: string): string {
  try {
    return fs.realpathSync(filePath)
  } catch {
    return path.resolve(filePath)
  }
}

function dedupePaths(paths: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const p of paths) {
    if (!p) continue
    const key = process.platform === 'win32' ? p.toLowerCase() : p
    if (seen.has(key)) continue
    seen.add(key)
    out.push(p)
  }
  return out
}

function resolveOrcaUserDataDir(): string {
  const home = os.homedir()
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming')
    return path.join(appData, 'orca')
  }
  if (process.platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', 'orca')
  }
  const xdg = process.env.XDG_CONFIG_HOME || path.join(home, '.config')
  return path.join(xdg, 'orca')
}

function collectSubdirChildren(parent: string, relSuffixes: readonly (readonly string[])[]): string[] {
  const out: string[] = []
  try {
    if (!fs.existsSync(parent)) return out
    for (const entry of fs.readdirSync(parent, { withFileTypes: true })) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
      for (const rel of relSuffixes) {
        const candidate = path.join(parent, entry.name, ...rel)
        if (fs.existsSync(candidate)) out.push(candidate)
      }
    }
  } catch {
    // Ignore inaccessible managed account directories
  }
  return out
}

export function resolveDefaultRoots(options?: {
  includeStandaloneAntigravity?: boolean
}): Record<'antigravity' | 'antigravityBrain' | 'codex' | 'claude' | 'opencode' | 'gemini', string[]> {
  const home = os.homedir()
  const orcaUserData = resolveOrcaUserDataDir()
  const includeStandalone = options?.includeStandaloneAntigravity !== false

  const agyRoots: string[] = [path.join(orcaUserData, 'agy-sessions')]

  const agyBrainRoots: string[] = []
  if (includeStandalone) {
    agyBrainRoots.push(path.join(home, '.gemini', 'antigravity', 'brain'))
    agyBrainRoots.push(path.join(home, '.gemini', 'antigravity-cli', 'brain'))
  }

  const codexRoots: string[] = []
  const codexHome = process.env.CODEX_HOME?.trim()
  if (codexHome) {
    codexRoots.push(path.join(expandHome(codexHome), 'sessions'))
  }
  codexRoots.push(path.join(home, '.codex', 'sessions'))
  codexRoots.push(path.join(orcaUserData, 'codex-runtime-home', 'sessions'))
  codexRoots.push(
    ...collectSubdirChildren(path.join(orcaUserData, 'codex-accounts'), [['home', 'sessions']])
  )

  const claudeRoots: string[] = []
  const claudeCfg = process.env.CLAUDE_CONFIG_DIR?.trim()
  if (claudeCfg) {
    claudeRoots.push(path.join(expandHome(claudeCfg), 'projects'))
  }
  claudeRoots.push(path.join(home, '.claude', 'projects'))
  const xdgConfig = process.env.XDG_CONFIG_HOME?.trim() || path.join(home, '.config')
  claudeRoots.push(path.join(xdgConfig, 'claude', 'projects'))
  claudeRoots.push(
    ...collectSubdirChildren(path.join(orcaUserData, 'claude-accounts'), [
      ['projects'],
      ['home', 'projects']
    ])
  )

  const opencodeRoots: string[] = []
  const ocDbEnv = process.env.OPENCODE_DB?.trim()
  if (ocDbEnv && ocDbEnv !== ':memory:') {
    opencodeRoots.push(expandHome(ocDbEnv))
  }
  const ocDataEnv = process.env.OPENCODE_DATA?.trim()
  if (ocDataEnv) {
    opencodeRoots.push(expandHome(ocDataEnv))
  }
  const xdgData = process.env.XDG_DATA_HOME?.trim()
  if (xdgData) {
    opencodeRoots.push(path.join(expandHome(xdgData), 'opencode'))
  }
  opencodeRoots.push(path.join(home, '.local', 'share', 'opencode'))
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local')
    const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming')
    opencodeRoots.push(path.join(localAppData, 'opencode'))
    opencodeRoots.push(path.join(appData, 'opencode'))
  }
  opencodeRoots.push(
    ...collectSubdirChildren(path.join(orcaUserData, 'managed-data-accounts', 'opencode'), [
      ['data', 'opencode'],
      ['opencode'],
      []
    ])
  )
  opencodeRoots.push(
    ...collectSubdirChildren(path.join(orcaUserData, 'data-accounts', 'opencode'), [
      ['data', 'opencode'],
      ['opencode'],
      []
    ])
  )

  const geminiRoots: string[] = []
  const geminiDataDir = process.env.GEMINI_DATA_DIR?.trim()
  if (geminiDataDir) {
    geminiRoots.push(expandHome(geminiDataDir))
  }
  geminiRoots.push(path.join(home, '.gemini', 'tmp'))

  return {
    antigravity: dedupePaths(agyRoots),
    antigravityBrain: dedupePaths(agyBrainRoots),
    codex: dedupePaths(codexRoots),
    claude: dedupePaths(claudeRoots),
    opencode: dedupePaths(opencodeRoots),
    gemini: dedupePaths(geminiRoots)
  }
}

export function decodeWslListOutput(buffer: Buffer): string[] {
  // `wsl.exe --list --running --quiet` outputs UTF-16LE on Windows (occasionally UTF-8 in shims)
  const hasNulls = buffer.includes(0)
  const text = hasNulls ? buffer.toString('utf16le') : buffer.toString('utf8')
  return text
    .replace(/\uFEFF/g, '')
    .split(/\r?\n/)
    .map((line) => line.replace(/\0/g, '').trim())
    .filter((line) => line.length > 0)
}

async function listRunningWslDistros(nowMs: number): Promise<string[]> {
  if (process.platform !== 'win32') return []
  if (cachedWslDistros && nowMs - cachedWslDistros.at < WSL_CACHE_TTL_MS) {
    return cachedWslDistros.distros
  }

  const distros = await new Promise<string[]>((resolve) => {
    execFile(
      'wsl.exe',
      ['--list', '--running', '--quiet'],
      { timeout: 1500, windowsHide: true, encoding: 'buffer', maxBuffer: 256 * 1024 },
      (err, stdout) => {
        if (err || !stdout) {
          resolve([])
          return
        }
        resolve(decodeWslListOutput(stdout))
      }
    )
  })

  cachedWslDistros = { at: nowMs, distros }
  return distros
}

function collectWslRoots(
  distros: readonly string[],
  includeStandaloneAntigravity: boolean
): {
  antigravityBrain: string[]
  codex: string[]
  claude: string[]
  opencode: string[]
  gemini: string[]
} {
  const antigravityBrain: string[] = []
  const codex: string[] = []
  const claude: string[] = []
  const opencode: string[] = []
  const gemini: string[] = []

  for (const distro of distros) {
    const uncCandidates = [
      path.join('\\\\wsl.localhost', distro),
      path.join('\\\\wsl$', distro)
    ]
    const base = uncCandidates.find((c) => {
      try {
        return fs.existsSync(c)
      } catch {
        return false
      }
    })
    if (!base) continue

    const homes: string[] = []
    const homeDir = path.join(base, 'home')
    try {
      if (fs.existsSync(homeDir)) {
        for (const entry of fs.readdirSync(homeDir, { withFileTypes: true })) {
          if (entry.isDirectory()) {
            homes.push(path.join(homeDir, entry.name))
          }
        }
      }
    } catch {
      // Ignore inaccessible WSL home directory
    }

    for (const h of homes) {
      codex.push(path.join(h, '.codex', 'sessions'))
      codex.push(
        ...collectSubdirChildren(path.join(h, '.orca', 'codex-accounts'), [['home', 'sessions']])
      )
      claude.push(path.join(h, '.claude', 'projects'))
      claude.push(path.join(h, '.config', 'claude', 'projects'))
      opencode.push(path.join(h, '.local', 'share', 'opencode'))
      gemini.push(path.join(h, '.gemini', 'tmp'))
      if (includeStandaloneAntigravity) {
        antigravityBrain.push(path.join(h, '.gemini', 'antigravity', 'brain'))
        antigravityBrain.push(path.join(h, '.gemini', 'antigravity-cli', 'brain'))
      }
    }
  }

  return { antigravityBrain, codex, claude, opencode, gemini }
}

function hasJsonlMatching(dir: string, predicate: (fileName: string) => boolean): boolean {
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true })
    return entries.some((e) => e.isFile() && predicate(e.name))
  } catch {
    return false
  }
}

export function classifyExtraFolder(
  rawFolder: string
): {
  target: 'antigravity' | 'antigravityBrain' | 'codex' | 'claude' | 'opencode' | 'gemini'
  resolved: string
} | null {
  const expanded = expandHome(rawFolder)
  if (!expanded) return null
  const lower = expanded.toLowerCase()

  if (lower.endsWith('.db')) {
    return { target: 'opencode', resolved: expanded }
  }
  if (
    fs.existsSync(path.join(expanded, 'opencode.db')) ||
    fs.existsSync(path.join(expanded, 'storage', 'message'))
  ) {
    return { target: 'opencode', resolved: expanded }
  }
  const agySessionsSub = path.join(expanded, 'agy-sessions')
  if (fs.existsSync(agySessionsSub)) {
    return { target: 'antigravity', resolved: agySessionsSub }
  }
  const brainSub = path.join(expanded, 'brain')
  if (fs.existsSync(brainSub)) {
    return { target: 'antigravityBrain', resolved: brainSub }
  }
  const sessionsSub = path.join(expanded, 'sessions')
  if (fs.existsSync(sessionsSub)) {
    return { target: 'codex', resolved: sessionsSub }
  }
  const projectsSub = path.join(expanded, 'projects')
  if (fs.existsSync(projectsSub)) {
    return { target: 'claude', resolved: projectsSub }
  }
  const chatsSub = path.join(expanded, 'chats')
  if (fs.existsSync(chatsSub) && hasJsonlMatching(chatsSub, (n) => /^session-.+\.jsonl?$/i.test(n))) {
    return { target: 'gemini', resolved: chatsSub }
  }

  const base = path.basename(lower)
  const parent = path.basename(path.dirname(lower))

  if (base === 'agy-sessions' || parent === 'agy-sessions') {
    return { target: 'antigravity', resolved: expanded }
  }
  if (
    base === '.codex' ||
    base === 'codex' ||
    (base === 'sessions' && parent.includes('codex')) ||
    hasJsonlMatching(expanded, (n) => n.startsWith('rollout-'))
  ) {
    return { target: 'codex', resolved: expanded }
  }
  if (
    base === '.claude' ||
    base === 'claude' ||
    (base === 'projects' && parent.includes('claude'))
  ) {
    return { target: 'claude', resolved: expanded }
  }
  if (base === 'opencode' || base === '.opencode') {
    return { target: 'opencode', resolved: expanded }
  }
  if (
    base === 'chats' ||
    (base === 'tmp' && parent === '.gemini') ||
    hasJsonlMatching(expanded, (n) => /^session-.+\.jsonl?$/i.test(n))
  ) {
    return { target: 'gemini', resolved: expanded }
  }
  if (base === 'brain' || (base === 'antigravity' && parent === '.gemini')) {
    return { target: 'antigravityBrain', resolved: expanded }
  }

  if (lower.includes('agy-sessions')) {
    return { target: 'antigravity', resolved: expanded }
  }
  if (lower.includes('.codex') || lower.includes('codex')) {
    return { target: 'codex', resolved: expanded }
  }
  if (lower.includes('.claude') || lower.includes('claude')) {
    return { target: 'claude', resolved: expanded }
  }
  if (lower.includes('opencode')) {
    return { target: 'opencode', resolved: expanded }
  }
  if (
    lower.includes('.gemini/tmp') ||
    lower.includes('.gemini\\tmp') ||
    lower.includes('gemini-cli')
  ) {
    return { target: 'gemini', resolved: expanded }
  }
  if (lower.includes('antigravity')) {
    return { target: 'antigravityBrain', resolved: expanded }
  }

  return null
}

function collectAntigravityFromBrainRoot(
  brainRoot: string,
  byConvId: Map<string, { filePath: string; size: number; mtimeMs: number }>
): void {
  if (!fs.existsSync(brainRoot)) return
  let convDirs: fs.Dirent[]
  try {
    convDirs = fs.readdirSync(brainRoot, { withFileTypes: true })
  } catch {
    return
  }
  for (const b of convDirs) {
    if (!b.isDirectory()) continue
    const transcript = path.join(brainRoot, b.name, '.system_generated', 'logs', 'transcript.jsonl')
    let stat: fs.Stats
    try {
      stat = fs.statSync(transcript)
      if (!stat.isFile()) continue
    } catch {
      continue
    }
    const canon = canonicalizePath(transcript)
    const convKey = b.name.toLowerCase()
    const prev = byConvId.get(convKey)
    if (
      !prev ||
      stat.size > prev.size ||
      (stat.size === prev.size && stat.mtimeMs > prev.mtimeMs)
    ) {
      byConvId.set(convKey, { filePath: canon, size: stat.size, mtimeMs: stat.mtimeMs })
    }
  }
}

export function collectAntigravityFiles(
  sessionRoots: readonly string[],
  brainRoots: readonly string[] = []
): string[] {
  const byConvId = new Map<string, { filePath: string; size: number; mtimeMs: number }>()

  for (const root of sessionRoots) {
    if (!fs.existsSync(root)) continue
    let sessionDirs: fs.Dirent[]
    try {
      sessionDirs = fs.readdirSync(root, { withFileTypes: true })
    } catch {
      continue
    }
    for (const s of sessionDirs) {
      if (!s.isDirectory()) continue
      const brainDir = path.join(root, s.name, 'brain')
      collectAntigravityFromBrainRoot(brainDir, byConvId)
    }
  }

  for (const brainRoot of brainRoots) {
    collectAntigravityFromBrainRoot(brainRoot, byConvId)
  }

  return Array.from(byConvId.values()).map((entry) => entry.filePath)
}

function collectRecursiveJsonlFiles(roots: readonly string[]): string[] {
  const seen = new Set<string>()
  const files: string[] = []
  const stack = dedupePaths(roots)
  while (stack.length > 0) {
    const dir = stack.pop()!
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const e of entries) {
      const fullPath = path.join(dir, e.name)
      if (e.isDirectory()) {
        stack.push(fullPath)
      } else if (e.isFile() && e.name.endsWith('.jsonl')) {
        const canon = canonicalizePath(fullPath)
        const key = process.platform === 'win32' ? canon.toLowerCase() : canon
        if (seen.has(key)) continue
        seen.add(key)
        files.push(canon)
      }
    }
  }
  return files
}

function isGeminiSessionFilename(name: string): boolean {
  return /^session-.+\.jsonl?$/i.test(name)
}

export function collectGeminiCliFiles(roots: readonly string[]): string[] {
  const seen = new Set<string>()
  const files: string[] = []
  const addFile = (fullPath: string) => {
    const canon = canonicalizePath(fullPath)
    const key = process.platform === 'win32' ? canon.toLowerCase() : canon
    if (seen.has(key)) return
    seen.add(key)
    files.push(canon)
  }

  for (const root of dedupePaths(roots)) {
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(root, { withFileTypes: true })
    } catch {
      continue
    }
    for (const e of entries) {
      const fullPath = path.join(root, e.name)
      if (e.isFile() && isGeminiSessionFilename(e.name)) {
        addFile(fullPath)
      } else if (e.isDirectory()) {
        const chatDir = e.name.toLowerCase() === 'chats' ? fullPath : path.join(fullPath, 'chats')
        try {
          const chatEntries = fs.readdirSync(chatDir, { withFileTypes: true })
          for (const ce of chatEntries) {
            if (ce.isFile() && isGeminiSessionFilename(ce.name)) {
              addFile(path.join(chatDir, ce.name))
            }
          }
        } catch {
          // Skip projects without a chats/ folder
        }
      }
    }
  }
  return files
}

interface OpenCodeSourceFile {
  kind: 'sqlite' | 'json'
  filePath: string
}

export function collectOpenCodeSources(roots: readonly string[]): OpenCodeSourceFile[] {
  const seenDb = new Set<string>()
  const seenJson = new Set<string>()
  const dbFiles: string[] = []
  const jsonFiles: string[] = []

  const addDb = (fullPath: string) => {
    const canon = canonicalizePath(fullPath)
    const key = process.platform === 'win32' ? canon.toLowerCase() : canon
    if (seenDb.has(key)) return
    seenDb.add(key)
    dbFiles.push(canon)
  }
  const addJson = (fullPath: string) => {
    const canon = canonicalizePath(fullPath)
    const key = process.platform === 'win32' ? canon.toLowerCase() : canon
    if (seenJson.has(key)) return
    seenJson.add(key)
    jsonFiles.push(canon)
  }

  for (const root of dedupePaths(roots)) {
    let stat: fs.Stats
    try {
      stat = fs.statSync(root)
    } catch {
      continue
    }
    if (stat.isFile()) {
      if (root.toLowerCase().endsWith('.db')) addDb(root)
      continue
    }
    if (!stat.isDirectory()) continue

    try {
      for (const e of fs.readdirSync(root, { withFileTypes: true })) {
        if (e.isFile() && /^opencode(?:-[A-Za-z0-9_.-]+)?\.db$/i.test(e.name)) {
          addDb(path.join(root, e.name))
        }
      }
    } catch {
      // Skip unreadable root
    }

    const msgRoot = path.join(root, 'storage', 'message')
    if (fs.existsSync(msgRoot)) {
      try {
        for (const sessDir of fs.readdirSync(msgRoot, { withFileTypes: true })) {
          const sessPath = path.join(msgRoot, sessDir.name)
          if (sessDir.isDirectory()) {
            try {
              for (const mf of fs.readdirSync(sessPath, { withFileTypes: true })) {
                if (mf.isFile() && mf.name.endsWith('.json')) {
                  addJson(path.join(sessPath, mf.name))
                }
              }
            } catch {
              // Skip unreadable session dir
            }
          } else if (sessDir.isFile() && sessDir.name.endsWith('.json')) {
            addJson(sessPath)
          }
        }
      } catch {
        // Skip unreadable legacy storage/message dir
      }
    }
  }

  // Canonical opencode.db first, then backups, then legacy JSON message files.
  dbFiles.sort((a, b) => {
    const ar = path.basename(a).toLowerCase() === 'opencode.db' ? 0 : 1
    const br = path.basename(b).toLowerCase() === 'opencode.db' ? 0 : 1
    if (ar !== br) return ar - br
    return a.localeCompare(b)
  })
  jsonFiles.sort()

  return [
    ...dbFiles.map((filePath) => ({ kind: 'sqlite' as const, filePath })),
    ...jsonFiles.map((filePath) => ({ kind: 'json' as const, filePath }))
  ]
}

function toTimestampMsLocal(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value < 10_000_000_000 ? Math.round(value * 1000) : Math.round(value)
  }
  return null
}

function tableColumns(db: SqliteDatabaseLike, table: string): Set<string> {
  const cols = new Set<string>()
  try {
    for (const row of db.prepare(`PRAGMA table_info("${table}")`).all()) {
      if (typeof row.name === 'string') cols.add(row.name)
    }
  } catch {
    // Ignore missing table
  }
  return cols
}

function packOpenCodeRecordsBySession(
  recordsBySession: Map<string, ParsedUsageRecord[]>,
  recentCutoffMs: number
): string {
  const lines: string[] = []
  for (const [sessionId, records] of recordsBySession.entries()) {
    const safeSession = sanitizeTsv(sessionId)
    const dailyMap = new Map<string, { date: string; model: string; tokens: TokenTotals }>()
    const recentMap = new Map<
      string,
      { epochMin: number; date: string; model: string; tokens: TokenTotals }
    >()

    for (const r of records) {
      const date = formatLocalDate(r.timestampMs)
      const model = sanitizeTsv(r.model)
      const dKey = `${date}\t${model}`
      let dEntry = dailyMap.get(dKey)
      if (!dEntry) {
        dEntry = { date, model, tokens: emptyTokenTotals() }
        dailyMap.set(dKey, dEntry)
      }
      addTokenTotals(dEntry.tokens, r.tokens)

      if (r.timestampMs >= recentCutoffMs) {
        const epochMin = Math.floor(r.timestampMs / 3_600_000) * 60
        const rKey = `${epochMin}\t${date}\t${model}`
        let rEntry = recentMap.get(rKey)
        if (!rEntry) {
          rEntry = { epochMin, date, model, tokens: emptyTokenTotals() }
          recentMap.set(rKey, rEntry)
        }
        addTokenTotals(rEntry.tokens, r.tokens)
      }
    }

    for (const d of dailyMap.values()) {
      const t = d.tokens
      lines.push(
        `O\t${safeSession}\tD\t${d.date}\t${d.model}\t${t.input}\t${t.cacheRead}\t${t.cacheWrite}\t${t.output}\t${t.reasoning}\t${t.steps}`
      )
    }
    for (const r of recentMap.values()) {
      const t = r.tokens
      lines.push(
        `O\t${safeSession}\tR\t${r.epochMin}\t${r.date}\t${r.model}\t${t.input}\t${t.cacheRead}\t${t.cacheWrite}\t${t.output}\t${t.reasoning}\t${t.steps}`
      )
    }
  }
  return lines.join('\n')
}

async function parseOpenCodeSqliteFile(
  dbPath: string
): Promise<{ recordsBySession: Map<string, ParsedUsageRecord[]>; skippedLines: number; warning?: string }> {
  const sqliteMod = await loadSqliteModule()
  if (!sqliteMod?.DatabaseSync) {
    return {
      recordsBySession: new Map(),
      skippedLines: 0,
      warning: 'node:sqlite unavailable; OpenCode SQLite database skipped.'
    }
  }

  const db = new sqliteMod.DatabaseSync(dbPath, { readOnly: true })
  const recordsBySession = new Map<string, ParsedUsageRecord[]>()
  let skippedLines = 0

  try {
    db.exec('PRAGMA query_only = ON')
    const tables = new Set<string>()
    for (const row of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()) {
      if (typeof row.name === 'string') tables.add(row.name)
    }

    interface SessionInfo {
      id: string
      model: string | null
      forkSessionId: string | null
      timeCreated: number | null
      timeUpdated: number | null
      tokensInput: number
      tokensOutput: number
      tokensReasoning: number
      tokensCacheRead: number
      tokensCacheWrite: number
    }
    const sessions = new Map<string, SessionInfo>()
    for (const table of ['session_v2', 'session']) {
      if (!tables.has(table)) continue
      const cols = tableColumns(db, table)
      if (!cols.has('id')) continue
      const sel = (name: string) => (cols.has(name) ? `"${name}"` : `NULL AS "${name}"`)
      const sql = `SELECT id, ${sel('model')}, ${sel('fork_session_id')}, ${sel('time_created')}, ${sel('time_updated')}, ${sel('tokens_input')}, ${sel('tokens_output')}, ${sel('tokens_reasoning')}, ${sel('tokens_cache_read')}, ${sel('tokens_cache_write')} FROM "${table}"`
      for (const row of db.prepare(sql).all()) {
        const id = typeof row.id === 'string' ? row.id.trim() : ''
        if (!id || sessions.has(id)) continue
        sessions.set(id, {
          id,
          model: typeof row.model === 'string' && row.model.trim() ? row.model.trim() : null,
          forkSessionId:
            typeof row.fork_session_id === 'string' && row.fork_session_id.trim()
              ? row.fork_session_id.trim()
              : null,
          timeCreated: toTimestampMsLocal(row.time_created),
          timeUpdated: toTimestampMsLocal(row.time_updated),
          tokensInput: Number(row.tokens_input) || 0,
          tokensOutput: Number(row.tokens_output) || 0,
          tokensReasoning: Number(row.tokens_reasoning) || 0,
          tokensCacheRead: Number(row.tokens_cache_read) || 0,
          tokensCacheWrite: Number(row.tokens_cache_write) || 0
        })
      }
    }

    const sessionsWithMessages = new Set<string>()
    const readMsgTable = (table: 'session_message' | 'message') => {
      if (!tables.has(table)) return
      const cols = tableColumns(db, table)
      if (!cols.has('session_id') || !cols.has('data')) return
      const hasType = cols.has('type')
      const hasTimeUpdated = cols.has('time_updated')
      const hasTimeCreated = cols.has('time_created')
      const hasId = cols.has('id')
      const whereParts = ["json_valid(data)", "json_extract(data, '$.tokens') IS NOT NULL"]
      if (table === 'session_message' && hasType) {
        whereParts.push("type IN ('assistant', 'compaction')")
      } else if (table === 'message') {
        whereParts.push("json_extract(data, '$.role') IN ('assistant', 'compaction')")
      }
      const sql = `SELECT ${hasId ? 'id' : 'NULL AS id'}, session_id, ${hasTimeCreated ? 'time_created' : 'NULL AS time_created'}, ${hasTimeUpdated ? 'time_updated' : 'NULL AS time_updated'}, data FROM "${table}" WHERE ${whereParts.join(' AND ')}`
      for (const row of db.prepare(sql).all()) {
        const sessionId = typeof row.session_id === 'string' ? row.session_id.trim() : ''
        if (!sessionId) continue
        // Prefer session_message rows when a session has already been migrated from legacy message.
        if (table === 'message' && sessionsWithMessages.has(sessionId)) continue

        const sess = sessions.get(sessionId)
        const msgCreatedMs = toTimestampMsLocal(row.time_created)
        if (
          sess?.forkSessionId &&
          sess.timeCreated !== null &&
          msgCreatedMs !== null &&
          msgCreatedMs < sess.timeCreated
        ) {
          continue
        }

        let dataObj: unknown
        try {
          dataObj = typeof row.data === 'string' ? JSON.parse(row.data) : row.data
        } catch {
          skippedLines++
          continue
        }
        const rec = parseOpenCodeMessageObject(dataObj, {
          sessionModel: sess?.model,
          fallbackTimestampMs:
            toTimestampMsLocal(row.time_updated) ?? msgCreatedMs ?? sess?.timeCreated ?? null,
          fallbackId: typeof row.id === 'string' ? row.id : undefined
        })
        if (!rec) continue

        let list = recordsBySession.get(sessionId)
        if (!list) {
          list = []
          recordsBySession.set(sessionId, list)
        }
        list.push(rec)
        if (table === 'session_message') {
          sessionsWithMessages.add(sessionId)
        }
      }
    }

    readMsgTable('session_message')
    readMsgTable('message')

    // Fallback to session-level token totals when no message rows exist for that session.
    for (const sess of sessions.values()) {
      if (recordsBySession.has(sess.id)) continue
      const sum =
        sess.tokensInput + sess.tokensCacheRead + sess.tokensCacheWrite + sess.tokensOutput
      if (sum <= 0) continue
      const ts = sess.timeUpdated ?? sess.timeCreated
      if (ts === null) continue
      recordsBySession.set(sess.id, [
        {
          timestampMs: ts,
          provider: 'opencode',
          quotaGroup: 'opencode',
          model: sess.model ?? 'unknown',
          tokens: {
            input: Math.max(0, Math.round(sess.tokensInput)),
            cacheRead: Math.max(0, Math.round(sess.tokensCacheRead)),
            cacheWrite: Math.max(0, Math.round(sess.tokensCacheWrite)),
            output: Math.max(0, Math.round(sess.tokensOutput)),
            reasoning: Math.max(0, Math.round(sess.tokensReasoning)),
            steps: 1
          }
        }
      ])
    }
  } finally {
    db.close()
  }

  return { recordsBySession, skippedLines }
}

function getSqliteCacheStat(dbPath: string): { mtimeMs: number; size: number } {
  const dbStat = fs.statSync(dbPath)
  let mtimeMs = dbStat.mtimeMs
  let size = dbStat.size
  try {
    const walStat = fs.statSync(`${dbPath}-wal`)
    if (walStat.size > 0) {
      mtimeMs = Math.max(mtimeMs, walStat.mtimeMs)
      size += walStat.size
    }
  } catch {
    // No WAL sidecar present
  }
  return { mtimeMs, size }
}

function unpackOpenCodeWithOwnership(
  packed: string,
  claimedSessions: Set<string>,
  fileSessions: Set<string>,
  recentCutoffMin: number,
  dailyMap: Map<string, DailyModelBucket>,
  recentMap: Map<string, RecentModelBucket>
): void {
  if (!packed) return
  for (const line of packed.split('\n')) {
    if (!line) continue
    const parts = line.split('\t')
    if (parts[0] !== 'O' || parts.length < 4) continue
    const sessionId = parts[1]
    if (claimedSessions.has(sessionId) && !fileSessions.has(sessionId)) continue
    fileSessions.add(sessionId)

    if (parts[2] === 'D' && parts.length >= 11) {
      const date = parts[3]
      const model = parts[4]
      const tokens: TokenTotals = {
        input: Number(parts[5]) || 0,
        cacheRead: Number(parts[6]) || 0,
        cacheWrite: Number(parts[7]) || 0,
        output: Number(parts[8]) || 0,
        reasoning: Number(parts[9]) || 0,
        steps: Number(parts[10]) || 0
      }
      addToDailyMap(dailyMap, date, 'opencode', 'opencode', model, tokens)
    } else if (parts[2] === 'R' && parts.length >= 12) {
      const epochMin = Number(parts[3]) || 0
      if (epochMin < recentCutoffMin) continue
      const date = parts[4]
      const model = parts[5]
      const tokens: TokenTotals = {
        input: Number(parts[6]) || 0,
        cacheRead: Number(parts[7]) || 0,
        cacheWrite: Number(parts[8]) || 0,
        output: Number(parts[9]) || 0,
        reasoning: Number(parts[10]) || 0,
        steps: Number(parts[11]) || 0
      }
      addToRecentMap(recentMap, epochMin, date, 'opencode', 'opencode', model, tokens)
    }
  }
}

function packAggregatedRecords(records: readonly ParsedUsageRecord[], recentCutoffMs: number): string {
  const dailyMap = new Map<
    string,
    { date: string; quotaGroup: QuotaGroupId; model: string; tokens: TokenTotals }
  >()
  const recentMap = new Map<
    string,
    { epochMin: number; date: string; quotaGroup: QuotaGroupId; model: string; tokens: TokenTotals }
  >()

  for (const r of records) {
    const date = formatLocalDate(r.timestampMs)
    const model = sanitizeTsv(r.model)
    const dKey = `${date}\t${r.quotaGroup}\t${model}`
    let dEntry = dailyMap.get(dKey)
    if (!dEntry) {
      dEntry = { date, quotaGroup: r.quotaGroup, model, tokens: emptyTokenTotals() }
      dailyMap.set(dKey, dEntry)
    }
    addTokenTotals(dEntry.tokens, r.tokens)

    if (r.timestampMs >= recentCutoffMs) {
      const epochMin = Math.floor(r.timestampMs / 3_600_000) * 60
      const rKey = `${epochMin}\t${date}\t${r.quotaGroup}\t${model}`
      let rEntry = recentMap.get(rKey)
      if (!rEntry) {
        rEntry = { epochMin, date, quotaGroup: r.quotaGroup, model, tokens: emptyTokenTotals() }
        recentMap.set(rKey, rEntry)
      }
      addTokenTotals(rEntry.tokens, r.tokens)
    }
  }

  const lines: string[] = []
  for (const d of dailyMap.values()) {
    const t = d.tokens
    lines.push(
      `D\t${d.date}\t${d.quotaGroup}\t${d.model}\t${t.input}\t${t.cacheRead}\t${t.cacheWrite}\t${t.output}\t${t.reasoning}\t${t.steps}`
    )
  }
  for (const r of recentMap.values()) {
    const t = r.tokens
    lines.push(
      `R\t${r.epochMin}\t${r.date}\t${r.quotaGroup}\t${r.model}\t${t.input}\t${t.cacheRead}\t${t.cacheWrite}\t${t.output}\t${t.reasoning}\t${t.steps}`
    )
  }
  return lines.join('\n')
}

function packClaudeRecords(records: readonly ParsedUsageRecord[]): string {
  const lines: string[] = []
  for (const r of records) {
    const date = formatLocalDate(r.timestampMs)
    const model = sanitizeTsv(r.model)
    const key = sanitizeTsv(r.dedupKey ?? `${r.timestampMs}`)
    const t = r.tokens
    lines.push(
      `C\t${key}\t${r.timestampMs}\t${date}\t${model}\t${t.input}\t${t.cacheRead}\t${t.cacheWrite}\t${t.output}\t${t.reasoning}`
    )
  }
  return lines.join('\n')
}

function readCacheIndex(raw: unknown): CacheIndex {
  if (typeof raw === 'string' && raw) {
    try {
      const parsed = JSON.parse(raw) as Partial<CacheIndex>
      if (parsed.version === 1 && parsed.shards) {
        return {
          version: 1,
          shards: {
            antigravity: Number(parsed.shards.antigravity) || 0,
            codex: Number(parsed.shards.codex) || 0,
            claude: Number(parsed.shards.claude) || 0,
            opencode: Number(parsed.shards.opencode) || 0,
            gemini: Number(parsed.shards.gemini) || 0
          }
        }
      }
    } catch {
      // Rebuild index if corrupted
    }
  }
  return {
    version: 1,
    shards: { antigravity: 0, codex: 0, claude: 0, opencode: 0, gemini: 0 }
  }
}

async function loadProviderCache(
  storage: StorageApi,
  provider: ProviderId,
  shardCount: number
): Promise<Map<string, CachedFileEntry>> {
  const map = new Map<string, CachedFileEntry>()
  for (let i = 0; i < shardCount; i++) {
    const key = `${CACHE_PREFIX}:${provider}:${i}`
    try {
      const raw = await storage.get(key)
      if (typeof raw !== 'string' || !raw) continue
      const parsed = JSON.parse(raw) as { files?: Record<string, CachedFileEntry> }
      if (!parsed.files || typeof parsed.files !== 'object') continue
      for (const [filePath, entry] of Object.entries(parsed.files)) {
        if (
          entry &&
          typeof entry.mtimeMs === 'number' &&
          typeof entry.size === 'number' &&
          typeof entry.packed === 'string'
        ) {
          map.set(filePath, entry)
        }
      }
    } catch {
      // Skip corrupted shard
    }
  }
  return map
}

async function saveProviderCache(
  storage: StorageApi,
  provider: ProviderId,
  entries: Map<string, CachedFileEntry>,
  prevShardCount: number
): Promise<number> {
  const shards: Array<Record<string, CachedFileEntry>> = []
  let current: Record<string, CachedFileEntry> = {}
  let currentSize = 0

  for (const [filePath, entry] of entries.entries()) {
    const approxLen = filePath.length + entry.packed.length + 64
    if (currentSize > 0 && currentSize + approxLen > MAX_SHARD_CHARS) {
      shards.push(current)
      current = {}
      currentSize = 0
    }
    current[filePath] = entry
    currentSize += approxLen
  }
  if (currentSize > 0) {
    shards.push(current)
  }

  for (let i = 0; i < shards.length; i++) {
    await storage.set(`${CACHE_PREFIX}:${provider}:${i}`, JSON.stringify({ files: shards[i] }))
  }
  for (let i = shards.length; i < prevShardCount; i++) {
    await storage.delete(`${CACHE_PREFIX}:${provider}:${i}`)
  }
  return shards.length
}

function addToDailyMap(
  dailyMap: Map<string, DailyModelBucket>,
  date: string,
  provider: ProviderId,
  quotaGroup: QuotaGroupId,
  model: string,
  tokens: TokenTotals
): void {
  const key = `${date}\t${provider}\t${quotaGroup}\t${model}`
  let entry = dailyMap.get(key)
  if (!entry) {
    entry = { date, provider, quotaGroup, model, tokens: emptyTokenTotals() }
    dailyMap.set(key, entry)
  }
  addTokenTotals(entry.tokens, tokens)
}

function addToRecentMap(
  recentMap: Map<string, RecentModelBucket>,
  epochMin: number,
  date: string,
  provider: ProviderId,
  quotaGroup: QuotaGroupId,
  model: string,
  tokens: TokenTotals
): void {
  const hourMin = Math.floor(epochMin / 60) * 60
  const key = `${hourMin}\t${date}\t${provider}\t${quotaGroup}\t${model}`
  let entry = recentMap.get(key)
  if (!entry) {
    entry = { epochMin: hourMin, date, provider, quotaGroup, model, tokens: emptyTokenTotals() }
    recentMap.set(key, entry)
  }
  addTokenTotals(entry.tokens, tokens)
}

function unpackAggregated(
  packed: string,
  provider: ProviderId,
  recentCutoffMin: number,
  dailyMap: Map<string, DailyModelBucket>,
  recentMap: Map<string, RecentModelBucket>
): void {
  if (!packed) return
  for (const line of packed.split('\n')) {
    if (!line) continue
    const parts = line.split('\t')
    if (parts[0] === 'D' && parts.length >= 10) {
      const date = parts[1]
      const quotaGroup = parts[2] as QuotaGroupId
      const model = parts[3]
      const tokens: TokenTotals = {
        input: Number(parts[4]) || 0,
        cacheRead: Number(parts[5]) || 0,
        cacheWrite: Number(parts[6]) || 0,
        output: Number(parts[7]) || 0,
        reasoning: Number(parts[8]) || 0,
        steps: Number(parts[9]) || 0
      }
      addToDailyMap(dailyMap, date, provider, quotaGroup, model, tokens)
    } else if (parts[0] === 'R' && parts.length >= 11) {
      const epochMin = Number(parts[1]) || 0
      if (epochMin < recentCutoffMin) continue
      const date = parts[2]
      const quotaGroup = parts[3] as QuotaGroupId
      const model = parts[4]
      const tokens: TokenTotals = {
        input: Number(parts[5]) || 0,
        cacheRead: Number(parts[6]) || 0,
        cacheWrite: Number(parts[7]) || 0,
        output: Number(parts[8]) || 0,
        reasoning: Number(parts[9]) || 0,
        steps: Number(parts[10]) || 0
      }
      addToRecentMap(recentMap, epochMin, date, provider, quotaGroup, model, tokens)
    }
  }
}

function unpackClaudeIntoGlobalMap(
  packed: string,
  globalMap: Map<string, ParsedUsageRecord>
): void {
  if (!packed) return
  for (const line of packed.split('\n')) {
    if (!line) continue
    const parts = line.split('\t')
    if (parts[0] !== 'C' || parts.length < 10) continue
    const dedupKey = parts[1]
    const timestampMs = Number(parts[2]) || 0
    const model = parts[4]
    const candidate: ParsedUsageRecord = {
      timestampMs,
      provider: 'claude',
      quotaGroup: 'claude',
      model,
      dedupKey,
      tokens: {
        input: Number(parts[5]) || 0,
        cacheRead: Number(parts[6]) || 0,
        cacheWrite: Number(parts[7]) || 0,
        output: Number(parts[8]) || 0,
        reasoning: Number(parts[9]) || 0,
        steps: 1
      }
    }
    const prev = globalMap.get(dedupKey)
    if (!prev || isBetterClaudeRecord(candidate, prev)) {
      globalMap.set(dedupKey, candidate)
    }
  }
}

export async function scanLocalUsage(options: {
  storage: StorageApi
  settings: PluginSettingsView
  nowMs: number
  roots?: ScanRoots
}): Promise<ScanResult> {
  const { storage, settings, nowMs } = options
  const defaultRoots = resolveDefaultRoots({
    includeStandaloneAntigravity: settings.includeStandaloneAntigravity
  })

  const roots = {
    antigravity: [...(options.roots?.antigravity ?? defaultRoots.antigravity)],
    antigravityBrain: [...(options.roots?.antigravityBrain ?? defaultRoots.antigravityBrain)],
    codex: [...(options.roots?.codex ?? defaultRoots.codex)],
    claude: [...(options.roots?.claude ?? defaultRoots.claude)],
    opencode: [...(options.roots?.opencode ?? defaultRoots.opencode)],
    gemini: [...(options.roots?.gemini ?? defaultRoots.gemini)]
  }

  // Only inspect running WSL distros during live scans (never when explicit test roots are passed)
  if (!options.roots && process.platform === 'win32' && settings.scanWsl) {
    const distros = await listRunningWslDistros(nowMs)
    if (distros.length > 0) {
      const wsl = collectWslRoots(distros, settings.includeStandaloneAntigravity)
      roots.antigravityBrain.push(...wsl.antigravityBrain)
      roots.codex.push(...wsl.codex)
      roots.claude.push(...wsl.claude)
      roots.opencode.push(...wsl.opencode)
      roots.gemini.push(...wsl.gemini)
    }
  }

  if (settings.extraLogFolders.trim()) {
    for (const line of settings.extraLogFolders.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed) continue
      const classified = classifyExtraFolder(trimmed)
      if (!classified) continue
      roots[classified.target].push(classified.resolved)
    }
  }

  const recentCutoffMs = nowMs - RECENT_WINDOW_MS
  const recentCutoffMin = Math.floor(recentCutoffMs / 60_000)

  const index = readCacheIndex(await storage.get(CACHE_INDEX_KEY).catch(() => null))
  const nextIndex: CacheIndex = {
    version: 1,
    shards: { ...index.shards }
  }

  const dailyMap = new Map<string, DailyModelBucket>()
  const recentMap = new Map<string, RecentModelBucket>()
  const warnings: string[] = []
  const scanStats: Record<ProviderId, SourceScanStats> = createEmptyScanStats()

  const providers: Array<{ id: ProviderId; enabled: boolean }> = [
    { id: 'antigravity', enabled: settings.showAntigravity },
    { id: 'codex', enabled: settings.showCodex },
    { id: 'claude', enabled: settings.showClaude },
    { id: 'opencode', enabled: settings.showOpenCode },
    { id: 'gemini', enabled: settings.showGeminiCli }
  ]

  let indexDirty = false

  for (const { id: provider, enabled } of providers) {
    if (!enabled) continue

    const openCodeSources =
      provider === 'opencode' ? collectOpenCodeSources(roots.opencode) : []
    const filePaths =
      provider === 'antigravity'
        ? collectAntigravityFiles(dedupePaths(roots.antigravity), dedupePaths(roots.antigravityBrain))
        : provider === 'opencode'
          ? openCodeSources.map((s) => s.filePath)
          : provider === 'gemini'
            ? collectGeminiCliFiles(roots.gemini)
            : collectRecursiveJsonlFiles(roots[provider])

    const prevCache = await loadProviderCache(storage, provider, index.shards[provider])
    const nextCache = new Map<string, CachedFileEntry>()
    const stats = scanStats[provider]
    stats.filesScanned = filePaths.length
    let providerDirty = false

    if (provider === 'opencode') {
      for (const src of openCodeSources) {
        let statInfo: { mtimeMs: number; size: number }
        try {
          statInfo =
            src.kind === 'sqlite'
              ? getSqliteCacheStat(src.filePath)
              : (() => {
                  const st = fs.statSync(src.filePath)
                  return { mtimeMs: st.mtimeMs, size: st.size }
                })()
        } catch {
          continue
        }

        const cached = prevCache.get(src.filePath)
        if (cached && cached.mtimeMs === statInfo.mtimeMs && cached.size === statInfo.size) {
          nextCache.set(src.filePath, cached)
          stats.filesFromCache++
          stats.skippedLines += cached.skippedLines
          continue
        }

        let packed = ''
        let skippedLines = 0
        if (src.kind === 'sqlite') {
          try {
            const res = await parseOpenCodeSqliteFile(src.filePath)
            if (res.warning) warnings.push(res.warning)
            skippedLines = res.skippedLines
            packed = packOpenCodeRecordsBySession(res.recordsBySession, recentCutoffMs)
          } catch (err) {
            warnings.push(
              `Could not read ${path.basename(src.filePath)}: ${err instanceof Error ? err.message : String(err)}`
            )
            continue
          }
        } else {
          let content: string
          try {
            content = fs.readFileSync(src.filePath, 'utf8')
          } catch (err) {
            warnings.push(
              `Could not read ${path.basename(src.filePath)}: ${err instanceof Error ? err.message : String(err)}`
            )
            continue
          }
          const parentDir = path.dirname(src.filePath)
          const grandParent = path.basename(path.dirname(parentDir)).toLowerCase()
          const sessionId =
            grandParent === 'message' ? path.basename(parentDir) : path.basename(src.filePath)
          const res = parseOpenCodeJsonFile(content, path.basename(src.filePath))
          skippedLines = res.skippedLines
          const map = new Map<string, ParsedUsageRecord[]>()
          if (res.records.length > 0) map.set(sessionId, res.records)
          packed = packOpenCodeRecordsBySession(map, recentCutoffMs)
        }

        nextCache.set(src.filePath, {
          mtimeMs: statInfo.mtimeMs,
          size: statInfo.size,
          skippedLines,
          packed
        })
        stats.filesUpdated++
        stats.skippedLines += skippedLines
        providerDirty = true
      }
    } else {
      for (const filePath of filePaths) {
        let stat: fs.Stats
        try {
          stat = fs.statSync(filePath)
        } catch {
          continue
        }

        const cached = prevCache.get(filePath)
        if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
          nextCache.set(filePath, cached)
          stats.filesFromCache++
          stats.skippedLines += cached.skippedLines
          continue
        }

        let content: string
        try {
          content = fs.readFileSync(filePath, 'utf8')
        } catch (err) {
          warnings.push(
            `Could not read ${path.basename(filePath)}: ${err instanceof Error ? err.message : String(err)}`
          )
          continue
        }

        let packed: string
        let skippedLines = 0
        if (provider === 'antigravity') {
          const res = parseAntigravityJsonl(content)
          skippedLines = res.skippedLines
          packed = packAggregatedRecords(res.records, recentCutoffMs)
        } else if (provider === 'codex') {
          const res = parseCodexJsonl(content)
          skippedLines = res.skippedLines
          packed = packAggregatedRecords(res.records, recentCutoffMs)
        } else if (provider === 'gemini') {
          const res = parseGeminiCliTranscript(content, path.basename(filePath))
          skippedLines = res.skippedLines
          packed = packAggregatedRecords(res.records, recentCutoffMs)
        } else {
          const res = parseClaudeJsonl(content, path.basename(filePath))
          skippedLines = res.skippedLines
          packed = packClaudeRecords(res.records)
        }

        nextCache.set(filePath, {
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          skippedLines,
          packed
        })
        stats.filesUpdated++
        stats.skippedLines += skippedLines
        providerDirty = true
      }
    }

    if (nextCache.size !== prevCache.size) {
      providerDirty = true
    }

    if (providerDirty) {
      const nextShardCount = await saveProviderCache(
        storage,
        provider,
        nextCache,
        index.shards[provider]
      )
      nextIndex.shards[provider] = nextShardCount
      indexDirty = true
    }

    if (provider === 'claude') {
      // Global cross-file deduplication by message.id / requestId
      const globalClaude = new Map<string, ParsedUsageRecord>()
      for (const entry of nextCache.values()) {
        unpackClaudeIntoGlobalMap(entry.packed, globalClaude)
      }
      for (const r of globalClaude.values()) {
        const date = formatLocalDate(r.timestampMs)
        addToDailyMap(dailyMap, date, 'claude', 'claude', r.model, r.tokens)
        if (r.timestampMs >= recentCutoffMs) {
          addToRecentMap(
            recentMap,
            Math.floor(r.timestampMs / 3_600_000) * 60,
            date,
            'claude',
            'claude',
            r.model,
            r.tokens
          )
        }
      }
    } else if (provider === 'opencode') {
      // Unpack in deterministic priority order: canonical opencode.db -> backups -> legacy JSON.
      const claimedSessions = new Set<string>()
      for (const src of openCodeSources) {
        const entry = nextCache.get(src.filePath)
        if (!entry) continue
        const fileSessions = new Set<string>()
        unpackOpenCodeWithOwnership(
          entry.packed,
          claimedSessions,
          fileSessions,
          recentCutoffMin,
          dailyMap,
          recentMap
        )
        for (const sid of fileSessions) claimedSessions.add(sid)
      }
    } else {
      for (const entry of nextCache.values()) {
        unpackAggregated(entry.packed, provider, recentCutoffMin, dailyMap, recentMap)
      }
    }
  }

  if (indexDirty) {
    await storage.set(CACHE_INDEX_KEY, JSON.stringify(nextIndex))
  }

  return {
    dailyBuckets: Array.from(dailyMap.values()),
    recentBuckets: Array.from(recentMap.values()),
    scanStats,
    warnings
  }
}
