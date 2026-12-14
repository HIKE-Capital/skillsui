import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { AgentInfo } from '../../shared/types.js';
import { enginePackageDir } from '../paths.js';

/**
 * Upstream agents Skillsui does not offer. The table itself comes from the
 * engine at runtime (`getSupportedAgents()`), so an engine upgrade needs no
 * re-sync of a vendored copy — only this list is ours.
 *
 * - astrbot, warp: generic-directory false positives
 * - eve: irregular project-scoped rule
 * - gemini-cli: abandoned upstream (antigravity remains)
 * - zencoder, zenflow: duplicate each other's detection
 * - openclaw: product decision
 *
 * WorkBuddy (CodeBuddy's Tencent sibling, `~/.workbuddy`) has no upstream row
 * either and is not expected to get one: vercel-labs/skills#1354 was closed
 * unmerged, with agents directed to read the shared `.agents/skills` directory
 * instead. If WorkBuddy reads that path, the shared-directory option covers it.
 */
const HIDDEN_AGENTS = new Set([
  'astrbot',
  'eve',
  'gemini-cli',
  'openclaw',
  'warp',
  'zencoder',
  'zenflow',
]);

type EngineApi = typeof import('skills');
type EngineAgent = ReturnType<EngineApi['getSupportedAgents']>[number];

let enginePromise: Promise<EngineApi> | null = null;

/**
 * The engine's programmatic API, loaded by path from the bundled engine. The
 * server bundle never embeds it: the portable app ships the engine beside it.
 */
function loadEngine(): Promise<EngineApi> {
  enginePromise ??= import(
    pathToFileURL(join(enginePackageDir(), 'dist', 'index.mjs')).href
  ) as Promise<EngineApi>;
  return enginePromise;
}

let supportedPromise: Promise<readonly EngineAgent[]> | null = null;

function supportedAgents(): Promise<readonly EngineAgent[]> {
  supportedPromise ??= loadEngine().then((engine) => engine.getSupportedAgents());
  return supportedPromise;
}

/** Whether the engine accepts an agent key and Skillsui offers it. */
export async function agentExists(key: string): Promise<boolean> {
  const supported = await supportedAgents();
  return supported.some((agent) => agent.id === key) && !HIDDEN_AGENTS.has(key);
}

/** Display name (as `skills list --json` prints it) to agent key. */
export async function agentKeysByDisplayName(): Promise<Map<string, string>> {
  const supported = await supportedAgents();
  const map = new Map<string, string>();
  for (const agent of supported) map.set(agent.name.toLowerCase(), agent.id);
  return map;
}

export async function listAgents(projectPath: string | null): Promise<AgentInfo[]> {
  const engine = await loadEngine();
  const [supported, detected] = await Promise.all([
    supportedAgents(),
    engine.detectAgents({ cwd: projectPath ?? process.cwd() }),
  ]);
  const detectedKeys = new Set(detected.agents.map((agent) => agent.id));
  return supported
    .filter((agent) => !HIDDEN_AGENTS.has(agent.id))
    .map((agent) => ({
      key: agent.id,
      displayName: agent.name,
      projectDir: agent.projectSkillsDir,
      globalDir: agent.globalSkillsDir,
      universal: agent.universal,
      supportsGlobal: agent.globalSkillsDir !== null,
      detected: detectedKeys.has(agent.id),
    }))
    .sort((a, b) => {
      if (a.detected !== b.detected) return a.detected ? -1 : 1;
      return a.displayName.localeCompare(b.displayName);
    });
}
