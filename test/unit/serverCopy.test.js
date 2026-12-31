const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { planServerCopy, runServerCopy } = require('../../src/utils/serverCopy');

function setup(t) {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'craftbox-copy-')));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const from = path.join(base, 'from');
    const to = path.join(base, 'to');
    fs.mkdirSync(from);
    return { base, from, to };
}

function write(file, content) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
}

const read = (...parts) => fs.readFileSync(path.join(...parts), 'utf8');
const isLink = (...parts) => fs.lstatSync(path.join(...parts)).isSymbolicLink();
// Folder links need no administrator rights on Windows; file links do
const linkDir = (target, at) => fs.symlinkSync(target, at, 'junction');

function linkFile(t, target, at) {
    try {
        fs.symlinkSync(target, at, 'file');
        return true;
    } catch (err) {
        if (process.platform !== 'win32') throw err;
        t.skip(`cannot create a file link here: ${err.code}`);
        return false;
    }
}

async function copy(from, to, includeWorld = true) {
    const plan = await planServerCopy(from, to, { includeWorld });
    assert.equal(fs.existsSync(to), false, 'nothing is written yet');
    await runServerCopy(plan);
    return plan.bytes;
}

test('copies the files, counts them and leaves the logs', async (t) => {
    const { from, to } = setup(t);
    write(path.join(from, 'server.jar'), '12345');
    write(path.join(from, 'world', 'level.dat'), '123');
    write(path.join(from, 'logs', 'latest.log'), '1234567');
    fs.mkdirSync(path.join(from, 'mods'));
    assert.equal(await copy(from, to), 8);
    assert.equal(read(to, 'server.jar'), '12345');
    assert.equal(read(to, 'world', 'level.dat'), '123');
    assert.deepEqual(fs.readdirSync(to).sort(), ['mods', 'server.jar', 'world']);
});

test('a linked logs folder is left behind, in any case on Windows', async (t) => {
    const { base, from, to } = setup(t);
    fs.mkdirSync(path.join(base, 'elsewhere'));
    const name = process.platform === 'win32' ? 'Logs' : 'logs';
    linkDir(path.join(base, 'elsewhere'), path.join(from, name));
    write(path.join(from, 'server.jar'), 'jar');
    await copy(from, to);
    assert.deepEqual(fs.readdirSync(to), ['server.jar']);
});

test('without the world, leaves out the folders level-name names', async (t) => {
    const { from, to } = setup(t);
    write(path.join(from, 'server.properties'), 'level-name=saves/main\n');
    for (const dir of ['world', 'saves/main', 'saves/main_nether', 'saves/other']) write(path.join(from, dir, 'level.dat'), 'x');
    await copy(from, to, false);
    assert.deepEqual(fs.readdirSync(to).sort(), ['saves', 'server.properties']);
    assert.deepEqual(fs.readdirSync(path.join(to, 'saves')), ['other']);
});

test('a world outside the folder is refused, as the copy would open it too', async (t) => {
    const { base, from, to } = setup(t);
    for (const level of ['..', '../from', '../shared', path.join(base, 'shared').replace(/\\/g, '\\\\')]) {
        write(path.join(from, 'server.properties'), `level-name=${level}\n`);
        for (const includeWorld of [true, false]) {
            await assert.rejects(planServerCopy(from, to, { includeWorld }), { status: 409 }, level);
        }
    }
});

test('a world loose in the server folder leaves out nothing else', async (t) => {
    const { base, from, to } = setup(t);
    write(path.join(from, 'server.properties'), 'level-name=.\n');
    write(path.join(from, 'server.jar'), 'jar');
    write(path.join(base, 'disk', 'r.0.0.mca'), 'region');
    linkDir(path.join(base, 'disk'), path.join(from, 'region'));
    await copy(from, to, false);
    assert.deepEqual(fs.readdirSync(to).sort(), ['region', 'server.jar', 'server.properties']);
    assert.equal(isLink(to, 'region'), false);
});

test('a level-name is read as Minecraft reads it', async (t) => {
    for (const [written, name] of [['My World\\!', 'My World!'], ['World \\#2', 'World #2'], ['Caf\\u00e9', 'Caf\u00e9'], ['a\\u0021', 'a!']]) {
        const { base, from, to } = setup(t);
        write(path.join(from, 'server.properties'), `level-name=${written}\n`);
        write(path.join(base, 'disk', 'r.mca'), 'x');
        linkDir(path.join(base, 'disk'), path.join(from, name));
        await copy(from, to);
        assert.equal(isLink(to, name), false, name);
        fs.rmSync(to, { recursive: true });
        await copy(from, to, false);
        assert.deepEqual(fs.readdirSync(to), ['server.properties'], name);
    }
});

test('a linked world under another name is copied for real, or left out', async (t) => {
    const { base, from, to } = setup(t);
    write(path.join(base, 'creative', 'level.dat'), 'x');
    linkDir(path.join(base, 'creative'), path.join(from, 'creative'));
    await copy(from, to);
    assert.equal(isLink(to, 'creative'), false);
    fs.rmSync(to, { recursive: true });
    assert.equal(await copy(from, to, false), 0);
    assert.deepEqual(fs.readdirSync(to), []);
});

test('links inside any world are copied for real', async (t) => {
    for (const includeWorld of [true, false]) {
        const { base, from, to } = setup(t);
        write(path.join(base, 'fast', 'r.0.0.mca'), 'original');
        write(path.join(from, 'survival', 'level.dat'), 'x');
        linkDir(path.join(base, 'fast'), path.join(from, 'survival', 'region'));
        await copy(from, to, includeWorld);
        assert.equal(isLink(to, 'survival', 'region'), false);
    }
});

test('a linked folder of world backups stays a link', async (t) => {
    const { base, from, to } = setup(t);
    write(path.join(base, 'backups', '2026-01', 'level.dat'), 'x');
    linkDir(path.join(base, 'backups'), path.join(from, 'backups'));
    assert.equal(await copy(from, to), 0);
    assert.equal(isLink(to, 'backups'), true);
});

test("Bukkit's world-container is followed", async (t) => {
    const { base, from, to } = setup(t);
    write(path.join(from, 'bukkit.yml'), 'settings:\n  allow-end: true\n  world-container: "worlds" # here\n');
    write(path.join(base, 'disk', 'world', 'level.dat'), 'x');
    linkDir(path.join(base, 'disk'), path.join(from, 'worlds'));
    await copy(from, to);
    assert.equal(isLink(to, 'worlds'), false);
    assert.equal(read(to, 'worlds', 'world', 'level.dat'), 'x');
    fs.rmSync(to, { recursive: true });
    await copy(from, to, false);
    assert.deepEqual(fs.readdirSync(path.join(to, 'worlds')), []);

    write(path.join(from, 'bukkit.yml'), 'settings:\n  world-container: ../worlds\n');
    await assert.rejects(planServerCopy(from, path.join(base, 'other'), { includeWorld: true }), { status: 409 });
});

test('links between the folders of a linked folder stay in the copy', async (t) => {
    const { base, from, to } = setup(t);
    write(path.join(from, 'server.properties'), 'level-name=data/world\n');
    write(path.join(base, 'disk', 'world', 'level.dat'), 'x');
    write(path.join(base, 'disk', 'v2', 'a.txt'), 'x');
    linkDir(path.join(base, 'disk', 'v2'), path.join(base, 'disk', 'current'));
    linkDir(path.join(base, 'disk'), path.join(from, 'data'));
    // Read before `data`, and leads into it
    linkDir(path.join(base, 'disk', 'v2'), path.join(from, 'config'));
    await copy(from, to);
    assert.equal(fs.realpathSync(path.join(to, 'data', 'current')), path.join(to, 'data', 'v2'));
    assert.equal(fs.realpathSync(path.join(to, 'config')), path.join(to, 'data', 'v2'));
});

test('of two links to one world, the world is the real folder', async (t) => {
    const { base, from, to } = setup(t);
    write(path.join(base, 'disk', 'level.dat'), 'x');
    for (const name of ['alias', 'world']) linkDir(path.join(base, 'disk'), path.join(from, name));
    await copy(from, to);
    assert.equal(isLink(to, 'world'), false);
    assert.equal(fs.realpathSync(path.join(to, 'alias')), path.join(to, 'world'));
    fs.rmSync(to, { recursive: true });
    await copy(from, to, false);
    assert.deepEqual(fs.readdirSync(to), []);
});

test('a dead link is named when it is part of the world, and ignored when not', async (t) => {
    const { base, from, to } = setup(t);
    write(path.join(from, 'server.properties'), 'level-name=main\n');
    write(path.join(from, 'main', 'level.dat'), 'x');
    linkDir(path.join(base, 'gone'), path.join(from, 'world_nether'));
    await copy(from, to);
    assert.deepEqual(fs.readdirSync(to).sort(), ['main', 'server.properties']);
    linkDir(path.join(base, 'gone'), path.join(from, 'main', 'region'));
    await assert.rejects(planServerCopy(from, to, { includeWorld: true }), /"main\/region"/);
});

test('without the world, the rest of a linked folder around it is copied', async (t) => {
    const { base, from, to } = setup(t);
    write(path.join(from, 'server.properties'), 'level-name=data/world\n');
    write(path.join(base, 'disk', 'world', 'level.dat'), 'x');
    write(path.join(base, 'disk', 'notes.txt'), 'x');
    linkDir(path.join(base, 'disk'), path.join(from, 'data'));
    await copy(from, to, false);
    assert.deepEqual(fs.readdirSync(path.join(to, 'data')), ['notes.txt']);
});

test('a world whose disk is missing is refused', async (t) => {
    const { base, from, to } = setup(t);
    linkDir(path.join(base, 'gone'), path.join(from, 'world'));
    await assert.rejects(planServerCopy(from, to, { includeWorld: true }), { status: 409 });
    await copy(from, to, false);
    assert.deepEqual(fs.readdirSync(to), []);
});

test('a linked world is copied for real, with the links inside it', async (t) => {
    const { base, from, to } = setup(t);
    write(path.join(base, 'disk', 'level.dat'), 'original');
    write(path.join(base, 'packs', 'pack.txt'), 'pack');
    linkDir(path.join(base, 'packs'), path.join(base, 'disk', 'datapacks'));
    linkDir(path.join(base, 'disk'), path.join(from, 'world'));

    assert.equal(await copy(from, to), 12);
    assert.equal(isLink(to, 'world'), false);
    assert.equal(isLink(to, 'world', 'datapacks'), false);
    fs.writeFileSync(path.join(to, 'world', 'level.dat'), 'changed');
    assert.equal(read(base, 'disk', 'level.dat'), 'original');
});

test('without the world, a linked world is left out and left alone', async (t) => {
    const { base, from, to } = setup(t);
    write(path.join(base, 'disk', 'level.dat'), 'original');
    linkDir(path.join(base, 'disk'), path.join(from, 'world'));
    assert.equal(await copy(from, to, false), 0);
    assert.deepEqual(fs.readdirSync(to), []);
    assert.equal(read(base, 'disk', 'level.dat'), 'original');
});

test('a link within the folder leads to the same place in the copy', async (t) => {
    const { from, to } = setup(t);
    write(path.join(from, 'saves', 'main', 'level.dat'), 'original');
    linkDir(path.join(from, 'saves', 'main'), path.join(from, 'world'));
    await copy(from, to);
    assert.equal(fs.realpathSync(path.join(to, 'world')), path.join(to, 'saves', 'main'));

    // The folder the world really is in counts as the world too
    fs.rmSync(to, { recursive: true });
    await copy(from, to, false);
    assert.deepEqual(fs.readdirSync(to), ['saves']);
    assert.deepEqual(fs.readdirSync(path.join(to, 'saves')), []);
});

test('any other link out of the folder stays a link', async (t) => {
    const { base, from, to } = setup(t);
    write(path.join(base, 'shared-mods', 'a.jar'), 'jar');
    linkDir(path.join(base, 'shared-mods'), path.join(from, 'mods'));
    assert.equal(await copy(from, to), 0);
    assert.equal(fs.realpathSync(path.join(to, 'mods')), path.join(base, 'shared-mods'));
});

test('a link that leads nowhere never points the copy at the original', async (t) => {
    const { base, from, to } = setup(t);
    linkDir(path.join(from, 'cache'), path.join(from, 'old-cache'));
    // The same when the servers folder is itself a link
    linkDir(base, path.join(base, 'alias'));
    const alias = path.join(base, 'alias', 'from');
    linkDir(path.join(alias, 'temp'), path.join(from, 'old-temp'));
    await copy(alias, to);
    const leadsTo = (name) => path.resolve(to, fs.readlinkSync(path.join(to, name))).replace(/[\\/]$/, '');
    assert.equal(leadsTo('old-cache'), path.join(to, 'cache'));
    assert.equal(leadsTo('old-temp'), path.join(to, 'temp'));
});

test('a link that leads nowhere is caught under another spelling of the folder', async (t) => {
    const { base, from, to } = setup(t);
    linkDir(base, path.join(base, 'alias'));
    linkDir(path.join(base, 'alias', 'from', 'gone'), path.join(from, 'old'));
    linkDir(path.join(base, 'elsewhere', 'gone'), path.join(from, 'other'));
    await copy(from, to);
    const leadsTo = (name) => path.resolve(to, fs.readlinkSync(path.join(to, name))).replace(/[\\/]$/, '');
    assert.equal(leadsTo('old'), path.join(to, 'gone'));
    assert.equal(leadsTo('other'), path.join(base, 'elsewhere', 'gone'));
});

test('links that meet in one folder are copied once', async (t) => {
    const { base, from, to } = setup(t);
    write(path.join(base, 'disk', 'level.dat'), 'x');
    linkDir(path.join(base, 'disk'), path.join(base, 'disk', 'loop'));
    linkDir(path.join(base, 'disk'), path.join(from, 'world'));
    // Two links to the next folder at each of 20 levels
    for (let i = 0; i < 20; i++) {
        fs.mkdirSync(path.join(base, `n${i + 1}`), { recursive: true });
        const dir = i ? path.join(base, `n${i}`) : path.join(base, 'disk');
        for (const name of ['a', 'b']) linkDir(path.join(base, `n${i + 1}`), path.join(dir, name));
    }
    assert.equal(await copy(from, to), 1);
    assert.equal(fs.realpathSync(path.join(to, 'world', 'loop')), path.join(to, 'world'));
    assert.equal(fs.realpathSync(path.join(to, 'world', 'b')), path.join(to, 'world', 'a'));
});

test('a world that links to a folder around it is refused', async (t) => {
    const { base, from, to } = setup(t);
    write(path.join(base, 'disk', 'level.dat'), 'x');
    linkDir(base, path.join(base, 'disk', 'up'));
    linkDir(path.join(base, 'disk'), path.join(from, 'world'));
    await assert.rejects(planServerCopy(from, to, { includeWorld: true }), { status: 409 });
});

test('folders keep their permissions', { skip: process.platform === 'win32' }, async (t) => {
    const { from, to } = setup(t);
    write(path.join(from, 'plugins', 'a.jar'), 'x');
    fs.chmodSync(path.join(from, 'plugins'), 0o2775);
    await copy(from, to);
    assert.equal(fs.statSync(path.join(to, 'plugins')).mode & 0o7777, 0o2775);
});

test('a linked server.properties becomes a file of its own', async (t) => {
    const { base, from, to } = setup(t);
    write(path.join(base, 'shared.properties'), 'server-port=25565\n');
    if (!linkFile(t, path.join(base, 'shared.properties'), path.join(from, 'server.properties'))) return;
    await copy(from, to);
    assert.equal(isLink(to, 'server.properties'), false);
    assert.equal(read(to, 'server.properties'), 'server-port=25565\n');
});
