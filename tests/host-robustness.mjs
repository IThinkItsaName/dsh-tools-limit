// Integration checks for the Host-side robustness fixes: profileContext
// precedence, collision-free state paths, recount failure preservation,
// true zstd frame parsing, state-write conflict detection and disposed guards.
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { PassThrough, Readable } from 'node:stream'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { decodeZstdFrames } from '../lib/zstd-frames.js'
import {
  pluginDshHome, profileContextOf, profilePathKey, resolveStatePaths,
} from '../lib/state-paths.js'

const here = dirname(fileURLToPath(import.meta.url))
const libDir = join(here, '..', 'lib')
const scratchRoot = mkdtempSync(join(tmpdir(), 'dsh-tools-limit-robustness-'))
const scratch = name => join(scratchRoot, name)
const cacheStubUrl = pathToFileURL(join(here, 'cache-stub.mjs')).href

const source = readFileSync(join(libDir, 'index.js'), 'utf8')
  .replace("import z from '@deepseek-ai/schemastery'", `
function chain() { const o = {}; o.default = () => o; o.volatile = () => o; return o }
const z = { string() { return chain() }, object(value) { return value } }`)
  .replace("import { defineTool } from '@deepseek-ai/dsh-tools'", 'const defineTool = definition => definition')
  .replace("import { scopeOf, scopeParentOf } from '@deepseek-ai/dsh-scope'", `
const scopeOf = ctx => ctx?.__scopeKey
const scopeParentOf = key => key?.__scopeParent`)
  .replace("import { isAgentLoopRequest, projectToolUpdates } from '@deepseek-ai/dsh-llm'", `import { isAgentLoopRequest, projectToolUpdates } from '${cacheStubUrl}'`)

writeFileSync(scratch('ts-under-test.mjs'), source)
for (const file of ['mcp-pause-compat.js', 'state-paths.js', 'zstd-frames.js']) {
  copyFileSync(join(libDir, file), scratch(file))
}
const mod = await import(pathToFileURL(scratch('ts-under-test.mjs')).href)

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

function writeStateFile (file, extra = {}) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify({
    version: 13,
    enabled: true,
    recount: { scope: 'all', rebuildCompactCount: true, onStart: false },
    ...extra,
  }))
}

function makeWorld ({ profile, stateFile, services: extraServices = {} } = {}) {
  const routes = new Map()
  const handlers = {}
  const scopeEvents = {}
  const disposers = []
  const logs = []
  const toolsDefs = new Map()
  const agents = new Map()
  const services = {
    agents: { list: () => [...agents.values()], get: id => agents.get(id) },
    agentPresets: {
      presetForSession: session => session?.preset ?? null,
      acquireScope: async id => ({ key: { id }, [Symbol.asyncDispose]: async () => {} }),
      list: async () => [],
    },
    tools: {
      register (definition) {
        toolsDefs.set(definition.name, definition)
        return () => toolsDefs.delete(definition.name)
      },
      getAll: () => [...toolsDefs.values()],
      names: () => ({ known: new Set(toolsDefs.keys()), restrictable: new Set(toolsDefs.keys()) }),
    },
    llm: {
      async resolveModelInfo (provider, model) {
        return { provider, id: model, name: model, toolUpdate: 'addition-only' }
      },
    },
    pluginManager: { listBundles: async () => [] },
    webServer: {
      register (route) {
        routes.set(route.path, route.handler)
        return () => routes.delete(route.path)
      },
    },
    ...extraServices,
  }
  if (profile !== undefined) services.profileContext = profile
  const ctx = {
    logger: () => ({ info: message => logs.push(String(message)) }),
    on (name, handler) { handlers[name] = handler; return () => {} },
    inject (_deps, callback) {
      callback({
        get: name => services[name],
        on (name, fn) { scopeEvents[name] = fn; return () => {} },
        agents: services.agents,
        tools: services.tools,
      })
    },
    effect (fn) {
      const dispose = fn()
      if (typeof dispose === 'function'
        || (dispose !== null && typeof dispose === 'object' && typeof dispose.then === 'function')) {
        disposers.push(dispose)
      }
      return () => {}
    },
    get: name => services[name],
  }
  mod.apply(ctx, stateFile === undefined ? {} : { stateFile })

  const callHandler = (handler, req) => new Promise((resolveResult, reject) => {
    if (handler === undefined) {
      reject(new Error('no route handler'))
      return
    }
    const chunks = []
    const res = {
      status: 200,
      writeHead (status) { res.status = status },
      end (payload) {
        try {
          if (payload !== undefined) chunks.push(Buffer.from(payload))
          resolveResult({
            status: res.status,
            body: chunks.length === 0 ? undefined : JSON.parse(Buffer.concat(chunks).toString('utf8')),
          })
        } catch (error) {
          reject(error)
        }
      },
    }
    handler(req, res)
  })
  const invokeHandler = (handler, { method = 'GET', body, url } = {}) => {
    const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))])
    req.method = method
    req.url = url ?? '/'
    return callHandler(handler, req)
  }
  const invoke = (path, options) => invokeHandler(routes.get(path), options)
  const dispose = async () => {
    for (const release of disposers.splice(0)) await release()
  }
  return { services, routes, handlers, scopeEvents, toolsDefs, agents, logs, invoke, invokeHandler, callHandler, dispose }
}

function rawZstdFrame (payload) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, 'utf8')
  assert(body.length <= 255, 'test payload must fit the single-byte content size')
  const header = Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x20, body.length])
  const value = 1 | (body.length << 3)
  const block = Buffer.from([value & 0xff, (value >> 8) & 0xff, (value >> 16) & 0xff])
  return Buffer.concat([header, block, body])
}

function speedUpTimeouts (delays) {
  const original = globalThis.setTimeout
  globalThis.setTimeout = (fn, ms, ...args) => original(fn, delays.get(ms) ?? ms, ...args)
  return {
    original,
    restore () { globalThis.setTimeout = original },
  }
}

await test('profile names are collision-free while plain names stay stable', async () => {
  assert(profilePathKey({ name: 'desktop' }) === 'desktop', 'plain profile name changed')
  assert(profilePathKey({ name: 'my profile' }) !== profilePathKey({ name: 'my_profile' }), 'unsafe names collide')
  assert(profilePathKey({ name: '配置' }).startsWith('@'), 'unsafe name lacks a collision-free marker')
  assert(profilePathKey({ name: '配置' }) !== profilePathKey({ name: '设置' }), 'distinct names collide')
  assert(profilePathKey({ name: 'CON' }).startsWith('@'), 'Windows reserved device name was left as a path')
  assert(profilePathKey({ name: 'trailing.' }).startsWith('@'), 'trailing-dot name was left as a path')
  const profile = { name: 'ctx', home: scratch('home-a') }
  const previous = { home: process.env.DSH_HOME, name: process.env.DSH_PROFILE }
  process.env.DSH_HOME = scratch('stale-home')
  process.env.DSH_PROFILE = 'stale-profile'
  try {
    assert(pluginDshHome(profile) === resolve(scratch('home-a')), 'profile home did not win over env')
    assert(profileContextOf({ get: () => profile }).name === 'ctx', 'profileContext was not read from ctx.get')
    const paths = resolveStatePaths({}, profile, pluginDshHome(profile))
    assert(paths.file === join(scratch('home-a'), 'storages', 'dsh-tools-limit', 'ctx', 'state.json'), 'state path mismatch: ' + paths.file)
  } finally {
    if (previous.home === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous.home
    if (previous.name === undefined) delete process.env.DSH_PROFILE
    else process.env.DSH_PROFILE = previous.name
  }
})

await test('plugin state follows profileContext instead of stale environment and cwd', async () => {
  const home = scratch('profile-home')
  const profile = { name: 'desktop', dir: scratch('profiles/desktop'), home }
  const legacy = join(home, 'dsh-tools-limit', 'state.json')
  writeStateFile(legacy)
  const previous = { home: process.env.DSH_HOME, name: process.env.DSH_PROFILE }
  process.env.DSH_HOME = scratch('wrong-home')
  process.env.DSH_PROFILE = 'wrong-profile'
  const world = makeWorld({ profile })
  try {
    const expected = join(home, 'storages', 'dsh-tools-limit', 'desktop', 'state.json')
    assert(existsSync(expected), 'state was not migrated to the profileContext directory')
    assert(!existsSync(join(scratch('wrong-home'), 'storages', 'dsh-tools-limit')), 'stale environment received state')
  } finally {
    await world.dispose()
    if (previous.home === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous.home
    if (previous.name === undefined) delete process.env.DSH_PROFILE
    else process.env.DSH_PROFILE = previous.name
  }
})

await test('zstd frames are delimited by headers even when payloads contain the magic', async () => {
  const magic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
  const firstLine = Buffer.from(JSON.stringify({
    type: 'tool/call', time: 1700000000000, data: { name: 'read' },
  }) + '\n')
  const secondLine = Buffer.from(JSON.stringify({
    type: 'tool/call', time: 1700000001000, data: { name: 'write' },
  }) + '\n')
  const frames = Buffer.concat([
    rawZstdFrame(Buffer.concat([firstLine, magic, Buffer.from('\n')])),
    rawZstdFrame(secondLine),
  ])
  const decoded = decodeZstdFrames(frames)
  assert(decoded.ok === true, 'valid frames were rejected: ' + decoded.error)
  assert(decoded.text.includes('"name":"read"') && decoded.text.includes('"name":"write"'), 'frame content was lost')
  assert(decodeZstdFrames(frames.subarray(0, frames.length - 2)).ok === false, 'truncated frame was accepted')
  assert(decodeZstdFrames(Buffer.concat([frames, Buffer.from('junk')])).ok === false, 'trailing garbage was accepted')
})

await test('recount preserves previous statistics when the session listing fails', async () => {
  const stateFile = scratch('recount-list-failure.json')
  writeStateFile(stateFile, {
    stats: { sessions: { S1: { tools: { read: { calls: 5, lastAt: 1 } }, days: {} } } },
  })
  const home = scratch('recount-home')
  const sessionDir = join(home, 'sessions', 'workspace-1', 'S2')
  mkdirSync(sessionDir, { recursive: true })
  writeFileSync(join(sessionDir, 'session.jsonl'), JSON.stringify({
    type: 'tool/call', time: 1700000000000, data: { name: 'write' },
  }) + '\n')
  const world = makeWorld({
    profile: { name: 'recount', home },
    stateFile,
    services: {
      sessionQuery: {
        async listSessions () { throw new Error('listing exploded') },
        async readSession () { return { events: [] } },
      },
    },
  })
  try {
    const response = await world.invoke('/plugins/dsh-tools-limit/recount', { method: 'POST', body: { scope: 'all' } })
    assert(response.status === 500, 'listing failure was reported as success')
    const saved = JSON.parse(readFileSync(stateFile, 'utf8'))
    assert(saved.stats.sessions.S1.tools.read.calls === 5, 'previous statistics were cleared')
    assert(saved.stats.sessions.S2 === undefined, 'query failure fell through to the directory scanner')
    assert(saved.lastRecount.ok === false, 'failure was not recorded')
  } finally {
    await world.dispose()
  }
})

await test('recount keeps the old row and reports failed logs', async () => {
  const stateFile = scratch('recount-read-failure.json')
  writeStateFile(stateFile, {
    stats: { sessions: { S1: { tools: { read: { calls: 5, lastAt: 1 } }, days: {} } } },
  })
  const world = makeWorld({
    profile: { name: 'recount', home: scratch('recount-home-2') },
    stateFile,
    services: {
      sessionQuery: {
        async listSessions () { return [{ header: { id: 'S1' } }] },
        async readSession () { throw new Error('log exploded') },
      },
    },
  })
  try {
    const response = await world.invoke('/plugins/dsh-tools-limit/recount', { method: 'POST', body: { scope: 'all' } })
    assert(response.status === 200 && response.body.partial === true, 'partial recount was not reported')
    assert(response.body.recount.failed === 1, 'failed count missing: ' + JSON.stringify(response.body.recount))
    const saved = JSON.parse(readFileSync(stateFile, 'utf8'))
    assert(saved.stats.sessions.S1.tools.read.calls === 5, 'failed session row was dropped')
  } finally {
    await world.dispose()
  }
})

await test('recount fallback decodes zstd frames and counts their events', async () => {
  const home = scratch('recount-fallback-home')
  const sessionDir = join(home, 'sessions', 'workspace-1', 'S1')
  mkdirSync(sessionDir, { recursive: true })
  const first = Buffer.from(JSON.stringify({
    type: 'tool/call', time: 1700000000000, data: { name: 'read' },
  }) + '\n')
  const second = Buffer.from(JSON.stringify({
    type: 'tool/call', time: 1700000001000, data: { name: 'write' },
  }) + '\n')
  const frames = Buffer.concat([
    rawZstdFrame(Buffer.concat([first, Buffer.from([0x28, 0xb5, 0x2f, 0xfd]), Buffer.from('\n')])),
    rawZstdFrame(second),
  ])
  writeFileSync(join(sessionDir, 'session.v4.jsonl.zstd'), frames)
  const stateFile = scratch('recount-fallback.json')
  writeStateFile(stateFile)
  const world = makeWorld({
    profile: { name: 'fallback', home },
    stateFile,
  })
  try {
    const response = await world.invoke('/plugins/dsh-tools-limit/recount', { method: 'POST', body: { scope: 'all' } })
    assert(response.status === 200, 'fallback recount failed: ' + JSON.stringify(response.body))
    assert(response.body.recount.sessions === 1 && response.body.recount.calls === 2, 'bad counts: ' + JSON.stringify(response.body.recount))
    assert(response.body.recount.failed === 0, 'fallback reported failures')
    const saved = JSON.parse(readFileSync(stateFile, 'utf8'))
    assert(saved.stats.sessions.S1.tools.read.calls === 1 && saved.stats.sessions.S1.tools.write.calls === 1, 'counted rows missing')
  } finally {
    await world.dispose()
  }
})

await test('recount falls back to sessionPersistence when sessionQuery listing fails', async () => {
  const logFile = scratch('persistence-fallback.jsonl')
  writeFileSync(logFile, JSON.stringify({
    type: 'tool/call', time: 1700000000000, data: { name: 'read' },
  }) + '\n')
  const stateFile = scratch('recount-persistence-fallback.json')
  writeStateFile(stateFile)
  const world = makeWorld({
    profile: { name: 'recount', home: scratch('recount-persistence-fallback-home') },
    stateFile,
    services: {
      sessionQuery: {
        async listSessions () { throw new Error('query listing exploded') },
        async readSession () { return { events: [] } },
      },
      sessionPersistence: {
        async list () {
          return [{ header: { id: 'P1' }, location: { path: logFile } }]
        },
      },
    },
  })
  try {
    const response = await world.invoke('/plugins/dsh-tools-limit/recount', { method: 'POST', body: { scope: 'all' } })
    assert(response.status === 200, 'fallback recount failed: ' + JSON.stringify(response.body))
    assert(response.body.recount.sessions === 1 && response.body.recount.calls === 1, 'bad fallback counts: ' + JSON.stringify(response.body))
    const saved = JSON.parse(readFileSync(stateFile, 'utf8'))
    assert(saved.stats.sessions.P1.tools.read.calls === 1, 'persistence fallback row missing')
  } finally {
    await world.dispose()
  }
})

await test('recount retries the state write after a transient lock', async () => {
  const stateFile = scratch('recount-write-retry.json')
  writeStateFile(stateFile)
  const world = makeWorld({
    profile: { name: 'retry', home: scratch('recount-write-retry-home') },
    stateFile,
    services: {
      sessionQuery: {
        async listSessions () { return [{ header: { id: 'S1' } }] },
        async readSession () {
          return { events: [{ type: 'tool/call', time: 1700000000000, data: { name: 'read' } }] }
        },
      },
    },
  })
  const lock = `${stateFile}.lock`
  writeFileSync(lock, 'held')
  const timers = speedUpTimeouts(new Map([[3000, 25]]))
  try {
    const response = await world.invoke('/plugins/dsh-tools-limit/recount', { method: 'POST', body: { scope: 'all' } })
    assert(response.status === 200 && response.body.recount.calls === 1, 'recount did not count the log')
    const blocked = JSON.parse(readFileSync(stateFile, 'utf8'))
    assert(blocked.stats?.sessions?.S1 === undefined, 'the lock was not honored')
    rmSync(lock, { force: true })
    await new Promise(resolve => timers.original(resolve, 120))
    const saved = JSON.parse(readFileSync(stateFile, 'utf8'))
    assert(saved.stats.sessions.S1.tools.read.calls === 1, 'failed recount write was not retried')
  } finally {
    timers.restore()
    rmSync(lock, { force: true })
    await world.dispose()
  }
})

await test('legacy state migration retries a failed write after a transient lock', async () => {
  const home = scratch('migration-write-retry-home')
  const legacy = join(home, 'dsh-tools-limit', 'state.json')
  writeStateFile(legacy, { recount: { scope: 'all', rebuildCompactCount: false, onStart: false } })
  const target = join(home, 'storages', 'dsh-tools-limit', 'migrate', 'state.json')
  mkdirSync(dirname(target), { recursive: true })
  const lock = `${target}.lock`
  writeFileSync(lock, 'held')
  const timers = speedUpTimeouts(new Map([[3000, 25]]))
  const world = makeWorld({ profile: { name: 'migrate', home } })
  try {
    assert(!existsSync(target), 'migration overwrote the file despite the lock')
    rmSync(lock, { force: true })
    await new Promise(resolve => timers.original(resolve, 120))
    assert(existsSync(target), 'migration write was not retried')
    const saved = JSON.parse(readFileSync(target, 'utf8'))
    assert(saved.recount.rebuildCompactCount === false, 'migrated state was not preserved')
  } finally {
    timers.restore()
    rmSync(lock, { force: true })
    await world.dispose()
  }
})

await test('startup recount retries a transient listing failure with a bounded schedule', async () => {
  const stateFile = scratch('startup-recount-retry.json')
  writeStateFile(stateFile, { recount: { scope: 'all', rebuildCompactCount: true, onStart: true } })
  let calls = 0
  const timers = speedUpTimeouts(new Map([[1500, 20], [5000, 20], [15000, 20]]))
  const world = makeWorld({
    profile: { name: 'startup-retry', home: scratch('startup-retry-home') },
    stateFile,
    services: {
      sessionQuery: {
        async listSessions () {
          calls += 1
          if (calls === 1) throw new Error('temporary listing failure')
          return [{ header: { id: 'R1' } }]
        },
        async readSession () {
          return { events: [{ type: 'tool/call', time: 1700000000000, data: { name: 'read' } }] }
        },
      },
    },
  })
  try {
    await new Promise(resolve => timers.original(resolve, 200))
    assert(calls >= 2, 'startup recount did not retry: ' + calls)
    const saved = JSON.parse(readFileSync(stateFile, 'utf8'))
    assert(saved.lastRecount?.ok === true && saved.lastRecount.calls === 1, 'startup retry did not persist results: ' + JSON.stringify(saved.lastRecount))
  } finally {
    timers.restore()
    await world.dispose()
  }
})

await test('content changes reject unsafe state writes and pause persistence', async () => {
  const stateFile = scratch('conflict-state.json')
  writeStateFile(stateFile)
  const world = makeWorld({
    profile: { name: 'conflict', home: scratch('conflict-home') },
    stateFile,
  })
  try {
    const external = JSON.stringify({ version: 13, enabled: false, recount: { onStart: false } })
    writeFileSync(stateFile, external)
    const response = await world.invoke('/plugins/dsh-tools-limit/settings', {
      method: 'POST', body: { enabled: true },
    })
    assert(response.status === 200, 'settings request failed unexpectedly')
    assert(readFileSync(stateFile, 'utf8') === external, 'foreign state was overwritten')
    const overview = await world.invoke('/plugins/dsh-tools-limit/overview')
    assert(overview.status === 200 && overview.body.persistence.writesBlocked === true, 'write pause was not exposed')
    const copy = overview.body.persistence.conflict?.copy
    assert(typeof copy === 'string' && existsSync(copy), 'conflict copy was not preserved')
    assert(readFileSync(copy, 'utf8').includes('"enabled": true'), 'conflict copy lacks the local state')
  } finally {
    await world.dispose()
  }
})

await test('disposed routes and tools reject in-flight work', async () => {
  const stateFile = scratch('dispose-state.json')
  writeStateFile(stateFile)
  const world = makeWorld({
    profile: { name: 'dispose', home: scratch('dispose-home') },
    stateFile,
  })
  const settingsHandler = world.routes.get('/plugins/dsh-tools-limit/settings')
  const toolsManager = world.toolsDefs.get('tools_manager')
  const req = new PassThrough()
  req.method = 'POST'
  req.url = '/plugins/dsh-tools-limit/settings'
  const pending = world.callHandler(settingsHandler, req)
  await world.dispose()
  req.end(JSON.stringify({ enabled: true }))
  const response = await pending
  assert(response.status === 503, 'in-flight request continued after unload')
  const toolResult = await toolsManager.execute({ action: 'status' }, {})
  assert(toolResult.ok === false && /unloading/.test(toolResult.error), 'tools_manager continued after unload')
})

await test('state writes no longer fall back to a truncating direct write', async () => {
  assert(!source.includes('writeFileSync(file,'), 'non-atomic fallback remains')
  assert(!source.includes('ZSTD_MAGIC'), 'magic-splitting scanner remains')
  assert(!source.includes('indexOf(ZSTD_MAGIC'), 'magic-splitting scanner remains')
})

console.log('')
if (failures > 0) {
  console.log(failures + ' host robustness test(s) FAILED')
  process.exitCode = 1
} else {
  console.log('ALL HOST ROBUSTNESS TESTS PASSED')
}
rmSync(scratchRoot, { recursive: true, force: true })
