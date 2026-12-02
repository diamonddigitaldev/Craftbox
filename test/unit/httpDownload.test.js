const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { downloadToFile } = require('../../src/utils/httpDownload');

// fetch stand-in: answers each URL from a table and records what was asked for
function fakeFetch(routes) {
    const calls = [];
    const fn = async (url, opts) => {
        calls.push({ url: String(url), redirect: opts.redirect });
        const route = routes[String(url)];
        if (!route) throw new Error(`unexpected request to ${url}`);
        if (route.redirect) {
            return new Response(null, { status: 302, headers: { location: route.redirect } });
        }
        return new Response(route.body, { status: 200 });
    };
    fn.calls = calls;
    return fn;
}

function withFetch(fake, run) {
    const real = globalThis.fetch;
    globalThis.fetch = fake;
    return Promise.resolve().then(run).finally(() => { globalThis.fetch = real; });
}

function tempFile() {
    return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cb-dl-test-')), 'out.jar');
}

test('a whitelisted download never requests a redirect to a host off the list', async () => {
    const fake = fakeFetch({
        'https://cdn.modrinth.com/data/x.jar': { redirect: 'http://169.254.169.254/latest/meta-data/' }
    });
    const dest = tempFile();
    await withFetch(fake, async () => {
        await assert.rejects(downloadToFile('https://cdn.modrinth.com/data/x.jar', dest, { enforceWhitelist: true }),
            /Refusing non-HTTPS/);
    });
    assert.deepStrictEqual(fake.calls.map(c => c.url), ['https://cdn.modrinth.com/data/x.jar']);
    assert.strictEqual(fake.calls[0].redirect, 'manual');
    assert.ok(!fs.existsSync(dest));
});

test('a whitelisted download follows redirects between listed hosts', async () => {
    const fake = fakeFetch({
        'https://github.com/o/r/releases/download/v1/x.jar': { redirect: 'https://objects.githubusercontent.com/x.jar' },
        'https://objects.githubusercontent.com/x.jar': { body: 'PK\u0003\u0004jar' }
    });
    const dest = tempFile();
    await withFetch(fake, () => downloadToFile('https://github.com/o/r/releases/download/v1/x.jar', dest, { enforceWhitelist: true }));
    assert.strictEqual(fs.readFileSync(dest, 'utf8'), 'PK\u0003\u0004jar');
    assert.strictEqual(fake.calls.length, 2);
});

test('a relative redirect resolves against the URL that sent it', async () => {
    const fake = fakeFetch({
        'https://cdn.modrinth.com/a/x.jar': { redirect: '/b/x.jar' },
        'https://cdn.modrinth.com/b/x.jar': { body: 'ok' }
    });
    const dest = tempFile();
    await withFetch(fake, () => downloadToFile('https://cdn.modrinth.com/a/x.jar', dest, { enforceWhitelist: true }));
    assert.strictEqual(fs.readFileSync(dest, 'utf8'), 'ok');
});

test('a redirect loop gives up', async () => {
    const fake = fakeFetch({
        'https://cdn.modrinth.com/loop': { redirect: 'https://cdn.modrinth.com/loop' }
    });
    await withFetch(fake, async () => {
        await assert.rejects(downloadToFile('https://cdn.modrinth.com/loop', tempFile(), { enforceWhitelist: true }),
            /too many redirects/);
    });
    assert.strictEqual(fake.calls.length, 6);
});

test('without the whitelist, fetch follows redirects itself', async () => {
    const fake = fakeFetch({ 'https://example.com/x.jar': { body: 'ok' } });
    await withFetch(fake, () => downloadToFile('https://example.com/x.jar', tempFile()));
    assert.strictEqual(fake.calls[0].redirect, 'follow');
});
