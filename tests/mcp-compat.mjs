// Unit coverage for the runtime MCP pause compatibility layer. This exercises
// the success path (a manager without a native pause method), its pause and
// release behavior, and the newly added uninstall/rollback path.
import {
  MCP_PAUSE_COMPAT_VERSION,
  installMcpPauseCompat,
  uninstallMcpPauseCompat,
} from '../lib/mcp-pause-compat.js'

const INSTALLED = Symbol.for('dsh-tools-limit.mcpPauseCompat')

class FakeManager {
  constructor () {
    this.instances = new Map()
    this.registrations = new Map()
    this.config = {
      servers: {
        get: () => ({ alpha: { transport: 'stdio', enabled: true } }),
      },
    }
    this.ownerContext = { fiber: { state: 1, id: 0 } }
    this.stopped = false
    this.entriesValue = {
      alpha: { enabled: true, toolLoading: 'eager', transport: 'stdio' },
    }
    this.statusValue = { alpha: { state: 'connected', toolCount: 1 } }
    this.queue = Promise.resolve()
    this.calls = []
    this.ctx = {
      effect: (fn) => {
        const cleanup = fn()
        return () => cleanup?.()
      },
    }
  }

  entries () {
    return this.entriesValue
  }

  enqueue (fn) {
    const result = this.queue.then(fn, fn)
    this.queue = result.catch(() => {})
    return result
  }

  async mount (name) {
    this.calls.push(['mount', name])
    this.instances.set(name, { instance: {}, retired: false })
    this.statusValue[name] = { state: 'connected', toolCount: 1 }
    return true
  }

  async unmount (name) {
    this.calls.push(['unmount', name])
    this.instances.delete(name)
    return true
  }

  async remount (name) {
    this.calls.push(['remount', name])
    return this.mount(name)
  }

  async restart (name) {
    return this.remount(name)
  }

  async stop () {
    this.stopped = true
  }

  async entriesChanged (what) {
    this.calls.push(['entriesChanged', what])
  }

  setStatus (name, status) {
    this.statusValue[name] = status
  }

  currentStatus (name) {
    return this.statusValue[name] ?? null
  }
}

let failures = 0
async function test (name, fn) {
  try {
    await fn()
    console.log('PASS  ' + name)
  } catch (error) {
    failures += 1
    console.log('FAIL  ' + name + '\n' + String(error?.stack ?? error))
  }
}
function assert (condition, message) {
  if (!condition) throw new Error(message)
}
async function assertRejects (fn, matcher) {
  let error = null
  try {
    await fn()
  } catch (caught) {
    error = caught
  }
  assert(error !== null, 'expected rejection')
  if (matcher !== undefined) assert(matcher.test(String(error.message)), 'unexpected rejection: ' + error.message)
}

await test('installs on a manager without native pause', async () => {
  const manager = new FakeManager()
  assert(typeof manager.pause === 'undefined', 'fixture unexpectedly has pause')
  const result = installMcpPauseCompat(manager)
  assert(result.installed === true, 'compat was not installed')
  assert(result.version === MCP_PAUSE_COMPAT_VERSION, 'version mismatch')
  assert(typeof manager.pause === 'function', 'pause was not exposed')
  assert(typeof manager.inventory === 'function', 'inventory was not exposed')
  assert(manager.inventory()[0].name === 'alpha', 'inventory lost the server')
  assert(manager.instances.size === 0, 'install unexpectedly mounted the server')
})

await test('inventory keeps retained records that are no longer in entries', async () => {
  const manager = new FakeManager()
  installMcpPauseCompat(manager)
  manager.instances.set('ghost', { entrySnapshot: { enabled: true }, failure: 'cleanup failed' })
  const rows = manager.inventory()
  const ghost = rows.find(row => row.name === 'ghost')
  assert(rows.length === 2, 'inventory dropped or duplicated the retained record: ' + JSON.stringify(rows))
  assert(ghost !== undefined, 'retained instance record is missing')
  assert(ghost.configured === false && ghost.registered === false && ghost.enabled === false, 'retained record metadata is wrong: ' + JSON.stringify(ghost))
})

await test('pause unmounts and release remounts', async () => {
  const manager = new FakeManager()
  await manager.mount('alpha')
  installMcpPauseCompat(manager)
  const handle = manager.pause('alpha')
  await handle.ready
  assert(manager.isPaused('alpha') === true, 'pause was not recorded')
  assert(manager.instances.size === 0, 'pause did not unmount')
  assert(manager.inventory()[0].status.state === 'disabled', 'pause status was not disabled')
  await handle.release()
  assert(manager.isPaused('alpha') === false, 'pause lease survived release')
  assert(manager.instances.size === 1, 'release did not remount')
  assert(manager.inventory()[0].status.state === 'connected', 'release did not restore the status')
})

await test('restart is rejected while the server is paused', async () => {
  const manager = new FakeManager()
  await manager.mount('alpha')
  installMcpPauseCompat(manager)
  const handle = manager.pause('alpha')
  await handle.ready
  await assertRejects(() => manager.restart('alpha'), /paused/)
  await handle.release()
  assert(manager.isPaused('alpha') === false, 'pause lease survived release')
})

await test('install is idempotent and leaves a native pause untouched', async () => {
  const manager = new FakeManager()
  assert(installMcpPauseCompat(manager).installed === true, 'first install failed')
  const again = installMcpPauseCompat(manager)
  assert(again.installed === false && again.alreadyInstalled === true, 'second install was not idempotent')

  const native = new FakeManager()
  const nativePause = () => ({ ready: Promise.resolve(), release: async () => {} })
  native.pause = nativePause
  const result = installMcpPauseCompat(native)
  assert(result.installed === false && result.native === true, 'native pause was not detected')
  assert(native.pause === nativePause, 'native pause was replaced')
})

await test('incompatible manager internals are refused', async () => {
  const manager = new FakeManager()
  manager.enqueue = undefined
  const result = installMcpPauseCompat(manager)
  assert(result.installed === false, 'incompatible manager was patched')
  assert(typeof manager.pause === 'undefined', 'incompatible manager exposed pause')
})

await test('uninstall restores the original manager surface', async () => {
  const manager = new FakeManager()
  const original = {
    mount: manager.mount,
    stop: manager.stop,
    entriesChanged: manager.entriesChanged,
    restart: manager.restart,
  }
  installMcpPauseCompat(manager)
  assert(typeof manager.pause === 'function', 'pause was not installed')
  const result = uninstallMcpPauseCompat(manager)
  assert(result.uninstalled === true, 'uninstall was refused: ' + result.reason)
  assert(typeof manager.pause === 'undefined', 'pause survived uninstall')
  assert(typeof manager.inventory === 'undefined', 'inventory survived uninstall')
  assert(typeof manager.isPaused === 'undefined', 'isPaused survived uninstall')
  assert(manager.mount === original.mount, 'mount was not restored')
  assert(manager.stop === original.stop, 'stop was not restored')
  assert(manager.entriesChanged === original.entriesChanged, 'entriesChanged was not restored')
  assert(manager.restart === original.restart, 'restart was not restored')
  assert(manager[INSTALLED] === undefined, 'install marker survived uninstall')
  const again = installMcpPauseCompat(manager)
  assert(again.installed === true, 'manager could not be patched again after uninstall')
})

await test('uninstall keeps the layer while another caller holds a pause lease', async () => {
  const manager = new FakeManager()
  await manager.mount('alpha')
  installMcpPauseCompat(manager)
  const handle = manager.pause('alpha')
  await handle.ready
  const blocked = uninstallMcpPauseCompat(manager)
  assert(blocked.uninstalled === false, 'uninstall cleared a live external lease')
  assert(/pause lease/.test(blocked.reason), 'unexpected refusal reason: ' + blocked.reason)
  assert(typeof manager.pause === 'function', 'the compatibility layer was removed early')
  assert(manager.isPaused('alpha') === true, 'the external lease was lost')
  await handle.release()
  const result = uninstallMcpPauseCompat(manager)
  assert(result.uninstalled === true, 'uninstall still refused after release: ' + result.reason)
  assert(typeof manager.pause === 'undefined', 'pause survived the later uninstall')
})

console.log('')
if (failures > 0) {
  console.log(failures + ' MCP compat test(s) FAILED')
  process.exitCode = 1
} else {
  console.log('ALL MCP COMPAT TESTS PASSED')
}
