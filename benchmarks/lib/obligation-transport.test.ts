import assert from 'node:assert/strict'
import { createServer, type ServerResponse } from 'node:http'
import { test } from 'node:test'
import { runObligationEpisode } from './obligation-episode.ts'
import { ObligationClient, observedToolReply, schemaFromBootstrap } from './obligation-transport.ts'

async function withServer(handler: (body: Record<string, unknown>, response: ServerResponse) => void, run: (url: string) => Promise<void>) {
  const server = createServer(async (request, response) => {
    let text = ''
    for await (const chunk of request) text += String(chunk)
    handler(JSON.parse(text) as Record<string, unknown>, response)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  try { await run(`http://127.0.0.1:${address.port}`) } finally {
    server.closeAllConnections()
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
  }
}
const json = (response: ServerResponse, result: unknown) => {
  response.writeHead(200, { 'content-type': 'application/json' })
  response.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result }))
}

test('real reader bootstrap preserves actual instructions, descriptor metadata and returned order', async () => {
  const tools = ['grep', 'graph', 'read_note', 'read_file', 'find_symbols'].map((name) => ({ name, inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } }))
  await withServer((body, response) => {
    if (body.method === 'initialize') json(response, { instructions: 'actual\r\n😀', protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'test', version: '1' } })
    else json(response, { tools })
  }, async (url) => {
    const client = new ObligationClient(url, 'private-fixture-token', 'reader')
    const prefix = await client.bootstrap()
    assert.deepEqual(prefix.tools, tools)
    assert.equal(prefix.instructions, 'actual\r\n😀')
    assert.deepEqual(prefix.prompts, [])
    assert.deepEqual(client.rpcTrace.map((record) => record.method), ['initialize', 'tools/list'])
    assert.deepEqual(schemaFromBootstrap(client.rpcTrace), prefix)
    assert.equal(JSON.stringify(schemaFromBootstrap(client.rpcTrace).tools), JSON.stringify(tools))
    assert.throws(() => schemaFromBootstrap(client.rpcTrace.slice(0, 1)))
    assert.throws(() => schemaFromBootstrap([client.rpcTrace[1]!, client.rpcTrace[0]!]))
    const list = client.rpcTrace[1]!
    assert.throws(() => schemaFromBootstrap([client.rpcTrace[0]!, { ...list, response: { ...list.response, status: 500 } }]))
    assert.throws(() => schemaFromBootstrap([client.rpcTrace[0]!, { ...list, response: { ...list.response, body: { result: { tools: tools.slice(1) } } } }]))
    assert.ok(!JSON.stringify(client.rpcTrace).includes('private-fixture-token'))
  })
})

test('a 429 is one actual policy request and a charged error, never a hidden retry', async () => {
  let requests = 0
  await withServer((_body, response) => {
    requests++
    response.writeHead(429, { 'content-type': 'application/json' })
    response.end('{"error":"rate limited"}')
  }, async (url) => {
    const client = new ObligationClient(url, 'fixture', 'reader')
    const result = await client.callObserved({ name: 'graph', arguments: { vaultId: 'v', budget_tokens: 2000 } })
    assert.equal(requests, 1)
    assert.equal(client.rpcTrace.length, 1)
    assert.equal(result.rpc.response.retries429, 0)
    assert.equal(result.ok, false)
    assert.match(result.text, /^HTTP 429:/)
    assert.deepEqual(observedToolReply(result.rpc), result)
  })
})

test('only joined text blocks are visible and nontext content is an observed failure', async () => {
  let requests = 0
  await withServer((_body, response) => {
    requests++
    json(response, requests === 1
      ? { content: [{ type: 'text', text: '{"path":"docs/a"}' }, { type: 'text', text: 'body\r\n😀' }], structuredContent: { hidden: 'NOT_VISIBLE' } }
      : { content: [{ type: 'image', data: 'NOT_VISIBLE', mimeType: 'image/png' }], structuredContent: { hidden: 'NOT_VISIBLE' } })
  }, async (url) => {
    const client = new ObligationClient(url, 'fixture', 'reader')
    const request = { name: 'read_note', arguments: { vaultId: 'v', path: 'docs/a', budget_tokens: 2000 } }
    const visible = await client.callObserved(request)
    assert.equal(visible.text, '{"path":"docs/a"}\nbody\r\n😀')
    assert.equal(visible.ok, true)
    assert.deepEqual(observedToolReply(visible.rpc), visible)
    assert.ok(visible.rpc.response.text.includes('NOT_VISIBLE'))
    const unsupported = await client.callObserved(request)
    assert.equal(unsupported.ok, false)
    assert.equal(unsupported.unsupported, true)
    assert.equal(unsupported.text, '')
  })
})

test('invalid content shapes are observed failures rather than serializer exceptions', async () => {
  const contents = [null, {}, [null], [{ type: 'text', text: 7 }]]
  let requests = 0
  await withServer((_body, response) => json(response, { content: contents[requests++] }), async (url) => {
    const client = new ObligationClient(url, 'fixture', 'reader')
    for (let index = 0; index < contents.length; index++) {
      const reply = await client.callObserved({ name: 'read_note', arguments: {} })
      assert.equal(reply.ok, false)
      assert.equal(reply.unsupported, true)
      assert.equal(reply.text, '')
      assert.deepEqual(observedToolReply(reply.rpc), reply)
    }
    assert.equal(requests, contents.length)
    assert.equal(client.rpcTrace.length, contents.length)
  })
})

test('RPC and tool errors retain their visible serializer and recorded replay', async () => {
  let requests = 0
  await withServer((_body, response) => {
    requests++
    if (requests === 1) {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32601, message: 'missing' } }))
    } else json(response, { isError: true, content: [{ type: 'text', text: 'reader error' }] })
  }, async (url) => {
    const client = new ObligationClient(url, 'fixture', 'reader')
    const request = { name: 'graph', arguments: {} }
    const rpcError = await client.callObserved(request)
    assert.equal(rpcError.text, 'RPC ERROR {"code":-32601,"message":"missing"}')
    assert.equal(rpcError.ok, false)
    assert.deepEqual(observedToolReply(rpcError.rpc), rpcError)
    const toolError = await client.callObserved(request)
    assert.equal(toolError.text, 'reader error')
    assert.equal(toolError.ok, false)
    assert.equal(toolError.unsupported, false)
    assert.deepEqual(observedToolReply(toolError.rpc), toolError)
    assert.equal(requests, 2)
  })
})

test('malformed read_note marker remains visible, recorded and charged once before episode stops', async () => {
  const id = '11111111-1111-4111-8111-111111111111'
  const path = 'docs/target'
  const marker = JSON.stringify({ path, rev: 1, frontmatter: {}, indexed: true, body: { in: 'content[1]' }, truncated: false })
  const methods: string[] = []
  await withServer((body, response) => {
    const params = body.params as { name: string }
    methods.push(params.name)
    const text = params.name === 'graph'
      ? JSON.stringify({ center: { id, path }, nodes: [], backlinks: [], cappedGroups: [], truncated: false })
      : marker
    json(response, { content: [{ type: 'text', text }] })
  }, async (url) => {
    const client = new ObligationClient(url, 'fixture', 'reader')
    const result = await runObligationEpisode(
      { id: 'n', family: 'note', question: 'inbound notes', inputTarget: { query: path } },
      { repositoryId: 'r', repositoryName: 'repo', vaultId: 'v', indexedTree: null },
      { tools: [], instructions: 'actual', prompts: [] }, 'control',
      { id: 'n', facts: { definitions: [], references: [], citations: [], noteTargets: [{
        path, startLine: 1, endLine: 2, source: { vaultId: 'v', path, id, seq: '1', sha256: 'a'.repeat(64), format: 'okf-render-v1' },
      }] } }, [], client,
    )
    assert.deepEqual(methods, ['graph', 'read_note'])
    assert.equal(client.rpcTrace.length, 2)
    assert.equal(result.disposition, 'error')
    assert.equal(result.reason, 'unusable note body')
    assert.equal(result.trace.length, 2)
    const final = result.trace[1]!
    assert.equal(final.request.name, 'read_note')
    assert.equal(final.visible, marker)
    assert.equal(final.rpc, client.rpcTrace[1])
    assert.equal(final.cost.responseTokens, Math.ceil(marker.length / 4))
    assert.equal(result.costs.calls, 2)
    assert.equal(result.legacy.trace.length, 2)
    assert.equal(result.costs.R, result.trace.reduce((sum, entry) => sum + entry.cost.responseTokens, 0))
  })
})

test('an aborted response body becomes one retained transport error instead of escaping accounting', async () => {
  let requests = 0
  await withServer((_body, response) => {
    requests++
    response.writeHead(200, { 'content-type': 'application/json', 'content-length': '1000' })
    response.write('{"jsonrpc":"2.0","id":1,')
    setImmediate(() => response.destroy())
  }, async (url) => {
    const client = new ObligationClient(url, 'fixture', 'reader')
    const result = await client.callObserved({ name: 'read_file', arguments: { repositoryId: 'r', path: 'a', budget_tokens: 2000 } })
    assert.equal(requests, 1)
    assert.equal(result.ok, false)
    assert.equal(result.rpc.response.status, 0)
    assert.equal(client.rpcTrace.length, 1)
    assert.match(result.text, /^HTTP 0:/)
  })
})
