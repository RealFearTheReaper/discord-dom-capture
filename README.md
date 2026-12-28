<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/workflow-dark.svg">
  <img alt="Discord DOM Scroll Capture zero-API workflow diagram" src="assets/workflow-light.svg" width="100%">
</picture>

# Discord DOM Scroll Capture

Archive any Discord Web channel or DM without bots, tokens, or API calls. This browser userscript captures visible messages as you scroll and exports structured JSONL, AI-ready Markdown, or offline HTML.

## Why Zero-API?

- **Zero network requests or tokens:** Runs with `@grant none` and makes zero `fetch`, `XMLHttpRequest`, or `WebSocket` calls.
- **Strictly what you see:** Captures only the messages Discord Web renders on screen while you scroll.
- **Built-in secret redaction:** Masks common credentials locally before export while keeping signed attachment URLs intact.

## Key Features

- **Structured JSONL (`.jsonl`):** NDJSON transcript with a `capture_meta` header and per-message records, including `markdown_block`, normalized full-res attachment URLs, untouched `raw_url` fallbacks, spoiler/animated flags, embeds, and reactions.
- **AI-Ready Markdown (`.md`):** Clean transcript with `### Author (YYYY-MM-DD HH:MM)` headers, nested headings, reply quotes, embeds, attachments, reactions, and CRLF line endings.
- **True-to-Discord Offline HTML (`.html`):** Single-file archive with Onyx, Ash, and Light OKLCH themes, Compact/Cozy toggle, live search, author filter, causal jump-to-reply links, spoiler reveal, accessible tooltips, SHA-256 CSP hardening, and grayscale-safe print CSS.
- **Direct Folder Drop:** Writes a single timestamped `.jsonl` archive directly to your chosen folder via the File System Access API, with automatic browser download fallback if folder permission is denied or revoked. Optional **Include Markdown on Drop** and **Include HTML on Drop** toggles persist in IndexedDB and show `Drop +HTML`, `Drop +MD`, or `Drop +HTML+MD` directly on the button.
- **Self-Healing Shadow DOM HUD:** Matches all Discord Web origins, stays hidden outside `/channels/*`, guards split-pane and SPA channel transitions, harvests fast-scrolled rows before DOM unmount, and stores preferences, dock position, folder handle, and link cache atomically in IndexedDB.

## Installation

1. Install [Tampermonkey](https://www.tampermonkey.net/) or [Violentmonkey](https://violentmonkey.github.io/).
2. Open the raw script link for 1-click install or in-place upgrade:
   - **[Install Discord DOM Scroll Capture (`v2.1.2`)](https://raw.githubusercontent.com/RealFearTheReaper/discord-dom-capture/main/discord-dom-capture.user.js)**
3. Reload Discord Web (`discord.com`, `ptb.discord.com`, or `canary.discord.com`).

## Usage

1. Open any Discord channel, forum post, thread, or DM, then click **Start** on the floating pill bar.
2. Scroll through the messages you want to save.
3. Click **Drop** to write a single timestamped `.jsonl` archive (or open the options menu `▾` to download `.jsonl`, `.md`, or `.html` individually).
4. Optional: turn on **Include Markdown on Drop** or **Include HTML on Drop** in the options menu. The **Drop** button label updates to show extra active formats.
5. Open `.html` files in any browser to browse offline, `.md` files in notes/AI tools, or `.jsonl` files in downstream scripts.

## Keyboard Shortcuts

| Shortcut | Action |
| :--- | :--- |
| `Alt+Shift+R` | Start or pause live capture |
| `Alt+Shift+D` | Drop to folder (or download fallback) |
| `Alt+Shift+J` | Download `.jsonl` transcript |
| `Alt+Shift+E` | Download `.md` transcript |
| `Alt+Shift+H` | Download `.html` archive |
| `Alt+Shift+C` | Copy Markdown to clipboard |
| `Alt+Shift+S` | Snap currently visible messages |
| `Alt+Shift+X` | Clear buffered messages |
| `Alt+Shift+M` | Toggle options menu |

## Note on Discord Media Links

Discord attachment CDN URLs expire over time. JSONL exports strip preview resize/format query parameters (`width`, `height`, `format`, `animated`) while keeping signed `ex`, `is`, and `hm` values verbatim alongside `raw_url`. Exported HTML archives include an automatic expired-media fallback linking back to the original Discord message.

## Local Verification

Run the offline zero-network fixture suite (`node:test` + Chromium) with:

```sh
npm test
```

## License

MIT License. See [LICENSE](LICENSE).
