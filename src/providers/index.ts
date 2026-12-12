import { AnthropicProvider } from './anthropic.js';
import { OpenAICompatProvider } from './openai-compat.js';
import { OpenAIResponsesProvider } from './openai-responses.js';
import type { Provider } from './types.js';

export type { Provider, ModelRequest, ModelResponse, ToolDef } from './types.js';
export { AnthropicProvider, OpenAICompatProvider, OpenAIResponsesProvider };

/** The built-in providers. Each client is created on first use, so a missing key only matters for the provider you call. */
export function defaultProviders(): Record<string, Provider> {
  return {
    anthropic: new AnthropicProvider(),
    openai: new OpenAIResponsesProvider(),
    fireworks: new OpenAICompatProvider({
      name: 'fireworks',
      apiKeyEnv: 'FIREWORKS_API_KEY',
      baseURL: 'https://api.fireworks.ai/inference/v1',
      streamUsage: true,
    }),
    minimax: new OpenAICompatProvider({
      name: 'minimax',
      apiKeyEnv: 'MINIMAX_API_KEY',
      baseURL: 'https://api.minimax.io/v1',
    }),
    zai: new OpenAICompatProvider({
      name: 'zai',
      apiKeyEnv: 'ZAI_API_KEY',
      baseURL: 'https://api.z.ai/api/paas/v4',
    }),
  };
}
