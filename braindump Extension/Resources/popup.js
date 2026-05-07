const $ = (id) => document.getElementById(id);

const port = browser.runtime.connect({ name: "braindump" });
const startedAt = Date.now();

const watchdog = setTimeout(() => {
    if ($("log").textContent.length === 0) {
        $("status").textContent = "No response from background — Safari may not have the latest build. Quit Safari + relaunch host app.";
        $("log-details").open = true;
    }
}, 4000);

port.onMessage.addListener((msg) => {
    clearTimeout(watchdog);
    appendLog(msg);
    switch (msg?.type) {
        case "connected":
            $("status").textContent = msg.busy
                ? `Previous run still in progress (age ${Math.round(msg.ageMs / 1000)}s)`
                : "Connected, starting…";
            break;
        case "busy":
            $("status").textContent = `Busy: a previous run is still active (${Math.round(msg.ageMs / 1000)}s old). Wait or reload extension.`;
            $("log-details").open = true;
            break;
        case "begin":
            $("status").textContent = `Dumping ${msg.total} tab${msg.total === 1 ? "" : "s"}…`;
            $("bar-fill").style.width = "0%";
            break;
        case "progress": {
            const host = safeHost(msg.url);
            $("status").textContent = `Dumping ${msg.i} of ${msg.total}${host ? " — " + host : ""}`;
            $("bar-fill").style.width = `${(msg.i / Math.max(1, msg.total)) * 100}%`;
            break;
        }
        case "tab-error":
            // surfaced inline in the log; status keeps progressing
            break;
        case "done":
            showResult(msg);
            break;
        case "error":
            $("status").textContent = `Error: ${msg.error}`;
            $("log-details").open = true;
            break;
        case "log":
            // status passthrough; just appears in log
            break;
    }
});

$("status").textContent = "Starting…";
port.postMessage({ type: "start" });

function showResult(msg) {
    $("status").textContent = "";
    $("bar-fill").style.width = "100%";
    const result = $("result");
    result.classList.remove("hidden");
    const tabs = `${msg.saved} tab${msg.saved === 1 ? "" : "s"}`;
    const skipped = msg.skipped > 0 ? ` · ${msg.skipped} skipped` : "";
    const errs = msg.errorCount > 0 ? ` · ${msg.errorCount} error${msg.errorCount === 1 ? "" : "s"}` : "";
    const dest = msg.downloadsPath
        ? `${escapeHtml(msg.downloadsPath)}/${escapeHtml(msg.sessionId)}/`
        : `~/Downloads/${escapeHtml(msg.sessionId)}/`;
    result.innerHTML =
        `<strong>Saved ${tabs}${skipped}${errs}</strong>` +
        `<div class="session">${dest}</div>`;
    if (msg.errorCount > 0) $("log-details").open = true;
}

function appendLog(msg) {
    const t = ((Date.now() - startedAt) / 1000).toFixed(2);
    const line = `[${t.padStart(6)}s] ${JSON.stringify(msg)}\n`;
    const log = $("log");
    log.textContent += line;
    log.scrollTop = log.scrollHeight;
}

function safeHost(url) {
    try { return new URL(url).host; } catch { return ""; }
}

function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({
        "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;",
    }[c]));
}
