/**
 * dsh-exit-guard —— Host 半边。
 *
 * 给浏览器半边提供三个只在本机 GUI 内使用的接口：
 *   GET  /api/dsh-exit-guard/status  查看现在还有没有对话/子智能体/任务在跑
 *   POST /api/dsh-exit-guard/exit    再检查一次；空闲才请求 launcher 优雅关停
 *   POST /api/dsh-exit-guard/force   不看运行状态，直接请求 launcher 优雅关停
 *   POST /api/dsh-exit-guard/restart 关停后用同一条命令行重新拉起 dsh（?force=1 跳过忙碌检查）
 *
 * /exit 与 /force 走同一条关停路径，区别只在退出前的忙碌检查：前者发现还有东西在跑
 * 就返回 409 让界面劝阻，后者照关不误（并把这轮快照回给界面，说明打断了什么）。
 *
 * 关停走 launcher 提供的 `appExit(code)`（等同终端里 Ctrl+C 的那条有界关停路径：
 * 先 dispose 根 fiber，再退出进程），因此 Web 服务、后台任务、子进程都会按正常
 * 关闭顺序收尾；拿不到 appExit 时不会自作主张 process.exit，而是返回 501。
 */
import { buildSnapshot } from './lib/status.js'
import { launchRestart, planRestart } from './lib/restart.js'

export const name = 'dsh-exit-guard'
export const inject = ['webServer']

/** 先让浏览器把响应读完，再开始关停。 */
const EXIT_GRACE_MS = 400
/** POST /exit 的准入头：跨站请求带不上自定义头（预检过不去），本地页面才发得出来。 */
const GUARD_HEADER = 'x-dsh-exit-guard'

/**
 * 写一个 JSON 响应。
 * @param {import('node:http').ServerResponse} res - HTTP 响应。
 * @param {number} status - HTTP 状态码。
 * @param {unknown} body - 可序列化的响应体。
 * @returns {void}
 */
function sendJson(res, status, body) {
  let payload
  try {
    payload = JSON.stringify(body)
  } catch (error) {
    payload = JSON.stringify({ error: 'serialize-failed', message: String((error && error.message) || error) })
    status = 500
  }
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(payload)
}

/**
 * 判断请求是否带上了本插件的准入头。
 * @param {import('node:http').IncomingMessage} req - HTTP 请求。
 * @returns {boolean} 带上了为 true。
 */
function admitted(req) {
  const value = req.headers === undefined ? undefined : req.headers[GUARD_HEADER]
  return typeof value === 'string' && value.length > 0
}

/**
 * 用 DSH 自己的连接服务核对请求是否来自已登录的浏览器 peer。
 * 关停是破坏性操作，不能只靠自定义头：`dsh web` 可能绑定在 0.0.0.0，同网段的人
 * 也能构造请求。服务不存在（非 web 场景）或核对本身出错时放行，保持插件可用。
 * @param {object} ctx - Host 插件上下文。
 * @param {import('node:http').IncomingMessage} req - HTTP 请求。
 * @returns {401|403|undefined} 拒绝时返回状态码。
 */
function peerRejection(ctx, req) {
  try {
    const connection = typeof ctx.get === 'function' ? ctx.get('connection') : undefined
    if (connection === undefined || typeof connection.admit !== 'function') return undefined
    const admission = connection.admit({ headers: req.headers })
    if (admission !== null && typeof admission === 'object' && 'rejection' in admission) {
      return admission.rejection === 403 ? 403 : 401
    }
    return undefined
  } catch (error) {
    log(ctx, 'warn', 'dsh-exit-guard: 连接核对失败，按放行处理', error)
    return undefined
  }
}

/**
 * 记录一条可诊断的日志，不因为日志失败影响退出流程。
 * @param {object} ctx - Host 插件上下文。
 * @param {'info'|'warn'|'error'} level - 日志级别。
 * @param {string} message - 文本。
 * @param {unknown} [error] - 附带错误。
 * @returns {void}
 */
function log(ctx, level, message, error) {
  try {
    const logger = ctx && ctx.logger
    if (logger && typeof logger[level] === 'function') logger[level](message, error)
  } catch {
    /* 日志通道不可用就算了 */
  }
}

/**
 * 请求 launcher 关停进程。先写响应，再等一个很短的宽限期才真正退出，
 * 这样浏览器拿得到 200，界面能显示“正在关闭”。
 * @param {object} ctx - Host 插件上下文。
 * @param {import('node:http').ServerResponse} res - HTTP 响应。
 * @param {object} snapshot - 退出前的运行状态快照。
 * @returns {void}
 */
function scheduleExit(ctx, res, snapshot) {
  sendJson(res, 200, { ok: true, exiting: true, forced: snapshot.busy ? true : undefined, snapshot })
  const exit = ctx.get('appExit')
  setTimeout(() => {
    try {
      exit(0)
    } catch (error) {
      log(ctx, 'error', 'dsh-exit-guard: 调用 appExit 失败', error)
    }
  }, EXIT_GRACE_MS)
}

/**
 * 挂载路由；返回清理函数由 ctx.effect 负责，插件卸载或热替换时一起撤销。
 * @param {object} ctx - Host 插件上下文。
 * @returns {() => void} 撤销三个路由的清理函数。
 */
function mountRoutes(ctx) {
  let exiting = false

  const offStatus = ctx.webServer.register({
    kind: 'exact',
    path: '/api/dsh-exit-guard/status',
    handler: async (req, res) => {
      if (req.method !== 'GET') {
        sendJson(res, 405, { error: 'method-not-allowed' })
        return
      }
      try {
        sendJson(res, 200, await buildSnapshot(ctx))
      } catch (error) {
        log(ctx, 'warn', 'dsh-exit-guard: 读取运行状态失败', error)
        sendJson(res, 500, { error: 'snapshot-failed', message: String((error && error.message) || error) })
      }
    },
  })

  /**
   * 两个退出路由共用的处理：准入、取快照、按 force 决定是否检查忙碌。
   * @param {import('node:http').IncomingMessage} req - HTTP 请求。
   * @param {import('node:http').ServerResponse} res - HTTP 响应。
   * @param {boolean} force - true 时不看运行状态直接关停。
   * @returns {Promise<void>} 响应写完即完成。
   */
  async function handleExit(req, res, force) {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'method-not-allowed' })
      return
    }
    if (!admitted(req)) {
      // 没有准入头：可能不是本插件的按钮发来的请求，一律拒绝。
      sendJson(res, 403, { error: 'forbidden' })
      return
    }
    const rejection = peerRejection(ctx, req)
    if (rejection !== undefined) {
      // 不是已登录的浏览器 peer：拒绝关停请求。
      sendJson(res, rejection, { error: 'unauthorized' })
      return
    }
    let snapshot
    try {
      snapshot = await buildSnapshot(ctx)
    } catch (error) {
      log(ctx, 'warn', 'dsh-exit-guard: 退出前检查失败', error)
      sendJson(res, 500, { error: 'snapshot-failed', message: String((error && error.message) || error) })
      return
    }
    if (!snapshot.exitSupported) {
      sendJson(res, 501, {
        error: 'exit-unsupported',
        message: 'the launcher did not provide appExit; quit from the terminal instead',
        snapshot,
      })
      return
    }
    if (!force && snapshot.busy) {
      // 409：还有东西在跑，界面据此提示，不中断进程（强制退出路由不走这里）。
      sendJson(res, 409, { error: 'busy', snapshot })
      return
    }
    if (exiting) {
      sendJson(res, 202, { ok: true, exiting: true, snapshot })
      return
    }
    exiting = true
    if (force && snapshot.busy) log(ctx, 'info', 'dsh-exit-guard: 强制退出，正在中断进行中的工作')
    scheduleExit(ctx, res, snapshot)
  }

  const offExit = ctx.webServer.register({
    kind: 'exact',
    path: '/api/dsh-exit-guard/exit',
    handler: (req, res) => handleExit(req, res, false),
  })

  const offForce = ctx.webServer.register({
    kind: 'exact',
    path: '/api/dsh-exit-guard/force',
    handler: (req, res) => handleExit(req, res, true),
  })

  /**
   * 重启：和退出共用准入与忙碌检查，区别是关停前先安排好“接力”进程。
   * @param {import('node:http').IncomingMessage} req - HTTP 请求。
   * @param {import('node:http').ServerResponse} res - HTTP 响应。
   * @param {boolean} force - true 时不看运行状态直接重启。
   * @returns {Promise<void>} 响应写完即完成。
   */
  async function handleRestart(req, res, force) {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'method-not-allowed' })
      return
    }
    if (!admitted(req)) {
      sendJson(res, 403, { error: 'forbidden' })
      return
    }
    const rejection = peerRejection(ctx, req)
    if (rejection !== undefined) {
      sendJson(res, rejection, { error: 'unauthorized' })
      return
    }
    let snapshot
    try {
      snapshot = await buildSnapshot(ctx)
    } catch (error) {
      log(ctx, 'warn', 'dsh-exit-guard: 重启前检查失败', error)
      snapshot = null
    }
    if (typeof ctx.get('appExit') !== 'function') {
      sendJson(res, 501, {
        error: 'exit-unsupported',
        message: 'the launcher did not provide appExit; restart from the terminal instead',
        snapshot,
      })
      return
    }
    if (!force && snapshot !== null && snapshot.busy) {
      sendJson(res, 409, { error: 'busy', snapshot })
      return
    }
    if (exiting) {
      sendJson(res, 202, { ok: true, restarting: true, snapshot })
      return
    }
    const plan = planRestart(ctx)
    if (!plan.ok) {
      sendJson(res, 501, { error: 'restart-unsupported', message: plan.reason, snapshot })
      return
    }
    exiting = true
    const launched = launchRestart(plan)
    if (!launched.started && launched.reason !== 'spawn-disabled') {
      // 接力进程都没起来：不要退出，否则就真停了。
      exiting = false
      sendJson(res, 500, { error: 'restart-failed', message: launched.reason, logPath: plan.logPath, snapshot })
      return
    }
    log(ctx, 'info', 'dsh-exit-guard: 重启接力进程已启动，日志 ' + plan.logPath)
    sendJson(res, 200, {
      ok: true,
      restarting: true,
      forced: force && snapshot !== null && snapshot.busy ? true : undefined,
      logPath: plan.logPath,
      command: [plan.execPath, ...plan.args].join(' '),
      snapshot,
    })
    const exit = ctx.get('appExit')
    setTimeout(() => {
      try {
        exit(0)
      } catch (error) {
        log(ctx, 'error', 'dsh-exit-guard: 重启时调用 appExit 失败', error)
      }
    }, EXIT_GRACE_MS)
  }

  const offRestart = ctx.webServer.register({
    kind: 'exact',
    path: '/api/dsh-exit-guard/restart',
    handler: (req, res) => handleRestart(req, res, String(req.url || '').includes('force=1')),
  })

  return () => {
    offStatus()
    offExit()
    offForce()
    offRestart()
  }
}

/**
 * 插件入口。
 * @param {object} ctx - Host 插件上下文。
 * @returns {void}
 */
export function apply(ctx) {
  ctx.effect(() => mountRoutes(ctx), 'dsh-exit-guard: routes')
}
