import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

export function requireMatchingSource({ checkoutSha, githubSha, healthVersion }) {
  if (checkoutSha !== githubSha || checkoutSha !== healthVersion) {
    throw new Error('UI preview source mismatch: checkout, event and running app must agree')
  }
}

export async function hashAssets(root) {
  const files = []
  async function visit(relative) {
    const entries = await readdir(join(root, relative), { withFileTypes: true })
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const entry of entries) {
      const path = join(relative, entry.name)
      if (entry.isDirectory()) {
        await visit(path)
      } else if (entry.isFile()) {
        const hash = createHash('sha256')
        for await (const chunk of createReadStream(join(root, path))) hash.update(chunk)
        files.push({ path, sha256: hash.digest('hex') })
      } else {
        throw new Error(`Unsupported UI preview asset: ${path}`)
      }
    }
  }
  await visit('')
  if (!files.some((file) => file.path === 'index.html')) throw new Error('UI preview has no root index.html')
  return files
}

function command(program, args) {
  return execFileSync(program, args, { encoding: 'utf8' }).trim()
}

async function main() {
  // ponytail: COMPOSE is the workflow's fixed command; no general shell/CLI parser.
  const [program, ...compose] = process.env.COMPOSE.trim().split(/\s+/)
  const app = command(program, [...compose, 'ps', '-q', 'app'])
  const imageId = command('docker', ['inspect', '--format', '{{.Image}}', app])
  const checkoutSha = command('git', ['rev-parse', 'HEAD'])
  const healthVersion = command('docker', [
    'exec', app, 'node', '-e',
    "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health',{signal:AbortSignal.timeout(5000)}).then(async r=>{if(!r.ok)throw new Error('health HTTP '+r.status);process.stdout.write(String((await r.json()).version))})",
  ])
  const provenance = {
    checkoutSha,
    checkoutTree: command('git', ['rev-parse', 'HEAD^{tree}']),
    checkoutParents: command('git', ['show', '-s', '--format=%P', 'HEAD']).split(' '),
    githubSha: process.env.GITHUB_SHA,
    healthVersion,
    imageId,
    pullRequest: {
      number: Number(process.env.PR_NUMBER),
      headSha: process.env.PR_HEAD_SHA,
      baseSha: process.env.PR_BASE_SHA,
    },
    producer: {
      runId: process.env.GITHUB_RUN_ID,
      attempt: process.env.GITHUB_RUN_ATTEMPT,
      url: `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}/attempts/${process.env.GITHUB_RUN_ATTEMPT}`,
    },
  }
  requireMatchingSource(provenance)

  const output = 'lab-ui-preview'
  await mkdir(output)
  try {
    const client = join(output, 'client')
    await mkdir(client)
    // Copy the original image, never a test-mutated container; create does not start it.
    const snapshot = command('docker', ['create', imageId])
    try {
      command('docker', ['cp', `${snapshot}:/app/client/dist/.`, client])
    } finally {
      command('docker', ['rm', '-v', snapshot])
    }
    const manifest = { schemaVersion: 1, ...provenance, files: await hashAssets(client) }
    await writeFile(join(output, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  } catch (error) {
    await rm(output, { recursive: true, force: true })
    throw error
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main()
