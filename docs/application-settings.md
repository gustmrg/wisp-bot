# Application settings and status

**Settings** (application-level) splits device-local preferences and
environment-scoped settings into two groups, the same way on the desktop and on
a phone:

- **App**: **General**, **Notifications**, **Shortcuts**, **Connections**, **Remote access**
- **Environment**: **AI Model**, **Providers**, **Voice input**, **Profile & memory**, **Plugins**, **MCP servers**, **Jobs**, **Templates**, **Token usage**, **Storage**

Within each group, related sections sit next to each other, and the ones used
most come first. **About** is informational, so it comes last, outside both
groups.

Where they are covered elsewhere:

- **Connections** and **Remote access**: [headless server](remote-server.md#connect-the-desktop-app)
  and [remote access to this computer](remote-server.md#remote-access-to-this-computer).
- **AI Model** and **Providers**: [AI models](models.md).
- **Plugins** and **MCP servers**: [plugins](plugins.md) and
  [remote MCP servers](mcp-servers.md).
- **Jobs**: [scheduled jobs](jobs.md).
- **Token usage**: [token usage](token-usage.md).

## Where each setting lives

A setting is saved in one of two places. **App** settings live on this
**device** and apply only to this app or browser. **Environment** settings live
on **This computer** or on a Wisp server, and every device connected to that
environment shares them. Each environment keeps its own, and nothing is copied
between them automatically.

When the desktop app has two or more environments saved, every panel under
**Environment** shows an environment selector in its header. Changing it lets
you inspect and edit another connected environment's settings without switching
your active conversation. If the chosen environment is not connected yet, the
panel shows its status with **Connect** and **Open Connections**. With a single
environment, or in the browser app, no selector is shown.

| Panel | Settings | Saved |
| --- | --- | --- |
| **General** | **Theme**, **Wisp colors**, **Conversation order**, **Show environments**, **Reply speed**, **Tool steps**, **Time format** | Device |
| **General** | **Timezone** | Device, and reported to the active environment |
| **General** | **Launch at login** | This computer's system |
| **Notifications** | Sounds, **Volume**, **System notifications**, **Mute the open conversation**, **Server connection notice** | Device |
| **Shortcuts** | **Voice input** shortcut | Device |
| **Connections** | Saved servers and their pairing | Device |
| **Remote access** | **Remote access**, **Address**, **Paired devices** | This computer |
| **AI Model** | **Default model**, **Reasoning**, **Maximum output tokens**, **Fallback**, **Background tasks** | Environment |
| **Providers** | API keys, subscription sign-in, Claude Code's status | Environment |
| **Voice input** | **Microphone** (device-local), **Send automatically**, **Provider**, **Model**, **Language**, **Fallback model** | Device |
| **Voice input** | API key, **Calls** ElevenLabs API key and **Voice** | Environment |
| **Profile & memory** | **Name**, **About you** | Environment |
| **Plugins** | Connections and their keys, **Default web providers**, which Wisps can use each one | Environment |
| **MCP servers** | Servers, their credentials, which Wisps can use each one | Environment |
| **Jobs** | Every Wisp's jobs | Environment |
| **Templates** | Saved templates | Environment |
| **Token usage** | Nothing to set; shows the environment's usage | Environment |
| **Storage** | Workspace size limits, and removing files and archives | Environment |
| **About** | Nothing to set; checks for updates | Device |

A few things can be reached from two places on purpose, and both change the
same value:

- A workspace's size limit, in **Storage** and in **Wisp settings → Workspace**.
- Which Wisps can use a plugin or an MCP server, in **Plugins** or **MCP
  servers** and in **Wisp settings → Access**.
- A Wisp's jobs, in **Jobs** and in **Wisp settings → Jobs**.
- A provider's API key, in **Providers** and in **Voice input**.

**Wisp settings** holds what applies to one Wisp, and some of it overrides a
default here: **Wisp settings → Model** overrides **AI Model**, while **Wisp
settings → Access** controls each Wisp's own file permissions, autonomous mode
(**Allow everything**), and integration access.

## First-run setup

Before the workspace opens, Wisp checks the minimum setup: a preferred name,
a global default model, and a saved API key for that model's provider. When
any of them is missing, a full-screen onboarding asks only for what is missing
and ends with a "You're all set" step. The check runs once per launch, so
changing settings later in a session does not interrupt it; the next launch
checks again.

Creating a Wisp also requires a usable model: either the global default with
a saved provider key, or a model chosen for that Wisp whose provider has a
saved key.

## General

- **Application** — theme, Wisp colors, conversation order, show environments, reply speed, and launch at login. With **Wisp colors** off, replies, the send button, and the selected conversation keep the neutral look instead of each Wisp's color.
- **Sidebar & Team** — on the desktop, the expanded sidebar shows compact **All**, **Working**, and **Unread** filter pills whenever you have two or more conversations. With more than one environment connected, the list shows the conversations of every connected environment, and rows from a server show its icon and name on a line under the preview. Turn off **Show environments** to show the name only on hover. **Team**, pinned at the top of the sidebar, opens a full-panel overview of pending approvals, Wisps, and circles (with a **This computer** / **All environments** toggle when multiple environments are configured).
- **Tool steps** — under **Settings → General → Application**, choose when
  tool steps show in Wisp conversations and circles on this device:
  **Never** (the default), **While working**, or **Always**.
  **While working** shows a group of steps until the Wisp writes on or its
  turn ends. Approval requests, reply errors, and the working indicator stay
  visible. Browser screenshots show and hide with their steps.
  Hidden steps remain in the saved transcript and return with **Always**.
- **Date and time** — timezone and time format.

## Profile & memory

- **You** — your **Name**, which your Wisps call you by and send to their AI
  provider when you chat. It also supplies the sidebar name and initials. It is
  required, saved in the selected environment's `user-profile.json`, and saved
  when you leave the field or press Enter. Busy Wisps pick up a new name after
  their current turn. Below it, **About you** lists what every Wisp in that
  environment knows about you: add, edit, remove, or export it as `USER.md`.
  See [memory](context-and-memory.md#memory).

**Timezone** defaults to auto-detect, which follows this device. Every date
and time in the app is shown in it: message times, day dividers, the
conversation list, search results, scheduled messages and reports. Times are
stored in UTC, so changing it never alters history. The app also reports the
zone to the server it is connected to, which saves it in
`user-time-zone.json`. Wisps then see the user's local date and time with
each message, and daily context renewal and new scheduled messages use the
same zone. Until the app reports a zone, a server uses its own.

**Plugins** and **MCP servers** open each connection in place, inside the
settings dialog. Removing a connection or a provider API key asks for an
inline confirmation first.

Preferences are stored locally in the renderer.

## Voice input

The composer's main button records a message while there is nothing to send
(also with `Ctrl+Space`, which can be changed under **Shortcuts**). A
recording lasts at most five minutes and is transcribed by a cloud
speech-to-text provider: **Groq** (the default), **OpenAI**, or **Mistral**,
with the model and the **Language** you speak (or auto-detect) chosen here,
along with the microphone. **Send automatically** sends the message as soon as
it is transcribed; otherwise the transcript waits in the composer for review.

Each provider needs its API key. A key saved in **Settings → Providers** is used
too, and **Voice input** links to it; see [subscription sign-in](models.md#subscription-sign-in)
for how a voice key and a ChatGPT sign-in coexist. In the browser app, voice
input needs HTTPS.

### Fallback model

**Settings → Voice input → Transcription → Fallback model** works like the
[fallback model](models.md#fallback-models) in **AI Model**: **Fallback model**
is a model a recording goes to when the provider above cannot transcribe it:
it cannot be reached, takes longer than 30 seconds, is rate limited or down,
rejects its key, or has no credit left. Only models from other providers
with a saved key are listed, since a provider that is down or refusing its key
fails all of its models at once. A fallback whose key is removed later, or
that is from the provider chosen above after a change, is shown as unavailable
and skipped. A recording that is empty, too long, or that a
provider could not read is not sent to the fallback, since it would fail the
same way, and no provider gets the same recording twice.

When transcription fails, the composer keeps the recording: **Try again**
sends it again to the providers as they are set then, so a key saved or a
fallback chosen in the meantime is used without recording anew.

### Recordings that stop early

The screen stays on while recording, where the browser allows it. A recording
that ends before you stop it is kept instead of lost: when the phone is locked
or the system takes the microphone, when the app reloads after losing its
server, or when you open another conversation. The conversation's composer
says so and offers **Transcribe** or **Discard**. Its text waits in the
composer for review, even with **Send automatically** on. A transcription that
had not finished is kept the same way, and offers **Try again**.

A kept recording stays with its conversation until it is transcribed or
discarded, or a new recording starts there. It lives in the app's memory, so
closing the app drops it, and **Esc** discards a recording in progress.

## Voice calls

A Wisp can take a voice call in its own conversation, not in a circle. Add an
ElevenLabs API key in **Settings → Voice input → Calls**; the phone button then
appears at the top of each Wisp's conversation. The key stays on the server:
ElevenLabs transcribes what you say and speaks the Wisp's replies, and the
Wisp answers with its usual model, tools, and memory.

Once the key is saved, **Voice** under **Calls** lists the voices in that
ElevenLabs account that have a recorded sample: the default voices and any you
added or made there. The chosen voice speaks for every Wisp without a voice of
its own, on every device connected to the environment. Press the play button on a voice in the list, or
beside the picker, to hear its sample before you choose. The sample is in the
**Language** set on this device when ElevenLabs has one in it; otherwise it is
the voice's usual sample, most often in English. Playing samples spends no ElevenLabs credit. **Automatic** picks a
voice that sounds native in the call's **Language**. If the chosen voice
leaves the account, the picker marks it unavailable, and a call says so
instead of speaking.

To give one Wisp a voice of its own, open **Wisp settings → General → Calls**
(on a phone, the profile's **Calls** row) and choose it under **Voice**. The
list and its samples are the same as in **Settings → Voice input**. **Default**
uses the voice chosen there. The Wisp keeps its voice on every device, and its
template does not include it.

During a call, a collapsible **Live transcript** panel and a call pill take the
composer's place. The live transcript streams both what you say and the Wisp's
reply as they happen, labeled with **You** and the Wisp's name. The pill shows
whether the Wisp is listening, working, speaking, or paused, a live audio level
meter, and how long the call has lasted, with buttons to stop the Wisp's reply,
mute the microphone, and end the call. What you say joins the conversation as a
message marked **Voice**, and the Wisp's replies are kept as usual, so the full
transcript stays in the conversation after the call ends and can continue in
text. A task the Wisp starts keeps running if you stop its reply or end the
call.

When you talk over the Wisp, the call adapts to room noise to avoid cutting out
on fans, typing, or short sounds. Short acknowledgements ("yes", "ok", "uhum")
let the Wisp keep speaking without cutting its audio; a stop word or sustained
speech pauses it and either stops the reply or sends your next message. Opening
another conversation ends the call. In the browser app, calls need HTTPS, like
voice input.

## Storage

**Storage** measures the space each Wisp's and circle's managed workspace takes,
largest first, with its largest folders and files, and lets you browse a
managed workspace folder by folder. Selected files and folders can be removed
after a preview of what will go; a removal from `inbox/` warns that messages
may refer to those attachments. External project folders bound to a Wisp or
circle are excluded from **Storage** so user repositories are never scanned or
offered for cleanup. Workspaces have no per-Wisp size limit and stop accepting
new files only when the disk drops to its 1 GiB reserve; see
[security](security.md#tool-authorization). The same panel lists the archives of
deleted Wisps and circles, which can be deleted permanently, and shows what
[recorded runtime events](token-usage.md#runtime-events) take when there are
any. Sizes are the files' logical lengths, not the space allocated on disk.

Storage keeps each workspace's last measurement, also across restarts in
`backend/storage-measurements.json`, so opening it measures only what changed:
a workspace is measured again after a turn or a job runs in its conversation,
after files are attached or uploaded, and after a removal from Storage. Each
deleted Wisp's or circle's archive is measured once. **Measured** shows the
oldest measurement on the page. Files changed outside Wisp, for example from
a terminal, show after **Refresh**, which measures every workspace and archive
again.

## Templates

**Templates**, also reached with the **Templates** button in the creation dialog,
lists ready-made Wisps: eight built in, **Chief** and one per starting soul,
and the ones saved on the connected server, as cards with a search and an
**All**, **Built in** and **Yours** filter. A template holds a Wisp's name,
role, soul, look, model, skills, commands setting, and the access
it asks for.

- Opening a card previews everything the template sets up.
- **Use** creates the Wisp at once, with nothing to fill in, and opens its
  conversation. Using a template again creates **Atlas 2**, and so on. Without
  a default model, **Use** creates nothing and leads to **AI Model**.
- A saved template with skills opens its preview first, and **Use template** or
  **Customize** there continues.
- Anything the template names that cannot be used here falls back to the
  default, and a notice says so (for example, a model without a configured key).
- Access the template asks for is never given by **Use**. The Wisp is created
  without it, and a notice points to its **Access** tab.
- **Customize** opens the creation dialog filled in, to choose a model or change
  the look, soul, or anything else before the Wisp exists. A template with skills
  or access adds a **Skills and access** step: skills start on, and every kind of
  access starts off until you turn it on. Plugins and MCP servers not set up here
  cannot be turned on.
- Saved templates can be duplicated, renamed, and deleted. Built-in templates
  come with the app and cannot be changed.
- **Import** reads a `.wisp-template.json` file, and **Export** in a saved
  template's preview writes one. When two or more environments are connected in
  the desktop app, **Copy to…** copies a saved template's credential-free,
  grant-free definition to another connected environment without copying
  credentials, access grants, or history.

A Wisp's settings and its profile page have **Save as template**, which keeps
the Wisp's current setup as a template on its server.

## Shortcuts

**Shortcuts** lists the keyboard shortcuts: search (`Cmd/Ctrl+K`), collapse or
expand the sidebar (`Cmd/Ctrl+B`), send (`Enter`), new line (`Shift+Enter`),
schedule a message (`Cmd/Ctrl+Shift+Enter`), and cancel a voice recording
(`Esc`). The voice input shortcut can be changed or reset; it needs `Ctrl`,
`Alt`, or `Super` with another key, or a function key.

## Launch at login

Available only in packaged Linux releases (`.deb` and AppImage). The desktop
process creates or removes `$XDG_CONFIG_HOME/autostart/wisp-bot.desktop`,
falling back to `~/.config/autostart` when the variable is unset or relative.
It opens the normal application window when an XDG-compatible desktop session
starts. No administrator permissions are needed.

The toggle reads the registration when Settings opens and when the window
regains focus. The legacy renderer preference is ignored; it never recreates
a registration removed or disabled outside Wisp. macOS, Windows, and
development builds show a disabled toggle with an explanation.

AppImage registration uses the original `APPIMAGE` path, not the temporary
mounted executable. Keep the AppImage in a stable location. After moving or
renaming it, open the new file and enable Launch at login again to update the
registration. Disable this option before removing the application.

## Notifications

The **Notifications** panel contains, in the desktop app, **System
notifications**, with a switch and a Test button per event; see
[below](#system-notifications). It also contains the app-level **Notification
sounds** toggle, a volume slider (0–100%), and, for each event, a sound and a
Test button.
Existing sound preferences are preserved. New settings default to full volume,
the **Chime** for all three events, and open-conversation muting off.

Each event's sound is **None**, **Chime**, **Marimba**, **Bell**, **Glass**,
**Pop**, or **Soft**. Choosing one plays it right away; **None** turns that
event's sound off. Every sound is made by the app as it plays, so nothing is
downloaded. In each of them a finished turn rises, an approval falls, and an
error falls lower, so the three stay apart.

- **Response completed** — plays when a Wisp finishes its turn.
- **Approval needed** — plays when a Wisp awaits tool approval.
- **Execution error** — plays when a Wisp's turn fails. Errors outside a turn,
  such as a rejected model change, stay silent.
- **Mute the open conversation** — skips sounds for the selected conversation
  while the app window is visible and focused; background conversations still notify.
- **App notices → Server connection notice** — the "Connected to" notice shown
  when you switch to a server; see [Updates (About)](#updates-about).

All live sounds respect both the global sound toggle and the individual Wisp's
notification toggle. Failed or cancelled turns do not also play the completion
sound. A new sound cuts off one still playing, so sounds never overlap. Volume
zero is silent. Test buttons preview an event's sound at the chosen volume, and
are disabled when its sound is **None**, global sounds are off, or volume is
zero. Settings are saved on this device; disabling sounds retains the volume
and each event's sound. There are no scheduled quiet hours.

System notifications are set apart: an event's **None** does not change its
system notification. With a window open those are silent; with every window
closed they play the system's own sound, which the system's notification
settings control.

### System notifications

The desktop app's main process shows native notifications and the Dock or
taskbar badge for the same events, and for a [job's](jobs.md) message, also
with every window closed while the app runs. The title is the Wisp's
name and the body the start of its reply, the approval's summary, or the
error. Clicking one opens that conversation. The conversation on screen is
skipped while the app has focus, and a Wisp whose notifications are off never
notifies. A notification shows after 3 seconds, and only if no device read the
conversation or answered the approval meanwhile; one already shown closes when
that happens. The badge counts unread conversations plus pending approvals. If
notifications never appear, they are turned off for Wisp in the system's
settings. The browser app has no system notifications.

## Updates (About)

Installed releases have explicit check, download, and restart-to-install
update steps. Checking runs only when you ask, and nothing downloads on its
own. The update feed is turned off in development ("Updates are available only
in an installed release").

After an update installs, Wisp reopens and says which version it updated to,
once per version on each device: reopening the window or the app afterwards
says nothing more until the next update.

Opening the app connects to its server without a "Connected to" notice. The
notice appears when you switch to a server, or when connecting took failed
attempts. **Don't show again** in it turns it off on this device, and
**Server connection notice** in **Settings → Notifications → App notices**
turns it back on; the
notices that a server was set up or updated always show.

- **Linux** (AppImage and `.deb`) downloads and installs updates in place. The
  `.deb` asks for the administrator password. See
  [installing on Linux](installing-on-linux.md).
- **Windows** downloads updates and installs them in place on restart. See
  [installing on Windows](installing-on-windows.md).
- **macOS** builds are ad-hoc signed rather than notarized, so they cannot
  install updates themselves. They show the new version and open the releases
  page instead. See [installing on macOS](installing-on-macos.md).

## Not connected yet

- Launch at login on macOS and Windows.
- System notifications in the browser app and on phones (Web Push, SWE-163).
