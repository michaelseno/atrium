const LIMIT_RE = /usage limit|limit reached|hit your .{0,30}limit|rate limit|5-hour limit|weekly limit/i;
const EPOCH_RE = /limit reached\s*\|\s*(\d{9,13})/i;
const TIME_RE = /resets?\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i;

const BACKOFF_MINUTES = [15, 30, 60, 120];

/** Backoff in minutes for the given consecutive-limit level: 15, 30, 60, 120, then 120. */
export function nextBackoff(level: number): number {
  const i = Math.max(0, Math.floor(level));
  return BACKOFF_MINUTES[Math.min(i, BACKOFF_MINUTES.length - 1)] as number;
}

/**
 * Detect a usage-limit message and, when possible, parse its reset time.
 * Time-of-day resets use local time and resolve to the next occurrence after `now`.
 */
export function detectLimit(raw: string, now: Date): { hit: boolean; resetAt: Date | null } {
  if (!LIMIT_RE.test(raw)) return { hit: false, resetAt: null };

  const epoch = EPOCH_RE.exec(raw);
  if (epoch) {
    let n = Number(epoch[1]);
    if (n < 1e11) n *= 1000; // seconds -> ms
    return { hit: true, resetAt: new Date(n) };
  }

  const m = TIME_RE.exec(raw);
  if (m) {
    let hour = Number(m[1]);
    const minute = m[2] ? Number(m[2]) : 0;
    const mer = m[3]?.toLowerCase();
    // Without am/pm or a colon the number is ambiguous; don't guess.
    if (mer || m[2]) {
      if (mer === "pm" && hour < 12) hour += 12;
      if (mer === "am" && hour === 12) hour = 0;
      if (hour <= 23 && minute <= 59) {
        const at = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hour, minute, 0, 0);
        if (at.getTime() <= now.getTime()) at.setDate(at.getDate() + 1);
        return { hit: true, resetAt: at };
      }
    }
  }
  return { hit: true, resetAt: null };
}
