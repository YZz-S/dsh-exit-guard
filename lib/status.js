/**
 * 运行状态快照：在“退出 DeepSeek Harness”之前，判断现在还有没有
 * 对话、子智能体、后台任务或团队任务在跑。
 *
 * 只读、无副作用；所有可选的 Host 服务都通过 ctx.get() 取，缺了就跳过，
 * 这样插件在没有 Agent Teams / 子智能体 / 定时任务能力的 profile 里也能工作。
 * 本文件从 index.js 单独拆出来，方便 scripts/check.mjs 用假 ctx 直接测。
 */

/** 每个分组最多回传多少条，避免一次响应过大。 */
const MAX_ITEMS = 30

/** 后台任务里视为“还在执行”的状态。 */
const RUNNING_JOB_STATUS = new Set(['running', 'stopping'])

/** 任务板上视为“正在执行”的状态（pending 只是待办，不算执行）。 */
const RUNNING_TASK_STATUS = new Set(['in_progress'])

/**
 * 读取一个可选服务。
 * @param {object} ctx - Host 插件上下文。
 * @param {string} name - 服务键名。
 * @returns {any} 服务实例，或 undefined。
 */
function service(ctx, name) {
  try {
    return typeof ctx.get === 'function' ? ctx.get(name) : undefined
  } catch {
    return undefined
  }
}

/**
 * 从 Agent 句柄或 Session 仓库拿到 Session。
 * Agent 公共类型只声明了 id，运行期句柄还带 session；两条路都试一次。
 * @param {object} ctx - Host 插件上下文。
 * @param {object} agent - Agent 句柄。
 * @returns {any} Session，或 undefined。
 */
function sessionOf(ctx, agent) {
  if (agent && agent.session !== undefined) return agent.session
  try {
    const sessions = service(ctx, 'sessions')
    return sessions && typeof sessions.get === 'function' ? sessions.get(agent && agent.id) : undefined
  } catch {
    return undefined
  }
}

/**
 * 判断 Session 是不是一棵子智能体树的根（主对话）。
 * @param {any} session - Session。
 * @returns {boolean} 根会话为 true。
 */
function isRootSession(session) {
  const header = session && session.header
  if (header === undefined || header === null) return true
  return header.parentSession === undefined && header.origin !== 'subagent'
}

/**
 * 会话标题，取不到时返回 undefined。
 * @param {object} ctx - Host 插件上下文。
 * @param {any} session - Session。
 * @returns {string|undefined} 标题文本。
 */
function titleOf(ctx, session) {
  if (session === undefined) return undefined
  try {
    const titles = service(ctx, 'sessionTitle')
    const view = titles && typeof titles.get === 'function' ? titles.get(session) : undefined
    if (view && typeof view.title === 'string' && view.title.length > 0) return view.title
  } catch {
    /* 标题只是锦上添花 */
  }
  return undefined
}

/**
 * Agent 展示名：优先用子智能体路径名（如 reviewer/checker），其次会话标题，最后短 id。
 * @param {object} ctx - Host 插件上下文。
 * @param {object} agent - Agent 句柄。
 * @param {any} session - 对应 Session。
 * @returns {string} 展示名。
 */
function agentLabel(ctx, agent, session) {
  try {
    const subagents = service(ctx, 'subagents')
    const names = subagents && typeof subagents.namesOf === 'function' ? subagents.namesOf(agent) : undefined
    const self = names && typeof names.self === 'string' ? names.self : undefined
    if (self !== undefined && self !== 'lead' && self !== agent.id) return self
  } catch {
    /* 未托管的 Agent 可能取不到名字 */
  }
  const title = titleOf(ctx, session)
  if (title !== undefined) return title
  return String(agent && agent.id ? agent.id : '').slice(0, 8)
}

/**
 * 判断 Agent 是否正处在一轮对话中（等待审批或回答也算）。
 * 优先读运行期 status；读不到时退化为 Session 里未闭合的 turn。
 * @param {object} ctx - Host 插件上下文。
 * @param {object} agent - Agent 句柄。
 * @returns {boolean} 正在运行为 true。
 */
export function agentRunning(ctx, agent) {
  if (agent && typeof agent.status === 'string') return agent.status === 'running'
  try {
    const session = sessionOf(ctx, agent)
    const agents = service(ctx, 'agents')
    if (session !== undefined && agents && typeof agents.turnBoundaryOf === 'function') {
      const boundary = agents.turnBoundaryOf(session)
      return boundary !== undefined && boundary.openTurnStartSeq !== undefined && boundary.openTurnStartSeq !== null
    }
  } catch {
    /* 退化路径失败就当作没有在跑 */
  }
  return false
}

/**
 * 收集正在运行的对话与子智能体。
 * @param {object} ctx - Host 插件上下文。
 * @returns {{turn: object[], subagent: object[]}} 分组后的条目。
 */
export function collectAgents(ctx) {
  const groups = { turn: [], subagent: [] }
  const agents = service(ctx, 'agents')
  let list = []
  try {
    list = agents && typeof agents.list === 'function' ? agents.list() : []
  } catch {
    list = []
  }
  for (const agent of Array.isArray(list) ? list : []) {
    if (!agentRunning(ctx, agent)) continue
    const session = sessionOf(ctx, agent)
    const root = isRootSession(session)
    const item = { id: String(agent.id), label: agentLabel(ctx, agent, session) }
    const title = titleOf(ctx, session)
    if (title !== undefined && title !== item.label) item.detail = title
    if (root) groups.turn.push(item)
    else groups.subagent.push(item)
  }
  return groups
}

/**
 * 收集还在运行的后台任务（bash 后台作业等）。
 * 任务登记表按 owner 过滤，所以要按会话/Agent id 逐个问一次。
 * @param {object} ctx - Host 插件上下文。
 * @returns {object[]} 任务条目。
 */
export function collectJobs(ctx) {
  const jobs = service(ctx, 'jobs')
  if (jobs === undefined || typeof jobs.list !== 'function') return []
  const items = []
  const seen = new Set()
  const push = (job) => {
    if (job === undefined || job === null || seen.has(job.id)) return
    if (!RUNNING_JOB_STATUS.has(job.status)) return
    seen.add(job.id)
    items.push({ id: String(job.id), label: String(job.label || job.kind || job.id), status: job.status })
  }
  // 无主任务（没有 owner 的登记项）
  try {
    for (const job of jobs.list()) push(job)
  } catch {
    /* 某个生产者的列表失败不影响其它分组 */
  }
  const owners = new Set()
  try {
    const sessions = service(ctx, 'sessions')
    for (const session of sessions && typeof sessions.list === 'function' ? sessions.list() : []) owners.add(session.id)
  } catch {
    /* 忽略 */
  }
  try {
    const agents = service(ctx, 'agents')
    for (const agent of agents && typeof agents.list === 'function' ? agents.list() : []) owners.add(agent.id)
  } catch {
    /* 忽略 */
  }
  for (const owner of owners) {
    try {
      for (const job of jobs.list(owner)) {
        if (job && job.owner === owner) push(job)
      }
    } catch {
      /* 单个 owner 读取失败不影响结论 */
    }
  }
  return items
}

/**
 * 收集任务板：进行中的任务会阻止退出，待办任务只做提示。
 * 任务板挂在 Lead Session 上，所以只能通过活着的 Agent 读取。
 * @param {object} ctx - Host 插件上下文。
 * @returns {{inProgress: object[], pending: object[]}} 任务分组。
 */
export function collectTeamTasks(ctx) {
  const groups = { inProgress: [], pending: [] }
  const teams = service(ctx, 'agentTeams')
  if (teams === undefined) return groups
  const agents = service(ctx, 'agents')
  let list = []
  try {
    list = agents && typeof agents.list === 'function' ? agents.list() : []
  } catch {
    return groups
  }
  const seen = new Set()
  for (const agent of Array.isArray(list) ? list : []) {
    try {
      if (typeof teams.isEnabled === 'function' && !teams.isEnabled(agent)) continue
      const tasks = teams.listTasks(agent)
      for (const task of Array.isArray(tasks) ? tasks : []) {
        if (task === undefined || task === null || seen.has(task.id)) continue
        seen.add(task.id)
        const item = { id: String(task.id), label: String(task.subject || task.id) }
        if (typeof task.ownerName === 'string' && task.ownerName.length > 0) item.owner = task.ownerName
        if (RUNNING_TASK_STATUS.has(task.status)) groups.inProgress.push(item)
        else if (task.status === 'pending') groups.pending.push(item)
      }
    } catch {
      /* 不是团队会话、或任务板不可读：跳过 */
    }
  }
  return groups
}

/**
 * 统计仍在激活状态的定时任务（退出后它们不会再触发，只作提示）。
 * @param {object} ctx - Host 插件上下文。
 * @returns {Promise<number>} 激活任务数。
 */
export async function countActiveSchedules(ctx) {
  try {
    const schedule = service(ctx, 'schedule')
    if (schedule === undefined) return 0
    const entries = typeof schedule.catalog === 'function' ? await schedule.catalog() : []
    if (!Array.isArray(entries)) return 0
    return entries.filter((entry) => entry && entry.status === 'active').length
  } catch {
    return 0
  }
}

/**
 * 截断分组并保留总数。
 * @param {object[]} items - 原始条目。
 * @returns {{items: object[], total: number}} 可分页展示的分组。
 */
function group(items) {
  return { items: items.slice(0, MAX_ITEMS), total: items.length }
}

/**
 * 是否可以从界面退出当前进程（launcher 提供 appExit 才能优雅关停）。
 * @param {object} ctx - Host 插件上下文。
 * @returns {boolean} 支持退出为 true。
 */
export function exitSupported(ctx) {
  try {
    return typeof (typeof ctx.get === 'function' ? ctx.get('appExit') : undefined) === 'function'
  } catch {
    return false
  }
}

/**
 * 汇总一次运行状态快照。
 * @param {object} ctx - Host 插件上下文。
 * @returns {Promise<object>} 快照，busy 为 true 表示不应退出。
 */
export async function buildSnapshot(ctx) {
  const agents = collectAgents(ctx)
  const jobs = collectJobs(ctx)
  const team = collectTeamTasks(ctx)
  const activeSchedules = await countActiveSchedules(ctx)
  const groups = {
    turn: group(agents.turn),
    subagent: group(agents.subagent),
    job: group(jobs),
    teamTask: group(team.inProgress),
  }
  const busy = groups.turn.total + groups.subagent.total + groups.job.total + groups.teamTask.total > 0
  return {
    checkedAt: Date.now(),
    busy,
    exitSupported: exitSupported(ctx),
    groups,
    counts: {
      pendingTasks: team.pending.length,
      activeSchedules,
    },
  }
}
