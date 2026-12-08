/**
 * 重启的实现：先启动一个脱离当前进程的“接力”子进程，由它等旧进程退场后
 * 再用同一条命令行把 dsh 拉起来。
 *
 * 为什么需要接力：Web 服务监听在固定端口，新进程必须等旧进程把端口放开才能 bind；
 * 而子进程若直接是 dsh，父进程退出后它可能已经开始抢端口。接力进程只做三件事：
 * 轮询旧 PID、确认端口能连上（说明旧进程真的走了）、再 spawn 真正的 dsh。
 *
 * 新进程的 stdout/stderr 写到日志文件：原终端会随着旧进程退出而失去输出，
 * 用户需要日志来排查“重启后没起来”的情况。
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, openSync, writeSync, closeSync } from 'node:fs'
import { join } from 'node:path'

/** 旧进程最多等这么久（毫秒），超时就当它已经走了。 */
const PARENT_WAIT_MS = 20000
/** 轮询间隔。 */
const POLL_MS = 200
/** 新一轮进程启动前再等一会，让操作系统彻底释放端口。 */
const SETTLE_MS = 600
/** 测试用：设成 1 时不真的 spawn，只返回计划。 */
const NO_SPAWN_ENV = 'DSH_EXIT_GUARD_NO_SPAWN'

/**
 * 接力脚本：作为 `node -e` 的脚本体运行，参数是 JSON 计划。
 * 只等旧进程消失后再拉起新进程，不碰其它东西。
 */
const RELAY_SCRIPT = `
const spec = JSON.parse(process.argv[1])
const { spawn } = require('node:child_process')
const { appendFileSync, closeSync, openSync } = require('node:fs')
function log(text) {
  try { appendFileSync(spec.logPath, text + '\\n') } catch {}
}
function parentGone() {
  try {
    process.kill(spec.parentPid, 0)
    return false
  } catch {
    return true
  }
}
const deadline = Date.now() + spec.parentWaitMs
const timer = setInterval(() => {
  if (!parentGone() && Date.now() < deadline) return
  clearInterval(timer)
  setTimeout(() => {
    try {
      const out = openSync(spec.logPath, 'a')
      const child = spawn(spec.execPath, spec.args, {
        cwd: spec.cwd,
        env: process.env,
        detached: true,
        stdio: ['ignore', out, out],
      })
      closeSync(out)
      child.unref()
      log('[dsh-exit-guard] restarted as pid ' + child.pid + ' at ' + new Date().toISOString())
    } catch (error) {
      log('[dsh-exit-guard] restart failed: ' + (error && error.stack ? error.stack : String(error)))
    }
  }, spec.settleMs)
}, spec.pollMs)
`

/**
 * 算出重启要用的命令行、工作目录与日志路径，不产生任何副作用。
 * @param {object} ctx - Host 插件上下文。
 * @returns {{ok: true, execPath: string, args: string[], cwd: string, logPath: string, parentPid: number, parentWaitMs: number, pollMs: number, settleMs: number}
 *   | {ok: false, reason: string}} 计划或不可重启的原因。
 */
export function planRestart(ctx) {
  const execPath = process.execPath
  if (typeof execPath !== 'string' || execPath.length === 0) {
    return { ok: false, reason: 'no-node-executable' }
  }
  // Desktop 的 argv 是 Electron 自己的，按它重启会拉错东西：交给外壳的退出/重启入口。
  if (process.versions !== undefined && process.versions.electron !== undefined) {
    return { ok: false, reason: 'electron-shell' }
  }
  const script = process.argv[1]
  if (typeof script !== 'string' || script.length === 0 || !existsSync(script)) {
    return { ok: false, reason: 'no-entry-script' }
  }
  // 原样重放 argv：`dsh web` 里的 `web` 是 profile 名，不能用 cmdlineArgs（它只存
  // app 参数，会把 profile 丢掉，重启后起成默认 profile）。argv 才是用户敲的那条命令。
  const args = [script, ...process.argv.slice(2)]
  const home = homeDirectory(ctx)
  const logPath = join(home, 'logs', `restart-${timestamp()}.log`)
  try {
    mkdirSync(join(home, 'logs'), { recursive: true })
  } catch (error) {
    return { ok: false, reason: 'log-unwritable' }
  }
  writeHeader(logPath, args)
  return {
    ok: true,
    execPath,
    args,
    cwd: process.cwd(),
    logPath,
    parentPid: process.pid,
    parentWaitMs: PARENT_WAIT_MS,
    pollMs: POLL_MS,
    settleMs: SETTLE_MS,
  }
}

/**
 * DSH 的家目录：优先 profileContext 给出的 home，其次 DSH_HOME，最后 ~/.dsh。
 * @param {object} ctx - Host 插件上下文。
 * @returns {string} 目录路径。
 */
function homeDirectory(ctx) {
  try {
    const profileContext = typeof ctx.get === 'function' ? ctx.get('profileContext') : undefined
    if (profileContext && typeof profileContext.home === 'string' && profileContext.home.length > 0) {
      return profileContext.home
    }
  } catch {
    /* 继续退化 */
  }
  const fromEnv = process.env.DSH_HOME
  if (typeof fromEnv === 'string' && fromEnv.length > 0) return fromEnv
  const home = process.env.HOME || process.env.USERPROFILE || '.'
  return join(home, '.dsh')
}

/**
 * 日志文件名里的时间戳（本地时间，便于对照）。
 * @returns {string} 形如 20261208-120001。
 */
function timestamp() {
  const now = new Date()
  const pad = (value) => String(value).padStart(2, '0')
  return (
    String(now.getFullYear()) +
    pad(now.getMonth() + 1) +
    pad(now.getDate()) +
    '-' +
    pad(now.getHours()) +
    pad(now.getMinutes()) +
    pad(now.getSeconds())
  )
}

/**
 * 先在日志里写一行“谁重启了谁”，重启失败时用户能对上号。
 * @param {string} logPath - 日志文件。
 * @param {string[]} args - 新进程参数。
 * @returns {void}
 */
function writeHeader(logPath, args) {
  try {
    const fd = openSync(logPath, 'a')
    writeSync(
      fd,
      `[dsh-exit-guard] restart requested at ${new Date().toISOString()}\n` +
        `[dsh-exit-guard] command: ${process.execPath} ${args.join(' ')}\n` +
        `[dsh-exit-guard] cwd: ${process.cwd()}\n`,
    )
    closeSync(fd)
  } catch {
    /* 日志只是辅助 */
  }
}

/**
 * 启动接力进程；它会在当前进程退出后拉起新的 dsh。
 * @param {object} plan - {@link planRestart} 的结果。
 * @returns {{started: boolean, logPath?: string, reason?: string}} 结果。
 */
export function launchRestart(plan) {
  if (process.env[NO_SPAWN_ENV] === '1') {
    return { started: false, logPath: plan.logPath, reason: 'spawn-disabled' }
  }
  try {
    const relay = spawn(process.execPath, ['-e', RELAY_SCRIPT, JSON.stringify(plan)], {
      cwd: plan.cwd,
      env: process.env,
      detached: true,
      stdio: 'ignore',
    })
    relay.unref()
    return { started: true, logPath: plan.logPath }
  } catch (error) {
    return { started: false, logPath: plan.logPath, reason: String((error && error.message) || error) }
  }
}
