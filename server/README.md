# Wisp server

The headless server of [Wisp Bot](https://github.com/gustmrg/wisp-bot), an
open-source desktop app that gives you a squad of AI agents (your Wisps) that
keep working with you across days.

Run the server on a Linux machine you own, such as a home server or a
Raspberry Pi, and your Wisps keep working when no client is connected. The
desktop app connects to it over SSH or a private HTTPS address. With `--web`,
the server also serves the app to browsers, which you can install on a phone.

## Requirements

- Linux on x64 or arm64 with glibc 2.28 or later, and systemd (for the
  service; see `--no-service` otherwise). The server archive brings its own
  Node.js.
- Your own model provider keys, which you add in the app

## Install

The desktop app installs the server for you. Add the machine under
**Settings → Connections** with the SSH option, then choose
**Install the Wisp server**. Without SSH from your computer, expand
**How to set up a Wisp server** there, choose **Copy command**, and paste it
into a terminal on the machine. To install a
[server archive](https://github.com/gustmrg/wisp-bot/blob/main/docs/remote-server.md#from-a-server-archive)
by hand, run its setup:

```sh
wisp-server-<version>-linux-<arch>/bin/wispctl setup
```

For the current account, and without `sudo`, this:

- installs the server in `~/.local/lib/wisp-server`
- creates a master key in `~/.config/wisp/master.key`, which encrypts the
  credentials you save on the server. **Keep a copy somewhere safe.**
- writes the settings to `~/.config/wisp/server.env`
- adds the `wispctl` command to `~/.local/bin`
- starts the `wisp` systemd user service, listening on `127.0.0.1:8787`, and
  turns on linger, when the system allows it, so it keeps running after you
  log out

Run `wispctl setup` again whenever you like: it keeps the key and your
settings, and restarts the service only when something changed. To update,
choose **Install or update the server** in the app, or run the setup of a
newer archive.

### Options

| Option | Effect |
| --- | --- |
| `--port PORT` | The port the server listens on (default `8787`) |
| `--public-origin URL` | The `https://` address of a private proxy such as Tailscale Serve |
| `--web`, `--no-web` | Serve the browser app, or stop serving it (off on a new server) |
| `--data-dir DIR` | Where the server keeps its data (default `~/.local/share/wisp`) |
| `--no-service` | Only install the files, and print the command that starts the server |
| `--no-pair` | Do not print a pairing code |
| `--json` | Print the result as JSON; progress goes to stderr |

Options you pass are saved in `server.env`, so later runs keep them. If
another program already uses the port, the setup stops before it changes
anything; choose a free one with `--port`.

## Connect

- **Desktop app:** in **Settings → Connections**, add the machine with the
  SSH option and the server's port. The app pairs itself over SSH.
- **Browser or phone:** expose the server on your
  [Tailscale](https://tailscale.com) tailnet, then turn the browser app on and
  give the server its address:

  ```sh
  tailscale serve --bg http://127.0.0.1:8787
  wispctl setup --web --public-origin https://<machine>.<tailnet>.ts.net
  ```

  Open that address, and enter a code from `wispctl pair`. Do not use
  Tailscale Funnel: the server must stay private.

## Manage the server

```text
wispctl pair                     Print a one-time pairing code for a new device
wispctl devices                  List paired devices
wispctl revoke --device-id ID    Remove a device and end its sessions
wispctl status                   Show the running server's identity and telemetry
wispctl doctor                   Run read-only diagnostics on the host and server
wispctl logs [--lines N]         Show recent server log lines from backend/logs
wispctl config                   Show active server.env settings and resolved paths
wispctl start | stop | restart   Control the wisp systemd user service on Linux
wispctl backup --output FILE --key-file KEY [--wait SECONDS]
                                 Write an encrypted backup of the data directory
wispctl help                     Show every command and option
```

In a terminal, `pair`, `devices`, `status`, `doctor`, `config`, and service
commands print text to read, and `pair` draws a QR code to scan when the
server has a public origin and serves the browser app (`--no-qr` leaves it
out); piped, or with `--json`, they print JSON. `logs` prints plain log lines
by default and JSON with `--json`.

The service is a regular systemd user unit:

```sh
wispctl restart
systemctl --user status wisp
journalctl --user -u wisp -n 50
```

## Uninstall

```sh
systemctl --user disable --now wisp
rm ~/.config/systemd/user/wisp.service ~/.local/bin/wispctl
systemctl --user daemon-reload
rm -r ~/.local/lib/wisp-server
```

Your Wisps and credentials stay in `~/.local/share/wisp` and `~/.config/wisp`;
delete those too only if you no longer need them.

## More

- [Server guide](https://github.com/gustmrg/wisp-bot/blob/main/docs/remote-server.md):
  settings, Docker, backups, pairing, and the HTTP API
- [Wisp Bot](https://github.com/gustmrg/wisp-bot): the desktop app and its source
- [Issues](https://github.com/gustmrg/wisp-bot/issues)

MIT License
