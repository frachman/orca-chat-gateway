import { readFileSync } from 'node:fs';

// Tells a process apart from a later one that got the same pid. Linux only;
// elsewhere this is null and callers fall back to the pid alone.
export interface ProcessIdentity { bootId: string; processStart: string }

export function readProcessIdentity(pid: number): ProcessIdentity | null {
  try {
    const bootId = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    // Field 2 is the command name in parentheses and may contain spaces, so count
    // from the last ')': the start time is field 22, the 20th after it.
    const processStart = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
    return bootId && processStart && /^\d+$/.test(processStart) ? { bootId, processStart } : null;
  } catch { return null; }
}

// False only on proof that the recorded process is gone. Missing information on
// either side (an older lock file, another platform) counts as the same process.
export function isSameProcess(recorded: Partial<ProcessIdentity> | undefined, current: ProcessIdentity | null): boolean {
  if (!recorded?.bootId || !recorded.processStart || !current) return true;
  return recorded.bootId === current.bootId && recorded.processStart === current.processStart;
}
