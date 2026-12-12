import Anthropic from '@anthropic-ai/sdk';
import type { ContentBlock, Message } from '../types.js';
import type { ModelRequest, ModelResponse, Provider } from './types.js';


type StreamParams = Parameters<Anthropic['beta']['messages']['stream']>[0];

// Models that take adaptive thinking; older ones run without a thinking config.
const ADAPTIVE = /^claude-(fable|mythos|opus-5|sonnet-5|haiku-5|opus-4-[678]|sonnet-4-6)/;
// Models with server-side refusal fallbacks.
const FALLBACKS = /^claude-(fable-5-[12]|opus-5|sonnet-5-5)/;

export class AnthropicProvider implements Provider {
  name = 'anthropic';
  private clients = new Map<string, Anthropic>();

  private client(baseURL?: string): Anthropic {
    const key = baseURL ?? '';
    let client = this.clients.get(key);
    if (!client) {
      // Zero-arg: credentials come from ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN
      // or an `ant auth login` profile.
      client = new Anthropic(baseURL ? { baseURL } : {});
      this.clients.set(key, client);
    }
    return client;
  }

  async complete(req: ModelRequest): Promise<ModelResponse> {
    const { model } = req;
    const useFallbacks = model.fallbacks ?? FALLBACKS.test(model.id);

    const params: StreamParams = {
      model: model.id,
      max_tokens: model.max_tokens ?? 64000,
      messages: req.messages.map(toParam).filter((m) => m.content.length > 0),
      // Caches the growing prefix: tools, system, then the history so far.
      cache_control: { type: 'ephemeral' },
      ...(req.system ? { system: req.system } : {}),
      ...(req.tools.length
        ? {
            tools: req.tools.map((t) => ({
              name: t.name,
              description: t.description,
              input_schema: t.input_schema as Anthropic.Beta.Messages.BetaTool.InputSchema,
              // Tool input streams as it is generated; the harness validates
              // every input against its schema before running the tool.
              eager_input_streaming: true,
            })),
          }
        : {}),
      ...(ADAPTIVE.test(model.id) ? { thinking: { type: 'adaptive', display: 'summarized' } } : {}),
      ...(model.effort ? { output_config: { effort: model.effort } } : {}),
      ...(useFallbacks ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' } : {}),
    };

    const stream = this.client(model.base_url).beta.messages.stream(params, { signal: req.signal });
    if (req.onText) stream.on('text', (delta) => req.onText!(delta));
    if (req.onThinking) stream.on('thinking', (delta) => req.onThinking!(delta));
    const message = await stream.finalMessage();

    const content: ContentBlock[] = [];
    for (const block of message.content) {
      if (block.type === 'text') content.push({ type: 'text', text: block.text });
      else if (block.type === 'thinking') content.push({ type: 'thinking', text: block.thinking });
      else if (block.type === 'tool_use') {
        const valid = block.input !== null && typeof block.input === 'object' && !Array.isArray(block.input);
        content.push({
          type: 'tool_use',
          id: block.id,
          name: block.name,
          input: valid ? (block.input as Record<string, unknown>) : {},
          ...(valid ? {} : { input_error: 'Tool input was not a JSON object.' }),
        });
      }
    }

    const u = message.usage;
    return {
      // `raw` keeps thinking blocks and anything else the API expects back unchanged.
      message: { role: 'assistant', content, provider: this.name, raw: message.content },
      stop_reason:
        message.stop_reason === 'tool_use' ||
        message.stop_reason === 'max_tokens' ||
        message.stop_reason === 'refusal' ||
        message.stop_reason === 'pause_turn'
          ? message.stop_reason
          : 'end_turn',
      usage: {
        input_tokens: u.input_tokens + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0),
        output_tokens: u.output_tokens,
      },
    };
  }
}

function toParam(message: Message): { role: 'user' | 'assistant'; content: Anthropic.Beta.Messages.BetaContentBlockParam[] } {
  if (message.role === 'assistant' && message.provider === 'anthropic' && Array.isArray(message.raw)) {
    return { role: 'assistant', content: message.raw as Anthropic.Beta.Messages.BetaContentBlockParam[] };
  }
  const content: Anthropic.Beta.Messages.BetaContentBlockParam[] = [];
  for (const block of message.content) {
    if (block.type === 'text') {
      if (block.text) content.push({ type: 'text', text: block.text });
    } else if (block.type === 'tool_use') {
      content.push({ type: 'tool_use', id: block.id, name: block.name, input: block.input });
    } else if (block.type === 'tool_result') {
      content.push({
        type: 'tool_result',
        tool_use_id: block.tool_use_id,
        content: block.content || '(no output)',
        ...(block.is_error ? { is_error: true } : {}),
      });
    }
    // Thinking written by another provider has no signature and is not replayed.
  }
  return { role: message.role, content };
}
