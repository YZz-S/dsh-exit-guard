/**
 * 离线自检：用假 ctx 直接跑 Host 半边的判定与路由，不需要启动 DSH。
 *   node scripts/check.mjs
 * 覆盖：空闲/对话/子智能体/后台任务/团队任务/定时任务的判定，
 * 以及 /status 与 /exit 两个路由的状态码和 appExit 调用。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildSnapshot, agentRunning } from '../lib/status.js'
import { planRestart } from '../lib/restart.js'
import { apply } from '../index.js'

// 自检不真的拉起新进程：只验证计划与路由行为。
process.env.DSH_EXIT_GUARD_NO_SPAWN = '1'
const FAKE_HOME = mkdtempSync(join(tmpdir(), 'dsh-exit-guard-test-'))

let passed = 0
function ok(label) {
  passed += 1
  process.stdout.write('  ✓ ' + label + '\n')
}

/**
 * 造一个够用的假 Host 上下文。
 * @param {object} [services] - ctx.get() 能取到的服务。
 * @returns {{ctx: object, routes: Map<string, object>, effects: object[]}} 上下文与记录。
 */
function createCtx(services = {}) {
  const withHome = Object.assign({ profileContext: { home: FAKE_HOME } }, services)
  const routes = new Map()
  const effects = []
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    get(name) {
      return withHome[name]
    },
    effect(callback, label) {
      const off = callback()
      effects.push({ label, off })
      return () => {}
    },
    webServer: {
      register(route) {
        if (routes.has(route.path)) throw new Error('duplicate route ' + route.path)
        routes.set(route.path, route)
        return () => {
          routes.delete(route.path)
        }
      },
    },
  }
  return { ctx, routes, effects }
}

/**
 * 假会话。
 * @param {string} id - 会话 id。
 * @param {object} [header] - 额外头部字段。
 * @returns {object} Session 形状的对象。
 */
function session(id, header = {}) {
  return { id, header: Object.assign({ id }, header) }
}

/**
 * 假 Agent。
 * @param {object} init - id/status/session/...
 * @returns {object} Agent 形状的对象。
 */
function agent(init) {
  return Object.assign({ status: 'idle' }, init)
}

/**
 * 调一次路由，返回 { statusCode, body }。
 * @param {object} route - 路由注册项。
 * @param {string} method - HTTP 方法。
 * @param {object} [headers] - 请求头。
 * @returns {Promise<{statusCode: number, body: any}>} 结果。
 */
function invoke(route, method, headers = { 'x-dsh-exit-guard': '1' }) {
  return new Promise((resolve, reject) => {
    const res = {
      statusCode: 0,
      writeHead(status) {
        this.statusCode = status
      },
      end(payload) {
        let body = null
        try {
          body = payload ? JSON.parse(payload) : null
        } catch (error) {
          body = payload
        }
        resolve({ statusCode: this.statusCode, body })
      },
    }
    try {
      Promise.resolve(route.handler({ method, url: '/', headers }, res)).catch(reject)
    } catch (error) {
      reject(error)
    }
  })
}

process.stdout.write('dsh-exit-guard host self-check\n')

// 1) 什么都没有：可以退出。
{
  const { ctx } = createCtx({ appExit: () => {} })
  const snapshot = await buildSnapshot(ctx)
  assert.equal(snapshot.busy, false)
  assert.equal(snapshot.exitSupported, true)
  assert.equal(snapshot.groups.turn.total, 0)
  ok('空闲时 busy=false')
}

// 2) 主对话在跑：阻止退出，并带上标题。
{
  const rootSession = session('s-root')
  const { ctx } = createCtx({
    agents: {
      list: () => [agent({ id: 's-root', status: 'running', session: rootSession })],
      turnBoundaryOf: () => ({ openTurnStartSeq: 1 }),
    },
    sessionTitle: { get: () => ({ title: '整理周报' }) },
  })
  const snapshot = await buildSnapshot(ctx)
  assert.equal(snapshot.busy, true)
  assert.equal(snapshot.groups.turn.total, 1)
  assert.equal(snapshot.groups.turn.items[0].label, '整理周报')
  ok('主对话 running 时 busy=true 且带标题')
}

// 3) 子智能体在跑：归到 subagent 分组，不混进主对话。
{
  const childSession = session('s-child', { parentSession: 's-root', origin: 'subagent' })
  const { ctx } = createCtx({
    agents: { list: () => [agent({ id: 's-child', status: 'running', session: childSession })] },
  })
  const snapshot = await buildSnapshot(ctx)
  assert.equal(snapshot.groups.turn.total, 0)
  assert.equal(snapshot.groups.subagent.total, 1)
  assert.equal(snapshot.groups.subagent.items[0].id, 's-child')
  ok('子智能体 running 归入 subagent 分组')
}

// 4) status 读不到时退化用未闭合 turn。
{
  const rootSession = session('s-x')
  const services = {
    agents: { turnBoundaryOf: () => ({ openTurnStartSeq: 7 }) },
    sessions: { get: () => rootSession },
  }
  const ctx = { get: (name) => services[name] }
  assert.equal(agentRunning(ctx, { id: 's-x' }), true)
  services.agents.turnBoundaryOf = () => ({ openTurnStartSeq: null })
  assert.equal(agentRunning(ctx, { id: 's-x' }), false)
  ok('status 缺失时用 turn 边界退化判定')
}

// 5) 后台任务：按 owner 查出运行中的任务，已完成的不算。
{
  const owner = 's-owner'
  const baseSession = session(owner)
  const jobs = {
    list(caller) {
      const all = [
        { id: 'job-run', kind: 'bash', label: 'npm test', owner, status: 'running' },
        { id: 'job-done', kind: 'bash', label: 'npm build', owner, status: 'completed' },
        { id: 'job-orphan', kind: 'bash', label: 'sleep 9', owner: undefined, status: 'stopping' },
      ]
      if (caller === undefined) return all.filter((job) => job.owner === undefined)
      return all.filter((job) => job.owner === undefined || job.owner === caller)
    },
  }
  const { ctx } = createCtx({ jobs, sessions: { list: () => [baseSession] } })
  const snapshot = await buildSnapshot(ctx)
  assert.equal(snapshot.busy, true)
  assert.equal(snapshot.groups.job.total, 2)
  const ids = snapshot.groups.job.items.map((item) => item.id).sort()
  assert.deepEqual(ids, ['job-orphan', 'job-run'])
  ok('后台任务只统计 running/stopping')
}

// 6) 团队任务：in_progress 阻止退出，pending 只计数。
{
  const lead = session('s-lead')
  const { ctx } = createCtx({
    agents: { list: () => [agent({ id: 's-lead', status: 'idle', session: lead })] },
    agentTeams: {
      isEnabled: () => true,
      listTasks: () => [
        { id: 't1', subject: '写测试', status: 'in_progress', ownerName: 'reviewer' },
        { id: 't2', subject: '补文档', status: 'pending' },
        { id: 't3', subject: '已完成的', status: 'completed' },
      ],
    },
  })
  const snapshot = await buildSnapshot(ctx)
  assert.equal(snapshot.groups.teamTask.total, 1)
  assert.equal(snapshot.groups.teamTask.items[0].label, '写测试')
  assert.equal(snapshot.groups.teamTask.items[0].owner, 'reviewer')
  assert.equal(snapshot.counts.pendingTasks, 1)
  assert.equal(snapshot.busy, true)
  ok('团队任务 in_progress 阻止退出，pending 只提示')
}

// 7) 定时任务与“没有 appExit”的判定。
{
  const { ctx } = createCtx({
    schedule: { catalog: async () => [{ status: 'active' }, { status: 'ended' }, { status: 'active' }] },
  })
  const snapshot = await buildSnapshot(ctx)
  assert.equal(snapshot.counts.activeSchedules, 2)
  assert.equal(snapshot.exitSupported, false)
  assert.equal(snapshot.busy, false)
  ok('激活定时任务计数 + 无 appExit 时 exitSupported=false')
}

// 8) 路由：/status 只接受 GET；/exit 忙时 409、空闲时 200 并调用 appExit。
{
  const rootSession = session('s-busy')
  let running = true
  const exits = []
  const { ctx, routes, effects } = createCtx({
    appExit: (code) => exits.push(code),
    agents: {
      list: () => [agent({ id: 's-busy', status: running ? 'running' : 'idle', session: rootSession })],
    },
  })
  apply(ctx)
  assert.equal(routes.size, 4)

  const statusRoute = routes.get('/api/dsh-exit-guard/status')
  const exitRoute = routes.get('/api/dsh-exit-guard/exit')

  const wrongMethod = await invoke(statusRoute, 'POST')
  assert.equal(wrongMethod.statusCode, 405)

  const busyStatus = await invoke(statusRoute, 'GET')
  assert.equal(busyStatus.statusCode, 200)
  assert.equal(busyStatus.body.busy, true)

  const busyExit = await invoke(exitRoute, 'POST')
  assert.equal(busyExit.statusCode, 409)
  assert.equal(busyExit.body.error, 'busy')
  assert.equal(exits.length, 0, '忙的时候不能退出')
  ok('/status 200 + /exit 忙时 409 且不退出')

  const forged = await invoke(exitRoute, 'POST', {})
  assert.equal(forged.statusCode, 403, '缺准入头应拒绝')
  assert.equal(exits.length, 0, '缺准入头时不能退出')
  ok('/exit 缺准入头时 403')

  running = false
  const idleExit = await invoke(exitRoute, 'POST')
  assert.equal(idleExit.statusCode, 200)
  assert.equal(idleExit.body.exiting, true)
  await new Promise((resolve) => setTimeout(resolve, 700))
  assert.deepEqual(exits, [0], '空闲时应调用 appExit(0)')
  ok('/exit 空闲时 200 并调用 appExit(0)')

  effects.forEach((entry) => entry.off())
  assert.equal(routes.size, 0, '效果撤销后路由应全部移除')
  ok('插件卸载撤销全部路由')
}

// 9) /force：忙的时候也照退，并把快照回给界面；准入头同样必需。
{
  let running = true
  const exits = []
  const { ctx, routes } = createCtx({
    appExit: (code) => exits.push(code),
    agents: {
      list: () => [agent({ id: 's-busy', status: running ? 'running' : 'idle', session: session('s-busy') })],
    },
  })
  apply(ctx)
  const forceRoute = routes.get('/api/dsh-exit-guard/force')
  assert.ok(forceRoute !== undefined, '/force 路由应存在')

  const wrongMethod = await invoke(forceRoute, 'GET')
  assert.equal(wrongMethod.statusCode, 405)

  const forged = await invoke(forceRoute, 'POST', {})
  assert.equal(forged.statusCode, 403, '缺准入头应拒绝')

  const busyForce = await invoke(forceRoute, 'POST')
  assert.equal(busyForce.statusCode, 200, '强制退出不检查忙碌')
  assert.equal(busyForce.body.exiting, true)
  assert.equal(busyForce.body.forced, true, '应标明这次是强制退出')
  assert.equal(busyForce.body.snapshot.busy, true, '应回传被中断的快照')
  await new Promise((resolve) => setTimeout(resolve, 700))
  assert.deepEqual(exits, [0], '忙碌时也应调用 appExit(0)')
  ok('/force 忙时 200 + forced + 调用 appExit(0)，准入头必需')
}

// 10) 有 connection 服务时：无 cookie 的 POST 被拒，已登录 peer 才放行。
{
  const exits = []
  const { ctx, routes } = createCtx({
    appExit: (code) => exits.push(code),
    agents: { list: () => [] },
    connection: {
      admit(request) {
        const cookie = request.headers === undefined ? undefined : request.headers.cookie
        return typeof cookie === 'string' && cookie.length > 0 ? { peer: { id: 'p' } } : { rejection: 401 }
      },
    },
  })
  apply(ctx)
  const exitRoute = routes.get('/api/dsh-exit-guard/exit')
  const forceRoute = routes.get('/api/dsh-exit-guard/force')

  const anonymous = await invoke(exitRoute, 'POST')
  assert.equal(anonymous.statusCode, 401, '没有登录 cookie 不能退出')
  assert.equal(exits.length, 0)

  const anonymousForce = await invoke(forceRoute, 'POST')
  assert.equal(anonymousForce.statusCode, 401, '没有登录 cookie 也不能强制退出')
  assert.equal(exits.length, 0)

  // 已登录 peer（带 cookie）：走正常路径。
  const authed = await invoke(forceRoute, 'POST', { 'x-dsh-exit-guard': '1', cookie: 'dsh=token' })
  assert.equal(authed.statusCode, 200)
  await new Promise((resolve) => setTimeout(resolve, 700))
  assert.deepEqual(exits, [0])
  ok('connection 核对：匿名 401，登录 peer 才允许关停')
}

// 11) 没有 appExit 时 /force 也返回 501，不擅自 process.exit。
{
  const { ctx, routes } = createCtx({ agents: { list: () => [] } })
  apply(ctx)
  const forceRoute = routes.get('/api/dsh-exit-guard/force')
  const unsupported = await invoke(forceRoute, 'POST')
  assert.equal(unsupported.statusCode, 501)
  assert.equal(unsupported.body.error, 'exit-unsupported')
  ok('/force 无 appExit 时 501')
}

// 12) 重启计划：命令行、日志、等待参数齐备。
{
  const { ctx } = createCtx({})
  const plan = planRestart(ctx)
  assert.equal(plan.ok, true, '当前运行方式应可重启：' + (plan.ok ? '' : plan.reason))
  assert.equal(plan.execPath, process.execPath)
  assert.ok(Array.isArray(plan.args) && plan.args.length > 0, '应能还原命令行参数')
  assert.ok(plan.logPath.startsWith(FAKE_HOME), '日志应落在 DSH home 的 logs 下：' + plan.logPath)
  assert.ok(existsSync(plan.logPath), '日志文件应已创建')
  assert.ok(readFileSync(plan.logPath, 'utf8').includes('restart requested'), '日志应写下重启请求')
  assert.equal(plan.parentPid, process.pid)
  // argv 必须原样重放：自检脚本的入口就是 argv[1]，重启后仍应是同一条命令。
  assert.equal(plan.args[0], process.argv[1], '重启命令的第一个参数应是原入口脚本')
  assert.deepEqual(plan.args.slice(1), process.argv.slice(2), '其余参数应与原命令行一致')
  assert.ok(plan.parentWaitMs > 0 && plan.pollMs > 0 && plan.settleMs >= 0)
  ok('重启计划：可执行路径 + 参数 + 日志')
}

// 13) /restart：忙时 409、强制 200、匿名 401，且都调用 appExit(0)。
{
  let running = true
  const exits = []
  const { ctx, routes } = createCtx({
    appExit: (code) => exits.push(code),
    connection: {
      admit(request) {
        const cookie = request.headers === undefined ? undefined : request.headers.cookie
        return typeof cookie === 'string' && cookie.length > 0 ? { peer: { id: 'p' } } : { rejection: 401 }
      },
    },
    agents: {
      list: () => [agent({ id: 's-busy', status: running ? 'running' : 'idle', session: session('s-busy') })],
    },
  })
  apply(ctx)
  const restartRoute = routes.get('/api/dsh-exit-guard/restart')
  assert.ok(restartRoute !== undefined, '/restart 路由应存在')

  const wrongMethod = await invoke(restartRoute, 'GET')
  assert.equal(wrongMethod.statusCode, 405)

  const forged = await invoke(restartRoute, 'POST', {})
  assert.equal(forged.statusCode, 403, '缺准入头应拒绝')

  const anonymous = await invoke(restartRoute, 'POST')
  assert.equal(anonymous.statusCode, 401, '未登录 peer 应拒绝')

  const busy = await invoke(restartRoute, 'POST', { 'x-dsh-exit-guard': '1', cookie: 'dsh=t' })
  assert.equal(busy.statusCode, 409, '有对话在跑时普通重启应被拒')
  assert.equal(exits.length, 0)

  // ?force=1：不检查忙碌。
  const forced = await invoke(
    { handler: (req, res) => restartRoute.handler({ ...req, url: '/api/dsh-exit-guard/restart?force=1' }, res) },
    'POST',
    { 'x-dsh-exit-guard': '1', cookie: 'dsh=t' },
  )
  assert.equal(forced.statusCode, 200, '强制重启应成功')
  assert.equal(forced.body.restarting, true)
  assert.equal(forced.body.forced, true)
  assert.ok(typeof forced.body.logPath === 'string' && forced.body.logPath.length > 0, '应回传日志路径')
  await new Promise((resolve) => setTimeout(resolve, 700))
  assert.deepEqual(exits, [0], '重启后应调用 appExit(0)')
  ok('/restart 忙时 409、?force=1 时 200 并 appExit(0)，准入与登录核对生效')
}

process.stdout.write('\n' + passed + ' checks passed\n')
