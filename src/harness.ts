import fs from 'node:fs';
import path from 'node:path';
import { defaultProviders, type Provider } from './providers/index.js';
import { SessionRunner } from './session-runner.js';
import { newId, now, Store } from './store.js';
import { BUILTIN_TOOLS } from './tools/builtin.js';
import {
  HarnessError,
  type Agent,
  type AgentParams,
  type Environment,
  type EnvironmentConfig,
  type InputEvent,
  type ModelConfig,
  type Session,
  type SessionCreateParams,
  type SessionEvent,
  type ToolConfig,
} from './types.js';

export interface HarnessOptions {
  /** Where agents, environments and sessions are stored. Default: ./.agentbox */
  dataDir?: string;
  /** Extra or replacement providers, by name. */
  providers?: Record<string, Provider>;
}

const DEFAULT_ENV = 'env_default';

export class Harness {
  readonly store: Store;
  readonly providers: Record<string, Provider>;
  private runners = new Map<string, SessionRunner>();

  constructor(opts: HarnessOptions = {}) {
    this.store = new Store(path.resolve(opts.dataDir ?? process.env.AGENTBOX_DATA_DIR ?? '.agentbox'));
    this.providers = { ...defaultProviders(), ...opts.providers };
  }

  // ---- agents ----

  private parseModel(model: ModelConfig | string): ModelConfig {
    let config: ModelConfig;
    if (typeof model === 'string') {
      const slash = model.indexOf('/');
      if (slash < 1) throw new HarnessError(400, 'model must be "provider/model-id" or { provider, id }.');
      config = { provider: model.slice(0, slash), id: model.slice(slash + 1) };
    } else {
      config = model;
    }
    if (!config?.provider || !config.id) throw new HarnessError(400, 'model needs a provider and an id.');
    if (!this.providers[config.provider]) {
      throw new HarnessError(400, `Unknown provider "${config.provider}". Available: ${Object.keys(this.providers).join(', ')}.`);
    }
    return config;
  }

  private checkTools(tools: ToolConfig[]): ToolConfig[] {
    const names = new Set<string>();
    let toolsets = 0;
    for (const tool of tools) {
      if (tool.type === 'agent_toolset') {
        if (++toolsets > 1) throw new HarnessError(400, 'Only one agent_toolset is allowed.');
        for (const b of BUILTIN_TOOLS) names.add(b.name);
        for (const c of tool.configs ?? []) {
          if (!BUILTIN_TOOLS.some((b) => b.name === c.name)) throw new HarnessError(400, `agent_toolset has no tool named "${c.name}".`);
        }
      } else if (tool.type === 'custom') {
        if (!/^[a-zA-Z0-9_-]{1,64}$/.test(tool.name ?? '')) throw new HarnessError(400, `Invalid custom tool name: ${tool.name}`);
        if (!tool.description || typeof tool.input_schema !== 'object') throw new HarnessError(400, `Custom tool "${tool.name}" needs a description and an input_schema.`);
      } else {
        throw new HarnessError(400, `Unknown tool type: ${(tool as { type?: string }).type}`);
      }
    }
    for (const tool of tools) {
      if (tool.type !== 'custom') continue;
      if (names.has(tool.name)) throw new HarnessError(400, `Duplicate tool name: ${tool.name}`);
      names.add(tool.name);
    }
    return tools;
  }

  private versions(id: string): Agent[] {
    const versions = this.store.read<Agent[]>(`agents/${id}.json`);
    if (!versions?.length) throw new HarnessError(404, `Agent ${id} not found.`);
    return versions;
  }

  readonly agents = {
    create: (params: AgentParams): Agent => {
      if (!params?.name) throw new HarnessError(400, 'An agent needs a name.');
      const time = now();
      const agent: Agent = {
        id: newId('agent'),
        version: 1,
        name: params.name,
        description: params.description,
        model: this.parseModel(params.model),
        system: params.system,
        tools: this.checkTools(params.tools ?? [{ type: 'agent_toolset' }]),
        max_iterations: params.max_iterations ?? 200,
        compact_at_tokens: params.compact_at_tokens ?? 150_000,
        created_at: time,
        updated_at: time,
      };
      this.store.write(`agents/${agent.id}.json`, [agent]);
      return agent;
    },

    /** Changing an agent adds a version. Sessions already created keep theirs. */
    update: (id: string, patch: Partial<AgentParams>): Agent => {
      const versions = this.versions(id);
      const current = versions.at(-1)!;
      if (current.archived_at) throw new HarnessError(400, `Agent ${id} is archived.`);
      const next: Agent = {
        ...current,
        ...(patch.name !== undefined ? { name: patch.name } : {}),
        ...(patch.description !== undefined ? { description: patch.description } : {}),
        ...(patch.system !== undefined ? { system: patch.system } : {}),
        ...(patch.model !== undefined ? { model: this.parseModel(patch.model) } : {}),
        ...(patch.tools !== undefined ? { tools: this.checkTools(patch.tools) } : {}),
        ...(patch.max_iterations !== undefined ? { max_iterations: patch.max_iterations } : {}),
        ...(patch.compact_at_tokens !== undefined ? { compact_at_tokens: patch.compact_at_tokens } : {}),
      };
      if (JSON.stringify(next) === JSON.stringify(current)) return current;
      next.version = current.version + 1;
      next.updated_at = now();
      this.store.write(`agents/${id}.json`, [...versions, next]);
      return next;
    },

    retrieve: (id: string, version?: number): Agent => {
      const versions = this.versions(id);
      if (version === undefined) return versions.at(-1)!;
      const found = versions.find((a) => a.version === version);
      if (!found) throw new HarnessError(404, `Agent ${id} has no version ${version}.`);
      return found;
    },

    list: (): Agent[] =>
      this.store
        .list('agents')
        .filter((f) => f.endsWith('.json'))
        .map((f) => this.versions(f.slice(0, -5)).at(-1)!)
        .sort((a, b) => a.created_at.localeCompare(b.created_at)),

    /** Archived agents cannot start new sessions. Existing sessions continue. */
    archive: (id: string): Agent => {
      const versions = this.versions(id);
      const current = versions.at(-1)!;
      if (!current.archived_at) {
        current.archived_at = now();
        this.store.write(`agents/${id}.json`, versions);
      }
      return current;
    },
  };

  // ---- environments ----

  readonly environments = {
    create: (params: { name: string; config?: EnvironmentConfig }): Environment => {
      const config = params?.config ?? { type: 'local' };
      if (config.type !== 'local' && config.type !== 'docker') throw new HarnessError(400, 'config.type must be "local" or "docker".');
      const environment: Environment = { id: newId('env'), name: params?.name ?? config.type, config, created_at: now() };
      this.store.write(`environments/${environment.id}.json`, environment);
      return environment;
    },

    retrieve: (id: string): Environment => {
      let environment = this.store.read<Environment>(`environments/${id}.json`);
      if (!environment && id === DEFAULT_ENV) {
        environment = { id, name: 'default', config: { type: 'local' }, created_at: now() };
        this.store.write(`environments/${id}.json`, environment);
      }
      if (!environment) throw new HarnessError(404, `Environment ${id} not found.`);
      return environment;
    },

    list: (): Environment[] =>
      this.store
        .list('environments')
        .filter((f) => f.endsWith('.json'))
        .map((f) => this.store.read<Environment>(`environments/${f}`)!),
  };

  // ---- sessions ----

  private runner(id: string): SessionRunner {
    let runner = this.runners.get(id);
    if (!runner) {
      const session = this.store.read<Session>(`sessions/${id}/session.json`);
      if (!session) throw new HarnessError(404, `Session ${id} not found.`);
      runner = new SessionRunner(this.store, session, this.environments.retrieve(session.environment_id), this.providers);
      this.runners.set(id, runner);
    }
    return runner;
  }

  readonly sessions = {
    create: (params: SessionCreateParams): Session => {
      const ref = typeof params?.agent === 'string' ? { id: params.agent } : params?.agent;
      if (!ref?.id) throw new HarnessError(400, 'A session needs an agent.');
      const agent = this.agents.retrieve(ref.id, ref.version);
      if (this.agents.retrieve(ref.id).archived_at) throw new HarnessError(400, `Agent ${ref.id} is archived.`);
      const environment = this.environments.retrieve(params.environment_id ?? DEFAULT_ENV);

      const id = newId('sesn');
      let workspace: string;
      if (params.workspace) {
        workspace = path.resolve(params.workspace);
        if (!fs.existsSync(workspace) || !fs.statSync(workspace).isDirectory()) {
          throw new HarnessError(400, `workspace is not a directory: ${workspace}`);
        }
      } else {
        workspace = this.store.path(`sessions/${id}/workspace`);
        fs.mkdirSync(workspace, { recursive: true });
      }
      const time = now();
      const session: Session = {
        id,
        agent,
        environment_id: environment.id,
        title: params.title,
        status: 'idle',
        workspace,
        usage: { input_tokens: 0, output_tokens: 0 },
        created_at: time,
        updated_at: time,
      };
      this.store.write(`sessions/${id}/session.json`, session);
      return session;
    },

    retrieve: (id: string): Session => this.runner(id).session,

    list: (): Session[] =>
      this.store
        .list('sessions')
        .map((id) => this.store.read<Session>(`sessions/${id}/session.json`))
        .filter((s): s is Session => !!s)
        .map((s) => this.runners.get(s.id)?.session ?? s)
        .sort((a, b) => a.created_at.localeCompare(b.created_at)),

    /** Send events. A user.message starts work and returns at once; follow it with subscribe() or stream(). */
    send: (id: string, events: InputEvent | InputEvent[]): SessionEvent[] => {
      const runner = this.runner(id);
      return (Array.isArray(events) ? events : [events]).map((event) => runner.send(event));
    },

    /** Every persisted event so far. */
    events: (id: string): SessionEvent[] => this.runner(id).events(),

    /** Live events, previews included. Returns the function that unsubscribes. */
    subscribe: (id: string, listener: (event: SessionEvent) => void): (() => void) => this.runner(id).subscribe(listener),

    /** Live events as an async iterator. There is no replay: open it before you send. */
    stream: (id: string, opts: { signal?: AbortSignal } = {}): AsyncIterableIterator<SessionEvent> => {
      const buffer: SessionEvent[] = [];
      let wake: (() => void) | undefined;
      let done = false;
      const unsubscribe = this.runner(id).subscribe((event) => {
        buffer.push(event);
        wake?.();
      });
      const stop = () => {
        done = true;
        unsubscribe();
        wake?.();
      };
      opts.signal?.addEventListener('abort', stop, { once: true });
      const iterator: AsyncIterableIterator<SessionEvent> = {
        [Symbol.asyncIterator]: () => iterator,
        next: async () => {
          while (!buffer.length && !done) await new Promise<void>((resolve) => (wake = resolve));
          wake = undefined;
          return buffer.length ? { value: buffer.shift()!, done: false } : { value: undefined, done: true };
        },
        return: async () => {
          stop();
          return { value: undefined, done: true };
        },
      };
      return iterator;
    },

    /** Stops the session and removes its stored data. A workspace you supplied is left alone. */
    delete: async (id: string): Promise<void> => {
      await this.runner(id).dispose();
      this.runners.delete(id);
      this.store.remove(`sessions/${id}`);
    },
  };

  /** Interrupts running sessions and removes their sandboxes. */
  async close(): Promise<void> {
    await Promise.all([...this.runners.values()].map((r) => r.dispose()));
    this.runners.clear();
  }
}
