import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const TESTS_DIR = path.dirname(__filename);
const REPO_ROOT = path.dirname(TESTS_DIR);
const FIXTURES_DIR = path.join(TESTS_DIR, 'fixtures');
const USERSCRIPT_PATH = path.join(REPO_ROOT, 'discord-dom-capture.user.js');
const USERSCRIPT_CODE = fs.readFileSync(USERSCRIPT_PATH, 'utf8');
const SCREENSHOT_DIR = process.env.DDC_SCREENSHOT_DIR || '';

const TINY_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const TINY_PNG_BUF = Buffer.from(TINY_PNG_BASE64, 'base64');

function resolvePlaywright() {
    const req = createRequire(import.meta.url);
    const candidates = ['playwright', 'playwright-core'];
    for (const pkg of candidates) {
        try {
            return req(pkg);
        } catch {
            // Try next resolution path
        }
    }
    if (process.env.PLAYWRIGHT_MODULE_PATH) {
        return req(process.env.PLAYWRIGHT_MODULE_PATH);
    }
    const parentDir = path.dirname(REPO_ROOT);
    try {
        for (const entry of fs.readdirSync(parentDir, { withFileTypes: true })) {
            if (!entry.isDirectory()) continue;
            for (const pkg of candidates) {
                const modDir = path.join(parentDir, entry.name, 'node_modules', pkg);
                if (fs.existsSync(path.join(modDir, 'package.json'))) {
                    return req(modDir);
                }
            }
        }
    } catch {
        // Fall through to error
    }
    throw new Error('Playwright not found. Install playwright/playwright-core or set PLAYWRIGHT_MODULE_PATH.');
}

async function launchBrowser() {
    const pw = resolvePlaywright();
    const launchAttempts = [
        { headless: true },
        { headless: true, channel: 'chrome' },
        { headless: true, channel: 'msedge' }
    ];
    if (process.env.CHROMIUM_EXECUTABLE_PATH) {
        launchAttempts.push({ headless: true, executablePath: process.env.CHROMIUM_EXECUTABLE_PATH });
    }
    let lastErr = null;
    for (const opts of launchAttempts) {
        try {
            return await pw.chromium.launch(opts);
        } catch (err) {
            lastErr = err;
        }
    }
    throw lastErr || new Error('Could not launch Chromium');
}

function readFixture(name) {
    return fs.readFileSync(path.join(FIXTURES_DIR, name), 'utf8');
}

async function createOfflineContext(browser, virtualPages, extraAssertFn) {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const blockedUrls = [];
    await context.route('**/*', async (route) => {
        const url = route.request().url();
        if (Object.prototype.hasOwnProperty.call(virtualPages, url)) {
            await route.fulfill({
                status: 200,
                contentType: 'text/html; charset=utf-8',
                body: virtualPages[url]
            });
            return;
        }
        if (/^https:\/\/cdn\.discordapp\.com\/.*\.png(?:\?|$)/i.test(url)) {
            await route.fulfill({
                status: 200,
                contentType: 'image/png',
                body: TINY_PNG_BUF
            });
            return;
        }
        if (/^https:\/\/cdn\.discordapp\.com\/.*\.ogg(?:\?|$)/i.test(url)) {
            await route.fulfill({
                status: 200,
                contentType: 'audio/ogg',
                body: Buffer.alloc(0)
            });
            return;
        }
        blockedUrls.push(url);
        await route.abort('blockedbyclient');
    });

    await context.addInitScript(() => {
        window.__ddcDownloads = [];
        window.__ddcBlobMap = new Map();
        const origCreate = URL.createObjectURL.bind(URL);
        URL.createObjectURL = (blob) => {
            const url = origCreate(blob);
            if (blob && typeof blob.text === 'function') {
                window.__ddcBlobMap.set(url, blob);
            }
            return url;
        };
        const origAnchorClick = HTMLAnchorElement.prototype.click;
        HTMLAnchorElement.prototype.click = function () {
            if (this.download) {
                const href = this.href || '';
                const blob = window.__ddcBlobMap.get(href);
                if (blob) {
                    const entry = { name: this.download, text: '' };
                    window.__ddcDownloads.push(entry);
                    blob.text().then((t) => { entry.text = t; });
                } else {
                    window.__ddcDownloads.push({ name: this.download, text: '' });
                }
                return;
            }
            return origAnchorClick.apply(this, arguments);
        };
    });

    if (typeof extraAssertFn === 'function') {
        await extraAssertFn(context);
    }
    return { context, blockedUrls };
}

async function waitForDownload(page, suffix, prevCount = 0) {
    await page.waitForFunction(
        ({ s, prev }) => {
            const list = window.__ddcDownloads || [];
            if (list.length <= prev) return false;
            return list.slice(prev).some((d) => d.name.endsWith(s) && d.text.length > 0);
        },
        { s: suffix, prev: prevCount },
        { timeout: 10000 }
    );
    return page.evaluate(({ s, prev }) => {
        const list = window.__ddcDownloads || [];
        return list.slice(prev).find((d) => d.name.endsWith(s) && d.text.length > 0) || null;
    }, { s: suffix, prev: prevCount });
}

async function clickShadow(page, id) {
    await page.evaluate((targetId) => {
        const host = document.getElementById('discord-dom-capture-host');
        if (!host || !host.shadowRoot) throw new Error('HUD missing');
        const el = host.shadowRoot.getElementById(targetId);
        if (!el) throw new Error('Missing shadow element #' + targetId);
        el.click();
    }, id);
}

function parseJsonl(text) {
    return text.trim().split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
}

async function injectUserscript(page) {
    await page.addScriptTag({ content: USERSCRIPT_CODE });
    await page.waitForSelector('#discord-dom-capture-host', { state: 'attached', timeout: 5000 });
}

let browser;
test.before(async () => {
    browser = await launchBrowser();
    if (SCREENSHOT_DIR) {
        fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
    }
});

test.after(async () => {
    if (browser) {
        await browser.close();
    }
});

test('F1 reply_matrix: causal parent snowflakes, forum starter, permalink, and deleted fallback', async () => {
    const url = 'https://discord.com/channels/1100000000000000010/1100000000000000100';
    const { context, blockedUrls } = await createOfflineContext(browser, {
        [url]: readFixture('f1-reply-matrix.html')
    });
    try {
        const page = await context.newPage();
        await page.goto(url);
        await page.evaluate(() => {
            // Forum starter reply: parentId === channelId < ownMessageId
            document.getElementById('message-reply-context-1100000000000000150').__reactFiber$test = {
                memoizedProps: { message: { messageReference: { message_id: '1100000000000000100' } } }
            };
            // In-window reply via __reactFiber$
            document.getElementById('message-reply-context-1100000000000000201').__reactFiber$test = {
                return: {
                    memoizedProps: { message: { message_reference: { message_id: '1100000000000000150' } } }
                }
            };
            // Off-window valid parent via __reactProps$
            document.getElementById('message-reply-context-1100000000000000202').__reactProps$test = {
                referencedMessage: { id: '1100000000000000050' }
            };
            // Deleted / unloaded parent with an ancestor Fiber belonging to another message (must stop walk and return '')
            document.getElementById('message-reply-context-1100000000000000203').__reactFiber$test = {
                memoizedProps: {},
                return: {
                    memoizedProps: { message: { id: '1100000000000000201', messageReference: { message_id: '1100000000000000150' } } }
                }
            };
        });
        await injectUserscript(page);
        await clickShadow(page, 'snapBtn');
        await clickShadow(page, 'saveJsonlBtn');
        const jsonlDl = await waitForDownload(page, '.jsonl', 0);
        const rows = parseJsonl(jsonlDl.text);
        const meta = rows[0];
        assert.equal(meta.capturer_version, '2.1.2');
        const byId = new Map(rows.slice(1).map((r) => [r.message_id, r]));

        assert.equal(byId.get('1100000000000000150').reply_to_id, '1100000000000000100');
        assert.equal(byId.get('1100000000000000201').reply_to_id, '1100000000000000150');
        assert.equal(byId.get('1100000000000000202').reply_to_id, '1100000000000000050');
        assert.equal(byId.get('1100000000000000203').reply_to_id, '');
        assert.match(byId.get('1100000000000000203').reply_line, /Original message was deleted/);
        for (const msg of byId.values()) {
            assert.notEqual(msg.reply_to_id, msg.message_id);
        }

        await clickShadow(page, 'htmlBtn');
        const htmlDl = await waitForDownload(page, '.html', 1);
        assert.match(htmlDl.text, /data-jump="msg-1100000000000000150"/);
        assert.match(htmlDl.text, /class="reply-row reply-row-ext" href="https:\/\/discord\.com\/channels\/1100000000000000010\/1100000000000000100\/1100000000000000050"/);
        assert.match(htmlDl.text, /id="msg-1100000000000000203"[\s\S]*?class="reply-row reply-row-static"/);
        const staticSnippet = htmlDl.text.match(/id="msg-1100000000000000203"[\s\S]*?<\/div>\s*<div class="msg-row">/)?.[0] || '';
        assert.ok(staticSnippet, 'Missing static reply snippet for msg-1100000000000000203');
        assert.doesNotMatch(staticSnippet, /role="button"|tabindex|data-jump/);
        assert.equal(blockedUrls.length, 0);
    } finally {
        await context.close();
    }
});

test('F2 virtual_scroller_edits: 120 fast-scroll rows, foreign pane isolation, FNV-1a edits, system author reset', async () => {
    const url = 'https://discord.com/channels/1100000000000000010/1100000000000000200';
    const html = `<!DOCTYPE html><html><head><title>Discord | #scroll-test | Fixture</title></head><body><main><ol data-list-id="chat-messages"></ol></main><aside><ol id="split-pane"><li id="chat-messages-1100000000000000999-1100000000000009001"><h3 id="message-username-1100000000000009001"><span>Intruder</span></h3><div id="message-content-1100000000000009001">Foreign pane row</div></li></ol></aside></body></html>`;
    const { context, blockedUrls } = await createOfflineContext(browser, { [url]: html });
    try {
        const page = await context.newPage();
        await page.goto(url);
        await injectUserscript(page);
        await clickShadow(page, 'toggleBtn'); // Start capturing

        // Fast-scroll mount & immediate removal (< 35ms) of 120 synthetic rows
        await page.evaluate(async () => {
            const list = document.querySelector('main ol[data-list-id="chat-messages"]');
            const base = 1100000000000001000n;
            const makeRow = (i, bodyText, extraAcc = '', author = 'Scroller', isSys = false) => {
                const id = String(base + BigInt(i));
                const li = document.createElement('li');
                li.id = 'chat-messages-1100000000000000200-' + id;
                if (isSys) {
                    li.innerHTML = `<div class="systemMessage_abc"><div id="message-content-${id}">Alice pinned a message.</div><time datetime="2026-12-01T12:00:00.000Z">12:00</time></div>`;
                } else if (author === null) {
                    li.innerHTML = `<time datetime="2026-12-01T12:00:00.000Z">12:00</time><div id="message-content-${id}">${bodyText}</div>${extraAcc}`;
                } else {
                    li.innerHTML = `<h3 id="message-username-${id}"><span class="username_a1">${author}</span></h3><time datetime="2026-12-01T12:00:00.000Z">12:00</time><div id="message-content-${id}">${bodyText}</div>${extraAcc}`;
                }
                return li;
            };

            for (let batch = 0; batch < 12; batch++) {
                const mounted = [];
                for (let j = 0; j < 10; j++) {
                    const idx = batch * 10 + j;
                    let li;
                    if (idx === 50) {
                        li = makeRow(idx, '', '', '', true);
                    } else if (idx === 51) {
                        // Continuation row right after system message: Fiber provides author, must NOT inherit pre-system author
                        li = makeRow(idx, 'Post-system continuation message', '', null, false);
                        li.__reactFiber$test = { memoizedProps: { message: { author: { globalName: 'FiberUser' } } } };
                    } else if (idx === 118) {
                        li = makeRow(
                            idx,
                            'This is a long deterministic message padding value: 0x010085EF inside the body text.',
                            `<div id="message-accessories-${String(base + BigInt(idx))}"><div class="reaction_a"><img alt="👍" src="https://cdn.discordapp.com/emojis/1.png"><span class="reactionCount_a">1</span></div><div class="reaction_b"><img alt="🔥" src="https://cdn.discordapp.com/emojis/2.png"><span class="reactionCount_a">2</span></div><div class="reaction_c"><img alt="🎉" src="https://cdn.discordapp.com/emojis/3.png"><span class="reactionCount_a">5</span></div></div>`,
                            'Editor'
                        );
                    } else {
                        li = makeRow(idx, 'Batch row number ' + idx, '', idx % 2 === 0 ? 'Alice' : 'Bob');
                    }
                    list.appendChild(li);
                    mounted.push(li);
                }
                await new Promise((r) => setTimeout(r, 12));
                if (batch < 11) {
                    for (const el of mounted) el.remove();
                }
            }

            // Apply same-length mid-body edit, spoiler markup edit, and middle reaction count edit to row 118
            const editId = String(base + 118n);
            const editContent = document.getElementById('message-content-' + editId);
            editContent.innerHTML = 'This is a long deterministic message padding value: <span class="spoiler_x">0x020085EF</span> inside the body text.';
            const midRx = document.querySelector('#message-accessories-' + editId + ' .reaction_b .reactionCount_a');
            midRx.textContent = '3';
            await new Promise((r) => setTimeout(r, 180));
        });

        await clickShadow(page, 'saveJsonlBtn');
        const jsonlDl = await waitForDownload(page, '.jsonl', 0);
        const rows = parseJsonl(jsonlDl.text);
        const msgs = rows.slice(1);
        const byId = new Map(msgs.map((m) => [m.message_id, m]));
        assert.equal(msgs.length, 120);
        assert.equal(byId.has('1100000000000009001'), false);
        assert.equal(byId.get('1100000000000001050').is_system, true);
        assert.equal(byId.get('1100000000000001051').author, 'FiberUser');
        const edited = byId.get('1100000000000001118');
        assert.match(edited.body, /\|\|0x020085EF\|\|/);
        assert.equal(edited.reactions.find((r) => r.emojiAlt === '🔥').count, '3');
        assert.equal(blockedUrls.length, 0);
    } finally {
        await context.close();
    }
});

test('F3 modern_payloads: stickers, paused GIF embeds, polls, forwards, voice, spoilers, code fences, %20 filenames', async () => {
    const url = 'https://discord.com/channels/1100000000000000010/1100000000000000300';
    const { context, blockedUrls } = await createOfflineContext(browser, {
        [url]: readFixture('f3-modern-payloads.html')
    });
    try {
        const page = await context.newPage();
        await page.goto(url);
        await injectUserscript(page);
        await clickShadow(page, 'snapBtn');
        await clickShadow(page, 'saveJsonlBtn');
        const jsonlDl = await waitForDownload(page, '.jsonl', 0);
        const rows = parseJsonl(jsonlDl.text);
        const byId = new Map(rows.slice(1).map((r) => [r.message_id, r]));
        assert.equal(byId.size, 7);

        // Sticker
        assert.match(byId.get('1100000000000000301').accessories.join(' '), /\[Sticker: Wave Bear\]/);
        // Paused Tenor GIF embed webpage <a> (emits embed link, NOT broken <video>) + Apollo decoy is NOT a poll
        const m302 = byId.get('1100000000000000302');
        assert.match(m302.accessories.join(' '), /\[Embed GIF: Space Launch GIF\]/);
        assert.equal(m302.attachments.some((a) => a.url.includes('tenor.com/view/')), false);
        assert.equal(m302.polls.length, 0);
        assert.doesNotMatch(m302.accessories.join(' '), /\[Poll:/);
        // Native poll
        assert.match(byId.get('1100000000000000303').accessories.join(' '), /\[Poll: Favorite build tool\?\]/);
        assert.equal(byId.get('1100000000000000303').polls[0].options.length, 2);
        // Forwarded snapshot stays out of main body
        assert.equal(byId.get('1100000000000000304').body, 'Forwarder note only');
        assert.match(byId.get('1100000000000000304').accessories.join('\n'), /Forwarded snapshot body must stay out of main body/);
        // Voice messages (hydrated & unhydrated)
        assert.equal(byId.get('1100000000000000305').attachments[0].type, 'audio');
        assert.match(byId.get('1100000000000000305').accessories.join(' '), /\[Voice Message 0:14\]/);
        assert.match(byId.get('1100000000000000306').accessories.join(' '), /\[Voice Message 0:27\]/);
        // Spoilers, PEP 8 double blank lines, C#/F# tags, dynamic 4-backtick fence, %20 filename decode
        const m307 = byId.get('1100000000000000307');
        assert.match(m307.body, /\|\|secret plot twist\|\|/);
        assert.match(m307.body, /\|\|single pipes\|\|/);
        assert.doesNotMatch(m307.body, /\|\|\|\|/);
        assert.match(m307.body, /```python\ndef a\(\):\n    return 1\n\n\ndef b\(\):\n    return 2\n```/);
        assert.match(m307.body, /```c#\nvar x = 1;\n```/);
        assert.match(m307.body, /```f#\nlet y = 2\n```/);
        assert.match(m307.body, /````md\n```js\nconsole\.log\(1\);\n```\n````/);
        assert.equal(m307.attachments.find((a) => a.type === 'file').name, 'My Mod Archive.zip');
        assert.equal(m307.attachments.find((a) => a.type === 'image').is_spoiler, true);

        // Verify HTML spoiler attachment click-to-reveal
        await clickShadow(page, 'htmlBtn');
        const htmlDl = await waitForDownload(page, '.html', 1);
        const archiveUrl = 'https://archive.local/f3.html';
        const viewCtx = await browser.newContext();
        await viewCtx.route('**/*', async (route) => {
            if (route.request().url() === archiveUrl) {
                await route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: htmlDl.text });
            } else {
                await route.abort('blockedbyclient');
            }
        });
        const vp = await viewCtx.newPage();
        await vp.goto(archiveUrl);
        const attSpoiler = vp.locator('.att-spoiler').first();
        assert.equal(await attSpoiler.getAttribute('aria-expanded'), 'false');
        await attSpoiler.click();
        assert.equal(await attSpoiler.getAttribute('aria-expanded'), 'true');
        await viewCtx.close();
        assert.equal(blockedUrls.length, 0);
    } finally {
        await context.close();
    }
});

test('F4 spa_title_routes: lagging pushState, intra-channel jump, PTB/Canary titles, Group DM, relative links', async () => {
    const startUrl = 'https://canary.discord.com/channels/1100000000000000010/1100000000000000401';
    const nextUrl = 'https://canary.discord.com/channels/1100000000000000010/1100000000000000402';
    const dm1Url = 'https://ptb.discord.com/channels/@me/1100000000000000411';
    const dmGrpUrl = 'https://canary.discord.com/channels/@me/1100000000000000412';
    const pages = {
        [startUrl]: `<!DOCTYPE html><html><head><title>(3) • Discord | #general | Server</title></head><body><main><ol data-list-id="chat-messages"><li id="chat-messages-1100000000000000401-1100000000000000501"><h3 id="message-username-1100000000000000501"><span>Old</span></h3><div id="message-content-1100000000000000501">Old channel row <a href="/users/1100000000000000099">Profile</a> <a href="/invite/demo">Inv</a> <a href="/events/1100000000000000088">Evt</a></div></li></ol></main></body></html>`,
        [dm1Url]: `<!DOCTYPE html><html><head><title>(99+) Discord PTB | @Alice</title></head><body><main><ol data-list-id="chat-messages"><li id="chat-messages-1100000000000000411-1100000000000000511"><h3 id="message-username-1100000000000000511"><span>Alice</span></h3><div id="message-content-1100000000000000511">Hello 1:1</div></li></ol></main></body></html>`,
        [dmGrpUrl]: `<!DOCTYPE html><html><head><title>• Discord Canary | Core Team</title></head><body><header><button aria-label="Add Friends to DM"></button></header><main><ol data-list-id="chat-messages"><li id="chat-messages-1100000000000000412-1100000000000000512"><h3 id="message-username-1100000000000000512"><span>Bob</span></h3><div id="message-content-1100000000000000512">Hello Group</div></li></ol></main></body></html>`
    };
    const { context, blockedUrls } = await createOfflineContext(browser, pages);
    try {
        const page = await context.newPage();
        await page.goto(startUrl);
        await injectUserscript(page);

        // First verify relative /users, /invite, /events resolution on canary origin
        await clickShadow(page, 'snapBtn');
        await clickShadow(page, 'saveJsonlBtn');
        let dl = await waitForDownload(page, '.jsonl', 0);
        let parsed = parseJsonl(dl.text);
        assert.equal(parsed[0].channel_title, '#general | Server');
        assert.match(parsed[1].body, /https:\/\/canary\.discord\.com\/users\/1100000000000000099/);
        assert.match(parsed[1].body, /https:\/\/canary\.discord\.com\/invite\/demo/);
        assert.match(parsed[1].body, /https:\/\/canary\.discord\.com\/events\/1100000000000000088/);

        // Intra-channel jump keeps capturing active
        await clickShadow(page, 'clearBtn');
        await clickShadow(page, 'toggleBtn');
        await page.evaluate(() => history.pushState({}, '', '/channels/1100000000000000010/1100000000000000401/1100000000000000501'));
        let toggleTxt = await page.evaluate(() => document.getElementById('discord-dom-capture-host').shadowRoot.getElementById('toggleBtn').textContent.trim());
        assert.equal(toggleTxt, 'Pause');

        // Clear buffer, pushState to new channel while title & old DOM lag 120ms
        await clickShadow(page, 'clearBtn');
        await page.evaluate((targetPath) => {
            history.pushState({}, '', targetPath);
            setTimeout(() => {
                document.title = '(2) • Discord Canary | "Thread Title"';
                const ol = document.querySelector('main ol[data-list-id="chat-messages"]');
                ol.innerHTML = '<li id="chat-messages-1100000000000000402-1100000000000000502"><h3 id="message-username-1100000000000000502"><span>New</span></h3><div id="message-content-1100000000000000502">New channel msg</div></li>';
            }, 120);
        }, nextUrl.replace('https://canary.discord.com', ''));
        await page.waitForTimeout(400);
        await clickShadow(page, 'saveJsonlBtn');
        dl = await waitForDownload(page, '.jsonl', 1);
        parsed = parseJsonl(dl.text);
        assert.equal(parsed[0].channel_title, '"Thread Title"');
        assert.equal(parsed.slice(1).some((r) => r.message_id === '1100000000000000501'), false);
        assert.equal(parsed.slice(1).some((r) => r.message_id === '1100000000000000502'), true);
        await clickShadow(page, 'htmlBtn');
        const threadHtml = await waitForDownload(page, '.html', 2);
        assert.match(threadHtml.text, /<title>&quot;Thread Title&quot; - Discord Archive<\/title>/);

        // 1:1 DM (page.goto resets window.__ddcDownloads)
        await page.goto(dm1Url);
        await injectUserscript(page);
        await clickShadow(page, 'snapBtn');
        await clickShadow(page, 'saveJsonlBtn');
        const dm1Dl = await waitForDownload(page, '.jsonl', 0);
        const dm1Json = parseJsonl(dm1Dl.text);
        assert.equal(dm1Json[0].channel_title, '@Alice');
        assert.equal(dm1Json[0].is_dm, true);
        assert.equal(dm1Json[0].is_group_dm, false);
        await clickShadow(page, 'htmlBtn');
        const dm1Html = await waitForDownload(page, '.html', 1);
        assert.match(dm1Html.text, /<title>@Alice - Discord Archive<\/title>/);
        const dm1H1 = dm1Html.text.match(/<h1 class="channel-title">([\s\S]*?)<\/h1>/)?.[1]?.replace(/<[^>]+>/g, '').trim() || '';
        assert.equal(dm1H1, '@Alice');

        // Group DM (page.goto resets window.__ddcDownloads)
        await page.goto(dmGrpUrl);
        await injectUserscript(page);
        await clickShadow(page, 'snapBtn');
        await clickShadow(page, 'saveJsonlBtn');
        const dmGrpDl = await waitForDownload(page, '.jsonl', 0);
        const dmGrpJson = parseJsonl(dmGrpDl.text);
        assert.equal(dmGrpJson[0].channel_title, 'Core Team');
        assert.equal(dmGrpJson[0].is_dm, true);
        assert.equal(dmGrpJson[0].is_group_dm, true);
        await clickShadow(page, 'htmlBtn');
        const dmGrpHtml = await waitForDownload(page, '.html', 1);
        assert.match(dmGrpHtml.text, /<title>Core Team - Discord Archive<\/title>/);
        assert.equal(blockedUrls.length, 0);
    } finally {
        await context.close();
    }
});

test('F5 idb_and_drop: v212 reset migration, Drop suffix, JSONL-only write, atomic IDB, broken handle & denied fallback', async () => {
    const url = 'https://discord.com/channels/1100000000000000010/1100000000000000500';
    const html = `<!DOCTYPE html><html><head><title>Discord | #drop-test | Fixture</title></head><body><nav><a href="/channels/1100000000000000010/1100000000000000555"><span class="name_abc">constructor</span></a></nav><main><ol data-list-id="chat-messages"><li id="chat-messages-1100000000000000500-1100000000000000601"><h3 id="message-username-1100000000000000601"><span>Alice</span></h3><div id="message-content-1100000000000000601">Drop payload message</div></li></ol></main></body></html>`;
    const { context, blockedUrls } = await createOfflineContext(browser, { [url]: html });
    try {
        const page = await context.newPage();
        await page.goto(url);

        // Seed v2.1.1 sticky prefs (missing v212JsonlOnlyReset) + foreign guild link entry
        await page.evaluate(async () => {
            await new Promise((resolve, reject) => {
                const req = indexedDB.open('discord_dom_capture_fs_v1', 2);
                req.onupgradeneeded = () => {
                    const db = req.result;
                    if (!db.objectStoreNames.contains('handles')) db.createObjectStore('handles');
                    if (!db.objectStoreNames.contains('link_cache')) db.createObjectStore('link_cache');
                };
                req.onsuccess = () => {
                    const db = req.result;
                    const tx = db.transaction(['handles', 'link_cache'], 'readwrite');
                    tx.objectStore('handles').put({
                        redactSecrets: true,
                        autoResetAfterDrop: false,
                        includeMdOnDrop: true,
                        includeHtmlOnDrop: true,
                        v21JsonlDefaultMigrated: true
                    }, 'ui_prefs_v2');
                    tx.objectStore('link_cache').put({
                        '1100000000000000010': {
                            channels: { 'peer-same-guild': 'https://discord.com/channels/1100000000000000010/1100000000000000888' },
                            users: {},
                            updatedAt: Date.now()
                        },
                        '1100000000000000099': {
                            channels: { 'peer-chan': 'https://discord.com/channels/1100000000000000099/1100000000000000999' },
                            users: {},
                            updatedAt: Date.now()
                        }
                    }, 'guild_links_v2');
                    tx.oncomplete = () => { db.close(); resolve(); };
                    tx.onerror = () => reject(tx.error);
                };
                req.onerror = () => reject(req.error);
            });

            window.__writtenFiles = [];
            window.__permMode = 'granted';
            window.__throwOnPerm = null;
            window.showDirectoryPicker = async () => ({
                name: 'Captures',
                queryPermission: async () => {
                    if (window.__throwOnPerm) {
                        const err = new Error('broken handle');
                        err.name = window.__throwOnPerm;
                        throw err;
                    }
                    return window.__permMode;
                },
                requestPermission: async () => window.__permMode,
                getFileHandle: async (fileName) => ({
                    createWritable: async () => {
                        let buf = '';
                        return {
                            write: async (chunk) => { buf += String(chunk); },
                            close: async () => { window.__writtenFiles.push({ name: fileName, content: buf }); },
                            abort: async () => {}
                        };
                    }
                })
            });
        });

        await injectUserscript(page);
        await page.waitForTimeout(200);

        // Verify v2.1.2 one-time reset cleared sticky checkboxes & persisted v212JsonlOnlyReset
        const resetCheck = await page.evaluate(async () => {
            const sr = document.getElementById('discord-dom-capture-host').shadowRoot;
            const saved = await new Promise((resolve) => {
                const req = indexedDB.open('discord_dom_capture_fs_v1', 2);
                req.onsuccess = () => {
                    const db = req.result;
                    const tx = db.transaction('handles', 'readonly');
                    const g = tx.objectStore('handles').get('ui_prefs_v2');
                    g.onsuccess = () => { db.close(); resolve(g.result); };
                };
            });
            return {
                mdChecked: sr.getElementById('includeMdToggle').checked,
                htmlChecked: sr.getElementById('includeHtmlToggle').checked,
                dropLabel: sr.getElementById('dropBtn').textContent.trim(),
                saved
            };
        });
        assert.equal(resetCheck.mdChecked, false);
        assert.equal(resetCheck.htmlChecked, false);
        assert.equal(resetCheck.dropLabel, 'Drop');
        assert.equal(resetCheck.saved.v212JsonlOnlyReset, true);

        // Toggle HTML on Drop -> label shows Drop +HTML, then toggle off again for JSONL-only Drop
        await page.evaluate(() => {
            const sr = document.getElementById('discord-dom-capture-host').shadowRoot;
            sr.getElementById('includeHtmlToggle').click();
        });
        let label = await page.evaluate(() => document.getElementById('discord-dom-capture-host').shadowRoot.getElementById('dropBtn').textContent.trim());
        assert.equal(label, 'Drop +HTML');
        await page.evaluate(() => {
            const sr = document.getElementById('discord-dom-capture-host').shadowRoot;
            sr.getElementById('includeHtmlToggle').click();
        });
        label = await page.evaluate(() => document.getElementById('discord-dom-capture-host').shadowRoot.getElementById('dropBtn').textContent.trim());
        assert.equal(label, 'Drop');

        // Concurrent atomic savePrefs merge: simulate Tab B writing redactSecrets=false directly to IDB, then toggle includeMdToggle in Tab A
        await page.evaluate(async () => {
            await new Promise((resolve, reject) => {
                const req = indexedDB.open('discord_dom_capture_fs_v1', 2);
                req.onsuccess = () => {
                    const db = req.result;
                    const tx = db.transaction('handles', 'readwrite');
                    tx.objectStore('handles').put({
                        redactSecrets: false,
                        autoResetAfterDrop: false,
                        includeMdOnDrop: false,
                        includeHtmlOnDrop: false,
                        v21JsonlDefaultMigrated: true,
                        v212JsonlOnlyReset: true
                    }, 'ui_prefs_v2');
                    tx.oncomplete = () => { db.close(); resolve(); };
                    tx.onerror = () => reject(tx.error);
                };
                req.onerror = () => reject(req.error);
            });
            const sr = document.getElementById('discord-dom-capture-host').shadowRoot;
            sr.getElementById('includeMdToggle').click();
        });
        await page.waitForTimeout(150);
        const mergedPrefs = await page.evaluate(async () => new Promise((resolve) => {
            const req = indexedDB.open('discord_dom_capture_fs_v1', 2);
            req.onsuccess = () => {
                const db = req.result;
                const tx = db.transaction('handles', 'readonly');
                const g = tx.objectStore('handles').get('ui_prefs_v2');
                g.onsuccess = () => { db.close(); resolve(g.result); };
            };
        }));
        assert.equal(mergedPrefs.redactSecrets, false);
        assert.equal(mergedPrefs.includeMdOnDrop, true);
        await page.evaluate(() => {
            document.getElementById('discord-dom-capture-host').shadowRoot.getElementById('includeMdToggle').click();
        });
        await page.waitForTimeout(150);

        // Default Drop writes ONLY timestamped .jsonl (0 LATEST_DISCORD.md, 0 .md, 0 .html)
        await clickShadow(page, 'snapBtn');
        await clickShadow(page, 'dropBtn');
        await page.waitForFunction(() => window.__writtenFiles.length === 1, null, { timeout: 5000 });
        const written = await page.evaluate(() => window.__writtenFiles);
        assert.equal(written.length, 1);
        assert.match(written[0].name, /^\d{8}_\d{6}_drop-test-fixture\.jsonl$/);
        const dropMeta = parseJsonl(written[0].content)[0];
        assert.equal(dropMeta.capturer_version, '2.1.2');

        // Verify concurrent IDB link cache key preserved alongside current guild flush
        await page.waitForTimeout(1800);
        const linksInIdb = await page.evaluate(async () => new Promise((resolve) => {
            const req = indexedDB.open('discord_dom_capture_fs_v1', 2);
            req.onsuccess = () => {
                const db = req.result;
                const tx = db.transaction('link_cache', 'readonly');
                const g = tx.objectStore('link_cache').get('guild_links_v2');
                g.onsuccess = () => { db.close(); resolve(g.result); };
            };
        }));
        assert.ok(linksInIdb['1100000000000000099']?.channels['peer-chan']);
        assert.equal(linksInIdb['1100000000000000010']?.channels['peer-same-guild'], 'https://discord.com/channels/1100000000000000010/1100000000000000888');
        assert.equal(Object.prototype.hasOwnProperty.call(linksInIdb['1100000000000000010'].channels, 'constructor'), true);
        assert.equal(linksInIdb['1100000000000000010'].channels.constructor, 'https://discord.com/channels/1100000000000000010/1100000000000000555');

        // Denied permission triggers automatic browser .jsonl download fallback
        await page.evaluate(() => { window.__permMode = 'denied'; window.__throwOnPerm = null; });
        await clickShadow(page, 'dropBtn');
        const fbDl = await waitForDownload(page, '.jsonl', 0);
        assert.equal(parseJsonl(fbDl.text)[0].capturer_version, '2.1.2');

        // InvalidStateError clears saved dropDirHandle from IDB
        await page.evaluate(() => { window.__throwOnPerm = 'InvalidStateError'; });
        await clickShadow(page, 'dropBtn');
        await page.waitForTimeout(200);
        const dirAfterErr = await page.evaluate(async () => new Promise((resolve) => {
            const req = indexedDB.open('discord_dom_capture_fs_v1', 2);
            req.onsuccess = () => {
                const db = req.result;
                const tx = db.transaction('handles', 'readonly');
                const g = tx.objectStore('handles').get('drop_directory');
                g.onsuccess = () => { db.close(); resolve(g.result || null); };
            };
        }));
        assert.equal(dirAfterErr, null);
        assert.equal(blockedUrls.length, 0);
    } finally {
        await context.close();
    }
});

test('F6 security_xss_redaction: webhooks, query stop, FormID allowlist, signed CDN, HTML attr redaction, SHA-256 CSP', async () => {
    const url = 'https://discord.com/channels/1100000000000000010/1100000000000000600';
    const xssTitle = 'Discord | #sec-</script><script>window.__xss=1</script> | Fixture';
    const fakeDiscordTok = ['MN', 'AbCdEfGhIjKlMnOpQrStUvWxYz'].join('') + '.AbCdEf.' + '12345678901234567890123456789';
    const fakeOpenAi = ['sk', 'proj', 'ABCDEFGHIJKLMNOPQRSTUVWX1234'].join('-');
    const fakeGhPat = ['github', 'pat', '11AAAA22BBBB33CCCC44DDDD55'].join('_');
    const fakeGoogle = ['AIza', 'SyA1234567890123456789012345678'].join('');
    const fakeSlackHook = ['https:/', ['hooks', 'slack', 'com'].join('.'), 'services', 'T1234' + '5678', 'B1234' + '5678', 'ABCDEFGHIJ' + 'KLMNOPQRST1234'].join('/');
    const fakeDiscHookV10 = ['https:/', ['discord', 'com'].join('.'), 'api', 'v10', 'webhooks', '110000000' + '0000000111', 'abcdefghijklmno' + 'pqrstuvwxyz0123456789'].join('/');
    const fakeDiscHookSlack = ['https:/', ['discord', 'com'].join('.'), 'api', 'webhooks', '110000000' + '0000000222', 'abcdefghijklmno' + 'pqrstuvwxyz0123456789', 'slack'].join('/');
    const cdnUrl = 'https://cdn.discordapp.com/attachments/1100000000000000010/1100000000000000601/shot.png?ex=67abc123&is=67aaa000&hm=deadbeef123456';
    const cdnWithExtra = 'https://cdn.discordapp.com/attachments/1100000000000000010/1100000000000000602/log.png?ex=67abc123&is=67aaa000&hm=deadbeef123456&token=CDNEXTRA#pw=FRAGSECRET';

    const bodyHtml = [
        fakeDiscHookV10,
        fakeDiscHookSlack,
        fakeSlackHook,
        fakeDiscordTok,
        fakeOpenAi,
        fakeGhPat,
        fakeGoogle,
        'https://example.com/cb?token=topsecretval&amp;state=1',
        'https://evil.example/cb?next=' + cdnUrl.replace(/&/g, '&amp;') + '&amp;token=EMBEDSECRET',
        cdnWithExtra.replace(/&/g, '&amp;'),
        'password=1234567890123456',
        'api_key=987654321098',
        'secret=0xdeadbeefcafebabe',
        'password=abc#def123',
        'quest_secret = 0x020085EF',
        '<span class="mention_a">@user?token=mentionsecret</span>',
        '<img src="https://evil.example/a.png?token=imgsecret&amp;state=ok" alt="x">',
        '<a href="javascript:window.__xss=2">badjs</a>',
        '<a href="data:text/html,<script>window.__xss=3</script>">baddata</a>',
        '<span class="spoiler_a">hidden</span>'
    ].join(' ');

    const html = `<!DOCTYPE html><html><head><title>${xssTitle}</title></head><body><main><ol data-list-id="chat-messages">
      <li id="chat-messages-1100000000000000600-1100000000000000701">
        <h3 id="message-username-1100000000000000701"><span class="username_a1" style="color: expression(alert(1))">&lt;/script&gt;&lt;script&gt;window.__xss=9&lt;/script&gt;</span></h3>
        <time datetime="2026-12-01T14:00:00.000Z">2:00 PM</time>
        <div id="message-content-1100000000000000701">${bodyHtml}</div>
        <div id="message-accessories-1100000000000000701">
          <a href="${cdnUrl}">shot.png</a>
          <div class="spoiler_wrap"><img src="${cdnUrl}" alt="spoiler shot"></div>
        </div>
      </li>
      <li id="chat-messages-1100000000000000600-1100000000000000702">
        <h3 id="message-username-1100000000000000702"><span class="username_a1">Alice</span></h3>
        <time datetime="2026-12-01T14:01:00.000Z">2:01 PM</time>
        <div id="message-reply-context-1100000000000000702"><span class="username_a1">Prev</span> jump me</div>
        <div id="message-content-1100000000000000702">Second message</div>
      </li>
    </ol></main></body></html>`;

    const { context, blockedUrls } = await createOfflineContext(browser, { [url]: html });
    try {
        const page = await context.newPage();
        await page.goto(url);
        await page.evaluate(() => {
            document.getElementById('message-reply-context-1100000000000000702').__reactFiber$test = {
                memoizedProps: { message: { messageReference: { message_id: '1100000000000000701' } } }
            };
        });
        await injectUserscript(page);
        await clickShadow(page, 'snapBtn');
        await clickShadow(page, 'saveJsonlBtn');
        const jsonlDl = await waitForDownload(page, '.jsonl', 0);
        const rows = parseJsonl(jsonlDl.text);
        const m1 = rows[1];

        const allSecrets = ['abcdefghijklmnopqrstuvwxyz0123456789', 'ABCDEFGHIJKLMNOPQRST1234', fakeDiscordTok, fakeOpenAi, fakeGhPat, fakeGoogle, 'topsecretval', 'EMBEDSECRET', 'CDNEXTRA', 'FRAGSECRET', '1234567890123456', '987654321098', '0xdeadbeefcafebabe', 'def123'];
        // Secrets redacted across body, markdown_block, and signed CDN URL preserved everywhere
        for (const secret of allSecrets) {
            assert.equal(m1.body.includes(secret), false, 'Leaked in body: ' + secret);
            assert.equal(m1.markdown_block.includes(secret), false, 'Leaked in markdown_block: ' + secret);
        }
        assert.match(m1.body, /\?token=\[REDACTED\]&state=1/);
        assert.match(m1.body, /quest_secret = 0x020085EF/);
        assert.equal(m1.attachments[0].url, cdnUrl);
        assert.equal(m1.accessories[0].includes(cdnUrl), true);
        assert.equal(m1.markdown_block.includes(cdnUrl), true);

        await clickShadow(page, 'saveMdBtn');
        const mdDl = await waitForDownload(page, '.md', 1);
        for (const secret of allSecrets) {
            assert.equal(mdDl.text.includes(secret), false, 'Leaked in .md: ' + secret);
        }
        assert.equal(mdDl.text.includes(cdnUrl), true);
        assert.match(mdDl.text, /Capturer: discord-dom-capture v2\.1\.2/);

        await clickShadow(page, 'htmlBtn');
        const htmlDl = await waitForDownload(page, '.html', 2);
        for (const secret of ['imgsecret', 'mentionsecret', 'EMBEDSECRET', 'CDNEXTRA', 'FRAGSECRET', '1234567890123456', '0xdeadbeefcafebabe', 'def123']) {
            assert.equal(htmlDl.text.includes(secret), false, 'Leaked in .html: ' + secret);
        }
        assert.equal(htmlDl.text.includes(cdnUrl.replace(/&/g, '&amp;')), true);
        assert.match(htmlDl.text, /<meta name="referrer" content="no-referrer">/);
        assert.match(htmlDl.text, /<meta name="generator" content="discord-dom-capture\/2\.1\.2">/);
        assert.match(htmlDl.text, /base-uri 'none'; form-action 'none';/);
        assert.doesNotMatch(htmlDl.text, /javascript:window\.__xss/);
        assert.doesNotMatch(htmlDl.text, /data:text\/html/);

        // Verify SHA-256 hash matches exact viewer <script> content
        const cspMatch = htmlDl.text.match(/script-src 'sha256-([^']+)'/);
        assert.ok(cspMatch, 'Missing script-src sha256 CSP');
        const scripts = Array.from(htmlDl.text.matchAll(/<script(?:\s+[^>]*)?>([\s\S]*?)<\/script>/g));
        const viewerScriptMatch = htmlDl.text.match(/<script>([\s\S]*?)<\/script>\s*<\/body>/);
        assert.ok(viewerScriptMatch && scripts.length === 2, 'Expected JSON meta script + static viewer script');
        const computedHash = crypto.createHash('sha256').update(viewerScriptMatch[1], 'utf8').digest('base64');
        assert.equal(cspMatch[1], computedHash, 'CSP sha256 mismatch');

        // Load exported HTML under enforced CSP in Chromium and exercise viewer controls
        const archiveUrl = 'https://archive.local/export.html';
        const viewCtx = await browser.newContext();
        await viewCtx.route('**/*', async (route) => {
            if (route.request().url() === archiveUrl) {
                await route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: htmlDl.text });
            } else if (route.request().url() === cdnUrl) {
                await route.fulfill({ status: 200, contentType: 'image/png', body: TINY_PNG_BUF });
            } else {
                await route.abort('blockedbyclient');
            }
        });
        const vp = await viewCtx.newPage();
        const cspViolations = [];
        await vp.addInitScript(() => {
            window.__cspViolations = [];
            document.addEventListener('securitypolicyviolation', (e) => {
                window.__cspViolations.push({ directive: e.violatedDirective, blockedURI: e.blockedURI, sample: e.sample });
            });
        });
        await vp.goto(archiveUrl);
        assert.equal(await vp.evaluate(() => window.__xss), undefined);
        const initialLayout = await vp.textContent('#layoutBtn');
        await vp.click('#layoutBtn');
        assert.equal(await vp.textContent('#layoutBtn'), initialLayout === 'Cozy' ? 'Compact' : 'Cozy');
        await vp.click('#themeBtn');
        assert.equal(await vp.textContent('#themeBtn'), 'Theme: Ash');
        await vp.fill('#searchBox', 'Second');
        await vp.waitForTimeout(220);
        assert.match(await vp.textContent('#metaLine'), /Showing 1 of 2/);
        await vp.fill('#searchBox', '');
        await vp.locator('.dc-spoiler').first().click();
        assert.equal(await vp.locator('.dc-spoiler').first().getAttribute('aria-pressed'), 'true');
        await vp.locator('.reply-row[data-jump]').first().click();
        await vp.waitForTimeout(100);
        cspViolations.push(...await vp.evaluate(() => window.__cspViolations));
        assert.equal(cspViolations.length, 0, 'Unexpected CSP violations: ' + JSON.stringify(cspViolations));
        await viewCtx.close();
        assert.deepEqual(blockedUrls, ['https://evil.example/a.png?token=imgsecret&state=ok']);
    } finally {
        await context.close();
    }
});

test('F7 ui_ux_gates: Gates 1-6 + PNG screenshots on HUD and 120-msg exported HTML archive', async () => {
    const url = 'https://discord.com/channels/1100000000000000010/1100000000000000700';
    const { context, blockedUrls } = await createOfflineContext(browser, {
        [url]: readFixture('f7-ui-ux-host.html')
    });
    try {
        const page = await context.newPage();
        await page.goto(url);
        await page.evaluate(() => {
            const ol = document.querySelector('main ol[data-list-id="chat-messages"]');
            const base = 1100000000000002000n;
            for (let i = 0; i < 120; i++) {
                const id = String(base + BigInt(i));
                const li = document.createElement('li');
                li.id = 'chat-messages-1100000000000000700-' + id;
                li.style.position = 'relative';
                li.style.padding = '8px 16px';
                const longWord = i === 119 ? ' ' + 'unbroken_token_'.repeat(6) : '';
                li.innerHTML = `<h3 id="message-username-${id}"><span class="username_a1">${i % 2 === 0 ? 'Alice' : 'Bob'}</span></h3><time datetime="2026-12-01T15:${String(i % 60).padStart(2, '0')}:00.000Z">3:${String(i % 60).padStart(2, '0')} PM</time><div id="message-content-${id}">Message ${i + 1}: calm readable archive prose for testing layout, measure, and scroll ergonomics.${longWord}</div><button type="button" class="host-msg-action" style="position:absolute;right:16px;top:8px;">⋯</button>`;
                ol.appendChild(li);
            }
        });
        await injectUserscript(page);
        await clickShadow(page, 'snapBtn');

        // Gate 4: 0 native title= in HUD
        const hudTitles = await page.evaluate(() => {
            const sr = document.getElementById('discord-dom-capture-host').shadowRoot;
            return sr.querySelectorAll('[title]').length;
        });
        assert.equal(hudTitles, 0);

        // Gate 1: HUD + host message action buttons hit-test cleanly at 1440x900
        await page.setViewportSize({ width: 1440, height: 900 });
        const hudGate1 = await page.evaluate(() => {
            const host = document.getElementById('discord-dom-capture-host');
            const sr = host.shadowRoot;
            const issues = [];
            for (const el of sr.querySelectorAll('#pillBar button')) {
                const r = el.getBoundingClientRect();
                if (r.width === 0 || r.height === 0) continue;
                const hit = sr.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
                if (hit !== el && !el.contains(hit)) issues.push('HUD button intercepted: ' + el.id);
            }
            const hostBtn = document.querySelector('button.host-msg-action');
            hostBtn.scrollIntoView({ block: 'center' });
            const hr = hostBtn.getBoundingClientRect();
            const hHit = document.elementFromPoint(hr.left + hr.width / 2, hr.top + hr.height / 2);
            if (hHit !== hostBtn && !hostBtn.contains(hHit)) issues.push('Host button obscured by ' + (hHit?.id || hHit?.tagName));
            return issues;
        });
        assert.deepEqual(hudGate1, []);

        // Gate 3 & 4: Real hover/focus/Escape tooltip on HUD
        const toggleRect = await page.evaluate(() => {
            const r = document.getElementById('discord-dom-capture-host').shadowRoot.getElementById('toggleBtn').getBoundingClientRect();
            return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        });
        await page.mouse.move(toggleRect.x, toggleRect.y);
        await page.waitForTimeout(350);
        const tipOpen = await page.evaluate(() => {
            const t = document.getElementById('discord-dom-capture-host').shadowRoot.getElementById('tooltip');
            return t.classList.contains('open') && t.getAttribute('role') === 'tooltip';
        });
        assert.equal(tipOpen, true);
        await page.keyboard.press('Escape');
        const tipClosed = await page.evaluate(() => {
            const t = document.getElementById('discord-dom-capture-host').shadowRoot.getElementById('tooltip');
            return !t.classList.contains('open') && getComputedStyle(t).pointerEvents === 'none';
        });
        assert.equal(tipClosed, true);

        // Expand menu for HUD screenshot
        const menuRect = await page.evaluate(() => {
            const r = document.getElementById('discord-dom-capture-host').shadowRoot.getElementById('menuBtn').getBoundingClientRect();
            return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        });
        await page.mouse.click(menuRect.x, menuRect.y);
        await page.waitForTimeout(120);
        if (SCREENSHOT_DIR) {
            await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'hud-desktop-1440x900.png') });
        }
        await page.setViewportSize({ width: 960, height: 900 });
        await page.waitForTimeout(120);
        const hudSnapOverflow = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
        assert.equal(hudSnapOverflow, true);
        if (SCREENSHOT_DIR) {
            await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'hud-desktop-snap-960x900.png') });
        }
        await page.keyboard.press('Escape');

        // Export 120-msg HTML archive and run Desktop-Only (>= 960px Tier 3) Gates 1-6
        await clickShadow(page, 'htmlBtn');
        const htmlDl = await waitForDownload(page, '.html', 0);
        const archiveUrl = 'https://archive.local/ui-120.html';
        const viewCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        await viewCtx.route('**/*', async (route) => {
            if (route.request().url() === archiveUrl) {
                await route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: htmlDl.text });
            } else {
                await route.abort('blockedbyclient');
            }
        });
        const vp = await viewCtx.newPage();
        await vp.goto(archiveUrl);

        // Gate 4: 0 native title= in exported HTML
        assert.equal(await vp.locator('[title]').count(), 0);
        assert.match(htmlDl.text, /<div class="dc-tooltip" id="dcTooltip" role="tooltip"><\/div>/);

        // Gate 1, 2, 6 across desktop matrix (1440x900 + 960x900 half-screen snap)
        for (const vpSize of [{ width: 1440, height: 900 }, { width: 960, height: 900 }]) {
            await vp.setViewportSize(vpSize);
            await vp.waitForTimeout(100);
            const metrics = await vp.evaluate(() => {
                const noOverflow = document.documentElement.scrollWidth <= window.innerWidth;
                const first = document.querySelector('.msg');
                const all = document.querySelectorAll('.msg');
                const last = all[all.length - 1];
                last.scrollIntoView({ block: 'end' });
                const lastRect = last.getBoundingClientRect();
                first.scrollIntoView({ block: 'start' });
                const bodyRect = document.querySelector('.msg-body').getBoundingClientRect();
                const issues = [];
                for (const ctrl of document.querySelectorAll('header a, header button, header input, header select')) {
                    ctrl.scrollIntoView({ block: 'center' });
                    const r = ctrl.getBoundingClientRect();
                    if (r.width === 0 || r.height === 0) continue;
                    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
                    if (hit !== ctrl && !ctrl.contains(hit)) issues.push('Control intercepted: ' + (ctrl.id || ctrl.tagName));
                }
                window.scrollTo(0, 0);
                return { noOverflow, msgCount: all.length, lastReachable: lastRect.bottom <= window.innerHeight + 2, bodyWidth: bodyRect.width, issues };
            });
            assert.equal(metrics.msgCount, 120);
            assert.equal(metrics.noOverflow, true, 'Overflow at ' + vpSize.width + 'x' + vpSize.height);
            assert.equal(metrics.lastReachable, true);
            assert.ok(metrics.bodyWidth <= 760, 'Measure too wide: ' + metrics.bodyWidth);
            assert.deepEqual(metrics.issues, []);
            if (SCREENSHOT_DIR) {
                const fname = vpSize.width === 1440 ? 'archive-desktop-1440x900.png' : 'archive-desktop-snap-960x900.png';
                await vp.screenshot({ path: path.join(SCREENSHOT_DIR, fname) });
            }
        }

        // Gate 4: WCAG 1.4.13 #dcTooltip focus open + viewport bounds + Escape close on archive
        const tipCheck = await vp.evaluate(() => {
            const trigger = document.querySelector('.compact-gutter-ts[data-tip]');
            if (!trigger) return { missing: true };
            trigger.focus();
            const tip = document.getElementById('dcTooltip');
            const tr = tip.getBoundingClientRect();
            const openState = {
                isOpen: tip.classList.contains('open'),
                role: tip.getAttribute('role'),
                hasText: (tip.textContent || '').trim().length > 0,
                inBounds: tr.left >= 0 && tr.right <= window.innerWidth,
                describedBy: trigger.getAttribute('aria-describedby')
            };
            return { missing: false, openState, focusedIsTrigger: document.activeElement === trigger };
        });
        assert.equal(tipCheck.missing, false);
        assert.equal(tipCheck.openState.isOpen, true);
        assert.equal(tipCheck.openState.role, 'tooltip');
        assert.equal(tipCheck.openState.hasText, true);
        assert.equal(tipCheck.openState.inBounds, true);
        assert.equal(tipCheck.openState.describedBy, 'dcTooltip');
        await vp.keyboard.press('Escape');
        const tipAfterEsc = await vp.evaluate(() => {
            const tip = document.getElementById('dcTooltip');
            const trigger = document.querySelector('.compact-gutter-ts[data-tip]');
            return {
                isOpen: tip.classList.contains('open'),
                pointerEvents: getComputedStyle(tip).pointerEvents,
                focusPreserved: document.activeElement === trigger
            };
        });
        assert.equal(tipAfterEsc.isOpen, false);
        assert.equal(tipAfterEsc.pointerEvents, 'none');
        assert.equal(tipAfterEsc.focusPreserved, true);

        // Gate 3 + Gate 6 Cozy layout measure + Gate 5 Light Theme screenshot
        await vp.setViewportSize({ width: 1440, height: 900 });
        await vp.click('#layoutBtn');
        assert.equal(await vp.textContent('#layoutBtn'), 'Compact');
        const cozyWidth = await vp.evaluate(() => document.querySelector('.msg-body').getBoundingClientRect().width);
        assert.ok(cozyWidth <= 760, 'Cozy measure too wide: ' + cozyWidth);
        await vp.click('#layoutBtn');
        await vp.click('#themeBtn');
        await vp.click('#themeBtn');
        assert.equal(await vp.textContent('#themeBtn'), 'Theme: Light');
        if (SCREENSHOT_DIR) {
            await vp.screenshot({ path: path.join(SCREENSHOT_DIR, 'archive-light-1440x900.png') });
        }

        await viewCtx.close();
        assert.equal(blockedUrls.length, 0);
    } finally {
        await context.close();
    }
});
