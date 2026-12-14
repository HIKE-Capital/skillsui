import type { Scope, UpdateCheckStatus } from '../../shared/types.js';
import {
  listGithubInstalls,
  readJson,
  scopeKey,
  writeJsonAtomic,
  type GithubInstallRecord,
} from '../config.js';
import { updateStatePath } from '../paths.js';
import { cwdFor, firstErrorLine, runCliCapture, scopeArgs, stripAnsi } from './cli.js';
import { fetchHttpMeta } from './http-meta.js';

/** A scope is checked again automatically once its last check is this old. */
export const CHECK_INTERVAL_MS = 72 * 60 * 60 * 1000;

/** Scopes are checked this many at a time; the rest wait their turn. */
const MAX_CONCURRENT_CHECKS = 2;
const CHECK_TIMEOUT_MS = 5 * 60 * 1000;

interface ScopeCheck {
  checkedAt: string;
  outdated: string[];
  error: string | null;
}

interface UpdateCheckState {
  version: 1;
  scopes: Record<string, ScopeCheck>;
}

let state: UpdateCheckState | null = null;

function normalizeState(raw: Partial<UpdateCheckState>): UpdateCheckState {
  const scopes: Record<string, ScopeCheck> = {};
  if (raw.version === 1 && raw.scopes && typeof raw.scopes === 'object') {
    for (const [key, entry] of Object.entries(raw.scopes)) {
      if (!entry || typeof entry !== 'object') continue;
      const { checkedAt, outdated, error } = entry as Partial<ScopeCheck>;
      if (typeof checkedAt !== 'string' || !Array.isArray(outdated)) continue;
      scopes[key] = {
        checkedAt,
        outdated: outdated.filter((name): name is string => typeof name === 'string'),
        error: typeof error === 'string' ? error : null,
      };
    }
  }
  return { version: 1, scopes };
}

function loadState(): UpdateCheckState {
  state ??= normalizeState(readJson<Partial<UpdateCheckState>>(updateStatePath(), {}));
  return state;
}

function saveState(): void {
  if (state) writeJsonAtomic(updateStatePath(), state);
}

/**
 * `skills check` has no JSON output: it prints one `↑ <name> has an update`
 * line per outdated skill, then `N skill(s) can be updated`, and exits 1 when
 * there is anything to report.
 */
export function parseCheckOutput(output: string): string[] {
  const names: string[] = [];
  for (const line of stripAnsi(output).split(/\r\n|\r|\n/)) {
    const match = /^\s*↑\s+(.+?)\s+has an update\s*$/.exec(line);
    if (match?.[1]) names.push(match[1]);
  }
  return [...new Set(names)];
}

export function isCheckStale(entry: { checkedAt: string } | null, now = Date.now()): boolean {
  if (!entry) return true;
  const checkedAt = Date.parse(entry.checkedAt);
  return !Number.isFinite(checkedAt) || now - checkedAt >= CHECK_INTERVAL_MS;
}

/**
 * A legacy Skillsui-managed download counts as outdated only on evidence: a
 * different ETag, or a different Last-Modified when there is no ETag.
 */
function recordChanged(
  record: Pick<GithubInstallRecord, 'etag' | 'lastModified'>,
  meta: { etag: string | null; lastModified: string | null }
): boolean {
  if (record.etag && meta.etag) return record.etag !== meta.etag;
  if (record.lastModified && meta.lastModified) return record.lastModified !== meta.lastModified;
  return false;
}

async function runCheck(
  scope: Scope,
  projectPath: string | null
): Promise<{ outdated: string[]; error: string | null }> {
  const result = await runCliCapture(['check', ...scopeArgs(scope, true)], {
    cwd: cwdFor(scope, projectPath),
    timeoutMs: CHECK_TIMEOUT_MS,
  });
  // Exit 1 only means "something to report" (updates, local changes, or a
  // source that could not be checked); any other code is a real failure.
  if (result.code !== 0 && result.code !== 1) {
    return { outdated: [], error: firstErrorLine(result) };
  }
  const outdated = parseCheckOutput(result.combined);
  // Skills from one source share its URL: one HEAD per URL, all at once.
  const records = listGithubInstalls(scope, projectPath);
  const urls = [...new Set(records.map((record) => record.url))];
  const metas = new Map(
    await Promise.all(urls.map(async (url) => [url, await fetchHttpMeta(url)] as const))
  );
  for (const record of records) {
    const meta = metas.get(record.url);
    if (meta && recordChanged(record, meta)) outdated.push(record.name);
  }
  return { outdated: [...new Set(outdated)], error: null };
}

const running = new Map<string, Promise<void>>();
/** Scopes whose result was changed by a mutation while a check was running. */
const changedDuringCheck = new Set<string>();
let activeChecks = 0;
const waiting: Array<() => void> = [];

async function withSlot<T>(run: () => Promise<T>): Promise<T> {
  if (activeChecks >= MAX_CONCURRENT_CHECKS) {
    await new Promise<void>((resolve) => waiting.push(resolve));
  }
  activeChecks++;
  try {
    return await run();
  } finally {
    activeChecks--;
    waiting.shift()?.();
  }
}

function startCheck(scope: Scope, projectPath: string | null): boolean {
  const key = scopeKey(scope, projectPath);
  if (running.has(key)) return false;
  const previous = loadState().scopes[key]?.outdated ?? [];
  const task = withSlot(() => runCheck(scope, projectPath))
    .then((result) => {
      const current = loadState();
      // A mutation landed mid-check: its outcome, not this result, is current.
      if (changedDuringCheck.delete(key)) delete current.scopes[key];
      else current.scopes[key] = { checkedAt: new Date().toISOString(), ...result };
      saveState();
    })
    .catch((error: unknown) => {
      // Keep the previous list; record the attempt so a failing scope is not
      // retried on every read.
      loadState().scopes[key] = {
        checkedAt: new Date().toISOString(),
        outdated: previous,
        error: error instanceof Error ? error.message : String(error),
      };
      changedDuringCheck.delete(key);
      saveState();
    })
    .finally(() => running.delete(key));
  running.set(key, task);
  return true;
}

/**
 * The cached check result for a scope. Starts a background check when the
 * cached one is missing or older than CHECK_INTERVAL_MS.
 */
export function updateStatus(scope: Scope, projectPath: string | null): UpdateCheckStatus {
  const key = scopeKey(scope, projectPath);
  const entry = loadState().scopes[key] ?? null;
  const checking = running.has(key) || (isCheckStale(entry) && startCheck(scope, projectPath));
  return {
    scope,
    projectPath,
    checkedAt: entry?.checkedAt ?? null,
    checking,
    outdated: entry?.outdated ?? [],
    error: entry?.error ?? null,
  };
}

function markChanged(key: string): void {
  if (running.has(key)) changedDuringCheck.add(key);
}

function editScope(
  scope: Scope,
  projectPath: string | null,
  edit: (entry: ScopeCheck) => void
): void {
  const key = scopeKey(scope, projectPath);
  const entry = loadState().scopes[key];
  if (!entry) return;
  edit(entry);
  markChanged(key);
  saveState();
}

/** Drop names that were just updated (`'*'` = update all) or removed from the cached list. */
export function forgetOutdated(
  scope: Scope,
  projectPath: string | null,
  names: readonly string[]
): void {
  editScope(scope, projectPath, (entry) => {
    entry.outdated = names.includes('*')
      ? []
      : entry.outdated.filter((name) => !names.includes(name));
  });
}

/** Forget a scope's result so the next read checks it again. */
export function invalidateUpdateCheck(scope: Scope, projectPath: string | null): void {
  const key = scopeKey(scope, projectPath);
  delete loadState().scopes[key];
  markChanged(key);
  saveState();
}
