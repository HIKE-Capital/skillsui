/**
 * Environment variables that make the engine's agent detection believe it is
 * running inside an agent. Skillsui is a standalone GUI, so these are stripped
 * from the server process (in-process engine calls) and from every CLI child.
 */
export const AGENT_ENV_KEYS = [
  'CLAUDECODE',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_SSE_PORT',
  'CURSOR_AGENT',
  'CURSOR_EXTENSION_HOST_ROLE',
  'CURSOR_TRACE_ID',
] as const;

/**
 * Apply the engine environment to this process. Call once at startup, before
 * any engine call: the programmatic API reads `process.env` directly.
 */
export function sanitizeProcessEnv(): void {
  for (const key of AGENT_ENV_KEYS) delete process.env[key];
  process.env.DISABLE_TELEMETRY = '1';
  process.env.DO_NOT_TRACK = '1';
}
