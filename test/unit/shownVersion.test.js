// Every place that shows Craftbox's own version gives package.json's. They're
// all changed by hand for a release, so a forgotten one fails here. So does one
// that can't be found: a reworded line needs its pattern below changed too.
//
// Other versions are right as they are ("new in 1.3.1", Minecraft's own), so
// only the named places are checked. The panel's pages and its log read
// package.json themselves.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const read = (file) => fs.readFileSync(path.join(__dirname, '../..', file), 'utf8').replaceAll('\r\n', '\n');
const { version } = JSON.parse(read('package.json'));

/** What `pattern` captures in a file, which must have it exactly once. */
function shown(file, pattern) {
    const found = [...read(file).matchAll(pattern)];
    assert.equal(found.length, 1, `${file}: expected one match for ${pattern}, found ${found.length}`);
    return found[0].slice(1);
}

test('package-lock.json gives the version, in both places', () => {
    const lock = JSON.parse(read('package-lock.json'));
    assert.equal(lock.version, version);
    assert.equal(lock.packages?.['']?.version, version, 'packages[""]');
});

test('the README\'s badge gives the version', () => {
    // shields.io reads "--" as a hyphen, and a single one as a separator
    const [badge] = shown('README.md', /!\[version\]\(https:\/\/img\.shields\.io\/badge\/version-((?:[^-)?\s]|--)+)-\w+[?)]/g);
    assert.equal(badge.replaceAll('--', '-'), version);
});

test('the bug report form\'s example is the version', () => {
    const [example] = shown('.github/ISSUE_TEMPLATE/bug_report.yml', /^ *label: Craftbox Version\n(?: *description: .*\n)? *placeholder: e\.g\. (\S+)$/gm);
    assert.equal(example, version);
});

test('the README\'s image tags to pin are the version\'s', () => {
    const [major, minor, exact] = shown('README.md', /pin a major \(`([^`]+)`\), a minor \(`([^`]+)`\) or an exact version \(`([^`]+)`\)/g);
    // A pre-release has no major or minor tag, so its README keeps naming the
    // last stable release
    if (!version.includes('-')) assert.equal(exact, version);
    const parts = exact.split('.');
    assert.equal(major, parts[0]);
    assert.equal(minor, parts.slice(0, 2).join('.'));
});
