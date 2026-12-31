// Which Docker tags a release gets (.github/scripts/image-tags.mjs)
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { spawnSync } = require('child_process');

const SCRIPT = path.join(__dirname, '../../.github/scripts/image-tags.mjs');
const RELEASED = ['1.1.0', '1.2.0-beta.14', '1.2.0', '1.2.3', '1.3.0-beta.1', '1.3.0', '1.3.1'];

async function tags(tag, published = RELEASED) {
    const { imageTags } = await import('../../.github/scripts/image-tags.mjs');
    return imageTags(tag, [...published, tag]).join(' ');
}

test('a new stable release moves every tag', async () => {
    assert.equal(await tags('1.3.2'), '1.3.2 1.3 1 latest beta alpha next');
    assert.equal(await tags('2.0.0'), '2.0.0 2.0 2 latest beta alpha next');
});

test('a beta moves beta and alpha, never latest', async () => {
    assert.equal(await tags('1.4.0-beta.1'), '1.4.0-beta.1 beta alpha next');
    assert.equal(await tags('1.4.0-rc.1'), '1.4.0-rc.1 beta alpha next');
});

test('an alpha moves only alpha', async () => {
    assert.equal(await tags('1.4.0-alpha.1'), '1.4.0-alpha.1 alpha next');
});

test('no tag moves to a lower version', async () => {
    const ahead = [...RELEASED, '1.4.0-beta.2', '1.5.0-alpha.1'];
    assert.equal(await tags('1.3.2', ahead), '1.3.2 1.3 1 latest');
    assert.equal(await tags('1.2.4', ahead), '1.2.4 1.2');
    assert.equal(await tags('1.2.2', ahead), '1.2.2');
    assert.equal(await tags('1.4.0-beta.1', ahead), '1.4.0-beta.1');
    assert.equal(await tags('1.4.0-beta.3', ahead), '1.4.0-beta.3 beta');
    assert.equal(await tags('1.4.0', ahead), '1.4.0 1.4 1 latest beta');
});

test('numbers are compared as numbers', async () => {
    assert.equal(await tags('1.4.0-beta.10', ['1.4.0-beta.9']), '1.4.0-beta.10 beta alpha next');
    assert.equal(await tags('1.4.0-beta.9', ['1.4.0-beta.10']), '1.4.0-beta.9');
    assert.equal(await tags('1.10.0', ['1.9.0']), '1.10.0 1.10 1 latest beta alpha next');
});

test('a "v" is dropped, and a tag that isn\'t a version is refused or skipped', async () => {
    assert.equal(await tags('v1.3.2'), '1.3.2 1.3 1 latest beta alpha next');
    assert.equal(await tags('1.3.2', ['nightly', '1.3']), '1.3.2 1.3 1 latest beta alpha next');
    await assert.rejects(tags('nightly'), /isn't a version/);
});

test('the script reads the releases from stdin, and stops without them', () => {
    const run = (input) => spawnSync(process.execPath, [SCRIPT], { input, encoding: 'utf8', env: { ...process.env, TAG: '1.3.2' } });
    assert.equal(run('1.3.2\n1.3.1\n1.4.0-beta.1\n').stdout, '1.3.2\n1.3\n1\nlatest\n');
    const empty = run('');
    assert.notEqual(empty.status, 0);
    assert.equal(empty.stdout, '');
});
