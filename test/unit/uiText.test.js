// The wording rules the panel's text keeps to
const test = require('node:test');
const assert = require('node:assert/strict');
const { jsStrings, ejsStrings, uiStrings } = require('./uiStrings');

const texts = (found) => found.map(({ text }) => text);

test('finds the strings in a script, and not its comments or regexes', () => {
    const code = [
        '// a \'comment\'',
        'const a = \'one\'; /* "two" */ const b = x / 2 / "three";',
        'const c = /["\'/]+/.test(a) ? `four ${b ? \'five\' : 0} six` : "it\\\'s";'
    ].join('\n');
    assert.deepEqual(texts(jsStrings(code)), ['one', 'three', 'four ${} six', 'five', 'it\\\'s']);
});

test('finds the text in a template, and not its comments or icons', () => {
    const page = [
        '<%# not this %><!-- or this -->',
        '<a href="/x" title="Tip"><span class="material-icons-outlined">login</span> Words</a>',
        '<%= open ? \'Yes\' : name %>',
        '<td>Name</td><td>—</td>'
    ].join('\n');
    assert.deepEqual(texts(ejsStrings(page)).sort(), ['Name', 'Tip', 'Words', 'Yes', '—']);
});

test('reads the panel\'s own text', () => {
    const found = uiStrings();
    for (const [file, text] of [
        ['views/login.ejs', 'Sign In'],
        ['views/partials/navbar.ejs', 'Sign Out'],
        ['src/routes/auth.js', 'Sign In'],
        ['public/js/app.js', 'You\\\'ve been signed out. Please sign in again.']
    ]) {
        assert.ok(found.some((s) => s.where.startsWith(`${file}:`) && s.text === text), `${file}: ${text}`);
    }
});

test('says "Sign in" and "Sign out", never "Log in" or "Log out"', () => {
    const wrong = uiStrings().filter(({ text, line }) =>
        /(?<![\w/.-])log(?:ged|ging)?[ -]?(?:in|out)(?![\w-])/i.test(text)
        // An icon's name, and the panel's own log
        && !/^log(?:in|out)$/.test(text) && !/\blog\('/.test(line));
    assert.deepEqual(wrong.map(({ where, text }) => `${where}: ${text}`), []);
});

test('has no em dashes, except alone in an empty table cell', () => {
    const wrong = uiStrings().filter(({ text }) => /—|\\u2014|&mdash;|&#8212;/.test(text) && text !== '—');
    assert.deepEqual(wrong.map(({ where, text }) => `${where}: ${text}`), []);
});

test('starts a label in brackets with a capital', () => {
    const wrong = uiStrings().filter(({ text }) => /(?:^|\s)\((?:current|default|untitled|optional|recommended|unknown)\b/.test(text));
    assert.deepEqual(wrong.map(({ where, text }) => `${where}: ${text}`), []);
});
