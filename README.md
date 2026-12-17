# opencode-scout-agent

OpenCode「scout 子代理」三件套：让主代理把查证类工作稳定交给 `scout` 子代理——插件（机械约束）+ skill（派单流程）+ 扩展（设置与统计）。

| 目录 | 内容 | 状态 |
| --- | --- | --- |
| `plugin/` | OpenCode 插件（守卫）：分类拦截 + 额度 + 豁免 + 计数 | ✅ v0.1（已实测） |
| `SKILL/` | OpenCode skill：「scout 派单工作流」 | ✅ 已落地（2026-10-16） |
| `openchamber-extension/` | OpenChamber 扩展：设置面板 + 本会话守卫统计 | ✅ v0.2.3（2026-10-18；沙箱状态与拦截、直查额度分组；联动暂缓，等上游） |
| `scout-agent-prompt/` | scout 子代理的定义文件：提示词 + 权限白名单 | ✅ 已落地（2026-10-17） |

## plugin/scout.ts

按会话模式生效（每次工具调用先读事件里的 `agent`）：

- **plan 场次**：全类别守卫
  - 放行池（每轮 3 次）：`read`（≤30KB 或段读）、`glob`、`webfetch`（明确 URL）、轻量只读 shell（`ls` / `stat` / `pwd` / `wc` / `file` / `which` / `date` / `git status` / 限长 `git log --oneline`）
  - 直接放行（不占额度）：`recall`（会话检索），以及笔记 / 派单 / 设置类工具
  - 直接拒（不占额度）：`grep`、`websearch`、日志类读取、大文件整读、含管道 / 重定向 / 解释器 / 命令替换的 shell、`curl`/`wget`
  - 施工类（npm / make / git push…）：拒绝并提示切 build
- **build 场次**：只守「网」（`websearch` / `webfetch` / 浏览器工具），额度内放行、超限拒绝；其余工具完全不拦、不计数
- **子会话**：`scout` 在只读沙箱内运行（只拦外部副作用 / `tail -f`）；`general` / `stock` 等其它子代理不拦
- **按成本放行**：主会话模型命中「放行的模型」名单时（`scout.json` 的 `cheapModels`），整个插件对该会话不拦、不计数；名单为空时行为不变。`scout` 沙箱不受该名单影响（仍按上面规则运行）
  - 名单写法：`provider/model` 全量精确、只写模型名（匹配最后一段，如 `deepseek-flash`）、含 `*` 通配（如 `*free*`），不区分大小写
  - 模型来源：`session.prompt` 事件的 `event.model`；未记录时兜底 `ctx.session.get` 一次
  - 面板：「放行的模型」可搜索下拉（读取增强提示卡生成的 `models.json`）+ 多行文本手填，标签显示实际生效名单，点 × 移除
- 被拦时返回引导文案「派 scout 子代理」；同类连续拦截 3 次后文案收敛为「勿重试」

**按 agent 放行**：`scout.json` 的 `passAgents`（默认 `["general","stock"]`）命中的 agent 完全不拦、不计数，写在模型判定之前、scout 沙箱之后——所以 `scout` 永远不会因为名单而失去沙箱。`*` 结尾按前缀匹配（`explore*`），其余名称精确匹配、不区分大小写；面板下拉读取 `~/.config/opencode/agents/` 下的 `.md` 文件名、当前项目 `.opencode/agents/`（及 `.opencode/agent/`）下的 `.md` 文件名，、`/data/opencode/*/.opencode/agents/` 下的项目级 `.md` 文件名，以及 `~/.config/opencode/opencode.json` 里 `agents` 对象的键（附常用名兜底，旁边「刷新」可重读）+ 标签 × + 手填。名单为空则所有 agent 按 plan / build 规则受控。

计数与豁免：

- 会话总额：读 30 / 网 10 / 命令 12；豁免词 `#nocap`（整轮豁免，上限 5 轮）
- 计数落在 OpenCode plugin storage（按 sessionID，write-through，先自增占坑）；storage 与面板快照都按会话分片、落盘"先重读再取 max"（多实例并发写不互相覆盖）
- 审计事件：`~/.local/share/opencode/plugin-data/scout/scout-events.jsonl`
- 面板快照：`~/.local/share/opencode/plugin-data/scout/scout-counts.json`（v2：按会话分片 + 顶层 `sandbox` 探测状态；直查/沙箱各留最近 5 条拦截；沙箱拦截记到子代理的父会话；每个会话另存 `model` 与 `cheap`，面板据此显示本会话模型是否已放行）
- 配置：`~/.local/share/opencode/plugin-data/scout/scout.json`（示例见 `plugin/scout.json.example`）

安装：

```sh
cp plugin/scout.ts ~/.config/opencode/plugins/
mkdir -p ~/.local/share/opencode/plugin-data/scout
cp plugin/scout.json.example ~/.local/share/opencode/plugin-data/scout/scout.json   # 可选
cp -r SKILL/scout ~/.config/opencode/skills/                     # skill，id: scout
cp scout-agent-prompt/scout.md ~/.config/opencode/agents/scout.md   # 子代理定义（提示词 + 权限白名单）
install -m 0755 scout-agent-prompt/dbq ~/.local/bin/dbq                      # 可选：只读 SQLite 助手（node 脚本）
```

## openchamber-extension/

OpenChamber 扩展「scout 守卫」（**纯面板，无后台服务**）：

- **面板**：头部一行本会话状态（直查拦截 / 派单 / 豁免 · 沙箱正常与否）+ 两个日志框（直查拦截、scout 拦截，各最近 3 条）+「直查余额」小节（读 · 网 · 命令 · 豁免）；设置分两块：scout 沙箱（总开关）、直查额度设置（plan 计读/网/命令，build 只计网；豁免词 / 每轮池 / 会话总额 / 豁免轮次上限 + 「放行的模型」（可搜索下拉 + 手填，读增强提示卡的 `models.json`）+ 本会话「整场放行」，按钮下方显示当前绑定会话）
- 统计读 `~/.local/share/opencode/plugin-data/scout/scout-counts.json`（v2 按会话分片，5s 轮询）；设置直读直写 `scout.json`（宿主 filesystem 能力）
- **联动暂缓**（2026-10-16）：原生已有「子代理会话开在侧栏 chat 标签」的实现，但没有外部触发通道——等上游控制事件（详见 `openchamber-extension/README.md`）

安装：OpenChamber → 设置 → 扩展 →「添加」，粘贴本仓库 `openchamber-extension` 目录的本地路径，批准 `sessions` + `filesystem` 两项能力。

构建（产物已随仓库提交，重建才需要）：`node build.mjs`，依赖 esbuild（见目录内 README）。

设计文档在本地：`scout-suite-plan.md`。
