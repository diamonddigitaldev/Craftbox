const { log, LOG_LEVEL } = require('./utils/log');

log('info', 'Craftbox is starting...');
log('info', `LOG_LEVEL: ${LOG_LEVEL}`);

const crypto = require('crypto');
const path = require('path');
const http = require('http');
const express = require('express');
const session = require('express-session');
const { version } = require('../package.json');
const { initDb, configDb, sessionsDb, statsDb, markAllServersStopped } = require('./db');
const QuickDBStore = require('./sessionStore');
const { passport } = require('./auth');
const { securityHeaders, csrfToken, csrfValidate } = require('./security');
const visitorSession = require('./middleware/visitorSession');
const forwardedForWarning = require('./middleware/forwardedForWarning');
const serverStateMeta = require('./utils/serverStateMeta');
const { initWebSocket } = require('./websocket');
const ServerManager = require('./mc/ServerManager');
const { setEventBroadcaster } = require('./utils/eventLogger');
const BackupScheduler = require('./mc/BackupScheduler');
const StatsCollector = require('./utils/StatsCollector');
const { isFileSave, parseFileSave } = require('./middleware/fileSaveBody');
const mountRoutes = require('./routes');

const rawPort = process.env.PORT;
const PORT = rawPort !== undefined ? Number(rawPort) : 6464;
if (isNaN(PORT) || PORT < 0 || PORT > 65535 || !Number.isInteger(PORT)) {
    log('error', 'Invalid PORT environment variable. Must be an integer between 0 and 65535.');
    process.exit(1);
}

const NODE_ENV = process.env.NODE_ENV || 'development';
const validNodeEnvs = ['development', 'production', 'test'];
if (!validNodeEnvs.includes(NODE_ENV)) {
    log('warn', `Unrecognised NODE_ENV "${NODE_ENV}". Expected one of: ${validNodeEnvs.join(', ')}. Proceeding anyway.`);
}
log('info', `NODE_ENV: ${NODE_ENV}`);

// TRUST_PROXY is the number of reverse proxies sitting in front of Craftbox.
// Express only reads the client address (and whether the request came in over
// HTTPS) out of X-Forwarded-* when told how many hops to believe, and it
// counts them from the socket inwards, so the login rate limiter keys on the
// real client and secure session cookies work behind a TLS-terminating proxy.
// Anything past that count is untrusted, which stops a client forging the
// header to dodge the limiter. Unset, 0 or false trusts nothing; true is kept
// as an alias for 1, which is what it always meant.
const rawTrustProxy = process.env.TRUST_PROXY;
const TRUST_PROXY = (() => {
    const value = String(rawTrustProxy ?? '').trim().toLowerCase();
    if (value === '' || value === 'false') return false;
    if (value === 'true') return 1;
    if (/^\d+$/.test(value)) return Number(value) || false;
    log('warn', `Invalid TRUST_PROXY value "${rawTrustProxy}". Expected the number of reverse proxies in front of Craftbox, or true/false. Trusting no proxy.`);
    return false;
})();
log('info', `TRUST_PROXY: ${TRUST_PROXY === false ? 'off' : `${TRUST_PROXY} hop${TRUST_PROXY === 1 ? '' : 's'}`}`);

// The JVM takes the encoding it uses for file names from the process locale,
// and on Linux with no locale set at all (a bare container, a systemd unit)
// that is plain ASCII: any non-ASCII name under the server directory — a mod
// jar, a world folder, a datapack — then throws InvalidPathException the
// moment a loader walks it, and the server crashes on every start until the
// file is renamed. Every child inherits this environment, so defaulting the
// locale here covers the JVM and the Forge/NeoForge installers alike. An
// explicit locale is left alone; Windows names paths in UTF-16 and needs none.
if (process.platform !== 'win32' && !process.env.LC_ALL && !process.env.LC_CTYPE && !process.env.LANG) {
    process.env.LANG = 'C.UTF-8';
    log('info', 'LANG: C.UTF-8 (no locale was set)');
}

(async () => {
    try {
        // ── 1. Initialize database ──
        log('info', 'Initializing database...');
        await initDb();

        // ── 2. Generate or retrieve session secret ──
        let sessionSecret = await configDb.get('session.secret');
        if (!sessionSecret) {
            sessionSecret = crypto.randomBytes(64).toString('hex');
            await configDb.set('session.secret', sessionSecret);
            log('info', 'Generated new session secret.');
        }

        // ── 3. Create Express app ──
        const app = express();

        // Resolved from TRUST_PROXY above: false, or the number of proxy hops
        app.set('trust proxy', TRUST_PROXY);

        // View engine
        app.set('view engine', 'ejs');
        app.set('views', path.join(__dirname, '..', 'views'));

        // ── 4. Initialize core components ──
        const serverManager = new ServerManager();
        app.set('serverManager', serverManager);

        // Push every logged event to that server's WebSocket subscribers, so the
        // event log updates live. Wired here rather than imported inside
        // eventLogger, which ServerProcess already depends on.
        setEventBroadcaster((serverId, event) => {
            serverManager.getProcess(serverId)?.broadcast({
                type: 'event',
                serverId,
                eventId: event.id,
                eventType: event.type,
                message: event.message,
                createdAt: event.createdAt,
                initiatedBy: event.initiatedBy || null,
                playerName: event.playerName || null
            });
        });

        const backupScheduler = new BackupScheduler(serverManager);
        app.set('backupScheduler', backupScheduler);

        const statsCollector = new StatsCollector(serverManager);
        app.set('statsCollector', statsCollector);

        // ── 5. Middleware stack ──

        app.use(forwardedForWarning(TRUST_PROXY));

        // Security headers
        app.use(securityHeaders);

        // Body parsing
        // Saving from the file editor takes a far bigger body than anything else,
        // so that route's body is read below, once the request is signed in.
        const parseJson = express.json();
        app.use((req, res, next) => (isFileSave(req) ? next() : parseJson(req, res, next)));
        app.use(express.urlencoded({ extended: false }));

        // Session (backed by quick.db with 1-hour expiry)
        const sessionStore = new QuickDBStore({ db: sessionsDb, ttl: 60 * 60 * 1000 });
        const sessionMiddleware = session({
            store: sessionStore,
            secret: sessionSecret,
            resave: false,
            saveUninitialized: false,
            // Refresh the cookie on every response: the 1-hour limit is an
            // idle timeout, not an absolute one. Without this, chunked uploads
            // (which re-authenticate per chunk) start 401-ing when a long
            // transfer crosses the cookie's original expiry.
            rolling: true,
            cookie: {
                httpOnly: true,
                secure: NODE_ENV === 'production',
                sameSite: 'strict',
                maxAge: 60 * 60 * 1000 // 1 hour
            }
        });
        app.use(sessionMiddleware);

        // Passport
        app.use(passport.initialize());
        app.use(passport.session());

        // Make app version available to all views. It is also on every script and
        // stylesheet address, so a browser fetches them again after an update.
        app.locals.version = version;

        // Make server-state visual metadata (badge color/icon/label) available
        // to every EJS template without each render call passing it explicitly.
        app.use(serverStateMeta.injectIntoLocals);

        // Static assets — vendor (from node_modules)
        app.use('/vendor/bootstrap', express.static(
            path.join(__dirname, '..', 'node_modules', 'bootstrap', 'dist'),
            { maxAge: '7d', immutable: true }
        ));
        app.use('/vendor/material-icons', express.static(
            path.join(__dirname, '..', 'node_modules', 'material-icons', 'iconfont'),
            { maxAge: '7d', immutable: true }
        ));
        app.use('/vendor/chart.js', express.static(
            path.join(__dirname, '..', 'node_modules', 'chart.js', 'dist'),
            { maxAge: '7d', immutable: true }
        ));

        // Static assets — app
        app.use(express.static(path.join(__dirname, '..', 'public'), { maxAge: '1d' }));

        // Public status routes (mounted before auth/CSRF — GET-only, no mutations)
        const statusRoutes = require('./routes/status');
        app.use(statusRoutes);

        // Setup check (global — before auth-protected routes)
        const ensureSetup = require('./middleware/ensureSetup');
        app.use(ensureSetup);

        // Someone not signed in keeps theirs in a cookie, not in the database
        app.use(visitorSession({ secret: sessionSecret, secure: NODE_ENV === 'production' }));

        // CSRF token injection
        app.use(csrfToken);

        // API v1 auth — runs BEFORE csrfValidate so bearer-authed requests can
        // mark req.apiKeyAuth=true and have CSRF skipped for them.
        const ensureApiAuth = require('./middleware/ensureApiAuth');
        app.use('/api/v1', ensureApiAuth);

        // Before csrfValidate, which also takes the token from the body
        app.use((req, res, next) => (isFileSave(req) ? parseFileSave(req, res, next) : next()));

        // CSRF validation (skips when req.apiKeyAuth is set)
        app.use(csrfValidate);

        // ── 6. Mount routes ──
        mountRoutes(app);

        // ── 7. Error handling ──

        // 404 handler
        app.use((req, res) => {
            if (req.path.startsWith('/api/')) {
                return res.status(404).json({ error: 'not_found' });
            }
            res.status(404).render('errors/404', {
                title: '404',
                navbar: !!req.user,
                user: req.user || null,
                message: null
            });
        });

        // Global error handler
        app.use((err, req, res, next) => {
            // Honour statuses set by middleware (e.g. body-parser's 413) —
            // reporting everything as 500 hides actionable client errors.
            const status = err.status || err.statusCode || 500;
            log('error', `Unhandled error: ${err.message}`);
            if (NODE_ENV !== 'production') {
                log('error', err.stack);
            }
            if (req.path.startsWith('/api/')) {
                return res.status(status).json({
                    error: status >= 500 ? 'internal_error' : (err.type || 'request_error'),
                    message: NODE_ENV === 'production' && status >= 500 ? undefined : err.message
                });
            }
            res.status(status).render('errors/500', {
                title: 'Error',
                navbar: !!req.user,
                user: req.user || null,
                message: NODE_ENV === 'production' ? null : err.message
            });
        });

        // ── 8. Start HTTP server ──
        const server = http.createServer(app);

        // ── 9. Initialize WebSocket ──
        const wss = initWebSocket(server, sessionMiddleware, serverManager);
        app.set('wss', wss);

        // ── 10. Listen ──
        server.listen(PORT, () => {
            log('info', `Craftbox v${version} is running. | PORT: ${PORT}`);
        });

        // ── 11. Catch-up backups & auto-start servers ──
        await backupScheduler.init();
        await serverManager.autoStartServers();

        // ── 12. Start background stats collection ──
        statsCollector.start();

        // Sweep orphaned chunked-upload part files and start the session reaper
        require('./middleware/dgup').initDgup();

        // Same for archives staged for download but never collected
        require('./utils/download').initDownloads();

        // ── 13. Graceful shutdown ──
        let shuttingDown = false;
        const handleShutdown = async () => {
            if (shuttingDown) return;
            shuttingDown = true;
            log('info', 'Craftbox is shutting down...');

            // Stop stats collection
            statsCollector.stop();

            // Stop backup schedules
            backupScheduler.stopAll();

            // Stop all Minecraft servers gracefully
            try {
                await serverManager.stopAll();
            } catch (err) {
                log('error', `Error stopping servers: ${err.message}`);
            }

            // Ensure stale RUNNING/STARTING/STOPPING states never persist across restarts
            await markAllServersStopped({ reason: 'shutdown' });

            // Clear resource stats so they don't persist across restarts
            await statsDb.deleteAll();

            // Close WebSocket server and all connections
            log('info', 'Closing WebSocket connections...');
            for (const client of wss.clients) {
                client.close(1001, 'Server shutting down');
            }
            wss.close();

            // Close HTTP server
            log('info', 'Closing HTTP server...');
            server.close(() => {
                log('info', 'Craftbox shut down cleanly.');
                process.exit(0);
            });

            // Hard timeout
            setTimeout(() => {
                log('warn', 'Shutdown timed out. Forcing exit.');
                process.exit(1);
            }, 35000).unref();
        };

        process.on('SIGINT', handleShutdown);
        process.on('SIGTERM', handleShutdown);

    } catch (err) {
        log('error', `Fatal startup error: ${err.message}`);
        log('error', err.stack);
        process.exit(1);
    }
})();
