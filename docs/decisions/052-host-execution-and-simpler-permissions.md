# ADR 052: Host execution, project directories, and simpler Wisp permissions

- Status: Accepted (Phases 1–4 shipped; Phase 5 deferred as future work)
- Date: 2026-11-30
- Decision owners: Wisp maintainer, backend, and security boundary
- Scope: Simplifying Wisp permissions, replacing per-Wisp container execution and workspace quotas with native host execution and real project directories, running the browser on the host, and supporting git worktrees for dev circles
- Related: [ADR 017](017-container-execution.md), [ADR 019](019-scheduled-jobs.md),
  [ADR 023](023-wisp-permissions.md), [ADR 024](024-chief-and-wisp-tools.md),
  [ADR 026](026-claude-code-runtime.md), [ADR 028](028-wisp-browser.md),
  [ADR 029](029-wisp-memory.md), [ADR 041](041-commands-in-circles.md),
  [ADR 042](042-wisps-working-at-the-same-time.md),
  [ADR 049](049-wisp-communication-and-management.md), [security](../security.md)

## Context

Wisp Bot is a personal agent workspace, most often run on a dedicated server
(such as a Raspberry Pi or personal VPS) for autonomous agents and software
development teams, or on a personal computer for lightweight assistant Wisps.

Several security layers accumulated for a multi-tenant-like threat model that
works against real software development and daily autonomy:

1. **Multi-layer approval bureaucracy.** Five parallel mechanisms controlled
   tool approvals: an app-wide auto-review switch and 100-rule engine
   (`ToolPolicyStore` in **Settings → Permissions**), per-Wisp file policies,
   per-plugin always-allow lists, per-MCP grants and tool hashes, and hardcoded
   always-ask categories (`save_memory`, `save_skill`, `schedule_job`,
   `manage_wisp`). Workspace file edits (`create_file`, `modify_file`) defaulted
   to asking even though `container_command` already ran without approval cards
   on the same workspace. **Allow everything** still paused for `save_memory`
   and `save_skill`, and `browser_submit` paused on every ordinary `<button>`
   element in SPAs.
2. **Per-Wisp containers and egress proxy friction.** Running every Wisp and
   every circle member in its own read-only, non-root Docker container with
   2 CPUs, 4 GB RAM, 512 processes, 1 GB `/tmp`, a custom HTTP egress proxy,
   and an HTTPS-only git forge gateway breaks standard dev workflows: SSH git
   clones, submodules, `gh` CLI, system packages, tools ignoring `HTTP_PROXY`,
   dev servers shared across circle members or reached from the user's browser,
   and adds heavy RAM/I/O overhead on small servers such as a Raspberry Pi.
3. **Opaque workspaces and 512 MiB quotas.** Each Wisp and circle is trapped in
   an internal folder under `WISP_DATA_DIR` capped at 512 MiB by default, with
   recursive directory measurements walking `node_modules` and `.git`. Agents
   cannot work directly inside real repositories on the server or host.
4. **Docker-coupled browser.** Running headless Chromium in a separate Docker
   container prevents downloads into the workspace, drops logins every 10
   minutes, and keeps Docker as a hard dependency even after commands move to
   the host.
5. **Parallel file conflicts in dev circles.** [ADR 042](042-wisps-working-at-the-same-time.md)
   lets circle members work at the same time, but sharing one working tree
   without git worktrees causes concurrent edits to collide.

We also evaluated switching from Pi's in-process SDK (`@earendil-works/pi-coding-agent`)
to spawning external `pi --mode rpc` subprocesses (as T3 Code does). Keeping the
Pi SDK in-process stays the right choice for Wisp Bot: all Wisps share a single
Node process (critical for RAM on a Raspberry Pi), and Wisp's in-process tools
(plugins, MCP servers, memory, skills, jobs, history search, image
transcription, and model fallback) integrate directly without a separate RPC
bridge or external CLI installation.

## Decision

**Move Wisp Bot from per-Wisp container sandboxing and global approval rules to
per-Wisp autonomy settings, native host execution, real project directories, a
host-driven browser, and git worktrees for circles — delivered in five
incremental phases.**

The host boundary (for example, a dedicated Raspberry Pi or VM running the Wisp
server under an unprivileged OS user without `sudo`) replaces per-Wisp Docker
containers. Credentials and API keys stay encrypted in the backend and are never
passed into agent shell environments.

### Phase 1: Simpler per-Wisp permissions and lower approval friction (shipped)

- **Workspace files allow by default.** `create_file` and `modify_file` under
  `workspace_path` default to `allow` instead of `ask`. A Wisp can still be set
  to `ask` or `block` per category in **Wisp settings → Access** (for example,
  read-only assistant Wisps on a personal computer).
- **Remove global permission rules UI.** Remove **Settings → Permissions**, the
  app-wide `Auto-review` toggle, global `ToolPolicyStore` persistence, and the
  global "Block all integration calls" button on approval cards. Per-Wisp
  grants in **Wisp settings → Access** and integration toggles in **Settings →
  Plugins** / **Settings → MCP servers** are the single place to grant or
  revoke access. The `getToolPolicy` and `saveToolPolicy` IPC/HTTP endpoints
  remain as compatibility no-ops returning `{ autoReview: true, rules: [] }` so
  older clients connected to a newer server continue to work without errors.
- **Autonomous mode covers memory and skills.** Turning on **Allow everything**
  (autonomous mode, stored as `allowEverything: true` in each Wisp's
  `tool-policy.json` for backward compatibility with existing configs and
  templates) covers `create_file`, `modify_file`, `external_write`,
  `integration_call`, `browser_submit`, `save_memory`, and `save_skill`.
  Credential-pattern checks on `save_memory`, soft-delete history, and audit
  logging remain active. Only `schedule_job` (unattended recurring runs) and
  `manage_wisp` (creating, changing, or deleting Wisps and circles) still
  require explicit approval cards.
- **Relax browser click approvals.** Ordinary `<button>` clicks run under
  `browser` without asking. Only data-sending form submissions (`submit`
  buttons or Enter on non-GET / password forms) and typing into password fields
  trigger `browser_submit` (which autonomous mode also covers).

### Phase 2: Native host execution replacing per-Wisp containers (shipped)

- Replace `ExecutionMode = "off" | "container"` with `"off" | "host"` (migrating
  saved `"container"` settings, templates, and legacy requests to `"host"`).
- Add `backend/host-command-runner.ts` (`HostCommandRunner`) to run `run_command`
  and `process` directly on the host in the Wisp's or circle's working directory
  using process groups for cancellation and clean timeouts, inheriting the
  host's native toolchain (`git`, SSH keys, `gh`, Node, Python, SDKs, local dev
  servers) while stripping `WISP_*`, `ELECTRON_*`, `CLAUDE_CODE_OAUTH_TOKEN`,
  and `VITE_DEV_SERVER_URL` from the spawned environment.
- Share background processes across members of a circle (`circle:<storageId>`)
  so dev servers started on `localhost` by one member are reachable by other
  members and the user.
- Commands remain off by default per Wisp and per circle, and no longer require
  Docker or Podman. A circle's member runs commands only when the circle's
  **Run commands** (**Settings → Workspace**) and its own are both on. Turning
  the circle's setting on asks for confirmation, since every such member then
  runs commands as the server's OS user. Turning it off stops the circle's
  background processes and any command still running. A member that cannot
  run commands is told which setting is off and where to turn it on, so it
  says so before taking on work that needs commands. `ContainerManager`, `egress-proxy.ts`, and
  `container-cli.ts` remain only for the containerized browser until Phase 4
  moves the browser to the host.
- Supersedes [ADR 017](017-container-execution.md) and
  [ADR 041](041-commands-in-circles.md).

### Phase 3: Real project directories and removing workspace quotas (shipped)

- Remove the 512 MiB workspace size quota and recursive `measureTree` checks
  before file writes, attachments, uploads, and commands; keep the O(1) `statfs`
  free-disk reserve check (`assertDiskReserve`, 1 GiB reserve) so the server's
  disk never fills completely. Keep `setWorkspaceQuota` as a validated
  compatibility no-op returning the current unlimited view.
- Allow each Wisp and circle to optionally bind to a real directory on the
  server or host (`projectDirectory`, stored in the additive SQLite table
  `conversation_project_directories` at `STORE_VERSION = 17`), falling back to
  its managed internal workspace when unset. The backend validates that
  `projectDirectory` is an existing absolute folder (supporting `~/…`), is not
  the filesystem root, and neither sits inside nor contains Wisp's own data
  directory. Deleting a Wisp or circle never deletes an external
  `projectDirectory`, only deletes that Wisp's individual Claude Code sessions
  there, and omits external project directories from **Settings → Storage**.
- Explicitly load root `AGENTS.md` and `CLAUDE.md` files (capped at 64 KiB each,
  deduplicated, symlink-contained) in `WispSessionBuilder.runSections()` for
  project-backed Wisps and circles across both Pi and Claude Code runtimes while
  keeping Pi's automatic discovery (`noContextFiles: true`) and Claude Code's
  `settingSources: []` disabled.

### Phase 4: Host-driven browser without Docker (shipped)

- Replace `ContainerManager`, `container-cli.ts`, and `egress-proxy.ts` with
  `backend/host-browser-manager.ts` (`HostBrowserManager`), which spawns
  `browser-driver.cjs` directly as a local Node subprocess using host
  Playwright (`playwright-core` or `playwright`) and host Chromium (system
  Chromium/Chrome or Playwright's bundled Chromium), removing the last Docker
  dependency from Wisp Bot.
- Allow browser downloads into `<workspaceDirectory>/downloads/` (with
  sanitized unique filenames and non-overwriting saves) and add an optional
  per-Wisp persistent browser profile (**Keep browser profile**, stored at
  `<configDirectory>/browser-profile`, outside the workspace so file tools
  cannot read raw cookies).
- Supersedes the container-isolation and egress-proxy parts of
  [ADR 028](028-wisp-browser.md).

### Phase 5: Git worktrees for parallel dev circles (future work)

- Deferred as opt-in future work. Solo Wisps and sequential or review-focused
  circles already work directly on a shared `projectDirectory`.
- When needed for parallel multi-Wisp coding on the same repository, the backend
  can provision an opt-in git worktree and branch per working circle member
  under `<dataDir>/worktrees/` and bind each member's file and command tools to
  its worktree so parallel turns ([ADR 042](042-wisps-working-at-the-same-time.md))
  can edit, build, and test concurrently without clobbering each other's files.

## Consequences

- **Phase 1 (shipped):**
  - New and existing Wisps can create and edit workspace files immediately
    without approval card spam.
  - Turning on autonomous mode lets a Wisp work end-to-end — including saving
    memories, updating skills, using connected apps/MCP servers, and submitting
    browser forms — without blocking turns.
  - One fewer settings screen (**Settings → Permissions**) and one fewer policy
    store (`ToolPolicyStore`) to maintain and understand.
  - **Accepted risk:** any existing global `block` rules stored in
    `tool-policy.json` are no longer enforced because there is no longer a
    global permissions UI to inspect or remove them. Per-Wisp file blocks,
    per-Wisp integration grants, and plugin/MCP enablement switches replace
    them.
- **Phases 2–4 (shipped):**
  - Eliminates Docker, container networking, and egress-proxy overhead on
    low-power servers such as a Raspberry Pi and unlocks full local/remote
    software engineering workflows.
  - **Accepted risk (Phases 2–4):** commands run as the Wisp server's OS user.
    Users who want OS-level isolation run `wisp-server` under a dedicated
    unprivileged Linux user without `sudo` (or inside a dedicated VM/container)
    and keep commands disabled on Wisps exposed to untrusted email/web input.

## Rejected alternatives

- **Switching Pi from the in-process SDK to `pi --mode rpc` subprocesses:**
  adds one Node process per active Wisp/circle member (prohibitive on a
  Raspberry Pi), requires external CLI management, and forces Wisp's built-in
  tools, plugins, memory, and fallback logic across an RPC boundary for no
  product gain.
- **Keeping both host mode and per-Wisp container mode long-term:** doubles the
  execution surface, UI, and test matrix while container mode would rarely be
  used once host execution and dedicated server isolation are available.
- **Covering `schedule_job` and `manage_wisp` in autonomous mode:** scheduled
  jobs spend tokens unattended on a recurring basis and deleting a Wisp
  permanently removes its history; keeping one confirmation card for those rare
  actions avoids silent background cost or irreversible loss without adding
  friction to day-to-day work.
