/** A state/validation failure, distinct from persistence adapter failures. */
export class StateError extends Error {
  constructor(message, code = 'REA_STATE_INVALID_ARGUMENT') {
    super(message);
    this.name = 'StateError';
    this.code = code;
  }
}

const unsafeIds = new Set(['__proto__', 'prototype', 'constructor']);
const recordKeys = new Set([
  'schemaVersion', 'enabled', 'origin', 'parentSessionId', 'revision', 'initializedAt',
]);

function validId(id) {
  return typeof id === 'string' && id.trim().length > 0 && !unsafeIds.has(id);
}

function requireId(id, name = 'id') {
  if (!validId(id)) throw new StateError(`${name} must be a nonempty, safe session ID`);
}

function validRevision(value) {
  return Number.isSafeInteger(value) && value >= 1;
}

function validTimestamp(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

/** Validate without invoking stored accessors; return a detached immutable snapshot. */
function validatedRecord(value) {
  const invalid = () => {
    throw new StateError('Malformed REA session state record', 'REA_STATE_INVALID_RECORD');
  };
  if (value === null || typeof value !== 'object') invalid();
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) invalid();
  const descriptors = Object.getOwnPropertyDescriptors(value);
  for (const key of Reflect.ownKeys(descriptors)) {
    if (!recordKeys.has(key) || !Object.hasOwn(descriptors[key], 'value')) invalid();
  }
  const field = (key) => Object.hasOwn(descriptors, key) ? descriptors[key].value : undefined;
  if (field('schemaVersion') !== 1 || typeof field('enabled') !== 'boolean'
      || !['default', 'inherited', 'user'].includes(field('origin'))
      || !validRevision(field('revision')) || !validTimestamp(field('initializedAt'))) invalid();
  const hasParent = Object.hasOwn(descriptors, 'parentSessionId');
  if ((hasParent && !validId(field('parentSessionId')))
      || (field('origin') === 'inherited' && !hasParent)) invalid();
  return Object.freeze({
    schemaVersion: 1,
    enabled: field('enabled'),
    origin: field('origin'),
    ...(hasParent ? { parentSessionId: field('parentSessionId') } : {}),
    revision: field('revision'),
    initializedAt: field('initializedAt'),
  });
}

/**
 * Session-local state backed exclusively by the supplied table.
 * Loaded records are immutable snapshots. A new store resumes from the table.
 * Serialisation and revision checks are per store/session, not cross-process CAS.
 */
export class SessionSwitchStore {
  #table;
  #now;
  #records = new Map();
  #queues = new Map();

  constructor(table, { now = Date.now } = {}) {
    if (!table || typeof table.get !== 'function' || typeof table.put !== 'function') {
      throw new StateError('table must provide synchronous get and asynchronous put');
    }
    if (typeof now !== 'function') throw new StateError('now must be a function');
    this.#table = table;
    this.#now = now;
  }

  get(id) {
    requireId(id);
    // A cached snapshot is not proof that the storage domain is still readable.
    // Always consult and validate the backend before exposing committed state.
    const stored = this.#table.get(id);
    const record = stored === undefined ? undefined : validatedRecord(stored);
    if (this.#records.has(id)) return this.#records.get(id);
    this.#records.set(id, record);
    return record;
  }

  async initialize(options = {}) {
    if (!options || typeof options !== 'object' || Array.isArray(options)) {
      throw new StateError('initialize requires an options object');
    }
    const { id, parentId, inherit = false } = options;
    requireId(id);
    if (parentId !== undefined) {
      requireId(parentId, 'parentId');
      if (parentId === id) throw new StateError('A session cannot be its own parent');
    }
    if (typeof inherit !== 'boolean') throw new StateError('inherit must be boolean');
    return this.#enqueue(id, async () => {
      const existing = this.get(id);
      if (existing !== undefined) return existing;
      // Only the direct parent's already-stored snapshot is consulted. Missing
      // parent state is a default, not an inherited value or an ancestor lookup.
      const parent = inherit && parentId !== undefined ? this.get(parentId) : undefined;
      const initializedAt = this.#now();
      if (!validTimestamp(initializedAt)) {
        throw new StateError('now must return a nonnegative safe integer');
      }
      const record = validatedRecord({
        schemaVersion: 1,
        enabled: parent?.enabled ?? false,
        origin: parent === undefined ? 'default' : 'inherited',
        ...(parentId === undefined ? {} : { parentSessionId: parentId }),
        revision: 1,
        initializedAt,
      });
      await this.#table.put(id, record);
      this.#records.set(id, record);
      return record;
    });
  }

  async set(id, enabled, expectedRevision) {
    requireId(id);
    if (typeof enabled !== 'boolean') throw new StateError('enabled must be boolean');
    if (!validRevision(expectedRevision)) {
      throw new StateError('expectedRevision must be a positive safe integer');
    }
    return this.#enqueue(id, async () => {
      const existing = this.get(id);
      if (existing === undefined) {
        throw new StateError('Session state must be initialized first', 'REA_STATE_NOT_INITIALIZED');
      }
      if (existing.revision !== expectedRevision) {
        throw new StateError('REA session state revision conflict', 'REA_STATE_CONFLICT');
      }
      if (existing.revision === Number.MAX_SAFE_INTEGER) {
        throw new StateError('Session state revision would overflow');
      }
      const record = validatedRecord({
        ...existing, enabled, origin: 'user', revision: existing.revision + 1,
      });
      await this.#table.put(id, record);
      this.#records.set(id, record);
      return record;
    });
  }

  #enqueue(id, action) {
    const previous = this.#queues.get(id) ?? Promise.resolve();
    const operation = previous.then(action);
    // A rejected write must not poison subsequent operations on this session.
    const tail = operation.then(() => undefined, () => undefined);
    this.#queues.set(id, tail);
    void tail.then(() => {
      if (this.#queues.get(id) === tail) this.#queues.delete(id);
    });
    return operation;
  }
}
