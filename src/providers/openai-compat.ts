import OpenAI from 'openai';
import { randomBytes } from 'node:crypto';
import type { ContentBlock, Message, ToolUseBlock } from '../types.js';
import type { ModelRequest, ModelResponse, Provider } from './types.js';

type ChatMessage = OpenAI.Chat.Completions.ChatCompletionMessageParam;

export interface OpenAICompatOptions {
  name: string;
  /** Environment variable holding the API key. */
  apiKeyEnv: string;
  /** Default endpoint; `<NAME>_BASE_URL` in the environment overrides it. */
  baseURL?: string;
  /** Ask for token usage in the final stream chunk. */
  streamUsage?: boolean;
}

/** Chat Completions over any OpenAI-compatible endpoint. */
export class OpenAICompatProvider implements Provider {
  readonly name: string;
  private clients = new Map<string, OpenAI>();

  constructor(private opts: OpenAICompatOptions) {
    this.name = opts.name;
  }

  private client(override?: string): OpenAI {
    const baseURL = override ?? process.env[`${this.name.toUpperCase()}_BASE_URL`] ?? this.opts.baseURL;
    const key = baseURL ?? '';
    let client = this.clients.get(key);
    if (!client) {
      const apiKey = process.env[this.opts.apiKeyEnv];
      if (!apiKey) throw new Error(`${this.opts.apiKeyEnv} is not set (needed for provider "${this.name}").`);
      client = new OpenAI({ apiKey, ...(baseURL ? { baseURL } : {}) });
      this.clients.set(key, client);
    }
    return client;
  }

  async complete(req: ModelRequest): Promise<ModelResponse> {
    const { model } = req;
    const messages: ChatMessage[] = [];
    if (req.system) messages.push({ role: 'system', content: req.system });
    for (const message of req.messages) messages.push(...toChat(message));

    const body: OpenAI.Chat.Completions.ChatCompletionCreateParamsStreaming = {
      model: model.id,
      messages,
      stream: true,
      ...(req.tools.length
        ? {
            tools: req.tools.map((t) => ({
              type: 'function' as const,
              function: { name: t.name, description: t.description, parameters: t.input_schema },
            })),
          }
        : {}),
      ...(this.opts.streamUsage ? { stream_options: { include_usage: true } } : {}),
      ...(model.max_tokens ? { max_tokens: model.max_tokens } : {}),
    };

    const stream = await this.client(model.base_url).chat.completions.create(body, { signal: req.signal });

    let text = '';
    let thinking = '';
    let finish: string | null = null;
    const calls: { id: string; name: string; args: string }[] = [];
    const usage = { input_tokens: 0, output_tokens: 0 };

    for await (const chunk of stream) {
      if (chunk.usage) {
        usage.input_tokens = chunk.usage.prompt_tokens ?? 0;
        usage.output_tokens = chunk.usage.completion_tokens ?? 0;
      }
      const choice = chunk.choices?.[0];
      if (!choice) continue;
      if (choice.finish_reason) finish = choice.finish_reason;
      // Reasoning models on Fireworks, MiniMax and Z.ai stream their reasoning
      // in a field the OpenAI types do not declare.
      const delta = (choice.delta ?? {}) as typeof choice.delta & { reasoning_content?: string; reasoning?: string };
      const reasoning = delta.reasoning_content ?? delta.reasoning;
      if (typeof reasoning === 'string' && reasoning) {
        thinking += reasoning;
        req.onThinking?.(reasoning);
      }
      if (delta.content) {
        text += delta.content;
        req.onText?.(delta.content);
      }
      for (const tc of delta.tool_calls ?? []) {
        const call = (calls[tc.index ?? 0] ??= { id: '', name: '', args: '' });
        if (tc.id) call.id = tc.id;
        if (tc.function?.name) call.name += tc.function.name;
        if (tc.function?.arguments) call.args += tc.function.arguments;
      }
    }

    const content: ContentBlock[] = [];
    if (thinking) content.push({ type: 'thinking', text: thinking });
    if (text) content.push({ type: 'text', text });
    for (const call of calls.filter(Boolean)) {
      const block: ToolUseBlock = {
        type: 'tool_use',
        id: call.id || `call_${randomBytes(9).toString('base64url')}`,
        name: call.name,
        input: {},
      };
      try {
        const parsed: unknown = call.args.trim() ? JSON.parse(call.args) : {};
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
        block.input = parsed as Record<string, unknown>;
      } catch {
        block.input_error = `Tool arguments were not a valid JSON object: ${call.args.slice(0, 200)}`;
      }
      content.push(block);
    }

    const hasCalls = content.some((b) => b.type === 'tool_use');
    return {
      message: { role: 'assistant', content, provider: this.name },
      stop_reason:
        finish === 'length' ? 'max_tokens' : finish === 'content_filter' ? 'refusal' : hasCalls ? 'tool_use' : 'end_turn',
      usage,
    };
  }
}

function toChat(message: Message): ChatMessage[] {
  if (message.role === 'assistant') {
    const text = message.content
      .filter((b) => b.type === 'text')
      .map((b) => b.text)
      .join('');
    const toolCalls = message.content
      .filter((b) => b.type === 'tool_use')
      .map((b) => ({
        id: b.id,
        type: 'function' as const,
        function: { name: b.name, arguments: JSON.stringify(b.input) },
      }));
    if (!text && !toolCalls.length) return [];
    return [{ role: 'assistant', content: text || null, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) }];
  }
  // Tool results must directly follow the assistant's tool calls, so they go first.
  const out: ChatMessage[] = [];
  for (const block of message.content) {
    if (block.type === 'tool_result') {
      out.push({
        role: 'tool',
        tool_call_id: block.tool_use_id,
        content: (block.is_error ? 'Error: ' : '') + (block.content || '(no output)'),
      });
    }
  }
  const text = message.content
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('\n');
  if (text) out.push({ role: 'user', content: text });
  return out;
}
