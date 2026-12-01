# 施工队流程修复对照（v3.8.1）

本插件同时承担「施工队路由」和「DSH 桌面极速出码 / 工具白名单 / 员工并发、省钱压缩与看门狗」。
独立包 `plugins/dsh-flow-tune` 已停用，请只改本目录，并用 `node apply.mjs` 同步 profile。

## v3.9.0 (2026-11-29) Claude 工作方式融合（原 `dsh-claude-preset` 并入本插件）

1. **能力移植**：新增 `claude-merge.mjs`，把 `dsh-claude-preset` 的全部行为提示词与工具描述改写搬进本插件；那个独立预设现在可以彻底删除，不再需要在预设里引用它。
2. **提示词正文**：`claude-prompt.txt` 按字面注入到 `deployment:persona-prefix`（不做 `{{变量}}` 扫描），同时把 `harness:identity` 置空以接管原身份段。覆盖范围包括任务边界（禁顺手重构、禁兼容壳、禁为假想未来设计）、执行前可逆性判断、交付边界与"一轮做完"、报告真实性、纠正克制、沟通可读性、代码注释与安全边界。
3. **工具描述改写**：`claude-tools/*.txt` 改写 `write`、`edit`、`todo_write`、`subagent`、`subagent_fork` 五条描述；保留 `dsh-tool-subagent` 追加在末尾的路由/模型选择说明（按 `Omit provider…` 段正则捕获后拼回）。`tool:write`、`tool:edit` 两个内置段落被置空，避免同一规则说两遍。
4. **不改写 `glob` / `grep`**：`dsh-tool-fs-search` 的 post-execute 用定义对象同一性决定是否把超限结果落盘，改写会让"完整列表已存文件"失效。
5. **注册方式**：改为按 agent 作用域逐会话注册（`agent/created` 挂载、`agent/disposed` 拆除、启动时补挂已在跑的会话）。原版靠预设作用域挂载，同名段插进 global 层会抛 duplicate。副作用：这 5 条工具变成 agent 本地注册，不再受 `tools.restrict()` 的 deny 影响——它们本来就在核心白名单里，无实际差别。
6. **开关**：`Config` 新增 `claudePrompt`、`claudeTools`（默认均为 `true`，`volatile()`）。面板改动写回 profile，但插件只在挂载时读一次，需要完全退出 DSH 重开才生效。
7. **为什么保留**：这套提示词解决的是"施工队省 token 纪律被过度执行"的另一面——只给结论、不解释因果、把半成品说成完成。它与 `HUMAN_READABLE_RULE`、`FRONTEND_VISUAL_RULE` 互补，前者管工程行为与工具使用，后者管对终端用户的输出。

## v3.8.2 (2026-11-29) 新增「对人说话纪律」（黑话禁令，全局注入）

1. **起因**：省 token 的纪律被过度执行，回复只剩结论和自造简写（"模板才是主刀""认不到正好""跑反证"），因果链被省没，用户读不出发生了什么。
2. **新增 `HUMAN_READABLE_RULE`**（与 `FRONTEND_VISUAL_RULE`、`MEDIA_AND_PATH_RULE` 同级常量）：先讲事情与因果再讲结论；术语/内部标识/自造外号首次出现必须跟半句白话解释；数字必须带含义（谁的门槛、什么单位、越大越好还是越差）；笔记腔简写只留在 NOTES 与代码注释里。
3. **注入覆盖全部四种形态**：单主极速、同模型本地直出、极速出码模式、项目经理硬规则各加一条（前两种以 `lines.push` 排在视觉/清理纪律之前），并且 `liveWorkers.length === 0`（没有员工）时不再返回 `null`，改为只返回这条纪律 —— 该规则与派工无关，是对人说话的底线。
4. 纯提示词改动，只动 `index.js`（`node_modules/dsh-ai-crew` 是本目录的符号链接，无需 `node apply.mjs`）；`node --check index.js` 通过。新会话生效，已在跑的会话系统提示词已定型。

## v3.8.1 (2026-11-26) 主模型默认自动跟随对话栏选择（无需再选两次）

1. **后端默认不再反向覆盖外层默认模型**：
   - `Config` 新增 `followOuterMain`（默认 `true`）；开启时跳过启动 `ctx.agentDefaultModel.saveSelection(...)` 覆盖，并从活跃主会话的 `model/selection`、`request/context`、`request/header` 实时同步最新主模型路由，供 `model_route`、同模型单线程自派拦截、压缩策略及提示词使用。
2. **前端 `CrewEntry` 常驻自动跟随 + 面板开关**：
   - `CrewEntry` 挂载期间后台自动监听当前对话栏模型（`modelDirectories.directoryFor(sessionId)`），切换外层模型时单次去重自动同步到 `main` 与 `efforts.main`，不用再打开施工队面板点「同步」。
   - `CrewPanel` 的 `主模型 · Main` 旁新增「跟随外面」开关（默认开启，直接展示当前跟随的模型；取消勾选即可切回手动固定主模型与「同步」提示）。

## v3.8.0 (2026-11-26) P0 前端视觉验收闭环 + P1 端口探活防重起预览服务

1. **P0 · 前端视觉验收闭环全模式覆盖（零常驻负载）**：
   - 在 `promptFor()` 的全部三种模式（单主极速/同模型本地直出、极速出码、严格 PM）及 `crew_order` 前端工单（含 `.vue/.jsx/.tsx/.css/.scss/.less/.html/.svelte` 或 `user-web`/`admin-web` 等前端目录）注入精炼视觉验收规则：仅整包收尾做 1 次，复用本地预览端口 → `impeccable shot <url> --viewport 375x812,1280x800 --out <临时目录>`（禁 `--full` 长图）→ `read_image` 目检无错位/溢出；仅在涉及交互或疑似报错时再调 `chrome-devtools` CLI 查控制台无红。
   - 保持无自动 `git commit`、无按文件数强切 Plan 的干扰规则。
2. **P1 · `tools/pre-execute` 实时端口探活硬拦重复启动 dev server**：
   - 覆盖 `vite`、`pnpm`/`npm`/`yarn`/`bun` `dev`/`serve`、`next dev`、`nuxt dev`、`uni`、`webpack serve` 及 `start-web.*` 脚本；带 `Stop-Process` / `taskkill` / `kill` 等显式重启前置命令自动放行。
   - 按 3 级严谨解析端口（绝不跨项目盲探）：CLI 参数（`--port` / `-p` / `PORT=`）→ 目标目录项目配置（`start-web.*` / `package.json` / `vite.config.*` / `nuxt.config.*`）→ 单一明确框架默认端口（如 `vite -> 5173`）。
   - 命中本机 `127.0.0.1` / `::1` 已在 `LISTEN` 时精准拦截并给出“确认是否复用或加 `--port` 换端口重试”提示。

## v3.7.0 (2026-11-25) 彻底取消本地/云端分流，全模型统一按比例压缩

1. **三档压缩规则全模型统一（不再区分本地/云端）**：
   - `标准压缩`（所有模型默认）：`thresholdRatio = 0.90` + `8K/12K` 防爆窗垫（`Math.min(窗口 * 0.90, 窗口 - 输出 - 8K/12K)`）。`128K / 24K / self` 精确落在 **92.0K**；`160K` 落在 **124K–127.8K**；`192K` 落在 **156K**；`272K` 落在 **193.5K**；`1M` 落在 **784K / 736K**。
   - `积极压缩`：`thresholdRatio = 0.65` + `8K/12K` 防爆窗垫（`128K` 约 **83.2K**，`160K` 约 **104K**，`192K` 约 **124.8K**）。
   - `省钱稳态`：`thresholdRatio = 0.50` + `8K/12K` 防爆窗垫；仅对 `contextWindow > 500K` 的超大窗口追加 **250K** 封顶策略（`1M` 稳态封顶 250K）。
2. **清理遗留硬编码偏移 + 面板默认统一为 `standard`**：
   - 自动剥离 `modelPolicies` 中遗留的静态 `headroomTokens`（如旧版 Basalt `24000`），所有模型按原生 `thresholdRatio` 随真实窗口自适应缩放；[cordis.patch.yml](file:///C:/Users/18810/.dsh/profiles/desktop/cordis.patch.yml) 中主代理默认压缩已同步切至 `standard`（`128K` 下 **92K** 触发）。

## v3.6.2 (2026-11-24) 动态跟踪模型真实窗口（修复 128K 下按 192K 错算压缩阈值）

1. **实时同步 `contextWindow` / `maxTokens` 计算压缩 `headroomTokens`**：
   - 修复此前 `computeHeadroomFor` 只查静态 `BUILTIN_WINDOWS`（`192000`）的缺陷：用户将 `basalt/IQ3_S` 调成 `128000` 后，插件仍按 `192K` 算 10% 扣减，导致 `headroomTokens` 虚高为 `27,600`（反而在 `76.4K` 就提前触发压缩）。
   - 现在 `internal/config`（采集 `llm-pi-ai` 的 `providers.*.models[]`）、`ctx.llm.resolveModelInfo()` 与 `session/event` (`request/context`) 均会把真实 `contextWindow` / `maxTokens` 写入 `liveModelWindows`；`128K / 24K / self` 下 `积极压缩` 精确恢复为 `headroomTokens = 21200`（触发线 **82.8K**），`标准压缩` 为 `12000`（触发线 **92K**）；切回 `163840` 时亦自动随动为 `24784`（触发线 **115.1K**）。
2. **主模型压缩挡位优先生效**：
   - 当主代理与本地工人共用同一模型路由（如均为 `magpie/basalt/IQ3_S`）时，面板上主代理选择的压缩模式（`标准压缩` / `积极压缩`）优先生效，不再被本地工人默认的 `aggressive` 静默覆盖。

## v3.6.1 (2026-11-24) 本地自压缩防截断 + 思考降挡省开销

1. **本地自压缩输出上限自动放宽至 ≥16000**：
   - 当面板 `summarizer` 为 `self`（当前模型自压）时，`internal/config` 钩子自动把 `@deepseek-ai/dsh-compaction-basic` 的 `maxTokens` 提升到至少 **`16000`**（保留更高手动值），并清理未托管策略里低于 `16000` 的 `maxTokens` 覆盖；避免本地带思考压缩时思考先吃掉 ~6000 导致正文摘要撞 `8000` 上限被 `MAX_TOKENS` 截断失败。切回 `flash` 代压时保持原值不变。
2. **压缩请求自动降挡至 `low` 思考强度**：
   - 通过 `internal/config`（采集 `providers.*.models[].reasoningEfforts`）与 `ctx.llm`（`listModels` / `resolveModelInfo` + `llm/adapters-updated`）自动识别支持 `low` 挡位的模型；在全局 `llm/stream` 瀑布拦截中，仅当 `purpose === 'compaction'` 且调用方未显式指定 `reasoningEffort` 且目标模型确认支持 `'low'` 时，自动注入 `reasoningEffort = 'low'`，显著降低本地/思考模型总结耗时与 token 消耗，同时避免不支持 `'low'` 的模型触发 `UNSUPPORTED_REASONING_EFFORT`。

## v3.6.0 零成本高收益精调（基于 92 会话同源审计）

1. **本地显卡租约锁升级「前台编码优先 + 后台 90s 上限」**：
   - 前台编码会话在排队队列中永远插队优先于 `/surfcore/state` 等后台会话（`agents` / `bili-agents` / `slang-agent`）。
   - 当后台会话占着卡而前台有任务等待时，后台单次时间片上限从 6 分钟收紧到 **90 秒**，彻底消灭“前台被后台拖慢/饿等 9 分钟”的问题。
2. **白名单摘除 `mcp__web-search-safe__*`**：
   - 因本机代理 Fake-IP 解析会触发其 SSRF 拦截且与 DSH 原生 `web_search` / `web_fetch` 功能重复，直接从 `WORKER_CORE_TOOLS` 移除（编码工作区 0 误撞，鱼娘排除工作区保留全部工具不受影响）。
3. **补全「上次报错 → 同参数第 2 次重试立即拦截」**：
   - `apply_patch` / `edit` / `write` 等写操作现在也纳入失败重试保护：只要上一次完全相同参数的调用返回 `isError: true`，第 2 次原样重试直接拦截并提示先 `read` 目标行或改用 `edit`；正常成功的修改仍会清零读/命令循环计数。
4. **独立零 Token 离线审计 CLI `audit.mjs`**：
   - 收编为 [audit.mjs](file:///D:/AI/AIworkplace/plugins/model-router/audit.mjs)（`node audit.mjs [--hours 24]`），按需命令行跑本地吞吐/缓存命中/报错聚类对比，不给日常模型增加任何 Schema Token；已清理临时 `tmp-audit/` 与根目录 36 个历史 `pip-*` 残留目录。

## v3.5.0 省钱增强（方案 B）：吸收同类项目精华 + 主模型三档压缩模式

参考 `billion-context`、`opencode-dcp`、Claude Code 与 Codex 的上下文优化实践，保留 100% 线性前缀缓存友好（不改历史中间消息、不起 MITM 代理），默认对 **标准压缩 / 积极压缩 / 省钱稳态** 全部生效：

1. **大工具输出入场即瘦身（对标 CCR）**：`apply.mjs` 将 `preset-standard` 原生 `tool-result-pruner` 从 `8192/4096/1024` 调优为 **`thresholdChars: 6144, headChars: 2560, tailChars: 1536`**——既不误伤普通 100–160 行读文件，又把超长构建日志/grep 结果压小 20% 且多保留 50% 末尾报错堆栈，**100% 保前缀缓存**。
2. **零 Token 重复调用破除器（对标 `billion-context` #5225）**：主模型与子模型均受保护——忽略参数键序，连续 3 次完全相同的非写操作调用（中间无 `edit/write/apply_patch`、非长轮询 ≥5s）在第 4 次直接拦停提示换思路；`send_message`/`wait_agent`/`job_output`/鱼娘工作区自动豁免。
3. **源头控肥纪律**：极速模式提示词与工单模板加入分段读大文件（`offset/limit`）、命令日志截尾（只看末尾 ~60 行）、禁复述代码/贴整屏日志。
4. **缓存命中率实时监测（对标 `/acp-cache`）**：零成本统计每个会话的 `cacheHitPct`、`cumPromptTokens`、`cumOutputTokens`，在 `crew_employees` 的 `sessionCacheHealth` 中可直接查看。
5. **压缩前原文无损回溯检索 `crew_recall`（对标 `billion-context` 的 `search_context` + `decompress`）**：
   - 不起代理、不改历史中间段（**100% 保本地+云端线性 KV 缓存**），直接穿透 DSH checkpoint 检索内存 `agent.session.events` 里压缩前的全部对话与工具输出。
   - 支持三种用法：`crew_recall({ query })` 关键词检索压缩前原文片段、`crew_recall({ turn })` 按轮次查看原文、省略参数返回紧凑轮次目录；自动过滤 `<system-reminder>` / `time-context` 噪音，硬限输出长度（默认 3500 字符）防止二次爆窗。
6. **主模型压缩模式升级为三档 + 摘要模型二选一 + 双层防爆窗（全 preset 自动接管，三种压缩模式全部通用入场瘦身与 `crew_recall` 无损回溯）**：
   - **摘要模型二选一（`summarizer`）**：`官方 Flash`（默认，1M 窗口 3–5 秒极速摘要且能救超窗旧会话，防爆窗安全余量 **8K**） / `当前模型自压`（纯本地 ¥0，自动加大防爆窗余量至 **12K**）。
   - **双层防爆窗机制**：
     1. **前置安全余量**：`标准压缩` 自动按 `最大上下文 - 思考/输出(maxTokens) - 8K/12K` 提前留出单步工具突增与摘要指令空间（例：`basalt/IQ3_S` Flash 代压 `160K` / 自压 `156K`；`积极压缩 -10%` 对应 `144K` / `140.4K`）；
     2. **运行时 96% 急停闸门**：若主会话某轮工具连发把上下文推至 ≥ 96% 且尚未触发压缩，直接拦停继续读入工具并提示先收尾或 `/compact`，避免撞出 HTTP 400 超窗。
     3. **通用大窗→小窗超窗分批兜底（云端/本地模型通用）**：监听 `agent/request-error`，若原生单次压缩也因超窗失败，自动 0 费用导出精简交接包 `<项目>/tmp/dsh-handoff-<id>.md`；同时提供通用分批 Map-Reduce 压缩脚本 [chunk-compact.mjs](file:///D:/AI/AIworkplace/plugins/model-router/chunk-compact.mjs)（按目标模型窗口 35% 自动分批摘要并合并，支持任意云端/本地模型）。
   - **三档全覆盖**：`标准压缩` / `积极压缩` / `省钱稳态（250K）` 均自动享受到 `tool-result-pruner` 入场折叠 + `crew_recall` 压缩前原文无损检索与按轮展开。
7. **跨对话本地单线程显卡「时间片租约锁（6 分钟轮转 + 完轮秒放）」**：
   - 彻底解决同时开多个对话或后台生物钟唤醒时，两个会话每跑 1 步就互相踢爆本地 KV 缓存的“乒乓龟速”问题（单对话 99.7% 缓存命中，8–11 秒/步；互相踢缓存时 1–2.5 分钟/步）。
   - **有竞争时**：当前持有本地 1 线程模型的会话连续独占整段黄金窗口，单次时间片上限 **6 分钟**；到达时间片上限后，在当前步骤结束时平滑交棒给下一位排队对话，避免长脚本把另一条对话饿死。
   - **提前跑完或无人排队**：只要对话提前结束本轮（`turn/end` / 空闲超过 45 秒 / 会话销毁），**0ms 立即释放**唤醒下一条对话；如果没人在排队，则完全不设 6 分钟中断。

## v3.4.0 新增：主模型手动选「压缩模式」+ 子模型由主代理自主调度（看门狗兜底）

- 面板里 **仅在主模型（Main）下方** 保留 **「主模型压缩模式」下拉框**（云端主模型默认 `标准压缩`，本地主模型默认 `积极压缩`），子模型不再堆砌手工下拉框：
  - **`标准压缩`**（云端主模型默认）：触发阈值 = **`最大上下文 - 思考/输出(maxTokens) - 4K安全余量`**（同时 `apply.mjs` 将 `preset-standard` 的 `thresholdRatio` 放宽至 `0.95`，避免被 80% 提前截断）。
    - 例：`basalt/IQ3_S`（192K / 24K）≈ **164K**；`gpt-6-luna`（272K / 70.5K）≈ **197.5K**；`deepseek-flash`（1048K / 393K）≈ **651K**。
  - **`积极压缩`**（本地主模型默认）：触发阈值 = **`标准压缩 × 90%`**（在标准上限基础上提前 10% 由云端 `deepseek-flash` 一口气压回 ~20K）。
    - 例：`basalt/IQ3_S` ≈ **147.6K**（`headroomTokens: 20400`）；`gpt-6-luna` ≈ **177.8K**；`deepseek-flash` ≈ **586K**。
- **子模型全自动 + 主代理按任务决定**：
  - 常规/独立功能包由主代理优先「一包一新工」直接新开干净 `subagent`；长周期整包交给本地免费员工连续推进。
  - 底层自动按模型性质护航：**本地员工**自动走 `积极压缩`（`apply.mjs` 自动写入 `-10%` 对应的 `headroomTokens` + 运行时允许多次压缩不断流，仅在 92% 水位或死循环/假死时由看门狗收口）；**云端员工**自动走 `换新不压`（120K / 1 次压缩收口，防云端滚雪球）。
- **重要提醒**：若 DSH 里启用了第三方 `billion-context` 插件，它会禁用原生 `compaction-basic`；如需让原生按模型摘要压缩阈值生效，请在 DSH 插件管理里停用 `billion-context` 并重启。

## v3.3.0 精调：不误杀整包 + 硬拦脏工人复用 + 恢复 `/goal` 与 `standard` preset

1. **主代理白名单补齐 `/goal` 与 Plan 模式**：在 `ROOT_EXTRA_TOOLS` 加入 `create_goal`、`get_goal`、`update_goal`、`exit_plan_mode`（约 +600 tokens），使用 `/goal` 或 Plan 模式不再缺工具。
2. **默认 preset 改回 `standard`**：`apply.mjs` 将 `agent-preset-registry.selectedDefault` 从 `cordis` 切回 `standard`，去除 *"You help the user customize DeepSeek Harness itself"* 误导提示，同时让 `preset-standard` 里配好的 `applyPatch` 和 `compaction-basic` 策略真正生效。
3. **熔断阈值改按「上下文水位」而非 45 步硬切**：
   - 单轮步数安全网放宽到 **200 步**（绝不拦腰砍断 100+ 步的正常整包），改为本地模型 **2 次压缩或上下文 ≥ 85%**、云端模型 **≥ 200K** 才温和收口交接；
   - 连续纯命令空转放宽到 **20 步**（不误伤构建→部署→curl→看日志验收链路）。
4. **看门狗区分「跑长命令」与「真假死」**：有工具在执行（如 `mvn package` / 部署上传）时阈值放宽至 **12 分钟**；纯等模型响应时 **5 分钟零事件** 才中断。
5. **“一包一新工”升级为底层硬拦截**：拦截主代理用 `send_message` 往**已空闲且上下文 ≥ 55%（本地）/ ≥ 150K（云端）或已触发过压缩**的旧子智能体里继续塞新活，强制新开干净 `subagent`（对正在运行中的子智能体发纠偏指令仍放行）。
6. **修补重启恢复旧会话的模型识别**：`tools/pre-execute` 内存查不到时，倒序扫描持久化 `agent.session.events` 取真实运行模型，确保恢复旧会话第 1 步也能精准拦截同款 1 线程自派。

## v3.2.0 新增：零 Token 子智能体防死循环熔断 + 真假死看门狗（不误杀慢速正常任务）

- **零额外 Token**：纯本地 JS 计数与定时器，不调模型、不加工具、不增加提示词。
- **不因“慢”而硬打断**：不设整轮总时长上限；只要子智能体持续有步骤/流式输出/写文件进展，慢速模型可以稳步跑完。
- **只抓 4 种真正的空转与假死**：
  1. **命令/抓网死循环**：连续 12 步只跑 `ops_bash`/`pwsh`/`web_search`/`web_fetch` 且 0 次写文件 → 拒绝继续调命令，逼它立即整理已有线索向主代理汇报（放行 `send_message`）。
  2. **连续报错打转**：工具连续失败 6 次 → 熔断拒绝盲目重试，逼它汇报卡点。
  3. **单轮步数兜底**：单轮超过 45 步 → 逼它交阶段性成果。
  4. **本地模型重复压缩保护**：本地模型单轮触发 2 次自动压缩 → 逼它先交差、换干净子智能体接力。
  5. **真假死看门狗**：连续 **5 分钟（300 秒）完全无任何事件**（SSH/命令/网关彻底 hang 死）→ 自动 `subagents.interrupt` 打断并释放线程槽位、上报父代理。

## v3.1.0 新增：每员工独立「并发线程数（`threads`）」+ 运行时硬并发闸门

- 每个员工可在面板自由设置 **`1 / 2 / 3 / 4 / 6 / 8 线程`**（本地模型默认 `1 线程`，云端模型默认 `3 线程`）。
- 提示词直连路由与 `crew_employees` / `model_route` 返回值都会带出 `threads`、`running`、`availableSlots`。
- **底层硬拦截**：通过 `tools/pre-execute` 实时统计每个员工正在运行中的子智能体（含同一轮并发发起的预占槽位）；如果给 `1 线程` 本地员工同时派 2 个子智能体，第 2 个会被直接拦截；**如果主代理自身也正运行在同款 1 线程模型上，则直接禁止再开同款子智能体，改为由主代理亲自执行**（彻底杜绝主子互相踢爆本地 KV 缓存）；多线程或不同模型员工则正常放行。
- `apply.mjs` 自动同步所有员工默认线程数，并将宿主 `maxActiveSubagents` 自动对齐到员工总线程数（3~12）。

## v3.0.0 新增：极速出码 · 工具白名单开关（`localBoost`，默认开启）

在右侧「施工队」面板顶部新增 **「极速出码 · 工具白名单（默认开）」** 开关，勾选即时生效，取消勾选一键还原：

| 能力 | 默认行为 | 解决的痛点 |
| --- | --- | --- |
| 严格编码工具白名单 | **全自动内置管理，无需手工勾工具**：未排除工作区中，所有员工（w1/w2/w3…）只留 ~12 个核心编码工具，主代理只留 ~26 个编码与调度工具；**未来新装的任何 MCP/插件自动被隔离，绝不污染编码上下文** | 工具从 **110 个（~29.2K tokens）直降到 ~12 个（~3.5K tokens）**，前缀暴降 ~88% |
| 按工作区勾选排除 | 在面板直接点选要排除的工作区（默认已勾 `QQ 聊天` 与 `B站生物钟`，底层对鱼娘后台也有兜底保护）；需要全套插件的工作区勾上即可 | **100% 保护鱼娘**，且任意工作区随时点选放行，零工具名心智负担 |
| 零仪式直接派活 + 整包连续出码 | 系统提示词直接内嵌全部员工路由，主代理第 1 步即可直接 `subagent` 整包派活（多员工可并行派包）；整包连续写完再统一跑 1 次定向构建/单测，经理不原样重跑构建 | 砍掉官僚仪式、碎卡来回与双倍构建耗时，对标 Codex / Claude Code 出码节奏 |
| 全部员工防压缩卫士 | 强制「一包一新工」+ 运行时追踪所有子代理 `totalTokens` 与压缩次数，超 50% 窗口（或触发压缩）标出 `shouldReplace: true` | 根治多轮塞同一个子代理反复触发 checkpoint、重算 3–5 万 token Prefill 的卡顿 |
| 全部员工自动推理档位 | 面板新增/切换任意员工模型，以及 `apply.mjs` 同步时，自动按该模型支持的档位补齐默认 `medium`（或 `low`），已手选的不覆盖 | 防止任意员工（不止 w1）留空档位导致单步狂吐 6K–10K token 思维链 |

## 基础修复（默认生效，跑 apply.mjs 写入 profile）

| 项 | 改动 | 说明 |
| --- | --- | --- |
| `applyPatch` | `false` → `true` | 打开 `apply_patch` 工具 |
| 压缩摘要 | `summarizationProvider/Model` 固定为官方 `deepseek-official` / `deepseek-flash` | 避免 Basalt 会话继承本机 IQ3_S 做压缩 |
| 七牛工人 w2 | 从 `ai-crew` 的 `workers` 中移除 | 去掉免费额度 429；w1 仍是 Basalt，主力模型不动 |
| MCP 超时 | `mcp-snowluma.toolCallTimeoutMs` 725000 → 120000 | 源值同步改 `surfcore/scripts/setup-dsh.mjs` |
| `soloMain` | 若缺失则写入 `false` | 显式默认关，保持自动派工 |

以上项若已在 profile 里，脚本会跳过。脚本不改主力模型，不停 Basalt。

## 可选：单主代理（默认关）

`soloMain` **不是**默认行为。默认 `false`，施工队仍会按职责和 caps 自动派工。

### 怎么开

1. 打开 DeepSeek Harness 右侧「施工队」面板。
2. 勾选「单主代理（可选，默认关）」。
3. 在本目录再跑一次 `node apply.mjs`（把 `maxActiveSubagents` 从 3 收到 1）。
4. **完全退出** DSH 后重新打开，并开一个**新会话**（已有会话不会改路由规则）。

打开后：主代理默认自己执行读写/命令，不再自动把施工活派给「施工杂工」；按钮会显示「施工队 · 单主」。需要工人时仍可手动调用 `model_route({ employee })`。

### 怎么关

1. 取消勾选「单主代理」。
2. 再跑一次 `node apply.mjs`（`maxActiveSubagents` 从 1 恢复 3）。
3. 完全退出 DSH，开新会话。

也可在 `C:\Users\18810\.dsh\profiles\desktop\cordis.patch.yml` 里把 `ai-crew.config.soloMain` 改成 `true` 或 `false`，然后跑 `node apply.mjs` 同步并发，再重启并新开会话。不要只改并发或只改开关之一就期望立即生效。

## 并发如何跟随 soloMain

逻辑在 `apply.mjs` 的 `syncSubagentConcurrency()`，**不在**面板 UI 代码里：

- `soloMain: true` → `agent-loop.config.maxActiveSubagents: 1`
- `soloMain: false` 且当前是 `1` → 恢复为 `3`
- 已是 `3` 且开关为关，则不动

面板勾选只改 `soloMain`；并发写入要跑同步脚本。

## 用法

在本目录执行：

```bat
node apply.mjs
```

运行日志写到同目录 `APPLY-LOG.md`，不会覆盖本文。

## 备份位置

若文件内容与已有备份相同，脚本会复用已有 `.bak-*`，不再复制一份。

常见备份（同一天多次尝试留下的）：

- 施工队：`D:\AI\AIworkplace\plugins\model-router\` 下 `index.js.bak-2026-11-21`、`client.js.bak-2026-11-21`，以及 README / package.json / cordis.patch.yml 的 `.bak-2026-11-21` 与 `.bak-2026-11-21-201631`
- 桌面 profile：`C:\Users\18810\.dsh\profiles\desktop\cordis.patch.yml.bak-2026-11-21`、`.bak-2026-11-21-200151`、`.bak-2026-11-21-201631`
- setup 脚本：`D:\AI\AIworkplace\surfcore\scripts\setup-dsh.mjs.bak-2026-11-21`
- 已停用的独立包：`D:\AI\AIworkplace\plugins\dsh-flow-tune\` 下对应 `.bak-2026-11-21`

回滚：把目标文件复制回去掉 `.bak-…` 的名字，完全退出 DSH 再打开。不要回滚后再跑 `apply.mjs`，否则会把基础修复重新写入。

## 生效方式

改 profile、插件文档或同步脚本后，需要：

1. 完全退出 DeepSeek Harness（不要只关窗口）。
2. 重新打开，再开一个**新会话**。旧会话仍使用进入时的路由和压缩策略。
