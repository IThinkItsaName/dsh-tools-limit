// Offline registration smoke test for the Toolbox client (no browser needed).
// Copies the real client into a scratch ESM module, captures the module-loader
// definition, runs its factory with a stub React, and calls apply(fakeCtx).
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const scratchRoot = fs.mkdtempSync(join(tmpdir(), 'dsh-tools-limit-client-'))
const fixture = join(scratchRoot, 'dsh-client-under-test.mjs')
fs.writeFileSync(fixture, fs.readFileSync(join(here, '..', 'lib', 'client.js'), 'utf8'))

let captured = null
globalThis.window = { __ModuleLoader__: { load(def) { captured = def } } }
await import(pathToFileURL(fixture).href)

const React = {
  createElement(...args) { return { args } },
  useState(value) { return [typeof value === 'function' ? value() : value, () => {}] },
  useEffect() {},
  useCallback(fn) { return fn },
  useMemo(fn) { return fn() },
}

// Every named primitive and icon is destructured at factory time; none is
// invoked by this registration smoke test, so a function for any property is
// enough. The browser run uses the real official primitives bundle.
const primitives = new Proxy({}, {
  get(_target, property) {
    return typeof property === 'string' ? function PrimitiveStub() { return null } : undefined
  },
})

const exportsObj = captured.factory((name) => {
  if (name === 'react') return React
  if (name === '@deepseek-ai/dsh-client-ui-primitives') return primitives
  throw new Error('unexpected require ' + name)
})

const registrations = []
const ctx = {
  effect(fn) { const dispose = fn(); return dispose },
  locale: {
    register(ns, dicts) {
      console.log('locale', ns, Object.keys(dicts).join(','), 'zh', Object.keys(dicts.zh).length, 'en', Object.keys(dicts.en).length)
      return () => {}
    },
    bind(ns) { return (key) => key },
  },
  slots: {
    inject(name, fn) { console.log('inject', name); return fn() },
    register(options, component) {
      registrations.push({ options, component })
      console.log('register', options.name, options.id ?? options.key, 'order', options.order)
      return () => {}
    },
  },
}

exportsObj.apply(ctx)
console.log('exports', exportsObj.name, JSON.stringify(exportsObj.inject), 'registrations', registrations.length)
const view = registrations.find(r => r.options.name === 'conversation.view')
let viewProps
if (view !== undefined) {
  console.log('label() ->', view.options.label())
  viewProps = view.options.inject('session-abc')
  console.log('view inject keys', Object.keys(viewProps).join(','))
}
const card = registrations.find(r => r.options.name === 'plugins.bundle.config')
const cardProps = card?.options.inject()
if (card !== undefined) console.log('card key', card.options.key, 'inject keys', Object.keys(cardProps).join(','))

const ok = captured?.id === 'dsh-tools-limit'
  && exportsObj.name === 'dsh-tools-limit'
  && JSON.stringify(exportsObj.inject) === JSON.stringify(['locale', 'slots'])
  && registrations.length === 2
  && card?.options.key === 'dsh-tools-limit'
  && view?.options.id === 'toolbox'
  && view.options.order === 50
  && view.options.label() === 'app.title'
  && viewProps.sessionId === 'session-abc'
  && typeof viewProps.resolveText === 'function'
  && viewProps.resolveText({ zh: '持久终端', en: 'Persistent terminal' }) === '持久终端'
  && typeof cardProps?.resolveText === 'function'
if (!ok) {
  console.error('client registration smoke test FAILED')
  process.exitCode = 1
} else {
  console.log('client registration smoke test OK')
}
fs.rmSync(scratchRoot, { recursive: true, force: true })
