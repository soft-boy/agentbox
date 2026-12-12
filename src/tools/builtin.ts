import fs from 'node:fs';
import path from 'node:path';
import { glob } from 'node:fs/promises';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import type { Sandbox } from './sandbox.js';

export interface ToolContext {
  workspace: string;
  sandbox: Sandbox;
  signal: AbortSignal;
}

export interface BuiltinTool {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
  // Inputs are validated against input_schema before run() is called.
  run(input: any, ctx: ToolContext): Promise<string>;
}

const RESULT_CAP = 30_000;
const SKIP_DIRS = new Set(['node_modules', '.git']);

/** Keeps the start and end of long output, which is where the useful part usually is. */
export function truncate(text: string, cap = RESULT_CAP): string {
  if (text.length <= cap) return text;
  const half = Math.floor(cap / 2);
  return `${text.slice(0, half)}\n\n[... ${text.length - cap} characters omitted ...]\n\n${text.slice(-half)}`;
}

/** Resolves a path the model gave and refuses anything outside the workspace, symlinks included. */
export function resolveInWorkspace(workspace: string, given: string): string {
  let p = given;
  if (p === '/workspace' || p.startsWith('/workspace/')) p = '.' + p.slice('/workspace'.length);
  const abs = path.resolve(workspace, p);
  const root = fs.realpathSync(workspace);
  let probe = abs;
  while (!fs.existsSync(probe)) probe = path.dirname(probe);
  const real = fs.realpathSync(probe);
  if (real !== root && !real.startsWith(root + path.sep)) {
    throw new Error(`Path is outside the workspace: ${given}`);
  }
  return abs;
}

function object(properties: Record<string, unknown>, required: string[]): Record<string, unknown> {
  return { type: 'object', properties, required, additionalProperties: false };
}

const bash: BuiltinTool = {
  name: 'bash',
  description:
    'Run a bash command in the workspace directory and return its combined stdout and stderr. Each call is a fresh shell: `cd` and `export` do not carry over.',
  input_schema: object(
    {
      command: { type: 'string', description: 'The command to run.' },
      timeout_seconds: { type: 'number', description: 'Time limit. Default 120, maximum 600.' },
    },
    ['command'],
  ),
  async run(input: { command: string; timeout_seconds?: number }, ctx) {
    const timeoutMs = Math.min(Math.max(input.timeout_seconds ?? 120, 1), 600) * 1000;
    const { output, exit_code } = await ctx.sandbox.exec(input.command, { timeoutMs, signal: ctx.signal });
    const text = truncate(output.trimEnd()) || '(no output)';
    return exit_code === 0 ? text : `${text}\n[exit code ${exit_code}]`;
  },
};

const read: BuiltinTool = {
  name: 'read',
  description: 'Read a text file from the workspace. Returns numbered lines.',
  input_schema: object(
    {
      path: { type: 'string', description: 'File path, relative to the workspace.' },
      offset: { type: 'integer', description: 'First line to return, counted from 1.' },
      limit: { type: 'integer', description: 'Number of lines to return. Default 2000.' },
    },
    ['path'],
  ),
  async run(input: { path: string; offset?: number; limit?: number }, ctx) {
    const lines = fs.readFileSync(resolveInWorkspace(ctx.workspace, input.path), 'utf8').split('\n');
    const start = Math.max((input.offset ?? 1) - 1, 0);
    const slice = lines.slice(start, start + (input.limit ?? 2000));
    const body = slice.map((line, i) => `${start + i + 1}\t${line}`).join('\n');
    const rest = lines.length - (start + slice.length);
    return truncate(body, 100_000) + (rest > 0 ? `\n[${rest} more lines]` : '');
  },
};

const write: BuiltinTool = {
  name: 'write',
  description: 'Create or overwrite a file in the workspace. Parent directories are created.',
  input_schema: object(
    {
      path: { type: 'string', description: 'File path, relative to the workspace.' },
      content: { type: 'string', description: 'The full file content.' },
    },
    ['path', 'content'],
  ),
  async run(input: { path: string; content: string }, ctx) {
    const file = resolveInWorkspace(ctx.workspace, input.path);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, input.content);
    return `Wrote ${Buffer.byteLength(input.content)} bytes to ${input.path}`;
  },
};

const edit: BuiltinTool = {
  name: 'edit',
  description:
    'Replace text in a file. `old_string` must match exactly and occur once, unless `replace_all` is true.',
  input_schema: object(
    {
      path: { type: 'string', description: 'File path, relative to the workspace.' },
      old_string: { type: 'string', description: 'The exact text to replace.' },
      new_string: { type: 'string', description: 'The replacement text.' },
      replace_all: { type: 'boolean', description: 'Replace every occurrence.' },
    },
    ['path', 'old_string', 'new_string'],
  ),
  async run(input: { path: string; old_string: string; new_string: string; replace_all?: boolean }, ctx) {
    const file = resolveInWorkspace(ctx.workspace, input.path);
    const text = fs.readFileSync(file, 'utf8');
    if (!input.old_string) throw new Error('old_string is empty.');
    const count = text.split(input.old_string).length - 1;
    if (count === 0) throw new Error('old_string was not found in the file.');
    if (count > 1 && !input.replace_all) {
      throw new Error(`old_string occurs ${count} times. Add surrounding text to make it unique, or set replace_all.`);
    }
    // split/join replaces literally: no `$` patterns to trip over.
    fs.writeFileSync(file, text.split(input.old_string).join(input.new_string));
    return `Replaced ${input.replace_all ? count : 1} occurrence(s) in ${input.path}`;
  },
};

const globTool: BuiltinTool = {
  name: 'glob',
  description: 'List workspace files matching a glob pattern such as `src/**/*.ts`.',
  input_schema: object(
    {
      pattern: { type: 'string', description: 'The glob pattern.' },
      path: { type: 'string', description: 'Directory to search. Default: the workspace root.' },
    },
    ['pattern'],
  ),
  async run(input: { pattern: string; path?: string }, ctx) {
    const cwd = resolveInWorkspace(ctx.workspace, input.path ?? '.');
    const matches: string[] = [];
    for await (const entry of glob(input.pattern, { cwd })) {
      if (entry.split(path.sep).some((part) => SKIP_DIRS.has(part))) continue;
      resolveInWorkspace(ctx.workspace, path.join(cwd, entry));
      matches.push(entry);
      if (matches.length >= 500) break;
    }
    if (!matches.length) return 'No files matched.';
    return matches.sort().join('\n') + (matches.length >= 500 ? '\n[stopped at 500 matches]' : '');
  },
};

function* walk(dir: string): Generator<string> {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(full);
    else if (entry.isFile()) yield full;
  }
}

const grep: BuiltinTool = {
  name: 'grep',
  description: 'Search workspace files for a regular expression. Returns `file:line: text` for each match.',
  input_schema: object(
    {
      pattern: { type: 'string', description: 'A JavaScript regular expression.' },
      path: { type: 'string', description: 'File or directory to search. Default: the workspace root.' },
      glob: { type: 'string', description: 'Only search files whose path matches this glob, e.g. `**/*.ts`.' },
      ignore_case: { type: 'boolean' },
    },
    ['pattern'],
  ),
  async run(input: { pattern: string; path?: string; glob?: string; ignore_case?: boolean }, ctx) {
    const regex = new RegExp(input.pattern, input.ignore_case ? 'i' : '');
    const base = resolveInWorkspace(ctx.workspace, input.path ?? '.');
    const files = fs.statSync(base).isDirectory() ? walk(base) : [base];
    const out: string[] = [];
    for (const file of files) {
      const rel = path.relative(ctx.workspace, file);
      if (input.glob && !path.matchesGlob(rel, input.glob) && !path.matchesGlob(path.basename(file), input.glob)) continue;
      if (fs.statSync(file).size > 2_000_000) continue;
      const text = fs.readFileSync(file, 'utf8');
      if (text.includes('\0')) continue;
      const lines = text.split('\n');
      for (let i = 0; i < lines.length; i++) {
        if (regex.test(lines[i]!)) out.push(`${rel}:${i + 1}: ${lines[i]!.slice(0, 300)}`);
        if (out.length >= 300) return out.join('\n') + '\n[stopped at 300 matches]';
      }
    }
    return out.length ? out.join('\n') : 'No matches.';
  },
};

function isPrivateAddress(address: string): boolean {
  if (address.includes(':')) {
    const a = address.toLowerCase();
    if (a.startsWith('::ffff:')) return isPrivateAddress(a.slice(7));
    return a === '::1' || a === '::' || a.startsWith('fc') || a.startsWith('fd') || a.startsWith('fe80');
  }
  const [a, b] = address.split('.').map(Number) as [number, number];
  return (
    a === 0 || a === 10 || a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127)
  );
}

/** web_fetch must not become a way to reach this machine or its network. */
async function assertPublic(url: URL): Promise<void> {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('Only http and https URLs can be fetched.');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const addresses = isIP(host) ? [host] : (await lookup(host, { all: true })).map((r) => r.address);
  if (addresses.some(isPrivateAddress)) throw new Error('That address is on a private network and cannot be fetched.');
}

const webFetch: BuiltinTool = {
  name: 'web_fetch',
  description: 'Fetch a public web page or file by URL and return its text. HTML is reduced to readable text.',
  input_schema: object({ url: { type: 'string', description: 'An http or https URL.' } }, ['url']),
  async run(input: { url: string }, ctx) {
    let url = new URL(input.url);
    let response: Response | undefined;
    for (let hop = 0; hop < 6; hop++) {
      await assertPublic(url);
      response = await fetch(url, {
        redirect: 'manual',
        signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(30_000)]),
        headers: { 'user-agent': 'agentbox/0.1' },
      });
      const location = response.headers.get('location');
      if (response.status < 300 || response.status >= 400 || !location) break;
      url = new URL(location, url);
      response = undefined;
    }
    if (!response) throw new Error('Too many redirects.');
    let body = await response.text();
    if ((response.headers.get('content-type') ?? '').includes('html')) {
      body = body
        .replace(/<(script|style|noscript|svg)[\s\S]*?<\/\1>/gi, '')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/[ \t]+/g, ' ')
        .replace(/\s*\n\s*/g, '\n')
        .trim();
    }
    return `HTTP ${response.status} ${url}\n\n${truncate(body, 50_000)}`;
  },
};

export const BUILTIN_TOOLS: BuiltinTool[] = [bash, read, write, edit, globTool, grep, webFetch];
