const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { ZipArchive } = require('archiver');
const express = require('express');
const StreamZip = require('node-stream-zip');
const db = require('./tempDb');

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'craftbox-archive-')));
db.SERVERS_DIR = path.join(base, 'servers');
db.BACKUPS_DIR = path.join(base, 'backups');
fs.mkdirSync(db.SERVERS_DIR);
fs.mkdirSync(db.BACKUPS_DIR);

const { planServerArchive } = require('../../src/utils/serverCopy');
const {
    createBackup, planBackup, checkRestore, restoreBackup, isBackupInProgress, tryAcquireBackupLock, releaseBackupLock
} = require('../../src/mc/BackupManager');
const BackupScheduler = require('../../src/mc/BackupScheduler');

const operations = [];
let state = 'stopped';
const calls = [];
const fakeProcess = {
    get state() { return state; },
    sendCommand: () => {},
    waitForState: async () => {}
};
const serverManager = {
    getProcess: () => fakeProcess,
    getState: () => state,
    isRestarting: () => false,
    assertPortFree: () => {},
    broadcastOperation: (id, operation, status, payload) => operations.push({ id, operation, status, payload }),
    startServer: async () => { calls.push('start'); state = 'running'; },
    stopServer: async () => { calls.push('stop'); state = 'stopped'; },
    setOperationalState: async (id, next) => { calls.push(next); state = next; }
};
let web;
let url;

test.before(async () => {
    const app = express();
    app.set('serverManager', serverManager);
    app.use(express.json());
    app.use((req, res, next) => {
        req.user = { username: 'someone' };
        next();
    });
    app.use(require('../../src/routes/api-v1/backups'));
    app.use(require('../../src/routes/api-v1/servers'));
    web = app.listen(0, '127.0.0.1');
    await once(web, 'listening');
    url = `http://127.0.0.1:${web.address().port}`;
});
test.after(() => {
    web.closeAllConnections();
    web.close();
    fs.rmSync(base, { recursive: true, force: true });
});
test.beforeEach(() => {
    state = 'stopped';
    calls.length = 0;
    operations.length = 0;
});

// ── Helpers ──

async function setup() {
    const id = crypto.randomUUID();
    const dir = path.join(db.SERVERS_DIR, id);
    const disk = path.join(base, `disk-${id}`);
    fs.mkdirSync(dir);
    fs.mkdirSync(disk);
    write(path.join(dir, 'server.properties'), 'motd=hello\n');
    await db.serversDb.set(`server_${id}`, { id, name: 'One', state: 'stopped', port: 25565, memory: 1024, version: '1.21', serverType: 'vanilla' });
    return { id, dir, disk };
}
function write(file, content = 'x') {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
}
const read = (...parts) => fs.readFileSync(path.join(...parts), 'utf8');
const isLink = (...parts) => fs.lstatSync(path.join(...parts)).isSymbolicLink();
const linkDir = (target, at) => {
    fs.mkdirSync(path.dirname(at), { recursive: true });
    fs.symlinkSync(target, at, 'junction');
};
function linkedWorld(disk, at, name = 'world') {
    write(path.join(disk, name, 'level.dat'), `level of ${name}`);
    write(path.join(disk, name, 'region', 'r.0.0.mca'), 'region');
    linkDir(path.join(disk, name), at);
}
const zipOf = (backup) => path.join(db.BACKUPS_DIR, backup.serverId, backup.filename);
async function entriesOf(file) {
    const zip = new StreamZip.async({ file });
    try {
        return Object.keys(await zip.entries()).filter(name => name !== 'craftbox-config.json').sort();
    } finally {
        await zip.close();
    }
}
const plan = async (dir) => (await planServerArchive(dir, { action: 'backed up' })).entries;
const files = async (dir) => (await plan(dir)).filter(e => e.type === 'file').map(e => e.name).sort();
const links = async (dir) => (await plan(dir)).filter(e => e.type === 'link').map(e => e.name).sort();

// A backup of whatever `fill` puts in the archive
async function backupOf(id, fill) {
    const backup = { id: crypto.randomUUID(), serverId: id, name: 'Old', filename: `${crypto.randomUUID()}.zip`, createdAt: new Date().toISOString(), type: 'manual' };
    fs.mkdirSync(path.dirname(zipOf(backup)), { recursive: true });
    const archive = new ZipArchive();
    const out = fs.createWriteStream(zipOf(backup));
    archive.pipe(out);
    fill(archive);
    archive.finalize();
    await once(out, 'close');
    await db.backupsDb.set(`backup_${backup.id}`, backup);
    return backup;
}
// One as 1.3.3 made it, with every link stored as a link
const oldBackup = (id, dir) => backupOf(id, archive => archive.directory(dir, false));
// Give the folders in `free` this many free bytes. Once a test, as a second
// mock can't be undone.
function freeSpace(t, free) {
    const real = fs.statfsSync;
    t.mock.method(fs, 'statfsSync', (place, ...rest) =>
        free.has(place) ? { bavail: free.get(place), bsize: 1 } : real(place, ...rest));
}
const post = (route, body = {}) => fetch(url + route, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
});
async function finished(operation) {
    for (let i = 0; i < 200; i++) {
        const found = operations.find(o => o.operation === operation && ['complete', 'failed'].includes(o.status));
        if (found) return found;
        await new Promise(resolve => setTimeout(resolve, 25));
    }
    throw new Error(`the ${operation} did not finish`);
}

// ── Backing up and restoring ──

test('a linked world is backed up and comes back as a real folder', async () => {
    const { id, dir, disk } = await setup();
    for (const name of ['world', 'world_nether', 'world_the_end']) linkedWorld(disk, path.join(dir, name), name);
    const backup = await createBackup(id, 'One');
    assert.ok((await entriesOf(zipOf(backup))).includes('world_nether/region/r.0.0.mca'));

    write(path.join(disk, 'world', 'level.dat'), 'played since');
    write(path.join(dir, 'added.txt'));
    assert.deepEqual(await restoreBackup(id, backup.id), { warning: null });
    for (const name of ['world', 'world_nether', 'world_the_end']) {
        assert.equal(isLink(dir, name), false, name);
        assert.equal(read(dir, name, 'level.dat'), `level of ${name}`);
        assert.equal(read(dir, name, 'region', 'r.0.0.mca'), 'region');
    }
    assert.equal(fs.existsSync(path.join(dir, 'added.txt')), false);
    assert.equal(read(disk, 'world', 'level.dat'), 'played since', 'the files the link led to are left alone');

    // And again, now that it's a real folder
    write(path.join(dir, 'world', 'level.dat'), 'changed');
    await restoreBackup(id, backup.id);
    assert.equal(read(dir, 'world', 'level.dat'), 'level of world');
});

test('links within the folder come back as links', async () => {
    const { id, dir } = await setup();
    write(path.join(dir, 'saves', 'main', 'level.dat'), 'level');
    linkDir(path.join(dir, 'saves', 'main'), path.join(dir, 'world'));
    linkDir(path.join(dir, 'world'), path.join(dir, 'alias'));
    const backup = await createBackup(id, 'One');
    assert.deepEqual(await restoreBackup(id, backup.id), { warning: null });
    for (const name of ['world', 'alias']) {
        assert.equal(isLink(dir, name), true, name);
        assert.equal(read(dir, name, 'level.dat'), 'level');
    }
});

test('a link to something else is not followed, and is still there after a restore', async () => {
    const { id, dir, disk } = await setup();
    write(path.join(disk, 'mods', 'a.jar'));
    linkDir(path.join(disk, 'mods'), path.join(dir, 'mods'));
    const backup = await createBackup(id, 'One');
    assert.deepEqual(await entriesOf(zipOf(backup)), ['mods', 'server.properties']);
    assert.deepEqual(await restoreBackup(id, backup.id), { warning: null });
    assert.equal(fs.realpathSync(path.join(dir, 'mods')), path.join(disk, 'mods'));
});

test('a link in a linked world is made again when the world becomes a real folder', async () => {
    const { id, dir, disk } = await setup();
    linkedWorld(disk, path.join(dir, 'world'));
    write(path.join(disk, 'packs', 'readme.txt'));
    linkDir(path.join(disk, 'packs'), path.join(disk, 'world', 'datapacks'));
    const backup = await createBackup(id, 'One');
    assert.equal((await entriesOf(zipOf(backup))).includes('world/datapacks/readme.txt'), false);
    assert.deepEqual(await restoreBackup(id, backup.id), { warning: null });
    assert.equal(isLink(dir, 'world'), false);
    assert.equal(fs.realpathSync(path.join(dir, 'world', 'datapacks')), path.join(disk, 'packs'));
});

test('the logs are backed up, and a restore never writes through a linked logs folder', async () => {
    const { id, dir, disk } = await setup();
    write(path.join(dir, 'logs', 'latest.log'), 'then');
    const backup = await createBackup(id, 'One');
    assert.ok((await entriesOf(zipOf(backup))).includes('logs/latest.log'));
    fs.rmSync(path.join(dir, 'logs'), { recursive: true });
    write(path.join(disk, 'latest.log'), 'now');
    linkDir(disk, path.join(dir, 'logs'));
    await restoreBackup(id, backup.id);
    assert.equal(read(disk, 'latest.log'), 'now');
});

// ── Backups made before worlds were followed ──

test('an older backup that holds only the link keeps the world and says so', async () => {
    const { id, dir, disk } = await setup();
    write(path.join(dir, 'ops.json'), 'then');
    linkedWorld(disk, path.join(dir, 'world'));
    const backup = await oldBackup(id, dir);
    write(path.join(dir, 'ops.json'), 'now');

    const said = `This backup doesn't include "world", so the current one was kept.`;
    assert.deepEqual(await restoreBackup(id, backup.id), { warning: said });
    assert.equal(read(dir, 'ops.json'), 'then');
    assert.equal(isLink(dir, 'world'), true);
    assert.equal(read(dir, 'world', 'level.dat'), 'level of world');

    // A real folder in its place may be the only copy of that world
    fs.unlinkSync(path.join(dir, 'world'));
    write(path.join(dir, 'world', 'level.dat'), 'the only copy');
    assert.deepEqual(await restoreBackup(id, backup.id), { warning: said });
    assert.equal(read(dir, 'world', 'level.dat'), 'the only copy');

    fs.rmSync(path.join(dir, 'world'), { recursive: true });
    assert.deepEqual(await restoreBackup(id, backup.id), { warning: `This backup doesn't include "world".` });
    assert.equal(fs.existsSync(path.join(dir, 'world')), false, 'no link out of the folder is made from a backup');
});

test('an older backup with a nested or second linked world keeps them all', async () => {
    const { id, dir, disk } = await setup();
    write(path.join(dir, 'server.properties'), 'level-name=saves/main\n');
    write(path.join(dir, 'saves', 'notes.txt'), 'then');
    for (const name of ['main', 'main_nether', 'main_the_end']) linkedWorld(disk, path.join(dir, 'saves', name), name);
    const backup = await oldBackup(id, dir);
    write(path.join(dir, 'saves', 'notes.txt'), 'now');
    write(path.join(dir, 'saves', 'added.txt'));
    assert.deepEqual(await restoreBackup(id, backup.id),
        { warning: `This backup doesn't include "saves/main" and 2 more, so the current ones were kept.` });
    assert.equal(read(dir, 'saves', 'main', 'level.dat'), 'level of main');
    assert.equal(read(dir, 'saves', 'notes.txt'), 'then');
    assert.equal(fs.existsSync(path.join(dir, 'saves', 'added.txt')), false);
});

test('an older backup without links restores as before', async () => {
    const { id, dir } = await setup();
    write(path.join(dir, 'world', 'level.dat'), 'then');
    fs.mkdirSync(path.join(dir, 'empty'));
    const backup = await oldBackup(id, dir);
    write(path.join(dir, 'world', 'level.dat'), 'now');
    fs.rmdirSync(path.join(dir, 'empty'));
    assert.deepEqual(await restoreBackup(id, backup.id), { warning: null });
    assert.equal(read(dir, 'world', 'level.dat'), 'then');
    assert.equal(fs.existsSync(path.join(dir, 'empty')), true);
});

test('an older backup that lacks part of the world, or its container, says so', async () => {
    const { id, dir, disk } = await setup();
    write(path.join(dir, 'world', 'level.dat'));
    write(path.join(disk, 'fast', 'r.0.0.mca'));
    linkDir(path.join(disk, 'fast'), path.join(dir, 'world', 'region'));
    assert.deepEqual(await restoreBackup(id, (await oldBackup(id, dir)).id),
        { warning: `This backup doesn't include "world/region", so the current one was kept.` });

    const other = await setup();
    write(path.join(other.dir, 'bukkit.yml'), 'settings:\n  world-container: worlds\n');
    write(path.join(other.disk, 'world', 'level.dat'));
    linkDir(other.disk, path.join(other.dir, 'worlds'));
    assert.deepEqual(await restoreBackup(other.id, (await oldBackup(other.id, other.dir)).id),
        { warning: `This backup doesn't include "worlds", so the current one was kept.` });
});

test('a real world is never replaced by a link that led out of the folder', async () => {
    const said = (names) => ({ warning: `This backup doesn't include ${names} kept.` });
    // From Windows, to another drive or to a folder on the same one
    for (const target of ['D:/worlds/world', 'D:\\worlds\\world', '..\\..\\disk\\world', '\\\\nas\\world', '/mnt/world']) {
        const { id, dir } = await setup();
        write(path.join(dir, 'world', 'level.dat'), 'the only copy');
        const backup = await backupOf(id, archive => archive.symlink('world', target));
        assert.deepEqual(await restoreBackup(id, backup.id), said('"world", so the current one was'), target);
        assert.equal(read(dir, 'world', 'level.dat'), 'the only copy', target);
    }
    // Through another link in the folder
    const { id, dir, disk } = await setup();
    write(path.join(disk, 'level.dat'));
    linkDir(disk, path.join(dir, 'big'));
    linkDir(path.join(dir, 'big'), path.join(dir, 'world'));
    const backup = await backupOf(id, archive => {
        archive.symlink('big', '/mnt/disk');
        archive.symlink('world', 'big');
    });
    fs.unlinkSync(path.join(dir, 'world'));
    write(path.join(dir, 'world', 'level.dat'), 'the only copy');
    await restoreBackup(id, backup.id);
    assert.equal(read(dir, 'world', 'level.dat'), 'the only copy');
});

test('an older backup says so when the world it links to is empty now', async () => {
    const { id, dir, disk } = await setup();
    linkDir(disk, path.join(dir, 'world'));
    assert.deepEqual(await restoreBackup(id, (await oldBackup(id, dir)).id),
        { warning: `This backup doesn't include "world", so the current one was kept.` });
});

// ── Archives that were not made by Craftbox ──

test('no archive can write or link outside the folder', async () => {
    const refused = [
        // Beneath another link, so .. starts somewhere else
        (archive) => {
            archive.append('x', { name: 'shallow/a.txt' });
            archive.symlink('a/b/dir', '../../shallow');
            archive.symlink('a/b/dir/out', '../../../victim');
        },
        // A file where the archive has a folder too
        (archive) => {
            archive.symlink('m/m', '/nowhere');
            archive.append('changed', { name: 'm' });
        },
        (archive) => {
            archive.symlink('m', 'n');
            archive.append('changed', { name: 'm/a.txt' });
        }
    ];
    for (const fill of refused) {
        const { id, dir } = await setup();
        write(path.join(dir, 'keep.txt'));
        const backup = await backupOf(id, fill);
        await assert.rejects(restoreBackup(id, backup.id), /^Error: Zip entry escapes target directory/);
        assert.deepEqual(fs.readdirSync(dir).sort(), ['keep.txt', 'server.properties'], 'nothing was deleted');
    }

    // Links that only lead out by way of each other
    const { id, dir } = await setup();
    const backup = await backupOf(id, archive => {
        archive.append('x', { name: 'a/b/c/file.txt' });
        archive.symlink('up', 'a/b/c');
        archive.symlink('fine', 'up/../c/file.txt');
        archive.symlink('out', 'up/../../../../x');
        archive.symlink('loop', 'loop');
    });
    const { warning } = await restoreBackup(id, backup.id);
    assert.equal(warning, `This backup doesn't include "out" and 1 more.`);
    assert.deepEqual(fs.readdirSync(dir).sort(), ['a', 'fine', 'up']);
    assert.equal(read(dir, 'fine'), 'x');
});

test('a file is never written into a folder that has its name', async () => {
    const { id, dir } = await setup();
    write(path.join(dir, 'logs', 'latest.log'), 'now');
    const backup = await backupOf(id, archive => archive.append('x', { name: 'logs' }));
    await restoreBackup(id, backup.id);
    assert.deepEqual(fs.readdirSync(path.join(dir, 'logs')), ['latest.log']);
});

test('a disk that holds no links gets a copy instead', async (t) => {
    const { id, dir } = await setup();
    write(path.join(dir, 'saves', 'main', 'level.dat'), 'level');
    linkDir(path.join(dir, 'saves', 'main'), path.join(dir, 'world'));
    const backup = await createBackup(id, 'One');
    t.mock.method(fs.promises, 'symlink', async () => { throw Object.assign(new Error('no links'), { code: 'EOPNOTSUPP' }); });
    assert.deepEqual(await restoreBackup(id, backup.id), { warning: null });
    assert.equal(isLink(dir, 'world'), false);
    assert.equal(read(dir, 'world', 'level.dat'), 'level');

    // Whatever the order, a copy holds what else was linked into it
    const second = await backupOf(id, archive => {
        archive.append('level', { name: 'saves/main/level.dat' });
        archive.append('region', { name: 'fast/r.0.0.mca' });
        archive.symlink('world', 'saves/main');
        archive.symlink('saves/main/region', '../../fast');
    });
    assert.deepEqual(await restoreBackup(id, second.id), { warning: null });
    assert.equal(read(dir, 'world', 'region', 'r.0.0.mca'), 'region');

    t.mock.method(fs.promises, 'cp', async () => { throw Object.assign(new Error('full'), { code: 'ENOSPC' }); });
    assert.deepEqual(await restoreBackup(id, backup.id), { warning: `Couldn't restore the link "world".` });
});

test('a restore keeps lost+found, and is refused if a folder can\'t be emptied', { skip: process.platform === 'win32' || process.getuid() === 0 }, async (t) => {
    const { id, dir } = await setup();
    write(path.join(dir, 'world', 'level.dat'), 'then');
    const found = path.join(dir, 'world', 'lost+found');
    fs.mkdirSync(found, { mode: 0 });
    const backup = await createBackup(id, 'One');
    write(path.join(dir, 'world', 'level.dat'), 'now');
    write(path.join(dir, 'world', 'added.txt'));
    assert.deepEqual(await restoreBackup(id, backup.id), { warning: null });
    assert.deepEqual(fs.readdirSync(path.join(dir, 'world')).sort(), ['level.dat', 'lost+found']);
    assert.equal(read(dir, 'world', 'level.dat'), 'then');

    write(path.join(dir, 'world', 'level.dat'), 'now');
    const locked = path.join(dir, 'zz');
    fs.mkdirSync(locked, { mode: 0 });
    t.after(() => { for (const folder of [found, locked]) fs.chmodSync(folder, 0o755); });
    await assert.rejects(restoreBackup(id, backup.id), { code: 'EACCES' });
    state = 'running';
    assert.equal((await post(`/servers/${id}/backups/${backup.id}/restore`)).status, 409);
    assert.deepEqual(calls, [], 'the server was not stopped');
    assert.equal(read(dir, 'world', 'level.dat'), 'now', 'nothing was deleted');
});

test('a file deleted while a restore is checked is no reason to refuse it', async (t) => {
    const { id, dir } = await setup();
    const backup = await createBackup(id, 'One');
    write(path.join(dir, 'session.tmp'));
    const lstat = fs.promises.lstat;
    t.mock.method(fs.promises, 'lstat', async (place, ...rest) => {
        if (String(place).endsWith('session.tmp')) fs.rmSync(place, { force: true });
        return lstat(place, ...rest);
    });
    await checkRestore(id, backup.id);
});

test('an import logs and records a link that could not be made', async (t) => {
    const { id, dir } = await setup();
    write(path.join(dir, 'saves', 'main', 'level.dat'));
    linkDir(path.join(dir, 'saves', 'main'), path.join(dir, 'world'));
    const archive = await (await fetch(`${url}/servers/${id}/export`)).arrayBuffer();
    const refuse = (code) => async () => { throw Object.assign(new Error(code), { code }); };
    t.mock.method(fs.promises, 'symlink', refuse('EPERM'));
    t.mock.method(fs.promises, 'cp', refuse('ENOSPC'));
    const form = new FormData();
    form.append('archive', new Blob([archive]), 'One.cbx');
    const imported = await (await fetch(`${url}/servers/import`, { method: 'POST', body: form })).json();
    const { payload } = await finished('import');
    const said = `Couldn't restore the link "world".`;
    assert.ok(payload.warnings.includes(said));
    const events = (await db.eventsDb.all()).map(e => e.value).filter(e => e.serverId === imported.server.id);
    assert.ok(events.some(e => e.message === said), JSON.stringify(events));
});

test('links stay within the folder when the data folder is a link itself', async (t) => {
    const { id, dir } = await setup();
    write(path.join(dir, 'saves', 'main', 'level.dat'));
    linkDir(path.join(dir, 'saves', 'main'), path.join(dir, 'world'));
    const backup = await createBackup(id, 'One');
    const real = db.SERVERS_DIR;
    const entry = path.join(base, 'deep', 'er', 'servers');
    linkDir(real, entry);
    const { readServerEntries, extractServerEntries } = require('../../src/utils/serverArchive');
    const copy = path.join(real, crypto.randomUUID());
    fs.mkdirSync(copy);
    const zip = new StreamZip.async({ file: zipOf(backup) });
    t.after(() => zip.close());
    const place = path.join(entry, path.basename(copy));
    assert.deepEqual(await extractServerEntries(zip, place, await readServerEntries(zip, place)), []);
    const target = fs.readlinkSync(path.join(copy, 'world')).replace(/[\\/]+$/, '');
    assert.equal(target, process.platform === 'win32' ? path.join(copy, 'saves', 'main') : 'saves/main');
});

test('a link that can no longer be made is named', async () => {
    const { id, dir, disk } = await setup();
    write(path.join(dir, 'logs', 'latest.log'));
    linkDir(path.join(dir, 'logs'), path.join(dir, 'web'));
    const backup = await createBackup(id, 'One');
    fs.rmSync(path.join(dir, 'logs'), { recursive: true });
    linkDir(disk, path.join(dir, 'logs'));
    assert.deepEqual(await restoreBackup(id, backup.id), { warning: `Couldn't restore the link "web".` });
});

// ── Which links are followed ──

test('only what belongs to a world is read from outside the folder', async () => {
    const { dir, disk } = await setup();
    write(path.join(disk, 'other', 'notes.txt'));
    write(path.join(dir, 'world', 'level.dat'));
    write(path.join(disk, 'fast', 'r.0.-1.mca'));
    write(path.join(disk, 'players', `${crypto.randomUUID()}.dat`));
    write(path.join(disk, 'dims', 'mod', 'moon', 'region', 'r.1.1.mca'));
    linkDir(path.join(disk, 'fast'), path.join(dir, 'world', 'region'));
    linkDir(path.join(disk, 'players'), path.join(dir, 'world', 'playerdata'));
    linkDir(path.join(disk, 'dims'), path.join(dir, 'world', 'dimensions'));
    for (const name of ['world/other', 'world/poi', 'world_nether', 'config']) linkDir(path.join(disk, 'other'), path.join(dir, name));
    linkDir(base, path.join(dir, 'world', 'DIM1'));
    linkDir(base, path.join(dir, 'world_the_end'));

    const held = await files(dir);
    assert.deepEqual(held.filter(name => !/playerdata/.test(name)),
        ['server.properties', 'world/dimensions/mod/moon/region/r.1.1.mca', 'world/level.dat', 'world/region/r.0.-1.mca']);
    assert.equal(held.length, 5);
    assert.deepEqual(await links(dir), ['config', 'world/DIM1', 'world/other', 'world/poi', 'world_nether', 'world_the_end']);
});

test('a linked folder around the worlds is followed for its worlds alone', async () => {
    const { id, dir, disk } = await setup();
    write(path.join(dir, 'bukkit.yml'), 'settings:\n  world-container: worlds\n');
    for (const name of ['world', 'creative']) write(path.join(disk, name, 'level.dat'), name);
    write(path.join(disk, 'private', 'notes.txt'));
    linkDir(disk, path.join(dir, 'worlds'));
    assert.deepEqual(await files(dir), ['bukkit.yml', 'server.properties', 'worlds/creative/level.dat', 'worlds/world/level.dat']);
    assert.deepEqual(await links(dir), ['worlds/private']);

    const backup = await createBackup(id, 'One');
    assert.deepEqual(await restoreBackup(id, backup.id), { warning: `This backup doesn't include "worlds/private".` });
    assert.equal(isLink(dir, 'worlds'), false);
    assert.equal(read(dir, 'worlds', 'creative', 'level.dat'), 'creative');
    assert.equal(read(disk, 'private', 'notes.txt'), 'x');
});

test('a world under another name, or loose in the folder, is followed too', async () => {
    const { dir, disk } = await setup();
    linkedWorld(disk, path.join(dir, 'creative'), 'creative');
    assert.ok((await files(dir)).includes('creative/region/r.0.0.mca'));

    write(path.join(dir, 'server.properties'), 'level-name=.\n');
    write(path.join(disk, 'fast', 'r.0.0.mca'));
    linkDir(path.join(disk, 'fast'), path.join(dir, 'region'));
    assert.ok((await files(dir)).includes('region/r.0.0.mca'));
});

test('a level-name outside the folder stops no backup', async () => {
    const { dir, disk } = await setup();
    write(path.join(disk, 'world', 'level.dat'));
    write(path.join(dir, 'server.properties'), `level-name=../../disk-${path.basename(dir)}/world\n`);
    assert.deepEqual(await files(dir), ['server.properties']);
});

test('a world on a disk that is missing stops the backup, but no other dead link does', async () => {
    const { id, dir, disk } = await setup();
    write(path.join(dir, 'world', 'level.dat'));
    for (const name of ['cache', 'world/mod-cache', 'world/datapacks/old']) linkDir(path.join(disk, 'gone'), path.join(dir, name));
    assert.deepEqual(await links(dir), ['cache', 'world/datapacks/old', 'world/mod-cache']);

    linkDir(path.join(disk, 'gone'), path.join(dir, 'world_nether'));
    const refusal = { status: 409, message: `The world can't be backed up because the link "world_nether" can't be opened.` };
    await assert.rejects(planBackup(id), refusal);
    fs.unlinkSync(path.join(dir, 'world_nether'));
    linkDir(path.join(disk, 'gone'), path.join(dir, 'world', 'region'));
    await assert.rejects(createBackup(id, 'One'), { status: 409, message: /"world\/region"/ });
    assert.equal(fs.existsSync(path.join(db.BACKUPS_DIR, id)), false);
});

test('player data on a disk that is missing stops the backup', async () => {
    const { id, dir, disk } = await setup();
    write(path.join(dir, 'world', 'level.dat'));
    // Folders with such a name that aren't the world's own
    for (const place of ['world/datapacks/one/data', 'world/somemod/data']) linkDir(path.join(disk, 'gone'), path.join(dir, place));
    await planBackup(id);
    linkDir(path.join(disk, 'gone'), path.join(dir, 'world', 'playerdata'));
    await assert.rejects(planBackup(id), { status: 409, message: /"world\/playerdata" can't be opened/ });
    fs.unlinkSync(path.join(dir, 'world', 'playerdata'));

    for (const place of ['world/players/data', 'world/DIM1/data', 'world/dimensions/mod/moon/region', 'world/dimensions/mod/planets/moon/region']) {
        linkDir(path.join(disk, 'gone'), path.join(dir, place));
        await assert.rejects(planBackup(id), { status: 409, message: new RegExp(`"${place}" can't be opened`) }, place);
        fs.unlinkSync(path.join(dir, place));
    }

    // Loose in the server's folder, where plugins are too
    write(path.join(dir, 'server.properties'), 'level-name=.\n');
    linkDir(path.join(disk, 'gone'), path.join(dir, 'plugins', 'Foo', 'data'));
    await planBackup(id);
    linkDir(path.join(disk, 'gone'), path.join(dir, 'playerdata'));
    await assert.rejects(planBackup(id), { status: 409 });
});

test('a world linked to an empty folder stops the backup once the server has run', async () => {
    const { id, dir, disk } = await setup();
    write(path.join(dir, 'bukkit.yml'), 'settings:\n  world-container: worlds\n');
    fs.mkdirSync(path.join(disk, 'lost+found'));
    linkDir(disk, path.join(dir, 'worlds'));
    await planBackup(id);
    write(path.join(dir, 'logs', 'latest.log'));
    const refusal = (name) => ({ status: 409, message: `The world can't be backed up because the link "${name}" leads to an empty folder.` });
    await assert.rejects(planBackup(id), refusal('worlds'));

    fs.unlinkSync(path.join(dir, 'worlds'));
    write(path.join(dir, 'worlds', 'world', 'level.dat'));
    linkDir(disk, path.join(dir, 'worlds', 'world_nether'));
    await planBackup(id);
    linkDir(disk, path.join(dir, 'worlds', 'world', 'region'));
    await assert.rejects(planBackup(id), refusal('worlds/world/region'));
});

test('a folder that can\'t be read stops the backup only if the world is in it', { skip: process.platform === 'win32' || process.getuid() === 0 }, async (t) => {
    const { id, dir, disk } = await setup();
    write(path.join(disk, 'world', 'level.dat'));
    const locked = ['lost+found', 'private', 'world/lost+found'].map(name => path.join(disk, name));
    for (const folder of locked) fs.mkdirSync(folder, { mode: 0 });
    // Or they can't be deleted at the end
    t.after(() => { for (const folder of [path.join(disk, 'world'), ...locked]) fs.chmodSync(folder, 0o755); });
    linkDir(path.join(disk, 'world'), path.join(dir, 'world'));
    assert.deepEqual(await files(dir), ['server.properties', 'world/level.dat']);

    write(path.join(dir, 'bukkit.yml'), 'settings:\n  world-container: worlds\n');
    linkDir(disk, path.join(dir, 'worlds'));
    await planBackup(id);
    fs.chmodSync(path.join(disk, 'world'), 0);
    await assert.rejects(planBackup(id), { status: 409, message: /can't be opened/ });
});

test('a second link to a world in a linked container does not store it twice', async () => {
    const { dir, disk } = await setup();
    write(path.join(dir, 'bukkit.yml'), 'settings:\n  world-container: worlds\n');
    write(path.join(disk, 'world', 'level.dat'));
    linkDir(path.join(disk, 'world'), path.join(disk, 'alias'));
    linkDir(disk, path.join(dir, 'worlds'));
    assert.deepEqual(await links(dir), ['worlds/alias']);
    assert.deepEqual(await files(dir), ['bukkit.yml', 'server.properties', 'worlds/world/level.dat']);
});

// ── Free space ──

test('a backup that does not fit is refused, with the linked world counted', async (t) => {
    const { id, dir, disk } = await setup();
    linkedWorld(disk, path.join(dir, 'world'));
    write(path.join(disk, 'world', 'region', 'r.0.0.mca'), 'x'.repeat(5000));
    freeSpace(t, new Map([[db.BACKUPS_DIR, 4000]]));
    await assert.rejects(createBackup(id, 'One'),
        { status: 507, message: 'Not enough free space for this backup (4.9 KB needed, 3.9 KB free).' });
    assert.equal(fs.existsSync(path.join(db.BACKUPS_DIR, id)), false);
});

test('a restore that does not fit is refused before anything is deleted', async (t) => {
    const { id, dir, disk } = await setup();
    linkedWorld(disk, path.join(dir, 'world'));
    write(path.join(disk, 'world', 'region', 'r.0.0.mca'), 'x'.repeat(5000));
    const backup = await createBackup(id, 'One');
    write(path.join(dir, 'added.txt'), 'y'.repeat(1000));
    freeSpace(t, new Map([[db.SERVERS_DIR, 3000]]));
    await assert.rejects(restoreBackup(id, backup.id), { status: 507, message: /^Not enough free space to restore this backup \(/ });
    assert.equal(isLink(dir, 'world'), true);
    assert.equal(fs.existsSync(path.join(dir, 'added.txt')), true);
    // What a restore deletes makes room for it
    write(path.join(dir, 'added.txt'), 'y'.repeat(4000));
    await checkRestore(id, backup.id);
});

test('the logs a restore writes over make room for it', async (t) => {
    const { id, dir } = await setup();
    write(path.join(dir, 'logs', 'latest.log'), 'x'.repeat(5000));
    const backup = await createBackup(id, 'One');
    freeSpace(t, new Map([[db.SERVERS_DIR, 4000]]));
    await checkRestore(id, backup.id);
    fs.rmSync(path.join(dir, 'logs'), { recursive: true });
    await assert.rejects(checkRestore(id, backup.id), { status: 507 });
});

test('a refusal comes before a running server is stopped', async (t) => {
    const { id } = await setup();
    const backup = await createBackup(id, 'One');
    freeSpace(t, new Map([[db.BACKUPS_DIR, 1], [db.SERVERS_DIR, -1e9]]));
    const requests = [
        [`/servers/${id}/backups`, { stopFirst: true }],
        [`/servers/${id}/backups/${backup.id}/restore`, {}],
        [`/servers/${id}/restart`, { backup: true }],
        [`/servers/${id}/properties`, { motd: 'new', backup: true }]
    ];
    for (const [route, body] of requests) {
        state = 'running';
        const res = await post(route, body);
        assert.equal(res.status, 507, `${route}: ${res.status}`);
        assert.match((await res.json()).error, /^Not enough free space /);
    }
    state = 'stopped';
    assert.equal((await post(`/servers/${id}/upgrade-jar`, { backup: true })).status, 507);
    assert.deepEqual(calls, []);

    // The lock is free again
    t.mock.restoreAll();
    assert.equal((await post(`/servers/${id}/backups`)).status, 202);
    assert.equal((await finished('backup')).status, 'complete');
});

// ── The rest of the panel ──

test('the page is told what a restored backup lacks', async () => {
    const { id, dir, disk } = await setup();
    linkedWorld(disk, path.join(dir, 'world'));
    const backup = await oldBackup(id, dir);
    assert.equal((await post(`/servers/${id}/backups/${backup.id}/restore`)).status, 202);
    const done = await finished('restore');
    assert.equal(done.status, 'complete');
    assert.match(done.payload.warning, /doesn't include "world"/);
});

test('a scheduled backup holds a linked world, and one that cannot be made stops no server', async (t) => {
    const { id, dir, disk } = await setup();
    linkedWorld(disk, path.join(dir, 'world'));
    const scheduler = new BackupScheduler(serverManager);
    await scheduler._executeBackup(id);
    const { payload } = await finished('backup');
    assert.ok((await entriesOf(zipOf(payload.backup))).includes('world/level.dat'));

    operations.length = 0;
    calls.length = 0;
    state = 'running';
    freeSpace(t, new Map([[db.BACKUPS_DIR, 1]]));
    await scheduler._executeBackup(id);
    assert.equal((await finished('backup')).status, 'failed');
    assert.deepEqual(calls, []);
});

test('no other backup can start while a scheduled one checks and stops the server', async (t) => {
    const { id } = await setup();
    const scheduler = new BackupScheduler(serverManager);
    let status;
    state = 'running';
    t.mock.method(serverManager, 'stopServer', async () => {
        status = (await post(`/servers/${id}/backups`, { stopFirst: true })).status;
        throw new Error('The server did not stop.');
    });
    await assert.rejects(scheduler._executeBackup(id), /did not stop/);
    assert.equal(status, 409);
    assert.equal(isBackupInProgress(id), false, 'the lock is free again');

    tryAcquireBackupLock(id);
    await scheduler._executeBackup(id);
    releaseBackupLock(id);
    assert.deepEqual(calls, []);
    assert.deepEqual(operations, []);
});

test('an export holds a linked world, and links within the folder survive the import', async () => {
    const { id, dir, disk } = await setup();
    linkedWorld(disk, path.join(dir, 'disk-world'), 'disk-world');
    linkDir(path.join(dir, 'disk-world'), path.join(dir, 'world'));
    write(path.join(disk, 'mods', 'a.jar'));
    linkDir(path.join(disk, 'mods'), path.join(dir, 'mods'));
    const res = await fetch(`${url}/servers/${id}/export`);
    assert.equal(res.status, 200);

    const form = new FormData();
    form.append('archive', new Blob([await res.arrayBuffer()]), 'One.cbx');
    const imported = await (await fetch(`${url}/servers/import`, { method: 'POST', body: form })).json();
    assert.ok(imported.warnings.includes(`This archive doesn't include "mods".`), JSON.stringify(imported));
    await finished('import');
    const copy = path.join(db.SERVERS_DIR, imported.server.id);
    assert.equal(fs.existsSync(path.join(copy, 'mods')), false);
    const real = ['world', 'disk-world'].filter(name => !isLink(copy, name));
    assert.equal(real.length, 1, 'the world is there once');
    for (const name of ['world', 'disk-world']) assert.equal(read(copy, name, 'level.dat'), 'level of disk-world');
});

test('an export of a world that cannot be opened says why', async () => {
    const { id, dir, disk } = await setup();
    linkDir(path.join(disk, 'gone'), path.join(dir, 'world'));
    const res = await fetch(`${url}/servers/${id}/export`);
    assert.equal(res.status, 409);
    assert.equal((await res.json()).error, `The world can't be exported because the link "world" can't be opened.`);
});
