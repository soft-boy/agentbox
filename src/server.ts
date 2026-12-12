import http from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import type { Harness } from './harness.js';
import { HarnessError } from './types.js';

export interface ServerOptions {
  /** When set, every request must carry it as `Authorization: Bearer` or `x-api-key`. */
  apiKey?: string;
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

function sameKey(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function readJson(req: http.IncomingMessage): Promise<any> {
  // Requiring JSON keeps web pages from posting here with a plain form request.
  if (!(req.headers['content-type'] ?? '').includes('application/json')) {
    throw new HarnessError(415, 'Send a JSON body with content-type: application/json.');
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > 5_000_000) throw new HarnessError(413, 'Request body is too large.');
    chunks.push(chunk as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString() || '{}');
  } catch {
    throw new HarnessError(400, 'Request body is not valid JSON.');
  }
}

/** The REST + SSE API over a Harness. Paths follow the Managed Agents API. */
export function createServer(harness: Harness, opts: ServerOptions = {}): http.Server {
  return http.createServer(async (req, res) => {
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    try {
      if (opts.apiKey) {
        const given = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '') || String(req.headers['x-api-key'] ?? '');
        if (!sameKey(given, opts.apiKey)) throw new HarnessError(401, 'Missing or wrong API key.');
      } else {
        // Without a key the server is for this machine only: refuse other Host
        // names (DNS rebinding) and requests that a web page made.
        const host = (req.headers.host ?? '').replace(/:\d+$/, '');
        if (!LOOPBACK_HOSTS.has(host) || req.headers.origin) throw new HarnessError(403, 'Set AGENTBOX_API_KEY to use this server from another host or from a browser.');
      }

      const url = new URL(req.url ?? '/', 'http://localhost');
      const parts = url.pathname.split('/').filter(Boolean);
      const method = req.method ?? 'GET';
      if (parts[0] !== 'v1') throw new HarnessError(404, 'Not found.');
      const [, resource, id, sub, sub2] = parts;

      if (resource === 'agents') {
        if (!id && method === 'POST') return json(200, harness.agents.create(await readJson(req)));
        if (!id && method === 'GET') return json(200, { data: harness.agents.list() });
        if (id && !sub && method === 'GET') {
          const version = url.searchParams.get('version');
          return json(200, harness.agents.retrieve(id, version ? Number(version) : undefined));
        }
        if (id && !sub && method === 'POST') return json(200, harness.agents.update(id, await readJson(req)));
        if (id && sub === 'archive' && method === 'POST') return json(200, harness.agents.archive(id));
      }

      if (resource === 'environments') {
        if (!id && method === 'POST') return json(200, harness.environments.create(await readJson(req)));
        if (!id && method === 'GET') return json(200, { data: harness.environments.list() });
        if (id && method === 'GET') return json(200, harness.environments.retrieve(id));
      }

      if (resource === 'sessions') {
        if (!id && method === 'POST') return json(200, harness.sessions.create(await readJson(req)));
        if (!id && method === 'GET') return json(200, { data: harness.sessions.list() });
        if (id && !sub && method === 'GET') return json(200, harness.sessions.retrieve(id));
        if (id && !sub && method === 'DELETE') {
          await harness.sessions.delete(id);
          return json(200, { id, type: 'session_deleted' });
        }
        if (id && sub === 'events' && !sub2 && method === 'POST') {
          const body = await readJson(req);
          if (!Array.isArray(body.events)) throw new HarnessError(400, 'Body must be { "events": [...] }.');
          return json(200, { data: harness.sessions.send(id, body.events) });
        }
        if (id && sub === 'events' && !sub2 && method === 'GET') return json(200, { data: harness.sessions.events(id) });
        if (id && sub === 'events' && sub2 === 'stream' && method === 'GET') {
          const write = (event: { type: string }) => res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
          const unsubscribe = harness.sessions.subscribe(id, write);
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
          res.write(': connected\n\n');
          const ping = setInterval(() => res.write(': ping\n\n'), 15_000);
          req.on('close', () => {
            clearInterval(ping);
            unsubscribe();
          });
          return;
        }
      }

      throw new HarnessError(404, 'Not found.');
    } catch (err) {
      const status = err instanceof HarnessError ? err.status : 500;
      if (res.headersSent) return res.end();
      json(status, { error: { type: status === 500 ? 'internal_error' : 'invalid_request_error', message: (err as Error).message } });
    }
  });
}
