import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import type { EnvironmentConfig } from '../types.js';

const execFileAsync = promisify(execFile);
const OUTPUT_CAP = 200_000;

export interface ExecResult {
  output: string;
  exit_code: number;
}

/** Where a session's shell commands run. */
export interface Sandbox {
  /** True when commands are isolated from the host. */
  readonly isolated: boolean;
  exec(command: string, opts: { timeoutMs: number; signal: AbortSignal }): Promise<ExecResult>;
  dispose(): Promise<void>;
}

export function createSandbox(config: EnvironmentConfig, sessionId: string, workspace: string): Sandbox {
  return config.type === 'docker'
    ? new DockerSandbox(sessionId, workspace, config.image ?? 'node:24-bookworm', config.networking ?? 'unrestricted')
    : new LocalSandbox(workspace);
}

function run(file: string, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs: number; signal: AbortSignal }): Promise<ExecResult> {
  return new Promise((resolve) => {
    const child = spawn(file, args, { cwd: opts.cwd, env: opts.env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    let note = '';
    const collect = (chunk: Buffer) => {
      if (output.length < OUTPUT_CAP) output += chunk.toString();
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    // The child leads its own process group, so this also ends what it spawned.
    const kill = () => {
      try {
        process.kill(-child.pid!, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    };
    const timer = setTimeout(() => {
      note = `\n[timed out after ${Math.round(opts.timeoutMs / 1000)}s]`;
      kill();
    }, opts.timeoutMs);
    const onAbort = () => {
      note = '\n[interrupted]';
      kill();
    };
    if (opts.signal.aborted) onAbort();
    else opts.signal.addEventListener('abort', onAbort, { once: true });
    const finish = (text: string, code: number) => {
      clearTimeout(timer);
      opts.signal.removeEventListener('abort', onAbort);
      resolve({ output: text, exit_code: code });
    };
    child.on('error', (err) => finish(String(err), 127));
    child.on('close', (code) => finish(output + note, code ?? 137));
  });
}

/** Runs commands on this machine, in the workspace directory. Not isolated. */
export class LocalSandbox implements Sandbox {
  readonly isolated = false;
  constructor(private workspace: string) {}

  exec(command: string, opts: { timeoutMs: number; signal: AbortSignal }): Promise<ExecResult> {
    // The harness's own credentials stay out of the commands the model runs.
    const env: NodeJS.ProcessEnv = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (!/KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL/i.test(key)) env[key] = value;
    }
    return run('bash', ['-c', command], { cwd: this.workspace, env, ...opts });
  }

  async dispose(): Promise<void> {}
}

/** One long-lived container per session, with the workspace mounted at /workspace. */
export class DockerSandbox implements Sandbox {
  readonly isolated = true;
  private name: string;
  private started?: Promise<void>;

  constructor(sessionId: string, private workspace: string, private image: string, private networking: string) {
    this.name = `agentbox-${sessionId.toLowerCase().replace(/[^a-z0-9_.-]/g, '-')}`;
  }

  private async start(): Promise<void> {
    const running = await execFileAsync('docker', ['inspect', '-f', '{{.State.Running}}', this.name]).then(
      (r) => r.stdout.trim() === 'true',
      () => false,
    );
    if (running) return;
    await execFileAsync('docker', ['rm', '-f', this.name]).catch(() => {});
    await execFileAsync('docker', [
      'run', '-d', '--name', this.name,
      '-v', `${this.workspace}:/workspace`, '-w', '/workspace',
      ...(this.networking === 'none' ? ['--network', 'none'] : []),
      this.image, 'sleep', 'infinity',
    ]);
  }

  async exec(command: string, opts: { timeoutMs: number; signal: AbortSignal }): Promise<ExecResult> {
    try {
      await (this.started ??= this.start());
    } catch (err) {
      this.started = undefined;
      return { output: `Could not start the sandbox container: ${(err as Error).message}`, exit_code: 125 };
    }
    // `timeout` ends the command inside the container; killing `docker exec` alone would not.
    const seconds = String(Math.ceil(opts.timeoutMs / 1000));
    return run('docker', ['exec', '-w', '/workspace', this.name, 'timeout', '-k', '2', seconds, 'bash', '-c', command], {
      ...opts,
      timeoutMs: opts.timeoutMs + 5000,
    });
  }

  async dispose(): Promise<void> {
    if (!this.started) return;
    this.started = undefined;
    await execFileAsync('docker', ['rm', '-f', this.name]).catch(() => {});
  }
}
