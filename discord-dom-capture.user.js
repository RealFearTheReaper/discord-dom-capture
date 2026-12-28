// ==UserScript==
// @name         Discord DOM Scroll Capture
// @namespace    https://github.com/kalgsto/discord-dom-capture
// @version      2.1.2
// @description  Captures visible Discord DM and server messages from the live DOM as you scroll (zero API calls, no tokens) and exports structured JSONL, AI-ready Markdown, or true-to-Discord offline HTML.
// @author       FearTheReaper
// @homepageURL  https://github.com/RealFearTheReaper/discord-dom-capture
// @supportURL   https://github.com/RealFearTheReaper/discord-dom-capture/issues
// @downloadURL  https://raw.githubusercontent.com/RealFearTheReaper/discord-dom-capture/main/discord-dom-capture.user.js
// @updateURL    https://raw.githubusercontent.com/RealFearTheReaper/discord-dom-capture/main/discord-dom-capture.user.js
// @license      MIT
// @match        https://discord.com/*
// @match        https://ptb.discord.com/*
// @match        https://canary.discord.com/*
// @grant        none
// @run-at       document-idle
// ==/UserScript==

(() => {
    'use strict';

    if (window.__discordDomCaptureLoaded) {
        return;
    }
    window.__discordDomCaptureLoaded = true;

    const SCRIPT_VERSION = '2.1.2';
    const SNOWFLAKE_RX = /^\d{17,20}$/;
    const HTML_VIEWER_SCRIPT_SHA256 = 'kyJ8A67gUZ6Otbv7OVOkYchXOKP/LpIFZMCH3vmHirY=';

    const STORAGE_POS_KEY = 'discord_dom_capture_pos_v2';
    const STORAGE_PREFS_KEY = 'discord_dom_capture_prefs_v1';
    const LEGACY_LINK_CACHE_KEY = 'discord_dom_capture_links_v1';
    const IDB_NAME = 'discord_dom_capture_fs_v1';
    const IDB_VERSION = 2;
    const IDB_STORE = 'handles';
    const IDB_LINKS_STORE = 'link_cache';
    const IDB_DIR_KEY = 'drop_directory';
    const IDB_PREFS_KEY = 'ui_prefs_v2';
    const IDB_POS_KEY = 'hud_pos_v2';
    const IDB_LINKS_KEY = 'guild_links_v2';
    const MAX_CACHED_GUILDS = 20;
    const MAX_CACHED_CHANNELS_PER_GUILD = 1500;
    const MAX_CACHED_USERS_PER_GUILD = 5000;
    const LINK_HARVEST_INTERVAL_MS = 2500;
    const LINK_SAVE_DEBOUNCE_MS = 1500;
    const SCAN_THROTTLE_MS = 80;

    function normalizePrefsRecord(raw) {
        const normalized = {
            redactSecrets: true,
            autoResetAfterDrop: true,
            includeMdOnDrop: false,
            includeHtmlOnDrop: false,
            v21JsonlDefaultMigrated: true,
            v212JsonlOnlyReset: true
        };
        if (raw && typeof raw === 'object') {
            if (typeof raw.redactSecrets === 'boolean') normalized.redactSecrets = raw.redactSecrets;
            if (typeof raw.autoResetAfterDrop === 'boolean') normalized.autoResetAfterDrop = raw.autoResetAfterDrop;
            if (raw.v212JsonlOnlyReset === true) {
                if (typeof raw.includeMdOnDrop === 'boolean') normalized.includeMdOnDrop = raw.includeMdOnDrop;
                if (typeof raw.includeHtmlOnDrop === 'boolean') normalized.includeHtmlOnDrop = raw.includeHtmlOnDrop;
            }
        }
        return normalized;
    }

    function loadPrefsSyncFallback() {
        try {
            const ls = window.localStorage;
            if (ls) {
                const raw = JSON.parse(ls.getItem(STORAGE_PREFS_KEY) || 'null');
                if (raw && typeof raw === 'object') {
                    return { prefs: normalizePrefsRecord(raw), foundLegacy: true };
                }
            }
        } catch {
            // Discord deletes window.localStorage on startup; IndexedDB is primary
        }
        return { prefs: normalizePrefsRecord(null), foundLegacy: false };
    }

    const initialPrefsLoad = loadPrefsSyncFallback();
    const prefs = initialPrefsLoad.prefs;

    const state = {
        capturing: false,
        dropping: false,
        redactSecrets: prefs.redactSecrets,
        autoResetAfterDrop: prefs.autoResetAfterDrop,
        includeMdOnDrop: prefs.includeMdOnDrop,
        includeHtmlOnDrop: prefs.includeHtmlOnDrop,
        dirtyPrefKeys: new Set(),
        posTouchedBeforeHydrate: false,
        customPos: null,
        menuOpen: false,
        messages: new Map(), // messageId (string snowflake) -> record
        lastCompletedSnapshot: null, // { channelTitle, channelUrl, messages: Map } preserved after Drop auto-reset
        channelUrl: location.href,
        channelBaseUrl: '',
        capturedChannelUrl: '',
        channelTitle: '',
        dropDirHandle: null,
        observer: null,
        observedTarget: null,
        scanTimer: null,
        lastScanPerfMs: 0,
        titleResyncTimers: [],
        toastTimer: null,
        urlPollTimer: null,
        lastLinkHarvestAt: 0,
        linkSaveTimer: null,
        scannedLiFingerprints: new WeakMap(),
        lastActiveTooltipTarget: null,
        tooltipOpenSince: 0,
        tooltipShowTimer: null
    };

    // In-memory link cache across guilds (persisted asynchronously to IndexedDB, never thrashing localStorage)
    const linkStore = {
        loaded: false,
        loadingPromise: null,
        dirty: false,
        dirtyChannelKeys: new Set(),
        dirtyUserKeys: new Set(),
        cacheToGuildId: new WeakMap(),
        guilds: Object.create(null) // guildId -> { channels: {}, users: {}, updatedAt: number }
    };

    // --- IndexedDB Persistence for Directory Handle & Guild Link Cache ---
    function openHandleDb() {
        return new Promise((resolve, reject) => {
            if (!window.indexedDB) {
                reject(new Error('IndexedDB unavailable'));
                return;
            }
            const req = window.indexedDB.open(IDB_NAME, IDB_VERSION);
            req.onupgradeneeded = () => {
                const db = req.result;
                if (!db.objectStoreNames.contains(IDB_STORE)) {
                    db.createObjectStore(IDB_STORE);
                }
                if (!db.objectStoreNames.contains(IDB_LINKS_STORE)) {
                    db.createObjectStore(IDB_LINKS_STORE);
                }
            };
            req.onblocked = () => reject(new Error('IndexedDB upgrade blocked by another tab'));
            req.onsuccess = () => {
                const db = req.result;
                db.onversionchange = () => {
                    try { db.close(); } catch { /* ignore */ }
                };
                resolve(db);
            };
            req.onerror = () => reject(req.error || new Error('IndexedDB open failed'));
        });
    }

    async function withIdbStore(storeName, mode, fn) {
        const db = await openHandleDb();
        try {
            return await new Promise((resolve, reject) => {
                const tx = db.transaction(storeName, mode);
                let resultVal;
                const req = fn(tx.objectStore(storeName));
                if (req && typeof req === 'object' && 'onsuccess' in req) {
                    req.onsuccess = () => { resultVal = req.result; };
                    req.onerror = () => reject(req.error);
                }
                tx.oncomplete = () => resolve(resultVal);
                tx.onerror = () => reject(tx.error || new Error('IndexedDB transaction failed'));
                tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
            });
        } finally {
            try { db.close(); } catch { /* ignore */ }
        }
    }

    async function withIdbReadWriteTransform(storeName, key, transformFn) {
        const db = await openHandleDb();
        try {
            return await new Promise((resolve, reject) => {
                const tx = db.transaction(storeName, 'readwrite');
                const store = tx.objectStore(storeName);
                let finalVal;
                const getReq = store.get(key);
                getReq.onsuccess = () => {
                    try {
                        finalVal = transformFn(getReq.result);
                        if (finalVal !== undefined) {
                            store.put(finalVal, key);
                        }
                    } catch (err) {
                        try { tx.abort(); } catch { /* ignore */ }
                        reject(err);
                    }
                };
                getReq.onerror = () => reject(getReq.error);
                tx.oncomplete = () => resolve(finalVal);
                tx.onerror = () => reject(tx.error || new Error('IndexedDB transaction failed'));
                tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
            });
        } finally {
            try { db.close(); } catch { /* ignore */ }
        }
    }

    async function loadSavedDropDirHandle() {
        try {
            return (await withIdbStore(IDB_STORE, 'readonly', (s) => s.get(IDB_DIR_KEY))) || null;
        } catch {
            return null;
        }
    }

    async function saveDropDirHandle(handle) {
        try {
            await withIdbStore(IDB_STORE, 'readwrite', (s) => s.put(handle, IDB_DIR_KEY));
        } catch {
            // Non-fatal: handle still works for the current session
        }
    }

    async function clearSavedDropDirHandle() {
        state.dropDirHandle = null;
        try {
            await withIdbStore(IDB_STORE, 'readwrite', (s) => s.delete(IDB_DIR_KEY));
        } catch {
            // Ignore cleanup errors
        }
        updateHud();
    }

    function buildPrefsPayload() {
        return {
            redactSecrets: Boolean(state.redactSecrets),
            autoResetAfterDrop: Boolean(state.autoResetAfterDrop),
            includeMdOnDrop: Boolean(state.includeMdOnDrop),
            includeHtmlOnDrop: Boolean(state.includeHtmlOnDrop),
            v21JsonlDefaultMigrated: true,
            v212JsonlOnlyReset: true
        };
    }

    function savePrefs(patchOrKey) {
        const patch = {};
        if (typeof patchOrKey === 'string' && patchOrKey) {
            state.dirtyPrefKeys.add(patchOrKey);
            patch[patchOrKey] = Boolean(state[patchOrKey]);
        } else if (patchOrKey && typeof patchOrKey === 'object') {
            for (const [k, v] of Object.entries(patchOrKey)) {
                if (k === 'redactSecrets' || k === 'autoResetAfterDrop' || k === 'includeMdOnDrop' || k === 'includeHtmlOnDrop') {
                    state.dirtyPrefKeys.add(k);
                    patch[k] = Boolean(v);
                } else if (k === 'v212JsonlOnlyReset' || k === 'v21JsonlDefaultMigrated') {
                    patch[k] = Boolean(v);
                }
            }
        }
        const hasPatch = Object.keys(patch).length > 0;
        const payload = buildPrefsPayload();
        try {
            if (window.localStorage) {
                window.localStorage.setItem(STORAGE_PREFS_KEY, JSON.stringify(payload));
            }
        } catch {
            // Expected on Discord Web where window.localStorage is stripped
        }
        withIdbReadWriteTransform(IDB_STORE, IDB_PREFS_KEY, (existing) => {
            const hasExisting = Boolean(existing && typeof existing === 'object');
            const base = normalizePrefsRecord(hasExisting ? existing : null);
            if (hasPatch) {
                for (const [k, v] of Object.entries(patch)) {
                    base[k] = Boolean(v);
                }
                base.v21JsonlDefaultMigrated = true;
                base.v212JsonlOnlyReset = true;
                return base;
            }
            if (hasExisting) {
                for (const k of state.dirtyPrefKeys) {
                    if (k === 'redactSecrets' || k === 'autoResetAfterDrop' || k === 'includeMdOnDrop' || k === 'includeHtmlOnDrop') {
                        base[k] = Boolean(state[k]);
                    }
                }
                base.v21JsonlDefaultMigrated = true;
                base.v212JsonlOnlyReset = true;
                return base;
            }
            return payload;
        }).catch(() => {
            // Non-fatal persistence failure
        });
    }

    async function hydratePrefsFromIdb(syncCheckboxUi) {
        try {
            const saved = await withIdbStore(IDB_STORE, 'readonly', (s) => s.get(IDB_PREFS_KEY));
            if (saved && typeof saved === 'object') {
                const needsV212Reset = saved.v212JsonlOnlyReset !== true;
                const norm = normalizePrefsRecord(saved);
                for (const key of ['redactSecrets', 'autoResetAfterDrop', 'includeMdOnDrop', 'includeHtmlOnDrop']) {
                    if (!state.dirtyPrefKeys.has(key)) {
                        state[key] = norm[key];
                    }
                }
                if (typeof syncCheckboxUi === 'function') {
                    syncCheckboxUi();
                }
                if (needsV212Reset) {
                    const resetPatch = {
                        v212JsonlOnlyReset: true,
                        includeMdOnDrop: Boolean(state.includeMdOnDrop),
                        includeHtmlOnDrop: Boolean(state.includeHtmlOnDrop)
                    };
                    if (state.dirtyPrefKeys.size > 0) {
                        for (const k of state.dirtyPrefKeys) {
                            resetPatch[k] = Boolean(state[k]);
                        }
                    }
                    savePrefs(resetPatch);
                } else if (state.dirtyPrefKeys.size > 0) {
                    const dirtyPatch = {};
                    for (const k of state.dirtyPrefKeys) {
                        dirtyPatch[k] = Boolean(state[k]);
                    }
                    savePrefs(dirtyPatch);
                }
            } else if (initialPrefsLoad.foundLegacy || state.dirtyPrefKeys.size > 0) {
                savePrefs();
            }
        } catch {
            // Non-fatal: keep in-memory defaults
        }
    }

    function saveHudPos(pos) {
        state.posTouchedBeforeHydrate = true;
        state.customPos = pos ? { top: Math.round(pos.top), left: Math.round(pos.left) } : null;
        try {
            if (window.localStorage) {
                if (state.customPos) {
                    window.localStorage.setItem(STORAGE_POS_KEY, JSON.stringify(state.customPos));
                } else {
                    window.localStorage.removeItem(STORAGE_POS_KEY);
                }
            }
        } catch {
            // Ignore localStorage unavailability
        }
        withIdbStore(IDB_STORE, 'readwrite', (s) => (
            state.customPos ? s.put(state.customPos, IDB_POS_KEY) : s.delete(IDB_POS_KEY)
        )).catch(() => {
            // Non-fatal persistence failure
        });
    }

    async function hydrateHudPosFromIdb(applyPosFn) {
        try {
            const saved = await withIdbStore(IDB_STORE, 'readonly', (s) => s.get(IDB_POS_KEY));
            if (state.posTouchedBeforeHydrate) {
                return;
            }
            if (saved && typeof saved.top === 'number' && typeof saved.left === 'number') {
                state.customPos = { top: saved.top, left: saved.left };
                if (typeof applyPosFn === 'function') {
                    applyPosFn(state.customPos);
                }
            } else if (state.customPos) {
                withIdbStore(IDB_STORE, 'readwrite', (s) => s.put(state.customPos, IDB_POS_KEY)).catch(() => {});
            }
        } catch {
            // Non-fatal
        }
    }

    function escapeHtml(str) {
        return String(str || '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function unescapeHtml(str) {
        return String(str || '')
            .replace(/&#39;/g, "'")
            .replace(/&quot;/g, '"')
            .replace(/&gt;/g, '>')
            .replace(/&lt;/g, '<')
            .replace(/&amp;/g, '&');
    }

    function safeHttpUrl(url) {
        const trimmed = String(url || '').trim();
        if (!trimmed || /[\x00-\x1f\x7f\s]/.test(trimmed)) {
            return '';
        }
        return /^https?:\/\//i.test(trimmed) ? trimmed : '';
    }

    function isSafeHttpUrl(url) {
        return Boolean(safeHttpUrl(url));
    }

    function sanitizeCssColor(val) {
        const c = String(val || '').trim();
        if (!c || c.length > 96 || /[;{}\\"'<>()]/.test(c.replace(/\([^()]*\)/g, ''))) {
            return '';
        }
        if (/^#[0-9a-f]{3,8}$/i.test(c)) {
            return c;
        }
        if (/^(?:rgba?|hsla?|oklab|oklch)\(\s*[0-9.+%-]+(?:\s*[,\s]\s*[0-9.+%-]+){2}(?:\s*[,/]\s*[0-9.+%-]+)?\s*\)$/i.test(c)) {
            return c;
        }
        return '';
    }

    function sanitizeCssGradient(val) {
        const g = String(val || '').trim();
        if (!g || g.length > 512) {
            return '';
        }
        if (/[;{}\\"'<>]|url\s*\(|expression\s*\(|@import|var\s*\(|image\s*\(/i.test(g)) {
            return '';
        }
        if (!/^(?:repeating-)?(?:linear|radial|conic)-gradient\([0-9a-zA-Z\s,.%+\-/()]+\)$/.test(g)) {
            return '';
        }
        // Verify balanced parentheses and ensure a single gradient expression (depth hits 0 only at end)
        let depth = 0;
        for (let i = 0; i < g.length; i++) {
            const ch = g[i];
            if (ch === '(') {
                depth++;
            } else if (ch === ')') {
                depth--;
                if (depth < 0 || (depth === 0 && i !== g.length - 1)) {
                    return '';
                }
            }
        }
        if (depth !== 0) {
            return '';
        }
        // Only allow standard CSS color functions inside the gradient arguments
        const innerArgs = g.slice(g.indexOf('(') + 1, -1);
        const fnMatches = innerArgs.match(/[a-zA-Z_-]+\s*\(/g) || [];
        for (const fn of fnMatches) {
            if (!/^(?:rgba?|hsla?|oklab|oklch)\s*\($/i.test(fn)) {
                return '';
            }
        }
        return g;
    }

    function tryDecodeUriComponent(str) {
        const s = String(str || '');
        if (!s || !s.includes('%')) {
            return s;
        }
        try {
            return decodeURIComponent(s);
        } catch {
            return s;
        }
    }

    function fnv1a32(str) {
        const s = String(str || '');
        let h = 0x811c9dc5;
        for (let i = 0; i < s.length; i++) {
            h ^= s.charCodeAt(i);
            h = Math.imul(h, 0x01000193);
        }
        return (h >>> 0).toString(16).padStart(8, '0');
    }

    function isValidParentSnowflake(cand, ownMessageId) {
        const s = String(cand || '').trim();
        const own = String(ownMessageId || '').trim();
        if (!SNOWFLAKE_RX.test(s) || !SNOWFLAKE_RX.test(own) || s === own) {
            return false;
        }
        try {
            return BigInt(s) < BigInt(own);
        } catch {
            return false;
        }
    }

    function extractParentIdFromProps(props, ownMessageId) {
        if (!props || typeof props !== 'object') {
            return '';
        }
        const roots = [
            props,
            props.message,
            props.baseMessage,
            props.repliedMessage,
            props.referencedMessage,
            props.reply,
            props.messageReference
        ];
        for (const obj of roots) {
            if (!obj || typeof obj !== 'object') {
                continue;
            }
            const candidates = [
                obj.message_id,
                obj.messageId,
                obj.messageReference && obj.messageReference.message_id,
                obj.messageReference && obj.messageReference.messageId,
                obj.message_reference && obj.message_reference.message_id,
                obj.message_reference && obj.message_reference.messageId,
                obj.referencedMessage && obj.referencedMessage.id,
                obj.referenced_message && obj.referenced_message.id,
                obj.repliedMessage && obj.repliedMessage.message && obj.repliedMessage.message.id,
                obj.repliedMessage && obj.repliedMessage.id,
                obj.reply && obj.reply.message && obj.reply.message.id,
                obj.reply && obj.reply.id
            ];
            if (obj === props.repliedMessage || obj === props.referencedMessage || obj === props.reply) {
                candidates.unshift(obj.id, obj.message && obj.message.id);
            }
            for (const cand of candidates) {
                if (isValidParentSnowflake(cand, ownMessageId)) {
                    return String(cand).trim();
                }
            }
        }
        return '';
    }

    function extractReplyTargetSnowflake(liEl, replyEl, ownMessageId) {
        if (!replyEl || !SNOWFLAKE_RX.test(String(ownMessageId || ''))) {
            return '';
        }
        // Stage 1: Passive DOM inspection inside replyEl
        try {
            const links = replyEl.querySelectorAll('a[href*="/channels/"]');
            for (const a of links) {
                const href = a.getAttribute('href') || '';
                const m = href.match(/\/channels\/(?:@me|\d{17,20})\/\d{17,20}\/(\d{17,20})/);
                if (m && isValidParentSnowflake(m[1], ownMessageId)) {
                    return m[1];
                }
            }
            const idNodes = [replyEl].concat(Array.from(replyEl.querySelectorAll('[data-message-id], [id^="message-content-"], [id^="message-"]')));
            for (const node of idNodes) {
                if (!node || typeof node.getAttribute !== 'function') {
                    continue;
                }
                const dataId = node.getAttribute('data-message-id') || '';
                if (isValidParentSnowflake(dataId, ownMessageId)) {
                    return dataId;
                }
                const domId = node.id || '';
                const m = domId.match(/(?:^|-)(\d{17,20})$/);
                if (m && isValidParentSnowflake(m[1], ownMessageId)) {
                    return m[1];
                }
            }
        } catch {
            // Continue to bounded React Fiber read
        }

        const getFiberMsgId = (props) => {
            const msg = props && (props.message || props.baseMessage);
            const id = msg && msg.id ? String(msg.id).trim() : '';
            return SNOWFLAKE_RX.test(id) ? id : '';
        };

        // Stage 2: Bounded main-world React 18 Fiber prop walk (stops if crossing a different message's fiber)
        const roots = [replyEl, liEl].filter(Boolean);
        for (const rootEl of roots) {
            let keys;
            try {
                keys = Object.keys(rootEl);
            } catch {
                continue;
            }
            for (const key of keys) {
                if (key.startsWith('__reactProps$')) {
                    const p = rootEl[key];
                    const pMsgId = getFiberMsgId(p);
                    if (!pMsgId || pMsgId === ownMessageId) {
                        const found = extractParentIdFromProps(p, ownMessageId);
                        if (found) {
                            return found;
                        }
                    }
                } else if (key.startsWith('__reactFiber$')) {
                    let fiber = rootEl[key];
                    const seen = new Set();
                    let depth = 0;
                    while (fiber && typeof fiber === 'object' && depth < 16 && !seen.has(fiber)) {
                        seen.add(fiber);
                        const memoId = getFiberMsgId(fiber.memoizedProps);
                        const pendId = getFiberMsgId(fiber.pendingProps);
                        if ((memoId && memoId !== ownMessageId) || (pendId && pendId !== ownMessageId)) {
                            break;
                        }
                        const fromMemo = extractParentIdFromProps(fiber.memoizedProps, ownMessageId);
                        if (fromMemo) {
                            return fromMemo;
                        }
                        const fromPend = extractParentIdFromProps(fiber.pendingProps, ownMessageId);
                        if (fromPend) {
                            return fromPend;
                        }
                        fiber = fiber.return;
                        depth++;
                    }
                }
            }
        }

        // Stage 3: Unloaded / deleted parent fallback (never return ownMessageId)
        return '';
    }

    function extractAuthorFromReactFiber(liEl, ownMessageId) {
        if (!liEl) {
            return '';
        }
        let keys;
        try {
            keys = Object.keys(liEl);
        } catch {
            return '';
        }
        const getFiberMsgId = (props) => {
            const msg = props && (props.message || props.baseMessage);
            const id = msg && msg.id ? String(msg.id).trim() : '';
            return SNOWFLAKE_RX.test(id) ? id : '';
        };
        const readAuthor = (props) => {
            const msgId = getFiberMsgId(props);
            if (ownMessageId && msgId && msgId !== ownMessageId) {
                return null; // Signal crossing into a different message's fiber
            }
            const msg = props && (props.message || props.baseMessage);
            const au = msg && msg.author;
            if (!au || typeof au !== 'object') {
                return '';
            }
            const name = au.globalName || au.global_name || au.username || '';
            return typeof name === 'string' ? stripServerTagNoise(name).trim() : '';
        };
        for (const key of keys) {
            if (key.startsWith('__reactProps$')) {
                const name = readAuthor(liEl[key]);
                if (name) {
                    return name;
                }
            } else if (key.startsWith('__reactFiber$')) {
                let fiber = liEl[key];
                const seen = new Set();
                let depth = 0;
                while (fiber && typeof fiber === 'object' && depth < 16 && !seen.has(fiber)) {
                    seen.add(fiber);
                    const fromMemo = readAuthor(fiber.memoizedProps);
                    if (fromMemo === null) break;
                    if (fromMemo) return fromMemo;
                    const fromPend = readAuthor(fiber.pendingProps);
                    if (fromPend === null) break;
                    if (fromPend) return fromPend;
                    fiber = fiber.return;
                    depth++;
                }
            }
        }
        return '';
    }

    function stripDiscordTitlePrefix(raw) {
        let s = String(raw || '').replace(/[\u2060]/g, '').trim();
        let prev = '';
        while (s && s !== prev) {
            prev = s;
            s = s.replace(/^(?:[\s\u2022\u00B7\u25CF*•]+|\(\d+\+?\)\s*)+/u, '').trim();
        }
        s = s.replace(/^Discord(?:\s+(?:PTB|Canary))?\s*\|\s*/i, '').trim();
        s = s.replace(/^[\s\u2022\u00B7\u25CF*•]+/u, '').trim();
        if (/^Discord(?:\s+(?:PTB|Canary))?$/i.test(s)) {
            return '';
        }
        return s;
    }

    function getChannelLabel() {
        const cleaned = stripDiscordTitlePrefix(document.title || '');
        if (cleaned) {
            return cleaned;
        }
        const h1 = document.querySelector('main h1, header h1');
        if (h1 && h1.textContent) {
            const h1Text = stripDiscordTitlePrefix(h1.textContent) || h1.textContent.trim();
            if (h1Text) {
                return h1Text;
            }
        }
        return 'Discord Conversation';
    }

    function detectIsGroupDm(route, cleanLabel) {
        if (!route || !route.isDm) {
            return false;
        }
        try {
            if (document.querySelector('[aria-label="Add Friends to DM"], header img[src*="/channel-icons/"]')) {
                return true;
            }
        } catch {
            // Ignore selector errors
        }
        const label = String(cleanLabel || '').trim();
        if (label && label !== 'Discord Conversation' && !label.startsWith('@')) {
            return true;
        }
        return false;
    }

    function toSafeSlug(text) {
        return (text || 'discord')
            .toLowerCase()
            .replace(/[^a-z0-9_-]+/g, '-')
            .replace(/^-+|-+$/g, '')
            .slice(0, 48) || 'discord';
    }

    function stripServerTagNoise(text) {
        if (!text) {
            return '';
        }
        return text
            .replace(/\u00A0/g, ' ')
            .replace(/\u2060/g, '')
            .replace(/\s*\[([^\]]{1,12})\]\s*,?\s*Server Tag:\s*\1(?:\s*\1)?\s*:?/gi, ' ')
            .replace(/\s*Server Tag:\s*[A-Za-z0-9_-]{1,12}\b/gi, ' ')
            .replace(/\s*I['\u2019]m new here,\s*say hi!?\s*/gi, ' ')
            .replace(/\s*\(edited\)\s*[A-Za-z]+,\s+[A-Za-z]+\s+\d{1,2},\s+\d{4}\s+at\s+\d{1,2}:\d{2}\s*[AP]M/gi, ' (edited)')
            .replace(/\s{2,}/g, ' ')
            .trim();
    }

    function isChannelRoute(pathname) {
        return /^\/channels\//.test(String(pathname || location.pathname || ''));
    }

    function parseDiscordChannelRoute(urlStr) {
        const src = String(urlStr || state.capturedChannelUrl || state.channelUrl || location.href || '');
        const m = src.match(/\/channels\/(@me|\d{17,20})\/(\d{17,20})/);
        if (!m) {
            return { guildId: '', channelId: '', isDm: false };
        }
        return { guildId: m[1], channelId: m[2], isDm: m[1] === '@me' };
    }

    function isDiscordAttachmentUrl(url) {
        return /^https?:\/\/(?:cdn\.discordapp\.com|media\.discordapp\.net)\/(?:ephemeral-)?attachments\//i.test(String(url || '').trim());
    }

    function normalizeDiscordAttachmentUrl(rawUrl) {
        const s = String(rawUrl || '').trim();
        if (!s) {
            return '';
        }
        if (!isDiscordAttachmentUrl(s)) {
            return s;
        }
        const hashIdx = s.indexOf('#');
        const hash = hashIdx >= 0 ? s.slice(hashIdx) : '';
        const noHash = hashIdx >= 0 ? s.slice(0, hashIdx) : s;
        const qIdx = noHash.indexOf('?');
        if (qIdx < 0) {
            return s;
        }
        const base = noHash.slice(0, qIdx);
        const query = noHash.slice(qIdx + 1);
        const kept = [];
        for (const seg of query.split('&')) {
            if (!seg || seg === '=') {
                continue;
            }
            const eqIdx = seg.indexOf('=');
            const rawKey = eqIdx >= 0 ? seg.slice(0, eqIdx) : seg;
            if (!rawKey) {
                continue;
            }
            const lowerKey = rawKey.toLowerCase();
            if (lowerKey === 'width' || lowerKey === 'height' || lowerKey === 'format' || lowerKey === 'animated') {
                continue;
            }
            kept.push(seg);
        }
        return kept.length ? (base + '?' + kept.join('&') + hash) : (base + hash);
    }

    function canonicalMediaKey(url) {
        if (!url) {
            return '';
        }
        return String(url)
            .split('?')[0]
            .replace(/^https?:\/\/media\.discordapp\.net\//i, 'https://cdn.discordapp.com/')
            .toLowerCase();
    }

    function getDiscordOrigin() {
        const orig = (typeof location !== 'undefined' && location.origin && /^https:\/\/(?:(?:ptb|canary)\.)?discord\.com$/i.test(location.origin))
            ? location.origin
            : 'https://discord.com';
        return orig;
    }

    function resolveDiscordUrl(href) {
        if (!href) {
            return '';
        }
        const trimmed = String(href).trim();
        if (!trimmed || /[\x00-\x1f\x7f\s]/.test(trimmed)) {
            return '';
        }
        if (/^\/(?:channels|users|invite|events)\//.test(trimmed)) {
            return safeHttpUrl(getDiscordOrigin() + trimmed);
        }
        return safeHttpUrl(trimmed);
    }

    function getChannelBaseUrl(urlOverride) {
        const src = urlOverride || state.capturedChannelUrl || state.channelUrl || location.href || '';
        const m = String(src).match(/^(https:\/\/(?:(?:ptb|canary)\.)?discord\.com\/channels\/(?:@me|\d+)\/\d+)/i);
        return m ? m[1] : '';
    }

    function getCurrentGuildId(urlOverride) {
        const src = urlOverride || state.capturedChannelUrl || state.channelUrl || location.href || '';
        const m = String(src).match(/\/channels\/(\d+|@me)\//i);
        return m ? m[1] : 'global';
    }

    function extractUserIdFromAvatarUrl(url) {
        if (!url) {
            return '';
        }
        const m = String(url).match(/\/(?:avatars|users)\/(\d{15,22})\//);
        return m ? m[1] : '';
    }

    function normalizeChannelKey(name) {
        return String(name || '')
            .replace(/\u2060/g, '')
            .replace(/^#/, '')
            .replace(/\s+/g, ' ')
            .trim()
            .toLowerCase();
    }

    function getOrCreateGuildCache(guildId) {
        const gid = guildId || getCurrentGuildId();
        let entry = linkStore.guilds[gid];
        if (!entry || typeof entry !== 'object') {
            entry = { channels: Object.create(null), users: Object.create(null), updatedAt: Date.now() };
            linkStore.guilds[gid] = entry;
        } else {
            if (!entry.channels || typeof entry.channels !== 'object') entry.channels = Object.create(null);
            if (!entry.users || typeof entry.users !== 'object') entry.users = Object.create(null);
        }
        return entry;
    }

    function pruneLinkStoreLimits() {
        const gids = Object.keys(linkStore.guilds);
        if (gids.length > MAX_CACHED_GUILDS) {
            gids.sort((a, b) => (linkStore.guilds[b].updatedAt || 0) - (linkStore.guilds[a].updatedAt || 0));
            for (let i = MAX_CACHED_GUILDS; i < gids.length; i++) {
                delete linkStore.guilds[gids[i]];
            }
        }
        for (const gid of Object.keys(linkStore.guilds)) {
            const g = linkStore.guilds[gid];
            const chKeys = Object.keys(g.channels);
            if (chKeys.length > MAX_CACHED_CHANNELS_PER_GUILD) {
                for (let i = 0; i < chKeys.length - MAX_CACHED_CHANNELS_PER_GUILD; i++) {
                    delete g.channels[chKeys[i]];
                }
            }
            const uKeys = Object.keys(g.users);
            if (uKeys.length > MAX_CACHED_USERS_PER_GUILD) {
                for (let i = 0; i < uKeys.length - MAX_CACHED_USERS_PER_GUILD; i++) {
                    delete g.users[uKeys[i]];
                }
            }
        }
    }

    function mergeGuildEntries(rawAll) {
        if (!rawAll || typeof rawAll !== 'object') {
            return;
        }
        for (const [gid, entry] of Object.entries(rawAll)) {
            if (!entry || typeof entry !== 'object') continue;
            const target = getOrCreateGuildCache(gid);
            const entryUpdatedAt = typeof entry.updatedAt === 'number' ? entry.updatedAt : 0;
            if (entry.channels && typeof entry.channels === 'object') {
                for (const [k, v] of Object.entries(entry.channels)) {
                    const safe = safeHttpUrl(v);
                    if (k && safe && !Object.prototype.hasOwnProperty.call(target.channels, k)) {
                        target.channels[k] = safe;
                    }
                }
            }
            if (entry.users && typeof entry.users === 'object') {
                for (const [k, v] of Object.entries(entry.users)) {
                    const safe = safeHttpUrl(v);
                    if (k && safe && !Object.prototype.hasOwnProperty.call(target.users, k)) {
                        target.users[k] = safe;
                    }
                }
            }
            if (entryUpdatedAt > (target.updatedAt || 0)) {
                target.updatedAt = entryUpdatedAt;
            }
        }
        pruneLinkStoreLimits();
    }

    function mergePlainGuildMaps(savedAll, memAll, dirtyChKeys, dirtyUKeys) {
        const merged = Object.create(null);
        const addSaved = (src) => {
            if (!src || typeof src !== 'object') return;
            for (const [gid, entry] of Object.entries(src)) {
                if (!entry || typeof entry !== 'object') continue;
                const target = {
                    channels: Object.create(null),
                    users: Object.create(null),
                    updatedAt: typeof entry.updatedAt === 'number' ? entry.updatedAt : 0
                };
                if (entry.channels && typeof entry.channels === 'object') {
                    for (const [k, v] of Object.entries(entry.channels)) {
                        const safe = safeHttpUrl(v);
                        if (k && safe) target.channels[k] = safe;
                    }
                }
                if (entry.users && typeof entry.users === 'object') {
                    for (const [k, v] of Object.entries(entry.users)) {
                        const safe = safeHttpUrl(v);
                        if (k && safe) target.users[k] = safe;
                    }
                }
                merged[gid] = target;
            }
        };
        const addMem = (src) => {
            if (!src || typeof src !== 'object') return;
            for (const [gid, entry] of Object.entries(src)) {
                if (!entry || typeof entry !== 'object') continue;
                if (!Object.prototype.hasOwnProperty.call(merged, gid)) {
                    merged[gid] = {
                        channels: Object.create(null),
                        users: Object.create(null),
                        updatedAt: typeof entry.updatedAt === 'number' ? entry.updatedAt : 0
                    };
                }
                const target = merged[gid];
                const srcTs = typeof entry.updatedAt === 'number' ? entry.updatedAt : 0;
                if (entry.channels && typeof entry.channels === 'object') {
                    for (const [k, v] of Object.entries(entry.channels)) {
                        const safe = safeHttpUrl(v);
                        const isDirtyKey = Boolean(dirtyChKeys && dirtyChKeys.has(gid + '\x1f' + k));
                        if (k && safe && (!Object.prototype.hasOwnProperty.call(target.channels, k) || isDirtyKey)) {
                            target.channels[k] = safe;
                        }
                    }
                }
                if (entry.users && typeof entry.users === 'object') {
                    for (const [k, v] of Object.entries(entry.users)) {
                        const safe = safeHttpUrl(v);
                        const isDirtyKey = Boolean(dirtyUKeys && dirtyUKeys.has(gid + '\x1f' + k));
                        if (k && safe && (!Object.prototype.hasOwnProperty.call(target.users, k) || isDirtyKey)) {
                            target.users[k] = safe;
                        }
                    }
                }
                if (srcTs > target.updatedAt) {
                    target.updatedAt = srcTs;
                }
            }
        };
        addSaved(savedAll);
        addMem(memAll);
        const gids = Object.keys(merged);
        if (gids.length > MAX_CACHED_GUILDS) {
            gids.sort((a, b) => (merged[b].updatedAt || 0) - (merged[a].updatedAt || 0));
            for (let i = MAX_CACHED_GUILDS; i < gids.length; i++) {
                delete merged[gids[i]];
            }
        }
        const plainOut = {};
        for (const gid of Object.keys(merged)) {
            const g = merged[gid];
            const chKeys = Object.keys(g.channels);
            if (chKeys.length > MAX_CACHED_CHANNELS_PER_GUILD) {
                for (let i = 0; i < chKeys.length - MAX_CACHED_CHANNELS_PER_GUILD; i++) {
                    delete g.channels[chKeys[i]];
                }
            }
            const uKeys = Object.keys(g.users);
            if (uKeys.length > MAX_CACHED_USERS_PER_GUILD) {
                for (let i = 0; i < uKeys.length - MAX_CACHED_USERS_PER_GUILD; i++) {
                    delete g.users[uKeys[i]];
                }
            }
            plainOut[gid] = g;
        }
        return plainOut;
    }

    function initLinkCache() {
        if (linkStore.loaded) {
            return Promise.resolve();
        }
        if (linkStore.loadingPromise) {
            return linkStore.loadingPromise;
        }
        linkStore.loadingPromise = (async () => {
            // One-time migration off localStorage to avoid competing with Discord's 5 MB origin quota
            let migratedLegacy = false;
            try {
                const legacyRaw = localStorage.getItem(LEGACY_LINK_CACHE_KEY);
                if (legacyRaw) {
                    mergeGuildEntries(JSON.parse(legacyRaw));
                    localStorage.removeItem(LEGACY_LINK_CACHE_KEY);
                    migratedLegacy = true;
                }
            } catch {
                // Ignore legacy storage errors
            }
            try {
                const saved = await withIdbStore(IDB_LINKS_STORE, 'readonly', (s) => s.get(IDB_LINKS_KEY));
                if (saved && typeof saved === 'object') {
                    mergeGuildEntries(saved);
                }
            } catch {
                // Non-fatal: in-memory cache still operates normally
            }
            linkStore.loaded = true;
            if (migratedLegacy) {
                linkStore.dirty = true;
                scheduleLinkCacheFlush();
            }
        })();
        return linkStore.loadingPromise;
    }

    function scheduleLinkCacheFlush() {
        if (!linkStore.dirty) {
            return;
        }
        if (state.linkSaveTimer) {
            return;
        }
        state.linkSaveTimer = window.setTimeout(async () => {
            state.linkSaveTimer = null;
            if (!linkStore.dirty) {
                return;
            }
            linkStore.dirty = false;
            const dirtyChSnap = new Set(linkStore.dirtyChannelKeys || []);
            const dirtyUSnap = new Set(linkStore.dirtyUserKeys || []);
            if (linkStore.dirtyChannelKeys) linkStore.dirtyChannelKeys.clear();
            if (linkStore.dirtyUserKeys) linkStore.dirtyUserKeys.clear();
            pruneLinkStoreLimits();
            const snapshot = Object.create(null);
            for (const [gid, g] of Object.entries(linkStore.guilds)) {
                snapshot[gid] = {
                    channels: Object.assign(Object.create(null), g.channels),
                    users: Object.assign(Object.create(null), g.users),
                    updatedAt: g.updatedAt || Date.now()
                };
            }
            try {
                const merged = await withIdbReadWriteTransform(IDB_LINKS_STORE, IDB_LINKS_KEY, (latestSaved) => (
                    mergePlainGuildMaps(latestSaved, snapshot, dirtyChSnap, dirtyUSnap)
                ));
                if (merged && typeof merged === 'object') {
                    mergeGuildEntries(merged);
                }
            } catch {
                // Restore dirty state so transient IDB write failures retry on next flush
                linkStore.dirty = true;
                if (linkStore.dirtyChannelKeys) {
                    for (const k of dirtyChSnap) linkStore.dirtyChannelKeys.add(k);
                }
                if (linkStore.dirtyUserKeys) {
                    for (const k of dirtyUSnap) linkStore.dirtyUserKeys.add(k);
                }
            }
            if (linkStore.dirty) {
                scheduleLinkCacheFlush();
            }
        }, LINK_SAVE_DEBOUNCE_MS);
    }

    function putCachedChannel(cache, rawName, url) {
        const k = normalizeChannelKey(rawName);
        const safe = safeHttpUrl(url);
        if (!k || !safe) {
            return false;
        }
        let gid = linkStore.cacheToGuildId.get(cache) || '';
        if (!gid) {
            for (const [candidateGid, gEntry] of Object.entries(linkStore.guilds)) {
                if (gEntry === cache) { gid = candidateGid; break; }
            }
            if (gid) linkStore.cacheToGuildId.set(cache, gid);
        }
        let changed = false;
        if (cache.channels[k] !== safe) {
            cache.channels[k] = safe;
            if (gid) linkStore.dirtyChannelKeys.add(gid + '\x1f' + k);
            changed = true;
        }
        // Also index emoji-stripped alias (e.g. "announcements" for "📢announcements")
        const ascii = k.replace(/^[^\w-]+/, '').trim();
        if (ascii && ascii !== k && !Object.prototype.hasOwnProperty.call(cache.channels, ascii)) {
            cache.channels[ascii] = safe;
            if (gid) linkStore.dirtyChannelKeys.add(gid + '\x1f' + ascii);
            changed = true;
        }
        if (changed) {
            cache.updatedAt = Date.now();
            linkStore.dirty = true;
        }
        return changed;
    }

    function putCachedUser(cache, rawName, userId) {
        const k = String(rawName || '').replace(/^@/, '').trim().toLowerCase();
        if (!k || !userId || !/^\d{15,22}$/.test(userId)) {
            return false;
        }
        let gid = linkStore.cacheToGuildId.get(cache) || '';
        if (!gid) {
            for (const [candidateGid, gEntry] of Object.entries(linkStore.guilds)) {
                if (gEntry === cache) { gid = candidateGid; break; }
            }
            if (gid) linkStore.cacheToGuildId.set(cache, gid);
        }
        const url = getDiscordOrigin() + '/users/' + userId;
        if (cache.users[k] !== url) {
            cache.users[k] = url;
            if (gid) linkStore.dirtyUserKeys.add(gid + '\x1f' + k);
            cache.updatedAt = Date.now();
            linkStore.dirty = true;
            return true;
        }
        return false;
    }

    function indexUserFromRecord(rec, guildId) {
        if (!rec || !rec.author || !rec.avatarUrl) {
            return;
        }
        const uid = extractUserIdFromAvatarUrl(rec.avatarUrl);
        if (!uid) {
            return;
        }
        const cache = getOrCreateGuildCache(guildId);
        if (putCachedUser(cache, rec.author, uid)) {
            scheduleLinkCacheFlush();
        }
    }

    function harvestDomLinks(force) {
        const guildId = getCurrentGuildId();
        const cache = getOrCreateGuildCache(guildId);
        const now = Date.now();
        if (!force && (now - state.lastLinkHarvestAt) < LINK_HARVEST_INTERVAL_MS) {
            return cache;
        }
        state.lastLinkHarvestAt = now;
        let changed = false;

        // 1. Always map the currently open channel
        const baseUrl = getChannelBaseUrl();
        if (baseUrl && state.channelTitle) {
            const chPart = String(state.channelTitle).split('|')[0].replace(/^#\s*/, '').trim();
            if (putCachedChannel(cache, chPart, baseUrl)) {
                changed = true;
            }
        }

        // 2. Scan left channel sidebar + thread cards + in-message channel links
        try {
            const dndItems = document.querySelectorAll('[data-dnd-name]');
            for (const item of dndItems) {
                const a = item.tagName === 'A' ? item : item.querySelector('a[href^="/channels/"]');
                const url = a ? resolveDiscordUrl(a.getAttribute('href') || '') : '';
                if (url && putCachedChannel(cache, item.getAttribute('data-dnd-name') || '', url)) {
                    changed = true;
                }
            }
            const chanLinks = document.querySelectorAll('a[data-list-item-id^="channels___"], nav a[href^="/channels/"], main a[href^="/channels/"]');
            for (const a of chanLinks) {
                const url = resolveDiscordUrl(a.getAttribute('href') || '');
                if (!url) {
                    continue;
                }
                const dndParent = a.closest('[data-dnd-name]');
                if (dndParent && putCachedChannel(cache, dndParent.getAttribute('data-dnd-name') || '', url)) {
                    changed = true;
                }
                const nameNode = a.querySelector('[class*="name_"], [class*="channelName"]');
                if (nameNode && putCachedChannel(cache, nameNode.textContent || '', url)) {
                    changed = true;
                }
                const aria = (a.getAttribute('aria-label') || '')
                    .replace(/^(?:\d+\s+unread,\s*|unread,\s*)/i, '')
                    .replace(/\s*\((?:text|voice|forum|announcement|stage|rules)\s+channel\)\s*$/i, '')
                    .trim();
                if (aria && putCachedChannel(cache, aria, url)) {
                    changed = true;
                }
                // In-message channel/thread links (e.g., <a href="/channels/g/c">#channel-name</a>)
                const linkTxt = (a.textContent || '').replace(/\u2060/g, '').trim();
                if (linkTxt && /^https:\/\/(?:(?:ptb|canary)\.)?discord\.com\/channels\/\d+\/\d+$/.test(url) && linkTxt.length <= 64 && !/^https?:\/\//i.test(linkTxt)) {
                    if (putCachedChannel(cache, linkTxt, url)) {
                        changed = true;
                    }
                }
            }
        } catch {
            // Ignore channel sidebar scan errors
        }

        // 3. Scan right-hand member list avatars for user IDs (captured messages are indexed O(1) incrementally)
        try {
            const memberRows = document.querySelectorAll('aside [role="listitem"], [class*="members_"] [class*="member_"]');
            for (const row of memberRows) {
                const img = row.querySelector('img[src*="/avatars/"], img[src*="/users/"]');
                const uid = img ? extractUserIdFromAvatarUrl(img.getAttribute('src') || '') : '';
                if (!uid) {
                    continue;
                }
                const nameEl = row.querySelector('[class*="username"], [class*="name_"] span, [class*="name_"]');
                const name = nameEl ? stripServerTagNoise(nameEl.textContent || '') : '';
                if (name && putCachedUser(cache, name, uid)) {
                    changed = true;
                }
            }
        } catch {
            // Ignore member list scan errors
        }

        if (changed) {
            scheduleLinkCacheFlush();
        }
        return cache;
    }

    function linkifyEscapedText(escapedText) {
        return String(escapedText || '').replace(
            /(https?:\/\/[^\s<>"'&]+(?:&amp;[^\s<>"'&]+)*)/gi,
            (match) => {
                const cleanHref = safeHttpUrl(match.replace(/&amp;/g, '&').replace(/[.,);!?]+$/, ''));
                if (!cleanHref) {
                    return match;
                }
                const trailing = match.slice(cleanHref.replace(/&/g, '&amp;').length);
                return '<a class="dc-link" href="' + escapeHtml(cleanHref) + '" target="_blank" rel="noopener noreferrer">' + escapeHtml(cleanHref) + '</a>' + trailing;
            }
        );
    }

    function formatLocal24h(isoString) {
        if (!isoString) {
            return '';
        }
        const dt = new Date(isoString);
        if (Number.isNaN(dt.getTime())) {
            return isoString;
        }
        const pad = (n) => String(n).padStart(2, '0');
        return (
            dt.getFullYear() + '-' +
            pad(dt.getMonth() + 1) + '-' +
            pad(dt.getDate()) + ' ' +
            pad(dt.getHours()) + ':' +
            pad(dt.getMinutes())
        );
    }

    const FMT_DISCORD_TIME = typeof Intl !== 'undefined'
        ? new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit' })
        : null;
    const FMT_DISCORD_DATE = typeof Intl !== 'undefined'
        ? new Intl.DateTimeFormat('en-US', { month: '2-digit', day: '2-digit', year: 'numeric' })
        : null;
    const FMT_DATE_DIVIDER = typeof Intl !== 'undefined'
        ? new Intl.DateTimeFormat('en-US', { month: 'long', day: 'numeric', year: 'numeric' })
        : null;

    function formatDiscordTime(isoString) {
        if (!isoString) {
            return '';
        }
        const dt = new Date(isoString);
        if (Number.isNaN(dt.getTime())) {
            return isoString;
        }
        return FMT_DISCORD_TIME ? FMT_DISCORD_TIME.format(dt) : dt.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
    }

    function formatDiscordDateTime(isoString) {
        if (!isoString) {
            return '';
        }
        const dt = new Date(isoString);
        if (Number.isNaN(dt.getTime())) {
            return isoString;
        }
        if (FMT_DISCORD_DATE && FMT_DISCORD_TIME) {
            return FMT_DISCORD_DATE.format(dt) + ' ' + FMT_DISCORD_TIME.format(dt);
        }
        return dt.toLocaleDateString('en-US', { month: '2-digit', day: '2-digit', year: 'numeric' }) +
            ' ' + dt.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
    }

    function formatDateDivider(isoString) {
        if (!isoString) {
            return '';
        }
        const dt = new Date(isoString);
        if (Number.isNaN(dt.getTime())) {
            return '';
        }
        return FMT_DATE_DIVIDER ? FMT_DATE_DIVIDER.format(dt) : dt.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });
    }

    function ensureAnimatedEmojiUrl(url) {
        const clean = safeHttpUrl(url);
        if (!clean) {
            return '';
        }
        if (/^https:\/\/cdn\.discordapp\.com\/emojis\/\d+\.webp\b/i.test(clean) && !/[?&]animated=true\b/i.test(clean)) {
            return clean + (clean.includes('?') ? '&animated=true' : '?animated=true');
        }
        return clean;
    }

    function isNeutralDefaultColor(colorStr) {
        if (!colorStr) {
            return true;
        }
        const c = colorStr.trim().toLowerCase();
        if (c === 'rgba(0, 0, 0, 0)' || c === 'transparent') {
            return true;
        }
        // Filter neutral grays/blacks/whites across both Discord Dark (Onyx/Ash) and Light themes
        const rgb = c.match(/^rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)/);
        if (rgb) {
            const r = parseFloat(rgb[1]);
            const g = parseFloat(rgb[2]);
            const b = parseFloat(rgb[3]);
            if ((Math.max(r, g, b) - Math.min(r, g, b)) < 12) {
                return true;
            }
        }
        // Discord's modern Onyx/Ash/Light themes use oklab() for neutral defaults (very low chroma)
        const ok = c.match(/^oklab\(\s*([\d.]+)\s+([-\d.]+)\s+([-\d.]+)/);
        if (ok) {
            const a = Math.abs(parseFloat(ok[2]));
            const b = Math.abs(parseFloat(ok[3]));
            if (a < 0.015 && b < 0.015) {
                return true;
            }
        }
        const okc = c.match(/^oklch\(\s*([\d.%]+)\s+([\d.]+)/);
        if (okc && parseFloat(okc[2]) < 0.018) {
            return true;
        }
        return false;
    }

    function extractAuthorVisualStyle(containerEl) {
        const result = { color: '', gradient: '' };
        if (!containerEl) {
            return result;
        }
        const candidates = [containerEl];
        const inner = containerEl.querySelectorAll('span, a');
        for (const el of inner) {
            if (!isHiddenAssistiveNode(el)) {
                candidates.push(el);
            }
        }
        // Prefer deepest / most specific element with an explicit role color or gradient
        for (let i = candidates.length - 1; i >= 0; i--) {
            const el = candidates[i];
            if (el.style && el.style.color && !isNeutralDefaultColor(el.style.color)) {
                const safeCol = sanitizeCssColor(el.style.color);
                if (safeCol) {
                    result.color = safeCol;
                }
            }
            try {
                const cs = window.getComputedStyle(el);
                if (!result.gradient && cs.backgroundImage && cs.backgroundImage.includes('gradient')) {
                    const clip = cs.webkitBackgroundClip || cs.backgroundClip || '';
                    if (clip === 'text') {
                        const safeGrad = sanitizeCssGradient(cs.backgroundImage);
                        if (safeGrad) {
                            result.gradient = safeGrad;
                        }
                    }
                }
                if (!result.color && cs.color && !isNeutralDefaultColor(cs.color)) {
                    const safeCol = sanitizeCssColor(cs.color);
                    if (safeCol) {
                        result.color = safeCol;
                    }
                }
            } catch {
                // Ignore style lookup failure
            }
            if (result.gradient || result.color) {
                break;
            }
        }
        return result;
    }

    function cleanSystemNoticeText(text) {
        if (!text) {
            return '';
        }
        let out = text.replace(/\u2060/g, '').replace(/\s*(Edit Group|See all pinned messages\.?|See all threads\.?)\s*$/i, '').trim();
        // Fix Discord's doubled username in system notices (e.g. "UserUser started a thread:", "UserUser has added ...")
        const m = out.match(/^(.{2,64})\1(\s+(?:has\s+)?(?:started a thread|pinned a message|added|removed|changed|joined))/i);
        if (m) {
            out = m[1] + out.slice(m[1].length * 2);
        }
        return out.trim();
    }

    function getLocalDateKey(isoString) {
        if (!isoString) {
            return '';
        }
        const dt = new Date(isoString);
        if (Number.isNaN(dt.getTime())) {
            return '';
        }
        return dt.getFullYear() + '-' + (dt.getMonth() + 1) + '-' + dt.getDate();
    }

    function formatFileStamp(dateObj) {
        const pad = (n) => String(n).padStart(2, '0');
        return (
            dateObj.getFullYear() +
            pad(dateObj.getMonth() + 1) +
            pad(dateObj.getDate()) + '_' +
            pad(dateObj.getHours()) +
            pad(dateObj.getMinutes()) +
            pad(dateObj.getSeconds())
        );
    }

    const NON_SECRET_LITERALS_RX = /^(?:true|false|null|none|nil|undefined|nan|string|number|boolean|bool|int|integer|str|object|any|void|unknown|empty|redacted|example|changeme|placeholder|your[_-].+|some[a-z]+|0x[0-9a-f]{8}|\d{1,5})$/i;
    const CODE_REF_VALUE_RX = /^(?:process\.env\.|import\.meta\.env\.|os\.environ|env\.|config\.|settings\.|this\.|self\.|\$[A-Za-z_{]|\{\{)/i;

    function redactSecrets(text) {
        let out = String(text || '');
        if (!out) {
            return out;
        }
        // 1. Multi-line PEM private key blocks
        out = out.replace(
            /-----BEGIN [A-Z0-9 ]{0,32}PRIVATE KEY-----[\s\S]{1,16384}?-----END [A-Z0-9 ]{0,32}PRIVATE KEY-----/g,
            '[REDACTED_PRIVATE_KEY]'
        );
        // 2. Discord webhook URLs (versioned /api/v10/webhooks/... and /slack, /github suffixes) & Slack incoming webhooks
        out = out.replace(
            /https?:\/\/(?:ptb\.|canary\.)?discord(?:app)?\.com\/api\/(?:v\d{1,2}\/)?webhooks\/\d{15,22}\/[A-Za-z0-9_-]{24,128}(?:\/(?:slack|github))?/gi,
            'https://discord.com/api/webhooks/[REDACTED]'
        );
        out = out.replace(
            /https?:\/\/hooks\.slack\.com\/services\/T[A-Z0-9]{8,12}\/B[A-Z0-9]{8,12}\/[A-Za-z0-9]{20,48}/g,
            'https://hooks.slack.com/services/[REDACTED]'
        );
        // 3. HTTP Basic-Auth credentials embedded in URLs
        out = out.replace(
            /(https?:\/\/[^:\s/@"'<>]{1,64}:)[^@\s/"'<>]{1,128}(@)/gi,
            '$1[REDACTED]$2'
        );
        // 4. High-confidence structured token formats (Discord M/N/O/mfa, JWT, AWS, GitHub, Google, OpenAI/Anthropic, Stripe, Slack)
        const tokenRules = [
            [/\b(?:mfa\.[\w-]{84}|[MNO][A-Za-z\d]{23,28}\.[\w-]{6}\.[\w-]{27,64})\b/g, '[REDACTED_DISCORD_TOKEN]'],
            [/\beyJ[A-Za-z0-9_-]{10,512}\.eyJ[A-Za-z0-9_-]{10,2048}\.[A-Za-z0-9_-]{10,512}\b/g, '[REDACTED_JWT]'],
            [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '[REDACTED_AWS_KEY]'],
            [/\b(gh[pousr]_)[A-Za-z0-9]{20,255}\b/g, '$1[REDACTED]'],
            [/\b(github_pat_)[A-Za-z0-9_]{20,255}\b/g, '$1[REDACTED]'],
            [/\b(AIza)[0-9A-Za-z\-_]{25,100}\b/g, '$1[REDACTED]'],
            [/\b(sk-(?:proj-|ant-)?)[A-Za-z0-9\-_]{20,255}\b/g, '$1[REDACTED]'],
            [/\b([rs]k_live_)[A-Za-z0-9]{20,255}\b/g, '$1[REDACTED]'],
            [/\b(xox[baprs]-)[A-Za-z0-9-]{10,255}\b/g, '$1[REDACTED]']
        ];
        for (const [rx, rep] of tokenRules) {
            out = out.replace(rx, rep);
        }
        // 5. Bearer authorization tokens (strict word boundary + length/entropy check to avoid false positives like "Shroudbearer")
        out = out.replace(
            /\b(Bearer\s+)([A-Za-z0-9\-._~+/]{16,512}={0,2})(?=$|[\s"';,<>)\]}])/gi,
            (match, prefix, val) => {
                if (/^[a-z]+$/i.test(val) && val.length < 24) {
                    return match;
                }
                return prefix + '[REDACTED]';
            }
        );
        // 6a. URL query-string and fragment credentials (stop at & or # so adjacent query params like &state=1 stay intact)
        out = out.replace(
            /([?&#](?:[A-Za-z0-9_]{0,32}_)?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key|secret[_-]?key|token|secret|password|passwd|pwd|pw)=)([^\s"';,<>`{}()&#]{4,256})/gi,
            (match, prefix, val) => {
                if (/^\[REDACTED(?:_[A-Z_]+)?\]$/i.test(val) || NON_SECRET_LITERALS_RX.test(val) || CODE_REF_VALUE_RX.test(val)) {
                    return match;
                }
                return prefix + '[REDACTED]';
            }
        );
        // 6b. General key-value & JSON credentials (allows # and & inside plain-text passwords; skips <Tag=Val>, 32-bit hex FormIDs, and short counts)
        out = out.replace(
            /(^|[^<\w?&#])((?:[A-Za-z0-9_]{0,32}_)?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key|secret[_-]?key|token|secret|password|passwd|pwd|pw)["']?\s*[:=]\s*["']?)([^\s"';,<>`{}()]{4,256})/gi,
            (match, lead, prefix, val) => {
                if (lead === '<' || /^\[REDACTED(?:_[A-Z_]+)?\]$/i.test(val) || NON_SECRET_LITERALS_RX.test(val) || CODE_REF_VALUE_RX.test(val)) {
                    return match;
                }
                return lead + prefix + '[REDACTED]';
            }
        );
        return out;
    }

    function maybeRedact(text) {
        return state.redactSecrets ? redactSecrets(text) : String(text || '');
    }

    function redactUrlPreservingDiscordSignedParams(rawUrl) {
        const s = String(rawUrl || '').trim();
        if (!s) {
            return '';
        }
        if (!isDiscordAttachmentUrl(s)) {
            return redactSecrets(s);
        }
        const hashIdx = s.indexOf('#');
        const hashPart = hashIdx >= 0 ? redactSecrets(s.slice(hashIdx)) : '';
        const noHash = hashIdx >= 0 ? s.slice(0, hashIdx) : s;
        const qIdx = noHash.indexOf('?');
        if (qIdx < 0) {
            return redactSecrets(noHash) + hashPart;
        }
        const basePart = redactSecrets(noHash.slice(0, qIdx));
        const queryPart = noHash.slice(qIdx + 1);
        const keptParams = [];
        for (const seg of queryPart.split('&')) {
            if (!seg) {
                continue;
            }
            const eqIdx = seg.indexOf('=');
            if (eqIdx < 0) {
                keptParams.push(redactSecrets(seg));
                continue;
            }
            const k = seg.slice(0, eqIdx);
            const v = seg.slice(eqIdx + 1);
            const lk = k.toLowerCase();
            if ((lk === 'ex' || lk === 'is' || lk === 'hm') && /^[A-Za-z0-9_-]{1,128}$/.test(v)) {
                keptParams.push(k + '=' + v);
            } else {
                keptParams.push(redactSecrets('?' + seg).slice(1));
            }
        }
        return basePart + (keptParams.length ? ('?' + keptParams.join('&')) : '') + hashPart;
    }

    function maybeRedactUrl(url) {
        const s = String(url || '').trim();
        if (!s) {
            return '';
        }
        return state.redactSecrets ? redactUrlPreservingDiscordSignedParams(s) : s;
    }

    function redactMarkdownPreservingAttachments(mdText) {
        const placeholders = [];
        const masked = String(mdText || '').replace(
            /(^|[\s(<\[])(https?:\/\/(?:cdn\.discordapp\.com|media\.discordapp\.net)\/(?:ephemeral-)?attachments\/[^\s)"'<>]+)/gi,
            (full, lead, url) => {
                const token = '__DC_ATT_URL_' + placeholders.length + '__';
                placeholders.push(redactUrlPreservingDiscordSignedParams(url));
                return lead + token;
            }
        );
        const redacted = redactSecrets(masked);
        return redacted.replace(/__DC_ATT_URL_(\d+)__/g, (_, idx) => placeholders[Number(idx)] || '');
    }

    // Safely redacts serialized HTML by unescaping -> redacting -> re-escaping text segments, href, src (preserving only Discord signed params), and metadata attributes
    function redactSerializedHtml(htmlStr) {
        if (!htmlStr) {
            return '';
        }
        return String(htmlStr).replace(/(<[^>]+>)|([^<]+)/g, (match, tag, textPart) => {
            if (textPart) {
                return escapeHtml(redactSecrets(unescapeHtml(textPart)));
            }
            if (!tag) {
                return match;
            }
            let updatedTag = tag;
            if (/\bhref="[^"]*"/i.test(updatedTag)) {
                updatedTag = updatedTag.replace(/\bhref="([^"]*)"/i, (attr, encHref) => {
                    const rawHref = unescapeHtml(encHref);
                    const redHref = redactUrlPreservingDiscordSignedParams(rawHref);
                    if (redHref === rawHref) {
                        return attr;
                    }
                    const safe = safeHttpUrl(redHref);
                    return 'href="' + escapeHtml(safe || '#') + '"';
                });
            }
            if (/\bsrc="[^"]*"/i.test(updatedTag)) {
                updatedTag = updatedTag.replace(/\bsrc="([^"]*)"/i, (attr, encSrc) => {
                    const rawSrc = unescapeHtml(encSrc);
                    const redSrc = redactUrlPreservingDiscordSignedParams(rawSrc);
                    if (redSrc === rawSrc) {
                        return attr;
                    }
                    const safe = safeHttpUrl(redSrc);
                    return 'src="' + escapeHtml(safe || '') + '"';
                });
            }
            for (const attrName of ['data-mention-name', 'data-filter-author', 'data-tip', 'alt']) {
                const attrRx = new RegExp('\\b' + attrName + '="([^"]*)"', 'i');
                if (attrRx.test(updatedTag)) {
                    updatedTag = updatedTag.replace(attrRx, (attr, encVal) => {
                        const rawVal = unescapeHtml(encVal);
                        const redVal = redactSecrets(rawVal);
                        if (redVal === rawVal) {
                            return attr;
                        }
                        return attrName + '="' + escapeHtml(redVal) + '"';
                    });
                }
            }
            return updatedTag;
        });
    }

    function extractCodeLanguage(codeEl) {
        if (!codeEl || !codeEl.className) {
            return '';
        }
        const cls = String(codeEl.className);
        const langMatch = cls.match(/(?:^|\s)language-([a-z0-9_+#.-]+)/i);
        if (langMatch && langMatch[1]) {
            const tok = langMatch[1].replace(/[.,;]+$/, '');
            if (tok && tok.toLowerCase() !== 'hljs') {
                return tok;
            }
        }
        const tokens = cls.split(/\s+/).filter(Boolean);
        const hljsIdx = tokens.findIndex((t) => t.toLowerCase() === 'hljs');
        if (hljsIdx >= 0) {
            for (let i = hljsIdx + 1; i < tokens.length; i++) {
                const tok = tokens[i];
                if (/^[a-z][a-z0-9_+#.-]*$/i.test(tok) && !/_[a-z0-9]{5,6}$/i.test(tok) && tok.toLowerCase() !== 'hljs') {
                    return tok;
                }
            }
        }
        return '';
    }

    function computeDynamicFence(rawCode) {
        let maxRun = 0;
        const matches = String(rawCode || '').match(/`+/g);
        if (matches) {
            for (const m of matches) {
                if (m.length > maxRun) {
                    maxRun = m.length;
                }
            }
        }
        return '`'.repeat(Math.max(3, maxRun + 1));
    }

    function collapseExcessBlankLinesOutsideFences(mdText) {
        const lines = String(mdText || '').split('\n');
        const out = [];
        let inFence = false;
        let fenceChar = '';
        let fenceLen = 0;
        let blankRun = 0;
        for (const line of lines) {
            if (!inFence) {
                const openMatch = line.match(/^\s*(`{3,}|~{3,})/);
                if (openMatch) {
                    inFence = true;
                    fenceChar = openMatch[1][0];
                    fenceLen = openMatch[1].length;
                    blankRun = 0;
                    out.push(line);
                    continue;
                }
                if (line.trim() === '') {
                    blankRun++;
                    if (blankRun <= 1) {
                        out.push('');
                    }
                } else {
                    blankRun = 0;
                    out.push(line);
                }
            } else {
                out.push(line);
                const trimmed = line.trim();
                if (trimmed.length >= fenceLen && new RegExp('^' + fenceChar + '{' + fenceLen + ',}$').test(trimmed)) {
                    inFence = false;
                    fenceChar = '';
                    fenceLen = 0;
                }
            }
        }
        return out.join('\n').trim();
    }

    function isHiddenAssistiveNode(el) {
        if (!el || el.nodeType !== Node.ELEMENT_NODE) {
            return false;
        }
        const cls = typeof el.className === 'string' ? el.className : '';
        if (/visuallyHidden|srOnly|hiddenVisually/i.test(cls)) {
            return true;
        }
        return false;
    }

    function serializeNodeToMarkdown(node, inMention, inSpoiler) {
        if (!node) {
            return '';
        }
        if (node.nodeType === Node.TEXT_NODE) {
            return (node.nodeValue || '').replace(/\u2060/g, '');
        }
        if (node.nodeType !== Node.ELEMENT_NODE) {
            return '';
        }
        if (isHiddenAssistiveNode(node)) {
            return '';
        }

        const tag = node.tagName.toUpperCase();
        const cls = typeof node.className === 'string' ? node.className : '';

        if (tag === 'TIME' || tag === 'BUTTON') {
            return '';
        }
        if (tag === 'SVG') {
            return inMention ? ' \u203A ' : '';
        }
        if (tag === 'SPAN' && /edited_/i.test(cls)) {
            return ' (edited)';
        }
        if (tag === 'BR') {
            return '\n';
        }
        if (tag === 'IMG') {
            const alt = node.getAttribute('alt') || node.getAttribute('aria-label') || '';
            return alt;
        }
        if (tag === 'PRE') {
            const codeEl = node.querySelector('code');
            const rawCode = ((codeEl ? codeEl.textContent : node.textContent) || '').replace(/\u2060/g, '').replace(/\n+$/, '');
            const lang = extractCodeLanguage(codeEl);
            const fence = computeDynamicFence(rawCode);
            return '\n' + fence + lang + '\n' + rawCode + '\n' + fence + '\n';
        }
        if (tag === 'CODE') {
            return '`' + (node.textContent || '').replace(/\u2060/g, '') + '`';
        }
        if (tag === 'A') {
            const safeHref = resolveDiscordUrl(node.getAttribute('href') || '');
            const label = (node.textContent || '').replace(/\u2060/g, '').trim();
            if (!safeHref) {
                return label;
            }
            if (!label || label === safeHref) {
                return safeHref;
            }
            return '[' + label + '](' + safeHref + ')';
        }

        const isSpoilerEl = (tag === 'SPAN' || tag === 'DIV') && (/spoiler/i.test(cls) || /spoiler/i.test(node.getAttribute('aria-label') || ''));
        const childInMention = Boolean(inMention || (/mention/i.test(cls) && tag === 'SPAN'));
        const childInSpoiler = Boolean(inSpoiler || isSpoilerEl);
        let inner = '';
        for (const child of node.childNodes) {
            const part = serializeNodeToMarkdown(child, childInMention, childInSpoiler);
            if (part === ' \u203A ' && (!inner.trim() || inner.endsWith(' \u203A '))) {
                continue;
            }
            inner += part;
        }
        if (childInMention && !inMention) {
            inner = inner.replace(/\s*\u203A\s*$/, '');
        }
        if (isSpoilerEl) {
            if (inSpoiler) {
                return inner;
            }
            const cleanSpoiler = inner.replace(/^\|\||\|\|$/g, '');
            return '||' + cleanSpoiler + '||';
        }

        if (tag === 'H1' || tag === 'H2' || tag === 'H3') {
            const headingText = inner.trim();
            if (!headingText) {
                return '';
            }
            const prefix = tag === 'H1' ? '#### ' : (tag === 'H2' ? '##### ' : '###### ');
            return '\n' + prefix + headingText + '\n';
        }
        if (tag === 'BLOCKQUOTE') {
            const lines = inner.trim().split('\n').map((l) => '> ' + l);
            return '\n' + lines.join('\n') + '\n';
        }
        if (tag === 'LI') {
            return '- ' + inner.trim() + '\n';
        }
        if (tag === 'P' || tag === 'DIV' || tag === 'UL' || tag === 'OL') {
            return inner + (inner.endsWith('\n') ? '' : '\n');
        }
        return inner;
    }

    function serializeNodeToRichHtml(node, ctx) {
        if (!node) {
            return '';
        }
        const stateCtx = ctx || { inMention: false, inSpoiler: false };
        if (node.nodeType === Node.TEXT_NODE) {
            return escapeHtml((node.nodeValue || '').replace(/\u2060/g, ''));
        }
        if (node.nodeType !== Node.ELEMENT_NODE) {
            return '';
        }
        if (isHiddenAssistiveNode(node)) {
            return '';
        }

        const tag = node.tagName.toUpperCase();
        const cls = typeof node.className === 'string' ? node.className : '';

        if (tag === 'TIME' || tag === 'BUTTON' || tag === 'SCRIPT' || tag === 'STYLE') {
            return '';
        }
        if (tag === 'SVG') {
            return stateCtx.inMention ? ' &#8250; ' : '';
        }
        if (tag === 'SPAN' && /edited_/i.test(cls)) {
            return ' <span class="edited-tag">(edited)</span>';
        }
        if (tag === 'BR') {
            return '<br>';
        }
        if (tag === 'IMG') {
            const rawSrc = node.getAttribute('src') || '';
            const src = ensureAnimatedEmojiUrl(rawSrc);
            const alt = (node.getAttribute('alt') || node.getAttribute('aria-label') || '').replace(/\u2060/g, '');
            const isJumbo = /jumboable/i.test(cls);
            if (src) {
                return '<img class="dc-emoji' + (isJumbo ? ' jumbo' : '') + '" src="' + escapeHtml(src) + '" alt="' + escapeHtml(alt) + '" loading="lazy">';
            }
            return escapeHtml(alt);
        }
        if (tag === 'PRE') {
            const codeEl = node.querySelector('code');
            const rawCode = ((codeEl ? codeEl.textContent : node.textContent) || '').replace(/\u2060/g, '');
            const lang = extractCodeLanguage(codeEl);
            const langBadge = lang ? '<div class="code-lang">' + escapeHtml(lang) + '</div>' : '';
            return '<div class="code-wrap">' + langBadge + '<pre data-fidelity-island="true"><code>' + escapeHtml(rawCode.replace(/\n+$/, '')) + '</code></pre></div>';
        }
        if (tag === 'CODE') {
            return '<code class="inline-code">' + escapeHtml((node.textContent || '').replace(/\u2060/g, '')) + '</code>';
        }
        if (tag === 'A') {
            const rawHref = node.getAttribute('href') || '';
            const resolvedHref = resolveDiscordUrl(rawHref);
            let inner = '';
            for (const child of node.childNodes) {
                inner += serializeNodeToRichHtml(child, stateCtx);
            }
            if (resolvedHref) {
                const isMentionAnchor = /mention/i.test(cls);
                const linkCls = isMentionAnchor ? 'dc-mention dc-mention-link' : 'dc-link';
                return '<a class="' + linkCls + '" href="' + escapeHtml(resolvedHref) + '" target="_blank" rel="noopener noreferrer">' + (inner || escapeHtml(resolvedHref)) + '</a>';
            }
            return inner;
        }

        const isMentionSpan = /mention/i.test(cls) && tag === 'SPAN';
        const isSpoilerEl = (tag === 'SPAN' || tag === 'DIV') && (/spoiler/i.test(cls) || /spoiler/i.test(node.getAttribute('aria-label') || ''));
        const nextCtx = {
            inMention: stateCtx.inMention || isMentionSpan,
            inSpoiler: stateCtx.inSpoiler || isSpoilerEl
        };

        let inner = '';
        for (const child of node.childNodes) {
            const part = serializeNodeToRichHtml(child, nextCtx);
            if (part === ' &#8250; ' && (!inner.replace(/<[^>]+>/g, '').trim() || inner.endsWith(' &#8250; '))) {
                continue;
            }
            inner += part;
        }
        if (isMentionSpan && !stateCtx.inMention) {
            inner = inner.replace(/(?:\s*&#8250;\s*)+$/, '');
        }

        if (isMentionSpan) {
            // Prevent nested <span class="dc-mention"> wrapping anywhere inside an outer mention
            if (stateCtx.inMention || /<(?:span|a)\s+class="dc-mention\b/.test(inner)) {
                return inner;
            }
            const directHref = resolveDiscordUrl(node.getAttribute('href') || '');
            const cleanMentionText = (node.textContent || '').replace(/\u2060/g, '').trim();
            if (directHref) {
                const visibleInner = inner.replace(/<[^>]+>/g, '').trim();
                const prefixHash = visibleInner && !visibleInner.startsWith('#') && !visibleInner.startsWith('@') && !/^Server Guide$/i.test(visibleInner) ? '#' : '';
                return '<a class="dc-mention dc-mention-link" href="' + escapeHtml(directHref) + '" target="_blank" rel="noopener noreferrer">' + prefixHash + inner + '</a>';
            }
            const isUserMention = cleanMentionText.startsWith('@');
            const mentionKind = isUserMention ? 'user' : 'channel';
            const mentionName = cleanMentionText.replace(/^[@#]/, '').trim();
            const isSpecial = isUserMention && /^(everyone|here)$/i.test(mentionName);
            if (!mentionName || isSpecial || /^unknown$/i.test(mentionName)) {
                return '<span class="dc-mention">' + inner + '</span>';
            }
            return '<span class="dc-mention" data-mention-kind="' + mentionKind + '" data-mention-name="' + escapeHtml(mentionName) + '">' + inner + '</span>';
        }
        if (isSpoilerEl) {
            if (stateCtx.inSpoiler) {
                return inner;
            }
            return '<span class="dc-spoiler" tabindex="0" role="button" aria-pressed="false" aria-label="Reveal spoiler">' + inner + '</span>';
        }
        if (tag === 'STRONG' || tag === 'B') {
            return '<strong>' + inner + '</strong>';
        }
        if (tag === 'EM' || tag === 'I') {
            return '<em>' + inner + '</em>';
        }
        if (tag === 'U') {
            return '<u>' + inner + '</u>';
        }
        if (tag === 'S' || tag === 'DEL') {
            return '<s>' + inner + '</s>';
        }
        if (tag === 'H1' || tag === 'H2' || tag === 'H3') {
            return '<div class="dc-' + tag.toLowerCase() + '">' + inner + '</div>';
        }
        if (tag === 'BLOCKQUOTE') {
            return '<blockquote class="dc-quote">' + inner + '</blockquote>';
        }
        if (tag === 'UL') {
            return '<ul class="dc-list">' + inner + '</ul>';
        }
        if (tag === 'OL') {
            return '<ol class="dc-list">' + inner + '</ol>';
        }
        if (tag === 'LI') {
            return '<li>' + inner + '</li>';
        }
        if (tag === 'P' || tag === 'DIV') {
            return inner ? '<div class="dc-block">' + inner + '</div>' : '';
        }
        return inner;
    }

    function extractAccessories(liEl, messageId, bodyText) {
        const acc =
            liEl.querySelector('#message-accessories-' + messageId) ||
            Array.from(liEl.querySelectorAll('[id^="message-accessories-"]')).find(
                (el) => !el.closest('[id^="message-reply-context-"]')
            );
        const notes = [];
        const attachments = [];
        const embeds = [];
        const invites = [];
        const reactions = [];
        const polls = [];
        const forwards = [];
        const stickers = [];
        const voiceMessages = [];
        const seenUrls = new Set();
        const seenEmbedKeys = new Set();
        const inviteContainers = new Set();
        const forwardContainers = new Set();
        const pollContainers = new Set();
        const stickerContainers = new Set();

        function isInsideSet(el, elSet) {
            for (const c of elSet) {
                if (c === el || c.contains(el)) {
                    return true;
                }
            }
            return false;
        }

        function decodeBasename(urlStr, fallback) {
            const cleanPath = String(urlStr || '').split('?')[0].split('#')[0];
            const rawBase = cleanPath.split('/').pop() || '';
            return tryDecodeUriComponent(rawBase) || fallback;
        }

        // Stickers may live inside #message-accessories-* or directly in liEl outside reply context (skip forwarded cards)
        const isInForwardedCard = (el) => Boolean(el.closest('[class*="messageSnapshot"], [class*="forwarded"]'));
        const stickerCandidates = Array.from(
            (acc || liEl).querySelectorAll('[data-type="sticker"], [class*="stickerAsset"], [class*="clickableSticker"]')
        ).filter((el) => !el.closest('[id^="message-reply-context-"]') && !isInForwardedCard(el));
        if (acc && acc !== liEl) {
            const outerStickers = Array.from(liEl.querySelectorAll('[data-type="sticker"], [class*="stickerAsset"], [class*="clickableSticker"]')).filter(
                (el) => !acc.contains(el) && !el.closest('[id^="message-reply-context-"]') && !isInForwardedCard(el)
            );
            stickerCandidates.push(...outerStickers);
        }
        const seenStickerNames = new Set();
        for (const stEl of stickerCandidates) {
            if (isInsideSet(stEl, stickerContainers)) {
                continue;
            }
            // If an inner stickerAsset/img exists inside a clickableSticker wrapper, still mark the outer wrapper once
            const img = stEl.tagName === 'IMG' ? stEl : stEl.querySelector('img[src], picture img[src]');
            const sourceEl = stEl.querySelector('source[srcset]');
            const srcsetUrl = sourceEl ? String(sourceEl.getAttribute('srcset') || '').trim().split(/\s+/)[0] : '';
            const rawLabel = (
                stEl.getAttribute('aria-label') ||
                (img ? (img.getAttribute('alt') || img.getAttribute('aria-label') || '') : '') ||
                stEl.getAttribute('data-name') ||
                stEl.getAttribute('alt') ||
                ''
            ).replace(/\u2060/g, '').trim();
            const cleanName = rawLabel.replace(/^Sticker,\s*/i, '').replace(/,\s*sticker$/i, '').trim() || 'Sticker';
            const rawSrc = safeHttpUrl((img ? (img.getAttribute('src') || '') : '') || srcsetUrl);
            const normalizedUrl = rawSrc ? (normalizeDiscordAttachmentUrl(rawSrc) || rawSrc) : '';
            const srcKey = normalizedUrl ? canonicalMediaKey(normalizedUrl) : ('sticker:' + cleanName.toLowerCase());
            if (seenStickerNames.has(srcKey)) {
                stickerContainers.add(stEl);
                continue;
            }
            seenStickerNames.add(srcKey);
            stickerContainers.add(stEl);
            const isSpoiler = Boolean(stEl.closest('[class*="spoiler" i]'));
            const isAnimated = Boolean(
                stEl.querySelector('canvas') ||
                /\.(gif|apng|json)$/i.test(normalizedUrl.split('?')[0]) ||
                /[?&]animated=true(?:&|$)/i.test(rawSrc)
            );
            stickers.push({ name: cleanName, url: normalizedUrl, is_animated: isAnimated });
            notes.push(normalizedUrl ? ('[Sticker: ' + cleanName + '](' + normalizedUrl + ')') : ('[Sticker: ' + cleanName + ']'));
            if (normalizedUrl && !seenUrls.has(srcKey)) {
                seenUrls.add(srcKey);
                attachments.push({
                    type: 'sticker',
                    url: normalizedUrl,
                    raw_url: rawSrc,
                    canonical_key: srcKey,
                    name: cleanName,
                    alt: rawLabel || cleanName,
                    is_spoiler: isSpoiler,
                    is_animated: isAnimated
                });
            }
        }

        if (!acc) {
            return { notes, attachments, embeds, invites, reactions, polls, forwards, stickers, voiceMessages };
        }

        // 0a. Forwarded messageSnapshots cards inside accessories
        const fwdCandidates = Array.from(acc.querySelectorAll('[class*="messageSnapshot"], [class*="forwarded"], [id^="message-content-"]'));
        for (const el of fwdCandidates) {
            if (isInsideSet(el, forwardContainers)) {
                continue;
            }
            const card = el.closest('[class*="messageSnapshot"], [class*="forwarded"]') || el;
            if (isInsideSet(card, forwardContainers)) {
                continue;
            }
            if (el.id && el.id.startsWith('message-content-') && card === el) {
                // Only treat nested message-content as forwarded when it is actually inside accessories
                if (!acc.contains(el)) {
                    continue;
                }
            }
            forwardContainers.add(card);
            const innerContent = card.matches('[id^="message-content-"]')
                ? card
                : card.querySelector('[id^="message-content-"], [class*="markup"]');
            const fwdBody = innerContent
                ? collapseExcessBlankLinesOutsideFences(serializeNodeToMarkdown(innerContent, false, false))
                : stripServerTagNoise(card.innerText || '');
            const originEl = card.querySelector('[class*="origin"], [class*="footer"], [class*="header"], [class*="username"]');
            const originText = originEl ? stripServerTagNoise(originEl.textContent || '') : '';
            const fwdMediaUrls = [];
            for (const mNode of card.querySelectorAll('img[src], video[src], video[poster], audio[src], a[href]')) {
                const rawM = safeHttpUrl(mNode.getAttribute('src') || mNode.getAttribute('poster') || mNode.getAttribute('href') || '');
                if (rawM && !/\/(?:avatars|clan-badges|guild-tag-badges|badge-icons|icons)\//i.test(rawM)) {
                    const normM = normalizeDiscordAttachmentUrl(rawM) || rawM;
                    if (!fwdMediaUrls.includes(normM)) {
                        fwdMediaUrls.push(normM);
                    }
                }
            }
            if (fwdBody || fwdMediaUrls.length) {
                const header = originText ? ('> [Forwarded: ' + originText + ']') : '> [Forwarded]';
                const bodyLines = fwdBody ? fwdBody.split('\n').map((l) => '> ' + l) : [];
                const mediaLines = fwdMediaUrls.map((u) => '> [Media](' + u + ')');
                notes.push([header].concat(bodyLines, mediaLines).join('\n'));
                forwards.push({ origin: originText, body: fwdBody, mediaUrls: fwdMediaUrls });
            }
        }

        // 0b. Native Polls (validate aria-label matches whole word "poll" plus at least one option element)
        const pollCandidates = Array.from(acc.querySelectorAll('[class*="pollContainer"], [data-list-id^="poll-"], [aria-label*="poll" i]')).filter((pEl) => {
            const cls = typeof pEl.className === 'string' ? pEl.className : '';
            const listId = pEl.getAttribute('data-list-id') || '';
            if (/pollContainer/i.test(cls) || listId.startsWith('poll-')) {
                return true;
            }
            const aria = pEl.getAttribute('aria-label') || '';
            return /\bpoll\b/i.test(aria) && Boolean(pEl.querySelector('[class*="answer"], [role="listitem"], li, label'));
        });
        for (const pEl of pollCandidates) {
            if (isInsideSet(pEl, pollContainers)) {
                continue;
            }
            pollContainers.add(pEl);
            const qEl = pEl.querySelector('[class*="question"], [class*="pollQuestion"], h3, h4, [role="heading"]');
            let question = qEl ? stripServerTagNoise(qEl.textContent || '') : '';
            const optionEls = Array.from(pEl.querySelectorAll('[class*="answer"], [role="listitem"], li, label')).filter(
                (opt) => !opt.querySelector('[class*="answer"], [role="listitem"], li')
            );
            const options = [];
            const seenOpt = new Set();
            for (const opt of optionEls) {
                const optText = stripServerTagNoise((opt.innerText || opt.textContent || '').replace(/\s+/g, ' '));
                if (!optText || optText === question || seenOpt.has(optText.toLowerCase())) {
                    continue;
                }
                seenOpt.add(optText.toLowerCase());
                const voteEl = opt.querySelector('[class*="votes"], [class*="percentage"], [class*="voteCount"]');
                const votes = voteEl ? stripServerTagNoise(voteEl.textContent || '') : '';
                options.push({ label: optText, votes });
            }
            if (!question) {
                const rawLines = (pEl.innerText || '').split(/\r?\n/).map((l) => stripServerTagNoise(l)).filter(Boolean);
                question = rawLines[0] || (pEl.getAttribute('aria-label') || 'Poll');
            }
            if (question || options.length) {
                polls.push({ question, options });
                const pLines = ['> [Poll: ' + (question || 'Poll') + ']'];
                for (const opt of options) {
                    pLines.push('> - ' + opt.label + (opt.votes && !opt.label.includes(opt.votes) ? (' (' + opt.votes + ')') : ''));
                }
                notes.push(pLines.join('\n'));
            }
        }

        // 0c. Voice Messages (<audio> or unhydrated voiceMessage container; skip forwarded snapshots)
        const voiceContainers = new Set();
        const voiceCandidates = Array.from(acc.querySelectorAll('[class*="voiceMessage"], audio[src], audio source[src]')).filter(
            (vNode) => !isInsideSet(vNode, forwardContainers)
        );
        for (const vNode of voiceCandidates) {
            const vBox = vNode.closest('[class*="voiceMessage"]') || vNode.closest('audio') || vNode;
            if (isInsideSet(vBox, voiceContainers)) {
                continue;
            }
            voiceContainers.add(vBox);
            const audioEl = vBox.tagName === 'AUDIO' ? vBox : vBox.querySelector('audio');
            const srcNode = (audioEl && audioEl.getAttribute('src')) ? audioEl : vBox.querySelector('audio source[src], source[src]');
            const rawSrc = safeHttpUrl(srcNode ? (srcNode.getAttribute('src') || '') : '');
            const durationMatch = String(vBox.innerText || vBox.getAttribute('aria-label') || '').match(/\b(\d{1,2}:\d{2})\b/);
            const duration = durationMatch ? durationMatch[1] : '';
            const normSrc = rawSrc ? (normalizeDiscordAttachmentUrl(rawSrc) || rawSrc) : '';
            const fname = normSrc ? decodeBasename(normSrc, 'voice-message.ogg') : 'voice-message.ogg';
            voiceMessages.push({ url: normSrc, duration, name: fname });
            notes.push(
                '[Voice Message' + (duration ? (' ' + duration) : '') + ']' +
                (normSrc ? ('(' + normSrc + ')') : '')
            );
            if (normSrc) {
                const srcKey = canonicalMediaKey(normSrc);
                if (!seenUrls.has(srcKey)) {
                    seenUrls.add(srcKey);
                    attachments.push({
                        type: 'audio',
                        url: normSrc,
                        raw_url: rawSrc,
                        canonical_key: srcKey,
                        name: fname,
                        alt: duration ? ('Voice Message (' + duration + ')') : 'Voice Message',
                        is_spoiler: Boolean(vBox.closest('[class*="spoiler" i]')),
                        is_animated: false
                    });
                }
            }
        }

        // 0. Discord Server Invite Cards (discord.gg / discord.com/invite)
        const inviteUrlMatch = String(bodyText || '').match(/https?:\/\/(?:www\.)?(?:discord\.gg|discord\.com\/invite)\/[A-Za-z0-9-]+/i);
        const fallbackInviteUrl = inviteUrlMatch ? inviteUrlMatch[0] : '';
        const potentialInvites = Array.from(acc.children).filter((child) => {
            if (!child || child.nodeType !== Node.ELEMENT_NODE) {
                return false;
            }
            const cls = typeof child.className === 'string' ? child.className : '';
            const hasGuildIcon = Boolean(child.querySelector('img[src*="/icons/"], [style*="/icons/"]'));
            const hasJoinBtn = Array.from(child.querySelectorAll('button, a')).some((b) =>
                /^(join|joined|accept invite|view server)$/i.test((b.textContent || '').trim())
            );
            const hasInviteCls = /invite/i.test(cls) || Boolean(child.querySelector('[class*="invite"], [class*="guildName"], [class*="guildIcon"]'));
            return (hasGuildIcon && (hasJoinBtn || hasInviteCls)) || (hasInviteCls && hasJoinBtn);
        });

        for (const card of potentialInvites) {
            inviteContainers.add(card);
            const iconImg = card.querySelector('img[src*="/icons/"]');
            let iconUrl = safeHttpUrl(iconImg ? (iconImg.getAttribute('src') || '') : '');
            if (!iconUrl) {
                const bgIconEl = card.querySelector('[style*="/icons/"]');
                const m = bgIconEl ? String(bgIconEl.getAttribute('style') || '').match(/url\(["']?(https?:[^"')]+)["']?\)/i) : null;
                if (m) iconUrl = safeHttpUrl(m[1]);
            }

            const bannerImg = card.querySelector('img[src*="/splashes/"], img[src*="/discovery-splashes/"], img[src*="/banners/"]');
            let bannerUrl = safeHttpUrl(bannerImg ? (bannerImg.getAttribute('src') || '') : '');
            if (!bannerUrl) {
                const bgBannerEl = card.querySelector('[style*="/splashes/"], [style*="/discovery-splashes/"], [style*="/banners/"]');
                const m = bgBannerEl ? String(bgBannerEl.getAttribute('style') || '').match(/url\(["']?(https?:[^"')]+)["']?\)/i) : null;
                if (m) bannerUrl = safeHttpUrl(m[1]);
            }

            const rawLines = (card.innerText || '')
                .split(/\r?\n/)
                .map((l) => stripServerTagNoise(l))
                .filter((l) => l && !/^(?:join|joined|accept invite|view server|go to server|you've been invited to join a server|discoverable server|anyone can join this server\.?|level\s+\d+|\d+\s+boosts?)$/i.test(l));

            const nameEl = card.querySelector('[class*="guildName"], [class*="inviteDestination"], h3, h4, h5');
            let name = nameEl ? stripServerTagNoise(nameEl.textContent || '') : (rawLines[0] || 'Discord Server');
            let onlineText = '';
            let membersText = '';
            let estText = '';
            const descLines = [];
            const seenDesc = new Set();

            for (const line of rawLines) {
                if (line === name) {
                    continue;
                }
                if (/\bOnline\b/i.test(line) && !onlineText) {
                    onlineText = line;
                    continue;
                }
                if (/\bMembers?\b/i.test(line) && !membersText) {
                    membersText = line;
                    continue;
                }
                if (/^Est\./i.test(line) && !estText) {
                    estText = line;
                    continue;
                }
                if (line.length <= 8 && /^[A-Z0-9]+$/.test(line)) {
                    // Skip short guild tag badge text
                    continue;
                }
                const normLine = line.toLowerCase();
                if (seenDesc.has(normLine)) {
                    continue;
                }
                seenDesc.add(normLine);
                descLines.push(line);
            }

            const cardLinkEl = card.querySelector('a[href*="discord.gg/"], a[href*="discord.com/invite/"]');
            const inviteUrl = safeHttpUrl((cardLinkEl ? cardLinkEl.getAttribute('href') : '') || fallbackInviteUrl);
            const description = descLines.join(' ').trim();

            invites.push({
                name,
                iconUrl,
                bannerUrl,
                onlineText,
                membersText,
                estText,
                description,
                url: inviteUrl
            });

            const metaBits = [onlineText, membersText].filter(Boolean).join(', ');
            const label = '[Server Invite: ' + name + (metaBits ? ' — ' + metaBits : '') + ']';
            notes.push(inviteUrl ? (label + '(' + inviteUrl + ')') : label);
        }

        // 1. Direct media & file attachments
        const links = acc.querySelectorAll('a[href]');
        for (const a of links) {
            if (isInsideSet(a, forwardContainers)) {
                continue;
            }
            const rawHref = resolveDiscordUrl(a.getAttribute('href') || '');
            if (!rawHref) {
                continue;
            }
            const normalizedUrl = normalizeDiscordAttachmentUrl(rawHref);
            const targetUrl = normalizedUrl || rawHref;
            const hrefKey = canonicalMediaKey(targetUrl);
            if (seenUrls.has(hrefKey)) {
                continue;
            }
            const inEmbed = Boolean(a.closest('article, [class*="embedWrapper"], [class*="embedFull"]'));
            seenUrls.add(hrefKey);
            const label = (a.textContent || '').replace(/\u2060/g, '').trim();
            const isCdn = /cdn\.discordapp\.com|media\.discordapp\.net/i.test(targetUrl);
            const cleanPath = targetUrl.split('?')[0];
            const fname = label || decodeBasename(targetUrl, 'attachment');

            if (isCdn && !inEmbed) {
                const innerImg = a.querySelector('img');
                const alt = (
                    (innerImg ? (innerImg.getAttribute('alt') || innerImg.getAttribute('aria-label') || '') : '') ||
                    a.getAttribute('aria-label') ||
                    ''
                ).replace(/\u2060/g, '').trim();
                const isSpoiler = Boolean(a.closest('[class*="spoiler" i]'));
                const isAnimated =
                    /\.(gif|apng)$/i.test(cleanPath) ||
                    /[?&]animated=true(?:&|$)/i.test(rawHref) ||
                    Boolean(innerImg && /[?&]animated=true(?:&|$)/i.test(innerImg.getAttribute('src') || ''));
                notes.push('[Attachment: ' + fname + '](' + targetUrl + ')');
                let type = 'file';
                if (/\.(png|jpe?g|gif|webp|avif)$/i.test(cleanPath)) {
                    type = 'image';
                } else if (/\.(mp4|webm|mov)$/i.test(cleanPath)) {
                    type = 'video';
                } else if (/\.(mp3|wav|ogg|flac|m4a)$/i.test(cleanPath)) {
                    type = 'audio';
                }
                attachments.push({
                    type,
                    url: targetUrl,
                    raw_url: rawHref,
                    canonical_key: hrefKey,
                    name: fname,
                    alt,
                    is_spoiler: isSpoiler,
                    is_animated: isAnimated
                });
            } else if (!inEmbed && label) {
                notes.push('[Embed Link: ' + label + '](' + targetUrl + ')');
            }
        }

        // Catch standalone inline images/videos/stickers in accessories not wrapped in <a>
        const mediaImgs = acc.querySelectorAll('img[src]');
        for (const img of mediaImgs) {
            if (img.closest('article, [class*="embedWrapper"], [class*="embedFull"], [class*="reaction"]')) {
                continue;
            }
            if (isInsideSet(img, inviteContainers) || isInsideSet(img, stickerContainers) || isInsideSet(img, forwardContainers) || isInsideSet(img, pollContainers)) {
                continue;
            }
            const rawSrc = safeHttpUrl(img.getAttribute('src') || '');
            if (!rawSrc) {
                continue;
            }
            const normalizedUrl = normalizeDiscordAttachmentUrl(rawSrc);
            const targetUrl = normalizedUrl || rawSrc;
            const srcKey = canonicalMediaKey(targetUrl);
            if (seenUrls.has(srcKey)) {
                continue;
            }
            if (/\/(?:clan-badges|guild-tag-badges|badge-icons|icons)\//i.test(targetUrl)) {
                continue;
            }
            if (/cdn\.discordapp\.com|media\.discordapp\.net/i.test(targetUrl)) {
                seenUrls.add(srcKey);
                const cleanPath = targetUrl.split('?')[0];
                const alt = (img.getAttribute('alt') || img.getAttribute('aria-label') || '').replace(/\u2060/g, '').trim();
                const fname = (alt || decodeBasename(targetUrl, 'image')).replace(/\u2060/g, '');
                const isSpoiler = Boolean(img.closest('[class*="spoiler" i]'));
                const isAnimated = /\.(gif|apng)$/i.test(cleanPath) || /[?&]animated=true(?:&|$)/i.test(rawSrc);
                attachments.push({
                    type: 'image',
                    url: targetUrl,
                    raw_url: rawSrc,
                    canonical_key: srcKey,
                    name: fname,
                    alt,
                    is_spoiler: isSpoiler,
                    is_animated: isAnimated
                });
                notes.push('[Attachment: ' + fname + '](' + targetUrl + ')');
            }
        }

        const videos = acc.querySelectorAll('video[src], video source[src]');
        for (const v of videos) {
            if (isInsideSet(v, forwardContainers)) {
                continue;
            }
            const rawSrc = safeHttpUrl(v.getAttribute('src') || '');
            if (!rawSrc) {
                continue;
            }
            const normalizedUrl = normalizeDiscordAttachmentUrl(rawSrc);
            const targetUrl = normalizedUrl || rawSrc;
            const srcKey = canonicalMediaKey(targetUrl);
            if (seenUrls.has(srcKey)) {
                continue;
            }
            seenUrls.add(srcKey);
            const videoEl = v.tagName === 'VIDEO' ? v : v.closest('video');
            const isGifVideo = Boolean(
                (videoEl && (videoEl.loop || videoEl.autoplay || !videoEl.controls)) ||
                /tenor\.com|giphy\.com|klipy\.com|\/gif/i.test(targetUrl)
            );
            const alt = ((videoEl && (videoEl.getAttribute('aria-label') || videoEl.getAttribute('title'))) || '').replace(/\u2060/g, '').trim();
            const isSpoiler = Boolean(v.closest('[class*="spoiler" i]'));
            const fname = decodeBasename(targetUrl, isGifVideo ? 'animation.mp4' : 'video.mp4');
            attachments.push({
                type: isGifVideo ? 'gif' : 'video',
                url: targetUrl,
                raw_url: rawSrc,
                canonical_key: srcKey,
                name: fname,
                alt,
                is_spoiler: isSpoiler,
                is_animated: isGifVideo
            });
            notes.push((isGifVideo ? '[GIF: ' : '[Attachment: ') + fname + '](' + targetUrl + ')');
        }

        // 2. Rich Embeds (including paused/unfocused Tenor, Giphy & image-only embeds with empty innerText)
        const embedEls = acc.querySelectorAll('article, [class*="embedWrapper"], [class*="embedFull"]');
        for (const emb of embedEls) {
            if (isInsideSet(emb, forwardContainers)) {
                continue;
            }
            // Skip outer embedWrapper if it wraps an inner article/embedFull we will visit
            if (/embedWrapper/i.test(typeof emb.className === 'string' ? emb.className : '') && emb.querySelector('article, [class*="embedFull"]')) {
                continue;
            }
            const txt = (emb.innerText || '').replace(/\u2060/g, '').trim().replace(/\n{3,}/g, '\n\n');
            const mediaNodes = Array.from(emb.querySelectorAll('img[src], video[src], video source[src], video[poster], a[href]'));
            let primaryMediaUrl = '';
            let primaryMediaKind = '';
            let primaryMediaLabel = '';
            let isDirectMediaAsset = false;
            for (const mNode of mediaNodes) {
                const candidateRaw = mNode.getAttribute('src') || mNode.getAttribute('poster') || mNode.getAttribute('href') || '';
                const safeCand = safeHttpUrl(candidateRaw);
                if (!safeCand) {
                    continue;
                }
                const normCand = normalizeDiscordAttachmentUrl(safeCand) || safeCand;
                const candTag = mNode.tagName.toUpperCase();
                if (!primaryMediaUrl) {
                    primaryMediaUrl = normCand;
                    primaryMediaLabel = (
                        mNode.getAttribute('aria-label') ||
                        mNode.getAttribute('alt') ||
                        emb.getAttribute('aria-label') ||
                        decodeBasename(normCand, 'media')
                    ).replace(/\u2060/g, '').trim();
                    const hasMediaExt = /\.(?:mp4|webm|mov|gif|png|jpe?g|webp|avif)(?:$|\?)/i.test(normCand);
                    isDirectMediaAsset = candTag === 'VIDEO' || candTag === 'SOURCE' || candTag === 'IMG' || hasMediaExt;
                    if (candTag === 'VIDEO' || candTag === 'SOURCE' || /\.(mp4|webm|mov)(?:$|\?)/i.test(normCand)) {
                        primaryMediaKind = /tenor\.com|giphy\.com|klipy\.com|\/gif/i.test(normCand) ? 'gif' : 'video';
                    } else if (candTag === 'IMG' || /\.(png|jpe?g|gif|webp|avif)(?:$|\?)/i.test(normCand)) {
                        primaryMediaKind = /\.gif(?:$|\?)/i.test(normCand) ? 'gif' : 'image';
                    } else {
                        primaryMediaKind = /tenor\.com|giphy\.com|klipy\.com/i.test(normCand) ? 'gif' : 'image';
                    }
                }
            }
            const embAria = (emb.getAttribute('aria-label') || '').replace(/\u2060/g, '').trim();
            if (!txt && !primaryMediaUrl && !embAria) {
                continue;
            }
            const key = txt ? txt.slice(0, 90) : ('media:' + (canonicalMediaKey(primaryMediaUrl) || embAria.toLowerCase()));
            if (seenEmbedKeys.has(key)) {
                continue;
            }
            seenEmbedKeys.add(key);

            if (!txt) {
                const displayLabel = primaryMediaLabel || embAria || 'Media Embed';
                notes.push(
                    primaryMediaUrl
                        ? ('[Embed ' + (primaryMediaKind === 'gif' ? 'GIF' : 'Image') + ': ' + displayLabel + '](' + primaryMediaUrl + ')')
                        : ('[Embed ' + (primaryMediaKind === 'gif' ? 'GIF' : 'Image') + ': ' + displayLabel + ']')
                );
                // Only emit an <img/video> attachment for actual media nodes or direct media file URLs (never webpage <a> links)
                if (primaryMediaUrl && isDirectMediaAsset) {
                    const mKey = canonicalMediaKey(primaryMediaUrl);
                    if (!seenUrls.has(mKey)) {
                        seenUrls.add(mKey);
                        attachments.push({
                            type: primaryMediaKind || 'image',
                            url: primaryMediaUrl,
                            raw_url: primaryMediaUrl,
                            canonical_key: mKey,
                            name: decodeBasename(primaryMediaUrl, displayLabel),
                            alt: displayLabel,
                            is_spoiler: Boolean(emb.closest('[class*="spoiler" i]')),
                            is_animated: primaryMediaKind === 'gif'
                        });
                    }
                }
                embeds.push({
                    color: '#4e5058',
                    provider: /tenor\.com/i.test(primaryMediaUrl) ? 'Tenor' : (/giphy\.com/i.test(primaryMediaUrl) ? 'Giphy' : ''),
                    author: '',
                    title: displayLabel,
                    titleUrl: primaryMediaUrl,
                    description: '',
                    fields: [],
                    thumbnailUrl: '',
                    imageUrl: (isDirectMediaAsset && primaryMediaKind === 'image') ? primaryMediaUrl : '',
                    footer: ''
                });
                continue;
            }

            const clipped = txt.length > 600 ? txt.slice(0, 600) + '...' : txt;
            notes.push('> [Embed]\n> ' + clipped.split('\n').join('\n> '));

            // Capture structured embed fields for HTML export
            let borderColor = '#4e5058';
            try {
                const cs = window.getComputedStyle(emb);
                if (cs && cs.borderLeftColor && cs.borderLeftColor !== 'rgba(0, 0, 0, 0)') {
                    const safeBorder = sanitizeCssColor(cs.borderLeftColor);
                    if (safeBorder) {
                        borderColor = safeBorder;
                    }
                }
            } catch {
                // Keep default border color
            }
            const providerEl = emb.querySelector('[class*="embedProvider"]');
            const authorEl = emb.querySelector('[class*="embedAuthor"]');
            const titleEl = emb.querySelector('[class*="embedTitle"]');
            const titleLink = titleEl ? (titleEl.tagName === 'A' ? titleEl : titleEl.querySelector('a[href]')) : null;
            const descEl = emb.querySelector('[class*="embedDescription"]');
            const thumbEl = emb.querySelector('[class*="embedThumbnail"] img[src]');
            const mediaImgEl = emb.querySelector('[class*="embedImage"] img[src], [class*="embedMedia"] img[src]');
            const footerEl = emb.querySelector('[class*="embedFooter"]');

            // Extract structured Discord embed fields (embedFieldName / embedFieldValue)
            const fields = [];
            const fieldEls = emb.querySelectorAll('[class*="embedField_"], [class*="embedField "]');
            for (const fEl of fieldEls) {
                if (fEl.querySelector('[class*="embedField_"]')) {
                    continue; // Skip outer container if matched
                }
                const fNameEl = fEl.querySelector('[class*="embedFieldName"]');
                const fValEl = fEl.querySelector('[class*="embedFieldValue"]');
                const fName = fNameEl ? (fNameEl.textContent || '').replace(/\u2060/g, '').trim() : '';
                const fVal = fValEl ? (fValEl.innerText || fValEl.textContent || '').replace(/\u2060/g, '').trim() : '';
                if (fName || fVal) {
                    fields.push({ name: fName, value: fVal });
                }
            }

            embeds.push({
                color: borderColor,
                provider: providerEl ? (providerEl.textContent || '').replace(/\u2060/g, '').trim() : '',
                author: authorEl ? (authorEl.textContent || '').replace(/\u2060/g, '').trim() : '',
                title: titleEl ? (titleEl.textContent || '').replace(/\u2060/g, '').trim() : '',
                titleUrl: titleLink ? safeHttpUrl(titleLink.getAttribute('href') || '') : '',
                description: descEl ? (descEl.innerText || '').replace(/\u2060/g, '').trim() : (!titleEl && fields.length === 0 ? clipped : ''),
                fields,
                thumbnailUrl: thumbEl ? safeHttpUrl(thumbEl.getAttribute('src') || '') : '',
                imageUrl: mediaImgEl ? safeHttpUrl(mediaImgEl.getAttribute('src') || '') : '',
                footer: footerEl ? (footerEl.textContent || '').replace(/\u2060/g, '').trim() : ''
            });
        }

        // 3. Reactions
        const reactionEls = acc.querySelectorAll('[class*="reaction_"], [class*="reactionInner"]');
        const seenRx = new Set();
        for (const r of reactionEls) {
            const countEl = r.querySelector('[class*="reactionCount"]');
            const count = countEl ? (countEl.textContent || '').trim() : '';
            const img = r.querySelector('img[src]');
            const rawEmojiSrc = img ? (img.getAttribute('src') || '') : '';
            const emojiSrc = ensureAnimatedEmojiUrl(rawEmojiSrc);
            const emojiAlt = img ? (img.getAttribute('alt') || '') : '';
            if (!count || (!emojiSrc && !emojiAlt)) {
                continue;
            }
            const rxKey = (emojiAlt || emojiSrc) + ':' + count;
            if (seenRx.has(rxKey)) {
                continue;
            }
            seenRx.add(rxKey);
            reactions.push({ emojiAlt, emojiSrc, count });
        }

        return { notes, attachments, embeds, invites, reactions, polls, forwards, stickers, voiceMessages };
    }

    function harvestMessageLi(li, scanCtx) {
        if (!li || li.nodeType !== Node.ELEMENT_NODE || !li.id) {
            return { added: false, updated: false };
        }
        const idMatch = li.id.match(/^chat-messages-(\d+)-(\d+)$/);
        if (!idMatch) {
            return { added: false, updated: false };
        }
        const liChannelId = idMatch[1];
        const messageId = idMatch[2];
        if (scanCtx.expectedChannelId && liChannelId !== scanCtx.expectedChannelId) {
            return { added: false, updated: false };
        }
        const existing = state.messages.get(messageId);

        // Full FNV-1a fingerprint over author, full content HTML, full accessories HTML, reply text, and edited state
        const fastContentEl = Array.from(li.querySelectorAll('#message-content-' + messageId)).find(
            (el) => !el.closest('[id^="message-accessories-"]') && !el.closest('[id^="message-reply-context-"]')
        ) || null;
        const fastAccEl = li.querySelector('#message-accessories-' + messageId);
        const fastReplyEl = li.querySelector('[id^="message-reply-context-"]');
        const fastAuthorEl = li.querySelector('#message-username-' + messageId);
        const fastEdited = Boolean(li.querySelector('span[class*="edited_"]'));
        const fastAvatarEl = Array.from(li.querySelectorAll('img[class*="avatar"]')).find(
            (el) => !el.closest('[id^="message-reply-context-"]') && !el.closest('[id^="message-accessories-"]')
        );
        const fastOuterStickerEl = Array.from(li.querySelectorAll('[data-type="sticker"], [class*="stickerAsset"], [class*="clickableSticker"]')).find(
            (el) => !el.closest('[id^="message-reply-context-"]') && !el.closest('[id^="message-accessories-"]')
        );
        const fpInput =
            (fastAuthorEl ? (fastAuthorEl.textContent || '') : '') + '\x1f' +
            (fastAvatarEl ? (fastAvatarEl.getAttribute('src') || '') : '') + '\x1f' +
            (fastContentEl ? (fastContentEl.innerHTML || '') : '') + '\x1f' +
            (fastAccEl ? (fastAccEl.innerHTML || '') : '') + '\x1f' +
            (fastOuterStickerEl ? (fastOuterStickerEl.outerHTML || '') : '') + '\x1f' +
            (fastReplyEl ? ((fastReplyEl.id || '') + ':' + (fastReplyEl.textContent || '')) : '') + '\x1f' +
            (fastEdited ? '1' : '0');
        const fp = fnv1a32(fpInput) + ':' + fpInput.length;

        if (existing && existing.author !== 'Unknown' && state.scannedLiFingerprints.get(li) === fp) {
            if (existing.isSystem) {
                scanCtx.lastAuthor = '';
                scanCtx.lastAvatar = '';
                scanCtx.lastAuthorColor = '';
                scanCtx.lastAuthorGradient = '';
            } else {
                scanCtx.lastAuthor = existing.author;
                if (existing.avatarUrl) scanCtx.lastAvatar = existing.avatarUrl;
                if (existing.authorColor) scanCtx.lastAuthorColor = existing.authorColor;
                if (existing.authorGradient) scanCtx.lastAuthorGradient = existing.authorGradient;
            }
            return { added: false, updated: false };
        }

        // Detect Discord system notices (pins, group renames, member joins, threads)
        const isSystemMsg = Boolean(li.querySelector('[class*="systemMessage"]'));

        let author = '';
        let avatarUrl = '';
        let authorColor = '';
        let authorGradient = '';

        if (isSystemMsg) {
            author = 'System';
            scanCtx.lastAuthor = '';
            scanCtx.lastAvatar = '';
            scanCtx.lastAuthorColor = '';
            scanCtx.lastAuthorGradient = '';
        } else {
            const authorEl =
                li.querySelector('#message-username-' + messageId + ' [class*="username"]') ||
                fastAuthorEl ||
                Array.from(li.querySelectorAll('[id^="message-username-"] [class*="username"], [id^="message-username-"], h3 span[class*="username"]')).find(
                    (el) => !el.closest('[id^="message-reply-context-"]') && !el.closest('[id^="message-accessories-"]')
                );

            author = authorEl ? stripServerTagNoise(authorEl.textContent || '').replace(/:+$/, '').trim() : '';
            if (authorEl) {
                const styleInfo = extractAuthorVisualStyle(authorEl);
                authorColor = styleInfo.color;
                authorGradient = styleInfo.gradient;
            }

            const avatarImg = Array.from(li.querySelectorAll('img[class*="avatar"]')).find(
                (el) => !el.closest('[id^="message-reply-context-"]') && !el.closest('[id^="message-accessories-"]')
            );
            avatarUrl = safeHttpUrl(avatarImg ? (avatarImg.getAttribute('src') || '') : '');

            if (author) {
                scanCtx.lastAuthor = author;
                if (avatarUrl) scanCtx.lastAvatar = avatarUrl;
                if (authorColor) scanCtx.lastAuthorColor = authorColor;
                if (authorGradient) scanCtx.lastAuthorGradient = authorGradient;
            } else if (scanCtx.lastAuthor) {
                author = scanCtx.lastAuthor;
                avatarUrl = avatarUrl || scanCtx.lastAvatar;
                authorColor = authorColor || scanCtx.lastAuthorColor;
                authorGradient = authorGradient || scanCtx.lastAuthorGradient;
            } else {
                const fiberAuthor = extractAuthorFromReactFiber(li, messageId);
                if (fiberAuthor) {
                    author = fiberAuthor;
                    scanCtx.lastAuthor = fiberAuthor;
                } else if (existing) {
                    author = existing.author;
                    avatarUrl = avatarUrl || existing.avatarUrl || '';
                    authorColor = authorColor || existing.authorColor || '';
                    authorGradient = authorGradient || existing.authorGradient || '';
                } else {
                    author = 'Unknown';
                }
            }
        }

        // Optional BOT / APP badge
        const badgeEl = li.querySelector('h3 span[class*="botTag"]');
        const badge = badgeEl ? (badgeEl.textContent || '').trim() : '';

        // Timestamp (exclude any timestamp inside reply preview or forwarded accessories)
        const timeEl = Array.from(li.querySelectorAll('time[datetime]')).find(
            (el) => !el.closest('[id^="message-reply-context-"]') && !el.closest('[id^="message-accessories-"]')
        ) || li.querySelector('time[datetime]');
        const isoTs = timeEl ? (timeEl.getAttribute('datetime') || '') : '';
        const displayTs = isoTs ? formatLocal24h(isoTs) : (timeEl ? (timeEl.textContent || '').trim() : '');

        // Reply preview with causal parent snowflake resolution (never ownMessageId)
        let replyLine = '';
        let replyMeta = null;
        const replyEl = fastReplyEl;
        if (replyEl) {
            const parentTargetId = extractReplyTargetSnowflake(li, replyEl, messageId);
            const replyAuthorEl = replyEl.querySelector('[class*="username"]');
            const replyAvatarEl = replyEl.querySelector('img[class*="replyAvatar"], img[class*="avatar"]');
            const replyText = stripServerTagNoise((replyEl.innerText || '').replace(/\s+/g, ' '));
            if (replyText) {
                replyLine = '> Replying to: ' + replyText;
                replyMeta = {
                    targetId: isValidParentSnowflake(parentTargetId, messageId) ? parentTargetId : '',
                    author: replyAuthorEl ? stripServerTagNoise(replyAuthorEl.textContent || '').replace(/:+$/, '').trim() : '',
                    avatarUrl: safeHttpUrl(replyAvatarEl ? (replyAvatarEl.getAttribute('src') || '') : ''),
                    text: replyText
                };
            }
        }

        // Main message content (exclude forwarded content inside #message-accessories-* and reply previews)
        const contentEl =
            fastContentEl ||
            Array.from(li.querySelectorAll('[id^="message-content-"]')).find(
                (el) => !el.closest('[id^="message-reply-context-"]') && !el.closest('[id^="message-accessories-"]')
            );
        let body = contentEl ? serializeNodeToMarkdown(contentEl, false, false) : '';
        body = collapseExcessBlankLinesOutsideFences(body);
        let bodyHtml = contentEl ? serializeNodeToRichHtml(contentEl).trim() : '';
        if (isSystemMsg) {
            body = cleanSystemNoticeText(body);
            bodyHtml = escapeHtml(body);
        }

        // Attachments, embeds, stickers, polls, forwards, voice messages, and reactions
        const accData = extractAccessories(li, messageId, body);
        if (!body && accData.notes.length === 0 && !replyLine) {
            return { added: false, updated: false };
        }

        const record = {
            id: messageId,
            isSystem: isSystemMsg,
            author: author !== 'Unknown' ? author : (existing ? existing.author : 'Unknown'),
            avatarUrl: avatarUrl || (existing ? existing.avatarUrl : ''),
            authorColor: authorColor || (existing ? existing.authorColor : ''),
            authorGradient: authorGradient || (existing ? existing.authorGradient : ''),
            badge: badge || (existing ? existing.badge : ''),
            isoTs: isoTs || (existing ? existing.isoTs : ''),
            displayTs: displayTs || (existing ? existing.displayTs : ''),
            replyLine: replyLine || (existing ? existing.replyLine : ''),
            replyMeta: replyMeta || (existing ? existing.replyMeta : null),
            body: body || (existing ? existing.body : ''),
            bodyHtml: bodyHtml || (existing ? existing.bodyHtml : ''),
            accessories: accData.notes.length ? accData.notes : (existing ? existing.accessories : []),
            attachments: accData.attachments.length ? accData.attachments : (existing ? existing.attachments : []),
            embeds: accData.embeds.length ? accData.embeds : (existing ? existing.embeds : []),
            invites: accData.invites.length ? accData.invites : (existing ? (existing.invites || []) : []),
            reactions: accData.reactions.length ? accData.reactions : (existing ? existing.reactions : []),
            polls: accData.polls.length ? accData.polls : (existing ? (existing.polls || []) : []),
            forwards: accData.forwards.length ? accData.forwards : (existing ? (existing.forwards || []) : []),
            stickers: accData.stickers.length ? accData.stickers : (existing ? (existing.stickers || []) : []),
            voiceMessages: accData.voiceMessages.length ? accData.voiceMessages : (existing ? (existing.voiceMessages || []) : [])
        };

        if (!state.capturedChannelUrl || state.messages.size === 0) {
            state.capturedChannelUrl = location.href;
            state.channelBaseUrl = getChannelBaseUrl(location.href);
        }
        state.messages.set(messageId, record);
        if (record.author !== 'Unknown') {
            state.scannedLiFingerprints.set(li, fp);
        }
        if (!existing || existing.avatarUrl !== record.avatarUrl || existing.author !== record.author) {
            indexUserFromRecord(record, scanCtx.guildId);
        }
        return { added: !existing, updated: Boolean(existing) };
    }

    function scanVisibleMessages() {
        const items = document.querySelectorAll('li[id^="chat-messages-"]');
        if (!items.length) {
            return 0;
        }

        const currentBase = getChannelBaseUrl(location.href);
        if (state.messages.size > 0 && state.capturedChannelUrl && currentBase && currentBase !== getChannelBaseUrl(state.capturedChannelUrl)) {
            return 0;
        }

        const expectedRoute = parseDiscordChannelRoute(state.capturedChannelUrl || location.href);
        const scanCtx = {
            expectedChannelId: expectedRoute.channelId || '',
            guildId: getCurrentGuildId(state.capturedChannelUrl || location.href),
            lastAuthor: '',
            lastAvatar: '',
            lastAuthorColor: '',
            lastAuthorGradient: ''
        };

        let added = 0;
        state.channelTitle = getChannelLabel();
        harvestDomLinks(false);
        state.lastScanPerfMs = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();

        for (const li of items) {
            const res = harvestMessageLi(li, scanCtx);
            if (res.added) {
                added++;
            }
        }

        updateHud();
        return added;
    }

    function attachChatObserver() {
        if (state.observer) {
            state.observer.disconnect();
            state.observer = null;
            state.observedTarget = null;
        }
        const target = document.querySelector('main') || document.querySelector('ol[data-list-id="chat-messages"]') || document.body;
        state.observedTarget = target;
        state.observer = new MutationObserver((mutations) => {
            let needsScan = false;
            let preHarvestChanged = false;
            const currentBase = getChannelBaseUrl(location.href);
            const canHarvestRemoved = state.capturing && (
                state.messages.size === 0 ||
                !state.capturedChannelUrl ||
                !currentBase ||
                currentBase === getChannelBaseUrl(state.capturedChannelUrl)
            );
            const expectedRoute = canHarvestRemoved ? parseDiscordChannelRoute(state.capturedChannelUrl || location.href) : null;
            const removedCtx = canHarvestRemoved ? {
                expectedChannelId: expectedRoute.channelId || '',
                guildId: getCurrentGuildId(state.capturedChannelUrl || location.href),
                lastAuthor: '',
                lastAvatar: '',
                lastAuthorColor: '',
                lastAuthorGradient: ''
            } : null;

            for (const m of mutations) {
                if (canHarvestRemoved && m.removedNodes && m.removedNodes.length > 0) {
                    for (const node of m.removedNodes) {
                        if (!node || node.nodeType !== Node.ELEMENT_NODE) {
                            continue;
                        }
                        if (node.matches && node.matches('li[id^="chat-messages-"]')) {
                            const res = harvestMessageLi(node, removedCtx);
                            if (res.added || res.updated) preHarvestChanged = true;
                        } else if (node.querySelectorAll) {
                            const nested = node.querySelectorAll('li[id^="chat-messages-"]');
                            for (const li of nested) {
                                const res = harvestMessageLi(li, removedCtx);
                                if (res.added || res.updated) preHarvestChanged = true;
                            }
                        }
                    }
                }
                if ((m.addedNodes && m.addedNodes.length > 0) || m.type === 'characterData' || m.type === 'attributes') {
                    needsScan = true;
                }
            }
            if (preHarvestChanged) {
                updateHud();
            }
            if (needsScan) {
                scheduleScan();
            }
        });
        state.observer.observe(target, {
            childList: true,
            subtree: true,
            characterData: true,
            attributes: true,
            attributeFilter: ['src', 'href', 'poster', 'aria-label']
        });
    }

    function handleCaptureScroll(e) {
        if (!state.capturing) {
            return;
        }
        const tgt = e && e.target;
        if (tgt && tgt !== document && tgt !== window && typeof tgt.closest === 'function' && !tgt.closest('main')) {
            return;
        }
        if (state.observedTarget && !state.observedTarget.isConnected) {
            attachChatObserver();
        }
        scheduleScan();
    }

    function scheduleScan() {
        if (!state.capturing) {
            return;
        }
        const nowPerf = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
        const elapsed = nowPerf - state.lastScanPerfMs;
        if (elapsed >= SCAN_THROTTLE_MS) {
            if (state.scanTimer) {
                clearTimeout(state.scanTimer);
                state.scanTimer = null;
            }
            scanVisibleMessages();
            return;
        }
        if (state.scanTimer) {
            return;
        }
        const remaining = Math.max(10, Math.ceil(SCAN_THROTTLE_MS - elapsed));
        state.scanTimer = window.setTimeout(() => {
            state.scanTimer = null;
            if (state.capturing) {
                scanVisibleMessages();
            }
        }, remaining);
    }

    function startCapturing() {
        if (state.capturing) {
            return;
        }
        const currentBase = getChannelBaseUrl(location.href);
        if (state.messages.size > 0 && state.capturedChannelUrl && currentBase && currentBase !== getChannelBaseUrl(state.capturedChannelUrl)) {
            showToast('Buffer holds ' + state.messages.size + ' msgs from "' + state.channelTitle + '". Export or Clear Buffer before capturing a different channel.', true);
            return 0;
        }
        state.capturing = true;
        state.channelUrl = location.href;
        if (!state.capturedChannelUrl || state.messages.size === 0) {
            state.capturedChannelUrl = location.href;
        }
        state.channelTitle = getChannelLabel();
        harvestDomLinks(true);
        const initialAdded = scanVisibleMessages();

        attachChatObserver();
        window.addEventListener('scroll', handleCaptureScroll, true);

        updateHud();
        showToast('Capturing live (' + state.messages.size + ' msgs). Scroll or hold PgUp to capture history.');
        return initialAdded;
    }

    function stopCapturing(silent) {
        if (!state.capturing) {
            return;
        }
        state.capturing = false;
        if (state.observer) {
            state.observer.disconnect();
            state.observer = null;
            state.observedTarget = null;
        }
        if (state.scanTimer) {
            clearTimeout(state.scanTimer);
            state.scanTimer = null;
        }
        window.removeEventListener('scroll', handleCaptureScroll, true);
        updateHud();
        if (!silent) {
            showToast('Capture paused (' + state.messages.size + ' msgs buffered).');
        }
    }

    function toggleCapturing() {
        if (state.capturing) {
            stopCapturing(false);
        } else {
            startCapturing();
        }
    }

    function clearBuffer(silent) {
        const prev = state.messages.size;
        state.messages.clear();
        state.scannedLiFingerprints = new WeakMap();
        state.channelUrl = location.href;
        state.capturedChannelUrl = '';
        state.channelTitle = getChannelLabel();
        updateHud();
        if (!silent) {
            showToast(prev > 0 ? 'Cleared ' + prev + ' buffered messages.' : 'Buffer is already empty.');
        }
    }

    function restoreLastSnapshot() {
        if (!state.lastCompletedSnapshot || !state.lastCompletedSnapshot.messages.size) {
            showToast('No previous dropped capture to restore.', true);
            return;
        }
        state.messages = new Map(state.lastCompletedSnapshot.messages);
        state.scannedLiFingerprints = new WeakMap();
        state.channelTitle = state.lastCompletedSnapshot.channelTitle;
        state.channelUrl = state.lastCompletedSnapshot.channelUrl || state.channelUrl;
        state.capturedChannelUrl = state.lastCompletedSnapshot.channelUrl || '';
        updateHud();
        showToast('Restored ' + state.messages.size + ' msgs from "' + state.channelTitle + '".');
    }

    function getSortedMessages(msgMap) {
        return Array.from((msgMap || state.messages).values()).sort((a, b) => {
            try {
                const ba = BigInt(a.id);
                const bb = BigInt(b.id);
                return ba < bb ? -1 : (ba > bb ? 1 : 0);
            } catch {
                return a.id.localeCompare(b.id);
            }
        });
    }

    function formatSingleMessageMarkdown(msg) {
        const badgePart = msg.badge ? ' [' + msg.badge + ']' : '';
        const tsPart = msg.displayTs ? ' (' + msg.displayTs + ')' : '';
        const out = ['### ' + msg.author + badgePart + tsPart];
        if (msg.replyLine) {
            out.push(msg.replyLine);
        }
        if (msg.body) {
            out.push(msg.body);
        }
        if (msg.accessories && msg.accessories.length) {
            for (const acc of msg.accessories) {
                out.push(acc);
            }
        }
        if (msg.reactions && msg.reactions.length) {
            const rxLine = msg.reactions.map((rx) => (rx.emojiAlt || 'emoji') + ' ' + rx.count).join(' · ');
            out.push('[Reactions: ' + rxLine + ']');
        }
        return out.join('\n');
    }

    function buildMarkdownTranscript() {
        const sorted = getSortedMessages();
        const now = new Date();
        const title = state.channelTitle || getChannelLabel();
        const lines = [
            '# Discord DOM Capture: ' + title,
            '- Capturer: discord-dom-capture v' + SCRIPT_VERSION,
            '- Captured: ' + formatLocal24h(now.toISOString()),
            '- Source: Discord Web DOM (zero API calls)',
            '- Messages: ' + sorted.length,
            '- Secret Redaction: ' + (state.redactSecrets ? 'Enabled' : 'Disabled'),
            ''
        ];

        for (const msg of sorted) {
            lines.push(formatSingleMessageMarkdown(msg));
            lines.push('');
        }

        let md = lines.join('\n').replace(/\r?\n/g, '\r\n');
        if (state.redactSecrets) {
            md = redactMarkdownPreservingAttachments(md);
        }
        return md;
    }

    function buildJsonlTranscript() {
        const sorted = getSortedMessages();
        const now = new Date();
        const sourceUrl = getChannelBaseUrl() || safeHttpUrl(state.capturedChannelUrl || state.channelUrl || location.href) || '';
        let sourcePath = String(location.pathname || '');
        if (sourceUrl) {
            try {
                sourcePath = new URL(sourceUrl).pathname;
            } catch {
                // Keep location.pathname fallback
            }
        }
        const route = parseDiscordChannelRoute(sourceUrl);
        const rawChannelTitle = state.channelTitle || getChannelLabel();
        const channelTitle = maybeRedact(rawChannelTitle);
        const redactMd = (val) => (state.redactSecrets ? redactMarkdownPreservingAttachments(val) : String(val || ''));
        const lines = [
            JSON.stringify({
                type: 'capture_meta',
                schema_version: 1,
                capturer_version: SCRIPT_VERSION,
                captured_at: now.toISOString(),
                source_path: sourcePath,
                source_url: sourceUrl,
                guild_id: route.guildId,
                channel_id: route.channelId,
                channel_title: channelTitle,
                is_dm: route.isDm,
                is_group_dm: detectIsGroupDm(route, rawChannelTitle),
                message_count: sorted.length,
                secret_redaction: Boolean(state.redactSecrets)
            })
        ];

        for (const msg of sorted) {
            const attachments = (msg.attachments || []).map((att) => {
                const rawNormUrl = String(att.url || '');
                const rawOrigUrl = String(att.raw_url || rawNormUrl);
                const url = maybeRedactUrl(rawNormUrl);
                const rawUrl = maybeRedactUrl(rawOrigUrl);
                return {
                    type: String(att.type || 'file'),
                    url,
                    raw_url: rawUrl,
                    canonical_key: String(att.canonical_key || canonicalMediaKey(rawNormUrl)),
                    name: maybeRedact(att.name || ''),
                    alt: maybeRedact(att.alt || ''),
                    is_spoiler: Boolean(att.is_spoiler),
                    is_animated: Boolean(att.is_animated)
                };
            });

            const embeds = (msg.embeds || []).map((emb) => {
                const rawTitleUrl = String(emb.titleUrl || '');
                const rawThumbUrl = String(emb.thumbnailUrl || '');
                const rawImgUrl = String(emb.imageUrl || '');
                return {
                    color: String(emb.color || '#4e5058'),
                    provider: maybeRedact(emb.provider || ''),
                    author: maybeRedact(emb.author || ''),
                    title: maybeRedact(emb.title || ''),
                    titleUrl: maybeRedactUrl(rawTitleUrl),
                    description: maybeRedact(emb.description || ''),
                    fields: (emb.fields || []).map((f) => ({
                        name: maybeRedact(f.name || ''),
                        value: maybeRedact(f.value || '')
                    })),
                    thumbnailUrl: maybeRedactUrl(rawThumbUrl),
                    imageUrl: maybeRedactUrl(rawImgUrl),
                    footer: maybeRedact(emb.footer || '')
                };
            });

            const reactions = (msg.reactions || []).map((rx) => {
                const rawRxSrc = String(rx.emojiSrc || '');
                return {
                    emojiAlt: String(rx.emojiAlt || ''),
                    emojiSrc: maybeRedactUrl(rawRxSrc),
                    count: String(rx.count || '')
                };
            });

            const polls = (msg.polls || []).map((p) => ({
                question: maybeRedact(p.question || ''),
                options: (p.options || []).map((o) => ({
                    label: maybeRedact(o.label || ''),
                    votes: maybeRedact(o.votes || '')
                }))
            }));

            const forwards = (msg.forwards || []).map((f) => ({
                origin: maybeRedact(f.origin || ''),
                body: redactMd(f.body || ''),
                mediaUrls: (f.mediaUrls || []).map((u) => maybeRedactUrl(u))
            }));

            const rawReplyTarget = (msg.replyMeta && msg.replyMeta.targetId) ? String(msg.replyMeta.targetId) : '';
            const safeReplyToId = isValidParentSnowflake(rawReplyTarget, msg.id) ? rawReplyTarget : '';

            lines.push(JSON.stringify({
                type: 'message',
                message_id: String(msg.id || ''),
                guild_id: route.guildId,
                channel_id: route.channelId,
                channel_title: channelTitle,
                author: maybeRedact(msg.author || 'Unknown'),
                badge: maybeRedact(msg.badge || ''),
                is_system: Boolean(msg.isSystem),
                iso_ts: String(msg.isoTs || ''),
                display_ts: String(msg.displayTs || ''),
                reply_to_id: safeReplyToId,
                reply_line: maybeRedact(msg.replyLine || ''),
                body: redactMd(msg.body || ''),
                accessories: (msg.accessories || []).map((a) => redactMd(a)),
                attachments,
                embeds,
                polls,
                forwards,
                reactions,
                markdown_block: redactMd(formatSingleMessageMarkdown(msg))
            }));
        }

        return lines.join('\n') + '\n';
    }

    function avatarFallbackHue(name) {
        let hash = 0;
        const s = String(name || 'User');
        for (let i = 0; i < s.length; i++) {
            hash = ((hash << 5) - hash) + s.charCodeAt(i);
            hash |= 0;
        }
        return Math.abs(hash) % 360;
    }

    const HTML_VIEWER_SCRIPT = String.raw`
(() => {
    const metaEl = document.getElementById('dc-author-meta');
    let AUTHOR_META = {};
    try {
        AUTHOR_META = JSON.parse((metaEl && metaEl.textContent) || '{}') || {};
    } catch {
        AUTHOR_META = {};
    }
    const searchBox = document.getElementById('searchBox');
    const authorFilter = document.getElementById('authorFilter');
    const layoutBtn = document.getElementById('layoutBtn');
    const themeBtn = document.getElementById('themeBtn');
    const metaLine = document.getElementById('metaLine');
    const chatRoot = document.getElementById('chatRoot');
    const tooltipEl = document.getElementById('dcTooltip');
    const progressEl = document.getElementById('scrollProgress');
    const defaultMeta = metaLine ? metaLine.textContent : '';
    const channelBaseUrl = document.body.dataset.channelUrl || '';
    const msgs = Array.from(document.querySelectorAll('.msg'));
    const total = msgs.length;
    const themes = [
        { cls: '', label: 'Theme: Onyx' },
        { cls: 'theme-ash', label: 'Theme: Ash' },
        { cls: 'theme-light', label: 'Theme: Light' }
    ];
    let themeIdx = 0;
    let searchIndex = null;
    let filterTimer = null;
    let compactHydrated = document.body.classList.contains('layout-compact');
    let cozyHydrated = !compactHydrated;

    function buildSearchIndex() {
        if (searchIndex) return searchIndex;
        const sections = [];
        let curDivider = null;
        let curItems = [];
        for (const node of chatRoot.children) {
            if (node.classList.contains('date-divider')) {
                if (curDivider || curItems.length) {
                    sections.push({ divider: curDivider, items: curItems });
                }
                curDivider = node;
                curItems = [];
            } else if (node.classList.contains('msg')) {
                curItems.push({
                    el: node,
                    author: node.dataset.author || '',
                    text: (node.textContent || '').toLowerCase()
                });
            }
        }
        if (curDivider || curItems.length) {
            sections.push({ divider: curDivider, items: curItems });
        }
        searchIndex = sections;
        return searchIndex;
    }

    function applyFilter() {
        const q = (searchBox.value || '').trim().toLowerCase();
        const who = authorFilter.value;
        const sections = buildSearchIndex();
        let shown = 0;
        for (const sec of sections) {
            let secVisible = 0;
            for (const item of sec.items) {
                const okAuthor = !who || item.author === who;
                const okQuery = !q || item.text.includes(q);
                const vis = okAuthor && okQuery;
                item.el.classList.toggle('hidden', !vis);
                if (vis) {
                    shown++;
                    secVisible++;
                }
            }
            if (sec.divider) {
                sec.divider.classList.toggle('hidden', Boolean(q || who) && secVisible === 0);
            }
        }
        metaLine.textContent = (q || who)
            ? ('Showing ' + shown + ' of ' + total + ' messages')
            : defaultMeta;
    }

    function scheduleFilter() {
        if (filterTimer) clearTimeout(filterTimer);
        if (!searchBox.value.trim()) {
            applyFilter();
            return;
        }
        filterTimer = setTimeout(() => {
            filterTimer = null;
            applyFilter();
        }, 160);
    }

    searchBox.addEventListener('input', scheduleFilter);
    authorFilter.addEventListener('change', applyFilter);

    function createAuthorNode(name) {
        const meta = Object.prototype.hasOwnProperty.call(AUTHOR_META, name)
            ? AUTHOR_META[name]
            : { c: '', u: '', b: '', h: 210, i: (name || '?').slice(0, 1).toUpperCase() };
        const el = document.createElement(meta.u ? 'a' : 'span');
        el.className = 'author' + (meta.u ? ' author-link' : '') + (meta.c ? (' ' + meta.c) : '');
        el.textContent = name;
        if (meta.u) {
            el.href = meta.u;
            el.target = '_blank';
            el.rel = 'noopener noreferrer';
            el.setAttribute('data-tip', 'Open Discord profile');
        }
        return { el, meta };
    }

    function hydrateCompactNodes() {
        if (compactHydrated) return;
        compactHydrated = true;
        for (const msg of msgs) {
            if (msg.classList.contains('system-msg')) continue;
            const gutter = msg.querySelector('.gutter');
            const isGrouped = msg.classList.contains('grouped');
            if (!isGrouped && gutter && !gutter.querySelector('.compact-gutter-ts')) {
                const headTs = msg.querySelector('.msg-head .msg-ts');
                if (headTs) {
                    const cTs = document.createElement(headTs.tagName === 'A' ? 'a' : 'time');
                    cTs.className = 'compact-gutter-ts' + (headTs.tagName === 'A' ? ' msg-ts-link' : '');
                    cTs.textContent = headTs.dataset.short || headTs.textContent;
                    const tip = headTs.getAttribute('data-tip') || headTs.textContent;
                    if (tip) cTs.setAttribute('data-tip', tip);
                    if (headTs.tagName === 'A') {
                        cTs.href = headTs.href;
                        cTs.target = '_blank';
                        cTs.rel = 'noopener noreferrer';
                    } else {
                        cTs.tabIndex = 0;
                    }
                    gutter.appendChild(cTs);
                }
            } else if (isGrouped) {
                const body = msg.querySelector('.msg-body');
                if (body && !body.querySelector('.compact-prefix')) {
                    const who = msg.dataset.author || 'Unknown';
                    const { el, meta } = createAuthorNode(who);
                    const pref = document.createElement('span');
                    pref.className = 'compact-prefix';
                    pref.appendChild(el);
                    if (meta.b) {
                        const bd = document.createElement('span');
                        bd.className = 'bot-badge';
                        bd.textContent = meta.b;
                        pref.appendChild(bd);
                    }
                    body.insertBefore(pref, body.firstChild);
                }
            }
        }
    }

    function hydrateCozyNodes() {
        if (cozyHydrated) return;
        cozyHydrated = true;
        for (const msg of msgs) {
            if (msg.classList.contains('system-msg')) continue;
            const who = msg.dataset.author || 'Unknown';
            const { el, meta } = createAuthorNode(who);
            const gutter = msg.querySelector('.gutter');
            const cTs = gutter ? gutter.querySelector('.compact-gutter-ts') : null;
            const isGrouped = msg.classList.contains('grouped');
            if (gutter && !gutter.querySelector('.cozy-gutter')) {
                const cg = document.createElement('div');
                cg.className = 'cozy-gutter';
                if (isGrouped) {
                    const ht = document.createElement(cTs && cTs.tagName === 'A' ? 'a' : 'span');
                    ht.className = 'cozy-hover-ts' + (cTs && cTs.tagName === 'A' ? ' msg-ts-link' : '');
                    ht.textContent = cTs ? cTs.textContent : '';
                    const tip = cTs ? (cTs.getAttribute('data-tip') || '') : '';
                    if (tip) ht.setAttribute('data-tip', tip);
                    if (cTs && cTs.tagName === 'A') {
                        ht.href = cTs.href;
                        ht.target = '_blank';
                        ht.rel = 'noopener noreferrer';
                    } else {
                        ht.tabIndex = 0;
                    }
                    cg.appendChild(ht);
                } else {
                    const fb = document.createElement('div');
                    fb.className = 'avatar-fallback';
                    fb.style.background = 'hsl(' + meta.h + ',45%,42%)';
                    fb.textContent = meta.i;
                    cg.appendChild(fb);
                }
                gutter.insertBefore(cg, gutter.firstChild);
            }
            const main = msg.querySelector('.msg-main');
            if (!isGrouped && main && !main.querySelector('.msg-head')) {
                const head = document.createElement('div');
                head.className = 'msg-head';
                head.appendChild(el);
                if (meta.b) {
                    const bd = document.createElement('span');
                    bd.className = 'bot-badge';
                    bd.textContent = meta.b;
                    head.appendChild(bd);
                }
                if (cTs) {
                    const ft = document.createElement(cTs.tagName === 'A' ? 'a' : 'time');
                    ft.className = 'msg-ts' + (cTs.tagName === 'A' ? ' msg-ts-link' : '');
                    ft.textContent = cTs.dataset.full || cTs.textContent;
                    ft.dataset.short = cTs.textContent;
                    if (cTs.tagName === 'A') {
                        ft.href = cTs.href;
                        ft.target = '_blank';
                        ft.rel = 'noopener noreferrer';
                        ft.setAttribute('data-tip', 'Open message in Discord');
                    }
                    head.appendChild(ft);
                }
                main.insertBefore(head, main.firstChild);
            }
        }
    }

    layoutBtn.addEventListener('click', () => {
        const willBeCompact = !document.body.classList.contains('layout-compact');
        if (willBeCompact) {
            hydrateCompactNodes();
        } else {
            hydrateCozyNodes();
        }
        document.body.classList.toggle('layout-compact', willBeCompact);
        layoutBtn.textContent = willBeCompact ? 'Cozy' : 'Compact';
    });

    themeBtn.addEventListener('click', () => {
        if (themes[themeIdx].cls) {
            document.body.classList.remove(themes[themeIdx].cls);
        }
        themeIdx = (themeIdx + 1) % themes.length;
        if (themes[themeIdx].cls) {
            document.body.classList.add(themes[themeIdx].cls);
        }
        themeBtn.textContent = themes[themeIdx].label;
    });

    // Subtle scroll progress indicator
    function updateScrollProgress() {
        if (!progressEl) return;
        const doc = document.documentElement;
        const maxScroll = Math.max(0, doc.scrollHeight - window.innerHeight);
        const pct = maxScroll > 0 ? Math.min(1, Math.max(0, window.scrollY / maxScroll)) : 0;
        progressEl.style.transform = 'scaleX(' + pct.toFixed(4) + ')';
    }
    window.addEventListener('scroll', updateScrollProgress, { passive: true });
    window.addEventListener('resize', updateScrollProgress, { passive: true });
    updateScrollProgress();

    // Delegated capturing media error handler
    function handleMediaError(el) {
        if (!el || el.dataset.fbHandled) return;
        el.dataset.fbHandled = '1';
        if (el.classList.contains('avatar')) {
            const fb = document.createElement('div');
            fb.className = 'avatar-fallback';
            fb.style.background = 'hsl(' + (el.dataset.hue || '210') + ',45%,42%)';
            fb.textContent = el.dataset.init || '?';
            el.replaceWith(fb);
            return;
        }
        if (el.classList.contains('dc-emoji') || el.classList.contains('rx-emoji')) {
            const sp = document.createElement('span');
            sp.className = 'emoji-fb';
            sp.textContent = el.alt || ':emoji:';
            el.replaceWith(sp);
            return;
        }
        if (el.classList.contains('reply-avatar')) {
            el.style.display = 'none';
            return;
        }
        if (el.classList.contains('inv-icon')) {
            const fb = document.createElement('div');
            fb.className = 'inv-icon inv-icon-fb';
            fb.textContent = (el.alt || 'S').slice(0, 1).toUpperCase();
            el.replaceWith(fb);
            return;
        }
        if (el.classList.contains('att-img') || el.classList.contains('att-sticker') || el.classList.contains('emb-img') || el.classList.contains('emb-thumb') || el.classList.contains('att-gif') || el.classList.contains('att-video')) {
            const art = el.closest('article.msg');
            const msgId = art ? (art.id || '').replace(/^msg-/, '') : '';
            const permalink = (channelBaseUrl && msgId) ? (channelBaseUrl + '/' + msgId) : '';
            const box = document.createElement('div');
            box.className = 'media-expired';
            const label = document.createElement('span');
            label.textContent = 'Media link expired on Discord CDN';
            box.appendChild(label);
            if (permalink) {
                const a = document.createElement('a');
                a.className = 'dc-link';
                a.href = permalink;
                a.target = '_blank';
                a.rel = 'noopener noreferrer';
                a.textContent = 'Open original message';
                box.appendChild(a);
            }
            const wrap = el.closest('.att-img-link') || el;
            wrap.replaceWith(box);
        }
    }

    document.addEventListener('error', (e) => {
        const t = e.target;
        if (t && (t.tagName === 'IMG' || t.tagName === 'VIDEO')) {
            handleMediaError(t);
        }
    }, true);

    for (const img of document.querySelectorAll('img.avatar, img.att-img, img.att-sticker, img.emb-img, img.emb-thumb, img.dc-emoji, img.rx-emoji')) {
        if (img.complete && img.naturalWidth === 0) {
            handleMediaError(img);
        }
    }

    // Viewport-gated GIF playback via IntersectionObserver
    const gifVideos = document.querySelectorAll('video.att-gif');
    const reduceMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (gifVideos.length) {
        if ('IntersectionObserver' in window && !reduceMotion) {
            const gifObs = new IntersectionObserver((entries) => {
                for (const entry of entries) {
                    const v = entry.target;
                    if (entry.isIntersecting) {
                        if (v.preload === 'none') v.preload = 'metadata';
                        v.play().catch(() => {});
                    } else if (!v.paused) {
                        v.pause();
                    }
                }
            }, { rootMargin: '240px 0px' });
            for (const v of gifVideos) {
                gifObs.observe(v);
            }
        } else {
            for (const v of gifVideos) {
                v.controls = true;
            }
        }
    }

    // WCAG 2.2 SC 1.4.13 accessible delegated tooltip engine (zero native title=)
    let activeTipTarget = null;
    let tipShowTimer = null;
    let tipHideTimer = null;
    let tipOpenSince = 0;
    let hoverOverTip = false;

    function hideTip() {
        if (tipShowTimer) {
            clearTimeout(tipShowTimer);
            tipShowTimer = null;
        }
        if (tipHideTimer) {
            clearTimeout(tipHideTimer);
            tipHideTimer = null;
        }
        if (activeTipTarget) {
            activeTipTarget.removeAttribute('aria-describedby');
            activeTipTarget = null;
        }
        if (tooltipEl) {
            tooltipEl.classList.remove('open', 'instant');
        }
    }

    function openTip(target, instant) {
        if (!tooltipEl || !target) return;
        const text = target.getAttribute('data-tip');
        if (!text) return;
        if (tipHideTimer) {
            clearTimeout(tipHideTimer);
            tipHideTimer = null;
        }
        if (activeTipTarget && activeTipTarget !== target) {
            activeTipTarget.removeAttribute('aria-describedby');
        }
        tooltipEl.textContent = text;
        tooltipEl.classList.toggle('instant', Boolean(instant));
        tooltipEl.style.left = '0px';
        tooltipEl.style.top = '0px';
        const rect = target.getBoundingClientRect();
        const tipRect = tooltipEl.getBoundingClientRect();
        let left = rect.left + (rect.width - tipRect.width) / 2;
        let top = rect.top - tipRect.height - 8;
        if (top < 8) {
            top = rect.bottom + 8;
        }
        left = Math.max(8, Math.min(window.innerWidth - tipRect.width - 8, left));
        top = Math.max(8, Math.min(window.innerHeight - tipRect.height - 8, top));
        tooltipEl.style.left = Math.round(left) + 'px';
        tooltipEl.style.top = Math.round(top) + 'px';
        tooltipEl.classList.add('open');
        target.setAttribute('aria-describedby', 'dcTooltip');
        activeTipTarget = target;
        tipOpenSince = Date.now();
    }

    if (tooltipEl) {
        tooltipEl.addEventListener('pointerenter', () => {
            hoverOverTip = true;
            if (tipHideTimer) {
                clearTimeout(tipHideTimer);
                tipHideTimer = null;
            }
        });
        tooltipEl.addEventListener('pointerleave', () => {
            hoverOverTip = false;
            hideTip();
        });
    }

    document.addEventListener('pointerover', (e) => {
        const t = e.target && e.target.closest ? e.target.closest('[data-tip]') : null;
        if (!t) return;
        if (e.relatedTarget && t.contains(e.relatedTarget)) return;
        if (tipShowTimer) clearTimeout(tipShowTimer);
        if (tipHideTimer) {
            clearTimeout(tipHideTimer);
            tipHideTimer = null;
        }
        if (Date.now() - tipOpenSince < 300) {
            openTip(t, true);
        } else {
            tipShowTimer = setTimeout(() => {
                tipShowTimer = null;
                openTip(t, false);
            }, 260);
        }
    });

    document.addEventListener('pointerout', (e) => {
        const t = e.target && e.target.closest ? e.target.closest('[data-tip]') : null;
        if (!t) return;
        if (e.relatedTarget && t.contains(e.relatedTarget)) return;
        if (tipShowTimer) {
            clearTimeout(tipShowTimer);
            tipShowTimer = null;
        }
        if (tipHideTimer) clearTimeout(tipHideTimer);
        tipHideTimer = setTimeout(() => {
            tipHideTimer = null;
            if (!hoverOverTip) hideTip();
        }, 140);
    });

    document.addEventListener('focusin', (e) => {
        const t = e.target && e.target.closest ? e.target.closest('[data-tip]') : null;
        if (t) openTip(t, true);
    });

    document.addEventListener('focusout', (e) => {
        const t = e.target && e.target.closest ? e.target.closest('[data-tip]') : null;
        if (t && (!e.relatedTarget || !t.contains(e.relatedTarget))) {
            hideTip();
        }
    });

    function activateInteractiveTarget(target, fromKeyboard) {
        const attSpoiler = target.closest('.att-spoiler');
        if (attSpoiler) {
            if (!attSpoiler.classList.contains('revealed')) {
                attSpoiler.classList.add('revealed');
                attSpoiler.setAttribute('aria-expanded', 'true');
                attSpoiler.setAttribute('aria-label', 'Spoiler attachment revealed');
                return true;
            }
            if (fromKeyboard && target === attSpoiler) {
                attSpoiler.classList.remove('revealed');
                attSpoiler.setAttribute('aria-expanded', 'false');
                attSpoiler.setAttribute('aria-label', 'Reveal spoiler attachment');
                return true;
            }
            return false;
        }
        const spoiler = target.closest('.dc-spoiler');
        if (spoiler) {
            const revealed = spoiler.classList.toggle('revealed');
            spoiler.setAttribute('aria-pressed', revealed ? 'true' : 'false');
            return true;
        }
        const filterMention = target.closest('.dc-mention-filter[data-filter-author]');
        if (filterMention) {
            const targetName = filterMention.dataset.filterAuthor || '';
            if (targetName) {
                const matchOpt = Array.from(authorFilter.options).find(
                    (o) => o.value.toLowerCase() === targetName.toLowerCase()
                );
                if (matchOpt) {
                    authorFilter.value = (authorFilter.value === matchOpt.value) ? '' : matchOpt.value;
                    applyFilter();
                } else {
                    searchBox.value = (searchBox.value === targetName) ? '' : targetName;
                    applyFilter();
                }
            }
            return true;
        }
        const reply = target.closest('.reply-row[data-jump]');
        if (reply) {
            const jumpTarget = document.getElementById(reply.dataset.jump);
            if (jumpTarget) {
                jumpTarget.scrollIntoView({ behavior: reduceMotion ? 'auto' : 'smooth', block: 'center' });
                jumpTarget.classList.add('flash');
                setTimeout(() => jumpTarget.classList.remove('flash'), 1400);
            }
            return true;
        }
        return false;
    }

    document.addEventListener('click', (e) => {
        if (!e.target) return;
        const attSpoiler = e.target.closest && e.target.closest('.att-spoiler');
        if (attSpoiler && !attSpoiler.classList.contains('revealed')) {
            e.preventDefault();
            activateInteractiveTarget(attSpoiler, false);
            return;
        }
        activateInteractiveTarget(e.target, false);
    });

    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
            hideTip();
            return;
        }
        const el = e.target && e.target.closest && e.target.closest('.att-spoiler, .dc-spoiler, .dc-mention-filter[data-filter-author], .reply-row[data-jump]');
        if (!el) return;
        if (el.classList.contains('att-spoiler') && e.target !== el) return;
        if (e.key === 'Enter') {
            e.preventDefault();
            activateInteractiveTarget(el, true);
        } else if (e.key === ' ') {
            e.preventDefault();
        }
    });

    document.addEventListener('keyup', (e) => {
        if (e.key !== ' ') return;
        const el = e.target && e.target.closest && e.target.closest('.att-spoiler, .dc-spoiler, .dc-mention-filter[data-filter-author], .reply-row[data-jump]');
        if (!el) return;
        if (el.classList.contains('att-spoiler') && e.target !== el) return;
        activateInteractiveTarget(el, true);
    });
})();
`;

    function buildHtmlArchive() {
        const sorted = getSortedMessages();
        const now = new Date();
        const rawTitle = maybeRedact(state.channelTitle || getChannelLabel());
        const cleanTitle = rawTitle.replace(/^#\s*/, '');
        const channelBaseUrl = getChannelBaseUrl();
        const route = parseDiscordChannelRoute(channelBaseUrl || state.capturedChannelUrl || state.channelUrl || location.href);
        const omitHashPrefix = route.isDm || /^[#@"\u201C]/.test(cleanTitle);
        const docTitle = omitHashPrefix ? cleanTitle : ('#' + cleanTitle);
        const headingTitle = omitHashPrefix ? cleanTitle : ('# ' + cleanTitle);
        const exportedMsgIds = new Set(sorted.map((m) => String(m.id || '')));
        const linkCache = harvestDomLinks(true);

        const authorsSet = new Set();
        const authorsLowerSet = new Set();
        let realAvatarCount = 0;
        for (const m of sorted) {
            const dispAuthor = maybeRedact(m.author || 'Unknown');
            if (dispAuthor && !m.isSystem) {
                authorsSet.add(dispAuthor);
                authorsLowerSet.add(dispAuthor.toLowerCase());
            }
            if (isSafeHttpUrl(m.avatarUrl)) {
                realAvatarCount++;
            }
        }
        const defaultCompactLayout = realAvatarCount === 0;
        const authors = Array.from(authorsSet).sort((a, b) => a.localeCompare(b));

        // Deduplicate role gradients & colors into compact stylesheet classes (.rg-N / .rc-N)
        const gradientClassMap = new Map();
        const colorClassMap = new Map();
        function getRoleStyleClass(gradient, color) {
            const safeGrad = sanitizeCssGradient(gradient);
            if (safeGrad) {
                let cls = gradientClassMap.get(safeGrad);
                if (!cls) {
                    cls = 'rg-' + gradientClassMap.size;
                    gradientClassMap.set(safeGrad, cls);
                }
                return 'role-gradient ' + cls;
            }
            const safeCol = sanitizeCssColor(color);
            if (safeCol) {
                let cls = colorClassMap.get(safeCol);
                if (!cls) {
                    cls = 'rc-' + colorClassMap.size;
                    colorClassMap.set(safeCol, cls);
                }
                return cls;
            }
            return '';
        }

        function resolveMentionLinksInHtml(htmlStr) {
            // Disallow matching across nested <span tags so tag nesting can never corrupt
            return String(htmlStr || '').replace(
                /<span class="dc-mention" data-mention-kind="(channel|user)" data-mention-name="([^"]+)">((?:(?!<span\b)[\s\S])*?)<\/span>/g,
                (full, kind, rawEncName, innerHtml) => {
                    const decodedName = unescapeHtml(rawEncName);
                    const key = normalizeChannelKey(decodedName);
                    const cleanInner = innerHtml.replace(/\u2060/g, '');
                    const visibleInner = cleanInner.replace(/<[^>]+>/g, '').trim();
                    if (kind === 'channel') {
                        const asciiKey = key.replace(/^[^\w-]+/, '').trim();
                        const chUrl = safeHttpUrl(linkCache.channels[key] || (asciiKey ? linkCache.channels[asciiKey] : ''));
                        if (chUrl) {
                            const hasHash = /^#/.test(visibleInner) || /^Server Guide$/i.test(visibleInner);
                            return '<a class="dc-mention dc-mention-link" href="' + escapeHtml(chUrl) + '" target="_blank" rel="noopener noreferrer">' + (hasHash ? '' : '#') + cleanInner + '</a>';
                        }
                        return '<span class="dc-mention">' + cleanInner + '</span>';
                    }
                    // User or role mention: link to Discord profile if ID known, else clickable participant filter or text search
                    const uUrl = safeHttpUrl(linkCache.users[decodedName.toLowerCase()] || '');
                    if (uUrl) {
                        return '<a class="dc-mention dc-mention-link" href="' + escapeHtml(uUrl) + '" target="_blank" rel="noopener noreferrer" data-tip="Open Discord profile">' + cleanInner + '</a>';
                    }
                    const isParticipant = authorsLowerSet.has(decodedName.toLowerCase());
                    const tipLabel = isParticipant
                        ? ('Filter archive by ' + decodedName)
                        : ('Search archive for @' + decodedName);
                    return '<span class="dc-mention dc-mention-filter" role="button" tabindex="0" data-filter-author="' + escapeHtml(decodedName) + '" data-tip="' + escapeHtml(tipLabel) + '">' + cleanInner + '</span>';
                }
            );
        }

        const firstTs = sorted.length && sorted[0].isoTs ? formatLocal24h(sorted[0].isoTs) : '';
        const lastTs = sorted.length && sorted[sorted.length - 1].isoTs ? formatLocal24h(sorted[sorted.length - 1].isoTs) : '';
        const rangeLabel = firstTs && lastTs ? (firstTs + ' — ' + lastTs) : formatLocal24h(now.toISOString());

        const authorMeta = Object.create(null);
        const rows = [];
        let prevDateKey = '';
        let prevAuthor = '';
        let prevEpochMs = 0;

        for (const msg of sorted) {
            const dateKey = getLocalDateKey(msg.isoTs);
            if (dateKey && dateKey !== prevDateKey) {
                const divLabel = formatDateDivider(msg.isoTs);
                if (divLabel) {
                    rows.push('<div class="date-divider"><span>' + escapeHtml(divLabel) + '</span></div>');
                }
                prevDateKey = dateKey;
                prevAuthor = '';
                prevEpochMs = 0;
            }

            const epochMs = msg.isoTs ? Date.parse(msg.isoTs) : 0;
            const dispAuthor = maybeRedact(msg.author || 'Unknown');
            const isGrouped =
                !msg.isSystem &&
                !msg.replyMeta &&
                dispAuthor === prevAuthor &&
                prevEpochMs > 0 &&
                epochMs > 0 &&
                (epochMs - prevEpochMs) < 7 * 60 * 1000;

            let contentHtml = msg.bodyHtml || escapeHtml(msg.body || '').replace(/\n/g, '<br>');
            contentHtml = resolveMentionLinksInHtml(contentHtml);
            if (state.redactSecrets) {
                contentHtml = redactSerializedHtml(contentHtml);
            }

            const safeAuthor = escapeHtml(dispAuthor);
            const fullTs = formatDiscordDateTime(msg.isoTs) || msg.displayTs || '';
            const shortTs = formatDiscordTime(msg.isoTs) || msg.displayTs || '';

            if (msg.isSystem) {
                rows.push(
                    '<article class="msg system-msg" id="msg-' + escapeHtml(msg.id) + '" data-author="System">' +
                        '<div class="sys-icon" aria-hidden="true">&#8594;</div>' +
                        '<div class="msg-main">' +
                            '<span class="sys-body">' + contentHtml + '</span>' +
                            '<time class="msg-ts">' + escapeHtml(fullTs) + '</time>' +
                        '</div>' +
                    '</article>'
                );
                prevAuthor = '';
                prevEpochMs = 0;
                continue;
            }

            prevAuthor = dispAuthor;
            prevEpochMs = epochMs;

            // Reply bar: in-window jump button, off-window Discord permalink, or static deleted/unloaded context
            let replyHtml = '';
            if (msg.replyMeta) {
                const rText = maybeRedact(msg.replyMeta.text || '');
                const safeRAvatar = safeHttpUrl(msg.replyMeta.avatarUrl);
                const rAvatar = safeRAvatar
                    ? '<img class="reply-avatar" src="' + escapeHtml(safeRAvatar) + '" alt="" loading="lazy">'
                    : '';
                const validTargetId = isValidParentSnowflake(msg.replyMeta.targetId, msg.id) ? msg.replyMeta.targetId : '';
                if (validTargetId && exportedMsgIds.has(validTargetId)) {
                    replyHtml =
                        '<div class="reply-row" data-jump="msg-' + escapeHtml(validTargetId) + '" role="button" tabindex="0" aria-label="Jump to replied message">' +
                            '<span class="reply-spine" aria-hidden="true"></span>' +
                            rAvatar +
                            '<span class="reply-text">' + escapeHtml(rText) + '</span>' +
                        '</div>';
                } else if (validTargetId && channelBaseUrl) {
                    replyHtml =
                        '<a class="reply-row reply-row-ext" href="' + escapeHtml(channelBaseUrl + '/' + validTargetId) + '" target="_blank" rel="noopener noreferrer" aria-label="Open replied message in Discord" data-tip="Open replied message in Discord">' +
                            '<span class="reply-spine" aria-hidden="true"></span>' +
                            rAvatar +
                            '<span class="reply-text">' + escapeHtml(rText) + '</span>' +
                        '</a>';
                } else {
                    replyHtml =
                        '<div class="reply-row reply-row-static">' +
                            '<span class="reply-spine" aria-hidden="true"></span>' +
                            rAvatar +
                            '<span class="reply-text">' + escapeHtml(rText) + '</span>' +
                        '</div>';
                }
            }

            // Deduplicated author role class & profile metadata (used for lazy Compact/Cozy hydration)
            const roleStyleCls = getRoleStyleClass(msg.authorGradient, msg.authorColor);
            const authorExtraCls = roleStyleCls ? (' ' + roleStyleCls) : '';
            const authorProfileUrl = safeHttpUrl(linkCache.users[(msg.author || '').toLowerCase()] || '');
            const badgeText = msg.badge ? maybeRedact(msg.badge) : '';
            const badgeHtml = badgeText ? '<span class="bot-badge">' + escapeHtml(badgeText) + '</span>' : '';
            const hue = avatarFallbackHue(dispAuthor);
            const initialChar = (dispAuthor || '?').slice(0, 1).toUpperCase();
            const initial = escapeHtml(initialChar);

            if (!authorMeta[dispAuthor]) {
                authorMeta[dispAuthor] = {
                    c: roleStyleCls,
                    u: authorProfileUrl,
                    b: badgeText,
                    h: hue,
                    i: initialChar
                };
            }

            const msgPermalink = channelBaseUrl ? (channelBaseUrl + '/' + msg.id) : '';
            const safePermalink = escapeHtml(msgPermalink);
            const authorTagHtml = authorProfileUrl
                ? '<a class="author author-link' + authorExtraCls + '" href="' + escapeHtml(authorProfileUrl) + '" target="_blank" rel="noopener noreferrer" data-tip="Open Discord profile">' + safeAuthor + '</a>'
                : '<span class="author' + authorExtraCls + '">' + safeAuthor + '</span>';

            // Single-DOM layout: emit ONLY the active layout's header/gutter nodes; lazy-hydrate alternate layout on toggle
            let gutterHtml = '';
            let cozyHeaderHtml = '';
            let bodyBlock = '';
            const safeAvatarUrl = safeHttpUrl(msg.avatarUrl);

            if (defaultCompactLayout) {
                const compactTsEl = msgPermalink
                    ? '<a class="compact-gutter-ts msg-ts-link" href="' + safePermalink + '" target="_blank" rel="noopener noreferrer" data-full="' + escapeHtml(fullTs) + '" data-tip="Open message in Discord (' + escapeHtml(fullTs) + ')">' + escapeHtml(shortTs) + '</a>'
                    : '<time class="compact-gutter-ts" tabindex="0" data-full="' + escapeHtml(fullTs) + '" data-tip="' + escapeHtml(fullTs) + '">' + escapeHtml(shortTs) + '</time>';
                gutterHtml = '<div class="gutter">' + compactTsEl + '</div>';
                const compactAuthorPrefix = '<span class="compact-prefix">' + authorTagHtml + badgeHtml + '</span>';
                bodyBlock = contentHtml
                    ? '<div class="msg-body">' + compactAuthorPrefix + contentHtml + '</div>'
                    : '<div class="msg-body compact-only-head">' + compactAuthorPrefix + '</div>';
            } else {
                let cozyAvatarInner = '';
                if (isGrouped) {
                    cozyAvatarInner = msgPermalink
                        ? '<a class="cozy-hover-ts msg-ts-link" href="' + safePermalink + '" target="_blank" rel="noopener noreferrer" data-tip="Open message in Discord (' + escapeHtml(fullTs) + ')">' + escapeHtml(shortTs) + '</a>'
                        : '<span class="cozy-hover-ts" tabindex="0" data-tip="' + escapeHtml(fullTs) + '">' + escapeHtml(shortTs) + '</span>';
                } else if (safeAvatarUrl) {
                    cozyAvatarInner =
                        '<img class="avatar" src="' + escapeHtml(safeAvatarUrl) + '" alt="' + safeAuthor + '" loading="lazy" data-hue="' + hue + '" data-init="' + initial + '">';
                } else {
                    cozyAvatarInner = '<div class="avatar-fallback" style="background:hsl(' + hue + ',45%,42%)">' + initial + '</div>';
                }
                gutterHtml = '<div class="gutter"><div class="cozy-gutter">' + cozyAvatarInner + '</div></div>';

                const fullTsEl = msgPermalink
                    ? '<a class="msg-ts msg-ts-link" href="' + safePermalink + '" target="_blank" rel="noopener noreferrer" data-short="' + escapeHtml(shortTs) + '" data-tip="Open message in Discord">' + escapeHtml(fullTs) + '</a>'
                    : '<time class="msg-ts" data-short="' + escapeHtml(shortTs) + '">' + escapeHtml(fullTs) + '</time>';
                cozyHeaderHtml = !isGrouped
                    ? '<div class="msg-head">' + authorTagHtml + badgeHtml + fullTsEl + '</div>'
                    : '';
                bodyBlock = contentHtml
                    ? '<div class="msg-body">' + contentHtml + '</div>'
                    : '<div class="msg-body compact-only-head"></div>';
            }

            // Attachments (with spoiler reveal wrapper for att.is_spoiler and sticker support)
            let attHtml = '';
            if (msg.attachments && msg.attachments.length) {
                const parts = [];
                for (const att of msg.attachments) {
                    const cleanUrl = safeHttpUrl(maybeRedactUrl(att.url));
                    if (!cleanUrl) {
                        continue;
                    }
                    const sUrl = escapeHtml(cleanUrl);
                    const sName = escapeHtml(maybeRedact(att.name || 'attachment'));
                    let innerPart = '';
                    if (att.type === 'sticker') {
                        innerPart =
                            '<div class="att-sticker-wrap">' +
                                '<img class="att-sticker" src="' + sUrl + '" alt="' + sName + '" loading="lazy">' +
                            '</div>';
                    } else if (att.type === 'image') {
                        innerPart =
                            '<div class="att-img-wrap">' +
                                '<a href="' + sUrl + '" target="_blank" rel="noopener noreferrer" class="att-img-link">' +
                                    '<img class="att-img" src="' + sUrl + '" alt="' + sName + '" loading="lazy">' +
                                '</a>' +
                            '</div>';
                    } else if (att.type === 'gif') {
                        innerPart =
                            '<div class="att-gif-wrap">' +
                                '<video class="att-gif" loop muted playsinline preload="none" src="' + sUrl + '" aria-label="' + sName + '"></video>' +
                            '</div>';
                    } else if (att.type === 'video') {
                        innerPart =
                            '<div class="att-video-wrap">' +
                                '<video class="att-video" controls preload="metadata" src="' + sUrl + '"></video>' +
                                '<div class="att-caption"><a class="dc-link" href="' + sUrl + '" target="_blank" rel="noopener noreferrer">' + sName + '</a></div>' +
                            '</div>';
                    } else if (att.type === 'audio') {
                        innerPart =
                            '<div class="att-file">' +
                                '<audio controls preload="metadata" src="' + sUrl + '"></audio>' +
                                '<a class="dc-link" href="' + sUrl + '" target="_blank" rel="noopener noreferrer">' + sName + '</a>' +
                            '</div>';
                    } else {
                        innerPart =
                            '<div class="att-file">' +
                                '<span class="file-icon" aria-hidden="true">&#128196;</span>' +
                                '<a class="dc-link" href="' + sUrl + '" target="_blank" rel="noopener noreferrer">' + sName + '</a>' +
                            '</div>';
                    }
                    if (att.is_spoiler) {
                        parts.push(
                            '<div class="att-spoiler" role="button" tabindex="0" aria-expanded="false" aria-label="Reveal spoiler attachment">' +
                                '<span class="att-spoiler-label" aria-hidden="true">SPOILER</span>' +
                                '<div class="att-spoiler-inner">' + innerPart + '</div>' +
                            '</div>'
                        );
                    } else {
                        parts.push(innerPart);
                    }
                }
                if (parts.length) {
                    attHtml = '<div class="att-list">' + parts.join('') + '</div>';
                }
            }

            // Canvas/no-URL stickers, polls, forwards, and unhydrated voice messages
            let accCardsHtml = '';
            const cardParts = [];
            if (msg.stickers && msg.stickers.length) {
                for (const st of msg.stickers) {
                    if (!st.url) {
                        cardParts.push('<div class="dc-card"><span class="dc-card-tag">Sticker</span> ' + escapeHtml(maybeRedact(st.name || 'Sticker')) + '</div>');
                    }
                }
            }
            if (msg.forwards && msg.forwards.length) {
                for (const fwd of msg.forwards) {
                    const fOrig = fwd.origin ? (' &middot; ' + escapeHtml(maybeRedact(fwd.origin))) : '';
                    const fBody = state.redactSecrets ? redactMarkdownPreservingAttachments(fwd.body || '') : String(fwd.body || '');
                    const fMediaParts = [];
                    if (Array.isArray(fwd.mediaUrls)) {
                        for (const mUrl of fwd.mediaUrls) {
                            const safeM = safeHttpUrl(maybeRedactUrl(mUrl));
                            if (safeM) {
                                fMediaParts.push('<div class="dc-card-media"><a class="dc-link" href="' + escapeHtml(safeM) + '" target="_blank" rel="noopener noreferrer">' + escapeHtml(safeM) + '</a></div>');
                            }
                        }
                    }
                    cardParts.push(
                        '<div class="dc-card dc-forward">' +
                            '<div class="dc-card-tag">Forwarded' + fOrig + '</div>' +
                            (fBody ? '<div class="dc-card-body">' + linkifyEscapedText(escapeHtml(fBody)).replace(/\n/g, '<br>') + '</div>' : '') +
                            fMediaParts.join('') +
                        '</div>'
                    );
                }
            }
            if (msg.polls && msg.polls.length) {
                for (const poll of msg.polls) {
                    const pQ = escapeHtml(maybeRedact(poll.question || 'Poll'));
                    const pOpts = (poll.options || []).map((opt) =>
                        '<li>' + escapeHtml(maybeRedact(opt.label || '')) + (opt.votes ? ' <span class="dc-poll-votes">(' + escapeHtml(maybeRedact(opt.votes)) + ')</span>' : '') + '</li>'
                    ).join('');
                    cardParts.push(
                        '<div class="dc-card dc-poll">' +
                            '<div class="dc-card-tag">Poll</div>' +
                            '<div class="dc-poll-q">' + pQ + '</div>' +
                            (pOpts ? '<ul class="dc-poll-opts">' + pOpts + '</ul>' : '') +
                        '</div>'
                    );
                }
            }
            if (msg.voiceMessages && msg.voiceMessages.length) {
                for (const vm of msg.voiceMessages) {
                    if (!vm.url) {
                        cardParts.push('<div class="dc-card"><span class="dc-card-tag">Voice Message</span> ' + escapeHtml(vm.duration || '') + '</div>');
                    }
                }
            }
            if (cardParts.length) {
                accCardsHtml = '<div class="acc-cards">' + cardParts.join('') + '</div>';
            }

            // Embeds (all fields redacted prior to escaping; border color allowlist-sanitized; includes structured embed fields)
            let embedHtml = '';
            if (msg.embeds && msg.embeds.length) {
                const eParts = [];
                for (const emb of msg.embeds) {
                    const border = sanitizeCssColor(emb.color) || '#4e5058';
                    const eProv = maybeRedact(emb.provider || '');
                    const eAuth = maybeRedact(emb.author || '');
                    const eTitle = maybeRedact(emb.title || '');
                    const eTitleUrl = safeHttpUrl(maybeRedactUrl(emb.titleUrl || ''));
                    const eDesc = maybeRedact(emb.description || '');
                    const eFoot = maybeRedact(emb.footer || '');
                    const eThumb = safeHttpUrl(maybeRedactUrl(emb.thumbnailUrl || ''));
                    const eImg = safeHttpUrl(maybeRedactUrl(emb.imageUrl || ''));

                    const prov = eProv ? '<div class="emb-provider">' + escapeHtml(eProv) + '</div>' : '';
                    const auth = eAuth ? '<div class="emb-author">' + escapeHtml(eAuth) + '</div>' : '';
                    const ttl = eTitle
                        ? (eTitleUrl
                            ? '<a class="emb-title dc-link" href="' + escapeHtml(eTitleUrl) + '" target="_blank" rel="noopener noreferrer">' + escapeHtml(eTitle) + '</a>'
                            : '<div class="emb-title">' + escapeHtml(eTitle) + '</div>')
                        : '';
                    const desc = eDesc ? '<div class="emb-desc">' + linkifyEscapedText(escapeHtml(eDesc)).replace(/\n/g, '<br>') + '</div>' : '';
                    let fieldsHtml = '';
                    if (emb.fields && emb.fields.length) {
                        const fParts = emb.fields.map((fld) => {
                            const fn = maybeRedact(fld.name || '');
                            const fv = maybeRedact(fld.value || '');
                            return '<div class="emb-field">' +
                                (fn ? '<div class="emb-field-name">' + escapeHtml(fn) + '</div>' : '') +
                                (fv ? '<div class="emb-field-val">' + linkifyEscapedText(escapeHtml(fv)).replace(/\n/g, '<br>') + '</div>' : '') +
                            '</div>';
                        });
                        fieldsHtml = '<div class="emb-fields">' + fParts.join('') + '</div>';
                    }
                    const thumb = eThumb ? '<img class="emb-thumb" src="' + escapeHtml(eThumb) + '" alt="" loading="lazy">' : '';
                    const img = eImg ? '<img class="emb-img" src="' + escapeHtml(eImg) + '" alt="" loading="lazy">' : '';
                    const foot = eFoot ? '<div class="emb-footer">' + escapeHtml(eFoot) + '</div>' : '';

                    eParts.push(
                        '<div class="dc-embed" style="border-left-color:' + escapeHtml(border) + '">' +
                            '<div class="emb-grid">' +
                                '<div class="emb-text">' + prov + auth + ttl + desc + fieldsHtml + '</div>' +
                                thumb +
                            '</div>' +
                            img + foot +
                        '</div>'
                    );
                }
                embedHtml = '<div class="embed-list">' + eParts.join('') + '</div>';
            }

            // Server Invite Cards
            let inviteHtml = '';
            if (msg.invites && msg.invites.length) {
                const iParts = msg.invites.map((inv) => {
                    const invName = maybeRedact(inv.name || 'Discord Server');
                    const invBanner = safeHttpUrl(maybeRedactUrl(inv.bannerUrl || ''));
                    const invIcon = safeHttpUrl(maybeRedactUrl(inv.iconUrl || ''));
                    const invUrl = safeHttpUrl(maybeRedactUrl(inv.url || ''));
                    const banner = invBanner
                        ? '<div class="inv-banner"><img src="' + escapeHtml(invBanner) + '" alt="" loading="lazy"></div>'
                        : '';
                    const icon = invIcon
                        ? '<img class="inv-icon" src="' + escapeHtml(invIcon) + '" alt="' + escapeHtml(invName) + '" loading="lazy">'
                        : '<div class="inv-icon inv-icon-fb">' + escapeHtml(invName.slice(0, 1).toUpperCase()) + '</div>';
                    const stats = [];
                    if (inv.onlineText) {
                        stats.push('<span class="inv-stat"><span class="inv-dot online" aria-hidden="true"></span>' + escapeHtml(inv.onlineText) + '</span>');
                    }
                    if (inv.membersText) {
                        stats.push('<span class="inv-stat"><span class="inv-dot total" aria-hidden="true"></span>' + escapeHtml(inv.membersText) + '</span>');
                    }
                    const statsHtml = stats.length ? '<div class="inv-stats">' + stats.join('') + '</div>' : '';
                    const estHtml = inv.estText ? '<div class="inv-est">' + escapeHtml(inv.estText) + '</div>' : '';
                    const invDesc = maybeRedact(inv.description || '');
                    const descHtml = invDesc ? '<div class="inv-desc">' + escapeHtml(invDesc) + '</div>' : '';
                    const btnHtml = invUrl
                        ? '<a class="inv-btn" href="' + escapeHtml(invUrl) + '" target="_blank" rel="noopener noreferrer">Join</a>'
                        : '';

                    return (
                        '<div class="dc-invite">' +
                            banner +
                            '<div class="inv-body">' +
                                '<div class="inv-head">' +
                                    icon +
                                    '<div class="inv-meta">' +
                                        '<div class="inv-name">' + escapeHtml(invName) + '</div>' +
                                        statsHtml +
                                        estHtml +
                                    '</div>' +
                                '</div>' +
                                descHtml +
                                btnHtml +
                            '</div>' +
                        '</div>'
                    );
                });
                inviteHtml = '<div class="invite-list">' + iParts.join('') + '</div>';
            }

            // Reactions
            let rxHtml = '';
            if (msg.reactions && msg.reactions.length) {
                const rParts = msg.reactions.map((rx) => {
                    const rxSrc = ensureAnimatedEmojiUrl(maybeRedactUrl(rx.emojiSrc));
                    const icon = rxSrc
                        ? '<img class="rx-emoji" src="' + escapeHtml(rxSrc) + '" alt="' + escapeHtml(rx.emojiAlt) + '" loading="lazy">'
                        : '<span>' + escapeHtml(rx.emojiAlt) + '</span>';
                    return '<span class="rx-pill">' + icon + '<span class="rx-count">' + escapeHtml(rx.count) + '</span></span>';
                });
                rxHtml = '<div class="rx-row">' + rParts.join('') + '</div>';
            }

            rows.push(
                '<article class="msg' + (isGrouped ? ' grouped' : '') + (replyHtml ? ' has-reply' : '') + '" id="msg-' + escapeHtml(msg.id) + '" data-author="' + safeAuthor + '">' +
                    replyHtml +
                    '<div class="msg-row">' +
                        gutterHtml +
                        '<div class="msg-main">' +
                            cozyHeaderHtml +
                            bodyBlock +
                            attHtml +
                            accCardsHtml +
                            embedHtml +
                            inviteHtml +
                            rxHtml +
                        '</div>' +
                    '</div>' +
                '</article>'
            );
        }

        // Emit deduplicated role color/gradient rules once in <style>
        const roleCssLines = [];
        for (const [grad, cls] of gradientClassMap.entries()) {
            roleCssLines.push('.author.' + cls + '{background-image:' + grad + '}');
        }
        for (const [col, cls] of colorClassMap.entries()) {
            roleCssLines.push('.author.' + cls + '{color:' + col + '}');
        }
        const roleCssBlock = roleCssLines.join('\n');

        const safeAuthorMetaJson = JSON.stringify(authorMeta)
            .replace(/&/g, '\\u0026')
            .replace(/</g, '\\u003c')
            .replace(/>/g, '\\u003e')
            .replace(/\u2028/g, '\\u2028')
            .replace(/\u2029/g, '\\u2029');

        const authorOptions = ['<option value="">All participants (' + authors.length + ')</option>']
            .concat(authors.map((a) => '<option value="' + escapeHtml(a) + '">' + escapeHtml(a) + '</option>'))
            .join('');
        const initialBodyClass = defaultCompactLayout ? 'layout-compact' : '';
        const initialLayoutLabel = defaultCompactLayout ? 'Cozy' : 'Compact';

        return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="generator" content="discord-dom-capture/${SCRIPT_VERSION}">
<meta name="referrer" content="no-referrer">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; base-uri 'none'; form-action 'none'; img-src https: data:; media-src https:; style-src 'unsafe-inline'; script-src 'sha256-${HTML_VIEWER_SCRIPT_SHA256}';">
<title>${escapeHtml(docTitle)} - Discord Archive</title>
<style>
:root {
    --bg: #0c0d12;
    --bg-header: #12141b;
    --bg-hover: rgba(255, 255, 255, 0.04);
    --bg-card: #161822;
    --bg-code: #101218;
    --border: #282b36;
    --rx-bg: #1b1e29;
    --rx-border: #2e3242;
    --text: #eceff4;
    --text-strong: #f7f9fc;
    --muted: #98a0b0;
    --link: #4ab3f4;
    --sys-icon: #35c475;
    --mention-bg: rgba(88, 101, 242, 0.30);
    --mention-fg: #c9cdfb;
    --accent: #6370f7;
    --highlight: rgba(240, 178, 50, 0.16);
}
@supports (color: oklch(0.5 0 0)) {
    :root {
        --bg: oklch(0.155 0.012 265);
        --bg-header: oklch(0.185 0.014 265);
        --bg-hover: oklch(0.95 0.01 265 / 0.04);
        --bg-card: oklch(0.205 0.016 265);
        --bg-code: oklch(0.175 0.014 265);
        --border: oklch(0.29 0.018 265);
        --rx-bg: oklch(0.23 0.018 265);
        --rx-border: oklch(0.32 0.02 265);
        --text: oklch(0.935 0.008 260);
        --text-strong: oklch(0.975 0.005 260);
        --muted: oklch(0.70 0.018 260);
        --link: oklch(0.74 0.14 235);
        --sys-icon: oklch(0.72 0.15 152);
        --accent: oklch(0.62 0.17 268);
    }
    body.theme-ash {
        --bg: oklch(0.31 0.008 260);
        --bg-header: oklch(0.28 0.008 260);
        --bg-hover: oklch(0.95 0.005 260 / 0.045);
        --bg-card: oklch(0.275 0.008 260);
        --bg-code: oklch(0.23 0.008 260);
        --border: oklch(0.38 0.01 260);
        --text: oklch(0.90 0.008 260);
        --text-strong: oklch(0.96 0.005 260);
        --muted: oklch(0.72 0.012 260);
    }
    body.theme-light {
        --bg: oklch(0.99 0.002 260);
        --bg-header: oklch(0.955 0.004 260);
        --bg-card: oklch(0.955 0.004 260);
        --bg-code: oklch(0.935 0.005 260);
        --border: oklch(0.88 0.008 260);
        --text: oklch(0.25 0.01 260);
        --text-strong: oklch(0.14 0.01 260);
        --muted: oklch(0.45 0.012 260);
    }
}
body.theme-ash {
    --bg: #313338;
    --bg-header: #2b2d31;
    --bg-hover: #2e3035;
    --bg-card: #2b2d31;
    --bg-code: #1e1f22;
    --border: #3f4147;
    --rx-bg: #2b2d31;
    --rx-border: #3f4147;
    --text: #dbdee1;
    --text-strong: #f2f3f5;
    --muted: #9ea5ae;
    --link: #00a8fc;
    --sys-icon: #2dc770;
    --mention-bg: rgba(88, 101, 242, 0.28);
    --mention-fg: #c9cdfb;
}
body.theme-light {
    --bg: #ffffff;
    --bg-header: #f2f3f5;
    --bg-hover: #f7f7f8;
    --bg-card: #f2f3f5;
    --bg-code: #ebedef;
    --border: #dcdfe4;
    --rx-bg: #f2f3f5;
    --rx-border: #d4d7dc;
    --text: #2e3035;
    --text-strong: #060607;
    --muted: #5c5e66;
    --link: #005cc5;
    --sys-icon: #197a41;
    --mention-bg: rgba(88, 101, 242, 0.15);
    --mention-fg: #4752c4;
}
* { box-sizing: border-box; }
html, body {
    margin: 0;
    padding: 0;
    background: var(--bg);
    color: var(--text);
    font-family: "Segoe UI", "gg sans", "Inter", -apple-system, BlinkMacSystemFont, Roboto, sans-serif;
    font-size: 15px;
    line-height: 1.42;
    -webkit-font-smoothing: antialiased;
    text-rendering: optimizeLegibility;
}
.skip-link {
    position: absolute;
    left: -9999px;
    top: 4px;
    z-index: 100;
    background: var(--accent);
    color: #fff;
    padding: 6px 12px;
    border-radius: 6px;
    font-weight: 600;
    text-decoration: none;
}
.skip-link:focus {
    left: 12px;
}
:is(a, button, input, select, [tabindex="0"]):focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
}
.topbar {
    position: sticky;
    top: 0;
    z-index: 20;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 10px 18px;
    background: var(--bg-header);
    border-bottom: 1px solid var(--border);
}
.channel-meta {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
}
.channel-title {
    margin: 0;
    font-size: 15.5px;
    font-weight: 700;
    color: var(--text-strong);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
}
.channel-sub {
    font-size: 12px;
    color: var(--muted);
    font-variant-numeric: tabular-nums;
}
.controls {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    min-width: 0;
}
.controls input, .controls select, .controls button {
    min-block-size: 32px;
    border-radius: 6px;
    border: 1px solid var(--border);
    background: var(--bg-code);
    color: var(--text);
    font-size: 13px;
    padding: 4px 10px;
}
.controls input { width: 200px; max-width: 100%; }
.controls select { max-width: min(260px, 100%); }
.controls button {
    cursor: pointer;
    font-weight: 500;
}
.controls button:hover {
    border-color: var(--accent);
}
.chat {
    max-width: 1020px;
    margin: 0 auto;
    padding: 14px 0 64px;
}
.date-divider {
    display: flex;
    align-items: center;
    margin: 18px 16px 8px;
    color: var(--muted);
    font-size: 12px;
    font-weight: 600;
}
.date-divider.hidden {
    display: none;
}
.date-divider::before, .date-divider::after {
    content: "";
    flex: 1;
    height: 1px;
    background: var(--border);
}
.date-divider span {
    padding: 0 10px;
}
.msg {
    padding: 2px 16px;
    scroll-margin-top: 72px;
    transition: background-color 120ms ease;
}
/* Defer layout/paint for below-the-fold messages (leave initial ~30 above-the-fold messages eager) */
.msg:nth-of-type(n+31) {
    content-visibility: auto;
    contain-intrinsic-size: auto none auto 48px;
}
.msg:not(.grouped) {
    margin-top: 12px;
}
.msg:hover {
    background: var(--bg-hover);
}
.msg.flash {
    background: var(--highlight);
}
.msg.hidden {
    display: none;
}
.msg-row {
    display: flex;
    align-items: flex-start;
    gap: 14px;
}
.gutter {
    width: 40px;
    flex-shrink: 0;
    display: flex;
    justify-content: center;
}
.cozy-gutter {
    display: flex;
    justify-content: center;
    width: 100%;
}
.compact-gutter-ts, .compact-prefix {
    display: none;
}
.compact-only-head {
    display: none;
}
.avatar, .avatar-fallback {
    width: 40px;
    height: 40px;
    border-radius: 50%;
    object-fit: cover;
    margin-top: 2px;
}
.avatar-fallback {
    display: flex;
    align-items: center;
    justify-content: center;
    color: #fff;
    font-weight: 700;
    font-size: 16px;
}
.cozy-hover-ts {
    font-size: 11px;
    color: transparent;
    padding-top: 3px;
    text-align: right;
    white-space: nowrap;
    font-variant-numeric: tabular-nums;
}
.msg:hover .cozy-hover-ts,
.cozy-hover-ts:focus-visible {
    color: var(--muted);
}
.msg-main {
    min-width: 0;
    flex: 1;
}
.msg-head {
    display: flex;
    align-items: baseline;
    flex-wrap: wrap;
    gap: 6px;
    margin-bottom: 2px;
}
.author {
    font-weight: 600;
    color: var(--text-strong);
}
.author.role-gradient {
    -webkit-background-clip: text;
    background-clip: text;
    color: transparent;
}
body.theme-light .author.role-gradient {
    filter: brightness(0.68) saturate(1.25);
}
${roleCssBlock}
.bot-badge {
    font-size: 10px;
    font-weight: 700;
    text-transform: uppercase;
    padding: 1px 5px;
    border-radius: 4px;
    background: var(--accent);
    color: #fff;
    vertical-align: middle;
    margin-left: 4px;
}
.msg-ts {
    font-size: 12px;
    color: var(--muted);
    font-variant-numeric: tabular-nums;
}

/* Compact Mode (matches Discord Compact appearance with unified single-DOM markup) */
body.layout-compact .msg {
    padding: 2px 16px;
    margin-top: 0 !important;
}
body.layout-compact .msg.has-reply {
    margin-top: 6px !important;
}
body.layout-compact .msg-row {
    gap: 10px;
}
body.layout-compact .gutter {
    width: 58px;
    justify-content: flex-end;
}
body.layout-compact .msg:not(.grouped) .cozy-gutter,
body.layout-compact .msg-head .msg-ts {
    display: none;
}
body.layout-compact .msg.grouped .cozy-gutter {
    justify-content: flex-end;
}
body.layout-compact .msg.grouped .cozy-hover-ts {
    color: var(--muted);
}
body.layout-compact .msg-head {
    display: inline;
    margin-right: 7px;
    margin-bottom: 0;
}
body.layout-compact .msg-body {
    display: inline;
    max-width: none;
}
body.layout-compact .compact-gutter-ts {
    display: inline-block;
    font-size: 11px;
    color: var(--muted);
    padding-top: 3px;
    white-space: nowrap;
    font-variant-numeric: tabular-nums;
}
body.layout-compact .compact-prefix {
    display: inline;
    margin-right: 7px;
}
body.layout-compact .compact-only-head {
    display: inline;
}
body.layout-compact .msg-body > .dc-block:first-of-type {
    display: inline;
}
body.layout-compact .reply-row {
    margin-left: 34px;
}

.reply-row {
    display: flex;
    align-items: center;
    gap: 6px;
    margin-left: 20px;
    margin-bottom: 2px;
    font-size: 13px;
    color: var(--muted);
    cursor: pointer;
    overflow: hidden;
    border-radius: 4px;
    text-decoration: none;
}
.reply-row.reply-row-static {
    cursor: default;
}
.reply-row.reply-row-static:hover .reply-text {
    color: var(--muted);
}
.reply-spine {
    width: 28px;
    height: 11px;
    border-left: 2px solid var(--border);
    border-top: 2px solid var(--border);
    border-top-left-radius: 6px;
    flex-shrink: 0;
    margin-top: 5px;
}
.reply-avatar {
    width: 16px;
    height: 16px;
    border-radius: 50%;
    flex-shrink: 0;
}
.reply-text {
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
}
.reply-row:hover .reply-text {
    color: var(--text);
}
.msg-body {
    width: 100%;
    max-width: min(66ch, 100%);
    line-height: 1.55;
    word-wrap: break-word;
    overflow-wrap: anywhere;
}
.scroll-progress {
    position: fixed;
    top: 0;
    left: 0;
    width: 100%;
    height: 2px;
    background: var(--accent);
    transform-origin: 0 50%;
    transform: scaleX(0);
    z-index: 40;
    pointer-events: none;
}
.att-sticker-wrap {
    display: inline-block;
}
.att-sticker {
    max-width: 160px;
    max-height: 160px;
    display: block;
    border-radius: 6px;
}
.att-spoiler {
    position: relative;
    display: inline-block;
    max-width: 100%;
    border-radius: 8px;
    overflow: hidden;
    cursor: pointer;
}
.att-spoiler-inner {
    filter: blur(22px);
    transition: filter 150ms ease-out;
    pointer-events: none;
}
.att-spoiler.revealed .att-spoiler-inner {
    filter: none;
    pointer-events: auto;
}
.att-spoiler-label {
    position: absolute;
    inset: 50% auto auto 50%;
    transform: translate(-50%, -50%);
    z-index: 2;
    padding: 4px 10px;
    border-radius: 999px;
    background: rgba(12, 13, 18, 0.85);
    color: #fff;
    font-size: 11px;
    font-weight: 700;
    letter-spacing: 0.08em;
    pointer-events: none;
}
.att-spoiler.revealed {
    cursor: default;
}
.att-spoiler.revealed .att-spoiler-label {
    display: none;
}
.acc-cards {
    display: flex;
    flex-direction: column;
    gap: 6px;
    margin-top: 6px;
}
.dc-card {
    max-width: min(520px, 100%);
    padding: 8px 12px;
    background: var(--bg-card);
    border: 1px solid var(--border);
    border-left: 3px solid var(--accent);
    border-radius: 6px;
    font-size: 13px;
}
.dc-card-tag {
    font-size: 11px;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: var(--muted);
    margin-bottom: 2px;
}
.dc-poll-q {
    font-weight: 600;
    color: var(--text-strong);
    margin-bottom: 4px;
}
.dc-poll-opts {
    margin: 0;
    padding-left: 18px;
}
.dc-poll-votes {
    color: var(--muted);
    font-variant-numeric: tabular-nums;
}
.dc-tooltip {
    position: fixed;
    z-index: 100;
    max-width: 280px;
    padding: 5px 9px;
    border-radius: 6px;
    background: #14161e;
    color: #f3f5f8;
    border: 1px solid var(--border);
    font-size: 12px;
    line-height: 1.35;
    box-shadow: 0 6px 18px rgba(0, 0, 0, 0.45);
    opacity: 0;
    visibility: hidden;
    pointer-events: none;
    transform: scale(0.97);
    transition: opacity 120ms ease-out, transform 120ms ease-out;
}
.dc-tooltip.open {
    opacity: 1;
    visibility: visible;
    pointer-events: auto;
    transform: scale(1);
}
.dc-tooltip.instant {
    transition: none;
}
.dc-block {
    margin: 0;
}
.dc-h1 {
    font-size: 22px;
    font-weight: 700;
    line-height: 1.25;
    color: var(--text-strong);
    margin: 8px 0 4px;
}
.dc-h2 {
    font-size: 18px;
    font-weight: 700;
    line-height: 1.3;
    color: var(--text-strong);
    margin: 6px 0 3px;
}
.dc-h3 {
    font-size: 16px;
    font-weight: 700;
    line-height: 1.35;
    color: var(--text-strong);
    margin: 4px 0 2px;
}
.dc-link {
    color: var(--link);
    text-decoration: none;
}
.dc-link:hover {
    text-decoration: underline;
}
.dc-mention {
    background: var(--mention-bg);
    color: var(--mention-fg);
    border-radius: 4px;
    padding: 0 4px;
    font-weight: 500;
    text-decoration: none;
}
a.dc-mention-link:hover,
.dc-mention-filter:hover {
    background: var(--accent);
    color: #ffffff;
    text-decoration: none;
    cursor: pointer;
}
a.author-link {
    text-decoration: none;
}
a.author-link:hover {
    text-decoration: underline;
}
.channel-title-link {
    color: inherit;
    text-decoration: none;
}
.channel-title-link:hover {
    text-decoration: underline;
}
a.msg-ts-link {
    text-decoration: none;
}
a.msg-ts-link:hover {
    color: var(--text);
    text-decoration: underline;
}
.dc-spoiler {
    background: #1e1f22;
    color: transparent;
    border-radius: 3px;
    padding: 0 3px;
    cursor: pointer;
}
.dc-spoiler.revealed {
    background: rgba(255, 255, 255, 0.08);
    color: inherit;
}
body.theme-light .dc-spoiler.revealed {
    background: rgba(0, 0, 0, 0.08);
}
.edited-tag {
    font-size: 11px;
    color: var(--muted);
}
.inline-code {
    background: var(--bg-code);
    border: 1px solid var(--border);
    border-radius: 4px;
    padding: 0 4px;
    font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
    font-size: 0.88em;
}
.code-wrap {
    margin: 6px 0;
    background: var(--bg-code);
    border: 1px solid var(--border);
    border-radius: 6px;
    overflow: hidden;
}
.code-lang {
    font-size: 11px;
    color: var(--muted);
    padding: 3px 10px;
    border-bottom: 1px solid var(--border);
    font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
}
.code-wrap pre {
    margin: 0;
    padding: 10px 12px;
    overflow-x: auto;
    font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
    font-size: 13px;
    line-height: 1.45;
}
.dc-quote {
    margin: 4px 0;
    padding: 2px 0 2px 12px;
    border-left: 4px solid var(--border);
}
.dc-list {
    margin: 4px 0 4px 20px;
    padding: 0;
}
.dc-emoji {
    width: 1.35em;
    height: 1.35em;
    vertical-align: -0.25em;
    object-fit: contain;
}
.dc-emoji.jumbo {
    width: 44px;
    height: 44px;
}
.emoji-fb {
    font-size: 0.9em;
    color: var(--muted);
}
.system-msg {
    display: flex;
    align-items: center;
    gap: 14px;
    color: var(--muted);
    font-size: 13.5px;
    margin-top: 8px;
}
.sys-icon {
    width: 40px;
    text-align: center;
    color: var(--sys-icon);
    font-weight: 700;
}
body.layout-compact .sys-icon {
    width: 58px;
    text-align: right;
}
.sys-body {
    margin-right: 8px;
}
.att-list, .embed-list {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin-top: 6px;
}
.att-img {
    max-width: min(520px, 100%);
    max-height: 380px;
    border-radius: 8px;
    border: 1px solid var(--border);
    display: block;
}
.att-gif {
    max-width: min(440px, 100%);
    max-height: 360px;
    border-radius: 8px;
    display: block;
    background: transparent;
}
.att-video {
    max-width: min(540px, 100%);
    max-height: 360px;
    border-radius: 8px;
    background: #000;
}
.att-caption {
    font-size: 12px;
    margin-top: 3px;
}
.att-file {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    padding: 8px 12px;
    background: var(--bg-card);
    border: 1px solid var(--border);
    border-radius: 8px;
    max-width: min(460px, 100%);
    min-width: 0;
    font-size: 13.5px;
}
.att-file a {
    min-width: 0;
    overflow-wrap: anywhere;
}
.media-expired {
    display: inline-flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    padding: 8px 12px;
    max-width: min(460px, 100%);
    background: var(--bg-card);
    border: 1px dashed var(--border);
    border-radius: 8px;
    font-size: 12.5px;
    color: var(--muted);
}
.dc-embed {
    max-width: min(520px, 100%);
    background: var(--bg-card);
    border-left: 4px solid #4e5058;
    border-radius: 4px;
    padding: 10px 14px;
}
.emb-grid {
    display: flex;
    gap: 12px;
    justify-content: space-between;
}
.emb-text {
    min-width: 0;
    flex: 1;
}
.emb-provider, .emb-footer {
    font-size: 12px;
    color: var(--muted);
}
.emb-author {
    font-size: 13px;
    font-weight: 600;
    color: var(--text-strong);
    margin-top: 2px;
}
.emb-title {
    display: block;
    font-weight: 600;
    margin: 4px 0;
}
.emb-desc {
    font-size: 13.5px;
    color: var(--text);
}
.emb-fields {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
    gap: 8px 12px;
    margin-top: 8px;
}
.emb-field-name {
    font-size: 12.5px;
    font-weight: 600;
    color: var(--text-strong);
    margin-bottom: 2px;
}
.emb-field-val {
    font-size: 13px;
    color: var(--text);
}
.emb-thumb {
    width: 72px;
    height: 72px;
    object-fit: cover;
    border-radius: 6px;
    flex-shrink: 0;
}
.emb-img {
    max-width: 100%;
    max-height: 300px;
    border-radius: 6px;
    margin-top: 8px;
    display: block;
}
.invite-list {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin-top: 6px;
}
.dc-invite {
    max-width: min(340px, 100%);
    background: var(--bg-card);
    border: 1px solid var(--border);
    border-radius: 10px;
    overflow: hidden;
}
.inv-banner {
    width: 100%;
    height: 76px;
    overflow: hidden;
    background: var(--bg-code);
}
.inv-banner img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
}
.inv-body {
    padding: 12px 14px 14px;
}
.inv-head {
    display: flex;
    align-items: center;
    gap: 12px;
}
.inv-icon {
    width: 48px;
    height: 48px;
    border-radius: 14px;
    object-fit: cover;
    flex-shrink: 0;
    background: var(--bg-code);
}
.inv-icon-fb {
    display: flex;
    align-items: center;
    justify-content: center;
    font-weight: 700;
    font-size: 18px;
    color: var(--text-strong);
}
.inv-meta {
    min-width: 0;
    flex: 1;
}
.inv-name {
    font-size: 15px;
    font-weight: 700;
    color: var(--text-strong);
    line-height: 1.25;
}
.inv-stats {
    display: flex;
    flex-wrap: wrap;
    gap: 10px;
    margin-top: 3px;
    font-size: 12px;
    color: var(--muted);
}
.inv-stat {
    display: inline-flex;
    align-items: center;
    gap: 5px;
}
.inv-dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    display: inline-block;
}
.inv-dot.online { background: #23a55a; }
.inv-dot.total { background: #80848e; }
.inv-est {
    font-size: 11.5px;
    color: var(--muted);
    margin-top: 2px;
}
.inv-desc {
    margin-top: 10px;
    font-size: 13px;
    color: var(--text);
    line-height: 1.4;
}
.inv-btn {
    display: block;
    margin-top: 12px;
    padding: 8px 14px;
    border-radius: 6px;
    background: #248046;
    color: #fff;
    font-size: 13.5px;
    font-weight: 600;
    text-align: center;
    text-decoration: none;
}
.inv-btn:hover {
    background: #1a6334;
}
.rx-row {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    margin-top: 5px;
}
.rx-pill {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 2px 7px;
    background: var(--rx-bg);
    border: 1px solid var(--rx-border);
    border-radius: 8px;
    font-size: 12.5px;
    font-variant-numeric: tabular-nums;
}
.rx-emoji {
    width: 17px;
    height: 17px;
    object-fit: contain;
}
@media (max-width: 640px) {
    .topbar {
        position: static;
        padding: 10px 12px;
    }
    .controls {
        width: 100%;
    }
    .controls input, .controls select {
        flex: 1 1 140px;
        width: auto;
        min-width: 0;
        max-width: 100%;
    }
    .msg {
        padding: 2px 10px;
    }
    .msg-row {
        gap: 10px;
    }
    .gutter {
        width: 34px;
    }
    .avatar, .avatar-fallback {
        width: 34px;
        height: 34px;
        font-size: 14px;
    }
    .reply-row {
        margin-left: 8px;
    }
    .date-divider {
        margin: 14px 10px 6px;
    }
}
@media (pointer: coarse) {
    .controls input, .controls select, .controls button {
        min-block-size: 44px;
        min-inline-size: 44px;
        font-size: 14px;
    }
    .inv-btn {
        min-block-size: 44px;
        display: flex;
        align-items: center;
        justify-content: center;
    }
}
@media (prefers-reduced-motion: reduce) {
    .msg, .att-spoiler-inner, .dc-tooltip { transition: none; }
}
@media print {
    .scroll-progress, .dc-tooltip { display: none !important; }
    :root, body, body.theme-ash, body.theme-light {
        --bg: #ffffff;
        --bg-header: #ffffff;
        --bg-hover: transparent;
        --bg-card: #ffffff;
        --bg-code: #f5f5f5;
        --border: #666666;
        --rx-bg: #ffffff;
        --rx-border: #666666;
        --text: #111111;
        --text-strong: #000000;
        --muted: #444444;
        --link: #111111;
        --sys-icon: #111111;
        --mention-bg: transparent;
        --mention-fg: #111111;
        --accent: #222222;
    }
    html, body {
        background: #ffffff !important;
        color: #111111 !important;
        font-size: 11pt;
    }
    .skip-link, .controls { display: none !important; }
    .topbar {
        position: static;
        border-bottom: 1.5pt solid #333333;
        background: #ffffff !important;
        padding: 0 0 8pt;
    }
    .msg {
        content-visibility: visible !important;
        contain-intrinsic-size: none !important;
        padding: 2pt 0;
    }
    .msg-head, .dc-embed, .dc-invite, .att-img-wrap { break-inside: avoid; }
    .author, .author.role-gradient {
        background-image: none !important;
        -webkit-background-clip: border-box !important;
        background-clip: border-box !important;
        color: #000000 !important;
        filter: none !important;
    }
    a.dc-link, a.emb-title { text-decoration: underline; }
    .dc-mention {
        border: 1px dashed #666666;
        background: transparent !important;
        color: #111111 !important;
    }
    .dc-spoiler {
        background: transparent !important;
        color: #111111 !important;
        border: 1px dashed #666666;
    }
    .dc-spoiler::before {
        content: "[Spoiler] ";
        font-weight: 600;
        font-size: 0.85em;
    }
    .att-spoiler-inner {
        filter: none !important;
        pointer-events: auto !important;
    }
    .att-spoiler {
        border: 1px dashed #666666 !important;
        padding: 4pt;
    }
    .att-spoiler-label {
        position: static;
        transform: none;
        display: inline-block;
        background: transparent;
        color: #111111;
        padding: 0 0 2pt;
    }
    .dc-card {
        background: #ffffff !important;
        border: 1px solid #444444 !important;
        border-left: 3pt solid #222222 !important;
    }
    .dc-embed, .code-wrap, .dc-invite, .att-file, .rx-pill {
        background: #ffffff !important;
        border: 1px solid #444444 !important;
    }
    .dc-embed { border-left: 3pt solid #222222 !important; }
    .bot-badge {
        background: #ffffff !important;
        color: #000000 !important;
        border: 1px solid #333333;
    }
    .inv-btn {
        background: #ffffff !important;
        color: #000000 !important;
        border: 1px solid #333333;
    }
}
</style>
</head>
<body class="${initialBodyClass}" data-channel-url="${escapeHtml(channelBaseUrl)}">
<div class="scroll-progress" id="scrollProgress" aria-hidden="true"></div>
<a href="#chatRoot" class="skip-link">Skip to messages</a>
<header class="topbar">
    <div class="channel-meta">
        <h1 class="channel-title">${channelBaseUrl ? '<a class="channel-title-link" href="' + escapeHtml(channelBaseUrl) + '" target="_blank" rel="noopener noreferrer">' + escapeHtml(headingTitle) + '</a>' : escapeHtml(headingTitle)}</h1>
        <div class="channel-sub" id="metaLine" aria-live="polite">${sorted.length} messages &middot; ${escapeHtml(rangeLabel)} &middot; Captured ${escapeHtml(formatLocal24h(now.toISOString()))}</div>
    </div>
    <div class="controls">
        <input type="search" id="searchBox" placeholder="Filter messages..." aria-label="Filter messages">
        <select id="authorFilter" aria-label="Filter by participant">${authorOptions}</select>
        <button type="button" id="layoutBtn">${initialLayoutLabel}</button>
        <button type="button" id="themeBtn">Theme: Onyx</button>
    </div>
</header>
<main class="chat" id="chatRoot" tabindex="-1">
${rows.join('\n')}
</main>
<div class="dc-tooltip" id="dcTooltip" role="tooltip"></div>
<script id="dc-author-meta" type="application/json">${safeAuthorMetaJson}</script>
<script>${HTML_VIEWER_SCRIPT}</script>
</body>
</html>`;
    }

    function triggerDownload(content, fileName, mimeType) {
        const blob = new Blob([content], { type: mimeType });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = fileName;
        document.body.appendChild(a);
        a.click();
        a.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 60000);
    }

    function exportJsonlFile() {
        if (state.capturing || state.messages.size === 0) {
            scanVisibleMessages();
        }
        if (state.messages.size === 0) {
            showToast('No messages found on screen. Open a DM or channel first.', true);
            return;
        }
        const jsonl = buildJsonlTranscript();
        const stamp = formatFileStamp(new Date());
        const slug = toSafeSlug(state.channelTitle || getChannelLabel());
        const fileName = stamp + '_' + slug + '.jsonl';
        triggerDownload(jsonl, fileName, 'application/x-ndjson;charset=utf-8');
        showToast('Downloaded ' + fileName + ' (' + state.messages.size + ' msgs).');
    }

    function exportMarkdownFile() {
        if (state.capturing || state.messages.size === 0) {
            scanVisibleMessages();
        }
        if (state.messages.size === 0) {
            showToast('No messages found on screen. Open a DM or channel first.', true);
            return;
        }
        const md = buildMarkdownTranscript();
        const stamp = formatFileStamp(new Date());
        const slug = toSafeSlug(state.channelTitle || getChannelLabel());
        const fileName = stamp + '_' + slug + '.md';
        triggerDownload(md, fileName, 'text/markdown;charset=utf-8');
        showToast('Downloaded ' + fileName + ' (' + state.messages.size + ' msgs).');
    }

    function exportHtmlFile() {
        if (state.capturing || state.messages.size === 0) {
            scanVisibleMessages();
        }
        if (state.messages.size === 0) {
            showToast('No messages found on screen. Open a DM or channel first.', true);
            return;
        }
        const html = buildHtmlArchive();
        const stamp = formatFileStamp(new Date());
        const slug = toSafeSlug(state.channelTitle || getChannelLabel());
        const fileName = stamp + '_' + slug + '.html';
        triggerDownload(html, fileName, 'text/html;charset=utf-8');
        showToast('Downloaded ' + fileName + ' (' + state.messages.size + ' msgs).');
    }

    async function writeTextToDir(dirHandle, fileName, content) {
        const fileHandle = await dirHandle.getFileHandle(fileName, { create: true });
        const writable = await fileHandle.createWritable();
        try {
            await writable.write(content);
            await writable.close();
        } catch (err) {
            try {
                await writable.abort();
            } catch {
                // Ignore abort cleanup error
            }
            throw err;
        }
    }

    async function chooseDropFolder() {
        if (typeof window.showDirectoryPicker !== 'function') {
            showToast('Direct folder drop requires Chrome, Edge, or Brave. Use Download .jsonl/.md/.html instead.', true);
            return null;
        }
        try {
            const handle = await window.showDirectoryPicker({
                id: 'discord-dom-capture-drop',
                mode: 'readwrite'
            });
            state.dropDirHandle = handle;
            await saveDropDirHandle(handle);
            updateHud();
            showToast('Drop folder set to "' + handle.name + '".');
            return handle;
        } catch (err) {
            if (err && err.name === 'AbortError') {
                showToast('Folder selection cancelled.');
            } else if (err && (err.name === 'SecurityError' || err.name === 'NotAllowedError')) {
                showToast('Browser blocked that system folder. Pick a subfolder like Discord_Captures.', true);
            } else {
                showToast('Could not open folder picker: ' + (err && err.message ? err.message : 'unknown error'), true);
            }
            return null;
        }
    }

    function finalizeDropSnapshotAndReset() {
        state.lastCompletedSnapshot = {
            channelTitle: state.channelTitle || getChannelLabel(),
            channelUrl: state.capturedChannelUrl || state.channelUrl || location.href,
            messages: new Map(state.messages)
        };
        if (state.autoResetAfterDrop) {
            stopCapturing(true);
            clearBuffer(true);
            setMenuOpen(false);
        }
    }

    function triggerDropBrowserDownloads(archiveBase) {
        const jsonl = buildJsonlTranscript();
        triggerDownload(jsonl, archiveBase + '.jsonl', 'application/x-ndjson;charset=utf-8');
        const formats = ['JSONL'];
        if (state.includeMdOnDrop) {
            const md = buildMarkdownTranscript();
            triggerDownload(md, archiveBase + '.md', 'text/markdown;charset=utf-8');
            formats.push('MD');
        }
        if (state.includeHtmlOnDrop) {
            const html = buildHtmlArchive();
            triggerDownload(html, archiveBase + '.html', 'text/html;charset=utf-8');
            formats.push('HTML');
        }
        return formats;
    }

    async function dropToFolder() {
        if (state.dropping) {
            showToast('Drop already in progress...', false);
            return;
        }
        if (state.capturing || state.messages.size === 0) {
            scanVisibleMessages();
        }
        if (state.messages.size === 0) {
            showToast('No messages found on screen. Open a DM or channel first.', true);
            return;
        }

        const count = state.messages.size;
        const stamp = formatFileStamp(new Date());
        const slug = toSafeSlug(state.channelTitle || getChannelLabel());
        const archiveBase = stamp + '_' + slug;

        if (typeof window.showDirectoryPicker !== 'function') {
            const formats = triggerDropBrowserDownloads(archiveBase);
            finalizeDropSnapshotAndReset();
            updateHud();
            showToast(
                'Direct folder drop needs Chrome/Edge; downloaded ' + count + ' msgs (' + formats.join(' + ') + ').' +
                (state.autoResetAfterDrop ? ' Buffer cleared.' : '')
            );
            return;
        }

        state.dropping = true;
        updateHud();
        let wrotePrimary = false;
        let currentStage = archiveBase + '.jsonl';

        try {
            let dirHandle = state.dropDirHandle;
            if (!dirHandle) {
                dirHandle = await loadSavedDropDirHandle();
                state.dropDirHandle = dirHandle;
            }
            if (!dirHandle) {
                dirHandle = await chooseDropFolder();
                if (!dirHandle) {
                    return;
                }
            }

            let perm = await dirHandle.queryPermission({ mode: 'readwrite' });
            if (perm !== 'granted') {
                perm = await dirHandle.requestPermission({ mode: 'readwrite' });
            }
            if (perm !== 'granted') {
                const formats = triggerDropBrowserDownloads(archiveBase);
                finalizeDropSnapshotAndReset();
                updateHud();
                showToast(
                    'Folder write permission denied; downloaded ' + count + ' msgs (' + formats.join(' + ') + ') instead.' +
                    (state.autoResetAfterDrop ? ' Buffer cleared.' : ''),
                    true
                );
                return;
            }

            currentStage = archiveBase + '.jsonl';
            const jsonl = buildJsonlTranscript();
            await writeTextToDir(dirHandle, archiveBase + '.jsonl', jsonl);
            wrotePrimary = true;

            const formats = ['JSONL'];
            if (state.includeMdOnDrop) {
                currentStage = archiveBase + '.md';
                const md = buildMarkdownTranscript();
                await writeTextToDir(dirHandle, archiveBase + '.md', md);
                formats.push('MD');
            }
            if (state.includeHtmlOnDrop) {
                currentStage = archiveBase + '.html';
                const html = buildHtmlArchive();
                await writeTextToDir(dirHandle, archiveBase + '.html', html);
                formats.push('HTML');
            }

            finalizeDropSnapshotAndReset();
            updateHud();
            showToast(
                'Dropped ' + count + ' msgs to "' + dirHandle.name + '" (' + formats.join(' + ') + ').' +
                (state.autoResetAfterDrop ? ' Buffer cleared.' : '')
            );
        } catch (err) {
            if (err && (err.name === 'NotFoundError' || err.name === 'InvalidStateError' || err.name === 'TypeError')) {
                await clearSavedDropDirHandle();
                showToast(
                    (wrotePrimary ? 'JSONL written, but saved drop folder handle became invalid during ' + currentStage + '. ' : 'Saved drop folder handle is invalid or missing. ') +
                    'Click Drop again to pick a new one.',
                    true
                );
            } else if (err && (err.name === 'NotAllowedError' || err.name === 'SecurityError')) {
                if (!wrotePrimary) {
                    const formats = triggerDropBrowserDownloads(archiveBase);
                    finalizeDropSnapshotAndReset();
                    updateHud();
                    showToast(
                        'Folder access blocked or expired; downloaded ' + count + ' msgs (' + formats.join(' + ') + ') instead.' +
                        (state.autoResetAfterDrop ? ' Buffer cleared.' : ''),
                        true
                    );
                } else {
                    showToast(
                        'JSONL saved, but ' + currentStage + ' write permission was revoked. Re-pick Drop Folder in the menu or use Download .jsonl/.md/.html.',
                        true
                    );
                }
            } else if (err && err.name === 'AbortError') {
                showToast('Drop cancelled.');
            } else {
                const prefix = wrotePrimary ? 'JSONL written, but ' + currentStage + ' failed: ' : 'Drop failed: ';
                showToast(prefix + (err && err.message ? err.message : 'write error'), true);
            }
        } finally {
            state.dropping = false;
            updateHud();
        }
    }

    async function copyMarkdownToClipboard() {
        if (state.capturing || state.messages.size === 0) {
            scanVisibleMessages();
        }
        if (state.messages.size === 0) {
            showToast('No messages found on screen. Open a DM or channel first.', true);
            return;
        }

        const md = buildMarkdownTranscript();
        try {
            await navigator.clipboard.writeText(md);
            showToast('Copied ' + state.messages.size + ' messages as Markdown.');
        } catch {
            showToast('Clipboard blocked by browser focus. Click inside Discord and retry.', true);
        }
    }

    // --- Shadow DOM Compact Auto-Collapsing Top-Bar Pill HUD ---
    const host = document.createElement('div');
    host.id = 'discord-dom-capture-host';
    host.dataset.version = SCRIPT_VERSION;
    host.style.position = 'fixed';
    host.style.top = '3px';
    host.style.right = '92px';
    host.style.zIndex = '2147483640';
    host.style.pointerEvents = 'auto';

    function applyClampedDockPos(pos) {
        if (!pos || typeof pos.top !== 'number' || typeof pos.left !== 'number') {
            return;
        }
        const clampedTop = Math.max(2, Math.min(window.innerHeight - 36, pos.top));
        const clampedLeft = Math.max(8, Math.min(window.innerWidth - 140, pos.left));
        host.style.top = Math.round(clampedTop) + 'px';
        host.style.left = Math.round(clampedLeft) + 'px';
        host.style.right = 'auto';
    }

    function resetDockPosition() {
        host.style.top = '3px';
        host.style.right = '92px';
        host.style.left = 'auto';
        saveHudPos(null);
    }

    try {
        if (window.localStorage) {
            const savedPos = JSON.parse(window.localStorage.getItem(STORAGE_POS_KEY) || 'null');
            if (savedPos && typeof savedPos.top === 'number' && typeof savedPos.left === 'number') {
                state.customPos = { top: savedPos.top, left: savedPos.left };
                applyClampedDockPos(state.customPos);
            }
        }
    } catch {
        // Discord strips window.localStorage; IndexedDB hydration runs below
    }

    const shadow = host.attachShadow({ mode: 'open' });

    shadow.innerHTML = `
        <style>
            :host {
                --bg: oklch(0.18 0.012 260);
                --bg-elev: oklch(0.24 0.014 260);
                --bg-hover: oklch(0.30 0.016 260);
                --border: oklch(0.34 0.014 260);
                --text: oklch(0.93 0.008 260);
                --muted: oklch(0.73 0.012 260);
                --accent: oklch(0.72 0.16 155);
                --accent-bg: oklch(0.27 0.06 155);
                --danger: oklch(0.70 0.17 25);
                color-scheme: dark;
                font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
                font-size: 11.5px;
                color: var(--text);
            }
            * {
                box-sizing: border-box;
                user-select: none;
            }
            .wrap {
                position: relative;
                display: flex;
                flex-direction: column;
                align-items: flex-end;
            }
            .bar {
                display: inline-flex;
                align-items: center;
                gap: 4px;
                min-block-size: 28px;
                padding: 2px 5px 2px 7px;
                background: var(--bg);
                border: 1px solid var(--border);
                border-radius: 7px;
                box-shadow: 0 2px 10px oklch(0.06 0.01 260 / 0.45);
            }
            .bar.collapsed .active-only {
                display: none;
            }
            .grip {
                display: inline-flex;
                align-items: center;
                gap: 5px;
                cursor: grab;
                padding: 2px 3px 2px 1px;
                border-radius: 4px;
            }
            .grip:active {
                cursor: grabbing;
            }
            .grip:focus-visible {
                outline: 2px solid var(--accent);
                outline-offset: 1px;
            }
            .dot {
                width: 7px;
                height: 7px;
                border-radius: 50%;
                background: var(--muted);
                flex-shrink: 0;
            }
            .dot.live {
                background: var(--accent);
                box-shadow: 0 0 0 3px oklch(0.72 0.16 155 / 0.28);
            }
            .count {
                font-variant-numeric: tabular-nums;
                font-size: 11px;
                font-weight: 600;
                color: var(--text);
                min-width: 14px;
                text-align: right;
            }
            .sep {
                width: 1px;
                height: 14px;
                background: var(--border);
                margin: 0 1px;
            }
            button {
                appearance: none;
                background: transparent;
                color: var(--text);
                border: 1px solid transparent;
                border-radius: 5px;
                min-block-size: 24px;
                padding: 0 7px;
                font-size: 11.5px;
                font-weight: 500;
                cursor: pointer;
                display: inline-flex;
                align-items: center;
                justify-content: center;
                gap: 4px;
                white-space: nowrap;
                transition: background-color 110ms ease-out, border-color 110ms ease-out;
            }
            button:hover:not(:disabled):not([aria-disabled="true"]) {
                background: var(--bg-hover);
                border-color: oklch(0.42 0.016 260);
            }
            button:focus-visible {
                outline: 2px solid var(--accent);
                outline-offset: 1px;
            }
            button:disabled,
            button[aria-disabled="true"] {
                opacity: 0.45;
                cursor: not-allowed;
            }
            button.primary {
                background: var(--bg-elev);
                border-color: var(--border);
            }
            button.primary.live {
                background: var(--accent-bg);
                border-color: var(--accent);
                color: oklch(0.95 0.03 155);
            }
            button.menu-btn {
                padding: 0 5px;
                min-inline-size: 24px;
            }
            .menu {
                position: absolute;
                top: 32px;
                right: 0;
                z-index: 10;
                min-width: 248px;
                max-width: calc(100vw - 16px);
                background: var(--bg);
                border: 1px solid var(--border);
                border-radius: 8px;
                padding: 6px;
                display: none;
                flex-direction: column;
                gap: 3px;
                pointer-events: none;
                box-shadow: 0 8px 22px oklch(0.06 0.01 260 / 0.6);
            }
            .menu.open {
                display: flex;
                pointer-events: auto;
            }
            .menu.open ~ .toast {
                display: none;
            }
            .menu button {
                width: 100%;
                min-block-size: 28px;
                justify-content: space-between;
                padding: 0 8px;
            }
            .kbd {
                font-size: 10px;
                color: var(--muted);
                font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
            }
            .folder-tag {
                font-size: 10px;
                color: var(--accent);
                max-width: 100px;
                overflow: hidden;
                text-overflow: ellipsis;
                white-space: nowrap;
            }
            .menu-sep {
                height: 1px;
                background: oklch(0.28 0.012 260);
                margin: 2px 0;
            }
            .check-row {
                display: flex;
                align-items: center;
                gap: 7px;
                min-block-size: 26px;
                padding: 4px 8px;
                border-radius: 5px;
                font-size: 11.5px;
                color: var(--text);
                cursor: pointer;
            }
            .check-row:hover {
                background: var(--bg-elev);
            }
            .check-row:has(input:focus-visible) {
                background: var(--bg-elev);
                outline: 2px solid var(--accent);
                outline-offset: -1px;
            }
            .check-row input {
                margin: 0;
                accent-color: var(--accent);
            }
            .check-row input:focus-visible {
                outline: 2px solid var(--accent);
                outline-offset: 2px;
            }
            .toast {
                margin-top: 6px;
                max-width: 330px;
                font-size: 11px;
                line-height: 1.35;
                color: var(--text);
                background: var(--bg);
                border: 1px solid var(--border);
                border-left: 2px solid var(--accent);
                border-radius: 6px;
                padding: 5px 8px;
                pointer-events: none;
                box-shadow: 0 6px 16px oklch(0.05 0.01 260 / 0.55);
                display: none;
            }
            .toast.show {
                display: block;
            }
            .toast.err {
                border-left-color: var(--danger);
            }
            .tooltip {
                position: fixed;
                z-index: 2147483645;
                background: oklch(0.14 0.012 260);
                color: var(--text);
                border: 1px solid var(--border);
                border-radius: 6px;
                padding: 5px 8px;
                font-size: 11px;
                line-height: 1.35;
                max-width: 260px;
                box-shadow: 0 6px 16px oklch(0.05 0.01 260 / 0.6);
                opacity: 0;
                visibility: hidden;
                pointer-events: none;
                transform: scale(0.97);
                transition: opacity 130ms ease-out, transform 130ms ease-out;
            }
            .tooltip.open {
                opacity: 1;
                visibility: visible;
                pointer-events: auto;
                transform: scale(1);
            }
            .tooltip.instant {
                transition: none;
            }
            @media (pointer: coarse) {
                .bar {
                    min-block-size: 46px;
                }
                button, .menu button {
                    min-block-size: 44px;
                    min-inline-size: 44px;
                }
                .menu {
                    top: 50px;
                }
                .check-row {
                    min-block-size: 44px;
                }
            }
            @media (prefers-reduced-motion: reduce) {
                button, .tooltip {
                    transition: none;
                }
            }
        </style>
        <div class="wrap" role="region" aria-label="Discord DOM Capture">
            <div class="bar collapsed" id="pillBar" role="toolbar" aria-label="Capture controls">
                <div class="grip" id="dragHandle" tabindex="0" role="button" aria-label="Drag capture toolbar or press Enter to reset position" data-tip="Discord DOM Capture (drag to move, double-click or press Enter to snap back to top bar)">
                    <span class="dot" id="statusDot" aria-hidden="true"></span>
                    <span class="count active-only" id="countBadge">0</span>
                </div>
                <span class="sep active-only" aria-hidden="true"></span>
                <button type="button" class="primary" id="toggleBtn" data-tip="Start or pause live DOM scroll capture (Alt+Shift+R)">Start</button>
                <button type="button" class="active-only" id="dropBtn" data-tip="Write timestamped .jsonl archive (+ optional .md/.html) to your chosen folder (Alt+Shift+D)">Drop</button>
                <button type="button" class="active-only" id="htmlBtn" data-tip="Download true-to-Discord offline HTML archive (Alt+Shift+H)">HTML</button>
                <button type="button" class="active-only" id="copyBtn" data-tip="Copy sorted Markdown transcript to clipboard (Alt+Shift+C)">Copy</button>
                <button type="button" class="menu-btn" id="menuBtn" aria-haspopup="true" aria-expanded="false" aria-label="Capture options" data-tip="Options: Drop Folder, Download .jsonl/.md/.html, Restore Last, Preferences (Alt+Shift+M)">&#9662;</button>
            </div>
            <div class="menu" id="menuPanel" role="menu" aria-label="Capture options">
                <button type="button" id="folderBtn" role="menuitem" data-tip="Pick or change the target folder for 1-click Drop">
                    <span>Drop Folder</span><span class="folder-tag" id="folderTag">Not set</span>
                </button>
                <button type="button" id="saveJsonlBtn" role="menuitem" data-tip="Download structured NDJSON (.jsonl) transcript with message metadata and raw attachment URLs (Alt+Shift+J)">
                    <span>Download .jsonl</span><span class="kbd">Alt+Shift+J</span>
                </button>
                <button type="button" id="saveMdBtn" role="menuitem" data-tip="Download AI-ready Markdown transcript as a .md file (Alt+Shift+E)">
                    <span>Download .md</span><span class="kbd">Alt+Shift+E</span>
                </button>
                <button type="button" id="saveHtmlBtn" role="menuitem" data-tip="Download true-to-Discord offline HTML archive with search and theme toggle (Alt+Shift+H)">
                    <span>Download .html</span><span class="kbd">Alt+Shift+H</span>
                </button>
                <button type="button" id="restoreBtn" role="menuitem" data-tip="Restore your most recently dropped capture so you can also export HTML or copy it">
                    <span>Restore Last Drop</span>
                </button>
                <div class="menu-sep" role="separator"></div>
                <button type="button" id="snapBtn" role="menuitem" data-tip="Capture only messages currently visible on screen (Alt+Shift+S)">
                    <span>Snap View</span><span class="kbd">Alt+Shift+S</span>
                </button>
                <button type="button" id="clearBtn" role="menuitem" data-tip="Clear buffered messages (Alt+Shift+X)">
                    <span>Clear Buffer</span><span class="kbd">Alt+Shift+X</span>
                </button>
                <button type="button" id="resetPosBtn" role="menuitem" data-tip="Snap toolbar back to Discord's top bar">
                    <span>Reset Position</span>
                </button>
                <div class="menu-sep" role="separator"></div>
                <label class="check-row" data-tip="Automatically pause capture, clear the buffer, and collapse the pill after Drop completes">
                    <input type="checkbox" id="autoResetToggle" />
                    <span>Auto-reset after Drop</span>
                </label>
                <label class="check-row" data-tip="Also write a timestamped .md archive alongside .jsonl when clicking Drop">
                    <input type="checkbox" id="includeMdToggle" />
                    <span>Include Markdown on Drop</span>
                </label>
                <label class="check-row" data-tip="Also write a timestamped .html archive alongside .jsonl when clicking Drop">
                    <input type="checkbox" id="includeHtmlToggle" />
                    <span>Include HTML on Drop</span>
                </label>
                <label class="check-row" data-tip="Automatically redact API keys, passwords, webhooks, and Discord tokens in text fields before export (signed attachment URLs stay intact)">
                    <input type="checkbox" id="redactToggle" />
                    <span>Redact secrets</span>
                </label>
            </div>
            <div class="toast" id="toast" role="status" aria-live="polite"></div>
        </div>
        <div class="tooltip" id="tooltip" role="tooltip"></div>
    `;

    const pillBar = shadow.getElementById('pillBar');
    const dragHandle = shadow.getElementById('dragHandle');
    const statusDot = shadow.getElementById('statusDot');
    const countBadge = shadow.getElementById('countBadge');
    const toggleBtn = shadow.getElementById('toggleBtn');
    const dropBtn = shadow.getElementById('dropBtn');
    const htmlBtn = shadow.getElementById('htmlBtn');
    const copyBtn = shadow.getElementById('copyBtn');
    const menuBtn = shadow.getElementById('menuBtn');
    const menuPanel = shadow.getElementById('menuPanel');
    const folderBtn = shadow.getElementById('folderBtn');
    const folderTag = shadow.getElementById('folderTag');
    const saveJsonlBtn = shadow.getElementById('saveJsonlBtn');
    const saveMdBtn = shadow.getElementById('saveMdBtn');
    const saveHtmlBtn = shadow.getElementById('saveHtmlBtn');
    const restoreBtn = shadow.getElementById('restoreBtn');
    const snapBtn = shadow.getElementById('snapBtn');
    const clearBtn = shadow.getElementById('clearBtn');
    const resetPosBtn = shadow.getElementById('resetPosBtn');
    const autoResetToggle = shadow.getElementById('autoResetToggle');
    const includeMdToggle = shadow.getElementById('includeMdToggle');
    const includeHtmlToggle = shadow.getElementById('includeHtmlToggle');
    const redactToggle = shadow.getElementById('redactToggle');
    const toastEl = shadow.getElementById('toast');
    const tooltipEl = shadow.getElementById('tooltip');

    function syncCheckboxControlsFromState() {
        autoResetToggle.checked = Boolean(state.autoResetAfterDrop);
        includeMdToggle.checked = Boolean(state.includeMdOnDrop);
        includeHtmlToggle.checked = Boolean(state.includeHtmlOnDrop);
        redactToggle.checked = Boolean(state.redactSecrets);
    }
    syncCheckboxControlsFromState();

    let waitingForBody = false;
    function ensureHudMounted() {
        if (!document.body) {
            if (!waitingForBody) {
                waitingForBody = true;
                document.addEventListener('DOMContentLoaded', () => {
                    waitingForBody = false;
                    ensureHudMounted();
                }, { once: true });
            }
            return false;
        }
        const onChannel = isChannelRoute(location.pathname);
        host.style.display = onChannel ? '' : 'none';
        if (!host.isConnected) {
            document.body.appendChild(host);
        }
        if (!onChannel) {
            hideTooltip();
            if (state.menuOpen) {
                setMenuOpen(false);
            }
        }
        return onChannel;
    }

    function showToast(msg, isError) {
        toastEl.textContent = msg;
        toastEl.classList.toggle('err', Boolean(isError));
        toastEl.classList.add('show');
        if (state.toastTimer) {
            clearTimeout(state.toastTimer);
        }
        state.toastTimer = window.setTimeout(() => {
            toastEl.classList.remove('show');
        }, 4200);
    }

    function setMenuOpen(open, restoreFocus) {
        state.menuOpen = Boolean(open);
        if (state.menuOpen) {
            const barRect = pillBar.getBoundingClientRect();
            if (barRect.right < 264) {
                menuPanel.style.left = '0';
                menuPanel.style.right = 'auto';
            } else {
                menuPanel.style.right = '0';
                menuPanel.style.left = 'auto';
            }
        }
        menuPanel.classList.toggle('open', state.menuOpen);
        menuBtn.setAttribute('aria-expanded', state.menuOpen ? 'true' : 'false');
        if (state.menuOpen) {
            const firstItem = menuPanel.querySelector('[role="menuitem"]:not([aria-disabled="true"])');
            if (firstItem) {
                firstItem.focus();
            }
        } else if (restoreFocus) {
            suppressNextFocusTip = true;
            menuBtn.focus();
            suppressNextFocusTip = false;
        }
    }

    function updateHud() {
        const count = state.messages.size;
        const isActive = state.capturing || count > 0;
        const hasFsApi = typeof window.showDirectoryPicker === 'function';
        pillBar.classList.toggle('collapsed', !isActive);

        countBadge.textContent = String(count);
        statusDot.classList.toggle('live', state.capturing);
        toggleBtn.classList.toggle('live', state.capturing);
        toggleBtn.textContent = state.capturing ? 'Pause' : 'Start';

        dropBtn.setAttribute('aria-disabled', state.dropping ? 'true' : 'false');
        clearBtn.setAttribute('aria-disabled', count === 0 ? 'true' : 'false');
        clearBtn.setAttribute(
            'data-tip',
            count === 0 ? 'Buffer is empty; start capture or snap view first' : 'Clear buffered messages (Alt+Shift+X)'
        );

        const hasSnap = Boolean(state.lastCompletedSnapshot && state.lastCompletedSnapshot.messages.size > 0);
        restoreBtn.setAttribute('aria-disabled', !hasSnap ? 'true' : 'false');
        restoreBtn.setAttribute(
            'data-tip',
            hasSnap
                ? 'Restore ' + state.lastCompletedSnapshot.messages.size + ' msgs from "' + state.lastCompletedSnapshot.channelTitle + '"'
                : 'Available after a Drop auto-reset so you can also export HTML or Copy'
        );

        const extraFormats = [];
        const suffixParts = [];
        if (state.includeHtmlOnDrop) {
            extraFormats.push('.html');
            suffixParts.push('HTML');
        }
        if (state.includeMdOnDrop) {
            extraFormats.push('.md');
            suffixParts.push('MD');
        }
        const extraLabel = extraFormats.length ? (' + ' + extraFormats.join(' + ')) : '';
        dropBtn.textContent = suffixParts.length ? ('Drop +' + suffixParts.join('+')) : 'Drop';

        if (!hasFsApi) {
            folderTag.textContent = 'Chrome/Edge';
            folderBtn.setAttribute('data-tip', 'Direct folder drop requires Chrome, Edge, or Brave; Drop falls back to browser downloads');
            dropBtn.setAttribute('data-tip', 'Download .jsonl' + extraLabel + ' via browser downloads (Alt+Shift+D)');
        } else if (state.dropDirHandle && state.dropDirHandle.name) {
            const folderName = state.dropDirHandle.name;
            folderTag.textContent = folderName;
            dropBtn.setAttribute(
                'data-tip',
                'Write timestamped .jsonl' + extraLabel + ' into "' + folderName + '" (Alt+Shift+D)'
            );
        } else {
            folderTag.textContent = 'Not set';
            dropBtn.setAttribute(
                'data-tip',
                'Pick your drop folder once, then write timestamped .jsonl' + extraLabel + ' in 1 click (Alt+Shift+D)'
            );
        }
    }

    initLinkCache();
    hydratePrefsFromIdb(() => {
        syncCheckboxControlsFromState();
        updateHud();
    });
    hydrateHudPosFromIdb(applyClampedDockPos);
    loadSavedDropDirHandle().then((handle) => {
        if (handle) {
            state.dropDirHandle = handle;
            updateHud();
        }
    });

    // --- Accessible WCAG 1.4.13 Custom Tooltip Engine ---
    function positionTooltip(target) {
        const rect = target.getBoundingClientRect();
        tooltipEl.style.left = '0px';
        tooltipEl.style.top = '0px';
        const tipRect = tooltipEl.getBoundingClientRect();
        let left;
        let top;
        if (menuPanel.contains(target)) {
            const menuRect = menuPanel.getBoundingClientRect();
            const spaceLeft = menuRect.left - 8;
            const spaceRight = window.innerWidth - menuRect.right - 8;
            if (spaceLeft >= tipRect.width + 8 || spaceLeft >= spaceRight) {
                left = menuRect.left - tipRect.width - 8;
            } else {
                left = menuRect.right + 8;
            }
            top = rect.top + (rect.height - tipRect.height) / 2;
        } else {
            left = rect.left + (rect.width - tipRect.width) / 2;
            top = rect.bottom + 8;
            if (top + tipRect.height > window.innerHeight - 8) {
                top = rect.top - tipRect.height - 8;
            }
        }
        left = Math.max(8, Math.min(window.innerWidth - tipRect.width - 8, left));
        top = Math.max(8, Math.min(window.innerHeight - tipRect.height - 8, top));
        tooltipEl.style.left = Math.round(left) + 'px';
        tooltipEl.style.top = Math.round(top) + 'px';
    }

    let tooltipHideTimer = null;
    function hideTooltip() {
        if (state.tooltipShowTimer) {
            clearTimeout(state.tooltipShowTimer);
            state.tooltipShowTimer = null;
        }
        if (tooltipHideTimer) {
            clearTimeout(tooltipHideTimer);
            tooltipHideTimer = null;
        }
        if (state.lastActiveTooltipTarget) {
            state.lastActiveTooltipTarget.removeAttribute('aria-describedby');
            state.lastActiveTooltipTarget = null;
        }
        tooltipEl.classList.remove('open', 'instant');
    }

    function openTooltip(target, instant) {
        if (tooltipHideTimer) {
            clearTimeout(tooltipHideTimer);
            tooltipHideTimer = null;
        }
        const text = target.getAttribute('data-tip');
        if (!text) {
            return;
        }
        if (state.lastActiveTooltipTarget && state.lastActiveTooltipTarget !== target) {
            state.lastActiveTooltipTarget.removeAttribute('aria-describedby');
        }
        tooltipEl.textContent = text;
        tooltipEl.classList.toggle('instant', Boolean(instant));
        positionTooltip(target);
        tooltipEl.classList.add('open');
        const descTarget = (target.tagName === 'LABEL' && target.control) ? target.control : target;
        descTarget.setAttribute('aria-describedby', 'tooltip');
        state.lastActiveTooltipTarget = descTarget;
        state.tooltipOpenSince = Date.now();
    }

    let hoverOverTooltip = false;
    let suppressNextFocusTip = false;
    tooltipEl.addEventListener('pointerenter', () => {
        hoverOverTooltip = true;
        if (tooltipHideTimer) {
            clearTimeout(tooltipHideTimer);
            tooltipHideTimer = null;
        }
    });
    tooltipEl.addEventListener('pointerleave', () => {
        hoverOverTooltip = false;
        hideTooltip();
    });

    const tipTargets = shadow.querySelectorAll('[data-tip]');
    for (const el of tipTargets) {
        el.addEventListener('pointerenter', () => {
            if (state.tooltipShowTimer) {
                clearTimeout(state.tooltipShowTimer);
            }
            if (tooltipHideTimer) {
                clearTimeout(tooltipHideTimer);
                tooltipHideTimer = null;
            }
            const recentlyOpen = Date.now() - state.tooltipOpenSince < 300;
            if (recentlyOpen) {
                openTooltip(el, true);
            } else {
                state.tooltipShowTimer = window.setTimeout(() => openTooltip(el, false), 280);
            }
        });
        el.addEventListener('pointerleave', () => {
            if (state.tooltipShowTimer) {
                clearTimeout(state.tooltipShowTimer);
                state.tooltipShowTimer = null;
            }
            if (tooltipHideTimer) {
                clearTimeout(tooltipHideTimer);
            }
            tooltipHideTimer = window.setTimeout(() => {
                tooltipHideTimer = null;
                if (!hoverOverTooltip) {
                    hideTooltip();
                }
            }, 140);
        });
        el.addEventListener('focusin', () => {
            if (suppressNextFocusTip) {
                return;
            }
            openTooltip(el, true);
        });
        el.addEventListener('focusout', (e) => {
            if (e.relatedTarget && el.contains(e.relatedTarget)) {
                return;
            }
            hideTooltip();
        });
    }

    // Menu keyboard navigation (ArrowUp/ArrowDown/Home/End)
    menuPanel.addEventListener('keydown', (e) => {
        if (!state.menuOpen) {
            return;
        }
        const items = Array.from(menuPanel.querySelectorAll('[role="menuitem"], input[type="checkbox"]'));
        if (!items.length) {
            return;
        }
        const idx = items.indexOf(shadow.activeElement);
        if (e.key === 'ArrowDown') {
            e.preventDefault();
            items[(idx + 1 + items.length) % items.length].focus();
        } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            items[(idx - 1 + items.length) % items.length].focus();
        } else if (e.key === 'Home') {
            e.preventDefault();
            items[0].focus();
        } else if (e.key === 'End') {
            e.preventDefault();
            items[items.length - 1].focus();
        }
    });

    function runSnapView() {
        const currentBase = getChannelBaseUrl(location.href);
        if (state.messages.size > 0 && state.capturedChannelUrl && currentBase && currentBase !== getChannelBaseUrl(state.capturedChannelUrl)) {
            showToast('Buffer holds ' + state.messages.size + ' msgs from "' + state.channelTitle + '". Export or Clear Buffer before snapping a different channel.', true);
            return;
        }
        harvestDomLinks(true);
        const n = scanVisibleMessages();
        showToast('Snapped view (+' + n + ' new, ' + state.messages.size + ' total).');
    }

    window.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
            hideTooltip();
            if (state.menuOpen) {
                setMenuOpen(false, true);
            }
            return;
        }
        if (!e.altKey || !e.shiftKey || e.ctrlKey || e.metaKey) {
            return;
        }
        if (!isChannelRoute(location.pathname)) {
            return;
        }
        const k = e.key.toUpperCase();
        if (k === 'R') {
            e.preventDefault();
            toggleCapturing();
        } else if (k === 'D') {
            e.preventDefault();
            dropToFolder();
        } else if (k === 'H') {
            e.preventDefault();
            exportHtmlFile();
        } else if (k === 'S') {
            e.preventDefault();
            runSnapView();
        } else if (k === 'C') {
            e.preventDefault();
            copyMarkdownToClipboard();
        } else if (k === 'J') {
            e.preventDefault();
            exportJsonlFile();
        } else if (k === 'E') {
            e.preventDefault();
            exportMarkdownFile();
        } else if (k === 'X') {
            e.preventDefault();
            clearBuffer();
        } else if (k === 'M') {
            e.preventDefault();
            setMenuOpen(!state.menuOpen, state.menuOpen);
        }
    });

    window.addEventListener('pointerdown', (e) => {
        if (!state.menuOpen) {
            return;
        }
        if (!host.contains(e.target)) {
            setMenuOpen(false);
        }
    });

    // --- Dragging the Pill (+ Keyboard Reset) ---
    let dragging = false;
    let dragOffsetX = 0;
    let dragOffsetY = 0;
    dragHandle.addEventListener('dblclick', () => {
        resetDockPosition();
        showToast('Reset toolbar to top bar.');
    });
    dragHandle.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
            e.preventDefault();
            resetDockPosition();
            showToast('Reset toolbar to top bar.');
        } else if (e.key === ' ') {
            e.preventDefault();
        }
    });
    dragHandle.addEventListener('keyup', (e) => {
        if (e.key === ' ') {
            resetDockPosition();
            showToast('Reset toolbar to top bar.');
        }
    });
    dragHandle.addEventListener('pointerdown', (e) => {
        dragging = true;
        const rect = host.getBoundingClientRect();
        dragOffsetX = e.clientX - rect.left;
        dragOffsetY = e.clientY - rect.top;
        dragHandle.setPointerCapture(e.pointerId);
    });
    dragHandle.addEventListener('pointermove', (e) => {
        if (!dragging) {
            return;
        }
        const left = Math.max(8, Math.min(window.innerWidth - 120, e.clientX - dragOffsetX));
        const top = Math.max(2, Math.min(window.innerHeight - 36, e.clientY - dragOffsetY));
        host.style.left = Math.round(left) + 'px';
        host.style.top = Math.round(top) + 'px';
        host.style.right = 'auto';
    });
    function finishPillDrag(e, commitPos) {
        if (!dragging) {
            return;
        }
        dragging = false;
        try {
            if (e && typeof e.pointerId === 'number' && dragHandle.hasPointerCapture && dragHandle.hasPointerCapture(e.pointerId)) {
                dragHandle.releasePointerCapture(e.pointerId);
            }
        } catch {
            // Ignore pointer release errors
        }
        if (commitPos) {
            const rect = host.getBoundingClientRect();
            saveHudPos({ top: Math.round(rect.top), left: Math.round(rect.left) });
        }
    }
    dragHandle.addEventListener('pointerup', (e) => finishPillDrag(e, true));
    dragHandle.addEventListener('pointercancel', (e) => finishPillDrag(e, false));
    dragHandle.addEventListener('lostpointercapture', (e) => finishPillDrag(e, true));
    window.addEventListener('resize', () => {
        if (state.customPos) {
            applyClampedDockPos(state.customPos);
        }
    });

    // --- Button Events ---
    toggleBtn.addEventListener('click', toggleCapturing);
    dropBtn.addEventListener('click', () => {
        if (dropBtn.getAttribute('aria-disabled') === 'true') return;
        dropToFolder();
    });
    htmlBtn.addEventListener('click', exportHtmlFile);
    copyBtn.addEventListener('click', copyMarkdownToClipboard);
    menuBtn.addEventListener('click', () => setMenuOpen(!state.menuOpen));
    folderBtn.addEventListener('click', () => {
        setMenuOpen(false);
        chooseDropFolder();
    });
    saveJsonlBtn.addEventListener('click', () => {
        setMenuOpen(false);
        exportJsonlFile();
    });
    saveMdBtn.addEventListener('click', () => {
        setMenuOpen(false);
        exportMarkdownFile();
    });
    saveHtmlBtn.addEventListener('click', () => {
        setMenuOpen(false);
        exportHtmlFile();
    });
    restoreBtn.addEventListener('click', () => {
        if (restoreBtn.getAttribute('aria-disabled') === 'true') return;
        setMenuOpen(false);
        restoreLastSnapshot();
    });
    snapBtn.addEventListener('click', () => {
        setMenuOpen(false);
        runSnapView();
    });
    clearBtn.addEventListener('click', () => {
        if (clearBtn.getAttribute('aria-disabled') === 'true') return;
        setMenuOpen(false);
        clearBuffer();
    });
    resetPosBtn.addEventListener('click', () => {
        setMenuOpen(false);
        resetDockPosition();
        showToast('Reset toolbar to top bar.');
    });
    autoResetToggle.addEventListener('change', () => {
        state.autoResetAfterDrop = autoResetToggle.checked;
        savePrefs('autoResetAfterDrop');
    });
    includeMdToggle.addEventListener('change', () => {
        state.includeMdOnDrop = includeMdToggle.checked;
        savePrefs('includeMdOnDrop');
        updateHud();
    });
    includeHtmlToggle.addEventListener('change', () => {
        state.includeHtmlOnDrop = includeHtmlToggle.checked;
        savePrefs('includeHtmlOnDrop');
        updateHud();
    });
    redactToggle.addEventListener('change', () => {
        state.redactSecrets = redactToggle.checked;
        savePrefs('redactSecrets');
    });

    function clearTitleResyncTimers() {
        if (Array.isArray(state.titleResyncTimers) && state.titleResyncTimers.length) {
            for (const tid of state.titleResyncTimers) {
                clearTimeout(tid);
            }
        }
        state.titleResyncTimers = [];
    }

    function scheduleTitleResync(expectedBaseUrl) {
        clearTitleResyncTimers();
        for (const delayMs of [250, 750]) {
            const tid = window.setTimeout(() => {
                if (getChannelBaseUrl(location.href) !== expectedBaseUrl) {
                    return;
                }
                const nextTitle = getChannelLabel();
                if (nextTitle && (delayMs === 750 || nextTitle !== 'Discord Conversation')) {
                    state.channelTitle = nextTitle;
                    updateHud();
                }
            }, delayMs);
            state.titleResyncTimers.push(tid);
        }
    }

    state.channelBaseUrl = getChannelBaseUrl(location.href);

    function handleRouteTransition() {
        ensureHudMounted();
        const currentUrl = location.href;
        const nextBase = getChannelBaseUrl(currentUrl);
        const prevBase = state.channelBaseUrl || getChannelBaseUrl(state.channelUrl);

        if (currentUrl !== state.channelUrl) {
            state.channelUrl = currentUrl;
            // Intra-channel jump (/channels/guild/channel/<messageId>) must never pause capture
            if (nextBase && prevBase && nextBase === prevBase) {
                if (state.capturing && state.observedTarget && !state.observedTarget.isConnected) {
                    attachChatObserver();
                }
                return;
            }
            state.channelBaseUrl = nextBase;
            if (state.capturing) {
                if (state.messages.size === 0) {
                    state.capturedChannelUrl = currentUrl;
                    state.channelTitle = getChannelLabel();
                    attachChatObserver();
                    updateHud();
                    scheduleTitleResync(nextBase);
                } else {
                    stopCapturing(true);
                    showToast('Channel changed; capture paused (' + state.messages.size + ' msgs kept from "' + state.channelTitle + '").');
                }
            } else if (state.messages.size === 0) {
                state.capturedChannelUrl = '';
                state.channelTitle = getChannelLabel();
                scheduleTitleResync(nextBase);
            } else if (state.capturedChannelUrl && nextBase !== getChannelBaseUrl(state.capturedChannelUrl)) {
                showToast('Channel changed; ' + state.messages.size + ' buffered msgs kept from "' + state.channelTitle + '". Export or Clear before capturing here.');
            }
        } else if (state.capturing && state.observedTarget && !state.observedTarget.isConnected) {
            attachChatObserver();
        }
    }

    try {
        if (window.history && !window.__discordDomCaptureHistoryHooked) {
            window.__discordDomCaptureHistoryHooked = true;
            for (const method of ['pushState', 'replaceState']) {
                const orig = window.history[method];
                if (typeof orig === 'function') {
                    window.history[method] = function (...hArgs) {
                        const res = orig.apply(this, hArgs);
                        try { handleRouteTransition(); } catch { /* ignore */ }
                        return res;
                    };
                }
            }
        }
    } catch {
        // Polling fallback still runs every 1s
    }

    window.addEventListener('popstate', handleRouteTransition);

    // Pause cleanly if user switches to a different DM or channel; self-heal HUD mount and observer on SPA changes
    state.urlPollTimer = window.setInterval(handleRouteTransition, 1000);

    ensureHudMounted();
    updateHud();
})();
