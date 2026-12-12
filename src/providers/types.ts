import type { Message, ModelConfig, Usage } from '../types.js';

export interface ToolDef {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

export interface ModelRequest {
  model: ModelConfig;
  system?: string;
  messages: Message[];
  tools: ToolDef[];
  signal: AbortSignal;
  onText?: (delta: string) => void;
  onThinking?: (delta: string) => void;
}

export interface ModelResponse {
  message: Message;
  stop_reason: 'end_turn' | 'tool_use' | 'max_tokens' | 'refusal' | 'pause_turn';
  /** input_tokens counts everything the model read, cached or not. */
  usage: Usage;
}

/** One model request, streamed. The harness owns the loop around it. */
export interface Provider {
  name: string;
  complete(req: ModelRequest): Promise<ModelResponse>;
}
