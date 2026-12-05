// The JSON-RPC side of a tiny MCP server that offers some of Beep's tools: the evals' cc-search arm (beam/search-mcp.ts,
// over stdio) and the terminal's Claude Code wrapper (apps/cli/src/claude-code.ts, over HTTP) both answer with it, so
// Claude Code sees Beep's tools the same way in both. MCP is JSON-RPC 2.0 (modelcontextprotocol.io).

export interface McpTool {
  name: string;
  description: string;
  input_schema: unknown;
}
export interface McpMessage {
  id?: number | string;
  method: string;
  params?: Record<string, unknown>;
}

/** One request in, its response out (undefined for a notification). `call` runs a listed tool; it never sees another name. */
export async function mcpReply(msg: McpMessage, tools: readonly McpTool[], call: (name: string, input: Record<string, unknown>) => Promise<{ text: string; isError?: boolean }> | { text: string; isError?: boolean }) {
  const reply = (result: unknown) => ({ jsonrpc: "2.0", id: msg.id, result });
  if (msg.id === undefined) return undefined;
  switch (msg.method) {
    case "initialize":
      return reply({ protocolVersion: msg.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "beep", version: "0.0.0" } });
    case "ping":
      return reply({});
    case "tools/list":
      return reply({ tools: tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.input_schema })) });
    case "tools/call": {
      const { name, arguments: input = {} } = (msg.params ?? {}) as { name?: string; arguments?: Record<string, unknown> };
      if (!tools.some((t) => t.name === name)) return reply({ content: [{ type: "text", text: `No tool ${name}.` }], isError: true });
      const r = await call(name!, input);
      return reply({ content: [{ type: "text", text: r.text }], isError: Boolean(r.isError) });
    }
    default:
      return { jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } };
  }
}
