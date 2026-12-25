# Changelog

All notable changes to this project will be documented in this file.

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
