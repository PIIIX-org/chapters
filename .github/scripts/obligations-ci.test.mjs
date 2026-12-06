import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const root = fileURLToPath(new URL('../../', import.meta.url))
const require = createRequire(new URL('../../server/package.json', import.meta.url))
const { parseDocument } = require('yaml')
function yaml(path) {
  const document = parseDocument(readFileSync(join(root, path), 'utf8'))
  assert.deepEqual(document.errors, [])
  return document.toJS()
}
const workflow = yaml('.github/workflows/elara-lab.yml')
const action = yaml('.github/actions/obligation-instance/action.yml')
const plan = workflow.jobs.plan.steps.find((step) => step.id === 'plan').run
const prepare = action.runs.steps[0].run
const upstream = workflow.jobs['obligations-675-gate'].steps.find((step) => step.name === 'Require all three serial jobs to have succeeded').run

function runStep(script, environment, check) {
  const directory = mkdtempSync(join(tmpdir(), 'elara-obligations-ci-'))
  try {
    const bin = join(directory, 'bin')
    const unexpected = join(directory, 'unexpected-command')
    mkdirSync(bin)
    for (const command of ['bun', 'docker', 'gh', 'git', 'pnpm', 'sudo']) {
      writeFileSync(join(bin, command), '#!/bin/sh\nprintf "%s\\n" "$0" >> "$CI_UNEXPECTED_COMMANDS"\nexit 97\n', { mode: 0o755 })
    }
    const output = join(directory, 'output')
    const result = spawnSync('/bin/bash', ['--noprofile', '--norc', '-e', '-o', 'pipefail', '-c', script], {
      cwd: directory,
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH ?? ''}`,
        CI_UNEXPECTED_COMMANDS: unexpected,
        RUNNER_TEMP: directory,
        GITHUB_ENV: join(directory, 'environment'),
        GITHUB_OUTPUT: output,
        GITHUB_STEP_SUMMARY: join(directory, 'summary'),
        GITHUB_EVENT_NAME: 'workflow_dispatch',
        BASE_REF: 'refs/heads/dev', QUEUE_REF: '', PR: '', HEAD_SHA: '',
        INPUT_TIER: 'full', INPUT_BENCH: 'none', INPUT_OBLIGATIONS_APPROVAL: '',
        ...environment,
      },
    })
    assert.equal(result.error, undefined)
    assert.equal(existsSync(unexpected), false, 'CI admission must not invoke an app, dependency installer, network or Git command')
    const values = existsSync(output)
      ? Object.fromEntries(readFileSync(output, 'utf8').trim().split('\n').filter(Boolean).map((line) => {
        const at = line.indexOf('=')
        return [line.slice(0, at), line.slice(at + 1)]
      }))
      : {}
    check({ result, directory, values })
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

for (const row of [
  { name: 'blank approval keeps the ordinary default dispatch', env: {}, tier: 'full', bench: 'none' },
  { name: 'ordinary selected dispatch remains unchanged', env: { INPUT_TIER: 'fast', INPUT_BENCH: 'chapters' }, tier: 'fast', bench: 'chapters' },
  { name: 'nonempty approval disables ordinary Lab and benchmark execution', env: { INPUT_OBLIGATIONS_APPROVAL: '{invalid approval: shared preflight must reject}', INPUT_BENCH: 'all' }, tier: 'none', bench: 'none' },
  { name: 'scheduled ordinary runs remain full/all', env: { GITHUB_EVENT_NAME: 'schedule' }, tier: 'full', bench: 'all' },
  { name: 'ordinary lab pushes remain fast/none', env: { GITHUB_EVENT_NAME: 'push' }, tier: 'fast', bench: 'none' },
]) {
  test(row.name, () => runStep(plan, row.env, ({ result, values }) => {
    assert.equal(result.status, 0, result.stderr)
    assert.equal(values.tier, row.tier)
    assert.equal(values.bench, row.bench)
    assert.equal(values.reuse, '')
  }))
}

for (const [mode, instance] of [['instance', ''], ['instance', '4'], ['aggregate', '1'], ['unknown', '1']]) {
  test(`invalid collector mode ${mode}/${instance || '(missing)'} cannot write authority or invoke Bun`, () => {
    runStep(prepare, { MODE: mode, INSTANCE: instance, APPROVAL_JSON: '{"doNotWrite":true}' }, ({ result, directory }) => {
      assert.notEqual(result.status, 0)
      assert.match(result.stdout, /invalid collector mode\/instance/)
      assert.equal(existsSync(join(directory, '675-approval.json')), false)
      assert.equal(existsSync(join(directory, '675-plan.json')), false)
      assert.equal(existsSync(join(directory, 'environment')), false)
    })
  })
}

for (const [first, second, third, success] of [
  ['success', 'success', 'success', true],
  ['failure', 'success', 'success', false],
  ['success', 'skipped', 'success', false],
  ['success', 'success', 'cancelled', false],
  ['success', 'success', '', false],
]) {
  test(`upstream ${first}/${second}/${third || '(missing)'} ${success ? 'can' : 'cannot'} pass the final CI gate`, () => {
    runStep(upstream, { FIRST: first, SECOND: second, THIRD: third }, ({ result }) => {
      assert.equal(result.status === 0, success, result.stderr)
    })
  })
}
