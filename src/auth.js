const passport = require('passport');
const LocalStrategy = require('passport-local').Strategy;
const bcrypt = require('bcrypt');
const { usersDb } = require('./db');
const { log } = require('./utils/log');

const BCRYPT_ROUNDS = 12;

// Precomputed dummy hash so the user-not-found login path costs the same
// time as the user-found path. Without this, an attacker can enumerate
// valid usernames by timing the response (~150ms when the user exists
// because bcrypt.compare runs, <5ms when it doesn't).
const DUMMY_HASH = bcrypt.hashSync('craftbox-dummy-do-not-match', BCRYPT_ROUNDS);

// A username as typed into the login form, for the log: quoted and escaped, so
// a newline in it can't start a fake log line, and cut short.
function logSafe(value) {
    return JSON.stringify(String(value).slice(0, 64));
}

// Find user by username (scans all users — fine for small user count)
async function findUserByUsername(username) {
    const all = await usersDb.all();
    const entry = all.find(row => row.value && row.value.username === username);
    return entry ? entry.value : null;
}

// Find user by ID
async function findUserById(id) {
    return usersDb.get(`user_${id}`);
}

// Hash a password
async function hashPassword(password) {
    return bcrypt.hash(password, BCRYPT_ROUNDS);
}

// Compare password against hash
async function comparePassword(password, hash) {
    return bcrypt.compare(password, hash);
}

// Configure passport
passport.use(new LocalStrategy(async (username, password, done) => {
    try {
        const user = await findUserByUsername(username);
        if (!user) {
            // Equalize timing with the user-found path so response time
            // doesn't leak whether the username exists.
            await bcrypt.compare(password, DUMMY_HASH);
            log('warn', `Failed login attempt for username: ${logSafe(username)}`);
            return done(null, false, { message: 'Invalid username or password.' });
        }

        const valid = await comparePassword(password, user.passwordHash);
        if (!valid) {
            log('warn', `Failed login attempt for username: ${logSafe(username)}`);
            return done(null, false, { message: 'Invalid username or password.' });
        }

        // Update last login
        user.lastLogin = new Date().toISOString();
        await usersDb.set(`user_${user.id}`, user);

        log('info', `User "${username}" logged in successfully.`);
        return done(null, user);
    } catch (err) {
        return done(err);
    }
}));

passport.serializeUser((user, done) => {
    done(null, user.id);
});

// A session belongs to a sign-in, and a password change ends every sign-in
// made before it: a session or cookie someone else holds stops working the
// moment the password is changed, not when it next idles out. Sessions record
// when they signed in (markSignedIn); one older than the last password change,
// or one from before sign-in times were recorded once the password has since
// changed, no longer counts.
function markSignedIn(session) {
    if (session) session.signedInAt = Date.now();
}

function sessionStillValid(session, user) {
    if (!user) return false;
    if (!user.passwordChangedAt) return true;
    const signedInAt = Number(session?.signedInAt) || 0;
    return signedInAt >= Date.parse(user.passwordChangedAt);
}

passport.deserializeUser(async (req, id, done) => {
    try {
        const user = await findUserById(id);
        done(null, user && sessionStillValid(req.session, user) ? user : false);
    } catch (err) {
        done(err);
    }
});

module.exports = {
    passport,
    findUserByUsername,
    findUserById,
    markSignedIn,
    sessionStillValid,
    hashPassword,
    comparePassword
};
