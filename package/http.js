/** Authenticated, owner-only HTTP surface; never resumes or creates a Session on a read. */
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/
export function validateSessionId(value) {
  if (typeof value !== 'string' || !ID.test(value) || ['constructor', 'prototype', '__proto__'].includes(value)) {
    throw Object.assign(new Error('A valid sessionId is required; global toggling is no longer supported.'), { status: 400 })
  }
  return value
}

function send(response, status, payload, extra = {}) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extra })
  response.end(JSON.stringify(payload))
}

async function bodyOf(request) {
  let size = 0
  const chunks = []
  for await (const chunk of request) {
    size += Buffer.byteLength(chunk)
    if (size > 2048) throw Object.assign(new Error('Request body is too large.'), { status: 413 })
    chunks.push(Buffer.from(chunk))
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) }
  catch { throw Object.assign(new Error('Invalid JSON.'), { status: 400 }) }
}

export function registerHttp(ctx, controller) {
  const authorize = peer => {
    if (!peer || peer.signal?.aborted || peer.principal?.kind !== 'owner') {
      throw Object.assign(new Error('Only the authenticated owner may use this switch.'), { status: 403 })
    }
  }
  const wrap = (method, operation) => async (request, response, peer) => {
    try {
      if (request.method !== method) { send(response, 405, { ok: false, error: `Use ${method}.` }, { Allow: method }); return }
      // Raw Web routes do not pass through the Remote Gateway. Deliberately owner-only,
      // not remoteAccess.allows(), which would allow outside a Remote invocation.
      authorize(peer)
      await operation(request, response, peer)
    } catch (error) {
      const status = error.status ?? (error.code === 'REA_STATE_CONFLICT' ? 409
        : error.code === 'REA_STATE_INVALID_ARGUMENT' ? 400 : 503)
      send(response, status, { ok: false, code: error.code ?? 'REA_SWITCH_ERROR', error: String(error.message ?? error) })
    }
  }
  const handlers = [
    ctx.webServer.register({ kind: 'exact', path: '/dsh-rea/status', auth: 'required', handler: wrap('GET', async (request, response) => {
      const url = new URL(request.url, 'http://127.0.0.1')
      const id = validateSessionId(url.searchParams.get('sessionId'))
      send(response, 200, await controller.state(id))
    }) }),
    ctx.webServer.register({ kind: 'exact', path: '/dsh-rea/toggle', auth: 'required', handler: wrap('POST', async (request, response, peer) => {
      const media = String(request.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase()
      if (media !== 'application/json') { send(response, 415, { ok: false, error: 'Expected application/json.' }); return }
      const body = await bodyOf(request)
      authorize(peer)
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw Object.assign(new Error('Expected a JSON object.'), { status: 400 })
      const id = validateSessionId(body.sessionId)
      if (typeof body.enabled !== 'boolean' || !Number.isSafeInteger(body.expectedRevision) || body.expectedRevision < 1) {
        throw Object.assign(new Error('enabled must be boolean and expectedRevision a positive safe integer.'), { status: 400 })
      }
      send(response, 200, await controller.setEnabled(id, body.enabled, body.expectedRevision, () => authorize(peer)))
    }) }),
  ]
  return () => { for (const remove of handlers.reverse()) remove() }
}
