import {
  originalToolNames,
  type PreparedRequest,
  type ProviderRequestInput,
} from '../../multi-core/src/kit/direct.ts';
import type { GatewayFetch } from '../../multi-core/src/kit/util.ts';
import { fromMessages, NODEHELIX_SIGNATURE_PREFIXES } from './messages.ts';
import { nodeHelixRequest } from './request.ts';

const NODEHELIX_URL = 'https://nodehelix.io/api/v1';
const MESSAGES_PATHS = ['/v1/messages', '/v1/messages/count_tokens'];
const ANTHROPIC_VERSION = '2023-06-01';

/** The prefixes of the reasoning signatures this provider writes into Claude's history. */
export const nodeHelixSignaturePrefixes: readonly string[] = NODEHELIX_SIGNATURE_PREFIXES;

const nodeHelixAuthHelp = ' Check NODEHELIX_API_KEY.';

const nodeHelixKeyInvalid =
  'Your NodeHelix API key is missing, invalid, or revoked. Create a key at ' +
  'https://nodehelix.io/dashboard/ai, set NODEHELIX_API_KEY, and start a new session.';

const nodeHelixWalletLow =
  'Your NodeHelix prepaid IDR wallet balance cannot cover this request, or the key reached ' +
  'its monthly budget. Top up or adjust limits at https://nodehelix.io/dashboard/ai.';

const nodeHelixAccountInactive =
  'This NodeHelix account is inactive. Check your account at https://nodehelix.io/dashboard/ai.';

/** Map recognized NodeHelix HTTP statuses to actionable guidance without echoing upstream bodies. */
function explainNodeHelixFailure(status: number, _body: string): string | undefined {
  if (status === 401) {
    return nodeHelixKeyInvalid;
  }
  if (status === 402) {
    return nodeHelixWalletLow;
  }
  if (status === 403) {
    return nodeHelixAccountInactive;
  }
  return undefined;
}

/** The NodeHelix request for one Claude request to a `multi/nodehelix/` model. */
export function prepareNodeHelixRequest(
  { method, pathname, body }: ProviderRequestInput,
  apiKey: string,
): PreparedRequest {
  if (method !== 'POST' || !MESSAGES_PATHS.includes(pathname)) {
    throw new Error('NodeHelix requires POST /v1/messages or /v1/messages/count_tokens');
  }
  const prepared = nodeHelixRequest(body);
  return {
    label: 'NodeHelix',
    authHelp: nodeHelixAuthHelp,
    endpoint: prepared.endpoint,
    route: 'nodehelix',
    inputTokens: () => prepared.inputTokens,
    requestEvent: (agent) => ({ route: 'nodehelix-request', agentId: agent, model: body.model }),
    failureEvent: (status, agent) => ({ route: 'nodehelix', agentId: agent, status }),
    explainFailure: explainNodeHelixFailure,
    send: (signal: AbortSignal, fetchImpl: GatewayFetch) =>
      fetchImpl(`${NODEHELIX_URL}/${prepared.endpoint}`, {
        method: 'POST',
        headers: {
          'x-api-key': apiKey,
          'anthropic-version': ANTHROPIC_VERSION,
          'content-type': 'application/json',
          accept: 'text/event-stream',
        },
        body: JSON.stringify(prepared.body),
        signal,
        redirect: 'error',
      }),
    translate: (stream, emit, rememberWorkerModel) =>
      fromMessages(stream, String(body.model), emit, {
        rememberWorkerModel,
        toolNames: originalToolNames(body),
        stopSequences: body.stop_sequences,
        inputTokens: prepared.inputTokens,
      }),
  };
}
