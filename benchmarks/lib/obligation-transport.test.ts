import assert from 'node:assert/strict'
import { createServer, type ServerResponse } from 'node:http'
import { test } from 'node:test'
import { ObligationClient } from './obligation-transport.ts'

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
    assert.ok(visible.rpc.response.text.includes('NOT_VISIBLE'))
    const unsupported = await client.callObserved(request)
    assert.equal(unsupported.ok, false)
    assert.equal(unsupported.unsupported, true)
    assert.equal(unsupported.text, '')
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
