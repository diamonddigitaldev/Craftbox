const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const { once } = require('node:events');
const express = require('express');
const session = require('express-session');
const { usersDb, apiKeysDb, sessionsDb, insertRows, countRows } = require('./tempDb');
const { passport } = require('../../src/auth');
const { securityHeaders, csrfToken, csrfValidate } = require('../../src/security');
const visitorSession = require('../../src/middleware/visitorSession');
const ensureApiAuth = require('../../src/middleware/ensureApiAuth');
const ensureAuth = require('../../src/middleware/ensureAuth');
const QuickDBStore = require('../../src/sessionStore');

const LIMIT = { timeout: 30_000 };
const USER = { username: 'someone', password: 'long-enough-1' };
const KEY = 'test-key';
const secret = 'test secret';
let server;
let base;

// The panel's own middleware and sign-in pages, in the order server.js has them
test.before(async () => {
    const app = express();
    app.set('view engine', 'ejs');
    app.set('views', path.join(__dirname, '../../views'));
    app.use(securityHeaders, express.json(), express.urlencoded({ extended: false }));
    app.use(session({
        store: new QuickDBStore({ db: sessionsDb }), secret, resave: false, saveUninitialized: false, rolling: true,
        cookie: { httpOnly: true, sameSite: 'strict', maxAge: 60 * 60 * 1000 }
    }));
    app.use(passport.initialize(), passport.session());
    app.use((req, res, next) => { res.locals.version = '0.0.0'; next(); });
    app.use(visitorSession({ secret, secure: false }), csrfToken);
    app.use('/api/v1', ensureApiAuth);
    app.use(csrfValidate);
    app.use(require('../../src/routes/auth'));
    app.get('/dashboard', ensureAuth, (req, res) => res.send(`<input name="_csrf" value="${res.locals.csrfToken}">`));
    app.get('/servers/one', ensureAuth, (req, res) => res.send('server one'));
    app.all('/api/v1/echo', (req, res) => res.json({ user: req.user.username }));
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => { server.closeAllConnections(); server.close(); });

// A browser: keeps cookies, and sends the last page's token with a form
function browser() {
    const cookies = new Map();
    let token = null;
    const request = async (method, url, { form, headers = {} } = {}) => {
        const res = await fetch(base + url, {
            method, redirect: 'manual',
            headers: { cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join('; '), ...headers },
            body: form && new URLSearchParams(form)
        });
        for (const line of res.headers.getSetCookie()) {
            const [pair] = line.split(';');
            const eq = pair.indexOf('=');
            if (pair.slice(eq + 1)) cookies.set(pair.slice(0, eq), pair.slice(eq + 1));
            else cookies.delete(pair.slice(0, eq));
        }
        const text = await res.text();
        token = /name="_csrf" value="([^"]+)"/.exec(text)?.[1] || token;
        return { status: res.status, location: res.headers.get('location'), text, setCookie: res.headers.getSetCookie() };
    };
    return {
        cookies,
        get token() { return token; },
        get: (url, options) => request('GET', url, options),
        post: (url, form, csrf = token) => request('POST', url, { form: { ...form, _csrf: csrf } })
    };
}
async function signIn(page = '/login') {
    const tab = browser();
    await tab.get(page);
    if (page !== '/login') await tab.get('/login');
    const res = await tab.post('/login', USER);
    assert.equal(res.status, 302);
    return { tab, location: res.location };
}

test('first setup shows what is wrong, then signs in', LIMIT, async () => {
    const tab = browser();
    await tab.get('/setup');
    assert.equal((await tab.post('/setup', { ...USER, confirmPassword: 'different' })).location, '/setup');
    assert.match((await tab.get('/setup')).text, /Passwords do not match\./);
    assert.doesNotMatch((await tab.get('/setup')).text, /Passwords do not match\./);
    assert.equal(countRows(sessionsDb), 0);
    assert.equal((await tab.post('/setup', { ...USER, confirmPassword: USER.password })).location, '/dashboard');
    assert.equal((await tab.get('/dashboard')).status, 200);
    assert.equal(countRows(sessionsDb), 1);
});

test('pages opened without signing in store no session', LIMIT, async () => {
    const before = countRows(sessionsDb);
    for (let i = 0; i < 50; i++) {
        for (const url of ['/login', '/dashboard', '/missing']) await (await fetch(base + url, { redirect: 'manual' })).text();
        await browser().post('/login', USER, 'x');
    }
    assert.equal(countRows(sessionsDb), before);
});

test('API key requests store no session and set no cookie', LIMIT, async () => {
    const [{ value: user }] = await usersDb.all();
    await apiKeysDb.set('apikey_one', { id: 'one', userId: user.id, hash: crypto.createHash('sha256').update(KEY).digest('hex') });
    const before = countRows(sessionsDb);
    for (const method of ['GET', 'POST']) {
        const res = await fetch(`${base}/api/v1/echo`, { method, headers: { authorization: `Bearer ${KEY}` } });
        assert.equal(res.status, 200);
        assert.deepEqual(await res.json(), { user: USER.username });
        assert.deepEqual(res.headers.getSetCookie(), []);
    }
    assert.equal((await fetch(`${base}/api/v1/echo`)).status, 401);
    assert.equal(countRows(sessionsDb), before);
});

test('a failed sign-in shows its message once', LIMIT, async () => {
    const tab = browser();
    await tab.get('/login');
    assert.equal((await tab.post('/login', { ...USER, password: 'wrong' })).location, '/login');
    assert.match((await tab.get('/login')).text, /Invalid username or password\./);
    assert.doesNotMatch((await tab.get('/login')).text, /Invalid username or password\./);
});

test('signing in goes back to the page asked for, with a new token and one session', LIMIT, async () => {
    const before = countRows(sessionsDb);
    const { tab, location } = await signIn('/servers/one');
    assert.equal(location, '/servers/one');
    assert.equal(countRows(sessionsDb), before + 1);
    assert.deepEqual([...tab.cookies.keys()], ['connect.sid']);
    const visitorToken = tab.token;
    await tab.get('/dashboard');
    assert.notEqual(tab.token, visitorToken);
    assert.equal((await tab.post('/logout', {}, visitorToken)).status, 403);
    assert.equal((await tab.post('/logout', {})).location, '/login');
    assert.equal((await tab.get('/dashboard')).location, '/login');
    assert.equal(countRows(sessionsDb), before);
});

test('a very long address is not kept, and signing in still works', LIMIT, async () => {
    const { location } = await signIn(`/dashboard?q=${'x'.repeat(5000)}`);
    assert.equal(location, '/dashboard');
});

test("a sign-in form needs its own visitor's token", LIMIT, async () => {
    const [tab, other] = [browser(), browser()];
    await tab.get('/login');
    await other.get('/login');
    const refused = async (token) => {
        assert.equal((await tab.post('/login', USER, token)).location, '/login');
        assert.equal(tab.cookies.has('connect.sid'), false, 'signed in');
    };
    await refused('');
    await refused(other.token);

    // A cookie that was changed, cut short or signed by another panel is ignored
    const good = tab.cookies.get('craftbox.visitor');
    const [payload, signature] = decodeURIComponent(good).split('.');
    const fields = JSON.parse(Buffer.from(payload, 'base64url'));
    const changed = Buffer.from(JSON.stringify({ ...fields, csrfToken: 'a'.repeat(64) })).toString('base64url');
    const elsewhere = crypto.createHmac('sha256', 'another secret').update(changed).digest('base64url');
    for (const value of [`${changed}.${signature}`, `${changed}.${elsewhere}`, `${changed}.`, changed, '%', '..']) {
        tab.cookies.set('craftbox.visitor', value);
        await refused('a'.repeat(64));
    }
});

test('a sign-in form expires after an hour', LIMIT, async (t) => {
    const tab = browser();
    await tab.get('/login');
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 61 * 60 * 1000 });
    await tab.post('/login', USER);
    assert.equal(tab.cookies.has('connect.sid'), false, 'signed in');
});

test('a session that can\'t be read does not stop the panel starting', LIMIT, async () => {
    const sqlite = sessionsDb.driver.database;
    sqlite.exec("CREATE TABLE damaged (ID TEXT PRIMARY KEY, json TEXT); INSERT INTO damaged VALUES ('sess_bad', '{')");
    const store = new QuickDBStore({ db: { driver: sessionsDb.driver, tableName: 'damaged' } });
    await store._reap();
    store.stopReap();
});

test('expired sessions are cleared without holding up the panel', LIMIT, async () => {
    const { tab } = await signIn();
    const before = countRows(sessionsDb);
    insertRows(sessionsDb, Array.from({ length: 5000 }, (_, i) => [`sess_old${i}`, { session: {}, expires: 1 }]));
    let turns = 0;
    let counting = true;
    const count = () => { turns++; if (counting) setImmediate(count); };
    setImmediate(count);
    const store = new QuickDBStore({ db: sessionsDb });
    await store._reap();
    counting = false;
    store.stopReap();
    assert.equal(countRows(sessionsDb), before);
    assert.ok(turns >= 2, `other work ran ${turns} times`);
    assert.equal((await tab.get('/dashboard')).status, 200);
});
