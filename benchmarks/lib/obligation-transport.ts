import { McpClient } from '../../lab/lib/mcp.ts'
import type { JsonValue, SchemaPrefix, ToolRequest } from './obligation-types.ts'

export interface ObligationRpcRecord {
  method: string
  params: unknown
  response: Awaited<ReturnType<McpClient['rpc']>>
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
    const initialized = await this.rpc('initialize', {
      protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: '675-obligation-collector', version: '3' },
    })
    const instructions: unknown = initialized.body?.result && Reflect.get(initialized.body.result, 'instructions')
    if (initialized.status !== 200 || initialized.body?.error || typeof instructions !== 'string') {
      throw new Error('Reader initialize did not return actual instructions')
    }
    const tools = await this.listTools()
    for (const name of ['find_symbols', 'read_file', 'read_note', 'graph', 'grep']) {
      if (!tools.some((tool) => tool.name === name)) throw new Error(`Reader catalog lacks ${name}`)
    }
    // listTools returns the unprojected objects parsed from the actual JSON-RPC response, in returned order.
    return { tools: tools as unknown as JsonValue[], instructions, prompts: [] }
  }

  async callObserved(request: ToolRequest) {
    const before = this.rpcTrace.length
    const result = await this.call(request.name, request.arguments)
    const rpc = this.rpcTrace[before]!
    const content = rpc.response.body?.result?.content
    const unsupported = rpc.response.status === 200 && !rpc.response.body?.error && (
      !Array.isArray(content) || content.length === 0 || content.some((block) =>
        !block || typeof block !== 'object' || Reflect.get(block, 'type') !== 'text' || typeof block.text !== 'string')
    )
    return { text: result.text, ms: result.ms, ok: result.ok && !unsupported, unsupported, rpc }
  }
}
