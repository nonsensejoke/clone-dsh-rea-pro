import { createRequire } from 'node:module'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve, delimiter } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn, spawnSync } from 'node:child_process'

const require = createRequire(import.meta.url)
const pluginDir = dirname(fileURLToPath(import.meta.url))
const coreFamilies = ['direct', 'enhanced', 'native', 'artifact', 'managed', 'session']
const positive = (value, fallback) => Number.isFinite(value) && value > 0 ? value : fallback
const message = (error) => String(error?.message ?? error)
const version = (text) => /^v?(\d+)\.(\d+)\.(\d+)$/.exec(String(text).trim())?.slice(1).map(Number)
const compare = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]

/** Deliberately fail closed on unsupported engine syntax, rather than selecting an unchecked Node. */
export function satisfiesEngines(text, range) {
  const current = version(text)
  if (!current) return false
  if (!range?.trim()) return true
  return range.split('||').some((part) => {
    const source = part.trim()
    if (source === '*' || source.toLowerCase() === 'x') return true
    const tokens = source.match(/(?:>=|<=|>|<|\^|~|=)?\s*v?(?:\d+|[xX*])(?:\.(?:\d+|[xX*])){0,2}/g)
    if (!tokens || tokens.join('').replace(/\s/g, '') !== source.replace(/\s/g, '')) return false
    return tokens.every((token) => {
      const match = /^(>=|<=|>|<|\^|~|=)?\s*v?(\d+|[xX*])(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?$/.exec(token.trim())
      if (!match) return false
      const pieces = match.slice(2)
      const count = pieces.findIndex((p) => p === undefined || /^[xX*]$/.test(p))
      const precise = count < 0 ? 3 : count
      if (precise === 0) return !match[1]
      const floor = pieces.map((p) => /^\d+$/.test(p ?? '') ? Number(p) : 0)
      const order = compare(current, floor)
      switch (match[1]) {
        case '>=': return order >= 0
        case '>': return order > 0
        case '<=': return order <= 0
        case '<': return order < 0
        case '^': {
          const index = floor[0] !== 0 ? 0 : floor[1] !== 0 ? 1 : 2
          const upper = [...floor]
          upper[index] += 1
          for (let i = index + 1; i < 3; i++) upper[i] = 0
          return order >= 0 && compare(current, upper) < 0
        }
        case '~': {
          const upper = precise === 1 ? [floor[0] + 1, 0, 0] : [floor[0], floor[1] + 1, 0]
          return order >= 0 && compare(current, upper) < 0
        }
        default: return precise === 3 ? order === 0 : current.slice(0, precise).every((p, i) => p === floor[i])
      }
    })
  })
}

function locateServer(config, deps) {
  const inspect = (root) => {
    if (!root) return undefined
    try {
      const script = join(root, 'scripts', 'rea.mjs')
      const manifest = JSON.parse(deps.readFileSync(join(root, 'package.json'), 'utf8'))
      if (manifest.name === 'rea-agents' && deps.existsSync(script)) return { root, script, engines: manifest.engines?.node }
    } catch { /* not an installed REA package */ }
  }
  if (config.agentsPath) return inspect(resolve(config.agentsPath))
  if (deps.env.REA_AGENTS_HOME) return inspect(resolve(deps.env.REA_AGENTS_HOME))
  for (const specifier of ['rea-agents/scripts/rea.mjs', 'rea-agents/package.json']) {
    try {
      const found = deps.resolve(specifier)
      const located = inspect(specifier.endsWith('rea.mjs') ? dirname(dirname(found)) : dirname(found))
      if (located) return located
    } catch { /* try next installed location */ }
  }
  return inspect(dirname(pluginDir))
}

export function selectInterpreter(config, located, deps) {
  const candidates = []
  const add = (path) => { if (path && !candidates.includes(path)) candidates.push(path) }
  if (config.nodePath) add(resolve(config.nodePath))
  add(deps.env.DSH_REA_NODE)
  add(deps.env.DSH_NODE_EXECUTABLE)
  add(deps.execPath)
  const executable = deps.platform === 'win32' ? 'node.exe' : 'node'
  for (const directory of String(deps.env.PATH ?? '').split(deps.platform === 'win32' ? ';' : delimiter)) {
    if (directory) add(join(directory, executable))
  }
  if (deps.platform === 'win32') {
    for (const key of ['ProgramFiles', 'ProgramFiles(x86)']) {
      if (deps.env[key]) add(join(deps.env[key], 'nodejs', executable))
    }
  } else {
    add('/usr/local/bin/node')
    add('/usr/bin/node')
  }
  const env = { ...deps.env, ELECTRON_RUN_AS_NODE: '1' }
  for (const path of candidates) {
    if (!deps.existsSync(path)) continue
    try {
      const result = deps.spawnSync(path, ['--version'], { env, encoding: 'utf8', timeout: 5000, windowsHide: true })
      // A killed/timed-out probe has status=null, NOT a successful exit.
      if (result.error || result.status !== 0 || result.signal != null) continue
      const reported = String(result.stdout ?? '').trim()
      if (satisfiesEngines(reported, located.engines)) return { path, version: reported }
    } catch { /* unavailable candidate */ }
  }
  throw new Error(`No compatible installed Node found; REA requires ${located.engines ?? 'a valid Node version'}. Configure nodePath and retry.`)
}

function rpcBody(text, id) {
  const trimmed = text.trim()
  if (trimmed.startsWith('{')) {
    try { const body = JSON.parse(trimmed); return body.id === id ? body : undefined } catch { return undefined }
  }
  for (const block of trimmed.split(/\r?\n\r?\n/)) {
    const data = block.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trim()).join('\n')
    try { const body = JSON.parse(data); if (body.id === id) return body } catch { /* another event */ }
  }
}

/**
 * One shared REA daemon and eager MCP registration. No persistence, HTTP routes,
 * session policy, or external dependencies. Optional third argument is test-only
 * dependency injection. Subscribe callbacks receive snapshots; before a new
 * registration their returned promises MUST settle successfully (catalog fence).
 */
export function createBackend(ctx, config = {}, injected = {}) {
  const deps = {
    existsSync, readFileSync, spawn, spawnSync, fetch: globalThis.fetch,
    env: process.env, execPath: process.execPath, platform: process.platform,
    resolve: (specifier) => require.resolve(specifier),
    setTimeout, clearTimeout, now: Date.now,
    ...injected,
  }
  const located = injected.located ?? locateServer(config, deps)
  const serverName = config.serverName || 'rea'
  const families = Array.isArray(config.toolFamilies) && config.toolFamilies.some((x) => typeof x === 'string' && x.trim())
    ? config.toolFamilies.filter((x) => typeof x === 'string' && x.trim())
    : config.tools === 'core' ? [...coreFamilies] : undefined
  const outputSchemas = config.outputSchemas === 'compact' ? 'compact' : 'off'
  const warmMs = positive(config.warmTimeoutMs, 90000)
  const primeMs = positive(config.primeTimeoutMs, 30000)
  const connectMs = positive(config.startupTimeoutMs, 30000)
  const closeMs = positive(config.closeTimeoutMs, 5000)
  const cleanupMs = positive(config.cleanupTimeoutMs, closeMs + 5000)
  const graceMs = positive(config.stopGraceMs, 5000)
  const killMs = positive(config.killTimeoutMs, 2000)
  const idleMs = positive(config.idleExitMs, 60000)
  const lifetime = new AbortController()
  const subscribers = new Set()
  const changes = new Set()
  const timers = new Set()
  const pendingWork = new Set()
  let api, mount, daemon, interpreter, idleTimer, currentAbort, ensuring, disposal
  let tail = Promise.resolve()
  let users = 0, stopped = false, blocked = false, stage = 'off', error, toolNames = [], startedAt = 0
  let primeError, watchError

  const timer = (callback, ms) => {
    const handle = deps.setTimeout(() => { timers.delete(handle); callback() }, ms)
    timers.add(handle)
    return handle
  }
  const clear = (handle) => { if (handle !== undefined) { deps.clearTimeout(handle); timers.delete(handle) } }
  const cancelIdle = () => { clear(idleTimer); idleTimer = undefined }
  const enqueue = (task) => { const run = tail.then(task); tail = run.catch(() => {}); return run }
  const view = () => ({
    ready: !stopped && stage === 'connected' && !!mount && !mount.retiring && !!daemon?.ready,
    stage, error, serverName, registered: !!mount, users, restartRequired: blocked,
    managerReady: !!api, toolNames: [...toolNames], tools: toolNames.length,
    outputSchemas, toolFamilies: families ? [...families] : 'all',
    elapsedMs: startedAt && !['off', 'failed'].includes(stage) ? Math.max(0, deps.now() - startedAt) : 0,
    daemon: { running: !!daemon && !daemon.exited, ready: !!daemon?.ready, primed: !!daemon?.primed,
      pid: daemon?.child.pid, url: daemon?.url || undefined, node: interpreter?.path, nodeVersion: interpreter?.version, idleExitMs: idleMs },
    diagnostics: { primeError, watchError, pendingTimers: timers.size },
  })
  const pulse = () => { for (const callback of [...changes]) callback() }
  const publish = () => {
    pulse()
    for (const callback of [...subscribers]) {
      try { Promise.resolve(callback(view())).catch((reason) => { watchError = `Subscriber: ${message(reason)}` }) }
      catch (reason) { watchError = `Subscriber: ${message(reason)}` }
    }
  }
  const state = (next) => { stage = next; publish() }
  const poison = (reason) => {
    blocked = true
    error = `REA cleanup could not be confirmed (${message(reason)}); restart the Host before mounting again.`
    stage = 'failed'
    publish()
    return new Error(error)
  }
  const assertLive = () => {
    if (stopped) throw new Error('REA backend is disposed')
    if (blocked) throw new Error(error)
  }
  const budget = async (task, ms, parent, label) => {
    const controller = new AbortController()
    const abort = () => controller.abort(parent.reason ?? new Error('REA operation cancelled'))
    if (parent?.aborted) abort()
    else parent?.addEventListener('abort', abort, { once: true })
    let rejectAbort
    const interrupted = new Promise((_, reject) => { rejectAbort = () => reject(controller.signal.reason) })
    controller.signal.addEventListener('abort', rejectAbort, { once: true })
    const handle = timer(() => controller.abort(new Error(`${label} timed out after ${ms}ms`)), ms)
    try {
      if (controller.signal.aborted) throw controller.signal.reason
      const work = Promise.resolve().then(() => task(controller.signal))
      pendingWork.add(work)
      void work.then(() => pendingWork.delete(work), () => pendingWork.delete(work))
      return await Promise.race([work, interrupted])
    } finally {
      clear(handle)
      parent?.removeEventListener('abort', abort)
      controller.signal.removeEventListener('abort', rejectAbort)
    }
  }
  const waitFor = (check, signal, ms, label) => budget((bounded) => new Promise((resolveWait, reject) => {
    const finish = (fn, value) => { changes.delete(test); bounded.removeEventListener('abort', abort); fn(value) }
    const abort = () => finish(reject, bounded.reason)
    const test = () => {
      try { if (check()) finish(resolveWait) } catch (reason) { finish(reject, reason) }
    }
    changes.add(test)
    bounded.addEventListener('abort', abort, { once: true })
    if (bounded.aborted) abort()
    else test()
  }), ms, signal, label)

  const managerRow = (manager) => manager.list().find((row) => row.name === serverName)
  const badCleanup = (row) => row?.status?.state === 'failed' && ['cleanup', 'unclosed-generation'].includes(row.status.reason)

  async function unmount() {
    const old = mount
    if (!old) return
    old.retiring = true
    // Keep ownership until both the disposer AND manager's retained row settle.
    // Current DSH returns void here despite asynchronous internal cleanup.
    try {
      await budget(() => old.remove(), cleanupMs, undefined, 'MCP registration removal')
      await waitFor(() => {
        const row = managerRow(old.api)
        if (badCleanup(row)) throw new Error(row.status.result?.cleanupError ?? row.status.lastError ?? 'manager retained incomplete cleanup')
        return row === undefined
      }, undefined, cleanupMs, 'MCP cleanup confirmation')
      if (mount === old) mount = undefined
    } catch (reason) { throw poison(reason) }
    publish()
  }

  async function stopDaemon() {
    const old = daemon
    if (!old) return
    old.stopping = true
    old.ready = false
    if (!old.exited && old.child.exitCode == null && old.child.signalCode == null) {
      try { old.child.kill('SIGTERM') } catch { /* still verify exit */ }
      try { await budget(() => old.exit, graceMs, undefined, 'REA graceful stop') }
      catch {
        try { old.child.kill('SIGKILL') } catch { /* still verify exit */ }
        try { await budget(() => old.exit, killMs, undefined, 'REA forced stop') }
        catch (reason) { throw poison(reason) }
      }
    }
    if (daemon === old) daemon = undefined
    publish()
  }

  async function teardown() {
    let failure
    try { await unmount() } catch (reason) { failure = reason }
    try { await stopDaemon() } catch (reason) { failure ??= reason }
    if (failure) throw failure
  }

  function unexpected(reason) {
    if (stopped || blocked) return
    error = message(reason)
    state('failed')
    currentAbort?.abort(new Error(error))
    void enqueue(async () => { await teardown(); state('failed') }).catch(() => {})
  }

  function startDaemon() {
    if (daemon && !daemon.exited) return daemon
    if (!located) throw new Error('rea-agents is not installed or agentsPath is invalid')
    interpreter ??= selectInterpreter(config, located, deps)
    const env = { ...deps.env, ELECTRON_RUN_AS_NODE: '1', REA_MCP_OUTPUT_SCHEMA_PROFILE: outputSchemas }
    if (families) env.REA_MCP_TOOL_FAMILIES = families.join(',')
    const child = deps.spawn(interpreter.path, [located.script, 'mcp', '--http', '--port', '0'], {
      cwd: located.root, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    })
    let resolveExit
    const record = { child, url: '', ready: false, primed: false, exited: false, stopping: false, trace: '',
      exit: new Promise((resolvePromise) => { resolveExit = resolvePromise }) }
    daemon = record
    // stdout/stderr have separate framing; interleaved partial lines cannot corrupt URLs.
    for (const stream of [child.stdout, child.stderr]) {
      let buffer = ''
      stream?.on('data', (chunk) => {
        buffer += String(chunk)
        const lines = buffer.split(/\r?\n/)
        buffer = (lines.pop() ?? '').slice(-65536)
        for (const line of lines) {
          if (!line.trim()) continue
          record.trace = line.slice(-400)
          try {
            const parsed = JSON.parse(line)
            if (typeof parsed.url === 'string' && !record.url) {
              const url = new URL(parsed.url)
              if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || url.username || url.password) {
                throw new Error('REA did not advertise a loopback HTTP endpoint')
              }
              record.url = url.href
              pulse()
            }
          } catch { /* ordinary daemon log, not a listener announcement */ }
        }
      })
    }
    const ended = (code, signal) => {
      if (record.exited) return
      record.exited = true
      record.ready = false
      resolveExit()
      pulse()
      if (!record.stopping && daemon === record) unexpected(new Error(`REA exited (${code ?? signal ?? 'unknown'}): ${record.trace}`))
    }
    child.once('exit', ended)
    child.once('close', ended)
    child.once('error', (reason) => {
      record.trace = message(reason)
      if (child.pid == null) ended('spawn error')
      else unexpected(reason)
    })
    return record
  }

  async function primeSession(url, signal) {
    return budget(async (bounded) => {
      let session, negotiated
      const headers = () => ({ 'content-type': 'application/json', accept: 'application/json, text/event-stream',
        ...(session ? { 'mcp-session-id': session } : {}), ...(negotiated ? { 'mcp-protocol-version': negotiated } : {}) })
      const request = async (method, params, id) => {
        const response = await deps.fetch(url, { method: 'POST', headers: headers(), signal: bounded,
          body: JSON.stringify({ jsonrpc: '2.0', ...(id === undefined ? {} : { id }), method, ...(params === undefined ? {} : { params }) }) })
        const body = rpcBody(await response.text(), id)
        if (!response.ok || body?.error || (id !== undefined && body?.result === undefined)) {
          throw new Error(`REA ${method}: HTTP ${response.status} ${body?.error?.message ?? 'invalid RPC response'}`)
        }
        return { response, body }
      }
      try {
        let refusal
        for (const protocolVersion of ['2025-11-25', '2025-06-18']) {
          try {
            const { response, body } = await request('initialize', { protocolVersion, capabilities: {}, clientInfo: { name: 'dsh-rea-session-switch', version: 'warmup' } }, 1)
            session = response.headers.get('mcp-session-id')
            negotiated = body.result.protocolVersion
            if (!session || typeof negotiated !== 'string') throw new Error('REA initialize did not return session/protocol')
            refusal = undefined
            break
          } catch (reason) { refusal = reason; if (bounded.aborted) throw reason }
        }
        if (refusal) throw refusal
        await request('notifications/initialized')
        const names = new Set(), cursors = new Set()
        let cursor
        for (let page = 0; page < 256; page++) {
          const { body } = await request('tools/list', cursor === undefined ? {} : { cursor }, page + 2)
          if (!Array.isArray(body.result.tools)) throw new Error('REA tools/list returned an invalid catalog')
          for (const tool of body.result.tools) {
            if (typeof tool?.name !== 'string' || !tool.name) throw new Error('REA tools/list returned an invalid tool name')
            names.add(tool.name)
          }
          cursor = body.result.nextCursor
          if (cursor === undefined) return [...names]
          if (typeof cursor !== 'string' || cursors.has(cursor) || names.size > 10000) throw new Error('REA tool catalog pagination is invalid')
          cursors.add(cursor)
        }
        throw new Error('REA tool catalog pagination exceeded 256 pages')
      } finally {
        if (session && !stopped) {
          await budget(async (cleanupSignal) => {
            const response = await deps.fetch(url, { method: 'DELETE', headers: headers(), signal: cleanupSignal })
            await response.text()
            if (!response.ok && response.status !== 404 && response.status !== 405) throw new Error(`Warmup session cleanup HTTP ${response.status}`)
          }, closeMs, undefined, 'REA warmup session cleanup')
        }
      }
    }, primeMs + closeMs, signal, 'REA catalog prewarm')
  }

  async function catalogFence() {
    // Unlike diagnostic progress, this notification is a security fence: do not
    // mount if any subscriber cannot install its exact catalog policy first.
    const snapshot = view()
    await Promise.all([...subscribers].map((callback) => callback(snapshot)))
  }

  async function warm(signal) {
    const record = startDaemon()
    if (record.ready) return
    state('warming')
    await waitFor(() => {
      if (record.exited) throw new Error(`REA exited before listening: ${record.trace}`)
      return !!record.url
    }, signal, warmMs, 'REA listener startup')
    state('initializing')
    try {
      const names = await primeSession(record.url, signal)
      if (record.exited) throw new Error('REA exited during prewarm')
      toolNames = names
      record.primed = true
      record.ready = true
      primeError = undefined
      await budget(() => catalogFence(), connectMs, signal, 'REA catalog policy fence')
    } catch (reason) { primeError = message(reason); throw reason }
  }

  async function doEnsure() {
    assertLive()
    if (view().ready) return
    cancelIdle()
    startedAt = deps.now()
    error = undefined
    const controller = currentAbort = new AbortController()
    const abort = () => controller.abort(lifetime.signal.reason)
    lifetime.signal.addEventListener('abort', abort, { once: true })
    try {
      await waitFor(() => !!api, controller.signal, positive(config.managerTimeoutMs, 10000), 'mcpManager availability')
      if (mount) await unmount()
      await warm(controller.signal)
      assertLive()
      // Re-run the fence even when a prior prewarm already populated the catalog.
      await budget(() => catalogFence(), connectMs, controller.signal, 'REA catalog policy fence')
      if (controller.signal.aborted) throw controller.signal.reason
      const owner = api
      if (!owner || owner.watchEnded) throw new Error('mcpManager status stream is unavailable')
      state('connecting')
      const remove = owner.register({ transport: 'streamable-http', url: daemon.url, toolLoading: 'eager',
        startupTimeoutMs: connectMs, toolCallTimeoutMs: positive(config.toolCallTimeoutMs, 120000), closeTimeoutMs: closeMs,
        reconnect: { enabled: true, initialDelayMs: 1000, maxDelayMs: 30000, maxAttempts: 10 } })
      if (typeof remove !== 'function') throw poison('mcpManager.register did not return a disposer')
      mount = { api: owner, remove }
      publish()
      await waitFor(() => {
        const row = managerRow(owner)
        // Checks must be side-effect-free: publish() from poison() would re-enter
        // this waiter before it had detached itself from the change listeners.
        if (badCleanup(row)) throw new Error(row.status.result?.cleanupError ?? row.status.lastError ?? 'incomplete manager cleanup')
        if (['failed', 'closed', 'waiting-credentials', 'waiting-authorization'].includes(row?.status?.state)) {
          throw new Error(row.status.lastError ?? `REA manager entered ${row.status.state}`)
        }
        return row?.status?.state === 'connected'
      }, controller.signal, connectMs, 'REA MCP connection')
      state('connected')
    } catch (reason) {
      error = blocked ? error : message(reason)
      state('failed')
      try { await teardown() } catch { /* preserve fail-closed cleanup diagnostic */ }
      throw new Error(error)
    } finally {
      lifetime.signal.removeEventListener('abort', abort)
      if (currentAbort === controller) currentAbort = undefined
      if (!stopped && users === 0) scheduleIdle()
    }
  }

  function scheduleIdle() {
    if (stopped || users !== 0 || idleTimer !== undefined || (!daemon && !mount)) return
    idleTimer = timer(() => {
      idleTimer = undefined
      if (users !== 0 || stopped) return
      currentAbort?.abort(new Error('REA idle timeout'))
      void enqueue(async () => {
        // A user arriving before this queued teardown owns the existing daemon.
        if (users !== 0 || stopped) return
        await teardown()
        if (!blocked) { error = undefined; state('off') }
      }).catch((reason) => { if (!blocked) { error = message(reason); state('failed') } })
    }, idleMs)
    idleTimer?.unref?.()
  }

  const injection = ctx.inject(['mcpManager'], (scope) => {
    if (stopped) return
    const controller = new AbortController()
    // Retain injected closures, not a service lookup through the parent context.
    const owner = {
      register: (entry) => scope.mcpManager.register(serverName, entry),
      list: () => scope.mcpManager.list(),
      watch: (signal) => scope.mcpManager.watch(signal),
      watchEnded: false,
    }
    api = owner
    publish()
    const watching = (async () => {
      try {
        for await (const rows of owner.watch(controller.signal)) {
          if (controller.signal.aborted) break
          const row = rows.find((row) => row.name === serverName)
          pulse()
          if (mount?.api !== owner || mount.retiring || stopped) continue
          if (badCleanup(row)) {
            poison(row.status.result?.cleanupError ?? row.status.lastError ?? 'manager cleanup failure')
            currentAbort?.abort(new Error(error))
            void enqueue(teardown).catch(() => {})
            continue
          }
          if (row?.status?.state === 'failed' && stage !== 'failed') {
            unexpected(new Error(row.status.lastError ?? 'REA connection failed'))
            continue
          }
          if (stage === 'connected' && row?.status?.state !== 'connected') {
            if (row?.status?.state === 'failed' || row === undefined) unexpected(new Error(row?.status?.lastError ?? 'REA registration disappeared'))
            else state('connecting')
          } else if (stage === 'connecting' && row?.status?.state === 'connected') state('connected')
          publish()
        }
        if (!controller.signal.aborted && !stopped) throw new Error('mcpManager status stream ended')
      } catch (reason) {
        if (!controller.signal.aborted && !stopped) { watchError = message(reason); unexpected(reason) }
      } finally { owner.watchEnded = true; pulse() }
    })()
    return async () => {
      if (api === owner) api = undefined
      currentAbort?.abort(new Error('mcpManager service was withdrawn'))
      pulse()
      try { if (!stopped) await enqueue(async () => { if (mount?.api === owner) await teardown() }) }
      finally { controller.abort(); await watching; publish() }
    }
  })

  const backend = {
    // Exact Cordis child-owner disposer for the Host's ordered composite effect.
    // Without collecting this function, parent unload could retire the manager injection
    // concurrently with in-flight calls, before backend.dispose() confirms cleanup.
    rawDispose: injection.dispose,
    snapshot: view,
    ensure() {
      if (ensuring) return ensuring
      cancelIdle()
      ensuring = enqueue(doEnsure).finally(() => { ensuring = undefined })
      return ensuring
    },
    setUsers(count) {
      if (!Number.isSafeInteger(count) || count < 0) throw new TypeError('REA user count must be a nonnegative safe integer')
      if (stopped) return
      users = count
      if (users > 0) cancelIdle()
      else scheduleIdle()
      publish()
    },
    retry() {
      cancelIdle()
      currentAbort?.abort(new Error('REA retry requested'))
      return enqueue(async () => { assertLive(); await teardown(); await doEnsure() })
    },
    listToolNames() {
      return enqueue(async () => {
        assertLive()
        if (!daemon?.ready) throw new Error('REA daemon is not ready')
        toolNames = await primeSession(daemon.url, lifetime.signal)
        await budget(() => catalogFence(), connectMs, lifetime.signal, 'REA catalog policy fence')
        return [...toolNames]
      })
    },
    subscribe(callback) {
      if (typeof callback !== 'function') throw new TypeError('REA subscriber must be a function')
      subscribers.add(callback)
      return () => subscribers.delete(callback)
    },
    dispose() {
      if (disposal) return disposal
      stopped = true
      users = 0
      cancelIdle()
      lifetime.abort(new Error('REA backend disposed'))
      currentAbort?.abort(lifetime.signal.reason)
      pulse()
      disposal = enqueue(async () => {
        let failure
        try { await teardown() } catch (reason) { failure = reason }
        // Abort the watch through the injection's cleanup only AFTER confirming
        // removal; otherwise void-returning manager disposers become unobservable.
        try {
          await budget(() => injection?.dispose?.(), cleanupMs, undefined, 'REA injection disposal')
        } catch (reason) { failure ??= poison(reason) }
        try {
          const remaining = [...pendingWork]
          await budget(() => Promise.allSettled(remaining), cleanupMs, undefined, 'REA pending work cancellation')
        } catch (reason) { failure ??= poison(reason) }
        for (const handle of [...timers]) clear(handle)
        if (!blocked) state('off')
        subscribers.clear()
        if (failure) throw failure
      })
      return disposal
    },
  }
  // The host owns dispose(); its effect must return/await this promise on unload.
  if (config.prewarm !== false) {
    void enqueue(async () => {
      if (stopped) return
      const controller = currentAbort = new AbortController()
      const abort = () => controller.abort(lifetime.signal.reason)
      lifetime.signal.addEventListener('abort', abort, { once: true })
      try { await warm(controller.signal); state('off') }
      catch (reason) {
        if (!stopped) { error = message(reason); state('failed') }
        try { await stopDaemon() } catch { /* already reported */ }
      } finally {
        lifetime.signal.removeEventListener('abort', abort)
        if (currentAbort === controller) currentAbort = undefined
        scheduleIdle()
      }
    })
  }
  return backend
}
