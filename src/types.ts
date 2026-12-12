// Resource and event shapes. They follow the Claude Managed Agents model:
// a versioned Agent config, an Environment that tools run in, and Sessions
// that pin an agent version and exchange events.

export type PermissionPolicy = { type: 'always_allow' } | { type: 'always_ask' };
export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface ModelConfig {
  /** anthropic | openai | fireworks | minimax | zai, or a provider you registered. */
  provider: string;
  id: string;
  max_tokens?: number;
  effort?: Effort;
  /** Overrides the provider's default endpoint for this agent. */
  base_url?: string;
  /** Anthropic only: server-side refusal fallbacks. Default on for models that support them. */
  fallbacks?: boolean;
}

export interface ToolSetting {
  enabled?: boolean;
  permission_policy?: PermissionPolicy;
}

/** The built-in tools: bash, read, write, edit, glob, grep, web_fetch. */
export interface AgentToolset {
  type: 'agent_toolset';
  default_config?: ToolSetting;
  configs?: (ToolSetting & { name: string })[];
}

/** A tool your application runs: the session pauses until you send its result. */
export interface CustomTool {
  type: 'custom';
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

export type ToolConfig = AgentToolset | CustomTool;

export interface AgentParams {
  name: string;
  description?: string;
  /** A ModelConfig, or the shorthand "provider/model-id". */
  model: ModelConfig | string;
  system?: string;
  tools?: ToolConfig[];
  /** Model requests allowed per user message. Default 200. */
  max_iterations?: number;
  /** Summarize the history once a request's input reaches this many tokens. Default 150000. */
  compact_at_tokens?: number;
}

export interface Agent {
  id: string;
  version: number;
  name: string;
  description?: string;
  model: ModelConfig;
  system?: string;
  tools: ToolConfig[];
  max_iterations: number;
  compact_at_tokens: number;
  created_at: string;
  updated_at: string;
  archived_at?: string;
}

export type EnvironmentConfig =
  | { type: 'local' }
  | { type: 'docker'; image?: string; networking?: 'unrestricted' | 'none' };

export interface Environment {
  id: string;
  name: string;
  config: EnvironmentConfig;
  created_at: string;
}

export type StopReason =
  | { type: 'end_turn' }
  | { type: 'max_tokens' }
  | { type: 'refusal' }
  | { type: 'max_iterations' }
  | { type: 'requires_action'; event_ids: string[] }
  | { type: 'error'; message: string };

export interface Usage {
  input_tokens: number;
  output_tokens: number;
}

export interface Session {
  id: string;
  /** The agent version this session is pinned to. */
  agent: Agent;
  environment_id: string;
  title?: string;
  status: 'idle' | 'running' | 'terminated';
  stop_reason?: StopReason;
  workspace: string;
  usage: Usage;
  created_at: string;
  updated_at: string;
}

export interface SessionCreateParams {
  /** Agent id (latest version) or a pinned version. */
  agent: string | { id: string; version?: number };
  environment_id?: string;
  title?: string;
  /** Use an existing directory as the workspace instead of a fresh one. */
  workspace?: string;
}

/** Events you send to a session. */
export type InputEvent =
  | { type: 'user.message'; content: string | { type: 'text'; text: string }[] }
  | { type: 'user.interrupt' }
  | { type: 'user.tool_confirmation'; tool_use_id: string; result: 'allow' | 'deny'; deny_message?: string }
  | { type: 'user.custom_tool_result'; custom_tool_use_id: string; content: string; is_error?: boolean };

/**
 * Events a session emits. Persisted events carry `id` and `processed_at`.
 * `event_start` / `event_delta` are stream-only previews of an upcoming
 * `agent.message` or `agent.thinking`; the persisted event is authoritative.
 *
 * Types: user.* (echoes), agent.message, agent.thinking, agent.tool_use,
 * agent.tool_result, agent.custom_tool_use, agent.thread_context_compacted,
 * span.model_request_start, span.model_request_end, session.status_running,
 * session.status_idle, session.status_terminated, session.error.
 */
export interface SessionEvent {
  id?: string;
  type: string;
  processed_at?: string;
  [key: string]: unknown;
}

// ---- Provider-neutral transcript ----

export interface TextBlock { type: 'text'; text: string }
export interface ThinkingBlock { type: 'thinking'; text: string }
export interface ToolUseBlock {
  type: 'tool_use';
  id: string;
  name: string;
  input: Record<string, unknown>;
  /** Set when the provider returned arguments that were not valid JSON. */
  input_error?: string;
}
export interface ToolResultBlock { type: 'tool_result'; tool_use_id: string; content: string; is_error?: boolean }
export type ContentBlock = TextBlock | ThinkingBlock | ToolUseBlock | ToolResultBlock;

export interface Message {
  role: 'user' | 'assistant';
  content: ContentBlock[];
  /** Provider that produced an assistant message. */
  provider?: string;
  /** The provider's own content, replayed unchanged to the same provider. */
  raw?: unknown;
}

export class HarnessError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}
