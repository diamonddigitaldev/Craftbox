const crypto = require('crypto');

const COOKIE_NAME = 'craftbox.visitor';
const MAX_AGE_MS = 60 * 60 * 1000; // 1 hour from last use, like a session
// What a page keeps for someone who hasn't signed in yet
const FIELDS = ['csrfToken', 'flash', 'returnTo'];
// Browsers drop a cookie over 4 KB, and the CSRF token with it
const MAX_RETURN_TO_LENGTH = 2000;

function readCookie(req) {
    for (const pair of String(req.headers.cookie || '').split(';')) {
        const eq = pair.indexOf('=');
        if (eq !== -1 && pair.slice(0, eq).trim() === COOKIE_NAME) return pair.slice(eq + 1).trim();
    }
    return null;
}

/**
 * Keeps the session of anyone not signed in in a signed cookie, so that only
 * signing in stores one in the database. Routes use req.session either way:
 * the fields are put on it here, and moved to the cookie before the response
 * goes out. Mount after passport.session().
 * @param {{ secret: string, secure: boolean }} options
 */
function visitorSession({ secret, secure }) {
    const key = crypto.createHmac('sha256', secret).update(COOKIE_NAME).digest();
    const sign = (payload) => crypto.createHmac('sha256', key).update(payload).digest('base64url');
    const cookieOptions = { httpOnly: true, secure, sameSite: 'strict', path: '/' };

    function open(value) {
        const [payload, signature, ...rest] = String(value || '').split('.');
        if (!payload || !signature || rest.length > 0) return null;
        const given = Buffer.from(signature);
        const expected = Buffer.from(sign(payload));
        if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;
        const { expires, ...fields } = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
        return expires > Date.now() ? fields : null;
    }

    function seal(fields) {
        const payload = Buffer.from(JSON.stringify({ ...fields, expires: Date.now() + MAX_AGE_MS })).toString('base64url');
        return `${payload}.${sign(payload)}`;
    }

    return function visitorSessionMiddleware(req, res, next) {
        // The API answers with a status code, and keeps nothing for a visitor
        if (!req.session || req.isAuthenticated() || req.path.startsWith('/api/')) return next();

        const cookie = readCookie(req);
        Object.assign(req.session, open(cookie));

        let done = false;
        const finish = () => {
            if (done) return;
            done = true;
            if (!req.session) return;
            // Signed in during this request, to a session of its own
            if (req.session.passport?.user) {
                if (cookie) res.clearCookie(COOKIE_NAME, cookieOptions);
                return;
            }
            const fields = {};
            for (const field of FIELDS) {
                if (req.session[field] !== undefined) fields[field] = req.session[field];
                // Left as it was loaded, express-session has nothing to save
                delete req.session[field];
            }
            if (fields.returnTo?.length > MAX_RETURN_TO_LENGTH) delete fields.returnTo;
            // express-session doesn't send a secure cookie over plain HTTP either
            if (secure && !req.secure) return;
            if (Object.keys(fields).length > 0) {
                res.cookie(COOKIE_NAME, seal(fields), { ...cookieOptions, maxAge: MAX_AGE_MS });
            }
        };
        // Ahead of express-session, which decides what to save in end()
        const { writeHead, end } = res;
        res.writeHead = function (...args) { finish(); return writeHead.apply(this, args); };
        res.end = function (...args) { finish(); return end.apply(this, args); };
        next();
    };
}

module.exports = visitorSession;
