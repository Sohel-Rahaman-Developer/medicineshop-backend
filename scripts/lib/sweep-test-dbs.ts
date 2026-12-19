/* eslint-disable security/detect-non-literal-fs-filename -- only the temp folder's own mongo-mem-* test databases */
import { readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const STALE_MS = 12 * 60 * 60 * 1000;

/** Test databases left by killed runs (Windows can't clean up on kill): gone when older than 12 hours; one still in use stays. */
export function sweepTestDbs(dir = tmpdir(), now = Date.now()): string[] {
  const gone: string[] = [];
  for (const name of readdirSync(dir)) {
    if (!name.startsWith('mongo-mem-')) continue;
    const path = join(dir, name);
    try {
      if (now - statSync(path).mtimeMs < STALE_MS) continue;
      rmSync(path, { recursive: true });
      gone.push(name);
    } catch {
      // Held by a running mongod: the next run tries again.
    }
  }
  return gone;
}
