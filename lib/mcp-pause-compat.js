/**
 * Runtime compatibility layer for the official MCP manager's Host-only pause
 * API. DSH updates replace app.asar, so a patch applied there only lasts until
 * the next update. A Host plugin lives in the profile instead; installing the
 * same capability on the live manager keeps it across those updates.
 *
 * The contract mirrors host-patch/dsh-mcp-manager: pause(name) returns
 * { ready, release }; the caller's Cordis effect owns the lease; pause blocks
 * mount/reconcile/restart without changing the configured entry.
 */
const ORIGINAL = Symbol.for('cordis.original')
const INSTALLED = Symbol.for('dsh-tools-limit.mcpPauseCompat')

export const MCP_PAUSE_COMPAT_VERSION = 2

/** Number of pause leases still held through the installed compatibility layer. */
export function mcpPauseLeaseCount(manager) {
  const raw = originalOf(manager)
  const record = raw === null || typeof raw !== 'object' ? undefined : raw[INSTALLED]
  if (record === undefined || !(record.pauses instanceof Map)) return 0
  let count = 0
  for (const leases of record.pauses.values()) count += leases.size
  return count
}

function originalOf(value) {
  if (value === null || typeof value !== 'object') return value
  try {
    return value[ORIGINAL] ?? value
  } catch {
    return value
  }
}

function isMapLike(value) {
  return value !== null
    && typeof value === 'object'
    && typeof value.get === 'function'
    && typeof value.keys === 'function'
    && typeof value.delete === 'function'
}

/**
 * Install the Host-only pause API on a live McpServerManager instance.
 *
 * Installation is idempotent per manager instance. A manager that already has
 * a native `pause` method is left untouched, so an official DSH update that
 * ships this capability wins automatically. The manager's object shape is
 * checked first: if a future DSH changes those internals, this returns a reason
 * and the caller keeps its degraded behavior instead of throwing.
 *
 * @param manager - the manager service (a Cordis traceable proxy is accepted).
 * @returns installation status: { installed, native?, alreadyInstalled?, reason? }
 */
export function installMcpPauseCompat(manager) {
  const raw = originalOf(manager)
  if (raw === null || typeof raw !== 'object') return { installed: false, reason: 'manager unavailable' }

  const existing = raw[INSTALLED]
  if (existing !== undefined) {
    return {
      installed: false,
      alreadyInstalled: true,
      version: existing.version,
      reason: existing.version === MCP_PAUSE_COMPAT_VERSION
        ? 'already installed'
        : 'an older compatible layer is already installed; restart the Host to enable clean rollback',
    }
  }
  if (typeof raw.pause === 'function') {
    return { installed: false, native: true, reason: 'manager already provides pause' }
  }

  const requiredMethods = [
    'entries', 'enqueue', 'unmount', 'remount', 'mount', 'restart',
    'stop', 'entriesChanged', 'setStatus', 'currentStatus',
  ]
  if (requiredMethods.some(name => typeof raw[name] !== 'function')
    || !isMapLike(raw.instances)
    || !isMapLike(raw.registrations)
    || typeof raw.config?.servers?.get !== 'function'
    || raw.ownerContext?.fiber === undefined
    || raw.ownerContext?.fiber === null) {
    return { installed: false, reason: 'manager internals incompatible' }
  }
  const activeState = raw.ownerContext.fiber.state
  if (typeof activeState !== 'number') {
    return { installed: false, reason: 'manager owner state unavailable' }
  }

  const pauses = new Map()
  const isPaused = name => (pauses.get(name)?.size ?? 0) > 0

  const isOwnerActive = () => {
    let fiber = raw.ownerContext.fiber
    while (fiber !== undefined && fiber !== null) {
      if (fiber.state !== activeState) return false
      if (fiber.id === 0) return true
      const parent = fiber.parent?.fiber
      if (parent === undefined || parent === fiber) return true
      fiber = parent
    }
    return false
  }

  const dropLease = (name, token) => {
    const leases = pauses.get(name)
    if (leases === undefined) return
    leases.delete(token)
    if (leases.size === 0) pauses.delete(name)
  }

  const pauseServer = (host, name, token) => host.enqueue(async () => {
    const leases = pauses.get(name)
    if (leases === undefined || !leases.has(token)) return
    const record = host.instances.get(name)
    if (record?.signingOut) throw new Error(`mcp-manager: cannot pause "${name}" while sign-out is in progress`)
    if (record !== undefined && !await host.unmount(name, record)) {
      throw new Error(`mcp-manager: cleanup for "${name}" is incomplete; pause failed`, { cause: record.failure })
    }
    if (host.entries()[name] === undefined) return
    host.setStatus(name, { state: 'disabled' })
  }).catch((error) => {
    dropLease(name, token)
    throw error
  })

  const releasePause = async (host, name, token) => {
    const leases = pauses.get(name)
    if (leases === undefined || !leases.has(token)) return
    leases.delete(token)
    if (leases.size > 0) return
    pauses.delete(name)
    if (host.stopped || !isOwnerActive()) return
    await host.enqueue(async () => {
      if (host.stopped || !isOwnerActive()) return
      if (isPaused(name)) return
      if (host.entries()[name] === undefined) return
      const record = host.instances.get(name)
      // A still-running instance means pause was released before it had to
      // unmount; do not turn that race into an unnecessary restart.
      if (record?.instance !== undefined && !record.retired) return
      await host.remount(name)
    })
  }

  const install = {
    isPaused(name) {
      return isPaused(name)
    },
    inventory() {
      const configured = this.config.servers.get()
      const entries = this.entries()
      const names = [...new Set([...Object.keys(entries), ...this.instances.keys()])]
      return names.map((name) => {
        const entry = entries[name]
        return {
          name,
          toolLoading: entry?.toolLoading ?? 'eager',
          enabled: entry === undefined ? false : entry.enabled,
          transport: entry?.transport ?? 'stdio',
          configured: Object.hasOwn(configured, name),
          registered: this.registrations.has(name),
          paused: isPaused(name),
          status: this.currentStatus(name, entries),
        }
      })
    },
    pause(name) {
      if (this.stopped) throw new Error('mcp-manager: the manager is disposed')
      if (this.entries()[name] === undefined) throw new Error(`mcp-manager: unknown server "${name}"`)
      if (!isOwnerActive()) throw new Error('mcp-manager: the manager is not active')
      const token = Symbol(name)
      let resolveReady
      let rejectReady
      const ready = new Promise((resolve, reject) => {
        resolveReady = resolve
        rejectReady = reject
      })
      // A caller that never observes ready must not turn a rejected pause into
      // an unhandled rejection; callers that await it still receive the failure.
      ready.catch(() => {})
      let releaseTask
      const cleanup = () => {
        if (releaseTask === undefined) releaseTask = releasePause(this, name, token)
        return releaseTask
      }
      const dispose = this.ctx.effect(() => {
        let leases = pauses.get(name)
        if (leases === undefined) {
          leases = new Set()
          pauses.set(name, leases)
        }
        leases.add(token)
        pauseServer(this, name, token).then(() => resolveReady(), error => rejectReady(error))
        return cleanup
      }, 'mcpManager.pause()')
      const release = () => {
        dispose()
        return releaseTask ?? Promise.resolve()
      }
      return { ready, release }
    },
    mount(name, entry, existing) {
      if (isPaused(name)) {
        this.setStatus(name, { state: 'disabled' })
        return
      }
      return originalMount.apply(this, arguments)
    },
    async restart(name) {
      await this.enqueue(async () => {
        if (this.entries()[name] === undefined) {
          throw new Error(`mcp-manager: unknown server "${name}" — it is neither configured nor registered`)
        }
        if (isPaused(name)) {
          throw new Error(`mcp-manager: server "${name}" is paused; release its pause handles before restarting`)
        }
        await this.remount(name)
      })
    },
    stop() {
      pauses.clear()
      return originalStop.apply(this, arguments)
    },
    entriesChanged(what) {
      const entries = this.entries()
      // A removed entry invalidates every lease for its old incarnation. Old
      // handles therefore cannot pause a same-named server created later.
      for (const name of [...pauses.keys()]) if (entries[name] === undefined) pauses.delete(name)
      return originalEntriesChanged.call(this, what)
    },
  }

  const originalMount = raw.mount
  const originalStop = raw.stop
  const originalEntriesChanged = raw.entriesChanged
  const names = Object.keys(install)
  const previous = new Map(names.map(name => [name, Object.getOwnPropertyDescriptor(raw, name)]))
  try {
    for (const [name, value] of Object.entries(install)) {
      Object.defineProperty(raw, name, { value, writable: true, configurable: true })
    }
    Object.defineProperty(raw, INSTALLED, {
      value: { version: MCP_PAUSE_COMPAT_VERSION, pauses, previous },
      configurable: true,
    })
  } catch (error) {
    for (const name of names) {
      const descriptor = previous.get(name)
      try {
        if (descriptor === undefined) delete raw[name]
        else Object.defineProperty(raw, name, descriptor)
      } catch {
        // Best-effort rollback; the manager stays usable either way.
      }
    }
    return { installed: false, reason: `install failed: ${String(error?.message ?? error)}` }
  }

  return { installed: true, version: MCP_PAUSE_COMPAT_VERSION }
}

/**
 * Remove a compatibility layer installed by this module and restore every
 * original property descriptor. Callers should release all pause handles
 * first; this function only restores the manager's own surface.
 *
 * @param manager - the manager service or its raw target
 * @returns { uninstalled, version?, reason? }
 */
export function uninstallMcpPauseCompat(manager) {
  const raw = originalOf(manager)
  if (raw === null || typeof raw !== 'object') {
    return { uninstalled: false, reason: 'manager unavailable' }
  }
  const record = raw[INSTALLED]
  if (record === undefined) {
    return { uninstalled: false, reason: 'not installed' }
  }
  if (!(record.previous instanceof Map)) {
    return { uninstalled: false, reason: 'previous descriptors unavailable' }
  }
  const activeLeases = mcpPauseLeaseCount(manager)
  if (activeLeases > 0) {
    return {
      uninstalled: false,
      reason: `${activeLeases} pause lease(s) are still active; keeping the compatibility layer until they release`,
    }
  }
  try {
    for (const [name, descriptor] of record.previous) {
      if (descriptor === undefined) delete raw[name]
      else Object.defineProperty(raw, name, descriptor)
    }
    delete raw[INSTALLED]
    record.pauses.clear()
    return { uninstalled: true, version: record.version }
  } catch (error) {
    return { uninstalled: false, reason: `uninstall failed: ${String(error?.message ?? error)}` }
  }
}
