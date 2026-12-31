const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// The Settings page's export, run with just enough of a page around it
const read = (name) => fs.readFileSync(path.join(__dirname, '../../public/js', name), 'utf8');
const exportPart = /\/\/ ── Export \/ Transfer ──[\s\S]*?\n\}\)\(\);/.exec(read('edit.js'))[0];

function element() {
    const listeners = {};
    return {
        dataset: {}, style: {}, checked: true, appendChild() {}, setAttribute() {},
        addEventListener(type, fn) { listeners[type] = fn; },
        click() { return listeners.click(); }
    };
}

function openPage(startReply = { ok: true }) {
    const elements = {};
    const listeners = [];
    const page = { toasts: [], calls: [], frames: [], timers: [] };
    const get = (id) => (elements[id] ||= element());
    get('export-controls').dataset.serverId = 'one';
    const context = vm.createContext({
        document: {
            getElementById: get,
            querySelector: () => null,
            createElement: () => { const el = element(); page.frames.push(el); return el; },
            addEventListener: (type, fn) => { if (type === 'craftbox:operation') listeners.push(fn); },
            body: element()
        },
        bootstrap: { Modal: { getInstance: () => null } },
        setTimeout: (fn, ms) => { page.timers.push({ fn, ms }); return page.timers.length; },
        clearTimeout: () => {},
        showOverlay() {}, hideOverlay() {},
        showToast: (message, type) => page.toasts.push([message, type]),
        isServerStopped: () => false,
        apiFetch: async (url, options) => {
            page.calls.push(`${options?.method || 'GET'} ${url}`);
            if (url.endsWith('/start')) return startReply;
            return { ok: true, data: { server: { state: 'stopped' } } };
        }
    });
    context.window = context;
    vm.runInContext(read('download.js') + '\n' + exportPart, context);

    page.run = async (ms) => {
        const due = page.timers.filter((timer) => timer.ms === ms);
        page.timers = page.timers.filter((timer) => timer.ms !== ms);
        for (const timer of due) await timer.fn();
    };
    // Stop & Export, as far as the download being asked for
    page.stopAndExport = async (startAfter) => {
        get('exportStartAfter').checked = startAfter;
        get('confirm-stop-export-btn').click();
        await new Promise(setImmediate);
        await page.run(2000);
        assert.equal(page.frames.length, 1, 'one download');
        assert.match(page.frames[0].src, /^\/api\/v1\/servers\/one\/export\?backups=true&events=true&dl=/);
        page.token = page.frames[0].src.split('dl=')[1];
    };
    page.report = async (status, extra = {}) => {
        const { token = page.token, ...rest } = extra;
        for (const fn of listeners) fn({ detail: { operation: 'download', status, payload: { token }, ...rest } });
        await new Promise(setImmediate);
    };
    page.starts = () => page.calls.filter((call) => call === 'POST /api/v1/servers/one/start').length;
    return page;
}

test('Start server after export starts it once the download has finished', async () => {
    const page = openPage();
    await page.stopAndExport(true);
    await page.report('progress');
    await page.report('complete', { token: 'another-page' });
    assert.equal(page.starts(), 0, 'started too early');
    await page.report('complete');
    await page.report('complete');
    assert.equal(page.starts(), 1);
    assert.deepEqual(page.toasts.map(([, type]) => type), ['success']);
});

test('a download that takes minutes still starts the server at its end', async () => {
    const page = openPage();
    await page.stopAndExport(true);
    await page.run(60000);
    assert.equal(page.starts(), 0);
    await page.report('complete');
    assert.equal(page.starts(), 1);
});

test('the server is not started after a failed or cancelled download, or when not asked', async () => {
    for (const [startAfter, status] of [[true, 'failed'], [true, 'cancelled'], [false, 'complete']]) {
        const page = openPage();
        await page.stopAndExport(startAfter);
        await page.report(status);
        await page.report('complete');
        assert.equal(page.starts(), 0, `${status}, box ${startAfter}`);
    }
});

test('a refused start shows why', async () => {
    const error = 'Port 25565 is in use by "Other". Stop that server, or change this one\'s port.';
    const page = openPage({ ok: false, data: { error } });
    await page.stopAndExport(true);
    await page.report('complete');
    assert.deepEqual(page.toasts.at(-1), [error, 'danger']);
});
