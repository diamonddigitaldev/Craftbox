const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const ejs = require('ejs');

const partial = (name, data) => ejs.renderFile(path.join(__dirname, '../../views/partials', `${name}.ejs`), data);

test('every script and stylesheet of the panel has the version in its address', async () => {
    const html = await partial('head', { title: 'x', version: '9.8.7', cspNonce: 'n' })
        + await partial('foot', { scripts: ['/js/edit.js'], version: '9.8.7', cspNonce: 'n' });
    const own = [...html.matchAll(/(?:src|href)="(\/(?:js|css)\/[^"]+)"/g)].map((m) => m[1]);
    assert.ok(own.length >= 6, own.join(', '));
    assert.deepEqual(own.filter((url) => !url.endsWith('?v=9.8.7')), []);
});
