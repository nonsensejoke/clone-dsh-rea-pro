window.__ModuleLoader__.load({
  id: 'dsh-rea-pro',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const STATUS_PATH = '/dsh-rea/status'
    const TOGGLE_PATH = '/dsh-rea/toggle'
    const REQUEST_TIMEOUT_MS = 10000
    const POLL_MS = 800
    const POLL_TIMEOUT_MS = 90000
    const NAMESPACE = 'dsh-rea-session-switch'
    const dictionaries = {
      en: {
        on: 'REA this session on', off: 'REA this session off', unknown: 'REA this session',
        switchLabel: 'REA for this session', help: 'REA session help and status',
        loading: 'Loading', connecting: 'Connecting', unavailable: 'Not ready', retry: 'Retry', refresh: 'Refresh',
        retryConnection: 'Retry connecting REA for this session', retryStatus: 'Reload REA status for this session',
        turnOn: 'Turn REA on for this session', turnOff: 'Turn REA off for this session',
        ready: 'REA tools are ready.', disabled: 'REA is off for this session.',
        pending: 'REA is enabled for this session; its tools are not ready yet.',
        saved: 'Saved', savedHint: 'This session is not running an Agent. The REA setting is saved for when you next continue the session; changing it will not wake the teammate.',
        scope: 'Controls only the rea server for this session. The independent rea-remote server is not controlled by this switch.',
        parent: 'Inherited from parent session {sessionId}.', source: 'Setting source: {origin}.',
        conflict: 'Changed elsewhere. Review the current state before trying again.',
        conflictShort: 'Changed elsewhere', timeout: 'REA request or connection timed out. Retry to refresh or reconnect.',
        timeoutShort: 'Timed out', sessionNotReady: 'This session is still initializing. Retry shortly to reload its REA status.',
        sessionNotReadyShort: 'Initializing',
        failure: 'Could not load or update REA status.', invalid: 'The server returned an invalid session status.',
        originDefault: 'Default (off)', originSession: 'This session', originParent: 'Parent session',
      },
      zh: {
        on: 'REA 本会话开', off: 'REA 本会话关', unknown: 'REA 本会话',
        switchLabel: '本会话 REA', help: 'REA 本会话帮助与状态',
        loading: '载入中', connecting: '连接中', unavailable: '未就绪', retry: '重试', refresh: '刷新',
        retryConnection: '重试连接本会话的 REA', retryStatus: '重新载入本会话的 REA 状态',
        turnOn: '开启本会话的 REA', turnOff: '关闭本会话的 REA',
        ready: 'REA 工具已就绪。', disabled: '本会话的 REA 已关闭。',
        pending: '本会话的 REA 已开启，但工具尚未就绪。',
        saved: '已保存', savedHint: '当前会话未运行 Agent。REA 设置已保存，下次继续会话时生效；切换不会唤醒队员。',
        scope: '仅控制本会话的 rea 服务器，不控制独立的 rea-remote 服务器。',
        parent: '继承自父会话 {sessionId}。', source: '设置来源：{origin}。',
        conflict: '状态已被其他操作修改。请确认当前状态后再操作。',
        conflictShort: '状态已变更', timeout: 'REA 请求或连接超时，可重试刷新或重连。',
        timeoutShort: '已超时', sessionNotReady: '本会话的状态尚未初始化，请稍后重试载入 REA 状态。',
        sessionNotReadyShort: '初始化中',
        failure: '无法读取或更新 REA 状态。', invalid: '服务器返回的会话状态无效。',
        originDefault: '默认（关闭）', originSession: '本会话', originParent: '父会话',
      },
    }

    const initialView = () => ({ snapshot: null, known: false, busy: true, polling: false, retrying: false, error: '', notice: '' })
    const fault = (key, detail = '') => Object.assign(new Error(detail), { key })
    // An explicit cold session stores intent only. Missing resident retains the
    // legacy server behavior, where enabled-but-unready means a live connection.
    const needsConnection = (snapshot) => snapshot?.resident !== false && snapshot?.enabled === true && snapshot.ready !== true

    // Transient conflict notices must not hide an active error, a request, or
    // connection progress. Retain the retry cell while its request is pending.
    function presentView(view, retryFocused = false) {
      const saved = view.snapshot?.resident === false
      const unready = needsConnection(view.snapshot)
      const statusKey = view.error
        ? view.error === 'timeout' ? 'timeoutShort' : view.error === 'sessionNotReady' ? 'sessionNotReadyShort' : 'unavailable'
        : view.busy ? 'loading' : view.polling ? 'connecting'
          : unready ? 'unavailable' : view.notice ? 'conflictShort' : saved ? 'saved' : ''
      return {
        statusKey,
        hintKey: view.known ? saved ? 'savedHint' : !view.snapshot.enabled ? 'disabled' : view.snapshot.ready ? 'ready' : 'pending'
          : view.busy ? 'loading' : 'failure',
        retryTitleKey: view.known && unready ? 'retryConnection' : 'retryStatus',
        retryLabelKey: saved || view.snapshot?.ready || (view.known && !view.snapshot.enabled) ? 'refresh' : 'retry',
        showRetry: retryFocused || view.retrying || (!view.busy && Boolean(view.error || !view.known || (unready && !view.polling))),
        retryDisabled: view.busy,
      }
    }

    // Every request has its own timeout, and inherits the current session/action
    // cancellation. In particular, aborting a POST never causes an automatic retry.
    async function request(path, body, signal) {
      const controller = new AbortController()
      let timedOut = false
      const abort = () => controller.abort()
      signal.addEventListener('abort', abort, { once: true })
      if (signal.aborted) controller.abort()
      const timeout = setTimeout(() => { timedOut = true; controller.abort() }, REQUEST_TIMEOUT_MS)
      try {
        const response = await fetch(path, {
          method: body === undefined ? 'GET' : 'POST',
          credentials: 'same-origin', signal: controller.signal,
          headers: body === undefined
            ? { accept: 'application/json' }
            : { accept: 'application/json', 'content-type': 'application/json' },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        })
        const payload = await response.json().catch(() => null)
        if (response.status === 409 && payload?.code === 'REA_STATE_CONFLICT') throw fault('conflict')
        if (response.status === 409 && payload?.code === 'REA_SESSION_NOT_READY') throw fault('sessionNotReady')
        if (!response.ok || payload?.ok !== true) {
          throw fault('failure', typeof payload?.error === 'string' ? payload.error : `HTTP ${response.status}`)
        }
        return payload
      } catch (error) {
        if (timedOut) throw fault('timeout')
        throw error
      } finally {
        clearTimeout(timeout)
        signal.removeEventListener('abort', abort)
      }
    }

    // Independent of React/DOM so cancellation and revision behavior are testable
    // without a mock page. The Host remains the only source of authoritative state.
    function createSessionController(sessionId, publish) {
      let view = initialView()
      let active = true
      let generation = 0
      let operation = null
      let pollTimer = null
      let pollStarted = 0
      const statusPath = `${STATUS_PATH}?sessionId=${encodeURIComponent(sessionId)}`
      const emit = (patch) => {
        if (!active) return
        view = { ...view, ...patch }
        publish(view)
      }
      const cancel = () => {
        generation += 1
        operation?.abort()
        clearTimeout(pollTimer)
        pollTimer = null
      }
      const current = (id) => active && id === generation
      const absorb = (payload) => {
        if (payload.sessionId !== sessionId || typeof payload.enabled !== 'boolean'
          || typeof payload.ready !== 'boolean' || !Number.isSafeInteger(payload.revision)
          || (payload.resident !== undefined && typeof payload.resident !== 'boolean')
          || payload.revision < 1) throw fault('invalid')
        emit({ snapshot: payload, known: true, error: typeof payload.error === 'string' ? payload.error : '' })
      }
      const waiting = () => needsConnection(view.snapshot)
        && !view.error && view.snapshot.stage !== 'failed'
      const schedule = (id, signal) => {
        if (!current(id) || !waiting()) return emit({ polling: false })
        if (Date.now() - pollStarted >= POLL_TIMEOUT_MS) {
          return emit({ polling: false, error: 'timeout' })
        }
        emit({ polling: true })
        pollTimer = setTimeout(async () => {
          pollTimer = null
          try {
            const payload = await request(statusPath, undefined, signal)
            if (!current(id)) return
            absorb(payload)
            schedule(id, signal)
          } catch (error) {
            if (current(id)) emit({ polling: false, ...(error.key === 'sessionNotReady' ? { known: false } : {}), error: error.key || error.message || 'failure' })
          }
        }, POLL_MS)
      }
      async function run(body, retrying = false) {
        if (!active) return
        cancel()
        const id = generation
        operation = new AbortController()
        const signal = operation.signal
        emit({ busy: true, polling: false, retrying, error: '', notice: '' })
        try {
          let payload
          try {
            payload = await request(body === undefined ? statusPath : TOGGLE_PATH, body, signal)
          } catch (error) {
            if (!current(id)) return
            if (error.key !== 'conflict') throw error
            // Never replay a stale write. Refresh once and let the user decide.
            emit({ known: false, notice: 'conflict' })
            payload = await request(statusPath, undefined, signal)
          }
          if (!current(id)) return
          absorb(payload)
          emit({ busy: false, retrying: false })
          pollStarted = Date.now()
          schedule(id, signal)
        } catch (error) {
          if (!current(id)) return
          // A timed-out write may have committed. Require a status read before
          // permitting another write with a potentially stale revision.
          emit({ busy: false, polling: false, retrying: false, known: false, error: error.key || error.message || 'failure' })
        }
      }
      return {
        start: () => run(),
        refresh: () => {
          // Resuming a stable tab must not silently overwrite another tab's
          // setting. Refresh reads only; transitions already have their own poll.
          if (!view.known || view.busy || view.polling || needsConnection(view.snapshot)) return
          return run()
        },
        toggle: () => {
          if (!view.known || view.busy) return
          return run({ sessionId, enabled: !view.snapshot.enabled, expectedRevision: view.snapshot.revision })
        },
        retry: () => {
          if (view.busy) return
          return view.known && needsConnection(view.snapshot)
            ? run({ sessionId, enabled: true, expectedRevision: view.snapshot.revision }, true)
            : run(undefined, true)
        },
        dispose: () => { active = false; cancel() },
      }
    }

    function attachRefreshListeners(controller, windowTarget, documentTarget) {
      const focus = () => { void controller.refresh() }
      const visibility = () => {
        if (documentTarget.visibilityState === 'visible') void controller.refresh()
      }
      windowTarget.addEventListener('focus', focus)
      documentTarget.addEventListener('visibilitychange', visibility)
      return () => {
        windowTarget.removeEventListener('focus', focus)
        documentTarget.removeEventListener('visibilitychange', visibility)
      }
    }

    const controlStyle = {
      display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 6,
      height: 28, padding: '0 10px', borderRadius: 999,
      border: '1px solid var(--dsw-alias-border-l2)', background: 'transparent',
      color: 'var(--dsw-alias-label-secondary)', fontSize: 12, whiteSpace: 'nowrap',
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NAMESPACE, 'en', dictionaries.en))
        ctx.effect(() => ctx.locale.register(NAMESPACE, 'zh', dictionaries.zh))
        const t = ctx.locale.bind(NAMESPACE)
        const subscribe = (listener) => ctx.locale.subscribe(listener)
        const getSnapshot = () => ctx.locale.getSnapshot()

        function ReaChip({ sessionId }) {
          React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
          const [view, setView] = React.useState(initialView)
          const [retryFocused, setRetryFocused] = React.useState(false)
          const controller = React.useRef(null)
          const hintId = React.useId()
          React.useEffect(() => {
            const instance = createSessionController(sessionId, setView)
            controller.current = instance
            const removeRefreshListeners = attachRefreshListeners(instance, window, window.document)
            void instance.start()
            return () => {
              removeRefreshListeners()
              instance.dispose()
              if (controller.current === instance) controller.current = null
            }
          }, [sessionId])

          const snapshot = view.snapshot
          const enabled = snapshot?.enabled === true
          const ready = snapshot?.ready === true
          const error = view.error && (dictionaries.en[view.error] ? t(view.error) : view.error)
          const label = !view.known ? t('unknown') : t(enabled ? 'on' : 'off')
          const originKey = { default: 'originDefault', user: 'originSession', inherited: 'originParent' }[snapshot?.origin]
          const source = snapshot?.parentSessionId && snapshot.origin === 'inherited'
            ? t('parent', { sessionId: snapshot.parentSessionId })
            : snapshot?.origin ? t('source', { origin: originKey ? t(originKey) : String(snapshot.origin) }) : ''
          const { statusKey, hintKey, retryTitleKey, retryLabelKey, showRetry, retryDisabled } = presentView(view, retryFocused)
          const hint = [
            error,
            t(hintKey),
            view.notice ? t(view.notice) : '',
            source, view.known ? t(enabled ? 'turnOff' : 'turnOn') : '', t('scope'),
          ].filter(Boolean).join('\n')
          const status = statusKey ? t(statusKey) : ''
          const blocked = view.busy || !view.known
          const dot = error ? 'var(--dsw-alias-state-error-primary)'
            : enabled && ready ? 'var(--dsw-alias-brand-primary)'
              : 'var(--dsw-alias-label-secondary)'
          const stop = (event) => { event.preventDefault(); event.stopPropagation() }
          return h('div', { className: 'rea-session-control', style: { display: 'inline-flex', alignItems: 'center', gap: 4 } },
            h('style', null, '.rea-session-control button:focus-visible,.rea-session-control summary:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}.rea-session-control button:disabled,.rea-session-control button[aria-disabled="true"]{opacity:.6;cursor:default}'),
            h('button', {
              type: 'button', role: 'switch', 'aria-checked': enabled, 'aria-label': t('switchLabel'),
              'aria-describedby': hintId, 'aria-busy': view.busy, disabled: blocked, title: hint,
              onClick: (event) => { stop(event); void controller.current?.toggle() },
              style: { ...controlStyle, cursor: blocked ? 'default' : 'pointer' },
            },
            h('span', { 'aria-hidden': true, style: { width: 7, height: 7, borderRadius: '50%', background: dot, flexShrink: 0 } }),
            label),
            h('span', {
              id: hintId, role: 'status', 'aria-live': 'polite', title: hint, 'aria-label': hint,
              style: { color: error ? 'var(--dsw-alias-state-error-primary)' : 'var(--dsw-alias-label-secondary)', fontSize: 12 },
            }, status),
            showRetry && h('button', {
              type: 'button', title: t(retryTitleKey),
              'aria-label': t(retryTitleKey),
              // Keep the focused node through pending AND successful retries; remove it only
              // after the user leaves. aria-disabled avoids browser-specific disabled-button blur.
              'aria-disabled': retryDisabled, 'aria-busy': view.retrying,
              onFocus: () => setRetryFocused(true), onBlur: () => setRetryFocused(false),
              onClick: (event) => { stop(event); if (!retryDisabled) void controller.current?.retry() },
              style: { ...controlStyle, padding: '0 8px', cursor: retryDisabled ? 'default' : 'pointer' },
            }, t(retryLabelKey)),
            h('details', { style: { maxWidth: 280, color: 'var(--dsw-alias-label-secondary)', fontSize: 12 } },
              h('summary', {
                'aria-label': t('help'), title: t('help'),
                style: { ...controlStyle, width: 24, padding: 0, listStyle: 'none', cursor: 'pointer' },
              }, '?'),
              h('div', {
                style: { whiteSpace: 'pre-line', overflowWrap: 'anywhere', lineHeight: 1.5, padding: 8,
                  marginTop: 4, borderRadius: 8, border: '1px solid var(--dsw-alias-border-l2)',
                  background: 'var(--dsw-alias-bg-layer-1)', color: 'var(--dsw-alias-label-primary)' },
              }, hint),
            ),
          )
        }

        // The key resets all local state immediately when the slot changes session;
        // effect cleanup also aborts the old session's outstanding HTTP requests.
        function SessionSwitch({ sessionId }) {
          return typeof sessionId === 'string' && sessionId !== ''
            ? h(ReaChip, { key: sessionId, sessionId }) : null
        }
        ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
          name: 'conversation.input.left', id: 'rea-toggle', order: 20,
        }, SessionSwitch))
      },
    }
  },
})
