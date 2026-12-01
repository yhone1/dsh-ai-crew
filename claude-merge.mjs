/**
 * Claude Code 行为提示词 + 工具描述改写（从 dsh-claude-preset 移植进来的能力）。
 *
 * 文案放在同目录的纯文本文件里（claude-prompt.txt、claude-tools/*.txt），改文案
 * 不用碰 JS 转义；对应文件缺失时该条改写自动跳过。
 *
 * 注册一律走 agent 作用域。harness:identity 与 deployment:persona-prefix 是
 * dsh-system-prompt 自己在 global 层注册的段，同名段插进同一层会抛 duplicate，
 * 只有更近的作用域才是“覆盖”——原版靠预设作用域挂载，这里按 agent 逐个注册。
 * 副作用：这 5 条工具变成 agent 本地注册，不再受 tools.restrict() 的 deny 影响
 * （它们本来就在施工队的核心白名单里，所以没有实际差别）。
 *
 * 开关在 apply 时读取一次，面板上改动要完全退出重开才生效。
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))

// 只改写这几条工具描述。glob/grep 故意不动：dsh-tool-fs-search 的 post-execute
// 用定义对象同一性决定要不要把超限结果落盘，改写它们会让“完整列表已存文件”失效。
const SHADOW_TOOLS = ['write', 'edit', 'todo_write', 'subagent', 'subagent_fork']

// 改写后的描述已经讲清这几件事，置空原段落避免同一规则说两遍。
const BLANK_SECTIONS = [
  ['tool:write', 'TOOL_WRITE', 1200],
  ['tool:edit', 'TOOL_EDIT', 1300],
]

const assets = new Map()

function asset(relative) {
  if (assets.has(relative)) return assets.get(relative)
  let text = ''
  try {
    text = fs.readFileSync(path.join(HERE, relative), 'utf8').trim()
  } catch {
    text = ''
  }
  assets.set(relative, text)
  return text
}

function orderOf(systemPrompt, key, fallback) {
  try {
    const value = systemPrompt.getSectionOrder(key)
    return typeof value === 'number' ? value : fallback
  } catch {
    return fallback
  }
}

/** 保留 dsh-tool-subagent 追加在描述末尾的路由/模型选择说明。 */
function routeSuffix(description) {
  const match = /Omit\s+`provider`,[\s\S]*$/.exec(String(description ?? ''))
  return match ? `\n\n${match[0].trim()}` : ''
}

function disposeQuietly(dispose) {
  if (typeof dispose !== 'function') return
  try {
    dispose()
  } catch {
    // 作用域已经在拆除，无需再处理。
  }
}

export function applyClaude(ctx, options) {
  const wantPrompt = options?.prompt !== false
  const wantTools = options?.tools !== false
  if (!wantPrompt && !wantTools) return

  const persona = wantPrompt ? asset('claude-prompt.txt') : ''
  const texts = new Map()
  if (wantTools) {
    for (const tool of SHADOW_TOOLS) {
      const text = asset(`claude-tools/${tool}.txt`)
      if (text) texts.set(tool, text)
    }
  }

  const warn = (message) => {
    try {
      ctx.logger?.warn?.(`ai-crew claude: ${message}`)
    } catch {
      // 日志不可用不影响注册。
    }
  }

  /** Map<Agent, { sections: Array<() => void>, tools: Map<string, { dispose, description }> }> */
  const tracked = new Map()

  const syncTools = (agent, entry) => {
    for (const [tool, text] of texts) {
      let base
      let when
      try {
        base = ctx.tools.get(tool, agent.ctx)
        when = ctx.tools.view(agent.ctx).registrations.get(tool)?.when
      } catch (error) {
        warn(`读取工具 ${tool} 定义失败：${String(error)}`)
        continue
      }
      if (!base || typeof base.description !== 'string') continue
      const mine = entry.tools.get(tool)
      if (mine && base.description === mine.description) continue
      if (mine) {
        disposeQuietly(mine.dispose)
        entry.tools.delete(tool)
      }
      const description = text + routeSuffix(base.description)
      if (description === base.description) continue
      try {
        const dispose = agent.ctx.tools.register({ ...base, description }, when ? { when } : {})
        entry.tools.set(tool, { dispose, description })
      } catch (error) {
        warn(`改写工具 ${tool} 描述失败：${String(error)}`)
      }
    }
  }

  const attach = (agent) => {
    if (!agent?.ctx?.systemPrompt?.section || tracked.has(agent)) return
    const entry = { sections: [], tools: new Map() }
    const sections = []
    if (wantPrompt) {
      sections.push({
        opts: {
          name: 'harness:identity',
          order: orderOf(agent.ctx.systemPrompt, 'HARNESS_IDENTITY', -1000),
          text: '',
        },
      })
      if (persona) {
        // silent：子会话的 persona 段由 dsh-subagent 在子会话发布前注册，同名插进同一层会抛
        // duplicate。那种情况下来自父会话的人格已经是对的，不必再刷一条 WARN。
        sections.push({
          silent: true,
          // 正文按字面注入，不做 {{变量}} 扫描。
          opts: {
            name: 'deployment:persona-prefix',
            order: orderOf(agent.ctx.systemPrompt, 'DEPLOYMENT_PERSONA_PREFIX', 0),
            text: persona,
            interpolate: false,
          },
        })
      }
    }
    if (wantTools) {
      for (const [name, orderKey, fallback] of BLANK_SECTIONS) {
        sections.push({
          opts: {
            name,
            order: orderOf(agent.ctx.systemPrompt, orderKey, fallback),
            text: '',
          },
        })
      }
    }

    for (const { opts, silent } of sections) {
      try {
        entry.sections.push(agent.ctx.systemPrompt.section(opts))
      } catch (error) {
        if (!silent) warn(`注册提示词段 ${opts.name} 失败：${String(error)}`)
      }
    }
    tracked.set(agent, entry)
    if (wantTools) syncTools(agent, entry)
  }

  const detach = (agent) => {
    const entry = tracked.get(agent)
    if (!entry) return
    tracked.delete(agent)
    for (const { dispose } of entry.tools.values()) disposeQuietly(dispose)
    for (const dispose of entry.sections) disposeQuietly(dispose)
  }

  ctx.on('agent/created', ({ agent }) => attach(agent))
  ctx.on('agent/disposed', ({ agent }) => detach(agent))

  if (wantTools) {
    let scheduled = false
    ctx.on('tools/change', () => {
      if (scheduled) return
      scheduled = true
      queueMicrotask(() => {
        scheduled = false
        for (const [agent, entry] of tracked) syncTools(agent, entry)
      })
    })
  }

  queueMicrotask(() => {
    for (const live of ctx.get('agents')?.list?.() ?? []) attach(live)
  })

  ctx.effect(() => () => {
    for (const agent of [...tracked.keys()]) detach(agent)
  })
}
