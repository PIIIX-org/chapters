import type { Check, LabTest } from '../lib/context.ts'
import { lit } from '../lib/portability.ts'
import { canonicalJson } from '../../benchmarks/lib/obligation-accounting.ts'
import { cleanupObligationConnections, noteFixtureReadinessSql, seedObligationNotes, type OwnedObligationResources } from '../../benchmarks/lib/obligation-note-fixture.ts'
import { readObligationManifest } from '../../benchmarks/lib/obligation-source.ts'

const test: LabTest = {
  name: 'obligation-fixture',
  tier: 'fast',
  description: 'Frozen notes retain canonical bytes at their first revision and public reads start only after current projections settle.',
  async run(ctx) {
    const { dumpVault } = await import('../lib/datapath.ts')
    const manifest = readObligationManifest('benchmarks/fixtures/675-nonholdout-v3.json')
    const session = ctx.rest('member')
    const vault = await ctx.createVault('member', ctx.uniq('obligation-fixture'))
    const owned: OwnedObligationResources = { session, connections: [] }
    const checks: Check[] = []
    try {
      let wrongOwnerRefused = false
      try { await seedObligationNotes(ctx, vault.id, ctx.env.users.admin.id, manifest.corpus.notes) }
      catch (error) { wrongOwnerRefused = /ownership mismatch/.test(String(error)) }
      const [empty] = await ctx.docker.psqlRows<{ count: number }>(`select count(*)::int as count from notes where vault_id=${lit(vault.id)}`)
      checks.push({ name: 'seed import is confined to the actual vault owner', expected: 'ownership refusal and zero notes', actual: JSON.stringify({ wrongOwnerRefused, count: empty?.count }), ok: wrongOwnerRefused && empty?.count === 0 })

      const created = await seedObligationNotes(ctx, vault.id, ctx.env.users.member.id, manifest.corpus.notes)
      const disk = await dumpVault(vault.id, manifest.corpus.notes.map((seed) => seed.path))
      const connection = await ctx.mintToken('member', ctx.uniq('obligation-seeds'), 'vault', { vaultId: vault.id, profile: 'reader', access: 'read' })
      owned.connections.push(connection.id)
      const client = ctx.mcp(connection.token)
      for (const seed of manifest.corpus.notes) {
        const read = await client.call('read_note', { vaultId: vault.id, path: seed.path, budget_tokens: 2000 })
        const note = read.json as { path?: string; rev?: number; frontmatter?: { type: 'docs' }; body?: string; indexed?: boolean } | undefined
        const stored = disk.notes.find((row) => row.path === seed.path)
        const actual = { id: created.find((row) => row.key === seed.key)?.id, rev: note?.rev, indexed: note?.indexed, canonicalSha256: stored?.rawSha }
        checks.push({ name: `${seed.key} first creation and indexed public body`, expected: `rev1/indexed/${seed.canonicalSha256}`, actual: JSON.stringify(actual), ok: read.ok && note?.path === seed.path && String(note.rev) === seed.seq && note.indexed === true && canonicalJson(note.frontmatter) === canonicalJson(seed.frontmatter) && note.body === seed.body && stored?.parseOk === true && stored.body === seed.body && actual.canonicalSha256 === seed.canonicalSha256 })
      }
      let duplicateRefused = false
      try { await seedObligationNotes(ctx, vault.id, ctx.env.users.member.id, manifest.corpus.notes) }
      catch (error) { duplicateRefused = /already exists/.test(String(error)) }
      const rows = await ctx.docker.psqlRows<{ path: string; seq: string; frontmatter: { type: 'docs' }; body: string }>(`select path,seq::text,frontmatter,body from notes where vault_id=${lit(vault.id)} and deleted_at is null`)
      const after = await dumpVault(vault.id, manifest.corpus.notes.map((seed) => seed.path))
      const unchanged = rows.length === manifest.corpus.notes.length && manifest.corpus.notes.every((seed) => {
        const row = rows.find((value) => value.path === seed.path)
        const stored = after.notes.find((value) => value.path === seed.path)
        return row?.seq === seed.seq && canonicalJson(row.frontmatter) === canonicalJson(seed.frontmatter) && row.body === seed.body && stored?.rawSha === seed.canonicalSha256
      })
      checks.push({ name: 'duplicate import never rewrites frozen first revisions', expected: 'duplicate refused; original bytes and rev1 unchanged', actual: JSON.stringify({ duplicateRefused, unchanged }), ok: duplicateRefused && unchanged })

      const noteId = '11111111-1111-4111-8111-111111111111'
      for (const mode of ['current', 'file-lag', 'dir-lag', 'file-error', 'dir-error', 'missing-file', 'missing-dir', 'pending-target']) {
        const projections: Array<[string, number, string | null]> = [
          ['file', mode === 'file-lag' ? 0 : 1, mode === 'file-error' ? 'write failed' : null],
          ['dir_index', mode === 'dir-lag' ? 0 : 1, mode === 'dir-error' ? 'write failed' : null],
        ]
        const values = projections.filter(([name]) => name !== (mode === 'missing-file' ? 'file' : mode === 'missing-dir' ? 'dir_index' : '')).map(([name, applied, error]) => `(${lit(name)},${applied},${error === null ? 'null' : lit(error)})`).join(',')
        const [ready] = await ctx.docker.psqlRows<{ ready: boolean }>(`with
          notes as (select ${lit(noteId)}::uuid as id,${lit(vault.id)}::uuid as vault_id,1::bigint as seq,null::timestamptz as deleted_at),
          blocks as (select 'note'::text as owner_type,${lit(noteId)}::uuid as owner_id,'1'::text as owner_version,'present'::text as embedding),
          jobs as (select 'embed_note'::text as kind,${lit(JSON.stringify({ noteId, seq: '1' }))}::jsonb as payload,now() as done_at,null::text as last_error),
          note_projections as (select ${lit(noteId)}::uuid as note_id,projection,${mode === 'pending-target' ? 2 : 1}::bigint as target_seq,applied_seq::bigint,last_error::text from (values ${values}) as p(projection,applied_seq,last_error))
          ${noteFixtureReadinessSql(vault.id, 1)}`)
        checks.push({ name: `setup projection admission ${mode}`, expected: String(mode === 'current'), actual: String(ready?.ready), ok: ready?.ready === (mode === 'current') })
      }
    } finally {
      const [revoked, removed] = await Promise.allSettled([
        cleanupObligationConnections(owned),
        session.request('DELETE', `/api/vaults/${vault.id}`),
      ])
      checks.push({ name: 'owned reader cleanup', expected: 'all revoked', actual: revoked.status === 'fulfilled' ? JSON.stringify(revoked.value) : String(revoked.reason), ok: revoked.status === 'fulfilled' && revoked.value.connectionsRevoked })
      checks.push({ name: 'owned fixture vault cleanup', expected: '2xx', actual: removed.status === 'fulfilled' ? String(removed.value.status) : String(removed.reason), ok: removed.status === 'fulfilled' && removed.value.status >= 200 && removed.value.status < 300 })
    }
    return { summary: 'First store creation preserves both frozen notes; public reads are indexed, duplicate writes are refused and projection lag/errors cannot pass pre-arm.', checks }
  },
}
export default test
