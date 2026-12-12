import { Ajv, type ValidateFunction } from 'ajv';
import { newId, now, type Store } from './store.js';
import { BUILTIN_TOOLS, type BuiltinTool } from './tools/builtin.js';
import { createSandbox, type Sandbox } from './tools/sandbox.js';
import type { Provider, ToolDef } from './providers/types.js';
import {
  HarnessError,
  type Environment,
  type InputEvent,
  type Message,
  type Session,
  type SessionEvent,
  type StopReason,
  type ToolResultBlock,
  type ToolUseBlock,
} from './types.js';

const ajv = new Ajv({ strict: false, allErrors: true });

const COMPACT_PROMPT =
  'The conversation is about to be cleared to free up context. Do not call any tools. Write a summary that lets you ' +
  'continue the work with nothing else to go on: what the user asked for (quote their latest request exactly), what ' +
  'has been done, the files and commands that matter, what was learned, and the next steps still to do.';

interface ResolvedTool {
  def: ToolDef;
  builtin?: BuiltinTool;
  ask: boolean;
  validate?: ValidateFunction;
}

type Resolution =
  | { kind: 'confirm'; allow: boolean; message?: string }
  | { kind: 'result'; content: string; is_error: boolean }
  | { kind: 'interrupted' };

type Listener = (event: SessionEvent) => void;

/**
 * Runs one session: takes the events you send, drives the model/tool loop,
 * and emits events. The transcript and event log are saved as they change.
 */
export class SessionRunner {
  readonly sandbox: Sandbox;
  private messages: Message[];
  private tools = new Map<string, ResolvedTool>();
  private queue: string[] = [];
  private processing = false;
  private abort?: AbortController;
  private pending = new Map<string, { kind: 'confirm' | 'result'; resolve: (r: Resolution) => void }>();
  private listeners = new Set<Listener>();
  private lastInputTokens = 0;
  private dir: string;

  constructor(
    private store: Store,
    public session: Session,
    environment: Environment,
    private providers: Record<string, Provider>,
  ) {
    this.dir = `sessions/${session.id}`;
    this.messages = store.read<Message[]>(`${this.dir}/messages.json`) ?? [];
    this.sandbox = createSandbox(environment.config, session.id, session.workspace);

    // Tool order is fixed so the request prefix stays identical between turns.
    for (const config of session.agent.tools) {
      if (config.type === 'custom') {
        this.addTool({ def: { name: config.name, description: config.description, input_schema: config.input_schema }, ask: false });
        continue;
      }
      for (const builtin of BUILTIN_TOOLS) {
        const own = config.configs?.find((c) => c.name === builtin.name);
        if (!(own?.enabled ?? config.default_config?.enabled ?? true)) continue;
        const policy =
          own?.permission_policy?.type ??
          config.default_config?.permission_policy?.type ??
          // A shell on the host is not something to hand over by default.
          (builtin.name === 'bash' && !this.sandbox.isolated ? 'always_ask' : 'always_allow');
        this.addTool({
          def: { name: builtin.name, description: builtin.description, input_schema: builtin.input_schema },
          builtin,
          ask: policy === 'always_ask',
        });
      }
    }

    // A process that stopped mid-turn leaves the session marked as running.
    if (session.status === 'running' || session.stop_reason?.type === 'requires_action') {
      this.session.status = 'idle';
      this.session.stop_reason = { type: 'error', message: 'The harness restarted during this turn.' };
      this.saveSession();
    }
  }

  private addTool(tool: ResolvedTool): void {
    try {
      tool.validate = ajv.compile(tool.def.input_schema);
    } catch {
      // A schema Ajv cannot compile is passed to the model as-is and not enforced.
    }
    this.tools.set(tool.def.name, tool);
  }

  // ---- events ----

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  events(): SessionEvent[] {
    return this.store.lines<SessionEvent>(`${this.dir}/events.jsonl`);
  }

  private broadcast(event: SessionEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // One bad listener must not stop the session.
      }
    }
  }

  private emit(type: string, fields: Record<string, unknown> = {}, id = newId('sevt')): SessionEvent & { id: string } {
    const event = { id, type, processed_at: now(), ...fields };
    this.store.append(`${this.dir}/events.jsonl`, event);
    this.broadcast(event);
    return event;
  }

  private saveSession(): void {
    this.session.updated_at = now();
    this.store.write(`${this.dir}/session.json`, this.session);
  }

  private saveMessages(): void {
    this.store.write(`${this.dir}/messages.json`, this.messages);
  }

  private setStatus(status: 'running' | 'idle', stop_reason?: StopReason): void {
    this.session.status = status;
    this.session.stop_reason = stop_reason;
    this.saveSession();
    this.emit(`session.status_${status}`, stop_reason ? { stop_reason } : {});
  }

  // ---- input ----

  send(input: InputEvent): SessionEvent {
    if (this.session.status === 'terminated') throw new HarnessError(400, 'This session is terminated.');
    switch (input.type) {
      case 'user.message': {
        const text = typeof input.content === 'string' ? input.content : input.content.map((c) => c.text).join('\n');
        if (!text?.trim()) throw new HarnessError(400, 'user.message needs non-empty content.');
        if (this.pending.size) {
          throw new HarnessError(400, 'The session is waiting on a tool confirmation or custom tool result. Send that, or user.interrupt, first.');
        }
        const event = this.emit('user.message', { content: [{ type: 'text', text }] });
        this.queue.push(text);
        void this.pump();
        return event;
      }
      case 'user.interrupt': {
        const event = this.emit('user.interrupt');
        this.interrupt();
        return event;
      }
      case 'user.tool_confirmation': {
        const waiting = this.pending.get(input.tool_use_id);
        if (waiting?.kind !== 'confirm') throw new HarnessError(400, `No tool call is waiting for confirmation with id ${input.tool_use_id}.`);
        if (input.result !== 'allow' && input.result !== 'deny') throw new HarnessError(400, 'result must be "allow" or "deny".');
        const event = this.emit('user.tool_confirmation', { tool_use_id: input.tool_use_id, result: input.result, deny_message: input.deny_message });
        this.pending.delete(input.tool_use_id);
        waiting.resolve({ kind: 'confirm', allow: input.result === 'allow', message: input.deny_message });
        return event;
      }
      case 'user.custom_tool_result': {
        const waiting = this.pending.get(input.custom_tool_use_id);
        if (waiting?.kind !== 'result') throw new HarnessError(400, `No custom tool call is waiting for a result with id ${input.custom_tool_use_id}.`);
        const content = typeof input.content === 'string' ? input.content : JSON.stringify(input.content);
        const event = this.emit('user.custom_tool_result', { custom_tool_use_id: input.custom_tool_use_id, content, is_error: !!input.is_error });
        this.pending.delete(input.custom_tool_use_id);
        waiting.resolve({ kind: 'result', content, is_error: !!input.is_error });
        return event;
      }
      default:
        throw new HarnessError(400, `Unknown event type: ${(input as { type?: string }).type}`);
    }
  }

  private interrupt(): void {
    this.abort?.abort();
    for (const [id, waiting] of this.pending) {
      this.pending.delete(id);
      waiting.resolve({ kind: 'interrupted' });
    }
  }

  async dispose(): Promise<void> {
    this.queue.length = 0;
    this.interrupt();
    this.listeners.clear();
    await this.sandbox.dispose();
  }

  private async pump(): Promise<void> {
    if (this.processing) return;
    this.processing = true;
    try {
      while (this.queue.length) await this.runTurn(this.queue.shift()!);
    } finally {
      this.processing = false;
    }
  }

  // ---- the loop ----

  private async runTurn(text: string): Promise<void> {
    const { agent } = this.session;
    const abort = (this.abort = new AbortController());
    const { signal } = abort;

    // An earlier turn that ended abnormally can leave tool calls unanswered;
    // every provider rejects a transcript like that.
    const last = this.messages.at(-1);
    if (last?.role === 'assistant') {
      const open = last.content.filter((b): b is ToolUseBlock => b.type === 'tool_use');
      if (open.length) {
        this.messages.push({
          role: 'user',
          content: open.map((b) => ({ type: 'tool_result', tool_use_id: b.id, content: 'This tool call was not run.', is_error: true })),
        });
      }
    }
    this.messages.push({ role: 'user', content: [{ type: 'text', text }] });
    this.saveMessages();
    this.setStatus('running');

    try {
      const provider = this.providers[agent.model.provider];
      if (!provider) throw new Error(`Unknown provider "${agent.model.provider}".`);
      const tools = [...this.tools.values()].map((t) => t.def);

      for (let i = 0; i < agent.max_iterations; i++) {
        await this.maybeCompact(provider, tools, signal);

        const messageId = newId('sevt');
        const thinkingId = newId('sevt');
        let textStarted = false;
        let thinkingStarted = false;
        const start = this.emit('span.model_request_start', { model: agent.model });
        let response;
        try {
          response = await provider.complete({
            model: agent.model,
            system: agent.system,
            messages: this.messages,
            tools,
            signal,
            onText: (delta) => {
              if (!textStarted) {
                textStarted = true;
                this.broadcast({ type: 'event_start', event: { type: 'agent.message', id: messageId } });
              }
              this.broadcast({ type: 'event_delta', event_id: messageId, delta: { type: 'text', text: delta } });
            },
            onThinking: (delta) => {
              if (!thinkingStarted) {
                thinkingStarted = true;
                this.broadcast({ type: 'event_start', event: { type: 'agent.thinking', id: thinkingId } });
              }
              this.broadcast({ type: 'event_delta', event_id: thinkingId, delta: { type: 'thinking', text: delta } });
            },
          });
        } catch (err) {
          // Tells stream readers to drop any preview they were building.
          this.emit('span.model_request_end', { model_request_start_id: start.id, is_error: true });
          throw err;
        }
        if (signal.aborted) break;

        this.lastInputTokens = response.usage.input_tokens;
        this.session.usage.input_tokens += response.usage.input_tokens;
        this.session.usage.output_tokens += response.usage.output_tokens;
        this.emit('span.model_request_end', {
          model_request_start_id: start.id,
          stop_reason: response.stop_reason,
          usage: response.usage,
        });

        const { content } = response.message;
        const thinking = content.filter((b) => b.type === 'thinking').map((b) => b.text).join('\n');
        const reply = content.filter((b) => b.type === 'text').map((b) => b.text).join('');
        const toolUses = content.filter((b): b is ToolUseBlock => b.type === 'tool_use');
        if (thinking) this.emit('agent.thinking', { content: [{ type: 'text', text: thinking }] }, thinkingId);
        if (reply) this.emit('agent.message', { content: [{ type: 'text', text: reply }] }, messageId);

        if (response.stop_reason === 'refusal') {
          // A refused turn can be cut off mid tool call; keep only a clean one.
          if (!toolUses.length && content.length) this.messages.push(response.message);
          this.saveMessages();
          return this.setStatus('idle', { type: 'refusal' });
        }
        if (content.length) this.messages.push(response.message);
        this.saveMessages();
        if (response.stop_reason === 'pause_turn') continue;
        if (!toolUses.length) {
          return this.setStatus('idle', { type: response.stop_reason === 'max_tokens' ? 'max_tokens' : 'end_turn' });
        }

        const results = await this.runTools(toolUses, response.stop_reason === 'max_tokens', signal);
        this.messages.push({ role: 'user', content: results });
        this.saveMessages();
        if (signal.aborted) break;
      }
      this.setStatus('idle', signal.aborted ? { type: 'end_turn' } : { type: 'max_iterations' });
    } catch (err) {
      if (signal.aborted) return this.setStatus('idle', { type: 'end_turn' });
      const error = err as Error & { status?: number };
      this.emit('session.error', { error: { type: error.name, message: error.message, status: error.status } });
      this.setStatus('idle', { type: 'error', message: error.message });
    }
  }

  /** Runs one response's tool calls together and returns every result, in order. */
  private async runTools(toolUses: ToolUseBlock[], truncated: boolean, signal: AbortSignal): Promise<ToolResultBlock[]> {
    const waiting: string[] = [];
    const jobs = toolUses.map((toolUse) => this.startTool(toolUse, truncated, signal, waiting));
    if (waiting.length && !signal.aborted) this.setStatus('idle', { type: 'requires_action', event_ids: waiting });
    const results = await Promise.all(jobs);
    if (waiting.length && !signal.aborted) this.setStatus('running');
    return results;
  }

  private wait(eventId: string, kind: 'confirm' | 'result', signal: AbortSignal): Promise<Resolution> {
    if (signal.aborted) return Promise.resolve({ kind: 'interrupted' });
    return new Promise((resolve) => this.pending.set(eventId, { kind, resolve }));
  }

  // Emits the tool-use event before returning, so events keep the model's order.
  private startTool(toolUse: ToolUseBlock, truncated: boolean, signal: AbortSignal, waiting: string[]): Promise<ToolResultBlock> {
    const tool = this.tools.get(toolUse.name);
    const result = (content: string, isError = false): ToolResultBlock => ({
      type: 'tool_result',
      tool_use_id: toolUse.id,
      content,
      ...(isError ? { is_error: true } : {}),
    });
    const finish = (eventId: string, content: string, isError = false): ToolResultBlock => {
      this.emit('agent.tool_result', { tool_use_id: eventId, content, is_error: isError });
      return result(content, isError);
    };
    const fields = { name: toolUse.name, input: toolUse.input };

    let problem: string | undefined;
    if (!tool) problem = `There is no tool named "${toolUse.name}".`;
    else if (truncated) problem = 'The response reached its output limit before this tool call was complete, so it was not run. Try again with a smaller input.';
    else if (toolUse.input_error) problem = toolUse.input_error;
    else if (tool.validate && !tool.validate(toolUse.input)) problem = `Invalid input: ${ajv.errorsText(tool.validate.errors)}`;
    if (!tool || problem) {
      const event = this.emit('agent.tool_use', { ...fields, evaluated_permission: 'deny' });
      return Promise.resolve(finish(event.id, problem!, true));
    }

    const { builtin } = tool;
    if (!builtin) {
      const event = this.emit('agent.custom_tool_use', fields);
      waiting.push(event.id);
      return this.wait(event.id, 'result', signal).then((r) =>
        r.kind === 'result' ? result(r.content, r.is_error) : result('Interrupted before a result was provided.', true),
      );
    }

    const event = this.emit('agent.tool_use', { ...fields, evaluated_permission: tool.ask ? 'ask' : 'allow' });
    const execute = async (): Promise<ToolResultBlock> => {
      try {
        const output = await builtin.run(toolUse.input, { workspace: this.session.workspace, sandbox: this.sandbox, signal });
        return finish(event.id, output);
      } catch (err) {
        return finish(event.id, (err as Error).message || String(err), true);
      }
    };
    if (!tool.ask) return execute();

    waiting.push(event.id);
    return this.wait(event.id, 'confirm', signal).then((r) => {
      if (r.kind === 'confirm' && r.allow) return execute();
      return finish(
        event.id,
        r.kind === 'confirm' ? `The user denied this tool call.${r.message ? ` ${r.message}` : ''}` : 'Interrupted before this tool call was approved.',
        true,
      );
    });
  }

  /** Replaces the history with a summary once it grows past the agent's threshold. */
  private async maybeCompact(provider: Provider, tools: ToolDef[], signal: AbortSignal): Promise<void> {
    const { agent } = this.session;
    if (this.lastInputTokens < agent.compact_at_tokens) return;
    const response = await provider.complete({
      model: agent.model,
      system: agent.system,
      messages: [...this.messages, { role: 'user', content: [{ type: 'text', text: COMPACT_PROMPT }] }],
      tools,
      signal,
    });
    this.session.usage.input_tokens += response.usage.input_tokens;
    this.session.usage.output_tokens += response.usage.output_tokens;
    const summary = response.message.content.filter((b) => b.type === 'text').map((b) => b.text).join('').trim();
    this.lastInputTokens = 0;
    if (!summary) return;
    this.messages = [
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: `This session continues from an earlier conversation that no longer fits in context. Summary of it:\n\n${summary}\n\nCarry on from where the work left off.`,
          },
        ],
      },
    ];
    this.saveMessages();
    this.emit('agent.thread_context_compacted');
  }
}
