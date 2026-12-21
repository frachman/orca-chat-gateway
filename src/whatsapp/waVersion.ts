import { fetchLatestWaWebVersion } from 'baileys';

export type WaVersion = [number, number, number];
export type WaVersionSource = 'override' | 'latest' | 'bundled';
export interface WaVersionResult {
  // undefined means "let Baileys use its bundled default".
  version?: WaVersion;
  source: WaVersionSource;
  // Metadata-only reason when falling back (never a raw error message).
  reason?: 'invalid_override' | 'fetch_failed' | 'timeout' | 'invalid_response';
}

export const WA_VERSION_TIMEOUT_MS = 5000;
export type FetchLatest = (options?: { signal?: AbortSignal }) => Promise<{ version?: unknown }>;

export function formatWaVersion(version: WaVersion | undefined): string {
  return version ? version.join('.') : 'bundled-default';
}

// Accepts "2.3000.1059834868" or "2,3000,1059834868". Throws on anything else.
export function parseWaVersion(raw: string): WaVersion {
  const parts = raw.trim().split(/[.,]/);
  if (parts.length !== 3 || !parts.every((p) => /^\d{1,12}$/.test(p.trim()))) {
    throw new Error('WA_WEB_VERSION must look like 2.3000.1059834868 (three dot-separated integers)');
  }
  return parts.map((p) => Number(p.trim())) as WaVersion;
}

function isWaVersion(value: unknown): value is WaVersion {
  return Array.isArray(value) && value.length === 3 && value.every((n) => Number.isInteger(n) && n >= 0);
}

export interface ResolveWaVersionOptions {
  env?: Record<string, string | undefined>;
  fetchLatest?: FetchLatest;
  timeoutMs?: number;
}

// Never throws and never blocks longer than timeoutMs. An invalid WA_WEB_VERSION is
// ignored (reported as reason invalid_override when falling back).
export async function resolveWaVersion(options: ResolveWaVersionOptions = {}): Promise<WaVersionResult> {
  const env = options.env ?? process.env;
  const override = env.WA_WEB_VERSION?.trim();
  let overrideInvalid = false;
  if (override) {
    try { return { version: parseWaVersion(override), source: 'override' }; } catch { overrideInvalid = true; }
  }

  const fetchLatest = options.fetchLatest ?? (fetchLatestWaWebVersion as unknown as FetchLatest);
  const timeoutMs = options.timeoutMs ?? WA_VERSION_TIMEOUT_MS;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => { controller.abort(); resolve('timeout'); }, timeoutMs);
  });
  try {
    const outcome = await Promise.race([
      fetchLatest({ signal: controller.signal }).then((r) => ({ r }), () => 'failed' as const),
      timeout,
    ]);
    const bad = overrideInvalid ? { reason: 'invalid_override' as const } : {};
    if (outcome === 'timeout') return { source: 'bundled', reason: overrideInvalid ? 'invalid_override' : 'timeout' };
    if (outcome === 'failed') return { source: 'bundled', reason: overrideInvalid ? 'invalid_override' : 'fetch_failed' };
    if (!isWaVersion(outcome.r.version)) return { source: 'bundled', reason: overrideInvalid ? 'invalid_override' : 'invalid_response' };
    return { version: outcome.r.version, source: 'latest', ...bad };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function waVersionLogMeta(result: WaVersionResult): Record<string, string> {
  return {
    waVersion: formatWaVersion(result.version),
    waVersionSource: result.source,
    ...(result.reason ? { waVersionFallbackReason: result.reason } : {}),
  };
}
