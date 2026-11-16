import { Cron } from 'croner';

const UNITS: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

/** Parses `@every 1h30m` style descriptors into milliseconds. */
export function parseEvery(expr: string): number | null {
  const m = /^@every\s+(.+)$/.exec(expr.trim());
  if (!m) return null;
  let total = 0;
  let rest = m[1].trim();
  const part = /^(\d+(?:\.\d+)?)(s|m|h|d)/;
  while (rest.length) {
    const p = part.exec(rest);
    if (!p) return null;
    total += Number(p[1]) * UNITS[p[2]];
    rest = rest.slice(p[0].length);
  }
  return total > 0 ? total : null;
}

/** Returns an error message, or null when the schedule expression is valid. */
export function validateCron(expr: string): string | null {
  if (expr.trim().startsWith('@every')) return parseEvery(expr) ? null : `invalid interval "${expr}"`;
  if (!expr.trim().startsWith('@') && expr.trim().split(/\s+/).length !== 5) return 'cron must be a five-field expression or a descriptor such as @daily or @every 1h';
  try {
    new Cron(expr, { timezone: 'UTC', paused: true });
    return null;
  } catch (e) {
    return `invalid cron "${expr}": ${(e as Error).message}`;
  }
}

/** Next time (UTC) the schedule fires strictly after `from`. */
export function nextFire(expr: string, from: Date): Date | null {
  const every = parseEvery(expr);
  if (every) return new Date(from.getTime() + every);
  try {
    return new Cron(expr, { timezone: 'UTC', paused: true }).nextRun(from);
  } catch {
    return null;
  }
}
