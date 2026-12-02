// The MCP side of the tool bridge: one JSON-RPC message in, its answer out.

import { isRecord } from '../util/record.ts';
import type { ToolSession } from './offer.ts';

const DEFAULT_PROTOCOL = '2025-03-26';

type RpcReply =
  | { jsonrpc: '2.0'; id: unknown; result: unknown }
  | { jsonrpc: '2.0'; id: unknown; error: { code: number; message: string } };

const result = (id: unknown, value: unknown): RpcReply => ({ jsonrpc: '2.0', id, result: value });

/** A failed tool is a result the model reads, not a protocol error. */
const failed = (id: unknown, message: string): RpcReply =>
  result(id, { content: [{ type: 'text', text: message }], isError: true });

async function callTool(session: ToolSession, id: unknown, params: unknown): Promise<RpcReply> {
  const name = isRecord(params) ? params.name : undefined;
  if (typeof name !== 'string' || !session.tools.some((tool) => tool.name === name)) {
    return failed(id, `Claude Code offers no tool named ${String(name)} here.`);
  }
  try {
    const answer = await session.call(name, isRecord(params) ? params.arguments : undefined);
    return result(id, { content: [{ type: 'text', text: answer.text }], isError: answer.isError });
  } catch (error) {
    return failed(id, error instanceof Error ? error.message : String(error));
  }
}

/**
 * Answers one MCP message for a run's offer; a notification has no answer. Only what a
 * tool-only server needs is spoken: `initialize`, `ping`, `tools/list` and `tools/call`.
 */
export async function answerMcp(
  session: ToolSession,
  message: unknown,
): Promise<RpcReply | undefined> {
  if (!isRecord(message) || typeof message.method !== 'string' || message.id === undefined) {
    return undefined;
  }
  const { id, method, params } = message;
  switch (method) {
    case 'initialize':
      return result(id, {
        protocolVersion:
          isRecord(params) && typeof params.protocolVersion === 'string'
            ? params.protocolVersion
            : DEFAULT_PROTOCOL,
        capabilities: { tools: {} },
        serverInfo: { name: 'claude-code', version: '1' },
      });
    case 'ping':
      return result(id, {});
    case 'tools/list':
      return result(id, {
        tools: session.tools.map(({ name, description, inputSchema }) => ({
          name,
          description,
          inputSchema,
        })),
      });
    case 'tools/call':
      return callTool(session, id, params);
    default:
      return { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } };
  }
}
