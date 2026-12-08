/* dsh-exit-guard —— 浏览器半边。
 *
 * 位置：
 *   - 侧栏底部「设置」上方的动作行：退出按钮（折叠成 rail 时只留图标）。
 *   - shell.overlay 浮层：状态/提醒对话框（浮层在列之外，不会被侧栏裁切）。
 *
 * 行为：点按钮 → 问 Host 现在还有没有在跑的东西。
 *   空闲 → 1.2 秒后请求退出（期间可以取消），Host 用 launcher 的 appExit 优雅关停。
 *   忙   → 列出正在进行的对话、子智能体、后台任务、团队任务，不退出。
 *
 * 模块 id 必须等于 package.json 的 name，client-modules 会按包名核对启动图。
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-exit-guard',
  factory: (require) => {
    const React = require('react')
    const h = React.createElement

    const NS = 'dsh-exit-guard'
    const STATUS_URL = '/api/dsh-exit-guard/status'
    const EXIT_URL = '/api/dsh-exit-guard/exit'
    const FORCE_URL = '/api/dsh-exit-guard/force'
    /** 空闲时留给用户“反悔”的窗口。 */
    const AUTO_EXIT_MS = 1200
    /** 退出请求成功后，把界面切成“已关闭”的延迟。 */
    const CLOSED_FADE_MS = 1800

    const DICT = {
      zh: {
        'action.text': '退出',
        'action.label': '退出 DeepSeek Harness',
        'force.text': '强制退出',
        'force.label': '强制退出 DeepSeek Harness（不检查是否有对话在进行）',
        'dialog.force.title': '强制退出 DeepSeek Harness？',
        'dialog.force.sub': '不检查运行状态，立即关停进程。下表中正在进行的工作会被中断。',
        'dialog.force.clean': '当前没有进行中的工作，强制退出与普通退出效果相同。',
        'btn.force': '强制退出',
        'dialog.checking.title': '正在检查运行状态',
        'dialog.checking.sub': '正在确认是否有对话、子智能体或任务在运行…',
        'dialog.busy.title': '当前进程正在进行',
        'dialog.busy.sub': '已取消退出。等这些内容结束后，再点一次退出。',
        'dialog.idle.title': '没有进行中的对话或任务',
        'dialog.idle.sub': 'DeepSeek Harness 即将关闭，这时可以点“取消”。',
        'dialog.exiting.title': '正在关闭 DeepSeek Harness',
        'dialog.exiting.sub': '进程正在退出，页面连接会断开。',
        'dialog.exited.title': 'DeepSeek Harness 已关闭',
        'dialog.exited.sub': '现在可以关闭这个浏览器标签页了。',
        'dialog.error.title': '无法完成退出',
        'group.turn': '对话进行中',
        'group.subagent': '子智能体执行中',
        'group.job': '后台任务运行中',
        'group.teamTask': '团队任务进行中',
        'group.more': '另有 {count} 项未显示',
        'note.pendingTasks': '任务板还有 {count} 个待办任务（尚未开始）。',
        'note.schedules': '还有 {count} 个定时任务处于激活状态，退出后不会再触发。',
        'error.unsupported': '当前运行环境没有提供退出入口，请在启动 dsh 的终端里停止。',
        'error.network': '无法连接 DeepSeek Harness 进程。',
        'btn.close': '知道了',
        'btn.cancel': '取消',
        'btn.exitNow': '立即退出',
        'btn.retry': '重新检查',
        'btn.dismiss': '关闭',
      },
      en: {
        'action.text': 'Quit',
        'action.label': 'Quit DeepSeek Harness',
        'force.text': 'Force quit',
        'force.label': 'Force quit DeepSeek Harness without checking what is running',
        'dialog.force.title': 'Force quit DeepSeek Harness?',
        'dialog.force.sub': 'The process stops now without checking what is running. Work listed below will be interrupted.',
        'dialog.force.clean': 'Nothing is running, so force quit behaves like the normal quit.',
        'btn.force': 'Force quit',
        'dialog.checking.title': 'Checking what is running',
        'dialog.checking.sub': 'Looking for conversations, subagents and tasks that are still running…',
        'dialog.busy.title': 'This process is still busy',
        'dialog.busy.sub': 'Quit cancelled. Try again once these have finished.',
        'dialog.idle.title': 'Nothing is running',
        'dialog.idle.sub': 'DeepSeek Harness is about to quit — you can still cancel.',
        'dialog.exiting.title': 'Quitting DeepSeek Harness',
        'dialog.exiting.sub': 'The process is shutting down and this page will disconnect.',
        'dialog.exited.title': 'DeepSeek Harness has quit',
        'dialog.exited.sub': 'You can close this browser tab now.',
        'dialog.error.title': 'Could not quit',
        'group.turn': 'Conversations running',
        'group.subagent': 'Subagents running',
        'group.job': 'Background jobs running',
        'group.teamTask': 'Team tasks in progress',
        'group.more': '{count} more not shown',
        'note.pendingTasks': '{count} pending team tasks have not started.',
        'note.schedules': '{count} scheduled tasks are still active and will not fire after quitting.',
        'error.unsupported': 'This launcher provides no quit path; stop dsh in its terminal instead.',
        'error.network': 'Could not reach the DeepSeek Harness process.',
        'btn.close': 'Got it',
        'btn.cancel': 'Cancel',
        'btn.exitNow': 'Quit now',
        'btn.retry': 'Check again',
        'btn.dismiss': 'Close',
      },
    }

    const CSS = [
      // 退出是破坏性动作：文字与图标用 state-error-primary（浅色红 600 / 深色红 400），悬停用官方的 danger 底色。
      '.dseg-row{display:flex;align-items:center;gap:8px;width:100%;height:42px;margin:4px 0;padding:0 10px;box-sizing:border-box;border:none;border-radius:var(--dsw-radius-md,10px);background:transparent;color:var(--dsw-alias-state-error-primary,#e02424);font-family:inherit;font-size:14px;line-height:22px;cursor:pointer;overflow:hidden;text-align:left}',
      '.dseg-row:hover{background:var(--dsw-alias-interactive-bg-hover-danger,rgba(236,19,19,.08))}',
      '.dseg-row:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-state-error-primary,#e02424));outline-offset:-2px}',
      // 强制退出比普通退出更“重”：常驻一层淡红底，两个红行一眼能分清。
      '.dseg-rowForce{background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#e02424) 8%,transparent)}',
      '.dseg-rowForce:hover{background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#e02424) 16%,transparent)}',
      '.dseg-row.dseg-rail{width:36px;height:36px;justify-content:center;gap:0;padding:0;margin:4px auto}',
      '.dseg-rowLabel{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.dseg-icon{flex:none}',
      '.dseg-backdrop{position:fixed;inset:0;z-index:1000;display:flex;align-items:center;justify-content:center;padding:24px;background:var(--dsw-alias-bg-mask-1,rgba(0,0,0,.28));backdrop-filter:var(--dsw-mask-blur,none)}',
      '.dseg-dialog{width:440px;max-width:100%;max-height:min(78vh,640px);display:flex;flex-direction:column;background:var(--dsw-alias-bg-layer-2,var(--dsw-alias-bg-base,#fff));border:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.1));border-radius:var(--dsw-radius-panel,14px);box-shadow:var(--dsw-elevation-prominent,0 16px 40px rgba(0,0,0,.22));outline:none;overflow:hidden}',
      '.dseg-head{display:flex;gap:12px;padding:18px 18px 10px;align-items:flex-start}',
      '.dseg-headIcon{display:flex;align-items:center;justify-content:center;width:32px;height:32px;flex:none;border-radius:9px;background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#e02424) 12%,transparent);color:var(--dsw-alias-state-error-primary,#e02424)}',
      '.dseg-headText{min-width:0;flex:1}',
      '.dseg-title{margin:0;font-size:15px;font-weight:600;line-height:22px;color:var(--dsw-alias-label-primary,#1b1b1b)}',
      '.dseg-sub{margin:4px 0 0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#666)}',
      '.dseg-body{padding:0 18px 6px;overflow-y:auto;font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary,#555)}',
      '.dseg-group{margin:12px 0 0;padding:10px 12px;border:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.08));border-radius:10px;background:var(--dsw-alias-bg-layer-1,rgba(127,127,127,.06))}',
      '.dseg-groupTitle{margin:0 0 4px;font-size:12px;font-weight:600;line-height:18px;color:var(--dsw-alias-label-primary,#333)}',
      '.dseg-list{margin:0;padding:0;list-style:none}',
      '.dseg-item{display:flex;gap:8px;align-items:baseline;padding:2px 0;min-width:0}',
      '.dseg-itemLabel{color:var(--dsw-alias-label-primary,#222);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}',
      '.dseg-itemDetail{color:var(--dsw-alias-label-secondary,#777);font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:none;max-width:45%}',
      '.dseg-hint{margin:6px 0 0;font-size:12px;color:var(--dsw-alias-label-secondary,#777)}',
      '.dseg-notes{margin:12px 0 0}',
      '.dseg-note{margin:0 0 4px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#666)}',
      '.dseg-foot{display:flex;justify-content:flex-end;gap:8px;padding:14px 18px 16px;flex:none}',
      '.dseg-btn{height:32px;padding:0 14px;border-radius:var(--dsw-radius-md,8px);border:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.14));background:var(--dsw-alias-bg-layer-1,rgba(127,127,127,.08));color:var(--dsw-alias-label-primary,#222);font-family:inherit;font-size:13px;line-height:30px;cursor:pointer}',
      '.dseg-btn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.16))}',
      '.dseg-btn:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#2f6bff));outline-offset:2px}',
      // 主按钮：填充色和前景色必须成对取 token —— 暗色下 brand-primary 是近白色，写死 #fff 就成了白底白字。
      '.dseg-btnPrimary{background:var(--dsw-alias-button-primary-fill,var(--dsw-alias-brand-primary,#1b1b1b));border-color:transparent;color:var(--dsw-alias-label-primary-foreground,#fff)}',
      '.dseg-btnPrimary:hover{background:var(--dsw-alias-button-primary-hover,var(--dsw-alias-brand-primary,#1b1b1b))}',
      // 红色确认按钮：浅色描边 + 红字，两个主题下都够对比度（不靠白字压红底）。
      '.dseg-btnDanger{border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary,#e02424) 45%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#e02424) 10%,transparent);color:var(--dsw-alias-state-error-primary,#e02424)}',
      '.dseg-btnDanger:hover{background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#e02424) 18%,transparent)}',
    ].join('\n')

    /**
     * 取一个客户端服务。
     * @param {object} ctx - Client 插件上下文。
     * @param {string} name - 服务名。
     * @returns {any} 服务实例或 undefined。
     */
    function service(ctx, name) {
      try {
        return typeof ctx.get === 'function' ? ctx.get(name) : undefined
      } catch {
        return undefined
      }
    }

    /**
     * 当前语言：优先活动 locale，其次浏览器语言，最后回退中文。
     * 只有中文走 zh 字典，其它语言统一走 en。
     * @param {object} ctx - Client 插件上下文。
     * @returns {'zh'|'en'} 语言键。
     */
    function activeLang(ctx) {
      try {
        const locale = service(ctx, 'locale')
        const snapshot = locale && typeof locale.getSnapshot === 'function' ? locale.getSnapshot() : undefined
        const active = snapshot && typeof snapshot.active === 'string' ? snapshot.active : ''
        if (active !== '') return active.toLowerCase().indexOf('zh') === 0 ? 'zh' : 'en'
      } catch {
        /* 回退到浏览器语言 */
      }
      try {
        const nav = typeof navigator === 'undefined' ? '' : String(navigator.language || '')
        if (nav !== '') return nav.toLowerCase().indexOf('zh') === 0 ? 'zh' : 'en'
      } catch {
        /* 回退到中文 */
      }
      return 'zh'
    }

    /**
     * 极简外部 store：按钮和浮层是两个 slot 注册，用它在组件间同步状态。
     * @param {object} initial - 初始状态。
     * @returns {object} get/set/subscribe。
     */
    function createStore(initial) {
      let state = initial
      const listeners = new Set()
      return {
        get: () => state,
        set(next) {
          state = next
          for (const listener of [...listeners]) {
            try {
              listener()
            } catch {
              /* 一个订阅者出错不影响其它订阅者 */
            }
          }
        },
        subscribe(listener) {
          listeners.add(listener)
          return () => {
            listeners.delete(listener)
          }
        },
      }
    }

    /**
     * 订阅 store 的 hook。
     * @param {object} store - 外部 store。
     * @returns {object} 当前状态。
     */
    function useStore(store) {
      const [state, setState] = React.useState(store.get)
      React.useEffect(() => store.subscribe(() => setState(store.get())), [store])
      return state
    }

    /**
     * 语言切换时触发重渲染（翻译函数本身是闭包，不必重算）。
     * @param {object} ctx - Client 插件上下文。
     * @returns {number} 语言修订号。
     */
    function useLocaleTick(ctx) {
      const [tick, setTick] = React.useState(0)
      React.useEffect(() => {
        const locale = service(ctx, 'locale')
        if (locale === undefined || typeof locale.subscribe !== 'function') return undefined
        return locale.subscribe(() => setTick((value) => value + 1))
      }, [ctx])
      return tick
    }

    /**
     * 强制退出图标：电源外面套一圈警示，和普通退出区分开。
     * @param {{size?: number}} props - 尺寸。
     * @returns {object} React 元素。
     */
    function ForceIcon(props) {
      const size = props && props.size ? props.size : 18
      return h(
        'svg',
        {
          className: 'dseg-icon',
          width: size,
          height: size,
          viewBox: '0 0 24 24',
          fill: 'none',
          'aria-hidden': true,
        },
        h('path', { d: 'M12 4v7', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round' }),
        h('path', {
          d: 'M17.2 6.8a7.6 7.6 0 1 1-10.4 0',
          stroke: 'currentColor',
          strokeWidth: 2,
          strokeLinecap: 'round',
        }),
        // 闪电：表示“不等了，立刻断”
        h('path', {
          d: 'M12.9 11.2 9.9 15h2.2l-.9 3.6 3.2-4.2h-2.3l.8-3.2Z',
          fill: 'currentColor',
        }),
      )
    }

    /**
     * 电源图标。
     * @param {{size?: number}} props - 尺寸。
     * @returns {object} React 元素。
     */
    function PowerIcon(props) {
      const size = props && props.size ? props.size : 18
      return h(
        'svg',
        {
          className: 'dseg-icon',
          width: size,
          height: size,
          viewBox: '0 0 24 24',
          fill: 'none',
          'aria-hidden': true,
        },
        h('path', { d: 'M12 3.5v8.5', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round' }),
        h('path', {
          d: 'M17.66 6.34a8 8 0 1 1-11.32 0',
          stroke: 'currentColor',
          strokeWidth: 2,
          strokeLinecap: 'round',
        }),
      )
    }

    /**
     * 读状态：GET /api/dsh-exit-guard/status。
     * @returns {Promise<object>} 快照。
     */
    async function fetchStatus() {
      const response = await fetch(STATUS_URL, {
        method: 'GET',
        headers: { accept: 'application/json', 'x-dsh-exit-guard': '1' },
        cache: 'no-store',
      })
      let body = null
      try {
        body = await response.json()
      } catch {
        body = null
      }
      if (!response.ok || body === null) {
        throw new Error((body && body.message) || 'HTTP ' + response.status)
      }
      return body
    }

    /**
     * 请求退出：POST /api/dsh-exit-guard/exit，强制时改打 /force。
     * @param {boolean} [force] - true 时不看运行状态直接关停。
     * @returns {Promise<{status:number, ok:boolean, body:object|null}>} 响应。
     */
    async function postExit(force) {
      const response = await fetch(force ? FORCE_URL : EXIT_URL, {
        method: 'POST',
        headers: { accept: 'application/json', 'x-dsh-exit-guard': '1' },
        cache: 'no-store',
      })
      let body = null
      try {
        body = await response.json()
      } catch {
        body = null
      }
      return { status: response.status, ok: response.ok, body }
    }

    /**
     * 插件入口。
     * @param {object} ctx - Client 插件上下文。
     * @returns {void}
     */
    function apply(ctx) {
      const store = createStore({ open: false, phase: 'idle', snapshot: null, error: null, force: false })
      let timer = null
      let bound = null

      // 样式表随插件卸载移除。
      ctx.effect(() => {
        if (typeof document === 'undefined') return undefined
        const style = document.createElement('style')
        style.dataset.plugin = NS
        style.textContent = CSS
        document.head.appendChild(style)
        return () => {
          try {
            style.remove()
          } catch {
            /* 页面已在卸载 */
          }
        }
      }, 'dsh-exit-guard: styles')

      // 把文案登记进 Client locale；bind 成功就用框架翻译，失败则用本文件的字典。
      const locale = service(ctx, 'locale')
      if (locale !== undefined && typeof locale.register === 'function') {
        ctx.effect(() => {
          let off = null
          try {
            off = locale.register(NS, { zh: DICT.zh, en: DICT.en })
          } catch {
            off = null
          }
          try {
            bound = typeof locale.bind === 'function' ? locale.bind(NS) : null
          } catch {
            bound = null
          }
          return () => {
            bound = null
            if (typeof off === 'function') {
              try {
                off()
              } catch {
                /* 已经撤销过 */
              }
            }
          }
        }, 'dsh-exit-guard: locale')
      }

      /**
       * 翻译一个键。
       * @param {string} key - 文案键。
       * @param {object} [params] - 占位符参数。
       * @returns {string} 文案。
       */
      function t(key, params) {
        if (bound !== null) {
          try {
            const text = bound(key, params)
            if (typeof text === 'string' && text !== '' && text !== key) return text
          } catch {
            /* 回退到本地字典 */
          }
        }
        const dict = DICT[activeLang(ctx)] || DICT.zh
        let text = dict[key]
        if (text === undefined) text = DICT.en[key]
        if (text === undefined) text = key
        if (params) {
          for (const name of Object.keys(params)) text = text.split('{' + name + '}').join(String(params[name]))
        }
        return text
      }

      const patch = (next) => store.set(Object.assign({}, store.get(), next))

      function clearTimer() {
        if (timer !== null) {
          clearTimeout(timer)
          timer = null
        }
      }

      function close() {
        clearTimer()
        store.set({ open: false, phase: 'idle', snapshot: null, error: null, force: false })
      }

      /**
       * 真正发退出请求。
       * @param {boolean} [force] - 强制退出：不检查是否有对话在跑。
       * @returns {Promise<void>} 响应处理完即完成。
       */
      async function exitNow(force) {
        clearTimer()
        patch({ phase: 'exiting' })
        let result
        try {
          result = await postExit(force === true)
        } catch {
          // 进程已经走掉时 fetch 也会失败，按“已关闭”处理。
          patch({ open: true, phase: 'exited', snapshot: null, error: null })
          return
        }
        if (result.status === 409 && result.body && result.body.snapshot) {
          patch({ open: true, phase: 'busy', snapshot: result.body.snapshot, error: null })
          return
        }
        if (result.status === 501) {
          patch({ open: true, phase: 'error', snapshot: (result.body && result.body.snapshot) || null, error: t('error.unsupported') })
          return
        }
        if (!result.ok) {
          const message = (result.body && (result.body.message || result.body.error)) || 'HTTP ' + result.status
          patch({ open: true, phase: 'error', snapshot: null, error: String(message) })
          return
        }
        // Host 收到退出请求后还会留几百毫秒让响应送达，之后进程才真的结束。
        patch({ open: true, phase: 'exiting', snapshot: (result.body && result.body.snapshot) || null, error: null })
        timer = setTimeout(() => {
          timer = null
          patch({ phase: 'exited' })
        }, CLOSED_FADE_MS)
      }

      async function check() {
        clearTimer()
        store.set({ open: true, phase: 'checking', snapshot: null, error: null })
        let snapshot
        try {
          snapshot = await fetchStatus()
        } catch (error) {
          store.set({ open: true, phase: 'error', snapshot: null, error: t('error.network') })
          return
        }
        if (snapshot.exitSupported === false) {
          store.set({ open: true, phase: 'error', snapshot, error: t('error.unsupported') })
          return
        }
        if (snapshot.busy) {
          store.set({ open: true, phase: 'busy', snapshot, error: null })
          return
        }
        store.set({ open: true, phase: 'idle', snapshot, error: null })
        timer = setTimeout(() => {
          timer = null
          void exitNow()
        }, AUTO_EXIT_MS)
      }

      /**
       * 强制退出前的确认：取一次快照，把即将被中断的工作列出来。
       * 不因为 busy 而拒绝，只是让用户看清代价。
       * @returns {Promise<void>} 快照处理完即完成。
       */
      async function confirmForce() {
        clearTimer()
        store.set({ open: true, phase: 'checking', snapshot: null, error: null, force: true })
        let snapshot
        try {
          snapshot = await fetchStatus()
        } catch {
          // 取不到状态也要允许强制退出：这正是它存在的意义。
          store.set({ open: true, phase: 'confirmForce', snapshot: null, error: null, force: true })
          return
        }
        if (snapshot.exitSupported === false) {
          store.set({ open: true, phase: 'error', snapshot, error: t('error.unsupported'), force: true })
          return
        }
        store.set({ open: true, phase: 'confirmForce', snapshot, error: null, force: true })
      }

      /**
       * 侧栏底部按钮。
       * @param {{wide?: boolean}} props - 侧栏是否展开。
       * @returns {object} React 元素。
       */
      function ExitAction(props) {
        const wide = Boolean(props && props.wide)
        const state = useStore(store)
        useLocaleTick(ctx)
        return h(
          'button',
          {
            type: 'button',
            className: wide ? 'dseg-row' : 'dseg-row dseg-rail',
            title: t('action.label'),
            'aria-label': t('action.label'),
            'aria-haspopup': 'dialog',
            'aria-expanded': state.open ? 'true' : 'false',
            onClick: () => {
              if (state.open) close()
              else void check()
            },
          },
          h(PowerIcon, { size: wide ? 16 : 18 }),
          wide ? h('span', { className: 'dseg-rowLabel' }, t('action.text')) : null,
        )
      }

      /**
       * 侧栏底部的强制退出按钮：不检查运行状态，点开即确认。
       * @param {{wide?: boolean}} props - 侧栏是否展开。
       * @returns {object} React 元素。
       */
      function ForceAction(props) {
        const wide = Boolean(props && props.wide)
        const state = useStore(store)
        useLocaleTick(ctx)
        return h(
          'button',
          {
            type: 'button',
            className: wide ? 'dseg-row dseg-rowForce' : 'dseg-row dseg-rowForce dseg-rail',
            title: t('force.label'),
            'aria-label': t('force.label'),
            'aria-haspopup': 'dialog',
            'aria-expanded': state.open && state.force ? 'true' : 'false',
            onClick: () => {
              if (state.open) close()
              else void confirmForce()
            },
          },
          h(ForceIcon, { size: wide ? 16 : 18 }),
          wide ? h('span', { className: 'dseg-rowLabel' }, t('force.text')) : null,
        )
      }

      /**
       * 浮层对话框：状态检查、忙碌提醒、退出确认。
       * @returns {object|null} React 元素。
       */
      function ExitDialog() {
        const state = useStore(store)
        useLocaleTick(ctx)
        const dialogRef = React.useRef(null)

        React.useEffect(() => {
          if (!state.open) return undefined
          const node = dialogRef.current
          if (node !== null && typeof node.focus === 'function') node.focus()
          function onKeyDown(event) {
            if (event.key === 'Escape') {
              event.preventDefault()
              event.stopPropagation()
              close()
            }
          }
          document.addEventListener('keydown', onKeyDown, true)
          return () => document.removeEventListener('keydown', onKeyDown, true)
        }, [state.open])

        if (!state.open) return null

        const snapshot = state.snapshot
        const body = []
        let title = ''
        let subtitle = ''
        let actions = []

        if (state.phase === 'checking') {
          title = t('dialog.checking.title')
          subtitle = t('dialog.checking.sub')
          actions = [{ label: t('btn.cancel'), onClick: close }]
        } else if (state.phase === 'confirmForce') {
          title = t('dialog.force.title')
          subtitle = t('dialog.force.sub')
          actions = [
            { label: t('btn.cancel'), onClick: close },
            { label: t('btn.force'), tone: 'danger', onClick: () => void exitNow(true) },
          ]
        } else if (state.phase === 'busy') {
          title = t('dialog.busy.title')
          subtitle = t('dialog.busy.sub')
          actions = [
            { label: t('btn.retry'), onClick: () => void check() },
            { label: t('btn.close'), primary: true, onClick: close },
          ]
        } else if (state.phase === 'idle') {
          title = t('dialog.idle.title')
          subtitle = t('dialog.idle.sub')
          actions = [
            { label: t('btn.cancel'), onClick: close },
            { label: t('btn.exitNow'), tone: 'danger', onClick: () => void exitNow() },
          ]
        } else if (state.phase === 'exiting') {
          title = t('dialog.exiting.title')
          subtitle = t('dialog.exiting.sub')
        } else if (state.phase === 'exited') {
          title = t('dialog.exited.title')
          subtitle = t('dialog.exited.sub')
          actions = [{ label: t('btn.dismiss'), primary: true, onClick: close }]
        } else {
          title = t('dialog.error.title')
          subtitle = state.error === null ? '' : String(state.error)
          actions = [
            { label: t('btn.close'), onClick: close },
            { label: t('btn.retry'), primary: true, onClick: () => void check() },
          ]
        }

        // 忙碌/空闲/强制确认都展示分组明细与提示（空闲时通常只剩提示）。
        if (state.phase === 'busy' || state.phase === 'idle' || state.phase === 'confirmForce') {
          const groups = (snapshot && snapshot.groups) || {}
          const order = [
            ['turn', 'group.turn'],
            ['subagent', 'group.subagent'],
            ['job', 'group.job'],
            ['teamTask', 'group.teamTask'],
          ]
          for (const entry of order) {
            const kind = entry[0]
            const bucket = groups[kind]
            if (!bucket || !bucket.total) continue
            const items = (bucket.items || []).map((item) =>
              h(
                'li',
                { className: 'dseg-item', key: kind + ':' + item.id },
                h('span', { className: 'dseg-itemLabel' }, item.label || item.id),
                item.detail ? h('span', { className: 'dseg-itemDetail' }, item.detail) : null,
              ),
            )
            body.push(
              h(
                'section',
                { className: 'dseg-group', key: kind },
                h('h3', { className: 'dseg-groupTitle' }, t(entry[1]) + ' · ' + String(bucket.total)),
                h('ul', { className: 'dseg-list' }, items),
                bucket.total > (bucket.items || []).length
                  ? h('p', { className: 'dseg-hint' }, t('group.more', { count: bucket.total - (bucket.items || []).length }))
                  : null,
              ),
            )
          }
          const counts = (snapshot && snapshot.counts) || {}
          const notes = []
          if (state.phase === 'confirmForce' && body.length === 0) notes.push(t('dialog.force.clean'))
          if (counts.pendingTasks) notes.push(t('note.pendingTasks', { count: counts.pendingTasks }))
          if (counts.activeSchedules) notes.push(t('note.schedules', { count: counts.activeSchedules }))
          if (notes.length > 0) {
            body.push(
              h(
                'div',
                { className: 'dseg-notes', key: 'notes' },
                notes.map((text, index) => h('p', { className: 'dseg-note', key: String(index) }, text)),
              ),
            )
          }
        }

        return h(
          'div',
          {
            className: 'dseg-backdrop',
            onClick: (event) => {
              if (event.target === event.currentTarget) close()
            },
          },
          h(
            'div',
            {
              className: 'dseg-dialog',
              role: 'dialog',
              'aria-modal': 'true',
              'aria-labelledby': 'dseg-title',
              ...(subtitle === '' ? {} : { 'aria-describedby': 'dseg-sub' }),
              tabIndex: -1,
              ref: dialogRef,
            },
            h(
              'div',
              { className: 'dseg-head' },
              h('div', { className: 'dseg-headIcon' }, h(PowerIcon, { size: 18 })),
              h(
                'div',
                { className: 'dseg-headText' },
                h('h2', { className: 'dseg-title', id: 'dseg-title' }, title),
                subtitle === '' ? null : h('p', { className: 'dseg-sub', id: 'dseg-sub' }, subtitle),
              ),
            ),
            body.length > 0 ? h('div', { className: 'dseg-body' }, body) : null,
            actions.length === 0
              ? null
              : h(
                  'div',
                  { className: 'dseg-foot' },
                  actions.map((action, index) =>
                    h(
                      'button',
                      {
                        key: String(index),
                        type: 'button',
                        className:
                          action.tone === 'danger'
                            ? 'dseg-btn dseg-btnDanger'
                            : action.primary
                              ? 'dseg-btn dseg-btnPrimary'
                              : 'dseg-btn',
                        onClick: action.onClick,
                      },
                      action.label,
                    ),
                  ),
                ),
          ),
        )
      }

      // 侧栏底部（Settings 上方）的退出按钮。
      ctx.slots.inject('sidebar.footer.action', () =>
        ctx.slots.register(
          { name: 'sidebar.footer.action', id: 'dsh-exit-guard', order: 40, label: t('action.label') },
          ExitAction,
        ),
      )

      // 紧挨着它的强制退出：不看运行状态，带一步确认。
      ctx.slots.inject('sidebar.footer.action', () =>
        ctx.slots.register(
          { name: 'sidebar.footer.action', id: 'dsh-exit-guard-force', order: 41, label: t('force.label') },
          ForceAction,
        ),
      )

      // 浮层对话框：放在列之外，不会被侧栏滚动/裁切。
      ctx.slots.inject('shell.overlay', () =>
        ctx.slots.register({ name: 'shell.overlay', id: 'dsh-exit-guard-dialog', order: 60 }, ExitDialog),
      )
    }

    return { inject: ['slots'], apply }
  },
})
