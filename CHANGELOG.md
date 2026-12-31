# 更新日志

本项目所有值得记录的变更都会记录在本文件中。

格式基于 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/),
本项目遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [Unreleased]

## [0.8.1] - 2026-12-31

### 兼容性与升级

0.8.1 要求 Node.js `^24.22.3 || >=26.13.1`、DSH `>=0.4.0-rc.1 <0.4.1-0`，推荐固定使用 DSH **0.4.0-rc.2**（本版本的精确验证目标）。同一 DSH Runtime 且协议兼容时，更新插件后旧 Host 可继续服务；需要采用新 Host 代码时请显式执行 `daemon restart`。跨 DSH Runtime 仍须先停止旧 Host 再安装匹配的新 DSH 与 TUI，详见[兼容性指南](docs/user/dsh-compatibility.md)。

```sh
dsh --profile pi-tui daemon stop
```

```sh
npm install -g --allow-scripts=@deepseek-ai/dsh-subprocess-local,koffi,node-pty @deepseek-ai/dsh@0.4.0-rc.2
dsh plugin --profile pi-tui -- add @xmoon76/dsh-pi-tui@0.8.1
dsh --profile pi-tui
```

也可使用配套 CLI [dsh-pi-ctl](https://github.com/XMoon/dsh-pi-ctl) 安装、升级或启动：

```sh
npm install -g @xmoon76/dsh-pi-ctl@0.2.1
dsh-pi-ctl install 0.8.1
dsh-pi-ctl tui
```

已有 PiTUI 时可改用：

```sh
dsh-pi-ctl upgrade 0.8.1 --check
dsh-pi-ctl upgrade 0.8.1
```

CTL 不会自动升级 DSH，也不会自动启停或重启 Host。0.8.1 推荐通过配套 `dsh-pi-ctl@0.2.1` 启动以启用受管快速启动；直接运行 `dsh --profile pi-tui` 仍使用完整官方启动，不启用快速启动。0.2.1 保持 Native API 1/2 兼容；其默认快速启动需 PiTUI 提供受管 overlay 能力（0.8.1 起），旧版 PiTUI 自动回退完整启动。历史兼容配对：`@deepseek-ai/dsh@0.3.0-rc.5` + `@xmoon76/dsh-pi-tui@0.7.1`；`@deepseek-ai/dsh@0.2.2-rc.5` + `@xmoon76/dsh-pi-tui@0.6.0`。

### 新增

- **受管快速启动（主推启动方式，需配合 `dsh-pi-ctl` 启动）**：`dsh-pi-ctl@0.2.1` 在 macOS、Linux 与 Windows 的本地交互终端中默认启用受管快速启动，直接运行 `dsh --profile pi-tui` 仍走完整官方启动。PiTUI 0.8.1 通过只读 `./supervisor-overlay` 投影生成不可变受管 overlay，Supervisor 仅保留启动行与显式 CLI 前缀 `--patch` 触及行，Host/Client 仍完整加载全部插件；不适用时静默回退完整启动，`dsh-pi-ctl --no-fast tui ...` 强制完整启动。实测（Node 24.22.3 / DSH 0.4.0-rc.2）warm 启动快约 **40%–45%**、cold 启动快约 **16%–22%**。OSC 7577 冷启动恢复（POSIX）支持单个已验证受管 overlay 目标（Windows 支持快速启动但不使用 OSC 7577）。需配合 `dsh-pi-ctl` 0.2.1+；旧版 PiTUI 自动回退完整启动。
- **Timeline 与 Worktree**：启用官方可选插件 `@deepseek-ai/dsh-timeline` 后提供 Timeline Dock/覆盖层（Tasks、Reports、按需只读 Todo、`/timeline` 与活动树时 `Ctrl+T`、优先级/暂停恢复/讨论及历史回执）；Host 证明提供 `worktreeUi` 能力时，主会话提供 Worktree Dock/覆盖层、默认 `Alt+G` 与 `/worktree`（创建/命名、缺失检出恢复、归档清理及 Session Inspector 事实）。Timeline 插件默认未安装，两者均暂不提供 TSP 原生界面。
- **队列、`/copy [n]` 与终端回手**：Dock 队列预览最多 3 项并按可用高度收敛，Question/Approval 期间让位；交互式直系可续聊 Viewer 可通过 `Alt+I`、`Inspect` 或 `/queue` 打开只读 Queue Inspector（一次性/嵌套不可用，无 TSP/Native 队列界面）。`/copy [n]` 复制第 n 条最近助手回复（`1..50`，默认 1，Main/Side，非法参数提前报错）。附加终端改用 `Ctrl+]` 前缀：`Ctrl+] d` 或双击脱离，`Ctrl+] h` 确认后把手动控制交还 Agent 并保持观察。

### 改进

- **界面布局与设置**：Session Hub 采用居中自适应窗口（宽屏双栏、空间足够时堆叠列表与 Preview、窄屏列表优先），Terminals / Side / Team 统一单行呈现；工作状态内嵌编辑器上边框并回收一行，全屏 `↓ Latest` 改为主题胶囊；页眉为标题让位时先原子让出 `default`/`info` 徽章并保护 `warning`/`error`/`success`；Settings 双栏专家页（Plugins、MCP、Computer Use、Web Search/Fetch）按可用宽度弹性分配并修复 Web 详情命中区域。
- **流式与启动性能**：Assistant 纯文本 Markdown 流式更新原地复用组件，Companion/Side/Viewer 实时输入合并绘制并复用 transcript 投影；插件管理读取收窄为实际所需范围，减少启动与扩展刷新请求。
- **内置 pi-tui 升级至 v1.12.0**：同步上游行为（默认隐藏 HTML 注释、仅对可打开 URL 应用链接样式、程序回填输入将光标置尾并形成一次撤销、主屏 iTerm2 图像覆盖隐藏交由上游），并修复 Job Inspector 滚动后状态栏不刷新、Markdown 图片行复制、嵌套容器与 Kitty 重绘等问题；选区复制保留行首空格。

### 修复

- **恢复后立即提交丢稿**：修复新 Client 在 Host 替换恢复后立即提交时，因 Agent 尚未完成激活而恢复草稿但未派发的问题；现在等待官方会话解析完成并在提交前复核 Session/Agent、Peer 与远程 lease，同时避免对 Side/Subagent 盲目冷恢复。
- **界面提示与引导**：全屏 Focus 下普通可折叠卡片改为提示点击而非无效的 `(ctrl+o to expand)`，展开键不可用时不再显示泛化提示；无会话 Welcome 按六种 Host Workspace 状态给出真实引导并移除伪交互文案。TSP/Native 对应界面保持原状。
- **独占终端交接安全**：启动外部编辑器/子进程前关闭焦点上报；交接仍持有时阻止清理向子进程仍持有的 PTY 写入重置序列，并在交接中或已停止状态拒绝切换全屏。
- **依赖安全**：升级 `ws` 至 8.23.4，修复已披露的高危 DoS 安全公告。

## [0.8.0] - 2026-12-28

### 兼容性与升级

0.8.0 要求 Node.js `^24.22.3 || >=26.13.1`、DSH `>=0.4.0-rc.1 <0.4.1-0`，推荐固定使用 DSH **0.4.0-rc.1**（本版本的精确验证目标）。

从 DSH 0.3.x 升级到 0.4.0-rc.1 跨越 DSH Runtime，不是热升级。升级前完成在途 Turn/Job，备份 Profile、Session 与所需数据，使用匹配旧 Host 的 CLI 显式停止旧 Host，再安装匹配的新 DSH 与 TUI；数据迁移与回退见[兼容性指南](docs/user/dsh-compatibility.md)。

```sh
dsh --profile pi-tui daemon stop
```

```sh
npm install -g --allow-scripts=@deepseek-ai/dsh-subprocess-local,koffi,node-pty @deepseek-ai/dsh@0.4.0-rc.1
dsh plugin --profile pi-tui -- add @xmoon76/dsh-pi-tui@0.8.0
dsh --profile pi-tui
```

也可使用配套 CLI [dsh-pi-ctl](https://github.com/XMoon/dsh-pi-ctl) 安装或升级：

```sh
npm install -g @xmoon76/dsh-pi-ctl@0.2.0
dsh-pi-ctl install 0.8.0
dsh-pi-ctl tui
```

已有 PiTUI 时可改用：

```sh
dsh-pi-ctl upgrade 0.8.0 --check
dsh-pi-ctl upgrade 0.8.0
```

CTL 不会自动升级 DSH，也不会自动启停或重启 Host。0.2.0 同时兼容 Native API 1/2；0.8.0 新增的 SDK 能力与 Remote Host 接入需要 PiTUI 0.8.0。

历史兼容配对：`@deepseek-ai/dsh@0.3.0-rc.5` + `@xmoon76/dsh-pi-tui@0.7.1`；`@deepseek-ai/dsh@0.2.2-rc.5` + `@xmoon76/dsh-pi-tui@0.6.0`。

### 破坏性变更与迁移

- **DSH `0.4.0-rc.1` 最低运行时门槛与上游下线功能收敛**：0.8.0 仅支持 DSH `>=0.4.0-rc.1 <0.4.1-0`，不再兼容 0.3.x Runtime；跨 Runtime 必须按上方流程停止旧 Host 后重装。同步 DSH `0.4.0-rc.1` 后，已由上游下线的 live Workflow/Ralph 入口与动态 CUA PTC 开关不再提供：内置 Preset 与 Web 路由不再挂载 live Workflow 能力，Plugin Manager 不再列出已下线的 Ralph 实验插件，`Settings → Tools → Computer Use` 的 PTC execution 状态改为只读事实，不再提供启用持久 PTC 的操作。历史 Workflow 记录仍可只读查看与搜索。
- **Native Client 升至 API 2**：`NATIVE_CLIENT_API_VERSION` 从 1 升到 2，文件 API 的公开输入与语义发生不兼容变化。`readFile` / `listFiles` 现在要求 Host 绝对路径并支持可选 `hostId`（省略表示本地 Host）；`readFile` 仅在提供显式绝对 `baseFile` 时接受相对路径，`listFiles` 不再接受 `'.'` 表示工作区根，应传入绝对 Host 目录。旧 API 1 的相对路径或点路径调用方必须适配并在初始化时校验版本。
- **Native Client 搜索与 Schedule 契约更新**：`searchSessions` 返回值新增 `available` / `complete`，并改为收集官方流式搜索结果直至 `done` 帧；`available: false` 表示官方未建立搜索索引（不是传输失败），`complete: false` 表示部分历史尚未索引，流在收到 `done` 前结束按 `unavailable` 处理而非成功空列表。Schedule 创建目标的 `target.create` 支持官方 `workspaceId`，且 `target.create.workspaceId` 与 `cwd` 互斥，不能同时提供。TUI 与 Native 路径都会保留显式的 Workspace 目标。
- **Job 观察口径对齐官方 `observeJobs`**：Native Client 的 `observeJobs`（以及基于它的 Job 列表）只观察该 Session 的 detached 或非 attached 后台 Job 及同类非 attached 未归属 Job；attached 前台 Job 在分离前不会出现在结果中。

### 新增

#### Session Workspace 与搜索

- **Workspace 环境编辑**：Session Workspace 的文件夹操作新增 `Edit folders` 编辑页，支持查看主目录与附加目录、通过 Host 目录选择器添加目录、调整主目录顺序与移除目录（至少保留一个），并通过官方 Workspace 环境接口保存。页面被动探测目录可用性，以 `[main]` / `[unavailable]` 标记主目录和不可用目录；写入被拒绝时保留草稿，结果不确定时不会自动重试。TSP 共享 Workspace 环境事实，交互式目录编辑暂未提供。
- **流式 Session 内容搜索与续页**：Session 内容搜索改用流式结果，呈现真实索引状态，在索引期间自动有限重试（最多 6 次），失败时保留已有结果并给出可重试错误；新增显式 `Load more matches` 续页，保留已加载结果，无新增结果时结束分页。匹配摘录先消毒再高亮，并按显示宽度智能截取命中窗口，不破坏控制序列。PiTUI 与 TSP 共享 loading、indexing、续页与失败状态语义；TSP 的交互式续页卡片暂未提供。

#### 队列、Team 与模型设置

- **停止队列恢复**：Queue Manager 在权威空闲且仍有 pending inbox 的可恢复队列上提供 `Resume [R]`（PiTUI）与原生 `Resume`（TSP）动作，通过官方 `resumeQueue` 唤醒已停止的 pending inbox；PiTUI 在可恢复时以 `Resume [R]` 取代 Browse 操作栏的 `Steer [S]`。恢复仅表示 Host 唤醒准入（提示 `Queue resume requested`），不代表 Turn 已完成，也不会自动触发；Dock 提示会引导用户前往 Queue。
- **Default Team mode**：`Settings → Agent → Default Team mode` 新增 `On` / `Off` 开关（Host 未提供 `agent-team` 设置时隐藏），保存结果以 Host 权威回读确认。在根会话 `/model` 中成功提交 Team mode 变更后，会自动把 `agent-team.defaultEnabled` 同步为同一值（与官方 Web 一致）；默认保存失败不会回滚已提交的 Session 变更，而是给出一次非阻塞提示。
- **Auxiliary models 设置页**：`Settings → Agent → Auxiliary models` 新增设置页（Host 未提供 `auxiliary-model` 命名空间时隐藏），支持配置共享默认辅助模型，以及各活动辅助任务槽位的模型覆盖与 reasoning effort；模型目录会反映官方辅助槽位信息并随官方变更事件刷新。

#### Native Client

- **Remote Native Client SDK**：`@xmoon76/dsh-pi-tui/native-client` 新增 `attachRemoteNativeClient`、`loginNativeRemote`、`logoutNativeRemote` 及类型化 Remote 身份/状态，支持通过规范 HTTP(S) base URL 与显式交互式登录（隐藏输入）接入已认证的 Remote Host。登录凭据仅经显式 login 持久化到缓存，attach 只读缓存且不回退 Local，logout 仅清理本机缓存；Remote Host 必须提供严格的 schema-2 身份，旧 schema-1 Host 返回 `REMOTE_NATIVE_UNSUPPORTED`。Local Native Client 行为不变。
- **Native API 2 增量能力**：Local 与 Remote Native Client 同步新增 `NativeSession.resumeQueue()`（停止队列的唤醒准入，队列可变性由 Host 判定）；Workspace 环境能力包括读取 `environmentId` / `additionalPaths`、`updateWorkspaceEnvironment` 替换完整资源列表，以及 `checkWorkspaceEnvironmentResources` 被动检查 Host 侧资源可用性（遵循 Host 平台路径规则）。`searchSessions` 新增 `archived`（默认 `'include'` 以保持 API 2 向后兼容）/ `expanded` / `seen` / `continuation` 选项，并透传官方 `progressState`（`'indexing' | 'settled' | 'failed'`）。

### 改进

- **Session Hub Work 单行展示**：Work 标签页的每个任务改为紧凑单行展示，保留选择指针、树前缀、选中标题滚动窗口、弱化元数据与右对齐语义状态；Subagent 行不再重复 `subagent ·`，Job 行不再重复标题中已有的类型。`Finished (N)` 标题按纯历史/混合状态正确定位，并在滚动到历史区时固定在顶部；窄宽度按层级退化元数据并保留状态与标题最小宽度。Work 预览同步重组 Subagent/Job 事实（去重状态头、弱化字段标签、外部叶子显示 `Access: no local session` 与短 ID，无日志时省略 `Latest` 标题），鼠标命中区域与绘制行一致。
- **TUI 进度提示去重**：适用于 TUI 的 Turn 会保留官方 `behavior:progress-updates` 提示段落但清空其文本，避免与 TUI 自身的进度设置重复；非 TUI、子 Agent 与 Side Turn 不受影响，TUI 进度设置仍是唯一权威。
- **Preset、Web 路由与文案对齐 DSH `0.4.0-rc.1`**：内置官方 Preset 与 Web 路由同步 DSH `0.4.0-rc.1`，包括官方 `progress-updates` 段落与更新后的 Web 路由集合；TSP Preset 指南文案同步官方 `0.4.0-rc.1` 文案，移除已下线的 workflow 措辞。

### 修复

- **CUA 固定选项审批**：修复 CUA 固定选项审批（fixed-choice approvals）在 PiTUI 与 TSP 中误渲染自由文本输入框或额外 `Other` 行的问题；现在只呈现官方提供的固定选项，保留原始问题、详情、标签与答案，不再暴露自定义答案路径。
- **归档筛选下的内容搜索**：修复 `/sessions` 在本地归档归属尚未确定时从 Only/Show 切换到 Hide，旧 Only/Show 内容搜索结果页可能短暂泄漏到 Hide 列表的问题；现在会先清除旧页并等待排除搜索完成。

## [0.7.1] - 2026-12-26

### 兼容性与升级

0.7.1 要求 Node.js `^24.22.3 || >=26.13.1`、DSH `>=0.3.0-rc.2 <0.3.1-0`，推荐固定使用 DSH **0.3.0-rc.5**（本版本在兼容窗口内新增验证 DSH 0.3.0-rc.4 与 rc.5）。

升级前完成在途 Turn/Job，备份 Profile、Session 与所需数据，使用匹配旧 Host 的 CLI 显式停止旧 Host，再安装匹配的新 DSH 与 TUI；跨 DSH Runtime 不是热升级。同一 DSH Runtime 且协议兼容的 Host 可在更新插件后继续服务，需要采用新 Host 代码时显式执行 `daemon restart`。数据迁移与回退见[兼容性指南](docs/user/dsh-compatibility.md)。

```sh
dsh --profile pi-tui daemon stop
```

```sh
npm install -g --allow-scripts=@deepseek-ai/dsh-subprocess-local,koffi,node-pty @deepseek-ai/dsh@0.3.0-rc.5
dsh plugin --profile pi-tui -- add @xmoon76/dsh-pi-tui@0.7.1
dsh --profile pi-tui
```

也可使用配套 CLI [dsh-pi-ctl](https://github.com/XMoon/dsh-pi-ctl) 安装或升级：

```sh
npm install -g @xmoon76/dsh-pi-ctl@0.1.3
dsh-pi-ctl install 0.7.1
dsh-pi-ctl tui
```

已有 PiTUI 时可改用：

```sh
dsh-pi-ctl upgrade 0.7.1 --check
dsh-pi-ctl upgrade 0.7.1
```

CTL 不会自动升级 DSH，也不会自动启停或重启 Host。0.1.3 中 `session fork`、`file list`、`interaction`、Schedule/MCP 等能力以及长等待行为需要 PiTUI 0.7.1。

历史兼容配对：`@deepseek-ai/dsh@0.2.2-rc.5` + `@xmoon76/dsh-pi-tui@0.6.0`；`@deepseek-ai/dsh@0.2.2-rc.1` + `@xmoon76/dsh-pi-tui@0.5.6`。

### 破坏性变更与迁移

- **`/model` 与 `/preset` 需要活动 Session**：无 Session 的空白状态不再打开会话级选择器或暂存写入，而是提示先选择 Workspace 或 Session（`/sessions`）；命令与 Skill 目录只从活动 Session 发现。
- **Daemon CLI 输出与错误契约收敛**：`daemon uninstall` 在 POSIX 上只输出 `profile=<名称>` 与 `unit=none`，不再填充未知的 Host/manager 字段；`daemon enable` / `disable` 在未安装单位时统一返回 `SERVICE_NOT_INSTALLED`（退出码 3）；`daemon port <value>` 保存成功后在 stderr 提示策略于下次冷启动生效；`daemon install --autostart` 在 Linux 同时执行安装与启用，启用失败不回滚已安装 unit 并提示重试 `daemon enable`；`daemon stop` / `restart` / `uninstall` 仅在确实停止 live Host 或受管服务时输出中断提示。

### 新增

#### Remote TUI 与远程访问

- **Remote access 设置与 Host 网络策略**：`/settings → Host → Remote access` 展示当前 Host 的绑定地址、端口、`publicUrl`、`trustedHosts`、可达性与明文 HTTP 警告，并可在「Next Host Start」编辑这些选项（`bindHost` 仅接受具体 IPv4/IPv6 地址，`port` 支持 `auto` / `0` / `1–65535`）；`publicUrl` 不会自动加入 `trustedHosts`，保存只影响下次冷启动，需显式 `daemon restart`。`Copy login link` 在 `/web` 关闭时也可用；`/web` 设置页显示实时地址信息，认证就绪的 `daemon status` 输出 `bind-host=<实际地址>` 与 `port=<实际端口>`。
- **Remote TUI 客户端**：`dsh --profile pi-tui remote <host-url> [--relogin] [--session ...] [--preset ...]` 连接另一台机器的 Host，支持交互式登录（不回显令牌）、后台到期前续期与本地凭据缓存 `$DSH_HOME/pi-tui-remote/credentials.json`（目录 0700、文件 0600）；`remote logout <host-url>` 只移除本机该目标的缓存。支持 IPv4/IPv6 与反向代理子路径（如 `/ui/`）；多窗口/多客户端可独立持有各自的远程会话、草稿与在线状态。Remote 模式不支持 `-c/--continue`，也不提供本地 Host 管理、恢复、重载或 Companion 能力；非法或不安全的缓存文件会 fail-closed。
- **无头 Remote 管理命令**：`dsh --profile pi-tui remote status` 与 `remote link` 无需 TTY，且不会启动 Host、TUI 或 Session；`status` 输出可达性、绑定地址/端口、`publicUrl`、`trustedHosts`、明文 HTTP 与端口策略提示（不含令牌），`link` 只输出当前运行 Host 的已认证登录 URL（`/web` 关闭时也可用）。

#### Session Hub、Side Chat 与 Companion 面板

- **Session Hub**：`/tasks`、`/side list`、`/terminals`（`/term`）共用 Work / Side / Terminals / Team 标签页；Work 保持 DSH 稳定顺序并将已结束的终端分支折叠到 `Finished`；Side 标签支持搜索、重命名、归档/撤销与复制 Session ID；Team 为只读面板。Task Quick 汇总 Work、活跃 Side 与按需探测的运行中终端，并提供进入 Session Hub 的入口。Footer `tasks` 徽标合并 Job/Subagent/Question 与当前主会话的活动计划（如 `1 scheduled`），仅有计划任务时点击徽标直接打开 `/schedule`；Session Browser 对活跃固定会话计划显示 `[scheduled]`。
- **Side 会话**：新增 `/side [prompt|list|quote]`、`/back`（别名 `/main`）与 `Alt+S` 全屏 Side Chat。Side 拥有独立的模型、草稿、队列、权限与审批上下文；继承的父会话历史默认折叠并由 `Alt+H` 切换；`/side quote` 可把已完成的回复引用回主草稿；Side 不可嵌套，Side 内 `/preset`、`/fork`、`/rewind` 与 `Ctrl+R` 不可用。Side 的 Footer/主题栏显示 `Main: Waiting/Running/idle` 状态与动态切换提示。
- **Companion 分栏与插件面板**：新增 Companion pane 机制，支持 tmux、zellij、wezterm、tern、rex、herdr-app 六种宿主适配器；`/settings → Input & Terminal → Companion pane…` 配置打开模式、宿主、最小列宽、分栏比例与四个内置面板（`terminal` / `job` / `subagent` / `side`）开关。Session Hub 中的相应行可右分栏打开，`Shift+F` 全屏；Side/Subagent 可在 Companion 窗口中独立运行，关闭时按所有权清理。Advanced 扩展新增 `advanced.companion.panel` 能力与 `ui.companion.registerPanel` / `openPanel`，插件面板由主 Client 作为执行与状态权威，在分栏中通过独立 Companion 渲染进程显示（见 [Advanced 指南](docs/extensions/advanced.md)）。
- **终端管理**：`/terminals`（`/term`）进入 Session Hub 的 Terminals 标签，支持创建终端（`n`）、`[agent]` / `[user control]` 状态标记、全屏附加/分离与状态栏（`Ctrl+]` detach）；终端行显示标题、shell、工作目录与尺寸，空状态与窄宽度提供可点击的回退操作。
- **Subagent 默认模型与查看器能力**：`Settings → Agent → Subagent settings` 增加默认模型设置与重置；在交互式可续聊 Subagent 查看器中可用 `/model` 切换子会话模型（不影响父会话），可用 `Ctrl+V` 粘贴图片到子会话草稿；查看器支持 `Ctrl+F` / `Ctrl+Shift+F` 子会话搜索、`Ctrl+T` Todo、`Alt+T` Thinking 与已发布的视觉操作；`$EDITOR` 仅对交互式直系子会话开放，one-shot 与只读嵌套查看器保持只读。Footer/状态栏在查看器中显示子会话自己的模型与活动状态。
- **Host Schedule**：无参数 `/schedule` 打开 Host Schedule 管理界面，支持浏览、创建、编辑、暂停/恢复、查看历史与从模板创建（模板会先关闭当前工作区再填充主输入框）；`/schedule <text>` 明确报错而不提交给模型。
- **自动恢复**：安装并启用官方可选插件 `@deepseek-ai/dsh-session-auto-resume` 后，新增 `/auto-resume` 界面查看并处理被中断的 Session；插件不可用时命令从补全中隐藏，出现可操作状态时只显示非侵入通知。

#### Native Client 与扩展 API

- **Native Client 新增能力**：`forkSession(sourceSessionId, { atSeq? })`（委托官方 `session.fork`，不激活或重命名新会话）、`listFiles(sessionId, { path })`（读取 Host 工作区目录，根路径使用 `'.'`）、Host Schedule 读写（`readScheduleDeliveryLimits` / `scheduleCatalog` / `listSchedules` / `readSchedule` / `readScheduleHistory` / `createSchedule` / `editSchedule` / `runSchedule`）、Host MCP manager（`listMcpServers` / `probeMcpServer` / `restartMcpServer`），以及 `interactionMode: 'live-query'` 下的 `readPendingInteractions` / `answerQuestion` / `respondApproval`。详见 [Native Client 指南](docs/user/native-client.md)。

### 改进

- **Plugin Manager**：新增 `U` 批量只读检查 Registry 更新（串行进度、可中止、按 inventory 版本裁剪并汇总结果），并在 Update 完成页为需要批准构建的插件提供显式重试；同步 DSH 0.3.0-rc.3 官方基础包（`@deepseek-ai/dsh-sdk-preset`、`@deepseek-ai/dsh-cua-mcp`、`@deepseek-ai/dsh-desktop-host`）与支持说明；终端工具调用（`terminal_open`、`terminal_close`、`terminal_list`、`user_terminal_list`、`user_terminal_read`）提供更清晰的标题、摘要与安全回退显示。
- **Daemon setup 与 systemd 状态**：`daemon status` 显示实际 `bind-host=` / `port=`，并把已加载但失败的单位报告为 `unit-state=failed`；安装/卸载会清理 Linux 已验证的 failed systemd 残留。`/settings → Host → Daemon setup` 先只读查询一次 `daemon status`，按平台与状态给出可用操作（Linux 安装/启用/禁用/卸载，macOS 安装/移除，Windows 登录任务安装/移除且不自动查询 Task Scheduler）；受管 Host 不在 TUI 内提供卸载，不隐式启停 Host。
- **Workspace 与搜索**：Session Workspace 面板新增 `Archive all sessions [A]`（需二次确认，输出活跃会话拒绝计数，不删除目录或注册）；`/sessions`、`/tasks`、`/schedule`、选择器、键位、模型目录与插件列表统一使用官方文本搜索索引（模糊匹配并保留分组顺序与组内排序）；归档会话从历史搜索与精确文本召回中隐藏，取消归档后恢复。
- **命令体验**：可选能力对应的 `/side` 与 `/auto-resume` 不可用时从 PiTui 命令补全中隐藏；命令错误不再依赖静态白名单，非空错误与普通 `info` 通知会正常显示。
- **TUI / TSP 面板与键位**：支持包含 `+` 的键位 ID（如 `shift++`、`ctrl++`、`alt++`）；修复 leader 前缀冲突后内置默认键恢复；修复覆盖层焦点回调重入、审批队列切换、Action Cards 指针分发、MCP 配置表单、模型授权生命周期、Companion pane 内联编辑、Schedule 预览清理等审计问题。TSP 原生界面修复 Work/History 搜索状态、输入历史 Shift 输入、图片工具行刷新、文件夹操作退出、输出截断标记、模型/预设面板在写入被取代时卡在 Selecting、Queue Manager 翻页/关闭与 `/web`、`/acp` 焦点门禁。
- **扩展与运行时健壮性**：扩展订阅监听异常隔离、单行 chrome 文本预算与挂载清理超时保护；权限/预设目录读取失败不再被当作权威空结果；队列回召在会话切换后丢失草稿时给出错误通知；Companion pane 宿主区分“已确认不存在”与“查询失败”，避免重复分栏。

### 修复

- **Shell 与终端进度**：修复 Shell 取消与基础设施失败的分类（当前官方 DSH gateway 仍会把取消后的 RPC 结算折叠为取消结果，因此该区分需等官方网关传递更精确的 post-abort 结果后才会在生产路径生效；issue #908 保持 open）；主 Agent 结束后，后台 Job、子 Agent 或压缩仍保持终端进度为 `working`，Remote 断开或进度流失败时原子 fail-closed 为 idle 并清除进度。
- **Remote / Host 生命周期**：修复 Host 自动替换恢复与客户端 reexec 在兼容窗口内（运行 DSH 版本与 devDependency pin 不同）误拒绝目标包的问题；本地 Native Client 对官方会话等待请求不再被约 300 秒的 HTTP 响应头超时截断，可完成更长的单次等待；修复 Remote 401/403 处理、Windows Web 打开器超时、`session/close` 空 ID 校验、ACP schema 诊断与 abort 取消分类等问题。
- **Session 与 Schedule**：修复 `/schedule` 打开失败后的清理与 Footer `tasks` 徽标中的计划计数/点击路由；修复 `Preparing` 工具行在 refold 后残留以及 Companion Subagent 持久事件丢失；修复 Queue Manager 与 TSP 模型/预设面板的卡住、翻页与关闭问题。
- **渲染、媒体与 Shell 安全**：修复 SIXEL 取消被计为编码失败或重试、SVG 栅格订阅异常导致后续监听中断、原型名工具标题显示错误、Focus 计时暂停窗口跨重载丢失、问题自定义答案丢失、多行读取 envelope 解析错误，以及危险命令检测对 `rm` 参数、引号、子 shell、续行的漏判与 `--force` 误报。
- **交互与审计修复**：修复 TUI 面板/设置/Action Cards、覆盖层焦点与审批切换、键位解析与 leader 冲突、TSP 原生界面状态/守卫、扩展错误隔离与挂载清理，以及终端渲染交互（长行 ANSI 换行复制、覆盖层文本选择与点击归属、设置列表滚轮/悬停、Container/Box 焦点清理、Kitty 图形覆盖与重绘）等问题。

## [0.7.0] - 2026-12-17

### 兼容性与升级

0.7.0 要求 Node.js `^24.22.3 || >=26.13.1`、DSH `>=0.3.0-rc.2 <0.3.1-0`，推荐固定使用 DSH **0.3.0-rc.3**。

升级前完成在途 Turn/Job，备份 Profile、Session 与所需数据，使用匹配旧 Host 的 CLI 显式停止旧 Host，再安装匹配的新 DSH 与 TUI；跨 DSH Runtime 不是热升级，数据迁移与回退见[兼容性指南](docs/user/dsh-compatibility.md)。

```sh
dsh --profile pi-tui daemon stop
```

```sh
npm install -g --allow-scripts=@deepseek-ai/dsh-subprocess-local,koffi,node-pty @deepseek-ai/dsh@0.3.0-rc.3
dsh plugin --profile pi-tui -- add @xmoon76/dsh-pi-tui@0.7.0
dsh --profile pi-tui
```

也可使用配套 CLI [dsh-pi-ctl](https://github.com/XMoon/dsh-pi-ctl) 安装或升级：

```sh
npm install -g @xmoon76/dsh-pi-ctl@0.1.1
dsh-pi-ctl install 0.7.0
dsh-pi-ctl tui
```

已有 PiTUI 时可改用：

```sh
dsh-pi-ctl upgrade 0.7.0 --check
dsh-pi-ctl upgrade 0.7.0
```

CTL 不会自动升级 DSH，也不会自动启停 Host。

历史兼容配对：`@deepseek-ai/dsh@0.2.2-rc.5` + `@xmoon76/dsh-pi-tui@0.6.0`；`@deepseek-ai/dsh@0.2.2-rc.1` + `@xmoon76/dsh-pi-tui@0.5.6`。

### 破坏性变更与迁移

- **移除 Direct 运行模式（仅保留 Daemon）**：`dsh-pi-tui` 现在仅以 Daemon（独立本地 Host + 终端 Client）模式运行。显式传入 `DSH_PI_TUI_BACKEND=direct` 将明确报错并退出（不再回退）；已有 Profile 中残留的 `tui-startup.backend: direct` 配置会被静默忽略并改以 Daemon 启动；启动不再弹出运行模式引导，`/settings → Host` 仅保留只读的 `Daemon setup` 管理入口，退出确认仅保留 Daemon 断开/停止当前工作语义。
- **公开根出口收敛**：包根 `@xmoon76/dsh-pi-tui` 移除了 Direct 进程内运行器专用出口（`apply`、`name`、`inject`、`composeAgent`、`recordedPreset`、`resolveInitialCatalog` 及相关类型），其余非 Direct 公开出口与 `@xmoon76/dsh-pi-tui/extensions`、`@xmoon76/dsh-pi-tui/native-client` 保持兼容。
- **旧 Direct 本地输入历史不再导入或展示**：Daemon 只使用 Host 已接受的输入历史；旧 Direct 本地输入历史 JSONL 原文件保留在磁盘上，不导入、不显示，也不删除。

### 新增

- **Action Cards**：在已完成的根会话回答下方展示官方建议，可通过 `/card` 查看详情、批准、忽略或启用；`Settings → Conversation → Action cards` 提供 Host 开关。
- **逐条队列 Steer**：队列管理器的 Browse 操作栏新增 `Steer [S]`，在 Session 运行时可将选中的排队消息（含附件）转为 Steer，不改变消息内容。
- **Host 更换后的客户端自动恢复**：Linux / macOS 上，`daemon stop` / `daemon restart` 后，安全空闲的 PiTui Client 会等待最多 60 秒连接同一 Profile 内的兼容新 Host，并恢复原 Session 或 sessionless 视图；不会启动、停止 Host 或重放工作，Windows 需手动恢复。
- **Daemon Host HTTP 端口策略**：新增 `dsh --profile pi-tui daemon port [auto|0|<port>]` 查看或设置下次冷启动的端口策略；默认 `auto` 优先尝试 `127.0.0.1:3081`。保存不会改变当前运行中的 Host，需 `daemon restart` 后生效；`daemon status` 会显示实际端口。
- **Chat 官方预设**：同步 DSH 0.3.0 官方预设，`/preset` 新增内置 `chat`。

### 改进

- **DSH 0.3.0 工具卡片与任务标签**：完善 `apply_patch` diff 与状态、`web_search` / `web_fetch` 元数据卡片及新增工具标题，Subagent 显示名称和说明，任务列表去掉冗余类型前缀。
- **模型与插件信息**：模型选择器显示语义色模型徽章；`/mcp` 详情展示 OAuth 状态与授权信息；Plugin Manager 的安装与更新结果展示日志与重启原因。

### 修复

- 修复长 Thinking 展开时流式输出导致输入和绘制卡顿的问题。
- 修复 Windows 终端退出时进程清理可能阻塞的问题。
- 修复 Plugin Manager 中 Manage Computer Use 操作无法跳转到 Settings 中 Tools · Computer Use 的问题。

## [0.6.0] - 2026-12-13

### 兼容性与升级

0.6.0 要求 Node.js ≥24.9.0、DSH `>=0.2.2-rc.3 <0.2.3-0`，推荐固定使用 DSH **0.2.2-rc.5**。

**注意：本版本不兼容 DSH 0.2.3 及更新版本（包括预发行版本），请勿单独将 DSH 升级到最新版。DSH 0.2.2-rc.2 及更早版本也不受支持。**

本版本内部 Host/Client 协议为 `dsh-pi-tui/local/3`，与旧 `local/2` Host 不兼容。升级前完成在途 Turn/Job，备份 Profile 与所需数据，并使用匹配旧 Host 的 CLI 显式停止旧 Host，再安装新版本。新 Client 不会自动停止或替换不兼容 Host；如已先更新，请按 Daemon 指南执行受控停止/重启。跨 DSH Runtime 不是热升级。

```sh
dsh --profile pi-tui daemon stop
```

```sh
npm install -g --allow-scripts=@deepseek-ai/dsh-subprocess-local,koffi,node-pty @deepseek-ai/dsh@0.2.2-rc.5
dsh plugin --profile pi-tui -- add @xmoon76/dsh-pi-tui@0.6.0
dsh --profile pi-tui
```

**使用配套 CLI 安装或升级**：已安装兼容 DSH 时，也可以使用 [dsh-pi-ctl](https://github.com/XMoon/dsh-pi-ctl) 检查兼容性并安装指定版本：

```sh
npm install -g @xmoon76/dsh-pi-ctl@0.1.0 --registry=https://registry.npmjs.org
dsh-pi-ctl --profile pi-tui install 0.6.0
dsh-pi-ctl --profile pi-tui tui
```

已有 PiTUI 的用户可改用：

```sh
dsh-pi-ctl --profile pi-tui upgrade 0.6.0 --check
dsh-pi-ctl --profile pi-tui upgrade 0.6.0
```

CTL 不会自动升级 DSH，也不会在安装或升级时自动启动、停止或重启 Host；仍须遵循上文的安全升级要求。

历史兼容配对：`@deepseek-ai/dsh@0.2.2-rc.1` + `@xmoon76/dsh-pi-tui@0.5.6`；`@deepseek-ai/dsh@0.2.1-rc.5` + `@xmoon76/dsh-pi-tui@0.5.5`。跨 DSH 数据版本不保证原地回退。

Direct 仍可通过 `DSH_PI_TUI_BACKEND=direct dsh --profile pi-tui`（PowerShell：`$env:DSH_PI_TUI_BACKEND='direct'; dsh --profile pi-tui`）或 `/settings → Host → Backend` 显式选择；环境变量优先于 Profile 设置，但不写回设置。POSIX 命令前缀仅作用于该次调用；PowerShell 赋值在当前 shell 中持续有效，返回 Profile 设置或默认值前请执行 `Remove-Item Env:DSH_PI_TUI_BACKEND` 或关闭该 shell。恢复时若 Session 仍由 Host 持有，请先按现有 Writer 与 Host 管理规则安全释放，不强制抢占。Direct 计划退休，下一版本可能移除，但这不是移除承诺。Web 和 ACP 不会因默认 Daemon 而自动启用。

### 新增

#### 配套 CLI：dsh-pi-ctl

- **命令行管理与 Agent 自动化**：独立安装的配套工具，支持 Linux、macOS 和 Windows x64；通过同一本地 Daemon Host 管理及观察 Session、投递消息和处理实时交互，无需另一套 Agent Runtime。配套版本：[dsh-pi-ctl 0.1.0](https://github.com/XMoon/dsh-pi-ctl/releases/tag/v0.1.0)（[项目与发布状态](https://github.com/XMoon/dsh-pi-ctl)）。

#### Daemon 成为默认运行模式

- **Daemon 默认启动与首次引导**：Linux、macOS 和 Windows 在没有显式 Backend 选择时默认启动独立 Host。符合条件的普通冷启动通过轻量提示让用户选择运行方式；选择 Later 不保存决定。既有显式 Direct 用户会获得一次迁移提醒，可确认保留 Direct 或切换至 Daemon。确认后的选择不会反复提示；既有显式 USER Daemon 配置正常启动时不自动弹出该引导。切换在保存验证后安全退出，下一次启动生效，不自动热切换或停止 Host。
- **统一 Daemon 管理入口**：`/settings → Host → Backend` 提供可选服务设置；Linux 可安装用户服务并显式启用登录自启，macOS 可选择登录自启与异常退出恢复，Windows 可注册当前普通用户的登录任务（不是 Windows Service，不提供异常退出自动恢复）。支持保留现状或稍后处理。显示实际管理结果及 Linger 提示，不自动开启 Linger，不自动迁移、停止或启动已有 Host。
#### Session Browser

- **Session Browser 归档与 Pin/Unpin**：支持归档、取消归档和固定、取消固定会话；归档会话只读，可通过归档筛选显示或隐藏。
- **Session Browser 选中重命名**：在 Session Browser 的 Actions 中选择 Rename，可直接编辑已绘制 Session 的标题并保存。当前 Session 复用既有写入路径；Direct 冷 Session 会提示先显式 Open，不会隐式打开；归档、迁移、格式未知或已失效的目标不会被写入。保存失败不会自动重试，结果未知时明确提示。
- **Session Browser 选中 Fork**：在 Session Browser 的 Actions 中选择 Fork，可从选中 Session 的最近完成前缀创建一个新的独立 Session，并在原列表反馈其完整 Session ID。当前 Session、草稿、工作队列和 Workspace 选择意图保持不变，新 Session 不会自动打开，仍需显式 Open。Direct 与 Daemon 模式均适用；已归档、迁移中或已失效的目标不会创建。
- **Session Browser Workspace 管理**：在 Session Browser 中选中已注册的 Workspace 文件夹并按 F3，可重命名、上移/下移或移除该 Workspace 注册。重命名只改标题；移动按 Host 真实顺序逐格进行（Current/Next 置顶显示不被视为 Host 顺序）；移除只删除注册，不删除目录、文件或 Session，也不会停止正在运行的任务。若移除的是下次新建 Session 的目标 Workspace，该选择会自动清除为未选择。
- **Session Browser 视图**：支持 Workspace、Tree、Flat 三种分组，Activity / Updated 排序，以及归档 Hide / Show / Only 筛选；视图选择属于当前 Client，不写入 Host 配置。

#### Native Client API

- **Windows 支持**：`@xmoon76/dsh-pi-tui/native-client` 新增 Windows x64 支持，可像 Linux/macOS 一样接入本机 Daemon Host，使用相同的官方会话能力。支持 Windows Host 身份验证及原生绝对工作目录。
- **命令与子代理交互**：支持带图片及文件附件的 Host 命令，以及原生子代理的文本、图片与取消请求（子代理暂不接受文件附件）。
- **Prompt 请求追踪**：可在提交前取得 Request ID，并通过 `resolvePrompt` 只读查询普通 Session 的请求结果；取得 ID 不代表 Host 已接受请求。
- **文件、附件与 Job**：无需打开 Session 即可读取文件及图片附件；支持 Job 增量输出跟随与停止请求。
- **Workspace 和设置**：支持按 Host 工作目录创建 Session、归档/取消归档，以及读取和修改对未来新 Session 生效的 Subagent 模型选择设置。
- **会话级扩展**：支持 System Prompt 追加及 stdio / Streamable HTTP MCP Server，和 ACP 共用 Host 侧资源管理，不修改 Profile 全局配置。
- **订阅与 API 调整**：改进实时状态、历史同步和连接失效处理。会话订阅、Prompt 查询入口、Workspace 返回结构及命令执行结果类型等已有 API 发生变化，使用者应参阅 [Native Client 指南](docs/user/native-client.md)。

Native Client 需要 Node.js 24.x（≥24.9.0）与精确的 DSH 0.2.2-rc.5，只连接已运行的同用户本地 Host，不自动启动 Host。

### 改进

- Daemon 自动新建会话使用 Host 的独占空白 Session 分配，避免两个普通 TUI 窗口意外复用同一空白会话。显式恢复或选择已有 Session 仍允许有意共享。
- 改善原生 Daemon 管理的身份核验、状态分类、停止及显式重启；保留已有 systemd、launchd 定义和用户自定义配置。无法证明目标身份或启动条件不满足时明确拒绝，不猜测 PID、不自动回退。
- 改善运行诊断与交互式终端隔离，普通运行日志按 Direct、Client、Host 分角色写入 `$DSH_HOME/logs/pi-tui-runtime/` 下的私有文件，避免诊断输出破坏活跃 TUI 或外部编辑器画面。

### 安全

- 修复 WebSocket 传输依赖中可能导致进程内存耗尽的拒绝服务漏洞（CVE-2026-140009）。

### 修复

- Fullscreen 拖选复制去除布局补白和软折行，保留真实换行与代码缩进；修复 Windows Unicode 复制乱码，以及 Windows/WSL、macOS、Wayland 文本粘贴路径中附加或误删末尾换行的问题。
- 修复 Daemon 模式无会话 Client 保存 Daemon→Direct 后无法正常退出或缺少整机 Host 停止确认的问题；恢复 Remote 中 `/preset` 查询/设置、`/copy`、`/yolo` 的可见结果反馈。
- 修复回退到仅含非人工消息的 Turn 时误借下一轮输入、创建错误 Fork 的问题；修复取消 Session 打开时未释放 Preset 观察的问题。
- 修复 Regular 模式计划审批时计划内容仍被折叠不可读、模型选择器关闭后可能无法通过 Footer 重新打开、保存位置对话框打开时可能误触 Footer，以及 Task Quick Down 快捷键说明与实际行为不一致的问题。
- 修复 Linux 进程退出竞态中的 Host 发现分类，以及 macOS Native Client 使用明确 DSH 安装入口时的身份读取问题。

## [0.5.9] - 2026-12-01

### 新增

#### Daemon 与跨平台支持

- **Windows 原生 Daemon 模式**：支持 Windows 11 x64 下的独立后台 Host、可断开的 TUI Client、官方 Web 前端和本地 ACP。关闭终端或退出 Client 后，Host 可以继续运行，多个客户端共享同一 Agent Session。适用于普通用户、本地固定 NTFS Profile 及真实交互式终端。
- **跨平台 Daemon 登录自启**：
  - Linux：新增 `daemon enable` / `daemon disable`，通过 systemd 用户服务管理登录自启，不影响当前正在运行的 Host。
  - macOS：`daemon install --autostart` 支持登录时启动 Host，并在异常退出后由 launchd 重新启动。
  - Windows：`daemon install --autostart` 支持通过 Task Scheduler 在当前用户登录时启动 Host，不提供异常退出恢复。
  - 自启动始终需要显式启用，不会自动修改已有服务配置。
- **Windows PowerShell 支持**：Direct 与 Daemon 模式下的 `!` / `!!` 使用 DSH 官方 PowerShell 执行能力，支持 Host 工作目录及会话相关的 Shell 操作。

#### ACP v1

- **标准 ACP stdio 接入**：外部 ACP 客户端可以通过 `dsh --profile pi-tui acp stdio` 连接已有 Daemon Host，无需自行发现本地 Socket 或 Named Pipe。
- **无 TUI 的 ACP 管理**：新增 `acp status|enable|disable`，直接查看和管理当前 Profile 的 ACP Listener，无需打开 TUI，也不会隐式启动 Host。
- **多 Session 支持**：同一 ACP 连接最多可管理 8 个 Session View，支持 Session 列表查询、恢复、历史加载、关闭及重新附加。关闭 ACP View 不会删除共享 Session。
- **更完整的实时交互**：支持流式回答、Thinking、工具执行进度、计划更新、审批及交互式问题，改善外部 ACP 客户端中的实时执行体验。
- **Session 模式与配置**：支持兼容客户端查看和修改当前 Session 的模型、Reasoning Effort、Plan Mode 和 Agent Team 设置，以及可用命令、Skills 和手动上下文压缩。
- **Session 级 MCP**：支持 ACP 客户端声明 stdio 和 Streamable HTTP MCP Server，每个 Session 最多 4 个，不修改 Profile 全局 MCP 配置。
- **附件与嵌入资源**：支持标准 ACP 嵌入式文本和文件资源输入，并向兼容客户端提供已提交消息及工具结果中的文件附件。
- **Session 级系统提示追加**：兼容客户端可通过标准 `systemPrompt` append 模式为当前 Session View 追加系统提示，不修改全局配置。

ACP 仍为默认关闭、仅同一操作系统用户可访问的本地 Limited ACP v1 接口，不提供公网监听或完整 ACP 协议能力。

#### 终端集成

- **OSC 7577 Program Resume Protocol**：支持向 Rex 等兼容终端提供当前 Session 的精确恢复命令。Direct 与 Daemon 均可使用，兼容的 Daemon Client 重载会保留恢复记录，正常手动退出时撤销记录。实际自动恢复取决于终端的协议支持与信任规则，目前已验证记录接收及 Direct 恢复命令的手动重放。

### 改进

#### Session Workspace 与历史搜索

- **更快的 Session 列表**：使用实时状态更新及按需数据加载，不再等待全部历史 Session 完成状态读取；改善大型 Session 列表的首屏响应、状态刷新及断线重连体验。
- **更准确的 Session 状态**：改善 Needs、Working、Unread 和 Recent 分组，支持子代理运行状态汇总、Late answer 提示，以及查看器关闭期间完成工作的未读提示。
- **全新的 Session 概览**：列表以 Session 标题为主体，减少重复目录信息；右侧自动展示模型、上下文、Activity、Goal、Usage 等可用信息。通过 `F2` 打开完整只读详情。
- **完整 Transcript 阅读器**：在 `/sessions` 中按 `Space` 即可阅读所选 Session 的完整已提交 Transcript，无需切换当前 Session。退出阅读器后保留原列表选择、搜索和展开状态。
- **改进 Session 搜索**：提高列表空间利用率，减少状态提示造成的界面跳动，改善搜索来源、匹配结果、空状态和不可用状态的展示。
- **Daemon 历史搜索重构**：`Ctrl+R` 使用 Host 端已接受的输入历史，跨 Client、Session 和工作目录搜索并恢复原始输入；支持增量索引、跨 Host 重启复用索引、冷重建时逐步展示结果及滚动到底部自动加载下一页。
- **更自然的输入历史召回**：Daemon 模式的上下方向键恢复当前 Session 的输入历史；尚未使用的空白 Session 可以临时借用同一工作目录的历史，首次接受输入后恢复独立的 Session 历史。
- **空白 Session 复用**：Daemon 模式下，新建 Session 或进入已知 Workspace 时优先复用符合条件的空白 Session，减少重复的空会话，并在首次发送消息前准备好当前 Workspace 的 Session。

#### Settings 与配置管理

- **统一 Settings 设计与交互**：改善宽屏、分屏及窄屏下的自适应布局，统一选择、打开、编辑、保存、返回、错误提示及鼠标操作。
- **分组配置编辑**：Parallel tool calls、Shell execution 和 Subagent settings 可在详情区域直接编辑，支持查看当前值、继承值、暂存修改、重置及明确保存。
- **Web UI 与 ACP 管理统一**：`/web` 和 `/acp` 分别直接打开 Settings 中对应的 Host 页面，集中管理当前运行状态、接入方式及下次启动时的自动启动偏好。
- **Web Search / Fetch 工作台**：采用自适应 List/Detail 布局，改善 Provider 浏览、配置、授权状态及切换体验。
- **MCP Servers 工作台**：重新设计 MCP Server 列表、详情、新增、编辑及删除流程，改善长内容阅读、窄屏操作及配置结果反馈。
- **Computer Use 设置重构**：集中展示可用性、系统权限、授权策略及应用访问状态，新增应用管理工作台，支持撤销已授权应用及重新允许授权请求。
- **更清晰的配置结果**：统一保存中、保存成功、未保存、无变更和结果未确认等状态，避免将失败或未知结果误显示为保存成功。

#### TUI 与日常操作

- **默认使用 Compact 展示**：未显式设置展示模式的 Profile 默认折叠执行过程细节，保留对话及工作摘要。已有 Full、Compact 或 Focus 偏好保持不变。
- **Preset 目录与详情重构**：`/preset` 提供可搜索的内置和自定义 Preset 目录、完整说明及 Mode Guide，明确区分当前、下次会话及默认 Preset，浏览不会隐式修改配置。
- **Job Workspace 优化**：Job 详情支持自适应多行命令预览、完整命令阅读及一键复制命令，补齐输出搜索、实时跟随和复制等鼠标操作。
- **自动主题改进**：根据实际终端背景选择明暗主题，更可靠地响应终端主题切换。

#### Daemon 运维

- **改善 Host 工具发现**：Linux/macOS Daemon Host 冷启动时补充常见用户工具目录，例如 mise、asdf、Cargo、Go、Volta、Bun 和 pnpm，使 Agent Shell 与后台 Job 更容易找到已安装的工具，同时保留原有 PATH 优先级。可通过 `DSH_PI_TUI_HOST_PATH_MODE=inherit` 禁用。
- **更可靠的 Host 管理**：改善启动、停止、重启、连接恢复及兼容性状态识别，减少不必要的管理操作，保留用户已有的 systemd 和 launchd 配置。
- **改善 Host 日志诊断**：`daemon logs` 在 Host 未启动成功或已退出时仍可读取可用的历史日志，按日志来源展示 Linux journal、macOS launchd 日志及 Host 日志，单个来源失败不再妨碍读取其他可用日志。

### 修复

- **Ctrl+C 优先清空输入**：存在可编辑的非空输入草稿时，第一次 Ctrl+C 优先清空草稿，而不是中止正在执行的 Agent；空输入时保留原有取消行为。退出二次确认窗口延长至 3 秒，Ctrl+D 行为不变。
- 修复 Daemon 模式下 Session 和 Workspace 状态更新滞后、重连后状态未及时恢复及模型配置显示不准确的问题。
- 修复首次准备 Session 时打开 `/model` 可能意外修改全局默认模型的问题，并改善模型选择期间的取消和恢复行为。
- 修复 Subagent Viewer 在历史顶部继续向上滚动时，已手动展开的 Activity 或 Thinking 被意外折叠的问题。
- 修复重复工具提醒、完整技能目录刷新及部分同轮内部消息意外拆分 Compact / Focus 工作分组的问题。
- 修复 PTC 上下文图片缺失，以及部分上下文内容未能正确随所属工作展示的问题。
- 修复 Focus 模式下执行会话内命令或手动压缩后出现重复状态卡片的问题。
- 修复独立压缩被错误归入上一轮对话、Activity 执行时长被后续命令或工作错误延长的问题。
- 修复 ACP 将 DSH 自身注入的上下文误判为其他用户消息，导致正常 Prompt 被错误拒绝的问题。
- 改善 ACP 流式输出、历史回放、取消、连接关闭及高输出压力下的稳定性。
- 修复 Windows 下打开 Web URL、Shell 执行结束确认及相关进程生命周期问题。
- 修复通过环境变量指定 Preset 时生成不完整的终端恢复命令的问题。

### 兼容性与升级

- Direct 仍为默认运行模式，Daemon 需要显式启用。
- Windows Daemon 不支持 `/reload-client`，更新后需要退出并重新打开 Client。
- Linux、macOS 和 Windows 的登录自启及异常恢复能力不同，具体使用方法见 [Daemon 指南](docs/user/daemon.md)。
- 更新 DSH Runtime 前，请先完成正在运行的任务、停止旧 Host 并备份 Profile 与 Session 数据。更新 TUI 后，可通过 `daemon restart` 显式让后台 Host 使用新版本；重启会中断当前 Host 上的工作。

**安装配对**：Node.js ≥24.9.0，DSH ≥0.2.2-rc.3，推荐 DSH 0.2.2-rc.5。

~~~sh
npm install -g --allow-scripts=@deepseek-ai/dsh-subprocess-local,koffi,node-pty @deepseek-ai/dsh@0.2.2-rc.5
dsh plugin --profile pi-tui -- add @xmoon76/dsh-pi-tui@0.5.9
dsh --profile pi-tui
~~~
旧 DSH 版本的兼容配对：

- `@deepseek-ai/dsh@0.2.2-rc.1` + `@xmoon76/dsh-pi-tui@0.5.6`
- `@deepseek-ai/dsh@0.2.1-rc.5` + `@xmoon76/dsh-pi-tui@0.5.5`

## [0.5.8] - 2026-11-22

### 新增

#### Daemon 模式（0.5.8 重大更新，Linux/macOS）

- **独立 Host、可断开的 TUI**：默认 Direct 模式不变；切换到 Daemon 后，Host 独立运行，退出当前终端不再结束 Agent 工作。
- **多客户端共享 Session**：同一 Profile 下，多个 TUI、官方 Web 和本地 ACP 客户端可以连接同一 Host，访问同一 Agent Session，不必为每个界面重复开启会话。
- **启用方式**：只想体验一次，可直接运行：

  ```sh
  DSH_PI_TUI_BACKEND=daemon dsh --profile pi-tui
  ```

  也可在 `/settings → General → Backend` 选择 `Daemon` 并保存，下次启动生效；环境变量只覆盖本次启动。
- **Host 生命周期管理**：通过 `dsh --profile pi-tui daemon status|start|stop|restart|logs` 查看和管理 Host；可选使用 `daemon install|uninstall` 安装/移除 Linux systemd 用户服务或 macOS LaunchAgent，普通 Daemon 运行不依赖系统服务。
- **Web 与 ACP 接入**：`dsh --profile pi-tui web status|enable|disable|url|open` 可在不打开 TUI 的情况下管理运行中的官方 Web；`/acp` 可按需开启/关闭本地 ACP v1 接口，供兼容客户端接入。
- **退出与更新**：Daemon 下 `/exit`、`/quit` 默认只断开当前 Client，任务进行中可选择保留工作或停止工作；停止整个 Host 使用 `daemon stop`。更新 TUI 后，使用 `daemon restart` 让运行中的 Host 切换到新版本。

#### 其他新增
- **Agent Team 模式**：`/model` 增加独立的 Agent Team 开关，并将模型、Reasoning Effort 和 Team 设置分区展示；关闭已有活动记录的 Team 时提供确认。
- **Work / Team 任务中心**：`/tasks` 增加 Work、Team 双页面。Work 展示当前任务与执行情况；Root Session 的 Team 页面可查看团队任务和成员。支持页面切换、搜索及任务类型筛选；Team 页面以查看为主。
- **更清晰的 Subagent 和 Job 展示**：已跟踪的 Subagent 树默认逐层展开，仍可手动折叠；运行中的 Job 优先显示，已结束的 Job 收入可展开的历史（完整任务中心按 `j`，TSP Work Hub 按 `Alt+J`），减少长历史对当前工作的干扰。
- **更多可视化设置**：增加 Subagent 模型与限制的分项编辑、Agent Loop 并行工具数和 Shell 执行限制；Web Search/Fetch、ACP 自动启动、Session 日志上传等设置使用 Host 实际配置并支持保存与重置。
- **MCP 与第三方插件**：Settings 可查看、探测、重启、配置 MCP Server；支持第三方插件的 Client-local `./tui` 扩展入口、每包独立设置及持久化配置，并区分 Host 已安装与当前 Client 已加载状态。
- **Workspace / Session 操作**：Session Browser 改为按 Workspace 分组，支持目录展开和浏览；新增 `--session [id-or-query]`、`-c/--continue` 启动入口，改进无会话时的 Workspace 选择、`@file` 补全和 Host 目录浏览。
- **输入队列与 Host 工具**：`/queue` 可查看、修改或删除待发送输入，Dock 增加快捷入口；Daemon 客户端补齐 Host Shell、命令产生的文件和正式附件上传，Skills 列表可随 Host Workspace 文件变化刷新。
- **转录阅读与图像**：新增更完整的 Full/Focus/Compact 阅读方式、`Ctrl+F` 当前视图搜索与 `Ctrl+Shift+F` 全文搜索；改善工具/工作流卡片展开、消息复制、SVG/图片预览和窄屏显示。可选 TSP 渲染器获得原生转录及任务卡片交互。
- **macOS Computer Use 设置**：在 Settings → Tools 中查看 Computer Use 能力、系统授权和应用许可，并可执行相关授权与管理操作。
- **ACP v1 会话内模型配置**：在已附着的 ACP Session View 中支持选择当前会话模型；当所选模型提供 Reasoning Effort 时，还支持 `thought_level`。`session/new` / `session/resume` 可返回配置选项，`session/set_config_option` 提交会话内选择并通过 `config_option_update` 通知当前 View；**不会修改 Profile 默认模型或 TUI 的“设为默认”设置**（#824）。
- **快捷键冲突编辑**：`/keybindings conflicts` 直达 Settings 中同一个 Keyboard shortcuts 编辑器的 Conflicts 视图，查看冲突双方、范围与来源，并通过原设置事务修复；`All`/`Conflicts` 切换不会写入按键配置（#820）。

### 改进

- **取消操作**：忙碌时的 `Ctrl+C` 优先取消当前工作，避免误退出。
- **Plan、Goal 与任务反馈**：Plan Review 可以直接跳转查看对应计划内容后再决策；Goal Dock 会随终端宽度展示目标；任务、Subagent 和工具执行状态更容易在转录中定位。
- **发送与交互体验**：输入草稿在 Host 接受后才清除；Compact 期间可以正常排队。完善全屏任务、历史、图片、设置和 Question 面板的鼠标点击、滚轮及返回操作。
- **Direct/Daemon 功能一致性**：改进 Remote 端的 Provider/账号信息、授权状态、Web 设置、Host 命令补全、Session 恢复以及不同工作目录下的操作体验。
- **Slash/Skill 发现入口**：输入 `/` 查看命令和 Skill 补全，`/keybindings` 查看快捷键；移除重复的 `/help` 页面，裸 `/skill` 改为用法提示，具名 `/skill <name> [args]` 和 `/<skill-name>` 仍可使用（#816）。
- **文本随可用宽度展示**：Todo Dock、Session Browser 错误提示和 Footer 配置预览不再提前按 40/48 字符截断，终端加宽后可显示完整的安全文本（#823）。

### 修复

- 修复已接收输入后 `Submitting…` / `Queued…` 提示可能一直停留，以及 Compact 期间队列输入丢失的问题。
- 修复 `/new` 附近提交命令的 Session 归属/结束时序，以及无会话状态下默认模型或 Reasoning Effort 保存后未带入新会话的问题。
- 修复 `Ctrl+R` 的 Current Session 历史随工作目录变化而不准确的问题；改进文件补全排序、被忽略文件匹配和 Remote Host 命令候选。
- 修复终端更新屏幕外内容时可能闪烁、清空滚动历史，以及 Kitty 图片遮挡弹窗的问题。
- 修复部分 Question 标题切换、任务/历史面板、鼠标滚轮、图片与设置页面的点击失效；Footer 临时提示不再挤动 Composer 布局。
- 修复 Daemon 在 macOS 上的部分连接/启动竞态、跨版本 Host 管理和 Herdr 会话恢复问题。
- **全新 DSH Profile 的 Client 缺包**：仅安装 TUI 时不再因缺少 `@deepseek-ai/dsh-client-store`、Zustand 或 Immer 而无法挂载 Daemon Client；Client Store 闭包已内嵌在构建产物中，无须用户手动预装（#821）。
- **macOS 原生身份读取**：复用当前 DSH 安装自带的 Koffi，而非要求 TUI 单独安装一份；不按固定 Koffi 版本号拒绝兼容运行时，身份验证失败仍安全拒绝（#819）。
- **Split Client 致命错误诊断**：缺少 Client 模块等启动错误现在会明确分类，并将受限、私有的诊断文件写到 `$DSH_HOME/logs/pi-tui-client/`；不再错误引导用户查看 Host 日志或重启健康 Host（#818）。
- **无 Web 的 Host 就绪状态**：官方 Web 未开启时，不再把 Web-only 服务误认为普通 Host 的必需就绪条件（#815）。

### 安装与升级

0.5.8 需要 **Node.js ≥24.9.0** 和 **DSH ≥0.2.2-rc.3**，推荐使用 **DSH 0.2.2-rc.5**：

~~~sh
npm install -g --allow-scripts=@deepseek-ai/dsh-subprocess-local,koffi,node-pty @deepseek-ai/dsh@0.2.2-rc.5
dsh plugin --profile pi-tui -- add @xmoon76/dsh-pi-tui@0.5.8
dsh --profile pi-tui
~~~

从 0.5.6 升级需要同时更换 DSH Runtime。先结束运行中的任务、停止旧 Host 并备份 Session/Profile 数据，再安装新版配对；仅更新 TUI 后，已运行的 Daemon Host 需要显式 `daemon restart` 才会使用新代码。

历史配对：`@deepseek-ai/dsh@0.2.2-rc.1` + `@xmoon76/dsh-pi-tui@0.5.6`；`@deepseek-ai/dsh@0.2.1-rc.5` + `@xmoon76/dsh-pi-tui@0.5.5`。

## [0.5.6] - 2026-11-08

### 安装与版本对应

本版要求 DSH `>=0.2.2-rc.1`，精确验证目标为 `0.2.2-rc.1`，Node.js `>=24.9.0`；不兼容 DSH `0.2.1-rc.*`。安装 DSH 需允许官方原生安装脚本：

```sh
npm install -g --allow-scripts=@deepseek-ai/dsh-subprocess-local,koffi,node-pty @deepseek-ai/dsh@0.2.2-rc.1
dsh plugin --profile pi-tui -- add @xmoon76/dsh-pi-tui@0.5.6
dsh --profile pi-tui
```

从 `0.5.5` 升级也必须切换 DSH。先结束 Agent 回合和后台工作、正常退出旧 TUI/Host，并备份 Profile/patch、Session 原始日志、Workspace 及所需 Host 资源和凭据引用；本版不支持热升级。0.2.2 写入的数据不保证能由 rc5 原地读取。回退时将备份恢复到独立目录，并启动原有 DSH/TUI 配对，不要在已升级目录降级。

### 升级与安全须知

- **DSH 0.2.2 默认不再要求先读后写。** 上游关闭了 `fs-observation-policy` 默认值；需要该约束时，请用官方 Profile override 重新启用，本扩展不会替你修改配置。
- **`web_fetch` 可访问 localhost 和私网地址。** 需要限制时使用 Host 网络隔离、代理/防火墙或官方 tool pre-execute policy，不要依赖 TUI URL 规则。
- **同一 Host 的附件存储不按 Session 隔离。** Gateway/Peer 方法级授权仍是权限边界；需要会话隔离时使用不同 Host 和 `DSH_HOME`。
- **旧 `schedule/change` 事件不会迁移为 Host Scheduled Task。** 新 `schedule_*` 工具管理 Host-wide 任务，旧调用和结果仅作为历史记录展示。
- 旧版配对仍有效：`@deepseek-ai/dsh@0.2.1-rc.5` 搭配 `@xmoon76/dsh-pi-tui@0.5.5`；`@deepseek-ai/dsh@0.2.0-rc.2` 搭配 `@xmoon76/dsh-pi-tui@0.5.2-rc.1`。

### 新增

- **Host Schedule 管理。** PiTui Direct 的 `/schedule` 管理 Host-wide 任务，不需要 Session；任务由 Host 执行。
- **PiTui Session Workspace。** `/sessions`、`/search`、`/resume` 按 Needs attention、Working、Recent 分组，可按 Workspace 浏览；`Space` 查看只读 Peek，`Enter` 才切换。Direct 下新 Session（包括 `/new`）由官方 Host Workspace 决定归属。主编辑器严格空白时，600ms 内两次无修饰 `←` 打开 All workspaces，第一次仍是普通左移。
- **插件版本更新。** Plugin Manager 可检查 Host 标记为可更新的第三方 Registry Profile bundle，选择具体版本并确认更新；结果以 Host 回读为准，当前运行的 TUI 不能从自身面板更新。
- **共享文件交付指导。** 支持的 Agent preset 获得官方文件链接、图片引用和 `present` 交付建议；不依赖 Web 是否启用。
- **粘贴图片路径自动附件化。** 支持的终端中，可识别的本地绝对图片路径粘贴后会成为图片附件；读取期间不能发送，失败时保留路径文字。

### 变更

- **（不兼容）DSH 扩展 API。** DSH 0.2.2 移除了 `composeAgent(ctx, ModelSelectionRef)`。扩展应改用 Agent-scoped compose callback，并通过 `agent.model` 读写模型选择；仅使用内置 TUI 的 Profile 无需改动。
- **（不兼容）图表/SVG 引用改用 `sv2`。** `sv1_…`、`visual-ref-v1:` 和 `[dsh-visual-sv1_…]` 不迁移也不再解析；旧内联图表可能退化为文本。
- **普通 Fork/Rewind 不再显示为父子 Session lineage。** DSH 0.2.2 将其作为独立 Session；Session lineage 仅表示 Subagent 关系。
- **`/transcript` 改为官方 Session Markdown。** Direct 下导出 Host 官方格式，用户消息为引用块，过程内容可折叠。`/export` ZIP 行为不变。
- **Markdown 裸 URL 的标点边界调整。** 裸 URL 在首个 CJK/全角标点处结束链接，包括平衡全角括号；可见正文、显式 Markdown 链接和复制文本不变。

### 修复

- **内联附件完成后显示成功提示。** PiTui 正文中的 `/image`、`/attach` 候选已成功写入草稿时显示提示；写入被拒绝则不再误报成功。
- **修复新建会话后立即退出的保存竞态。** `/new` 后紧接 `/exit` 不再因重复 flush 已关闭的句柄而产生退出错误。
- **退出时清除受支持终端的过期程序状态。** 仅已启用 Program Status 上报的终端会收到清除序列。

## [0.5.5] - 2026-11-03

### 安装与版本对应

本版以已发布的 DSH `0.2.1-rc.5` 作为精确验证目标，最低版本仍为 `0.2.1-rc.2`。安装
DSH 需要显式允许其原生安装脚本：

```sh
npm install -g --allow-scripts=@deepseek-ai/dsh-subprocess-local,koffi,node-pty @deepseek-ai/dsh@0.2.1-rc.5
dsh plugin --profile pi-tui -- add @xmoon76/dsh-pi-tui@0.5.5
dsh --profile pi-tui
```

从已发布的 `0.5.4` 升级：先让进行中的对话回合与后台任务正常结束，再正常退出旧的
TUI/DSH 进程，然后通过上面的官方命令安装 `0.5.5` 并重新启动。不要在旧版本仍活跃
运行时直接安装新包并期待零中断热替换；本版不承诺对运行中的旧 Host 做原地无损升级。
已发布的 `0.5.4`、`0.5.3` 仍可与 `0.2.1-rc.2`、`0.2.1-rc.3`、`0.2.1-rc.4` 配对
使用。旧版本 DSH 的配对关系不变：`@deepseek-ai/dsh@0.2.0-rc.2` 使用
`@xmoon76/dsh-pi-tui@0.5.1` 或 `@xmoon76/dsh-pi-tui@0.5.2-rc.1`；
`@deepseek-ai/dsh@0.2.0-rc.1`（含 `0.1.7-rc.2`）使用
`@xmoon76/dsh-pi-tui@0.5.0`，`@deepseek-ai/dsh@0.1.7-rc.1` 使用
`@xmoon76/dsh-pi-tui@0.4.8`。

### 新增

- **Direct 终端图片支持（SIXEL）。** 在真实上报 SIXEL 能力的 Direct 终端（如
  Windows Terminal）中，对话与草稿里的图片直接内嵌渲染，并提供图片工作区、
  全屏查看器与 SVG 缩略图/查看器；SIXEL 图片与自动滚动条可以共存。

- **tmux 与 Zellij 的原生 SIXEL 支持。** tmux pane 在服务器上报
  `sixel_support` 且显示客户端实测支持时自动渲染 SIXEL 图片；Zellij 从真实
  pane 证据协商图形通道，按 Kitty > SIXEL > 文本选择。

- **Subagent 卡片显示真实的代理身份。** 中继与已结算卡片显示来自官方投影的
  可读代理标题，并随投影保持最新；同一回合内的代理中继与其工作折叠显示。

### 变更

- **会话切换与恢复更果断、更真实。** `/new`、切换会话或 `/resume` 不再等待
  旧回合自然结束，而是立即停止被离开的会话；`/resume` 按真实结算结果报告
  成败，保留的队列在队列窗格中如实解释为等待下一条提示。

- **`PI_IMAGE_PROTOCOL` 成为全后端一致的显式协议选择。** 支持 `auto`、`kitty`、
  `sixel`、`iterm2`、`none`/`0`：显式值只会尝试所选协议，失败时显示文本而不会切换到
  其他协议；未知值在启动时报错。tmux/Zellij 的真实传输安全门槛和 DCS 所有权不变。

- **Zellij + Windows Terminal 自动模式避开 Kitty 启动期假阳性。** 启动期的
  Kitty `OK` 不再抢占图片协议；pane 的 DA1 与本地 Zellij 版本满足条件时自动
  使用 SIXEL，否则显示文本。真实 Kitty 及其他自动环境仍保持 Kitty 优先。

### 修复

- **修复部分终端上终端进度条被静默丢弃的问题。** 终端不具备有状态进度投影
  时，进度写入不再被错误地丢弃。

## [0.5.4] - 2026-10-29

### 安装与版本对应

本版以已发布的 DSH `0.2.1-rc.4` 作为精确验证目标，最低版本仍为 `0.2.1-rc.2`。安装
DSH 需要显式允许其原生安装脚本：

```sh
npm install -g --allow-scripts=@deepseek-ai/dsh-subprocess-local,koffi,node-pty @deepseek-ai/dsh@0.2.1-rc.4
dsh plugin --profile pi-tui -- add @xmoon76/dsh-pi-tui@0.5.4
dsh --profile pi-tui
```

已发布的 `0.5.3` 仍可与 `0.2.1-rc.2`、`0.2.1-rc.3`、`0.2.1-rc.4` 配对使用。旧版本
DSH 的配对关系不变：`@deepseek-ai/dsh@0.2.0-rc.2` 使用
`@xmoon76/dsh-pi-tui@0.5.1` 或 `@xmoon76/dsh-pi-tui@0.5.2-rc.1`；
`@deepseek-ai/dsh@0.2.0-rc.1`（含 `0.1.7-rc.2`）使用
`@xmoon76/dsh-pi-tui@0.5.0`，`@deepseek-ai/dsh@0.1.7-rc.1` 使用
`@xmoon76/dsh-pi-tui@0.4.8`。

### 变更

- **Settings 重构为唯一的全屏工作区。** `/settings` 与 `/status` 现在打开同一个
  工作区，默认落在 About 主页；宽/中屏是分类栏加内容栏，窄屏（<76 列）直接显示
  About。一级分类固定为 About / Models / Account / Agent / Appearance / Conversation /
  Input & Terminal / Tools / Plugins，只有扩展设置注册表存在条目时才追加
  Extensions；`Tab`/`Shift+Tab` 切换区域，`←`/`Esc` 逐层返回。所有页面共用同一
  标题、状态与底部操作栏，`/plugins`、`/footer`、`/statusline` 和裸 `/keybindings`
  都是工作区内深链。About 显示版本、后端、当前会话身份、整会话统计、TTFB/吞吐与
  Context 占用，支持 `c` 复制所选事实、`C` 复制整份报告、`r` 刷新。旧主设置编辑器、
  独立插件全屏页与旧 `/status` 页面均已移除，配置行不再有逐行复制按钮。

- **tmux 图片改为默认自动尝试准入。** 满足严格条件的 tmux 不再需要显式设置环境
  变量；`PI_TUI_TMUX_KITTY_IMAGES=0` 或 `PI_IMAGE_PROTOCOL=none/0` 仍可关闭。不会
  自动修改 tmux 配置。

### 新增

- **Models 与 Account 工作区。** Models 列出 Host provider 目录、API key 是否存在
  （不是连通性测试）、provider 详情、遮蔽输入、清除确认、Add Provider 向导与
  provider 原生登录；首页只列已配置 provider，未配置的进入可选目录，目录与凭据在
  首帧后一次读取，目录大时不阻塞按键。Account 显示登录状态、浏览器授权 URL、SSH
  隧道提示、独立钱包、取消当前尝试、刷新与二次确认退出登录。DeepSeek Account 登录
  使用官方 `host-webserver` 的 `127.0.0.1:0` 回环回调，TUI 不接触 token/grant，
  `--help` 不监听端口；`/login`、`/logout` 直接打开对应页面深链。

- **Settings 现在可直接编辑所有配置。** Appearance 的 Icon style 与 Status line
  mode；Conversation 的 Transcript detail、Thinking detail、Progress updates、
  Response style、Submit while busy、Git attribution；Input & Terminal 的 Home/End
  键、Fullscreen、滚轮行数、通知、Terminal progress、Footer 布局与 Keyboard
  shortcuts；Agent 的审批策略、默认权限、子代理模型白名单与选择、用户 shell 沙箱；
  Tools 的 Web Search / Fetch 与 Visual tools；Extensions 按插件分组的动态设置。
  写入都要显式确认，并按权威回读显示 `Verified`、`Not saved` 或 `Outcome unknown`；
  `Fullscreen` 偏好保存后在正常退出 Settings 时才切屏。

- **审批改为编辑器席位的阻塞式操作面板。** 完整 Reason/Arguments 在可滚动正文中
  阅读（不再只显示前六行），`y` 允许一次、`n` 拒绝、`Esc`/`Ctrl+C` 取消、`c`
  复制原始参数、`e` 展开。全屏可点击实际绘制的 Allow once / Reject / Cancel 并
  滚轮滚动，普通模式保持键盘；窄窗口显示真实精简内容或 `Resize to inspect more`，
  不会画出被裁掉的决定。

- **终端图片按真实能力准入。** 直连 Kitty、Ghostty、WezTerm、Warp、Tern 及显式
  `PI_IMAGE_PROTOCOL=kitty` 的终端共用同一套受管图片生命周期；Zellij 向当前窗格
  实时查询能力；tmux 在 `allow-passthrough=all`、真实身份与唯一显示客户端检查通过
  后自动尝试 Unicode placeholder，未知终端需返回匹配的 `e=T,U=1;OK`。无回复、普通
  `OK`、错误或超时保持纯文字，不退回旧转义路径。tmux Control Mode 客户端不计入显示
  客户端；`PI_IMAGE_PROTOCOL=none/0` 与 `PI_TUI_TMUX_KITTY_IMAGES=0` 仍可关闭，旧但
  支持 U1 的终端可设置 `PI_TUI_TMUX_KITTY_PLACEHOLDERS=1`。

- **Kitty 终端支持 JPEG/WebP，草稿与查看器都有预览。** Transcript 缩略图、草稿
  预览卡和全屏查看器统一使用一份受限 PNG 派生（WebP 取首帧、按 EXIF 摆正、最长边
  768 像素）；信息行保留原始名称、尺寸、格式与字节数。草稿最后一张图片显示为有界
  卡片，全屏 `x` 只删除当前占位符、`Ctrl+-` 可撤销；全屏信息行 `[-]`/`[+]` 只折叠
  该图，点击正文打开只读查看器；新增 `/view-image` 列出当前窗口图片，`Enter` 查看、
  `Esc back` 返回原列表。

- **Ctrl+V、`/attach`、`/image` 统一到当前编辑器，并支持正文内联补全。** 连续粘贴
  按触发顺序落稿，文字插在当前光标处、不发送不覆盖，图片得到规范占位符；会话、owner
  或编辑器座位变化后旧结果不写入新草稿。`/attach`、`/image` 与 Ctrl+V 共用同一编辑器
  座位、草稿存储和 Client cwd/文件限制，TSP 也可执行。在正文任意位置输入 `/ima`、
  `/att` 会出现内联下拉，选中文件只替换当前片段，前后文不变，不发送草稿，一次 Undo
  回到路径文本。

- **交付文件尾部与 `/deliverables` 面板。** 最终回答的 `present` 文件以最多四项、
  每项两行的紧凑尾部显示（相对当前显示会话工作区的路径 + 描述），超出显示
  `+N more · /deliverables`；全屏可点击 `Browse all` 与逐文件 `Details`。
  `/deliverables` 含 Files/Turns/Details，支持 `↑↓`、`Enter`、`/` 过滤、`T` 切换
  Turn、`C` 复制原始 Host 路径、`Esc` 返回/关闭；Details 读取 Host 文本一页 120 行，
  二进制/文档后缀不读字节，文件变化从头重启；面板内文字可用鼠标选中复制，面板居中
  且 resize 保留状态。

- **图表/SVG 工具、Visual tools 开关与发布。** 新增常驻 `dsh_pi_tui_chart`
  （bars/spark，2–12 个带标签数值与可选单位）与 `dsh_pi_tui_svg`（受限安全子集的
  静态 SVG）；结果显示在原 Tool Card，Tern 支持时原生绘制，否则显示精确数值/描述或
  受限栅格 PNG。`Settings → Tools → Visual tools`（默认 On）一处开关同时管理
  `dsh_pi_tui_chart`、`dsh_pi_tui_svg` 与 `present_visual`。模型可用
  `visual-ref-v1:sv1_…` 发布本会话更早步骤的 1–8 个成功图表/SVG；发布不新增会话
  事件，已发布图在最终回答原位插入或按顺序附在末尾，同一 ref 最多一次。PiTUI 提供
  `Copy Data`、`View`/`Copy SVG`、`Alt+V`/`Alt+C`/`Alt+O` 和全屏 SVG 阅读器；
  `/copy` 复制显示正文（不含已消费的 marker 行）。

- **实验性 TSP renderer 支持原生工具卡、Work Hub、图片与已发布图。** 工具头按工具
  声明的 kind 显示 path/pattern，`run_code` 子调用显示为 `Child calls · N` 树，
  流式参数显示 `Preparing <Tool>…` 行，工具结果图片按块顺序原生显示；`/tasks`、
  `/subagents` 打开 Work Hub（Needs attention / Subagents / Jobs），`Enter`/
  `View details` 打开只读 Work Details，`Back` 返回同一选择；Ctrl+V 图片、Dock
  草稿缩略图与历史图片按原顺序显示，已发布图表/SVG 在最终回答内原位显示并带
  `Copy` 按钮，`Alt+V`/`Alt+C` 选择与复制。

### 修复

- **热重载不再误退出运行中的 TUI。** 重新挂载的启动行此前会把“启动器早已就绪”误判
  为“TUI 没有挂载”，以 `required TUI surface did not mount` 结束进程；现在只有真正
  见证过该次启动的行才做判定，冷启动缺失仍会非零退出并给出提示。

- **Shift+Tab 切换权限预设不再报错。** 之前官方 `/permission` 收到 `undefined`
  信号，抛 `Cannot read properties of undefined (reading 'aborted')`，预设不会切换；
  现在使用既有生命周期 AbortSignal，Direct 与 Remote 行为一致。

- **旧扩展句柄重复释放不再删除新注册。** 主题、自动补全、键盘快捷键、消息/工具
  渲染器与编辑器六类 Stable 注册现在一次注册只释放一次；旧句柄显式 `dispose()`、
  插件 Fiber 卸载和注册失败回收共用同一个一次性清理，新注册及其健康记录、主题卸载
  通知都不再被旧句柄影响。

## [0.5.3] - 2026-10-20

### 安装与版本对应

本版把 DSH 最低版本提高到已发布的 `0.2.1-rc.2`，并以该版本作为精确验证目标。安装
DSH 需要显式允许其原生安装脚本：

```sh
npm install -g --allow-scripts=@deepseek-ai/dsh-subprocess-local,koffi,node-pty @deepseek-ai/dsh@0.2.1-rc.2
dsh plugin --profile pi-tui -- add @xmoon76/dsh-pi-tui@0.5.3
dsh --profile pi-tui
```

`@deepseek-ai/dsh@0.2.1-rc.1` 没有对应的 TUI 版本。旧版本 DSH 的配对关系不变：
`@deepseek-ai/dsh@0.2.0-rc.2` 使用 `@xmoon76/dsh-pi-tui@0.5.1` 或
`@xmoon76/dsh-pi-tui@0.5.2-rc.1`；`@deepseek-ai/dsh@0.2.0-rc.1`（含 `0.1.7-rc.2`）使用
`@xmoon76/dsh-pi-tui@0.5.0`，`@deepseek-ai/dsh@0.1.7-rc.1` 使用
`@xmoon76/dsh-pi-tui@0.4.8`。

### 新增

- **插件管理统一到一个全屏页面。** `/plugins` 和 Settings 里的一级 `Plugins` 现在打开
  同一个 Plugin Manager：按 TUI & Extensions / Official DSH / Third-party /
  Experimental 分组，可以搜索、筛选，键盘和鼠标都能操作。14 个官方插件从真实的 DSH
  目录读取：已安装的可以启用/停用，未安装的官方插件可以在确认后安装，页面上会显示
  安装版本、等待批准的执行脚本和是否需要重启。
- **实验性插件会明确写出它在终端里能做什么、不能做什么。** 每个官方实验插件都会写明
  可用的界面和限制（有些只能在 Web UI 里用，有些只能通过现有的工具/任务/活动/
  `/skill`/标题界面使用），不会因为启用就变成“Host 已支持”。升级方式也按实际情况
  说明：跟随 DSH 升级、先移除再从 profile 安装，或交给外部管理；不提供原地更新，
  也不会悄悄重装。
- **`/model` 可以直接选到 DSH 0.2.1-rc.2 提供的 `deepseek-flash`。** 候选只来自 DSH
  的模型目录，按精确的 `(provider, model)` 身份搜索和提交，显示名不会被当成 ID。
- **Session 换工作目录后，界面会跟着新目录走。** Footer、历史、`!` Shell、`@` 补全、
  Skill 目录和命令执行都读取切换后实际生效的目录；会话列表、归档和新会话仍按原始
  项目目录归类。
- **新增 `/settings → Other → Web Search / Fetch` 入口。** 沿用现有的设置编辑器，
  可以在这里选择两套 DeepSeek API、查看 API key 的来源并编辑 endpoint。保存结果以
  Host 实际读回的值为准，只有写入和读回一致才显示 `Verified`。默认的 Messages/HTTP
  不会调用收费 API；`Share Original Question` 只发送最多 128 字符的触发问题（不含
  完整历史或系统提示词），endpoint 必须是可信的 HTTPS。
- **Task Center 会显示外部 provider 执行的任务。** 这类任务没有本地子会话，会单独
  显示为一行并标注 `External · no local session`；选中时会说明原因，不会打开不存在
  的详情页，也不会显示 Stop/Continue。本地子会话的显示不变。

### 变更

- **需要 DeepSeek Harness `0.2.1-rc.2`，不再支持 `0.2.1-rc.1`。** 旧版本 DSH 的配对
  关系不变（见上面的安装说明）；从更旧的 DSH 升级时，请按上面的配对选择 TUI 版本。
- **Settings 的 Plugins 页新增 `Open Plugin Manager`。** 宽屏和中屏可以在 Rows 栏
  直接点这一行，或用 Enter、Right 打开；窄屏仍然一步就能打开。
- **停用或移除 Auto Review 前会先确认风险。** 确认页会说明这可能把现有的 Auto 会话
  变成 Full access，且 Auto Review 不是沙箱；默认选择 Cancel，确认之前不会改动 Host。

- **`time-context` 等 Snapshot 注入不再把同一回合的 Activity/Thought 切成多块。**
  Compact 里随 Activity 折叠，Focus 里随 Thought 隐藏、展开后按原顺序恢复，Full 保持
  原样；同一回合的后台任务完成通知也会一起折叠，空闲时的唤醒和其他 Context 仍然
  单独显示。

### 修复

- **Plugin Manager 在正文没有可显示行时不再显示假的 `Enter` 提示。** 例如 80×2 这种
  窗口：操作栏不再提示 `Enter`，也不能用 Enter/Right 打开看不见的卡片详情；`Esc`
  仍然可用，搜索编辑里 `Enter apply` 确实会执行，所以仍会提示。

- **选择 B03 Auto 权限预设后，Footer 会继续显示当前权限。** 之前 Auto 不在内置的
  权限标签里，切过去后整个权限徽标都会消失；现在显示 `[auto]`（compact/plain 格式
  也一样）。

- **发出去的消息会带上运行 TUI 的进程时区。** 官方 `time-context` 不再显示
  `Browser time zone ... unavailable`：Direct 主会话和可续聊的子 Agent 在发送时读取
  时区并写入请求，Remote 主会话仍由官方 `SessionFace` 读取；读不到可用时区时，消息会
  在发出前被拒绝并恢复草稿，不会伪造时区。

- **Host、模型和工具返回的文本会在显示到终端前统一过滤。** 单行文字和多行正文分别
  处理，夹带的终端控制序列和换行不会再拆行、凭空多出一行；Job 输出仍保留允许的颜色
  样式，原始记录、搜索和复制仍然使用原文。

- **全屏下用鼠标点击编辑器区域后，Task Quick 的 `↓` 入口与其 `↓ view` 提示不再失效**，
  编辑器的导航键优先权、历史面板的按键归属与面板焦点状态也保持一致。

- **工具结果的多行预览只在确实有内容被隐藏时显示 `…`。** 以前结尾的换行会被当成多了
  一条记录，误显示 `…`；按条数上限丢掉内容时，反而可能不显示。

## [0.5.2-rc.1] - 2026-10-17

### 安装与版本对应

本预览版与 `0.5.1` 使用同一已发布 DSH 基线：peer floor 为 `>=0.2.0-rc.2`，精确验证目标为
`0.2.0-rc.2`。安装 DSH 需要显式允许其原生安装脚本：

```sh
npm install -g --allow-scripts=@deepseek-ai/dsh-subprocess-local,koffi,node-pty @deepseek-ai/dsh@0.2.0-rc.2
dsh plugin --profile pi-tui -- add @xmoon76/dsh-pi-tui@0.5.2-rc.1
dsh --profile pi-tui
```

旧 runtime 的配对不变：`@deepseek-ai/dsh@0.2.0-rc.1`（含 `0.1.7-rc.2`）使用
`@xmoon76/dsh-pi-tui@0.5.0`，`@deepseek-ai/dsh@0.1.7-rc.1` 使用
`@xmoon76/dsh-pi-tui@0.4.8`。

### 新增

- **Task Quick 改为按需窗口。** 有任务时默认不占行，只在编辑器最后一个可视行按 `↓` 展开到
  Footer 之下；`↑↓`/`PgUp`/`PgDn` 选择，`Enter` 打开既有详情，`↑`/`Esc` 返回编辑器并保留
  草稿。列表末尾的 `➜ Open Task Center…` 行进入完整任务中心且不计入任务数；旧的模态 Quick
  已退役。

- **`Ctrl+R` 历史搜索接管底部编辑席位。** 席位包含查询、结果与可独立滚动的 Preview；
  `Enter` 把原文写回编辑器且不自动发送，`Alt+C` 复制。切换会话时旧席位立即关闭，其操作与
  异步搜索结果都不会落到新会话。

- **`/settings` 成为全屏工作区，`Configured theme` 与 `Transcript display` 可直接写入。**
  三栏 / 两栏 / 单栏是同一套 `分类 → 设置行 → 详情` 投影（`Right`/`Enter` 前进一层，
  `Left`/`Esc` 返回一层），`R` 重读、`C` 复制原始值；写入沿既有串行路径落盘并从权威来源
  核对，失败时如实显示 `Not saved` 或 `Outcome unknown`。

- **Job 详情成为独立的全屏工作区。** 显示 Job 身份、状态与 `[GAP]`/`[ERROR]`/`[SETTLED]`，
  `Tab` 在 `Output` / `Command` 两页切换；输出可滚动、可查找、默认跟随最新（手动浏览即暂停，
  `End` 恢复），Command 页显示未经改写的原始命令并可复制。不消耗 `job_output` 游标，也不
  写入会话历史。

- **Footer 性能项新增「全 Session 速率」**，数值改由 TUI 自有的 Host 投影提供：Direct 与
  Remote 同源，重连与分页不再影响数值，无合格样本时省略而不是显示 `0 tok/s`。

### 变更

- **`/fork` 真正切换到新子会话后会给出一次明确提示。** 只有子会话确实被采用、且该次导航
  仍然有效时才显示 `Forked to a new session`；Fork 失败、子会话只被 park 或被更新的导航
  取代时不提示，`/rewind`、`/new`、`/resume` 的既有反馈不变。

- **选择器与状态标记统一到同一套视觉词汇**：覆盖层使用 `primary` 游标与 `Esc` 置尾的提示行，
  `/settings` 与 `/preset` 的当前值改为 `[current]` / `[default]` chip。

- **长用户消息的 `▴ Collapse` 尾部行移除**，改为单击正文任意位置收起。

- **无粘贴标记的终端中，多行粘贴改为在第一个 Enter 提交**；支持粘贴标记的终端行为不变。

### 修复

- 新建或切换 Session 后，同名 Skill 命令、未确认提交的草稿与 `↑` 历史都不再丢失。

- Footer 的 `↓ view` 提示始终与真实可进入状态一致：模态占用输入、显式禁用或改键时不显示，
  历史浏览返回或 Todo 折叠改变 Task Quick 空间时随之恢复。

- 查看子会话时 `working` 行不再泄漏主会话事实，全屏下 `‹ back` 可点击返回。

- 全屏下插件 `input.widget` 两行不再消失，零行授权成为合法的空投影。

- 嵌套的 `/settings → Keyboard shortcuts` 子页不再占满整屏；独立 `/keybindings` 不变。

- 实时与冷启动的转录分组收敛，冷启动恢复出的 Work 成员与读取分组与实时一致。

- workflow 卡片只在官方终态事件结算，运行中的 workflow 不再显示为 `[interrupted]`。

- Task Browser 的 Host 标签在终端边界投影，夹带的 ANSI/OSC/CSI 不再送到终端。

> **已知限制：** OSC 7 窗格工作目录与 OSC 9;4 的「等待输入」细化当前只在识别为 Tern 的
> 终端启用。

## [0.5.1] - 2026-10-08

### 安装与版本对应

本稳定版把开发与兼容验证使用的精确 DSH family 推进到已发布的 `0.2.0-rc.2`，
运行时最低版本（peer floor）随之提升到 `>=0.2.0-rc.2`；安装 DSH 时需要显式
允许其原生安装脚本：

```sh
npm install -g --allow-scripts=@deepseek-ai/dsh-subprocess-local,koffi,node-pty @deepseek-ai/dsh@0.2.0-rc.2
dsh plugin --profile pi-tui -- add @xmoon76/dsh-pi-tui@0.5.1
dsh --profile pi-tui
```

仍需保留旧版 DSH 的用户：`@deepseek-ai/dsh@0.2.0-rc.1` 与 `0.1.7-rc.2` 使用
已发布的 `@xmoon76/dsh-pi-tui@0.5.0`；`@deepseek-ai/dsh@0.1.7-rc.1` 使用
`@xmoon76/dsh-pi-tui@0.4.8`。

### 新增

- **终端原生进度与状态上报。** `/settings → Terminal progress` 由开关改为四档：
  `9;4+7501`（默认）、`9;4`、`7501`、`Off`。默认在既有 OSC 9;4 进度条之外，同时
  通过 OSC 7501 上报 Agent 的语义状态（运行中、等待审批、等待回答、完成、出错、
  空闲）：完成/出错只在真实运行的最后一个 turn 结果被证实后上报一次，中断或取消
  回到空闲，退出前保留已证实的终态，`$EDITOR`、全屏往返等临时移交前清除运行中
  状态。切换档位立即生效，旧配置 `On` 读作默认双协议。两个协议都是通用终端协议，
  不限于某个终端，其他终端按自己支持的协议显示。

- **窗格工作目录跟随当前 Session（OSC 7）。** 直接启动、会话切换、全屏往返与
  `$EDITOR` 往返后都会重新上报；Direct 会话没有官方工作目录时回退到启动目录，
  DSH Remote 后端不发布任何目录，不把 Host 工作目录泄漏到 Client 终端（当前只在
  识别为 Tern 的终端启用）。

- **子代理查看器把子会话当作真正的显示主体，并新增单行主题栏。** 查看子会话时，
  它的模型/预设/权限、上下文占用与窗口、累计 token 用量、待办与工作目录都取自该
  子会话自己的会话状态（子会话尚无模型时显示 `model ?`，绝不借用主会话模型），并
  在对应事件落地当下更新；主会话的身份头卡在查看期间隐藏、退出后立即恢复。主题栏
  固定在 Header 下方，显示 `‹ back`、子会话标签、`● running` / `○ inactive` 与
  子会话自己的 `provider/model @effort`；旧的 `[viewing subagent · …]` 标记与
  footer 的 `view-scope` 身份块不再渲染（旧自定义布局仍可载入/编辑/保存）。扩展
  API 新增可选 `session.displaySubject` 投影发布当前查看的子会话；已发布的会话快照
  语义不变：插件仍然只看到主/活会话，查看器进出不会表现为会话切换。

- **可选的官方 Git 提交署名指引（默认关闭）。** 开启后 Agent 创建提交时会加入
  `Co-Authored-By: @xmoon76/dsh-pi-tui <dsh-pi-tui@xmoon.org>`；`product-model`
  模式额外加入 `Assisted-By: <provider>/<model>`。这是 Agent 指引而非仓库级强制：
  不安装 Git 钩子、不改写命令、不探测仓库，手动提交不受影响。

- **Compact 下已结算的历史过程段只保留头部。** 只有当前窗口里仍在运行或正在
  Preparing 的最新过程段保留 `Think:` / `Action:` 预览；已结算的历史段折叠为头部
  （`N actions · …` 统计仍在），纯思考的历史段显示为 `Thought <时长>`。

- **已到达但尚未落进模型历史的 Context 条目在会话尾部立即可见。** 后台任务完成、
  子代理结算等非用户 Context 不再无声等待：它们按 Context/User/Context 原顺序显示
  一行有界预览，宿主一旦接管即按权威事件退场，也不会把视口从你正在看的位置拉走。

### 变更

- **Question 工具的输入语义收敛为「选择 / 编辑 / 前进」。** 多选题用 `Space`
  （或数字键、单击）切换勾选项，`Enter` 与 `→` 一样只负责前进（未答则跳过）；
  自由文本实时保存，未按 `Enter` 的草稿在 `Esc`、跨题往返后依然存在；回看列表里
  已保存的自定义答案直接显示值（密码题显示掩码圆点）。提示文案相应改为
  `space toggle · ↵ continue/review`。

- **顶部 Header 严格保持单行。** 主会话标题按终端 cell 宽度做 ANSI/CJK/Emoji 安全
  截断（空间不足时省略号截断，再不足则整体省略），在任何宽度与显示预设下都不再
  换行——超长主标题（尤其打开子代理查看器时）不再把编辑器与固定 chrome 挤出屏幕。

- **折叠 Focus 里的回合中途通知改为渲染在 Thought 之外。** 唤醒本回合的开头通知仍
  在 Thought 之前；进行中到达的后台任务完成、子代理结算等通知现在显示在折叠
  Thought 之后（展开后仍按原始时间顺序），并仍可被全文搜索定位。

- **大会话下滚动与重绘更快。** 纯滚动与到达历史边界时的翻页不再重复测量整份转录
  几何；约 1.6 MB 文本的会话实测滚动帧 CPU 下降约 80%（观测值，非 CI 门槛），
  滚动、点击与复制的语义不变。

- **命令与设置的发现文案如实标注条件能力。** `!`/`!!`、`/settings` 的本地 shell
  沙箱行、`/title`、`/login`、`/logout`、`/transcript`、`/attach` 与 `/model`
  把「依赖后端 / Host 支持」的条件写清楚；注册与行为不变。

### 修复

- **长用户消息可以对称地展开与收起。** 折叠时单击气泡任意位置展开；展开后同样可
  单击任意位置收起（尾部 `▴ Collapse` 仍然可用），拖拽选文不受影响。常规模式下
  折叠标记把生效按键如实写作 `expand/collapse`。

### 兼容性

- **DSH 依赖基线整体升级到已发布的 `0.2.0-rc.2` family。** 全部
  `@deepseek-ai/dsh-*` peer floor 提升到 `>=0.2.0-rc.2`，开发与源码验证目标精确
  锁定 `0.2.0-rc.2`。本线的 Question 生命周期依赖 rc.2 才发布的公开契约
  （`userQuestions` Remote 与 Session projection），因此 rc.1 及更早 family 不再
  属于本线声明的兼容范围；旧 runtime 请按上方安装对应表选择配对的 TUI 线。

> **已知限制：** 生产默认后端仍是 Direct；Remote 是本项目自有的实验性组合，需要
> 显式配置与配套 Host 扩展，本版不承诺其通用可用性。OSC 7 窗格工作目录与 OSC 9;4
> 的「等待输入」细化当前只在识别为 Tern 的终端启用。

## [0.5.0] - 2026-09-28

### 安装与版本对应

本稳定版把开发与兼容验证使用的精确 DSH family 推进到已发布的 `0.2.0-rc.1`；
运行时最低版本（peer floor）保持 `>=0.1.7-rc.2` 不变，旧 runtime 的升级建议与
恢复命令现在指向 `0.2.0-rc.1`。安装 DSH 时需要显式允许其原生安装脚本，
`--allow-scripts` 收敛为真正需要执行脚本的三项（DSH `0.2.0-rc.1` 将 Koffi
固定为 `3.1.1`，Linux 全新安装不再依赖其余脚本白名单）：

```sh
npm install -g --allow-scripts=@deepseek-ai/dsh-subprocess-local,koffi,node-pty @deepseek-ai/dsh@0.2.0-rc.1
dsh plugin --profile pi-tui -- add @xmoon76/dsh-pi-tui@0.5.0
dsh --profile pi-tui
```

仍需保留旧版 DSH 的用户：`@deepseek-ai/dsh@0.1.7-rc.2` 可继续使用已发布的
`@xmoon76/dsh-pi-tui@0.4.9`（本版 floor 不变，升级本版亦可直接运行）；
`@deepseek-ai/dsh@0.1.7-rc.1` 使用 `@xmoon76/dsh-pi-tui@0.4.8`；更旧的
`@deepseek-ai/dsh@0.1.6-alpha.2` 使用 `@xmoon76/dsh-pi-tui@0.4.7-alpha.2`。

- **会话写锁的官方原生实现确认为 `@deepseek-ai/node-addon-system/flock` 预编译
  家族，仓库退休了过期的 `fs-ext` 手工编译 workaround。** 隔离安装与兼容验证
  环境不再修改官方发行版内容；原生载荷缺失时按发行版问题直接报错，而不是在
  consumer 侧 node-gyp 补丁式修复。DSH 的 Source Mode 验证同样推进到
  `0.2.0-rc.1` release commit 并完整通过（上一版因上游 rc.2 源码树无法
  self-clean 而豁免）。

### 修复

- Task Center 在 subagent 较多时，不再因 lifecycle/tool/job/open 等同一波
  invalidation 并发启动多次完整 descendant traversal：已有 refresh 在飞时只记录
  dirty，结算后合并为一次 trailing refresh，避免新 subagent 因 refresh storm
  被长时间拖后。单次上游递归遍历本身的成本不在本次修复范围内。

## [0.4.9] - 2026-09-25

### 安装与版本对应

本稳定版把 DSH 兼容目标推进到已发布的 `0.1.7-rc.2`（peer floor
`>=0.1.7-rc.2`）：rc.2 收回了 rc.1 的 preset 选择可见性部署策略、为会话内切换
模型引入当前可用性准入与后台默认保存，并在运行中的会话里记录动态工具更新。
`0.4.8`/rc.1 仍是上一条已发布配对，本线在 rc.1 之上做了删除式适配，而不是叠加
兼容分支。安装 DSH 时需要显式允许其原生安装脚本：

```sh
npm install -g --allow-scripts=@deepseek-ai/dsh-subprocess-local,koffi,node-pty,@google/genai,protobufjs,fs-ext @deepseek-ai/dsh@0.1.7-rc.2
dsh plugin --profile pi-tui -- add @xmoon76/dsh-pi-tui@0.4.9
dsh --profile pi-tui
```

仍需保留旧版 DSH 的用户，请安装与该 runtime 配对的 TUI 线：
`@deepseek-ai/dsh@0.1.7-rc.1` 使用 `@xmoon76/dsh-pi-tui@0.4.8`，
`@deepseek-ai/dsh@0.1.6-alpha.2` 使用 `@xmoon76/dsh-pi-tui@0.4.7-alpha.2`，
更旧的 DSH `0.1.5-rc.1`/`rc.2` 使用 `@xmoon76/dsh-pi-tui@0.4.6`。

### 新增

- **`/plugins`：在 TUI 内管理当前 profile 的插件与 bundle。** 新增的 Plugin Manager 直接调用官方 DSH Plugin Manager，按分区展示：正在提供当前界面的 `dsh-pi-tui`（Current TUI，只读且自保护，不能从自身界面禁用/移除）；能精确关联到 live TUI extension 贡献的包（TUI Extensions）；其余普通 DSH 插件（DSH Plugins）。可查看 bundle 元数据、声明的插件行、启用/只读/可移除状态、兼容性错误与已配置的 registry，并执行启用/禁用、删除（二次确认，且确认与具体包身份绑定）与安装。安装流程先经官方 inspect 展示包信息与所选 registry，再实时显示进度与日志，可安全取消；关闭面板不会取消安装，重新打开会恢复同一请求，丢失响应时按官方 `waitForInstall` 结果核对而不会重复安装。`/settings` 新增 `Plugins  Manage…` 行，按需打开同一个管理界面。

- **`/tasks`：选中 Job 可查看非消耗式的实时输出。** Job 详情现在通过官方 Job Controller 的 `follow()` 流展示状态、进度与保留的输出尾部，并在输出被截断时明确提示；该查看是只读预览，不消耗模型的 `job_output` 游标、不影响完成通知、也不写入会话历史。Esc 返回原来的 Task Center，Stop 行为保持不变。

- **启动等待不再像死机：Host Loader 未就绪时显示 `Starting DSH…`。** 当某个可选插件让 Host Loader 迟迟不结束（例如初始连接或 `tools/list` 一直没有响应的远程 MCP），TUI 会在开始等待前就在终端写出单行 `Starting DSH…`，Loader 就绪后立即清除；非 TTY 保持静默。没有引入超时、跳过 pending 插件或半装配 Agent —— 只是让全局就绪等待可见。

### 修复

- **`/quit`、`exit`、Ctrl+C 退出时不再出现 `retire phase failed ... phase=cancel`（`cannot read inbox state: its projection registration is not active`）。** 交互退出现在会在请求 `appExit` 之前先同步取消当前 Direct Agent 的首次工作，避免 Host root teardown 先把 inbox 投影注销、导致稍后的 cancel 失败；`idle → 后代 drain → flush → dispose` 仍留在 `appExit` 的关闭看门狗边界内完成，退出前不会等待完整 Host teardown。取消按 Agent 对象身份去重，因此会话切换提交后的新 Agent 仍会被取消；首次取消若失败不会被记为已完成，正式 retire 会重试。

- **仍在运行的 Agent 丢失 standing preset 组合时会立刻报错，而不是静默地把残缺请求发给模型。** profile 现在挂载官方 `@deepseek-ai/dsh-invariants`（只启用 `@deepseek-ai/dsh-agent-preset-registry` 一项检查）和官方 `agent-preset-registry/invariant`：一旦某个 live Agent 不再 joined 任何 preset，下一次 prompt 组装就会 fail loud，而不是像此前那样把只剩 `subagent` 的工具列表当成正常请求发出去。TUI 不自行 remount / reparent / 重建 Agent，preset 生命周期仍由 DSH 负责。

- **用 `dsh <profile>` 位置参数形式启动时，退出提示不再给错 profile。** 退出时的 resume 提示此前只从 `process.argv` 里找 `--profile`；而 `dsh <name>` 形式下 launcher 只是为自己的参数解析临时合成 `--profile`、并不改动 `process.argv`，于是提示会回退成硬编码的 `pi-tui`（对 `dsh tui`、`dsh rescue` 等任何非 `pi-tui` 的 profile 都是错的）。现在改为读取 Host 官方的 `profileContext.name`：它对 `--profile <name>`、`--profile=<name>`、`dsh <name>` 和 `--from-default-profile <name>` 一律正确；只有拿不到该服务的无 profile 场景（测试、嵌入式挂载）才继续用 argv 兜底。

### 改进

- **Task Center 的范围词汇从 `All` 改为 `Tracked`，footer Job 分母明确为当前跟踪名册。** 直接 `/tasks` 打开的完整 Task Center 显示 `[TRACKED]`（`A` 在 `ACTIVE` ↔ `TRACKED` 间切换，Quick→Full 仍保留 `ACTIVE`），表明它列出的是 Job Registry / Subagent catalog **当前仍在跟踪**的工作，而非 Session 执行历史：DSH `0.1.7` 会在前台 `bash` / `pwsh` 运行期间临时注册 Job（可观察、可停止），命令在前台等待内完成后该记录由 DSH 移除、行随之离开 Task Center，最终结果仍由 Transcript 的 tool card 承担历史展示；显式后台 Job 完成后只要 Registry 保留记录，就仍在 `TRACKED` 可见。Footer 的 Job 分母（preferred 密度显示 `1/3 tracked jobs`）同样是当前 registry 名册、可随上游移除而下降，不是 Session 总量（compact 密度保持 `1/3j` 不变）。没有新增 job 历史缓存，也没有改变后台 Job 的保留语义。

- **`/preset` 回到由官方 registry 单独裁决的普通命令。** rc.2 收回了 rc.1 的 `modeSelectionEnabled` 部署可见性策略，`0.4.9` 相应删除了整条 TUI 侧的可见性策略层（DTO 字段、Direct/Remote 适配分支、命令可见性缓存与后台探测）：`/preset` 只要命令目录健康就照常出现在候选与 `/help` 中，是否可用只由官方 `agentPresets` registry 在真正执行时裁决；`/preset default <id>` 先校验再持久化，不再读取任何策略名单，会话内空白 Session 的切换仍走官方 select。升级到 rc.2 后，旧 profile 里遗留的该字段由 DSH 忽略，TUI 不会迁移或删除它。

- **会话内切换 `/model` 不再等待默认保存。** Direct 会话切换现在与 rc.2 一致：先按当前 provider/model 的精确可用性准入，再经官方 call-config 归一化，提交 `model/selection` 后立刻返回；全局默认保存改为后台尽力而为，失败只记诊断、不回滚也不阻塞 picker。TUI 侧原有的默认写入 generation/重断言排序已删除，重叠写入的先后交给官方 `AgentDefaultModel` 串行化。同一 Agent 上带图 prompt 的准入（含显式 `/skill`）与 `/model` 切换共用官方 per-Agent serialization window：重叠切换按调用顺序生效，图片能力检查不会再在已被替换的 model 下通过，纯文本 prompt 保持不串行。

- **rc.2 动态工具更新：运行中的会话会记录官方 `developer/message` 工具更新，TUI 全程安全忽略。** 当 DSH Agent loop 因工具注册表变化记录 `tool-addition`/`tool-removal` 时，`Session.toolHistory()` 是唯一权威；TUI 不新增假卡片，Ctrl+F 搜索、导出、fork/rewind 与三种显示投影保持稳定，并补齐了超长多字节工具输出与超长会话续发 prompt 的回归。注意：在已安装 profile 内通过 Plugin Manager 对 bundle/plugin 行启用或禁用时，rc.2 Host 返回 `restart-required`（而非静默热更新），TUI 如实展示该结果；本版不承诺“无需重建会话即热生效”。

## [0.4.8] - 2026-09-24

### 安装与版本对应

本稳定版把 DSH 兼容目标推进到已发布的 `0.1.7-rc.1`（peer floor
`>=0.1.7-rc.1`）：TUI 偏好迁入 profile 持有的插件配置，Agent preset 改用官方
声明式 registry，后台任务、沙箱 shell、任务中心与远程读取采用 rc.1 官方运行时
契约。安装 DSH 时需要显式允许其原生安装脚本：

```sh
npm install -g --allow-scripts=@deepseek-ai/dsh-subprocess-local,koffi,node-pty,@google/genai,protobufjs,fs-ext @deepseek-ai/dsh@0.1.7-rc.1
dsh plugin --profile pi-tui -- add @xmoon76/dsh-pi-tui@0.4.8
dsh --profile pi-tui
```

仍需保留旧版 DSH 的用户，请安装与该 runtime 配对的 TUI 线：
`@deepseek-ai/dsh@0.1.6-alpha.2` 使用 `@xmoon76/dsh-pi-tui@0.4.7-alpha.2`，
`@deepseek-ai/dsh@0.1.5-rc.2` 使用 `@xmoon76/dsh-pi-tui@0.4.6`，更旧的
DSH `0.1.1-rc.1`/`rc.2` 使用 `@xmoon76/dsh-pi-tui@0.3`。

### 新增

- **兼容 DeepSeek Harness `0.1.7-rc.1`：设置迁入 profile 持有的插件配置，Agent preset 切换到官方声明式 registry。** TUI 偏好（主题、页脚、显示预设、通知、按键绑定等）现在保存在 `tui-app` 插件的 profile 配置中，`/settings` 修改即时生效且按字段持久化；旧版 `settings.yaml` 中的既有偏好会在首次启动时自动迁移（含 Focus 偏好到显示预设的收敛），迁移只读旧文件、可重试且不会覆盖迁移后修改过的新值。Agent preset 列表改为官方 `standard` / `ptc` / `minimal` / `cordis` 声明（默认选择与「设为默认」由 Host 统一裁决），已移除对旧 `code` 默认值的猜测式别名映射。运行最低要求提升到 `dsh 0.1.7-rc.1`：后台任务、沙箱 shell、任务中心与远程读取全面采用 rc.1 官方运行时契约（任务按会话所有权、shell 的 execute/result 生命周期、任务中心的官方投影与任务名册），现有交互行为保持不变。

- **两个独立的沟通设置：Progress updates 与 Response style。** 在 `/settings` 分别控制工作时的中途更新节奏（Milestones 默认 / Frequent / Off）与可见回复的密度（Default 默认 / Concise / Explanatory）；下一次模型步骤即生效，无需重启 Agent。偏好跨会话保存、互不影响，也不改变展示预设；Focus 只暂时抑制进度更新节（保存的节奏不变），Response style 在 Focus 下仍生效。

- **超长用户消息可以收起。** 纯文本 Prompt 超过 10 个终端视觉行时默认只显示开头 4 行、
  一条 `── N rows compacted · … to expand ──` 提示和结尾 3 行；`Ctrl+O` 展开并收回最近
  3 个用户回合内的超长 Prompt，全屏下也可点击提示行或搜索命中展开单条。全屏下展开后的
  消息尾部新增 `▴ Collapse · …` 控件可直接收回，`steering…` 阶段的长输入按同一套视觉行
  规则折叠且状态行始终可见。折叠按当前宽度换行后的视觉行判断（CJK / emoji 按真实占位），
  resize 后重新计算；折叠/展开保持视口（跟随最新时继续跟随，历史浏览时停留在同一条
  语义行），该尾部控件只出现在全屏且不会被复制进剪贴板。已知限制：搜索跳转只展开命中
  所在的整条消息，不会把视口定位到命中那一行。
- **全屏 `↓ Latest` 提示。** 全屏 Transcript 一旦离开实时尾部（手动上滚或浏览
  history 窗口），底部出现可点击的 `↓ Latest · <快捷键>`；点击与 `Ctrl+End` 语义
  相同，直接回到全局 latest，回到尾部后提示自动消失。
- **`/model` 改为即时打开的可搜索模型面板。** 输入 `/model` 后立即显示
  `Loading models…`，目录加载完成后原地填充；provider 仅作分组，一次搜索覆盖
  provider/model 的名称与 id；reasoning 模型按 `Enter` 进入同一行的行内 effort 编辑
  （`←→` 调整、`Enter` 提交、`Esc` 返回）。DSH 的 session / 全局默认模型语义不变。
- **`/settings` 的 “Subagent allowed models” 改为可搜索分组列表。** `Enter` 直接
  增删允许路由；官方整段写入、last-route 保护、写入串行与失败回滚语义不变。
- **Job 详情浮层有独立的底部操作提示。** 运行中的 Job 显示 `S stop · Esc back`；
  任务结束后 Stop 提示消失且该键失效；`Esc back` 在长内容、短终端或窄屏下始终可见。
- **已接受但未落地的输入保持可见，并读取官方持久 inbox projection。** 提交的
  steering / 排队输入在 queue pane 或会话尾部显示本地回显，直到权威 transcript 落地
  才退场；回显与权威消息按请求 id 关联，不依赖文本匹配，重连或重启后仍可恢复。被其他
  DSH 实例或上下文占用 writer 时会给出可执行的退出指引，而不是内部诊断信息。

### 改进

- **Compact 与 Focus 的折叠过程统一为 `Think:` + `Action:` 两个槽，头部统一按 `actions` 计数。** 折叠卡不再只认识「真实工具调用」：`Action:` 槽按时间顺序显示最新的**属于某个 turn 的**非思考过程证据——真实工具调用、正在 Preparing 的调用、llm 重试，以及无法配对的工具结果诊断（诚实显示为 `Unpaired … result`，绝不伪装成成功调用）。头部随之统一为 `N actions · 子类型 ×次数`（如 `7 actions · read ×3 · bash ×2 · +1`；`+1` 计的是剩余**子类型种类**）：真实工具按其 `callCount` 计入（合并的 read 分组仍是 2 次调用），每次重试计一次，孤儿结果与 Preparing 不计入，`ask_user_question` / `exit_plan_mode` 仍由其交互面板独占、既不占据 Action 槽也不计入。Focus 与 Activity 共用同一套分类、选择、格式化与子类型排序规则；`1 action · read ×1` 这类单次计数不会被特殊隐藏。Tool 仍是严格的底层语义：重试不会因此变成工具。
- **`subagent/descriptor` 不再产生任何转录卡片。** 它是**子会话的身份记录**（version / mode / provider / label）：continuable 子会话的 descriptor 位于其首个 `turn/start` **之前**（上游断言 `descriptorIndex < turnStartIndex`），因此它不属于任何 model turn。子会话查看器的 label/mode/activity 仍由其自身权威状态展示，转录正文则不再出现合成的 `Subagent` 身份卡；真正的父侧委派证据本来就是那条 genuine `tool/call name=subagent`，由它承担 Action。旧窗口的 `N tool calls` 计数也不再包含描述符行。
- **斜杠命令成为真正独立的 transcript 节点，拥有自己的披露。** command 的生命周期属于会话级：DSH 以 `command/run`/`command/done` 直接追加日志事件，**不为它开启 model turn**，结算结果在模型历史之外渲染（`/compact [running]` → `/compact [ok]`）。命令卡是**独立行**：不再成为任何 Activity 的成员（它会切断相邻过程段的连续性）、不进入 `N actions`/`N tool calls` 统计、也不会被折叠 Focus 的 `Action:` 槽或 Thought 吞掉——「Agent 答完、用户空闲时执行 `/compact`」场景下反馈依然可见。其折叠与 Focus root 相互独立，长结果可操作（折叠单行预览、展开完整正文）；纯命令会话保持可见、可搜索，Ctrl+F 可通过锚定窗口揭示回合前/回合间/尾部的命令。手动 `/compact` 仅通过官方 `sourceCommandId`/`sourceEventSeq` 关系与压缩卡合一（绝不按名称/文本/相邻匹配）：压缩卡成为唯一可见 owner，命令的名称/参数/结果仍可通过它搜索到。
- **Activity 卡不再有独立身份图标，容器外层也不再缩进。** 用户可见名称仍为 `Activity`（内部 owner 类型不变），但其身份不再随图标风格变化：`▸ Activity` / `▾ Activity`（`🧰` / `✦` 及其图标语义一并移除），身份由折叠标记与名称表达；Focus、Activity、待定 Activity 卡与 Context 簇的外层两格缩进移除，折叠容器头部与其展开后的原始行共享同一转录左边缘（不再出现「折叠缩进、展开顶格」的层级倒置）。卡片**内部**的父子缩进保留：Thinking 正文、Tool 的 payload/result、PTC 子调用树、assistant/user 换行续行，以及 standalone Context 卡（notice / relay / recall）自身的正文——其 header 顶格、summary/payload/relay 正文与长消息标记统一缩进 2 格，与 Tool 卡的 payload 内缩一致；该缩进在按缩减后的内容宽度换行之后再施加，窄屏下不会为凑缩进而超宽。
- **Activity 头部现在显示该过程段自己的实际耗时。** 计时是仅展示层的 wall-clock 侧账，全部取自会话事件时间（思考、工具调用/结果，以及重试的点证据），在既有的单次聚合遍历内完成；运行中的卡片随现有重绘心跳实时走秒（不新增每卡定时器），证据缺失时省略时长（绝不显示假的 `0s`）；跨回合合并的连续 read 分组会丢弃计时，一个 Activity 的时间跨度绝不跨越回合边界；Preparing → 正式工具调用沿用最早的权威开始时间，已过秒数不再从 `3s` 重置为 `0s`。token 用量只保留在 Focus 头部（按回合统计）；Activity 是按过程段聚合的，没有可信的按段用量归属，因此**绝不**显示、估算或分摊 token。
- **Compact 的 Action 槽现在与 Focus 一致显示 PTC 活跃子调用。** 例如 `Code · Bash ×2 running`；窄宽度降级时优先保留 running 状态、再舍弃根描述文本；嵌套子调用开始/结束会即时刷新折叠 Activity 卡。
- **转录细节词汇收敛。** `/settings` 的 "Tool output" 更名为 "Transcript detail"（Bulk expansion for recent collapsible transcript content）；Ctrl+O 的描述改为 "Expand/collapse recent transcript detail"，Alt+T 改为 "Expand/collapse thinking detail"（折叠语义，而非可见性开关）；Display 描述改为 "…Compact folds contiguous process into Activity spans"；`/help` 同步改用以上措辞与生效键位。
- **Advanced API 新增 `advanced.host.setTranscriptDetailExpanded()`。** 原 `setToolsExpanded()` 保留为 deprecated 别名，两者驱动同一运行时状态（不维护两个字段）。
- **全屏滚动在大会话与 Focus/Compact 下更流畅。** 纯滚动/纯重绘帧不再每帧重新测量整份转录几何并重建每行点击身份：快照只在内容、折叠、图片加载或窗口尺寸真正变化时重建（几何 epoch）。~1500 挂载块的会话滚动帧耗时约 −37%，Focus 展开约 −27%，Compact 约 −16%；点击与复制的命中判定语义不变（滚动导致单元格位移的按下/松开仍会被拒绝）。

- **转录折叠 / 搜索 / 视口现在收敛到一套 owner 与揭示模型。** 每个隐藏区域在当前界面上都有一个可操作的 owner：常规界面统一用 `Ctrl+O` 主开关操作 Work、Context 簇、普通折叠、长/待发用户折叠以及 assistant 尾部的 delivered files；当该快捷键不可用（被改键或禁用）时这些折叠全部 fail-open，不再渲染无法打开的折叠头或 `(ctrl+o to expand)` 提示。delivered files 另有单独的 per-owner 能力：fullscreen Compact/Focus 或禁用快捷键时直接全部展开；Thinking 由 Alt+T 单独拥有，regular 面禁用 Alt+T 时同样 fail-open（不产生 compact 卡片或 dead 提示）。展开的 Focus 现在把连续过程呈现为可独立折叠的嵌套 `Work` 容器（全屏默认折叠，可用鼠标或搜索临时揭示；常规界面在 Thought 展开时保持完整揭示），显式折叠 Thought 会让该回合的嵌套 Work 回到 Compact 深度。鼠标点击容器内部的空白行现在折叠“最近的共享容器”（嵌套 Work 优先于外层 Thought，簇内空白折叠簇，边界/全局空白无动作）。搜索揭示改为容器路径：导航期间临时打开所有隐藏祖先且不写入手动状态，普通关闭会原子提升这些 owner，显式折叠会撤销临时揭示；搜索只揭示当前真正隐藏的匹配（fail-open 或已经可见的行不会凭空产生 owner）。折叠/展开仍复用既有的语义视口事务（不新增第二套 viewport 模型）。
- **会话展示现在只有一个规范的 Full/Focus/Compact 预设状态。** `/display` 是主控制命令，`/focus` 保持兼容。
- **Compact 展示预设现已可用。** `/display compact`、设置项 `display-preset` 以及持久化的 `displayPreset: compact` 都会真正启用 Compact：会话和 assistant 中间输出保持按时间顺序可见，连续的思考/工具过程折叠为带 Header + Think + Action 预览的 `Activity` 段（鼠标点击或 `Ctrl+O` 可展开查看原始过程行，`Ctrl+O` 也是批量展开/折叠入口）；注入的 `notice` / `relay` / `recall` 上下文改为独立呈现（生产者摘要、Agent 消息、会话回忆），相邻的环境类注入（instructions/catalog/snapshot）合并为可展开的 Context 簇。Compact 仍是可选预设，默认值不变。
- **Context 簇头部现在同时显示展开状态与 Context 身份。** 折叠/展开标记（`▸`/`▾`）后新增 Context 身份图标：emoji 下为 `▸ 📎 Context · N injections`，symbols 下为 `▸ ⋅ Context · N injections`，minimal 下只保留 `▸ Context · N injections`（装饰图标自动隐藏，无多余空格）。`Activity` 头部则遵循「只有折叠标记 + 名称」的规则，不引入 Context 式身份图标。
- **折叠的 Focus 会把回合中途的过程通知收进 Thought。** Agent 已在工作期间到达的 `notice`（后台任务完成、子代理结算等过程反馈）不再独立占据一行，而是收进折叠的 Thought，展开 Focus 时按原始时间顺序完整恢复；唤醒本回合的开头通知仍然可见（用来说明 Agent 为何被唤醒），中途的 `relay` 也仍然独立可见。中途通知在折叠状态下仍可通过全文搜索临时定位，关闭搜索后恢复折叠，不产生新的手动展开状态。
- **长会话下打开搜索的展示重建不再随历史规模平方增长。** 大历史会话中搜索定位的重新投影改为每个投影周期只解析一次揭示归属，历史越长改善越明显。
- **已结束的 `ask_user_question` 与 `exit_plan_mode`（Plan review）卡片现在作为“人工交互证据”独立展示，不再被过程折叠吞掉。** 两者只按工具身份识别（恰好是这两个工具，不新增语义类别，也不因为卡片丰富或曾需要批准就扩大范围）：Compact 下成为 `Activity` 的边界并原地单独展示（不计入 `Activity` 的 actions 统计或 Action 槽）；折叠的 Focus 会把它们提到 Thought 之外（与 user/steer、surfaced Context 同类，保持原始相对顺序，不跨越已提交回答/steer 的顺序边界）；展开 Focus 时回到原始时间位置；Full 不变。卡片自身的展开/折叠与 Focus root 相互独立（折叠 Focus root 不会重置它），并复用已有 Tool 卡片交互（全屏可点击；常规面无可操作 owner 时按现有能力完整展示）。仍在等待回答/批准的问题不受影响——交互仍由其面板独占，不会重复出现一张已结束样式的卡片；部分作答、跳过、取消或出错的问题卡片同样保持独立可读。其余工具（todo/goal/subagent/workflow/schedule/cordis/bash/edit 等）仍属于普通 Process。
- **Question / Approval 保留响应所有权，同时允许只读上下文检查。** 模态打开时仍可通过直接或 leader 检查快捷键使用折叠、Thinking 展开、全屏回到最新位置、Todo 展示切换，以及已证明的全屏展示性鼠标目标；固定的 Question / Approval 响应键优先于冲突的全局检查快捷键，提交、会话切换和生命周期操作仍由模态保护。
- **长会话全文搜索显著更快。** 连续输入、`Enter`/`Shift+Enter` 跳转现在**每个操作最多
  重建一次**会话内容，不再重复重建、重复测量或整窗重绘；同一窗口内的跳转近似即时，
  跨窗口跳转只有一次必要的重新投影。
- **搜索会复用活动卡片的渲染命中索引。** 同一张卡片的渲染内容没有变化时，重复跳转会复用
  已有的命中结果；查询变化只重新计算命中，卡片内容变化时自动重新建立语料，不改变语义
  搜索的 `N/M` 和命中身份。
- **只能定位来源的搜索结果会尽量靠近渲染命中滚动。** 在能找到对应来源区域或卡片内渲染命中时，
  全屏搜索会把候选命中带入视口；已经完整可见的命中不会反复把视口吸回固定位置。近似定位
  不会升级为强高亮，来源无法映射时仍回退到诚实的来源锚点。
- **当前搜索结果的视觉更醒目，并且跟随主题。** 能证明对应关系的当前命中使用明确的
  主题前景/背景色块（不再依赖终端的反显属性）；只能定位来源的命中改用一层更浅的
  背景提示所属卡片/来源行，其余命中仍是弱下划线——不会为了醒目而把某次出现伪装成
  “已证明的当前命中”。
- **搜索框打开时，会话内容仍可浏览和操作。** 全屏下可以继续用滚轮 / `PageUp` /
  `PageDown` 滚动、拖动滚动条、选中复制、以及鼠标展开/折叠卡片，同时搜索框保持
  输入焦点（`Home`/`End`、`Ctrl+U`/`Ctrl+D` 等编辑按键仍归搜索框）；编辑器、
  提交和其它弹窗仍被搜索框阻断。

- **Quick Tasks 收敛为纯导航。** Footer `↓` 打开的 Quick Tasks 只响应方向键、`Tab`、
  `Enter` 和 `Esc`，其余按键一律 no-op（`S` / `/` / `T` 不再触发停止确认、搜索或
  视图切换）；`N` / `Shift+N` 与 Quick 的 `T` 进入完整视图已改为底部 “Open Task
  Center” 行 + `Enter`，完整 Task Center 新增 `Shift+Tab` 反向遍历类型过滤。
- **被中断的 parked steering 准确呈现并给出恢复路径。** turn 被 Interrupted 后，仍在
  inbox 的 steering 行显示 `waiting for next turn…`，并在下一次普通消息唤醒时按官方
  语义消费；此时空的 Ctrl+S 会给出提示而不是静默无操作。
- **Focus 头部显示真实执行状态。** 未完成 turn 显示 `Working`、
  `Waiting for approval · 12s` 或 `Waiting for input · 12s`，完成后显示 `Turn complete`；
  等待用户的时间不计入运行时长。
- **Focus compact 工具行改为工具身份 + 官方描述。** 前台 Bash 显示
  `Bash · <description>`，后台卡片显示 `<工具名> · <content 描述>`；未知的自定义工具
  保留原始名字，完整命令仍保留在展开后的 tool card 中。
- **短屏全屏下 Todo 首次展开 3 项。** 终端行数 ≤16 时 compact Todo 面板显示 3 项
  （普通终端仍为 5 项），缩放时按当前高度重新推导。
- **全屏拖选与 `/copy` 统一 clipboard policy。** 二者同时尝试 terminal OSC 52 与本机
  helper 两条通道，helper 成功不再阻断 OSC 52；修复远端（如 ORCA/xterm.js）下选择被
  复制到远端主机剪贴板、本地粘贴不到的问题。
- **文件 edit/write diff 卡片对齐 DSH 的边界化上下文 diff。** 共享上下文行不再
  被误报为增删，大文件中的稀疏改动保持精确；只有超出官方边界化 edit search（每个
  fragment 256 次 edit）才退化为粗粒度替换，折叠处的 `+N/-M` 与展开内容同源。
- **Task Center 的 Job 详情按层级返回，捕获型浮层的焦点恢复统一。** 从 Quick Tasks 或
  完整 Task Center 打开 Job **状态详情**后，`Esc` 返回同一个 Task Center 实例（保留
  选中行、滚动、过滤、搜索与展开状态），再按一次才回到编辑器；能定位子会话的 subagent
  作业仍直接打开子会话 transcript。浮层关闭后被恢复的下层捕获型浮层重新取得键盘焦点
  与焦点席位，`nonCapturing` 提示浮层不自动夺焦也不压住同级浮层；Question / Save
  Location 结束与 fullscreen 切换只做内部恢复，保留当前逻辑层级、可见性与焦点意图
  以及前置顺序。
- **`/fork` 与 `/rewind` 采用 DSH 官方 Host 分支语义。** Host 负责完成回合截断、子会话
  身份、谱系、工作区和模型/预设组合；Direct 与 Remote 路径保持同一语义。运行中的
  `/fork` 在派生请求提交时确定截断点，不再等待旧回合结束；导航被后续操作取代时，已发布
  的子会话仍可在会话列表中打开。官方 Host fork 无法表达空前缀子会话，因此首个用户回合
  不再提供 rewind。
- **工作区归属现在与 Web 端共享。** TUI 配置挂载官方 workspace 服务；对已归属某个
  工作区的会话执行 `/fork` 时，子会话加入同一工作区，Web 端会把它显示在该工作区下。

### 修复

- **折叠 Think 预览不再冻结在第一行。** 无论流式还是结算，Think 槽都读取有界推理尾部的最新逻辑行：流式时窗口贴右缘跟随最新 token，结算后显示最新逻辑行的开头截断（此前多行推理永远显示第一行，流式时 UI 看起来像卡住）。Focus 与 Compact 共用同一预览实现（新增共享的 compact-process-preview 权威模块）。
- **恢复旧会话时，来源信息缺失或损坏的注入上下文不再让整个会话折叠崩溃。** 当历史日志记录了空/非对象的上下文来源时，该行安全降级为独立的通用 Context；未知或未来版本的上下文形式不会被误判为环境类注入，也不会凭空生成摘要或发送者。
- **Ctrl+F 全文搜索现在按“命中位置”工作，而不是按卡片。** `N/M` 统计和 `↑`/`↓`
  逐个经过同一张卡片里的每一次出现。所有可见命中都会以弱样式标出；当前命中只有
  在能证明“语义 occurrence 与渲染 occurrence 对应”时才用最强样式，否则只把它定位
  到来源区域（不做强高亮，避免标错命中）。全屏下同样按此定位，不再滚到窗口底部。
- **关闭搜索会保留当前浏览位置和可表示的展开。** `Esc` 或再次按搜索键关闭时不再跳回
  打开搜索前的窗口；当前结果为显示命中而临时打开、且已有正常用户 disclosure owner 的
  卡片/Thought/PTC 路径/Workflow Run 或 Phase 会继续展开。搜索高亮、搜索专用临时行、
  无 durable owner 的展示以及搜索期间明确折叠的内容仍会清除；`Ctrl+End` 仍明确返回最新位置。
- **切换会话时不再残留上一次搜索的当前命中。** 新会话不会继承旧会话的搜索高亮或
  临时展开。

- **TUI 启动失败不再被静默当作可选插件失败。** 启动提交就绪但 `tui-app` 从未挂载时，
  打印明确错误并**以非零状态退出**，不再出现「告警 + 成功 + 进程仍驻留」的假成功。
- **preset 选择可见性跟随部署策略。** 部署把 `modeSelectionEnabled` 设为 `false` 时，
  `/preset` 不再出现在斜杠候选与 `/help` 中，直接输入仍按官方策略拒绝；roster 不可用
  时保持原展示。
- **全屏历史滚动位置不再被拉回尾部。** 队列面板增删、其他 chrome 变化或终端 resize
  改变 viewport 高度时，已经滚离实时尾部的视图保持原位置；只有显式回到底部才恢复
  跟随。

### 兼容性

- **PTC / workflow runtime 对齐官方组合。** `ptc` preset 通过官方 `ptc-runtime`
  行获得 PTC 运行时，TUI 不再插入已退休的 `code-runtime-worker-thread` 行，host 平面
  的 workflow 行也对齐到官方 `workflow-ptc`。本版本的 DSH peer floor 为
  `>=0.1.7-rc.1`，低于该 floor 的 runtime 会在启动时收到配对 TUI 线与精确 npm
  升级目标的提示。

> **已知限制：** 当前生产默认后端仍为 Direct；remote attach 暂不支持。

## [0.4.7-alpha.2] - 2026-09-18

### 安装与版本对应

本版本把 `next` npm 线的 DSH 兼容目标推进到 `0.1.6-alpha.2`（peer floor
`>=0.1.6-alpha.2`）；安装 DSH 时需要显式允许其原生安装脚本：

```sh
npm install -g --allow-scripts=@deepseek-ai/dsh-subprocess-local,koffi,node-pty,@google/genai,protobufjs,fs-ext @deepseek-ai/dsh@0.1.6-alpha.2
dsh plugin --profile pi-tui -- add @xmoon76/dsh-pi-tui@0.4.7-alpha.2
dsh --profile pi-tui
```

仍需保留旧版 DSH 的用户，请安装与该 runtime 配对的 TUI 线：
`@deepseek-ai/dsh@0.1.6-alpha.1` 使用 `@xmoon76/dsh-pi-tui@0.4.7-alpha.1`，
`@deepseek-ai/dsh@0.1.5-rc.2` 使用 `@xmoon76/dsh-pi-tui@0.4.6`。

### 改进

- **DSH 兼容目标推进到 `0.1.6-alpha.2`。** Client Session 生命周期改为官方的显式引用持有语义（`retain` / `release`），因此 runtime peer floor 升至 `>=0.1.6-alpha.2`。仍在 `0.1.6-alpha.1` 的 Harness 会在启动时收到可执行的升级提示（也可继续使用已发布的 `0.4.7-alpha.1` TUI 线）。
- **待处理输入改为读取官方持久 inbox projection。** 排队/steering 行不再依赖会话内瞬时队列快照，重连或重启后仍可恢复；被其他 DSH 实例或上下文占用 writer 时会给出可执行的退出指引，而不是内部诊断信息。
- **`/fork` 与 `/rewind` 采用 DSH 官方 Host 分支语义。** Host 负责完成回合截断、子会话身份、谱系、工作区和模型/预设组合；Direct 与 Remote 路径保持同一语义。
- **运行中的 `/fork` 在派生请求提交时确定截断点。** 不再等待旧回合结束；导航被后续操作取代时，已发布的子会话仍可在会话列表中打开。
- **工作区归属现在与 Web 端共享。** TUI 配置挂载官方 workspace 服务；对已归属某个工作区的会话执行 `/fork` 时，子会话加入同一工作区，Web 端会把它显示在该工作区下。
- **首个用户回合不再提供 rewind。** 官方 Host fork 无法表达空前缀子会话。
- **超长用户消息现在可以双向收起。** 全屏下展开后的消息尾部新增 `▴ Collapse · …`
  控件，点击即可收回（不再只能依赖 `Ctrl+O`）；`steering…` 阶段的长输入也按同一套
  视觉行规则折叠，状态行始终可见。折叠/展开会保持视口：跟随最新时继续
  跟随，历史浏览时停留在同一条语义行。该尾部控件只出现在全屏，且不会被复制进剪贴板；
  regular 仍由 `Ctrl+O` 收起，不会向 scrollback 注入可被终端原生框选复制的文案。

## [0.4.7-alpha.1] - 2026-09-17

### 安装与版本对应

本版本把 `next` npm 线的 DSH 兼容目标推进到 `0.1.6-alpha.1`（peer floor
`>=0.1.6-alpha.1`）；安装 DSH 时需要显式允许其原生安装脚本：

```sh
npm install -g --allow-scripts=@deepseek-ai/dsh-subprocess-local,koffi,node-pty,@google/genai,protobufjs,fs-ext @deepseek-ai/dsh@0.1.6-alpha.1
dsh plugin --profile pi-tui -- add @xmoon76/dsh-pi-tui@0.4.7-alpha.1
dsh --profile pi-tui
```

继续使用旧版 DSH `0.1.5-rc.1`/`0.1.5-rc.2` 的用户请留在稳定版
`@xmoon76/dsh-pi-tui@0.4.6`；更旧的 DSH `0.1.1-rc.1`/`rc.2` 使用
`@xmoon76/dsh-pi-tui@0.3`。

### 新增

- **超长用户消息默认折叠。** 纯文本 Prompt 超过 10 个终端视觉行时，只显示开头 4 行、
  一条 `── N rows compacted · … to expand ──` 提示和结尾 3 行，让尾部说明保持可见；
  `Ctrl+O` 展开并收回最近 3 个用户回合内的超长 Prompt，全屏下也可点击提示行或搜索
  命中展开单条。折叠按当前宽度换行后的视觉行判断（CJK / emoji 按真实占位），resize
  后重新计算。已知限制：搜索跳转只展开命中所在的整条消息，不会把视口定位到命中那
  一行。
- **全屏 `↓ Latest` 提示。** 全屏 Transcript 一旦离开实时尾部（手动上滚或浏览
  history 窗口），底部出现可点击的 `↓ Latest · <快捷键>`；点击与 `Ctrl+End` 语义
  相同，直接回到全局 latest，回到尾部后提示自动消失。
- **`/model` 改为即时打开的可搜索模型面板。** 输入 `/model` 后立即显示
  `Loading models…`，目录加载完成后原地填充；provider 仅作分组，一次搜索覆盖
  provider/model 的名称与 id；reasoning 模型按 `Enter` 进入同一行的行内 effort 编辑
  （`←→` 调整、`Enter` 提交、`Esc` 返回）。DSH 的 session / 全局默认模型语义不变。
- **`/settings` 的 “Subagent allowed models” 改为可搜索分组列表。** `Enter` 直接
  增删允许路由；官方整段写入、last-route 保护、写入串行与失败回滚语义不变。
- **Job 详情浮层有独立的底部操作提示。** 运行中的 Job 显示 `S stop · Esc back`；
  任务结束后 Stop 提示消失且该键失效；`Esc back` 在长内容、短终端或窄屏下始终可见。
- **已接受但未落地的输入保持可见。** 提交的 steering / 排队输入在 queue pane 或会话
  尾部显示本地回显，直到权威 transcript 落地才退场；回显与权威消息按请求 id 关联，
  不依赖文本匹配。

### 改进

- **Quick Tasks 收敛为纯导航。** Footer `↓` 打开的 Quick Tasks 只响应方向键、`Tab`、
  `Enter` 和 `Esc`，其余按键一律 no-op（`S` / `/` / `T` 不再触发停止确认、搜索或
  视图切换）；`N` / `Shift+N` 与 Quick 的 `T` 进入完整视图已改为底部 “Open Task
  Center” 行 + `Enter`，完整 Task Center 新增 `Shift+Tab` 反向遍历类型过滤。
- **被中断的 parked steering 准确呈现并给出恢复路径。** turn 被 Interrupted 后，仍在
  inbox 的 steering 行显示 `waiting for next turn…`，并在下一次普通消息唤醒时按官方
  语义消费；此时空的 Ctrl+S 会给出提示而不是静默无操作。
- **Focus 头部显示真实执行状态。** 未完成 turn 显示 `Working`、
  `Waiting for approval · 12s` 或 `Waiting for input · 12s`，完成后显示 `Turn complete`；
  等待用户的时间不计入运行时长。
- **Focus compact 工具行改为工具身份 + 官方描述。** 前台 Bash 显示
  `Bash · <description>`，后台卡片显示 `<工具名> · <content 描述>`；未知的自定义工具
  保留原始名字，完整命令仍保留在展开后的 tool card 中。
- **折叠 Thinking 预览追随推理尾部。** 运行中的 compact Thinking 单行始终显示最新
  token（超宽时从左侧裁掉），只由真实 reasoning delta 驱动；settled 仍从行首显示。
- **短屏全屏下 Todo 首次展开 3 项。** 终端行数 ≤16 时 compact Todo 面板显示 3 项
  （普通终端仍为 5 项），缩放时按当前高度重新推导。
- **全屏拖选与 `/copy` 统一 clipboard policy。** 二者同时尝试 terminal OSC 52 与本机
  helper 两条通道，helper 成功不再阻断 OSC 52；修复远端（如 ORCA/xterm.js）下选择被
  复制到远端主机剪贴板、本地粘贴不到的问题。
- **文件 edit/write diff 卡片对齐 DSH 0.1.6 的边界化上下文 diff。** 共享上下文行不再
  被误报为增删，大文件中的稀疏改动保持精确；只有超出官方边界化 edit search（每个
  fragment 256 次 edit）才退化为粗粒度替换，折叠处的 `+N/-M` 与展开内容同源。
- **Task Center 的 Job 详情按层级返回，捕获型浮层的焦点恢复统一。** 从 Quick Tasks 或
  完整 Task Center 打开 Job **状态详情**后，`Esc` 返回同一个 Task Center 实例（保留
  选中行、滚动、过滤、搜索与展开状态），再按一次才回到编辑器；能定位子会话的 subagent
  作业仍直接打开子会话 transcript。浮层关闭后被恢复的下层捕获型浮层重新取得键盘焦点
  与焦点席位，`nonCapturing` 提示浮层不自动夺焦也不压住同级浮层；Question / Save
  Location 结束与 fullscreen 切换只做内部恢复，保留当前逻辑层级、可见性与焦点意图
  以及前置顺序。

### 修复

- **TUI 启动失败不再被静默当作可选插件失败。** 启动提交就绪但 `tui-app` 从未挂载时，
  打印明确错误并**以非零状态退出**，不再出现「告警 + 成功 + 进程仍驻留」的假成功。
- **preset 选择可见性跟随部署策略。** 部署把 `modeSelectionEnabled` 设为 `false` 时，
  `/preset` 不再出现在斜杠候选与 `/help` 中，直接输入仍按官方策略拒绝；roster 不可用
  时保持原展示。
- **全屏历史滚动位置不再被拉回尾部。** 队列面板增删、其他 chrome 变化或终端 resize
  改变 viewport 高度时，已经滚离实时尾部的视图保持原位置；只有显式回到底部才恢复
  跟随。

### 兼容性

- **PTC / workflow runtime 对齐官方 0.1.6 组合。** `ptc` preset 通过官方 `ptc-runtime`
  行获得 PTC 运行时，TUI 不再插入已退休的 `code-runtime-worker-thread` 行，host 平面
  的 workflow 行也对齐到官方 `workflow-ptc`。

> **已知限制：** 当前生产默认后端仍为 Direct；remote attach 暂不支持。

## [0.4.6] - 2026-09-13

### 安装与版本对应

本稳定版与 0.4.5 使用相同的 DSH 兼容范围：最低兼容 DSH `0.1.5-rc.1`，同时兼容
`0.1.5-rc.2`。推荐安装 rc.2；安装 DSH 时需要显式允许其原生安装脚本：

```sh
npm install -g --allow-scripts=@deepseek-ai/dsh-subprocess-local,koffi,node-pty,@google/genai,protobufjs,fs-ext @deepseek-ai/dsh@0.1.5-rc.2
dsh plugin --profile pi-tui -- add @xmoon76/dsh-pi-tui@0.4.6
dsh --profile pi-tui
```

不要把本版本与历史 DSH `0.1.3-alpha.2` 线混用。仍需保留旧版 DSH 的用户，
请安装对应的历史 TUI 线：DSH `0.1.2-rc.1` 使用
`@xmoon76/dsh-pi-tui@0.4.1`，DSH `0.1.3-alpha.2` 使用
`@xmoon76/dsh-pi-tui@0.4.3-alpha.2`，更旧的 DSH `0.1.1-rc.1`/`rc.2`
使用 `@xmoon76/dsh-pi-tui@0.3`。

### 新增

- **显式交付文件呈现。** `present` 工具卡现在以人类可读的文件列表显示，最终回答尾部会汇总实际交付的路径与描述，并在折叠视图中保持紧凑。

### 修复

- **Focus 实时呈现高度与滚动稳定性。** 流式 Markdown 内容在展开 Focus 中增高或收缩时，不再因临时高度变化造成视口抖动；历史内容更新、工具准备/完成以及 Focus/fullscreen 切换会正确释放旧的高度基线，并保留用户主动滚动位置。

> **已知限制：** 当前生产默认后端仍为 Direct；remote attach 暂不支持。

## [0.4.5] - 2026-09-11

### 安装与版本对应

本稳定版最低兼容 DSH `0.1.5-rc.1`，同时兼容 `0.1.5-rc.2`。推荐安装
rc.2；安装 DSH 时需要显式允许其原生安装脚本：

```sh
npm install -g --allow-scripts=@deepseek-ai/dsh-subprocess-local,koffi,node-pty,@google/genai,protobufjs,fs-ext @deepseek-ai/dsh@0.1.5-rc.2
dsh plugin --profile pi-tui -- add @xmoon76/dsh-pi-tui@0.4.5
dsh --profile pi-tui
```

不要把本版本与历史 DSH `0.1.3-alpha.2` 线混用。仍需保留旧版 DSH 的用户，
请安装对应的历史 TUI 线：DSH `0.1.2-rc.1` 使用
`@xmoon76/dsh-pi-tui@0.4.1`，DSH `0.1.3-alpha.2` 使用
`@xmoon76/dsh-pi-tui@0.4.3-alpha.2`，更旧的 DSH `0.1.1-rc.1`/`rc.2`
使用 `@xmoon76/dsh-pi-tui@0.3`。

### 新增

- **PTC / `run_code` 嵌套工具树。** `run_code` 内的子调用现在会作为递归树显示在
  根 Code 卡片下，不再散落成顶层工具行；Focus、`/search` 和 Markdown 导出也会
  保留嵌套关系，并显示紧凑的活跃子调用提示。
- **会话呈现对齐 DSH Session 语义（兼容 V2/V3 持久化代）。** 实时回答、工具结果、
  Thinking 与冷恢复会话的显示更加一致；Focus、Transcript 和 Stats 不再把瞬态流内容重复展示。
- **`/search` 收敛进会话浏览器。** `/sessions`、`/resume` 与 `/search` 共用同一个
  全局搜索视图，同时匹配会话元数据和内容；早期会话也能被找到，内容搜索不可用时
  仍可用元数据筛选，浏览器不会关闭。
- **统一附件摄取。** `@` 提及、`/image` 参数与粘贴内容现在共享一条附件流水线，
  图片、普通文件、占位符和草稿提交的行为保持一致。
- **草稿中补全内联 `/skill` 引用。** `/名称` token 可从 detached skill 目录补全；
  接受后只插入引用，最终普通提问再由 Host 注入识别出的 skill。
- **Workflow 可扩展 UI。** Run/Phase 卡片在小规模运行中展示成员，在大规模运行中展示
  聚合摘要、异常预览和可筛选的 Task Viewer；completed、cancelled 与 interrupted
  状态也有明确的展示。
- **Workflow 生命周期/模型对齐 DSH alpha.2。** Workflow 保留完整运行与成员状态，
  冷回放、实时记录、搜索和 `/transcript` 使用同一套结果。
- **`/export` 现在保存完整 Session 归档。** 导出包含子代理与附件，并生成可恢复的完整
  Session 文件；旧的单日志 JSONL 导出已移除。
- **新增 `/transcript` 命令。** 将当前 Session 保存为可读的 Markdown 对话记录到 Client 本地目录,与 `/export` 相同的无参数/保存位置交互。
- **Welcome Card 视觉重构。** 首屏欢迎卡引入原创圆润鲸鱼 ASCII mascot(5 种变体,每次启动随机一个),按终端宽度使用三档响应式布局:72 列以上鲸鱼与 session facts 左右并排,24～71 列鲸鱼居中、facts 在下,24 列以下切换为紧凑文本布局(🐋 标题)。鲸鱼保留 cyan → blue 品牌渐变,不随主题切换改色;facts 继续完整显示(长值 wrap、不截断),idle 邀请、`setWelcomeCard()` 契约、fullscreen 滚动/锚点/点击映射均保持不变。

### 变更

- **内置 Footer 默认布局更新。** 未自定义 Footer 的默认 statusline 现在是两行:第一行左侧为权限、Model、Tasks、目录、分支与扩展条目,右侧为 Plan 状态和 Focus Mode;第二行左侧为 token 用量、cache 命中、TTFB、吞吐与 turn/step 计数(stats-line 的语义拆解),右侧为完整 Context 用量(`已用/窗口 (百分比)`)。已保存自定义 `footerLayout` 的用户不受影响。

### 改进

- **流式工具准备 UX 增强。** 准备卡片在块结束前的身份迁移更稳：延迟到达的
  名称保留有界前缀，空 id 在 block 结束时迁移到权威 id，并行预览独立累计
  字节与摘要。
- **内容块呈现完善。** 打开中的不透明 assistant 块立即渲染（不再等流结束），
  pending final 有栅栏防护，过期确认的 assistant 预览会刷新；continuable
  子代理查看器保留查看历史。
- **命令与普通输入按"整行"判定，不再按命令名判定。** DSH 的命令判定表
  （`CommandDescriptor.input`）区分两类命令：`leadingInput` 命令（如 `/goal`）把参数一起当作调用，
  无参数命令（如 `/compact`）只有**裸命令**才是调用。此前只要名字出现在命令表里，整行就会走命令
  通道——`/compact 任意内容` 会被当成命令执行，运行中也不跟随 queue/steer 策略，带图片时还会被按
  命令附件规则拒绝。现在这类"带参数的无参数命令"与普通提示完全一致：跟随忙碌策略（queue/steer、
  Ctrl+Enter 取反），图片作为多模态提示进入模型；而 `/compact`、`/goal <objective>`、`/plan <message>`
  等真正的调用仍然走命令通道，附件规则也只在"这一行确实被命令接管"时生效。
- **`!`/`!!` 本地 shell 行不再把占位符带进 shell。** 本地 shell 本来就不 admit/consume 草稿，`!echo [image #1]`
  会把占位符当普通 shell 参数执行、图片留在 store 里。现在与其它本地命令一致：直接拒绝，并把草稿（含附件）退回。
- **命令附件按命令自身的声明处理。** 只有 descriptor 声明了 `input.attachments` 的命令才允许带附件调用；
  其余命令在派发前直接拒绝（`/<name> does not accept attachments; remove them first`），不再把"只有占位符、
  没有内容"的行交给 host。声明过的命令会在 host 命令调用上收到编码后的图片附件；命令提交**只在 handler
  成功后才 consume 附件**——失败的命令会连同附件一起还原草稿。文件附件对命令一律拒绝（host 需要上传
  receipt，本 client 尚无该通道）。skill 调用不受影响：显式 `/skill <name> [image #1]` 与 skill wrapper
  仍属 agent-facing，图片随投递的 prompt 进入模型，而不是走命令通道。策略按**最终 authority** 复核：
  未知的 `/name [image #1]` 若其命令在 session 建立后才出现（session 级 host 命令），会在 session 解析后
  再判一次——未声明的命令会被拒绝，而不是带着空 payload 执行并把草稿 consume 掉。
- **带附件的 `/name args` 行不再被当成 client 命令。** client 命令 contribution 只 claim **裸 `/name`**，
  所以 `/deploy [image #1]` 这类带参数（附件必然引入参数）的行本来就**不是** contribution 调用：它作为
  普通多模态提交进入模型，插件 handler 不执行、也不会再报 "local command" 附件拒绝。
- **deferred start 期间插件重载不会串代执行。** 首次输入触发的 session 解析过程中，如果该 contribution
  被卸载/重载（即使 owner 与 id 相同），已提交的命令**不会**执行新一代的 handler，也**不会**降级成模型
  prompt：提交被中止、提示 `/<name> is no longer available`，草稿还原后可直接重试。
- **Ctrl+Enter 与 Web 提交语义对齐。** 运行中按 Ctrl+Enter 现在取"忙碌提交行为"的**相反值**：默认
  `busyEnter=queue` 时它 steer，`busyEnter=steer` 时它入队（空闲时一律入队）。旧的
  `app.input.queue` 动作保留为 deprecated、无默认键，已有自定义绑定仍然是"入队"，不会被悄悄改成
  相反行为；新的 `app.input.submitAccelerated` 独立拥有 Ctrl+Enter。

- **吞吐统计口径统一。** Footer 的 tok/s 现在按可观察到的 decode 输出 token 与对应观测时间窗计算；burst samples 不再与完整 LLM wall time 或其它阶段计数混合。
- **Focus 中的 steer 时间线更可靠。** 早到、迟到以及时间戳相同的 steer/answer 事件会按可证明的边界处理，跨 steer 的回答不会被错误吞掉或重复显示。

### 修复

- **过期的命令 handle 不再删除新一代注册。** handle 只代表**一次**注册：重复或迟到的 `dispose()`（HMR 重载后才到达的 fiber cleanup）不会删掉同 id 的新 contribution，也不会误清新一代的健康记录。
- **文本输入态的键盘所有权修正。** 自由输入编辑不再被父层抢走行编辑键：Question 的“Type something.”自由输入里 `←/→` 现在是文本光标（此前会误提交或翻页），`Home/End/Ctrl+A/E/B/F/Delete` 等编辑键统一进入共享输入。无选项的纯文本问题改为明确的两层状态：编辑层里 `←/→` 编辑文本、`↵` 提交、`Esc/Ctrl+C` 只退出编辑回到导航层，导航层里 `↵` 重新进入编辑、`←/→` 翻题（或跳过）、`Esc/Ctrl+C` 才取消整个流程（此前按 Esc 会把这类问题困在无法重新编辑的半死状态，或直接取消整个提问）。Question 编辑态与 Task Center 搜索态的底部提示改为只描述当前模式真实行为（不再宣传 `↑↓ select` / `A active/all` 等列表动作）。Transcript 搜索现在可用 Esc 或 Ctrl+C 关闭（`app.transcript.search.close` 默认键扩充，Ctrl+C 此前被搜索输入框吞掉），并在输入框下显示 `↵ next · ⇧↵ prev · esc/ctrl+c close` 指引。`/keybindings` 的搜索框改为共享 Input 渲染：支持光标移动/Home/End/删除/词移动等完整行编辑，提示随查询是否为空在 `Esc: clear` 与 `Esc: close` 间切换。
- **退出时完整回收 Direct 会话。** 退出 TUI 时，主 Agent、continuable subagent 与 Agent 作用域后台任务现在按固定顺序回收：取消主 Agent 并等待静默 → 排空 continuable 后代 → 最终持久化 flush → 释放 AgentHandle。此前退出后进程可能残留约 5 分钟（continuable subagent 仍存活）；现在退出在数秒内完成，且诊断日志能区分 surface 关闭、Host 回收与 launcher 退出。会话切换（/new、/fork、rewind、/sessions）提交后也会回收旧 owner 的 continuable 后代。
- **展示细节修正。** diff 展示对齐官方语义（折叠的多 hunk 有界、编辑 header 与结果 parity 保留）；`@` 文件补全保留完整路径，marquee 提示路由与宿主清理修正；fork/rewind 后模型选择引用保留；Focus thought 后的非用户回合 steer 保留，并区分 opening steer 与回合中途输入；assistant 工具结果展示在呈现流水线后保持不变。
- **会话打开与切换更稳健。** 打开/切换会话（/new、/resume、fork、rewind、/sessions）期间不再丢状态：新会话加载完成前旧会话保持可见可用，新会话初始化失败也不会卡死表面（重试仍能正常打开）；切换期间旧 Agent 保持写入权威直到新会话接管；迟到的 assistant 流片段按官方语义归位，不再产生残缺或悬空的块。

### 兼容性

- **客户端命令 contribution 改为"仅裸命令"调用（破坏性）。** 对齐 DSH `matchEnter`：contribution 是
  斜杠**菜单项**，只 claim **裸 `/name`**；`/name args` 不是调用——它作为普通提交进入模型（跟随忙碌
  策略、附件照常投递），插件的 handler 完全不执行。此前 `/deploy prod` 会执行插件 handler。需要参数的
  插件应在裸命令里自行打开面板/选择器，或把该能力做成模型可用的工具。
- **扩展 API 版本升到 2（破坏性）。** `api().apiVersion` 现在返回 `2`：下面的插件命令 contribution
  契约对 STABLE 面是破坏性变更（移除 `execution`/`argumentProvider`、`handler` 变为必填）；`1` 仍是
  M0–M3 基础版，插件可据此区分两套 schema。仍声明旧 v1 shape 的插件会在注册时**直接报错**，不会
  被静默重新解释。
- **插件命令 contribution 对齐 DSH 客户端命令模型（破坏性）。** `execution: 'local' | 'submission'`
  已**移除**：contribution 就是"客户端自有的命令"（必有 `handler`，无 host descriptor），会进入 `/`
  命令菜单并本地执行、永不 steer；名字与当前 host catalog 冲突时**候选合成整体失败**（不安装任何菜单
  行、记录扩展健康并在界面提示一次，提示中列出该轮全部冲突的 contribution），host 命令始终保留自己的 claim，**绝不会被降级成模型 prompt**。
  用于广告 prompt 型名字的 `submission` 请直接不要注册 contribution（未 claim 的 `/name args` 本来就
  是 prompt，发现渠道是 host 侧 skill）。`sessionless: true` 表示可在没有 session 时执行；默认
  `false` 会先解析/创建 session 再执行。与 **session 级 host catalog 同名**属于合成期冲突：整轮候选
  合成失败（对齐上游 `source-failed`，该 source 的命令行全部撤下，直到下一次成功合成），但 host claim
  已先行刷新，输入归属不受影响，冲突记录在该 contribution 的健康上并按 identity/失败代次提示一次（提示列出该轮全部冲突）；
  TUI 静态命令名冲突则在注册时直接抛错。另外从未接线的 `argumentProvider` 字段一并移除（请用
  `registerAutocomplete`）。
- **保留 standalone composition caller 的 `ModelSelectionRef` 兼容性。** 根导出的
  `composeAgent(ctx, ref)` 形式继续可用，返回的 setup 会安装调用方持有的 selection，
  无需 Agent；Direct runner 继续使用显式 Agent-local installer 形式。

> **已知限制：** 当前生产默认后端仍为 Direct；remote attach 暂不支持。

## [0.4.3-alpha.2] - 2026-09-08

### 安装与版本对应

当前预发布线建议按以下顺序安装，先安装匹配的 DSH，再将 TUI bundle 加入
profile：

```sh
npm install -g @deepseek-ai/dsh@0.1.3-alpha.2
dsh plugin --profile pi-tui -- add @xmoon76/dsh-pi-tui@0.4.3-alpha.2
dsh --profile pi-tui
```

需要保留旧 DSH 的用户按下列对应固定 TUI 版本：`0.1.1-rc.2` 用
`@xmoon76/dsh-pi-tui@0.3`；`0.1.2-alpha.2`/`alpha.3` 用
`@xmoon76/dsh-pi-tui@0.4.0-alpha.1`；`0.1.2-alpha.4`/`alpha.5` 用
`@xmoon76/dsh-pi-tui@0.4.0-alpha.2`；`0.1.2-rc.1` 用
`@xmoon76/dsh-pi-tui@0.4.1`。完整版本矩阵和更新/卸载命令见 README 的
「安装到 DSH Profile」。

### 新增

- **PTC / `run_code` 嵌套工具树。** `run_code` 程序内派发的子调用现在作为
  递归子调用树挂在根 Code 卡片下：完整身份链（`subCallId`/`parentCallId`/
  `rootCallId`）支持孙级拓扑；未知父级的孤儿 start/settle 事实先私有暂存，
  父级出现时挂接，绝不提升为顶层 surface 行。子调用树与 Focus、展示与搜索
  等表面对齐：折叠 Focus 中 `run_code` 仍是正式 Tool 槽，并附加紧凑的活跃
  子调用提示（如 `Bash running` / `Bash ×2 running` / `Bash +1 running`，
  带宽度降级）；`/search` 语料递归包含子调用（命中定位到根 Code 卡）；
  markdown 导出保留嵌套输出。
- **会话呈现对齐 DSH v2 语义。** Direct 适配器按官方语义摄取
  `agent/assistant-stream` 实时帧（完成回合栅栏、修订间隔重同步），
  Transcript/Focus/Stats 折叠瞬态平面；冷回放从 assistant/message block
  恢复 thinking；移除旧的 durable assistant/chunk 私有路径。
- **`/search` 收敛进会话浏览器。** `/sessions`、`/resume` 与 `/search` 现在共用
  同一个会话浏览器：输入查询后进入全局搜索结果视图（本地元数据匹配 ∪ 内容
  匹配），不再按工作区裁剪搜索结果；命中片段直接显示在对应会话行上；内容搜索
  不可用或失败时，本地元数据筛选照常工作，浏览器不会关闭。
- **会话内容搜索对齐 DSH 官方语义。** Direct 适配器改用
  `sessionQuery.searchSessions()`（与 DSH master `ApiSessionList.search()`
  一致：可见性授权、去重、游标翻页、20 条结果窗口），移除了旧的“最新 100 个
  会话 + filterEvents”私有搜索规则——很早创建的会话中的匹配现在也能被找到。
- **统一附件摄取。** `@` 提及、`/image` 参数与粘贴内容走同一条附件 intake
  流水线：有界签名探测区分图片与普通文件，普通文件保留元数据并在提交时
  流式送入；占位与草稿提交行为一致化。
- **草稿中补全内联 `/skill` 引用。** 提示模式草稿中空白边界的 `/名称`
  token 现在按 detached 的人类 skill 目录补全；接受时插入字面引用而不提交，
  最终普通提问由 Host 的 `dsh-tool-skill` pre-step 注入所有已识别 skill。

### 改进

- **流式工具准备 UX 增强。** 准备卡片在块结束前的身份迁移更稳：延迟到达的
  名称保留有界前缀，空 id 在 block 结束时迁移到权威 id，并行预览独立累计
  字节与摘要。
- **内容块呈现完善。** 打开中的不透明 assistant 块立即渲染（不再等流
  结束），pending final 有栅栏防护，过期确认的 assistant 预览会刷新；
  continuable 子代理查看器保留查看历史。

### 修复

- **过期的命令 handle 不再删除新一代注册。** handle 只代表**一次**注册：重复或迟到的 `dispose()`（HMR 重载后
  才到达的 fiber cleanup）不会删掉同 id 的新 contribution，也不会误清新一代的健康记录。
- **文本输入态的键盘所有权修正。** 自由输入编辑不再被父层抢走行编辑键:
  Question 的“Type something.”自由输入里 `←/→` 现在是文本光标(此前会误
  提交或翻页),`Home/End/Ctrl+A/E/B/F/Delete` 等编辑键统一进入共享输入;
  无选项的纯文本问题改为明确的两层状态:编辑层里 `←/→` 编辑文本、`↵` 提交、
  `Esc/Ctrl+C` 只退出编辑回到导航层,导航层里 `↵` 重新进入编辑、`←/→` 翻题
  (或跳过)、`Esc/Ctrl+C` 才取消整个流程(此前按 Esc 会把这类问题困在无法
  重新编辑的半死状态,或直接取消整个提问);Question 编辑态与 Task Center
  搜索态的底部提示改为只描述当前模式真实行为(不再宣传 `↑↓ select` /
  `A active/all` 等列表动作)。Transcript 搜索现在可用 Esc 或 Ctrl+C 关闭
  (`app.transcript.search.close` 默认键扩充,Ctrl+C 此前被搜索输入框吞掉),
  并在输入框下显示 `↵ next · ⇧↵ prev · esc/ctrl+c close` 指引。
  `/keybindings` 的搜索框改为共享 Input 渲染:支持光标移动/Home/End/删除/
  词移动等完整行编辑,提示随查询是否为空在 `Esc: clear` 与 `Esc: close` 间
  切换。
- **退出时完整回收 Direct 会话。** 退出 TUI 时,主 Agent、continuable
  subagent 与 Agent 作用域后台任务现在按固定顺序回收:取消主 Agent 并等待
  静默 → 排空 continuable 后代 → 最终持久化 flush → 释放 AgentHandle。
  此前退出后进程可能残留约 5 分钟(continuable subagent 仍存活);现在
  退出在数秒内完成,且诊断日志能区分 surface 关闭、Host 回收与 launcher
  退出三个阶段。会话切换(/new、/fork、rewind、/sessions)提交后也会
  回收旧 owner 的 continuable 后代。
- **展示细节修正。** diff 展示对齐官方语义（折叠的多 hunk 有界、编辑
  header 与结果 parity 保留）；`@` 文件补全保留完整路径，marquee 提示
  路由与宿主清理修正；fork/rewind 后模型选择引用保留；Focus thought 后
  的非用户回合 steer 保留，并区分 opening steer 与回合中途输入；
  assistant 工具结果展示在呈现流水线后保持不变。
- **会话打开与切换更稳健。** 打开/切换会话（/new、/resume、fork、rewind、
  /sessions）期间不再丢状态：新会话加载完成前旧会话保持可见可用，新会话
  初始化失败也不会卡死表面（重试仍能正常打开）；切换期间旧 Agent 保持
  写入权威直到新会话接管；迟到的 assistant 流片段按官方语义归位，不再
  产生残缺或悬空的块。

### 兼容性

- **`next` 线要求 DeepSeek Harness `0.1.3-alpha.2` 或更高版本。** 旧 runtime
  的启动提示现在给出精确的 npm 升级命令
  （`npm install -g @deepseek-ai/dsh@0.1.3-alpha.2`），不再引用未发布的
  master source baseline。
- **本次已按精确的 npm `0.1.3-alpha.2` family 验证。** peer floor 为
  `>=0.1.3-alpha.2`，开发/测试依赖与冻结 lockfile 解析到该精确 family；
  兼容性与 preset/边界 smoke 直接对 registry 上的该 family 运行。

> **已知限制：** 当前生产默认后端仍为 Direct；remote attach 暂不支持。

## [0.4.1] - 2026-09-04

### 安装与版本对应

当前稳定版建议按以下顺序安装，先安装匹配的 DSH，再将 TUI bundle 加入
profile：

```sh
npm install -g @deepseek-ai/dsh@0.1.2-rc.1
dsh plugin --profile pi-tui -- add @xmoon76/dsh-pi-tui@0.4.1
dsh --profile pi-tui
```

需要保留 DSH `0.1.1-rc.2` 的用户应改用 `@xmoon76/dsh-pi-tui@0.3`。完整版本
矩阵和更新/卸载命令见 README 的「安装到 DSH Profile」。

### 新增

- **流式工具准备卡片。** 工具调用在准备阶段即可显示实时卡片；Focus 视图
  同步显示准备中的工具摘要，并在工具名称延迟到达时保持稳定位置。

### 改进

- **Focus 准备状态投影。** 普通视图、Focus 展开视图和不同 viewer 之间切换时，
  准备中的工具状态保持正确顺序；block 结束后会迁移到正式工具卡片或安全清理。
- **统一键盘退出确认。** Ctrl+C/Ctrl+D 等内置退出入口使用同一按键二次确认，
  避免不同按键交叉确认；非空编辑器中的 Ctrl+D 仍保持 forward-delete，自定义退出
  键映射不受影响。

### 修复

- 修正流式工具准备标识在 block 结束和 viewer 切换期间的迁移，避免卡片重复、
  错位或被迟到事件错误清理。
- 修正退出确认提示与编辑器/命令 surface 的按键路由，窄终端下仍保留必要提示。

### 兼容性

- **继续使用 DSH `0.1.2-rc.1`。** 0.4.1 仍声明支持范围
  `>=0.1.2-rc.1`；需要保留 DSH `0.1.1-rc.2` 的用户应使用
  `@xmoon76/dsh-pi-tui@0.3`。
- 0.4.1 沿用 0.4 线的 Session 与旧数据兼容策略。

> **已知限制：** 当前生产默认后端仍为 Direct；remote attach 暂不支持。

## [0.4.0] - 2026-09-03

### 安装与版本对应

当前稳定版建议按以下顺序安装，先安装匹配的 DSH，再将 TUI bundle 加入
profile：

```sh
npm install -g @deepseek-ai/dsh@0.1.2-rc.1
dsh plugin --profile pi-tui -- add @xmoon76/dsh-pi-tui@0.4.0
dsh --profile pi-tui
```

需要保留 DSH `0.1.1-rc.2` 的用户应改用 `@xmoon76/dsh-pi-tui@0.3`；DSH
`0.1.2-alpha.2`/`alpha.3` 用户应固定 `@xmoon76/dsh-pi-tui@0.4.0-alpha.1`，
alpha.4/alpha.5 用户应固定 `@xmoon76/dsh-pi-tui@0.4.0-alpha.2`。完整版本
矩阵和更新/卸载命令见 README 的「安装到 DSH Profile」。

### 新增

- **任务中心（Task Center）。** `/tasks` 重构为三层任务表面：footer 徽标 →
  Quick Tasks（footer 下方向键，Active 范围）→ 完整任务中心（`/tasks`，
  All 范围）。支持显式搜索模式（可打印键只作为查询文本，绝不触发破坏性
  操作，Esc 先退出搜索再关闭面板）；`Stop`（`S` → `Y` 确认）取代原来的裸
  `i` 中断，并在派发时重新校验会话栅栏与 agent 注册表；footer 徽标分别
  显示运行/总数与未确认的失败提醒，打开任一表面只确认实际可见的失败行。
- **终端完成通知。** 主 agent 在终端失焦时完成回合，会通过系统通知提醒
  （OSC 9 / OSC 777 / 铃声，按终端环境自动选择）。只在真正 settle 时触发，
  不会在重试、压缩、队列续跑或子代理结束时打扰。`/settings` 新增
  `Completion notification` 模式（Unfocused / Always / Off）与方式
  （Auto / OSC 9 / OSC 777 / Bell）两行。
- **`/settings` 新增 Subagent model selection。** 开关与 "Subagent allowed
  models" 路由选择器直接读写官方 `subagent-model-selection` 设置（默认
  关闭；开启需要至少一条路由；在新会话组合时生效，不改写运行中的会话）。
- **工具卡 action payload 成为一等公民。** 紧凑工具卡直接展示 action 载荷，
  展开保留空行，窄宽度与零宽行有明确处理。
- **Footer 自定义命令项。** `/footer` 的 Add picker 新增
  `+ Create Custom Command`，可创建带刷新间隔、超时与语义色的自定义命令
  条目；命令只从 USER 层 trusted 来源激活（项目配置永远不能提供或激活
  命令），渲染路径永不 spawn。
- **`/model` 选择按 live Agent 持久化。** 每个 live Agent 拥有自己的模型
  选择引用，footer 与 `/model` 跟随当前 Agent；全局默认与 Session 本地
  选择分离，latest-wins 栅栏防止迟到操作覆盖新意图。
- **Focus 展开视图恢复 steer 时间线。** 展开的 Thought 中 initial user
  保持在 Thought 前，后续 steer/user 回到实际发生位置；折叠 Message 成为
  第三个 process slot（Think → Tool → Message），显示最新最多 3 行。
- **全屏鼠标滚轮步长可配置。** `/settings` 新增 `Mouse wheel lines`
  （1/2/3/5/8，默认 1）。
- **Todo 面板交互优化。** ≤5 条时两态（summary ↔ list）；快速连点合并为
  一次手势，不再"一闪就消失"。
- **长会话搜索改为稳定的索引化投影。** 全屏搜索基于稳定条目身份与单一
  语料源，查询只遍历脏条目（O(#dirty)），跳转按稳定 turn 锚定。
- **状态行与 `/status` 上下文读数统一去重。** 普通刷新读缓存，`/status`
  强制一次测量进缓存，面板与 footer 读数不再分叉。

### 改进

- **`/sessions` 与 `/resume` 更快、可取消。** picker 输入优先打开（加载中
  Enter 绝不触发 resume）；每个会话只有一次合并投影读取（live 行读内存
  快照、冷行读持久化缓存、真正的 cache miss 才做有界 observe）；渐进富化
  可取消，关闭/退出/重开都会中止扫描；`/resume <参数>` 共享同一生命周期。
- **粘贴处理更可靠。** 大粘贴后 `Ctrl+G` 外部编辑器不再丢内容（`$EDITOR`
  看到展开后的完整文本）；出站草稿（steer / submit / queue / 子代理提交）
  统一展开 paste marker，不再把字面 marker 泄漏到 wire。
- **编辑器提交键独立。** 新增 `tui.editor.submit` 绑定（仅编辑器消费），
  question/搜索框不再被 `submit: ctrl+x` 类配置误提交。

### 修复

- **终端 resize 后各表面保持状态。** 队列窗格 / Todo 面板 / 历史搜索
  overlay / 审批弹窗在缩放与全屏切换后重建内容而不丢失组件状态、焦点与
  叠层语义。
- **diff 视图不再显示无法证明的行号。** DSH 的 FileDiff 契约不带 hunk
  锚点时隐藏行号 gutter，绝不猜测绝对行号。
- **Focus 展开视图的 initial user prompt 保持在 Thought 之前。** 系统行
  注入不再把首条用户消息挤到 Thought 下方。
- **Todo 面板关闭后内置 summary 恢复。** 扩展宿主存在时，关闭面板不再让
  dock 的 todo 摘要永久为空。
- **稳定性加固。** 进程槽持有至最终 dispose、编辑器挂载/组件 dispose
  硬化，减少退出与 HMR 场景下的竞态。
- 显式 cold resume 在 TUI mount 前显示启动进度（`Resuming session…` /
  `Preparing conversation…`），不再让空白终端看起来像卡死。
- 搜索 overlay 的 Next/Prev 不再跳过新出现的匹配。
- 实时尾部追加刷新整个读组，搜索跳转不锚定旧窗口。
- 立即退出的 footer 命令子进程不再崩溃 TUI（EPIPE 吞掉）。

### 迁移说明与兼容性

- **0.4 线切换到 DeepSeek Harness 0.1.2。** 声明支持范围
  `>=0.1.2-rc.1`；低于 rc.1 的运行时收到启动提示：alpha.4/alpha.5
  回退到 `@xmoon76/dsh-pi-tui@0.4.0-alpha.2`，alpha.2/alpha.3
  回退到 `@xmoon76/dsh-pi-tui@0.4.0-alpha.1`，更旧的运行时回退到 0.3。
- 开发/测试依赖与 Source Mode pin 同步到 `dsh-v0.1.2-rc.1`；发布包
  peer 下限保持 `>=0.1.2-rc.1`。
- Agent preset 身份按 roster 解析；旧数据中省略的 `code` 默认值在 roster
  不含 `code` 时回退到 `ptc`。
- 上游 alpha 注意事项：DSH 0.1.2-alpha.1 的 subagent dispose 行为仍有
  上游 caveat。

> **已知限制：** 当前生产默认后端仍为 Direct；remote attach 暂不支持。

## [0.4.0-alpha.2] - 2026-09-03

### 安装与版本对应

当前预发布页面建议按以下顺序安装，先安装匹配的 DSH，再将 TUI bundle
加入 profile：

```sh
npm install -g @deepseek-ai/dsh@0.1.2-alpha.5
dsh plugin --profile pi-tui -- add @xmoon76/dsh-pi-tui@0.4.0-alpha.2
dsh --profile pi-tui
```

需要保留 DSH `0.1.1-rc.2` 的用户应改用 `@xmoon76/dsh-pi-tui@0.3`；DSH
`0.1.2-alpha.2`/`alpha.3` 用户应固定 `@xmoon76/dsh-pi-tui@0.4.0-alpha.1`。
完整版本矩阵和更新/卸载命令见 README 的「安装到 DSH Profile」。

### 新增

- **任务中心（Task Center）。** `/tasks` 重构为三层任务表面：footer 徽标 →
  Quick Tasks（footer 下方向键，Active 范围）→ 完整任务中心（`/tasks`，
  All 范围）。支持显式搜索模式（可打印键只作为查询文本，绝不触发破坏性
  操作，Esc 先退出搜索再关闭面板）；`Stop`（`S` → `Y` 确认）取代原来的裸
  `i` 中断，并在派发时重新校验会话栅栏与 agent 注册表；footer 徽标分别
  显示运行/总数与未确认的失败提醒，打开任一表面只确认实际可见的失败行。
- **终端完成通知。** 主 agent 在终端失焦时完成回合，会通过系统通知提醒
  （OSC 9 / OSC 777 / 铃声，按终端环境自动选择）。只在真正 settle 时触发，
  不会在重试、压缩、队列续跑或子代理结束时打扰。`/settings` 新增
  `Completion notification` 模式（Unfocused / Always / Off）与方式
  （Auto / OSC 9 / OSC 777 / Bell）两行。
- **`/settings` 新增 Subagent model selection。** 开关与 "Subagent allowed
  models" 路由选择器直接读写官方 `subagent-model-selection` 设置（默认
  关闭；开启需要至少一条路由；在新会话组合时生效，不改写运行中的会话）。
- **工具卡 action payload 成为一等公民。** 紧凑工具卡直接展示 action 载荷，
  展开保留空行，窄宽度与零宽行有明确处理。

### 改进

- **`/sessions` 与 `/resume` 更快、可取消。** picker 输入优先打开（加载中
  Enter 绝不触发 resume）；每个会话只有一次合并投影读取（live 行读内存
  快照、冷行读持久化缓存、真正的 cache miss 才做有界 observe）；渐进富化
  可取消，关闭/退出/重开都会中止扫描；`/resume <参数>` 共享同一生命周期。
- **粘贴处理更可靠。** 大粘贴后 `Ctrl+G` 外部编辑器不再丢内容（`$EDITOR`
  看到展开后的完整文本）；出站草稿（steer / submit / queue / 子代理提交）
  统一展开 paste marker，不再把字面 marker 泄漏到 wire。
- **编辑器提交键独立。** 新增 `tui.editor.submit` 绑定（仅编辑器消费），
  question/搜索框不再被 `submit: ctrl+x` 类配置误提交。

### 修复

- **终端 resize 后各表面保持状态。** 队列窗格 / Todo 面板 / 历史搜索
  overlay / 审批弹窗在缩放与全屏切换后重建内容而不丢失组件状态、焦点与
  叠层语义。
- **diff 视图不再显示无法证明的行号。** DSH 的 FileDiff 契约不带 hunk
  锚点时隐藏行号 gutter，绝不猜测绝对行号。
- **Focus 展开视图的 initial user prompt 保持在 Thought 之前。** 系统行
  注入不再把首条用户消息挤到 Thought 下方。
- **Todo 面板关闭后内置 summary 恢复。** 扩展宿主存在时，关闭面板不再让
  dock 的 todo 摘要永久为空。
- **稳定性加固。** 进程槽持有至最终 dispose、编辑器挂载/组件 dispose
  硬化，减少退出与 HMR 场景下的竞态。

### 兼容性

- **最低 DSH 版本提升到 `>=0.1.2-alpha.4`**（原为 `>=0.1.2-alpha.2`）。
  低于 alpha.4 的运行时收到启动提示：alpha.2/alpha.3 回退到
  `@xmoon76/dsh-pi-tui@0.4.0-alpha.1`，更旧的运行时回退到 0.3。
- 开发/测试依赖与 Source Mode pin 同步到 `dsh-v0.1.2-alpha.5`；发布包
  peer 下限保持 `>=0.1.2-alpha.4`。

> **已知限制：** 当前生产默认后端仍为 Direct；remote attach 暂不支持。

## [0.4.0-alpha.1] - 2026-09-01

### 安装与版本对应

```sh
npm install -g @deepseek-ai/dsh@0.1.2-alpha.3
dsh plugin --profile pi-tui -- add @xmoon76/dsh-pi-tui@0.4.0-alpha.1
dsh --profile pi-tui
```

需要保留 DSH `0.1.1-rc.2` 的用户应改用 `@xmoon76/dsh-pi-tui@0.3`。

### 新增

- **Footer 自定义命令项。** `/footer` 的 Add picker 新增
  `+ Create Custom Command`，可创建带刷新间隔、超时与语义色的自定义命令
  条目；命令只从 USER 层 trusted 来源激活（项目配置永远不能提供或激活
  命令），渲染路径永不 spawn。
- **`/model` 选择按 live Agent 持久化。** 每个 live Agent 拥有自己的模型
  选择引用，footer 与 `/model` 跟随当前 Agent；全局默认与 Session 本地
  选择分离，latest-wins 栅栏防止迟到操作覆盖新意图。
- **Focus 展开视图恢复 steer 时间线。** 展开的 Thought 中 initial user
  保持在 Thought 前，后续 steer/user 回到实际发生位置；折叠 Message 成为
  第三个 process slot（Think → Tool → Message），显示最新最多 3 行。
- **全屏鼠标滚轮步长可配置。** `/settings` 新增 `Mouse wheel lines`
  （1/2/3/5/8，默认 1）。
- **Todo 面板交互优化。** ≤5 条时两态（summary ↔ list）；快速连点合并为
  一次手势，不再"一闪就消失"。
- **长会话搜索改为稳定的索引化投影。** 全屏搜索基于稳定条目身份与单一
  语料源，查询只遍历脏条目（O(#dirty)），跳转按稳定 turn 锚定。
- **状态行与 `/status` 上下文读数统一去重。** 普通刷新读缓存，`/status`
  强制一次测量进缓存，面板与 footer 读数不再分叉。

### 修复

- 显式 cold resume 在 TUI mount 前显示启动进度（`Resuming session…` /
  `Preparing conversation…`），不再让空白终端看起来像卡死。
- 搜索 overlay 的 Next/Prev 不再跳过新出现的匹配。
- 实时尾部追加刷新整个读组，搜索跳转不锚定旧窗口。
- 立即退出的 footer 命令子进程不再崩溃 TUI（EPIPE 吞掉）。

### 迁移说明

- **0.4.0-alpha.1 切换到 DeepSeek Harness 0.1.2。** 声明支持范围
  `>=0.1.2-alpha.2`；保留 DSH 0.1.1 的用户固定安装
  `@xmoon76/dsh-pi-tui@0.3`。
- Agent preset 身份按 roster 解析；旧数据中省略的 `code` 默认值在 roster
  不含 `code` 时回退到 `ptc`。
- 上游 alpha 注意事项：DSH 0.1.2-alpha.1 的 subagent dispose 行为仍有
  上游 caveat。

## [0.3.6] - 2026-08-31

### 新增

- `@` 提及与 `/image` 参数共用统一的文件补全引擎（路径解析、排序、引号、
  目录续补）。
- 长会话支持有界的转录窗口（重叠翻页、`Ctrl+End` 回最新、窗口锚点保留）。
- 提交即时反馈与可观测延迟时间线（`Submitting…` / `Queued…`）。

### 变更

- `/footer` 保存流程可发现且事务化（Save changes / Unsaved 状态、Esc
  确认）。
- 会话写入安全模型改为 fail-closed（owner lock + 单写者边界）。

### 修复

- 异步补全结果始终重绘当前活动屏幕。
- Footer 在窄终端/全屏切换/command surface 下遵守真实可用预算。
- 转录窗口切换、搜索与实时跟随不再丢失 viewport 锚点。

> **已知限制：** 当前生产默认后端仍为 Direct；M2–M8 尚未完成，暂不支持
> remote attach。

## [0.3.5] - 2026-08-28

### 新增

- **`/footer` 配置器重构为层级式 status-line 编辑器。** Row Selector →
  Edit Row → Item Editor 三级；`A` 打开可搜索 Add Picker；Preview 与帮助
  成为固定 shell；保存键改为 `S`。
- **Footer 支持用户自定义静态文本条目。** `+ Create Custom Text`，只从
  USER 设置层读取。
- **内置 Footer 条目提供有意义的有限 Style。** Model / Permission /
  Working directory / Context / Token usage / Performance / Turns 等条目
  新增可区分变体。
- **插件主题选择身份改为 SOURCE-QUALIFIED（`plugin:<owner>/<id>`）。**
  插件与文件主题不再共享裸名字空间；插件卸载后确定性回退到内置 dark。
- **`Icon style` 设置。** Emoji / Symbols / Minimal 三种结构图标风格，
  切换即时生效。
- **快捷键可用户编排。** 语义 action + context-aware keymap；
  `/keybindings` 显示生效表、`conflicts` 列冲突、`reload` 重读、`reset`
  清除；`<leader>X` 多键绑定；`DSH_PI_TUI_SAFE_KEYBINDINGS=1` 忽略所有
  覆盖。
- **`/help` 与 `/settings` 按键文案语义化。** 不再写会因改键而过时的物理
  键文案。
- **受信任的命令状态行（Claude/Kimi 风格）。** `footer: command` 把状态
  表面交给用户配置的命令（JSON 快照进 stdin、stdout 渲染、周期刷新、失败
  回退原生布局）；只有 USER 层的 `footerCommand` 会被执行。

### 变更

- Footer 成为可组合、可用户配置的表面（`custom` 预设 + 版本化
  `footerLayout`）。
- 插件可贡献可配置的 Footer 条目（`chrome.footer.item` 槽位）。
- 问题流与任务浏览器改经语义组件 action 路由按键。

### 修复

- 空输入不再制造消息或副作用（Enter / Ctrl+Enter / Ctrl+S 静默 no-op）。
- 编辑器 ↑/↓ 历史按当前会话投影。
- 终端窗口标题改为人类可读（`dsh · <title>`，清洗 ANSI/OSC）。
- compaction/prune 后的幽灵 Tool Card 不再出现。

## [0.3.4] - 2026-08-25

### 新增

- **Ctrl+R 搜索输入历史。** 模态面板实时过滤，`Tab` 循环 Current session /
  Current directory / All directories；有界最近优先扫描（全局 5000 行
  预算）；分页 continuation；`Enter` 放回编辑器继续编辑。
- **`/tasks` 树形展示完整 subagent 世系。** 深度缩进 + `├─` 连接符，稳定
  pre-order；嵌套后代只读。
- **选中行超长标签横向滚动（marquee）。**

### 变更

- **Thinking 块是 disclosure 不再是 visibility。** `Alt+T` 是唯一 bulk
  拥有者；`Ctrl+O` 只拥有 tool/system/compaction detail。
- **`!` / `!!` shell 行升级为一等公民编辑器模式。** 提示符变为 `!`/`!!`，
  粘贴 `!git status` 落成模式+命令。
- **本地 shell 卡片改为预览。** 运行中折叠为最新 5 行，已结束最多 20 行；
  `Alt+K` 快速清除已结束卡片。

### 修复

- 启动期 TDZ 修复（footer command 生命周期槽声明过晚）。
- Linux Wayland/X11 下 Ctrl+V 图片粘贴恢复（强制 buffer 编码）。
- Task 弹层不再在边框旁出现黑色遮罩。

## [0.3.3] - 2026-08-24

### 新增

- **continuable 子代理查看器可交互。** 实时对话界面、子代理自己的草稿、
  FIFO 投递、失败合并回草稿；one-shot 保持只读。
- **任务浏览器显示子代理 mode。** `continuable` / `one-shot` 标注。
- **Focus Mode。** 运行中 turn 的中间过程折叠进 live Thought 区块，点击
  展开持续接收流式内容。
- **`/settings` 新增 `Home/End keys`。** Input / Viewport 两种习惯。
- **`@` 文件提及以绝对路径发给模型。**
- **任务浏览器按行类型过滤。** Tab 循环 All → subagent → bash → pwsh。
- **Pi 风格 rewind：`Esc Esc`（或 `/rewind`）。** 从更早的用户回合 fork
  对话；原会话从不修改。
- **`/fork` 与 `/rewind` 共用同一条 fork 链路。**

### 变更

- Esc 不再清空队列（keepInbox 语义）。
- `/sessions` 按目录限定范围（Current directory / All directories）。
- 问题 Review 页回归纯审阅（Enter 提交、Esc 取消、`←` 返回）。

### 修复

- 会话切换改为单写事务：切换等待当前活动结束、失败不留半成品分支、同一
  会话不会被两个进程同时写入。
- Double-Esc rewind 和弦真正连续。
- fullscreen 拖选与 `/copy` 不再假报复制成功（tmux / 平台工具 / OSC 52
  兜底）。
- `Press Ctrl+C again to exit` 提示只存在于 footer 且与退出窗口同生命周期。
- 已结束的后台任务卡片保留命令行。
- `@dir` 补全不再依赖尾部斜杠。

## [0.3.2] - 2026-08-22

### 新增

- **用户输入渲染为品牌蓝气泡**，输入框同款 `❯` 提示符（可覆盖调色板
  token）。
- **`/image <path>` 路径补全。**
- **图文混合消息保留内联 `🖼️` 占位符。**
- **全屏点击附件折叠/展开图片**（常驻身份行）。

### 修复

- 注入上下文行展开不再泄漏原始 XML 信封。
- 图片摘要标记 `🖼️`（U+FE0F）不再与文件名重叠。
- write / skill / read_image 卡片折叠时不再泄漏原始 XML 信封。

## [0.3.1] - 2026-08-21

### 变更

- 不支持的宿主版本有明确的启动提示（版本、最低要求、升级命令）。
- `/login` 文案区分 API-key 与 provider 两个凭据平面。

## [0.3.0] - 2026-08-21

### 新增

- **provider-native 登录。** `/login` 识别两个凭据平面：API-key 流程与
  OAuth / device-code 原生登录；secret 提示默认掩码。
- **`/logout` 覆盖两个凭据平面。**

### 变更

- **最低兼容 DSH 提升到 `dsh-v0.1.1-rc.1`**（不再支持 0.1.0-rc.8）。
- header 版本徽标先显示 dsh 版本再显示 `tui-` 版本。

### 安全

- authorization secret 永不写入日志、历史、转录或 `/status`。

## [0.2.2] - 2026-08-21

### 新增

- **合并任务浏览器成为唯一后台表面。** `/tasks` 可搜索列表覆盖 job 与
  子代理；`/subagents` 成为别名。
- **TUI 命令别名注册。** `/quit`、`/resume`、`/rename`、`/subagents`。
- **子代理家族工具卡显示模型。**
- **`!` / `!!` 行像真实 shell 一样补全。** 命令名、`$VAR`、git 子命令。
- **本地 shell 沙箱偏好。** 用户手动命令默认 bypass 沙箱。
- **问题卡展示答案、Goal 卡可读。** 折叠预览不再泄露 JSON。
- **全屏 todo dock 点击。**

### 变更

- 队列窗格通知分类（用户行 `❯` / 通知行 `⏳`）。
- Ctrl+J 不再是 host 键位。
- `!` / `!!` 在会话工作区执行。

### 移除

- **`/queue` 命令彻底移除。** 队列窗格是唯一队列面。

### 修复

- Alt+↑ 出队只拉回用户自己的消息。
- 双击 Ctrl+C 退出和弦可见且更宽容（1.5s 窗口 + 提示）。
- 折叠卡不再泄露裸 JSON。

## [0.2.1] - 2026-08-21

### 变更

- 仓库根目录即发布包（对 npm 消费者无行为变化）。

## [0.2.0] - 2026-08-21

### 新增

- **扩展平台 v1。** 第三方 Cordis 插件可贡献 chrome、widget、斜杠命令、
  主题、设置行、补全、按键绑定、渲染器、overlay，甚至替换编辑器；插件只
  导入 `@xmoon76/dsh-pi-tui/extensions`，完全生命周期化。
- **分层扩展面。** stable `extensions` + `advanced`（实验性）+
  `unstable`（不保证兼容）三层。
- **`/login` 可新增未配置过的供应商。** 引导向导 + 端点模型探测。
- **真实插件验证。** vim 模态编辑器、questionnaire 表单、交互式 shell
  示例。
- **`@dir/` 补全 Tab 接受后自动展开。**
- **`/sessions` 与 `/resume` 分类会话列表。** Main / All / Subagents。
- **会话标题加载更快。** 分批渐进 + 本地缓存。
- **上下文压缩的进度与结果。** 通知 + 可展开压缩卡片。
- **`/model` 选择 effort 后自动关闭。**
- **footer 窄终端自动换行。**

### 变更

- TUI surface 显式生命周期（generation / dispose）。
- Ctrl+C 与 Esc 改为 pi 的编辑器语义。

### 安全

- 插件文本不再能注入终端控制序列。

### 修复

- 宿主永不会被插件遮蔽或拖垮。
- 编辑器替换安全（原子交接、陈旧句柄惰性化）。
- 窄终端保持完好。

## [0.1.8] - 2026-08-18

### 变更

- 问题卡片 back/skip 改为方向键（`→` / `←` / `↑↓`）。

### 修复

- Kitty 键盘协议终端（zellij、WezTerm、Windows Terminal、kitty）上
  方向键/Esc/Tab 恢复正常。
- Skill 斜杠命令不再吞掉用户参数。

## [0.1.7] - 2026-08-18

### 修复

- 用户加载的 skill 现在真正执行（空闲 agent 也会开启新回合）。
- subagent transcript 查看器不再冻结主 transcript。

## [0.1.6] - 2026-08-18

### 新增

- 打开时会话锁（拒绝第二个进程同时打开同一会话，崩溃锁自动接管）。
- 纯 `exit` 退出。
- `/login` 与 `/logout` 解析凭据目标。
- 按 cwd 保存的输入历史（JSONL）。
- 编辑器内联 skill 自动补全。
- Web 对齐的工具卡片（web 结果、todo 清单、计划评审）。
- 任务浏览器面板（状态圆点、实时跳动）。

### 变更

- 后台子代理结算通知移出队列面板。
- 编辑器区域布局（todo 摘要移入 dock 条）。

### 修复

- 问题对话框方向键在滚动视口边缘滚动。
- 会话修复剥离尾部空 zstd 帧。

### 移除

- 失效的 `@deepseek-ai/dsh-session-query` peer 依赖。

## [0.1.5] - 2026-08-17

### 新增

- 表面目录协调器（恢复会话预取、冷 skill 读取）。
- 统一的问题页滚动视口（展开、滚动位置保持）。

## [0.1.4] - 2026-08-16

### 新增

- Busy-Enter 设置（运行时 Enter 改为 steer）。
- `!` shell 提交命令+输出进会话；`!!` 本地执行。
- 子代理只读查看器。
- 任务浏览器合并可续接子代理与任务注册表。
- `/rename` 作为 `/title` 别名。

### 变更

- 问题对话框位于编辑器 seat。
- 会话记录 markdown 在 resize 时重新换行。

## [0.1.3] - 2026-08-16

### 新增

- 后台任务独立表面（队列通知、footer 徽章、任务浏览器、输出查看器）。
- 主题检测链与 diff 令牌。
- `@` 文件提及。
- `/quit` 作为 `/exit` 别名。

### 变更

- 多行工具卡片（命令/diff 预览）。
- 性能：窗口投影、跨轮读取分组、消息组件缓存。

### 修复

- 问题流 FIFO 串行化。
- 会话修复（撕裂 zstd 尾部安全、fsync 备份）。
- 本地 shell 输出有界。

## [0.1.2] - 2026-08-15

### 新增

- 队列输入面板与 `/queue` 管理；Ctrl+S 整体 steer。
- `ask_user_question` 可导航复核流程。
- 会话创建推迟到第一条用户消息。
- `/yolo` 别名；权限模式徽章。
- edit/write 工具卡片 LCS diff 渲染。

### 修复

- 通知在重绘后存活。
- 斜杠命令自动补全不再滞后。

## [0.1.1] - 2026-08-15

### 修复

- `@deepseek-ai/*` 声明为 peerDependencies（profile 中不再出现重复副本）。

## [0.1.0] - 2026-08-15

### 新增

- 首个公开版本：`@xmoon76/dsh-pi-tui`，面向 DeepSeek Harness profile
  （`dsh --profile pi-tui`）的 TUI 界面，构建于 vendored pi-tui fork
  之上，打包为单一自包含包。
- 会话记录引擎（窗口化、增量折叠、web 对齐工具卡片）。
- 审批对话框与权限模式；斜杠命令齐全。
- 全屏布局、Ctrl+F 搜索、主题系统。
- 单包发布模型。

[Unreleased]: https://github.com/XMoon/dsh-pi-tui/compare/v0.8.1...HEAD
[0.8.1]: https://github.com/XMoon/dsh-pi-tui/compare/v0.8.0...v0.8.1
[0.8.0]: https://github.com/XMoon/dsh-pi-tui/compare/v0.7.1...v0.8.0
[0.7.1]: https://github.com/XMoon/dsh-pi-tui/compare/v0.7.0...v0.7.1
[0.7.0]: https://github.com/XMoon/dsh-pi-tui/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/XMoon/dsh-pi-tui/compare/v0.5.9...v0.6.0
[0.5.9]: https://github.com/XMoon/dsh-pi-tui/compare/v0.5.8...v0.5.9
[0.5.8]: https://github.com/XMoon/dsh-pi-tui/compare/v0.5.6...v0.5.8
[0.5.6]: https://github.com/XMoon/dsh-pi-tui/compare/v0.5.5...v0.5.6
[0.5.5]: https://github.com/XMoon/dsh-pi-tui/compare/v0.5.4...v0.5.5
[0.5.4]: https://github.com/XMoon/dsh-pi-tui/compare/v0.5.3...v0.5.4
[0.5.3]: https://github.com/XMoon/dsh-pi-tui/compare/next-v0.5.2-rc.1...v0.5.3
[0.5.2-rc.1]: https://github.com/XMoon/dsh-pi-tui/compare/v0.5.1...next-v0.5.2-rc.1
[0.5.1]: https://github.com/XMoon/dsh-pi-tui/compare/v0.5.0...v0.5.1
[0.5.0]: https://github.com/XMoon/dsh-pi-tui/compare/v0.4.9...v0.5.0
[0.4.9]: https://github.com/XMoon/dsh-pi-tui/compare/v0.4.8...v0.4.9
[0.4.8]: https://github.com/XMoon/dsh-pi-tui/compare/v0.4.6...v0.4.8
[0.4.7-alpha.2]: https://github.com/XMoon/dsh-pi-tui/compare/next-v0.4.7-alpha.1...next-v0.4.7-alpha.2
[0.4.7-alpha.1]: https://github.com/XMoon/dsh-pi-tui/compare/next-v0.4.3-alpha.2...next-v0.4.7-alpha.1
[0.4.6]: https://github.com/XMoon/dsh-pi-tui/compare/v0.4.5...v0.4.6
[0.4.5]: https://github.com/XMoon/dsh-pi-tui/compare/v0.4.1...v0.4.5
[0.4.3-alpha.2]: https://github.com/XMoon/dsh-pi-tui/compare/v0.4.1...next-v0.4.3-alpha.2
[0.4.1]: https://github.com/XMoon/dsh-pi-tui/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/XMoon/dsh-pi-tui/compare/v0.3.6...v0.4.0
[0.4.0-alpha.2]: https://github.com/XMoon/dsh-pi-tui/compare/next-v0.4.0-alpha.1...next-v0.4.0-alpha.2
[0.4.0-alpha.1]: https://github.com/XMoon/dsh-pi-tui/compare/v0.3.6...next-v0.4.0-alpha.1
[0.3.6]: https://github.com/XMoon/dsh-pi-tui/compare/v0.3.5...v0.3.6
[0.3.5]: https://github.com/XMoon/dsh-pi-tui/compare/v0.3.4...v0.3.5
[0.3.4]: https://github.com/XMoon/dsh-pi-tui/compare/v0.3.3...v0.3.4
[0.3.3]: https://github.com/XMoon/dsh-pi-tui/compare/v0.3.2...v0.3.3
[0.3.2]: https://github.com/XMoon/dsh-pi-tui/compare/v0.3.1...v0.3.2
[0.3.1]: https://github.com/XMoon/dsh-pi-tui/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/XMoon/dsh-pi-tui/compare/v0.2.2...v0.3.0
[0.2.2]: https://github.com/XMoon/dsh-pi-tui/compare/v0.2.1...v0.2.2
[0.2.1]: https://github.com/XMoon/dsh-pi-tui/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/XMoon/dsh-pi-tui/compare/v0.1.8...v0.2.0
[0.1.8]: https://github.com/XMoon/dsh-pi-tui/compare/v0.1.7...v0.1.8
[0.1.7]: https://github.com/XMoon/dsh-pi-tui/compare/v0.1.6...v0.1.7
[0.1.6]: https://github.com/XMoon/dsh-pi-tui/compare/v0.1.5...v0.1.6
[0.1.5]: https://github.com/XMoon/dsh-pi-tui/compare/v0.1.4...v0.1.5
[0.1.4]: https://github.com/XMoon/dsh-pi-tui/compare/v0.1.3...v0.1.4
[0.1.3]: https://github.com/XMoon/dsh-pi-tui/compare/v0.1.2...v0.1.3
[0.1.2]: https://github.com/XMoon/dsh-pi-tui/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/XMoon/dsh-pi-tui/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/XMoon/dsh-pi-tui/releases/tag/v0.1.0
