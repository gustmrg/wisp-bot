# ADR 053: Changes to a circle's members in its transcript

- Status: Accepted
- Date: 2026-12-01
- Decision owners: Wisp product and conversations
- Scope: Showing in a circle's conversation who joined, who left, and who
  leads, and drawing context renewals apart from other lines
- Related: [ADR 006](006-paged-conversation-transcripts.md),
  [ADR 011](011-circles.md), [ADR 042](042-wisps-working-at-the-same-time.md),
  [ADR 049](049-wisp-communication-and-management.md), SWE-378

## Context

A circle's members and lead change in its settings, or through a Wisp's
`update_circle` and `delete_wisp` tools. The conversation never said so: the
header and the circle's panel show who is in it now, but someone reading the
conversation later cannot tell when a Wisp joined or left, who changed it, or
why a reply stopped halfway.

What the conversation could already show:

| Line | Type | Stored | Members read it |
|---|---|---|---|
| Date between days | `time`, added by the app | No | No |
| New topic, context summarized | `time` (`context:` ID) | Yes | No |
| A job paused itself | `time` | Yes | No |
| A job was created or changed | `card` | Yes | No |
| Who the decision model chose, fallback model, schedule, job | Marks on a reply | Yes | No |
| A reply failed or stopped | Marks on a reply | Yes | No |

Every `time` line looked the same: small grey text, centered. A new topic,
a job pausing, and a date read with the same weight.

## Decision

**A change to who is in a circle, or who leads it, is a message of its own
type, `circle_change`, stored in the transcript where it happened and shown
as a sentence on a muted pill. Members never read it. A new topic and a
summary are drawn as a line across the conversation.**

### 1. A type of its own

`circle_change` keeps who made the change (`actor`: the person, or a Wisp
with the person's approval), who joined (`added`), who left (`removed`, each
with `stoppedReply` when leaving stopped the reply it was writing), whether
they left because they were deleted (`deleted`), and the new lead (`lead`,
with `leadLeft` when the lead changed because the former lead left). Wisps
are named as they were then, so the line reads the same after a rename or a
deletion. `text` holds the same sentence.

A `time` line with fields of its own was considered: older apps would have
shown its text without change. A type of its own keeps the change apart from
lines the app adds or that come from jobs, and lets each part be checked.

### 2. When it is written

`ConversationService.update` compares the members before and after an edit
and writes one message per edit, so changing several members at once is one
line. An edit that changes neither who is in the circle nor its lead (a name,
a description, a new order with the same lead) writes nothing.
`deleteWisp` writes one in each circle the Wisp was in. Who was writing a
reply is read from the circle's turn events before the members' agents
stop, since removing a member stops its turn (ADR 011).

The message is written after the change is saved. If it cannot be saved, the
change stands and the failure is logged.

### 3. Who sees it

Only the person. It is stored and pushed like any notice, so every device
shows it as it happens and when the conversation opens later. Members read
only messages and replies (`unseenMessages`, `routingInput`), and are told the
circle's current members in their system prompt, as before. A test keeps it
that way.

It is not news: it does not count as unread or notify, but it is the
conversation's preview, like a job notice. It is not searchable.

### 4. How it looks

- A sentence on a muted, rounded background, centered, one line, truncated
  on a narrow screen; Wisp names in medium weight; its time on hover.
- Text only: no icons or emoji.
- Consecutive changes show as one line, **N changes to members · Show**, that
  opens to list them.
- `text-dim`, not `text-faint`: faint 10px text measured below 4.5:1 on the
  dark background.
- A new topic and a summary are a line across the conversation with the words
  in the middle, read from their `context:` IDs, so those stored earlier draw
  the same. Dates and job lines stay as they were.

### 5. Older versions

No store change: messages keep their bodies as JSON, and the search index
gives an unknown type no text.

- **An older backend** reading a newer database leaves out a message it cannot
  read rather than failing its page (`readableMessage`).
- **An older app** connected to a newer server receives the message and hides
  it, as it hides a reply with no text.

So `STORE_VERSION`, `MIN_READER_VERSION`, and `REMOTE_PROTOCOL_VERSION` stay
as they are, and going back a version stays possible. The changes are then
missing there, not broken.

## Consequences

- A circle's conversation tells its own history of who was in it.
- Removing a member that was answering says so, rather than leaving a reply
  marked stopped with no reason.
- A Wisp does not learn that a member left or joined, only who is in the
  circle now.

## Not decided here

- Marking a new topic in a circle with who starts it, and a summary of the
  previous one.
- A setting to hide these lines.
