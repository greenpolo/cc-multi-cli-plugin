import { isRecord } from '../util/record.ts';

/**
 * Retain native state; only the retired transport verdicts and terminal events go,
 * and a reply's held-back follow-up text joins its content (see `foldedFollowUp`).
 */
export function migrateHarnessSession(value: unknown): unknown {
  if (!isRecord(value)) {
    return value;
  }
  const folded = foldedFollowUp(withoutVerdicts(value.response));
  const replay = withEvents(migrateEventsField(value.replay), folded.events);
  return folded.response === value.response && replay === value.replay
    ? value
    : { ...value, response: folded.response, replay };
}

/** An archived reply carries its content events directly instead of under replay. */
export function migrateHarnessReply(value: unknown): unknown {
  if (!isRecord(value)) {
    return value;
  }
  const folded = foldedFollowUp(withoutVerdicts(value.response));
  const migrated = migrateEventsField(
    folded.response === value.response ? value : { ...value, response: folded.response },
  );
  return withEvents(migrated, folded.events);
}

/**
 * A reply written before replies were served step by step held the text after its
 * display rows as `multi_followup`. It is the reply's last text, so it joins the
 * content (and the replay events) in that place; an empty one adds nothing, as the
 * last step of a reply ending on its rows says only that the run finished.
 */
function foldedFollowUp(value: unknown): { response: unknown; events: unknown[] } {
  if (!isRecord(value) || !Object.hasOwn(value, 'multi_followup')) {
    return { response: value, events: [] };
  }
  const { multi_followup: text, ...response } = value;
  const content = Array.isArray(response.content) ? response.content : [];
  if (typeof text !== 'string' || !text) {
    return { response, events: [] };
  }
  const index = content.length;
  return {
    response: { ...response, content: [...content, { type: 'text', text }] },
    events: [
      ['content_block_start', { index, content_block: { type: 'text', text: '' } }],
      ['content_block_delta', { index, delta: { type: 'text_delta', text } }],
      ['content_block_stop', { index }],
    ],
  };
}

function withEvents(value: unknown, events: unknown[]): unknown {
  if (!events.length || !isRecord(value) || !Array.isArray(value.events)) {
    return value;
  }
  return { ...value, events: [...value.events, ...events] };
}

function withoutVerdicts(value: unknown): unknown {
  if (!isRecord(value) || !Object.hasOwn(value, 'safeguard_results')) {
    return value;
  }
  const { safeguard_results: _retired, ...response } = value;
  return response;
}

function migrateEventsField(value: unknown): unknown {
  if (!isRecord(value) || !Array.isArray(value.events)) {
    return value;
  }
  const events: unknown[] = [];
  let changed = false;
  for (const event of value.events) {
    const migrated = migrateEvent(event);
    changed ||= migrated !== event;
    if (migrated !== undefined) {
      events.push(migrated);
    }
  }
  return changed ? { ...value, events } : value;
}

function migrateEvent(value: unknown): unknown {
  if (!Array.isArray(value) || value.length !== 2 || !isRecord(value[1])) {
    return value;
  }
  const [name, body] = value;
  if (name === 'message_delta' || name === 'message_stop') {
    return undefined;
  }
  if (name !== 'message_start') {
    return value;
  }
  const message = withoutVerdicts(body.message);
  return message === body.message ? value : [name, { ...body, message }];
}
