# 施工队流程修复对照

最近一次 apply.mjs（Asia/Shanghai）：2026/11/22 17:46:29

## desktop profile 基础修复 + soloMain
- 文件：`C:\Users\18810\.dsh\profiles\desktop\cordis.patch.yml`
- 结果：already
- applyPatch: already
- mcp-timeout: already
- remove-qiniu-w2: already
- selectedDefault-standard: already
- preset-standard-compaction-name: already
- preset-standard-threshold-ratio-095: already
- preset-standard-tool-pruner-tune: already
- soloMain-default-false: already
- localBoost-default-true: already
- root-compaction-flash: already

## setup-dsh.mjs MCP 超时源值
- 文件：`D:\AI\AIworkplace\surfcore\scripts\setup-dsh.mjs`
- 结果：already
- setup-dsh-snowluma-timeout: already

## 同步全部员工并发线程数
- 文件：`C:\Users\18810\.dsh\profiles\desktop\cordis.patch.yml`
- 结果：already
- threads-w1=1: already

## maxActiveSubagents (员工总线程 → 3)
- 文件：`C:\Users\18810\.dsh\profiles\desktop\cordis.patch.yml`
- 结果：already
- maxActiveSubagents=3: already

## 同步全部员工默认推理档位
- 文件：`C:\Users\18810\.dsh\profiles\desktop\cordis.patch.yml`
- 结果：already
- effort-w1: already

## 同步主模型压缩模式与底层策略
- 文件：`C:\Users\18810\.dsh\profiles\desktop\cordis.patch.yml`
- 结果：already
- compactions-main=aggressive: already
- summarizer=flash: already
- preset-standard-headroomTokens=8000: already
- root-modelPolicies: already
- preset-standard-modelPolicies: already

## 同步工作区列表与默认排除项
- 文件：`C:\Users\18810\.dsh\profiles\desktop\cordis.patch.yml`
- 结果：already
- excludedWorkspaces-default: already
- knownWorkspaces-sync: already

`soloMain` 默认 false。在「施工队」面板勾选「单主代理」后，再跑一次 `node apply.mjs` 以同步并发上限，然后新开会话。