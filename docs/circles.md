# Circles

A circle is a conversation between you and several of your Wisps. Each Wisp
in it keeps its own soul, skills, memory, model, plugins, and permissions,
on Pi or on Claude Code.

## Creating a circle

The create dialog (the button beside Search) creates a Wisp or a circle. A
circle has a name, a description of what it works on, which its Wisps read,
its members, and a lead. A circle gathers Wisps you already have, so create
a Wisp first. You can also ask **Chief** (or any Wisp) to inspect circles,
create a new circle, or update a circle's members, lead, description, or
responder mode — every creation or change asks in an approval card first.

A circle's gear (or "…" on a phone) opens its settings in **General** (name,
label, description, notifications), **Members** (members and lead),
**Workspace** (size, folder, and commands), and **Usage** tabs.

## An empty circle

Before the first message, a circle shows its members' avatars, its name, its
description, and suggested first messages that send when tapped. They ask
what the team can do, mention a member other than the lead, ask where to start
when the circle has a description, and ask to split a task between members.
A circle with one member offers only what fits one Wisp.

## Who answers

- A message that mentions members (`@Atlas`) goes to them, in the order they
  are first mentioned. The composer completes `@` from the circle's members.
  Names match without regard to case, and the longest name wins, so `@Ada`
  never matches `@Adam`.
- Any other message goes to the circle's **lead**, its first member. A small
  crown marks the lead after its name under the circle's name, on its avatar
  in an empty circle, and beside it in the **Members** list. A circle with
  one member shows no crown.
- A circle can let a [decision model](models.md#decision-model) choose instead.
  In its **Members** tab, **Without a mention, who answers** is **Lead** by
  default; **Decision model** stays disabled until one is chosen in
  **Settings → AI Model**. The model reads the message, the circle's recent
  messages, and each member's name, role, and the start of its soul, and the
  member it is sure of answers. That reply says **Chosen automatically**. When
  it is not sure, takes over 3 seconds, or fails, the lead answers, so a
  message is never lost or held up by it. Mentions and handoffs never go through
  the model.
- The Wisps a message goes to answer it one after another. Each reply finishes
  before the next Wisp starts, and each Wisp sees the replies before its own,
  labeled with their authors. Every reply shows its author's avatar and name,
  in its color, and the activity line names the Wisps working. While a Wisp
  works, its typing bubble also shows its avatar and name and takes its
  color, so you can tell who is working before its reply starts.
- Different Wisps can work at the same time. While one works,
  a message to another that is free is answered right away, and a Wisp that
  hands its task over is free for the next message. Each Wisp answers one
  message at a time, so a message to a busy Wisp waits above the composer, and
  a message that mentions no one waits for the lead. When a
  [decision model](models.md#decision-model) chooses, it chooses among the
  Wisps that are free, and one free Wisp simply answers, marked **Chosen
  automatically**. A Wisp that finishes says so in its own reply.
- A Wisp can hand the task to another member by mentioning it in its reply.
  Wisps are told to do this only when the task is another member's role and
  they cannot do it well themselves.
  One message from you allows at most three handoffs; then the circle waits
  for you. A Wisp cannot hand off to itself or to a Wisp outside the circle,
  and a Wisp whose turn already failed for your message is skipped.
- **Stop** stops every Wisp working and drops the turns still to come. Messages
  waiting above the composer are not dropped: they start once their Wisp is
  free. Queued and [scheduled messages](scheduled-messages.md) are routed the
  same way when the circle takes them.
- A member that fails, or has no usable model, gets a failed reply with the
  reason, and the next Wisp still answers.

## New topics

The composer's **+** menu offers **New topic**, as in a Wisp's own
conversation, and a message that begins with
[`/new`](context-and-memory.md#summarize-context-and-new-topics) does the same
before it is sent. It starts a new topic for every member with a model, once
they are all idle: each answers your next message without the circle's
context so far, and is told nothing said before it. Every message stays on
screen, a **New topic** line marks where it began, and members can still
search earlier messages with `search_history`. Each member's automatic
renewal follows its own **Context** settings and does not start a new topic
for the others. While the new topic starts, new messages wait for it.

## What a Wisp can do in a circle

Each member uses its own plugin and MCP grants and its own permissions, so
approval cards say which Wisp is asking. Its context policy and memory apply
as in its own conversation.

The circle has one **shared workspace** that every member reads and writes,
possibly at the same time, so a file can change while a Wisp works; attached
files go to its `inbox/` folder. Its size limit belongs to the
circle and is changed in its **Workspace** tab or in **Settings → Storage**.
Deleting the circle archives that workspace.

In a circle, Wisps cannot manage [jobs](jobs.md), which deliver to a Wisp's
own conversation.

## Commands in a circle

A member can run commands such as git, builds, and tests in the shared
workspace when both of these are on:

- **Run commands** in the circle's **Settings → Workspace**, off by default; and
- **Run commands** in the member's **Wisp settings → General → Commands &
  browser**.

Turning on the circle's setting asks you to confirm first. The tab names the
members who can run commands. A change applies from each member's next
message, without restarting the conversation. Turning it off also stops any
command still running and the circle's background processes.

When a member cannot run commands here, it is told which setting is off. If
you ask for work that needs commands, such as cloning a repository or running
tests, it says so before it starts, with the setting to turn on.

Commands run directly on the server, as the Wisp server's OS user, in the
circle's workspace or its project directory. They use the server's toolchain,
SSH keys, git access, and network. A repository cloned in a Wisp's own
conversation is not here: clone it once in the circle, and every member uses
that clone. Members share background processes, so a dev server one member
starts on `localhost` is reachable by the others.

Turn this on only for Wisps you trust together, working on repositories you
trust:

- A script or git hook one member leaves runs for whichever member runs it.
- Commands are not reviewed like file changes, so a member can change or
  delete another's work without an approval card. Keep work in git.
- A background process keeps running during other members' turns and can
  change files.

## Members and usage

Removing a member forgets that Wisp's history in the circle; adding it again
starts a new session. Removing a member while it writes a reply stops that
reply; the other members go on.

Each change to who is in a circle, or who leads it, shows as a line in the
conversation where it happened, on every device: "You added Zai", "You
removed Nova · stopped its reply", "Comet made Atlas the lead · approved by
you". Changes in a row show as one line, such as **3 changes to members**,
that opens to list them. Deleting a Wisp notes it in each circle it was in.
Only you see these lines: members are told who is in the circle now, never
the changes. A circle's **Usage** tab counts only what each member
used in that circle, while each Wisp's own usage and the
[token usage](token-usage.md) dashboard keep counting per Wisp. What the
decision model used is a **Decision model** row of its own in both: it comes
after the Wisps, shows how many times it chose who answers, and the last row
is then called **Total** rather than **All Wisps**.
