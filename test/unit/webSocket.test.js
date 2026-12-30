const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const { randomUUID } = require('node:crypto');
const WebSocket = require('ws');

// Stands in for the real sign-in check, which opens the panel's database
const authPath = require.resolve('../../src/auth');
require.cache[authPath] = {
    id: authPath, filename: authPath, loaded: true,
    exports: { findUserById: async (id) => ({ id }), sessionStillValid: () => true }
};
const { initWebSocket } = require('../../src/websocket');

const LIMIT = { timeout: 30_000 };

// A live update server with one Minecraft server, and a stand-in session for
// requests that carry a cookie
async function start(t) {
    const serverId = randomUUID();
    const subscribers = new Set();
    const loaded = [];
    const proc = {
        state: 'running',
        commands: [],
        sendCommand(line) { this.commands.push(line); },
        subscribe(ws) { subscribers.add(ws); ws.send(JSON.stringify({ type: 'subscribed', serverId })); },
        unsubscribe: (ws) => subscribers.delete(ws)
    };
    const manager = {
        getProcess: (id) => (id === serverId ? proc : null),
        knowsServer: async (id) => id === serverId,
        getOrCreateProcess: async (id) => { loaded.push(id); return id === serverId ? proc : null; }
    };
    const session = (req, res, next) => {
        req.session = req.headers.cookie ? { passport: { user: 'someone' } } : {};
        next();
    };
    const httpServer = http.createServer();
    const wss = initWebSocket(httpServer, session, manager);
    httpServer.listen(0, '127.0.0.1');
    await once(httpServer, 'listening');
    const opened = [];
    t.after(async () => {
        for (const ws of [...opened, ...wss.clients]) ws.terminate();
        wss.close();
        await once(wss, 'close');
        httpServer.close();
    });
    const base = `ws://127.0.0.1:${httpServer.address().port}`;
    const connect = async (url, options) => {
        const ws = new WebSocket(url, options);
        opened.push(ws);
        ws.received = [];
        ws.on('message', (data) => ws.received.push(JSON.parse(data)));
        ws.on('error', () => {});
        await once(ws, 'open');
        return ws;
    };
    return {
        base, wss, proc, serverId, subscribers, loaded,
        signedIn: () => connect(base, { headers: { cookie: 'session' } }),
        status: () => connect(`${base}/ws/status`)
    };
}

async function until(check, what) {
    for (let i = 0; i < 500; i++) {
        if (check()) return;
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.fail(`timed out waiting for ${what}`);
}
const sendMany = (ws, count) => { for (let i = 0; i < count; i++) ws.send('{"type":"ping"}'); };

test('several people with many tabs open all get live updates', LIMIT, async (t) => {
    const live = await start(t);
    const tabs = await Promise.all(Array.from({ length: 60 }, live.signedIn));
    for (const tab of tabs) {
        tab.send(JSON.stringify({ type: 'subscribe', serverId: live.serverId }));
        sendMany(tab, 300);
    }
    await until(() => tabs.every((tab) => tab.received.length === 301), 'every reply');
    const line = 'x'.repeat(1000);
    for (let i = 0; i < 200; i++) for (const ws of live.subscribers) ws.send(JSON.stringify({ type: 'console', line }));
    await until(() => tabs.every((tab) => tab.received.length === 501), 'every console line');
    tabs[0].send(JSON.stringify({ type: 'command', serverId: live.serverId, line: 'y'.repeat(1000) }));
    await until(() => live.proc.commands.length === 1, 'the command');
    assert.ok(tabs.every((tab) => tab.readyState === WebSocket.OPEN));
});

test('a status page can follow many servers', LIMIT, async (t) => {
    const live = await start(t);
    const page = await live.status();
    for (let i = 0; i < 100; i++) page.send(JSON.stringify({ type: 'subscribe', serverId: i % 2 ? live.serverId : randomUUID() }));
    await until(() => page.received.length === 100, 'every reply');
    assert.ok(page.received.every((msg) => msg.type === 'subscribed'));
    assert.deepEqual([...[...live.wss.clients][0].subscribedServers], [live.serverId]);
    assert.ok(live.loaded.every((id) => id === live.serverId), 'only servers that exist are loaded');
});

test('a status page can send 200 messages between heartbeats', LIMIT, async (t) => {
    t.mock.timers.enable({ apis: ['setInterval'] });
    const live = await start(t);
    const page = await live.status();
    for (const total of [200, 400]) {
        sendMany(page, 200);
        await until(() => page.received.length === total, `${total} replies`);
        t.mock.timers.tick(30_000);
    }
    sendMany(page, 201);
    await once(page, 'close');
});

test('a status page that falls behind is disconnected', LIMIT, async (t) => {
    const live = await start(t);
    const page = await live.status();
    page.pause();
    const [ws] = live.wss.clients;
    for (let i = 0; i < 1000 && ws.readyState === WebSocket.OPEN; i++) ws.send('x'.repeat(32 * 1024));
    assert.notEqual(ws.readyState, WebSocket.OPEN);
    assert.ok(ws.bufferedAmount <= 64 * 1024);
});

test('a status page can send messages of up to 1 KB', LIMIT, async (t) => {
    const live = await start(t);
    const page = await live.status();
    const message = (length) => {
        const empty = JSON.stringify({ type: 'ping', padding: '' });
        return JSON.stringify({ type: 'ping', padding: 'x'.repeat(length - empty.length) });
    };
    page.send(message(1024));
    await until(() => page.received.length === 1, 'pong');
    page.send(message(1025));
    const [code] = await once(page, 'close');
    assert.equal(code, 1009);
});

test('the reply to an unknown message type is short', LIMIT, async (t) => {
    const live = await start(t);
    const panel = await live.signedIn();
    panel.send(JSON.stringify({ type: 'x'.repeat(5000) }));
    await until(() => panel.received.length === 1, 'the reply');
    assert.equal(panel.received[0].message, `Unknown message type: ${'x'.repeat(100)}`);
});

test('a message can come in up to 4 pieces', LIMIT, async (t) => {
    const live = await start(t);
    const page = await live.status();
    const inPieces = (pieces) => pieces.forEach((piece, i) => page.send(piece, { binary: false, fin: i === pieces.length - 1 }));
    inPieces(['{"type"', ':', '"ping"', '}']);
    await until(() => page.received.length === 1, 'pong');
    assert.equal(page.received[0].type, 'pong');
    inPieces(['{', '"type"', ':', '"ping"', '}']);
    const [code] = await once(page, 'close');
    assert.equal(code, 1008);
});

test('1000 status pages can be open at once, besides signed-in ones', LIMIT, async (t) => {
    const live = await start(t);
    const pages = [];
    for (let i = 0; i < 1000; i += 100) pages.push(...await Promise.all(Array.from({ length: 100 }, live.status)));
    const extra = new WebSocket(`${live.base}/ws/status`);
    const [err] = await once(extra, 'error');
    assert.match(err.message, /503/);
    const panel = await live.signedIn();
    pages[0].close();
    await until(() => live.wss.clients.size === 1000, 'the page to close');
    const next = await live.status();
    assert.equal(next.readyState, WebSocket.OPEN);
    assert.equal(panel.readyState, WebSocket.OPEN);
});
