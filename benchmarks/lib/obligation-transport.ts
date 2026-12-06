import { McpClient } from '../../lab/lib/mcp.ts'
import type { JsonValue, SchemaPrefix, ToolRequest } from './obligation-types.ts'

export interface ObligationRpcRecord {
  method: string
  params: unknown
  response: Awaited<ReturnType<McpClient['rpc']>>
}

export function observedToolReply(rpc: ObligationRpcRecord) {
  const r = rpc.response
  if (r.status !== 200) return { text: `HTTP ${r.status}: ${r.text.slice(0, 2000)}`, ms: r.ms, ok: false, unsupported: false, rpc }
  if (!r.body || r.body.error || !r.body.result) {
    return { text: `RPC ERROR ${JSON.stringify(r.body?.error ?? r.text.slice(0, 2000))}`, ms: r.ms, ok: false, unsupported: false, rpc }
  }
  const content = r.body.result.content
  const unsupported = !Array.isArray(content) || content.length === 0 || content.some((block) =>
    !block || typeof block !== 'object' || Reflect.get(block, 'type') !== 'text' || typeof block.text !== 'string')
  const text = Array.isArray(content) ? content.map((block) =>
    block && typeof block === 'object' && typeof block.text === 'string' ? block.text : '').join('\n') : ''
  return { text, ms: r.ms, ok: !r.body.result.isError && !unsupported, unsupported, rpc }
}

export function schemaFromBootstrap(records: readonly ObligationRpcRecord[]): SchemaPrefix {
  const initialized = records[0]?.response
  const result = initialized?.body?.result
  const instructions: unknown = result && typeof result === 'object' ? Reflect.get(result, 'instructions') : undefined
  if (records.length !== 2 || records[0]?.method !== 'initialize' || initialized?.status !== 200 ||
    initialized.body?.error || initialized.body?.result?.isError || typeof instructions !== 'string') {
    throw new Error('Reader initialize did not return actual instructions')
  }
  const listed = records[1]?.response
  const tools = listed?.body?.result?.tools
  if (records[1]?.method !== 'tools/list' || listed?.status !== 200 || listed.body?.error ||
    listed.body?.result?.isError || !Array.isArray(tools) ||
    tools.some((tool) => !tool || typeof tool !== 'object' || typeof tool.name !== 'string')) {
    throw new Error('Reader tools/list did not return actual tools')
  }
  for (const name of ['find_symbols', 'read_file', 'read_note', 'graph', 'grep']) {
    if (!tools.some((tool) => tool && typeof tool === 'object' && tool.name === name)) throw new Error(`Reader catalog lacks ${name}`)
  }
  return { tools: tools as unknown as JsonValue[], instructions, prompts: [] }
}

/** Records the existing lab transport without changing its visible response/error serializer. */
export class ObligationClient extends McpClient {
  readonly rpcTrace: ObligationRpcRecord[] = []

  constructor(baseUrl: string, token: string, label: string) {
    super(baseUrl, token, label, '/mcp', false)
  }

  override async rpc(method: string, params: unknown = {}, timeoutMs = 180_000) {
    const response = await super.rpc(method, params, timeoutMs)
    // Collector requests are immutable after dispatch; no token/HTTP headers enter this trace.
    this.rpcTrace.push({ method, params, response })
    return response
  }

  async bootstrap(): Promise<SchemaPrefix> {
    const before = this.rpcTrace.length
    await this.rpc('initialize', {
      protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: '675-obligation-collector', version: '3' },
    })
    await this.rpc('tools/list')
    return schemaFromBootstrap(this.rpcTrace.slice(before))
  }

  async callObserved(request: ToolRequest) {
    const before = this.rpcTrace.length
    await this.rpc('tools/call', { name: request.name, arguments: request.arguments })
    return observedToolReply(this.rpcTrace[before]!)
  }
}
