const test = require('node:test');
const assert = require('node:assert/strict');
const forwardedForWarning = require('../../src/middleware/forwardedForWarning');

// Run requests with these headers through the middleware, and return what it logged
function warningsFor(trustProxy, requests) {
    const lines = [];
    const original = console.warn;
    console.warn = (line) => lines.push(line);
    try {
        const middleware = forwardedForWarning(trustProxy);
        let passed = 0;
        for (const headers of requests) middleware({ headers }, {}, () => { passed++; });
        assert.equal(passed, requests.length, 'every request goes on');
    } finally {
        console.warn = original;
    }
    return lines;
}
const forwarded = { 'x-forwarded-for': '203.0.113.7' };

test('warns once when no proxy is trusted, without the address', () => {
    const lines = warningsFor(false, [{}, forwarded, forwarded]);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /\[WARN\].*X-Forwarded-For.*TRUST_PROXY=1/);
    assert.ok(!lines[0].includes('203.0.113.7'));
});

test('says nothing without the header, or with a trusted proxy', () => {
    assert.deepEqual(warningsFor(false, [{}, {}]), []);
    assert.deepEqual(warningsFor(1, [forwarded, forwarded]), []);
    assert.deepEqual(warningsFor(2, [forwarded]), []);
});
