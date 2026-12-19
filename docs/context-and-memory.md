# Context and memory

Open **Wisp settings → General → Context** (on a phone, the profile's
**Memory** row) to configure context renewal for a Wisp. By default, the next
message after 24 hours of inactivity starts a new topic, but only when the
active context is at least 12,000 tokens. **On renewal** can instead summarize the context and continue, which
costs a summarization request and keeps the summary in every later request;
starting a new topic sends only the system prompt, memory and the new
message, and the Wisp can still reach earlier messages with `search_history`.
The thresholds are configurable (inactivity between 1 and 720 hours; minimum
context between 1,000 and 200,000 tokens). Optional daily renewal uses
the timezone from **Settings → General**, is evaluated on the next message,
and also requires the minimum context size. Nothing runs just because the clock passes the
configured hour. Native Pi compression near the model's context limit remains
enabled even with manual renewal selected.

Context controls require a configured Pi session and cannot interrupt a
response, queued message, or tool approval.

## Summarize context and new topics

**Summarize context** retains decisions, goals, pending work, references and
about 4,000 tokens of recent conversation using Pi's compaction boundaries. The
exact retained size depends on message boundaries. The summary is available in
settings. Summarization failure preserves the existing context and reports an
error rather than dropping history or sending the new message without
continuity.

**Start new topic** explicitly clears the active conversation context while
keeping all messages on screen, the local transcript, Wisp identity, model and
memory. The composer's **+** menu offers **New topic** too, in a Wisp's
conversation and in a [circle](circles.md#new-topics).

A Wisp's conversation reads as one continuous chat: no line marks where a new
topic started or the context was summarized. A circle still marks its new
topics, since they apply to every member.

## Restore context

A new topic can be undone, whether you started it or renewal did. Right after
it starts, the composer shows **New topic started.** with **Undo**. Once you
send a message, hover over that first message (on a phone, it shows below the
message) and choose **Restore context**. The Wisp gets back the context from
before the new topic and is told what was said since.

Only the latest new topic can be restored, once, and only in a Wisp's own
conversation. On Claude Code, what was said since is kept only until the next
message; if Wisp restarts before it, the Wisp still resumes its earlier
context but is not told what was said since.

To start a new topic as you send a message, begin it with `/new`, as in
`/new What should I pack for Lisbon?`. `/new` alone only starts the topic.
It works in the app, on desktop and in the browser, when the Wisp (or every
Wisp in a circle) is idle. Messages from WhatsApp, scheduled messages, and
messages waiting in the queue are sent as written, so a scheduled or queued
message cannot start with `/new`.

## Memory

**Memory** is a list of one-line entries, stored locally and included in every
model request. It survives new topics and restarts; facts are not promoted
from summaries into permanent memory. It comes in two lists:

- **About you** (`USER.md`): facts and preferences about you, shared by all of
  your Wisps, up to 1,500 characters. Open **Settings → General** to see it,
  under your name. It is there even before you create a Wisp.
- **This Wisp** (`MEMORY.md`): what only this Wisp remembers, up to 4,000
  characters. Open **Wisp settings → General → Memory** to see it.

Ask a Wisp to remember something ("remember that I prefer short answers") and
it calls `save_memory`; an approval card shows the exact change, and nothing is
written until you allow it. A Wisp also saves lasting feedback on how it talks
or behaves ("stop using that emoji", "be less formal"), but not one-off
requests ("no emoji in this one"). During a conversation, it never saves other
facts it infers about you, credentials, or anything from web pages, files, or
tools. [Dreaming](#dreaming) can save what you said later, while the Wisp is
idle.

To skip the card, set **Save memory** to **Allow** in the Wisp's **Access**
tab. The Wisp then adds and changes entries without asking and says what it
saved; removing an entry still asks. **Allow everything** skips the card for
removals too. Each entry shows who wrote it (you or a
Wisp) and when, and can be edited, removed, or restored later. **Edit as text** edits a list one line per entry and shows
what will change before saving; lines left as they are keep their history.
Each list can be exported as Markdown. Deleting a Wisp keeps its `MEMORY.md`
in the archive.

### Turn memory off

Turn off **Use memory** at the top of **Wisp settings → General → Memory** to
run a Wisp without memory: for a throwaway conversation, a work Wisp that
should not pick up personal context, or to try the model without any. From the
next message, the Wisp reads neither list, has no `save_memory`, and says that
memory is off when you ask it to remember something. Its jobs run without
memory too, and it does not dream. The conversation header shows **Memory
off**, which opens the Wisp's settings.

Nothing is deleted. Both lists stay in settings, where you can still edit
them, and turning memory back on gives the Wisp the same entries in the same
order. `USER.md` is shared, so your other Wisps keep using it.

### Dreaming

While a Wisp's conversation is quiet, it can review what you said since its
last review and update its memory without asking. This is dreaming. It needs a
model: choose one in **Settings → AI Model → Background tasks → Dreaming**
(see [dreaming model](models.md#dreaming-model)). Until you do, no Wisp dreams.

- A Wisp dreams once its conversation has been idle for 30 minutes and you
  wrote at least two messages since its last dream. Its first dream reads only
  the conversation's last 100 messages.
- The dreaming model reads your messages, the Wisp's replies as context, and
  the Wisp's memory. It saves only what you said that will still matter in a
  month. Each change must quote your own words, and changes whose quote is not
  in your message are dropped.
- It can add to **About you**, but never changes or removes its entries. It
  can add, change, merge, and remove **This Wisp** entries.
- It leaves out messages that came through
  [WhatsApp](security.md#whatsapp-channel), with their
  replies, since anyone allowed there may have written them. It also leaves out
  turns where the Wisp searched or read the web, used its browser, ran
  commands, used an integration or MCP server, asked another Wisp, or saved
  memory, and messages from jobs and triggers.
- When a dream changes memory, a line such as **Memory updated while idle · 1
  added** appears in the conversation. Entries it writes show the Wisp as
  their author; edit, remove, or restore them like any other.
- A dream that fails writes nothing and is tried again after 15 minutes, then
  an hour, then 6 hours. Dreams share the two background slots of jobs and
  triggers.

To stop one Wisp from dreaming, turn off **Dreaming** in **Wisp settings →
General → Memory**. It then saves to memory only when you ask.

## Skills

Ask a Wisp to save a workflow as a skill and it drafts reusable instructions
for you to approve; the approval card shows exactly what will be saved. Each
Wisp sees the names and descriptions of its own skills and loads one when a
request matches. Attach a SKILL.md and ask the Wisp to save it, and it saves
the file as written after your approval. **Wisp settings → General → Skills**
lists, imports, deletes, and opens the folder holding them.

## History search

A Wisp's context can hold only the current topic, but the conversation keeps
going. When you mention something the Wisp no longer has in context, it looks
it up with `search_history` before saying it doesn't know.

`search_history` searches this conversation's transcript, including messages
from before a new topic, a summary, or a change between Pi and Claude Code.
Messages that contain every word come first; when none does, messages with any
of the words are returned. Each result shows the question or reply around it,
with the time it was sent in your time zone. The Wisp can also limit a search
to days, for example when you ask about "last Tuesday". Words need at least 3
characters.

It is a tool the Wisp calls, separate from the app's search dialog
(`Cmd/Ctrl+K`), which searches every conversation for the exact text you type.

## Usage

Each dream's tokens count in the Wisp's row of **Usage**, under the dreaming
model. Usage totals include summarization input/output and cache tokens. Summary costs
use the runtime's persisted estimate when positive and available; unavailable
estimates remain unknown. The Usage tab identifies the summarization token
subtotal. See [token usage](token-usage.md).
