import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { checkoutPinnedTree } from './checkout.ts'

const suite = { suite: 'owned', repo: { url: 'https://example.test/public', commit: 'a'.repeat(40) } }
for (const failing of ['init', 'fetch', 'checkout', 'mismatched-head']) {
  test(`a ${failing} acquisition failure removes only its owned partial checkout`, async () => {
    const directory = mkdtempSync(join(tmpdir(), 'checkout-owned-'))
    mkdirSync(join(directory, 'unrelated'))
    writeFileSync(join(directory, 'unrelated', 'keep'), 'user evidence')
    const primary = new Error(`${failing} unavailable`)
    try {
      await assert.rejects(() => checkoutPinnedTree(directory, suite, async (args) => {
        if (args.includes('init')) { mkdirSync(join(directory, 'owned', '.git')); writeFileSync(join(directory, 'owned', '.git', 'HEAD'), 'partial') }
        if (args.includes(failing)) throw primary
        return args.includes('rev-parse') ? 'b'.repeat(40) : ''
      }), (error) => failing === 'mismatched-head' ? /checked out/.test(String(error)) : error === primary)
      assert.equal(existsSync(join(directory, 'owned')), false)
      assert.equal(readFileSync(join(directory, 'unrelated', 'keep'), 'utf8'), 'user evidence')
    } finally { rmSync(directory, { recursive: true, force: true }) }
  })
}

test('a successful pinned checkout transfers the exact tree without its acquisition metadata', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'checkout-success-'))
  try {
    const root = await checkoutPinnedTree(directory, suite, async (args) => {
      if (args.includes('init')) mkdirSync(join(directory, 'owned', '.git'))
      if (args.includes('checkout')) writeFileSync(join(directory, 'owned', 'source.ts'), 'export const pinned = true\n')
      return args.includes('rev-parse') ? suite.repo.commit : ''
    })
    assert.equal(readFileSync(join(root, 'source.ts'), 'utf8'), 'export const pinned = true\n')
    assert.equal(existsSync(join(root, '.git')), false)
  } finally { rmSync(directory, { recursive: true, force: true }) }
})
