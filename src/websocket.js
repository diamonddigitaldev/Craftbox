const WebSocket = require('ws');
const { log } = require('./utils/log');
const { findUserById, sessionStillValid } = require('./auth');

// Extra page origins allowed to open the signed-in socket, for a reverse proxy
// that passes on neither the browser's Host nor an X-Forwarded-Host.
const ALLOWED_ORIGINS = new Set(String(process.env.ALLOWED_ORIGINS || '')
    .split(',')
    .map(o => o.trim().replace(/\/+$/, '').toLowerCase())
    .filter(Boolean));

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Far more than any message a page sends
const MAX_MESSAGE_BYTES = 64 * 1024;
// Pages send each message in one piece. This leaves room for a proxy to split it.
const MAX_FRAGMENTS = 4;
const MAX_BUFFERED_CHUNKS = 256;

// Status pages are open to anyone, and send one message for each server shown
const MAX_PUBLIC_CONNECTIONS = 1000;
const MAX_PUBLIC_MESSAGES = 200; // between heartbeats
const MAX_PUBLIC_MESSAGE_BYTES = 1024;
const MAX_PUBLIC_UNREAD_BYTES = 64 * 1024;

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
    const wss = new WebSocket.Server({
        noServer: true,
        maxPayload: MAX_MESSAGE_BYTES,
        maxFragments: MAX_FRAGMENTS,
        maxBufferedChunks: MAX_BUFFERED_CHUNKS
    });
    let publicConnections = 0;

    // Authenticate WebSocket connections via session cookie.
    // Public connections (path /ws/status) are allowed without auth but
    // receive only safe, non-sensitive data.
    httpServer.on('upgrade', (request, socket, head) => {
        socket.on('error', () => socket.destroy());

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
            if (publicConnections >= MAX_PUBLIC_CONNECTIONS) {
                socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n');
                socket.destroy();
                return;
            }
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

        try {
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
        } catch (err) {
            log('error', `WebSocket session check failed: ${err.message}`);
            socket.destroy();
        }
    });

    wss.on('connection', (ws, request) => {
        const userId = ws.userId;
        ws.isAlive = true;
        ws.subscribedServers = new Set();

        log('debug', `WebSocket connected (user: ${userId})`);

        if (ws.isPublic) {
            publicConnections++;
            ws.messageCount = 0;
            const send = ws.send.bind(ws);
            ws.send = (data) => {
                if (ws.bufferedAmount + Buffer.byteLength(data) > MAX_PUBLIC_UNREAD_BYTES) return ws.terminate();
                send(data);
            };
        }

        // ws closes the connection itself
        ws.on('error', (err) => {
            log('debug', `WebSocket error: ${err.message}`);
        });

        ws.on('pong', () => {
            ws.isAlive = true;
        });

        ws.on('message', (data) => {
            // More can arrive in the same read after the connection is closed
            if (ws.readyState !== WebSocket.OPEN) return;
            if (ws.isPublic) {
                if (++ws.messageCount > MAX_PUBLIC_MESSAGES) return ws.terminate();
                if (data.length > MAX_PUBLIC_MESSAGE_BYTES) return ws.close(1009);
            }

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
            if (ws.isPublic) publicConnections--;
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
            // Replies still waiting to be read keep counting
            if (ws.isPublic && ws.bufferedAmount === 0) ws.messageCount = 0;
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
            if (typeof serverId !== 'string' || !UUID_RE.test(serverId)) {
                ws.send(JSON.stringify({ type: 'error', message: 'Invalid serverId.' }));
                return;
            }

            // Lazy-create a ServerProcess on subscribe so the ws is registered
            // as a subscriber BEFORE any state changes. Without this, subscribes
            // before first start() never see lifecycle broadcasts (the proc
            // created by startServer has an empty subscribers set).
            let proc;
            try {
                if (!ws.isPublic || await serverManager.knowsServer(serverId)) {
                    proc = await serverManager.getOrCreateProcess(serverId);
                }
            } catch (err) {
                log('warn', `WebSocket subscribe: failed to load server ${serverId}: ${err.message}`);
            }
            // It may have closed while the server loaded
            if (ws.readyState !== WebSocket.OPEN) return;

            if (proc) {
                proc.subscribe(ws);
                ws.subscribedServers.add(serverId);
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
            ws.send(JSON.stringify({ type: 'error', message: `Unknown message type: ${String(msg.type).slice(0, 100)}` }));
    }
}

module.exports = { initWebSocket };
