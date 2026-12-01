#!/usr/bin/env node
/**
 * 施工队插件的流程修复同步脚本。
 * 用法（在本目录）：node apply.mjs
 *
 * 始终确保这些基础修复在桌面 profile 里（已存在则跳过）：
 *   applyPatch=true、压缩摘要走官方 deepseek-flash、撤掉七牛工人 w2、
 *   mcp-snowluma toolCallTimeoutMs=120000、显式 soloMain: false（若缺失）。
 *
 * 不改主力模型、不改工人 caps（自动派工规则由面板开关 soloMain 控制）。
 *
 * 并发：若 profile 里 soloMain 为 true，把 maxActiveSubagents 收到 1；
 * 为 false 且当前是 1，则恢复为 3。打开/关闭面板开关后请再跑一次本脚本并新开会话，
 * 并发上限才会写进 profile。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const USERPROFILE = process.env.USERPROFILE || 'C:\\Users\\18810'
const PROFILE = path.join(USERPROFILE, '.dsh', 'profiles', 'desktop', 'cordis.patch.yml')
const WORKSPACE_STORAGE = path.join(USERPROFILE, '.dsh', 'storages', 'workspace.json')
const SETUP = 'D:\\AI\\AIworkplace\\surfcore\\scripts\\setup-dsh.mjs'
const CHANGELOG = path.join(__dirname, 'APPLY-LOG.md')
const results = []

function readDshWorkspaces() {
  if (!fs.existsSync(WORKSPACE_STORAGE)) return []
  try {
    const raw = JSON.parse(fs.readFileSync(WORKSPACE_STORAGE, 'utf8'))
    const ids = Array.isArray(raw?.global?.workspaceIds) ? raw.global.workspaceIds : []
    const table = raw?.tables?.workspaces || {}
    const ordered = []
    const seen = new Set()
    for (const id of [...ids, ...Object.keys(table)]) {
      const rec = table[id]
      if (!rec?.path || seen.has(rec.path)) continue
      seen.add(rec.path)
      ordered.push({ title: rec.title || path.basename(rec.path), path: rec.path })
    }
    return ordered
  } catch {
    return []
  }
}

function yamlSingleQuote(str) {
  return `'${String(str).replace(/'/g, "''")}'`
}

function stamp() {
  return new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' }).replace(/[: ]/g, '-')
}

function backup(file) {
  const dir = path.dirname(file)
  const base = path.basename(file)
  const cur = fs.readFileSync(file)
  for (const name of fs.readdirSync(dir)) {
    if (!name.startsWith(base + '.bak-')) continue
    const existing = path.join(dir, name)
    try {
      if (fs.readFileSync(existing).equals(cur)) return existing
    } catch {}
  }
  const date = '2026-11-21'
  let dest = path.join(dir, `${base}.bak-${date}`)
  if (fs.existsSync(dest)) dest = path.join(dir, `${base}.bak-${date}-${stamp()}`)
  fs.copyFileSync(file, dest)
  return dest
}

function applyOnce(file, replacements, label) {
  if (!fs.existsSync(file)) {
    results.push({ file, label, status: 'missing' })
    return
  }
  let raw = fs.readFileSync(file, 'utf8')
  const eol = raw.includes('\r\n') ? '\r\n' : '\n'
  let text = raw.replace(/\r\n/g, '\n')
  const changes = []
  for (const { find, replace, name, already } of replacements) {
    if (already && text.includes(already) && !text.includes(find)) {
      changes.push({ name, status: 'already' })
      continue
    }
    if (!text.includes(find)) {
      changes.push({ name, status: 'not-found' })
      continue
    }
    text = text.replace(find, replace)
    changes.push({ name, status: 'updated' })
  }
  const pending = changes.filter((c) => c.status === 'updated')
  if (pending.length === 0) {
    results.push({
      file,
      label,
      status: changes.some((c) => c.status === 'not-found') ? 'partial-skip' : 'already',
      changes,
      backup: null,
    })
    return
  }
  const bak = backup(file)
  fs.writeFileSync(file, text.replace(/\n/g, eol), 'utf8')
  results.push({ file, label, status: 'updated', changes, backup: bak })
}

function soloMainOn(text) {
  return /(?:^|\n)\s*soloMain:\s*true\b/.test(text)
}

const profileBase = [
  {
    name: 'applyPatch',
    find: '          applyPatch: false',
    already: '          applyPatch: true',
    replace:
      '          # dsh-ai-crew: 打开 apply_patch。改回 false 即关闭。说明：D:\\AI\\AIworkplace\\plugins\\model-router\n          applyPatch: true',
  },
  {
    name: 'mcp-timeout',
    find: '        toolCallTimeoutMs: 725000',
    already: '        toolCallTimeoutMs: 120000',
    replace:
      '        # dsh-ai-crew: 超时改为 2 分钟。源值同步在 setup-dsh.mjs。\n        toolCallTimeoutMs: 120000',
  },
  {
    name: 'remove-qiniu-w2',
    find: `    workers: '{"w1":"magpie/basalt/IQ3_S","w2":"magpie/qnaigc/qiniu/conatus-free"}'`,
    already: `    workers: '{"w1":"magpie/basalt/IQ3_S"}'`,
    replace:
      `    # dsh-ai-crew: 去掉七牛免费工人 w2。w1 仍是 Basalt。\n    workers: '{"w1":"magpie/basalt/IQ3_S"}'`,
  },
  {
    name: 'selectedDefault-standard',
    find: '    default: standard\n    selectedDefault: cordis',
    already: '    selectedDefault: standard',
    replace:
      '    default: standard\n    # dsh-ai-crew: 写代码项目走 standard preset（避免 cordis 的“改 DSH 自身”提示，同时使 preset-standard 的 applyPatch 与压缩策略生效）。\n    selectedDefault: standard',
  },
  {
    name: 'preset-standard-compaction-name',
    find: '          - id: compaction-basic\n            config:\n              headroomTokens: 4000',
    already: "          - id: compaction-basic\n            name: '@deepseek-ai/dsh-compaction-basic'\n            config:",
    replace:
      "          - id: compaction-basic\n            name: '@deepseek-ai/dsh-compaction-basic'\n            config:\n              headroomTokens: 4000",
  },
  {
    name: 'preset-standard-threshold-ratio-095',
    find: '              headroomTokens: 4000\n              thresholdRatio: 0.8',
    already: '              thresholdRatio: 0.95',
    replace:
      '              headroomTokens: 4000\n              # dsh-ai-crew: 放宽比例帽到 0.95，让压缩触发精确服从「最大上下文 - 思考/输出 - headroomTokens」。\n              thresholdRatio: 0.95',
  },
  {
    name: 'preset-standard-tool-pruner-tune',
    find: '              thresholdChars: 8192\n              headChars: 4096\n              tailChars: 1024',
    already: '              thresholdChars: 6144\n              headChars: 2560\n              tailChars: 1536',
    replace:
      '              # dsh-ai-crew: 入场瘦身（>6KB 才裁，不误伤普通读文件，保留更完整的末尾报错堆栈，100% 保前缀缓存）。\n              thresholdChars: 6144\n              headChars: 2560\n              tailChars: 1536',
  },
  {
    name: 'soloMain-default-false',
    find: '    defaultWorker: ""\n- id: agent-default-model\n',
    already: 'soloMain:',
    replace:
      '    defaultWorker: ""\n    # dsh-ai-crew: 单主代理开关，默认关（保持施工队自动派工）。在「施工队」面板勾选可打开。\n    soloMain: false\n- id: agent-default-model\n',
  },
  {
    name: 'localBoost-default-true',
    find: '    soloMain: false\n- id: agent-default-model\n',
    already: 'localBoost:',
    replace:
      `    soloMain: false\n    # dsh-ai-crew: 极速出码白名单开关，默认开（未排除工作区只留极简编码工具、对所有员工生效）。\n    localBoost: true\n- id: agent-default-model\n`,
  },
  {
    name: 'root-compaction-flash',
    find: `- id: compaction-basic
  name: "@deepseek-ai/dsh-compaction-basic"
  config:
    modelPolicies:
      - provider: magpie
        model: basalt/IQ3_S
        headroomTokens: 16000
`,
    already: '    summarizationProvider: deepseek-official',
    replace: `- id: compaction-basic
  name: "@deepseek-ai/dsh-compaction-basic"
  config:
    # dsh-ai-crew: 压缩摘要走官方 flash，避免 Basalt 会话继承本机模型做压缩。
    summarizationProvider: deepseek-official
    summarizationModel: deepseek-flash
    modelPolicies:
      - provider: magpie
        model: basalt/IQ3_S
        headroomTokens: 16000
        summarizationProvider: deepseek-official
        summarizationModel: deepseek-flash
      - provider: magpie
        model: qnaigc/qiniu/conatus-free
        summarizationProvider: deepseek-official
        summarizationModel: deepseek-flash
`,
  },
]

const setupReplacements = [
  {
    name: 'setup-dsh-snowluma-timeout',
    find: `'mcp-snowluma': { serverName: 'snowluma', script: path.join(REPO_ROOT, 'src', 'mcp-snowluma-safe.js'), toolCallTimeoutMs: 725000 },`,
    already: 'toolCallTimeoutMs: 120000 },',
    replace: `'mcp-snowluma': { serverName: 'snowluma', script: path.join(REPO_ROOT, 'src', 'mcp-snowluma-safe.js'), toolCallTimeoutMs: 120000 }, // dsh-ai-crew: 2 minutes (was 725000)`,
  },
]

function isLocalModelRoute(route) {
  return /(?:^|[/:_-])(basalt|lm-studio|ollama|local|localhost|127\.0\.0\.1|strata)(?:[/:_-]|$)/i.test(String(route || ''))
}

function defaultThreadsFor(route) {
  return isLocalModelRoute(route) ? 1 : 3
}

/** Ensure every configured worker has an explicit threads limit (local -> 1, cloud -> 3; preserves manual values). */
function syncWorkerThreads(file) {
  if (!fs.existsSync(file)) return 3
  let raw = fs.readFileSync(file, 'utf8')
  const eol = raw.includes('\r\n') ? '\r\n' : '\n'
  let text = raw.replace(/\r\n/g, '\n')

  const crewStart = text.indexOf('- id: ai-crew\n')
  if (crewStart === -1) return 3
  const nextRow = text.indexOf('\n- id: ', crewStart + 10)
  const crewEnd = nextRow === -1 ? text.length : nextRow
  const block = text.slice(crewStart, crewEnd)

  const wMatch = block.match(/^    workers:\s*(.+(?:\n      .*)*)/m)
  if (!wMatch) return 3
  let workers = {}
  try { workers = JSON.parse(unquoteYamlString(wMatch[1].replace(/\r?\n\s+/g, ' '))) } catch { return 3 }

  const tMatch = block.match(/^    threads:\s*(.+(?:\n      .*)*)/m)
  let threads = {}
  if (tMatch) {
    try { threads = JSON.parse(unquoteYamlString(tMatch[1].replace(/\r?\n\s+/g, ' '))) } catch { threads = {} }
  }

  const changes = []
  let dirty = !tMatch
  let totalThreads = 0
  for (const [id, route] of Object.entries(workers)) {
    const cur = Number(threads[id])
    if (Number.isFinite(cur) && cur >= 1) {
      totalThreads += Math.floor(cur)
      changes.push({ name: `threads-${id}=${Math.floor(cur)}`, status: 'already' })
    } else {
      const def = defaultThreadsFor(route)
      threads[id] = def
      totalThreads += def
      dirty = true
      changes.push({ name: `threads-${id}=${def}`, status: 'updated' })
    }
  }

  if (dirty) {
    const nextLine = `    threads: ${yamlSingleQuote(JSON.stringify(threads))}`
    let updatedBlock
    if (tMatch) {
      updatedBlock = block.replace(/^    threads:.*(?:\n      .*)*/m, nextLine)
    } else {
      updatedBlock = block.replace(/(\n    contexts:.*(?:\n      .*)*)/m, `$1\n${nextLine}`)
      if (updatedBlock === block) updatedBlock = `${block}\n${nextLine}`
    }
    text = text.slice(0, crewStart) + updatedBlock + text.slice(crewEnd)
    const bak = backup(file)
    fs.writeFileSync(file, text.replace(/\n/g, eol), 'utf8')
    results.push({ file, label: '同步全部员工并发线程数', status: 'updated', changes, backup: bak })
  } else {
    results.push({ file, label: '同步全部员工并发线程数', status: 'already', changes, backup: null })
  }
  return Math.max(3, Math.min(12, totalThreads || 3))
}

function syncSubagentConcurrency(file, desiredMax = 3) {
  if (!fs.existsSync(file)) return
  const raw = fs.readFileSync(file, 'utf8')
  const eol = raw.includes('\r\n') ? '\r\n' : '\n'
  const text = raw.replace(/\r\n/g, '\n')
  const on = soloMainOn(text)
  const target = on ? 1 : Math.max(3, Math.min(12, Number(desiredMax) || 3))
  const m = text.match(/^    maxActiveSubagents:\s*(\d+)/m)
  if (!m) return
  const cur = Number(m[1])
  if (cur === target) {
    results.push({
      file,
      label: `maxActiveSubagents (${on ? 'soloMain → 1' : `员工总线程 → ${target}`})`,
      status: 'already',
      changes: [{ name: `maxActiveSubagents=${target}`, status: 'already' }],
      backup: null,
    })
    return
  }
  let next = text.replace(/^    # dsh-ai-crew: 单主代理已打开.*\n/m, '')
  next = next.replace(
    /^    maxActiveSubagents:\s*\d+/m,
    on
      ? `    # dsh-ai-crew: 单主代理已打开，并发收紧为 1。关掉 soloMain 后跑 apply.mjs 会恢复。\n    maxActiveSubagents: 1`
      : `    maxActiveSubagents: ${target}`,
  )
  const bak = backup(file)
  fs.writeFileSync(file, next.replace(/\n/g, eol), 'utf8')
  results.push({
    file,
    label: `maxActiveSubagents (${cur} → ${target})`,
    status: 'updated',
    changes: [{ name: `maxActiveSubagents=${target}`, status: 'updated' }],
    backup: bak,
  })
}

function writeChangelog() {
  const now = new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })
  const lines = ['# 施工队流程修复对照', '', `最近一次 apply.mjs（Asia/Shanghai）：${now}`, '']
  for (const r of results) {
    lines.push(`## ${r.label}`)
    lines.push(`- 文件：\`${r.file}\``)
    lines.push(`- 结果：${r.status}`)
    if (r.backup) lines.push(`- 备份：\`${r.backup}\``)
    if (r.changes) {
      for (const c of r.changes) lines.push(`- ${c.name}: ${c.status}`)
    }
    lines.push('')
  }
  lines.push('`soloMain` 默认 false。在「施工队」面板勾选「单主代理」后，再跑一次 `node apply.mjs` 以同步并发上限，然后新开会话。')
  fs.writeFileSync(CHANGELOG, lines.join('\n'), 'utf8')
}

function syncWorkspaces(file) {
  if (!fs.existsSync(file)) return
  const wsList = readDshWorkspaces()
  const knownLine = `    knownWorkspaces: ${yamlSingleQuote(JSON.stringify(wsList))}`
  const defaultExcluded = wsList
    .filter((w) => /[/\\]surfcore[/\\]state/i.test(w.path))
    .map((w) => w.path)
  const excludedLine = `    excludedWorkspaces: ${yamlSingleQuote(JSON.stringify(defaultExcluded))}`

  let raw = fs.readFileSync(file, 'utf8')
  const eol = raw.includes('\r\n') ? '\r\n' : '\n'
  let text = raw.replace(/\r\n/g, '\n')
  const changes = []

  // Match a possibly multi-line folded YAML key under ai-crew.config (4-space key + 6+ space continuation lines)
  const kvRegex = (key) => new RegExp(`^    ${key}:.*(?:\\n      .*)*`, 'm')

  // Drop legacy blacklist fields if present (including any folded continuation lines)
  if (kvRegex('pruneAllowPaths').test(text)) {
    text = text.replace(new RegExp(`^    pruneAllowPaths:.*(?:\\n      .*)*\\n?`, 'm'), '')
    changes.push({ name: 'remove-legacy-pruneAllowPaths', status: 'updated' })
  }
  if (kvRegex('pruneToolPrefixes').test(text)) {
    text = text.replace(new RegExp(`^    pruneToolPrefixes:.*(?:\\n      .*)*\\n?`, 'm'), '')
    changes.push({ name: 'remove-legacy-pruneToolPrefixes', status: 'updated' })
  }

  // Ensure excludedWorkspaces exists (never overwrite user's checked choices!)
  if (/^    excludedWorkspaces:/m.test(text)) {
    changes.push({ name: 'excludedWorkspaces-default', status: 'already' })
  } else if (text.includes('\n- id: agent-default-model\n')) {
    text = text.replace('\n- id: agent-default-model\n', `\n${excludedLine}\n- id: agent-default-model\n`)
    changes.push({ name: 'excludedWorkspaces-default', status: 'updated' })
  }

  // Sync knownWorkspaces catalog from ~/.dsh/storages/workspace.json (replace full multi-line value safely)
  const knownRe = kvRegex('knownWorkspaces')
  const knownMatch = text.match(knownRe)
  if (knownMatch) {
    // Normalize YAML folded single-quoted value to compare actual JSON content, avoiding unnecessary rewrites
    const existingRaw = knownMatch[0].replace(/^    knownWorkspaces:\s*/, '').replace(/\r?\n\s+/g, ' ')
    const existingVal = unquoteYamlString(existingRaw)
    if (existingVal === JSON.stringify(wsList)) {
      changes.push({ name: 'knownWorkspaces-sync', status: 'already' })
    } else {
      text = text.replace(knownRe, knownLine)
      changes.push({ name: 'knownWorkspaces-sync', status: 'updated' })
    }
  } else if (text.includes('\n- id: agent-default-model\n')) {
    text = text.replace('\n- id: agent-default-model\n', `\n${knownLine}\n- id: agent-default-model\n`)
    changes.push({ name: 'knownWorkspaces-sync', status: 'updated' })
  }

  const updated = changes.some((c) => c.status === 'updated')
  if (!updated) {
    results.push({ file, label: '同步工作区列表与默认排除项', status: 'already', changes, backup: null })
    return
  }
  const bak = backup(file)
  fs.writeFileSync(file, text.replace(/\n/g, eol), 'utf8')
  results.push({ file, label: '同步工作区列表与默认排除项', status: 'updated', changes, backup: bak })
}

/** Parse model -> supported reasoningEfforts keys declared in desktop profile. */
function parseSupportedEfforts(text) {
  const map = new Map()
  const lines = text.split('\n')
  let curProvider = ''
  let curModel = ''
  let inEfforts = false
  let effortsIndent = 0
  for (const line of lines) {
    const pMatch = line.match(/^      ([a-zA-Z0-9_.-]+):\s*$/)
    if (pMatch) {
      curProvider = pMatch[1]
      curModel = ''
      inEfforts = false
      continue
    }
    const mMatch = line.match(/^          - id:\s*['"]?([^'"\s]+)['"]?\s*$/)
    if (mMatch && curProvider) {
      curModel = `${curProvider}/${mMatch[1]}`
      inEfforts = false
      continue
    }
    if (curModel && /^            reasoningEfforts:\s*$/.test(line)) {
      inEfforts = true
      effortsIndent = 14
      if (!map.has(curModel)) map.set(curModel, [])
      continue
    }
    if (inEfforts) {
      const indent = line.match(/^(\s*)/)[1].length
      if (line.trim() === '' || indent < effortsIndent) {
        inEfforts = false
      } else {
        const kMatch = line.match(/^\s+['"]?([^'":\s]+)['"]?\s*:/)
        if (kMatch) map.get(curModel).push(kMatch[1])
      }
    }
  }
  return map
}

function pickDefaultEffort(route, supportedMap) {
  const list = supportedMap.get(route)
  if (Array.isArray(list) && list.length > 0) {
    if (list.includes('medium')) return 'medium'
    if (list.includes('low')) return 'low'
    return ''
  }
  if (/deepseek-flash|deepseek-reasoner|gpt-5|gpt-6|codex|basalt/i.test(String(route || ''))) {
    return /deepseek-flash/i.test(String(route || '')) ? 'low' : 'medium'
  }
  return ''
}

function unquoteYamlString(raw) {
  const s = raw.trim()
  if (s.startsWith("'") && s.endsWith("'")) return s.slice(1, -1).replace(/''/g, "'")
  if (s.startsWith('"') && s.endsWith('"')) {
    try { return JSON.parse(s) } catch { return s.slice(1, -1) }
  }
  return s
}

/** Ensure every configured worker (w1, w2, w3...) whose model supports reasoningEfforts has a non-empty default effort. */
function syncWorkerEfforts(file) {
  if (!fs.existsSync(file)) return
  let raw = fs.readFileSync(file, 'utf8')
  const eol = raw.includes('\r\n') ? '\r\n' : '\n'
  let text = raw.replace(/\r\n/g, '\n')

  const crewStart = text.indexOf('- id: ai-crew\n')
  if (crewStart === -1) return
  const nextRow = text.indexOf('\n- id: ', crewStart + 10)
  const crewEnd = nextRow === -1 ? text.length : nextRow
  const block = text.slice(crewStart, crewEnd)

  const wMatch = block.match(/^    workers:\s*(.+(?:\n      .*)*)/m)
  const eMatch = block.match(/^    efforts:\s*(.+(?:\n      .*)*)/m)
  if (!wMatch || !eMatch) return

  let workers = {}
  let efforts = {}
  try { workers = JSON.parse(unquoteYamlString(wMatch[1].replace(/\r?\n\s+/g, ' '))) } catch { return }
  try { efforts = JSON.parse(unquoteYamlString(eMatch[1].replace(/\r?\n\s+/g, ' '))) } catch { efforts = {} }

  const supported = parseSupportedEfforts(text)
  const changes = []
  let dirty = false
  for (const [id, route] of Object.entries(workers)) {
    const cur = typeof efforts[id] === 'string' ? efforts[id].trim() : ''
    if (cur) {
      changes.push({ name: `effort-${id}`, status: 'already' })
      continue
    }
    const def = pickDefaultEffort(String(route || ''), supported)
    if (def) {
      efforts[id] = def
      dirty = true
      changes.push({ name: `effort-${id}=${def}`, status: 'updated' })
    } else {
      changes.push({ name: `effort-${id}(no-efforts)`, status: 'already' })
    }
  }

  if (!dirty) {
    results.push({ file, label: '同步全部员工默认推理档位', status: 'already', changes, backup: null })
    return
  }
  const nextLine = `    efforts: ${yamlSingleQuote(JSON.stringify(efforts))}`
  const updatedBlock = block.replace(/^    efforts:.*(?:\n      .*)*/m, nextLine)
  text = text.slice(0, crewStart) + updatedBlock + text.slice(crewEnd)
  const bak = backup(file)
  fs.writeFileSync(file, text.replace(/\n/g, eol), 'utf8')
  results.push({ file, label: '同步全部员工默认推理档位', status: 'updated', changes, backup: bak })
}

const VALID_MAIN_COMPACTION_MODES = new Set(['aggressive', 'standard', 'economy'])

function defaultMainCompactionFor(route) {
  return isLocalModelRoute(route) ? 'aggressive' : 'standard'
}

// Built-in model windows (verified from real DSH session headers for built-in providers)
const BUILTIN_MODEL_WINDOWS = {
  'deepseek-account/deepseek-flash': { contextWindow: 1048576, maxTokens: 256000 },
  'deepseek-official/deepseek-flash': { contextWindow: 1048576, maxTokens: 256000 },
  'deepseek-account/deepseek-reasoner': { contextWindow: 131072, maxTokens: 65536 },
  'deepseek-official/deepseek-reasoner': { contextWindow: 131072, maxTokens: 65536 },
  'deepseek-account/deepseek-chat': { contextWindow: 131072, maxTokens: 8192 },
  'deepseek-official/deepseek-chat': { contextWindow: 131072, maxTokens: 8192 },
}

/** Parse provider/model -> { contextWindow, maxTokens } from llm-pi-ai config in profile. */
function parseModelWindows(text) {
  const map = new Map(Object.entries(BUILTIN_MODEL_WINDOWS))
  const lines = text.split('\n')
  let curProvider = ''
  let curRoute = ''
  for (const line of lines) {
    const pMatch = line.match(/^      ([a-zA-Z0-9_.-]+):\s*$/)
    if (pMatch) { curProvider = pMatch[1]; curRoute = ''; continue }
    const mMatch = line.match(/^          - id:\s*['"]?([^'"\s]+)['"]?\s*$/)
    if (mMatch && curProvider) {
      curRoute = `${curProvider}/${mMatch[1]}`
      if (!map.has(curRoute)) map.set(curRoute, { contextWindow: 0, maxTokens: 0 })
      continue
    }
    if (curRoute) {
      const cw = line.match(/^            contextWindow:\s*(\d+)/)
      if (cw) map.get(curRoute).contextWindow = Number(cw[1])
      const mt = line.match(/^            maxTokens:\s*(\d+)/)
      if (mt) map.get(curRoute).maxTokens = Number(mt[1])
    }
  }
  return map
}

/**
 * Exact anti-overflow compaction threshold formula:
 * - baseHeadroom: 8,000 when summarizer=flash (absorbs sudden tool-output jump);
 *                 12,000 when summarizer=self (absorbs tool jump + compaction prompt + summary reserve)
 * - standard:     最大上下文 - 思考/输出(maxTokens) - baseHeadroom
 * - aggressive:   在标准压缩基础上 -10%
 * - economy:      云端大窗口稳态上限 250K；中小窗口自动取 min(250K, aggressiveTrigger)
 */
const ECONOMY_STEADY_CAP_TOKENS = 250000

function standardHeadroomFor(summarizer) {
  return summarizer === 'self' ? 12000 : 8000
}

function headroomForMode(mode, route, windowsMap, summarizer = 'flash') {
  const isLocal = isLocalModelRoute(route)
  const info = windowsMap.get(route) || {}
  const cw = info.contextWindow || (isLocal ? 192000 : 256000)
  const mt = info.maxTokens || (isLocal ? 24000 : 16000)
  const baseHeadroom = standardHeadroomFor(summarizer)
  const standardTrigger = Math.max(16000, cw - mt - baseHeadroom)
  const aggressiveTrigger = Math.round(standardTrigger * 0.90)
  if (mode === 'economy') {
    const target = Math.min(ECONOMY_STEADY_CAP_TOKENS, aggressiveTrigger)
    return Math.max(baseHeadroom, cw - mt - target)
  }
  if (mode === 'aggressive') {
    return Math.max(baseHeadroom, cw - mt - aggressiveTrigger)
  }
  return baseHeadroom
}

function splitRoute(route) {
  const s = String(route || '').trim()
  const idx = s.indexOf('/')
  if (idx <= 0) return null
  return { provider: s.slice(0, idx), model: s.slice(idx + 1) }
}

function renderModelPoliciesYaml(entries, indentSpaces, summarizer = 'flash') {
  const pad = ' '.repeat(indentSpaces)
  const itemPad = ' '.repeat(indentSpaces + 2)
  const fieldPad = ' '.repeat(indentSpaces + 4)
  const lines = [`${pad}modelPolicies:`]
  for (const e of entries) {
    lines.push(`${itemPad}- provider: ${e.provider}`)
    lines.push(`${fieldPad}model: ${e.model}`)
    if (e.headroomTokens) lines.push(`${fieldPad}headroomTokens: ${e.headroomTokens}`)
    if (summarizer === 'flash') {
      lines.push(`${fieldPad}summarizationProvider: deepseek-official`)
      lines.push(`${fieldPad}summarizationModel: deepseek-flash`)
    }
  }
  return lines.join('\n')
}

/**
 * Sync main model `compactions` mode + `summarizer` in ai-crew config
 * AND write matching anti-overflow `headroomTokens` policies into both root &
 * preset-standard `compaction-basic` blocks.
 */
function syncCompactionPolicies(file) {
  if (!fs.existsSync(file)) return
  let raw = fs.readFileSync(file, 'utf8')
  const eol = raw.includes('\r\n') ? '\r\n' : '\n'
  let text = raw.replace(/\r\n/g, '\n')

  const crewStart = text.indexOf('- id: ai-crew\n')
  if (crewStart === -1) return
  const nextRow = text.indexOf('\n- id: ', crewStart + 10)
  const crewEnd = nextRow === -1 ? text.length : nextRow
  let block = text.slice(crewStart, crewEnd)

  const mainMatch = block.match(/^    main:\s*(.+)$/m)
  const wMatch = block.match(/^    workers:\s*(.+(?:\n      .*)*)/m)
  const mainRoute = mainMatch ? unquoteYamlString(mainMatch[1]) : ''
  let workers = {}
  if (wMatch) {
    try { workers = JSON.parse(unquoteYamlString(wMatch[1].replace(/\r?\n\s+/g, ' '))) } catch {}
  }

  const cMatch = block.match(/^    compactions:\s*(.+(?:\n      .*)*)/m)
  let rawCompactions = {}
  if (cMatch) {
    try { rawCompactions = JSON.parse(unquoteYamlString(cMatch[1].replace(/\r?\n\s+/g, ' '))) } catch {}
  }
  const sMatch = block.match(/^    summarizer:\s*(.+)$/m)
  const summarizer = sMatch && unquoteYamlString(sMatch[1]).toLowerCase() === 'self' ? 'self' : 'flash'

  const changes = []
  const rawMain = String(rawCompactions.main || '').trim().toLowerCase()
  const mainMode = VALID_MAIN_COMPACTION_MODES.has(rawMain) ? rawMain : defaultMainCompactionFor(mainRoute)
  const nextCompactions = { main: mainMode }
  const nextJson = JSON.stringify(nextCompactions)
  const prevJson = cMatch ? JSON.stringify(rawCompactions) : ''
  let dirtyCrew = !cMatch || prevJson !== nextJson
  changes.push({ name: `compactions-main=${mainMode}`, status: dirtyCrew ? 'updated' : 'already' })

  if (dirtyCrew) {
    const nextLine = `    compactions: ${yamlSingleQuote(nextJson)}`
    if (cMatch) {
      block = block.replace(/^    compactions:.*(?:\n      .*)*/m, nextLine)
    } else {
      const replaced = block.replace(/(\n    threads:.*(?:\n      .*)*)/m, `$1\n${nextLine}`)
      block = replaced !== block ? replaced : `${block}\n${nextLine}`
    }
  }
  if (!sMatch) {
    const sumLine = `    summarizer: ${summarizer}`
    const replaced = block.replace(/(\n    compactions:.*(?:\n      .*)*)/m, `$1\n${sumLine}`)
    block = replaced !== block ? replaced : `${block}\n${sumLine}`
    dirtyCrew = true
    changes.push({ name: `summarizer=${summarizer}`, status: 'updated' })
  } else {
    changes.push({ name: `summarizer=${summarizer}`, status: 'already' })
  }
  if (dirtyCrew) {
    text = text.slice(0, crewStart) + block + text.slice(crewEnd)
  }

  // Build per-model compaction policies for native `compaction-basic`
  const windowsMap = parseModelWindows(text)
  const baseHeadroom = standardHeadroomFor(summarizer)
  const policyByRoute = new Map()
  const addPolicy = (route, mode) => {
    const sp = splitRoute(route)
    if (!sp) return
    const key = `${sp.provider}/${sp.model}`
    const hr = headroomForMode(mode, key, windowsMap, summarizer)
    const prev = policyByRoute.get(key)
    if (!prev || hr > prev.headroomTokens) {
      policyByRoute.set(key, { provider: sp.provider, model: sp.model, headroomTokens: hr })
    }
  }
  for (const route of Object.values(workers)) {
    if (isLocalModelRoute(route)) {
      addPolicy(route, 'aggressive')
    }
  }
  if (mainRoute && (isLocalModelRoute(mainRoute) || mainMode !== 'standard')) {
    addPolicy(mainRoute, mainMode)
  }
  if (!policyByRoute.has('magpie/qnaigc/qiniu/conatus-free')) {
    policyByRoute.set('magpie/qnaigc/qiniu/conatus-free', {
      provider: 'magpie',
      model: 'qnaigc/qiniu/conatus-free',
      headroomTokens: 0,
    })
  }
  const policyList = [...policyByRoute.values()]

  let dirtyPolicies = false
  // Sync preset-standard default headroomTokens (anti-overflow cushion: 8000 flash / 12000 self)
  const stdHrRe = /^(              headroomTokens:\s*)(\d+)$/m
  const stdHrMatch = text.match(stdHrRe)
  if (stdHrMatch && Number(stdHrMatch[2]) !== baseHeadroom) {
    text = text.replace(stdHrRe, `$1${baseHeadroom}`)
    dirtyPolicies = true
    changes.push({ name: `preset-standard-headroomTokens=${baseHeadroom}`, status: 'updated' })
  } else if (stdHrMatch) {
    changes.push({ name: `preset-standard-headroomTokens=${baseHeadroom}`, status: 'already' })
  }

  // 1) Root compaction-basic modelPolicies (4-space indent, children >= 6 spaces)
  const rootRe = /^    modelPolicies:(?:\n      .+)+/m
  const rootBlock = renderModelPoliciesYaml(policyList, 4, summarizer)
  const rootMatch = text.match(rootRe)
  if (rootMatch && rootMatch[0] !== rootBlock) {
    text = text.replace(rootRe, rootBlock)
    dirtyPolicies = true
    changes.push({ name: 'root-modelPolicies', status: 'updated' })
  } else if (rootMatch) {
    changes.push({ name: 'root-modelPolicies', status: 'already' })
  }

  // 2) preset-standard compaction-basic modelPolicies (14-space indent, children >= 16 spaces)
  const stdRe = /^              modelPolicies:(?:\n                .+)+/m
  const stdBlock = renderModelPoliciesYaml(policyList, 14, summarizer)
  const stdMatch = text.match(stdRe)
  if (stdMatch && stdMatch[0] !== stdBlock) {
    text = text.replace(stdRe, stdBlock)
    dirtyPolicies = true
    changes.push({ name: 'preset-standard-modelPolicies', status: 'updated' })
  } else if (stdMatch) {
    changes.push({ name: 'preset-standard-modelPolicies', status: 'already' })
  }

  const bcPath = path.join(USERPROFILE, '.dsh', 'profiles', 'desktop', 'node_modules', 'billion-context')
  const hasBillionContext = fs.existsSync(bcPath)
  const note = hasBillionContext
    ? '提示：检测到已安装 billion-context 插件（会接管并禁用 DSH 原生 compaction-basic）；如需让原生按模型摘要压缩阈值生效，请在 DSH 插件管理里停用 billion-context 并重启。'
    : undefined

  if (!dirtyCrew && !dirtyPolicies) {
    results.push({ file, label: '同步主模型压缩模式与底层策略', status: 'already', changes, ...(note ? { note } : {}), backup: null })
    return
  }
  const bak = backup(file)
  fs.writeFileSync(file, text.replace(/\n/g, eol), 'utf8')
  results.push({ file, label: '同步主模型压缩模式与底层策略', status: 'updated', changes, ...(note ? { note } : {}), backup: bak })
}

if (!fs.existsSync(PROFILE)) {
  console.error('找不到 profile：' + PROFILE)
  process.exit(1)
}
applyOnce(PROFILE, profileBase, 'desktop profile 基础修复 + soloMain')
applyOnce(SETUP, setupReplacements, 'setup-dsh.mjs MCP 超时源值')
const desiredMax = syncWorkerThreads(PROFILE)
syncSubagentConcurrency(PROFILE, desiredMax)
syncWorkerEfforts(PROFILE)
syncCompactionPolicies(PROFILE)
syncWorkspaces(PROFILE)
writeChangelog()
console.log(JSON.stringify(results, null, 2))
console.log('对照：' + CHANGELOG)
