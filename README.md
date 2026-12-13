# dsh-pi-tui

[English](README.en.md) | 简体中文

[![npm](https://img.shields.io/npm/v/@xmoon76/dsh-pi-tui.svg)](https://www.npmjs.com/package/@xmoon76/dsh-pi-tui)
[![license](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**面向 DeepSeek Harness 的终端交互界面；一个 Host，让终端、Web 和 ACP 客户端访问同一个 Agent Session。**

Linux/macOS/原生 Windows 11 x64 上默认以 **Daemon** 模式运行，仍可显式选择 **Direct**；其它平台默认 Direct。独立的本地 Host 持有 Session 和执行中的工作，终端 Client 可以断开、重新连接；其他 TUI、官方 Web 与本地 ACP 客户端也可以访问同一 Host 的会话。

Agent Loop、模型、工具、持久化、权限和并发写入权威都属于 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)；`dsh-pi-tui` 是第三方前端，而不是另一套 Agent Runtime。

![dsh-pi-tui](docs/dsh-pi-tui.png)

![Direct TUI and a daemon Host shared by TUI, Web and ACP clients](docs/dsh-pi-tui-shared-session.svg)

> **核心能力：多入口共享会话，不是共享终端画面。** 多个 TUI 客户端可以查看同一 Session，Web 和 ACP 使用该 Host 的官方 Session/Agent 能力；提交、审批、取消和 Session 写入仍受 Host 的权限与并发控制。ACP 同一 Session 同时最多一个 ACP View（不限制 TUI View），且 ACP v1 只提供受限协议子集。Daemon 属于**同机、本地用户**能力，不直接暴露公共 TCP 远程服务。

## 安装到 DSH Profile

### Stable / latest

**0.6.0 是本 README 对应的稳定发布版本（npm `@latest`）**。推荐搭配 **DSH 0.2.2-rc.5**；先安装 DeepSeek Harness，再将 TUI 添加到 `pi-tui` Profile：

~~~sh
npm install -g --allow-scripts=@deepseek-ai/dsh-subprocess-local,koffi,node-pty @deepseek-ai/dsh@0.2.2-rc.5
dsh plugin --profile pi-tui -- add @xmoon76/dsh-pi-tui@latest
dsh --profile pi-tui
~~~

### 精确版本配对（0.6.0）

**0.6.0 要求 Node.js ≥24.9.0、DSH `>=0.2.2-rc.3 <0.2.3-0`，推荐使用 DSH 0.2.2-rc.5**（本版本的精确验证目标）。需要可复现安装时，固定两个包的版本：

~~~sh
npm install -g --allow-scripts=@deepseek-ai/dsh-subprocess-local,koffi,node-pty @deepseek-ai/dsh@0.2.2-rc.5
dsh plugin --profile pi-tui -- add @xmoon76/dsh-pi-tui@0.6.0
dsh --profile pi-tui
~~~

| TUI | DSH | 状态 |
|---|---|---|
| `0.6.0` | `>=0.2.2-rc.3 <0.2.3-0`；推荐 `0.2.2-rc.5` | **本发布版本** |
| `0.5.6` | `0.2.2-rc.1` | 历史兼容版本 |
| `0.5.5` | `0.2.1-rc.5` | 历史兼容版本 |

**干净安装**：只需执行上面的 DSH 插件安装命令，不需要手动安装 `@deepseek-ai/dsh-client-store`、`zustand` 或 `immer`。Daemon Client 自身启动失败时会提供 `$DSH_HOME/logs/pi-tui-client/startup-*.log` 诊断文件位置；`daemon logs` 仅查看 Host 日志。

**升级注意**：跨 DSH Runtime 升级必须先完成正在运行的 Turn/Job、停止旧 Host 并备份 Profile、Session 与所需数据；不保证跨 DSH 数据 Schema 的原地回退。不要将 0.6.0 配到 DSH rc.2 或更早版本，也不要配到 0.2.3 或更新系列（包括预发行版本）。完整配对和恢复方法见[兼容性指南](docs/guides/dsh-compatibility.md)。

### Next / npm 线（验证）

`@next` 与 DSH `@alpha` 是独立移动的验证渠道，不承诺始终互相兼容；安装前确认实际版本及 peer/engine 范围：

~~~sh
npm install -g --allow-scripts=@deepseek-ai/dsh-subprocess-local,koffi,node-pty @deepseek-ai/dsh@alpha
dsh plugin --profile pi-tui -- add @xmoon76/dsh-pi-tui@next
dsh --profile pi-tui
~~~

## 功能

### 两种运行方式，同一套 DSH 会话语义

| | Direct | Daemon（Linux/macOS/Windows 11 x64 默认） |
|---|---|---|
| 启动 | `DSH_PI_TUI_BACKEND=direct dsh --profile pi-tui`（PowerShell：`$env:DSH_PI_TUI_BACKEND='direct'; dsh --profile pi-tui`） | `dsh --profile pi-tui`（无环境变量或已保存的 Direct 覆盖值时） |
| 进程 | TUI 与 Host 同进程 | Host 独立运行，TUI 是可断开的 Client |
| 多入口 | 当前进程内的交互界面 | 多个 TUI + 官方 Web + 可选本地 ACP 访问同一 Host/Session |
| 退出 | 结束 Direct 程序 | 默认仅断开 Client，Host 不因此自动停止 |
| 系统服务 | 无需额外管理 | 可选 Linux systemd 用户服务 / macOS LaunchAgent / Windows 登录任务 |

Daemon 的选择也可以在 `/settings → Host → Backend` 保存，**下一次冷启动**生效；`DSH_PI_TUI_BACKEND` 优先于 Profile 设置、不写回设置。POSIX 命令前缀仅作用于该次调用；PowerShell 赋值在当前 shell 中持续有效，返回 Profile 设置或默认值前请执行 `Remove-Item Env:DSH_PI_TUI_BACKEND` 或关闭该 shell。安装系统服务不是 Daemon 的前提，切换后端也不会热迁移 Host。所有实例仍由同一 Profile 和 DSH 官方 Session/Agent 权威管理。

### Agent、任务与会话

- **Agent 与工具**：流式 Markdown、Thinking / Tool / Context 展开、审批与 Question、模型与 Reasoning Effort、Plan、Goal 和 Todo。
- **Session 与 Workspace**：`/sessions` 按工作区浏览会话，实时状态、标题优先的列表和自动概览；`F2` 查看完整详情，`Space` 阅读已提交 Transcript，无需切换当前 Session。支持 `/new`、`/resume`、`/fork`、`/rewind`、`--session` 和 `--continue`。Daemon 可复用符合条件的空白 Session。
- **Team / Subagent / Job**：`/model` 可控制 Root Agent Team；`/tasks` 显示 Work/Team、嵌套 Subagent 和 Job。Subagent 默认展开，已完成的 Job 历史可以按需展开。
- **Preset**：裸 `/preset` 打开两页 Catalog + Details——搜索、Built-in/Custom 分组与状态标记，阅读与打开详情不会写入；只有底部的 `Use next` / `Use session` 和 `Set default` 显式动作才会应用预设或保存新会话默认值。`/preset status`、`/preset default [<id>]` 与 `/preset <id>` 保留。
- **输入与终端操作**：`@file` 补全、图片/普通文件附件、`Ctrl+V` 图片粘贴、`!` 和 `!!` Shell、外部编辑器和可编辑的 Footer。Windows Direct 与 Daemon 下 `!`/`!!` 均在 Host 使用官方 PowerShell；sandbox 使用 DSH ACL 后端（partial enforcement），Windows 没有原生命令/变量/git 补全（普通路径补全保留）。
- **阅读与搜索**：`/display` 切换 Full / Focus / Compact（未配置时默认 Compact，已有显式偏好不变）；Transcript View / Full 搜索、卡片折叠、`Ctrl+R` 历史输入搜索。Daemon 使用 Host 历史，支持跨 Client 搜索、增量结果及自动分页；上下方向键召回当前 Session 的输入，未使用的空白 Session 可临时借用同目录历史。
- **Settings / 插件**：统一自适应 Settings 布局、分组配置编辑、Web Search / Fetch 与 MCP 工作台、Computer Use 应用管理、Provider 登录和凭据、审批、Plugin Manager、动态 Extension Settings 及 Client-local `./tui` 扩展加载。
- **图像与交付**：受终端能力约束的图片、静态 SVG、图表、`/view-image`、`/deliverables`、`/export`；支持 Kitty、SIXEL 和受支持的 iTerm2 图像路径。
- **可选实验渲染器**：`DSH_PI_TUI_RENDERER=tsp` 使用 Tern TSP，提供部分原生 Transcript/Work Hub 体验；不是所有 PiTui Settings/Plugins 的替代品。

### 常用命令和快捷键

| 入口 | 用途 |
|---|---|
| `/sessions` · `/resume` · `/new` | 找回或开始会话 |
| `/model` · `/tasks` · `/plan` · `/goal` | 模型、任务和 Agent 工作模式 |
| `/preset` | 浏览、应用会话预设或保存新会话默认值 |
| `/settings` · `/plugins` · `/keybindings` | 配置与扩展 |
| `/display` · `/export` · `/deliverables` | 阅读与导出 |
| `Ctrl+F` · `Ctrl+Shift+F` | 已绘制文本 / 可用 Session 历史搜索 |
| `Ctrl+R` · `Ctrl+G` | 历史输入 / 外部编辑器 |
| `F2` · `Space`（`/sessions`） | 会话详情 / 完整已提交 Transcript |
| `Ctrl+O` · `Alt+T` | Tool / Context 与 Thinking 折叠 |
| `Ctrl+C` · `Ctrl+D` | Ctrl+C 优先清空可编辑草稿，空草稿时取消工作或确认退出（3 秒确认窗口）；Ctrl+D 保持编辑/退出语义 |
| `!` · `!!` | Host Shell：结果入 Session / 不入 Session |

这里列出的是默认键位和常见入口；自定义后以 `/keybindings` 显示的**实际生效键位**为准。输入 `/` 可搜索并选择命令与可用的 Skills；需要显式调用某个 Skill（包括与同名命令冲突时）使用 `/skill <name> [args]`，裸 `/skill` 只显示用法。`/transcript` 当前的官方 Markdown 导出路径属于 Direct；`/export` 是独立的 ZIP 归档，产物落在 Client 本地目录。`PI_IMAGE_PROTOCOL=none` 只禁止像素预览，不影响附件发送。

## Daemon 快速上手（Linux / macOS / 原生 Windows 11 x64）

不安装系统服务也可以启动独立 Host。一次性体验（交互式 Daemon Client 支持 Linux/macOS 及原生 Windows 11 x64 普通用户、本地固定 NTFS Profile）：

~~~sh
DSH_PI_TUI_BACKEND=daemon dsh --profile pi-tui
~~~

离开 Daemon TUI 的普通 `/exit`（或 `/quit`）只断开 Client，**不等于停止 Host**。当前 Session 正在工作时会出现明确的退出选择；如果你选择继续运行并断开，Host 工作仍由 Host 管理。管理命令只影响指定 Profile：

~~~sh
dsh --profile pi-tui daemon status
dsh --profile pi-tui daemon logs --lines 200
dsh --profile pi-tui daemon start
dsh --profile pi-tui daemon stop
dsh --profile pi-tui daemon restart
dsh --profile pi-tui daemon install   # Linux / macOS
dsh --profile pi-tui daemon enable    # Linux 登录自启
dsh --profile pi-tui daemon disable   # Linux 取消登录自启
dsh --profile pi-tui daemon install --autostart  # macOS 登录+恢复；Windows 仅登录
dsh --profile pi-tui daemon uninstall # Linux / macOS；Windows 登录任务
~~~

Windows 支持独立 Host、交互式 Daemon Client、管理命令、官方 Web 及本地 ACP（Named Pipe）。普通 `daemon install` 不可用；`daemon install --autostart` 注册当前普通用户登录时启动 Host 的任务，`daemon uninstall` 仅移除登录任务，不停止独立 Host。Windows 不支持 `/reload-client`，采用更新构建时请 `/exit` 后重新启动。

`daemon install` 仅创建或验证可选的 Profile 用户服务定义或登录任务，**不会**自动启动、启用或迁移 Host。Linux 先 install 再显式 enable；macOS 新安装可选择 `--autostart`（登录启动及异常退出恢复）；Windows 的 `--autostart` 仅在登录时启动。已有服务定义不会被自动重写。`daemon stop` / `restart` 可能中断所有连接 Client 的进行中 Turn/Job；manager 显示运行中不代表 Host 已 Ready。详见 [Daemon 用户指南](docs/guides/daemon.md#optional-os-supervision)。

同一 **DSH Runtime + Profile** 下，先通过官方插件命令更新 TUI；旧 Host 可以继续提供服务。需要让 Host 采用新包的代码时，再显式 `daemon restart`（会中断在途工作）；无需为同 Profile 的旧安装构建例行先卸载服务定义。**更换 DSH Runtime** 则不是热升级，必须走停止、备份和冷启动流程。详见 [Daemon 用户指南](docs/guides/daemon.md)。

## Web、ACP 和其他客户端：共同访问 Host Session

**官方 Web** 与本地 ACP 不是另一台 Host，也不是另一份 Session 记录。它们与 Daemon TUI 同样使用当前 Profile 的 Host Authority。Web 默认关闭，可在已运行 Host 上显式开启：

~~~sh
dsh --profile pi-tui web enable
dsh --profile pi-tui web url
dsh --profile pi-tui web status
~~~

还可使用 `web disable` / `web open`。这些命令**不会启动 Host**，也不会自动创建 Session；`web url` 输出的地址含认证 Token，必须作为敏感凭据处理。官方 Web 页面选择/打开 Session，并与 TUI 访问同一 Host 数据。

已连接的 Daemon TUI 里，`/web` 直接打开 **`Settings → Host → Web UI`** 页面：同一页面分别展示**当前 Host** 的实时状态与操作（Open in browser / Copy access link / Enable / Disable，关闭前需二次确认），以及**只对下次 Host 启动生效**的 `Start automatically` 偏好。两者不会互相改变；链接只在显式 Open/Copy 时读取，从不显示在界面上。

已连接的 Daemon TUI 里，`/acp` 直接打开 **`Settings → Host → ACP access`** 页面：同一页面展示**当前 Host** 的本地 ACP Listener 实时状态（监听中 / 未监听 / 切换中 / 不可用，Direct 下明确为 `Unavailable · Split Host only`）、`Enable ACP` 与需二次确认的 `Disable ACP…`、只在显式复制时才读取的 `Copy client command`（即当前已证 Profile 的 `dsh --profile … acp stdio`），以及**只对下次 Host 启动生效**的 `Start automatically` 偏好和 `Client Setup` 接入说明。运行状态与下次启动偏好是两个独立权威：开关当前 Host 不会改动偏好，保存偏好也不会启停当前 Listener；退出页面或断开 TUI 不会撤销已生效的 Host 变更。

**ACP v1** 是默认关闭的、同机同用户本地接口。外部 ACP 客户端通过当前安装 Profile 的官方命令 `dsh --profile pi-tui acp stdio` 接入：它把该客户端的 stdio 原样转发给现有 Host 的本地 ACP Listener，**不会**另建 Host、Agent、Session 或 Writer，也**不会**自动启动 Host 或启用 Listener。它是填给 ACP 客户端的 stdio command，不是让用户在交互终端里期待 TUI 画面的命令。

Listener 的运行状态也可以用不打开 TUI 的 headless 命令读取和切换（同样**不会启动 Host**）：

~~~sh
dsh --profile pi-tui acp status
dsh --profile pi-tui acp enable
dsh --profile pi-tui acp disable
~~~

`acp status` 只读，输出一行 `acp=enabled|disabled|changing|unavailable`；`acp enable` / `acp disable` 只发送一次写入并打印 Host 真实达到的状态——`changing` 或响应丢失不会被猜成成功。它们只管理**当前 Profile 已运行 Host** 的运行时 Listener，不改变下次冷启动的 `autoStart`，也不会停止 Host、Agent、Session 或 TUI；`disable` 会断开已有 ACP 连接并停止接受新连接。

准备步骤：先启动并确认 Host，再从已连接的 Daemon TUI 用 `/acp`（或 headless 的 `acp enable`）把 Listener 切到 **Enabled**（`/settings → Host → ACP access` 里的 `Start automatically` 只控制下次 Host 冷启动），用 `daemon status` 或 `acp status` 确认 `acp=enabled`，然后才在外部 ACP 客户端的 stdio command 配置里填写该命令：

~~~sh
dsh --profile pi-tui daemon start
dsh --profile pi-tui daemon status        # 确认 host=ready、acp=enabled
# 在外部 ACP 客户端的 stdio command 配置中：
dsh --profile pi-tui acp stdio
~~~

受信默认 Profile 的 stdout 只承载 ACP 协议字节；第三方插件若在早期启动阶段直接写 stdout，仍可能污染它。本地 ACP 支持 Session 列表、创建、恢复、历史加载、Prompt、取消及关闭，提供流式回答、Thinking、工具进度、计划、交互式问题和审批。兼容客户端还可修改 Session 模型、Reasoning Effort、Plan Mode、Agent Team，使用可用命令及 Skills、手动压缩、图片和嵌入式资源，以及 Session 级系统提示追加。支持客户端声明的 stdio 与 Streamable HTTP MCP Server（每 Session 合计最多 4 个）。一条 ACP 连接最多持有 8 个不同 Session 的 View；每个 Session 同时只允许一条 ACP 连接持有 View，TUI 不受此限制。ACP 本身仍是同用户本地接口（Linux/macOS 为 Unix socket，Windows 为 Named Pipe），不提供 Host 级 MCP 管理、Legacy SSE、Session 删除或 Fork 等未支持能力，仍属于 **Limited ACP v1**。接入及限制详见 [Daemon 指南](docs/guides/daemon.md#external-acp-client-over-stdio)。

在 [Herdr](https://github.com/herdrdev/herdr) Pane 中运行时，TUI 可以上报 Agent 工作状态；对有持久 Session ID 的场景可提供经 Profile 约束的恢复命令，实际能力取决于 Herdr 客户端。

支持 [OSC 7577 Program Resume Protocol v0.5](https://www.superlogical.com/rex/docs/build/program-resume) 的终端（如 Rex）会在注入 `OSC7577_TOKEN` 时收到已提交主 Session 的精确恢复命令。Direct 与 Daemon 均支持；兼容的 Client 重载保留记录，正常人工退出时撤销。信号、终端丢失、崩溃与 HMR 不撤销记录。Rex 0.1.0-preview.25 已验证记录接收及 Direct 命令手动重放；自动重启恢复、跨 Server 重启持久化及信任规则自动执行尚未验证。

## 设置、扩展与开发

`/settings` 是统一的自适应全屏设置入口，支持分组编辑、Web Search / Fetch 与 MCP Servers 工作台及 Computer Use 应用管理；`/plugins`、`/footer`、`/keybindings` 是快捷入口，`/keybindings conflicts` 直接打开 Keyboard shortcuts 的 Conflicts 视图。Host 配置以官方回读确认，当前 Client 的 `./tui` 激活状态与 Host 包是否启用是不同事实。

扩展按 **Stable / Advanced / Unstable** 三层发布，详见 [扩展作者指南](docs/extensions/authoring.md)、[Stable API](docs/extensions/stable.md) 和 [兼容性分层](docs/extensions/tiers.md)。0.5.8 增加了 Client-local `./tui` 加载与按包持久设置，但**不代表 Forge 或 Plugin Marketplace 已交付**。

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
