import OpenAI from 'openai';
import type { ContentBlock, Message, ToolUseBlock } from '../types.js';
import type { ModelRequest, ModelResponse, Provider } from './types.js';

type InputItem = OpenAI.Responses.ResponseInputItem;

/**
 * OpenAI through the Responses API. Its current models only accept function
 * tools together with a reasoning effort on this endpoint.
 */
export class OpenAIResponsesProvider implements Provider {
  name = 'openai';
  private clients = new Map<string, OpenAI>();

  private client(override?: string): OpenAI {
    const baseURL = override ?? process.env.OPENAI_BASE_URL;
    const key = baseURL ?? '';
    let client = this.clients.get(key);
    if (!client) {
      if (!process.env.OPENAI_API_KEY) throw new Error('OPENAI_API_KEY is not set (needed for provider "openai").');
      client = new OpenAI(baseURL ? { baseURL } : {});
      this.clients.set(key, client);
    }
    return client;
  }

  async complete(req: ModelRequest): Promise<ModelResponse> {
    const { model } = req;
    const stream = await this.client(model.base_url).responses.create(
      {
        model: model.id,
        input: req.messages.flatMap(toItems),
        stream: true,
        // Nothing is kept on OpenAI's side: the harness resends the history, and
        // reasoning comes back encrypted so it can be replayed with it.
        store: false,
        include: ['reasoning.encrypted_content'],
        ...(req.system ? { instructions: req.system } : {}),
        ...(req.tools.length
          ? {
              tools: req.tools.map((t) => ({
                type: 'function' as const,
                name: t.name,
                description: t.description,
                parameters: t.input_schema,
                strict: false,
              })),
            }
          : {}),
        ...(model.max_tokens ? { max_output_tokens: model.max_tokens } : {}),
        ...(model.effort
          ? { reasoning: { effort: model.effort === 'max' ? 'xhigh' : model.effort, summary: 'auto' as const } }
          : {}),
      },
      { signal: req.signal },
    );

    let final: OpenAI.Responses.Response | undefined;
    for await (const event of stream) {
      if (event.type === 'response.output_text.delta') req.onText?.(event.delta);
      else if (event.type === 'response.reasoning_summary_text.delta') req.onThinking?.(event.delta);
      else if (event.type === 'response.completed' || event.type === 'response.incomplete') final = event.response;
      else if (event.type === 'response.failed') {
        throw new Error(event.response.error?.message ?? 'The OpenAI response failed.');
      } else if (event.type === 'error') throw new Error(event.message);
    }
    if (!final) throw new Error('The OpenAI stream ended before the response was complete.');

    const content: ContentBlock[] = [];
    for (const item of final.output) {
      if (item.type === 'reasoning') {
        const text = item.summary.map((s) => s.text).join('\n');
        if (text) content.push({ type: 'thinking', text });
      } else if (item.type === 'message') {
        const text = item.content.map((c) => (c.type === 'output_text' ? c.text : c.refusal)).join('');
        if (text) content.push({ type: 'text', text });
      } else if (item.type === 'function_call') {
        const block: ToolUseBlock = { type: 'tool_use', id: item.call_id, name: item.name, input: {} };
        try {
          const parsed: unknown = item.arguments.trim() ? JSON.parse(item.arguments) : {};
          if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
          block.input = parsed as Record<string, unknown>;
        } catch {
          block.input_error = `Tool arguments were not a valid JSON object: ${item.arguments.slice(0, 200)}`;
        }
        content.push(block);
      }
    }

    const cutOff = final.incomplete_details?.reason;
    const refused = final.output.some((i) => i.type === 'message' && i.content.some((c) => c.type === 'refusal'));
    return {
      // `raw` holds the output items, reasoning included, for replay to OpenAI.
      message: { role: 'assistant', content, provider: this.name, raw: final.output },
      stop_reason:
        cutOff === 'max_output_tokens'
          ? 'max_tokens'
          : cutOff === 'content_filter' || refused
            ? 'refusal'
            : content.some((b) => b.type === 'tool_use')
              ? 'tool_use'
              : 'end_turn',
      usage: { input_tokens: final.usage?.input_tokens ?? 0, output_tokens: final.usage?.output_tokens ?? 0 },
    };
  }
}

function toItems(message: Message): InputItem[] {
  if (message.role === 'assistant' && message.provider === 'openai' && Array.isArray(message.raw)) {
    return message.raw as InputItem[];
  }
  const items: InputItem[] = [];
  const text = message.content
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('\n');
  // Tool results must follow the calls they answer, so they go before any text.
  for (const block of message.content) {
    if (block.type === 'tool_result') {
      items.push({
        type: 'function_call_output',
        call_id: block.tool_use_id,
        output: (block.is_error ? 'Error: ' : '') + (block.content || '(no output)'),
      });
    }
  }
  if (text) items.push({ role: message.role, content: text });
  for (const block of message.content) {
    if (block.type === 'tool_use') {
      items.push({ type: 'function_call', call_id: block.id, name: block.name, arguments: JSON.stringify(block.input) });
    }
  }
  return items;
}
