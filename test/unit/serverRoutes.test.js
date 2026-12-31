const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const express = require('express');
const { ZipArchive } = require('archiver');
const db = require('./tempDb');

// The real routes, with their data in a temporary folder
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'craftbox-routes-'));
db.SERVERS_DIR = path.join(data, 'servers');
db.BACKUPS_DIR = path.join(data, 'backups');
fs.mkdirSync(db.SERVERS_DIR);
fs.mkdirSync(db.BACKUPS_DIR);

const started = [];
const reports = [];
const serverManager = {
    getProcess: () => null,
    getState: (server) => server.state,
    isRestarting: () => false,
    broadcastOperation: (id, operation, status, error, extra) => reports.push({ status, ...extra }),
    startServer: async (id) => { started.push(id); },
    async setOperationalState(id, state) {
        const server = await db.serversDb.get(`server_${id}`);
        await db.serversDb.set(`server_${id}`, { ...server, state });
    }
};
let server;
let base;

test.before(async () => {
    const app = express();
    app.set('serverManager', serverManager);
    app.use(express.json(), express.urlencoded({ extended: false }));
    app.use((req, res, next) => {
        req.user = { username: 'someone' };
        req.session = {};
        req.isAuthenticated = () => true;
        next();
    });
    app.use('/api/v1', require('../../src/routes/api-v1/servers'));
    app.use(require('../../src/routes/servers'));
    app.use((err, req, res, next) => res.status(500).json({ error: err.message }));
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => {
    server.closeAllConnections();
    server.close();
    fs.rmSync(data, { recursive: true, force: true });
});

async function addServer(fields = {}) {
    const id = crypto.randomUUID();
    fs.mkdirSync(path.join(db.SERVERS_DIR, id));
    fs.writeFileSync(path.join(db.SERVERS_DIR, id, 'server.properties'), 'motd=hello\n');
    await db.serversDb.set(`server_${id}`, { id, name: 'One', state: 'stopped', port: 25565, memory: 1024, version: '1.21', ...fields });
    return id;
}

const post = (url, body) => fetch(base + url, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
});

function zip(files) {
    return new Promise((resolve, reject) => {
        const archive = new ZipArchive();
        const chunks = [];
        archive.on('data', (chunk) => chunks.push(chunk));
        archive.on('end', () => resolve(Buffer.concat(chunks)));
        archive.on('error', reject);
        for (const [name, content] of Object.entries(files)) archive.append(content, { name });
        archive.finalize();
    });
}

test('only a whole server id finds a server', async () => {
    const id = await addServer({ extra: { id: 'other', name: 'Other', state: 'stopped' } });
    assert.equal((await fetch(`${base}/api/v1/servers/${id}/files`)).status, 200);
    const urls = ['/api/v1/servers/ID', '/api/v1/servers/ID/files', '/api/v1/servers/ID/export', '/servers/ID/download?path=server.properties', '/servers/ID/download-zip'];
    for (const wrong of [`${id}.extra`, `${id}.name`, `${id}x`, 'extra']) {
        for (const url of urls) {
            const res = await fetch(base + url.replace('ID', wrong));
            assert.equal(res.status, 404, `${url} for ${wrong.replace(id, 'ID')}`);
        }
        assert.equal((await post(`/api/v1/servers/${wrong}/properties`, { motd: 'changed' })).status, 404);
    }
});

test('an export never starts the server', async () => {
    const id = await addServer();
    const url = `${base}/api/v1/servers/${id}/export`;
    for (const query of ['', '?start=true', '?start=1&backups=true&events=true']) {
        const res = await fetch(url + query);
        assert.equal(res.status, 200);
        assert.match(res.headers.get('content-disposition'), /One\.cbx/);
        assert.ok((await res.arrayBuffer()).byteLength > 0);
    }
    const posted = await post(`/api/v1/servers/${id}/export`, { start: true });
    assert.equal(posted.status, 404);
    // Before 1.3.3 the start came just after the download ended
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.deepEqual(started, []);
});

test('an export that is refused tells the page why', async () => {
    const id = await addServer({ state: 'running' });
    reports.length = 0;
    const res = await fetch(`${base}/api/v1/servers/${id}/export?dl=mine`);
    assert.equal(res.status, 409);
    assert.deepEqual(reports.map((r) => [r.status, r.token]), [['failed', 'mine']]);
});

test('an imported server arrives with auto-start off', async () => {
    const importServer = async (autoStart) => {
        const archive = await zip({
            'craftbox-manifest.json': JSON.stringify({
                format: 'craftbox-server-export', formatVersion: 1,
                server: { id: crypto.randomUUID(), name: 'Moved', serverType: 'vanilla', version: '1.21', port: 25999, memory: 1024, autoStart }
            }),
            'server/server.properties': 'motd=moved\n'
        });
        const form = new FormData();
        form.append('archive', new Blob([archive]), 'Moved.cbx');
        const res = await fetch(`${base}/api/v1/servers/import`, { method: 'POST', body: form });
        const body = await res.json();
        assert.equal(res.status, 201, JSON.stringify(body));
        for (let i = 0; i < 200; i++) {
            const saved = await db.serversDb.get(`server_${body.server.id}`);
            if (saved.state !== 'provisioning') return { saved, warnings: body.warnings };
            await new Promise((resolve) => setTimeout(resolve, 25));
        }
        throw new Error('the import did not finish');
    };
    const on = await importServer(true);
    assert.equal(on.saved.state, 'stopped');
    assert.equal(on.saved.autoStart, false);
    assert.ok(on.warnings.some((w) => /auto-start/i.test(w)), 'no warning');
    await db.serversDb.delete(`server_${on.saved.id}`);
    const off = await importServer(false);
    assert.deepEqual(off.warnings, []);
});

test('restoring a backup keeps the auto-start setting the server has now', async () => {
    const { createBackup, restoreBackup } = require('../../src/mc/BackupManager');
    for (const [then, now] of [[true, false], [false, true], [true, undefined]]) {
        const id = await addServer({ autoStart: then, memory: 1024 });
        const backup = await createBackup(id, 'Before', 'manual');
        const saved = await db.serversDb.get(`server_${id}`);
        await db.serversDb.set(`server_${id}`, { ...saved, autoStart: now, memory: 2048 });
        await restoreBackup(id, backup.id);
        const restored = await db.serversDb.get(`server_${id}`);
        assert.equal(restored.autoStart, now);
        assert.equal(restored.memory, 1024, 'the other settings come back');
    }
});

test('auto-start turned off while a backup is restored stays off', async (t) => {
    const { createBackup, restoreBackup } = require('../../src/mc/BackupManager');
    const StreamZip = require('node-stream-zip');
    const id = await addServer({ autoStart: true });
    const backup = await createBackup(id, 'Before', 'manual');
    const stream = StreamZip.async.prototype.stream;
    let files = 0;
    t.mock.method(StreamZip.async.prototype, 'stream', async function (name) {
        if (name === 'craftbox-config.json') return stream.call(this, name);
        files++;
        const res = await post(`/api/v1/servers/${id}/autostart`, { enabled: false });
        assert.equal(res.status, 200);
        return stream.call(this, name);
    });
    await restoreBackup(id, backup.id);
    assert.ok(files > 0);
    assert.equal((await db.serversDb.get(`server_${id}`)).autoStart, false);
});
