import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';

// Every `pnpm run <name>` / `pnpm <name>` in the docs must be a real package.json script or
// a pnpm command that exists, so copy-pasted commands do not fail with ERR_PNPM_NO_SCRIPT.
const root = join(import.meta.dirname, '..', '..');
// pnpm builtins that are legitimately used in the docs. Not `link` or `doctor`, which are
// builtins that shadow our scripts: those must go through `pnpm run`.
const BUILTINS = new Set(['install', 'add', 'exec', 'run', 'start', 'test']);
const SHADOWED = new Set(['link', 'doctor']); // pnpm builtins that shadow our scripts

test('docs only reference pnpm scripts that exist', async () => {
  const scripts = new Set(Object.keys((JSON.parse(await readFile(join(root, 'package.json'), 'utf8')) as { scripts: Record<string, string> }).scripts));
  const files = ['README.md', 'CONTRIBUTING.md', ...(await readdir(join(root, 'docs'))).filter((f) => f.endsWith('.md')).map((f) => `docs/${f}`)];
  const bad: string[] = [];
  for (const file of files) {
    let fenced = false;
    for (const [i, line] of (await readFile(join(root, file), 'utf8')).split('\n').entries()) {
      if (line.trimStart().startsWith('```')) { fenced = !fenced; continue; }
      // Only commands: fenced blocks and `inline code`. Lines explaining a builtin are exempt.
      const code = fenced ? line : (line.match(/`[^`]+`/g) ?? []).join(' ');
      if (/builtin/.test(line)) continue;
      for (const m of code.matchAll(/\bpnpm\s+(?:run\s+)?(--\s+)?([a-z][\w-]*)?/g)) {
        const viaRun = /pnpm\s+run\b/.test(m[0]);
        const name = m[2];
        if (m[1] || !name) { bad.push(`${file}:${i + 1} ${m[0]}`); continue; } // `pnpm run -- x` / bare `pnpm run`
        if (viaRun ? !scripts.has(name) : !BUILTINS.has(name) && !(scripts.has(name) && !SHADOWED.has(name))) bad.push(`${file}:${i + 1} ${m[0]}`);
      }
    }
  }
  assert.deepEqual(bad, []);
});
