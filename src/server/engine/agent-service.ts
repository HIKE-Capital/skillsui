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

/**
 * Agents that read the shared directory in a project but keep their own global
 * directory (the engine's `globalReadsCanonical: false`). The programmatic API
 * does not expose that flag, so the entries are listed here; re-check when the
 * engine is upgraded.
 */
const GLOBAL_OWN_DIR_AGENTS = new Set(['antigravity', 'antigravity-cli']);

type EngineApi = typeof import('skills');
type EngineAgent = ReturnType<EngineApi['getSupportedAgents']>[number];

export type AgentRecord = EngineAgent & {
  /** Reads the shared `~/.agents/skills` directory in global scope. */
  readonly universalGlobal: boolean;
};

interface AgentIndex {
  all: AgentRecord[];
  /** Lower-cased display name (as `skills list --json` prints it) to agent. */
  byName: Map<string, AgentRecord>;
  ids: Set<string>;
}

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

let indexPromise: Promise<AgentIndex> | null = null;

/** The engine's agent table, indexed once per process. */
function agentIndex(): Promise<AgentIndex> {
  indexPromise ??= loadEngine()
    .then((engine) => engine.getSupportedAgents())
    .then((supported): AgentIndex => {
      const all = supported.map((agent) => ({
        ...agent,
        universalGlobal: agent.universal && !GLOBAL_OWN_DIR_AGENTS.has(agent.id),
      }));
      return {
        all,
        byName: new Map(all.map((agent) => [agent.name.toLowerCase(), agent])),
        ids: new Set(all.map((agent) => agent.id)),
      };
    });
  return indexPromise;
}

/** Whether the engine accepts an agent key and Skillsui offers it. */
export async function agentExists(key: string): Promise<boolean> {
  return (await agentIndex()).ids.has(key) && !HIDDEN_AGENTS.has(key);
}

/** Agents by lower-cased display name, as `skills list --json` prints it. */
export async function agentsByDisplayName(): Promise<Map<string, AgentRecord>> {
  return (await agentIndex()).byName;
}

export async function listAgents(projectPath: string | null): Promise<AgentInfo[]> {
  const engine = await loadEngine();
  const [{ all }, detected] = await Promise.all([
    agentIndex(),
    engine.detectAgents({ cwd: projectPath ?? process.cwd() }),
  ]);
  const detectedKeys = new Set(detected.agents.map((agent) => agent.id));
  return all
    .filter((agent) => !HIDDEN_AGENTS.has(agent.id))
    .map((agent) => ({
      key: agent.id,
      displayName: agent.name,
      projectDir: agent.projectSkillsDir,
      globalDir: agent.globalSkillsDir,
      universal: agent.universal,
      universalGlobal: agent.universalGlobal,
      supportsGlobal: agent.globalSkillsDir !== null,
      detected: detectedKeys.has(agent.id),
    }))
    .sort((a, b) => {
      if (a.detected !== b.detected) return a.detected ? -1 : 1;
      return a.displayName.localeCompare(b.displayName);
    });
}
