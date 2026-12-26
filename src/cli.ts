import { loadConfig, validateConfig, type GatewayConfig } from './config.js';
import { GatewayStore } from './store.js';
import { OrcaOrchestrator } from './orca/orchestrator.js';
import { NullAdapter, type GroupInfo, type WhatsAppAdapter } from './whatsapp/adapter.js';
import { processOutbox } from './outbox.js';
import { DmLoop } from './dmLoop.js';
import { DIGEST_WATERMARK_KEY, GroupIngest, buildDigestForWindow, recordAdapterStatus, uptimeGapInWindow, writeDigest } from './groups.js';
import { log } from './logger.js';
import { ReplyGroupContext } from './groupReply.js';
import { mkdir } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { peekWaVersion, authDirSizeBytes, chmodSecretFiles, createBaileysAdapter, hasCredsFor, listAuthFiles, loadPairingAuth, makePairingSocket, prepareAuthDir, readSessionState, sessionStateRefusal } from './whatsapp/baileysClient.js';
import { formatWaVersion } from './whatsapp/waVersion.js';
import { pairingTimeoutFrom, runPairing, validatePairingCode } from './whatsapp/pair.js';
import { acquireSessionLock, type SessionLock } from './whatsapp/sessionLock.js';
import { checkLinkGate, describeLastLinkAttempt, describeLinkQuota, DEFAULT_LINK_COOLDOWN_MS, DEFAULT_LINK_MAX_ATTEMPTS_PER_DAY, linkPolicyFrom, linkQuota, readLinkAttempts, writeLinkAttempts, type LinkPolicy } from './whatsapp/linkAttempts.js';
import { DiagLog } from './diagLog.js';
import { buildDiagnosis } from './diagnose.js';
import { describeBotCheck } from './doctorBot.js';
import { GatewayStatusFile, STATUS_INTERVAL_MS, type StopCause } from './gatewayStatus.js';
import { runWatch } from './watchdog.js';

// Takes the single-process session lock for commands that open a WhatsApp
// connection. Returns null (after printing why) when another process holds it.
async function lockSession(config: GatewayConfig, command: string): Promise<SessionLock | null> {
  await prepareAuthDir(config.authDir);
  if (command !== 'link') {
    // Never let run/groups/send-brief connect without a completed pairing: Baileys would register.
    const refusal = sessionStateRefusal(await readSessionState(config.authDir), command);
    if (refusal) { process.stderr.write(`${refusal}\n`); return null; }
  }
  try { return await acquireSessionLock(config.authDir, command); } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return null;
  }
}

function selectAdapter(config: GatewayConfig): WhatsAppAdapter {
  if (config.adapter === 'baileys') return createBaileysAdapter(config);
  return new NullAdapter();
}

async function runLink(config: GatewayConfig, argv: string[]): Promise<number> {
  if (config.adapter !== 'baileys') {
    process.stderr.write('link requires WHATSAPP_ADAPTER=baileys. Set it in your environment before pairing.\n');
    return 2;
  }
  if (config.ownerJids.length === 0) {
    process.stderr.write('link requires OWNER_JIDS to be configured; refusing to link without an owner allowlist.\n');
    return 2;
  }
  let pairingCode: string | undefined;
  const flagIndex = argv.indexOf('--pairing-code');
  if (flagIndex !== -1) {
    try { pairingCode = validatePairingCode(argv[flagIndex + 1]); } catch (error) { process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`); return 2; }
    if (pairingCode === undefined) { process.stderr.write('--pairing-code requires a value\n'); return 2; }
  }
  let timeoutMs: number;
  let policy: LinkPolicy;
  try { timeoutMs = pairingTimeoutFrom(process.env); policy = linkPolicyFrom(process.env); } catch (error) { process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`); return 2; }

  const diag = new DiagLog(config.dataDir);
  const lock = await lockSession(config, 'link');
  if (!lock) return 1;
  try {
    const attempts = await readLinkAttempts(config.dataDir);
    const gate = checkLinkGate(attempts, policy, new Date());
    if (!gate.allowed) {
      diag.record({ stage: 'link_outcome', outcome: 'refused_by_guard' });
      process.stderr.write(`Refusing to start another link attempt: ${gate.reason}. Try again after ${gate.retryAt.toISOString()}. Repeated pairing requests can get the number restricted.\n`);
      return 1;
    }
    const attempt = { at: new Date().toISOString(), mode: pairingCode ? 'code' as const : 'qr' as const };
    attempts.push(attempt);
    await writeLinkAttempts(config.dataDir, attempts);
    diag.record({ stage: 'link_started', mode: attempt.mode });
    const code = await runLinkAttempt(config, timeoutMs, pairingCode, (outcome) => { Object.assign(attempt, { outcome }); }, diag);
    const wa = peekWaVersion();
    diag.record({ stage: 'link_outcome', mode: attempt.mode, outcome: (attempt as { outcome?: string }).outcome ?? 'unknown', ...(wa ? { waVersion: formatWaVersion(wa.version), waVersionSource: wa.source } : {}) });
    await writeLinkAttempts(config.dataDir, attempts).catch(() => {});
    return code;
  } finally {
    await lock.release();
  }
}

async function runLinkAttempt(config: GatewayConfig, timeoutMs: number, pairingCode: string | undefined, record: (outcome: string) => void, diag: DiagLog): Promise<number> {
  process.stdout.write(`Pairing WhatsApp for the gateway using session dir: ${config.authDir}\n`);
  process.stdout.write('Use a dedicated number.\n');
  if (pairingCode) process.stdout.write('Requesting a pairing code for the given number...\n');
  else process.stdout.write('Scan the QR below from WhatsApp > Linked Devices > Link a device.\n');

  const controller = new AbortController();
  const onSignal = (): void => { controller.abort(); };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  try {
    const { state, saveCreds } = await loadPairingAuth(config.authDir);
    const outcome = await runPairing({
      createSocket: () => makePairingSocket(state),
      saveCreds,
      getCreds: () => state.creds,
      timeoutMs,
      signal: controller.signal,
      diag: (event) => diag.record(event),
      ...(pairingCode ? { pairingCode } : {}),
    });
    record(outcome.kind);
    if (outcome.kind === 'linked') {
      await chmodSecretFiles(config.authDir).catch(() => {});
      process.stdout.write(`Linked. Session saved under ${config.authDir} (owner-only permissions).\n`);
      return 0;
    }
    await chmodSecretFiles(config.authDir).catch(() => {});
    if (outcome.kind === 'cancelled') {
      process.stderr.write('Pairing cancelled. The device was not linked.\n');
      return 130;
    }
    if (outcome.kind === 'timeout') {
      process.stderr.write(`Pairing timed out after ${Math.round(timeoutMs / 1000)}s. Re-run link to try again.\n`);
      return 1;
    }
    process.stderr.write(`${outcome.message}\n`);
    return 1;
  } finally {
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
  }
}

// Exit codes: 0 ok, 1 runtime failure (e.g. database unusable), 2 invalid configuration.
export const EXIT_DOCTOR_DB_FAILED = 1;

export async function runDoctor(config: GatewayConfig, orca?: Pick<OrcaOrchestrator, 'listBots'>): Promise<number> {
  let status = 'unavailable';
  try { const { stdout } = await import('node:child_process').then(({ execFileSync }) => ({ stdout: execFileSync(config.orcaCliPath, ['--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }) })); status = stdout.trim() || 'available'; } catch {}
  const botLine = await describeBotCheck(orca ?? (status === 'unavailable' ? null : new OrcaOrchestrator(config.orcaCliPath, config.orcaTimeoutMs)), config.botName);
  const terminal = process.env.ORCA_TERMINAL_HANDLE ? 'present' : 'missing';
  let watermark: string | null | undefined;
  let pendingDm: { n: number | string } = { n: 'n/a' };
  let outboxSent: { n: number | string } = { n: 'n/a' };
  let outboxFailed: { n: number | string } = { n: 'n/a' };
  let dbFailed = false;
  try {
    await mkdir(config.dataDir, { recursive: true, mode: 0o700 });
    const store = new GatewayStore(`${config.dataDir}/gateway.db`);
    try {
      watermark = store.getMeta(DIGEST_WATERMARK_KEY);
      pendingDm = store.db.prepare("SELECT count(*) AS n FROM inbound_dm WHERE status IN ('new','queued')").get() as { n: number };
      outboxSent = store.db.prepare("SELECT count(*) AS n FROM outbox WHERE state='sent'").get() as { n: number };
      outboxFailed = store.db.prepare("SELECT count(*) AS n FROM outbox WHERE state IN ('failed','claimed')").get() as { n: number };
    } finally { store.close(); }
  } catch (error) {
    const reason = error instanceof Error ? error.message.split('\n')[0] : 'unknown error';
    process.stderr.write(`Doctor: Database: FAILED (cannot open or read ${config.dataDir}/gateway.db: ${reason}). Check that DATA_DIR is writable and the file is a valid database; do not delete it without a backup.\n`);
    dbFailed = true;
  }
  const authFiles = await listAuthFiles(config.authDir);
  const authPresent = await hasCredsFor(config.authDir, config.ownerJids);
  const sessionState = await readSessionState(config.authDir);
  const authSize = await authDirSizeBytes(config.authDir);
  let briefTarget = 'disabled';
  try {
    const { resolveBriefTarget } = await import('./outbox.js');
    const r = resolveBriefTarget(config.briefRecipient, config.briefGroupAllowlist, config.groups.map((g) => g.jid));
    briefTarget = r.ok ? (r.jid.endsWith('@g.us') ? 'group (allowlisted)' : 'dm') : r.reason;
  } catch { /* invalid recipient already reported by validateConfig */ }
  let waVersionLine = 'n/a (mock adapter)';
  if (config.adapter === 'baileys') {
    try {
      const { resolveWaVersion, formatWaVersion } = await import('./whatsapp/waVersion.js');
      const v = await resolveWaVersion();
      waVersionLine = `${formatWaVersion(v.version)} (${v.source}${v.reason ? `, fallback: ${v.reason}` : ''})`;
    } catch (error) { waVersionLine = `INVALID (${error instanceof Error ? error.message : 'error'})`; }
  }
  process.stdout.write('Doctor\n');
  process.stdout.write(`Adapter: ${config.adapter}\n`);
  process.stdout.write(`WhatsApp Web version: ${waVersionLine}\n`);
  process.stdout.write(`Orca CLI: ${status}\n`);
  process.stdout.write(`Orca bot ${JSON.stringify(config.botName)}: ${botLine}\n`);
  process.stdout.write(`Orca terminal handle: ${terminal}\n`);
  process.stdout.write(dbFailed ? 'Database: FAILED (see stderr)\n' : 'Database: writable\n');
  process.stdout.write(`Owner allowlist: ${config.ownerJids.length} configured\n`);
  process.stdout.write(`Group allowlist: ${config.groups.length} configured\n`);
  process.stdout.write(`Brief destination: ${briefTarget}\n`);
  process.stdout.write(`Brief group allowlist: ${config.briefGroupAllowlist.length} configured\n`);
  process.stdout.write(`Group mention replies: ${config.groupReplyAllowlist.length === 0 ? 'off' : `on for ${config.groupReplyAllowlist.length} group(s), owner mentions only, max ${config.groupReplyMaxPerWindow} per group per 10 min`}\n`);
  if (config.groupReplyAllowlist.length > 0) {
    const groupBot = config.groupReplyBotName || config.botName;
    if (groupBot === config.botName) process.stdout.write('Group reply bot: same as BOT_NAME (it sees owner DMs; use a dedicated GROUP_REPLY_BOT_NAME for any group other than the owner-only assistant group)\n');
    else process.stdout.write(`Group reply bot ${JSON.stringify(groupBot)}: ${await describeBotCheck(status === 'unavailable' ? null : (orca ?? new OrcaOrchestrator(config.orcaCliPath, config.orcaTimeoutMs)), groupBot)}\n`);
  }
  process.stdout.write(`Reply groups in the digest: ${config.digestReplyGroups?.length ? `${config.digestReplyGroups.length} (their text reaches the brief)` : 'none'}\n`);
  process.stdout.write(`Watchdog auto-start: ${config.watchdogAutoStart ? 'on' : 'off'}\n`);
  process.stdout.write(`Digest watermark: ${watermark ?? 'none'}\n`);
  process.stdout.write(`Pending DM rows: ${pendingDm.n}\n`);
  process.stdout.write(`Outbox briefs sent: ${outboxSent.n}\n`);
  process.stdout.write(`Outbox briefs failed/claimed (not resent automatically): ${outboxFailed.n}\n`);
  process.stdout.write(`Auth dir: ${config.authDir} (${authFiles.length} files, ${authSize} bytes)\n`);
  process.stdout.write(`Session creds: ${sessionState === 'paired' ? 'paired' : sessionState === 'half_paired' ? 'interrupted pairing (not linked)' : 'none'}\n`);
  const attempts = await readLinkAttempts(config.dataDir);
  let policy: LinkPolicy = { maxPerDay: DEFAULT_LINK_MAX_ATTEMPTS_PER_DAY, cooldownMs: DEFAULT_LINK_COOLDOWN_MS };
  try { policy = linkPolicyFrom(process.env); } catch { /* invalid env is reported by link itself */ }
  process.stdout.write(`Last link attempt: ${describeLastLinkAttempt(attempts)}\n`);
  process.stdout.write(`Link attempts: ${describeLinkQuota(linkQuota(attempts, policy, new Date()))}\n`);
  process.stdout.write(`Owner key material: ${authPresent ? 'present' : 'not yet (appears after the first owner DM exchange)'}\n`);
  if (config.adapter === 'baileys' && config.ownerJids.length === 0) process.stdout.write('Adapter config: INVALID (baileys requires OWNER_JIDS)\n');
  return dbFailed ? EXIT_DOCTOR_DB_FAILED : 0;
}

// Owner-pasteable, metadata-only summary (see src/diagnose.ts). Read-only: never
// touches the session lock or opens a connection.
async function runDiagnose(config: GatewayConfig): Promise<number> {
  let policy: LinkPolicy = { maxPerDay: DEFAULT_LINK_MAX_ATTEMPTS_PER_DAY, cooldownMs: DEFAULT_LINK_COOLDOWN_MS };
  try { policy = linkPolicyFrom(process.env); } catch { /* fall back to defaults */ }
  process.stdout.write(buildDiagnosis({
    now: new Date(), adapter: config.adapter, sessionState: await readSessionState(config.authDir),
    attempts: await readLinkAttempts(config.dataDir), policy, events: new DiagLog(config.dataDir).read(),
  }));
  return 0;
}

// Reads joined groups via the adapter's read-only group listing. The mock adapter
// has none. Baileys opens the already-linked session socket and asks the existing
// client for group metadata; this never pairs or writes new credentials.
async function runGroups(config: GatewayConfig, argv: string[]): Promise<number> {
  const wantJson = argv.includes('--json');
  if (config.adapter !== 'baileys') {
    if (wantJson) process.stdout.write(`${JSON.stringify({ adapter: config.adapter, groups: [] })}\n`);
    else process.stdout.write('No groups (mock adapter, WhatsApp disabled).\n');
    return 0;
  }
  const lock = await lockSession(config, 'groups');
  if (!lock) return 1;
  const adapter = createBaileysAdapter(config);
  try {
    await adapter.connect();
    // connect() resolves at first connection event; group metadata needs the open socket.
    const deadline = Date.now() + 15000;
    let groups: GroupInfo[] = [];
    let lastError: unknown;
    for (;;) {
      try { groups = await adapter.listGroups?.() ?? []; lastError = undefined; break; } catch (error) {
        lastError = error;
        if (Date.now() >= deadline) break;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
    if (lastError) throw lastError;
    if (wantJson) process.stdout.write(`${JSON.stringify({ adapter: 'baileys', groups })}\n`);
    else if (groups.length === 0) process.stdout.write('No joined groups found.\n');
    else for (const g of groups) process.stdout.write(`${g.jid}\t${g.subject}\n`);
    return 0;
  } catch (error) {
    process.stderr.write(`groups failed: ${error instanceof Error ? error.message : 'unknown error'}\n`);
    return 1;
  } finally {
    await adapter.disconnect().catch(() => {});
    await lock.release();
  }
}

async function runDigest(config: GatewayConfig, argv: string[]): Promise<number> {
  const wantJson = argv.includes('--json');
  const store = new GatewayStore(`${config.dataDir}/gateway.db`);
  try {
    let digestHours = config.digestHours;
    const idx = argv.indexOf('--hours');
    if (idx !== -1) {
      const n = Number(argv[idx + 1]);
      if (!Number.isFinite(n) || n <= 0) { process.stderr.write('--hours expects a positive number\n'); return 2; }
      digestHours = n;
    }
    const now = new Date();
    const start = new Date(now.getTime() - digestHours * 60 * 60 * 1000);
    const record = buildDigestForWindow(store, config, { now, digestHours, gapDetected: uptimeGapInWindow(store, start) });
    await writeDigest(record);
    if (wantJson) process.stdout.write(`${JSON.stringify({ filePath: record.filePath, date: record.date, start: record.start, end: record.end, rows: record.messageCount, gapDetected: record.gapDetected, truncated: record.truncated })}\n`);
    else process.stdout.write(`${record.filePath}\n`);
    return 0;
  } finally {
    store.close();
  }
}

async function runSendBrief(config: GatewayConfig): Promise<number> {
  const lock = config.adapter === 'baileys' ? await lockSession(config, 'send-brief') : undefined;
  if (lock === null) return 1;
  const store = new GatewayStore(`${config.dataDir}/gateway.db`);
  try {
    const adapter = selectAdapter(config);
    if (config.adapter === 'baileys') {
      adapter.configureBriefSends?.(config.briefGroupAllowlist);
      await adapter.connect();
    }
    const result = await processOutbox({
      dir: config.outboxDir, recipient: config.briefRecipient, briefGroupAllowlist: config.briefGroupAllowlist, monitoredGroups: config.groups.map((g) => g.jid),
      maxAgeHours: config.briefMaxAgeHours, timezone: config.timezone, adapter, store,
    });
    process.stdout.write(`${JSON.stringify(result)}\n`);
    try { await adapter.disconnect(); } catch { /* best effort */ }
    return 0;
  } finally {
    store.close();
    await lock?.release();
  }
}

// `run` exit code when WhatsApp must not be reconnected automatically.
export const EXIT_HALTED = 3;

async function runGateway(config: GatewayConfig): Promise<number> {
  const adapter = selectAdapter(config);
  if (config.adapter === 'baileys') {
    if (config.ownerJids.length === 0) { process.stderr.write('WHATSAPP_ADAPTER=baileys requires OWNER_JIDS; refusing to start.\n'); return 2; }
    process.stdout.write('WhatsApp adapter: baileys (explicit opt-in). Text only; monitored groups read-only; brief only to BRIEF_RECIPIENT.\n');
  }
  const lock = config.adapter === 'baileys' ? await lockSession(config, 'run') : undefined;
  if (lock === null) return 1;
  // Anything that throws after the lock is taken must release it and exit cleanly,
  // never leave an unhandled rejection with the lock held.
  try {
    return await runGatewayLocked(config, adapter, lock);
  } catch (error) {
    process.stderr.write(`run failed: ${error instanceof Error ? error.message : 'unknown error'}\n`);
    await adapter.disconnect().catch(() => {});
    await lock?.release();
    return adapter.haltReason?.() ? EXIT_HALTED : 1;
  }
}

async function runGatewayLocked(config: GatewayConfig, adapter: WhatsAppAdapter, lock: SessionLock | undefined): Promise<number> {
  adapter.configureBriefSends?.(config.briefGroupAllowlist);
  const status = new GatewayStatusFile(config.dataDir);
  const statusTimer = setInterval(() => status.heartbeat(), STATUS_INTERVAL_MS);
  statusTimer.unref?.();
  const store = new GatewayStore(`${config.dataDir}/gateway.db`);
  const orchestrator = new OrcaOrchestrator(config.orcaCliPath, config.orcaTimeoutMs);
  const dm = new DmLoop({ config, store, adapter, orchestrator, diag: new DiagLog(config.dataDir) });
  const group = new GroupIngest(config, store);
  const replyContext = new ReplyGroupContext(config, store);
  let stopping = false;
  let outboxTimer: ReturnType<typeof setInterval> | null = null;
  let digestTimer: ReturnType<typeof setInterval> | null = null;
  let stopSweeper: (() => void) | null = null;

  const stop = async (cause: StopCause): Promise<void> => {
    if (stopping) return;
    stopping = true;
    clearInterval(statusTimer);
    status.stopped(cause);
    if (outboxTimer) clearInterval(outboxTimer);
    if (digestTimer) clearInterval(digestTimer);
    stopSweeper?.();
    log('gateway_stopping', {});
    await dm.idle().catch(() => {});
    await adapter.disconnect().catch(() => {});
    store.close();
    await lock?.release();
  };

  adapter.onStatus((s) => {
    status.onAdapterStatus(s, adapter.haltReason?.());
    recordAdapterStatus(store, s);
    log('adapter_status', { adapter: config.adapter, state: s });
    if (s === 'halted') {
      // Fatal close (logged out / rejected / replaced), unlinked session or reconnect cap:
      // exit with a dedicated code so a supervisor can be told not to restart; the watchdog never does (docs/operations.md).
      process.stderr.write('WhatsApp connection halted and will not be retried automatically. Check the logs (whatsapp_halted) before restarting.\n');
      void stop('error').then(() => process.exit(EXIT_HALTED));
    }
  });
  adapter.onDisconnect((r) => log('adapter_disconnect', { adapter: config.adapter, reason: r }));
  adapter.onDmText((message) => dm.handle(message));
  adapter.onGroupText((message) => group.handle(message));
  // F5 (off unless GROUP_REPLY_ALLOWLIST is set): owner mentions share the DM
  // loop's queue and Orca mailbox; other reply-group text is context data only.
  if (config.groupReplyAllowlist.length > 0) {
    adapter.onGroupMention?.((message) => dm.handleGroupMention(message));
    adapter.onReplyGroupText?.((message) => replyContext.handle(message));
  }

  // Before connect, so a Ctrl-C while connecting is recorded as a stop by hand too.
  process.once('SIGINT', () => { void stop('interrupt').then(() => process.exit(0)); });
  process.once('SIGTERM', () => { void stop('terminate').then(() => process.exit(0)); });

  try {
    await adapter.connect();
  } catch (error) {
    // e.g. creds vanished between the pre-check and connect (adapter halts with not_linked).
    process.stderr.write(`run failed: ${error instanceof Error ? error.message : 'unknown error'}\n`);
    await stop('error');
    return adapter.haltReason?.() ? EXIT_HALTED : 1;
  }
  log('gateway_started', { terminal: process.env.ORCA_TERMINAL_HANDLE ? 'present' : 'missing', adapter: config.adapter });

  // Resume any DM rows left pending by a previous run (bounded queue; duplicates are skipped by store).
  // The follow-up sweeper starts only after connect and after resumePending
  // enqueued the carried-over rows (it also skips while any DM row is still
  // new/queued), so it can never consume the reply of a request that was in
  // flight when the previous run stopped.
  void dm.resumePending()
    .catch((error) => log('dm_resume_failed', { errorKind: error instanceof Error ? error.name : 'unknown' }))
    .then(() => { if (!stopping) stopSweeper = dm.startSweeper(); });

  if (config.briefRecipient) {
    const poll = async (): Promise<void> => {
      try {
        const r = await processOutbox({
          dir: config.outboxDir, recipient: config.briefRecipient, briefGroupAllowlist: config.briefGroupAllowlist, monitoredGroups: config.groups.map((g) => g.jid),
          maxAgeHours: config.briefMaxAgeHours, timezone: config.timezone, adapter, store,
        });
        log('outbox_polled', { sent: r.sent, missed: r.missed, skipped: r.skipped, failed: r.failed });
      } catch (error) {
        log('outbox_poll_failed', { errorKind: error instanceof Error ? error.name : 'unknown' });
      }
    };
    void poll();
    outboxTimer = setInterval(() => { void poll(); }, config.outboxPollMs);
    outboxTimer.unref?.();
  }
  // Periodic read-only digest so a daily automation has a fresh file to read.
  const digestIntervalMs = 60 * 60 * 1000;
  digestTimer = setInterval(() => {
    try {
      const now = new Date();
      const start = new Date(now.getTime() - config.digestHours * 60 * 60 * 1000);
      // persist:false keeps the watermark for the explicit `digest` command; this hourly refresh always covers the last DIGEST_HOURS.
      const record = buildDigestForWindow(store, config, { now, gapDetected: uptimeGapInWindow(store, start), persist: false, ignoreWatermark: true });
      void writeDigest(record).catch((error) => log('digest_write_failed', { errorKind: error instanceof Error ? error.name : 'unknown' }));
    } catch (error) {
      log('digest_build_failed', { errorKind: error instanceof Error ? error.name : 'unknown' });
    }
  }, digestIntervalMs);
  digestTimer.unref?.();

  await new Promise<void>(() => {});
  return 0;
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  let config: GatewayConfig;
  try { config = await loadConfig(); validateConfig(config); } catch (error) { process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`); return 2; }
  const command = argv[0] ?? 'help';
  if (command === 'diagnose') return await runDiagnose(config);
  if (command === 'doctor') return await runDoctor(config);
  if (command === 'link' || command === 'pair') return await runLink(config, argv.slice(1));
  if (command === 'watch') return await runWatch(config, argv.slice(1));
  if (command === 'run') return await runGateway(config);
  if (command === 'digest') return await runDigest(config, argv.slice(1));
  if (command === 'send-brief') return await runSendBrief(config);
  if (command === 'groups') return await runGroups(config, argv.slice(1));
  if (command === 'doctor-orca-contract') { const orca = new OrcaOrchestrator(config.orcaCliPath, config.orcaTimeoutMs); await orca.peek(); return 0; }
  process.stdout.write('Usage: wa-orca-gateway <doctor|diagnose|link|run|watch|digest|send-brief|groups>\n');
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((code) => { if (code !== 0) process.exitCode = code; });
}
