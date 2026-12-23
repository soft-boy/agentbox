<p align="center">
  <img src="assets/banner.webp" alt="Agentbox" width="100%">
</p>

# agentbox

A self-hosted agent harness for Node.js, modeled on Claude Managed Agents: versioned **agents**, **environments** that tools run in, and **sessions** that exchange **events**. The model behind an agent can come from Anthropic, OpenAI, Fireworks, MiniMax or Z.ai.

You run it: the loop, the tool execution and the stored data are all on your machine.

## Quick start

```bash
npm install
cp .env.example .env   # add the keys for the providers you use
npm run chat -- --model anthropic/claude-opus-5-5
```

`--model` is `provider/model-id`. The model id is passed to the provider as written, so use the ids from that provider's own model list:

| Provider | `provider` | Key | Endpoint |
|---|---|---|---|
| Anthropic | `anthropic` | `ANTHROPIC_API_KEY` (or `ant auth login`) | official SDK, Messages API |
| OpenAI | `openai` | `OPENAI_API_KEY` | Responses API |
| Fireworks | `fireworks` | `FIREWORKS_API_KEY` | Chat Completions at `https://api.fireworks.ai/inference/v1` |
| MiniMax | `minimax` | `MINIMAX_API_KEY` | Chat Completions at `https://api.minimax.io/v1` |
| Z.ai | `zai` | `ZAI_API_KEY` | Chat Completions at `https://api.z.ai/api/paas/v4` |

Set `<PROVIDER>_BASE_URL` to point a provider somewhere else (for example MiniMax's mainland China endpoint), or set `base_url` on one agent's model.

## Concepts

- **Agent**: name, model, system prompt, tools. Stored and versioned: an update that changes it adds a version, and sessions keep the version they started with. Create an agent once and reuse its id.
- **Environment**: where a session's shell commands run. `local` runs them on this machine in the session's workspace directory. `docker` runs them in one container per session with the workspace mounted at `/workspace`.
- **Session**: one conversation with an agent, with its own workspace, transcript and event log. Sessions survive a restart.
- **Events**: you send `user.message`, `user.interrupt`, `user.tool_confirmation` and `user.custom_tool_result`. The session emits `agent.message`, `agent.thinking`, `agent.tool_use`, `agent.tool_result`, `agent.custom_tool_use`, `session.status_running`, `session.status_idle` (with a `stop_reason`), `session.error`, and `span.model_request_start` / `_end` with token usage. Streams also carry `event_start` / `event_delta` previews of text as it is generated.

## Tools

`{ type: "agent_toolset" }` gives the agent `bash`, `read`, `write`, `edit`, `glob`, `grep` and `web_fetch`. Turn tools off or set a permission policy per tool:

```js
tools: [{
  type: 'agent_toolset',
  default_config: { permission_policy: { type: 'always_allow' } },
  configs: [
    { name: 'web_fetch', enabled: false },
    { name: 'bash', permission_policy: { type: 'always_ask' } },
  ],
}]
```

With `always_ask`, the session goes idle with `stop_reason: { type: "requires_action", event_ids }` and waits for a `user.tool_confirmation` for each id. Defaults: everything is `always_allow`, except `bash` in a `local` environment, which is `always_ask` because it is a shell on your machine.

Custom tools are run by your application. The session emits `agent.custom_tool_use` and waits for your `user.custom_tool_result`:

```js
tools: [{ type: 'custom', name: 'get_order', description: 'Look up an order by id',
          input_schema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } }]
```

Every tool input is checked against its schema before the tool runs.

## As a library

```ts
import { Harness } from 'agentbox';

const harness = new Harness({ dataDir: '.agentbox' });

// Once: create the agent and keep its id.
const agent = harness.agents.create({
  name: 'coder',
  model: { provider: 'anthropic', id: 'claude-opus-5-5', effort: 'high' },
  system: 'You are a careful software engineer.',
  tools: [{ type: 'agent_toolset' }],
});

// Every run: a session.
const session = harness.sessions.create({ agent: agent.id, workspace: '/path/to/project' });

const events = harness.sessions.stream(session.id); // open before sending: there is no replay
harness.sessions.send(session.id, { type: 'user.message', content: 'Add a health check endpoint.' });

for await (const event of events) {
  if (event.type === 'event_delta') process.stdout.write(event.delta.text);
  if (event.type === 'session.status_idle') {
    if (event.stop_reason.type === 'requires_action') {
      for (const id of event.stop_reason.event_ids) {
        harness.sessions.send(session.id, { type: 'user.tool_confirmation', tool_use_id: id, result: 'allow' });
      }
    } else break;
  }
}
```

Add a provider of your own by passing `providers: { name: new OpenAICompatProvider({ name, apiKeyEnv, baseURL }) }`, or anything that implements `Provider` (`complete(request)`, one streamed model request).

## As a server

```bash
npm run serve            # http://127.0.0.1:8787
```

| | |
|---|---|
| `POST /v1/agents`, `GET /v1/agents`, `GET /v1/agents/:id?version=` | create, list, read |
| `POST /v1/agents/:id`, `POST /v1/agents/:id/archive` | update (adds a version), archive |
| `POST /v1/environments`, `GET /v1/environments[/:id]` | |
| `POST /v1/sessions`, `GET /v1/sessions[/:id]`, `DELETE /v1/sessions/:id` | |
| `POST /v1/sessions/:id/events` | body `{ "events": [...] }` |
| `GET /v1/sessions/:id/events` | the persisted event log |
| `GET /v1/sessions/:id/events/stream` | live events over SSE |

```bash
curl -s localhost:8787/v1/agents -H 'content-type: application/json' \
  -d '{"name":"coder","model":"fireworks/<model-id>"}'
```

Without `AGENTBOX_API_KEY` the server accepts requests from this machine only and refuses ones a web page made. Set `AGENTBOX_API_KEY` to require `Authorization: Bearer <key>`; the server will not listen on another host without it.

## Security notes

- A `local` environment is not a sandbox. `bash` runs as you, which is why it asks first by default. Use a `docker` environment (optionally with `networking: "none"`) to isolate commands.
- File tools are confined to the session's workspace, symlinks included.
- Environment variables whose names contain `KEY`, `TOKEN`, `SECRET`, `PASSWORD` or `CREDENTIAL` are not passed to commands the model runs.
- `web_fetch` refuses private and loopback addresses.

## What is not here

Compared with Managed Agents, this has no MCP servers, skills, vaults, memory stores, multi-agent workflows, outcomes or scheduled deployments. Long histories are handled by summarizing once a request passes `compact_at_tokens` (default 150,000; lower it for models with small context windows).

## Development

```bash
npm test         # mock-provider loop tests, HTTP API, and both adapters against local stand-in servers
npm run build
```
