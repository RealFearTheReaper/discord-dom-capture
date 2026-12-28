# Changelog

All notable changes to this project will be documented in this file.

## [v2.1.2] - 2026-12-28

### Added
- Offline zero-network `node:test` + Playwright fixture suite (`tests/run-tests.mjs`) covering reply graphs, virtual scroller edits, modern payloads, SPA routes, IndexedDB drop behavior, secret redaction/CSP, and UI/UX gates (`F1` to `F7`).
- Version stamping (`SCRIPT_VERSION = '2.1.2'`) across HUD `data-version`, JSONL `capturer_version`, Markdown headers, and HTML generator meta tags.
- `is_group_dm` detection in JSONL `capture_meta` and structured extraction/rendering for Lottie stickers, paused GIF/image embeds, native polls, forwarded `messageSnapshots`, and voice messages.
- Static-script SHA-256 Content Security Policy, `no-referrer` meta tag, spoiler attachment reveal toggles, OKLCH dark-first tokens, `66ch` measure, scroll progress bar, and WCAG 2.2 SC 1.4.13 delegated tooltips in exported HTML.

### Changed
- Retired unconditional `LATEST_DISCORD.md` writes on `Drop` so default drops write only one timestamped `.jsonl` file, with a one-time `v212JsonlOnlyReset` migration resetting sticky optional format toggles to `false`.
- Added dynamic `Drop +HTML`, `Drop +MD`, and `Drop +HTML+MD` button suffix labels so optional extra drop writes stay visible.
- Replaced head/tail message fingerprinting with full 32-bit FNV-1a DOM hashing and upgraded `scheduleScan()` to leading-plus-trailing `80 ms` throttling with `removedNodes` pre-unmount harvesting.
- Consolidated IndexedDB preference updates and `guild_links_v2` flushes into atomic single `readwrite` transactions.

### Fixed
- Resolved causal parent snowflakes in `extractReplyTargetSnowflake()` via passive DOM checks and bounded React 18 Fiber prop reads so `reply_to_id` never self-references `message_id`, while preserving forum-starter IDs and switching HTML replies between in-window jumps, off-window permalinks, and static deleted context.
- Excluded forwarded `#message-accessories-*` content from main message bodies, preserved blank lines and dynamic fence widths inside code blocks (`hljs c#`, `language-f#`), normalized nested `||spoiler||` tags, reset `lastAuthor` after system messages, and percent-decoded fallback attachment filenames.
- Added per-row `expectedChannelId` split-pane isolation, intra-channel jump protection, `250 ms`/`750 ms` post-`pushState` title re-sync, PTB/Canary/bullet title stripping, context-aware HTML heading prefixes, and relative `/users/`, `/invite/`, and `/events/` URL resolution.
- Cleared broken `dropDirHandle` entries on `InvalidStateError` and `TypeError`, added automatic browser download fallback on denied or revoked folder permissions, updated redaction rules for versioned/suffixed Discord and Slack webhooks, query-string delimiters, hex FormIDs, HTML `src`/`data-mention-name` attributes, and signed CDN URLs in JSONL `markdown_block`/`accessories`.
- Removed all native `title=` attributes from exported HTML and the HUD tooltip surfaces.

## [v2.1.1] - 2026-12-26

### Changed
- Retired the `Drop archives into Inbox/` subfolder toggle so `Drop` writes `LATEST_DISCORD.md`, `.jsonl`, and optional `.md`/`.html` directly to the selected drop folder.

### Fixed
- Persisted all user preferences and HUD dock coordinates in IndexedDB (`discord_dom_capture_fs_v1`) with per-key dirty-flag hydration so Discord Web's startup `window.localStorage` deletion no longer resets checkboxes or toolbar position.
- Hooked `history.pushState` and `history.replaceState` alongside `popstate` and polling so rapid SPA channel switches before the first message arrives never stamp messages with a stale channel URL.
- Stripped leading unread bullet markers from `document.title` in `getChannelLabel()` and resolved relative `/channels/` and `/users/` links against `location.origin` for `ptb.discord.com` and `canary.discord.com` parity.
- Expanded DOM message fingerprinting and `MutationObserver` coverage (`characterData` plus `src`/`href` attributes) so lazy-loaded attachments, reaction-count updates, and same-length message edits are captured reliably.
- Preserved signed Discord attachment CDN URLs across `.jsonl`, `.md`, and `.html` exports when `Redact secrets` is enabled while redacting non-attachment embed and invite image URLs.
- Added `pointercancel`, `lostpointercapture`, and `resize` viewport clamping on HUD dragging, plus read-before-write IndexedDB merging on `guild_links_v2` flushes to prevent multi-tab link-cache overwrites.

## [v2.1.0] - 2026-12-24

### Added
- Native structured NDJSON (`.jsonl`) export (`buildJsonlTranscript`, `exportJsonlFile`, `Alt+Shift+J`) emitting a `capture_meta` header line and per-message records sharing one `formatSingleMessageMarkdown()` serializer with `.md` exports.
- Non-destructive `normalizeDiscordAttachmentUrl()` helper that strips preview resize/format query parameters (`width`, `height`, `format`, `animated`, and empty `=` segments) while preserving signed `ex`, `is`, and `hm` parameters verbatim and retaining `raw_url`, `canonical_key`, `alt`, `is_spoiler`, and `is_animated`.
- Opt-in `Include Markdown on Drop` (`includeMdOnDrop`, default `false`) and `Drop archives into Inbox/` (`useInboxSubfolder`, default `false`, guards against `Inbox/Inbox` double-nesting) toggles in the options menu with a one-time `v21JsonlDefaultMigrated` migration.
- SPA self-healing HUD mount (`ensureHudMounted()`) with `isChannelRoute()` visibility gating and `popstate` + poll reattachment across broadened Discord origin `@match` rules (`discord.com/*`, `ptb.discord.com/*`, `canary.discord.com/*`).

### Changed
- Preserved `@namespace` verbatim for seamless in-place Tampermonkey upgrades from `v2.0.1`.
- Direct folder drop now writes `LATEST_DISCORD.md` to the drop folder root and `.jsonl` as the default archive (with `.md` and `.html` opt-in). Download fallback mirrors the same `.jsonl`-first defaults.
- Kept signed Discord attachment URLs (`ex`/`is`/`hm`) unmangled during secret redaction while continuing to redact secrets across text fields, embeds, and `markdown_block`.
- Upgraded Shadow DOM toolbar accessibility: `role="toolbar"`, `aria-disabled="true"` on inactive controls so explanatory tooltips remain reachable, `>= 24px` pointer targets, `focusin`/`focusout` tooltips for checkbox rows, left-edge menu flip, and `pointer-events: none` on closed menus and toasts.

## [v2.0.1] - 2026-12-09

### Added
- Zero-API, zero-token Discord Web DOM scroll-capture userscript with floating Shadow DOM HUD and IndexedDB link caching.
- AI-ready Markdown (`.md`) export with uniform CRLF line endings, nested heading serialization (`H1`–`H3` to `####`–`######`), reply context, embeds, attachments, and reactions.
- Self-contained offline HTML (`.html`) archive viewer with Onyx/Ash/Light themes, Compact/Cozy toggle, search, author filtering, jump-to-reply, role color/gradient classes, keyboard navigation, mobile responsiveness, and print stylesheet.
- Built-in secret redaction across Markdown and HTML outputs, including metadata fields and JSON-key patterns.
- File System Access API folder drop support with standard download fallback and Restore Last Drop.

### Fixed
- Deduplicated role gradient/color styles and delegated avatar fallbacks to cut exported HTML size by ~45%+.
- Hardened HTML escaping, mention classification, lazy media loading, and light/print contrast ratios.
