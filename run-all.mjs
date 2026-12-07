#!/usr/bin/env node
// Runs every test suite in this repository and prints one summary.
// Offline: the fake transport needs no network, and the IMAP path runs against
// an in-process server.

import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.dirname(fileURLToPath(import.meta.url))

const suites = [
  { name: 'contract', file: 'scripts/smoke-test.mjs', args: [] },
  { name: 'guards', file: 'tests/adversarial.mjs', args: [path.join(root, 'scripts', 'mailctl.mjs')] },
  { name: 'transport', file: 'tests/imap-path.mjs', args: [] },
]

console.log('review-gated-email — all suites\n')

const failed = []
for (const suite of suites) {
  console.log(`--- ${suite.name} ---`)
  const result = spawnSync(process.execPath, [path.join(root, suite.file), ...suite.args], {
    stdio: 'inherit',
  })
  if (result.status !== 0) failed.push(`${suite.name} (exit ${result.status})`)
  console.log('')
}

if (failed.length === 0) {
  console.log('all suites passed')
  process.exitCode = 0
} else {
  console.log(`failed: ${failed.join(', ')}`)
  process.exitCode = 1
}
