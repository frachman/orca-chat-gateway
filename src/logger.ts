export type LogMeta = Record<string, string | number | boolean | undefined>;
export function log(event: string, meta: LogMeta = {}): void {
  // Never accept content fields; callers provide identifiers and states only.
  const safe = Object.fromEntries(Object.entries(meta).filter(([key]) => !/(body|text|token|secret|content|message)/i.test(key)));
  process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), event, ...safe })}\n`);
}
