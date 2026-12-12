import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { AddressInfo } from 'node:net';
import { Harness, createServer, AnthropicProvider, OpenAICompatProvider } from '../src/index.js';
import type { Message, ModelRequest, ModelResponse, Provider, SessionEvent, StopReason } from '../src/index.js';

const usage = { input_tokens: 10, output_tokens: 5 };
const say = (text: string): ModelResponse => ({
  message: { role: 'assistant', content: [{ type: 'text', text }], provider: 'mock' },
  stop_reason: 'end_turn',
  usage,
});
const call = (...calls: [name: string, input: Record<string, unknown>][]): ModelResponse => ({
  message: {
    role: 'assistant',
    content: calls.map(([name, input], i) => ({ type: 'tool_use' as const, id: `call_${i}`, name, input })),
    provider: 'mock',
  },
  stop_reason: 'tool_use',
  usage,
});

type Step = ModelResponse | ((req: ModelRequest) => ModelResponse | Promise<ModelResponse>);

/** A provider that replays fixed responses and records what it was sent. */
function scripted(steps: Step[]): Provider & { seen: Message[][] } {
  const seen: Message[][] = [];
  return {
    name: 'mock',
    seen,
    async complete(req) {
      seen.push(structuredClone(req.messages));
      const step = steps.shift();
      if (!step) throw new Error('The script ran out of responses.');
      return typeof step === 'function' ? step(req) : step;
    },
  };
}

function setup(steps: Step[]) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-test-'));
  const mock = scripted(steps);
  const harness = new Harness({ dataDir, providers: { mock } });
  return { harness, mock, dataDir };
}

/** Resolves with the stop reason of the next idle that matches. */
function nextIdle(harness: Harness, id: string, type?: StopReason['type']): Promise<StopReason> {
  return new Promise((resolve) => {
    const off = harness.sessions.subscribe(id, (event) => {
      const reason = event.stop_reason as StopReason | undefined;
      if (event.type !== 'session.status_idle' || !reason || (type && reason.type !== type)) return;
      off();
      resolve(reason);
    });
  });
}

const types = (events: SessionEvent[]) => events.map((e) => e.type);

test('runs a tool loop to completion and records events', async () => {
  const { harness, mock } = setup([
    call(['write', { path: 'notes/a.txt', content: 'hello' }]),
    call(['read', { path: 'notes/a.txt' }], ['glob', { pattern: '**/*.txt' }]),
    say('Done.'),
  ]);
  const agent = harness.agents.create({ name: 'a', model: 'mock/m1', system: 'sys' });
  const session = harness.sessions.create({ agent: agent.id });
  const idle = nextIdle(harness, session.id);
  harness.sessions.send(session.id, { type: 'user.message', content: 'go' });
  assert.deepEqual(await idle, { type: 'end_turn' });

  assert.equal(fs.readFileSync(path.join(session.workspace, 'notes/a.txt'), 'utf8'), 'hello');
  const events = harness.sessions.events(session.id);
  assert.deepEqual(
    types(events).filter((t) => !t.startsWith('span.')),
    [
      'user.message', 'session.status_running',
      'agent.tool_use', 'agent.tool_result',
      'agent.tool_use', 'agent.tool_use', 'agent.tool_result', 'agent.tool_result',
      'agent.message', 'session.status_idle',
    ],
  );
  // Both results of a parallel call go back in one user message, in call order.
  const last = mock.seen[2]!.at(-1)!;
  assert.equal(last.role, 'user');
  assert.deepEqual(last.content.map((b) => b.type === 'tool_result' && b.tool_use_id), ['call_0', 'call_1']);
  assert.match((last.content[0] as { content: string }).content, /1\thello/);
  assert.deepEqual(harness.sessions.retrieve(session.id).usage, { input_tokens: 30, output_tokens: 15 });
});

test('agent updates add versions and sessions stay pinned', () => {
  const { harness } = setup([]);
  const v1 = harness.agents.create({ name: 'a', model: 'mock/m1', system: 'one' });
  const session = harness.sessions.create({ agent: v1.id });
  const v2 = harness.agents.update(v1.id, { system: 'two' });
  assert.equal(v2.version, 2);
  assert.equal(harness.agents.update(v1.id, { system: 'two' }).version, 2, 'no-op update keeps the version');
  assert.equal(harness.sessions.retrieve(session.id).agent.system, 'one');
  assert.equal(harness.sessions.create({ agent: v1.id }).agent.version, 2);
  assert.equal(harness.sessions.create({ agent: { id: v1.id, version: 1 } }).agent.system, 'one');
  assert.throws(() => harness.agents.create({ name: 'b', model: 'nope/m' }), /Unknown provider/);
  harness.agents.archive(v1.id);
  assert.throws(() => harness.sessions.create({ agent: v1.id }), /archived/);
});

test('bash on the host waits for confirmation; allow runs it, deny does not', async () => {
  const { harness, mock } = setup([
    call(['bash', { command: 'echo out-$((20+22)); echo "key=[$SECRET_API_KEY]"' }]),
    call(['bash', { command: 'touch should-not-exist' }]),
    say('ok'),
  ]);
  process.env.SECRET_API_KEY = 'leak';
  const agent = harness.agents.create({ name: 'a', model: 'mock/m1' });
  const session = harness.sessions.create({ agent: agent.id });

  let waiting = nextIdle(harness, session.id, 'requires_action');
  harness.sessions.send(session.id, { type: 'user.message', content: 'go' });
  let reason = (await waiting) as Extract<StopReason, { type: 'requires_action' }>;
  assert.throws(() => harness.sessions.send(session.id, { type: 'user.message', content: 'hi' }), /waiting/);

  waiting = nextIdle(harness, session.id, 'requires_action');
  harness.sessions.send(session.id, { type: 'user.tool_confirmation', tool_use_id: reason.event_ids[0]!, result: 'allow' });
  reason = (await waiting) as Extract<StopReason, { type: 'requires_action' }>;

  const done = nextIdle(harness, session.id, 'end_turn');
  harness.sessions.send(session.id, { type: 'user.tool_confirmation', tool_use_id: reason.event_ids[0]!, result: 'deny', deny_message: 'No.' });
  await done;

  const results = mock.seen.slice(1).map((m) => m.at(-1)!.content[0] as { content: string; is_error?: boolean });
  assert.match(results[0]!.content, /out-42/);
  assert.match(results[0]!.content, /key=\[\]/, 'harness credentials are not passed to commands');
  assert.equal(results[1]!.is_error, true);
  assert.match(results[1]!.content, /denied.*No\./);
  assert.equal(fs.existsSync(path.join(session.workspace, 'should-not-exist')), false);
});

test('custom tools pause the session until the client sends a result', async () => {
  const { harness, mock } = setup([call(['get_weather', { city: 'Paris' }]), say('Sunny.')]);
  const agent = harness.agents.create({
    name: 'a',
    model: 'mock/m1',
    tools: [
      {
        type: 'custom',
        name: 'get_weather',
        description: 'Weather for a city',
        input_schema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
      },
    ],
  });
  const session = harness.sessions.create({ agent: agent.id });
  const waiting = nextIdle(harness, session.id, 'requires_action');
  harness.sessions.send(session.id, { type: 'user.message', content: 'weather?' });
  const reason = (await waiting) as Extract<StopReason, { type: 'requires_action' }>;
  const use = harness.sessions.events(session.id).find((e) => e.id === reason.event_ids[0])!;
  assert.equal(use.type, 'agent.custom_tool_use');
  assert.deepEqual(use.input, { city: 'Paris' });

  const done = nextIdle(harness, session.id, 'end_turn');
  harness.sessions.send(session.id, { type: 'user.custom_tool_result', custom_tool_use_id: use.id!, content: '22C' });
  await done;
  assert.deepEqual(mock.seen[1]!.at(-1)!.content, [{ type: 'tool_result', tool_use_id: 'call_0', content: '22C' }]);
  assert.equal(mock.seen[1]!.length, 3);
});

test('bad tool calls come back to the model as errors', async () => {
  const { harness, mock } = setup([
    call(
      ['read', { path: '../../etc/passwd' }],
      ['write', { path: 'x.txt' }],
      ['nope', {}],
      ['edit', { path: 'missing.txt', old_string: 'a', new_string: 'b' }],
    ),
    say('ok'),
  ]);
  const agent = harness.agents.create({ name: 'a', model: 'mock/m1' });
  const session = harness.sessions.create({ agent: agent.id });
  fs.symlinkSync(os.tmpdir(), path.join(session.workspace, 'link'));
  const idle = nextIdle(harness, session.id);
  harness.sessions.send(session.id, { type: 'user.message', content: 'go' });
  await idle;
  const results = mock.seen[1]!.at(-1)!.content as { content: string; is_error?: boolean }[];
  assert.equal(results.length, 4);
  assert.ok(results.every((r) => r.is_error));
  assert.match(results[0]!.content, /outside the workspace/);
  assert.match(results[1]!.content, /Invalid input.*content/);
  assert.match(results[2]!.content, /no tool named/);
  assert.match(results[3]!.content, /ENOENT/);
});

test('a symlink out of the workspace is refused', async () => {
  const { harness, mock } = setup([call(['write', { path: 'link/escape.txt', content: 'x' }]), say('ok')]);
  const agent = harness.agents.create({ name: 'a', model: 'mock/m1' });
  const session = harness.sessions.create({ agent: agent.id });
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'outside-'));
  fs.symlinkSync(outside, path.join(session.workspace, 'link'));
  const idle = nextIdle(harness, session.id);
  harness.sessions.send(session.id, { type: 'user.message', content: 'go' });
  await idle;
  assert.match((mock.seen[1]!.at(-1)!.content[0] as { content: string }).content, /outside the workspace/);
  assert.deepEqual(fs.readdirSync(outside), []);
});

test('interrupt stops a running model request and the session stays usable', async () => {
  const { harness, mock } = setup([
    (req) => new Promise((_, reject) => req.signal.addEventListener('abort', () => reject(new Error('aborted')))),
    say('second'),
  ]);
  const agent = harness.agents.create({ name: 'a', model: 'mock/m1' });
  const session = harness.sessions.create({ agent: agent.id });
  let idle = nextIdle(harness, session.id);
  harness.sessions.send(session.id, { type: 'user.message', content: 'first' });
  await new Promise((r) => setTimeout(r, 20));
  harness.sessions.send(session.id, { type: 'user.interrupt' });
  assert.deepEqual(await idle, { type: 'end_turn' });
  assert.ok(!types(harness.sessions.events(session.id)).includes('session.error'));

  idle = nextIdle(harness, session.id);
  harness.sessions.send(session.id, { type: 'user.message', content: 'again' });
  await idle;
  assert.deepEqual(mock.seen[1]!.map((m) => m.role), ['user', 'user']);
});

test('interrupt while waiting on a confirmation leaves a valid transcript', async () => {
  const { harness, mock } = setup([call(['bash', { command: 'true' }]), say('later')]);
  const agent = harness.agents.create({ name: 'a', model: 'mock/m1' });
  const session = harness.sessions.create({ agent: agent.id });
  const waiting = nextIdle(harness, session.id, 'requires_action');
  harness.sessions.send(session.id, { type: 'user.message', content: 'go' });
  await waiting;
  let idle = nextIdle(harness, session.id, 'end_turn');
  harness.sessions.send(session.id, { type: 'user.interrupt' });
  await idle;
  idle = nextIdle(harness, session.id, 'end_turn');
  harness.sessions.send(session.id, { type: 'user.message', content: 'next' });
  await idle;
  const sent = mock.seen[1]!;
  assert.deepEqual(sent.map((m) => m.role), ['user', 'assistant', 'user', 'user']);
  assert.equal((sent[2]!.content[0] as { is_error?: boolean }).is_error, true);
});

test('provider errors surface as session.error and the session recovers', async () => {
  const { harness } = setup([() => { throw Object.assign(new Error('rate limited'), { status: 429 }); }, say('fine')]);
  const agent = harness.agents.create({ name: 'a', model: 'mock/m1' });
  const session = harness.sessions.create({ agent: agent.id });
  let idle = nextIdle(harness, session.id);
  harness.sessions.send(session.id, { type: 'user.message', content: 'go' });
  assert.deepEqual(await idle, { type: 'error', message: 'rate limited' });
  const error = harness.sessions.events(session.id).find((e) => e.type === 'session.error')!;
  assert.equal((error.error as { status: number }).status, 429);
  idle = nextIdle(harness, session.id);
  harness.sessions.send(session.id, { type: 'user.message', content: 'retry' });
  assert.deepEqual(await idle, { type: 'end_turn' });
});

test('history is summarized once it passes the threshold', async () => {
  const big = { ...call(['glob', { pattern: '*' }]), usage: { input_tokens: 5000, output_tokens: 1 } };
  const { harness, mock } = setup([big, say('SUMMARY: user asked to list files'), say('done')]);
  const agent = harness.agents.create({ name: 'a', model: 'mock/m1', compact_at_tokens: 1000 });
  const session = harness.sessions.create({ agent: agent.id });
  const idle = nextIdle(harness, session.id);
  harness.sessions.send(session.id, { type: 'user.message', content: 'list files' });
  await idle;
  assert.ok(types(harness.sessions.events(session.id)).includes('agent.thread_context_compacted'));
  assert.equal(mock.seen[2]!.length, 1);
  assert.match((mock.seen[2]![0]!.content[0] as { text: string }).text, /SUMMARY: user asked to list files/);
});

test('sessions reload from disk and repair a turn cut off by a restart', async () => {
  const { harness, dataDir } = setup([call(['bash', { command: 'true' }])]);
  const agent = harness.agents.create({ name: 'a', model: 'mock/m1' });
  const session = harness.sessions.create({ agent: agent.id });
  const waiting = nextIdle(harness, session.id, 'requires_action');
  harness.sessions.send(session.id, { type: 'user.message', content: 'go' });
  await waiting;

  // A second harness over the same data stands in for a restarted process.
  const mock = scripted([say('back')]);
  const restarted = new Harness({ dataDir, providers: { mock } });
  assert.equal(restarted.sessions.retrieve(session.id).stop_reason?.type, 'error');
  const idle = nextIdle(restarted, session.id);
  restarted.sessions.send(session.id, { type: 'user.message', content: 'hello again' });
  assert.deepEqual(await idle, { type: 'end_turn' });
  assert.deepEqual(mock.seen[0]!.map((m) => m.role), ['user', 'assistant', 'user', 'user']);
});

// ---- HTTP API ----

test('HTTP API: create, stream over SSE, send, and auth', async () => {
  const { harness } = setup([
    (req) => {
      req.onText?.('Hel');
      req.onText?.('lo');
      return say('Hello');
    },
  ]);
  const server = createServer(harness).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = (p: string, body: unknown) =>
    fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json() as Promise<any>);

  const agent = await post('/v1/agents', { name: 'a', model: 'mock/m1' });
  const session = await post('/v1/sessions', { agent: agent.id });
  assert.match(session.id, /^sesn_/);

  const stream = await fetch(`${base}/v1/sessions/${session.id}/events/stream`);
  const reader = stream.body!.getReader();
  await reader.read(); // the ": connected" comment
  await post(`/v1/sessions/${session.id}/events`, { events: [{ type: 'user.message', content: 'hi' }] });
  let text = '';
  while (!text.includes('session.status_idle')) text += new TextDecoder().decode((await reader.read()).value);
  await reader.cancel();
  const seen = [...text.matchAll(/^event: (.+)$/gm)].map((m) => m[1]);
  assert.deepEqual(seen.filter((t) => !t!.startsWith('span.')), [
    'user.message', 'session.status_running', 'event_start', 'event_delta', 'event_delta', 'agent.message', 'session.status_idle',
  ]);

  const listed = await fetch(`${base}/v1/sessions/${session.id}/events`).then((r) => r.json() as Promise<any>);
  assert.equal(listed.data.at(-1).type, 'session.status_idle');

  // Requests a web page could make are refused when there is no API key.
  assert.equal((await fetch(`${base}/v1/agents`, { headers: { origin: 'https://evil.example' } })).status, 403);
  assert.equal((await fetch(`${base}/v1/agents`, { method: 'POST', body: '{}' })).status, 415);
  assert.equal((await fetch(`${base}/v1/sessions/nope`)).status, 404);
  server.close();
  server.closeAllConnections();

  const locked = createServer(harness, { apiKey: 'k1' }).listen(0, '127.0.0.1');
  await new Promise((r) => locked.once('listening', r));
  const url = `http://127.0.0.1:${(locked.address() as AddressInfo).port}/v1/agents`;
  assert.equal((await fetch(url)).status, 401);
  assert.equal((await fetch(url, { headers: { authorization: 'Bearer k1' } })).status, 200);
  locked.close();
  locked.closeAllConnections();
});

// ---- provider adapters against local stand-in servers ----

async function fakeApi(handler: (body: any, res: http.ServerResponse) => void) {
  const bodies: any[] = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = JSON.parse(raw);
      bodies.push(body);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      handler(body, res);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, bodies, close: () => (server.close(), server.closeAllConnections()) };
}

const history: Message[] = [
  { role: 'user', content: [{ type: 'text', text: 'list files' }] },
  { role: 'assistant', content: [{ type: 'text', text: 'Looking.' }, { type: 'tool_use', id: 'c1', name: 'glob', input: { pattern: '*' } }], provider: 'other' },
  { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: 'a.txt' }] },
];
const globDef = { name: 'glob', description: 'List files', input_schema: { type: 'object', properties: { pattern: { type: 'string' } } } };

test('OpenAI-compatible adapter: request shape and streamed tool calls', async () => {
  const api = await fakeApi((_body, res) => {
    const chunk = (delta: unknown, finish: string | null = null, extra = {}) =>
      res.write(`data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`);
    chunk({ role: 'assistant', reasoning_content: 'hmm' });
    chunk({ content: 'Read' });
    chunk({ content: 'ing.' });
    chunk({ tool_calls: [{ index: 0, id: 'call_a', type: 'function', function: { name: 'read', arguments: '{"pa' } }] });
    chunk({ tool_calls: [{ index: 0, function: { arguments: 'th":"a.txt"}' } }] });
    chunk({ tool_calls: [{ index: 1, id: 'call_b', type: 'function', function: { name: 'glob', arguments: '{oops' } }] });
    chunk({}, 'tool_calls', { usage: { prompt_tokens: 42, completion_tokens: 7 } });
    res.end('data: [DONE]\n\n');
  });
  process.env.FAKE_API_KEY = 'test';
  const provider = new OpenAICompatProvider({ name: 'fake', apiKeyEnv: 'FAKE_API_KEY', baseURL: api.url, streamUsage: true });
  const deltas: string[] = [];
  const thoughts: string[] = [];
  const response = await provider.complete({
    model: { provider: 'fake', id: 'some-model', max_tokens: 100 },
    system: 'sys',
    messages: history,
    tools: [globDef],
    signal: new AbortController().signal,
    onText: (d) => deltas.push(d),
    onThinking: (d) => thoughts.push(d),
  });
  api.close();

  const body = api.bodies[0];
  assert.equal(body.model, 'some-model');
  assert.equal(body.max_tokens, 100);
  assert.deepEqual(body.stream_options, { include_usage: true });
  assert.deepEqual(body.messages.map((m: any) => m.role), ['system', 'user', 'assistant', 'tool']);
  assert.deepEqual(body.messages[2].tool_calls[0], { id: 'c1', type: 'function', function: { name: 'glob', arguments: '{"pattern":"*"}' } });
  assert.equal(body.messages[3].tool_call_id, 'c1');
  assert.equal(body.tools[0].function.name, 'glob');

  assert.deepEqual(deltas, ['Read', 'ing.']);
  assert.deepEqual(thoughts, ['hmm']);
  assert.equal(response.stop_reason, 'tool_use');
  assert.deepEqual(response.usage, { input_tokens: 42, output_tokens: 7 });
  const [thinking, text, good, bad] = response.message.content as any[];
  assert.equal(thinking.text, 'hmm');
  assert.equal(text.text, 'Reading.');
  assert.deepEqual([good.id, good.name, good.input], ['call_a', 'read', { path: 'a.txt' }]);
  assert.match(bad.input_error, /not a valid JSON object/);
});

test('Anthropic adapter: request shape, streaming, and replay of its own content', async () => {
  const api = await fakeApi((_body, res) => {
    const send = (event: any) => res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    send({ type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 20, output_tokens: 0 } } });
    send({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } });
    send({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'plan' } });
    send({ type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig' } });
    send({ type: 'content_block_stop', index: 0 });
    send({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } });
    send({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Reading.' } });
    send({ type: 'content_block_stop', index: 1 });
    send({ type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'toolu_1', name: 'read', input: {} } });
    send({ type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"path":' } });
    send({ type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '"a.txt"}' } });
    send({ type: 'content_block_stop', index: 2 });
    send({ type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 9 } });
    send({ type: 'message_stop' });
    res.end();
  });
  process.env.ANTHROPIC_API_KEY ??= 'test';
  const provider = new AnthropicProvider();
  const model = { provider: 'anthropic', id: 'claude-opus-5-5', base_url: api.url, effort: 'high' as const };
  const deltas: string[] = [];
  const thoughts: string[] = [];
  const signal = new AbortController().signal;
  const response = await provider.complete({ model, system: 'sys', messages: history, tools: [globDef], signal, onText: (d) => deltas.push(d), onThinking: (d) => thoughts.push(d) });

  const body = api.bodies[0];
  assert.equal(body.model, 'claude-opus-5-5');
  assert.equal(body.stream, true);
  assert.deepEqual(body.thinking, { type: 'adaptive', display: 'summarized' });
  assert.deepEqual(body.output_config, { effort: 'high' });
  assert.equal(body.fallbacks, 'default');
  assert.equal(body.betas, undefined, 'betas travel as a header, not in the body');
  assert.equal(body.tools[0].eager_input_streaming, true);
  assert.deepEqual(body.messages[1].content, [{ type: 'text', text: 'Looking.' }, { type: 'tool_use', id: 'c1', name: 'glob', input: { pattern: '*' } }]);
  assert.deepEqual(body.messages[2].content, [{ type: 'tool_result', tool_use_id: 'c1', content: 'a.txt' }]);

  assert.deepEqual([deltas, thoughts], [['Reading.'], ['plan']]);
  assert.equal(response.stop_reason, 'tool_use');
  assert.deepEqual(response.usage, { input_tokens: 125, output_tokens: 9 });
  assert.deepEqual(response.message.content, [
    { type: 'thinking', text: 'plan' },
    { type: 'text', text: 'Reading.' },
    { type: 'tool_use', id: 'toolu_1', name: 'read', input: { path: 'a.txt' } },
  ]);

  // The next request sends the model's own blocks back unchanged, signature included.
  await provider.complete({ model, messages: [...history, response.message], tools: [], signal }).catch(() => {});
  api.close();
  assert.deepEqual(api.bodies[1].messages[3].content[0], { type: 'thinking', thinking: 'plan', signature: 'sig' });
  assert.equal(api.bodies[1].tools, undefined);
});
