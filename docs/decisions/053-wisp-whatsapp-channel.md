# ADR 053: Per-Wisp WhatsApp conversational channel

- Status: Accepted (Phases 1–2 shipped; Phase 3 planned)
- Date: 2026-12-01
- Decision owners: Wisp maintainer, backend, renderer, and security boundary
- Scope: Connecting one dedicated WhatsApp bot number per Wisp via in-process Baileys, encrypted session storage, fail-closed allowlists with LID resolution, and pairing from Wisp settings
- Related: [ADR 009](009-headless-server.md), [ADR 010](010-wisp-entity.md),
  [ADR 052](052-host-execution-and-simpler-permissions.md), [architecture](../architecture.md),
  [security](../security.md), SWE-197

## Context

People who run Wisps on a personal computer or a headless server want to talk to
a Wisp from WhatsApp without opening the desktop app or browser client.

We evaluated how `NousResearch/hermes-agent` solves this for self-hosted users:

1. **Baileys bridge vs. Meta Cloud API.** Meta's official WhatsApp Business
   Cloud API requires a Meta Business account, a public HTTPS webhook endpoint,
   and 24-hour customer-care window restrictions — a poor fit for a private
   self-hosted server on loopback or Tailscale. `@whiskeysockets/baileys`
   emulates a WhatsApp Web multi-device session with no public port, while
   carrying unofficial-protocol risk (breakage on WhatsApp Web updates or
   account restrictions if abused).
2. **In-process Node vs. sidecar bridge.** Hermes runs a separate Node.js
   subprocess behind a loopback HTTP API because its core is Python. Wisp Bot's
   backend already runs on Node.js (>=22.19), so Baileys can run directly in
   `backend/` behind an injectable `WhatsAppTransport` interface with no local
   HTTP server, pidfiles, or extra port allocation.
3. **Production failure modes proven in Hermes.** Real-world Baileys bots must
   defend against: empty allowlists silently allowing strangers, multi-device
   `@lid` senders failing phone-number allowlist checks unless LID mappings and
   alternate JIDs (`remoteJidAlt` / `participantAlt`) are consulted, `fromMe`
   echo loops, concurrent `sendMessage` calls racing on one socket, hanging
   sends without timeouts, and messages exceeding WhatsApp's 4,096-character
   limit.

Unlike Hermes (one agent per gateway profile), Wisp Bot manages several distinct
Wisps per environment.

## Decision

**Allow each Wisp to pair its own dedicated WhatsApp bot number (1:1 per Wisp)
as a conversational channel managed in `backend/` via in-process
`@whiskeysockets/baileys`, delivered in three incremental phases.**

### Product model

- **Conversational channel only.** WhatsApp is a channel for talking to a Wisp
  (its messages enter that Wisp's conversation and stay in sync with desktop and
  web). It is not a general-purpose outbound messaging tool for messaging
  arbitrary third-party contacts.
- **Bot mode only (`never` self-chat).** Each connected Wisp uses a dedicated
  phone number. Personal-account `self-chat` ("message yourself") is out of
  scope: it adds echo ambiguity and puts a personal WhatsApp account at risk.
- **One WhatsApp number per Wisp.** Pairing, session credentials, allowlist, and
  connection lifecycle belong to that Wisp inside its environment, under
  **Wisp settings → General → WhatsApp** (and **WhatsApp** in the phone
  settings list). There is no separate top-level "Integrations" settings screen.
- **Strict environment isolation.** WhatsApp settings and sessions live under
  the Wisp's config directory on the server that owns that Wisp, never copied
  between environments and never exposed to the renderer.

### Security and session storage

- **Encrypted Baileys auth state.** Baileys credentials and Signal keys are
  stored under `<wispConfigDirectory>/whatsapp/auth/` encrypted with the
  backend's `EncryptionService` (AES-256-GCM under the environment's master
  key). Wisp refuses to persist WhatsApp session state if secure storage is
  unavailable; plaintext `creds.json` files are never written.
- **Fail-closed allowlist with LID resolution.** Each Wisp's WhatsApp channel
  stores an explicit list of allowed phone numbers (normalized digits,
  international format without `+`). An empty allowlist allows **no one**.
  Incoming sender checks resolve both the encrypted `lid-mapping` entries and
  Baileys' alternate JIDs (`remoteJidAlt` / `participantAlt`). Group chats are
  ignored in v1.
- **Outbound echo and concurrency guards.** Each active socket serializes
  outbound sends through a per-socket queue with a 60-second timeout, chunks
  replies at 4,096 characters on line/word boundaries, and tracks recently sent
  message IDs in a bounded FIFO set (512 IDs) so `fromMe` echoes are dropped.
- **Tool approvals stay in the Wisp app.** In Phase 2, Wisps with **Allow
  everything** ([ADR 052](052-host-execution-and-simpler-permissions.md)) run
  autonomously; if a tool requires an approval card, the Wisp notifies the user
  in WhatsApp to review it in Wisp Bot rather than approving actions from chat
  text.
- **Unofficial protocol disclosure.** Both the UI and [security](../security.md)
  state clearly that Baileys uses an unofficial WhatsApp Web protocol and
  recommend a dedicated number and normal conversational volume.

### Phased delivery

- **Phase 1 (shipped):**
  - Shared contracts (`shared/whatsapp.ts`, `shared/contracts.ts`,
    `shared/runtime-operations.ts`, `shared/remote-protocol.ts`) and guarded
    backend handlers shared by IPC and HTTP.
  - `EncryptedWhatsAppAuthState` (`backend/whatsapp-auth-state.ts`),
    allowlist + LID matcher (`backend/whatsapp-allowlist.ts`), outbound queue /
    chunker / echo tracker (`backend/whatsapp-outbound.ts`), injectable
    `WhatsAppTransport` + Baileys adapter (`backend/whatsapp-transport.ts`),
    and `WhatsAppService` (`backend/whatsapp-service.ts`) wired into
    `BackendRuntime` (auto-reconnect of saved sessions on activation, clean
    teardown on `dispose` and `deleteWisp`).
  - Pairing via QR code (rendered with `uqr`) or 8-digit phone pairing code,
    live state updates over IPC/SSE, allowlist management, and disconnect
    (clearing encrypted session state) in **Wisp settings → General →
    WhatsApp** (desktop) and **WhatsApp** (phone).
- **Phase 2 (shipped):**
  - `WhatsAppChatBridge` (`backend/whatsapp-chat-bridge.ts`) routes authorized
    inbound WhatsApp DMs (deduplicated by `messageId`) through `MessageQueue`
    into the Wisp's real conversation, streams typing indicators (`composing`
    refreshed while working, `paused` when idle or waiting for approval),
    delivers completed replies chunked at 4,096 characters (tracking every sent
    message ID against `fromMe` echoes), handles multi-message turns and
    steered follow-ups (`follow_up_taken`), reports errors and cancellations,
    and notifies the WhatsApp chat when a tool approval waits in Wisp Bot.
- **Phase 3 (planned):**
  - Transcribe incoming voice notes via `TranscriptionService` and save
    incoming images and documents into the Wisp's workspace `inbox/`.

## Consequences

- Each Wisp can be reached on its own dedicated WhatsApp number directly from a
  headless Wisp server (such as a Raspberry Pi or VPS) without the desktop app
  running and without exposing any public webhook port.
- Tests inject a fake in-memory `WhatsAppTransport` and never open real network
  connections to WhatsApp.
- **Accepted risk:** `@whiskeysockets/baileys` relies on the unofficial WhatsApp
  Web protocol. WhatsApp protocol changes can temporarily break connectivity
  until Baileys is updated, and abusive automation can lead WhatsApp to restrict
  the linked number. Restricting to dedicated bot numbers and fail-closed
  allowlists limits blast radius.

## Decisions taken with the user

- WhatsApp is a conversational channel for talking to Wisps, not an outbound
  messaging tool for arbitrary contacts.
- Bot mode only: never link a personal WhatsApp account in `self-chat` mode.
- One dedicated WhatsApp number per Wisp, configured inside that Wisp's
  settings.

## Rejected alternatives

- **Meta WhatsApp Business Cloud API in v1:** requires a Meta Business account,
  business verification, and a public HTTPS webhook endpoint, which contradicts
  Wisp Bot's private loopback/Tailscale deployment model. The `WhatsAppTransport`
  boundary leaves room to add a Cloud API transport later if needed.
- **Separate Node HTTP bridge subprocess (Hermes pattern):** unnecessary inside
  a Node.js backend; running in-process removes loopback port allocation,
  pidfiles, bridge tokens, and IPC polling latency.
- **Shared global "Integrations" screen with one number routing across Wisps:**
  adds a competing settings concept beside Plugins and MCP servers and forces
  prefix routing (`@Wisp`) instead of a clean 1:1 Wisp identity per chat.
