/** Small helpers shared by the harnesses that start processes. */

/** Variables that mark "running inside Claude Code"; a nested CLI must not inherit them. */
const STRIP_ENV = ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SSE_PORT'];
export const childEnv = (extra: Record<string, string> = {}) => {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  for (const k of STRIP_ENV) delete env[k];
  return env;
};
export const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}\n… [${s.length - n} more characters]` : s);
