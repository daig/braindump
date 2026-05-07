// braindump — background dump worker.
// Writes happen via native messaging to SafariWebExtensionHandler, since
// browser.downloads is not exposed to Safari Web Extensions in this version.

const NATIVE_APP = "sub.dev.braindump.Extension";
const NATIVE_TIMEOUT_MS = 10000;
const RUN_STALE_MS = 60000;

let activeRun = null;
let activeRunStartedAt = 0;

browser.runtime.onConnect.addListener((port) => {
    if (port.name !== "braindump") return;
    const stuck = activeRun && (Date.now() - activeRunStartedAt) < RUN_STALE_MS;
    // Confirm the channel the moment it opens, before any awaits.
    safeSend(port, { type: "connected", busy: !!stuck, ageMs: Date.now() - activeRunStartedAt });

    port.onMessage.addListener((msg) => {
        if (msg?.type !== "start") return;
        if (stuck) {
            safeSend(port, { type: "busy", ageMs: Date.now() - activeRunStartedAt });
            return;
        }
        activeRunStartedAt = Date.now();
        activeRun = runDump(port)
            .catch((err) => safeSend(port, { type: "error", error: errSummary(err).headline }))
            .finally(() => { activeRun = null; activeRunStartedAt = 0; });
    });
});

async function runDump(port) {
    const startedAt = new Date();
    const sessionId = "braindump-" + fmt(startedAt);
    const tabs = (await browser.tabs.query({ currentWindow: true }))
                    .sort((a, b) => a.index - b.index);
    const windowId = tabs[0]?.windowId;
    const originalActiveId = tabs.find((t) => t.active)?.id;
    const records = [];
    const errors = [];
    let saved = 0, skipped = 0;

    safeSend(port, { type: "begin", total: tabs.length, sessionId });

    const apiCheck = {
        browser: typeof browser !== "undefined",
        sendNativeMessage: typeof browser?.runtime?.sendNativeMessage === "function",
        scripting: typeof browser?.scripting?.executeScript === "function",
        captureVisibleTab: typeof browser?.tabs?.captureVisibleTab === "function",
    };
    log("api-check", apiCheck);
    safeSend(port, { type: "log", line: "api: " + JSON.stringify(apiCheck) });
    if (!apiCheck.sendNativeMessage) {
        safeSend(port, { type: "error", error: "browser.runtime.sendNativeMessage not available" });
        return;
    }

    // Probe: ping + tiny write
    let downloadsPath = "";
    try {
        const ping = await sendNative({ action: "ping" });
        log("ping", ping);
        safeSend(port, { type: "log", line: "ping: " + JSON.stringify(ping) });
        if (!ping?.ok) throw new Error("ping not ok: " + JSON.stringify(ping));
        downloadsPath = ping.downloadsPath || "";

        const probe = await nativeWrite(sessionId, "_probe.txt", utf8ToBase64("braindump probe ok"));
        log("probe-write", probe);
        safeSend(port, { type: "log", line: "probe write: " + JSON.stringify(probe) });
    } catch (err) {
        const s = errSummary(err);
        log("probe-fail", s.full);
        safeSend(port, { type: "error", error: "probe failed: " + s.headline });
        return;
    }

    for (let i = 0; i < tabs.length; i++) {
        const tab = tabs[i];
        const seq = String(i + 1).padStart(3, "0");
        safeSend(port, { type: "progress", i: i + 1, total: tabs.length, url: tab.url, title: tab.title });

        if (isPrivilegedUrl(tab.url)) {
            records.push({ index: tab.index, url: tab.url, title: tab.title || null, skipped: "privileged-url" });
            skipped++;
            continue;
        }

        try {
            if (!tab.active) {
                await browser.tabs.update(tab.id, { active: true });
                await waitForActivation(tab.id, 600);
                await sleep(150);
            }

            const exec = await browser.scripting.executeScript({
                target: { tabId: tab.id },
                func: () => ({ html: document.documentElement.outerHTML, title: document.title }),
            });
            const result = exec?.[0]?.result;
            if (!result) throw new Error("executeScript returned no result");

            const pngDataUrl = await browser.tabs.captureVisibleTab(windowId, { format: "png" });
            const pngBase64 = stripDataUrl(pngDataUrl);
            const slug = makeSlug(result.title || tab.title || tab.url);
            const htmlFile = `${seq}-${slug}.html`;
            const pngFile  = `${seq}-${slug}.png`;

            const htmlResp = await nativeWrite(sessionId, htmlFile, utf8ToBase64(result.html));
            if (!htmlResp?.ok) throw new Error("html write: " + (htmlResp?.error || "unknown"));
            const pngResp = await nativeWrite(sessionId, pngFile, pngBase64);
            if (!pngResp?.ok) throw new Error("png write: " + (pngResp?.error || "unknown"));

            records.push({
                index: tab.index,
                url: tab.url,
                title: result.title || tab.title || null,
                htmlFile, pngFile,
                capturedAt: new Date().toISOString(),
            });
            saved++;
        } catch (err) {
            const s = errSummary(err);
            log("tab-error", { i: i + 1, url: tab.url, err: s.full });
            errors.push({ url: tab.url, error: s.full });
            records.push({ index: tab.index, url: tab.url, title: tab.title || null, error: s.full });
            skipped++;
            safeSend(port, { type: "tab-error", url: tab.url, error: s.headline });
        }
    }

    if (originalActiveId != null) {
        try { await browser.tabs.update(originalActiveId, { active: true }); } catch {}
    }

    const indexJson = {
        session: sessionId,
        windowId,
        startedAt: startedAt.toISOString(),
        endedAt: new Date().toISOString(),
        tabCount: saved,
        skippedCount: skipped,
        tabs: records,
    };
    try {
        const r = await nativeWrite(sessionId, "index.json", utf8ToBase64(JSON.stringify(indexJson, null, 2)));
        if (!r?.ok) throw new Error(r?.error || "unknown");
    } catch (err) {
        const s = errSummary(err);
        log("index-error", s.full);
        errors.push({ url: "(index.json)", error: s.full });
        safeSend(port, { type: "tab-error", url: "(index.json)", error: s.headline });
    }

    await browser.storage.local.set({
        lastSession: { sessionId, saved, skipped, errors, endedAt: indexJson.endedAt, downloadsPath },
    });

    safeSend(port, { type: "done", sessionId, saved, skipped, errorCount: errors.length, downloadsPath });
}

async function nativeWrite(session, filename, base64) {
    return await sendNative({ action: "writeFile", session, filename, base64 });
}

async function sendNative(payload) {
    return Promise.race([
        browser.runtime.sendNativeMessage(NATIVE_APP, payload),
        new Promise((_, reject) =>
            setTimeout(() => reject(new Error(`native message timeout (${payload.action})`)), NATIVE_TIMEOUT_MS)
        ),
    ]);
}

function stripDataUrl(dataUrl) {
    const idx = dataUrl.indexOf(",");
    return idx >= 0 ? dataUrl.slice(idx + 1) : dataUrl;
}

function log(event, data) {
    try { console.log("[braindump]", event, JSON.stringify(data)); } catch { console.log("[braindump]", event); }
}

function safeSend(port, msg) {
    try { port.postMessage(msg); } catch {}
}

function errSummary(err) {
    if (err == null) return { headline: "(null)", full: "(null)" };
    if (typeof err === "string") return { headline: err, full: err };
    const name = err.name || "";
    const msg = err.message || "";
    const headline = (name && msg) ? `${name}: ${msg}` : (msg || name || "(no message)");
    const stack = err.stack ? "\n" + err.stack : "";
    return { headline, full: headline + stack };
}

function fmt(d) {
    const z = (n, w = 2) => String(n).padStart(w, "0");
    return `${d.getFullYear()}${z(d.getMonth() + 1)}${z(d.getDate())}-${z(d.getHours())}${z(d.getMinutes())}${z(d.getSeconds())}`;
}

function isPrivilegedUrl(url) {
    if (!url) return true;
    return /^(about|safari-web-extension|safari-extension|webkit|chrome|chrome-extension|moz-extension|file|data|view-source):/i.test(url);
}

function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
}

function waitForActivation(tabId, timeoutMs) {
    return new Promise((resolve) => {
        let settled = false;
        const onActivated = ({ tabId: t }) => {
            if (t !== tabId || settled) return;
            settled = true;
            browser.tabs.onActivated.removeListener(onActivated);
            clearTimeout(timer);
            resolve(true);
        };
        browser.tabs.onActivated.addListener(onActivated);
        const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            browser.tabs.onActivated.removeListener(onActivated);
            resolve(false);
        }, timeoutMs);
    });
}

function makeSlug(s) {
    if (!s) return "untitled";
    const out = String(s)
        .normalize("NFKD")
        .replace(/\p{M}/gu, "")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 60);
    return out || "untitled";
}

function utf8ToBase64(s) {
    const bytes = new TextEncoder().encode(s);
    let bin = "";
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
        bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(bin);
}
