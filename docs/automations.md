# Automations (event triggers)

An event trigger waits in the background without calling a model until something happens: a granted plugin reports something new, or another system calls a [webhook](#webhooks). Each event runs in its own isolated background session (one run per event), and only its final message reaches the Wisp's conversation.

For tasks that run on a calendar schedule instead, see [scheduled jobs](jobs.md).

## Supported plugin triggers

- **Linear — Issue updated (`linear_issue_updated`):** watches matching Linear issues (optional team, assignee, status, label, or project filter) and fires when an issue is created or updated.
- **Gmail — New email (`gmail_new_message`):** watches Gmail with an optional search query and unread-only filter, and fires when new matching messages arrive.

A Wisp can create triggers only for plugins that are configured, enabled in **Settings → Plugins**, and granted (`read` or `write`) to that Wisp.

## Webhooks

A webhook starts a run when another system sends an HTTP request, such as a form that got a reply or a CI job that failed. Every Wisp can have one; no plugin is needed.

### Set one up

1. Turn on **Settings → Automations → Receive webhooks**. On a [Wisp server](remote-server.md#webhooks), its configuration turns it on instead.
2. Ask a Wisp in its own conversation, such as "when my form sends a reply to a webhook, draft an answer", and approve the card.
3. In **Settings → Automations**, choose **Create secret** on the new trigger. Copy the secret: it is shown once.
4. Copy the trigger's address, and give the other system both.

The Wisp never sees the secret, and Wisp keeps only a hash of it. If you lose it, choose **Replace secret**: the old one stops working at once.

### Send a delivery

```sh
curl -X POST http://127.0.0.1:8788/hooks/<id> \
  -H "Authorization: Bearer <secret>" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: reply-42" \
  -d '{"reply":"When do you open?"}'
```

The body is JSON or any other UTF-8 text, up to 16 KB. The answer comes as soon as the delivery is stored; the run happens afterwards.

| Answer | Meaning |
| --- | --- |
| `202` | Stored. A run starts when a slot is free. |
| `200` | A delivery with this `Idempotency-Key` was already stored. Nothing runs again. |
| `401` | The secret is wrong or missing, or the webhook does not exist. |
| `409` | The trigger is paused. The delivery is not kept. |
| `413` | The body is over 16 KB. |
| `415` | The body is not UTF-8 text. |
| `429` | More than 10 deliveries in a minute, or 20 already waiting. `Retry-After` says how many seconds to wait. |

Without an `Idempotency-Key`, every delivery is its own event. Wisp remembers the keys of a trigger's last 200 deliveries.

A paused trigger refuses deliveries instead of keeping them, so the sender knows, and resuming does not start a burst of old runs. What was already waiting runs after you resume.

The secret goes only in the `Authorization` header. A system that cannot send that header needs something in between that adds it.

### Receive from the internet

The receiver listens on this computer only. To let an outside system reach it, forward its port yourself. Wisp never does this, and never runs the commands below.

With [Tailscale Funnel](https://tailscale.com/kb/1223/funnel):

1. Turn on Funnel for your Tailscale network, if it is not on yet.
2. Run `tailscale funnel --bg --https=8443 http://127.0.0.1:8788`.
3. Give the other system `https://<machine>.<tailnet>.ts.net:8443/hooks/<id>`.
4. To stop, run `tailscale funnel --https=8443 off`.

Use a port other than 443. Funnel makes everything on its port public, and port 443 is where [remote access](remote-server.md#remote-access-to-this-computer) serves the Wisps themselves.

With a reverse proxy, forward one HTTPS host to the port. In Caddy:

```text
hooks.example.com {
  reverse_proxy 127.0.0.1:8788
}
```

Always forward the webhook port (8788), never the server's own (8787). Check it with `https://<address>/health`, which answers `{"status":"ok"}`.

### Restarts

A webhook run never repeats. If Wisp stops during a run, that run is recorded as failed and a notice in the conversation tells you, because it may already have acted outside Wisp. Deliveries that were still waiting run when Wisp starts again. While Wisp is closed, nothing receives deliveries.

## Creating and changing triggers

Triggers are created by asking a Wisp in its own conversation. The Wisp writes self-contained instructions and calls `create_trigger`.

The approval card shows the trigger's title, its source with the plugin's filter and check interval, instructions, skills, and tools. Approving the card authorizes those tools for unattended event runs; **Block** rules still win, and **Allow everything** never covers creating or updating triggers.

Changing a trigger's filter, instructions, or adding tools (`update_trigger`) asks for approval again. Changing only the check interval does not. A Wisp also has `list_triggers` and `delete_trigger` for its own conversation's triggers.

### Default limits

The first three do not apply to webhooks, which have [their own limits](#send-a-delivery).

- **Check interval:** minimum 2 minutes, default 5 minutes, maximum 24 hours.
- **Events per check:** up to 5 new events queued per poll.
- **Silent baseline:** the first check after creation captures the current state into the trigger's cursor without firing on existing items.
- **Triggers per Wisp:** up to 10.
- **Pending events:** up to 20 per trigger.

## Managing triggers

**Settings → Automations** lists every Wisp's triggers, grouped by Wisp, with the source, check interval, last check status, pending count, last run outcome, and recent runs (last 50 kept). A webhook shows its address, secret, and latest deliveries instead of an interval. From there you can:

- **Check now** to run a deterministic check immediately.
- **Pause** or **Resume** the trigger.
- **Create secret** or **Replace secret** for a webhook.
- Turn **Use memory** on or off (off by default, read-only when on).
- **Delete** a trigger and its pending events and runs.

Each Wisp's **Automations** settings section also lists its triggers at a glance and links to **Settings → Automations**.

## How event runs work

- Deterministic checks run inside the plugin credential boundary: credentials never leave the backend, OAuth tokens refresh automatically, and empty checks spend zero model tokens.
- Events are deduplicated by a stable key in SQLite and processed one run per event, sharing the backend's 2-slot background run pool with [scheduled jobs](jobs.md).
- External event data, including a webhook's whole body, is explicitly framed as untrusted input in the run prompt, separate from the approved instructions.
- Runs use only the tools approved on the trigger card and never receive job, trigger, Wisp management, skill-saving, or memory-saving tools.
- A run can finish silently (`skip_delivery`) when nothing needs reporting, or persist up to 16 KB of state across runs (`save_job_state`).
- Delivered messages appear in the conversation with a **Trigger** badge, notify like a reply, and enter the Wisp's context so you can follow up.

## Failures and automatic pauses

- Poll failures back off exponentially up to 1 hour. After 5 consecutive poll failures, the trigger pauses and posts a notice in the conversation.
- If the plugin is disabled, its OAuth sign-in expires, or the Wisp's plugin grant is revoked, the trigger pauses immediately and posts a notice.
- After 3 consecutive event run failures, the trigger pauses and posts a notice.

Triggers are not available in [circles](circles.md). Both Pi and [Claude Code](models.md#claude-code) Wisps support triggers.
