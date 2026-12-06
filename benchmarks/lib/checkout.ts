import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import type { Suite } from './questions.ts'

/** The pinned tree without .git; acquisition owns cleanup until it returns the root. */
export async function checkoutPinnedTree(workDir: string, suite: Pick<Suite, 'suite' | 'repo'>, git: (args: string[]) => Promise<string>): Promise<string> {
  const dir = join(workDir, suite.suite)
  rmSync(dir, { recursive: true, force: true })
  try {
    mkdirSync(dir, { recursive: true })
    await git(['-C', dir, 'init', '-q'])
    await git(['-C', dir, 'fetch', '-q', '--depth', '1', suite.repo.url, suite.repo.commit])
    await git(['-C', dir, '-c', 'advice.detachedHead=false', 'checkout', '-q', 'FETCH_HEAD'])
    const head = await git(['-C', dir, 'rev-parse', 'HEAD'])
    if (head !== suite.repo.commit) throw new Error(`${suite.suite}: checked out ${head}, expected ${suite.repo.commit}`)
    rmSync(join(dir, '.git'), { recursive: true, force: true })
    return dir
  } catch (error) {
    try { rmSync(dir, { recursive: true, force: true }) } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], `Pinned checkout failed and its owned partial tree could not be removed: ${dir}`, { cause: error })
    }
    throw error
  }
}
