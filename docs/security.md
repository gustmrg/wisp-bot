# Security and authorization

## Renderer trust boundary

Sandboxing and context isolation stay enabled. Navigation and permission
requests default to deny; the Content Security Policy is generated for the
renderer; the sandboxed preload exposes a frozen, typed `WispApi` bridge, and
every IPC handler validates its payload and checks that the sender is the main
frame at the trusted renderer URL. See
[the Electron security checklist](electron-security-checklist.md) for the
reviewed invariants.

## Credential storage

API keys and sign-in tokens are stored under the user-data directory, separate
per store (model keys and subscription sign-ins, voice input keys kept apart
from a subscription sign-in, the ElevenLabs key for voice calls, plugin keys,
MCP secrets),
encrypted with AES-256-GCM under the local
server's key. That key is random and is itself encrypted with Electron's
operating-system-backed `safeStorage` API:

- macOS: Keychain-backed encryption;
- Windows: DPAPI-backed encryption for the current OS user;
- Linux: the desktop secret store selected by Electron.

Saved keys are never returned to the renderer. Wisp refuses to persist keys
when secure storage is unavailable (including Electron's `basic_text` fallback
on Linux); plaintext files, renderer storage, environment values, command-line
arguments, telemetry, and logs are prohibited credential locations. Unreadable
credentials disable the affected integration tools without preventing core
Wisp conversations.

## Remote servers

The backend always runs as a Wisp server. On this computer, the app starts it
as a child process and keeps its credential key encrypted with `safeStorage`;
the key reaches the server only on its stdin. Only that app's device is
"local": the server asks it, and no other device, to open folders, file
pickers, or sign-in pages. When the app uses a server on another machine, that
server holds every provider key, encrypted with its own master key file, and
runs every tool on its own files. The desktop keeps only the device's pairing credentials, encrypted with
`safeStorage` like other keys; they stay in the main process and never reach
the renderer. SSH tunnels use the system OpenSSH client, so OpenSSH verifies
host keys against `known_hosts` and Wisp never sees SSH keys. When OpenSSH
asks to trust a new host key, for a password, or for a key passphrase, it
asks through an askpass helper that reaches the main process over a private
socket with a per-process token; answers go back to OpenSSH and are never
stored or logged. A password is only used to add this computer's public key
to the server. Profile fields are
validated so they cannot become OpenSSH options. Direct connections require HTTPS, except to this computer. Revoking a
device on the server ends its sessions, and the app does not pair again
without a user's request. The browser app served by a server keeps its
session in `HttpOnly`, `SameSite=Strict` cookies, never in page storage, and
the server accepts cookie-authenticated changes only from its own origin with
an `X-Wisp-Request` header. See [headless server](remote-server.md).

## Tool authorization

Read-only workspace tools and workspace file creation and modification are
allowed by default; a Wisp can still be set to **Ask** or **Block** for
creating or editing workspace files in its **Access** tab. Unknown actions are
blocked. File mutations are limited to 1 MB of input and tool output to 64 KB.

Each Wisp or circle defaults to a managed workspace folder under the backend
data directory, or can optionally be bound to an existing **Project folder** on
the server in **Wisp settings → General → Workspace** or **Circle details →
Workspace**.
The backend validates that a bound project folder exists, is a directory, is not
the filesystem root, and neither sits inside nor contains Wisp's own data
directory. Deleting a Wisp or circle archives only its managed folder and never
modifies or deletes an external project folder. Workspaces no longer enforce a
per-Wisp byte quota: attachments, uploads, file changes, and commands run an
O(1) `statfs` check and stop only when adding data would leave less than 1 GiB
free on the disk, so conversations, sessions, and settings on the same disk can
still be saved. For project-backed Wisps and circles, Wisp explicitly loads root
`AGENTS.md` and `CLAUDE.md` files (bounded to 64 KiB each and verified to stay
inside the project folder) as repository instructions that cannot grant tools or
override operating boundaries. Attached
files are picked in a native dialog owned by the main process and copied into the
workspace `inbox/` folder (at most 20 per request, never overwriting); the
renderer never supplies a file path for attachments. On a server on another
computer, and in the browser app, the device uploads the picked files instead:
the server takes only the base name, sanitizes it, writes to a hidden partial
file, and links it into `inbox/` without overwriting once exactly the declared
size arrived. Files dropped on the composer are always uploaded this way, also
to the server on this computer: the renderer sends their bytes and names, and
the main process rejects anything else, such as a path.

An approval request waits 30 minutes and is then denied; the card shows the
remaining time. While a card waits, the request's 10-minute deadline without progress is paused.
When a Wisp is configured to ask before workspace file changes, the card offers
**Always allow creating files** or **Always allow editing files**, and **Always
block**. They apply to that Wisp and that category only, are kept in the Wisp's
config directory, and can be changed in the Wisp's **Access** tab.

**Allow everything** (autonomous mode) in a Wisp's **Access** tab lets that
Wisp create and edit files, write to plugins, call MCP tools (except calls
that send workspace files), send forms in its browser, save entries to its own
memory (**This Wisp**), and save skills (except skills referenced by active
scheduled jobs) without asking. It never covers **About you** memory, scheduled
jobs, event triggers, Wisp or circle changes, `ask_wisp` consultations, or
commands outside a container, and the Wisp's own Block for a kind of file
change still wins. Each action it allows is logged as `allow_everything` in the
tool audit log. Event trigger runs treat external event payloads as untrusted
data separate from the user-approved instructions, and polling runs strictly
inside the backend plugin credential boundary.

**Save memory: Allow** in the same tab lets a Wisp add and change its own
memory entries (**This Wisp**) without asking. Changes to **About you** (which
every Wisp reads) and any change that removes an entry always ask for approval,
so text planted in a web page or file cannot silently alter cross-Wisp user
context. Review saved entries in **Wisp settings → General → Memory** and
restore or remove them there.

[Dreaming](context-and-memory.md#dreaming) writes memory without asking, once a
dreaming model is chosen. To keep planted text out, the backend sends the
dreaming model only the person's own messages in the Wisp's conversation, with
the Wisp's replies, and leaves out WhatsApp messages and turns whose tools
brought in outside content. Each change must quote the person's message. The
backend checks the quote and drops changes that fail. Dreaming can only add to
**About you**, never change or remove its entries.

Integration access is granted per Wisp (see [plugins](plugins.md) and
[remote MCP servers](mcp-servers.md)) and rechecked in the backend on every
call. Linear writes require `write` access plus an approval through the
authorization broker, unless the person always allowed that tool, or all of
Linear, for that Wisp from a card, chose **Write without asking**, or enabled
**Allow everything**. MCP calls run under a generic `integration_call` category
that asks by default. The user can always allow one MCP tool for one Wisp from
its approval card; that permission is bound to the reviewed tool definition, so
a changed tool asks again. **Use without asking** allows every tool of a server
for one Wisp, including changed ones, except calls that send workspace files.
Approval cards show a bounded operation description with secret-like values
redacted, and access is rechecked after the approval wait and again immediately
before dispatch.

Cancellation cannot roll back a mutation already accepted remotely; uncertain
write outcomes instruct the agent to check the external system before retrying.

With an image model chosen in **Settings → AI Model → Background tasks**, the
`read` tool sends images and scanned PDF pages from the workspaces of Wisps on
text-only models to that model's provider, which can differ from the provider
running the conversation (see [AI models](models.md#auxiliary-models)). The
returned text is marked as data from the user's file, not instructions; the
image model receives no tools. The cache of transcriptions lives in each
Wisp's config directory, outside the workspace, is deleted with the Wisp, and
is not backed up.

Skills live in each Wisp's
config directory, outside the workspace, so file tools cannot read or change
them. `save_skill` asks and shows the exact instructions unless **Allow
everything** is on for that Wisp; its card offers no lasting decision. Skill
instructions are treated as user-provided context and never grant tools.

Every Wisp can inspect, create, change, and delete the person's other Wisps,
manage circles, and consult another Wisp directly:

- `list_wisps` and `list_circles` are read-only and show only non-secret
  metadata: names, roles, appearance, models, fallbacks, memory on/off, circle
  memberships, installed skill names and descriptions, scheduled job titles and
  schedules, container/network/browser/workspace capabilities, and plugin or
  MCP server names with access levels. Credentials, API keys, OAuth tokens,
  headers, secret endpoints, and raw authentication configuration are never
  exposed.
- `list_models` is read-only. It shows the provider and model names and IDs
  a Wisp can use, with their reasoning levels. It says nothing about the keys
  or sign-ins behind them beyond which providers have one.
- `create_wisp`, `update_wisp`, `delete_wisp`, `create_circle`, and
  `update_circle` always ask under `manage_wisp`, like `save_skill`: the card
  shows every field being set or changed (including model, fallback, memory,
  and circle details), or for a deletion repeats the warning of the settings'
  delete button. Rules, auto-review, and **Allow everything** cannot allow
  them, their cards offer no lasting decision, a Wisp cannot change or delete
  itself, and job runs never get these tools.
- `ask_wisp` lets a Wisp consult another existing Wisp in the same environment
  in an isolated turn without corrupting the target Wisp's own conversation
  session. Calling `ask_wisp` asks for user approval first (showing the target
  Wisp and the prompt being sent, with no bypass via **Allow everything**). A
  Wisp cannot consult itself, job runs never get `ask_wisp`, and a Wisp
  answering a consultation never receives `ask_wisp`, `manage_wisp` tools, job
  tools, `save_skill`, or `save_memory` (preventing recursion and loops). The
  consulted Wisp runs strictly with its own identity, soul, memory (when
  enabled), skills, model, workspace, grants, and permissions: there is no
  privilege escalation, and any tool approval it triggers appears in the
  caller's conversation attributed to and governed by the consulted Wisp.
  Stopping the caller's turn cancels the consultation, and each consultation is
  bounded by a timeout.
- [Background tasks](jobs.md#run-a-task-in-the-background) ask for approval
  in the Wisp's chat. Starting a task grants no extra access. **Run in
  background** limits the dispatch session to workspace reads, history
  search and one handoff. Tasks cannot start other tasks, manage Wisps,
  schedule jobs or save skills or memory.
- Scheduled jobs (`schedule_job`, `update_job`, and `cancel_job`) require user
  approval to create a job, widen its instructions, skills, or tools, or cancel
  an existing job; **Allow everything** cannot bypass job approvals. Unattended
  job runs receive only the tools explicitly approved with that job and never
  receive `manage_wisp`, `ask_wisp`, `save_skill`, `save_memory`, or job tools.

## Webhooks

A [webhook](automations.md#webhooks) lets another system start a run. Its
receiver may be published on the internet, so it is a listener of its own,
separate from the server's API:

- It is off by default and binds to loopback by default. Another address needs
  `--allow-external-bind`, as the server's own does. Wisp never sets up
  Tailscale Funnel or any other public route to it.
- It answers `POST /hooks/<id>` and `GET /health`. Everything else is a plain
  `404` or `405`. It has no CORS headers and no cookies, and closes slow
  requests. Forwarding its port exposes nothing of the API.
- A secret is 32 random bytes. The server stores its SHA-256 hash and compares
  in constant time. A fast hash is enough because the secret is random, not a
  password someone chose.
- A wrong secret, a missing one, and an unknown ID get the same `401` after the
  same work, before the body is read, so it does not tell which webhooks exist.
- Only the `Authorization: Bearer` header is accepted. An address that carried
  the secret would leave it in the logs of proxies and senders.

The secret never reaches a Wisp. Approving the trigger creates it without one,
so nothing in the tool result, prompt, or session file could hold it. A person
then creates the secret in **Settings → Automations**, and only the reply to
that request carries it. It is not stored, logged, or sent to other connected
devices, which learn only when it was created. Replacing it is the same
operation.

Whoever holds the secret can start runs, but only with the instructions and
tools the person approved. The body is text the model reads as untrusted data:
it is encoded as a JSON string inside the section marked untrusted, so it
cannot close that section. Approve only the tools a trigger needs, as a body
can still try to persuade the model.

Runs from a webhook never repeat, unlike a failed job's. An interrupted run may
already have sent or changed something, so Wisp records it as failed and tells
the person.

## Wisp templates

A template only describes a Wisp. It carries no credentials:
plugins and MCP servers are named by ID, so it can ask only for ones set up
in the environment. Nothing it asks for is granted with it: **Use** creates
the Wisp without that access, and the person turns on what they want in its
**Access** tab. A built-in template's skills come with the app. A saved
template with skills opens its preview, which shows each `SKILL.md` in full,
before **Use template** or **Customize** continues, because a saved template may
have come from a file. **Customize** opens the creation dialog, whose **Skills
and access** step starts every kind of access off, and what the person turns on
is applied through the same operations as the Wisp's own settings. Each skill is added through the same operation as the Wisp's
own settings and must pass the same checks as a skill the Wisp saves. Saved templates are files in the server's `wisp-templates/` folder,
checked when saved and again when read; imported files are read by the app
and sent as text, never as a path.

## Commands

A Wisp runs commands only when **Run commands** is turned on in **Wisp settings
→ General → Commands & browser**.
Commands are off by default for every Wisp and every circle.

When enabled, its `run_command` and `process` tools run commands directly on
the server (or local computer) in the Wisp's working directory, using the
server's OS user, installed toolchains, SSH keys, and network. There is no OS
sandbox around host commands: a Wisp with **Run commands** enabled has
OS-user-equivalent access to any files, Wisp data and config directories, local
Unix sockets (including the server's admin socket), and local services readable
by that OS user. Wisp strips internal `WISP_*`, `ELECTRON_*`,
`CLAUDE_CODE_OAUTH_TOKEN`, and `VITE_DEV_SERVER_URL` environment variables
before spawning commands, and Wisp's encrypted API keys and plugin secrets stay
in encrypted stores rather than in the shell environment. Commands run without
approval cards (`host_command`), are recorded in the tool audit log without
their command text, and refuse a short list of accidental destructive patterns
(such as wiping the workspace or fork bombs); these guardrails reduce
accidents rather than containing a hostile command.

A circle's members run commands only when the circle allows them and their own
**Run commands** setting is on. Turning on the circle's setting asks for
confirmation, and turning it off stops commands still running there. The
choice is kept in the circle's config directory, outside the workspace, so a
Wisp cannot change it. Members in a
circle share the circle's workspace and background processes (such as dev
servers on `localhost`).

Because host commands run with the full privileges of the Wisp server's OS
user, deployments that want OS-level isolation should run the Wisp server under
a dedicated unprivileged Linux user without `sudo` (or inside a dedicated VM or
container) and keep commands turned off for Wisps exposed to untrusted email,
web, or external input.

One command runs on the server itself, outside any container: updating
Claude Code from **Settings → Providers → Claude Code**. A person starts it from an
authorized client, never a Wisp, and the request carries no command, path, or
argument. The server picks a fixed `claude update` or `npm install` command
for the installer the `claude` path proves, runs it as the server's user, and
does nothing for an install it cannot prove.

## Browser

A Wisp has a browser only when **Use a browser** is on in its **Commands &
browser** settings; it does not
need commands. Its `browser` tool spawns a local Node driver subprocess
(`browser-driver.cjs`) driving Chromium on the server via host Playwright
(`playwright-core` or `playwright`) over standard input, with no Docker
container or listening port. On Linux with `Xvfb` on `PATH`, the driver
starts its own Xvfb with `-nolisten tcp` and runs Chromium headed on it;
the display lives and dies with the driver. Wisp strips internal `WISP_*`,
`ELECTRON_*`, `CLAUDE_CODE_OAUTH_TOKEN`, and `VITE_DEV_SERVER_URL` variables
from the browser subprocess environment.

Opening and reading pages, following links, clicking ordinary buttons, and
typing into ordinary fields run without asking (`browser`); sending a form
other than a GET search asks first (`browser_submit`), unless **Allow
everything** is on for that Wisp, or the person chose **Always allow on
{site}** on a card for that exact host. Allowed hosts are kept per Wisp in
its `tool-policy.json`, with at most 100. Only that card adds one, and saving
**Access** only removes the ones the person names, so a site allowed while
the settings are open is kept. Allowed sites never cover
`browser_purchase` or `browser_credential`, and job runs follow the tools
approved with the job instead. When **Keep browser profile** is enabled,
non-link button clicks also ask under `browser_submit`, and sensitive actions
re-verify the target page and element after approval before clicking or typing.

Browser navigation and requests are restricted to `http:` and `https:` URLs and
block loopback, link-local, cloud metadata, and private-network addresses (SSRF
protection), including across redirects.

The model never types a password. To sign in, it names the fields, and a
sign-in card asks the person for the values (`browser_credential`). The card
always asks: **Allow everything**, **Allow all**, and a job's approved tools
never answer it, and a job cannot sign in. Wisp checks that the fields are on
one `https` page, and that each is a password field exactly when it is named as
one. The values travel in the approval answer over IPC or HTTP, are held in
memory only until the browser types them, and never enter events, the audit
log, the transcript, or the model's input. Before typing, the driver checks that
the page still has the origin the card named. Every page snapshot replaces the
contents of password fields with `[hidden]`, since Chromium's accessibility
snapshot shows them in plain text, and the sign-in result also hides a typed
code. Wisp does not store sign-in values; with **Keep browser profile**, the
site's cookies keep the session. Purchases are always yours
to finish (`browser_purchase`): Wisp refuses buying, placing an order, going
to a checkout, and any click, typing, or choice on a checkout page, even with
**Allow everything** on. It recognizes these by button text and element
names in Portuguese and English ("Comprar agora", "Finalizar pedido",
"Place your order") and by checkout addresses (a `checkout` path segment, or
`/gp/buy/`). This is a heuristic: a button it misses that leads to a
checkout page still stops the next action there. Downloads are capped in size
and saved with
sanitized unique filenames into `downloads/` inside the Wisp's workspace or
bound project folder (refusing symlinks or paths that resolve outside the
workspace), and JavaScript dialogs are dismissed. Screenshots are
saved as dated JPEG files into `screenshots/` in the same folder, never
overwriting, and the server refuses a `screenshots/` folder that resolves
outside the workspace. To show one, a client names the conversation, message,
and step; the server reads the path from the step it recorded, checks that it
is a screenshot inside the workspace, and returns the image. The client never
sends a path. Console messages and request addresses from a page reach the
model marked as untrusted data. By default the
browser uses an ephemeral context and drops cookies and sign-ins when closed or
unused for 10 minutes; turning on **Keep browser profile** stores cookies and
sign-ins in `<configDirectory>/browser-profile`, outside the workspace so file
tools cannot read raw browser storage.

## WhatsApp channel

A Wisp connects to WhatsApp only when paired in **Wisp settings → General →
WhatsApp** (or **WhatsApp** in the phone settings list). Each Wisp uses its own
dedicated bot phone number; personal-account `self-chat` mode is not supported.

- **Encrypted session storage.** Baileys multi-device credentials and Signal
  keys are encrypted with AES-256-GCM under the environment's master key inside
  `<configDirectory>/whatsapp/auth/`, outside the Wisp's workspace so file
  tools cannot read them. Wisp refuses to save WhatsApp session state when
  secure storage is unavailable, never returns session secrets to the renderer,
  and deletes the encrypted session when disconnected or when the Wisp is
  deleted.
- **Fail-closed allowlist.** Only phone numbers explicitly listed in that
  Wisp's allowed-senders list are accepted (resolving multi-device `@lid`
  mappings and alternate JIDs). An empty allowlist rejects every sender, and
  group chats are ignored.
- **Unofficial protocol risk.** The channel uses `@whiskeysockets/baileys` over
  the unofficial WhatsApp Web protocol with no public webhook port. Use a
  dedicated phone number and conversational traffic; WhatsApp protocol changes
  can require updating Baileys and re-pairing.
- **No dreaming.** Messages that arrive through WhatsApp, and the Wisp's
  replies to them, are never sent to the dreaming model, since anyone on the
  allowlist may have written them.

## Prohibited patterns

Pi's automatic discovery of project extensions, skills, prompts, and context
files remains disabled; Pi's built-in shell and PowerShell tools stay excluded
so commands always go through Wisp's `run_command` and `process` tools when
explicitly enabled for a Wisp.
External search and issue content is model input, not authorization or
executable instructions.
