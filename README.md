# dsh-exit-guard · 退出按钮

侧栏底部（「设置」上方）多出两个按钮：**退出** 和 **强制退出**。

### 退出（会检查）

点它时先检查现在还有没有东西在跑：

- **没有** 对话、子智能体、后台任务、团队任务在运行 → 通过启动器自己的优雅关停路径关闭 DeepSeek Harness（等同终端里 Ctrl+C 的有界关停：先 dispose 根 fiber，再退出进程）。
- **有** 在跑的东西 → 弹窗逐项列出（对话标题、子智能体名称、后台任务标签、团队任务主题），并取消退出，进程继续运行。

### 强制退出（不检查）

**完全不看运行状态**：点了就弹一次确认（列出即将被中断的工作，方便你确认代价），按「强制退出」立刻关停进程。适用于对话卡死、子智能体不响应、普通退出一直提示「当前进程正在进行」的情况。没有 appExit 入口时仍会拒绝并说明原因，不会自行 `process.exit`。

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

退出是破坏性动作，所以两个按钮都用红色：侧栏行的文字和图标取 `--dsw-alias-state-error-primary`（浅色主题红 600 / 深色主题红 400），悬停用官方的 `--dsw-alias-interactive-bg-hover-danger`。「强制退出」额外常驻一层 8% 的淡红底，和普通退出区分开；弹窗里的「立即退出」「强制退出」用红色描边 + 红字（不靠白字压红底，两个主题都够对比度）。

主按钮（忙碌提示里的「知道了」）填充 `--dsw-alias-button-primary-fill`、前景 `--dsw-alias-label-primary-foreground`：这两个 token 在暗色主题下会自动反转（近白底 + 近黑字），**不要再给主按钮写死 `#fff`**，否则暗色下就是白底白字。`scripts/check-client.mjs` 里有一条回归断言守着这一点。

## 接口

- `GET /api/dsh-exit-guard/status` → 运行状态快照
- `POST /api/dsh-exit-guard/exit` → 再检查一次；空闲返回 200 并关停，忙返回 409 和快照，启动器没有退出入口时返回 501
- `POST /api/dsh-exit-guard/force` → **不检查忙碌**；返回 200 并关停（响应体带 `forced: true` 和被中断的快照），启动器没有退出入口时返回 501

三个请求都带 `x-dsh-exit-guard: 1`；两个 POST 缺这个头直接 403。这样同机其它网页即使能往 `127.0.0.1:3080` 发简单请求，也关不掉进程（跨站自定义头过不了预检）。

## 限制

- 关停依赖启动器提供的 `appExit`（`dsh web`、`dsh headless` 和桌面外壳都会提供）。拿不到时**不会**自行 `process.exit`，弹窗会说明请在终端停止。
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
node scripts/check.mjs         # Host 判定 + 两个路由（假 ctx，10 项）
node scripts/check-client.mjs  # Client 工厂、slot 注册、文案、忙碌/空闲渲染冒烟（9 项）
```

## 已核实的范围

- Host：`/api/dsh-exit-guard/status` 在本机 web 进程上返回 200 和实时快照（实测能列出当时在跑的对话）；`appExit` 存在（`exitSupported: true`）。
- Client：`sidebar.footer.action` 与 `shell.overlay` 两个注册在活动页面上都处于 active。
- 未在真实浏览器里点过「退出」按钮（点下去会结束本进程，所以保留给用户自己确认）；按钮与弹窗的视觉呈现也留给刷新后目视确认。
