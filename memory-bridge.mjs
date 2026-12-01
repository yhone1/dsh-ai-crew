/**
 * Seamless Cross-Session Memory Bridge for DSH (`dsh-ai-crew` plugin).
 *
 * - Zero resident RAM: shells out to `D:\AI\.memory\memory_cli.py` only at turn
 *   boundaries (auto-ingest on `turn/end`) and on brand-new user turns
 *   (silent recall appended ONLY to the latest user message, preserving 100%
 *   of prefix KV cache).
 * - Zero extra tokens when nothing relevant is found.
 * - Fails open silently if Python or the DB is unavailable.
 */

import { execFile, execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

const MEMORY_CLI = process.env.AGENT_MEMORY_CLI || 'D:\\AI\\.memory\\memory_cli.py'

function extractText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((p) => p && p.type === 'text' && typeof p.text === 'string')
    .map((p) => p.text)
    .join('\n')
}

function isNoisyUserText(text) {
  const t = String(text || '').trim()
  if (!t || t.length < 6) return true
  if (t.startsWith('<system-reminder>')) return true
  if (t.startsWith('Time sampled while preparing')) return true
  if (t.startsWith('This is an automatically generated checkpoint')) return true
  return false
}

function appendToUserContent(content, block) {
  if (typeof content === 'string') {
    if (content.includes('<cross-session-memory>')) return content
    return `${content}\n\n${block}`
  }
  if (Array.isArray(content)) {
    const already = content.some(
      (p) => p && p.type === 'text' && typeof p.text === 'string' && p.text.includes('<cross-session-memory>'),
    )
    if (already) return content
    return [...content, { type: 'text', text: `\n\n${block}` }]
  }
  return content
}

export function attachCrossSessionMemory(ctx) {
  if (!fs.existsSync(MEMORY_CLI)) return

  // sessionId -> { turn, cwd, userText, assistantText, files: Set<string>, lastUserKey }
  const turnState = new Map()
  // Track already-recalled user prompts per session so retries / follow-up steps stay cache-clean
  const recalledUserKeys = new Set()

  // 1. Track turns and auto-ingest on turn/end (root foreground sessions only)
  try {
    ctx.on('session/event', (session, event) => {
      try {
        if (!session || !event) return
        const hdr = session.header || {}
        const sid = hdr.id || session.id
        if (!sid) return
        // Skip subagent children (delegationDepth >= 1) to avoid polluting memory with worker chatter
        if (Number(hdr.delegationDepth || 0) >= 1) return

        let st = turnState.get(sid)
        if (!st) {
          st = { turn: 0, cwd: hdr.cwd || '', userText: '', assistantText: '', files: new Set() }
          turnState.set(sid, st)
        }
        if (hdr.cwd && !st.cwd) st.cwd = hdr.cwd

        if (event.type === 'turn/start') {
          st.turn = Number(event.data?.turn) || st.turn + 1
          st.userText = ''
          st.assistantText = ''
          st.files.clear()
        } else if (event.type === 'user/message') {
          const txt = extractText(event.data?.content).trim()
          if (!st.userText && !isNoisyUserText(txt)) {
            st.userText = txt
          }
        } else if (event.type === 'assistant/message') {
          const msg = event.data?.message || event.data
          const txt = extractText(msg?.content).trim()
          if (txt) st.assistantText = txt
        } else if (event.type === 'tool/call') {
          const name = String(event.data?.name || event.data?.toolName || '').toLowerCase()
          if (name.includes('edit') || name.includes('write') || name.includes('patch')) {
            let args = event.data?.arguments || event.data?.input || {}
            if (typeof args === 'string') {
              try { args = JSON.parse(args) } catch { args = {} }
            }
            const fp = args?.path || args?.file_path || args?.filePath || ''
            if (fp) st.files.add(path.basename(String(fp)))
          }
        } else if (event.type === 'turn/end') {
          if (st.userText && st.assistantText) {
            const payload = JSON.stringify({
              source: 'dsh',
              session: sid,
              cwd: st.cwd,
              turn: st.turn || 1,
              user: st.userText,
              assistant: st.assistantText,
              files: Array.from(st.files).slice(0, 8).join(','),
            })
            const child = execFile(
              'python',
              [MEMORY_CLI, 'ingest', '--json'],
              { timeout: 5000, windowsHide: true },
              () => { /* fire-and-forget */ },
            )
            try {
              child.stdin?.end(payload)
            } catch { /* ignore */ }
          }
        }
      } catch { /* never break DSH event loop */ }
    })
  } catch { /* host without session/event */ }

  // 2. Silent on-demand recall on brand-new user messages (zero tokens on miss, preserves KV prefix cache)
  try {
    ctx.on('llm/stream', (options, next) => {
      try {
        if (!options || options.purpose === 'compaction' || Object.isFrozen(options)) {
          return next()
        }
        const msgs = options.messages
        if (!Array.isArray(msgs) || msgs.length === 0) return next()

        const lastIdx = msgs.length - 1
        const lastMsg = msgs[lastIdx]
        if (!lastMsg || lastMsg.role !== 'user') return next()

        const userText = extractText(lastMsg.content).trim()
        if (isNoisyUserText(userText)) return next()

        const sid = String(options.sessionId || options.session?.id || options.agentId || '')
        const dedupKey = `${sid}::${userText.slice(0, 120)}`
        if (recalledUserKeys.has(dedupKey)) return next()
        recalledUserKeys.add(dedupKey)
        if (recalledUserKeys.size > 400) {
          const first = recalledUserKeys.values().next().value
          recalledUserKeys.delete(first)
        }

        const st = sid ? turnState.get(sid) : undefined
        const stdinPayload = JSON.stringify({
          session: sid,
          cwd: st?.cwd || '',
          query: userText.slice(0, 400),
        })

        const block = execFileSync('python', [MEMORY_CLI, 'recall', '--stdin', '--max-chars', '1200', '--limit', '3'], {
          input: stdinPayload,
          encoding: 'utf8',
          timeout: 450,
          windowsHide: true,
        }).trim()

        if (block) {
          const nextMsgs = msgs.slice()
          nextMsgs[lastIdx] = {
            ...lastMsg,
            content: appendToUserContent(lastMsg.content, block),
          }
          options.messages = nextMsgs
        }
      } catch { /* fail open: never block or slow down LLM calls */ }
      return next()
    }, { global: true })
  } catch { /* host without llm/stream */ }
}
