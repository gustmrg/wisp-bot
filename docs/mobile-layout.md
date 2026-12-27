# Responsive mobile layout

On a phone, whichever way it is held, and at viewport widths up to 760px, the
renderer opens directly into the conversation with your Wisp, switching one
screen at a time between the chat, your Wisp's profile and settings, and
application settings. Search and application settings use full-screen dialogs
with their existing backend actions and focus management. Wider windows and
tablets show the conversation alongside the optional **Wisp settings** side
panel. The Electron window can be resized down to 360px wide to use this layout
locally.

A phone stays in this layout on its side, and the keyboard
does not change the layout. A device counts as a phone when a side of its
screen is shorter than 600px.

## Each Wisp's color

Each Wisp's color marks what belongs to it. The color is the one chosen for
the Wisp, or one derived from its name:

- **Avatars.** A Wisp sits on a soft disc of its color. A ring around it says
  what it is doing: an arc going round while it works, amber while it waits
  for an approval, and red after a failed reply.
- **The conversation.** The Wisp's light spills from the top of the chat. Its
  replies and its typing bubble are tinted with its color, and the composer's
  main button (voice or send) is filled with it. The person's own messages are
  neutral so the Wisp's color stands out. Under the name, the header shows the
  Wisp's role, or what it is doing ("Searching the web", or "Working…" when
  that is not known), "Waiting for your approval", or "Couldn't reply". A Wisp
  with nothing said yet introduces itself with the first paragraph of its soul.
  While it works, the tools it has used in this turn show as a trail of steps,
  each checked, failed, or still running. A running step says what the Wisp is
  doing, in the same words as the header. The typing bubble shows while the
  Wisp works, with no words beside it, and goes away while the Wisp waits for
  an approval. A tool is always named in words, never by its identifier.

## Approvals in chat

Pending tool approvals appear directly inside the conversation above the
composer. With more than one waiting, a summary bar shows how many there are
and offers **Allow all N once** for requests that can be answered in one tap;
jobs, directory access requests, and skills still need their own review.

## Your Wisp's profile

On a phone, the sliders button in the conversation header opens your Wisp's
profile: the Wisp large in its own light, its name, role, and soul, a switch
for its notifications, and a list of what it knows and does (Memory, Skills,
Workspace, Commands, Jobs). Chat goes back to the conversation; Edit, Model,
Access, Usage, and each row of the list open one page of its settings, titled,
with a way back to the profile. Edit edits the appearance, name, role, and
soul.

## Settings

**App settings** opens from the gear button in the conversation header and
starts with a profile card. One row shows the person's name and opens
**Profile & memory**. The other shows where the Wisp runs, the connection
state, and, in the browser app, this device's name, and opens Connections.
Below, the sections are grouped into **App** and **Environment**, in the
[same order as on the desktop](application-settings.md#application-settings-and-status), with **About** last
on its own card. Each has an icon, a title, and a one-line description, and
the sections of a group share one card.

## Draft and input behavior

Returning to the list, opening settings, or resizing the window retains the
current conversation draft. On mobile, Enter inserts a newline; the send button
sends the message.

The composer is a pill-shaped field between a + button and one main button.
The main button is voice input while there is nothing to send, send once there
is a draft, and stop while the Wisp works with nothing typed; typing during a
reply queues the draft, and stop moves into the field. The + opens Attach
files and Schedule send. A time picked there stays on the draft as a chip until
the main button, now a calendar, schedules it. A long press on the send button
(a right click on the desktop) offers the suggested times and schedules the
draft right away. The layout respects safe areas and follows the visual
viewport height when the software keyboard opens. It does not focus the
composer merely because a conversation was opened.

## Touch

These follow what the device can do, not the size of its screen, so a tablet
in the desktop panels gets them too:

- A tap dims the button under the finger, and lights up a row in a list.
- Message actions stay visible, since there is no pointer to reveal them.
- Form fields use 16px text, so the page does not zoom in on focus. Pinch zoom
  still works.
- Pulling down does not reload the app.
- The installed app keeps clear of the notch and the home indicator.
- The status bar follows the theme in **Settings → General**, even when it
  differs from the system's.

## On the desktop

The desktop opens directly on the single conversation column beside a slim left
quick-access rail for **New topic**, **Search**, **Voice call** (when
configured), direct shortcuts into **App settings** sections (**AI Model**,
**Plugins**, **MCP servers**, **Jobs**, **Automations**, **Token usage**, and
**Connections** when multiple environments are configured), and **App
settings** at the bottom. There is no top header bar: before the first message,
your Wisp introduces itself centered with starter suggestions; once messages
exist, your Wisp floats inside a circular orb centered at the top of the
conversation with its live state ring. The top-right corner keeps only the
**Wisp settings** button, which opens the side panel with General, Model,
Access, and Usage tabs; **App settings** remains a separate dialog. Approvals
are answered directly in the conversation.

In the dark theme a near-black Wisp lends the interface a silver tint instead
of its own color, so its glow and accents still show on the dark background.

## Scope

The mobile layout applies wherever the renderer runs in a narrow viewport or on
a phone's screen:

- **Desktop app.** The Electron window switches to it below 761px wide.
- **Browser app.** A Wisp server serves the same app to browsers through a web
  transport instead of the Electron bridge. A browser pairs once with a
  one-time code from `wispctl pair` and then uses the Wisps on that server.
  On a phone it can be installed to the home screen and opens full screen.
  See [Use Wisp in a browser or on your phone](remote-server.md#use-wisp-in-a-browser-or-on-your-phone)
  and [Pair devices](remote-server.md#pair-devices). Phones use the mobile
  layout whichever way they are held.

Opening the Vite dev server URL in a browser without either still shows the
bridge-required screen.

The browser app's service worker caches only the app's files, so it opens
without a network and reconnects when it can. Conversations, settings, and
API responses are never cached: reading or sending messages offline is not
supported.
