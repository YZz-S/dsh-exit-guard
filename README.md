# dsh-exit-guard · 退出按钮

侧栏底部（「设置」上方）多出两个按钮：**退出** 和 **重启**。两者共用同一个对话框，都会先检查现在还有没有东西在跑：

- **没有** 对话、子智能体、后台任务、团队任务在运行 → 通过启动器自己的优雅关停路径关闭 DeepSeek Harness（等同终端里 Ctrl+C 的有界关停：先 dispose 根 fiber，再退出进程）。
- **有** 在跑的东西 → 弹窗逐项列出（对话标题、子智能体名称、后台任务标签、团队任务主题），并取消退出，进程继续运行。

### 重启

和退出走同一套判断，只是关停后用**同一条命令行**把 dsh 重新拉起来（例如 `node /path/to/dsh web`），所以 profile、端口等参数都不变。

实现上不是简单的“杀进程再起”：新进程必须等旧进程放开端口才能 bind。插件会先启动一个脱离当前进程的**接力子进程**，它轮询旧 PID，确认旧进程退场、再等 600ms 让端口释放，然后才 spawn 新的 dsh。新进程的 stdout/stderr 写到 `~/.dsh/logs/restart-<时间戳>.log`（原终端会随旧进程退出而失去输出）。

页面这边在重启后会轮询 `/status`，新进程一响应就自动刷新，所以不需要手动重开标签页（登录 cookie 是用持久密钥签的，跨重启仍然有效）。45 秒没起来会显示失败和日志路径。

### 弹窗里的「仍要强制退出」

忙碌提示的弹窗里除了「重新检查」「知道了」，还有一个红色的 **仍要强制退出**：它**完全不看运行状态**，点了立刻关停进程——上面列出的工作会被直接中断。用于对话卡死、子智能体不响应、普通退出一直提示「当前进程正在进行」的情况。状态读取失败的错误弹窗里也留了这条路，因为那时普通退出无从判断。

普通退出在空闲时弹的确认框里不需要它（本来就会退）。没有 appExit 入口时仍会拒绝并说明原因，不会自行 `process.exit`。

重启那侧的对应按钮是 **仍要重启**：同样不看运行状态，重启前先安排好接力进程。

## 怎么判定“正在运行”

| 分组 | 数据来源 | 是否阻止退出 |
|:--|:--|:--|
| 对话进行中 | 活着的 Agent 处于 `running`（含等待审批/回答）；读不到状态时退化用 Session 里未闭合的 turn | 是 |
| 子智能体执行中 | 同样的 `running` 判定，但会话是子智能体会话（`header.parentSession` 存在） | 是 |
| 后台任务运行中 | `ctx.jobs` 里状态为 `running` / `stopping` 的任务（按会话逐个查询 owner） | 是 |
| 团队任务进行中 | 活着的 Lead Agent 的任务板中 `in_progress` 的任务 | 是 |
| 待办团队任务 | 任务板中 `pending` 的任务 | 否，只提示 |
| 定时任务 | `ctx.schedule.catalog()` 里 `active` 的任务 | 否，只提示（退出后不会再触发） |

所有可选服务都用 `ctx.get()` 取，取不到就跳过，因此在没有 Agent Teams / 子智能体 / 定时任务能力的 profile 里一样可用。

## 交互

1. 点「退出」→ 对话框显示“正在检查运行状态…”。
2. 空闲 → 显示“没有进行中的对话或任务”，**1.2 秒后**请求退出；这期间可以点「取消」或「立即退出」。
3. 忙 → 列出明细，按钮为「重新检查」「知道了」，不退出。
4. 退出请求成功后对话框显示“正在关闭”，随后变成“已关闭，可以关闭标签页了”。

侧栏折叠成 rail 时按钮只留电源图标；对话框渲染在 `shell.overlay` 浮层里，因此不会被侧栏滚出视口或裁切。

## 外观与主题

退出是破坏性动作，所以按钮用红色：侧栏行的文字和图标取 `--dsw-alias-state-error-primary`（浅色主题红 600 / 深色主题红 400），悬停用官方的 `--dsw-alias-interactive-bg-hover-danger`；弹窗里的「立即退出」「仍要强制退出」用红色描边 + 红字（不靠白字压红底，两个主题都够对比度）。

主按钮（忙碌提示里的「知道了」）填充 `--dsw-alias-button-primary-fill`、前景 `--dsw-alias-label-primary-foreground`：这两个 token 在暗色主题下会自动反转（近白底 + 近黑字），**不要再给主按钮写死 `#fff`**，否则暗色下就是白底白字。`scripts/check-client.mjs` 里有一条回归断言守着这一点。

## 接口

- `GET /api/dsh-exit-guard/status` → 运行状态快照
- `POST /api/dsh-exit-guard/exit` → 再检查一次；空闲返回 200 并关停，忙返回 409 和快照，启动器没有退出入口时返回 501
- `POST /api/dsh-exit-guard/force` → **不检查忙碌**；返回 200 并关停（响应体带 `forced: true` 和被中断的快照），启动器没有退出入口时返回 501
- `POST /api/dsh-exit-guard/restart` → 忙碌返回 409；空闲则安排接力进程、返回 200（含 `logPath`）并关停旧进程；`?force=1` 跳过忙碌检查。无法重建命令行时返回 501

两个 POST 在准入头之外还要求调用者是**已登录的浏览器 peer**（`ctx.connection.admit()`）：`dsh web` 可能绑定在 `0.0.0.0`，光靠自定义头不足以挡住同网段的请求。核对失败时返回 401/403；只有 `connection` 服务不存在（非 web 场景）才退化为只查准入头。

三个请求都带 `x-dsh-exit-guard: 1`；两个 POST 缺这个头直接 403。这样同机其它网页即使能往 `127.0.0.1:3080` 发简单请求，也关不掉进程（跨站自定义头过不了预检）。

## 限制

- 关停依赖启动器提供的 `appExit`（`dsh web`、`dsh headless` 和桌面外壳都会提供）。拿不到时**不会**自行 `process.exit`，弹窗会说明请在终端停止。
- 重启按启动时的 argv 原样重放，因此**改过启动参数就重启成新参数**；Desktop（Electron）外壳下不支持，会提示从应用里重启。
- 重启会结束当前进程：正在跑的 turn 会被中断（这就是它需要忙碌检查的原因），会话记录已落盘，页面重新连上后可以继续打开。
- 退出会结束整个 DSH 进程：浏览器页面随即断开，后台任务与终端进程按正常关停流程收尾。
- 本插件不提供“强制退出正在运行的对话”的入口；需要时先在界面里停止对话。

## 安装 / 更新

本 profile（`web`）的 pnpm 不接受命令行里的本地目录（`pnpm add <dir>`、`link:`、`file:` 都会被当成包名），所以本地插件用 git 规格安装：

1. 在插件目录里 `git add -A && git commit`（本目录已初始化 git 仓库）。
2. 更新时先 `plugin_manager` `remove_bundle`，再用新的 commit 安装：
   `plugin_manager` `install_bundle`，target 为
   `git+file:///Users/apple/DeepSeekHarness/PluginInstall/dsh-exit-guard#<commit>`。

安装后 Host 行通常经 HMR 直接激活（`list_plugins` 里 fiberPhase 为 `active`），浏览器里新增的 slot 注册也会自动出现；如果界面没变化，刷新一次页面。

## 自检

```sh
node scripts/check.mjs         # Host 判定 + 四个路由 + 重启计划 + peer 核对（假 ctx，16 项）
node scripts/check-client.mjs  # Client 工厂、slot 注册、文案、退出/重启/强制各分支渲染（12 项）
```

## 已核实的范围

- Host：`/api/dsh-exit-guard/status` 在本机 web 进程上返回 200 和实时快照（实测能列出当时在跑的对话）；`appExit` 存在（`exitSupported: true`）。
- Client：`sidebar.footer.action` 与 `shell.overlay` 两个注册在活动页面上都处于 active。
- 未在真实浏览器里点过「退出」按钮（点下去会结束本进程，所以保留给用户自己确认）；按钮与弹窗的视觉呈现也留给刷新后目视确认。
