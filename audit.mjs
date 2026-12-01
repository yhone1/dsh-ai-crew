#!/usr/bin/env node
/**
 * 零 Token 离线性能与健康审计脚本（不占日常模型工具 Schema）。
 * 用法：node D:\AI\AIworkplace\plugins\model-router\audit.mjs [--hours 24] [--local-only]
 */
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'

const HOME_DIR = process.env.USERPROFILE || process.env.HOME || 'C:\\Users\\18810'
const SESSIONS_DIR = path.join(HOME_DIR, '.dsh', 'sessions')
const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

const args = process.argv.slice(2)
let hours = 24
let localOnly = false
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--hours') hours = Math.max(1, Number(args[++i]) || 24)
  else if (args[i] === '--local-only') localOnly = true
}

function* readLines(file) {
  let buf
  try { buf = fs.readFileSync(file) } catch { return }
  const idxs = []
  for (let i = 0; i + 4 <= buf.length; i++) {
    if (buf[i] === MAGIC[0] && buf[i + 1] === MAGIC[1] && buf[i + 2] === MAGIC[2] && buf[i + 3] === MAGIC[3]) {
      idxs.push(i)
    }
  }
  if (!idxs.length) {
    try {
      const out = zlib.zstdDecompressSync(buf).toString('utf8')
      for (const l of out.split('\n')) if (l.trim()) yield l
    } catch {}
    return
  }
  for (let k = 0; k < idxs.length; k++) {
    const start = idxs[k]
    const end = k + 1 < idxs.length ? idxs[k + 1] : buf.length
    let out
    try { out = zlib.zstdDecompressSync(buf.subarray(start, end)).toString('utf8') } catch { continue }
    for (const l of out.split('\n')) if (l.trim()) yield l
  }
}

function walkZstd(dir, out = []) {
  if (!fs.existsSync(dir)) return out
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) walkZstd(p, out)
    else if (e.name.endsWith('.jsonl.zstd')) out.push(p)
  }
  return out
}

function parseSession(file) {
  let id = null, cwd = '', first = Infinity, last = 0, events = 0
  let compact = 0, resultChars = 0, resultCount = 0
  const callInfo = new Map()
  const stepStarts = new Map()
  const argCounts = new Map()
  const localSteps = []
  const errors = []
  const slowSteps = []
  const dupCounts = new Map()

  for (const line of readLines(file)) {
    let ev
    try { ev = JSON.parse(line) } catch { continue }
    events++
    if (ev.type === 'session') {
      id = ev.id
      cwd = ev.cwd || ''
      first = Math.min(first, ev.createdAt || Infinity)
      continue
    }
    if (!id) id = path.basename(path.dirname(file))
    if (ev.time) {
      last = Math.max(last, ev.time)
      if (first === Infinity) first = ev.time
    }
    const d = ev.data || {}
    if (ev.type === 'step/start') {
      stepStarts.set(`${d.turn}:${d.step}`, ev.time)
    } else if (ev.type === 'assistant/message') {
      const u = d.usage || ev.usage || {}
      const model = (d.message?.source?.model) || ''
      const tStart = stepStarts.get(`${d.turn}:${d.step}`)
      const latMs = tStart && ev.time > tStart ? ev.time - tStart : 0
      const isLocal = /basalt|lm-studio|ollama|strata/i.test(model)
      if (!localOnly || isLocal) {
        localSteps.push({
          id: String(id),
          cwd: String(cwd).split(/[\\/]/).pop() || '-',
          model,
          isLocal,
          t: ev.time || 0,
          in: u.inputTokens || 0,
          cr: u.cacheReadTokens || 0,
          out: u.outputTokens || 0,
          latMs,
        })
      }
      if (latMs > 120000) {
        const preview = (d.message?.content || []).map((c) => c.text || c.name || '').join(' ').replace(/\s+/g, ' ').slice(0, 90)
        slowSteps.push({ when: ev.time, cwd: String(cwd).split(/[\\/]/).pop(), ms: latMs, model, preview })
      }
    } else if (ev.type === 'tool/call') {
      const n = d.name || '?'
      const argStr = typeof d.arguments === 'string' ? d.arguments : JSON.stringify(d.arguments ?? '')
      callInfo.set(d.callId, `${n}|${String(argStr).slice(0, 180)}`)
    } else if (ev.type === 'tool/result') {
      const msg = d.message || {}
      const cid = msg.toolCallId || msg.source?.callId
      const key = callInfo.get(cid)
      if (key) {
        const c = (argCounts.get(key) || 0) + 1
        argCounts.set(key, c)
        if (c >= 2) {
          const nm = key.split('|')[0]
          dupCounts.set(nm, (dupCounts.get(nm) || 0) + 1)
        }
      }
      const txt = (msg.content || []).map((c) => c.text || '').join('')
      resultChars += txt.length
      resultCount++
      const isErr = Boolean(msg.isError || d.meta?.isError) || /(?:^|\n)\s*(?:Error|error):|"isError":true|"status":"(?:error|rejected)"/.test(txt)
      if (isErr) {
        errors.push({
          when: ev.time || last,
          tool: (key ? key.split('|')[0] : msg.toolName) || '?',
          cwd: String(cwd).split(/[\\/]/).pop(),
          text: txt.replace(/\s+/g, ' ').slice(0, 140),
        })
      }
    } else if (ev.type === 'compaction/end' && !d.error) {
      compact++
    }
  }
  return { id, cwd, first, last, events, compact, resultChars, resultCount, localSteps, errors, slowSteps, dupCounts }
}

const files = walkZstd(SESSIONS_DIR)
const byId = new Map()
for (const f of files) {
  const s = parseSession(f)
  if (!s.events) continue
  const prev = byId.get(s.id)
  if (!prev || s.events > prev.events) byId.set(s.id, s)
}

const sessions = [...byId.values()].sort((a, b) => a.first - b.first)
const CUT_PRE = Date.parse('2026-11-21T03:15:00Z')
const CUT_V35 = Date.parse('2026-11-22T16:30:00Z')
const RECENT_CUT = Date.now() - hours * 3600 * 1000

const eraBuckets = [
  { name: '插件前(11-19~21)', steps: [], comp: 0, resChars: 0, resCnt: 0 },
  { name: '早期 v3.0-v3.4', steps: [], comp: 0, resChars: 0, resCnt: 0 },
  { name: '优化后 v3.5+   ', steps: [], comp: 0, resChars: 0, resCnt: 0 },
]

for (const s of sessions) {
  const ei = s.first < CUT_PRE ? 0 : (s.first < CUT_V35 ? 1 : 2)
  const localOnlySteps = s.localSteps.filter((x) => x.isLocal)
  if (localOnlySteps.length > 0) {
    eraBuckets[ei].comp += s.compact
    eraBuckets[ei].resChars += s.resultChars
    eraBuckets[ei].resCnt += s.resultCount
    localOnlySteps.forEach((st, idx) => eraBuckets[ei].steps.push({ ...st, idx }))
  }
}

console.log(`已扫描 ${files.length} 个归档文件（去重 ${sessions.length} 个会话）。\n=== 本地模型同源对比 ===`)
for (const b of eraBuckets) {
  if (b.steps.length === 0) continue
  const sorted = [...b.steps].sort((a, c) => a.t - c.t)
  const lats = sorted.map((x) => x.latMs).filter((x) => x > 0).sort((a, c) => a - c)
  const med = lats.length ? (lats[Math.floor(lats.length * 0.5)] / 1000).toFixed(1) : 'n/a'
  const p90 = lats.length ? (lats[Math.floor(lats.length * 0.9)] / 1000).toFixed(1) : 'n/a'

  let segs = [], cur = [sorted[0]]
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i].t - sorted[i - 1].t > 5 * 60000) { segs.push(cur); cur = [sorted[i]] }
    else cur.push(sorted[i])
  }
  if (cur.length) segs.push(cur)
  let workMin = 0, segSteps = 0
  for (const g of segs) {
    if (g.length < 3) continue
    workMin += (g[g.length - 1].t - g[0].t) / 60000
    segSteps += g.length
  }
  const tph = workMin > 0 ? Math.round((segSteps * 60) / workMin) : 0
  const post2 = sorted.filter((x) => x.idx >= 2)
  const sumCr = post2.reduce((a, x) => a + x.cr, 0)
  const sumIn = post2.reduce((a, x) => a + x.in, 0)
  const hit = (sumCr + sumIn) > 0 ? ((100 * sumCr) / (sumCr + sumIn)).toFixed(1) : 'n/a'
  const meanRes = b.resCnt > 0 ? Math.round(b.resChars / b.resCnt) : 0
  console.log(
    `${b.name} | 步:${String(b.steps.length).padStart(4)} | 吞吐:${String(tph).padStart(3)}步/h | 延迟中位/P90:${med}s/${p90}s | 缓存命中:${hit}% | 压缩:${b.comp}次 | 结果均值:${meanRes}c`,
  )
}

const recent = sessions.filter((s) => s.last >= RECENT_CUT)
const recentErrs = recent.flatMap((s) => s.errors).filter((e) => e.when >= RECENT_CUT)
const errGroup = new Map()
for (const e of recentErrs) {
  const k = `${e.tool} :: ${e.text.replace(/\d+/g, 'N').slice(0, 75)}`
  const cur = errGroup.get(k) || { n: 0, ex: e.text }
  cur.n++
  errGroup.set(k, cur)
}
console.log(`\n=== 最近 ${hours}h 工具报错聚类 (${recentErrs.length} 次) ===`)
for (const [k, v] of [...errGroup.entries()].sort((a, b) => b[1].n - a[1].n).slice(0, 12)) {
  console.log(`${String(v.n).padStart(3)}x  ${k}\n      e.g. ${v.ex}`)
}

const recentSlow = recent.flatMap((s) => s.slowSteps).filter((s) => s.when >= RECENT_CUT)
console.log(`\n=== 最近 ${hours}h >120s 慢步 (${recentSlow.length} 次) ===`)
for (const s of recentSlow.sort((a, b) => b.ms - a.ms).slice(0, 10)) {
  const ts = new Date(s.when).toLocaleString('zh-CN', { hour12: false }).slice(5, 16)
  console.log(`${ts}  ${String(s.cwd).padEnd(13)} ${String(Math.round(s.ms / 1000) + 's').padStart(5)}  [${s.model}] ${s.preview}`)
}
