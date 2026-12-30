# 将 InkOS 连接到 Antigravity（MCP Server）

通过内置的 `inkos mcp`（Stdio MCP Server），可以直接把 InkOS 的作品状态账本、原子提交、章节修补、状态投影重算和导出能力挂载到 Google Antigravity。

## 两种使用方式

1. **Antigravity 主笔模式（推荐，无需 InkOS 侧额外模型 API Key）**
   - Antigravity 使用自身模型读取作品上下文、撰写新章或精准修补旧章，并构造结构化 `RuntimeStateDelta`。
   - 通过 InkOS MCP 工具原子写入 `chapters/*.md`、`chapters/index.json`、`story/state/*.json`、`story/*.md`、`story/snapshots/<N>/*` 与 `work.json`，与 InkOS TUI / Studio 完全互通。
2. **InkOS 流水线委托模式（可选）**
   - 如果项目里配置了 InkOS 自身的 LLM API Key，Antigravity 也可以按需调用 `inkos_pipeline_*` 工具，由 InkOS 内部 Writer / Reviser / ContinuityAuditor / Settler 流水线执行。
   - 若只想暴露零外部 LLM 的确定性工具，启动或安装时加 `--no-pipeline` 即可。

## 快速安装到 Antigravity

先完成构建：

```bash
pnpm -r build
```

### 方式 A：一键写入全局配置与配套 Skill

```bash
# 不绑死单个小说目录（推荐：任意小说目录里都能用，调用时自动或按 projectRoot 指定）
node packages/cli/dist/index.js mcp install-antigravity

# 或者指定默认小说项目目录（例如你的 bodyshop2047 所在目录）
node packages/cli/dist/index.js mcp install-antigravity --project "D:/path/to/your-novel-project"
```

该命令会自动：
1. 合并写入 `~/.gemini/config/mcp_config.json`（保留已有的其他 MCP 服务器配置），并默认对 8 个高频核心工具启用 `"eager": true` 急加载（绕过 Antigravity 懒加载 `call_mcp_tool` 无类型嵌套参数损坏与 400 风险；如需强制懒加载可加 `--tool-loading lazy`）；
2. 安装配套 Skill 到 `~/.gemini/config/skills/inkos-writing/SKILL.md`（加 `--no-skill` 可跳过）。

### 方式 B：打印配置手动粘贴

```bash
node packages/cli/dist/index.js mcp print-config --project "D:/path/to/your-novel-project"
```

> 兼容说明：即使在懒加载宿主下，InkOS MCP 服务端对所有嵌套参数（`runtimeStateDelta`、`deltas`、`delta`、`patches`、`bookRulesData`）均同时支持原生 JSON 对象/数组与 JSON 字符串兜底，并在检测到宿主参数损坏（如 `null`、`[null, ...]`、`[1, 2, ...]`）时立刻返回 `CORRUPTED_NESTED_ARGUMENT` 阻止静默丢状态。

安装完成后，重新打开 Antigravity 会话即可使用。

## 安装到 Claude Code

同一个 MCP Server 也可以接入 Claude Code，构建后执行：

```bash
node packages/cli/dist/index.js mcp install-claude-code
```

该命令会：
1. 在 `~/.claude.json` 中注册用户级 `inkos` 服务器（保留其他配置，同名条目会被替换）；
2. 安装通用版 Skill 到 `~/.claude/skills/inkos-writing/SKILL.md`（会覆盖同名文件，加 `--no-skill` 可跳过）。

如果设置了 `CLAUDE_CONFIG_DIR`，以上两处都会改写到该目录。`--project`、`--name`、`--no-pipeline`、`--use-bin` 的用法与 `install-antigravity` 相同；只想在单个项目中启用时，加 `--config "<项目目录>/.mcp.json"`。

安装完成后新开一个 Claude Code 会话，用 `/mcp` 确认 `inkos` 已连接。

## 暴露的 MCP 工具一览

### 只读查询（零外部 LLM）
- `inkos_list_works`：列出所有作品、章节数、状态投影进度及降级章节（`pendingProjectionChapter`）。
- `inkos_get_book_context`：一次性读取书籍规格、`author_intent.md`、`current_focus.md`、活跃事实、未完伏笔、章节摘要、核心规则/大纲与最近章节正文。
- `inkos_read_chapter`：读取指定章节全文、索引元数据、实测字数与可选历史归档版本。
- `inkos_read_story_file`：读取作品 `source/` 下任意文本/JSON 文件（如角色卡、大纲、参考旧稿）。
- `inkos_inspect_state`：查看实时状态或任意历史快照 `snapshotChapter`，执行确定性不变量校验。

### 确定性写入与状态投影（零外部 LLM，原子落盘 + 自动同步 `work.json`）
- `inkos_commit_chapter`：将 Antigravity 写好的下一章正文与 `RuntimeStateDelta` 原子提交，同时更新实时状态、快照与 `chapters/index.json`。
- `inkos_patch_chapter`：对现有章节一次性执行一处或多处精确局部修补，自动归档旧版本、重算字数，并可同事务更新状态投影。
- `inkos_replace_chapter`：整章替换（支持改标题并清理旧文件名），自动归档旧版本。
- `inkos_apply_state_delta`：从 `N-1` 快照确定性重算单章或连续多章状态投影，校验 `factOps.expire` 精确键，修复 `STATE_PROJECTION_GAP` 并清除 `pendingStateProjection`。
- `inkos_update_truth_file`：更新 `author_intent.md`、`current_focus.md`、大纲、角色卡、`style_guide.md`、`book_rules.md` 等真相文件（拒绝直接覆写派生投影文件）。
- `inkos_update_book_config`：更新 `book.json` 规格（如 `chapterWordCount`、`targetChapters`、字数上下限、状态、书名）。
- `inkos_rename_entity`：全书安全重命名角色/地点/组织。
- `inkos_export_book`：导出 `txt` / `md` / `epub`。
- `inkos_rollback_book`：回滚到指定章节快照（需显式 `confirm: true`）。

### 可选 InkOS LLM 流水线工具（需配置 InkOS API Key）
- `inkos_pipeline_write_chapters`
- `inkos_pipeline_revise_chapter`
- `inkos_pipeline_review_chapter`
- `inkos_pipeline_resync_state`
