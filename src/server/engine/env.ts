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

/** A copy of `source` without the agent-environment variables, telemetry off. */
export function engineEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...source };
  for (const key of AGENT_ENV_KEYS) delete env[key];
  env.DISABLE_TELEMETRY = '1';
  env.DO_NOT_TRACK = '1';
  return env;
}

/**
 * Apply the engine environment to this process. Call once at startup, before
 * any engine call: the programmatic API reads `process.env` directly.
 */
export function sanitizeProcessEnv(): void {
  Object.assign(process.env, engineEnv());
}
