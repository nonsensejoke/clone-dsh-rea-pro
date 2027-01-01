/** REA session switch. Intentionally no model-callable authority-granting tool. */
import { z } from 'zod'
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import { createScope } from '@deepseek-ai/dsh-scope'
import { NativeToolRegistry } from '@deepseek-ai/dsh-tool-registry-native'
import { SessionSwitchStore } from './session-state.js'
import { ReaSessionController } from './controller.js'
import { createBackend } from './backend.js'
import { registerHttp } from './http.js'

export const name = 'rea-session-switch'
export const inject = ['tools', 'systemPrompt', 'agents', 'storageDomain', 'webServer', 'mcpManager']

const recordSchema = z.strictObject({
  schemaVersion: z.literal(1), enabled: z.boolean(),
  origin: z.enum(['default', 'inherited', 'user']),
  parentSessionId: z.string().min(1).optional(),
  revision: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  initializedAt: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
})
export const sessionSwitchDomain = defineDomain({
  name: 'rea_session_switch', version: 1, layout: 'per-record',
  tables: { sessions: domainTable(recordSchema) },
})

export async function apply(ctx, config = {}) {
  const serverName = config.serverName ?? 'rea'
  if (typeof serverName !== 'string' || !/^[A-Za-z0-9_-]{1,32}$/.test(serverName)) throw new Error('Invalid REA serverName.')
  if (serverName === 'rea-remote') throw new Error('rea-remote is an independent connection and is outside this switch.')
  // No user's tool root is touched. This private, non-executing observation scope has no Agent inputs.
  const observerKey = {}
  const observer = createScope(ctx, observerKey)
  const registry = new NativeToolRegistry()
  observer.ctx.tools.setRoot(registry)
  let domain, backend, controller, removeHttp, disposal
  const cleanup = () => disposal ??= (async () => {
    removeHttp?.()
    try {
      if (controller) await controller.dispose()
      else await backend?.dispose()
    } finally {
      await domain?.close()
      await observer.dispose()
    }
  })()
  try {
    domain = await ctx.storageDomain.open(sessionSwitchDomain)
    const store = new SessionSwitchStore(domain.table('sessions'))
    backend = createBackend(ctx, { ...config, serverName })
    controller = new ReaSessionController(ctx, { store, backend, serverName, catalog: () => registry.getAll(observerKey) })
    removeHttp = registerHttp(ctx, controller)
    // Cordis unloads sibling effects in parallel. Yielding their EXACT disposers transfers
    // ownership into a single reverse-ordered composite; cleanup MUST settle before any fence,
    // observation root, or backend injection is released. A wrapper around a disposer would not transfer it.
    ctx.effect(function* () {
      yield observer.rawDispose
      yield backend.rawDispose
      for (const dispose of controller.ownedDisposers) yield dispose
      yield cleanup
    }, 'rea-session: ordered shared lifetime')
    // New Agents are caught by agent/created. Existing Agents never inherit again on plugin reload.
    await Promise.all(ctx.agents.list().map(agent => controller.attach(agent, 'resume')))
  } catch (error) {
    await cleanup()
    throw error
  }
}
