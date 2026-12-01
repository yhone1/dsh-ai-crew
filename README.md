# 施工队（dsh-ai-crew）

DeepSeek Harness 桌面端的施工队插件：把一个**主代理**和若干**工人**组成一个小团队。主代理负责理解任务、分工和汇总；工人按职责承接执行。本目录同时也是流程修复的唯一来源。

独立包 `D:\AI\AIworkplace\plugins\dsh-flow-tune` 已停用，请不要再改那边的 `apply.mjs`。

配套：

- 本仓库 `cordis.patch.yml`：只负责把本插件插入桌面 profile
- 本目录 `apply.mjs`：把基础修复和 `soloMain` / 并发同步写到 `C:\Users\18810\.dsh\profiles\desktop\cordis.patch.yml`
- 更细的开关对照见 `CHANGES.md`

同步命令（在本目录）：

```bat
node apply.mjs
```

## 基础修复（默认生效）

跑 `node apply.mjs` 后，桌面 profile 会确保：

- `applyPatch: true`，打开 `apply_patch`
- 压缩摘要走官方 `deepseek-official` / `deepseek-flash`，避免 Basalt 会话用本机 IQ3_S 做压缩
- 施工队工人里去掉七牛免费线路 `w2`（`w1` 仍是 Basalt；主力模型不动）
- `mcp-snowluma` 超时改为 120000，并与 `surfcore/scripts/setup-dsh.mjs` 源值保持一致
- 显式写入 `soloMain: false`（若缺失）

这些是修流程的默认项，不是「单主代理」。已存在的项脚本会跳过。

## 可选：单主代理（soloMain，默认关）

默认**不**改变自动派工。`soloMain` 为 `false` 时，主代理仍按职责和 caps 把活派给工人（例如「施工杂工」）。

### 怎么开

1. 打开 DSH 右侧「施工队」面板，勾选「单主代理（可选，默认关）」。
2. 在本目录执行 `node apply.mjs`，把 `maxActiveSubagents` 从 3 收到 1。
3. **完全退出** DeepSeek Harness，重新打开，并开一个**新会话**。

打开后：主代理默认自己执行读写和命令，系统提示改为「自己干、不要为了执行而自动派工」；标题按钮显示「施工队 · 单主」。需要工人时仍可手动调用 `model_route({ employee: "施工杂工" })`。

### 怎么关

1. 取消勾选「单主代理」。
2. 再跑 `node apply.mjs`，`maxActiveSubagents` 从 1 恢复为 3。
3. 完全退出 DSH，开新会话。

也可以直接改 profile 里 `ai-crew.config.soloMain`，再跑同步脚本并重启。只改面板或只改并发，另半边不会自动跟上。

并发跟随逻辑在 `apply.mjs`，不在面板 UI 里：`soloMain: true` → `maxActiveSubagents: 1`；关掉且当前是 1 → 恢复 3。

## Claude 工作方式融合（默认开）

原独立预设 `dsh-claude-preset` 的能力已经搬进本插件本体，不再需要单独安装。它做两件事：

1. **注入 Claude Code 的系统提示词正文**，作为会话的人格前缀：任务边界、执行前判断可逆性、交付边界、报告真实性、纠正克制、沟通纪律。
2. **改写 5 条工具描述**：`write`、`edit`、`todo_write`、`subagent`、`subagent_fork`。文案放在 `claude-tools/*.txt`，改文案不用碰 JS 转义；对应文件缺失时那一条自动跳过。

### 为什么值得开

| 优势 | 具体表现 |
|---|---|
| 少做没被要求的事 | 明确禁止顺手重构、兼容壳、为假想未来设计；修 bug 不夹带周边清理 |
| 敢做但有边界 | 本地可逆动作直接做；破坏性、外向、共享的动作先说明再动手 |
| 一轮干到收尾 | 能做完的不中途停下汇报；被卡住时先把不依赖它的部分做完，并说清剩什么 |
| 说话可读 | 先讲发生了什么和为什么，再给细节；不用自造缩写和箭头链压缩因果 |
| 报告不注水 | 没验证就写"没验证过"，失败写在第一句，不把半成品包装成完成 |
| 工具描述更准 | `write` 要求先 `read` 再覆盖；`edit` 要求字面匹配且唯一，减少改错位置 |
| 代码风格克制 | 默认不写注释，只解释"为什么"；确定无用的代码直接删，不留 `_unused` 重导出 |

### 怎么关

面板上两个开关，写进 profile 的 `ai-crew.config`：

```yaml
- id: ai-crew
  name: dsh-ai-crew
  config:
    claudePrompt: false   # 不注入 Claude 提示词正文
    claudeTools: false    # 不改写 5 条工具描述
```

默认两个都是 `true`。开关在插件挂载时读一次，改完要**完全退出** DSH 重开。

### 实现要点

- 按 **agent 作用域**逐会话注册：把 `harness:identity` 置空、往 `deployment:persona-prefix` 写正文；子会话已经有同名人格段时静默跳过，不刷警告。
- `tool:write`、`tool:edit` 两个内置段落被置空，避免同一条规则说两遍。
- `glob`、`grep` 故意不改写：`dsh-tool-fs-search` 的 post-execute 用定义对象同一性判断要不要把超限结果落盘，改写会让"完整列表已存文件"失效。
- 改写后的工具是 agent 本地注册，不再受 `tools.restrict()` 的 deny 影响；这 5 条本来就在施工队核心白名单里，实际没有差别。

## 备份与回滚

脚本改文件前会备份。若已有内容完全相同的 `.bak-*`（例如 `*.bak-2026-11-21-201631`），会直接复用，不再复制一份。

- 插件：`D:\AI\AIworkplace\plugins\model-router\*.bak-2026-11-21*`
- profile：`C:\Users\18810\.dsh\profiles\desktop\cordis.patch.yml.bak-2026-11-21*`
- setup 脚本：`D:\AI\AIworkplace\surfcore\scripts\setup-dsh.mjs.bak-2026-11-21`

回滚时把备份复制回原文件名，完全退出 DSH 再打开。回滚后不要立刻重跑 `apply.mjs`，否则基础修复会被再次写入。

最近一次脚本运行记录在 `APPLY-LOG.md`。

---

## 它解决什么问题

默认情况下，一次对话里的工具调用都走**同一个模型**。如果你希望：

- 主代理用强模型做规划（例如官方 DeepSeek）
- 读文件、跑命令、改代码交给本地或廉价模型（例如 Basalt / 智谱）

就可以开这个插件。主代理通过 `model_route` 把活分给工人；工人在自己的模型上执行，结果再回到主代理。

## 安装

把本目录当作一个本地 Cordis 插件，链接进 DeepSeek Harness 的 `desktop/package.json`（`dsh-ai-crew`），并在桌面 profile 里插入：

```yaml
- id: ai-crew
  name: dsh-ai-crew
```

`apply.mjs` 不会改这一段，只同步流程相关字段。改完插件或 profile 后，完全退出 DSH 再打开，并开新会话。

## 配置

在桌面 profile 的 `ai-crew` 下写配置（也可用插件面板改，会写回 profile）。

### 主代理与工人

```yaml
- id: ai-crew
  name: dsh-ai-crew
  config:
    main:
      name: 主控调度
      provider: deepseek-official
      model: deepseek-chat
      description: 理解任务、分工、汇总。不改代码、不跑命令。
    workers:
      w1:
        name: 施工杂工
        provider: magpie
        model: basalt/IQ3_S
        description: 读文件、改代码、跑命令、查资料。
        duties:
          - 读写工作区文件、打补丁
          - 在 shell 里执行命令并看输出
        caps:
          - read_file
          - apply_patch
          - exec
    defaultWorker: ""
    soloMain: false
```

- `main`：主代理。不填 provider/model 时，沿用当前会话模型。
- `workers`：工人名单。每个工人有名字、模型、职责（`duties`）和能力（`caps`，对应工具名）。
- `defaultWorker`：空字符串表示按职责自动匹配；写成工人 id 则未匹配时走指定工人。
- `soloMain`：可选，默认 `false`。为 `true` 时主代理自己干活，不再按 caps 自动派工。

### 自动派工规则（soloMain 为 false 时）

主代理调用工具前，插件按下面顺序决定路由：

1. 正在执行的工人内部调用 → 仍走该工人，避免套娃。
2. `soloMain: true` → 走主代理（手动 `model_route` 除外）。
3. 工具命中某个工人的 `caps` → 走该工人。
4. 否则走 `defaultWorker`（如果配置了）。
5. 再否则走主代理。

系统提示里会列出团队分工。`soloMain` 打开时，提示改为要求主代理自己执行。

### 手动指定工人

主代理可以调用 `model_route`：

```json
{ "employee": "施工杂工", "task": "把 README 里的安装步骤改清楚", "context": "用户希望文档更短" }
```

`employee` 填工人名字或 id。这在 `soloMain` 打开时仍然可用。

## 界面

标题栏会出现「施工队」按钮（`soloMain` 打开时显示「施工队 · 单主」）。点开后可以：

- 查看和编辑主代理、工人的名字、模型、职责、能力
- 增删工人
- 勾选或取消「单主代理（可选，默认关）」
- 看最近的路由记录（谁、用了哪个模型、哪个工具、是否成功）

路由记录只保存在内存里，重启后清空。

## 和「模型路由器」的关系

本插件是给 DeepSeek Harness 用的施工队实现，不是通用的跨产品模型网关。它只处理当前会话里「下一个工具调用走谁」。如果你同时装了别的路由插件，不要让两套规则同时改同一条调用链。

## 开发

```text
index.js     路由、model_route、系统提示、soloMain 判断
client.js    前端面板（含单主代理开关）
apply.mjs    把流程修复和并发同步写到桌面 profile
CHANGES.md   开关说明与备份位置
```

改 `index.js` / `client.js` 后同样需要完全退出 DSH 再打开。本收尾不覆盖这两份已工作的源码。
