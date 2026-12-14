# AGENTS.md

This file provides guidance to AI coding agents (Claude Code, Codex, Cursor, ...) when working with code in this repository.

## Commands

```bash
npm install

# Development: tsx API on 127.0.0.1:4317 (SKILLSUI_DEV=1, auth disabled)
# + Vite on localhost:5173, proxying /api to the API.
# The dev API does NOT hot-reload: restart `npm run dev` after server-side changes.
npm run dev

npm run typecheck
npm test

# There is no lint script; `npm run typecheck` is the static check.
# One test file / one test
npx vitest run --config vitest.config.ts tests/parsers.test.ts
npx vitest run --config vitest.config.ts tests/parsers.test.ts -t "parses names"

# Production build: dist/web + bundled dist/server/index.mjs
npm run build
npm start

# Partial builds
npm run build:web
npm run build:server

# Portable bundles: release/Skillsui-macOS-arm64.zip and release/Skillsui-Windows-x64.zip
npm run portable

# Electron packages: electron/release/ (DMG arm64 + Setup.exe x64)
node electron/build.mjs
# Shell-logic iteration without packaging: `npx electron main.cjs` (uses the staged resources-mac/)

# Verify the ad-hoc-signed macOS bundle
codesign --verify --deep --strict release/Skillsui-macOS-arm64/Skillsui.app

# Verify the shipped DMG seal: mount it, then deep-verify the app inside
hdiutil attach electron/release/Skillsui-<v>-arm64.dmg -mountpoint /tmp/m -nobrowse && codesign --verify --deep --strict /tmp/m/Skillsui.app && hdiutil detach /tmp/m

# Release: bump the version in all three places (package.json, electron/package.json, src/server/paths.ts
# APP_VERSION); stage version-less copies (Skillsui-macOS.dmg, Skillsui-Windows-Setup.exe, SHA256SUMS.txt);
# run gh from the repo root (it fails in a bare staging dir) — then
gh release upload vX.Y.Z --clobber <assets> && gh release edit vX.Y.Z --draft=false
# Draft assets can't be fetched via the API (404); verify sizes before publish, then end-to-end
# checksum-verify via releases/latest/download/<asset> after publishing.

# Run without opening a browser (useful for API/acceptance tests)
SKILLSUI_HOME=/tmp/skillsui-test SKILLSUI_NO_OPEN=1 node dist/server/index.mjs
# Port/token are then in /tmp/skillsui-test/runtime.json
```

`npm run portable` runs `npm run build`, downloads Node 24.22.1 with SHA-256 verification, stages the pinned `skills` version (read from `package.json`) under `.cache/engine`, and assembles both platforms. It needs `clang` for the macOS launcher and Go (`brew install go`) for the Windows launcher. Build artifacts go to `release/`; the Node/engine cache is `.cache/`.

## Architecture

Skillsui is a **local web GUI that wraps the official `skills` CLI**, packaged as a portable app. The browser talks to a Fastify server on loopback; the server spawns the bundled CLI for every install/remove/update. Do not reimplement install logic — the CLI is the source of truth.

```
Browser -> Fastify /api -> serial job queue -> skills CLI -> agent skill dirs + official lock files
                                        \-> ~/.skillsui/github-installs.json (GitHub HTTPS installs)
```

### Process and request lifecycle

- `src/server/index.ts` is the entry point. It enforces a single instance through `~/.skillsui/runtime.json`, picks a random loopback port and random token, opens the browser, and logs to `~/.skillsui/logs/server.log`.
- `src/server/app.ts` owns token/cookie auth (`/?token=...` sets `skillsui_session`, then redirects), same-host Origin checks, the API routes, and a **custom static handler** (`serveWeb`) with a path-traversal guard. The Windows folder picker returns the picked path via a UTF-8 temp file, not stdout: Windows PowerShell 5.1 writes redirected stdout in the system ANSI codepage (GBK on Chinese Windows), which would mojibake non-ASCII paths. Generalize: never decode non-ASCII from powershell.exe stdout in any child-process capture. `@fastify/static` was deliberately removed; do not reintroduce it without checking the advisory history.
- Long-running mutations (`install`, `remove`, `update`) are serialized through `src/server/engine/jobs.ts`. Jobs stream over SSE (`/api/jobs/:id/events`), cap in-memory logs at 5000 lines, and persist finished logs under `~/.skillsui/logs/`.
- The frontend (`src/web/App.tsx`) is a thin orchestrator over `src/web/api.ts`: bootstrap, scope switching, skill list, install sheet, job sheet. Jobs continue if the sheet is closed.

### Engine adapter (`src/server/engine/`)

- `cli.ts` spawns `process.execPath <engine>/bin/cli.mjs`. It strips agent-environment variables, sets `DISABLE_TELEMETRY=1`, `NO_COLOR=1`, `GIT_TERMINAL_PROMPT=0`, raises download/extract limits, strips ANSI/carriage-return spinners, and supports cancellation/timeouts.
- `agent-service.ts` reads the agent table and detection from the engine's programmatic API at runtime (`getSupportedAgents()`, `detectAgents()` in `<engine>/dist/index.mjs`, loaded by path through `enginePackageDir()`) and maps them to UI `AgentInfo`. Seven upstream agents are hidden through a local `HIDDEN_AGENTS` list in that file, and `GLOBAL_OWN_DIR_AGENTS` names the two that keep their own global directory. There is **no vendored copy of the table**: upgrading `skills` needs no re-sync, and every mutation still goes through the skills CLI, which validates agent keys against its own table.
- `env.ts` holds the agent-environment variables to strip. `index.ts` applies them to the server process at startup, because in-process engine calls read `process.env` directly; `cli.ts` applies the same list to every child process.
- `git.ts` probes for a usable Git binary (`SKILLSUI_GIT`, PATH, Homebrew/MacPorts paths, Git for Windows/MinGit locations) and prepends its directories to PATH for every CLI child process. On macOS it never probes `/usr/bin/git` before `xcode-select -p` succeeds, because the shim opens the Command Line Tools installer. Results are cached for 60s.
- `icons.ts` serves row icons via `/api/icons/github/:owner` (owner avatar from `github.com/<owner>.png`) and `/api/icons/site/:host` (favicon chain: `/favicon.ico`, then `<link rel*=icon>` parsing of the `SOURCE_LANDING_PAGES` page and the site root, including `data:` URLs). Results are cached under `~/.skillsui/icons/` (30-day positive / 24h negative TTL) with in-flight dedupe; a successful install calls `invalidateIconForSource()` to drop that source's entry so the next render refetches; failures return 404 and the UI falls back to letter marks. Responses use `Cache-Control: private, no-cache` + a content-hash ETag, so the browser revalidates every render (304 when unchanged) and picks up refreshed icons immediately. Only the source's own host is contacted — no third-party icon services.
- `sources.ts` classifies input as well-known, GitHub, or direct HTTP. It fetches `/.well-known/agent-skills/index.json` natively, builds both the standard `owner/repo` source (`standardGithubSource`) and the `codeload.github.com/<owner>/<repo>/tar.gz/<ref>` fallback, and parses the CLI's human-readable `add --list` output for GitHub/direct sources; skill lines are recognized as kebab-case slugs — group headers from nested repos (e.g. anthropics/skills) become `SourceSkill.group` for sticky section labels in the install picker. Parsing is pinned to `skills@1.11.0` output (`add --list --json` is rejected by the CLI, so the text output stays).
- `operations.ts` performs mutations through `runCli` (`add`, `remove`, `update`) and handles the two tracking models below. GitHub installs use the standard flow when Git is available and `config.githubMode` is not `direct`; Git-specific failures retry once with the tarball URL, and standard updates delete the stale Skillsui record so the official lock takes over.
- `list.ts` reads `skills list --json`, overlays `github-installs.json`, reads descriptions from each installed `SKILL.md`, and adds global lock timestamps.
- `update-check.ts` runs `skills check` per scope in the background (at most two at a time) when the cached result in `updates.json` is older than `CHECK_INTERVAL_MS` (72h) and parses the outdated names from its text output. `operations.ts` keeps the cached list honest after update/remove and invalidates it after a failed update. The state is cached in memory, so editing `updates.json` by hand needs a server restart to take effect.

### Two kinds of installs (important)

1. **CLI-managed** — everything the CLI locks: well-known sources (e.g. `https://q.hikecapital.com`), GitHub sources installed through `owner/repo` when Git is available, and — since `skills` 1.8.0 — direct downloads (GitHub tarballs in `githubMode = direct` or after a fallback, and plain HTTP downloads), which get a `sourceType: download` lock entry. The official CLI writes `skills-lock.json` / `~/.agents/.skill-lock.json`; `check`/`update` handle updates. Local paths are intentionally not exposed by the UI.
2. **Skillsui-managed (legacy only)** — installs made by an engine older than 1.8.0 in direct mode, which wrote no lock file. Skillsui recorded repo/ref/url/ETag/agents/scope in `~/.skillsui/github-installs.json` and updates them via `HEAD` + re-`add`; that re-`add` now locks the skill, so the record is dropped afterwards. New installs never create these records. `InstalledSkill.managedBy` drives the UI, update path, and metadata cleanup.

`list.ts` gives the official lock precedence: a skill with a lock `source` is always `managedBy: cli`, even if a stale Skillsui record exists. `~/.skillsui/config.json` holds a hidden `githubMode: 'auto' | 'direct'` (no UI toggle; default `auto`); `auto` uses Git only when it was actually detected.

Do not write the official lock files directly. They are owned by the CLI.

UI state lives in `~/.skillsui/config.json` (locale, recent projects, active project, last agents); GitHub tracking lives in `~/.skillsui/github-installs.json`; cached update-check results live in `~/.skillsui/updates.json`. `runtime.json` and `logs/` are transient.

### Scopes and agent directories

- Project: `<project>/<agent>/skills`, with `.agents/skills` canonical for universal agents; lock at `<project>/skills-lock.json`.
- Global: `~/.agents/skills` and `~/<agent>/skills`; lock at `~/.agents/.skill-lock.json`.
- Universal agents share the canonical `.agents/skills` even if their `globalSkillsDir` differs; dedicated agents get a symlink (or copy fallback). Two agents are the exception since `skills` 1.11.0: `antigravity` and `antigravity-cli` read the shared directory in a project but keep their own `~/.gemini/config/skills` globally. The install sheet's shared option and directory count, and `list.ts`'s `shared` flag, are scope-aware.
- The install sheet offers the shared directory as **one option** that sends the CLI's `universal` key, with the agents that read it shown as informational chips. A checkbox per agent was redundant: every key that shares the directory in the selected scope writes the same files and the lock does not record agents. `lastAgents` from older versions may still hold specific agent keys; the sheet collapses the sharing ones to `universal` when it opens.

### Portable packaging (`scripts/`)

- `build-portable.mjs` (using the shared staging recipe `scripts/lib/stage.mjs`, also used by the Electron build) downloads Node 24.22.1, stages the engine, assembles `Skillsui.app` and `Skillsui-Windows-x64`, removes npm's `node_modules/.bin` absolute symlinks (they break macOS code signing), ad-hoc signs the `.app`, and zips with `ditto`.
- Inner `npm install` calls in both bundlers run with `npmEnv()` (`scripts/lib/stage.mjs`), which drops `npm_config_allow_scripts`: `npm run` exports its config as `npm_config_*`, and an inherited `allow-scripts` makes a project-scoped install fail with EALLOWSCRIPTS.
- `scripts/launcher/macos/main.c` is a Mach-O launcher: it sets `SKILLSUI_ENGINE_DIR`/`SKILLSUI_WEB_DIR` and `exec`s the bundled Node. `scripts/launcher/windows/main.go` starts Node detached/hidden and exits.
- `src/server/paths.ts` resolves the engine/web assets in this order: explicit `SKILLSUI_ENGINE_DIR`/`SKILLSUI_WEB_DIR`, then `<dirname(process.execPath)>/engine` and `/app/web`, then development paths (`node_modules/skills`, `dist/web`).

### Desktop shell (`electron/`)

- `electron/main.cjs` is an Electron wrapper over the same staged layout: it spawns the bundled Node + server, shows a window on the local URL, and quits when the window closes. There is **no in-app quit button** — closing the window is the quit gesture, in both the desktop shell and the browser (a tab is just closed). `POST /api/quit` remains, used by the shell's window-close flow; it answers 409 with a localized message while jobs are running so the shell can confirm.
- `electron/build.mjs` stages the same payload as `build-portable.mjs` (via `scripts/lib/stage.mjs`) and runs electron-builder: DMG (macOS arm64) + NSIS (Windows x64) into `electron/release/`. Iterate without packaging by staging + `npx electron main.cjs`; package only at milestones. electron-builder writes extraResources after its (skipped) signing pass, so the script re-ad-hoc-signs afterwards in dependency order — nested frameworks → helper apps → outer bundle, never `--deep` — and stages the DMG with `ditto`: `fs.cpSync` dereferences the framework-root symlinks and quarantined copies then report as damaged. Also: extraResources `to` resolves relative to the platform resources dir (`<install>\resources` on Windows), so it must be `.` — a literal `resources` double-nests the payload and the shell then fails to spawn `node.exe` (ENOENT at first launch).
- `SKILLSUI_E2E=1` runs the shell headless (hidden window, private userData) for automated checks; the driver kills the app under test.

### Product constraints

- `skills` is pinned to an exact version in `package.json`, the single source of truth (`build-portable.mjs` reads it). Upgrading is `npm install --save-exact skills@<version>` plus a test run: the agent table comes from the engine API, but `add --list` output parsing is still output-sensitive.
- Engine upgrades: `npm view skills versions` lists releases; `npm pack skills@<v>` into a temp directory plus `diff -rq` against `node_modules/skills` confirms the installed engine is unmodified; `dist/index.d.mts` in the package documents the programmatic API (`add --list --json` is rejected by the CLI, and `check` has no JSON output).
- Node requirement is **>= 22.20**; portable bundles use 24.22.1.
- GitHub mode is **public repositories only**. With Git it uses the official clone flow; without Git it falls back to HTTPS tarballs and is app-managed. GitLab, Azure, and arbitrary git URLs are out of scope.
- The UI is intentionally core-only: install, remove, update, list, multi-agent, global/project, multi-project. No `find`, `init`, `sync`, or SKILL.md preview.
- The product name is **Skillsui** (UI not capitalized). The UI is desktop-only — the mobile responsive layout was removed; the Electron window floors at 840×620 (sized to the install modal). There is no in-app quit button anywhere: closing the window/tab is the quit gesture.
- The topbar exposes a single **全部更新** action; every installed row has an icon-only **更新** button, and each source group header has a delete-all button plus a link to the source site (GitHub repo or domain, with hardcoded landing pages for a couple of hosts in `src/shared/sourcePages.ts`). Update checks are automatic, not a button: `GET /api/updates` returns the cached `skills check` result for every scope in the sidebar and starts a background check for scopes whose result is older than 72 hours; the sidebar entries and the **全部更新** button show the count of updatable skills. `skills check` reports without installing (since 1.7.5; in 1.7.4 it ran the update), so this is safe. It has no JSON output, so `update-check.ts` parses its `↑ <name> has an update` lines. Row action buttons are hover-only.
- Job dialogs: terminal states show only the summary block (the status pill is for queued/running); remove confirmations are warning-only — no agent chips, skill lists, or paths.
- UI is bilingual (`zh-CN` default via system locale, English toggle); server error strings are Chinese. Row icons come from the server-side icon cache; the browser never fetches source hosts directly.
- UI copy must be understandable without explanation: jargon labels were rejected (`标准来源`, `直链`, `站点索引`), and the source-type labels ended up removed from rows and the install sheet instead of renamed again. When a label needs a paragraph to explain, keep the data and drop the label.
- Loopback-only, token-authenticated, no telemetry. Never use `--agent '*'`; pass explicit agent keys.
- The macOS bundle is ad-hoc signed (Gatekeeper: on macOS Sequoia 15+ users must approve via System Settings → Privacy & Security → Open Anyway; the right-click → Open bypass only applies to Sonoma 14 and earlier); Windows is unsigned (SmartScreen shows "more info → run anyway"). Both installers have been accepted on real devices: macOS and a Windows install/start/update/remove cycle.

## Testing

- Unit tests live in `tests/` and currently cover source classification and the `add --list` parser. `vitest.config.ts` deliberately points at the repo root (the Vite root is `src/web`).
- End-to-end acceptance is manual: run the built server with a temporary `SKILLSUI_HOME`, read `runtime.json` for the port/token, exercise install/update/remove, and quit via `POST /api/quit`. For global-write tests, also override `HOME` to a temp directory and create `.claude`/`.codex` so detection has something to find.
- Scripted checks use production mode on a random port: `SKILLSUI_HOME=/tmp/… SKILLSUI_NO_OPEN=1 node dist/server/index.mjs`, then `Authorization: Bearer <token>` from `runtime.json`. Never `--dev` (fixed port 4317): if `npm run dev` is running, the server fails with EADDRINUSE and requests land on the user's real server and `~/.skillsui/config.json`. Check `lsof -nP -iTCP:4317 -sTCP:LISTEN` first.
- To verify standard GitHub installs, check that `<project>/skills-lock.json` gained an entry and `github-installs.json` stayed empty; `npx skills check` should see it. Force direct mode with `githubMode: direct` in the temp config, or point `SKILLSUI_GIT` at a fake Git that fails clone to exercise the automatic fallback. Direct mode also writes a lock entry (`sourceType: download`) and no Skillsui record.
- To exercise the update check end to end, serve a `.tar.gz` skill over local HTTP, install it through `/api/install`, repack it, age `updates.json` and restart the server, then read `/api/updates`: the scope reports the skill as outdated without installing it, and `POST /api/update` clears the list.
- The portable macOS bundle can be verified with `codesign --verify --deep --strict`; launch it with `SKILLSUI_NO_OPEN=1` and probe `/api/health`.
- For UI checks there is no browser driver in the repo: install `playwright-core` in a temp directory, launch system Chrome headless, and open `http://127.0.0.1:<port>/?token=<token>` (sets the session cookie). Read the DOM, take screenshots, and treat console errors as part of the result.
- There is no CI configuration in this repository.

## Known limitations

- GitHub installs in **direct/fallback mode** do not appear in the official `skills-lock.json`; `npx skills list` shows `Source: local`. Standard-mode installs are normal lock entries.
- Private GitHub repositories require Git/tokens and are unsupported in v1.
- See `README.md` for user-facing setup.
