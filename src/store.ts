import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

export function newId(prefix: string): string {
  return `${prefix}_${randomBytes(12).toString('base64url')}`;
}

export const now = () => new Date().toISOString();

/** JSON files under one directory. Small and synchronous on purpose. */
export class Store {
  constructor(readonly dir: string) {
    fs.mkdirSync(dir, { recursive: true });
  }

  path(rel: string): string {
    return path.join(this.dir, rel);
  }

  read<T>(rel: string): T | undefined {
    try {
      return JSON.parse(fs.readFileSync(this.path(rel), 'utf8')) as T;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw err;
    }
  }

  write(rel: string, value: unknown): void {
    const file = this.path(rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
    fs.renameSync(tmp, file);
  }

  append(rel: string, value: unknown): void {
    const file = this.path(rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, JSON.stringify(value) + '\n');
  }

  lines<T>(rel: string): T[] {
    try {
      return fs
        .readFileSync(this.path(rel), 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as T);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }
  }

  list(rel: string): string[] {
    try {
      return fs.readdirSync(this.path(rel));
    } catch {
      return [];
    }
  }

  remove(rel: string): void {
    fs.rmSync(this.path(rel), { recursive: true, force: true });
  }
}
