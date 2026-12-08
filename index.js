/**
 * dsh-exit-guard —— Host 半边。
 *
 * 给浏览器半边提供两个只在本机 GUI 内使用的接口：
 *   GET  /api/dsh-exit-guard/status  查看现在还有没有对话/子智能体/任务在跑
 *   POST /api/dsh-exit-guard/exit    再检查一次；空闲才请求 launcher 优雅关停
 *
 * 关停走 launcher 提供的 `appExit(code)`（等同终端里 Ctrl+C 的那条有界关停路径：
 * 先 dispose 根 fiber，再退出进程），因此 Web 服务、后台任务、子进程都会按正常
 * 关闭顺序收尾；拿不到 appExit 时不会自作主张 process.exit，而是返回 501。
 */
import { buildSnapshot } from './lib/status.js'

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
 * 挂载路由；返回清理函数由 ctx.effect 负责，插件卸载或热替换时一起撤销。
 * @param {object} ctx - Host 插件上下文。
 * @returns {() => void} 撤销两个路由的清理函数。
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

  const offExit = ctx.webServer.register({
    kind: 'exact',
    path: '/api/dsh-exit-guard/exit',
    handler: async (req, res) => {
      if (req.method !== 'POST') {
        sendJson(res, 405, { error: 'method-not-allowed' })
        return
      }
      if (!admitted(req)) {
        // 没有准入头：可能不是本插件的按钮发来的请求，一律拒绝。
        sendJson(res, 403, { error: 'forbidden' })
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
      if (snapshot.busy) {
        // 409：还有东西在跑，界面据此提示，不中断进程。
        sendJson(res, 409, { error: 'busy', snapshot })
        return
      }
      if (exiting) {
        sendJson(res, 202, { ok: true, exiting: true, snapshot })
        return
      }
      exiting = true
      sendJson(res, 200, { ok: true, exiting: true, snapshot })
      const exit = ctx.get('appExit')
      setTimeout(() => {
        try {
          exit(0)
        } catch (error) {
          log(ctx, 'error', 'dsh-exit-guard: 调用 appExit 失败', error)
        }
      }, EXIT_GRACE_MS)
    },
  })

  return () => {
    offStatus()
    offExit()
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
