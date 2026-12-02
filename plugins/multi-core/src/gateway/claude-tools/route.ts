// The gateway's end of the tool bridge: where a run's relay posts its MCP messages.

import type http from 'node:http';
import { header, readRequest } from '../server/request.ts';
import { answerMcp } from './mcp.ts';
import { TOOLS_RUN_HEADER, type ToolSessions } from './offer.ts';

/**
 * Answers one relayed MCP message. The run token is the whole admission: it exists only
 * in the environment of the CLI this gateway started for that run, opens nothing but
 * that run's offer, and dies with the run. A browser cannot send it (no `Origin` passes).
 * A tool call is answered when Claude Code has run the tool, however long that takes.
 */
export async function serveToolRelay(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  sessions: ToolSessions,
) {
  const session = sessions.get(header(req.headers[TOOLS_RUN_HEADER]));
  if (req.method !== 'POST' || req.headers.origin || !session) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  const { parsed } = await readRequest(req);
  const reply = await answerMcp(session, parsed);
  if (res.destroyed) {
    return;
  }
  if (reply === undefined) {
    res.writeHead(204);
    res.end();
    return;
  }
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify(reply));
}
