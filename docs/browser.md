# Browser

A Wisp can use a real web browser: Chromium on the server. It opens
pages that need JavaScript, follows links, fills in forms, downloads files,
takes screenshots, and reports a page's console errors and failed requests.
Use it to check a staging site's layout, images, and fonts, or to watch one
every day from a [job](jobs.md).

## Turn it on

1. Install Playwright and Chromium on the server. See
   [Install the browser](#install-the-browser).
2. Open **Wisp settings → General → Commands & browser** and turn on **Use a
   browser**. The Wisp does not need **Run commands**.
3. To keep cookies and sign-ins between sessions, as for a site behind a
   login, also turn on **Keep browser profile**.

The browser runs only in the Wisp's own conversation and its jobs, not in
circles. It closes after 10 minutes unused, or when the Wisp asks.

## Install the browser

Wisp drives the server's own Chromium with Playwright, without Docker. When
neither is found, **Use a browser** shows what to install. On a server
installed from the archive or the desktop app:

```sh
npm --prefix <data-directory>/browser install playwright-core@1.65.1
npx --prefix <data-directory>/browser playwright-core install chromium
```

A Chromium, Chrome, or Edge already on the computer is used first. Set
`WISP_BROWSER_EXECUTABLE` to pick one, and `WISP_PLAYWRIGHT_PATH` to use a
Playwright installed elsewhere.

On Linux, install fonts so pages do not show empty boxes for missing
characters. On Debian or Ubuntu:

```sh
sudo apt-get install fonts-liberation fonts-noto-core fonts-noto-cjk fonts-noto-color-emoji
```

### Visible browser on Linux

Some sites block headless browsers. On a Linux server with Xvfb, Wisp runs
Chromium headed on a virtual display of its own, which those sites treat like
a person's browser. Install it, and the next browser a Wisp opens uses it:

```sh
sudo apt-get install xvfb
```

Each Wisp's browser gets its own display, started with the browser and
stopped when it closes. Nothing shows on the server's screen. Without Xvfb,
and on macOS and Windows, Chromium runs headless.

### Docker

The image leaves the browser out by default, since Chromium and its fonts add
several hundred megabytes. Build it with the browser:

```sh
docker build -f deploy/docker/Dockerfile --build-arg WISP_BROWSER=1 -t wisp-server .
```

With Compose, uncomment `args` and `WISP_BROWSER` in
`deploy/docker/compose.yaml`. The image then has Chromium, Playwright, and the
Liberation and Noto fonts (Latin, CJK, and emoji). See
[Docker](remote-server.md#docker).

## Screenshots

Ask the Wisp for a screenshot, of the visible part of a page or all of it.
Before it captures, the browser waits for the page's fonts to load and its
network to go quiet, so an app that draws itself after loading is not blank.
For an app that takes longer, the Wisp can wait until a given element shows.
It can also size the window, for example to 390 × 844 to see a phone layout.

Each screenshot is saved in the Wisp's workspace as
`screenshots/<date>_<time>_<host>.jpg`, in the server's local time, and never
replaces an earlier one. It shows below the Wisp's steps in the conversation,
and hides with them when [**Tool steps**](application-settings.md#general) hides them.
Select it to see all of it. A model that reads images also sees it.

A full page taller than 8,000 pixels is cut to its top 8,000, which models
can still read.

A job's screenshots are saved the same way, so a daily job leaves one file per
day. The job's message names the file; open the workspace to see it.

## Console errors and failed requests

From the moment the Wisp opens a page, the browser records the page's
console errors, uncaught exceptions, requests that failed, and responses with
an HTTP error status. When there are any, the Wisp is told how many, and it
can list them. Opening another page starts over. The browser keeps 50 of each.

## Sign in to a site

When a page asks for a sign-in, the Wisp never asks you for a password in the
conversation. A card asks you for the values instead, and names the site they
are for. Check the address, fill in the card, and select **Sign in**. A
password manager in your browser or phone can fill it in.

The browser types what you enter into the page. The Wisp and its model never
see it, and Wisp does not save it. The card also asks for a verification code
when the site sends one. Sign-ins work only on `https` pages.

To stay signed in between sessions, turn on **Keep browser profile**. A job
cannot sign in, because no one is there to fill in the card. Sign the Wisp in
from its conversation first. On WhatsApp, the Wisp asks you to open Wisp Bot
to sign in.

Some sites block sign-ins from a headless browser. After you select **Sign
in**, the page stays the same and shows no error. On a Linux server, install
Xvfb so the browser runs headed (see [Visible browser on
Linux](#visible-browser-on-linux)). Otherwise, use a link that works without
signing in, such as a tracking link from an email, or a [plugin](plugins.md)
for that service.

## Permissions

Opening and reading pages, screenshots, and checking for errors run without
asking. Sending a form that may change something asks you first unless
**Allow everything** is on. A job runs only the tools
approved with it. See [security](security.md#browser).

To stop the questions on one site, such as each **Add to cart**, select
**Always allow on {site}** on the card. The Wisp then sends forms on that
exact address without asking, for that Wisp only. Other sites, including
other subdomains, still ask. Purchases and sign-ins still stop for you. To
ask again on a site, remove it under **Browser forms** in **Wisp settings →
Access** and select **Save access**.

You always finish purchases yourself. The Wisp can search a store and add
items to the cart, but it never buys, places an order, or goes to a checkout.
On a checkout page, it can only read. **Allow everything** and jobs do not
change this. When it stops, the Wisp tells you what is ready. On a store
that keeps the cart in your account, such as Amazon, finish on any device.

Wisp recognizes these steps by their button text and checkout addresses. A
store's wording it does not know can slip past one click, but the next action
on the checkout page stops.

## Why a built-in browser

Screenshots could also have come from the Playwright MCP server
(`@playwright/mcp`), offered as an integration. Wisp extends its own `browser`
tool instead:

- The `browser` tool already has per-Wisp opt-in, approvals for forms and
  passwords, downloads into the workspace, persistent profiles, and closes
  every browser it starts. A second browser would repeat all of that.
- Wisp connects only to remote MCP servers over HTTPS and refuses local
  stdio servers. Running `@playwright/mcp` on the server would change that
  boundary.
- Wisp shows MCP results as text. Images from an MCP server would need new
  handling for both runtimes.
- An MCP server's tools are granted whole. The `browser` tool asks before
  actions that send data.

A Playwright MCP server you host yourself can still be added as a remote
[MCP server](mcp-servers.md), but its screenshots do not reach the
conversation.
