# dsh-pi-tui

[English](README.en.md) | 简体中文

[![npm](https://img.shields.io/npm/v/@xmoon76/dsh-pi-tui.svg)](https://www.npmjs.com/package/@xmoon76/dsh-pi-tui)
[![license](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**面向 DeepSeek Harness 的终端交互界面，支持独立后台运行、多客户端共享会话及程序化接入。**

`dsh-pi-tui` 在 Linux、macOS 和 Windows 上运行于 **Daemon** 模式：独立的本地 Host 管理 Session、Agent 和后台工作，终端 Client 可以随时断开并重新连接。多个 TUI、官方 Web、本地 ACP 及 Native Client 可接入同一 Host。Direct 运行模式已移除。

Agent Loop、模型、工具、持久化、权限和并发写入权威都属于 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)；`dsh-pi-tui` 是第三方前端，而不是另一套 Agent Runtime。

![dsh-pi-tui](docs/dsh-pi-tui.png)

![一个 Daemon Host 与多个客户端](docs/dsh-pi-tui-shared-session.svg)

> **共享会话，不是共享终端画面。** 各客户端使用同一 Host 的官方 Session/Agent 能力；写入、审批与取消仍受 Host 权限及并发控制。Daemon 默认只监听本机 loopback；可在 `/settings → Host → Remote access` 中显式配置 LAN/远程绑定与受信主机，并用带登录认证的 Remote TUI 接入，见下文「Remote TUI（LAN / 远程访问）」。

## 安装与升级

**从旧版本升级**：升级前完成在途 Turn/Job，备份 Profile、Session 与所需数据，使用匹配旧 Host 的 CLI 停止旧 Host，再安装匹配的新 DSH 与 TUI。跨 DSH Runtime 不是热升级，数据迁移与回退见[兼容性指南](docs/user/dsh-compatibility.md)。

~~~sh
dsh --profile pi-tui daemon stop
~~~

如已先更新 TUI，请按 [Daemon 指南](docs/user/daemon.md) 受控停止旧 Host 后重启。

### 精确版本配对（0.8.1）

**0.8.1 要求 Node.js `^24.22.3 || >=26.13.1`、DSH `>=0.4.0-rc.1 <0.4.1-0`，推荐使用 DSH 0.4.0-rc.2**（本版本的精确验证目标）。需要可复现安装时，固定两个包的版本：

~~~sh
npm install -g --allow-scripts=@deepseek-ai/dsh-subprocess-local,koffi,node-pty @deepseek-ai/dsh@0.4.0-rc.2
dsh plugin --profile pi-tui -- add @xmoon76/dsh-pi-tui@0.8.1
dsh --profile pi-tui
~~~

| TUI | DSH | 状态 |
|---|---|---|
| `0.8.1` | `>=0.4.0-rc.1 <0.4.1-0`；推荐 `0.4.0-rc.2` | **本发布版本** |
| `0.7.1` | `>=0.3.0-rc.2 <0.3.1-0`；推荐 `0.3.0-rc.5` | 历史兼容版本 |
| `0.6.0` | `>=0.2.2-rc.3 <0.2.3-0`；推荐 `0.2.2-rc.5` | 历史兼容版本 |

**干净安装**：只需执行上面的 DSH 插件安装命令，不需要手动安装 `@deepseek-ai/dsh-client-store`、`zustand` 或 `immer`。Daemon Client 自身启动失败时会提供 `$DSH_HOME/logs/pi-tui-client/startup-*.log` 诊断文件位置；`daemon logs` 仅查看 Host 日志。

npm `@latest` 跟随已发布的稳定线；需要精确复现 0.8.1 时请使用上述固定版本。历史配对见[兼容性指南](docs/user/dsh-compatibility.md)。

### 使用 dsh-pi-ctl 安装与升级

已有兼容的 DSH 时，也可以使用配套 CLI [dsh-pi-ctl](https://github.com/XMoon/dsh-pi-ctl)，根据实际 DSH 版本和发布兼容矩阵选择 PiTUI 版本，无需手动查找配对。

首次安装并启动：

~~~sh
npm install -g @xmoon76/dsh-pi-ctl
dsh-pi-ctl install
dsh-pi-ctl tui
~~~

已有 PiTUI 时，先检查推荐版本，再按上文的安全升级要求执行：

~~~sh
dsh-pi-ctl upgrade --check
dsh-pi-ctl upgrade
~~~

需要固定安装或升级至 0.8.1 时，可使用 `dsh-pi-ctl install 0.8.1` 或 `dsh-pi-ctl upgrade 0.8.1`（需已安装兼容的 DSH）。CTL 不会自动升级 DSH，也不会在安装或升级时自动启动、停止或重启 Host。

### 快速启动（主推；需配合 dsh-pi-ctl 启动）

推荐通过配套 CLI [dsh-pi-ctl](https://github.com/XMoon/dsh-pi-ctl) 0.2.1 启动：

~~~sh
npm install -g @xmoon76/dsh-pi-ctl@0.2.1
dsh-pi-ctl tui
~~~

`dsh-pi-ctl tui` 在 macOS、Linux、Windows 本地交互终端默认启用受管快速启动；直接 `dsh --profile pi-tui` 仍为完整启动。PiTUI 0.8.1 通过只读 `./supervisor-overlay` 投影生成不可变受管 overlay（缓存于 `$XDG_CONFIG_HOME/dsh-pi-ctl/startup-overlays/v1/`，默认 `~/.config/dsh-pi-ctl/startup-overlays/v1/`），Supervisor 仅保留启动行与显式 CLI 前缀 `--patch` 触及行，Host/Client 仍完整加载插件；条件不足或参数不适用时静默回退完整启动，`dsh-pi-ctl --no-fast tui ...` 强制完整启动。需 PiTUI 0.8.1+ 与 `dsh-pi-ctl` 0.2.1+；受管缓存被 OSC 7577 Program Resume 依赖，仅在确认无依赖后手动清理。Windows 支持快速启动，但不使用 OSC 7577。

实测（Node 24.22.3 / DSH 0.4.0-rc.2，交替配对中位数）：

| 平台 | Warm：fast vs full | Cold：fast vs full |
|---|---|---|
| macOS arm64 | 698 ms vs 1159 ms（快 39.8%） | 2.02 s vs 2.49 s（快 18.9%） |
| Linux x64 | 3.80 s vs 6.87 s（快 44.7%） | 11.25 s vs 14.38 s（快 21.7%） |
| Windows x64 | 1.99 s vs 3.48 s（快 42.8%） | 6.13 s vs 7.31 s（快 16.2%） |

### Next / npm 线（验证）

`@next` 与 DSH `@alpha` 是独立移动的验证渠道，不承诺始终互相兼容；安装前确认实际版本及 peer/engine 范围：

~~~sh
npm install -g --allow-scripts=@deepseek-ai/dsh-subprocess-local,koffi,node-pty @deepseek-ai/dsh@alpha
dsh plugin --profile pi-tui -- add @xmoon76/dsh-pi-tui@next
dsh --profile pi-tui
~~~

## 配套 CLI：命令行管理与 Agent 自动化

[dsh-pi-ctl](https://github.com/XMoon/dsh-pi-ctl) 是可选的独立配套 CLI，面向日常管理、Shell 脚本及 AI Agent。
支持 PiTUI 启动、安装升级、Daemon 管理、Session 查询/fork/deliverables、消息投递、实时观察、显式实时 Question / Approval 交互、Host Schedule / MCP 管理与 Agent 自动化。
Native 业务命令可接入同一用户已运行的本地 Daemon Host 或已认证的 Remote Host，与 TUI 共享 Session，不安装第二套 Agent Runtime。

支持 Linux、macOS 和 Windows x64；配套 `dsh-pi-ctl` 0.2.1 同时兼容 Native API 1/2，支持 Remote Host 接入，默认启用受管快速启动（需 PiTUI 0.8.1+），并可使用 PiTUI 0.8.0 起提供的 Workspace Environment、Queue resume 与搜索参数等 SDK 能力（这些 0.8.0 能力需要 PiTUI 0.8.0+）。实际 DSH Runtime 与 Host 兼容性由已安装 SDK 判定，缺失能力会返回 `CTL_SDK_CAPABILITY`。详细兼容性和使用方式见配套项目。

安装与升级方式见上文；执行 `dsh-pi-ctl --help` 查看命令。

## 功能

### Agent、任务与会话

- **Agent 与工具**：流式 Markdown、Thinking / Tool / Context 展开、审批与 Question、模型与 Reasoning Effort、Plan、Goal 和 Todo；展示 `apply_patch` 多文件 diff、`web_search` / `web_fetch` 元数据及模型语义色徽章。
- **Session Browser 与 Workspace**：`/sessions` 支持 Workspace / Tree / Flat 视图、Activity / Updated 排序、归档筛选、Pin/Unpin、重命名和 Fork。按 `F2` 查看详情，`Space` 阅读已提交 Transcript，无需切换会话；选中已注册 Workspace 后按 `F3` 重命名、调整顺序、移除注册、编辑目录环境（`Edit folders`：增删/重排主目录与附加目录、被动探测并标记不可用目录），或批量归档该 Workspace 的全部会话（`Archive all sessions [A]`，需二次确认；不删除目录、文件或 Session）。支持 `/new`、`/resume`、`/fork`、`/rewind`、`--session` 和 `--continue`。Daemon 自动新建可复用符合条件且未被其他 TUI 占用的空白会话；显式恢复仍可有意共享。
- **Session Hub、终端与 Side**：`/tasks`、`/side list`、`/terminals`（`/term`）共用 Work / Side / Terminals / Team 标签页；Session Hub 采用居中自适应窗口（宽屏双栏、空间足够时堆叠列表与 Preview、窄屏列表优先），Terminals / Side / Team 统一单行呈现。`/terminals` 支持新建终端（`n`）、Agent/用户控制标记、全屏附加与 `Ctrl+] d`/双击脱离、`Ctrl+] h` 经两阶段确认把手动控制交还 Agent 并保持观察。Team 为只读面板，Subagent 默认展开，已完成的 Job 历史可以按需展开。Queue Manager 在可恢复的已停止队列上提供 `Resume [R]`，通过官方 `resumeQueue` 唤醒 pending inbox（TSP 为原生 `Resume` 动作）。
- **Timeline 与 Worktree**：启用官方可选插件 `@deepseek-ai/dsh-timeline` 后提供 Timeline Dock/覆盖层（Tasks、Reports、按需只读 Todo、`/timeline` 与活动树时 `Ctrl+T`、优先级/暂停恢复/讨论及历史回执检索；插件默认未安装，无 TSP 原生界面）。Host 证明提供 `worktreeUi` 能力时，主会话提供 Worktree Dock/覆盖层、默认 `Alt+G` 与 `/worktree`（创建/命名、缺失检出恢复、归档清理及 Session Inspector 事实；无 TSP 原生界面）。
- **队列与 `/copy [n]`**：Dock 队列预览最多 3 项并按可用高度收敛，Question/Approval 期间让位；交互式直系可续聊 Viewer 可通过 `Alt+I`、Dock `Inspect` 或裸 `/queue` 打开只读 Queue Inspector（一次性/嵌套不可用，TSP/Native 暂未提供）。`/copy [n]` 复制第 n 条最近助手回复（`1..50`，默认 `1`，Main Direct/Remote 与 Side；非法参数提前报错）。
- **Side 会话**：`/side [prompt]` 开始、`/side list` 查看列表、`/side quote` 引用回复；`/back`（别名 `/main`）与 `Alt+S` 切换回主对话或最近 Side。Side 拥有独立的模型、草稿、队列、权限与审批上下文，继承的父会话历史默认折叠（`Alt+H` 切换）；不可嵌套，且 `/preset`、`/fork`、`/rewind` 与 `Ctrl+R` 在 Side 中不可用。
- **Companion 面板**：`/settings → Input & Terminal → Companion pane…` 配置分栏打开模式、宿主适配器（tmux、zellij、wezterm、tern、rex、herdr-app）、最小列宽、分栏比例以及内置 `terminal` / `job` / `subagent` / `side` 面板开关；Session Hub 的相应行可右分栏打开或 `Shift+F` 全屏。插件可通过 Advanced 扩展 API `advanced.companion.panel` 注册并打开自绘 Companion 面板（见[扩展作者指南](docs/extensions/advanced.md)）。
- **Subagent**：`Settings → Agent → Subagent settings` 支持默认模型及重置；交互式可续聊 Subagent 查看器中 `/model` 切换子会话模型，`Ctrl+V` 可粘贴图片到子会话草稿，`Ctrl+F` / `Ctrl+Shift+F` 搜索子会话记录、`Ctrl+T` / `Alt+T` 与已发布的视觉操作继续可用；仅交互式直系子会话允许 `$EDITOR`，one-shot 与只读嵌套查看器保持只读。
- **Schedule**：`/schedule` 无参数打开 Host Schedule 管理界面（浏览、创建、编辑、历史与模板；`/schedule <text>` 会被拒绝）；活跃固定会话计划会在 Session Browser 中标为 `[scheduled]`，当前主会话的活动计划计入 Footer `tasks` 徽标，仅有计划任务时点击该徽标打开 `/schedule`。
- **自动恢复**：启用官方可选插件 `@deepseek-ai/dsh-session-auto-resume` 后，`/auto-resume` 可查看并处理中断的会话；插件未启用时命令不出现在补全中，出现可操作状态时只显示非侵入提示。
- **Preset**：裸 `/preset` 打开两页 Catalog + Details——搜索、Built-in/Custom 分组与状态标记，阅读与打开详情不会写入；只有底部的 `Use next` / `Use session` 和 `Set default` 显式动作才会应用预设或保存新会话默认值。`/preset status`、`/preset default [<id>]` 与 `/preset <id>` 保留；官方内置目录包含 `chat` 预设。
- **Action Cards**：在已完成的根会话回答下方展示官方建议，可通过 `/card` 查看详情、批准、忽略或启用；`Settings → Conversation → Action cards` 控制 Host 开关。
- **输入与终端操作**：`@file` 补全、图片/普通文件附件、`Ctrl+V` 图片粘贴、`!` 和 `!!` Shell、外部编辑器和可编辑的 Footer。工作状态内嵌编辑器上边框并在空闲/繁忙切换时消除行跳动，全屏 `↓ Latest` 采用主题胶囊样式。Windows 下 `!`/`!!` 在 Host 使用官方 PowerShell；sandbox 使用 DSH ACL 后端（partial enforcement），Windows 没有原生命令/变量/git 补全（普通路径补全保留）。
- **阅读与搜索**：`/display` 切换 Full / Focus / Compact（未配置时默认 Compact，已有显式偏好不变）；Transcript View / Full 搜索、卡片折叠、`Ctrl+R` 历史输入搜索。Daemon 使用 Host 历史，支持跨 Client 搜索、增量结果及自动分页；上下方向键召回当前 Session 的输入，未使用的空白 Session 可临时借用同目录历史。`/sessions` 的 Session 内容搜索采用流式结果，显示真实索引状态、索引中有限自动重试、显式 `Load more matches` 续页与消毒后匹配高亮/智能摘录；`/sessions`、`/tasks`、`/schedule`、选择器、键位、模型设置与插件列表的搜索使用官方文本搜索索引；归档会话不进入历史搜索。
- **Settings / 插件**：统一自适应 Settings 布局（双栏专家页 Plugins、MCP、Computer Use、Web Search/Fetch 在中等/宽屏按可用宽度弹性分配并修复 Web 详情命中区域）、分组配置编辑、Web Search / Fetch 与 MCP 工作台（含 OAuth 诊断）、Computer Use 应用管理、Provider 登录和凭据、审批、Plugin Manager、动态 Extension Settings 及 Client-local `./tui` 扩展加载。`Settings → Agent` 新增 `Default Team mode`（并随根会话 `/model` 的 Team mode 提交同步默认值）与 `Auxiliary models`（共享默认辅助模型及各活动任务槽位的模型/reasoning effort 覆盖）；适用于 TUI 的 Turn 自动去重官方 `behavior:progress-updates` 提示段落。Plugin Manager 可用大写 `U` 只读批量检查 Registry 更新，并在 Update 完成页显式重试需要批准的构建；`/settings → Host` 提供 Remote access 与状态优先的 Daemon setup 页面。
- **图像与交付**：受终端能力约束的图片、静态 SVG、图表、`/view-image`、`/deliverables`、`/export`；支持 Kitty、SIXEL 和受支持的 iTerm2 图像路径。

### 常用命令和快捷键

| 入口 | 用途 |
|---|---|
| `/sessions` · `/resume` · `/new` | 找回或开始会话 |
| `/side` · `/side list` · `/back`（`/main`） | Side 会话与返回主对话；`Alt+S` 切换，`Alt+H` 折叠/展开继承历史 |
| `/model` · `/tasks` · `/plan` · `/goal` | 模型、任务和 Agent 工作模式 |
| `/terminals`（`/term`）· `/schedule` · `/auto-resume` | Session 终端、Host 计划任务与中断恢复 |
| `/worktree` · `Alt+G` | 主会话 Worktree 控制（Host 支持 `worktreeUi` 时） |
| `/timeline` · `Ctrl+T` | Timeline 覆盖层（有活动 Timeline 时 `Ctrl+T` 优先，否则切换 Todo） |
| `/copy [n]` | 复制第 n 条最近的助手回复（`1..50`，默认 `1`） |
| `Alt+I` | 队列管理；交互式 Viewer 中为只读 Queue Inspector |
| `Ctrl+] d` · `Ctrl+] h`（附加终端） | 脱离 / 经确认把手动控制交还 Agent |
| `/preset` | 浏览、应用会话预设或保存新会话默认值 |
| `/card` | 查看、批准、启用或忽略 Action Cards |
| `/settings` · `/plugins` · `/keybindings` | 配置与扩展 |
| `/display` · `/export` · `/deliverables` | 阅读与导出 |
| `Ctrl+F` · `Ctrl+Shift+F` | 已绘制文本 / 可用 Session 历史搜索 |
| `Ctrl+R` · `Ctrl+G` | 历史输入 / 外部编辑器 |
| `F2` · `Space`（`/sessions`） | 会话详情 / 完整已提交 Transcript |
| `Shift+F`（Session Hub / Companion） | 将选中项以全屏打开 |
| `Ctrl+O` · `Alt+T` | Tool / Context 与 Thinking 折叠 |
| `Ctrl+C` · `Ctrl+D` | Ctrl+C 优先清空可编辑草稿，空草稿时取消工作或确认退出（3 秒确认窗口）；Ctrl+D 保持编辑/退出语义 |
| `!` · `!!` | Host Shell：结果入 Session / 不入 Session |

这里列出的是默认键位和常见入口；自定义后以 `/keybindings` 显示的**实际生效键位**为准。输入 `/` 可搜索并选择命令与可用的 Skills；需要显式调用某个 Skill（包括与同名命令冲突时）使用 `/skill <name> [args]`，裸 `/skill` 只显示用法。`/transcript` 导出官方 Markdown 会话记录；`/export` 是独立的 ZIP 归档，产物落在 Client 本地目录。`PI_IMAGE_PROTOCOL=none` 只禁止像素预览，不影响附件发送。

## Daemon 管理

使用 Daemon 模式时，执行 `dsh --profile pi-tui` 即可启动或接入 Host，不需要安装系统服务；`DSH_PI_TUI_BACKEND=direct` 会在启动前明确报错，已有 Profile 中的 `tui-startup.backend: direct` 会被忽略。可选 OS 服务设置入口位于 `/settings → Host → Daemon setup`。

离开 Daemon TUI 的普通 `/exit`（或 `/quit`）只断开 Client，**不等于停止 Host**。当前 Session 正在工作时会出现明确的退出选择；如果你选择继续运行并断开，Host 工作仍由 Host 管理。管理命令只影响指定 Profile：

~~~sh
dsh --profile pi-tui daemon status
dsh --profile pi-tui daemon port          # 查看下次冷启动端口策略
dsh --profile pi-tui daemon port 8080     # 固定端口
dsh --profile pi-tui daemon port auto     # 优先 3081；占用时自动分配
dsh --profile pi-tui daemon port 0        # 始终由系统分配端口
dsh --profile pi-tui daemon logs --lines 200
dsh --profile pi-tui daemon start
dsh --profile pi-tui daemon stop
dsh --profile pi-tui daemon restart
dsh --profile pi-tui daemon install   # Linux / macOS
dsh --profile pi-tui daemon enable    # Linux 登录自启
dsh --profile pi-tui daemon disable   # Linux 取消登录自启
dsh --profile pi-tui daemon install --autostart  # Linux 安装+启用；macOS 登录+恢复；Windows 仅登录
dsh --profile pi-tui daemon uninstall # Linux / macOS；Windows 登录任务
~~~

Host HTTP 端口默认使用 `auto`，优先尝试 `127.0.0.1:3081`；可用 `daemon port 0` 始终由系统分配端口，或指定固定端口。`daemon port` 保存的是下次冷启动策略，不会改变当前运行中的 Host，须显式 `daemon restart` 后生效；保存成功会向 stderr 提示下次冷启动生效，认证就绪的 `daemon status` 会显示实际 `bind-host=<地址>` 与 `port=<端口>`。`daemon enable` / `disable` 在未安装单位时返回 `SERVICE_NOT_INSTALLED`（退出码 3）；Linux 上失败的 systemd 残留会在安装/卸载时清理，`daemon status` 会把已加载但失败的单位显示为 `unit-state=failed`。详见 [Daemon 用户指南](docs/user/daemon.md#inspect-and-manage-one-profile)。

Windows 支持独立 Host、交互式 Daemon Client、管理命令、官方 Web 及本地 ACP（Named Pipe）。普通 `daemon install` 不可用；`daemon install --autostart` 注册当前普通用户登录时启动 Host 的任务，`daemon uninstall` 仅移除登录任务，不停止独立 Host。Windows 不支持 `/reload-client`，采用更新构建时请 `/exit` 后重新启动。

`daemon install` 仅创建或验证可选的 Profile 用户服务定义或登录任务，**不会**自动启动或迁移 Host。Linux 的 `daemon install --autostart` 会安装并启用登录自启（保留已有 unit 内容；启用失败时保留 unit 并提示重试 `daemon enable`）；macOS 新安装可选择 `--autostart`（登录启动及异常退出恢复）；Windows 的 `--autostart` 仅在登录时启动。已有服务定义不会被自动重写。`daemon stop` / `restart` / `uninstall` 的中断提示只在确实停止 live Host 或受管服务时输出。`/settings → Host → Daemon setup` 打开时只读查询一次 `daemon status`，按平台与当前状态提供可用的服务操作（不提供受管 Host 的 TUI 内卸载，也不隐式启停 Host）。`daemon stop` / `restart` 可能中断所有连接 Client 的进行中 Turn/Job；manager 显示运行中不代表 Host 已 Ready。详见 [Daemon 用户指南](docs/user/daemon.md#optional-os-supervision)。

在 Linux / macOS 上，显式 `daemon stop` / `daemon restart` 停止或替换 Host 后，安全空闲的 PiTui Client 会等待最多 60 秒连接同一 Profile 内的兼容新 Host，并恢复原已提交 Session 或 sessionless 视图；不会启动、停止 Host 或重放工作，Windows 需手动恢复。详见 [Daemon 用户指南](docs/user/daemon.md)。

仅在相同 DSH Runtime 且 Host/Client 协议兼容时，更新插件后旧 Host 才可继续服务；需要采用新 Host 代码时显式执行 `daemon restart`。跨越 DSH runtime（例如 0.7.1 / DSH 0.3.0 → 0.8.0 / DSH 0.4.0-rc.1）或协议边界时须遵循前述先停止再升级流程。兼容的已有服务定义无需例行卸载，详见 [Daemon 指南](docs/user/daemon.md)。

## 多客户端接入

### TUI

使用 Daemon 模式，在新的终端执行 `dsh --profile pi-tui` 即可接入同一 Profile 的 Host。可独立开始新会话，也可用 `/sessions` 显式打开已有会话。

### Remote TUI（LAN / 远程访问）

Host 默认只绑定 `127.0.0.1`。在 `/settings → Host → Remote access` 中可以为**下次冷启动**查看并编辑 `bindHost`（具体 IPv4/IPv6 地址）、`port`（`auto` / `0` / `1–65535`）、`publicUrl`（反向代理、Tailscale Serve 或隧道使用的发布基地址）与 `trustedHosts`；保存不会改变当前运行的 Host，需显式 `daemon restart` 生效。`publicUrl` 不会自动加入 `trustedHosts`，非 loopback 的明文 HTTP 会显示凭据警告。`Copy login link` 可在 `/web` 关闭时复制登录链接。

从另一台机器连接 Remote Host（地址不含 query、fragment 或凭据，登录令牌只通过交互式登录链接传递）：

~~~sh
dsh --profile pi-tui remote http://192.168.1.20:3081
dsh --profile pi-tui remote https://proxy.example/ui/ --session mysql
dsh --profile pi-tui remote logout http://192.168.1.20:3081
~~~

Remote TUI 支持交互式登录、`--relogin`、`--session` 与 `--preset`，凭据缓存在 `$DSH_HOME/pi-tui-remote/credentials.json`（目录 0700、文件 0600），并在后台按有效期续期；`remote logout <host-url>` 只删除本机缓存、不连接 Host。`-c/--continue` 在 Remote 模式不受支持，且 Remote Client 不提供本地 Host 管理、恢复、重载或 Companion 能力。

无 TTY 的只读/管理命令不会启动 Host、TUI 或 Session：

~~~sh
dsh --profile pi-tui remote status
dsh --profile pi-tui remote link
~~~

`remote status` 显示可达性、实际绑定地址/端口、`publicUrl`、`trustedHosts` 与明文 HTTP/端口策略提示（不含令牌）；`remote link` 只输出当前运行 Host 的已认证登录 URL（`/web` 关闭时也可用）。

### 官方 Web

Web 默认关闭。启动 Host 后，在 TUI 中使用 `/web` 或执行：

~~~sh
dsh --profile pi-tui web enable
dsh --profile pi-tui web url
~~~

还可使用 `web status`、`web open`、`web disable`。URL 含认证 Token，应作为敏感凭据处理。

### ACP

本地 Limited ACP v1 默认关闭。启动 Host 后：

~~~sh
dsh --profile pi-tui acp enable
dsh --profile pi-tui acp status
~~~

确认 `acp=enabled`，然后将 `dsh --profile pi-tui acp stdio` 填入外部 ACP 客户端的 stdio command 配置；这不是交互式 TUI 命令。

支持 Session 浏览、创建、恢复、历史读取、Prompt、流式响应、审批、问题、模型配置，以及会话级 System Prompt 和 MCP。每条连接最多 8 个 Session View；同一 Session 同时最多一个 ACP View，不限制 TUI View。第三方插件的启动 stdout 可能污染协议。支持范围及接入方法见 [Daemon 指南](docs/user/daemon.md#external-acp-client-over-stdio)。

Web 与 ACP 管理命令不会自动启动 Host。TUI 的 `/web` 和 `/acp` 设置页分别管理当前运行状态和下一次 Host 启动的 `Start automatically` 偏好；两者互不改变。

### Native Client

`@xmoon76/dsh-pi-tui/native-client` 是面向第三方应用及自动化程序的类型化、无界面 ESM API。支持 Linux、macOS 和 Windows x64，要求 Node.js `^24.22.3 || >=26.13.1` 及处于 [DSH 兼容窗口](docs/user/dsh-compatibility.md#semver-window-matching) 内的已安装 DSH 运行时。

通过 `attachNativeClient` 连接已运行的同用户本地 Host，或通过 `attachRemoteNativeClient` / `loginNativeRemote` / `logoutNativeRemote` 接入已认证的 Remote Host（显式交互式登录、凭据缓存、仅缓存 attach、本地 logout）。Native API 2 支持 Host 绝对文件路径与可选 `hostId`/`baseFile`、Workspace 环境读写与被动资源检查、`resumeQueue()`、带 `archived`/`expanded`/`seen`/`continuation` 与 `available`/`complete`/`progressState` 的 `searchSessions`、Schedule `workspaceId`/`cwd` 互斥创建目标，以及 `forkSession`、`listFiles`、`observeJobs`、`interactionMode: 'live-query'` 下的 `readPendingInteractions` / `answerQuestion` / `respondApproval` 和 Host Schedule / MCP manager 能力；订阅会话状态，并按需提供审批、问题及会话级 MCP / System Prompt。不会自动启动 Host、TUI、Web 或 ACP；关闭 Client 不会停止 Host。

完整 API、安装入口、身份验证与结果语义见 [Native Client 指南](docs/user/native-client.md)。

### 终端集成

在 [Herdr](https://github.com/herdrdev/herdr) Pane 中运行时，TUI 可以上报 Agent 工作状态；对有持久 Session ID 的场景可提供经 Profile 约束的恢复命令，实际能力取决于 Herdr 客户端。

Companion 面板支持 tmux、zellij、wezterm、tern、rex 和 herdr-app 宿主，可在分栏中承载终端、Job、Subagent、Side 与高级扩展面板；`/terminals`（`/term`）提供 Session 终端列表、创建与全屏附加。

支持 [OSC 7577 Program Resume Protocol v0.5](https://www.superlogical.com/rex/docs/build/program-resume) 的终端（如 Rex）会在注入 `OSC7577_TOKEN` 时收到已提交主 Session 的精确冷启动恢复命令。OSC 7577 接受的启动形态为常规无 overlay 的本地交互 Daemon 启动（v1 目标），以及经 `dsh-pi-ctl` 默认 fast 启动且仅携带单个已验证受管 overlay 的启动；该受管 overlay 位于 `$XDG_CONFIG_HOME/dsh-pi-ctl/startup-overlays/v1/`（默认 `~/.config/dsh-pi-ctl/startup-overlays/v1/`）。冻结的冷启动恢复命令复用官方 Node/CLI，携带受管 overlay 时在 `--profile` 与 `--session` 之间包含 `--patch <managed-file>`。任意用户 `--patch`（包括内部受管 overlay 与用户 overlay 叠加）、`--preset`、Remote/TSP、SSH/多路复用器、`NODE_OPTIONS` 等原有拒绝合同保持不变。兼容的 Client 重载保留记录，正常人工退出时撤销；信号、终端丢失、崩溃与 HMR 不撤销记录。受管 overlay 缓存目录是已保存终端恢复目标的持久依赖，不会自动清理；仅当没有活跃 Supervisor 且不再需要任何引用它的终端恢复记录时，才可手动清理。在 DSH/PiTUI 升级或手动清理后，已保存的旧冻结目标可能失效，请使用当前 `dsh-pi-ctl`（必要时加 `--no-fast`）手动重新打开 Session。Rex 0.1.0-preview.25 已验证记录接收；已在 macOS 与 Linux x64 实测验证本地 fast warm/cold 恢复命令精确重放。实机 Rex 自动重启恢复、跨 Server 重启持久化及信任规则自动执行仍为未验证。

## 平台说明

Daemon 是 Linux、macOS 和 Windows 上的唯一运行模式；不支持的平台或无交互 TTY 启动会明确失败，不会回退到 Direct。`DSH_PI_TUI_BACKEND=direct` 已退休并在启动前报错。Windows Daemon 适用于普通用户及本地固定 NTFS Profile；交互式 TUI 需要真实终端。详细平台范围见 [Daemon 指南](docs/user/daemon.md)。

## 设置、扩展与开发

`/settings` 是统一的自适应全屏设置入口，支持分组编辑、Web Search / Fetch 与 MCP Servers 工作台、Computer Use 应用管理、Remote access、Daemon setup、Subagent settings、Default Team mode、Auxiliary models 与 Companion pane 配置；`/plugins`、`/footer`、`/keybindings` 是快捷入口，`/keybindings conflicts` 直接打开 Keyboard shortcuts 的 Conflicts 视图。Host 配置以官方回读确认，当前 Client 的 `./tui` 激活状态与 Host 包是否启用是不同事实。

扩展按 **Stable / Advanced / Unstable** 三层发布，详见 [扩展作者指南](docs/extensions/authoring.md)、[Stable API](docs/extensions/stable.md) 和 [兼容性分层](docs/extensions/tiers.md)。Advanced 层提供 `advanced.companion.panel` 能力，插件可通过 `ui.companion.registerPanel` / `openPanel` 注册并打开 Companion 面板，见 [Advanced 指南](docs/extensions/advanced.md)。支持 Client-local `./tui` 加载与按包持久设置；尚未交付 Forge 或 Plugin Marketplace。

从源码开发：

~~~sh
mise install --locked
mise run setup
mise run build
mise run typecheck
~~~

请先阅读 [AGENTS.md](AGENTS.md)、[开发指南](docs/guides/development.md) 与[文档索引](docs/README.md)；完整发布与验证步骤见 [Release checklist](docs/guides/releasing.md)。

## 更新日志与许可证

- [中文 CHANGELOG](CHANGELOG.md) / [English CHANGELOG](CHANGELOG.en.md)
- [MIT License](LICENSE)
