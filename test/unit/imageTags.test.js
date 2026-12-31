// Which Docker tags a release gets, and what the check of Docker Hub finds
// wrong (.github/scripts/image-tags.mjs)
const test = require('node:test');
const assert = require('node:assert/strict');

const script = () => import('../../.github/scripts/image-tags.mjs');
const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-12-29T12:00:00Z');
const RELEASED = ['1.1.0', '1.2.0-beta.14', '1.2.0', '1.2.3', '1.3.0-beta.1', '1.3.0', '1.3.1'];

async function tags(tag, published = RELEASED) {
    const { imageTags } = await script();
    return imageTags(tag, published).sort().join(' ');
}

/** Releases that came out a month ago, apart from those given an age in days */
const releases = (versions, ages = {}) => versions.map((version) => ({ version, at: NOW - (ages[version] ?? 30) * DAY }));

/** Docker Hub with an image for each release, and every tag right, but for the changes */
async function hub(versions, changes = {}, ages = {}) {
    const { tagTargets } = await script();
    const found = new Map(releases(versions, ages).map(({ version, at }) => [version, { digest: `sha256:${version}`, pushed: at }]));
    for (const [tag, version] of Object.entries({ ...tagTargets(versions), ...changes })) {
        if (version) found.set(tag, { digest: `sha256:${version}`, pushed: NOW });
        else found.delete(tag);
    }
    return found;
}

async function problems(released, found, options) {
    const { checkImage } = await script();
    return checkImage(released, found, { now: NOW, ...options }).problems.map(({ problem }) => problem);
}
const wrong = async (versions, changes) => problems(releases(versions), await hub(versions, changes));

test('a new stable release moves every tag', async () => {
    assert.equal(await tags('1.3.2'), '1 1.3 1.3.2 alpha beta latest next');
});

test('a beta moves beta and alpha, never latest', async () => {
    assert.equal(await tags('1.4.0-beta.1'), '1.4.0-beta.1 alpha beta next');
});

test('an alpha moves only alpha, and so does an rc', async () => {
    assert.equal(await tags('1.4.0-alpha.1'), '1.4.0-alpha.1 alpha next');
    assert.equal(await tags('1.4.0-rc.1'), '1.4.0-rc.1 alpha next');
});

test('next ends with 1.4.0', async () => {
    assert.equal(await tags('1.4.0'), '1 1.4 1.4.0 alpha beta latest');
    assert.equal(await tags('2.0.0'), '2 2.0 2.0.0 alpha beta latest');
    assert.equal(await tags('1.5.0-beta.1', [...RELEASED, '1.4.0']), '1.5.0-beta.1 alpha beta');
    assert.deepEqual(await wrong([...RELEASED, '1.4.0']), []);
    assert.deepEqual(await wrong([...RELEASED, '1.4.0'], { next: '1.4.0' }), ['next points to 1.4.0, and should be gone.']);
    // Until 1.4.0's image is up, it's still right where it was.
    const [versions, ages] = [[...RELEASED, '1.4.0'], { '1.4.0': 0 }];
    const before = await hub(versions, { '1.4.0': null, 1: '1.3.1', 1.4: null, latest: '1.3.1', beta: '1.3.1', alpha: '1.3.1', next: '1.3.1' }, ages);
    assert.deepEqual(await problems(releases(versions, ages), before), []);
});

test('no tag moves to a lower version', async () => {
    const ahead = [...RELEASED, '1.4.0-beta.2', '1.5.0-alpha.1'];
    assert.equal(await tags('1.3.2', ahead), '1 1.3 1.3.2 latest');
    assert.equal(await tags('1.2.4', ahead), '1.2 1.2.4');
    assert.equal(await tags('1.2.2', ahead), '1.2.2');
    assert.equal(await tags('1.4.0-beta.1', ahead), '1.4.0-beta.1');
    assert.equal(await tags('1.4.0-beta.3', ahead), '1.4.0-beta.3 beta');
    assert.equal(await tags('1.4.0', ahead), '1 1.4 1.4.0 beta latest');
});

test('numbers are compared as numbers', async () => {
    assert.equal(await tags('1.4.0-beta.10', ['1.3.1', '1.4.0-beta.9']), '1.4.0-beta.10 alpha beta next');
    assert.equal(await tags('1.4.0-beta.9', ['1.3.1', '1.4.0-beta.10']), '1.4.0-beta.9');
    assert.equal(await tags('1.10.0', ['1.9.0']), '1 1.10 1.10.0 alpha beta latest');
});

test('a tag that isn\'t a version is refused or skipped', async () => {
    assert.equal(await tags('1.3.2', ['nightly', '1.3']), '1 1.3 1.3.2 alpha beta latest next');
    await assert.rejects(tags('nightly'), /isn't a version/);
});

test('after any run of releases, each with its tags, the check finds nothing wrong', async () => {
    const { imageTags } = await script();
    const order = ['1.0.0', '1.1.0', '1.2.0-beta.1', '1.2.0', '1.3.0-beta.1', '1.2.1', '1.3.0', '1.4.0-alpha.1', '1.3.1', '1.2.2', '1.4.0-beta.1', '1.4.0', '1.3.2', '2.0.0-beta.1', '2.0.0', '1.4.1'];
    const found = new Map();
    for (const [i, version] of order.entries()) {
        const released = order.slice(0, i + 1);
        for (const tag of imageTags(version, released)) found.set(tag, { digest: `sha256:${version}`, pushed: NOW - 30 * DAY });
        // Deleted by hand
        if (version === '1.4.0') found.delete('next');
        assert.deepEqual(await problems(releases(released), found), [], `after ${version}`);
    }
});

test('the check finds each kind of tag that\'s behind, or missing', async () => {
    assert.deepEqual(await wrong(RELEASED), []);
    for (const [tag, old, want] of [
        ['latest', '1.3.0', '1.3.1'],
        ['1', '1.3.0', '1.3.1'],
        ['1.3', '1.3.0', '1.3.1'],
        ['1.2', '1.2.0', '1.2.3'],
        ['beta', '1.3.0-beta.1', '1.3.1'],
        ['alpha', '1.3.0-beta.1', '1.3.1'],
        ['next', '1.3.0-beta.1', '1.3.1'],
    ]) {
        assert.deepEqual(await wrong(RELEASED, { [tag]: old }), [`${tag} points to ${old}, and should point to ${want}.`]);
        assert.deepEqual(await wrong(RELEASED, { [tag]: null }), [`${tag} points to nothing, and should point to ${want}.`]);
    }
});

test('the check fails when a release moved latest, but not its major and minor', async () => {
    const { checkImage } = await script();
    const versions = [...RELEASED, '1.3.2'];
    const found = checkImage(releases(versions), await hub(versions, { 1: '1.3.1', 1.3: '1.3.1' }), { now: NOW });
    assert.deepEqual(found.problems, [
        { problem: '1 points to 1.3.1, and should point to 1.3.2.', fix: 'docker buildx imagetools create -t willtda/craftbox:1 willtda/craftbox:1.3.2' },
        { problem: '1.3 points to 1.3.1, and should point to 1.3.2.', fix: 'docker buildx imagetools create -t willtda/craftbox:1.3 willtda/craftbox:1.3.2' },
    ]);
});

test('a tag no release gives is wrong', async () => {
    assert.deepEqual(await wrong(RELEASED, { stable: '1.3.1' }), ['stable points to 1.3.1, and should be gone.']);
});

test('an exact version must be there, and must not have moved', async () => {
    const gone = await hub(RELEASED);
    gone.delete('1.2.0');
    assert.deepEqual(await problems(releases(RELEASED), gone), ['1.2.0 is released, but has no image.']);
    // These two never got one
    assert.deepEqual(await problems(releases([...RELEASED, '1.0.0-beta.22', '1.2.0-beta.2']), await hub(RELEASED)), []);

    const rebuilt = await hub(RELEASED);
    rebuilt.set('1.2.0', { digest: 'sha256:rebuilt', pushed: NOW });
    assert.deepEqual(await problems(releases(RELEASED), rebuilt), ['1.2.0 was pushed 30 days after its release, and an exact version must never move.']);

    const moved = await hub(RELEASED);
    moved.set('1.2.0', moved.get('1.3.0'));
    assert.deepEqual(await problems(releases(RELEASED), moved), ['1.2.0 and 1.3.0 are the same image, and an exact version must never move.']);
});

test('an image that isn\'t a published release\'s is wrong, once it\'s a day old', async () => {
    const found = await hub(RELEASED);
    found.set('1.4.0', { digest: 'sha256:1.4.0', pushed: NOW - 2 * DAY });
    assert.deepEqual(await problems(releases(RELEASED), found), ['1.4.0 has an image, but isn\'t a published release.']);
    found.set('1.4.0', { digest: 'sha256:1.4.0', pushed: NOW - DAY / 2 });
    assert.deepEqual(await problems(releases(RELEASED), found), []);
    // From before there were releases
    found.set('1.0.0-beta.1', { digest: 'sha256:1.0.0-beta.1', pushed: NOW - 200 * DAY });
    assert.deepEqual(await problems(releases(RELEASED), found), []);
});

test('a release under a day old may still be on its way, but not when it\'s the one being finished', async () => {
    const versions = [...RELEASED, '1.4.0-alpha.1'];
    const soon = releases(versions, { '1.4.0-alpha.1': 0.5 });
    const before = await hub(RELEASED);
    assert.deepEqual(await problems(soon, before), []);
    const all = ['1.4.0-alpha.1 is released, but has no image.', 'alpha points to 1.3.1, and should point to 1.4.0-alpha.1.', 'next points to 1.3.1, and should point to 1.4.0-alpha.1.'];
    assert.deepEqual(await problems(soon, before, { justReleased: '1.4.0-alpha.1' }), all);
    assert.deepEqual(await problems(releases(versions, { '1.4.0-alpha.1': 1.1 }), before), all);
    // It holds up only its own tags
    assert.deepEqual(await problems(soon, await hub(RELEASED, { 1.3: '1.3.0' })), ['1.3 points to 1.3.0, and should point to 1.3.1.']);
});

test('the whole check reads GitHub and Docker Hub, and stops when it can\'t', async (t) => {
    const { check } = await script();
    const lines = [];
    t.mock.method(console, 'log', (line) => lines.push(line));
    const run = (found, changes = {}) => {
        const results = [...found].map(([name, { digest, pushed }]) => ({ name, digest, tag_last_pushed: new Date(pushed).toISOString() }));
        const published = [
            ...RELEASED.map((v, i) => ({ tag_name: i ? v : `v${v}`, draft: false, published_at: new Date(NOW - 30 * DAY).toISOString() })),
            { tag_name: '1.4.0', draft: true, published_at: null },
        ];
        t.mock.method(globalThis, 'fetch', async (address) => {
            const url = new URL(address);
            const { status = 200, body } = changes[url.host] ?? (url.host === 'api.github.com' ? { body: published }
                : url.searchParams.get('page') === '2' ? { body: { next: null, results: results.slice(5) } }
                    : { body: { next: `${url}&page=2`, results: results.slice(0, 5) } });
            return new Response(JSON.stringify(body), { status });
        });
        return check();
    };
    assert.equal(await run(await hub(RELEASED)), true);
    assert.deepEqual(lines, ['willtda/craftbox on Docker Hub: every tag is right.']);
    assert.equal(await run(await hub(RELEASED, { 1.3: '1.3.0' })), false);
    await assert.rejects(run(await hub(RELEASED), { 'api.github.com': { status: 403, body: {} } }), /answered 403/);
    await assert.rejects(run(await hub(RELEASED), { 'api.github.com': { body: [] } }), /no releases/);
    await assert.rejects(run(await hub(RELEASED), { 'hub.docker.com': { status: 404, body: {} } }), /Docker Hub has no/);
});
