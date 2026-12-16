const test = require('node:test');
const assert = require('node:assert/strict');
const { preferredVersion, preferredUpdate } = require('../../src/utils/modrinthVersions');

const version = (id, version_type) => ({ id, version_type });
const release = version('release', 'release');
const beta = version('beta', 'beta');
const alpha = version('alpha', 'alpha');

test('preferredVersion takes the newest release over a newer beta or alpha', () => {
    assert.equal(preferredVersion([alpha, beta, release, version('older', 'release')]), release);
    assert.equal(preferredVersion([release, beta]), release);
});

test('preferredVersion takes the newest beta or alpha when there is no release', () => {
    assert.equal(preferredVersion([alpha, beta]), alpha);
    assert.equal(preferredVersion([]), undefined);
    assert.equal(preferredVersion(undefined), undefined);
});

test('preferredUpdate keeps a release on releases', () => {
    const installed = version('installed', 'release');
    assert.equal(preferredUpdate(installed, release, beta), release);
    assert.equal(preferredUpdate(installed, undefined, beta), beta, 'no release for this Minecraft version');
    assert.equal(preferredUpdate(installed, undefined, undefined), null);
});

test('preferredUpdate offers a beta or alpha whatever is newest', () => {
    for (const installed of [version('installed', 'beta'), version('installed', 'alpha')]) {
        assert.equal(preferredUpdate(installed, release, beta), beta);
        assert.equal(preferredUpdate(installed, release, release), release);
    }
});
