import type { LabContext } from '../../lab/lib/context.ts'
import type { RestSession } from '../../lab/lib/rest.ts'
import { lit, poll } from '../../lab/lib/portability.ts'

export interface ObligationNoteSeed { key: string; path: string; frontmatter: { type: 'docs' }; body: string; canonicalUtf8: string; canonicalSha256: string; canonicalLines: number; seq: string; format: 'okf-render-v1' }
export interface OwnedObligationResources { session?: Pick<RestSession, 'request'>; connections: string[]; localDirectory?: string }
export async function cleanupObligationConnections(owned: OwnedObligationResources) {
  const attempts: Array<{ id: string; method: 'POST'; path: string; revoked: boolean; status: number | null; error: string | null }> = []
  for (const id of owned.connections) {
    const path = `/api/mcp-connections/${encodeURIComponent(id)}/revoke`
    if (!owned.session) {
      attempts.push({ id, method: 'POST', path, revoked: false, status: null, error: `No authenticated owner session to revoke ${id}` })
      continue
    }
    try {
      const response = await owned.session.request<{ status?: string }>('POST', path)
      const revoked = response.status === 200 && response.json?.status === 'revoked'
      attempts.push({ id, method: 'POST', path, revoked, status: response.status, error: revoked ? null : `POST ${path} -> HTTP ${response.status}: ${response.text.slice(0, 500)}` })
    } catch (error) {
      attempts.push({ id, method: 'POST', path, revoked: false, status: null, error: `POST ${path} failed: ${String(error)}` })
    }
  }
  return { attempts, connectionsRevoked: attempts.every((attempt) => attempt.revoked) }
}

export function noteFixtureReadinessSql(vaultId: string, expectedCount: number) {
  return `select count(*)=${expectedCount} and bool_and(
      exists(select 1 from blocks b where b.owner_type='note' and b.owner_id=n.id and b.owner_version=n.seq::text and b.embedding is not null)
      and (select count(*)=2 and bool_and(p.target_seq>=n.seq and p.applied_seq>=p.target_seq and p.last_error is null)
        from note_projections p where p.note_id=n.id and p.projection in ('file','dir_index'))
      and exists(select 1 from jobs j where j.kind='embed_note' and j.payload->>'noteId'=n.id::text and j.payload->>'seq'=n.seq::text and j.done_at is not null and j.last_error is null)
      and not exists(select 1 from jobs j join notes related on related.vault_id=n.vault_id
        and ((j.kind='embed_note' and j.payload->>'noteId'=related.id::text) or (j.kind='semantic_edges' and j.payload->>'nodeType'='note' and j.payload->>'nodeId'=related.id::text))
        where j.done_at is null or j.last_error is not null)) as ready from notes n where n.vault_id=${lit(vaultId)} and n.deleted_at is null`
}
async function settleNoteFixture(ctx: LabContext, vaultId: string, expectedCount: number) {
  const ready = await poll(async () => {
    const [row] = await ctx.docker.psqlRows<{ ready: boolean }>(noteFixtureReadinessSql(vaultId, expectedCount))
    return row?.ready ? true : undefined
  }, 300_000, 1_000)
  if (!ready) throw new Error('Controlled current note projections, blocks and vault-related jobs did not settle')
}

// The isolated lab imports on first creation: normal REST adds a timestamp and changes frozen bytes.
const NOTE_SEED_PROGRAM = `
import { readFileSync } from 'node:fs';
import { createNote } from './src/notes/store.ts';
import { flushProjections } from './src/notes/projector.ts';
import { flushEmbeddings } from './src/search/embedding-queue.ts';
import { flushRevisionCompaction } from './src/notes/revision-compaction.ts';
import { sql } from './src/db/client.ts';
const input = JSON.parse(readFileSync(0, 'utf8'));
const replies = [], errors = [];
let admitted = false;
try {
  const owned = await sql.unsafe('select id from vaults where id=$1 and owner_id=$2 and deleted_at is null', [input.vaultId, input.ownerId]);
  if (owned.length !== 1) throw new Error('Controlled seed vault ownership mismatch');
  admitted = true;
  for (const seed of input.notes) {
    const note = await createNote(input.vaultId, { path: seed.path, frontmatter: seed.frontmatter, body: seed.body }, { type: 'user', id: input.ownerId }, { asImported: true });
    replies.push({ key: seed.key, id: note.id, path: note.path, rev: note.seq });
  }
} catch (error) {
  errors.push(error);
} finally {
  if (admitted) {
    const drained = await Promise.allSettled([flushProjections(), flushEmbeddings(), flushRevisionCompaction()]);
    for (const result of drained) if (result.status === 'rejected') errors.push(result.reason);
  }
  try { await sql.end({ timeout: 5 }); } catch (error) { errors.push(error); }
}
if (errors.length) throw new AggregateError(errors, 'Controlled first-creation note import failed');
console.log(JSON.stringify(replies));
`

export async function seedObligationNotes(ctx: LabContext, vaultId: string, ownerId: string, seeds: readonly ObligationNoteSeed[]) {
  const result = await ctx.docker.appExec(['node', '--import', 'tsx', '--input-type=module', '-e', NOTE_SEED_PROGRAM], JSON.stringify({
    vaultId, ownerId, notes: seeds.map(({ key, path, frontmatter, body }) => ({ key, path, frontmatter, body })),
  }))
  if (result.code !== 0) throw new Error(`Controlled first-creation note import failed (${result.code}): ${result.stderr}`)
  const replies = JSON.parse(result.stdout) as Array<{ key: string; id: string; path: string; rev: number }>
  for (const seed of seeds) {
    const created = replies.find((row) => row.key === seed.key)
    if (created?.path !== seed.path || String(created.rev) !== seed.seq) throw new Error('Created controlled seed differs from the frozen revision')
  }
  await settleNoteFixture(ctx, vaultId, seeds.length)
  return replies
}
