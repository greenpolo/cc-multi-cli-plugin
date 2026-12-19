import type {
  ContentBlock,
  Emit,
  MessagesRequest,
  MessagesResponse,
  ResponseContentBlock,
  StopReason,
} from '../../multi-core/src/kit/adapter.ts';
import {
  callId,
  isAnthropicAdvisorTool,
  isDirectToolAvailable,
  prefixSafeLength,
  type RememberWorkerModel,
  readSse,
  stripWorkerModel,
  toolName,
} from '../../multi-core/src/kit/direct.ts';
import { isRecord } from '../../multi-core/src/kit/util.ts';
import type { NodeHelixModel } from './models.ts';

const SIGNATURE_PREFIX = 'multi-nodehelix:';

/** Every opaque reasoning signature NodeHelix emits, for stripping from Claude-bound history. */
export const NODEHELIX_SIGNATURE_PREFIXES: readonly string[] = [SIGNATURE_PREFIX];

const IMAGE_MEDIA_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const VALID_STOP_REASONS = new Set<StopReason>([
  'end_turn',
  'tool_use',
  'max_tokens',
  'stop_sequence',
]);

type CacheControl = Record<string, unknown>;

export interface UpstreamTextBlock {
  type: 'text';
  text: string;
  cache_control?: CacheControl;
}

export interface UpstreamImageBlock {
  type: 'image';
  source: { type: 'base64'; media_type: string; data: string } | { type: 'url'; url: string };
  cache_control?: CacheControl;
}

interface UpstreamThinkingBlock {
  type: 'thinking';
  thinking: string;
  signature?: string;
}

interface UpstreamToolUseBlock {
  type: 'tool_use';
  id: string;
  name: string;
  input: Record<string, unknown>;
}

interface UpstreamToolResultBlock {
  type: 'tool_result';
  tool_use_id: string;
  content?: string | Array<UpstreamTextBlock | UpstreamImageBlock>;
  is_error?: boolean;
  cache_control?: CacheControl;
}

export type UpstreamContentBlock =
  | UpstreamTextBlock
  | UpstreamImageBlock
  | UpstreamThinkingBlock
  | UpstreamToolUseBlock
  | UpstreamToolResultBlock;

interface UpstreamMessage {
  role: 'user' | 'assistant';
  content: string | UpstreamContentBlock[];
}

interface UpstreamTool {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
  cache_control?: CacheControl;
}

type UpstreamToolChoice =
  | { type: 'auto' | 'any' | 'none'; disable_parallel_tool_use?: boolean }
  | { type: 'tool'; name: string; disable_parallel_tool_use?: boolean };

export interface NodeHelixMessagesRequest {
  model: string;
  max_tokens: number;
  system?: string | UpstreamTextBlock[];
  messages: UpstreamMessage[];
  tools?: UpstreamTool[];
  tool_choice?: UpstreamToolChoice;
  stop_sequences?: string[];
  thinking?: { type: 'enabled' | 'adaptive' | 'disabled'; budget_tokens?: number };
  stream: true;
}

function canonicalModel(model: string): string {
  return model.replace(/^multi\/nodehelix\//, '').replace(/\[1m\]$/i, '');
}

function wrapSignature(model: string, upstreamSignature: string): string {
  const payload = Buffer.from(JSON.stringify({ signature: upstreamSignature })).toString(
    'base64url',
  );
  return `${SIGNATURE_PREFIX}${canonicalModel(model)}:${payload}`;
}

function decodeOwnThinking(
  modelId: string,
  block: ContentBlock,
): UpstreamThinkingBlock | undefined {
  if (block.type !== 'thinking' || typeof block.signature !== 'string') {
    return undefined;
  }
  const prefix = `${SIGNATURE_PREFIX}${modelId}:`;
  if (!block.signature.startsWith(prefix)) {
    return undefined;
  }
  if (typeof block.thinking !== 'string') {
    throw new Error('Invalid NodeHelix thinking content');
  }
  let decoded: unknown;
  try {
    decoded = JSON.parse(
      Buffer.from(block.signature.slice(prefix.length), 'base64url').toString('utf8'),
    );
  } catch {
    throw new Error('Invalid NodeHelix thinking signature');
  }
  if (!isRecord(decoded) || typeof decoded.signature !== 'string') {
    throw new Error('Invalid NodeHelix thinking signature');
  }
  return {
    type: 'thinking',
    thinking: block.thinking,
    ...(decoded.signature ? { signature: decoded.signature } : {}),
  };
}

function cacheControlOf(value: unknown): CacheControl | undefined {
  return isRecord(value) ? value : undefined;
}

function requireString(value: unknown, name: string): string {
  if (typeof value !== 'string') {
    throw new Error(`Invalid ${name}`);
  }
  return value;
}

function asBlocks(value: unknown): ContentBlock[] {
  if (typeof value === 'string') {
    return [{ type: 'text', text: value }];
  }
  if (!Array.isArray(value)) {
    throw new Error('Expected text or content blocks');
  }
  for (const block of value) {
    if (!isRecord(block) || typeof block.type !== 'string') {
      throw new Error('Invalid content block');
    }
  }
  return value as ContentBlock[];
}

function systemBlocks(value: unknown): UpstreamTextBlock[] {
  if (value === undefined) {
    return [];
  }
  return asBlocks(value).map((block) => {
    if (block.type !== 'text' || typeof block.text !== 'string') {
      throw new Error(`Unsupported system content block: ${block.type}`);
    }
    const cache = cacheControlOf(block.cache_control);
    return { type: 'text', text: block.text, ...(cache ? { cache_control: cache } : {}) };
  });
}

function imageBlock(block: ContentBlock, model: NodeHelixModel): UpstreamImageBlock {
  if (!model.images) {
    throw new Error(`${model.id} does not support images in this integration`);
  }
  const source = block.source;
  const cache = cacheControlOf(block.cache_control);
  if (source?.type === 'url' && typeof source.url === 'string') {
    validateImageUrl(source.url);
    return {
      type: 'image',
      source: { type: 'url', url: source.url },
      ...(cache ? { cache_control: cache } : {}),
    };
  }
  if (
    source?.type === 'base64' &&
    typeof source.media_type === 'string' &&
    IMAGE_MEDIA_TYPES.has(source.media_type) &&
    typeof source.data === 'string' &&
    source.data.length > 0 &&
    Buffer.from(source.data, 'base64').toString('base64') === source.data
  ) {
    return {
      type: 'image',
      source: { type: 'base64', media_type: source.media_type, data: source.data },
      ...(cache ? { cache_control: cache } : {}),
    };
  }
  throw new Error('Unsupported image source');
}

function validateImageUrl(value: string): void {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error('Invalid image URL');
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw new Error('Invalid image URL');
  }
}

function documentBlock(block: ContentBlock, model: NodeHelixModel): UpstreamTextBlock {
  const source = block.source;
  if (
    source?.type === 'text' &&
    source.media_type === 'text/plain' &&
    typeof source.data === 'string'
  ) {
    const title =
      typeof block.title === 'string' && block.title ? `Document: ${block.title}\n` : '';
    const cache = cacheControlOf(block.cache_control);
    return {
      type: 'text',
      text: title + source.data,
      ...(cache ? { cache_control: cache } : {}),
    };
  }
  if (source?.media_type === 'application/pdf') {
    throw new Error(`${model.id} does not support PDF attachments in this integration`);
  }
  throw new Error('Unsupported document attachment');
}

function toolResultBlock(block: ContentBlock, model: NodeHelixModel): UpstreamToolResultBlock {
  if (!block.tool_use_id) {
    throw new Error('Invalid tool result');
  }
  const cache = cacheControlOf(block.cache_control);
  const content = toolResultContent(block.content, model);
  return {
    type: 'tool_result',
    tool_use_id: callId(block.tool_use_id),
    ...(content !== undefined ? { content } : {}),
    ...(block.is_error ? { is_error: true } : {}),
    ...(cache ? { cache_control: cache } : {}),
  };
}

function toolResultContent(
  value: unknown,
  model: NodeHelixModel,
): string | Array<UpstreamTextBlock | UpstreamImageBlock> | undefined {
  if (value === undefined || typeof value === 'string') {
    return value;
  }
  return asBlocks(value).map((item) => toolResultPart(item, model));
}

function toolResultPart(
  item: ContentBlock,
  model: NodeHelixModel,
): UpstreamTextBlock | UpstreamImageBlock {
  if (item.type === 'text') {
    return { type: 'text', text: requireString(item.text, 'tool result text') };
  }
  if (item.type === 'image') {
    return imageBlock(item, model);
  }
  if (item.type === 'document') {
    return documentBlock(item, model);
  }
  if (item.type === 'tool_reference' && typeof item.tool_name === 'string' && item.tool_name) {
    return { type: 'text', text: `Available tool: ${toolName(item.tool_name)}` };
  }
  throw new Error(`Unsupported tool result content: ${item.type}`);
}

function userBlock(block: ContentBlock, model: NodeHelixModel): UpstreamContentBlock {
  if (block.type === 'text') {
    const cache = cacheControlOf(block.cache_control);
    return {
      type: 'text',
      text: requireString(block.text, 'text content'),
      ...(cache ? { cache_control: cache } : {}),
    };
  }
  if (block.type === 'image') {
    return imageBlock(block, model);
  }
  if (block.type === 'document') {
    return documentBlock(block, model);
  }
  if (block.type === 'tool_result') {
    return toolResultBlock(block, model);
  }
  throw new Error(`Unsupported user content: ${block.type}`);
}

function assistantBlock(block: ContentBlock, modelId: string): UpstreamContentBlock | undefined {
  if (block.type === 'text') {
    const cache = cacheControlOf(block.cache_control);
    return {
      type: 'text',
      text: requireString(block.text, 'assistant text'),
      ...(cache ? { cache_control: cache } : {}),
    };
  }
  if (block.type === 'tool_use') {
    if (!block.id || !block.name || !isRecord(block.input)) {
      throw new Error('Invalid tool_use');
    }
    return {
      type: 'tool_use',
      id: callId(block.id),
      name: toolName(block.name),
      input: block.input,
    };
  }
  if (block.type === 'thinking') {
    return decodeOwnThinking(modelId, block);
  }
  if (block.type === 'redacted_thinking') {
    return undefined;
  }
  return { type: 'text', text: `[${block.type}] ${JSON.stringify(block)}` };
}

function normalizeMessages(
  rawMessages: readonly unknown[],
  initialSystem: UpstreamTextBlock[],
  model: NodeHelixModel,
): { system: UpstreamTextBlock[]; messages: UpstreamMessage[] } {
  const system = [...initialSystem];
  const messages: UpstreamMessage[] = [];
  for (const message of rawMessages) {
    if (!isRecord(message)) {
      throw new Error('Invalid message');
    }
    if (message.role === 'system') {
      system.push(...systemBlocks(message.content));
      continue;
    }
    if (message.role === 'user') {
      messages.push(userMessage(message.content, model));
      continue;
    }
    if (message.role === 'assistant') {
      const assistant = assistantMessage(message.content, model.id);
      if (assistant) {
        messages.push(assistant);
      }
      continue;
    }
    throw new Error(`Unsupported message role: ${String(message.role)}`);
  }
  return { system, messages };
}

function userMessage(content: unknown, model: NodeHelixModel): UpstreamMessage {
  if (typeof content === 'string') {
    return { role: 'user', content };
  }
  return { role: 'user', content: asBlocks(content).map((block) => userBlock(block, model)) };
}

function assistantMessage(content: unknown, modelId: string): UpstreamMessage | undefined {
  if (typeof content === 'string') {
    return { role: 'assistant', content };
  }
  const cleaned = asBlocks(content)
    .map((block) => assistantBlock(block, modelId))
    .filter((block): block is UpstreamContentBlock => block !== undefined);
  return cleaned.length > 0 ? { role: 'assistant', content: cleaned } : undefined;
}

function isDeferredTool(tool: unknown): boolean {
  return isRecord(tool) && tool.defer_loading === true;
}

function mapTools(body: MessagesRequest): UpstreamTool[] {
  return (body.tools ?? [])
    .filter((tool) => !isAnthropicAdvisorTool(tool))
    .filter(
      (tool) =>
        !isDeferredTool(tool) ||
        (isRecord(tool) && typeof tool.name === 'string' && isDirectToolAvailable(body, tool.name)),
    )
    .map(mapTool);
}

function mapTool(tool: unknown): UpstreamTool {
  if (!isRecord(tool) || (tool.type !== undefined && tool.type !== 'custom')) {
    throw new Error('Invalid tool');
  }
  if (typeof tool.name !== 'string' || !tool.name.trim() || !isRecord(tool.input_schema)) {
    throw new Error('Invalid function tool');
  }
  if (tool.description !== undefined && typeof tool.description !== 'string') {
    throw new Error('Invalid tool description');
  }
  const cache = cacheControlOf(tool.cache_control);
  return {
    name: toolName(tool.name),
    description: tool.description ?? '',
    input_schema: tool.input_schema,
    ...(cache ? { cache_control: cache } : {}),
  };
}

function mapToolChoice(
  body: MessagesRequest,
  tools: readonly UpstreamTool[],
): UpstreamToolChoice | undefined {
  const choice = body.tool_choice;
  if (!choice) {
    return undefined;
  }
  const parallel =
    typeof choice.disable_parallel_tool_use === 'boolean'
      ? { disable_parallel_tool_use: choice.disable_parallel_tool_use }
      : {};
  if (choice.type === 'tool') {
    if (
      typeof choice.name !== 'string' ||
      !tools.some((tool) => tool.name === toolName(choice.name as string))
    ) {
      throw new Error('Named tool choice must reference a declared tool');
    }
    return { type: 'tool', name: toolName(choice.name), ...parallel };
  }
  if (choice.type === 'auto' || choice.type === 'any' || choice.type === 'none') {
    if (tools.length === 0 && choice.type !== 'none') {
      return undefined;
    }
    return { type: choice.type, ...parallel };
  }
  throw new Error('Unsupported tool choice');
}

function mapThinking(
  thinking: MessagesRequest['thinking'],
  model: NodeHelixModel,
  maxTokens: number,
): NodeHelixMessagesRequest['thinking'] {
  if (!model.reasoning || !thinking) {
    return undefined;
  }
  if (thinking.type === 'disabled' || thinking.type === 'adaptive') {
    return { type: thinking.type };
  }
  if (thinking.type === 'enabled') {
    const budget = thinking.budget_tokens;
    if (
      budget !== undefined &&
      Number.isSafeInteger(budget) &&
      budget >= 1024 &&
      maxTokens > 1024
    ) {
      return { type: 'enabled', budget_tokens: Math.min(budget, maxTokens - 1) };
    }
    return { type: 'enabled' };
  }
  return undefined;
}

function validateStops(stops: unknown): void {
  if (
    stops !== undefined &&
    (!Array.isArray(stops) || stops.some((stop) => typeof stop !== 'string' || !stop))
  ) {
    throw new Error('Invalid stop sequences');
  }
}

function validateFormat(body: MessagesRequest): void {
  const format = body.output_config?.format ?? body.output_format;
  if (format !== undefined) {
    throw new Error('NodeHelix does not support structured output_format on Messages requests');
  }
}

export function toMessages(body: MessagesRequest, model: NodeHelixModel): NodeHelixMessagesRequest {
  if (!Array.isArray(body.messages)) {
    throw new Error('messages must be an array');
  }
  if (body.tools !== undefined && !Array.isArray(body.tools)) {
    throw new Error('tools must be an array');
  }
  validateStops(body.stop_sequences);
  validateFormat(body);
  const maxTokens = Math.min(body.max_tokens ?? 32_000, model.maxOutputTokens);
  const { system, messages } = normalizeMessages(body.messages, systemBlocks(body.system), model);
  if (messages.length === 0) {
    throw new Error('messages must contain at least one user or assistant message');
  }
  const tools = mapTools(body);
  const toolChoice = mapToolChoice(body, tools);
  const thinking = mapThinking(body.thinking, model, maxTokens);
  return {
    model: model.id,
    max_tokens: maxTokens,
    ...(system.length > 0 ? { system } : {}),
    messages,
    ...(tools.length > 0 ? { tools } : {}),
    ...(toolChoice ? { tool_choice: toolChoice } : {}),
    ...(body.stop_sequences?.length ? { stop_sequences: body.stop_sequences } : {}),
    ...(thinking ? { thinking } : {}),
    stream: true,
  };
}

export interface MessagesResponseOptions {
  rememberWorkerModel?: RememberWorkerModel;
  toolNames?: ReadonlyMap<string, string>;
  stopSequences?: readonly string[];
  inputTokens?: number;
}

type OpenSlot =
  | { kind: 'text'; outIndex: number; text: string; emitted: number }
  | { kind: 'thinking'; outIndex: number; rawSignature: string }
  | {
      kind: 'tool_use';
      id: string;
      name: string;
      partialJson: string;
      initialInput?: Record<string, unknown>;
    }
  | { kind: 'ignored' };

function nonNegativeInt(value: unknown, label: string): number | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Malformed NodeHelix ${label}`);
  }
  return value;
}

function parseStopReason(value: unknown): StopReason | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value === 'string' && VALID_STOP_REASONS.has(value as StopReason)) {
    return value as StopReason;
  }
  throw new Error(`Unsupported NodeHelix stop reason: ${String(value)}`);
}

class MessagesAccumulator {
  readonly content: ResponseContentBlock[] = [];
  private readonly slots = new Map<number, OpenSlot>();
  private readonly model: string;
  private readonly emit: Emit;
  private readonly options: MessagesResponseOptions;
  private id?: string;
  private started = false;
  private ended = false;
  private stopReason?: StopReason;
  private stopSequence: string | null = null;
  private stoppedSequence: string | null = null;
  private inputTokens?: number;
  private outputTokens?: number;
  private cacheReadTokens?: number;
  private cacheCreationTokens?: number;

  constructor(model: string, emit: Emit, options: MessagesResponseOptions) {
    this.model = model;
    this.emit = emit;
    this.options = options;
  }

  accept(value: unknown): void {
    if (!isRecord(value) || typeof value.type !== 'string') {
      throw new Error('Malformed NodeHelix stream event');
    }
    switch (value.type) {
      case 'message_start':
        this.onMessageStart(value);
        return;
      case 'content_block_start':
        this.onBlockStart(value);
        return;
      case 'content_block_delta':
        this.onBlockDelta(value);
        return;
      case 'content_block_stop':
        this.onBlockStop(value);
        return;
      case 'message_delta':
        this.onMessageDelta(value);
        return;
      case 'message_stop':
        this.ended = true;
        return;
      case 'error':
        this.onError(value);
        return;
      default:
        return;
    }
  }

  private onError(event: Record<string, unknown>): void {
    const message =
      isRecord(event.error) && typeof event.error.message === 'string'
        ? event.error.message
        : 'NodeHelix stream failed';
    throw new Error(message);
  }

  private onMessageStart(event: Record<string, unknown>): void {
    if (this.started) {
      throw new Error('NodeHelix sent duplicate message_start');
    }
    if (!isRecord(event.message) || typeof event.message.id !== 'string' || !event.message.id) {
      throw new Error('NodeHelix message_start omitted response ID');
    }
    this.started = true;
    this.id = event.message.id;
    this.mergeUsage(event.message.usage, true);
    this.emit('message_start', {
      message: {
        id: this.id,
        type: 'message',
        role: 'assistant',
        model: this.model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: {
          input_tokens:
            this.inputTokens && this.inputTokens > 0
              ? this.inputTokens
              : (this.options.inputTokens ?? 0),
          output_tokens: 0,
          ...(this.cacheReadTokens !== undefined
            ? { cache_read_input_tokens: this.cacheReadTokens }
            : {}),
          ...(this.cacheCreationTokens !== undefined
            ? { cache_creation_input_tokens: this.cacheCreationTokens }
            : {}),
        },
      },
    });
  }

  private mergeUsage(raw: unknown, initial: boolean): void {
    if (raw === undefined || raw === null) {
      return;
    }
    if (!isRecord(raw)) {
      throw new Error('Malformed NodeHelix usage');
    }
    const input = nonNegativeInt(raw.input_tokens, 'input_tokens');
    const output = nonNegativeInt(raw.output_tokens, 'output_tokens');
    const cacheRead = nonNegativeInt(raw.cache_read_input_tokens, 'cache_read_input_tokens');
    const cacheCreate = nonNegativeInt(
      raw.cache_creation_input_tokens,
      'cache_creation_input_tokens',
    );
    if (input !== undefined && (initial || input > 0 || this.inputTokens === undefined)) {
      this.inputTokens = input;
    }
    if (output !== undefined) {
      this.outputTokens = output;
    }
    if (
      cacheRead !== undefined &&
      (initial || cacheRead > 0 || this.cacheReadTokens === undefined)
    ) {
      this.cacheReadTokens = cacheRead;
    }
    if (
      cacheCreate !== undefined &&
      (initial || cacheCreate > 0 || this.cacheCreationTokens === undefined)
    ) {
      this.cacheCreationTokens = cacheCreate;
    }
  }

  private hasOpenLiveSlot(): boolean {
    for (const slot of this.slots.values()) {
      if (slot.kind === 'text' || slot.kind === 'thinking') {
        return true;
      }
    }
    return false;
  }

  private onBlockStart(event: Record<string, unknown>): void {
    if (!this.started || this.ended) {
      throw new Error('NodeHelix sent content_block_start outside message bounds');
    }
    const index = nonNegativeInt(event.index, 'block index');
    if (index === undefined || this.slots.has(index) || !isRecord(event.content_block)) {
      throw new Error('Malformed NodeHelix content_block_start');
    }
    if (this.stoppedSequence) {
      this.slots.set(index, { kind: 'ignored' });
      return;
    }
    const block = event.content_block;
    if (block.type === 'text') {
      this.startText(index, block);
      return;
    }
    if (block.type === 'thinking') {
      this.startThinking(index, block);
      return;
    }
    if (block.type === 'tool_use') {
      this.startToolUse(index, block);
      return;
    }
    throw new Error(`Unsupported NodeHelix content block: ${String(block.type)}`);
  }

  private startText(index: number, block: Record<string, unknown>): void {
    if (this.hasOpenLiveSlot()) {
      throw new Error('NodeHelix opened overlapping content blocks');
    }
    const outIndex = this.content.length;
    const slot: Extract<OpenSlot, { kind: 'text' }> = {
      kind: 'text',
      outIndex,
      text: '',
      emitted: 0,
    };
    this.slots.set(index, slot);
    this.content.push({ type: 'text', text: '' });
    this.emit('content_block_start', {
      index: outIndex,
      content_block: { type: 'text', text: '' },
    });
    if (typeof block.text === 'string' && block.text.length > 0) {
      this.appendText(slot, block.text);
    }
  }

  private startThinking(index: number, block: Record<string, unknown>): void {
    if (this.hasOpenLiveSlot()) {
      throw new Error('NodeHelix opened overlapping content blocks');
    }
    const outIndex = this.content.length;
    const initialSignature = typeof block.signature === 'string' ? block.signature : '';
    const slot: Extract<OpenSlot, { kind: 'thinking' }> = {
      kind: 'thinking',
      outIndex,
      rawSignature: initialSignature,
    };
    this.slots.set(index, slot);
    this.content.push({ type: 'thinking', thinking: '', signature: '' });
    this.emit('content_block_start', {
      index: outIndex,
      content_block: { type: 'thinking', thinking: '', signature: '' },
    });
    if (typeof block.thinking === 'string' && block.thinking.length > 0) {
      this.appendThinking(slot, block.thinking);
    }
  }

  private startToolUse(index: number, block: Record<string, unknown>): void {
    if (
      typeof block.id !== 'string' ||
      !block.id ||
      typeof block.name !== 'string' ||
      !block.name
    ) {
      throw new Error('Malformed NodeHelix tool_use block');
    }
    this.slots.set(index, {
      kind: 'tool_use',
      id: block.id,
      name: block.name,
      partialJson: '',
      ...(isRecord(block.input) ? { initialInput: block.input } : {}),
    });
  }

  private onBlockDelta(event: Record<string, unknown>): void {
    const index = nonNegativeInt(event.index, 'block index');
    const slot = index === undefined ? undefined : this.slots.get(index);
    if (!slot || !isRecord(event.delta) || typeof event.delta.type !== 'string') {
      throw new Error('Malformed NodeHelix content_block_delta');
    }
    if (slot.kind === 'ignored' || this.stoppedSequence) {
      return;
    }
    this.applyDelta(slot, event.delta);
  }

  private applyDelta(slot: Exclude<OpenSlot, { kind: 'ignored' }>, delta: Record<string, unknown>) {
    if (delta.type === 'text_delta' && slot.kind === 'text') {
      this.appendText(slot, requireString(delta.text, 'text_delta'));
      return;
    }
    if (delta.type === 'thinking_delta' && slot.kind === 'thinking') {
      this.appendThinking(slot, requireString(delta.thinking, 'thinking_delta'));
      return;
    }
    if (delta.type === 'signature_delta' && slot.kind === 'thinking') {
      slot.rawSignature += requireString(delta.signature, 'signature_delta');
      return;
    }
    if (delta.type === 'input_json_delta' && slot.kind === 'tool_use') {
      slot.partialJson += requireString(delta.partial_json, 'input_json_delta');
      return;
    }
    throw new Error(`Unsupported NodeHelix delta: ${String(delta.type)}`);
  }

  private appendThinking(slot: Extract<OpenSlot, { kind: 'thinking' }>, chunk: string): void {
    const block = this.content[slot.outIndex];
    if (block?.type !== 'thinking') {
      throw new Error('Invalid thinking state');
    }
    block.thinking += chunk;
    if (chunk) {
      this.emit('content_block_delta', {
        index: slot.outIndex,
        delta: { type: 'thinking_delta', thinking: chunk },
      });
    }
  }

  private appendText(slot: Extract<OpenSlot, { kind: 'text' }>, chunk: string): void {
    const block = this.content[slot.outIndex];
    if (block?.type !== 'text') {
      throw new Error('Invalid text state');
    }
    slot.text += chunk;
    const limit = this.textLimit(slot.text);
    block.text = slot.text.slice(0, limit);
    const delta = slot.text.slice(slot.emitted, limit);
    slot.emitted = limit;
    if (delta) {
      this.emit('content_block_delta', {
        index: slot.outIndex,
        delta: { type: 'text_delta', text: delta },
      });
    }
  }

  private textLimit(text: string): number {
    let limit = prefixSafeLength(text, this.options.stopSequences ?? []);
    for (const sequence of this.options.stopSequences ?? []) {
      const at = text.indexOf(sequence);
      if (at >= 0 && (this.stoppedSequence === null || at < text.indexOf(this.stoppedSequence))) {
        this.stoppedSequence = sequence;
        limit = Math.min(limit, at);
      }
    }
    if (this.stoppedSequence) {
      this.stopReason = 'stop_sequence';
      this.stopSequence = this.stoppedSequence;
    }
    return limit;
  }

  private onBlockStop(event: Record<string, unknown>): void {
    const index = nonNegativeInt(event.index, 'block index');
    const slot = index === undefined ? undefined : this.slots.get(index);
    if (!slot || index === undefined) {
      throw new Error('Malformed NodeHelix content_block_stop');
    }
    this.slots.delete(index);
    this.closeSlot(slot);
  }

  private closeSlot(slot: OpenSlot): void {
    if (slot.kind === 'ignored') {
      return;
    }
    if (slot.kind === 'text') {
      this.flushText(slot);
      this.emit('content_block_stop', { index: slot.outIndex });
      return;
    }
    if (slot.kind === 'thinking') {
      this.closeThinking(slot);
      return;
    }
    if (!this.stoppedSequence) {
      this.emitToolUse(slot);
    }
  }

  private flushText(slot: Extract<OpenSlot, { kind: 'text' }>): void {
    if (this.stoppedSequence) {
      return;
    }
    const block = this.content[slot.outIndex];
    if (block?.type !== 'text') {
      throw new Error('Invalid text state');
    }
    const remainder = slot.text.slice(slot.emitted);
    block.text = slot.text;
    slot.emitted = slot.text.length;
    if (remainder) {
      this.emit('content_block_delta', {
        index: slot.outIndex,
        delta: { type: 'text_delta', text: remainder },
      });
    }
  }

  private closeThinking(slot: Extract<OpenSlot, { kind: 'thinking' }>): void {
    const block = this.content[slot.outIndex];
    if (block?.type !== 'thinking') {
      throw new Error('Invalid thinking state');
    }
    block.signature = wrapSignature(this.model, slot.rawSignature);
    this.emit('content_block_delta', {
      index: slot.outIndex,
      delta: { type: 'signature_delta', signature: block.signature },
    });
    this.emit('content_block_stop', { index: slot.outIndex });
  }

  private emitToolUse(slot: Extract<OpenSlot, { kind: 'tool_use' }>): void {
    const input = parseToolInput(slot.partialJson, slot.initialInput);
    if (this.options.toolNames && !this.options.toolNames.has(slot.name)) {
      throw new Error('NodeHelix returned an undeclared tool');
    }
    const id = callId(slot.id);
    if (this.content.some((item) => item.type === 'tool_use' && item.id === id)) {
      throw new Error('NodeHelix repeated a tool call ID');
    }
    const block: Extract<ResponseContentBlock, { type: 'tool_use' }> = {
      type: 'tool_use',
      id,
      name: this.options.toolNames?.get(slot.name) ?? slot.name,
      input,
    };
    stripWorkerModel(block, this.options.rememberWorkerModel ?? (() => {}));
    const outIndex = this.content.length;
    this.content.push(block);
    this.emit('content_block_start', { index: outIndex, content_block: { ...block, input: {} } });
    this.emit('content_block_delta', {
      index: outIndex,
      delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) },
    });
    this.emit('content_block_stop', { index: outIndex });
  }

  private onMessageDelta(event: Record<string, unknown>): void {
    if (!this.started) {
      throw new Error('NodeHelix sent message_delta before message_start');
    }
    if (event.delta !== undefined) {
      if (!isRecord(event.delta)) {
        throw new Error('Malformed NodeHelix message_delta');
      }
      const stop = parseStopReason(event.delta.stop_reason);
      if (stop !== undefined && !this.stoppedSequence) {
        this.stopReason = stop;
      }
      if (typeof event.delta.stop_sequence === 'string' && !this.stoppedSequence) {
        this.stopSequence = event.delta.stop_sequence;
      }
    }
    this.mergeUsage(event.usage, false);
  }

  private closeOpenSlots(): void {
    for (const slot of this.slots.values()) {
      if (this.stoppedSequence && slot.kind === 'text') {
        this.emit('content_block_stop', { index: slot.outIndex });
      } else if (slot.kind !== 'ignored') {
        throw new Error('NodeHelix stream ended with an unclosed content block');
      }
    }
    this.slots.clear();
  }

  private resolveStopReason(): StopReason {
    const stop = this.stoppedSequence ? 'stop_sequence' : this.stopReason;
    if (!stop) {
      throw new Error('NodeHelix stream ended before completion');
    }
    const hasTools = this.content.some((block) => block.type === 'tool_use');
    if (stop === 'tool_use' && !hasTools) {
      throw new Error('NodeHelix promised tool calls but emitted none');
    }
    return stop === 'end_turn' && hasTools ? 'tool_use' : stop;
  }

  finish(): MessagesResponse {
    if (!this.started || !this.id) {
      throw new Error('NodeHelix stream omitted response ID');
    }
    this.closeOpenSlots();
    const stop = this.resolveStopReason();
    if (this.content.length === 0) {
      throw new Error('NodeHelix completed with no content');
    }
    if (this.inputTokens === undefined || this.outputTokens === undefined) {
      throw new Error('NodeHelix stream omitted terminal usage');
    }
    const cacheRead = this.cacheReadTokens ?? 0;
    const cacheCreate = this.cacheCreationTokens ?? 0;
    const resultUsage: MessagesResponse['usage'] = {
      input_tokens: this.inputTokens,
      output_tokens: this.outputTokens,
      cache_read_input_tokens: cacheRead,
      cache_creation_input_tokens: cacheCreate,
    };
    return {
      id: this.id,
      type: 'message',
      role: 'assistant',
      model: this.model,
      content: this.content,
      stop_reason: stop,
      stop_sequence: this.stoppedSequence ?? this.stopSequence,
      usage: resultUsage,
      multi_usage: {
        source: 'provider',
        total_tokens: this.inputTokens + this.outputTokens + cacheRead + cacheCreate,
        model: this.model,
      },
    };
  }
}

function parseToolInput(
  partialJson: string,
  initialInput: Record<string, unknown> | undefined,
): Record<string, unknown> {
  if (!partialJson.trim()) {
    return initialInput ?? {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(partialJson);
  } catch {
    throw new Error('NodeHelix returned invalid tool arguments');
  }
  if (!isRecord(parsed)) {
    throw new Error('NodeHelix tool arguments must be an object');
  }
  return parsed;
}

export async function fromMessages(
  stream: AsyncIterable<Uint8Array>,
  model: string,
  emit: Emit = () => {},
  options: MessagesResponseOptions = {},
): Promise<MessagesResponse> {
  const response = new MessagesAccumulator(model, emit, options);
  for await (const event of readSse(stream)) {
    if (event !== null) {
      response.accept(event);
    }
  }
  return response.finish();
}
