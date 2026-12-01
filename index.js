/**
 * AI 施工队 — Host plugin (v3.8.1).
 *
 * One main model keeps the conversation; one or more worker models take dirty
 * work in separate sessions (`subagent` spawn: a fresh child that does not see
 * this conversation; never `subagent_fork` for worker duties).
 *
 * localBoost (default ON — Codex / Claude Code style minimal-overhead coding):
 *   1. Strict coding-tool ALLOWLIST (computed as dynamic `deny` over
 *      `tools.view(agent).restrictableNames`): strips all unrelated MCPs &
 *      non-coding plugins in unchecked workspaces (~110 tools -> 14 for
 *      workers, 28 for PM; saves ~23k–26k tokens per request).
 *   2. Workspace checkbox exclusion (`excludedWorkspaces`) + built-in safety
 *      net for 鱼娘 background sessions (`qq-chat*`, `bili-*`, `/surfcore/state`).
 *   3. Zero-bureaucracy prompt + auto same-model solo detection + lossless
 *      pre-compaction recall (`crew_recall`) + zero-token failed-retry/repetition/
 *      loop/stall watchdogs + foreground-priority time-sliced local GPU lease +
 *      frontend visual verification closure & dev-server port-probe guard.
 */

import z from '@deepseek-ai/schemastery'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { applyClaude } from './claude-merge.mjs'
import { attachCrossSessionMemory } from './memory-bridge.mjs'

export const name = 'ai-crew'
export const inject = ['tools', 'agentDefaultModel', 'systemPrompt']

const DEFAULT_MAIN = 'deepseek-official/deepseek-flash'

// Subagent circuit-breaker & stall-watchdog thresholds (zero-token local guards)
const MAX_TURN_STEPS = 200                  // Safety ceiling only; never cuts off normal 100+ step packages
const MAX_CONSECUTIVE_CMD_STEPS = 20        // Consecutive bash/web steps with 0 file edits -> spinning loop
const MAX_CONSECUTIVE_ERRORS = 6            // Consecutive tool errors -> stuck retry loop
const MAX_LOCAL_COMPACTIONS = 2             // Local-model checkpoints in one turn -> KV thrash guard
const LOCAL_CONTEXT_BREAK_RATIO = 0.90      // Local subagent safety-net soft break (above standard native trigger)
const CLOUD_CONTEXT_BREAK_TOKENS = 200000   // Cloud subagent soft break to prevent 400k+ runaway input bill
const REUSE_LOCAL_CONTEXT_RATIO = 0.55      // Block `send_message` reuse of an idle local child past 55% window
const REUSE_CLOUD_CONTEXT_TOKENS = 150000   // Block `send_message` reuse of an idle cloud child past 150k tokens
const MAX_IDENTICAL_TOOL_CALLS = 3          // 4th rapid identical tool+args call (no write in between) -> stop loop
const LONG_POLL_RESET_MS = 5000             // Identical calls taking >= 5s (legitimate polling) reset repetition guard
const MAIN_OVERFLOW_BRAKE_RATIO = 0.96      // Main-session emergency brake right before 400 context_length_exceeded
const STALL_LLM_TIMEOUT_MS = 5 * 60 * 1000  // 5 min with ZERO events while waiting for model -> true hang
const STALL_TOOL_TIMEOUT_MS = 12 * 60 * 1000 // 12 min while a long tool (e.g. mvn/deploy) is running -> hang
const WATCHDOG_INTERVAL_MS = 15 * 1000
const LOCAL_GPU_LEASE_MS = 6 * 60 * 1000       // 6-min time slice per foreground conversation when contended
const LOCAL_GPU_BG_LEASE_MS = 90 * 1000        // 90s time slice cap for background sessions when foreground waits
const LOCAL_GPU_IDLE_RELEASE_MS = 45 * 1000    // Release local GPU lease if holder stays idle >=45s between steps
const SELF_COMPACTION_MIN_MAX_TOKENS = 24000   // Minimum maxTokens for local/self compaction so thinking doesn't truncate summary

const MUTATING_TOOLS = new Set(['write', 'edit', 'apply_patch'])
const REPETITION_EXEMPT_TOOLS = new Set(['send_message', 'wait_agent', 'job_output', 'job_list'])
const LOOP_PRONE_TOOLS = new Set([
  'ops_bash', 'bash', 'pwsh', 'web_search', 'web_fetch',
  'mcp__web-search-safe__web_search', 'mcp__web-search-safe__web_fetch',
])
const SHELL_TOOLS = new Set(['bash', 'pwsh', 'ops_bash'])

const FRONTEND_VISUAL_RULE =
  '前端视觉收尾（仅页面/样式/布局/交互改动整包收尾做 1 次，禁每改几行就截）：优先复用本机已运行的预览端口（无则后台起 dev server）→ `impeccable shot <url> --viewport 375x812,1280x800 --out "$env:TEMP\\dsh-shot"`（禁 `--full` 长截图）→ `read_image` 目检无错位/溢出后立即删掉该临时截图目录；仅在涉及交互或疑似报错时再调 `chrome-devtools` 查控制台无红。'

const MEDIA_AND_PATH_RULE =
  '临时清理与贴图纪律：一次性脚本（`*.py`/`*.sh`/`*.cmd`）、测试日志与中间抓包统一放 `$env:TEMP\\dsh-tmp`（严禁散落工作区/项目根目录），收尾前必须删净本次自建的所有临时文件与目录（仅用户明确要保留的最终产物除外）；Markdown 贴本地图片/文件链接一律写相对工作区根目录路径（禁写 `cd` 后子目录路径，贴前确认存在）；多图目检先拼 1 张网格预览图只调 1 次 `read_image`，勿反复小步 bash 试错。'

// 11-29 用户点名: 省 token 把回复压成了黑话, 因果链都没了 —— 说话规矩提到跟视觉/清理纪律同级, 三种模式都注入。
const HUMAN_READABLE_RULE =
  '对人说话纪律（凡是给用户看的字都算，含汇报/报错/收尾）：先讲事情和因果，再讲结论，别只甩结论或缩写；术语、内部标识、自己起的外号第一次出现必须跟半句大白话解释（例："模板比对（拿一张按钮小图跟屏幕比像素）"、"d=30.7，门限 25，数值越大越不像"）；数字必须带含义（是谁的门限、什么单位、越大越好还是越差），不许让用户猜；笔记腔简写（"主刀""兜底""反证""误伤""压暗""放行""正好"）只写在 NOTES 和代码注释里，不许直接当回复；宁可多两句解释，也不许把因果链省到用户要反问。'

/**
 * Detect whether a work-order scope touches frontend files or web directories.
 * @param {string} scopeText
 * @returns {boolean}
 */
export function isFrontendScope(scopeText) {
  const text = String(scopeText || '').trim()
  if (!text) return false
  if (/\.(vue|jsx|tsx|css|scss|less|html|svelte)\b/i.test(text)) return true
  return /(?:^|[\s/\\,;，、])(?:user-web|admin-web|web|frontend|src[\\/](?:views|pages|components))(?:$|[\s/\\,;，、])/i.test(text)
}

/**
 * Minimal Codex / Claude Code style core coding tool allowlist for workers
 * (subagents, delegationDepth >= 1). Everything else — including any newly
 * installed MCP or utility plugin — is stripped automatically unless listed
 * in `extraAllowTools` or the workspace is checked in `excludedWorkspaces`.
 */
const WORKER_CORE_TOOLS = new Set([
  // File read / write / edit
  'read', 'write', 'edit', 'apply_patch', 'ops_inspect_local_file', 'read_image',
  // Code search
  'glob', 'grep', 'ops_glob', 'ops_grep',
  // Shell & background jobs
  'bash', 'pwsh', 'ops_bash', 'job_output', 'job_kill', 'job_list', 'working_directory',
  // Lightweight built-in web search/fetch (mcp__web-search-safe excluded here to avoid local Fake-IP SSRF failures)
  'web_search', 'web_fetch',
  // Reporting back to PM
  'send_message',
])

/**
 * Additional coordination tools allowed for the root/PM session
 * (delegationDepth === 0) on top of WORKER_CORE_TOOLS.
 */
const ROOT_EXTRA_TOOLS = new Set([
  'subagent', 'wait_agent', 'list_agents', 'list_subagent_models',
  'model_route', 'crew_employees', 'crew_order', 'crew_recall',
  'ask_user_question', 'todo_write', 'skill',
  'create_goal', 'get_goal', 'update_goal', 'exit_plan_mode',
])

export const Config = z.object({
  main: z.string().default(DEFAULT_MAIN).volatile(),
  followOuterMain: z.boolean().default(true).volatile(),
  workers: z.string().default('{}').volatile(),
  duties: z.string().default('{}').volatile(),
  efforts: z.string().default('{}').volatile(),
  skills: z.string().default('{}').volatile(),
  caps: z.string().default('{}').volatile(),
  scopes: z.string().default('{}').volatile(),
  names: z.string().default('{}').volatile(),
  contexts: z.string().default('{}').volatile(),
  // Per-worker max concurrent subagents, e.g. '{"w1":1,"w2":3}'.
  // Local models default to 1 (strict serial); cloud models default to 3.
  threads: z.string().default('{}').volatile(),
  // Main model compaction mode (UI dropdown), e.g. '{"main":"standard"}'.
  // Supported: "standard" | "aggressive" | "economy". Subagent lifecycle is decided by main + auto defaults.
  compactions: z.string().default('{}').volatile(),
  // Compaction summarizer model choice: "flash" (official 1M deepseek-flash) | "self" (current session model, pure local)
  summarizer: z.string().default('flash').volatile(),
  defaultWorker: z.string().default('').volatile(),
  // Optional Claude-like loop. Default false keeps auto-dispatch to workers.
  soloMain: z.boolean().default(false).volatile(),
  // Local-model & Codex/Claude-style fast coding switch (default ON).
  localBoost: z.boolean().default(true).volatile(),
  // Claude Code 提示词正文 + 工具描述改写（原 dsh-claude-preset 的能力）。
  // 关掉后回到 DSH 原生提示词与工具描述；改动要完全退出重开才生效。
  claudePrompt: z.boolean().default(true).volatile(),
  claudeTools: z.boolean().default(true).volatile(),
  // Optional extra tool names or prefixes to keep allowed in coding workspaces
  // (comma-separated, e.g. "remote,mcp__drawio"). Empty = strict minimal coding set.
  extraAllowTools: z.string().default('').volatile(),
  // Checked workspace paths excluded from tool pruning (retain ALL plugins/MCPs).
  excludedWorkspaces: z.string().default('[]').volatile(),
  // Workspace catalog synced from ~/.dsh/storages/workspace.json for panel checkboxes.
  knownWorkspaces: z.string().default('[]').volatile(),
  // Legacy fields kept so older profile files parse cleanly.
  pruneToolPrefixes: z.string().default('').volatile(),
  pruneAllowPaths: z.string().default('').volatile(),
})

const DESCRIPTION =
  'Return the model route for one duty. '
  + 'target="main" means the main model must do this duty itself — never delegate it to a subagent. '
  + 'A worker id means the duty runs on that worker model through `subagent` (spawn), which starts a fresh child '
  + 'session that does not see this conversation — never `subagent_fork` for worker duties. '
  + 'The route carries provider, model and, when configured, reasoningEffort — pass all of them to `subagent`. '
  + 'Configured duties: {duties}. Any other duty defaults to main. '
  + 'Set applyDefault=true to also make the chosen route the default model for new sessions.'

function toSelection(route, effort) {
  if (typeof route === 'string') {
    const at = route.indexOf('/')
    if (at <= 0) return { provider: route, model: '' }
    const selection = { provider: route.slice(0, at), model: route.slice(at + 1) }
    if (typeof effort === 'string' && effort !== '') selection.reasoningEffort = effort
    return selection
  }
  const selection = { provider: route.provider, model: route.model }
  if (route.reasoningEffort !== undefined && route.reasoningEffort !== '') {
    selection.reasoningEffort = route.reasoningEffort
  }
  return selection
}

function parseJson(raw) {
  if (raw && typeof raw === 'object') return raw
  if (typeof raw !== 'string' || raw.trim() === '') return {}
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function parseJsonArray(raw) {
  if (Array.isArray(raw)) return raw
  if (typeof raw !== 'string' || raw.trim() === '') return []
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function parseCsvList(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return []
  return raw
    .split(/[,，\n]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
}

function field(config, key) {
  const value = config?.[key]
  return value && typeof value.get === 'function' ? value.get() : value
}

function soloMainOf(config) {
  const value = field(config, 'soloMain')
  return value === true || value === 'true' || value === 1 || value === '1'
}

function followOuterMainOf(config) {
  const value = field(config, 'followOuterMain')
  if (value === undefined || value === null || value === '') return true
  return !(value === false || value === 'false' || value === 0 || value === '0')
}

function localBoostOf(config) {
  const value = field(config, 'localBoost')
  if (value === undefined || value === null || value === '') return true
  return !(value === false || value === 'false' || value === 0 || value === '0')
}

function summarizerOf(config) {
  return String(field(config, 'summarizer') || '').trim().toLowerCase() === 'self' ? 'self' : 'flash'
}

function standardHeadroomFor(summarizer) {
  // Anti-overflow cushion: 8K for cloud 1M flash (absorbs sudden tool-output jump before compaction);
  // 12K for self-compaction (absorbs tool jump + compaction prompt + summary output reservation).
  return summarizer === 'self' ? 12000 : 8000
}

function workersOf(config) {
  const workers = parseJson(field(config, 'workers'))
  const legacy = field(config, 'worker')
  if (legacy && typeof legacy === 'object') {
    return { worker: legacy, ...workers }
  }
  return workers
}

function isLocalModelRoute(route) {
  const s = typeof route === 'string'
    ? route
    : `${route?.provider || ''}/${route?.model || ''}`
  return /(?:^|[/:_-])(basalt|lm-studio|ollama|local|localhost|127\.0\.0\.1|strata)(?:[/:_-]|$)/i.test(s)
}

function defaultThreadsForRoute(route) {
  return isLocalModelRoute(route) ? 1 : 3
}

function clampThreads(raw, fallback) {
  const n = Number(raw)
  if (!Number.isFinite(n) || n < 1) return fallback
  return Math.max(1, Math.min(16, Math.floor(n)))
}

function routeKeyOf(route) {
  if (typeof route === 'string') return route.trim().toLowerCase()
  if (route && typeof route === 'object') {
    const p = String(route.provider || '').trim()
    const m = String(route.model || '').trim()
    return p && m ? `${p}/${m}`.toLowerCase() : (m || p).toLowerCase()
  }
  return ''
}

const MAIN_COMPACTION_MODES = new Set(['aggressive', 'standard', 'economy'])
const COMPACTION_MODES = new Set(['aggressive', 'standard', 'economy', 'fresh'])

function defaultMainCompactionModeForRoute() {
  return 'standard'
}

function thresholdRatioForMode(mode) {
  if (mode === 'aggressive') return 0.65
  if (mode === 'economy') return 0.50
  return 0.90
}

function defaultSubagentCompactionModeForRoute(route) {
  // Local workers default to aggressive (allow early native compaction + continuous work);
  // cloud workers default to fresh (fresh child per package, prevent token snowball).
  return isLocalModelRoute(route) ? 'aggressive' : 'fresh'
}

function normalizeMainCompactionMode(raw) {
  const s = String(raw || '').trim().toLowerCase()
  return MAIN_COMPACTION_MODES.has(s) ? s : defaultMainCompactionModeForRoute()
}

function normalizeSubagentCompactionMode(raw, route) {
  const s = String(raw || '').trim().toLowerCase()
  return COMPACTION_MODES.has(s) ? s : defaultSubagentCompactionModeForRoute(route)
}

function compactionMapOf(config) {
  const raw = parseJson(field(config, 'compactions'))
  const mainRoute = field(config, 'main')
  const out = {
    main: normalizeMainCompactionMode(raw.main, mainRoute),
  }
  const workers = workersOf(config)
  for (const [id, route] of Object.entries(workers)) {
    out[id] = normalizeSubagentCompactionMode(raw[id], route)
  }
  return out
}

function compactionModeForSession(config, workerId, routeKey) {
  const map = compactionMapOf(config)
  if (workerId && workerId !== 'main' && map[workerId]) return map[workerId]
  const norm = routeKeyOf(routeKey)
  if (norm) {
    const workers = workersOf(config)
    for (const [id, r] of Object.entries(workers)) {
      if (routeKeyOf(r) === norm) return map[id]
    }
  }
  return defaultSubagentCompactionModeForRoute(routeKey)
}

function compactionLabelZh(mode) {
  switch (mode) {
    case 'aggressive': return '积极压缩'
    case 'economy': return '省钱稳态'
    case 'fresh': return '换新不压'
    default: return '标准压缩'
  }
}

function canonicalJson(val) {
  if (val === null || typeof val !== 'object') return JSON.stringify(val)
  if (Array.isArray(val)) return `[${val.map(canonicalJson).join(',')}]`
  const keys = Object.keys(val).sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(val[k])}`).join(',')}}`
}

function threadsMapOf(config) {
  const workers = workersOf(config)
  const raw = parseJson(field(config, 'threads'))
  const out = {}
  for (const [id, route] of Object.entries(workers)) {
    out[id] = clampThreads(raw[id], defaultThreadsForRoute(route))
  }
  return out
}

function resolve(config, duty, mainOverride) {
  const workers = workersOf(config)
  const duties = parseJson(field(config, 'duties'))
  const caps = parseJson(field(config, 'caps'))
  const efforts = parseJson(field(config, 'efforts'))
  const configured = String(field(config, 'defaultWorker') ?? '').trim()
  const fallback = configured === ''
    ? 'main'
    : (configured === 'main' || workers[configured] ? configured : (Object.keys(workers)[0] ?? 'main'))

  const overrideRoute = typeof mainOverride === 'string'
    ? mainOverride
    : (mainOverride && typeof mainOverride.route === 'string' ? mainOverride.route : '')
  const overrideEffort = mainOverride && typeof mainOverride === 'object' && mainOverride.effort !== undefined
    ? mainOverride.effort
    : efforts.main
  const mainRoute = () => ({ target: 'main', route: toSelection(overrideRoute || field(config, 'main'), overrideEffort) })
  const workerRoute = (id) => ({ target: id, route: toSelection(workers[id], efforts[id]) })

  if (soloMainOf(config)) return mainRoute()

  const explicit = typeof duties[duty] === 'string' ? duties[duty] : ''
  if (explicit === 'main') return mainRoute()
  if (explicit && workers[explicit]) return workerRoute(explicit)

  for (const id of Object.keys(workers)) {
    const list = Array.isArray(caps[id]) ? caps[id] : []
    if (list.includes(duty)) return workerRoute(id)
  }

  if (fallback !== 'main' && workers[fallback]) return workerRoute(fallback)
  return mainRoute()
}

function normalizePath(p) {
  return String(p || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
    .toLowerCase()
}

/**
 * Whether an agent session should be excluded from strict tool allowlisting:
 *   1. Built-in safety net for 鱼娘 background sessions (`qq-chat*`, `bili-*`,
 *      `/surfcore/state`) so 鱼娘 never breaks.
 *   2. Exact or subtree match against user-checked `excludedWorkspaces` paths.
 */
function isExcludedSession(agent, excludedPaths) {
  const header = agent?.session?.header || {}
  const cwd = normalizePath(header.cwd)
  const id = String(agent?.id || header.id || '').toLowerCase()
  const preset = String(header.agentPreset || '').toLowerCase()

  if (preset.startsWith('qq-chat') || id.startsWith('bili-') || cwd.includes('/surfcore/state')) {
    return true
  }

  if (!cwd) return false
  for (const raw of excludedPaths) {
    const ex = normalizePath(raw)
    if (!ex) continue
    if (cwd === ex || cwd.startsWith(`${ex}/`)) return true
  }
  return false
}

function matchesAnyPrefix(toolName, prefixes) {
  const lower = String(toolName || '').toLowerCase()
  for (const p of prefixes) {
    if (!p) continue
    if (lower === p || lower.startsWith(`${p}__`) || lower.startsWith(`${p}_`) || lower.startsWith(p)) {
      return true
    }
  }
  return false
}

function isToolAllowed(toolName, isSubagent, extraAllowPrefixes) {
  if (toolName === 'run_code') return true
  if (WORKER_CORE_TOOLS.has(toolName)) return true
  if (!isSubagent && ROOT_EXTRA_TOOLS.has(toolName)) return true
  if (extraAllowPrefixes.length > 0 && matchesAnyPrefix(toolName, extraAllowPrefixes)) return true
  return false
}

function safeDispose(fn) {
  if (typeof fn !== 'function') return
  try { fn() } catch {}
}

function validPort(raw) {
  const n = Number(raw)
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : null
}

function extractPortFromText(text) {
  const s = String(text || '')
  if (!s) return null
  const patterns = [
    /--port(?:=|\s+)['"]?(\d{2,5})['"]?\b/i,
    /(?:^|\s)-p(?:=|\s+)['"]?(\d{2,5})['"]?\b/,
    /\$env:PORT\s*=\s*['"]?(\d{2,5})['"]?/i,
    /\bPORT\s*=\s*['"]?(\d{2,5})['"]?/i,
  ]
  for (const re of patterns) {
    const m = s.match(re)
    if (m) {
      const p = validPort(m[1])
      if (p) return p
    }
  }
  return null
}

function inferFrameworkFromText(text) {
  const s = String(text || '').toLowerCase()
  if (!s) return null
  if (/\bvite\b/.test(s)) return 'vite'
  if (/\bnext\b/.test(s)) return 'next'
  if (/\bnuxt\b/.test(s)) return 'nuxt'
  if (/\bwebpack(?:-dev-server)?\b/.test(s)) return 'webpack'
  if (/\buni\b/.test(s)) return 'uni'
  return null
}

function defaultPortForFramework(kind) {
  if (kind === 'vite') return 5173
  if (kind === 'next' || kind === 'nuxt') return 3000
  if (kind === 'webpack') return 8080
  return null
}

/**
 * Parse a shell command to detect whether it launches a frontend dev server.
 * Fails open (`null`) when an earlier segment in the same command stops/kills processes
 * (intentional restart) or when the command is build/test/lint/inspect rather than dev serve.
 */
export function parseDevServerCommand(commandText) {
  const raw = String(commandText || '').trim()
  if (!raw) return null

  const segments = raw
    .split(/(?:\r?\n|&&|\|\||;)+/)
    .map((s) => s.trim())
    .filter(Boolean)

  let currentDir = ''
  let envPort = null
  let killedBefore = false

  for (const seg of segments) {
    // Explicit process termination earlier in the same command indicates intentional restart.
    if (/\b(?:Stop-Process|taskkill|pkill|killall|stop-web)\b/i.test(seg) || /(?:^|\s)kill(?:\s|$)/i.test(seg)) {
      killedBefore = true
      continue
    }

    const cdMatch = seg.match(/^(?:cd|set-location|sl|push-location|pushd)\s+(?:\/d\s+)?['"]?([^'"&|;\r\n]+?)['"]?$/i)
    if (cdMatch) {
      const nextDir = cdMatch[1].trim()
      currentDir = currentDir ? path.join(currentDir, nextDir) : nextDir
      continue
    }

    const envAssignOnly = seg.match(/^(?:\$env:)?PORT\s*=\s*['"]?(\d{2,5})['"]?$/i)
    if (envAssignOnly) {
      const p = validPort(envAssignOnly[1])
      if (p) envPort = p
      continue
    }

    // Skip read/inspection commands referencing start-web or config files
    if (/^(?:cat|type|head|tail|more|less|grep|rg|select-string|get-content|ls|dir|curl(?:\.exe)?)\b/i.test(seg)) {
      continue
    }

    const segPort = extractPortFromText(seg) || envPort
    const dirMatch = seg.match(/(?:^|\s)(?:-C|--dir|--prefix)(?:=|\s+)['"]?([^\s'"]+)['"]?/i)
    const targetDir = dirMatch
      ? (currentDir ? path.join(currentDir, dirMatch[1].trim()) : dirMatch[1].trim())
      : currentDir

    // 1. Project helper script such as scripts/start-web.ps1
    const startWebMatch = seg.match(/(?:^|[\s"'&/\\])([^\s"'&]*start-web\.(?:ps1|sh|bat|cmd))\b/i)
    if (startWebMatch) {
      if (killedBefore) return null
      return {
        kind: 'start-web',
        scriptName: '',
        scriptPath: startWebMatch[1],
        explicitPort: segPort,
        targetDir,
        segment: seg,
      }
    }

    // 2. Package manager dev/serve script (pnpm/npm/yarn/bun)
    const pmMatch = seg.match(/(?:^|\s)(?:&\s*)?(?:pnpm|npm|yarn|bun)(?:\.cmd|\.exe)?\s+(.+)$/i)
    if (pmMatch) {
      let rest = pmMatch[1].trim()
      // Strip package-manager dir/filter flags so we accurately inspect the subcommand/script name
      rest = rest
        .replace(/(?:^|\s)(?:-C|--dir|--prefix|--filter)(?:=|\s+)(?:'[^']*'|"[^"]*"|\S+)/gi, ' ')
        .trim()
      const tokens = rest.split(/\s+/).filter((t) => t && !t.startsWith('-'))
      let sub = (tokens[0] || '').toLowerCase()
      if (sub === 'run' && tokens[1]) sub = tokens[1].toLowerCase()
      const isDevScript = /^(?:dev(?::[a-z0-9_-]+)?|serve|start:dev)$/i.test(sub)
      if (isDevScript) {
        if (killedBefore) return null
        return {
          kind: 'pm-dev',
          scriptName: sub,
          scriptPath: '',
          explicitPort: segPort,
          targetDir,
          segment: seg,
        }
      }
    }

    // 3. Direct vite / next / nuxt / uni / webpack invocations
    if (/(?:^|\s)(?:npx\s+|pnpm\s+exec\s+|bunx\s+)?vite(?:\.cmd|\.exe)?(?=\s|$)/i.test(seg)
      && !/\bvite\s+(?:build|optimize|preview)\b/i.test(seg)
      && !/(?:^|\s)(?:--version|-v|--help|-h)(?=\s|$)/i.test(seg)) {
      if (killedBefore) return null
      return {
        kind: 'vite',
        scriptName: '',
        scriptPath: '',
        explicitPort: segPort,
        targetDir,
        segment: seg,
      }
    }

    if (/(?:^|\s)(?:npx\s+|pnpm\s+exec\s+|bunx\s+)?next\s+dev(?=\s|$)/i.test(seg)) {
      if (killedBefore) return null
      return { kind: 'next', scriptName: '', scriptPath: '', explicitPort: segPort, targetDir, segment: seg }
    }

    if (/(?:^|\s)(?:npx\s+|pnpm\s+exec\s+|bunx\s+)?nuxt\s+dev(?=\s|$)/i.test(seg)) {
      if (killedBefore) return null
      return { kind: 'nuxt', scriptName: '', scriptPath: '', explicitPort: segPort, targetDir, segment: seg }
    }

    if (/(?:^|\s)(?:npx\s+|pnpm\s+exec\s+|bunx\s+)?uni(?:\s+dev)?(?=\s|$)/i.test(seg)
      && !/\buni\s+build\b/i.test(seg)
      && !/(?:^|\s)(?:--version|-v|--help|-h)(?=\s|$)/i.test(seg)) {
      if (killedBefore) return null
      return { kind: 'uni', scriptName: '', scriptPath: '', explicitPort: segPort, targetDir, segment: seg }
    }

    if (/(?:^|\s)(?:npx\s+|pnpm\s+exec\s+|bunx\s+)?(?:webpack\s+serve|webpack-dev-server)(?=\s|$)/i.test(seg)) {
      if (killedBefore) return null
      return { kind: 'webpack', scriptName: '', scriptPath: '', explicitPort: segPort, targetDir, segment: seg }
    }
  }

  return null
}

function readConfigPortFromDir(dir, kindHint) {
  if (!dir || !fs.existsSync(dir)) return null
  const configNames = kindHint === 'nuxt'
    ? ['nuxt.config.ts', 'nuxt.config.mjs', 'nuxt.config.js']
    : ['vite.config.ts', 'vite.config.mts', 'vite.config.js', 'vite.config.mjs', 'nuxt.config.ts', 'nuxt.config.mjs', 'nuxt.config.js']

  for (const fname of configNames) {
    const fp = path.join(dir, fname)
    if (!fs.existsSync(fp)) continue
    try {
      const content = fs.readFileSync(fp, 'utf8')
      const m = content.match(/\bserver\s*:\s*\{[\s\S]*?\bport\s*:\s*(?:Number\([^)]*\)\s*\|\|\s*)?(\d{2,5})\b/)
      if (m) {
        const p = validPort(m[1])
        if (p) return p
      }
    } catch {}
  }
  return null
}

function readPackageDevDetails(dir, scriptName) {
  if (!dir) return { port: null, framework: null, followDir: '' }
  const pkgPath = path.join(dir, 'package.json')
  if (!fs.existsSync(pkgPath)) return { port: null, framework: null, followDir: '' }
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
    const scriptText = String(pkg?.scripts?.[scriptName || 'dev'] || '')
    const scriptPort = extractPortFromText(scriptText)
    let framework = inferFrameworkFromText(scriptText)
    if (!framework) {
      const allDeps = { ...(pkg?.dependencies || {}), ...(pkg?.devDependencies || {}) }
      if (allDeps.vite) framework = 'vite'
      else if (allDeps.next) framework = 'next'
      else if (allDeps.nuxt) framework = 'nuxt'
      else if (allDeps['webpack-dev-server']) framework = 'webpack'
    }
    const dirMatch = scriptText.match(/(?:^|\s)(?:-C|--dir|--prefix)(?:=|\s+)['"]?([^\s'"]+)['"]?/i)
    const followDir = dirMatch ? path.resolve(dir, dirMatch[1].trim()) : ''
    return { port: scriptPort, framework, followDir }
  } catch {
    return { port: null, framework: null, followDir: '' }
  }
}

/**
 * Resolve the target TCP port for a parsed dev-server command strictly in 3 tiers:
 *   1. CLI flag (`--port`, `-p`, `PORT=`) -> source `'cli'`
 *   2. Project config (`start-web.*`, `package.json`, `vite.config.*` / `nuxt.config.*`) -> source `'config'`
 *   3. Single unambiguous framework default (`vite`->5173, `next`/`nuxt`->3000, `webpack`->8080) -> source `'default'`
 * Never guesses multiple unrelated ports.
 */
export function resolveDevServerPort(parsed, sessionCwd) {
  if (!parsed) return null
  if (validPort(parsed.explicitPort)) {
    return { port: parsed.explicitPort, source: 'cli' }
  }

  const baseCwd = String(sessionCwd || '').trim()
  const workDir = parsed.targetDir
    ? (baseCwd ? path.resolve(baseCwd, parsed.targetDir) : path.resolve(parsed.targetDir))
    : baseCwd

  if (parsed.kind === 'start-web' && workDir) {
    const candidates = []
    if (parsed.scriptPath) candidates.push(path.resolve(workDir, parsed.scriptPath))
    for (const ext of ['ps1', 'sh', 'bat', 'cmd']) {
      candidates.push(path.join(workDir, `start-web.${ext}`))
      candidates.push(path.join(workDir, 'scripts', `start-web.${ext}`))
    }
    for (const fp of candidates) {
      if (!fs.existsSync(fp)) continue
      try {
        const txt = fs.readFileSync(fp, 'utf8')
        const directPort = extractPortFromText(txt)
        if (directPort) return { port: directPort, source: 'config' }
        const urlMatch = txt.match(/(?:localhost|127\.0\.0\.1):(\d{2,5})\b/i)
        if (urlMatch) {
          const p = validPort(urlMatch[1])
          if (p) return { port: p, source: 'config' }
        }
      } catch {}
    }
  }

  let detectedFramework = parsed.kind === 'pm-dev' ? null : parsed.kind
  if (workDir) {
    const pkgInfo = readPackageDevDetails(workDir, parsed.scriptName || 'dev')
    if (pkgInfo.port) return { port: pkgInfo.port, source: 'config' }
    if (!detectedFramework && pkgInfo.framework) detectedFramework = pkgInfo.framework

    const cfgPort = readConfigPortFromDir(workDir, detectedFramework)
    if (cfgPort) return { port: cfgPort, source: 'config' }

    if (pkgInfo.followDir) {
      const subPkg = readPackageDevDetails(pkgInfo.followDir, 'dev')
      if (subPkg.port) return { port: subPkg.port, source: 'config' }
      if (!detectedFramework && subPkg.framework) detectedFramework = subPkg.framework
      const subCfgPort = readConfigPortFromDir(pkgInfo.followDir, detectedFramework)
      if (subCfgPort) return { port: subCfgPort, source: 'config' }
    }
  }

  const defPort = defaultPortForFramework(detectedFramework)
  if (defPort) return { port: defPort, source: 'default' }
  return null
}

/**
 * Probe whether `127.0.0.1:port` or `[::1]:port` is actively accepting TCP connections.
 */
export function isLocalPortListening(port, timeoutMs = 250) {
  const targetPort = validPort(port)
  if (!targetPort) return Promise.resolve(false)

  return new Promise((resolve) => {
    const hosts = ['127.0.0.1', '::1']
    const sockets = []
    let settled = false
    let failedCount = 0

    const finish = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      for (const s of sockets) {
        try { s.destroy() } catch {}
      }
      resolve(result)
    }

    const timer = setTimeout(() => finish(false), timeoutMs)
    if (typeof timer.unref === 'function') timer.unref()

    for (const host of hosts) {
      const sock = net.createConnection({ host, port: targetPort })
      sockets.push(sock)
      sock.once('connect', () => finish(true))
      sock.once('error', () => {
        try { sock.destroy() } catch {}
        failedCount += 1
        if (failedCount >= hosts.length) finish(false)
      })
    }
  })
}

/**
 * Hard pre-execute guard preventing blind duplicate frontend dev-server spawns when
 * the resolved local port is already LISTENing. Respects `excludedWorkspaces`.
 */
export async function checkDevServerPortGuard(exec, excludedPaths = [], probeFn = isLocalPortListening) {
  try {
    if (!SHELL_TOOLS.has(String(exec?.name || ''))) return ''
    if (isExcludedSession(exec?.agent, excludedPaths)) return ''

    const args = exec?.arguments && typeof exec.arguments === 'object' ? exec.arguments : {}
    const commandText = String(args.command ?? args.cmd ?? args.script ?? '')
    const sessionCwd = String(
      args.cwd
      || args.workdir
      || exec?.agent?.workingDirectory
      || exec?.agent?.cwd
      || exec?.agent?.session?.cwd
      || exec?.agent?.session?.header?.cwd
      || '',
    )

    const parsed = parseDevServerCommand(commandText)
    if (!parsed) return ''

    const resolved = resolveDevServerPort(parsed, sessionCwd)
    if (!resolved) return ''

    const listening = await probeFn(resolved.port)
    if (!listening) return ''

    const sourceLabel = resolved.source === 'cli' ? '命令参数' : (resolved.source === 'config' ? '项目配置' : '框架默认')
    return `本机端口 ${resolved.port}（来源：${sourceLabel}）已有服务正在 LISTEN，已拦截重复启动。请先确认它是不是当前项目的前端预览（例如 curl http://localhost:${resolved.port}）：若是，请直接复用热更新，勿重起；若被其他项目占用，请显式指定新端口（如加 --port <新端口>）后重试。`
  } catch {
    return ''
  }
}

export function apply(ctx, config) {
  const duties = parseJson(field(config, 'duties'))
  const dutyText = Object.entries(duties).map(([duty, target]) => `${duty}->${target}`).join(', ') || '(none)'
  const efforts = parseJson(field(config, 'efforts'))

  let latestRootMainRoute = ''
  let latestRootMainEffort = ''

  const effectiveMainRoute = (agent = null) => {
    const fallback = String(field(config, 'main') || '').trim()
    if (!followOuterMainOf(config)) return fallback
    if (agent && !isSubagentSession(agent)) {
      const active = String(detectAgentModel(agent) || '').trim()
      if (active) return active
    }
    return latestRootMainRoute || fallback
  }

  ctx.effect(() => {
    if (followOuterMainOf(config)) return
    try {
      void ctx.agentDefaultModel.saveSelection(toSelection(field(config, 'main'), efforts.main)).catch(() => {})
    } catch {}
  })

  // ---------- Global compaction-basic preset injector (covers preset-standard AND legacy cordis sessions!) ----------
  // Ensures every preset's `compaction-basic` uses `deepseek-official/deepseek-flash` for summarization
  // (so a >192K local Basalt session can still `/compact` via 1M flash instead of 400-crashing on Basalt!)
  // and inherits thresholdRatio=0.95 + per-model headroomTokens matching the user's selected mode.
  const BUILTIN_WINDOWS = {
    'deepseek-account/deepseek-flash': { contextWindow: 1048576, maxTokens: 256000 },
    'deepseek-official/deepseek-flash': { contextWindow: 1048576, maxTokens: 256000 },
    'deepseek-account/deepseek-reasoner': { contextWindow: 131072, maxTokens: 65536 },
    'deepseek-official/deepseek-reasoner': { contextWindow: 131072, maxTokens: 65536 },
    'deepseek-account/deepseek-chat': { contextWindow: 131072, maxTokens: 8192 },
    'deepseek-official/deepseek-chat': { contextWindow: 131072, maxTokens: 8192 },
    'magpie/basalt/iq3_s': { contextWindow: 192000, maxTokens: 24000 },
    'magpie/strata/swift-iq3_s': { contextWindow: 256000, maxTokens: 16000 },
    'magpie/qnaigc/qiniu/conatus-free': { contextWindow: 1000000, maxTokens: 16000 },
    'magpie-responses/deepseek/deepseek-flash': { contextWindow: 1048576, maxTokens: 393216 },
    'magpie-responses/openai/gpt-5-codex': { contextWindow: 272000, maxTokens: 70464 },
    'magpie-responses/codex/gpt-6-luna': { contextWindow: 272000, maxTokens: 70464 },
    'magpie-responses/codex/gpt-5.6-luna': { contextWindow: 272000, maxTokens: 70464 },
    'magpie-responses/codex/gpt-5.6-terra': { contextWindow: 272000, maxTokens: 70464 },
  }

  // Track real runtime contextWindow/maxTokens reported by llm-pi-ai config, ctx.llm, or request/context
  // so changing a model window (e.g. Basalt 192K -> 128K or 160K) never triggers stale headroom math.
  const liveModelWindows = new Map()
  const recordModelWindow = (routeKey, contextWindow, maxTokens) => {
    const key = String(routeKey || '').trim().toLowerCase()
    if (!key) return
    const cw = Number(contextWindow)
    const mt = Number(maxTokens)
    const validCw = Number.isFinite(cw) && cw > 0 ? Math.floor(cw) : 0
    const validMt = Number.isFinite(mt) && mt > 0 ? Math.floor(mt) : 0
    if (!validCw && !validMt) return
    const prev = liveModelWindows.get(key) || {}
    liveModelWindows.set(key, {
      ...(prev.contextWindow ? { contextWindow: prev.contextWindow } : {}),
      ...(prev.maxTokens ? { maxTokens: prev.maxTokens } : {}),
      ...(validCw ? { contextWindow: validCw } : {}),
      ...(validMt ? { maxTokens: validMt } : {}),
    })
  }

  const resolveModelWindow = (routeStr) => {
    const key = routeKeyOf(routeStr)
    if (!key) return { cw: 0, mt: 0 }
    const live = liveModelWindows.get(key) || {}
    const builtin = BUILTIN_WINDOWS[key] || {}
    return {
      cw: live.contextWindow || builtin.contextWindow || 0,
      mt: live.maxTokens || builtin.maxTokens || 0,
    }
  }

  const buildLiveModelPolicies = (existingPolicies, summarizer, mainMode) => {
    const byKey = new Map()
    const baseHeadroom = standardHeadroomFor(summarizer)
    const liveWorkers = workersOf(config)
    const mainRoute = effectiveMainRoute()

    const upsertCleaned = (rawPolicy) => {
      const provider = String(rawPolicy?.provider || '').trim()
      const model = String(rawPolicy?.model || '').trim()
      if (!provider || !model) return
      const key = `${provider}/${model}`.toLowerCase()
      const copy = { ...rawPolicy, provider, model }
      // Strip stale hardcoded headroom/ratio overrides so every model scales cleanly
      // from native `thresholdRatio` + `baseHeadroom` (no local/cloud split).
      delete copy.headroomTokens
      delete copy.thresholdRatio
      if (summarizer === 'flash') {
        copy.summarizationProvider = 'deepseek-official'
        copy.summarizationModel = 'deepseek-flash'
      } else {
        delete copy.summarizationProvider
        delete copy.summarizationModel
        if (copy.maxTokens !== undefined && Number(copy.maxTokens) < SELF_COMPACTION_MIN_MAX_TOKENS) {
          delete copy.maxTokens
        }
      }
      if (mainMode === 'economy') {
        const win = resolveModelWindow(key)
        if (win.cw > 500000) {
          const mt = win.mt || 16000
          copy.headroomTokens = Math.max(baseHeadroom, win.cw - mt - 250000)
        }
      }
      byKey.set(key, copy)
    }

    if (Array.isArray(existingPolicies)) {
      for (const p of existingPolicies) upsertCleaned(p)
    }
    const ensureRoute = (routeStr) => {
      const s = String(routeStr || '').trim()
      const at = s.indexOf('/')
      if (at <= 0) return
      const provider = s.slice(0, at)
      const model = s.slice(at + 1)
      const key = `${provider}/${model}`.toLowerCase()
      if (!byKey.has(key)) upsertCleaned({ provider, model })
    }
    if (mainMode === 'economy') {
      if (mainRoute) ensureRoute(mainRoute)
      for (const route of Object.values(liveWorkers)) ensureRoute(route)
    }
    return [...byKey.values()]
  }

  // Track which models explicitly support 'low' reasoningEffort so compaction calls
  // can automatically save thinking tokens without risking UNSUPPORTED_REASONING_EFFORT.
  const modelSupportedEfforts = new Map()
  const recordEfforts = (routeKey, effortIds) => {
    const key = String(routeKey || '').trim().toLowerCase()
    if (!key || !effortIds) return
    const set = new Set()
    for (const id of effortIds) {
      const val = String(id || '').trim().toLowerCase()
      if (val) set.add(val)
    }
    if (set.size > 0) modelSupportedEfforts.set(key, set)
  }

  const collectProvidersEfforts = (providers) => {
    if (!providers || typeof providers !== 'object') return
    for (const [providerId, provCfg] of Object.entries(providers)) {
      if (!provCfg || !Array.isArray(provCfg.models)) continue
      for (const m of provCfg.models) {
        if (!m?.id) continue
        const rKey = `${providerId}/${m.id}`
        recordModelWindow(rKey, m.contextWindow, m.maxTokens)
        if (m.reasoningEfforts && typeof m.reasoningEfforts === 'object') {
          recordEfforts(rKey, Object.keys(m.reasoningEfforts))
        }
      }
    }
  }

  const collectEffortsFromConfig = (node) => {
    if (!node || typeof node !== 'object') return
    collectProvidersEfforts(node.providers)
    if (node.config && typeof node.config === 'object') {
      if (Array.isArray(node.config)) {
        for (const item of node.config) collectEffortsFromConfig(item)
      } else {
        collectEffortsFromConfig(node.config)
      }
    }
    if (Array.isArray(node.plugins)) {
      for (const row of node.plugins) collectEffortsFromConfig(row)
    }
  }

  const refreshModelEffortsFromLlm = async (llmSvc) => {
    try {
      if (!llmSvc || typeof llmSvc.listProviders !== 'function' || typeof llmSvc.listModels !== 'function') return
      const providers = await llmSvc.listProviders()
      if (!Array.isArray(providers)) return
      for (const p of providers) {
        try {
          const models = await llmSvc.listModels(p)
          if (!Array.isArray(models)) continue
          for (const m of models) {
            if (!m?.id) continue
            const rKey = `${p}/${m.id}`.toLowerCase()
            const rawEfforts = m.reasoning?.efforts
            if (Array.isArray(rawEfforts) && rawEfforts.length > 0) {
              recordEfforts(rKey, rawEfforts.map((e) => (typeof e === 'string' ? e : e?.id)))
            }
            if ((!modelSupportedEfforts.has(rKey) || !liveModelWindows.has(rKey)) && typeof llmSvc.resolveModelInfo === 'function') {
              try {
                const info = await llmSvc.resolveModelInfo(p, m.id)
                if (info) {
                  recordModelWindow(rKey, info.context?.contextWindow, info.defaultMaxTokens)
                  const resolvedEfforts = info.reasoning?.efforts
                  if (Array.isArray(resolvedEfforts) && resolvedEfforts.length > 0) {
                    recordEfforts(rKey, resolvedEfforts.map((e) => (typeof e === 'string' ? e : e?.id)))
                  }
                }
              } catch { /* ignore per-model lookup errors */ }
            }
          }
        } catch { /* ignore per-provider catalog errors */ }
      }
    } catch { /* best-effort only */ }
  }

  const patchCompactionRows = (rows) => {
    const summarizer = summarizerOf(config)
    const mainMode = compactionMapOf(config).main
    const baseHeadroom = standardHeadroomFor(summarizer)
    const thresholdRatio = thresholdRatioForMode(mainMode)
    return rows.map((row) => {
      if (!row || typeof row !== 'object') return row
      if (row.name === '@deepseek-ai/dsh-compaction-basic') {
        const prevCfg = row.config && typeof row.config === 'object' ? { ...row.config } : {}
        if (summarizer === 'flash') {
          prevCfg.summarizationProvider = 'deepseek-official'
          prevCfg.summarizationModel = 'deepseek-flash'
        } else {
          delete prevCfg.summarizationProvider
          delete prevCfg.summarizationModel
          prevCfg.maxTokens = Math.max(Number(prevCfg.maxTokens) || 0, SELF_COMPACTION_MIN_MAX_TOKENS)
        }
        return {
          ...row,
          config: {
            ...prevCfg,
            headroomTokens: baseHeadroom,
            thresholdRatio,
            modelPolicies: buildLiveModelPolicies(prevCfg.modelPolicies, summarizer, mainMode),
          },
        }
      }
      if (row.name === '@deepseek-ai/dsh-compaction-tool-result-pruner') {
        const prevCfg = row.config && typeof row.config === 'object' ? row.config : {}
        return {
          ...row,
          config: {
            ...prevCfg,
            thresholdChars: 6144,
            headChars: 2560,
            tailChars: 1536,
          },
        }
      }
      if (row.group && Array.isArray(row.config)) {
        return { ...row, config: patchCompactionRows(row.config) }
      }
      return row
    })
  }

  try {
    ctx.on('internal/config', function (_raw, next) {
      const resolved = next()
      try {
        collectEffortsFromConfig(resolved)
        if (!resolved || typeof resolved !== 'object' || !Array.isArray(resolved.plugins)) return resolved
        const hasTarget = (rows) => rows.some((r) => r && typeof r === 'object' && (
          r.name === '@deepseek-ai/dsh-compaction-basic'
          || r.name === '@deepseek-ai/dsh-compaction-tool-result-pruner'
          || (r.group && Array.isArray(r.config) && hasTarget(r.config))
        ))
        if (!hasTarget(resolved.plugins)) return resolved
        return { ...resolved, plugins: patchCompactionRows(resolved.plugins) }
      } catch {
        return resolved
      }
    }, { global: true })
  } catch { /* host without internal/config */ }

  try {
    const initLlm = typeof ctx.get === 'function' ? ctx.get('llm') : ctx.llm
    if (initLlm) void refreshModelEffortsFromLlm(initLlm)
    if (typeof ctx.inject === 'function') {
      ctx.inject(['llm'], (c) => { void refreshModelEffortsFromLlm(c?.llm) })
    }
    ctx.on('llm/adapters-updated', () => {
      const svc = (typeof ctx.get === 'function' ? ctx.get('llm') : undefined) || ctx.llm
      void refreshModelEffortsFromLlm(svc)
    })
  } catch { /* host without llm service */ }

  try {
    ctx.on('llm/stream', (options, next) => {
      try {
        if (
          options
          && options.purpose === 'compaction'
          && !Object.isFrozen(options)
        ) {
          const rKey = routeKeyOf(options)
          const supported = rKey ? modelSupportedEfforts.get(rKey) : undefined
          if (supported && supported.has('low')) {
            options.reasoningEffort = 'low'
          }
          if (Number(options.maxTokens) > 0 && Number(options.maxTokens) < SELF_COMPACTION_MIN_MAX_TOKENS) {
            options.maxTokens = SELF_COMPACTION_MIN_MAX_TOKENS
          }
        }
      } catch { /* never block compaction stream */ }
      return next()
    }, { global: true })
  } catch { /* host without llm/stream */ }

  // ---------- Runtime subagent context-watermark, concurrency, repetition & cache tracker ----------
  const sessionStats = new Map()
  // Per-session identical-tool-call repetition guard (both main & subagents, zero tokens)
  // sessionId -> { lastSig, count, lastStartedAt, lastDurationMs }
  const sessionRepetition = new Map()
  // Map of child alias name (e.g. "w1" or custom subagent name) -> latest sessionId, for `send_message` reuse guard
  const subagentNameToId = new Map()
  // Active running turns per subagent sessionId:
  // { sessionId, parentSession, cwd, routeKey, workerId, startedAt, lastActivityAt,
  //   turnSteps, consecutiveCmdSteps, consecutiveErrors, turnCompactions, stepHasWrite,
  //   stepHasLoopTool, inFlightTools, trippedReason, lastToolName }
  const runningSubagents = new Map()
  // Short-lived pre-execute reservations before the child's first turn/start arrives
  // callId -> { routeKey, workerId, aliasName, createdAt }
  const pendingSpawns = new Map()
  const PENDING_TTL_MS = 15000

  // ---------- Cross-conversation foreground-priority time-sliced GPU lease for 1-thread local models ----------
  // Prevents two top-level sessions (or coding + bili/agents) from ping-ponging a single
  // local KV-cache slot every step. Foreground coding sessions preempt queued background sessions
  // and get up to 6 min; background sessions (`/surfcore/state` etc.) yield to waiting foreground
  // sessions after 90s; anyone releases immediately on turn/end, idle gap >=45s, or disposal.
  // routeKey -> { holderSid, holderIsBg, leaseStartedAt, lastTouchedAt, inFlightReqs, inFlightTools, waiters: [] }
  const localGpuLeases = new Map()
  // sid -> routeKey (fast lookup on turn/step/tool events & error cleanup)
  const sessionLeaseRoute = new Map()

  const isBackgroundLeaseSession = (agent) => {
    if (!agent) return false
    const excludedPaths = parseJsonArray(field(config, 'excludedWorkspaces'))
      .map((x) => (typeof x === 'string' ? x : x?.path))
      .filter(Boolean)
    return isExcludedSession(agent, excludedPaths)
  }

  const isSingleThreadLocalRoute = (routeKey) => {
    if (!routeKey || !isLocalModelRoute(routeKey)) return false
    const liveWorkers = workersOf(config)
    const threadsMap = threadsMapOf(config)
    const matchedIds = Object.entries(liveWorkers)
      .filter(([, r]) => routeKeyOf(r) === routeKey)
      .map(([id]) => id)
    if (matchedIds.length === 0) return true
    const sumThreads = matchedIds.reduce((sum, id) => sum + (threadsMap[id] || 1), 0)
    return sumThreads <= 1
  }

  const getOrCreateLease = (routeKey) => {
    let lease = localGpuLeases.get(routeKey)
    if (!lease) {
      lease = {
        holderSid: '',
        holderIsBg: false,
        leaseStartedAt: 0,
        lastTouchedAt: 0,
        inFlightReqs: 0,
        inFlightTools: 0,
        waiters: [],
      }
      localGpuLeases.set(routeKey, lease)
    }
    return lease
  }

  const effectiveLeaseLimitMs = (lease) => (
    lease.holderIsBg && lease.waiters.some((w) => !w.isBg && !w.signal?.aborted)
      ? LOCAL_GPU_BG_LEASE_MS
      : LOCAL_GPU_LEASE_MS
  )

  const handoverOrReleaseLease = (routeKey, forceRelease = false) => {
    const lease = localGpuLeases.get(routeKey)
    if (!lease) return
    const now = Date.now()
    while (lease.waiters.length > 0 && lease.waiters[0].signal?.aborted) {
      const dead = lease.waiters.shift()
      dead.cleanup?.()
    }
    if (lease.waiters.length > 0) {
      const nextWaiter = lease.waiters.shift()
      nextWaiter.cleanup?.()
      lease.holderSid = nextWaiter.sid
      lease.holderIsBg = Boolean(nextWaiter.isBg)
      lease.leaseStartedAt = now
      lease.lastTouchedAt = now
      lease.inFlightReqs = 0
      lease.inFlightTools = 0
      sessionLeaseRoute.set(nextWaiter.sid, routeKey)
      nextWaiter.resolve()
      return
    }
    if (forceRelease) {
      lease.holderSid = ''
      lease.holderIsBg = false
      lease.inFlightReqs = 0
      lease.inFlightTools = 0
    }
  }

  const removeWaiterBySid = (sid) => {
    for (const lease of localGpuLeases.values()) {
      for (let i = lease.waiters.length - 1; i >= 0; i--) {
        if (lease.waiters[i].sid === sid) {
          const [w] = lease.waiters.splice(i, 1)
          w.cleanup?.()
        }
      }
    }
  }

  const releaseSessionLease = (sid) => {
    if (!sid) return
    removeWaiterBySid(sid)
    const rKey = sessionLeaseRoute.get(sid)
    if (rKey) {
      const lease = localGpuLeases.get(rKey)
      if (lease && lease.holderSid === sid) {
        handoverOrReleaseLease(rKey, true)
      }
      sessionLeaseRoute.delete(sid)
    }
    for (const [routeKey, lease] of localGpuLeases.entries()) {
      if (lease.holderSid === sid) {
        handoverOrReleaseLease(routeKey, true)
      }
    }
  }

  const waitForLeaseSlot = (lease, sid, isBg, signal) => new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason || new Error('Aborted while waiting for local GPU lease'))
      return
    }
    const waiter = { sid, isBg: Boolean(isBg), resolve, reject, signal, cleanup: null }
    if (signal && typeof signal.addEventListener === 'function') {
      const onAbort = () => {
        const idx = lease.waiters.indexOf(waiter)
        if (idx !== -1) lease.waiters.splice(idx, 1)
        waiter.cleanup?.()
        reject(signal.reason || new Error('Aborted while waiting for local GPU lease'))
      }
      signal.addEventListener('abort', onAbort, { once: true })
      waiter.cleanup = () => {
        try { signal.removeEventListener('abort', onAbort) } catch {}
      }
    }
    if (!waiter.isBg) {
      // Foreground coding sessions jump ahead of queued background sessions (FIFO within same tier)
      const firstBgIdx = lease.waiters.findIndex((w) => w.isBg)
      if (firstBgIdx !== -1) {
        lease.waiters.splice(firstBgIdx, 0, waiter)
        return
      }
    }
    lease.waiters.push(waiter)
  })

  const acquireLocalGpuLease = async (routeKey, sid, isBg, signal) => {
    const lease = getOrCreateLease(routeKey)
    // Prune dead waiters first so priority & empty checks are accurate
    for (let i = lease.waiters.length - 1; i >= 0; i--) {
      if (lease.waiters[i].signal?.aborted) {
        const [dead] = lease.waiters.splice(i, 1)
        dead.cleanup?.()
      }
    }
    const now = Date.now()
    sessionLeaseRoute.set(sid, routeKey)

    if (!lease.holderSid || lease.holderSid === sid) {
      const limitMs = effectiveLeaseLimitMs(lease)
      if (lease.holderSid === sid && lease.waiters.length > 0 && now - lease.leaseStartedAt >= limitMs) {
        // Time slice expired and another conversation is waiting: hand off GPU and enqueue self
        handoverOrReleaseLease(routeKey, false)
        await waitForLeaseSlot(lease, sid, isBg, signal)
      } else {
        if (!lease.holderSid) lease.leaseStartedAt = now
        lease.holderSid = sid
        lease.holderIsBg = Boolean(isBg)
        lease.lastTouchedAt = now
      }
      return lease
    }

    // Held by another conversation: reclaim immediately if idle >=45s, slice expired with no waiting peers,
    // or a background holder has already exceeded 90s when a foreground coding session arrives.
    const hasSameOrHigherWaiter = isBg ? lease.waiters.length > 0 : lease.waiters.some((w) => !w.isBg)
    const limitMs = effectiveLeaseLimitMs(lease)
    const bgPreemptedByFg = !isBg && lease.holderIsBg && (now - lease.leaseStartedAt >= LOCAL_GPU_BG_LEASE_MS)
    const holderIdleTooLong = lease.inFlightReqs <= 0 && lease.inFlightTools <= 0 && (now - lease.lastTouchedAt >= LOCAL_GPU_IDLE_RELEASE_MS)
    const sliceExpired = lease.inFlightReqs <= 0 && (now - lease.leaseStartedAt >= limitMs)
    if (!hasSameOrHigherWaiter && lease.inFlightReqs <= 0 && (bgPreemptedByFg || holderIdleTooLong || sliceExpired)) {
      lease.holderSid = sid
      lease.holderIsBg = Boolean(isBg)
      lease.leaseStartedAt = now
      lease.lastTouchedAt = now
      lease.inFlightReqs = 0
      lease.inFlightTools = 0
      return lease
    }

    await waitForLeaseSlot(lease, sid, isBg, signal)
    return lease
  }

  ctx.on('agent/request', async (payload, next) => {
    const cfg = await next()
    try {
      const routeKey = routeKeyOf(cfg)
      const sid = payload?.agent?.id || payload?.agent?.session?.header?.id
      if (!sid || !isSingleThreadLocalRoute(routeKey)) return cfg
      const isBg = isBackgroundLeaseSession(payload?.agent)
      const lease = await acquireLocalGpuLease(routeKey, sid, isBg, payload?.signal)
      lease.inFlightReqs += 1
      lease.lastTouchedAt = Date.now()
    } catch (err) {
      if (payload?.signal?.aborted) throw err
      // Fail open on unexpected host metadata errors so legitimate requests never hang
    }
    return cfg
  })

  /**
   * Detect an agent's true active model even right after a DSH restart/resume
   * before any new session/event has been emitted, by scanning persisted
   * `agent.session.events` from the tail.
   */
  const detectAgentModel = (agent) => {
    const id = agent?.id || agent?.session?.header?.id
    const cached = id ? sessionStats.get(id)?.model : ''
    if (cached) return cached

    const events = agent?.session?.events
    if (Array.isArray(events) && events.length > 0) {
      for (let i = events.length - 1; i >= 0; i--) {
        const ev = events[i]
        if (!ev) continue
        if (ev.type === 'request/header') {
          const cfg = ev.data?.header?.config
          if (cfg?.model) return cfg.provider ? `${cfg.provider}/${cfg.model}` : String(cfg.model)
        } else if (ev.type === 'request/context' || ev.type === 'model/selection') {
          const d = ev.data?.selection || ev.data
          if (d?.model) return d.provider ? `${d.provider}/${d.model}` : String(d.model)
        }
      }
    }
    return ''
  }

  /** Inspect a session's latest token/compaction stats (hydrating from persisted events if resumed). */
  const inspectSessionWatermark = (sessionOrAgent) => {
    const session = sessionOrAgent?.session || sessionOrAgent
    const id = session?.header?.id || sessionOrAgent?.id
    if (!id) return null
    const existing = sessionStats.get(id)
    if (existing && (existing.totalTokens > 0 || existing.compactions > 0)) return existing

    const events = session?.events
    if (!Array.isArray(events) || events.length === 0) return existing || null

    let cw = existing?.contextWindow || 0
    let model = existing?.model || ''
    let totalTokens = existing?.totalTokens || 0
    let compactions = existing?.compactions || 0
    let steps = existing?.steps || 0
    for (const ev of events) {
      if (!ev) continue
      if (ev.type === 'request/context' && ev.data?.contextWindow) {
        cw = Number(ev.data.contextWindow) || cw
        if (ev.data.model) model = ev.data.provider ? `${ev.data.provider}/${ev.data.model}` : String(ev.data.model)
      } else if (ev.type === 'request/header' && ev.data?.header?.config?.model) {
        const cfg = ev.data.header.config
        model = cfg.provider ? `${cfg.provider}/${cfg.model}` : String(cfg.model)
      } else if (ev.type === 'assistant/message') {
        steps += 1
        const u = ev.data?.usage
        if (u) {
          const prompt = Number(u.inputTokens || 0) + Number(u.cacheReadTokens || 0)
          const out = Number(u.outputTokens || 0)
          const total = Math.max(Number(u.totalTokens || 0), prompt + out)
          if (total > 0) totalTokens = total
        }
      } else if (ev.type === 'user/message') {
        for (const p of (ev.data?.content || [])) {
          if (typeof p?.text === 'string' && p.text.includes('automatically generated checkpoint')) {
            compactions += 1
            break
          }
        }
      }
    }
    const stat = getStat(session)
    if (stat) {
      if (cw > 0) stat.contextWindow = cw
      if (model) stat.model = model
      if (totalTokens > 0) stat.totalTokens = totalTokens
      if (compactions > 0) stat.compactions = Math.max(stat.compactions, compactions)
      if (steps > stat.steps) stat.steps = steps
    }
    return stat
  }

  const prunePending = () => {
    const now = Date.now()
    for (const [cid, rec] of pendingSpawns) {
      if (now - rec.createdAt > PENDING_TTL_MS) pendingSpawns.delete(cid)
    }
  }

  /** Match a subagent's name/provider/model to configured worker id(s) & routeKey. */
  const matchWorkerForSpawn = (nameHint, routeKey) => {
    const liveWorkers = workersOf(config)
    const threadsMap = threadsMapOf(config)
    const normName = String(nameHint || '').trim()
    const normRoute = String(routeKey || '').trim().toLowerCase()

    // 1. Exact worker id match by name (e.g. name="w1") when route also agrees or is omitted
    if (normName && liveWorkers[normName]) {
      const wRoute = routeKeyOf(liveWorkers[normName])
      if (!normRoute || normRoute === wRoute) {
        return {
          workerIds: [normName],
          routeKey: wRoute || normRoute,
          maxThreads: threadsMap[normName],
          label: `${normName} (${liveWorkers[normName]})`,
        }
      }
    }

    // 2. Match by provider/model route across all configured workers
    if (normRoute) {
      const matchedIds = Object.entries(liveWorkers)
        .filter(([, r]) => routeKeyOf(r) === normRoute)
        .map(([id]) => id)
      if (matchedIds.length > 0) {
        const sumThreads = matchedIds.reduce((sum, id) => sum + (threadsMap[id] || 1), 0)
        return {
          workerIds: matchedIds,
          routeKey: normRoute,
          maxThreads: sumThreads,
          label: `${matchedIds.join('/')} (${normRoute})`,
        }
      }
      // 3. Fallback safety net: even if a local model (e.g. basalt/lm-studio/ollama)
      // is NOT listed in `workers` (e.g. inherited from a root session switched to local),
      // still enforce 1-thread concurrency so two local subagents never thrash GPU KV cache.
      if (isLocalModelRoute(normRoute)) {
        return {
          workerIds: [],
          routeKey: normRoute,
          maxThreads: 1,
          label: `本地模型 (${normRoute})`,
        }
      }
    }

    return null
  }

  const countActiveFor = (match) => {
    prunePending()
    if (!match) return 0
    const idSet = new Set(match.workerIds)
    let count = 0
    for (const rec of runningSubagents.values()) {
      if ((rec.workerId && idSet.has(rec.workerId)) || (match.routeKey && rec.routeKey === match.routeKey)) {
        count += 1
      }
    }
    for (const rec of pendingSpawns.values()) {
      if ((rec.workerId && idSet.has(rec.workerId)) || (match.routeKey && rec.routeKey === match.routeKey)) {
        count += 1
      }
    }
    return count
  }

  const countRunningForWorker = (workerId) => {
    prunePending()
    const liveWorkers = workersOf(config)
    const wRoute = routeKeyOf(liveWorkers[workerId])
    let count = 0
    for (const rec of runningSubagents.values()) {
      if (rec.workerId === workerId || (!rec.workerId && wRoute && rec.routeKey === wRoute)) count += 1
    }
    for (const rec of pendingSpawns.values()) {
      if (rec.workerId === workerId || (!rec.workerId && wRoute && rec.routeKey === wRoute)) count += 1
    }
    return count
  }

  const getStat = (session) => {
    const id = session?.header?.id || session?.id
    if (!id) return null
    let stat = sessionStats.get(id)
    if (!stat) {
      stat = {
        id,
        cwd: session?.header?.cwd || '',
        parentSession: session?.header?.parentSession || '',
        delegationDepth: Number(session?.header?.delegationDepth || 0),
        model: '',
        contextWindow: 0,
        totalTokens: 0,
        cumInputTokens: 0,
        cumCacheReadTokens: 0,
        cumOutputTokens: 0,
        steps: 0,
        compactions: 0,
        updatedAt: Date.now(),
      }
      sessionStats.set(id, stat)
      if (sessionStats.size > 120) {
        const oldest = sessionStats.keys().next().value
        if (oldest) sessionStats.delete(oldest)
      }
    }
    return stat
  }

  const isSubagentSession = (session) => {
    const h = session?.header || {}
    return Number(h.delegationDepth || 0) >= 1 || h.origin === 'subagent' || Boolean(h.parentSession)
  }

  const claimPendingForRoute = (routeKey) => {
    prunePending()
    const norm = String(routeKey || '').toLowerCase()
    for (const [cid, rec] of pendingSpawns) {
      if (!norm || rec.routeKey === norm) {
        pendingSpawns.delete(cid)
        return rec
      }
    }
    return null
  }

  ctx.on('session/event', (session, event) => {
    try {
      const stat = getStat(session)
      if (!stat || !event) return
      stat.updatedAt = Date.now()
      const isChild = isSubagentSession(session)
      const excludedPaths = parseJsonArray(field(config, 'excludedWorkspaces'))
        .map((x) => (typeof x === 'string' ? x : x?.path))
        .filter(Boolean)
      const isRootForeground = !isChild && !isExcludedSession(session, excludedPaths)

      const now = Date.now()
      const activeRec = isChild ? runningSubagents.get(stat.id) : null
      if (activeRec) activeRec.lastActivityAt = now

      if (event.type === 'model/selection') {
        const sel = event.data?.selection || event.data
        if (sel?.model) {
          stat.model = sel.provider ? `${sel.provider}/${sel.model}` : String(sel.model)
          if (isRootForeground) {
            latestRootMainRoute = stat.model
            latestRootMainEffort = typeof sel.reasoningEffort === 'string' ? sel.reasoningEffort : ''
          }
        }
      } else if (event.type === 'request/context') {
        const cw = Number(event.data?.contextWindow || 0)
        if (cw > 0) stat.contextWindow = cw
        if (event.data?.model) {
          stat.model = event.data.provider ? `${event.data.provider}/${event.data.model}` : String(event.data.model)
          if (isRootForeground) {
            latestRootMainRoute = stat.model
            if (typeof event.data?.reasoningEffort === 'string') latestRootMainEffort = event.data.reasoningEffort
          }
        }
        if (cw > 0 && stat.model) {
          recordModelWindow(stat.model, cw, event.data?.maxTokens)
        }
        if (activeRec && stat.model) {
          activeRec.routeKey = stat.model.toLowerCase()
          if (!activeRec.workerId) {
            const matched = matchWorkerForSpawn('', activeRec.routeKey)
            if (matched && matched.workerIds.length === 1) activeRec.workerId = matched.workerIds[0]
          }
        }
      } else if (event.type === 'request/header') {
        const cfg = event.data?.header?.config
        if (cfg?.model) {
          stat.model = cfg.provider ? `${cfg.provider}/${cfg.model}` : String(cfg.model)
          if (isRootForeground) {
            latestRootMainRoute = stat.model
            if (typeof cfg.reasoningEffort === 'string') latestRootMainEffort = cfg.reasoningEffort
          }
        }
        if (activeRec && stat.model) {
          activeRec.routeKey = stat.model.toLowerCase()
          if (!activeRec.workerId) {
            const matched = matchWorkerForSpawn('', activeRec.routeKey)
            if (matched && matched.workerIds.length === 1) activeRec.workerId = matched.workerIds[0]
          }
        }
      } else if (event.type === 'turn/start') {
        // Fresh user/parent turn resets rapid identical-call repetition guard
        sessionRepetition.delete(stat.id)
        if (isChild) {
          const routeKey = stat.model.toLowerCase()
          const claimed = claimPendingForRoute(routeKey)
          const matched = matchWorkerForSpawn(claimed?.workerId || '', routeKey || claimed?.routeKey || '')
          if (claimed?.aliasName) {
            subagentNameToId.set(claimed.aliasName.toLowerCase(), stat.id)
          }
          runningSubagents.set(stat.id, {
            sessionId: stat.id,
            parentSession: stat.parentSession || '',
            cwd: stat.cwd || '',
            routeKey: routeKey || claimed?.routeKey || matched?.routeKey || '',
            workerId: claimed?.workerId || (matched && matched.workerIds.length === 1 ? matched.workerIds[0] : ''),
            startedAt: now,
            lastActivityAt: now,
            turnSteps: 0,
            consecutiveCmdSteps: 0,
            consecutiveErrors: 0,
            turnCompactions: 0,
            stepHasWrite: false,
            stepHasLoopTool: false,
            inFlightTools: 0,
            trippedReason: '',
            lastToolName: '',
          })
        }
      } else if (event.type === 'turn/end') {
        if (isChild) {
          runningSubagents.delete(stat.id)
        }
        const rKey = sessionLeaseRoute.get(stat.id)
        if (rKey) {
          const lease = localGpuLeases.get(rKey)
          if (lease && lease.holderSid === stat.id) {
            handoverOrReleaseLease(rKey, true)
          }
        }
      } else if (event.type === 'step/start') {
        const rKey = sessionLeaseRoute.get(stat.id)
        if (rKey) {
          const lease = localGpuLeases.get(rKey)
          if (lease && lease.holderSid === stat.id) lease.lastTouchedAt = now
        }
        if (activeRec) {
          activeRec.turnSteps += 1
          activeRec.stepHasWrite = false
          activeRec.stepHasLoopTool = false
          activeRec.inFlightTools = 0
        }
      } else if (event.type === 'tool/call') {
        const rKey = sessionLeaseRoute.get(stat.id)
        if (rKey) {
          const lease = localGpuLeases.get(rKey)
          if (lease && lease.holderSid === stat.id) {
            lease.inFlightTools += 1
            lease.lastTouchedAt = now
          }
        }
        if (activeRec) {
          const tName = String(event.data?.name || '')
          activeRec.lastToolName = tName
          activeRec.inFlightTools += 1
          if (MUTATING_TOOLS.has(tName)) activeRec.stepHasWrite = true
          if (LOOP_PRONE_TOOLS.has(tName)) activeRec.stepHasLoopTool = true
          if (tName === 'send_message') activeRec.consecutiveCmdSteps = 0
        }
      } else if (event.type === 'tool/result') {
        const rep = sessionRepetition.get(stat.id)
        const isErr = Boolean(event.data?.message?.isError || event.data?.meta?.isError)
        if (rep) {
          rep.lastIsError = isErr
          if (rep.lastStartedAt > 0) {
            rep.lastDurationMs = Math.max(0, now - rep.lastStartedAt)
            if (rep.lastDurationMs >= LONG_POLL_RESET_MS) {
              // Legitimate long-running command/poll (>=5s) resets rapid-loop count
              rep.count = 0
            }
          }
        }
        const rKey = sessionLeaseRoute.get(stat.id)
        if (rKey) {
          const lease = localGpuLeases.get(rKey)
          if (lease && lease.holderSid === stat.id) {
            lease.inFlightTools = Math.max(0, lease.inFlightTools - 1)
            lease.lastTouchedAt = now
          }
        }
        if (activeRec) {
          activeRec.inFlightTools = Math.max(0, activeRec.inFlightTools - 1)
          if (isErr) activeRec.consecutiveErrors += 1
          else activeRec.consecutiveErrors = 0
        }
      } else if (event.type === 'step/end') {
        const rKey = sessionLeaseRoute.get(stat.id)
        if (rKey) {
          const lease = localGpuLeases.get(rKey)
          if (lease && lease.holderSid === stat.id) {
            lease.inFlightReqs = Math.max(0, lease.inFlightReqs - 1)
            lease.lastTouchedAt = now
            if (lease.waiters.length > 0 && now - lease.leaseStartedAt >= effectiveLeaseLimitMs(lease)) {
              handoverOrReleaseLease(rKey, true)
            }
          }
        }
        if (activeRec) {
          if (activeRec.stepHasWrite) activeRec.consecutiveCmdSteps = 0
          else if (activeRec.stepHasLoopTool) activeRec.consecutiveCmdSteps += 1
          else activeRec.consecutiveCmdSteps = 0
        }
      } else if (event.type === 'assistant/message') {
        stat.steps += 1
        const rKey = sessionLeaseRoute.get(stat.id)
        if (rKey) {
          const lease = localGpuLeases.get(rKey)
          if (lease && lease.holderSid === stat.id) {
            lease.inFlightReqs = Math.max(0, lease.inFlightReqs - 1)
            lease.lastTouchedAt = now
          }
        }
        const u = event.data?.usage
        if (u) {
          const inp = Number(u.inputTokens || 0)
          const cacheRead = Number(u.cacheReadTokens || 0)
          const prompt = inp + cacheRead
          const out = Number(u.outputTokens || 0)
          const total = Math.max(Number(u.totalTokens || 0), prompt + out)
          if (total > 0) stat.totalTokens = total
          if (inp > 0) stat.cumInputTokens += inp
          if (cacheRead > 0) stat.cumCacheReadTokens += cacheRead
          if (out > 0) stat.cumOutputTokens += out
        }
      } else if (event.type === 'user/message') {
        const parts = event.data?.content || []
        for (const p of parts) {
          if (typeof p?.text === 'string' && p.text.includes('automatically generated checkpoint')) {
            stat.compactions += 1
            if (activeRec) activeRec.turnCompactions += 1
            break
          }
        }
      }
    } catch { /* never break host event loop */ }
  })

  ctx.on('agent/status', ({ agent, status }) => {
    try {
      if (status === 'idle') {
        const id = agent?.id || agent?.session?.header?.id
        if (id) releaseSessionLease(id)
      }
    } catch {}
    return undefined
  })

  ctx.on('agent/disposed', ({ agent }) => {
    try {
      const id = agent?.id || agent?.session?.header?.id
      if (id) {
        runningSubagents.delete(id)
        sessionRepetition.delete(id)
        releaseSessionLease(id)
      }
    } catch {}
    return undefined
  })

  /**
   * Zero-token failed-retry & identical-tool-call repetition guard:
   *   - Any tool (including `apply_patch`/`edit`/`write`) whose previous call with identical
   *     arguments returned an error is blocked immediately on the 2nd attempt.
   *   - Successful edits/writes clear prior read/bash repetition counts.
   *   - Non-mutating rapid identical calls trip on the 4th attempt (polling >=5s resets).
   */
  const checkRepetitionGuard = (exec) => {
    if (!localBoostOf(config)) return ''
    const agent = exec?.agent
    const toolName = String(exec?.name || '')
    if (!agent || !toolName || REPETITION_EXEMPT_TOOLS.has(toolName)) return ''

    const excludedPaths = parseJsonArray(field(config, 'excludedWorkspaces'))
      .map((x) => (typeof x === 'string' ? x : x?.path))
      .filter(Boolean)
    if (isExcludedSession(agent, excludedPaths)) return ''

    const sid = agent.id || agent.session?.header?.id
    if (!sid) return ''

    const sig = `${toolName}:${canonicalJson(exec.arguments ?? {})}`
    const now = Date.now()
    let rec = sessionRepetition.get(sid)

    if (rec && rec.lastSig === sig && rec.lastIsError) {
      rec.lastIsError = false
      rec.count = 0
      rec.lastStartedAt = now
      rec.lastDurationMs = 0
      return `【失败重试止损】上次完全相同的 ${toolName} 调用刚返回报错，禁止原样重试。请先读取目标行核对内容或修正参数后再试（局部修改可优先改用 edit）。`
    }

    // Mutating tools clear prior read/bash repetition state while tracking this call in case it fails
    if (MUTATING_TOOLS.has(toolName)) {
      sessionRepetition.set(sid, { lastSig: sig, count: 1, lastStartedAt: now, lastDurationMs: 0, lastIsError: false })
      if (sessionRepetition.size > 120) {
        const oldest = sessionRepetition.keys().next().value
        if (oldest) sessionRepetition.delete(oldest)
      }
      return ''
    }

    if (!rec || rec.lastSig !== sig) {
      sessionRepetition.set(sid, { lastSig: sig, count: 1, lastStartedAt: now, lastDurationMs: 0, lastIsError: false })
      if (sessionRepetition.size > 120) {
        const oldest = sessionRepetition.keys().next().value
        if (oldest) sessionRepetition.delete(oldest)
      }
      return ''
    }

    // If the previous identical call took >= 5s (long-running poll/wait), treat as fresh
    if (rec.lastDurationMs >= LONG_POLL_RESET_MS) {
      rec.count = 1
      rec.lastStartedAt = now
      rec.lastDurationMs = 0
      rec.lastIsError = false
      return ''
    }

    if (rec.count >= MAX_IDENTICAL_TOOL_CALLS) {
      rec.count = 0
      rec.lastStartedAt = now
      return `【重复调用止损】已连续 ${MAX_IDENTICAL_TOOL_CALLS} 次执行完全相同的 ${toolName} 调用且无文件变更，禁止继续重复空转烧 token。请更换参数/换排查思路，或直接整理现有信息汇报。`
    }

    rec.count += 1
    rec.lastStartedAt = now
    rec.lastDurationMs = 0
    rec.lastIsError = false
    return ''
  }

  /**
   * Layer-2 anti-overflow emergency brake for root/main sessions:
   * If native compaction hasn't fired yet and a rapid tool burst pushes the main
   * session to >= 96% of its context window, block further tool ingestion before
   * the next LLM call crashes with HTTP 400 context_length_exceeded.
   */
  const checkMainOverflowGuard = (exec) => {
    const agent = exec?.agent
    const toolName = String(exec?.name || '')
    if (!agent || !toolName || toolName === 'send_message' || toolName === 'crew_recall') return ''
    const h = agent.session?.header || {}
    const isChild = Number(h.delegationDepth || 0) >= 1 || h.origin === 'subagent' || Boolean(h.parentSession)
    if (isChild) return ''

    const excludedPaths = parseJsonArray(field(config, 'excludedWorkspaces'))
      .map((x) => (typeof x === 'string' ? x : x?.path))
      .filter(Boolean)
    if (isExcludedSession(agent, excludedPaths)) return ''

    const sid = agent.id || h.id
    const stat = sid ? sessionStats.get(sid) : null
    if (!stat || !stat.totalTokens || !stat.contextWindow) return ''
    const ratio = stat.totalTokens / stat.contextWindow
    if (ratio >= MAIN_OVERFLOW_BRAKE_RATIO) {
      const pct = Math.round(ratio * 100)
      return `【防爆窗急停】当前主会话上下文已达 ${pct}%（${Math.round(stat.totalTokens / 1000)}k/${Math.round(stat.contextWindow / 1000)}k），继续调用 ${toolName} 极易触发 400 超窗报错。请立即停止追加工具并输出当前阶段成果，或提示用户执行 /compact 压缩后再继续。`
    }
    return ''
  }

  ctx.on('subagent/end', (info) => {
    try {
      if (info?.id) runningSubagents.delete(info.id)
    } catch {}
    return undefined
  })

  // ---------- Universal overflow downshift rescue (cloud OR local big->small model) ----------
  // Always lets native compaction-basic run first (`await next()`). Only activates when single-shot
  // compaction ALSO failed with context-length overflow (e.g. 400K session switched to a 128K/192K
  // cloud or local model under self-compaction): exports a compact staged handoff file to `<cwd>/tmp/`
  // without mutating `.jsonl.zstd`, and tells the user the exact 1-command chunk-compact rescue path.
  ctx.on('agent/request-error', async (payload, next) => {
    try {
      const sid = payload?.agent?.id || payload?.agent?.session?.header?.id
      const rKey = sid ? sessionLeaseRoute.get(sid) : ''
      if (rKey) {
        const lease = localGpuLeases.get(rKey)
        if (lease && lease.holderSid === sid) {
          lease.inFlightReqs = Math.max(0, lease.inFlightReqs - 1)
          lease.lastTouchedAt = Date.now()
        }
      }
    } catch {}
    const nativeAction = await next()
    if (nativeAction) return nativeAction
    try {
      const msg = String(payload?.failure?.message || payload?.failure?.code || '')
      const isOverflow = /context_length_exceeded|CONTEXT_WINDOW_EXCEEDED|exceeds the context window|maximum context length/i.test(msg)
      if (!isOverflow || !payload?.agent?.session?.events) return undefined

      const agent = payload.agent
      const events = agent.session.events
      const cwd = agent.session.header?.cwd
      if (!cwd || !fs.existsSync(cwd)) return undefined

      const { entries, totalTurns } = buildRecallIndex(events)
      if (entries.length === 0) return undefined

      const sid = String(agent.id || agent.session.header?.id || 'session').slice(0, 12)
      const outDir = path.join(cwd, 'tmp')
      const outFile = path.join(outDir, `dsh-handoff-${sid}.md`)
      const winMatch = msg.match(/context\s*\((\d+)\)/i)
      const targetWin = winMatch ? Number(winMatch[1]) : 128000

      // Build compact multi-batch handoff (~10K chars max, 0 tokens, safe for ANY small model)
      const lines = [
        `# 超窗降切自动交接包（${sid}）`,
        `- 原因：会话历史超出当前模型窗口（${targetWin} tokens），单次压缩无法装下。`,
        `- 续接方式 1（推荐）：新开会话直接 \`@tmp/${path.basename(outFile)}\` 继续开发。`,
        `- 续接方式 2（深度分批总结）：运行 \`node D:\\AI\\AIworkplace\\plugins\\model-router\\chunk-compact.mjs --latest --window ${targetWin}\`。`,
        '',
        `## 历史轮次要点（共 ${totalTurns} 轮 / ${entries.length} 条记录）`,
      ]
      let used = lines.join('\n').length
      const MAX_HANDOFF_CHARS = 12000
      // Always keep first 2 user turns (original goal) + most recent turns
      const keyEntries = entries.filter((e) => !e.isTool || /error|exception|failed|400|500/i.test(e.text))
      const selected = keyEntries.length > 18
        ? [...keyEntries.slice(0, 4), { turn: 0, role: 'ellipsis', text: `…省略中间 ${keyEntries.length - 18} 条记录…` }, ...keyEntries.slice(-14)]
        : keyEntries
      for (const e of selected) {
        const remain = MAX_HANDOFF_CHARS - used
        if (remain < 120) break
        const body = e.text.replace(/\s+/g, ' ').slice(0, Math.min(remain - 30, e.isTool ? 280 : 600))
        const row = e.role === 'ellipsis' ? `\n${body}\n` : `- **[第${e.turn}轮·${e.role}]** ${body}`
        lines.push(row)
        used += row.length + 1
      }
      fs.mkdirSync(outDir, { recursive: true })
      fs.writeFileSync(outFile, lines.join('\n'), 'utf8')
      ctx.logger?.warn?.(`ai-crew: overflow downshift handoff exported to ${outFile} (targetWin=${targetWin})`)
    } catch { /* never break host error handling */ }
    return undefined
  })

  // Helper: evaluate whether a running subagent hit a genuine loop/runaway circuit breaker
  // (never trips simply because a slow model is steadily making progress).
  const checkSubagentBreaker = (agent, toolName) => {
    if (!localBoostOf(config)) return ''
    if (!agent || toolName === 'send_message') return ''
    const h = agent.session?.header || {}
    const isChild = Number(h.delegationDepth || 0) >= 1 || h.origin === 'subagent' || Boolean(h.parentSession)
    if (!isChild) return ''
    const excludedPaths = parseJsonArray(field(config, 'excludedWorkspaces'))
      .map((x) => (typeof x === 'string' ? x : x?.path))
      .filter(Boolean)
    if (isExcludedSession(agent, excludedPaths)) return ''

    const sid = agent.id || h.id
    const rec = sid ? runningSubagents.get(sid) : null
    if (!rec) return ''

    if (rec.trippedReason) return rec.trippedReason
    if (rec.turnSteps > MAX_TURN_STEPS) {
      rec.trippedReason = `【防失控熔断】当前子智能体单轮已执行超过 ${MAX_TURN_STEPS} 步仍未结束。禁止继续调用工具，请立即整理已完成内容、未完成项与阻塞原因，直接向主代理汇报收尾。`
      return rec.trippedReason
    }
    if (rec.consecutiveCmdSteps >= MAX_CONSECUTIVE_CMD_STEPS && LOOP_PRONE_TOOLS.has(toolName)) {
      rec.trippedReason = `【死循环熔断】已连续 ${rec.consecutiveCmdSteps} 步只执行命令/抓网且无任何文件产出，疑似陷入无效重试循环。禁止继续执行 ${toolName}，请立即汇总已有线索与卡点向主代理汇报。`
      return rec.trippedReason
    }
    if (rec.consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
      rec.trippedReason = `【连续报错熔断】工具已连续失败 ${rec.consecutiveErrors} 次。禁止继续盲目重试，请立即向主代理汇报具体报错原因和定位结论。`
      return rec.trippedReason
    }

    const stat = sessionStats.get(sid)
    const route = rec.routeKey || stat?.model || ''
    const isLocal = isLocalModelRoute(route)
    const compMode = compactionModeForSession(config, rec.workerId, route)

    // Compaction-count & context-watermark thresholds honor the subagent's policy:
    // - aggressive (local auto): allows repeated compactions (no 2x cutoff!), soft-breaks at 92%
    // - economy:                 local 92% / cloud 180k
    // - standard:                local 2x compactions or 90%, cloud 200k
    // - fresh (cloud auto):      1x compaction or 55% (local) / 120k (cloud) -> hand off for a fresh child
    const maxCompactions = compMode === 'aggressive'
      ? Infinity
      : (compMode === 'fresh' ? 1 : MAX_LOCAL_COMPACTIONS)
    const localBreakRatio = compMode === 'aggressive' || compMode === 'economy'
      ? 0.92
      : (compMode === 'fresh' ? 0.55 : LOCAL_CONTEXT_BREAK_RATIO)
    const cloudBreakTokens = compMode === 'aggressive'
      ? 240000
      : (compMode === 'economy' ? 180000 : (compMode === 'fresh' ? 120000 : CLOUD_CONTEXT_BREAK_TOKENS))

    if (isLocal && rec.turnCompactions >= maxCompactions) {
      rec.trippedReason = `【压缩保护收口（${compactionLabelZh(compMode)}）】当前本地模型子智能体已触发 ${rec.turnCompactions} 次自动压缩。请立即将已完成进度交差给主代理，由主代理新开干净子智能体接力剩余部分。`
      return rec.trippedReason
    }
    if (stat && stat.totalTokens > 0) {
      const cw = stat.contextWindow || (isLocal ? 160000 : 1000000)
      if (isLocal && stat.totalTokens / cw >= localBreakRatio) {
        const pct = Math.round((stat.totalTokens / cw) * 100)
        rec.trippedReason = `【上下文水位收口（${compactionLabelZh(compMode)}）】当前本地模型子智能体上下文已达 ${pct}%（${Math.round(stat.totalTokens / 1000)}k/${Math.round(cw / 1000)}k）。请立即汇总已完成进度与剩余项交差给主代理，由主代理新开干净子智能体接力。`
        return rec.trippedReason
      }
      if (!isLocal && stat.totalTokens >= cloudBreakTokens) {
        rec.trippedReason = `【上下文成本收口（${compactionLabelZh(compMode)}）】当前子智能体单轮上下文已达 ${Math.round(stat.totalTokens / 1000)}k tokens。请立即交付当前阶段成果与剩余清单，由主代理新开干净子智能体接力。`
        return rec.trippedReason
      }
    }
    return ''
  }

  /**
   * Hard "fresh worker per package" guard: blocks root PM from using `send_message`
   * to pile a NEW package onto an IDLE subagent whose context exceeds the model's
   * chosen compaction mode threshold.
   */
  const checkSubagentReuseGuard = (exec) => {
    if (!localBoostOf(config) || exec?.name !== 'send_message') return ''
    const caller = exec.agent
    if (!caller) return ''
    const callerHeader = caller.session?.header || {}
    const callerIsChild = Number(callerHeader.delegationDepth || 0) >= 1 || callerHeader.origin === 'subagent' || Boolean(callerHeader.parentSession)
    // Only guard root/PM sending work down to a child; never block a child reporting back up.
    if (callerIsChild) return ''

    const excludedPaths = parseJsonArray(field(config, 'excludedWorkspaces'))
      .map((x) => (typeof x === 'string' ? x : x?.path))
      .filter(Boolean)
    if (isExcludedSession(caller, excludedPaths)) return ''

    const args = exec.arguments && typeof exec.arguments === 'object' ? exec.arguments : {}
    const targetRef = String(args.agent || args.target || args.sessionId || args.to || '').trim()
    if (!targetRef) return ''

    const resolvedId = sessionStats.has(targetRef)
      ? targetRef
      : (subagentNameToId.get(targetRef.toLowerCase()) || targetRef)

    // If the child is CURRENTLY mid-turn, allow steering/correction messages through.
    if (runningSubagents.has(resolvedId)) return ''

    const liveAgent = ctx.get('agents')?.get?.(resolvedId)
    const stat = liveAgent ? inspectSessionWatermark(liveAgent) : sessionStats.get(resolvedId)
    if (!stat || stat.delegationDepth < 1) return ''

    const isLocal = isLocalModelRoute(stat.model)
    const cw = stat.contextWindow || (isLocal ? 160000 : 1000000)
    const ratio = stat.totalTokens / cw
    const compMode = compactionModeForSession(config, targetRef, stat.model)

    const localReuseRatio = compMode === 'aggressive' || compMode === 'economy'
      ? 0.70
      : (compMode === 'fresh' ? 0.45 : REUSE_LOCAL_CONTEXT_RATIO)
    const cloudReuseTokens = compMode === 'aggressive'
      ? 200000
      : (compMode === 'economy' ? 150000 : (compMode === 'fresh' ? 100000 : REUSE_CLOUD_CONTEXT_TOKENS))
    const allowReuseAfterCompaction = compMode === 'aggressive'

    const overLocal = isLocal && ((!allowReuseAfterCompaction && stat.compactions > 0) || ratio >= localReuseRatio)
    const overCloud = !isLocal && ((!allowReuseAfterCompaction && stat.compactions > 0) || stat.totalTokens >= cloudReuseTokens)

    if (overLocal || overCloud) {
      const pct = Math.round(ratio * 100)
      return `【一包一新工拦截（${compactionLabelZh(compMode)}）】目标子智能体 ${targetRef} 上下文已达 ${Math.round(stat.totalTokens / 1000)}k（${pct}%，已压缩 ${stat.compactions} 次），禁止继续用 send_message 往旧会话塞新任务。请直接调用 subagent 新开一个干净子智能体接手下一包。`
    }
    return ''
  }

  // Hard concurrency gate + subagent reuse guard + overflow, repetition & loop/context circuit breaker
  ctx.on('tools/pre-execute', async (exec, next) => {
    try {
      // 0a. Main-session anti-overflow emergency brake (>=96% context window)
      const overflowReason = checkMainOverflowGuard(exec)
      if (overflowReason) {
        return { kind: 'deny', reason: overflowReason }
      }

      // 0b. Rapid identical-tool-call repetition breaker (both main & subagents, zero tokens)
      const repReason = checkRepetitionGuard(exec)
      if (repReason) {
        return { kind: 'deny', reason: repReason }
      }

      // 1. Subagent loop / runaway / context-watermark circuit breaker (zero-token local check)
      const breakerReason = checkSubagentBreaker(exec?.agent, String(exec?.name || ''))
      if (breakerReason) {
        return { kind: 'deny', reason: breakerReason }
      }

      // 2. Hard "fresh worker per package" guard on `send_message` to heavy idle subagents
      const reuseReason = checkSubagentReuseGuard(exec)
      if (reuseReason) {
        return { kind: 'deny', reason: reuseReason }
      }

      // 2b. Real-time TCP port probe guard against blind duplicate dev-server spawns
      const excludedPaths = parseJsonArray(field(config, 'excludedWorkspaces'))
        .map((x) => (typeof x === 'string' ? x : x?.path))
        .filter(Boolean)
      const devPortReason = await checkDevServerPortGuard(exec, excludedPaths)
      if (devPortReason) {
        return { kind: 'deny', reason: devPortReason }
      }

      // 3. Per-worker concurrency gate on `subagent` spawn
      if (exec?.name === 'subagent') {
        const args = exec.arguments && typeof exec.arguments === 'object' ? exec.arguments : {}
        const provider = String(args.provider || '').trim()
        const model = String(args.model || '').trim()
        const parentModel = detectAgentModel(exec.agent)
        const parentRouteKey = routeKeyOf(parentModel || effectiveMainRoute(exec.agent))
        let routeKey = provider && model ? `${provider}/${model}`.toLowerCase() : model.toLowerCase()
        // If caller omitted provider/model, the child inherits the calling parent's active model.
        if (!routeKey) routeKey = parentRouteKey

        const match = matchWorkerForSpawn(args.name, routeKey)
        if (match) {
          // If the parent session itself is already running on the SAME 1-thread model,
          // spawning a same-model child will inevitably ping-pong & thrash local KV cache.
          if (match.maxThreads <= 1 && parentRouteKey && match.routeKey && parentRouteKey === match.routeKey) {
            const liveWorkers = workersOf(config)
            const threadsMap = threadsMapOf(config)
            const otherModelWorkers = Object.entries(liveWorkers)
              .filter(([id, r]) => routeKeyOf(r) !== parentRouteKey && countRunningForWorker(id) < threadsMap[id])
              .map(([id]) => `${id}(${liveWorkers[id]})`)
            const altTip = otherModelWorkers.length > 0
              ? `，或改派给不同模型的空闲员工：${otherModelWorkers.join('、')}`
              : ''
            return {
              kind: 'deny',
              reason: `主代理当前正使用同款单线程模型（${match.label}，并发上限 1 线程），主会话本身已占用唯一槽位；再开同款子智能体会互相踢爆本地 KV 缓存。请直接由主代理亲自执行该任务（不要开子智能体）${altTip}。`,
            }
          }

          const active = countActiveFor(match)
          if (active >= match.maxThreads) {
            const liveWorkers = workersOf(config)
            const threadsMap = threadsMapOf(config)
            const idleAlternatives = Object.keys(liveWorkers)
              .filter((id) => !match.workerIds.includes(id) && countRunningForWorker(id) < threadsMap[id])
              .map((id) => `${id}(剩余${threadsMap[id] - countRunningForWorker(id)}/${threadsMap[id]}线程)`)
            const altTip = idleAlternatives.length > 0
              ? `；或改派给当前空闲员工：${idleAlternatives.join('、')}`
              : ''
            return {
              kind: 'deny',
              reason: `员工 ${match.label} 并发上限为 ${match.maxThreads} 线程，当前已有 ${active} 个子智能体在运行，禁止超并发派发（防止本地显卡/KV 缓存撞车）。请等待当前任务完成后再派${altTip}。`,
            }
          }
          // Reserve slot immediately so parallel `subagent` calls in the SAME step are gated accurately.
          pendingSpawns.set(exec.callId || `call-${Date.now()}-${Math.random()}`, {
            routeKey: match.routeKey,
            workerId: match.workerIds.length === 1 ? match.workerIds[0] : '',
            aliasName: String(args.name || '').trim(),
            createdAt: Date.now(),
          })
        } else if (args.name) {
          // Even for unmatched routes, track aliasName briefly so send_message guard can map it
          pendingSpawns.set(exec.callId || `call-${Date.now()}-${Math.random()}`, {
            routeKey,
            workerId: '',
            aliasName: String(args.name).trim(),
            createdAt: Date.now(),
          })
        }
      }
    } catch { /* fail open rather than breaking tool execution */ }
    return next()
  })

  // Release any idle/expired contended local GPU leases every 15s (zero tokens)
  ctx.effect(() => {
    const leaseTimer = setInterval(() => {
      try {
        const now = Date.now()
        for (const [routeKey, lease] of localGpuLeases.entries()) {
          if (!lease.holderSid) continue
          const idleExpired = lease.inFlightReqs <= 0 && lease.inFlightTools <= 0 && (now - lease.lastTouchedAt >= LOCAL_GPU_IDLE_RELEASE_MS)
          const sliceExpired = lease.waiters.length > 0 && lease.inFlightReqs <= 0 && (now - lease.leaseStartedAt >= effectiveLeaseLimitMs(lease))
          if (idleExpired || sliceExpired) {
            handoverOrReleaseLease(routeKey, true)
          }
        }
      } catch {}
    }, WATCHDOG_INTERVAL_MS)
    if (typeof leaseTimer.unref === 'function') leaseTimer.unref()
    return () => {
      clearInterval(leaseTimer)
      for (const routeKey of [...localGpuLeases.keys()]) {
        handoverOrReleaseLease(routeKey, true)
      }
      localGpuLeases.clear()
      sessionLeaseRoute.clear()
    }
  })

  // True-hang watchdog (zero tokens): differentiates waiting-for-model (5 min)
  // vs long-running tool execution like mvn/deploy (12 min). Slow-but-active
  // models making steady progress are NEVER interrupted.
  ctx.effect(() => {
    if (!localBoostOf(config)) return undefined
    const excludedPaths = parseJsonArray(field(config, 'excludedWorkspaces'))
      .map((x) => (typeof x === 'string' ? x : x?.path))
      .filter(Boolean)

    const timer = setInterval(() => {
      try {
        const now = Date.now()
        const subagents = ctx.get('subagents')
        const agents = ctx.get('agents')
        for (const [sid, rec] of [...runningSubagents.entries()]) {
          const idleMs = now - (rec.lastActivityAt || rec.startedAt || now)
          const limitMs = rec.inFlightTools > 0 ? STALL_TOOL_TIMEOUT_MS : STALL_LLM_TIMEOUT_MS
          if (idleMs < limitMs) continue

          // Skip protected/excluded workspaces
          const fakeAgent = { id: sid, session: { header: { id: sid, cwd: rec.cwd } } }
          if (isExcludedSession(fakeAgent, excludedPaths)) continue

          const parentAgent = rec.parentSession && agents?.get ? agents.get(rec.parentSession) : undefined
          const childAgent = agents?.get ? agents.get(sid) : undefined
          const idleSec = Math.round(idleMs / 1000)
          const stage = rec.inFlightTools > 0 ? `工具执行中（${rec.lastToolName || 'command'}）` : '等待模型响应'

          ctx.logger?.warn?.(`ai-crew watchdog: subagent "${sid}" stalled for ${idleSec}s during ${stage}, interrupting`)
          try {
            if (childAgent && typeof subagents?.reportFrom === 'function') {
              void subagents.reportFrom(childAgent, [{
                type: 'text',
                text: `【看门狗中断】子智能体 ${sid} 在${stage}阶段已无任何事件响应超过 ${idleSec} 秒，疑似命令/网络假死，已自动中断并释放线程槽位，请检查原因或重派。`,
              }]).catch(() => {})
            }
          } catch {}
          try {
            if (typeof subagents?.interrupt === 'function' && parentAgent) {
              subagents.interrupt(sid, parentAgent)
            }
          } catch (err) {
            ctx.logger?.warn?.(`ai-crew watchdog: interrupt failed for "${sid}": ${err instanceof Error ? err.message : String(err)}`)
          }
          runningSubagents.delete(sid)
        }
      } catch {}
    }, WATCHDOG_INTERVAL_MS)
    if (typeof timer.unref === 'function') timer.unref()
    return () => clearInterval(timer)
  })

  // ---------- Strict coding-tool allowlist pruner (when localBoost is ON) ----------
  ctx.effect(() => {
    const enabled = localBoostOf(config)
    const extraAllowPrefixes = parseCsvList(field(config, 'extraAllowTools'))
    const excludedPaths = parseJsonArray(field(config, 'excludedWorkspaces'))
      .map((x) => (typeof x === 'string' ? x : x?.path))
      .filter(Boolean)

    if (!enabled) return undefined

    const tools = ctx.get('tools')
    if (!tools || typeof tools.restrict !== 'function') return undefined

    /** Map<agent, { denyKey: string, dispose: Function | null }> */
    const entries = new Map()
    let stopped = false
    let mutating = false

    const clearOne = (entry) => {
      if (!entry) return
      const fn = entry.dispose
      entry.dispose = null
      entry.denyKey = ''
      safeDispose(fn)
    }

    const collectDeny = (agent) => {
      if (isExcludedSession(agent, excludedPaths)) return []
      const depth = Number(agent?.session?.header?.delegationDepth || 0)
      const isSubagent = depth >= 1 || agent?.session?.header?.origin === 'subagent'

      let names = []
      try {
        if (typeof tools.view === 'function') {
          const view = tools.view(agent)
          if (view?.restrictableNames) names = [...view.restrictableNames]
        } else if (typeof tools.schemas === 'function') {
          names = (tools.schemas(agent) || []).map((s) => s?.name).filter(Boolean)
        }
      } catch {
        return []
      }
      // Compute deny as the complement of the strict coding allowlist over
      // currently-registered global tools (so unknown names are never passed,
      // and ANY future non-coding plugin/MCP is automatically stripped!).
      return names
        .filter((n) => n !== 'run_code' && !isToolAllowed(n, isSubagent, extraAllowPrefixes))
        .sort()
    }

    const syncAgent = (agent) => {
      if (stopped || !agent?.ctx?.tools || typeof agent.ctx.tools.restrict !== 'function') return
      let entry = entries.get(agent)
      if (!entry) {
        entry = { denyKey: '', dispose: null }
        entries.set(agent, entry)
      }
      const deny = collectDeny(agent)
      const nextKey = deny.join('\n')
      if (nextKey === entry.denyKey) return

      mutating = true
      try {
        clearOne(entry)
        if (deny.length > 0) {
          entry.dispose = agent.ctx.tools.restrict({ deny })
          entry.denyKey = nextKey
        }
      } catch (err) {
        ctx.logger?.warn?.(`ai-crew: tool allowlist skipped for agent "${agent.id || '?'}": ${err instanceof Error ? err.message : String(err)}`)
        clearOne(entry)
      } finally {
        mutating = false
      }
    }

    const reconcileAll = () => {
      if (stopped || mutating) return
      try {
        const live = ctx.get('agents')?.list?.() ?? []
        for (const agent of live) syncAgent(agent)
      } catch {}
      for (const agent of [...entries.keys()]) {
        syncAgent(agent)
      }
    }

    const offCreated = ctx.on('agent/created', ({ agent }) => {
      if (!stopped && !mutating) syncAgent(agent)
      return undefined
    })
    const offDisposed = ctx.on('agent/disposed', ({ agent }) => {
      const entry = entries.get(agent)
      if (!entry) return
      mutating = true
      try {
        clearOne(entry)
        entries.delete(agent)
      } finally {
        mutating = false
      }
      return undefined
    })
    const offToolsChange = ctx.on('tools/change', () => {
      reconcileAll()
      return undefined
    })

    reconcileAll()

    return () => {
      stopped = true
      safeDispose(offCreated)
      safeDispose(offDisposed)
      safeDispose(offToolsChange)
      mutating = true
      try {
        for (const entry of entries.values()) clearOne(entry)
        entries.clear()
      } finally {
        mutating = false
      }
    }
  })

  // ---------- Tools ----------
  ctx.tools.register({
    name: 'model_route',
    description: DESCRIPTION.replace('{duties}', dutyText),
    parameters: {
      type: 'object',
      properties: {
        task: {
          type: 'string',
          description: 'Duty id, for example bulk-edit, run-command, read-log, design, debug, plan, write-code',
        },
        applyDefault: {
          type: 'boolean',
          description: 'Also set this route as the default model for new sessions',
        },
        employee: {
          type: 'string',
          description: 'Optional coder id from crew_employees; overrides the duty default',
        },
      },
      required: ['task'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args) {
      const liveWorkers = workersOf(config)
      const effortMap = parseJson(field(config, 'efforts'))
      let target
      let route
      if (typeof args.employee === 'string' && liveWorkers[args.employee]) {
        target = args.employee
        route = toSelection(liveWorkers[target], effortMap[target])
      } else {
        const picked = resolve(config, args.task, {
          route: effectiveMainRoute(),
          effort: followOuterMainOf(config) ? (latestRootMainEffort || effortMap.main) : effortMap.main,
        })
        target = picked.target
        route = picked.route
      }
      let appliedDefault = false
      if (args.applyDefault) {
        await ctx.agentDefaultModel.saveSelection(route)
        appliedDefault = true
      }
      const threadsMap = threadsMapOf(config)
      const compMap = compactionMapOf(config)
      const targetThreads = target !== 'main' ? (threadsMap[target] || 1) : undefined
      const targetRunning = target !== 'main' ? countRunningForWorker(target) : undefined
      return JSON.stringify({
        task: args.task,
        target,
        route,
        compactionMode: compMap[target] || compMap.main,
        independentContext: target !== 'main',
        ...(target !== 'main' ? { threads: targetThreads, running: targetRunning, availableSlots: Math.max(0, targetThreads - targetRunning) } : {}),
        availableWorkers: Object.keys(liveWorkers),
        appliedDefault,
        localBoost: localBoostOf(config),
      })
    },
  })

  ctx.tools.register({
    name: 'crew_employees',
    description:
      'List coder employees: id, name, model route with reasoning effort, skills, and the duties each one accepts. '
      + 'Also reports parallelDuties and activeSubagentHealth (when localBoost is on, warns if a worker session '
      + 'is nearing compaction and must be freshly respawned instead of reused). '
      + 'Pass an employee id to model_route({employee}) to override the default pick.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute() {
      const liveWorkers = workersOf(config)
      const effortMap = parseJson(field(config, 'efforts'))
      const skillMap = parseJson(field(config, 'skills'))
      const capMap = parseJson(field(config, 'caps'))
      const nameMap = parseJson(field(config, 'names'))
      const contextMap = parseJson(field(config, 'contexts'))
      const legacyScope = parseJson(field(config, 'scopes'))
      const defaultWorker = String(field(config, 'defaultWorker') ?? '').trim()
      const boostOn = localBoostOf(config)
      const dutyOwners = {}
      for (const id of Object.keys(liveWorkers)) {
        const list = Array.isArray(capMap[id]) ? capMap[id] : []
        for (const duty of list) {
          (dutyOwners[duty] ??= []).push(id)
        }
      }
      const parallelDuties = Object.fromEntries(
        Object.entries(dutyOwners).filter(([, ids]) => ids.length >= 2),
      )

      const recentCutoff = Date.now() - 30 * 60 * 1000
      const sessionCacheHealth = [...sessionStats.values()]
        .filter((s) => s.updatedAt >= recentCutoff && s.steps > 0)
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, 8)
        .map((s) => {
          const isChild = s.delegationDepth >= 1
          const isLocal = isLocalModelRoute(s.model)
          const cw = s.contextWindow || (isLocal ? 192000 : 1000000)
          const usagePct = cw > 0 ? Math.round((s.totalTokens / cw) * 100) : 0
          const totalPrompt = s.cumInputTokens + s.cumCacheReadTokens
          const cacheHitPct = totalPrompt > 0 ? Math.round((s.cumCacheReadTokens / totalPrompt) * 100) : null
          const compMode = isChild ? compactionModeForSession(config, '', s.model) : compactionMapOf(config).main
          const localLimit = compMode === 'aggressive' || compMode === 'economy' ? 0.70 : (compMode === 'fresh' ? 0.45 : REUSE_LOCAL_CONTEXT_RATIO)
          const cloudLimit = compMode === 'aggressive' ? 200000 : (compMode === 'fresh' ? 100000 : REUSE_CLOUD_CONTEXT_TOKENS)
          const shouldReplace = isChild && (
            (compMode !== 'aggressive' && s.compactions > 0)
            || (isLocal ? (s.totalTokens / cw >= localLimit) : (s.totalTokens >= cloudLimit))
          )
          return {
            sessionId: s.id,
            role: isChild ? 'subagent' : 'main',
            model: s.model,
            steps: s.steps,
            totalTokens: s.totalTokens,
            contextWindow: cw,
            usagePct,
            compactions: s.compactions,
            cacheHitPct,
            cumPromptTokens: totalPrompt,
            cumOutputTokens: s.cumOutputTokens,
            ...(isChild ? {
              shouldReplace,
              advice: shouldReplace
                ? '空闲旧子智能体上下文已过重：下一包请新开 subagent，不要用 send_message 塞新活'
                : '健康，可继续当前包',
            } : {}),
          }
        })

      const threadsMap = threadsMapOf(config)
      const compMap = compactionMapOf(config)
      return JSON.stringify({
        soloMain: soloMainOf(config),
        localBoost: boostOn,
        mainCompactionMode: compMap.main,
        summarizer: summarizerOf(config),
        defaultWorker: soloMainOf(config) ? 'main' : (defaultWorker || 'main'),
        duties: parseJson(field(config, 'duties')),
        parallelDuties,
        employees: Object.keys(liveWorkers).map((id, index) => {
          const maxThreads = threadsMap[id]
          const running = countRunningForWorker(id)
          return {
            id,
            name: nameMap[id] ?? `员工${index + 1}`,
            route: toSelection(liveWorkers[id], effortMap[id]),
            threads: maxThreads,
            running,
            availableSlots: Math.max(0, maxThreads - running),
            compactionMode: compMap[id],
            context: contextMap[id] ?? '',
            skills: skillMap[id] ?? legacyScope[id] ?? '',
            caps: Array.isArray(capMap[id]) ? capMap[id] : [],
          }
        }),
        ...(sessionCacheHealth.length > 0 ? { sessionCacheHealth } : {}),
      })
    },
  })

  ctx.tools.register({
    name: 'crew_order',
    description:
      'Format one work order for a coder subagent: goal, scope, contract, acceptance, report format. '
      + 'Pass the returned text as the subagent prompt. Missing required fields return an error, not a vague order.',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Short title, e.g. M3-T05 answer submit API' },
        goal: { type: 'string', description: 'One sentence: what must exist when done' },
        scope: { type: 'string', description: 'Exact files or directories allowed to change' },
        acceptance: { type: 'string', description: 'Commands to run and the pass criteria' },
        contract: { type: 'string', description: 'API path, params, response fields, DB columns, enums' },
        background: { type: 'string', description: 'Context the coder cannot see: project, conventions, constraints' },
        constraints: { type: 'string', description: 'Extra constraints; defaults to minimal change and no new deps' },
      },
      required: ['title', 'goal', 'scope', 'acceptance'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args) {
      const missing = ['title', 'goal', 'scope', 'acceptance']
        .filter((key) => !String(args[key] ?? '').trim())
      if (missing.length > 0) {
        return `工单缺少必填项：${missing.join(', ')}。补齐后再派活。`
      }
      const constraints = String(args.constraints ?? '').trim()
        || '最小改动：只改 scope 内的文件；不新增依赖；不改数据库结构（除非工单明确要求）。'
      const boostOn = localBoostOf(config)
      const frontendSuffix = isFrontendScope(args.scope) && !/(?:impeccable\s+shot|read_image)/i.test(args.acceptance)
        ? '\n视觉验收（前端整包收尾 1 次）：复用本地预览端口（无则后台起）→ impeccable shot <url> --viewport 375x812,1280x800 --out "$env:TEMP\\dsh-shot"（禁 --full）→ read_image 目检无错位/溢出后立即删掉该临时截图目录；有交互或疑似报错时再调 chrome-devtools 查控制台。'
        : ''

      const lines = [
        `【工单】${args.title.trim()}`,
        '',
        `目标：${args.goal.trim()}`,
        `范围（只允许改这些）：${args.scope.trim()}`,
        `背景（员工看不到主会话，必读）：${String(args.background ?? '').trim() || '（空）'}`,
        `契约：${String(args.contract ?? '').trim() || '（无，按现有代码约定）'}`,
        `验收（必须自己跑并贴结果）：${args.acceptance.trim()}${frontendSuffix}`,
        `约束：${constraints}`,
        '',
        '执行铁律（直接出代码，不废话）：',
        boostOn
          ? '- 一气呵成写完本包全部文件，不要拆碎来回请示，不要主动写长文档/交接单。'
          : '- 只做这一张卡；不要顺手做别的。',
        '- 并行读写：同一轮把要看的多个文件/grep/编辑批量发出，禁止 1 文件走 1 轮。',
        '- 读完直接连续 write/edit 改完所有关联文件，最后再统一跑 1 次定向构建/单测，严禁每改 1 个文件就构建一次。',
        '- 局部修改优先用 edit；apply_patch 报错先 read 对应行再改，禁原样重试。',
        '- 省 Token 控肥：大文件优先 offset/limit 分段读；命令/构建日志默认只截取末尾 ~60 行或过滤报错行；禁止复述已读代码与整屏贴日志。',
        '- 开发与修 bug 阶段严禁反复打包部署服务器，整包全部通过后再统一部署 1 次（仅当工单要求部署时）。',
        '- 临时清理：一次性脚本/测试日志/中间抓包统一放 `$env:TEMP\\dsh-tmp`（严禁散落工作区），交工前删净自建临时文件与截图目录（用户明确要求保留的产物除外）。',
        '- 简短思考直接动手，避免长篇自言自语拖慢首字与占满上下文。',
        '',
        '交付格式（≤15 行，不贴源码）：1) 改动文件 2) 验收命令+结果 3) 风险/遗留',
      ]
      return lines.join('\n')
    },
  })

  // ---------- Pre-compaction lossless history recall tool (`crew_recall`) ----------
  const extractEventText = (content) => {
    if (typeof content === 'string') return content
    if (!Array.isArray(content)) return ''
    const parts = []
    for (const p of content) {
      if (!p) continue
      if (typeof p === 'string') parts.push(p)
      else if (p.type === 'text' && typeof p.text === 'string') parts.push(p.text)
    }
    return parts.join('\n')
  }

  const isNoisySystemInjection = (text, source) => {
    if (source?.kind === 'time-context') return true
    const t = String(text || '').trimStart()
    return t.startsWith('<system-reminder>') || t.startsWith('Time sampled while preparing turn ')
  }

  const buildRecallIndex = (events) => {
    const entries = []
    let curTurn = 0
    let compactionCount = 0
    let lastCompactionIdx = -1
    for (let i = 0; i < events.length; i++) {
      const ev = events[i]
      if (!ev || typeof ev !== 'object') continue
      if (ev.type === 'turn/start') {
        const t = Number(ev.data?.turn)
        if (Number.isFinite(t) && t > 0) curTurn = t
      } else if (ev.type === 'compaction/end' && !ev.data?.error) {
        compactionCount += 1
        lastCompactionIdx = entries.length
      } else if (ev.type === 'user/message') {
        const text = extractEventText(ev.data?.content)
        if (!text.trim() || isNoisySystemInjection(text, ev.data?.source)) continue
        if (text.includes('automatically generated checkpoint')) {
          compactionCount = Math.max(compactionCount, 1)
          lastCompactionIdx = entries.length
          entries.push({ turn: curTurn, role: 'checkpoint', text: text.trim() })
        } else {
          entries.push({ turn: curTurn, role: 'user', text: text.trim() })
        }
      } else if (ev.type === 'assistant/message') {
        const text = extractEventText(ev.data?.message?.content ?? ev.data?.content)
        if (text.trim()) entries.push({ turn: curTurn, role: 'assistant', text: text.trim() })
      } else if (ev.type === 'tool/result') {
        const tName = String(ev.data?.name || ev.data?.toolName || 'tool')
        const text = extractEventText(ev.data?.message?.content ?? ev.data?.content)
        if (text.trim()) entries.push({ turn: curTurn, role: `tool:${tName}`, text: text.trim(), isTool: true })
      }
    }
    return { entries, compactionCount, lastCompactionIdx, totalTurns: curTurn }
  }

  const snippetAround = (text, terms, budget = 460) => {
    if (text.length <= budget) return text
    const lower = text.toLowerCase()
    let hitPos = -1
    for (const term of terms) {
      const p = lower.indexOf(term)
      if (p !== -1 && (hitPos === -1 || p < hitPos)) hitPos = p
    }
    if (hitPos === -1) return `${text.slice(0, budget)}…`
    const start = Math.max(0, hitPos - Math.floor(budget * 0.3))
    const end = Math.min(text.length, start + budget)
    return `${start > 0 ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`
  }

  ctx.tools.register({
    name: 'crew_recall',
    description:
      'Losslessly search or recall original pre-compaction messages & tool outputs from this session '
      + 'without breaking prefix KV cache. Pass `query` to keyword-search across all turns (including '
      + 'compacted history), `turn` to inspect one turn verbatim, or omit both for a compact turn index.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Space-separated keywords to search in session history (including pre-compaction turns)' },
        turn: { type: 'integer', description: 'Exact turn number to recall original messages/tool outputs from' },
        includeTools: { type: 'boolean', description: 'Include tool outputs when searching/recalling (default true)' },
        maxChars: { type: 'integer', description: 'Max characters to return (500-6000, default 3500)' },
      },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args, exec) {
      let agent = exec?.agent
      if (!agent?.session?.events) {
        const list = ctx.get('agents')?.list?.() || []
        agent = list.find((a) => Number(a?.session?.header?.delegationDepth || 0) === 0 && Array.isArray(a?.session?.events)) || list[0]
      }
      const events = agent?.session?.events
      if (!Array.isArray(events) || events.length === 0) {
        return '当前会话暂无可回溯的历史事件。'
      }

      const maxChars = Math.max(500, Math.min(6000, Number(args?.maxChars) || 3500))
      const includeTools = args?.includeTools !== false
      const { entries, compactionCount, lastCompactionIdx, totalTurns } = buildRecallIndex(events)
      const tagOf = (idx, e) => `[第${e.turn}轮${lastCompactionIdx >= 0 && idx < lastCompactionIdx ? '·压缩前' : ''}·${e.role}]`

      // Mode 1: Exact turn drill-down (on-demand lossless decompress)
      if (Number.isFinite(Number(args?.turn)) && Number(args.turn) > 0) {
        const targetTurn = Math.floor(Number(args.turn))
        const matched = entries
          .map((e, idx) => ({ e, idx }))
          .filter(({ e }) => e.turn === targetTurn && (includeTools || !e.isTool))
        if (matched.length === 0) {
          return `未找到第 ${targetTurn} 轮的记录（当前共 ${totalTurns} 轮，已压缩 ${compactionCount} 次）。`
        }
        const out = [`【历史原文回溯 · 第 ${targetTurn} 轮（共 ${totalTurns} 轮 / 已压缩 ${compactionCount} 次）】`]
        let used = out[0].length
        for (const { e, idx } of matched) {
          const remain = maxChars - used
          if (remain < 120) { out.push('…（已达 maxChars 上限，可缩小范围或调大 maxChars）'); break }
          const chunkBudget = Math.min(remain - 40, e.isTool ? 900 : 1800)
          const body = e.text.length > chunkBudget ? `${e.text.slice(0, chunkBudget)}…(原文 ${e.text.length} 字符)` : e.text
          const block = `${tagOf(idx, e)}\n${body}`
          out.push(block)
          used += block.length + 2
        }
        return out.join('\n\n')
      }

      // Mode 2: Keyword search across ALL turns (including pre-compaction)
      const q = String(args?.query || '').trim()
      if (q) {
        const terms = q.toLowerCase().split(/\s+/).filter(Boolean)
        const scored = []
        for (let idx = 0; idx < entries.length; idx++) {
          const e = entries[idx]
          if (!includeTools && e.isTool) continue
          const lower = e.text.toLowerCase()
          let hits = 0
          for (const t of terms) {
            if (lower.includes(t)) hits += 1
          }
          if (hits > 0) scored.push({ idx, e, hits })
        }
        if (scored.length === 0) {
          return `未在全部历史（共 ${totalTurns} 轮 / ${entries.length} 条记录）中搜到 "${q}"。可省略 query 查看轮次目录。`
        }
        // Prefer entries matching ALL keywords, then more recent turns
        scored.sort((a, b) => b.hits - a.hits || b.idx - a.idx)
        const top = scored.slice(0, 8)
        const out = [`【历史检索 "${q}" · 命中 ${scored.length} 条（展示前 ${top.length} 条 / 共 ${totalTurns} 轮 / 已压缩 ${compactionCount} 次）】`]
        let used = out[0].length
        for (const { idx, e, hits } of top) {
          const remain = maxChars - used
          if (remain < 140) { out.push('…（已达 maxChars 上限）'); break }
          const snip = snippetAround(e.text, terms, Math.min(480, remain - 60))
          const block = `${tagOf(idx, e)} (${hits}/${terms.length} 词命中)\n${snip}`
          out.push(block)
          used += block.length + 2
        }
        return out.join('\n\n')
      }

      // Mode 3: Compact turn index overview
      const userTurns = entries
        .map((e, idx) => ({ e, idx }))
        .filter(({ e }) => e.role === 'user' || e.role === 'checkpoint')
      const out = [`【会话历史目录 · 共 ${totalTurns} 轮 / ${entries.length} 条记录 / 已压缩 ${compactionCount} 次】`]
      let used = out[0].length
      for (const { e, idx } of userTurns) {
        const preview = e.text.replace(/\s+/g, ' ').slice(0, 90)
        const line = `${tagOf(idx, e)} ${preview}${e.text.length > 90 ? '…' : ''}`
        if (used + line.length + 1 > maxChars) { out.push('…（更多轮次请用 query 关键词搜索）'); break }
        out.push(line)
        used += line.length + 1
      }
      return out.join('\n')
    },
  })

  // ---------- System prompt (embeds live worker roster to eliminate extra round-trips) ----------
  const formatRoster = () => {
    const liveWorkers = workersOf(config)
    const effortMap = parseJson(field(config, 'efforts'))
    const skillMap = parseJson(field(config, 'skills'))
    const threadsMap = threadsMapOf(config)
    return Object.entries(liveWorkers)
      .map(([id, route]) => {
        const sel = toSelection(route, effortMap[id])
        const eff = sel.reasoningEffort ? `, reasoningEffort="${sel.reasoningEffort}"` : ''
        const th = threadsMap[id]
        const concNote = th <= 1 ? '1线程(单并发，禁同时派多个)' : `${th}线程(最多同时并发${th}个)`
        const sk = skillMap[id] ? ` (${skillMap[id]})` : ''
        return `${id}: provider="${sel.provider}", model="${sel.model}"${eff}, ${concNote}${sk}`
      })
      .join('；')
  }

  const promptFor = () => {
    const liveWorkersObj = workersOf(config)
    const liveWorkers = Object.keys(liveWorkersObj)
    // 一个员工都没有时也把"说话规矩"注入上: 这条跟派工无关, 是对人说话的底线。
    if (liveWorkers.length === 0) return HUMAN_READABLE_RULE
    const boostOn = localBoostOf(config)
    const mainRouteKey = routeKeyOf(effectiveMainRoute())
    const threadsMap = threadsMapOf(config)
    const allWorkersSame1ThreadAsMain = Boolean(mainRouteKey) && liveWorkers.every(
      (id) => (threadsMap[id] || 1) <= 1 && routeKeyOf(liveWorkersObj[id]) === mainRouteKey,
    )

    if (soloMainOf(config) || (boostOn && allWorkersSame1ThreadAsMain)) {
      const lines = [
        soloMainOf(config) ? '【AI 施工队 · 单主极速】' : '【AI 施工队 · 同模型本地直出】',
        soloMainOf(config)
          ? '当前为「单主代理」：你自己直接读、写、跑、验，不要拆子代理。'
          : '当前主模型与全部 1 线程员工为同款单线程本地模型：直接由你亲自整包读、写、构建验收，**不要开同款子智能体**（免得浪费一轮拦截与踢爆本地 KV 缓存）。',
        ...(soloMainOf(config) ? [`备用员工：${formatRoster()}（仅当用户明确要求派工时使用）。`] : []),
      ]
      if (boostOn) {
        lines.push(
          '极速省 Token 纪律：并行批量读/搜/改；局部修改优先 edit，apply_patch 报错先读对应行禁原样重试；大文件优先 offset/limit 分段读，命令日志只看末尾 ~60 行；整块功能连续写完后再跑 1 次构建/单测；开发期不反复部署；不复述代码/不写长交接单；压缩后需翻回早先原文/报错/约定时直接调 `crew_recall`。',
        )
      }
      lines.push(HUMAN_READABLE_RULE)
      lines.push(FRONTEND_VISUAL_RULE)
      lines.push(MEDIA_AND_PATH_RULE)
      return lines.join('\n')
    }

    if (boostOn) {
      return [
        '【AI 施工队 · 极速出码模式（对标 Codex / Claude Code）】',
        `直连员工路由：${formatRoster()}`,
        '1. 零仪式直接派活 + 严格按线程并发：上面已给出所有员工的精确 provider/model/reasoningEffort 和线程上限，直接调用 `subagent` 整包派活（不必每单先调 crew_employees/crew_order）；**1线程员工同时只能跑 1 个子智能体；若主代理自身也正在运行同款 1 线程模型，则不要开同款子智能体，直接由主代理亲自执行（超并发或同模型自派会被拦截）；多线程员工在文件范围互斥时可并发派多包**。',
        '2. 整包连续产出：把整个模块或 3–5 项关联改动合并成 1 包一次写完，禁止拆成 T02b/T02c/T02d 碎卡；员工应并行读文件、连续改完所有文件后统一跑 1 次定向构建/单测。',
        '3. 子智能体生命周期由主代理按任务自主决策（看门狗兜底）：常规/独立功能包优先「一包一新工」直接新 spawn 干净 subagent（不花压缩费、防前缀膨大）；长周期强耦合整包可交给本地免费员工连续推进（底层自动积极压缩并由看门狗防死循环/假死），但空闲旧会话已过重时禁止用 send_message 塞下一包。',
        '4. 验收不重复构建：员工已贴出构建/测试通过摘要时，经理只核摘要与关键红线（钱/权限/密钥），禁止原样重跑一遍相同的 mvn/pnpm。',
        '5. 省 Token 控肥 + 压缩不失忆：局部修改优先 edit（apply_patch 报错先读对应行禁原样重试），大文件优先分段读，命令/构建日志默认截尾只看关键报错，禁止复述代码或写长交接单；开发修 bug 期全部改完再部署 1 次；压缩后需查早先精确原文/报错/字段约定时直接调 `crew_recall({ query })` 或 `crew_recall({ turn })`。',
        '6. 小改直出：改动 <40 行或简单排查时主代理直接动手，不走派单来回。',
        `7. ${FRONTEND_VISUAL_RULE}`,
        `8. ${MEDIA_AND_PATH_RULE}`,
        `9. ${HUMAN_READABLE_RULE}`,
      ].join('\n')
    }

    return [
      '【AI 施工队 · 硬规则】',
      `你是项目经理，只做：拆包、写工单、派活、验收、收尾。员工：${formatRoster()}。`,
      '1. 执行类活（跑命令、读文件、写代码、改代码、构建、部署）一律派给员工，不要自己做。',
      '2. 派活必须传 provider/model/reasoningEffort（取自 crew_employees）；不传等于用主模型跑，算违规。',
      '3. 一个工单只装一张可验收的小卡；先 crew_employees 看人，再 crew_order 出工单，再 subagent。',
      '4. 验收：你自己跑构建/测试，绿则过，红则派修复。',
      '5. 严格按员工线程上限派发：1线程员工单并发排队，多线程员工可并发派互不冲突的工单。',
      '6. 压缩后若需回查被压缩掉的精确原文、报错或字段约定，直接调 `crew_recall({ query })` 或 `crew_recall({ turn })`。',
      `7. ${FRONTEND_VISUAL_RULE}`,
      `8. ${MEDIA_AND_PATH_RULE}`,
      `9. ${HUMAN_READABLE_RULE}`,
      '例外：用户明确说「你自己做」；或改动 <20 行且不涉及权限/SQL/事务/并发。',
    ].join('\n')
  }

  ctx.effect(() => {
    const text = promptFor()
    if (!text) return undefined
    return ctx.systemPrompt.section({
      name: 'ai-crew',
      order: 3,
      text,
    })
  })

  applyClaude(ctx, {
    prompt: field(config, 'claudePrompt') !== false,
    tools: field(config, 'claudeTools') !== false,
  })

  attachCrossSessionMemory(ctx)
}
