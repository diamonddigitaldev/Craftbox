const WebSocket = require('ws');
const { log } = require('./utils/log');
const { findUserById, sessionStillValid } = require('./auth');

// Extra page origins allowed to open the signed-in socket, for a reverse proxy
// that passes on neither the browser's Host nor an X-Forwarded-Host.
const ALLOWED_ORIGINS = new Set(String(process.env.ALLOWED_ORIGINS || '')
    .split(',')
    .map(o => o.trim().replace(/\/+$/, '').toLowerCase())
    .filter(Boolean));

function firstHeaderValue(value) {
    return String(value || '').split(',')[0].trim().toLowerCase();
}

/**
 * Whether a signed-in WebSocket handshake comes from the panel's own pages.
 * Browsers don't apply CORS to WebSockets and send the session cookie to any
 * page on the same site (another port or subdomain counts), so without this a
 * page there could open the socket as the signed-in user, read every console
 * and send commands. A browser always sends Origin on the handshake; a script
 * can't change it, nor add Host or X-Forwarded-Host, so the page's host must
 * match the host the request was made to, before or behind a proxy. A
 * handshake without Origin isn't from a browser page, and is let through.
 */
function originAllowed(request) {
    const origin = request.headers.origin;
    if (!origin) return true;
    let parsed;
    try {
        parsed = new URL(origin);
    } catch {
        return false;
    }
    if (ALLOWED_ORIGINS.has(parsed.origin.toLowerCase())) return true;
    const pageHost = parsed.host.toLowerCase();
    return [request.headers.host, request.headers['x-forwarded-host']]
        .map(firstHeaderValue)
        .some(host => host && host === pageHost);
}

/**
 * Initialize WebSocket server on the given HTTP server.
 * @param {http.Server} httpServer
 * @param {Function} sessionMiddleware - Express session middleware for auth
 * @param {ServerManager} serverManager
 */
function initWebSocket(httpServer, sessionMiddleware, serverManager) {
    const wss = new WebSocket.Server({ noServer: true });

    // Authenticate WebSocket connections via session cookie.
    // Public connections (path /ws/status) are allowed without auth but
    // receive only safe, non-sensitive data.
    httpServer.on('upgrade', (request, socket, head) => {
        // Only the path matters here. Parsing it against the client's Host
        // header threw on a malformed one, and a throw in this listener takes
        // the whole process down, so parse against a fixed base and drop
        // anything that still fails.
        let pathname;
        try {
            pathname = new URL(request.url, 'http://localhost').pathname;
        } catch {
            socket.destroy();
            return;
        }

        // Public WebSocket for status pages — no auth required
        if (pathname === '/ws/status') {
            wss.handleUpgrade(request, socket, head, (ws) => {
                ws.isPublic = true;
                wss.emit('connection', ws, request);
            });
            return;
        }

        if (!originAllowed(request)) {
            log('warn', `WebSocket connection rejected: page origin ${JSON.stringify(String(request.headers.origin).slice(0, 200))} `
                + `doesn't match host ${JSON.stringify(String(request.headers.host || '').slice(0, 200))}. Behind a reverse proxy, `
                + 'pass on the Host header or X-Forwarded-Host, or list the origin in ALLOWED_ORIGINS.');
            socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
            socket.destroy();
            return;
        }

        // Fake response object for session middleware
        const res = {
            setHeader: () => {},
            getHeader: () => {},
            writeHead: () => {},
            end: () => {}
        };

        sessionMiddleware(request, res, async () => {
            const userId = request.session?.passport?.user;
            // The session is read here directly rather than through Passport,
            // so check its user still exists and it predates no password change.
            let user = null;
            try {
                user = userId ? await findUserById(userId) : null;
            } catch (err) {
                log('error', `WebSocket session check failed: ${err.message}`);
            }
            if (!user || !sessionStillValid(request.session, user)) {
                log('warn', 'WebSocket connection rejected: not authenticated.');
                socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
                socket.destroy();
                return;
            }

            wss.handleUpgrade(request, socket, head, (ws) => {
                ws.userId = userId;
                wss.emit('connection', ws, request);
            });
        });
    });

    wss.on('connection', (ws, request) => {
        const userId = ws.userId;
        ws.isAlive = true;
        ws.subscribedServers = new Set();

        log('debug', `WebSocket connected (user: ${userId})`);

        ws.on('pong', () => {
            ws.isAlive = true;
        });

        ws.on('message', (data) => {
            let msg;
            try {
                msg = JSON.parse(data.toString());
            } catch {
                ws.send(JSON.stringify({ type: 'error', message: 'Invalid JSON.' }));
                return;
            }

            handleMessage(ws, msg, serverManager).catch((err) => {
                log('error', `WebSocket handleMessage error: ${err.message}`);
            });
        });

        ws.on('close', () => {
            // Unsubscribe from all servers on disconnect
            for (const serverId of ws.subscribedServers) {
                const proc = serverManager.getProcess(serverId);
                if (proc) proc.unsubscribe(ws);
            }
            ws.subscribedServers.clear();
        });
    });

    // Heartbeat to detect dead connections
    const heartbeat = setInterval(() => {
        wss.clients.forEach((ws) => {
            if (!ws.isAlive) {
                for (const serverId of (ws.subscribedServers || new Set())) {
                    const proc = serverManager.getProcess(serverId);
                    if (proc) proc.unsubscribe(ws);
                }
                return ws.terminate();
            }
            ws.isAlive = false;
            ws.ping();
        });
    }, 30000);

    wss.on('close', () => {
        clearInterval(heartbeat);
    });

    // Broadcast a message to every authenticated (non-public) client. Used for
    // dashboard-level structural changes — servers created/deleted, group
    // membership or metadata updated — so open dashboard/group pages refresh
    // without a manual reload.
    serverManager.broadcastGlobal = (message) => {
        const data = JSON.stringify(message);
        wss.clients.forEach((ws) => {
            if (!ws.isPublic && ws.readyState === WebSocket.OPEN) {
                try { ws.send(data); } catch { /* ignore */ }
            }
        });
    };

    return wss;
}

async function handleMessage(ws, msg, serverManager) {
    switch (msg.type) {
        case 'subscribe': {
            const serverId = msg.serverId;
            if (!serverId) {
                ws.send(JSON.stringify({ type: 'error', message: 'Missing serverId.' }));
                return;
            }

            // Lazy-create a ServerProcess on subscribe so the ws is registered
            // as a subscriber BEFORE any state changes. Without this, subscribes
            // before first start() never see lifecycle broadcasts (the proc
            // created by startServer has an empty subscribers set).
            let proc;
            try {
                proc = await serverManager.getOrCreateProcess(serverId);
            } catch (err) {
                log('warn', `WebSocket subscribe: failed to load server ${serverId}: ${err.message}`);
            }

            if (proc) {
                proc.subscribe(ws);
            } else {
                // Server doesn't exist in DB — send a minimal "subscribed" stub
                // so the client's UI still renders something.
                ws.send(JSON.stringify({
                    type: 'subscribed',
                    serverId,
                    state: 'stopped',
                    lastStarted: null,
                    history: [],
                    players: [],
                    playerCount: 0,
                    exitCode: null,
                    crashReason: null
                }));
            }
            ws.subscribedServers.add(serverId);
            break;
        }

        case 'unsubscribe': {
            const serverId = msg.serverId;
            if (serverId) {
                const proc = serverManager.getProcess(serverId);
                if (proc) proc.unsubscribe(ws);
                ws.subscribedServers.delete(serverId);
            }
            break;
        }

        case 'command': {
            if (ws.isPublic) {
                ws.send(JSON.stringify({ type: 'error', message: 'Commands not available on public connections.' }));
                return;
            }
            const serverId = msg.serverId;
            const line = msg.line;
            if (!serverId || typeof line !== 'string') {
                ws.send(JSON.stringify({ type: 'error', message: 'Missing serverId or line.' }));
                return;
            }

            const proc = serverManager.getProcess(serverId);
            if (!proc || proc.state !== 'running') {
                ws.send(JSON.stringify({ type: 'error', message: 'Server is not running.' }));
                return;
            }

            // Limit command length
            const trimmedLine = line.trim().slice(0, 1000);
            if (trimmedLine.length > 0) {
                proc.sendCommand(trimmedLine);
            }
            break;
        }

        case 'ping': {
            ws.send(JSON.stringify({ type: 'pong' }));
            break;
        }

        default:
            ws.send(JSON.stringify({ type: 'error', message: `Unknown message type: ${msg.type}` }));
    }
}

module.exports = { initWebSocket };
