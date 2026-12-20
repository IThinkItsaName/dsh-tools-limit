// Optional live-contract check: compare the host harness's cache stub with the
// real @deepseek-ai/dsh-llm implementation installed with the running DSH.
// It is skipped when the current environment does not expose a DSH runtime.
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const executable = process.env.DSH_NODE_EXECUTABLE
const installDir = process.env.DSH_INSTALL_DIR

if (executable === undefined || executable === '' || installDir === undefined || installDir === '') {
  console.log('SKIP  DSH_NODE_EXECUTABLE / DSH_INSTALL_DIR are not available')
  process.exit(0)
}

const stubUrl = pathToFileURL(join(here, 'cache-stub.mjs')).href
const probe = `
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
const require = createRequire(process.env.DSH_INSTALL_DIR + '/package.json')
const real = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-llm')).href)
const stub = await import(${JSON.stringify(stubUrl)})

const toolRead = { name: 'read', description: 'Read a file' }
const toolWrite = { name: 'write', description: 'Write a file' }
const toolExec = { name: 'exec', description: 'Run a command' }
const deferredTools = [toolRead, toolWrite, { ...toolExec, deferLoading: true }]
const baseMessages = [
  { id: 'u1', role: 'user', content: [{ type: 'text', text: 'hello' }] },
  { id: 'd1', role: 'developer', content: [{ type: 'tool-addition', toolName: 'exec' }] },
  { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'done' }] },
]
const history = {
  tools: [toolRead],
  updates: [{ messageId: 'd1', additions: [toolExec] }],
}
const missingHistory = {
  tools: [toolRead],
  updates: [{ messageId: 'missing', additions: [toolExec] }],
}
const removalMessages = [
  { id: 'u1', role: 'user', content: [{ type: 'text', text: 'hello' }] },
  { id: 'd1', role: 'developer', content: [{ type: 'tool-addition', toolName: 'exec' }] },
  { id: 'd2', role: 'developer', content: [{ type: 'tool-removal', toolName: 'exec' }] },
]
const removalHistory = {
  tools: [toolRead],
  updates: [
    { messageId: 'd1', additions: [toolExec] },
    { messageId: 'd2', additions: [] },
  ],
}
const vectors = [
  { messages: baseMessages, tools: deferredTools, toolUpdate: undefined, history },
  { messages: baseMessages, tools: [toolRead], toolUpdate: undefined, history: undefined },
  { messages: baseMessages, tools: deferredTools, toolUpdate: 'addition-only', history: undefined },
  { messages: baseMessages, tools: deferredTools, toolUpdate: 'addition-only', history },
  { messages: baseMessages, tools: deferredTools, toolUpdate: 'in-history', history },
  { messages: baseMessages, tools: deferredTools, toolUpdate: 'addition-only', history: missingHistory },
  { messages: removalMessages, tools: deferredTools, toolUpdate: 'in-history', history: removalHistory },
  { messages: removalMessages, tools: deferredTools, toolUpdate: 'addition-only', history: removalHistory },
]

function plain (value) {
  return JSON.parse(JSON.stringify(value))
}

let failed = 0
for (let index = 0; index < vectors.length; index += 1) {
  const vector = vectors[index]
  const expected = plain(real.projectToolUpdates(vector.messages, vector.tools, vector.toolUpdate, vector.history))
  const actual = plain(stub.projectToolUpdates(vector.messages, vector.tools, vector.toolUpdate, vector.history))
  if (JSON.stringify(expected) !== JSON.stringify(actual)) {
    failed += 1
    console.log('MISMATCH vector ' + index)
    console.log('real ' + JSON.stringify(expected))
    console.log('stub ' + JSON.stringify(actual))
  }
}
if (failed > 0) {
  console.log(failed + ' mismatches')
  process.exit(1)
}
console.log('REAL projectToolUpdates matched cache-stub on ' + vectors.length + ' vectors')
`

const result = spawnSync(executable, ['--input-type=module', '-e', probe], {
  env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  encoding: 'utf8',
  timeout: 60000,
})
if (result.stdout !== undefined && result.stdout !== '') process.stdout.write(result.stdout)
if (result.stderr !== undefined && result.stderr !== '') process.stderr.write(result.stderr)
if (result.error !== undefined) {
  console.error('FAILED to start the DSH runtime: ' + String(result.error?.message ?? result.error))
  process.exitCode = 1
} else if (result.status !== 0) {
  console.error('REAL projectToolUpdates contract check FAILED')
  process.exitCode = 1
} else {
  console.log('real-contract check OK')
}
