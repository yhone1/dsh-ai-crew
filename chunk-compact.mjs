#!/usr/bin/env node
/**
 * Universal Chunked Map-Reduce Compactor (model-agnostic: works for ANY cloud or local model).
 *
 * When a huge session (e.g. 400K–800K from a 1M model) needs to continue on a smaller-window
 * cloud or local model (e.g. 128K reasoner, 192K basalt, 272K codex), single-shot compaction
 * overflows with HTTP 400. This tool safely chunks the uncompacted transcript into ~35%-window
 * batches, summarizes each batch sequentially (Map), merges them into one <compacted-summary>
 * (Reduce), and writes a clean handoff file without ever mutating the original .jsonl.zstd log.
 *
 * Usage:
 *   node chunk-compact.mjs --latest [--model provider/model] [--window 128000] [--out path.md]
 *   node chunk-compact.mjs <session.v4.jsonl.zstd> [--model provider/model] [--window 128000]
 */
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'

const USERPROFILE = process.env.USERPROFILE || 'C:\\Users\\18810'
const PROFILE = path.join(USERPROFILE, '.dsh', 'profiles', 'desktop', 'cordis.patch.yml')
const SESSIONS_ROOT = path.join(USERPROFILE, '.dsh', 'sessions')

function decompressMultiFrame(buf) {
  const magic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
  const offsets = []
  let idx = 0
  while ((idx = buf.indexOf(magic, idx)) !== -1) { offsets.push(idx); idx += 4 }
  const chunks = []
  for (let i = 0; i < offsets.length; i++) {
    const end = i + 1 < offsets.length ? offsets[i + 1] : buf.length
    try { chunks.push(zlib.zstdDecompressSync(buf.subarray(offsets[i], end))) } catch {}
  }
  return Buffer.concat(chunks).toString('utf8')
}

function findLatestSession() {
  const found = []
  if (!fs.existsSync(SESSIONS_ROOT)) return null
  for (const ws of fs.readdirSync(SESSIONS_ROOT)) {
    const wsDir = path.join(SESSIONS_ROOT, ws)
    try { if (!fs.statSync(wsDir).isDirectory()) continue } catch { continue }
    for (const sid of fs.readdirSync(wsDir)) {
      const f = path.join(wsDir, sid, 'session.v4.jsonl.zstd')
      if (fs.existsSync(f)) found.push({ f, t: fs.statSync(f).mtimeMs })
    }
  }
  found.sort((a, b) => b.t - a.t)
  return found[0]?.f || null
}

function extractText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter((p) => p?.type === 'text' && typeof p.text === 'string').map((p) => p.text).join('\n')
}

function parseProvidersFromProfile() {
  const providers = new Map()
  if (!fs.existsSync(PROFILE)) return providers
  const lines = fs.readFileSync(PROFILE, 'utf8').replace(/\r\n/g, '\n').split('\n')
  let cur = null
  for (const line of lines) {
    const pMatch = line.match(/^      ([a-zA-Z0-9_.-]+):\s*$/)
    if (pMatch) {
      cur = { id: pMatch[1], baseURL: '', apiKeyEnv: '', api: 'openai-completions', models: new Map() }
      providers.set(cur.id, cur)
      continue
    }
    if (!cur) continue
    const bu = line.match(/^        baseURL:\s*['"]?([^'"\s]+)['"]?\s*$/)
    if (bu) { cur.baseURL = bu[1]; continue }
    const ak = line.match(/^        apiKeyEnv:\s*['"]?([^'"\s]+)['"]?\s*$/)
    if (ak) { cur.apiKeyEnv = ak[1]; continue }
    const ap = line.match(/^        api:\s*['"]?([^'"\s]+)['"]?\s*$/)
    if (ap) { cur.api = ap[1]; continue }
    const mid = line.match(/^          - id:\s*['"]?([^'"\s]+)['"]?\s*$/)
    if (mid) { cur._curModel = mid[1]; cur.models.set(mid[1], { contextWindow: 0 }); continue }
    const cw = line.match(/^            contextWindow:\s*(\d+)/)
    if (cw && cur._curModel) cur.models.get(cur._curModel).contextWindow = Number(cw[1])
  }
  return providers
}

export function buildChunks(events, targetWindowTokens = 128000) {
  let curTurn = 0
  let lastShadowEndSeq = -1
  for (const ev of events) {
    const endSeq = Number(ev?.surfaceOp?.endSeq)
    if (ev?.surfaceOp?.op === 'replace' && Number.isFinite(endSeq)) {
      lastShadowEndSeq = Math.max(lastShadowEndSeq, endSeq)
    }
  }
  const items = []
  for (const ev of events) {
    if (!ev || typeof ev !== 'object') continue
    if (ev.type === 'turn/start' && Number(ev.data?.turn) > 0) curTurn = Number(ev.data.turn)
    if (Number.isFinite(ev.seq) && ev.seq <= lastShadowEndSeq) continue
    if (ev.type === 'user/message') {
      const t = extractText(ev.data?.content).trim()
      if (!t || t.startsWith('<system-reminder>') || t.startsWith('Time sampled while preparing')) continue
      items.push(`[Turn ${curTurn} USER]\n${t.slice(0, 6000)}`)
    } else if (ev.type === 'assistant/message') {
      const t = extractText(ev.data?.message?.content ?? ev.data?.content).trim()
      if (t) items.push(`[Turn ${curTurn} ASSISTANT]\n${t.slice(0, 6000)}`)
    } else if (ev.type === 'tool/result') {
      const name = String(ev.data?.name || ev.data?.toolName || 'tool')
      const t = extractText(ev.data?.message?.content ?? ev.data?.content).trim()
      if (t) items.push(`[Turn ${curTurn} TOOL:${name}]\n${t.slice(0, 1800)}`)
    }
  }
  // Safe ~35% window per batch (~3 chars/token), clamped 24K..180K chars
  const chunkCharBudget = Math.max(24000, Math.min(180000, Math.floor(targetWindowTokens * 0.35 * 3)))
  const chunks = []
  let cur = []
  let curLen = 0
  for (const item of items) {
    if (cur.length > 0 && curLen + item.length + 2 > chunkCharBudget) {
      chunks.push(cur.join('\n\n'))
      cur = []
      curLen = 0
    }
    cur.push(item)
    curLen += item.length + 2
  }
  if (cur.length > 0) chunks.push(cur.join('\n\n'))
  return { chunks, totalItems: items.length, chunkCharBudget }
}

async function callOpenAiCompat(endpoint, apiKey, model, systemPrompt, userPrompt) {
  const url = `${endpoint.replace(/\/+$/, '')}/chat/completions`
  const headers = { 'Content-Type': 'application/json' }
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`
  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model,
      temperature: 0.2,
      max_tokens: 4096,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
    }),
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`)
  const data = await res.json()
  return String(data?.choices?.[0]?.message?.content || '').trim()
}

export async function runChunkCompaction({ sessionFile, modelRoute, windowTokens, outFile, dryRun = false }) {
  const rawText = decompressMultiFrame(fs.readFileSync(sessionFile))
  const events = rawText.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
  const header = events[0] || {}
  const cwd = header.cwd || process.cwd()
  const sid = String(header.id || path.basename(path.dirname(sessionFile))).slice(0, 16)

  const providers = parseProvidersFromProfile()
  let providerId = ''
  let modelId = ''
  if (modelRoute && modelRoute.includes('/')) {
    const at = modelRoute.indexOf('/')
    providerId = modelRoute.slice(0, at)
    modelId = modelRoute.slice(at + 1)
  } else {
    for (let i = events.length - 1; i >= 0; i--) {
      const cfg = events[i]?.data?.header?.config
      if (cfg?.provider && cfg?.model) { providerId = cfg.provider; modelId = cfg.model; break }
    }
  }
  const prov = providers.get(providerId)
  const cw = Number(windowTokens) || prov?.models?.get(modelId)?.contextWindow || 128000
  const { chunks, totalItems, chunkCharBudget } = buildChunks(events, cw)

  const targetOut = outFile || path.join(cwd, 'tmp', `dsh-compact-${sid}.md`)
  fs.mkdirSync(path.dirname(targetOut), { recursive: true })

  if (dryRun || !prov?.baseURL) {
    // Deterministic fallback summary (works even without API key / offline)
    const fallback = [
      `# 分批压缩交接摘要（${sid}）`,
      `- 原会话：\`${sessionFile}\``,
      `- 目标模型：\`${providerId}/${modelId}\`（窗口 ${cw}，共 ${totalItems} 条记录，切分为 ${chunks.length} 批 × ≤${Math.round(chunkCharBudget / 1000)}K 字符）`,
      '',
      ...chunks.map((c, i) => `## 批次 ${i + 1}/${chunks.length}\n${c.slice(0, 2500)}${c.length > 2500 ? '\n…（已截断，完整内容见原会话）' : ''}`),
    ].join('\n\n')
    fs.writeFileSync(targetOut, fallback, 'utf8')
    return { outFile: targetOut, batches: chunks.length, mode: 'deterministic', cw }
  }

  const apiKey = prov.apiKeyEnv ? (process.env[prov.apiKeyEnv] || '') : ''
  const mapSys = '你是资深研发上下文压缩助手。请把这一段对话历史浓缩为高密度技术要点（保留：目标、已改文件路径、核心决策/接口/表结构、未解决报错与待办；禁贴大段源码；≤800字）。'
  const partials = []
  for (let i = 0; i < chunks.length; i++) {
    const summary = await callOpenAiCompat(prov.baseURL, apiKey, modelId, mapSys, `【第 ${i + 1}/${chunks.length} 批历史】\n\n${chunks[i]}`)
    partials.push(`### 阶段 ${i + 1}/${chunks.length}\n${summary}`)
  }

  let finalSummary = partials.join('\n\n')
  if (partials.length > 1) {
    const reduceSys = '请把多阶段摘要合并成一份可直接续接开发的 <compacted-summary>（包含：1. 总目标与约束 2. 已完成改动与文件清单 3. 关键接口/数据契约 4. 当前报错与下一步行动；去重保留最新结论）。'
    finalSummary = await callOpenAiCompat(prov.baseURL, apiKey, modelId, reduceSys, finalSummary)
  }

  const content = [
    `# 分批压缩交接摘要（${sid}）`,
    `- 压缩模型：\`${providerId}/${modelId}\`（${chunks.length} 批 Map-Reduce 合并，窗口 ${cw}）`,
    `- 用法：新开任意小窗口模型会话，直接 \`@${path.basename(targetOut)}\` 即可无缝续接`,
    '',
    finalSummary,
  ].join('\n')
  fs.writeFileSync(targetOut, content, 'utf8')
  return { outFile: targetOut, batches: chunks.length, mode: 'llm-map-reduce', cw }
}

if (import.meta.url === `file:///${process.argv[1]?.replace(/\\/g, '/')}` || process.argv[1]?.endsWith('chunk-compact.mjs')) {
  const args = process.argv.slice(2)
  let sessionFile = ''
  let modelRoute = ''
  let windowTokens = 0
  let outFile = ''
  let dryRun = false
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--latest') sessionFile = findLatestSession() || ''
    else if (args[i] === '--model') modelRoute = args[++i] || ''
    else if (args[i] === '--window') windowTokens = Number(args[++i] || 0)
    else if (args[i] === '--out') outFile = args[++i] || ''
    else if (args[i] === '--dry-run') dryRun = true
    else if (!sessionFile) sessionFile = args[i]
  }
  if (!sessionFile || !fs.existsSync(sessionFile)) {
    console.error('用法: node chunk-compact.mjs --latest|<session.v4.jsonl.zstd> [--model provider/model] [--window 128000]')
    process.exit(1)
  }
  const result = await runChunkCompaction({ sessionFile, modelRoute, windowTokens, outFile, dryRun })
  console.log(JSON.stringify(result, null, 2))
}
