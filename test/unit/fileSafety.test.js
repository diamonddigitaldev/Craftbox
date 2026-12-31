const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { isPathInside, leadsInside, isEntryInside, isPlainName } = require('../../src/utils/pathSafety');
const { isZipFile } = require('../../src/utils/uploadSafety');

function tempDir(t) {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'craftbox-safety-')));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}

test('isPathInside allows the directory and anything beneath it', (t) => {
    const base = tempDir(t);
    fs.mkdirSync(path.join(base, 'world'));
    assert.equal(isPathInside(base, base), true);
    assert.equal(isPathInside(base, path.join(base, 'world')), true);
    assert.equal(isPathInside(base, path.join(base, 'world', 'not-yet', 'level.dat')), true, 'a file about to be written');
});

test('isPlainName takes a single file name', () => {
    for (const name of ['server.jar', 'fabric-server-launch.jar', '..hidden', 'Mod [1.20] v2.jar', 'Caf\u00e9.jar']) {
        assert.equal(isPlainName(name), true, name);
    }
    for (const name of ['', '.', '..', 'mods/x.jar', 'mods\\x.jar', null, 5, {}]) {
        assert.equal(isPlainName(name), false, String(name));
    }
});

test('isPathInside refuses traversal and look-alike siblings', (t) => {
    const base = tempDir(t);
    const server = path.join(base, 'server');
    fs.mkdirSync(server);
    fs.mkdirSync(path.join(base, 'server-evil'));
    assert.equal(isPathInside(server, path.join(server, '..')), false);
    assert.equal(isPathInside(server, path.join(server, '..', 'craftbox.sqlite')), false);
    assert.equal(isPathInside(server, path.join(base, 'server-evil', 'x')), false, 'prefix match is not containment');
    assert.equal(isPathInside(path.join(base, 'missing'), path.join(base, 'missing', 'x')), false, 'no base directory');
});

test('isPathInside follows symlinks out of the directory', (t) => {
    const base = tempDir(t);
    const server = path.join(base, 'server');
    const outside = path.join(base, 'outside');
    fs.mkdirSync(server);
    fs.mkdirSync(outside);
    try {
        fs.symlinkSync(outside, path.join(server, 'link'), 'junction');
    } catch (err) {
        return t.skip(`cannot create a link here: ${err.code}`);
    }
    assert.equal(isPathInside(server, path.join(server, 'link', 'secret.txt')), false);
});

// Windows only lets an administrator make some links. Everywhere else a link
// that can't be made is a failure, so CI can't skip these.
function link(t, target, at, type) {
    try {
        fs.symlinkSync(target, at, type);
        return true;
    } catch (err) {
        if (process.platform !== 'win32') throw err;
        t.skip(`cannot create a link here: ${err.code}`);
        return false;
    }
}

test('isPathInside allows a link that stays inside', (t) => {
    const base = tempDir(t);
    fs.mkdirSync(path.join(base, 'world'));
    if (!link(t, path.join(base, 'world'), path.join(base, 'link'), 'junction')) return;
    assert.equal(isPathInside(base, path.join(base, 'link', 'new.txt')), true);
    assert.equal(isPathInside(path.join(base, 'link'), path.join(base, 'link', 'new.txt')), true, 'the base is a link');
});

test('isPathInside asks the disk nothing about a path written outside', (t) => {
    const base = tempDir(t);
    const outside = [path.join(base, '..', 'other'), path.join(base, '..'), path.join(base, '..', path.basename(base) + '-two', 'x')];
    if (process.platform === 'win32') outside.push('//127.0.0.1/none/x', '\\\\?\\' + path.join(base, 'x'));
    const asked = [];
    for (const name of ['lstatSync', 'statSync', 'existsSync', 'realpathSync']) {
        const real = fs[name];
        t.mock.method(fs, name, (p, ...rest) => { asked.push(String(p)); return real(p, ...rest); });
    }
    for (const place of outside) {
        assert.equal(isPathInside(base, path.resolve(base, place)), false, place);
        assert.equal(isEntryInside(base, path.join(place, 'entry')), false, place);
    }
    assert.deepEqual(asked, []);
    assert.equal(isPathInside(base, path.join(base, '..name', 'x')), true, 'a name that starts with dots');
});

test('leadsInside knows a folder by any name that leads to it', (t) => {
    const base = tempDir(t);
    fs.mkdirSync(path.join(base, 'shared'));
    fs.mkdirSync(path.join(base, 'other'));
    if (!link(t, path.join(base, 'shared'), path.join(base, 'mods'), 'junction')) return;
    assert.equal(leadsInside(path.join(base, 'mods'), path.join(base, 'shared', 'a.jar')), true);
    assert.equal(leadsInside(path.join(base, 'mods'), path.join(base, 'other', 'a.jar')), false);
});

test('isPathInside refuses a path it cannot check', (t) => {
    const base = tempDir(t);
    const denied = path.join(base, 'denied.txt');
    const real = fs.lstatSync;
    t.mock.method(fs, 'lstatSync', (p, ...rest) => {
        if (p === denied) throw Object.assign(new Error('denied'), { code: 'EACCES' });
        return real(p, ...rest);
    });
    assert.equal(isPathInside(base, denied), false);
    assert.equal(isPathInside(base, path.join(base, 'new.txt')), true);
});

test('isEntryInside looks at where the entry is, not where it leads', (t) => {
    const base = tempDir(t);
    const server = path.join(base, 'server');
    const outside = path.join(base, 'outside');
    fs.mkdirSync(path.join(server, 'world'), { recursive: true });
    fs.mkdirSync(outside);
    assert.equal(isEntryInside(server, path.join(server, 'world')), true);
    assert.equal(isEntryInside(server, server), false, 'the directory itself');
    assert.equal(isEntryInside(server, path.join(server, 'world', '..')), false);
    assert.equal(isEntryInside(server, path.join(server, '..')), false);
    assert.equal(isEntryInside(server, outside), false);
    if (!link(t, outside, path.join(server, 'link'), 'junction')) return;
    assert.equal(isEntryInside(server, path.join(server, 'link')), true);
    assert.equal(isEntryInside(server, path.join(server, 'link', 'secret.txt')), false);
});

test('isZipFile checks the magic number, not the name', (t) => {
    const dir = tempDir(t);
    const file = (name, bytes) => {
        const p = path.join(dir, name);
        fs.writeFileSync(p, Buffer.from(bytes));
        return p;
    };
    assert.equal(isZipFile(file('a.jar', [0x50, 0x4b, 0x03, 0x04, 0, 0])), true, 'local file header');
    assert.equal(isZipFile(file('empty.zip', [0x50, 0x4b, 0x05, 0x06, 0, 0])), true, 'empty archive');
    assert.equal(isZipFile(file('spanned.zip', [0x50, 0x4b, 0x07, 0x08])), true, 'spanned archive');
    assert.equal(isZipFile(file('fake.jar', [0x7f, 0x45, 0x4c, 0x46])), false, 'an ELF binary named .jar');
    assert.equal(isZipFile(file('short.jar', [0x50, 0x4b])), false, 'too short');
    assert.equal(isZipFile(path.join(dir, 'missing.jar')), false);
});
