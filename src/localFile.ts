import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

// Atomic owner-only write: a reader sees the old file or the new one, never half.
// `wx` refuses a pre-existing temp path, so a planted symlink is never followed.
export function writeLocalFile(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${process.pid}.tmp`;
  try { unlinkSync(temp); } catch { /* usually absent */ }
  try {
    writeFileSync(temp, content, { mode: 0o600, flag: 'wx' });
    renameSync(temp, path);
  } catch (error) {
    try { unlinkSync(temp); } catch { /* usually absent */ }
    throw error;
  }
}

// undefined = missing. Any other read error throws.
export function readLocalFile(path: string): string | undefined {
  try { return readFileSync(path, 'utf8'); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}
