const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const express = require('express');
const sharp = require('sharp');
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
    broadcastOperation: (id, operation, status, error, extra) => reports.push({ operation, status, error, ...extra }),
    broadcastServersUpdate: () => {},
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

// A save with a backup answers first, and says how it went in a message
async function savedBehindBackup(id, send) {
    reports.length = 0;
    const res = await send();
    assert.equal(res.status, 202, await res.text());
    for (let i = 0; i < 200; i++) {
        const report = reports.find((r) => r.operation === 'settings-save');
        if (report) return report;
        await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error('the save did not finish');
}

const backupsOf = (id) => fs.readdirSync(db.BACKUPS_DIR, { recursive: true }).filter((f) => f.startsWith(id) && f.endsWith('.zip')).length;
const propertiesOf = (id) => fs.readFileSync(path.join(db.SERVERS_DIR, id, 'server.properties'), 'utf8');
const iconOf = (id) => path.join(db.SERVERS_DIR, id, 'server-icon.png');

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

const picture = (width, height) => sharp({ create: { width, height, channels: 3, background: 'red' } }).png().toBuffer();
const settings = { name: 'One', port: 25565, memory: 1024 };

test('settings, MOTD and icon are saved with one backup and one restart', async (t) => {
    const id = await addServer();
    const order = [];
    t.mock.method(serverManager, 'getProcess', () => ({ state: 'running', config: {}, waitForState: async () => {} }));
    serverManager.stopServer = async () => { order.push(`stop: ${propertiesOf(id).trim()}`); };
    t.mock.method(serverManager, 'startServer', async () => {
        order.push(`start: ${/^motd=(.*)$/m.exec(propertiesOf(id))[1]}, ${fs.existsSync(iconOf(id))}`);
    });
    const form = new FormData();
    for (const [key, value] of Object.entries({ ...settings, seed: 'new', motd: 'Líne', extras: JSON.stringify({ autoRestart: true }), backup: true })) form.append(key, value);
    form.append('icon', new Blob([await picture(300, 120)], { type: 'image/png' }), 'wide.png');
    const report = await savedBehindBackup(id, () => fetch(`${base}/api/v1/servers/${id}/edit`, { method: 'POST', body: form }));
    assert.equal(report.status, 'complete');
    assert.deepEqual(order, ['stop: motd=hello', 'start: L\\u00edne, true']);
    const saved = await db.serversDb.get(`server_${id}`);
    assert.deepEqual([saved.seed, saved.autoRestart], ['new', true]);
    const { width, height } = await sharp(fs.readFileSync(iconOf(id))).metadata();
    assert.deepEqual([width, height], [64, 64]);
    assert.equal(backupsOf(id), 1);
});

test('the MOTD and icon can be sent to /edit without the settings', async () => {
    const id = await addServer({ memory: 2048 });
    const edit = (body) => post(`/api/v1/servers/${id}/edit`, body);
    assert.equal((await edit({ motd: 'Alone', icon: 'default' })).status, 200);
    assert.match(propertiesOf(id), /^motd=Alone$/m);
    assert.ok(fs.existsSync(iconOf(id)));
    const report = await savedBehindBackup(id, () => edit({ icon: 'none', backup: true }));
    assert.equal(report.status, 'complete');
    assert.ok(!fs.existsSync(iconOf(id)));
    assert.equal((await db.serversDb.get(`server_${id}`)).memory, 2048);
    // The rest is still needed for anything else
    assert.equal((await edit({ group: 'Alone' })).status, 400);
    for (const other of [{ memory: 1024 }, { group: 'Half' }, { version: '1.21.1' }]) {
        assert.equal((await edit({ motd: 'Half', ...other })).status, 400);
    }
    assert.match(propertiesOf(id), /^motd=Alone$/m);
    // As POST /motd takes it
    assert.equal((await edit({ motd: null })).status, 200);
    assert.match(propertiesOf(id), /^motd=A Minecraft Server$/m);
});

test('a backup made for the switches holds what they were before', async () => {
    const { restoreBackup, listBackups } = require('../../src/mc/BackupManager');
    const id = await addServer({ autoRestart: false, autoStart: false, statusPagePublic: true, advertisedIp: 'old.example.com', memory: 2048 });
    const edit = (body) => post(`/api/v1/servers/${id}/edit`, body);
    const values = async () => {
        const s = await db.serversDb.get(`server_${id}`);
        return [s.autoRestart, s.autoStart, s.statusPagePublic, s.advertisedIp, s.memory];
    };
    const report = await savedBehindBackup(id, () => edit({ extras: { autoRestart: true, autoStart: 'true', statusPagePublic: 'false', advertisedIp: ' new.example.com ' }, backup: true }));
    assert.equal(report.status, 'complete');
    assert.deepEqual(await values(), [true, true, false, 'new.example.com', 2048]);
    const [backup] = await listBackups(id);
    await restoreBackup(id, backup.id);
    // A restore leaves auto-start as it is
    assert.deepEqual(await values(), [false, true, true, 'old.example.com', 2048]);

    // Without a backup, and with a value that isn't one
    const res = await edit({ extras: { autoRestart: true, advertisedIp: null } });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).server.autoRestart, true);
    assert.deepEqual(await values(), [true, true, true, null, 2048]);
    for (const [extras, error] of [[{ autoRestart: 'yes' }, 'autoRestart must be true or false.'], ['not json', 'extras must be an object.'], [[], 'extras must be an object.']]) {
        const wrong = await edit({ extras, backup: true });
        assert.equal(wrong.status, 400);
        assert.equal((await wrong.json()).error, error);
    }
    assert.equal(backupsOf(id), 1);
});

test('an address set after a backup goes when the backup is restored', async () => {
    const { createBackup, restoreBackup } = require('../../src/mc/BackupManager');
    const id = await addServer();
    const backup = await createBackup(id, 'Before', 'manual');
    assert.equal((await post(`/api/v1/servers/${id}/advertisedip`, { value: 'first.example.com' })).status, 200);
    await restoreBackup(id, backup.id);
    assert.equal((await db.serversDb.get(`server_${id}`)).advertisedIp, null);
});

test('switches an older record never had go off when its backup is restored', async () => {
    const { createBackup, restoreBackup } = require('../../src/mc/BackupManager');
    const id = await addServer();
    const old = await db.serversDb.get(`server_${id}`);
    for (const key of ['autoRestart', 'autoStart', 'statusPagePublic']) delete old[key];
    await db.serversDb.set(`server_${id}`, old);
    const backup = await createBackup(id, 'Before', 'manual');
    const extras = { autoRestart: true, autoStart: true, statusPagePublic: true };
    assert.equal((await post(`/api/v1/servers/${id}/edit`, { extras })).status, 200);
    await restoreBackup(id, backup.id);
    const saved = await db.serversDb.get(`server_${id}`);
    // A restore leaves auto-start as it is
    assert.deepEqual([saved.autoRestart, saved.autoStart, saved.statusPagePublic], [false, true, false]);
});

test('a whole record sent back to /edit leaves the switches and address alone', async () => {
    const old = { autoRestart: false, autoStart: false, statusPagePublic: true, advertisedIp: 'old.example.com' };
    const now = { autoRestart: true, autoStart: true, statusPagePublic: false, advertisedIp: 'new.example.com' };
    const id = await addServer(now);
    const record = await db.serversDb.get(`server_${id}`);
    const res = await post(`/api/v1/servers/${id}/edit`, { ...record, ...old, autoRestart: null, memory: 4096 });
    assert.equal(res.status, 200);
    const saved = await db.serversDb.get(`server_${id}`);
    assert.equal(saved.memory, 4096);
    for (const key of Object.keys(now)) assert.equal(saved[key], now[key], key);
});

test('a wrong icon or setting is refused before anything is stopped or saved', async (t) => {
    const id = await addServer();
    t.mock.method(serverManager, 'getProcess', () => ({ state: 'running', config: {}, waitForState: async () => {} }));
    let stops = 0;
    serverManager.stopServer = async () => { stops++; };
    const send = (fields, file, type = 'image/png') => {
        const form = new FormData();
        for (const [key, value] of Object.entries({ ...settings, motd: 'Never', backup: true, ...fields })) form.append(key, value);
        if (file) form.append('icon', new Blob([file], { type }), 'icon.png');
        return fetch(`${base}/api/v1/servers/${id}/edit`, { method: 'POST', body: form });
    };
    const red = await picture(10, 10);
    for (const [what, res, error] of [
        ['a broken picture', await send({}, Buffer.from('junk')), 'Not a valid image.'],
        ['another kind of file', await send({}, red, 'image/jpeg'), 'Only PNG files are allowed.'],
        ['a made-up icon', await send({ icon: 'nope' }), 'icon must be a PNG file, default or none.'],
        ['a bad port with a good icon', await send({ port: 1 }, red), undefined],
        ['a made-up version', await send({ version: 'nope!' }), 'Invalid version format.'],
        ['an older version', await send({ version: '1.20' }), 'Version downgrades aren\'t permitted.']
    ]) {
        assert.equal(res.status, 400, what);
        const body = await res.json();
        if (error) assert.equal(body.error, error);
    }
    assert.equal(stops, 0);
    assert.equal(propertiesOf(id), 'motd=hello\n');
    assert.ok(!fs.existsSync(iconOf(id)));
    assert.equal(backupsOf(id), 0);
});

test('when one part fails after the backup, the server starts again and the backup stays', async (t) => {
    const id = await addServer();
    fs.mkdirSync(iconOf(id)); // so the icon can't be written
    t.mock.method(serverManager, 'getProcess', () => ({ state: 'running', config: {}, waitForState: async () => {} }));
    serverManager.stopServer = async () => {};
    let starts = 0;
    t.mock.method(serverManager, 'startServer', async () => { starts++; });
    const report = await savedBehindBackup(id, () => post(`/api/v1/servers/${id}/edit`, { ...settings, motd: 'Kept', icon: 'default', backup: true }));
    assert.equal(report.status, 'failed');
    assert.match(report.error, /^Not everything was saved\. /);
    assert.equal(starts, 1);
    assert.match(propertiesOf(id), /^motd=Kept$/m);
    assert.equal(backupsOf(id), 1);
});

test('a save behind a backup says which page asked for it', async () => {
    const { getEvents } = require('../../src/utils/eventLogger');
    const send = (id, headers, body) => savedBehindBackup(id, () => fetch(`${base}/api/v1/servers/${id}/edit`, {
        method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ ...settings, ...body, backup: true })
    }));
    const origins = async (id) => (await getEvents(id, { types: ['action'] })).map((e) => [e.message.split(':')[0], e.origin]);

    const id = await addServer();
    let report = await send(id, { 'X-Client-Id': 'tab-1' }, { seed: 'one' });
    assert.deepEqual([report.status, report.error.origin], ['complete', 'tab-1']);
    assert.deepEqual(await origins(id), [['Pre-edit backup created', 'tab-1']]);

    const broken = await addServer();
    fs.mkdirSync(iconOf(broken)); // so the icon can't be written
    report = await send(broken, { 'X-Client-Id': 'tab-2' }, { icon: 'default' });
    assert.deepEqual([report.status, report.origin], ['failed', 'tab-2']);
    assert.deepEqual(await origins(broken), [['Save failed', 'tab-2'], ['Pre-edit backup created', 'tab-2']]);

    // Nothing is added for a client that doesn't send one
    const plain = await addServer();
    report = await send(plain, {}, { seed: 'two' });
    assert.ok(!('origin' in report.error));
    assert.deepEqual(await origins(plain), [['Pre-edit backup created', undefined]]);
});

test('a switch changed during the backup isn\'t put back by the save', async () => {
    const id = await addServer({ autoRestart: false, advertisedIp: null });
    const done = savedBehindBackup(id, async () => {
        const res = await post(`/api/v1/servers/${id}/edit`, { ...settings, seed: 'later', backup: true });
        await post(`/api/v1/servers/${id}/autorestart`, { enabled: true });
        return res;
    });
    assert.equal((await done).status, 'complete');
    const saved = await db.serversDb.get(`server_${id}`);
    assert.deepEqual([saved.seed, saved.autoRestart], ['later', true]);
});
