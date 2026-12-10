# Automations (event triggers)

An event trigger watches a granted plugin deterministically in the background without calling a model until something new arrives. When the plugin reports new or updated items, each event runs in its own isolated background session (one run per event), and only its final message reaches the Wisp's conversation.

For tasks that run on a calendar schedule instead, see [scheduled jobs](jobs.md).

## Supported plugin triggers

- **Linear — Issue updated (`linear_issue_updated`):** watches matching Linear issues (optional team, assignee, status, label, or project filter) and fires when an issue is created or updated.
- **Gmail — New email (`gmail_new_message`):** watches Gmail with an optional search query and unread-only filter, and fires when new matching messages arrive.

A Wisp can create triggers only for plugins that are configured, enabled in **Settings → Plugins**, and granted (`read` or `write`) to that Wisp.

## Creating and changing triggers

Triggers are created by asking a Wisp in its own conversation. The Wisp writes self-contained instructions and calls `create_trigger`.

The approval card shows the trigger's title, plugin source and filter summary, check interval, instructions, skills, and tools. Approving the card authorizes those tools for unattended event runs; **Block** rules still win, and **Allow everything** never covers creating or updating triggers.

Changing a trigger's filter, instructions, or adding tools (`update_trigger`) asks for approval again. Changing only the check interval does not. A Wisp also has `list_triggers` and `delete_trigger` for its own conversation's triggers.

### Default limits

- **Check interval:** minimum 2 minutes, default 5 minutes, maximum 24 hours.
- **Triggers per Wisp:** up to 10.
- **Events per check:** up to 5 new events queued per poll, up to 20 pending events per trigger.
- **Silent baseline:** the first check after creation captures the current state into the trigger's cursor without firing on existing items.

## Managing triggers

**Settings → Automations** lists every Wisp's triggers, grouped by Wisp, with the source, check interval, last check status, pending count, last run outcome, and recent runs (last 50 kept). From there you can:

- **Check now** to run a deterministic check immediately.
- **Pause** or **Resume** polling.
- Turn **Use memory** on or off (off by default, read-only when on).
- **Delete** a trigger and its pending events and runs.

Each Wisp's **Automations** settings section also lists its triggers at a glance and links to **Settings → Automations**.

## How event runs work

- Deterministic checks run inside the plugin credential boundary: credentials never leave the backend, OAuth tokens refresh automatically, and empty checks spend zero model tokens.
- Detected events are deduplicated by a stable key in SQLite and processed one run per event, sharing the backend's 2-slot background run pool with [scheduled jobs](jobs.md).
- External event data is explicitly framed as untrusted input in the run prompt, separate from the approved instructions.
- Runs use only the tools approved on the trigger card and never receive job, trigger, Wisp management, skill-saving, or memory-saving tools.
- A run can finish silently (`skip_delivery`) when nothing needs reporting, or persist up to 16 KB of state across runs (`save_job_state`).
- Delivered messages appear in the conversation with a **Trigger** badge, notify like a reply, and enter the Wisp's context so you can follow up.

## Failures and automatic pauses

- Poll failures back off exponentially up to 1 hour. After 5 consecutive poll failures, the trigger pauses and posts a notice in the conversation.
- If the plugin is disabled, its OAuth sign-in expires, or the Wisp's plugin grant is revoked, the trigger pauses immediately and posts a notice.
- After 3 consecutive event run failures, the trigger pauses and posts a notice.

Triggers are not available in [circles](circles.md). Both Pi and [Claude Code](models.md#claude-code) Wisps support triggers.
