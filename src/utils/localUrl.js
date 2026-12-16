// Any base works: only whether the address stays on it matters
const BASE = 'http://craftbox.invalid';

/**
 * True when a redirect to `url` stays on this panel. It is resolved the way a
 * browser would, so every spelling of another host ("//host", "/\host",
 * "/<tab>/host") is caught, not just the ones a pattern thought of.
 */
function isLocalUrl(url) {
    if (typeof url !== 'string' || !url.startsWith('/')) return false;
    try {
        return new URL(url, BASE).origin === BASE;
    } catch {
        return false;
    }
}

module.exports = { isLocalUrl };
