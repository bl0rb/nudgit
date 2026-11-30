<img src="assets/icon.svg" alt="nudgit icon" width="96" align="right">

# nudgit

[![PR CI](https://github.com/bl0rb/nudgit/actions/workflows/pr-ci.yml/badge.svg)](https://github.com/bl0rb/nudgit/actions/workflows/pr-ci.yml)

**Your UI. Your feedback. Agent-ready.**

Edit, move and annotate elements directly in your browser. Turn visual
feedback into actionable instructions for your coding agent.

Visual editing · Agent-ready · Open source

nudgit was formerly called PixelAgent.

nudgit is a proxy that sits between the browser and a running web app. UI change
requests can be marked, moved, edited, duplicated, and commented on directly
on the page. The result is a machine-readable change list (`ui-changes.md`)
that a coding agent can implement.

## Screenshots

**Select any element** — hover shows what you would pick, the selection gets
quick icons for rename, move (drag) and comment; numbered markers show every
change already made.

![Selecting an element with nudgit](docs/images/select.png)

**Every change in one list** — text and description edits, moves, removals,
duplicates and comments, previewed live on the page.

![The change list next to the previewed page](docs/images/panel.png)

**Agent-ready result** — `ui-changes.md` states what to do first, then where,
with several locators per element and a JSON attachment.

![The exported ui-changes.md](docs/images/ui-changes-md.png)

## Requirements

- Node ≥ 22 to run nudgit (Node 20 is end-of-life); Node ≥ 22.22 to run the test suite, see [Tests](#tests)
- No runtime dependencies

## Installation & usage

```bash
git clone https://github.com/bl0rb/nudgit.git
cd nudgit
npm link   # optional: makes the `nudgit` command available globally
```

```bash
nudgit [target-url] [--port 4400] [--out ui-changes.md] [--forward-host api.example.com] [--open] [--no-open] [--no-update-check]
```

- `[target-url]`: full URL of the target app, e.g. `http://localhost:8787/admin`. If omitted, nudgit starts in launcher mode (see below)
- `--port 4400`: proxy port (default: 4400)
- `--host 127.0.0.1`: address to listen on. By default nudgit only listens on the loopback addresses (127.0.0.1 and ::1), so only this machine can reach it; use e.g. `--host 0.0.0.0` (or `NUDGIT_HOST`) only when others should reach it
- `--out ui-changes.md`: path for the change list, relative to the current working directory (default: `./ui-changes.md`)
- `--forward-host api.example.com`: also route the app's API calls to this (non-local) host through the proxy, e.g. a remote dev API that only allows the app's own origin via CORS (see [Local backends](#how-the-proxy-works)). Repeatable or comma-separated; also `NUDGIT_FORWARD_HOSTS`
- `--open`: open the browser (already the default in launcher mode)
- `--no-open`: don't open the browser automatically
- `--no-update-check`: don't check for a newer release on startup (see [Update check](#update-check))

Example:
```bash
cd ~/Documents/Code/my-project
nudgit http://localhost:8787/admin --open   # or: node /path/to/nudgit/bin/nudgit.js …
```
The change list ends up directly in the target repo.

### Run as an app

Without a target URL, nudgit starts in launcher mode:

```bash
nudgit
```

The browser opens automatically at `http://localhost:4400/__uce/`: a start
page with a field for the target URL (also works without `http://`, e.g.
`localhost:3000`), a field for the `ui-changes.md` save location with a "Choose…" button that
opens the native folder dialog (macOS, Windows, Linux with zenity/kdialog),
optional "Forward API hosts" (same as `--forward-host`, against CORS errors from
a remote dev API; hosts under the target's site are forwarded automatically,
and a hint under the field says so) and "CA certificate" fields (a PEM or DER file, e.g. your
company's root CA, so nudgit trusts internal HTTPS servers; stored in the
browser and sent along with "Open"),
recently used URLs (each remembers its save location and forwarded hosts), and the "Open" / "Quit" buttons. "Open" sets the target and
redirects straight into the running app including the overlay — no CLI call
needed. In the overlay toolbar, the "Change URL" button always jumps back to
the start page. "Quit" stops the server.

![The nudgit start page](docs/images/launcher.png)

For a double-clickable macOS app, either download `nudgit-macos.zip` from
the [Releases page](https://github.com/bl0rb/nudgit/releases) and unzip
it, or build it yourself:

```bash
npm run app
```

Both produce `nudgit.app` (macOS only; no dependencies, uses a locally
installed Node ≥ 22). Drag it to `/Applications`.

The app is a small AppleScript wrapper around the same launcher-mode server
described above:
- Launching it starts nudgit in the background and opens the browser at
  `http://localhost:4400/__uce/`, same as `nudgit` on the command line.
- Clicking the Dock icon again reopens that page.
- `Cmd+Q`, the Dock's "Quit" item, and the "Quit" button on the launcher page
  all stop nudgit and close the app.
- Server output goes to `~/Library/Logs/nudgit.log`.

Gatekeeper note: the app is ad-hoc signed, not notarized, so macOS blocks the
first launch ("nudgit can't be opened because Apple cannot check it for
malicious software"). Allow it once via **System Settings → Privacy &
Security → Open Anyway**, or remove the quarantine flag yourself:
```bash
xattr -dr com.apple.quarantine /Applications/nudgit.app
```

### Run the demo

```bash
npm run demo
```
Starts a proxy on http://localhost:4400 for `examples/demo.html` and a static
server on http://localhost:4401 for the standalone variant.

### Standalone (without a proxy)

Add to the target app's HTML file:
```html
<script type="module" src="path/to/src/overlay/index.js"></script>
```
Export then happens as a download instead of a file write.

## Browser extension (Chrome / Edge)

The proxy rewrites the page it serves, which breaks apps whose login
depends on the real origin: SSO (Microsoft/Entra, Okta, ...) redirects to
the real API host and the session lives there. The extension runs the same
overlay **directly on the real page** – no proxy, nothing rewritten. Use it
for SSO and remote apps; use the proxy (or the app) when `ui-changes.md`
should be written straight into the target repo.

**Install**

1. Download `nudgit-chrome-extension.zip` from the
   [Releases](https://github.com/bl0rb/nudgit/releases) (or build it with
   `npm run extension` → `dist/nudgit-chrome-extension.zip`) and unzip it.
2. Open `chrome://extensions` (Edge: `edge://extensions`), switch on
   **Developer mode**, click **Load unpacked** and pick the unzipped folder.

**Use**

- Click the nudgit icon or press `Alt+Shift+N` (changeable at
  `chrome://extensions/shortcuts`) on the tab you want to edit. The badge
  shows `ON`; the toolbar is the same as everywhere else.
- Icon, shortcut or the toolbar's `×` hide nudgit again. Changes stay in the
  page's `localStorage`, so showing it again restores them.
- **Export** opens the browser's Save dialog for `ui-changes.md` (there is no
  repo to write to); **Import** reads a saved file ("Choose file...").
- **● Record** (extension only): every click on the page saves a full-page
  screenshot to `Downloads/nudgit-screenshots/` (no dialog; clicks on the
  nudgit toolbar don't count). Stays on across reloads in that tab until you
  click it again, close nudgit or dismiss Chrome's debugging bar.
- After a reload nudgit re-attaches by itself as long as Chrome still grants
  access to the tab; after a redirect to another origin (SSO) click the icon
  again. It cannot run on `chrome://` pages or the Chrome Web Store.

**Permissions**

| Permission | Why |
|---|---|
| `activeTab` | Access to a tab only after you click the icon or use the shortcut. There are no host permissions; nudgit never runs on pages you did not activate. |
| `scripting` | Injects nudgit into that tab. |
| `storage` | Remembers for the browser session which tabs have nudgit on (to re-attach after reloads). |
| `downloads` | Saves `ui-changes.md` through the Save dialog, and record-mode screenshots to `Downloads/nudgit-screenshots/`. |
| `debugger` | Only while **● Record** is on: captures a full-page screenshot on every click. Chrome shows its "started debugging this browser" bar during that time; dismissing it stops recording. |
| optional host access | Only for [Send text to an LLM](#send-text-to-an-llm): when you save an endpoint in the extension's options, Chrome asks once for access to exactly that endpoint's origin, so the extension can call it. Nothing else is requested. |

Nothing is sent anywhere, except the text you explicitly send to the LLM
endpoint you configured yourself.

## Usage

### Modes

- **Interact** (`E`): the app behaves normally
- **Edit** (`E`): hover highlights elements, click selects, all events are blocked

### Keyboard shortcuts

| Action | Key / gesture |
|--------|---|
| **Switch mode** | `E` |
| Change text | Double-click / `Enter` |
| Move | Drag & drop or `Alt+↑/↓` |
| Duplicate | `Cmd/Ctrl+D` |
| Add new | `A` (opens the palette) |
| Remove | `Delete` / `Backspace` |
| Comment | `C` |
| Send text to an LLM | `L` |
| Extend selection | `Shift+↑/↓` |
| Undo/Redo | `Cmd/Ctrl+Z` / `Cmd/Ctrl+Shift+Z` |
| Deselect | `Esc` |

The toolbar also has an **Import** button (see [Import](#import) below).

**Quick icons:** three icons appear on the selected element — pencil =
rename, move cross = drag to move, speech bubble = comment.

![Commenting on an element](docs/images/comment.png)

![The palette of similar elements](docs/images/palette.png)

### Send text to an LLM

Select any element in Edit mode (e.g. one customer question or review, or
the container holding several) and press `L` or the sparkle quick icon. A
popover shows the element's visible text and a prompt, both editable for
this request. With several preconfigured prompts, a picker next to the
prompt chooses one (the first is preselected, the last pick is remembered
on the page). **Send** (`Cmd/Ctrl+Enter`) sends text and prompt to an
OpenAI-compatible `/chat/completions` endpoint (LiteLLM, OpenAI, Ollama,
vLLM, …) as system prompt + user message. The answer appears as plain text
with a **Copy** button. Drag the popover by its title bar to see the page
behind it; later popovers open at the same place.

To collect several elements, keep the popover open, select the next
element and press `L` again: its text is appended (separated by `---`) and
everything is sent in one request. The limit is 200 000 characters.

**Settings** (endpoint URL such as `http://localhost:4000/v1`, API key,
model, up to 20 named prompts):

- Proxy / app: the "LLM (send page text)" section on the start page
  (`/__uce/#llm-settings`; "Open settings" in the popover jumps there). They
  are stored in `~/.config/nudgit/settings.json` (`$XDG_CONFIG_HOME`,
  `%APPDATA%\nudgit\settings.json` on Windows, or `$NUDGIT_CONFIG_DIR`),
  file mode `0600`, and survive restarts. The request is made by the nudgit
  server (no CORS issues; the CA certificate from the start page applies), so
  the API key never reaches the browser.
- Extension: the extension's options page ("Open settings" in the popover,
  or *Extension options* in Chrome). Stored in `chrome.storage.local`; the
  service worker makes the request, the page never sees the key. It asks
  for a streamed answer (`stream: true`, endpoints that ignore it still
  work), because Chrome stops a service worker whose response takes longer
  than 30 s to start; very slow answers may still be cut off on Chrome < 110.
  Only real clicks/keys can send: a script on the page cannot trigger Send.
  While the popover is open, the page can read what it shows (the text, the
  prompt names and the selected prompt), so keep secrets out of prompts.

Changing the endpoint URL drops a saved API key unless you enter it again,
so a key is never sent to an endpoint other than the one it was entered for.

### Change list

All changes are numbered in the side panel ("Changes"). Click scrolls to the
element, `×` deletes the change. Status "Element not found" after a re-render
comes with a "Re-apply" button.

### Persistence

Changes are stored in `localStorage` and survive a reload. The "Discard all"
button clears the list.

### Export

- With proxy: `POST /__uce/export` → file in the target repo
- Without proxy: download dialog (browser extension: Save dialog)
- Also available: "Export / Copy" to copy to the clipboard

### Import

The toolbar's "Import" button opens a popover to load a previously saved
work state back into the overlay: "Choose file…" reads a local
`ui-changes.md` or JSON file, and with a proxy running, "Load last export"
fetches it straight from `GET /__uce/export`. Accepted formats: an exported
`ui-changes.md` (its embedded JSON block), a raw `{version, source,
changes}` JSON document, or a bare changes array. Invalid entries are
skipped and reported. If the current list is empty the import applies right
away; otherwise you choose "Replace" or "Append" (counts for both are
shown). A toast confirms the result, including a hint when the file was
exported from a different origin.

## Format: `ui-changes.md`

Markdown plus a JSON appendix, machine-readable for agents:
- **Change text**: `before`, `after`
- **Change attribute**: `attr`, `before`, `after`
- **Move**: `target`, `anchor`, `position` (before/after/inside-start/inside-end)
- **Add new**: `template`, `anchor`, `position`
- **Remove**: `target`
- **Comment**: `target`, `note`

Every change includes a selector, an HTML snippet, and a breadcrumb for
reliable identification.

Changes are grouped by view (the page path + hash they belong to); the group
heading is skipped when the whole export is a single view. Numbers in the
Markdown headings always match the JSON `id`s — both are renumbered `1…n` in
export order (grouped by view, stable order within a group) when the file is
written, regardless of gaps left by deleted or merged changes in the editor's
internal state. Each change states *what* to change before *where* to find
it (selector, HTML snippet, breadcrumb).

## How the proxy works

1. **Injection**: `<script src="/__uce/overlay.js">` is inserted before `</body>`
2. **Security**: removes `Content-Security-Policy`, `X-Frame-Options`
3. **Redirects**: `Location` headers are rewritten from the target origin to the proxy origin
4. **Cookies**: the `Domain` attribute is removed; `Secure` is dropped when the proxy is http
5. **WebSocket**: upgrades (e.g. Vite HMR) are passed through
6. **Local backends**: a network shim (`/__uce/net-shim.js`, injected right
   after `<head>`) rewrites `fetch`/`XHR`/`EventSource`/`WebSocket`/
   `sendBeacon` calls the app makes to its own local backend (e.g. a portal on
   `:3000` calling an API on `:8000`) so they go through
   `/__uce/fwd/<scheme>/<host:port>/<path>` instead of hitting the backend
   directly — the browser would otherwise send `Origin: <proxy origin>` and
   get rejected by the backend's CORS policy. The fwd route sets `Host` to
   the upstream host and rewrites `Origin`/`Referer` to the target's origin
   (what the backend's CORS/CSRF checks expect), streams the response
   (SSE/chat streaming works), and rewrites `Location`/`Set-Cookie` back to
   the fwd path. Forwarded automatically: loopback hosts (`localhost`,
   `*.localhost`, `127.0.0.0/8`, `::1`), the target's own hostname and every
   host under the target's site, i.e. sharing its last two DNS labels (target
   `paddledoc-dev.stg.eks.aws.hanse-merkur.de` -> `*.hanse-merkur.de`; not for
   loopback or IP targets). Known limitation: for two-part public suffixes
   (`co.uk`, `com.au`, ...) the "site" is the suffix itself, so every host
   under it counts; list hosts explicitly (and use a narrower target) if that
   matters. Other hosts need `--forward-host` (or the launcher field, or the
   one-click notice below); anything else gets a 403.
   Example: an app on `http://localhost:4200` calling
   `https://api-dev.example.com` fails with "blocked by CORS policy" behind
   nudgit; `nudgit http://localhost:4200 --forward-host api-dev.example.com`
   fixes it (the API then sees `Origin: http://localhost:4200`, as without
   nudgit).

   The forward-host list reaches the shim through the injected script tag, so
   the page itself must never come from the browser cache: nudgit drops
   `If-None-Match`/`If-Modified-Since` from page requests (no 304 that keeps
   an old tag) and serves injected HTML with `Cache-Control: no-store` and
   without `ETag`/`Last-Modified`. (A copy cached by an older nudgit version
   needs one hard reload.)

   If a cross-origin request the shim does not route through nudgit fails
   (`fetch` rejects with a `TypeError`, XHR `error`, `EventSource` error before
   open), the shim fires a `nudgit:forward-blocked` event (`{ host }`, once per
   host) without touching the app's own error handling, and the overlay shows
   a notice next to the toolbar: "The app calls <host>, which the browser blocks
   (CORS). Forward it through nudgit?". "Forward" adds the host
   (`POST /__uce/forward-host`) and reloads the page; "Ignore" hides it for that
   host for the browser session. The list is kept in memory until nudgit quits.

### Security note

nudgit only listens on 127.0.0.1 and ::1 unless you pass `--host`. Anyone who
can reach it can browse the target app through it (without its CSP /
X-Frame-Options), switch the target and write `ui-changes.md`, so only expose
it on a trusted network.

Cross-origin requests to `/__uce/*` (export, target, forward-host, quit,
settings, llm) are rejected: the proxy checks the `Origin`/`Sec-Fetch-Site`
headers and only accepts requests from its own origin. `/__uce/settings` and
`/__uce/llm` additionally require the `Host` header to be a loopback name or
an IP address (no DNS rebinding). Note that the target app's own scripts run
on the proxy origin, so a malicious target page could use your configured
LLM endpoint the same way it could already write `ui-changes.md`.

## Languages

The overlay and the launcher page are available in English and German. The
language is auto-detected from the browser (`navigator.language`) and can be
switched with a toggle in the overlay toolbar and on the launcher page; the
choice is stored in `localStorage` and shared between both. Markdown export
(`ui-changes.md`) is always English, regardless of the UI language, since it
is meant to be read by coding agents. Server-side texts (error messages, the
502 page) follow the browser's `Accept-Language` header. CLI output is
English only.

## Update check

On startup, nudgit does one GET request to the public GitHub API
(`https://api.github.com/repos/bl0rb/nudgit/releases/latest`) to see
whether a newer release exists, with a generic `User-Agent: nudgit/<version>`
header — no telemetry, no identifiers, no query params, and nothing about your
installation, target app, or usage is sent. The request has a ~3s timeout and
fails silently (no console error) if it can't complete.

- If a newer version is found, the CLI prints one line on startup (e.g. `A new
  nudgit version is available: 1.0.2 (you have 1.0.1) – <release URL>`),
  and the launcher page (`/__uce/`) shows a dismissible banner with a link to
  the release and, on macOS, a link to download the app if the release has a
  `nudgit-macos.zip` asset. Dismissing the banner is remembered per
  version in `localStorage`.
- Disable it with `--no-update-check` or the environment variable
  `NUDGIT_NO_UPDATE_CHECK=1`.

## Snippet for target repos

Add to `AGENTS.md` / `CLAUDE.md`:

```markdown
## UI changes
If `ui-changes.md` exists in the repo root, it is the binding spec for UI
changes. Implement each change exactly as described, locate elements in the
source via text/selector/HTML, and build new elements as copies of the named
template. After implementing, do not delete the file; report the
implementation status in the chat.
```

## Icons

The icon sources are `assets/icon.svg` (web/product icon) and
`assets/icon-macos.svg` (macOS app icon). `scripts/make-icons.sh` regenerates
`assets/nudgit.icns`, `assets/icon-512.png` and the extension's
`extension/icons/` (macOS: `sips` + `iconutil`).

## Screenshots (development)

`npm run screenshots` regenerates the images in `docs/images/` (macOS with
Google Chrome): it drives the real overlay on the demo app via
`examples/showcase.js` (`demo.html?showcase=<scene>`), frames the shots and
renders the exported `ui-changes.md`. `docs/images/social-preview.png`
(1280×640) is meant for the repository's social preview in the GitHub
settings.

## Tests

```bash
npm test
```
Runs all tests with `node --test`. Requires Node ≥ 22.22 (jsdom, used by the
overlay tests, needs it); nudgit itself requires Node ≥ 22. CI runs the
tests on Node 22, 24 and 26.

## License

[MIT](LICENSE)
