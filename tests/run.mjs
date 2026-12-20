import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const files = [
  'host-harness.mjs',
  'host-defaults.mjs',
  'host-robustness.mjs',
  'real-contracts.mjs',
  'mcp-compat.mjs',
  'client-keys.mjs',
  'client-smoke.mjs',
  'client-contract.mjs',
  'client-render.mjs',
]

let failed = false
for (const file of files) {
  console.log(`\n=== ${file} ===`)
  const result = spawnSync(process.execPath, [join(here, file)], { stdio: 'inherit' })
  if (result.status !== 0) {
    failed = true
    console.error(`FAILED: ${file}`)
  }
}

process.exitCode = failed ? 1 : 0
