import { failureClassOf, type OrcaOrchestrator } from './orca/orchestrator.js';

// Read-only doctor check: is BOT_NAME among the bots `orca bot list` reports?
// Sends nothing and never touches the mailbox. Output names only the safe
// failure class, never CLI output, and never other bots' names.
export async function describeBotCheck(orca: Pick<OrcaOrchestrator, 'listBots'> | null, botName: string): Promise<string> {
  if (!orca) return 'skipped (Orca CLI unavailable)';
  try {
    const { bots, unreachable } = await orca.listBots();
    const label = JSON.stringify(botName);
    const exact = bots.find((b) => b.name === botName);
    if (exact) return exact.paused ? `WARNING: bot ${label} is paused; DMs to it would stall` : 'found';
    if (bots.some((b) => b.name.toLowerCase() === botName.trim().toLowerCase())) return `WARNING: BOT_NAME ${label} differs from a listed bot only by case; it is matched exactly`;
    const note = unreachable > 0 ? ` (${unreachable} paired host(s) unreachable, so it may live there)` : '';
    return `WARNING: BOT_NAME ${label} is not in \`orca bot list\`${note}; DMs would fail with bot_not_found`;
  } catch (error) {
    return `could not check (${failureClassOf(error)})`;
  }
}
