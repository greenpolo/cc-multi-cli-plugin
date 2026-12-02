// The MCP server a native CLI starts from its own config: a relay to the gateway of the
// run that started the CLI. It holds no tool and no state. Outside a Multi run (the CLI
// used on its own) the environment names no run, and it offers nothing.

import { readFileSync } from 'node:fs';
import http from 'node:http';
import readline from 'node:readline';
import { pathToFileURL } from 'node:url';
import { isRecord } from '../util/record.ts';
import { answerMcp } from './mcp.ts';
import { TOOLS_RUN, TOOLS_RUN_FILE, TOOLS_RUN_HEADER, TOOLS_URL } from './offer.ts';

/**
 * One message to the run's gateway. `node:http` rather than `fetch`: a call waits as long
 * as Claude Code takes to run the tool (a subagent can take many minutes), and `fetch`
 * gives up on a silent response after five.
 */
function forward(url: string, run: string, message: unknown): Promise<unknown> {
  const body = JSON.stringify(message);
  return new Promise((resolve, reject) => {
    const request = http.request(
      url,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
          [TOOLS_RUN_HEADER]: run,
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('error', reject);
        response.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if (response.statusCode === 204 || !text) {
            resolve(undefined);
          } else if (response.statusCode === 200) {
            resolve(JSON.parse(text));
          } else {
            reject(new Error(`The Claude Code tool bridge answered ${response.statusCode}`));
          }
        });
      },
    );
    request.on('error', reject);
    request.end(body);
  });
}

/** The run this relay serves now: named in its environment, or in a file read per message. */
function currentRun(): string | undefined {
  const file = process.env[TOOLS_RUN_FILE];
  if (file === undefined) {
    return process.env[TOOLS_RUN];
  }
  try {
    return readFileSync(file, 'utf8').trim() || undefined;
  } catch {
    return undefined;
  }
}

async function answer(message: unknown): Promise<unknown> {
  const url = process.env[TOOLS_URL];
  const run = currentRun();
  if (!url || !run) {
    return answerMcp({ tools: [], call: () => Promise.reject(new Error('No tools')) }, message);
  }
  try {
    return await forward(url, run, message);
  } catch (error) {
    if (!isRecord(message) || message.id === undefined) {
      return undefined;
    }
    return {
      jsonrpc: '2.0',
      id: message.id,
      error: { code: -32603, message: error instanceof Error ? error.message : String(error) },
    };
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const lines = readline.createInterface({ input: process.stdin });
  lines.on('line', (line) => {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    // Calls overlap: each is answered when its own tool finishes.
    void answer(message).then((reply) => {
      if (reply !== undefined) {
        process.stdout.write(`${JSON.stringify(reply)}\n`);
      }
    });
  });
  // The CLI is gone; nothing is left to answer.
  lines.on('close', () => process.exit(0));
}
