const test = require('node:test');
const assert = require('node:assert/strict');
const { isLocalUrl } = require('../../src/utils/localUrl');

test('isLocalUrl accepts pages of the panel', () => {
    for (const url of ['/', '/dashboard', '/servers/create', '/servers/1/edit-file?path=a/b.txt', '/a?next=https://example.com', '/a#b', '/a//b']) {
        assert.ok(isLocalUrl(url), url);
    }
});

test('isLocalUrl refuses every way of naming another host', () => {
    for (const url of ['//example.com', '/\\example.com', '\\\\example.com', '/\t/example.com', '/\n/example.com', '/\t\\example.com',
        'https://example.com', 'https:example.com', 'javascript:alert(1)', 'example.com', ' //example.com', '', undefined, null, ['/a'], {}]) {
        assert.ok(!isLocalUrl(url), JSON.stringify(url));
    }
});
