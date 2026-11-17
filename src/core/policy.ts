/**
 * Team-wide controls an admin sets once for every factory on the server.
 *
 * Warp's admin panel is not part of its published API, so the shape here is this project's;
 * what it controls follows what Warp describes:
 *
 *  - harnesses: "Team admins can disable any harness for their workspace. Users on that team
 *    can only start runs with the harnesses that remain enabled."
 *  - models: which models runs may use (allow and deny lists with `*` wildcards).
 *  - commands: Warp's command denylist and allowlist are regular expressions matched against a
 *    shell command. Nobody approves commands in an unattended run, so here a denied command is
 *    blocked, and when an allowlist is set a command must match it to run.
 *  - retention: how long transcripts and evidence are kept after a task ends. A provider's own
 *    retention (zero data retention) is a matter between the operator and the provider.
 */
import { ApiError } from './engine.js';

export interface CommandPolicy {
  /** Regular expressions; a command matching any, anywhere, is blocked. */
  deny: string[];
  /** Regular expressions; when any are set, a command must match one of them in full. */
  allow: string[];
}
export interface TeamPolicy {
  disabledHarnesses: string[];
  /** Model ids with `*` wildcards. Empty: every model. */
  allowedModels: string[];
  deniedModels: string[];
  commands: CommandPolicy;
  /** Days a finished task's transcripts and evidence files are kept. Null: forever. */
  retentionDays: number | null;
}

export const DEFAULT_POLICY: TeamPolicy = { disabledHarnesses: [], allowedModels: [], deniedModels: [], commands: { deny: [], allow: [] }, retentionDays: null };

const strings = (v: unknown, what: string): string[] => {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string' || !x.trim())) throw new ApiError(400, 'invalid_request', `\`${what}\` must be a list of non-empty strings`);
  return [...new Set(v.map((x: string) => x.trim()))];
};

/** Validates what an admin sent and fills in what they left out from `base`. */
export function parsePolicy(body: Record<string, any>, base: TeamPolicy): TeamPolicy {
  const commands = body.commands === undefined ? base.commands : { deny: strings(body.commands?.deny, 'commands.deny'), allow: strings(body.commands?.allow, 'commands.allow') };
  for (const re of [...commands.deny, ...commands.allow]) {
    try {
      new RegExp(re);
    } catch (e) {
      throw new ApiError(400, 'invalid_request', `"${re}" is not a valid regular expression: ${(e as Error).message}`);
    }
  }
  const days = body.retention_days === undefined ? base.retentionDays : body.retention_days;
  if (days !== null && (!Number.isFinite(days) || days < 0)) throw new ApiError(400, 'invalid_request', '`retention_days` must be a number of days, or null to keep everything');
  return {
    disabledHarnesses: body.disabled_harnesses === undefined ? base.disabledHarnesses : strings(body.disabled_harnesses, 'disabled_harnesses'),
    allowedModels: body.allowed_models === undefined ? base.allowedModels : strings(body.allowed_models, 'allowed_models'),
    deniedModels: body.denied_models === undefined ? base.deniedModels : strings(body.denied_models, 'denied_models'),
    commands, retentionDays: days,
  };
}

const glob = (pattern: string) => new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`);
export const modelAllowed = (p: TeamPolicy, model: string) => !p.deniedModels.some((m) => glob(m).test(model)) && (!p.allowedModels.length || p.allowedModels.some((m) => glob(m).test(model)));

/** Why a shell command may not run, or undefined when it may. */
export function commandBlocked(p: CommandPolicy, command: string): string | undefined {
  const denied = p.deny.find((re) => new RegExp(re).test(command));
  if (denied) return `Blocked by the team's command denylist (${denied}). Do not try to get around it; if the task cannot be done without this command, say so in your report.`;
  if (p.allow.length && !p.allow.some((re) => new RegExp(`^(?:${re})$`).test(command))) return 'Blocked: the team only allows commands that match its allowlist. If the task cannot be done within it, say so in your report.';
  return undefined;
}

export const hasCommandPolicy = (p: CommandPolicy | undefined): p is CommandPolicy => !!p && (p.deny.length > 0 || p.allow.length > 0);

/**
 * The same check as a Claude Code `PreToolUse` hook for the Bash tool: it reads the tool call
 * on stdin and exits 2 (which blocks the call and shows the agent why) when the command is not
 * allowed. The policy travels in the command line, where the agent cannot edit it.
 */
export function claudeSettings(p: CommandPolicy): { hooks: { PreToolUse: { matcher: string; hooks: { type: 'command'; command: string }[] }[] } } {
  const script =
    'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const p=JSON.parse(Buffer.from(process.argv[1],"base64").toString());const c=String((JSON.parse(s).tool_input||{}).command||"");' +
    'const d=p.deny.find(r=>new RegExp(r).test(c));if(d){console.error("Blocked by the team\\u0027s command denylist ("+d+"). Do not try to get around it.");process.exit(2)}' +
    'if(p.allow.length&&!p.allow.some(r=>new RegExp("^(?:"+r+")$").test(c))){console.error("Blocked: the team only allows commands that match its allowlist.");process.exit(2)}})';
  return { hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: `node -e '${script}' ${Buffer.from(JSON.stringify(p)).toString('base64')}` }] }] } };
}
