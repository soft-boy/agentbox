#!/usr/bin/env node
import readline from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { Harness } from './harness.js';
import { createServer } from './server.js';
import type { SessionEvent, StopReason } from './types.js';

const USAGE = `agentbox <command>

  chat   Talk to an agent in the terminal
         --model <provider/model-id>   e.g. anthropic/claude-opus-5-5 (required unless --agent)
         --agent <agent-id>            use a stored agent instead
         --system <text>               system prompt
         --workspace <dir>             work in this directory (default: a new empty one)
         --docker [image]              run bash in a container (default image node:24-bookworm)
         --yes                         run tool calls without asking

  serve  Start the HTTP API
         --port <n>                    default 8787
         --host <addr>                 default 127.0.0.1; other hosts need AGENTBOX_API_KEY

Providers: anthropic, openai, fireworks, minimax, zai. Data lives in ./.agentbox (AGENTBOX_DATA_DIR).`;

const dim = (s: string) => `\x1b[2m${s}\x1b[0m`;
const red = (s: string) => `\x1b[31m${s}\x1b[0m`;

async function chat(args: string[]): Promise<void> {
  const { values } = parseArgs({
    args,
    options: {
      model: { type: 'string' },
      agent: { type: 'string' },
      system: { type: 'string' },
      workspace: { type: 'string' },
      docker: { type: 'string' },
      yes: { type: 'boolean' },
    },
  });
  const harness = new Harness();

  let agentId = values.agent;
  if (!agentId) {
    if (!values.model) throw new Error('Pass --model provider/model-id or --agent <id>.');
    // One stored agent per model: later runs update it instead of piling up copies.
    const name = `cli:${values.model}`;
    const params = {
      name,
      model: values.model,
      system: values.system ?? 'You are a capable assistant working in a project directory. Use your tools to get the work done.',
      tools: [{ type: 'agent_toolset' as const, ...(values.yes ? { default_config: { permission_policy: { type: 'always_allow' as const } } } : {}) }],
    };
    const existing = harness.agents.list().find((a) => a.name === name && !a.archived_at);
    agentId = (existing ? harness.agents.update(existing.id, params) : harness.agents.create(params)).id;
  }

  let environmentId: string | undefined;
  if (values.docker !== undefined) {
    const image = values.docker || 'node:24-bookworm';
    const name = `docker:${image}`;
    environmentId = (
      harness.environments.list().find((e) => e.name === name) ??
      harness.environments.create({ name, config: { type: 'docker', image } })
    ).id;
  }

  const session = harness.sessions.create({ agent: agentId, environment_id: environmentId, workspace: values.workspace });
  const { model } = session.agent;
  console.log(dim(`session ${session.id} · ${model.provider}/${model.id} · workspace ${session.workspace}`));
  console.log(dim('Ctrl-C interrupts a running turn. /exit quits.'));

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const toolUses = new Map<string, SessionEvent>();
  const previewed = new Set<string>();
  let turnDone: ((reason: StopReason | undefined) => void) | undefined;
  let asking: AbortController | undefined;

  const confirm = async (ids: string[]) => {
    for (const id of ids) {
      const call = toolUses.get(id);
      if (call?.type !== 'agent.tool_use') continue;
      asking = new AbortController();
      try {
        const answer = await rl.question(`\nAllow ${call.name}? [y/N] `, { signal: asking.signal });
        const allow = /^y(es)?$/i.test(answer.trim());
        harness.sessions.send(session.id, { type: 'user.tool_confirmation', tool_use_id: id, result: allow ? 'allow' : 'deny' });
      } catch {
        return; // interrupted while asking
      }
    }
  };

  harness.sessions.subscribe(session.id, (event) => {
    switch (event.type) {
      case 'event_delta': {
        const delta = event.delta as { type: string; text: string };
        previewed.add(event.event_id as string);
        process.stdout.write(delta.type === 'thinking' ? dim(delta.text) : delta.text);
        break;
      }
      case 'agent.thinking':
      case 'agent.message': {
        const text = (event.content as { text: string }[]).map((c) => c.text).join('');
        if (previewed.has(event.id!)) process.stdout.write('\n');
        else console.log(event.type === 'agent.thinking' ? dim(text) : text);
        break;
      }
      case 'agent.tool_use': {
        toolUses.set(event.id!, event);
        const input = JSON.stringify(event.input);
        console.log(`\n⏺ ${event.name} ${dim(input.length > 300 ? input.slice(0, 300) + '…' : input)}`);
        break;
      }
      case 'agent.tool_result': {
        const lines = String(event.content).split('\n');
        const shown = lines.slice(0, 8).join('\n  ') + (lines.length > 8 ? `\n  … ${lines.length - 8} more lines` : '');
        console.log((event.is_error ? red : dim)(`  ${shown}`));
        break;
      }
      case 'agent.thread_context_compacted':
        console.log(dim('[earlier conversation summarized to free up context]'));
        break;
      case 'session.error':
        console.log(red(`\nError: ${(event.error as { message: string }).message}`));
        break;
      case 'session.status_idle': {
        const reason = event.stop_reason as StopReason | undefined;
        if (reason?.type === 'requires_action') void confirm(reason.event_ids);
        else turnDone?.(reason);
        break;
      }
    }
  });

  let running = false;
  rl.on('SIGINT', () => {
    if (!running) {
      rl.close();
      return;
    }
    asking?.abort();
    harness.sessions.send(session.id, { type: 'user.interrupt' });
  });

  try {
    for (;;) {
      const line = (await rl.question('\n> ')).trim();
      if (!line) continue;
      if (line === '/exit' || line === '/quit') break;
      const done = new Promise<StopReason | undefined>((resolve) => (turnDone = resolve));
      running = true;
      harness.sessions.send(session.id, { type: 'user.message', content: line });
      const reason = await done;
      running = false;
      if (reason && reason.type !== 'end_turn' && reason.type !== 'error') console.log(dim(`[stopped: ${reason.type}]`));
    }
  } catch {
    // readline closed (Ctrl-C or Ctrl-D at the prompt)
  }
  rl.close();
  await harness.close();
}

async function serve(args: string[]): Promise<void> {
  const { values } = parseArgs({ args, options: { port: { type: 'string' }, host: { type: 'string' } } });
  const host = values.host ?? '127.0.0.1';
  const port = Number(values.port ?? process.env.PORT ?? 8787);
  const apiKey = process.env.AGENTBOX_API_KEY;
  if (!apiKey && !['127.0.0.1', 'localhost', '::1'].includes(host)) {
    throw new Error('Refusing to listen beyond this machine without AGENTBOX_API_KEY: this API can run shell commands.');
  }
  const harness = new Harness();
  const server = createServer(harness, { apiKey });
  server.listen(port, host, () => console.log(`agentbox listening on http://${host}:${port}${apiKey ? '' : ' (no API key: local requests only)'}`));
  const stop = async () => {
    server.close();
    server.closeAllConnections();
    await harness.close();
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

try {
  process.loadEnvFile();
} catch {
  // no .env file
}

const [command, ...rest] = process.argv.slice(2);
const main = command === 'chat' ? chat(rest) : command === 'serve' ? serve(rest) : (console.log(USAGE), Promise.resolve());
main.catch((err) => {
  console.error(red((err as Error).message));
  process.exit(1);
});
