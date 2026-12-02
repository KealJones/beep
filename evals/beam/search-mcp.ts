// A tiny stdio MCP server with one tool, Beep's search_history over one BEAM conversation, for the cc-search arm
// (session.ts). It runs core's own lookup (runLookup over turnLookups, as the evals' reader does), with the claude
// profile's settings, so Claude Code searches the history the same way Beep's reader does.
//
//   node --experimental-strip-types evals/beam/search-mcp.ts <split.jsonl> <conversation id>
//
// MCP over stdio is JSON-RPC 2.0, one message per line (modelcontextprotocol.io, transports).

import { createInterface } from "node:readline";
import { PROFILES, runLookup, SEARCH_TOOL, turnLookups } from "@beep/core";
import { embedderFor } from "../src/embedder.ts";
import { beamSessions, loadBeamFile } from "../src/beam.ts";

export function searchServer(file: string, conversationId: string) {
  const conversation = loadBeamFile(file).find((c) => c.conversation_id === conversationId);
  if (!conversation) throw new Error(`No conversation ${conversationId} in ${file}`);
  const profile = PROFILES.claude;
  const lookups = turnLookups({ history: beamSessions(conversation), message: "", profile, embed: embedderFor(profile) });
  const tool = SEARCH_TOOL;

  /** One JSON-RPC request in, its response out (undefined for a notification). */
  return (msg: { id?: number | string; method: string; params?: Record<string, unknown> }) => {
    const reply = (result: unknown) => ({ jsonrpc: "2.0", id: msg.id, result });
    if (msg.id === undefined) return undefined;
    switch (msg.method) {
      case "initialize":
        return reply({ protocolVersion: msg.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "beep", version: "0.0.0" } });
      case "ping":
        return reply({});
      case "tools/list":
        return reply({ tools: [{ name: tool.name, description: tool.description, inputSchema: tool.input_schema }] });
      case "tools/call": {
        const { name, arguments: input = {} } = (msg.params ?? {}) as { name?: string; arguments?: Record<string, unknown> };
        const text = name === tool.name ? runLookup(name, input, lookups) : undefined;
        return reply(text === undefined ? { content: [{ type: "text", text: `No tool ${name}.` }], isError: true } : { content: [{ type: "text", text }], isError: false });
      }
      default:
        return { jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } };
    }
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [file, id] = process.argv.slice(2);
  if (!file || !id) {
    console.error("Usage: search-mcp.ts <split.jsonl> <conversation id>");
    process.exit(1);
  }
  const handle = searchServer(file, id);
  for await (const line of createInterface({ input: process.stdin })) {
    if (!line.trim()) continue;
    const out = handle(JSON.parse(line));
    if (out) process.stdout.write(JSON.stringify(out) + "\n");
  }
}
