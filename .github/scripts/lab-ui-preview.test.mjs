import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'node:test'
import { hashAssets, requireMatchingSource } from './lab-ui-preview.mjs'

const owned = []
afterEach(async () => {
  for (const path of owned.splice(0)) await rm(path, { recursive: true, force: true })
})
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'lab-ui-preview-'))
  owned.push(root)
  await mkdir(join(root, 'client'))
  return root
}
const sha = 'a'.repeat(40)
const matching = { checkoutSha: sha, githubSha: sha, healthVersion: sha }

test('hashes exact compiled bytes and relative asset paths', async () => {
  const root = await fixture()
  const client = join(root, 'client')
  const html = Buffer.from('<div id="root"></div>\r\n')
  const asset = Buffer.from('\ufeffUnicode 🧪\r\nlast line')
  await mkdir(join(client, 'assets'))
  await writeFile(join(client, 'index.html'), html)
  await writeFile(join(client, 'assets', 'unicode.txt'), asset)
  requireMatchingSource(matching)
  assert.deepEqual(await hashAssets(client), [
    { path: 'assets/unicode.txt', sha256: createHash('sha256').update(asset).digest('hex') },
    { path: 'index.html', sha256: createHash('sha256').update(html).digest('hex') },
  ])
})

test('includes hidden public files and directories in the complete snapshot', async () => {
  const root = await fixture()
  const client = join(root, 'client')
  const build = Buffer.from('static build\n')
  const links = Buffer.from('{"relation":[]}\n')
  const html = Buffer.from('index')
  await mkdir(join(client, '.well-known'))
  await writeFile(join(client, '.build-info'), build)
  await writeFile(join(client, '.well-known', 'assetlinks.json'), links)
  await writeFile(join(client, 'index.html'), html)
  assert.deepEqual(await hashAssets(client), [
    { path: '.build-info', sha256: createHash('sha256').update(build).digest('hex') },
    { path: '.well-known/assetlinks.json', sha256: createHash('sha256').update(links).digest('hex') },
    { path: 'index.html', sha256: createHash('sha256').update(html).digest('hex') },
  ])
})

test('rejects an app built from a different source', () => {
  assert.throws(() => requireMatchingSource({ ...matching, healthVersion: 'b'.repeat(40) }), /source mismatch/)
})

test('rejects checkout drift from the triggering event', () => {
  assert.throws(() => requireMatchingSource({ ...matching, githubSha: 'b'.repeat(40) }), /source mismatch/)
})

test('rejects links to outside files and directories instead of packaging them', async () => {
  const root = await fixture()
  const client = join(root, 'client')
  await writeFile(join(client, 'index.html'), 'index')
  await writeFile(join(root, 'private.txt'), 'must not be packaged')
  const link = join(client, 'outside')
  await symlink(join(root, 'private.txt'), link)
  await assert.rejects(hashAssets(client), /Unsupported UI preview asset/)
  await rm(link)
  await mkdir(join(root, 'private'))
  await writeFile(join(root, 'private', 'secret.txt'), 'must not be packaged either')
  await symlink(join(root, 'private'), link)
  await assert.rejects(hashAssets(client), /Unsupported UI preview asset/)
})

test('rejects an assets-only snapshot without the actual app entry point', async () => {
  const root = await fixture()
  await mkdir(join(root, 'client', 'assets'))
  await writeFile(join(root, 'client', 'assets', 'index.html'), 'not the app entry point')
  await assert.rejects(hashAssets(join(root, 'client')), /no root index.html/)
})
