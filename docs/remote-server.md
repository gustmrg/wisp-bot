# Headless Wisp server

The Wisp server is the backend: conversations, agents, credentials, and
tools. The desktop app is always its client. On **This computer**, the app
starts the server as a child process and talks to it exactly as it talks to a
server on another machine.

Run the server by itself on a Linux machine ([Install](#install))
and Wisps keep working when no client is connected: closing a client only
closes its connection. The desktop
app connects to such a server over SSH or a private HTTPS address; see
[Connect the desktop app](#connect-the-desktop-app). When asked to, the server
also serves the app to browsers, which you can install on a phone; see
[Use Wisp in a browser or on your phone](#use-wisp-in-a-browser-or-on-your-phone).

## What runs where

The server owns everything the desktop backend owns: conversations, Pi
sessions, model and plugin credentials, MCP connections, skills, workspaces,
tool policy, and approvals. Its data directory has the desktop's layout under
`backend/`, plus server state:

```text
~/.local/share/wisp/          # WISP_DATA_DIR, mode 0700
├── backend/                  # Same stores as the desktop's userData/backend
├── server.sqlite             # Server identity, paired devices, pairing codes
├── instance.lock             # Held while a server owns the directory
└── admin.sock                # Owner-only administrative socket
```

A few actions need a screen on the server's computer: opening a Wisp's folder
and picking files to attach. The server asks the desktop app that started it
to do these, through `hostRequest` events; for any other device, opening
folders returns an `unsupported` error, and other devices attach files by
picking them on their own screen and uploading them. Updates and launch at
login are desktop-only and are not offered.

Signing in to an MCP server with OAuth works from any device; see
[OAuth sign-in from another computer](#oauth-sign-in-from-another-computer).

### OAuth sign-in from another computer

An OAuth sign-in redirects the browser to `http://127.0.0.1:<port>/callback`,
which only reaches a listener on the computer the browser runs on. The server
chooses how to receive it for the device that started the sign-in:

- **The desktop app on the server's computer**: the server listens on its own
  loopback and the app opens the browser, as on a single computer.
- **The desktop app on another computer**: the server asks the app, through
  `oauthListen`, `oauthRedirect`, and `oauthClose` host requests, to listen on
  that computer's loopback and open the browser there. The app checks the
  flow's `state` and returns only the redirect's query string; the server
  checks the state again and exchanges the code with its PKCE verifier, which
  never leaves the server, and keeps the tokens in its secret store. The app's
  listener accepts loopback connections only, serves one redirect, and closes
  when the sign-in ends, is cancelled, or times out, when the app leaves the
  server, and on its own after 10 minutes.
- **The browser app, a phone, or an older desktop app**: the sign-in form
  shows **Open the sign-in page**. After approving, the browser lands on a
  `http://127.0.0.1:…/callback?code=…&state=…` address that does not load;
  pasting it into **Address after sign-in** finishes the sign-in. An address
  from another sign-in, or anything that is not a sign-in result, is refused.

A host request that its device cannot answer in time, or whose device
disconnects, fails, and the sign-in ends without storing credentials.

## On this computer

The desktop app starts `server/main.js` with its own Electron runtime as Node
(`ELECTRON_RUN_AS_NODE`), using the app's data directory, so conversations
created by earlier versions stay where they are. The first stdin line carries
the credential key and a one-time pairing code; stdin stays open, and the
server shuts down when it closes, so it never outlives the app, even after a
crash. The key is random and kept encrypted by the system keychain
(`local-server-key.json`). Once you choose a connection, the local server keeps
running in the background, so **This computer**'s Wisps keep working and stay
in the conversation list while you use another server. It always stops, after
its Wisps settle, when you quit. Disabling Electron's `RunAsNode` fuse would
break this mode.

Later stdin lines are administrative commands, the same ones `admin.sock`
serves plus `expose`, which opens or closes the remote access port, each
answered on its own stdout line: the desktop app's server opens no admin
socket, so only the app that started it can pair and revoke devices.

### Remote access to this computer

**Settings → Remote access** lets your phone or other devices pair with the
Wisps on this computer, the same way they pair with a Wisp server. It is
separate from **Connections**, which chooses where this app's Wisps run.

With Tailscale installed and signed in on this computer, turning remote
access on takes one click: Wisp runs
`tailscale serve --bg --yes --https=443 http://127.0.0.1:<port>` itself and
takes the address from `tailscale status --json` (`Self.DNSName`). It looks
for the CLI on `PATH` and where each platform installs it, since apps started
from a desktop do not get a shell's `PATH`: the app bundle and Homebrew on
macOS, `Program Files` on Windows, and `/usr/bin`, `/usr/local/bin`, or
`/snap/bin` on Linux. Wisp:

- never uses Funnel;
- never replaces a serve already at `https://<machine>/`: it uses one that
  already forwards to Wisp's port, and refuses anything else;
- records whether it added the serve, and removes only that one when remote
  access is turned off (`tailscale serve --https=443 --set-path=/ off`), and
  only while it still forwards to Wisp's port. Changing the port moves it.

When Tailscale cannot do it, the section says what to do: install Tailscale or
sign in; turn on Serve or HTTPS certificates for the tailnet at the link
Tailscale gives; or, on Linux, run `sudo tailscale set --operator=$USER` once
so Wisp may change Tailscale's settings. Nothing changes until then.

Without Tailscale, or with **Set it up by hand**, the section walks through
three steps instead: run the `tailscale serve` command it shows, enter the
address Tailscale gives this computer, and turn remote access on. Wisp then
leaves Tailscale's settings to you.

Either way, before it turns on, the app requests `<address>/health` and
compares the server ID there with its own server's; when the address does not
lead to this computer's server, nothing changes and the section says what to
fix (Tailscale not reachable, nothing forwarded to the port, or another Wisp
server behind it). After that, a switch turns remote access on and off, and
**Edit** changes the address or port, checked the same way. While remote
access is on:

- The local server keeps running whichever connection is chosen, and the app
  keeps running in the tray with every window closed. **Quit Wisp** in the tray
  menu, or quitting the app, stops it after its Wisps settle, as before; it
  never outlives the app. The app starts it again if it stops.
- The server opens a second loopback port (8787 unless you pick another) and
  serves the browser app; the app keeps using the server's own port. It still
  listens on loopback only. Reach it through a private HTTPS proxy, never by
  publishing the port:

  ```sh
  tailscale serve --bg http://127.0.0.1:8787
  tailscale serve status        # shows https://<machine>.<tailnet>.ts.net
  ```

  The server then accepts that host name, as a `--public-origin` would, marks
  session cookies `Secure`, and puts it in pairing links. Only an exact HTTPS origin is accepted. Do not use Funnel.
- **Show QR code**, under **Pair a device**, shows a QR code of
  `<address>/#pair=<code>` and the code. They are the code from `wispctl pair`,
  with the same rules: single-use, valid for 10 minutes, and limited to ten
  failed attempts a minute. A device paired this way acts for this computer's owner and reaches
  everything the browser app does, but never opens folders or file pickers
  here: only this computer's own app is a local device.
- While the QR code is on screen, the section watches for the device that
  scans it, then closes the QR code and lists it under **Paired devices**.
  **Revoke** signs a device out and ends its sessions. This computer's own app
  pairs by itself and is never listed.

Turning remote access on or off, or changing its address or port, opens or
closes that second port through an administrative command, without
restarting the server: the app stays connected and Wisps keep working. Turning
it off returns to the default: no second port, no browser app, and the server
stops when another connection is chosen. Devices stay paired, but cannot reach the server
until remote access is on again. The setting is kept in `remote-access.json`
in the app's data directory.

On Linux, the tray needs a desktop with a system tray (StatusNotifier); without
one, closing the last window leaves Wisp running with no icon. Launching Wisp
again opens its window.

## Install

You need a Linux machine on x64 or arm64 with systemd, glibc 2.28 or later,
and access to github.com. It does not need Node.js: the server ships as a
[server archive](#from-a-server-archive) that brings its own. Install it
[from the desktop app](#from-the-desktop-app), which also updates it, or run
an archive's setup on the machine, as the account that should own the Wisps:

```sh
wisp-server-<version>-linux-<arch>/bin/wispctl setup
```

It installs the server, starts it, and prints what to do next, including a
pairing code. In detail, it:

1. copies the archive to `~/.local/lib/wisp-server/versions/<version>`;
2. creates the master key `~/.config/wisp/master.key` (mode 0600) and
   `~/.config/wisp/server.env`, which holds the settings below;
3. writes `~/.local/bin/wispctl`, the administrative command;
4. installs and starts the systemd user unit `wisp`, and enables lingering so
   Wisps keep working after you log out (if that needs administrator rights,
   it tells you the `sudo loginctl enable-linger` command to run);
5. waits until the server answers, then prints a pairing code.

The master key encrypts provider, plugin, MCP, and voice credentials. Keep a
copy outside the server: without it, saved credentials cannot be read and must
be entered again. The server refuses a key file that other accounts can read.
Without a key the server still starts, but every credential save fails with
`secure_storage_unavailable`.

Run `wispctl setup` again whenever you like: it keeps the key and your
settings, skips what is already installed, and restarts the service only when
something changed. To update, run the setup of a newer archive, or choose
**Install or update the server** in the desktop app.

| Option | Effect |
| --- | --- |
| `--port PORT` | The port the server listens on (default `8787`) |
| `--public-origin URL` | The `https://` address of a private proxy; see [browser or phone](#use-wisp-in-a-browser-or-on-your-phone) |
| `--web`, `--no-web` | Serve the browser app, or stop serving it; see [browser or phone](#use-wisp-in-a-browser-or-on-your-phone) |
| `--data-dir DIR` | Where the server keeps its data (default `~/.local/share/wisp`) |
| `--no-service` | Only install the files, and print the command that starts the server |
| `--no-pair` | Do not print a pairing code |
| `--json` | Print the result as JSON; progress goes to stderr |
| `--until-stdin-closes` | Stop, before starting the service, when stdin closes; the desktop app cancels this way |
| `--update-id ID` | Name the run in the update record (a UUID); the desktop app passes one to follow its update |

Options you pass are saved in `server.env`, so later runs keep them.

### From a server archive

Each release also publishes the server as an archive with Node.js included,
so the machine needs neither Node.js nor npm. Archives exist for Linux on
x64 and on arm64 (such as a Raspberry Pi with a 64-bit system), with glibc
2.28 or later:

| Distribution | Supported from |
| --- | --- |
| Debian, Raspberry Pi OS (64-bit) | 10 (buster) |
| Ubuntu | 20.04 |
| Fedora, RHEL and its rebuilds | Fedora 29, RHEL 8 |

Alpine and other musl-based systems, and 32-bit ARM, are not supported; use
[Docker](#docker) there. Download the archive of a version and the release's
checksums, check them, and run the setup inside the archive:

```sh
version=0.27.0
arch=$(uname -m | sed 's/x86_64/x64/; s/aarch64/arm64/')
base=https://github.com/gustmrg/wisp-bot/releases/download/v$version
curl -fLO "$base/wisp-server-$version-linux-$arch.tar.gz"
curl -fLO "$base/SHA256SUMS.txt"
sha256sum --check --ignore-missing SHA256SUMS.txt
tar -xzf "wisp-server-$version-linux-$arch.tar.gz"
"wisp-server-$version-linux-$arch/bin/wispctl" setup
```

The setup takes the options above. It copies the
archive to `~/.local/lib/wisp-server/versions/<version>` and points
`~/.local/lib/wisp-server/current` at it; the service and `wispctl` run
through `current`, with the archive's Node.js. The downloaded folder can be
deleted afterwards. To update, run the setup of a newer archive the same way.

The desktop app has these steps as one command for its own version: open
**Settings → Connections**, expand **How to set up a Wisp server**, and choose
**Copy command**. Paste it into a terminal on the machine. It checks the
download against the SHA-256 the app carries instead of `SHA256SUMS.txt`, and
installs the archive the way the app does [over SSH](#from-the-desktop-app),
then runs the setup, which prints a pairing code.
`wispctl version --check` shows the version and checks that the machine can
run it.

### From the desktop app

If the machine accepts SSH connections from your computer, the app can run the
setup for you. Add the server under **Settings → Connections** with the SSH
option, then choose **Install the Wisp server** (it also appears when a
connection fails). The app asks first, then connects. The same button
(**Install or update the server**) in the server's settings updates it to the
app's version. The app shows the server's version next to the connection and
warns when it differs from its own; when the two no longer speak the same
protocol, it refuses to connect and says which one to update.

Over SSH, the machine downloads the [server archive](#from-a-server-archive)
of exactly the app's version from the release, for its processor, and:

1. checks it against the SHA-256 the app carries, so it trusts nothing served
   next to the archive;
2. checks that it runs there (`wispctl version --check`);
3. moves it into `~/.local/lib/wisp-server/versions/<version>` complete, or
   not at all;
4. runs its setup, which points `current` at it and restarts the service.

A version already installed completely is not downloaded again. A lock
(`~/.local/lib/wisp-server/.install.lock`) keeps two installs apart; one left
by a process that died is taken over, and downloads an interrupted install
left are removed. The machine needs Linux on x64 or arm64 with glibc 2.28 or
later, `curl` or `wget`, `sha256sum` or `shasum`, and access to github.com; it
does not need Node.js. When something is missing, the app says what.

Until v0.39.0, the server was also published to npm. A server installed from
npm moves to the archive on its next update. The
master key, `server.env`, the data directory with its paired devices, and the
service's options stay; the npm files are removed once the service runs the
archive. Of the archive versions, the running one and the one before it are
kept. The setup refuses to start the service while another Wisp server, such
as one started by hand, uses the same data directory.

A development build of the app carries no archive hashes, so it cannot
install a server; use a released version of the app, or install an archive by
hand. **Cancel setup**, or choosing another connection, stops it, also on the
machine; what was already installed stays, and a service not yet
started is left alone.

### How an update is confirmed

Every run of `setup` records how it goes in `~/.config/wisp/update.json`:
accepted, preparing (installing and checking the new version while the
running server is untouched), activating (restarting the service), and then
completed, failed with the reason, or interrupted when its process ended
before finishing. It holds versions and times, never credentials. Only one
setup runs at a time; a second one stops and says which process runs.

Before the service restarts, the setup checks that the new version runs on the
machine (`wispctl version --check`). The archive is copied into a staging
folder first, so a failed copy leaves the installed server as it was. After
the restart, the setup checks that the server answers at the new
version.

The desktop app gives each update an ID and keeps it until it learns how the
update ended, also across a restart of the app. A reconnect alone does not
count: the server's record must say completed, and the server must answer at
the app's version. When the SSH connection drops during an update, the app
reads the record with `wispctl update-status` instead of running the setup
again. The banner at the top then says whether the update is still running,
failed, or was interrupted, with **Update again**; the app never starts an
update by itself. A server too old to keep the record is judged by its
version alone.

```sh
wispctl update-status          # how the last setup ended
wispctl update-status --id ID  # only if it was that one; "unknown" otherwise
```

### When an update fails to start

Updating from one server archive to another is a transaction over the data
directory, so a version that cannot open the data does not leave it half
upgraded:

1. Before stopping anything, the setup checks that there is room for a copy
   of the data, and stops if not.
2. It stops the service, and copies the data the new version may change into
   `update-snapshots/` in the data directory.
3. The new version opens the data in a process of its own: it upgrades the
   databases and loads every store, but starts nothing. No Wisp runs, no
   queued or scheduled message is sent, no job starts, and nothing is fetched
   or changed in containers.
4. If that works, `current` points at the new version, the copy is deleted,
   and the service starts on it. If not, within 10 minutes, the copy is put
   back, the previous version starts again, and the update is recorded as
   rolled back with the reason.

The copy and its rollback cover `server.sqlite` (identity and paired
devices), `backend/conversations.sqlite` (conversations, Wisps, jobs, memory
and settings) with their journals, and the settings and credential files in
`backend/`. They do not cover workspaces, agent sessions, logs, the tool audit
log, or containers and their images, which starting a version does not
change. Nothing done outside the server, such as a message a provider
received, is undone. After the new version starts, an update is not rolled
back; install the previous archive's setup by hand only if its database
layout can still read the data (see [Back up and restore](#back-up-and-restore)).

The file `.update-transaction.json` in the data directory says how far an
update got. If the machine or the setup stops halfway, the next setup or the
next server start, whichever version it is, finishes the rollback before it
opens the data. The move from an npm install to an archive updates without a
copy.

### Settings

`setup` writes `~/.config/wisp/server.env`, which the service reads. Edit it,
then `systemctl --user restart wisp`; command-line options of `server/main.js`
use the same names:

| Option | Variable | Default |
| --- | --- | --- |
| `--data-dir` | `WISP_DATA_DIR` | `~/.local/share/wisp` |
| `--key-file` | `WISP_MASTER_KEY_FILE` | `~/.config/wisp/master.key` |
| `--port` | `WISP_PORT` | `8787` |
| `--host` | `WISP_HOST` | `127.0.0.1` |
| `--allow-external-bind` | `WISP_ALLOW_EXTERNAL_BIND=1` | off |
| `--public-origin` | `WISP_PUBLIC_ORIGIN` | none |
| `--web` | `WISP_WEB=1` | off |
| `--web-root` | `WISP_WEB_ROOT` | the package's `web/` folder, used with `WISP_WEB=1` |
| `--webhooks` | `WISP_WEBHOOKS=1` | off |
| `--webhook-host` | `WISP_WEBHOOK_HOST` | `127.0.0.1` |
| `--webhook-port` | `WISP_WEBHOOK_PORT` | `8788` |

The server listens on loopback only. Reach it through an SSH tunnel or a
private HTTPS proxy such as Tailscale Serve; never publish the port. Binding
another address requires `--allow-external-bind`, meant for containers that
publish the port on host loopback. Requests must address a loopback name
(`127.0.0.1`, `localhost`, or `[::1]`, on any port, since tunnels forward from
another port) or the public origin's host name when one is set; anything else
is refused, which blocks DNS rebinding.

#### Webhooks

`WISP_WEBHOOKS=1` opens a second listener for [webhooks](automations.md#webhooks).
It has its own port and answers nothing of the API, so it is the only port you
may publish on the internet, through an HTTPS proxy. It listens on loopback;
another address requires `--allow-external-bind` too. Clients see in
**Settings → Automations** whether it is on, but cannot change it.

On **This computer**, that setting turns the receiver on instead, and the port
is 8788 unless the app starts with `WISP_WEBHOOK_PORT` set. The choice is kept
in `backend/webhook-receiver.json` in the server's data directory.

One server owns a data directory at a time. A second one exits with "Another
Wisp server is already using this data directory." On `SIGTERM` the server
stops accepting requests and gives running Wisps ten seconds to settle.

Day to day, use `wispctl` or systemd directly:

```sh
wispctl status
wispctl doctor
wispctl logs --lines 50
wispctl config
wispctl start | stop | restart
```

`wispctl start`, `stop`, and `restart` wrap `systemctl --user <action> wisp` on
Linux. `wispctl logs` reads from `<dataDir>/backend/logs`, so it works across
systemd, Docker, and manual runs without `journalctl`. `wispctl doctor` runs
read-only host diagnostics (SQLite and PDF runtime checks, data directory
permissions and free disk space, master key permissions, Docker or Podman
availability, running server status, and Linux systemd service/linger status)
and exits non-zero if any required check fails. `wispctl config` displays
`~/.config/wisp/server.env` and the resolved settings and paths.

The underlying service is an ordinary systemd user unit:

```sh
systemctl --user status wisp
journalctl --user -u wisp -f
systemctl --user restart wisp
```

To remove the server, run `systemctl --user disable --now wisp`, then delete
`~/.config/systemd/user/wisp.service`, `~/.local/lib/wisp-server`, and
`~/.local/bin/wispctl`. Your Wisps live in `~/.local/share/wisp`, and the key in
`~/.config/wisp`; delete them only when you want everything gone.

Without systemd, or to supervise the server yourself, run `setup --no-service`
and use the command it prints.

### Docker

Docker needs no Node.js on the host. From a checkout of the repository:

```sh
head -c 32 /dev/urandom > deploy/docker/master.key
chmod 600 deploy/docker/master.key
sudo chown 1000:1000 deploy/docker/master.key   # the container's user
docker compose -f deploy/docker/compose.yaml up --build -d
docker compose -f deploy/docker/compose.yaml exec wisp wispctl pair
```

The compose file publishes the port on host loopback only and keeps data in the
`wisp-data` volume. To serve the browser app, uncomment `WISP_WEB` in it. To
give Wisps a [browser](browser.md#docker), uncomment `args` and `WISP_BROWSER`.
To receive webhooks, uncomment `WISP_WEBHOOKS`, `WISP_WEBHOOK_HOST`, and port
8788.

Images built before `WISP_WEB` existed always served the browser app. Docker
runs no setup that could keep it on, so after rebuilding from a newer checkout
the browser app answers 404 until you set `WISP_WEB: "1"`.

## Connect the desktop app

With more than one connection saved, the sidebar lists the conversations of
every connected environment together. Rows from a server show its icon and
name on a line under the preview, and a reconnecting server's rows stay dimmed
until it is back. To show the name only on hover, turn off **Settings →
General → Show environments**. To pick an environment's icon, open **Settings →
Connections**, then its edit button. **This computer** has one too. Opening a conversation
from another environment switches to it; nothing else needs choosing. New
Wisps and circles ask where to go, **This computer** first. If the server in
use stops working for good, the app goes back to **This computer** and says so.
Manage servers in **Settings → Connections**.

At the top of the sidebar, **Team** opens a main-panel overview of your Wisps,
circles, and pending approvals. With two or more environments saved, switch
between **This computer** and **All environments** to review and resolve
approvals and jump straight to any conversation across connected environments.

In **Settings**, every panel under **Environment** also offers an environment
selector in its header so you can inspect or change another connected server's
settings without switching your active conversation. With a single connection
nothing extra shows.

A new installation first asks **Where should your Wisps run?**: **On this
computer** (recommended) or **On a Wisp server**. Nothing runs until one is
chosen. Installations that already have Wisps on this computer keep using it.
Each place keeps its own Wisps, conversations, settings, and credentials;
nothing is copied between them.

The first run happens in one card. **On a Wisp server** replaces the choices
with the form for a server, and **Save and connect** connects to it right away;
**Where Wisps run** goes back to the choices. While Wisp connects, pairs, or
sets the server up, the same card shows the steps. If connecting fails, **Edit
connection** opens the form in the card, already filled in, and **Back**
returns to what went wrong. **Connections → Manage** at the bottom of the card
lists every connection the same way. The card always fits the window; what
does not fit scrolls inside it, with its buttons kept in view.

To add or switch servers later, open **Settings → Connections** and add the
server:

- **SSH** uses this computer's OpenSSH client with your agent, keys,
  `~/.ssh/config`, and known hosts. Enter a host name, IP address, or alias,
  and an optional user, SSH port, and server port. Wisp forwards a free local
  port to the server's loopback port; it never stores SSH keys or passwords.
  The server port starts at 8787; when you pair, Wisp asks the server for its
  port with `wispctl status` and corrects the connection, so a server set up
  with `--port` connects without typing it. A paired connection follows the
  server to a new port the same way, and keeps its pairing. If another service
  answers on the port and `wispctl status` cannot say where Wisp is, the app
  says so. The first time, the app shows the server's host key
  fingerprint and asks whether to trust it; a host key that changed is refused.
  While Wisp connects, it asks in the connection screen, above the steps.
  Wisp signs in with SSH keys. If the server asks for a password, Wisp uses it
  once to add this computer's public key to `~/.ssh/authorized_keys` there,
  like `ssh-copy-id`, and connects with the key from then on: the key OpenSSH
  would use for that host, or else the first key in ssh-agent. Passphrases of
  keys that are not in ssh-agent are asked each time; `ssh-add` stops that. To
  check what Wisp will see, run `ssh -o BatchMode=yes user@host true`. On
  Windows the app cannot ask yet: set up a key in PowerShell first, as in
  [SSH on Windows](installing-on-windows.md#ssh-on-windows). When a server
  turns the key away, the app shows the PowerShell commands to create a key
  and add it, since Windows has no `ssh-copy-id`. MagicDNS names and Tailscale SSH work like any other
  host; if Tailscale SSH asks for a browser check, run `ssh` in a terminal
  once.
  Use **Test connection** in the connection form to check the current host, user,
  and SSH port before saving. It reports authentication and network failures
  without showing raw SSH output, and times out after 20 seconds. You can edit
  the fields and test again. Success verifies SSH authentication only; it does
  not check the Wisp server port, pair, or switch your active connection. The
  test asks nothing, so a new host key or a server that only takes a password
  fails it; connecting asks for those.
- **HTTPS address** connects directly, for example to a Tailscale Serve
  address. Plain HTTP is accepted only for `127.0.0.1` and `localhost`.

Choosing **Use** switches every Wisp, conversation, setting, credential, and
approval to that server; the app reloads from it. Over SSH, pairing runs
`wispctl pair` on the server for you; this needs `wispctl` in `~/.local/bin`
or on the PATH of non-interactive SSH sessions. Otherwise, or for an HTTPS
address, enter a code from `wispctl pair` when asked.

The app reopens the last connection on its next start and keeps already-paired
environments (and **This computer**, unless you opt out and remote access is
off) connected quietly in the background without triggering interactive SSH
prompts or automatic pairing. Switching to an already-connected environment is
instant. If the server cannot be
reached, a banner says so and the app reconnects with backoff; Wisps on the
server keep working meanwhile. When the computer wakes from sleep or moves to
another network or VPN, the app checks every open connection right away instead
of waiting for the next retry. If the server does not answer within 5 seconds,
the app opens a new SSH tunnel. If the server answers but no updates arrive
for 25 seconds, the app reopens only the updates. Updates missed in between
are replayed without reloading, and nothing you sent is sent again. A healthy
connection is left alone. A device that was revoked asks to pair again
and never pairs again on its own. Pairing credentials are kept with the
system keychain; without one, the app pairs again after every restart.

Attaching files works on any server: the app opens this computer's file picker,
or takes files dropped on the message field, and uploads the files into the
Wisp's workspace `inbox/` folder, with the same
workspace size limit and 20 files per message. Opening a Wisp's folder needs a
screen on the server's computer and is not available on a server on another
machine. Signing in to an MCP server with OAuth opens this computer's browser
and relays the result to the server; see
[OAuth sign-in from another computer](#oauth-sign-in-from-another-computer).

**Settings → Connections** has a short **How to set up a Wisp server** guide
that summarizes this page. When pairing over SSH fails, the app says what is
missing on the server: `wispctl`, Node.js, the server files, or a running
server, and offers to install it (see [From the desktop app](#from-the-desktop-app)).

## Back up and restore

A backup covers one environment: a server's data directory, or the desktop
app's own (the Wisps that run on **This computer**). Environments stay
isolated; there is no tool to copy conversations from one to another.

A backup holds the conversations, Wisps, Pi sessions, workspaces, skills,
settings, tool policy, paired devices, and credentials (still encrypted with
the environment's key). Logs, caches, locks, and sockets are left out, and so
are links and special files. The archive is encrypted with AES-256-GCM under
its own 32-byte key, so keep that key apart from the backups:

```sh
wispctl keygen --output ~/.config/wisp/backup.key
wispctl backup --output /backups/wisp-2026-10-05.wispbak --key-file ~/.config/wisp/backup.key
wispctl verify --input /backups/wisp-2026-10-05.wispbak --key-file ~/.config/wisp/backup.key
```

A running server writes the backup itself, so give paths the server's account
can write (inside a container, container paths). By default it refuses while a
Wisp is working or runs a background task, and pauses API calls while it copies; databases are copied
through SQLite's backup API. Pass `--wait <seconds>` (up to 600) to wait for
working Wisps to finish before starting the backup:

```sh
wispctl backup --output /backups/wisp-2026-10-05.wispbak \
  --key-file ~/.config/wisp/backup.key --wait 60
```

With no server running, `wispctl` backs up the directory directly, holding its
lock so no server starts meanwhile.

Restore always goes into a new, empty directory. Nothing is written there
unless the whole archive is authentic and complete:

```sh
wispctl restore --input /backups/wisp-2026-10-05.wispbak \
  --key-file ~/.config/wisp/backup.key --target ~/.local/share/wisp-restored
```

Start the server on the restored directory with the **same master key** it
had, or the saved provider keys cannot be read and must be entered again.
The server keeps its identity and paired devices; clients reconnect and
reload. The directory may live at a different path than the original.

### The desktop app's data

Quit the app first: its server has no admin socket, and `wispctl` refuses a
directory in use. The app bundles `wispctl`; run it with the app's own runtime,
for example on Linux with the `.deb` package:

```sh
ELECTRON_RUN_AS_NODE=1 "/opt/Wisp Bot/wisp-bot" \
  "/opt/Wisp Bot/resources/app.asar/dist-electron/server/cli.js" \
  backup --data-dir ~/.config/wisp-bot --output ~/wisp-desktop.wispbak --key-file ~/backup.key
```

To restore, restore into a new directory, then, with the app closed, move the
current `~/.config/wisp-bot` aside and put the restored one in its place. The
app's credential key is sealed by the system keychain: on the same computer and
account, saved API keys keep working; elsewhere the app starts with a new key
and asks for them again. Connection profiles and window preferences are not part
of the environment and start fresh.

## Pair devices

Every client pairs once with a one-time code. The desktop app does this over
SSH by itself; other clients use:

```sh
wispctl pair        # prints a one-time code, valid for 10 minutes
wispctl devices     # lists paired devices and their IDs
wispctl revoke --device-id ID
wispctl status
```

In a terminal, `wispctl pair` prints the code, how long it lasts in local time,
and where to enter it. When the server has a `--public-origin` and serves the
browser app, it also draws a QR code of a pairing link, `<public origin>/#pair=<code>`; scanning it opens
the browser app, which asks only for a name for the device and pairs:

```text
Pairing code: KD7QX-M2PZR
Valid for 10 minutes (until 17:28).

Scan this with your phone to pair:

█████████████████████████████
██ ▄▄▄▄▄ █▀█ █▄ █ ▄ ▄▄▄▄▄ ██
…

Or open https://<machine>.<tailnet>.ts.net/#pair=KD7QX-M2PZR on your phone or browser to pair,
or open https://<machine>.<tailnet>.ts.net and enter the code.

Anyone with this QR code, link, or code can pair: do not share it or leave it on screen.
```

The QR code and the link are the code itself: they are single-use, expire with
it, and count toward the same limit on failed attempts. The code rides in the
link's fragment, which browsers never send, so it stays out of proxy and access
logs; the app removes it from the address and history as soon as it opens. A
code that expired or was already used is refused with a message, and the app
asks for a code by hand. `--no-qr` leaves the QR code out.

When stdout is not a terminal, or with `--json`, `pair`, `devices`, `status`,
`doctor`, `config`, and service commands print JSON instead (with no QR code),
so scripts can read them; the desktop app pairs over SSH with
`wispctl pair --json` and discovers the server's port with `wispctl status`:

```json
{ "code": "KD7QX-M2PZR", "expiresAt": "2026-10-09T20:28:37.435Z" }
```

`wispctl` talks to the running server through `admin.sock`, so it works only
for the account that owns the data directory; set `WISP_DATA_DIR` or
`--data-dir` for a non-default location. Every paired device acts for that one
owner, including tools that touch the server's files. Revoking a device ends
its sessions and closes its event stream. After ten failed pairing attempts in
a minute, pairing pauses for a minute.

## Use Wisp in a browser or on your phone

With `WISP_WEB=1`, the server serves the same app as the desktop, on every path
outside the API. Open its address in a browser, pair once with a code from
`wispctl pair`, and use the Wisps on the server.

The browser app is off on a new server: the desktop app needs only the API.
Turn it on with `wispctl setup --web`, and off again with `--no-web`. A server
set up before this setting existed keeps serving it when setup runs again.
With it off, every path outside the API answers 404, and `wispctl pair` prints
only the code, since a pairing link would open nothing. Browsers need HTTPS for the microphone and for
installing the app, so reach the server through a private HTTPS proxy such as
Tailscale Serve:

```sh
tailscale serve --bg http://127.0.0.1:8787
tailscale serve status        # shows https://<machine>.<tailnet>.ts.net
```

Set `WISP_PUBLIC_ORIGIN` to that exact origin (for example
`https://pi.tail1234.ts.net`) and restart the server: it accepts that host
name, marks session cookies `Secure`, and lets pages from that origin call it.
Do not use Funnel; the server must stay on your tailnet.

On a phone:

1. Install the Tailscale app and sign in to the same tailnet.
2. Open the server's address in Safari (iPhone) or Chrome (Android).
3. Run `wispctl pair` on the server and scan its QR code with the camera, or
   enter the code.
4. Install it: **Share → Add to Home Screen** in Safari, or **Install app** in
   Chrome. It then opens full screen, like an app, with no account or app
   store.

The browser app is the same Wisp with a few differences:

- It always uses the server that served it. **Settings → Connections** shows
  that server and **Sign out of this browser**, which revokes the device.
- Attaching files uses the browser's file picker, or files dropped on the
  message field, and uploads the files to the server.
- Opening a Wisp's folder, updates, and launch at login belong to the desktop
  app and are hidden or report that they are unavailable.
- Signing in to an MCP server with OAuth shows the sign-in page to open and a
  field for the address the browser lands on afterwards; see
  [OAuth sign-in from another computer](#oauth-sign-in-from-another-computer).
- Voice input works over HTTPS. iPhones record `audio/mp4`, which the voice
  providers accept.
- When the page comes back after the phone slept or switched apps, or the
  phone changes network, the app checks the connection right away, like the
  desktop app does after sleep. Going offline alone does not close it.
- A service worker caches only the app's files, never conversations or API
  responses, so the app opens without a network and reconnects when it can.
  If the server takes longer than 750 ms to answer, the browser opens the
  cached app when available. A late response updates the next launch.
  Updates reuse unchanged app files from the previous version.

## HTTP API

The API mirrors the desktop bridge, so a client implements it mechanically:

- `POST /api/v1/auth/pair` with `{ code, deviceName }` returns device
  credentials: a 15-minute access token and a 30-day refresh token.
- `POST /api/v1/auth/refresh` with `{ refreshToken }` returns new credentials.
  Refresh tokens rotate on every use; the previous one keeps working for one
  minute so a client can retry when the response was lost.
- `GET /api/v1/server` returns the server's identity and the operations it
  offers. Clients should pin `serverId` after pairing.
- `GET /api/v1/summary` returns lightweight operational state for paired
  devices (`serverId`, `bootId`, `version`, `startedAt`, `uptimeSeconds`,
  `workingWisps`, `pendingApprovals`, `unreadConversations`, and
  `activeEventStreams`), without credentials or message contents.
- `POST /api/v1/rpc/<operation>` runs a `WispApi` operation (for example
  `createConversation`) with the same request the desktop sends over IPC, and
  answers its `BackendResult`. Byte arrays travel as `{ "$bytes": "<base64>" }`.
- `GET /api/v1/events` streams server-sent events: `agentEvent`,
  `conversationChanged`, and `mcpSettingsChanged`. Each event has an id, and a
  stream opened without `Last-Event-ID` starts with a block holding only the
  current id, so a client has a cursor before the first event. Reconnecting
  with `Last-Event-ID` replays what was missed. When that is not possible (the
  server restarted, or the gap is too long) the stream starts with a `resync`
  event, and the client reloads state before continuing.
- `POST /api/v1/workspace-files?conversationId=<id>&name=<file name>` stores
  one file in a Wisp's workspace `inbox/` folder. The body is the file's raw
  bytes and must declare its `Content-Length`; the answer is a
  `BackendResult` with the attachment's name, workspace path, and size. A file
  that would exceed the workspace cap is refused before it is read, and one
  that arrives shorter or longer than declared is discarded. Requests have no
  overall time limit so large files can finish over slow links; a connection
  that sends nothing for two minutes is closed.
- `GET /api/v1/call?conversationId=<id>&language=<code or auto>` upgrades to
  a WebSocket for a [voice call](application-settings.md#voice-calls) with
  that conversation's Wisp. The client sends microphone audio as binary
  frames (16 kHz mono 16-bit PCM) and JSON messages about playback; the server
  sends the call's state and captions as JSON, and the Wisp's speech as binary
  frames (24 kHz PCM after a 4-byte reply number). A call that cannot start,
  such as one to a circle or without an ElevenLabs key, opens and ends at once
  with the reason. A browser opens it with its cookie and the server's own
  origin; any other origin is refused.
- `POST /api/v1/auth/logout` revokes the calling device.
- `GET /health` reports liveness and the server ID without authentication.

Authenticated requests carry `Authorization: Bearer <accessToken>`, or, for
the browser app, the session cookies described below. An event stream or a
call is authorized when it opens and stays open until the device is revoked or
disconnects; an expired access token only affects new requests.

Browsers pair with `{ "mode": "web" }`. The server then keeps both tokens in
`HttpOnly`, `SameSite=Strict` cookies (`Secure` behind HTTPS) and answers only
the device and server IDs, so no script on the page can read a token. Every
cookie-authenticated change, including pairing and refreshing, must come from
the server's own origin and carry `X-Wisp-Request: 1`, which a cross-site form
cannot send. Other browser origins are refused.

Repeating `sendMessage` with a request ID the server already accepted is
rejected rather than run again, so a client can retry safely when a response is
lost.
