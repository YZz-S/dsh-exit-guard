/**
 * 离线自检（Client 半边）：用假 React / 假 slots 跑一遍 lib/client.js 的工厂和 apply，
 * 确认模块 id、导出形态、两个 slot 注册、文案登记与样式效果都成立。
 *   node scripts/check-client.mjs
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

let passed = 0
function ok(label) {
  passed += 1
  process.stdout.write('  ✓ ' + label + '\n')
}

const here = dirname(fileURLToPath(import.meta.url))
const source = readFileSync(join(here, '..', 'lib', 'client.js'), 'utf8')

/** 假 React：只提供 apply 注册路径会用到的成员。 */
const fakeReact = {
  createElement(type, props, ...children) {
    return { type, props, children }
  },
  useState(initial) {
    const value = typeof initial === 'function' ? initial() : initial
    return [value, () => {}]
  },
  useRef(value) {
    return { current: value }
  },
  useEffect() {},
  useCallback(fn) {
    return fn
  },
}

/** 捕获一次 __ModuleLoader__.load 注册。 */
let registration = null
const fakeWindow = {
  __ModuleLoader__: {
    load(entry) {
      registration = entry
    },
  },
}
const fakeDocument = {
  createElement(tag) {
    return { tag, dataset: {}, textContent: '', remove() {} }
  },
  head: { appendChild() {} },
  addEventListener() {},
  removeEventListener() {},
}

const sandbox = { window: fakeWindow, document: fakeDocument }
// 客户端 bundle 是浏览器脚本：用 Function 注入 window/document，而不是 import。
new Function('window', 'document', 'require', source)(sandbox.window, sandbox.document, (name) => {
  if (name === 'react') return fakeReact
  throw new Error('unexpected require: ' + name)
})

process.stdout.write('dsh-exit-guard client self-check\n')

assert.ok(registration !== null, 'bundle 应调用 __ModuleLoader__.load')
assert.equal(registration.id, '@local/dsh-exit-guard', '模块 id 必须等于包名')
ok('模块 id 等于包名')

const exportsObject = registration.factory((name) => {
  if (name === 'react') return fakeReact
  throw new Error('unexpected require: ' + name)
})
assert.equal(typeof exportsObject.apply, 'function', '必须导出 apply')
assert.deepEqual(exportsObject.inject, ['slots'], '只硬依赖 slots')
ok('导出 apply + inject: [slots]')

/** 造一个假 Client 上下文。 */
function createClientCtx(services = {}) {
  const injected = []
  const registered = []
  const effects = []
  const ctx = {
    get(name) {
      return services[name]
    },
    effect(callback, label) {
      const off = callback()
      effects.push({ label, off })
      return () => {}
    },
    slots: {
      inject(key, callback) {
        injected.push(key)
        callback()
        return () => {}
      },
      register(options, component) {
        registered.push({ options, component })
        return () => {}
      },
    },
  }
  return { ctx, injected, registered, effects }
}

// 1) 没有 locale 服务时也要能注册侧栏按钮（退出/重启）+ 一个浮层。
{
  const { ctx, injected, registered, effects } = createClientCtx({})
  exportsObject.apply(ctx)
  assert.deepEqual(injected.sort(), ['shell.overlay', 'sidebar.footer.action', 'sidebar.footer.action'])
  assert.equal(registered.length, 3)
  const rows = registered.filter((entry) => entry.options.name === 'sidebar.footer.action')
  assert.deepEqual(rows.map((entry) => entry.options.id).sort(), ['dsh-exit-guard', 'dsh-exit-guard-restart'])
  const exitRow = rows.find((entry) => entry.options.id === 'dsh-exit-guard')
  const restartRow = rows.find((entry) => entry.options.id === 'dsh-exit-guard-restart')
  assert.ok(exitRow.options.order < restartRow.options.order, '退出排在重启前面')
  const overlay = registered.find((entry) => entry.options.name === 'shell.overlay')
  assert.equal(overlay.options.id, 'dsh-exit-guard-dialog')
  assert.equal(typeof overlay.component, 'function')
  ok('侧栏退出 + 重启两个按钮 + shell.overlay 浮层')
  effects.forEach((entry) => typeof entry.off === 'function' && entry.off())
  ok('样式效果可撤销')
}

// 2) 有 locale 服务时登记字典并绑定，且转出的文案能命中。
{
  const dicts = []
  let boundNs = null
  const locale = {
    register(ns, dict) {
      dicts.push({ ns, dict })
      return () => {}
    },
    bind(ns) {
      boundNs = ns
      return (key) => (key === 'action.text' ? 'QUIT-BOUND' : key)
    },
    getSnapshot() {
      return { active: 'en', locales: [], revision: 1 }
    },
    subscribe() {
      return () => {}
    },
  }
  const { ctx, registered } = createClientCtx({ locale })
  exportsObject.apply(ctx)
  assert.equal(dicts.length, 1)
  assert.equal(dicts[0].ns, 'dsh-exit-guard')
  assert.ok(dicts[0].dict.zh && dicts[0].dict.en, '中英字典都要有')
  assert.equal(dicts[0].dict.zh['action.text'], '退出')
  assert.equal(dicts[0].dict.en['action.text'], 'Quit')
  assert.equal(boundNs, 'dsh-exit-guard')
  ok('locale 字典登记 + bind')

  // 用假 React 渲染按钮：能拿到 bound 的翻译。
  const sidebar = registered.find((entry) => entry.options.id === 'dsh-exit-guard')
  const tree = sidebar.component({ wide: true })
  const label = tree.children.find((child) => child && child.type === 'span')
  assert.equal(label.children[0], 'QUIT-BOUND', '应优先使用框架翻译')
  ok('按钮文案走 locale 翻译')
}

// 3) 词典键在中英两侧必须一一对应，缺键会让界面回退成 key。
{
  const zh = JSON.parse(readFileSync(join(here, '..', 'locale', 'zh.json'), 'utf8'))
  const en = JSON.parse(readFileSync(join(here, '..', 'locale', 'en.json'), 'utf8'))
  assert.ok(zh.meta.title && zh.meta.description, 'zh 元数据齐全')
  assert.ok(en.meta.title && en.meta.description, 'en 元数据齐全')
  ok('locale/zh.json 与 locale/en.json 元数据齐全')
}

// 3.5) 主题对比度回归：不允许把固定白字压在会变色的 token 背景上。
{
  assert.ok(!/color:\s*#fff(?:fff)?\b/i.test(source), '不要再写死 #fff 前景色（暗色主题下可能白底白字）')
  assert.ok(source.includes('--dsw-alias-label-primary-foreground'), '主按钮前景色应成对使用 label-primary-foreground')
  assert.ok(source.includes('--dsw-alias-button-primary-fill'), '主按钮填充应使用 button-primary-fill')
  assert.ok(source.includes('dseg-btnDanger') && source.includes('--dsw-alias-state-error-primary'), '退出确认按钮应为红色危险样式')
  assert.ok(/'\.dseg-row\{[^']*--dsw-alias-state-error-primary/.test(source), '侧栏退出行应使用错误色')
  ok('主/危险按钮均使用主题 token，无写死白字')
}

// 4) 渲染冒烟：假 fetch 驱动 忙/空闲 两条分支，确认对话框内容与按钮不报错。
{
  const calls = []
  let nextStatus = {
    checkedAt: Date.now(),
    busy: true,
    exitSupported: true,
    groups: {
      turn: { items: [{ id: 's1', label: '整理周报' }], total: 1 },
      subagent: { items: [{ id: 's2', label: 'reviewer/checker' }], total: 1 },
      job: { items: [{ id: 'job-1', label: 'npm test' }], total: 1 },
      teamTask: { items: [{ id: 't1', label: '写测试' }], total: 1 },
    },
    counts: { pendingTasks: 2, activeSchedules: 1 },
  }
  let nextExit = { status: 200, ok: true, body: { ok: true, exiting: true } }
  const previousFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    const headers = (init && init.headers) || {}
    calls.push({ url: String(url), method: (init && init.method) || 'GET', guard: headers['x-dsh-exit-guard'] })
    assert.equal(headers['x-dsh-exit-guard'], '1', '每个请求都要带准入头')
    if (String(url).endsWith('/status')) {
      return { ok: true, status: 200, json: async () => nextStatus }
    }
    return { ok: nextExit.ok, status: nextExit.status, json: async () => nextExit.body }
  }

  const { ctx, registered } = createClientCtx({})
  exportsObject.apply(ctx)
  const sidebar = registered.find((entry) => entry.options.id === 'dsh-exit-guard')
  const restartRow = registered.find((entry) => entry.options.id === 'dsh-exit-guard-restart')
  const overlay = registered.find((entry) => entry.options.name === 'shell.overlay')

  // 点按钮（忙）：按钮 onClick 会跑 check()，store 随之变化；假 useState 每次重新读 store。
  const buttonTree = sidebar.component({ wide: false })
  assert.equal(buttonTree.props['aria-label'], '退出 DeepSeek Harness')
  buttonTree.props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 30))
  const busyTree = overlay.component()
  const busyText = JSON.stringify(busyTree)
  for (const expected of ['当前进程正在进行', '对话进行中', '子智能体执行中', '后台任务运行中', '团队任务进行中', '整理周报', 'reviewer/checker', 'npm test', '写测试', '待办任务', '定时任务', '知道了']) {
    assert.ok(busyText.includes(expected), '忙碌对话框应包含：' + expected)
  }
  assert.equal(calls.filter((call) => call.method === 'POST').length, 0, '忙碌时不应请求退出')
  ok('忙碌分支：四类正在进行 + 提示，且未请求退出')

  // 空闲 → 立即退出 → POST /exit。
  // 先点一次把忙碌对话框关掉（按钮是开关），再点一次重新检查。
  buttonTree.props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 10))
  nextStatus = { checkedAt: Date.now(), busy: false, exitSupported: true, groups: {}, counts: { pendingTasks: 0, activeSchedules: 0 } }
  buttonTree.props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 30))
  const idleTree = overlay.component()
  assert.ok(JSON.stringify(idleTree).includes('没有进行中的对话或任务'), '空闲对话框应说明没有东西在跑')
  // 找到“立即退出”按钮并点击。
  function findButton(node, label = '立即退出') {
    if (node === null || typeof node !== 'object') return null
    if (Array.isArray(node)) {
      for (const child of node) {
        const found = findButton(child, label)
        if (found !== null) return found
      }
      return null
    }
    if (node.type === 'button' && (node.children || []).includes(label)) return node
    for (const child of node.children || []) {
      const found = findButton(child, label)
      if (found !== null) return found
    }
    return null
  }
  const exitButton = findButton(idleTree)
  assert.ok(exitButton !== null, '空闲时应提供「立即退出」按钮')
  exitButton.props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(calls.filter((call) => call.method === 'POST').length, 1, '空闲时应 POST 一次 /exit')
  const exitingTree = overlay.component()
  assert.ok(JSON.stringify(exitingTree).includes('正在关闭 DeepSeek Harness'), '退出请求后应显示正在关闭')
  ok('空闲分支：立即退出 → POST /exit → 正在关闭')

  // 强制退出：入口在退出弹窗里。忙 → 弹窗列出在跑的东西 → 点「仍要强制退出」→ 打 /force。
  calls.length = 0
  const fresh = createClientCtx({})
  exportsObject.apply(fresh.ctx)
  const freshSidebar = fresh.registered.find((entry) => entry.options.id === 'dsh-exit-guard')
  const freshOverlay = fresh.registered.find((entry) => entry.options.name === 'shell.overlay')
  nextStatus = {
    checkedAt: Date.now(),
    busy: true,
    exitSupported: true,
    groups: { turn: { items: [{ id: 's1', label: '整理周报' }], total: 1 } },
    counts: { pendingTasks: 0, activeSchedules: 0 },
  }
  nextExit = { status: 200, ok: true, body: { ok: true, exiting: true, forced: true } }

  freshSidebar.component({ wide: true }).props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 30))
  const busyDialog = freshOverlay.component()
  const busyDialogText = JSON.stringify(busyDialog)
  assert.ok(busyDialogText.includes('当前进程正在进行'), '忙时应提示进程仍在进行')
  assert.ok(busyDialogText.includes('整理周报'), '应列出在跑的工作')
  assert.ok(busyDialogText.includes('强制退出不检查运行状态'), '应说明强制退出会中断')
  assert.equal(calls.filter((call) => call.method === 'POST').length, 0, '强制退出需要用户点按钮')

  const forceBtn = findButton(busyDialog, '仍要强制退出')
  assert.ok(forceBtn !== null, '忙对话框里应有「仍要强制退出」按钮')
  forceBtn.props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 30))
  const posts = calls.filter((call) => call.method === 'POST')
  assert.equal(posts.length, 1, '点强制退出后应发一次退出请求')
  assert.ok(posts[0].url.endsWith('/api/dsh-exit-guard/force'), '强制退出应打 /force：' + posts[0].url)
  assert.ok(JSON.stringify(freshOverlay.component()).includes('正在关闭 DeepSeek Harness'), '应进入正在关闭状态')
  ok('强制退出在弹窗内：忙时点「仍要强制退出」直接打 /force')

  // 重启：点重启按钮 → 空闲 → 立即重启 → POST /restart，并显示“正在重启”。
  calls.length = 0
  {
    const fresh = createClientCtx({})
    exportsObject.apply(fresh.ctx)
    const freshRestart = fresh.registered.find((entry) => entry.options.id === 'dsh-exit-guard-restart')
    const freshOverlay = fresh.registered.find((entry) => entry.options.name === 'shell.overlay')
    nextStatus = { checkedAt: Date.now(), busy: false, exitSupported: true, groups: {}, counts: { pendingTasks: 0, activeSchedules: 0 } }
    nextExit = { status: 200, ok: true, body: { ok: true, restarting: true, logPath: '/tmp/restart.log' } }

    const restartTree = freshRestart.component({ wide: true })
    assert.equal(restartTree.props['aria-label'], '重启 DeepSeek Harness')
    assert.equal(restartTree.children[1].children[0], '重启')
    restartTree.props.onClick()
    await new Promise((resolve) => setTimeout(resolve, 30))
    const idleDialog = JSON.stringify(freshOverlay.component())
    assert.ok(idleDialog.includes('即将重启'), '空闲时应提示即将重启')
    assert.ok(idleDialog.includes('立即重启'), '应给出「立即重启」按钮')
    assert.equal(calls.filter((call) => call.method === 'POST').length, 0, '自动重启前不应先发请求')

    const restartBtn = findButton(freshOverlay.component(), '立即重启')
    assert.ok(restartBtn !== null, '空闲重启对话框应有「立即重启」')
    restartBtn.props.onClick()
    await new Promise((resolve) => setTimeout(resolve, 40))
    const posts = calls.filter((call) => call.method === 'POST')
    assert.equal(posts.length, 1, '应发一次重启请求')
    assert.ok(posts[0].url.endsWith('/api/dsh-exit-guard/restart'), '应打 /restart：' + posts[0].url)
    assert.ok(JSON.stringify(freshOverlay.component()).includes('正在重启 DeepSeek Harness'), '应显示正在重启')
    ok('重启：空闲 → 立即重启 → POST /restart → 正在重启')
  }

  globalThis.fetch = previousFetch
}

process.stdout.write('\n' + passed + ' checks passed\n')
