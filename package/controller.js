/** Per-session policy over inherited, shared REA registrations. No model-facing switch tool. */
export const RESOURCE_TOOLS = new Set(['list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource'])

export function isReaCall(exec, serverName = 'rea') {
  return typeof exec.name === 'string' && (exec.name.startsWith(`mcp__${serverName}__`)
    || (RESOURCE_TOOLS.has(exec.name) && exec.arguments?.server === serverName))
}

export class ReaSessionController {
  // index.js yields these exact disposers into ONE ordered composite effect. Cordis otherwise
  // tears sibling effects down concurrently, which would remove the fence before backend cleanup.
  get ownedDisposers() { return [this.removeGuard, ...this.disposers] }

  constructor(ctx, { store, backend, catalog, serverName = 'rea' }) {
    this.ctx = ctx
    this.store = store
    this.backend = backend
    this.catalog = catalog
    this.serverName = serverName
    this.live = new Map()
    this.jobs = new Set()
    this.inflight = 0
    this.runningCalls = new Set()
    this.writes = new Map()
    this.pendingWrites = new Set()
    // A persistence fault belongs to the Session, not one short-lived Agent instance.
    // Detach/resume and stale-revision requests must not remove this fence.
    this.writeErrors = new Map()
    this.closed = false
    this.refreshing = false
    this.names = []
    this.disposers = []
    // A guard exists before the first Agent is attached, so unknown callers fail closed.
    this.removeGuard = ctx.tools.guard(exec => {
      if (!isReaCall(exec, serverName)) return
      const entry = this.live.get(exec.agent)
      if (entry) this.syncEntry(entry)
      if (this.closed || !this.usable(entry) || !backend.snapshot().ready) {
        return { reason: 'REA is unavailable for this session. The human can use its session switch.',
          info: { name: 'ReaSessionDisabled', code: 'REA_SESSION_DISABLED' } }
      }
    })
    this.disposers.push(ctx.on('tools/change', () => this.refresh()))
    this.disposers.push(ctx.on('tools/execute', async (exec, next) => {
      if (!isReaCall(exec, serverName)) return next()
      let finish
      const completed = new Promise(resolve => { finish = resolve })
      this.runningCalls.add(completed)
      this.inflight += 1
      this.updateUsers()
      try { return await next() } finally {
        this.inflight -= 1
        this.runningCalls.delete(completed)
        finish()
        this.updateUsers()
      }
    }))
    this.disposers.push(ctx.on('agent/created', async ({ agent, source }) => { await this.attach(agent, source) }))
    this.disposers.push(ctx.on('agent/disposed', ({ agent }) => this.detach(agent)))
    this.disposers.push(ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
      // A resumed Agent must not admit its first model step against a snapshot
      // from before a user edit that is already being persisted for this ID.
      const pending = this.writes.get(agent.id)
      if (pending) await pending
      if (signal?.aborted) return { kind: 'reject' }
      const entry = this.live.get(agent)
      // Never restore a child from its parent's current choice on a later step.
      if (entry) {
        this.refresh()
        // The backend owns reconnect backoff. Ordinary model steps must not turn a
        // failure into an unbounded retry loop or replace an SDK reconnect in progress.
        if (this.usable(entry) && backend.snapshot().stage === 'off') this.connect()
      }
      return next()
    }))
    if (backend.subscribe) this.disposers.push(backend.subscribe(() => this.refresh()))
    this.refresh()
  }

  track(operation) {
    const job = Promise.resolve(operation)
    this.jobs.add(job)
    void job.then(() => this.jobs.delete(job), () => this.jobs.delete(job))
    return job
  }

  entriesFor(sessionId) {
    return [...this.live.values()].filter(entry => entry.agent.id === sessionId)
  }

  usable(entry) {
    return Boolean(entry?.initialized && entry.record?.enabled && !entry.error
      && !this.pendingWrites.has(entry.agent.id) && !this.writeErrors.has(entry.agent.id))
  }

  syncEntry(entry) {
    try { entry.record = this.store.get(entry.agent.id) }
    catch (error) {
      entry.error = `State read failed: ${String(error.message ?? error)}`
      this.writeErrors.set(entry.agent.id, entry.error)
    }
  }

  connect() {
    if (this.closed || this.connecting || this.backend.snapshot().ready || ![...this.live.values()].some(entry => this.usable(entry))) return
    const job = this.track(this.backend.ensure())
    this.connecting = job
    void job.catch(error => this.ctx.logger?.warn(`REA backend: ${String(error.message ?? error)}`))
      .finally(() => { if (this.connecting === job) this.connecting = undefined })
  }

  async attach(agent, source = 'resume') {
    if (this.closed) return
    const existing = this.live.get(agent)
    if (existing) { await existing.initializing; return }
    const entry = { agent, initialized: false, initializationSettled: false, record: undefined, error: undefined, removeMask: undefined, masked: '', removePrompt: undefined }
    this.live.set(agent, entry)
    // Empty scoped section shadows the global server instructions even during storage IO.
    this.maskPrompt(entry, true)
    this.refresh()
    let disposed = false
    const teardown = () => {
      if (disposed) return
      disposed = true
      this.detach(agent)
    }
    agent.ctx.effect(() => teardown, 'rea-session: owner lifetime')
    entry.initializing = this.track((async () => {
      try {
        const header = agent.session.header
        // startup is a new Agent; own delegated metadata distinguishes it from ordinary side/rewind forks.
        const inherit = source === 'startup' && header.origin === 'subagent' && typeof header.parentSession === 'string'
        await this.store.initialize({ id: agent.id, parentId: header.parentSession, inherit })
        // initialize() may have captured a snapshot before a concurrent cold-session edit.
        // Never publish its possibly older return value over the current committed record.
        entry.record = this.store.get(agent.id)
        entry.initialized = true
      } catch (error) {
        entry.error = String(error.message ?? error)
        this.writeErrors.set(agent.id, entry.error)
        this.ctx.logger?.warn(`REA session initialization failed (${agent.id}): ${entry.error}`)
      }
      entry.initializationSettled = true
      if (disposed || this.closed) return
      this.refresh()
      this.updateUsers()
      if (this.usable(entry)) this.connect()
    })())
    await entry.initializing
  }

  detach(agent) {
    const entry = this.live.get(agent)
    if (!entry) return
    this.live.delete(agent)
    entry.removeMask?.()
    entry.removePrompt?.()
    this.updateUsers()
  }

  maskPrompt(entry, mask) {
    if (mask && !entry.removePrompt) {
      entry.removePrompt = entry.agent.ctx.systemPrompt.section({
        name: `mcp:${this.serverName}`,
        order: entry.agent.ctx.systemPrompt.getSectionOrder('MCP_SERVERS'),
        text: '', interpolate: false,
        replacement: `The earlier instructions supplied by MCP server ${JSON.stringify(this.serverName)} no longer apply.`,
      })
    } else if (!mask && entry.removePrompt) {
      const remove = entry.removePrompt
      entry.removePrompt = undefined
      remove()
    }
  }

  refresh() {
    if (this.closed) return
    if (this.refreshing) { this.refreshRequested = true; return }
    this.refreshing = true
    try {
      do {
        this.refreshRequested = false
        // An observation-only native scope sees global registrations even when all real Agents use PTC or are off.
        // This read does not select or change any user's root, and includes no Agent-specific registrations.
        const names = this.catalog().filter(tool => tool.name.startsWith(`mcp__${this.serverName}__`)).map(tool => tool.name).sort()
        this.names = names
        const signature = names.join('\u0000')
        for (const entry of this.live.values()) {
          this.syncEntry(entry)
          const off = !this.usable(entry)
          this.maskPrompt(entry, off)
          const wanted = off ? signature : ''
          if (entry.masked === wanted) continue
          // Install the new mask before dropping the old one; no temporary visibility gap.
          const replacement = off && names.length > 0 ? entry.agent.ctx.tools.restrict({ deny: names }) : undefined
          const previous = entry.removeMask
          entry.removeMask = replacement
          entry.masked = wanted
          previous?.()
        }
      } while (this.refreshRequested)
    } finally { this.refreshing = false }
  }

  updateUsers() {
    const users = [...this.live.values()].filter(entry => this.usable(entry)).length
    this.backend.setUsers(this.closed ? this.inflight : users + this.inflight)
  }

  async state(sessionId) {
    await Promise.all(this.entriesFor(sessionId).map(entry => entry.initializing))
    const record = this.store.get(sessionId)
    if (!record) throw Object.assign(new Error('This session has no initialized REA setting. Open it before using its switch.'), { code: 'REA_SESSION_NOT_READY', status: 409 })
    // Resample after awaits: an old instance may have exited, or a new one resumed.
    const entries = this.entriesFor(sessionId)
    const resident = entries.length > 0
    const error = this.writeErrors.get(sessionId) ?? entries.find(entry => entry.error)?.error
    const backend = this.backend.snapshot()
    return {
      ok: true, sessionId, scope: 'session', enabled: record.enabled, resident,
      ready: Boolean(entries.some(entry => this.usable(entry)) && backend.ready),
      stage: error ? 'failed' : this.pendingWrites.has(sessionId) ? 'saving' : !resident ? 'saved' : record.enabled ? backend.stage : 'off',
      revision: record.revision, origin: record.origin, parentSessionId: record.parentSessionId,
      error: error ?? (resident && record.enabled ? backend.error : undefined),
      backend, independentServers: ['rea-remote'],
    }
  }

  setEnabled(sessionId, enabled, expectedRevision, authorize = () => {}) {
    const prior = this.writes.get(sessionId) ?? Promise.resolve()
    const operation = prior.then(() => this.setEnabledSerial(sessionId, enabled, expectedRevision, authorize))
    const tail = operation.then(() => undefined, () => undefined)
    this.writes.set(sessionId, tail)
    void tail.then(() => { if (this.writes.get(sessionId) === tail) this.writes.delete(sessionId) })
    return this.track(operation)
  }

  async setEnabledSerial(sessionId, enabled, expectedRevision, authorize) {
    if (this.closed) throw Object.assign(new Error('REA plugin is unloading.'), { status: 503 })
    authorize()
    // This fence is keyed by Session ID, so it also covers instances created AFTER
    // the write starts. Do not await this write from attach(): that would deadlock
    // a writer already waiting for that instance's initialization.
    this.pendingWrites.add(sessionId)
    let authorizationRefused = false
    try {
      this.refresh()
      this.updateUsers()
      await Promise.all(this.entriesFor(sessionId).map(entry => entry.initializing))
      if (this.closed) throw Object.assign(new Error('REA plugin is unloading.'), { status: 503, code: 'REA_SWITCH_UNLOADING' })
      try { authorize() } catch (error) { authorizationRefused = true; throw error }
      // Editing an existing record is safe without materializing an Agent. Never
      // initialize an arbitrary ID here, and never call agents.resume/create.
      if (!this.store.get(sessionId)) throw Object.assign(new Error('This session has no initialized REA setting. Open it before changing its switch.'), { status: 409, code: 'REA_SESSION_NOT_READY' })
      const record = await this.store.set(sessionId, enabled, expectedRevision)
      this.writeErrors.delete(sessionId)
      for (const entry of this.entriesFor(sessionId)) {
        entry.record = record
        entry.error = undefined
        // A confirmed write can repair a settled initialization read failure.
        // A newly attaching instance still has to finish its own initialization.
        if (entry.initializationSettled) entry.initialized = true
      }
    } catch (error) {
      // Validation/conflict/authorization refusals have no persistence outcome to
      // quarantine. In particular, they must not clear an earlier latched fault.
      const refused = ['REA_STATE_CONFLICT', 'REA_STATE_INVALID_ARGUMENT', 'REA_SESSION_NOT_READY', 'REA_STATE_NOT_INITIALIZED', 'REA_SWITCH_UNLOADING'].includes(error.code)
        || authorizationRefused
      if (!refused) {
        this.writeErrors.set(sessionId, `State write failed: ${String(error.message ?? error)}`)
      }
      throw error
    } finally {
      this.pendingWrites.delete(sessionId)
      this.refresh()
      this.updateUsers()
    }
    if (enabled && this.entriesFor(sessionId).some(entry => this.usable(entry))) {
      // A cold-session edit only saves intent: it must not wake a child or retry
      // an unrelated resident's backend. A resumed instance will connect itself.
      this.connect()
    }
    return this.state(sessionId)
  }

  async dispose() {
    if (this.closed) return
    this.closed = true
    // Keep per-Agent deny masks until the shared backend has actually withdrawn its registrations.
    const denied = this.names
    const masks = [...this.live.values()].map(entry => entry.agent.ctx.tools.restrict({ deny: denied }))
    for (const entry of this.live.values()) this.maskPrompt(entry, true)
    await Promise.allSettled([...this.jobs])
    await Promise.all([...this.runningCalls])
    await this.backend.dispose()
    // Keep both the resource guard and in-flight accounting installed until withdrawal has settled.
    for (const remove of this.disposers.reverse()) remove()
    this.removeGuard()
    for (const agent of [...this.live.keys()]) this.detach(agent)
    for (const remove of masks) remove()
  }
}
