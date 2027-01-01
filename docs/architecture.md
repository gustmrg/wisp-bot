# Architecture

Wisp Bot is an Electron desktop application for running persistent AI-agent
conversations. Its React renderer manages the workspace UI while a sandboxed
Electron boundary owns conversations, model and plugin credentials, agent
sessions, tool authorization, and durable backend state.

## Process boundary

The renderer may request actions and render sanitized state. It never owns
provider clients, API keys, session files, filesystem validation, cancellation
primitives, retry policy, tool authorization, or audit decisions — the
Electron main process owns all privileged state and validates every request
after checking that the sender is the main frame at the exact trusted renderer
URL.

- `src/components/` contains renderer presentation. `src/App.tsx` only composes
  the primary panels and dialogs.
- `src/features/workspace/` owns the renderer workspace controller and
  integrity-preserving actions. `src/hooks/use-conversations.ts` adapts the
  typed desktop bridge into React state and streamed events.
- `src/features/persistence/` validates and persists local UI preferences with
  observable failure handling.
- `shared/` defines process-safe conversation, tool-policy, and IPC contracts
  (`shared/contracts.ts` is canonical). Results cross the boundary as
  `BackendResult<T>` values; exceptions and SDK objects do not.
- `backend/` owns durable conversations, model configuration, Pi sessions,
  plugin and MCP connections with per-Wisp grants, the fake test gateway,
  encrypted credentials, tool authorization, and request validation. It never
  imports Electron: `backend/runtime.ts` composes the services from injected
  host capabilities (encryption, folder and file pickers, event sinks), so any
  host can run the same backend. `electron/backend/` keeps only desktop
  concerns: `safeStorage` encryption, updates, and launch at login.
- `backend/handlers/` registers the operations a client can call; every
  handler goes through `guarded-handlers.ts`, which checks the sender and
  returns sanitized `BackendResult`s.
- `server/` runs the runtime and those handlers behind authenticated HTTP and
  server-sent events. The desktop app is always its client: on **This
  computer** it starts the server as a child process
  (`electron/local-server/`), and it reaches servers on other machines over SSH
  or HTTPS the same way. See [headless server](remote-server.md).
- The browser app (`web/`, `src/web/`) is the same renderer served by a Wisp
  server: `src/web/web-api.ts` implements `WispApi` over HTTP with cookie
  sessions, so the app runs unchanged in a browser or installed on a phone.
- `electron/connections/` manages the pool of server sessions. The main process
  routes active workspace operations to the chosen server, keeps **This
  computer**'s server and already-paired remote servers connected politely in
  the background, tracks live per-environment operational summaries, and allows scoped dispatch
  of allowlisted `RUNTIME_OPERATIONS` to any connected environment. It answers
  the local server's requests for screen actions (folders, file pickers, sign-in
  pages), and keeps only desktop concerns itself: updates and launch at login.
  The renderer's `ConnectionGate` remounts the app whenever the active server
  changes; the top bar includes an environment selector when multiple
  environments are configured so you can switch servers directly from the single
  conversation.
- Voice calls run in the backend (`backend/voice-call/`): the server streams
  the person's audio to ElevenLabs for transcription, queues what they said
  as a message in the Wisp's conversation, and streams the reply's text to
  ElevenLabs for speech. Each call has a WebSocket of its own
  (`server/call-socket.ts`), so the ElevenLabs key stays on the server.
- Webhook deliveries arrive on a listener of their own
  (`backend/webhook-receiver.ts`), never on the server's API, and become events
  of the same queue plugin triggers use. It lives in the backend because its
  setting and state are runtime operations; the server only passes its address.
- The backend is the only writer of agent-driven conversation state (reply
  text, outgoing delivery status, context notices). After persisting a change it
  pushes what changed on `wisp:conversations:changed`: the conversation's
  summary and the messages it added or updated. The renderer writes only what
  the user authored and never re-fetches the full state to reconcile.
- The renderer holds a summary of every conversation and the messages of only
  the five it opened most recently. It reads a transcript a page at a time,
  newest first, and loads older pages as the user scrolls up. Message search
  runs in the backend; opening a result loads the page around that message.
- `electron/security-policy.ts`, `electron/main.ts`, and `electron/preload.ts`
  enforce the renderer trust boundary: sandboxing and context isolation stay
  enabled, navigation and permissions default to deny, and the sandboxed
  preload exposes a frozen, explicitly typed `WispApi` — never arbitrary
  channels or raw `ipcRenderer`.

See [security](security.md) for credentials, authorization, and the full trust
boundary.

## Runtime

Each environment runs a single persistent Wisp with its own name, role, soul,
appearance, and settings folder (skills, saved memory, workspace, and
authorized project folders), paired with one unified conversation sharing its
ID. In that conversation the Wisp owns one persistent, application-managed Pi
or Claude Code session.
Applying a model validates it immediately, but the session itself (which loads
the Wisp's full history) opens on first use — a message or a context request —
so startup time does not grow with the transcript. Requests stream
lifecycle, text, retry, compaction, and tool events; Pi automatic retry is
capped at two retries, and a request that makes no progress for ten minutes is
aborted with a retryable sanitized error. Streamed text and tool calls that
start, update, or end count as progress, so a long turn that keeps working is
not cut off. A turn in which the same tool
fails with the same error three times in a row stops, and the reply fails
with a message that names the tool and the error. On quit, agents get five seconds to
settle before the app exits anyway.

`createBackendRuntime` composes every service, then activates them: it
restores the agents, starts the message queue, scheduled messages and jobs,
and the background updates. Nothing before activation runs an agent or
changes a conversation, so a server update can open and upgrade the data
with a new version (`prepareBackendData`) and roll back if that fails.

The bundled fake agent is a deterministic test adapter used by tests and
opt-in development runs (`WISP_AGENT_MODE=fake`, unpackaged builds only); it is
not the production transport.

## Project structure

```text
wisp-bot/
├── .github/actions/setup/         # Node.js and cached dependencies for CI
├── .github/workflows/
│   ├── ci.yml                     # Repository quality gates
│   ├── release.yml                # Version bump, packaging, GitHub release
│   └── release-macos.yml          # macOS app for a published release
├── build/                         # Packaging icons
├── docs/                          # Guides and decision records
├── backend/                       # Persistence, services, agents, and authorization
│   ├── handlers/                  # Operation handlers shared by IPC and HTTP
│   └── runtime.ts                 # Host-independent backend composition and shutdown
├── client/                        # Remote client: protocol, events, reconnecting session
├── deploy/                        # Docker files for the server
├── electron/
│   ├── backend/                   # Desktop-only services (safeStorage, updates, login)
│   ├── connections/               # Connection profiles, SSH tunnels, backend routing
│   ├── local-server/              # The server child process, its key, credential migration
│   ├── ipc/                       # Desktop-only IPC handlers (updates, launch at login)
│   ├── create-backend.ts          # The active server exposed over IPC, with shutdown
│   ├── main.ts                    # Window lifecycle and trust-boundary wiring
│   ├── preload.ts                 # Sandboxed typed renderer bridge
│   └── security-policy.ts         # Pure URL, permission, and CSP policy
├── server/                        # Headless server: HTTP API, pairing, admin CLI
├── shared/                        # Cross-process contracts and domain types
├── web/                           # Browser app shell: HTML, manifest, service worker
├── src/
│   ├── components/                # Renderer feature and UI components
│   ├── config/                    # Application metadata
│   ├── features/persistence/      # Validated local preference persistence
│   ├── features/workspace/        # Workspace controller and domain actions
│   ├── hooks/                     # Conversation and interaction adapters
│   ├── lib/                       # Renderer policies and pure helpers
│   ├── App.tsx                    # Top-level renderer composition
│   └── main.tsx                   # Renderer entry point and bridge guard
├── scripts/                       # Release checksums and live Pi smoke
├── tests/                         # Backend, Electron, and contract tests
├── index.html                     # Renderer HTML and generated CSP slot
└── vite.config.mts                # Renderer build and development policy
```

## Data storage

Conversations, Pi session files, usage history, and backend policy are stored
under Electron's user-data directory, including versioned integration state
(`plugins.json`, `mcp-servers.json`) and separately encrypted credential
stores for model keys, plugin keys, and MCP secrets. Unpackaged dev runs
redirect that directory to `wisp-bot-dev` (override with the `WISP_DATA_DIR`
environment variable) so testing never touches the installed app's data.

Conversations live in `backend/conversations.sqlite` (Node's built-in
`node:sqlite`, write-ahead logging, currently `STORE_VERSION = 25` with
`MIN_READER_VERSION = 12`), with tables for Wisps, conversations, authorized
project folders (`conversation_projects`), agent sessions, and messages, so a
change writes only its own rows. Legacy multi-Wisp and circle tables remain in
the schema after the additive v25 migration so databases from any earlier
version upgrade in place without breaking backward readability. When upgrading
a pre-v25 multi-Wisp or circle store, the v25 migration consolidates the
environment into one generalist Wisp, exports prior souls and memories to
`migrated-wisps/` in its workspace, copies skills, imports prior project
folders into `conversation_projects`, pauses migrated jobs and triggers for
review, and archives old managed workspaces. Message bodies stay JSON. The backend keeps the
Wisp and conversation summary in memory as its read model, without messages,
and adopts a change only after its transaction commits. Messages stay in the
database and are read a page at a time, so startup time and memory do not
grow with history. A conversation keeps every message: stored history has no
limit. A database that cannot be read is set aside as
`conversations.sqlite.corrupt-<time>` and a fresh store starts. A database
from any earlier version is upgraded in place, one layout at a time, after a
backup; upgrades are never removed, so an install that skipped releases still
opens its data. One written by a newer app version is left in place. The
server then exits with a `server_failed` event on stdout, and the desktop app
stops restarting it and shows what to do: install the newer version, or
**Start fresh**, which renames the file to
`conversations.sqlite.set-aside-<time>` and starts with a new store.
A trigram full-text index over message text (kept in sync by triggers) serves
message search from a worker thread with its own read-only connection, and
transcripts can be read a page at a time; each conversation also records its
`lastActivityAt`. The store records the layout that wrote it and the oldest
layout that can still read it, so additive changes stay readable by older
builds. Transcripts load on demand. The conversation state sent to a
client lists every conversation with an empty `messages` field, kept for apps
that expect it; clients read pages and search through the backend.

Theme, timezone, microphone selection, launch-at-login, notification-sound,
and related UI preferences are stored locally in the renderer through the
validated persistence layer. See
[application settings](application-settings.md) for what each setting does
today.
