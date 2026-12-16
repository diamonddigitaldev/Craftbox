const express = require('express');
const { rateLimit } = require('express-rate-limit');
const fs = require('fs');
const path = require('path');
const router = express.Router();
const { sendArchiveDownload } = require('../utils/download');
const { serversDb } = require('../db');
const { getEvents } = require('../utils/eventLogger');
const { getUptime, formatUptime } = require('../utils/resourceStats');
const { log } = require('../utils/log');
const ServerProcess = require('../mc/ServerProcess');
const { getModEnvMap, listModFiles } = require('../utils/modEnvironment');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Only these event types are shown on public pages
const PUBLIC_EVENT_TYPES = ['started', 'stopped', 'crashed', 'restarted'];

/**
 * Sanitize server data for public consumption.
 * NEVER expose: directory, crashReason, javaArgs, exitCode, file paths.
 */
function sanitizeForPublic(server, proc) {
    const rawState = proc?.state || server.state;
    const state = ServerProcess.toPublicState(rawState);
    const running = state === 'running';
    return {
        id: server.id,
        name: server.name,
        state,
        port: server.port,
        version: (server.serverType || 'vanilla') === 'custom' ? null : server.version,
        serverType: server.serverType || 'vanilla',
        playerCount: proc ? proc.players.size : 0,
        players: proc ? Array.from(proc.players).sort((a, b) => a.localeCompare(b)) : [],
        uptime: running ? getUptime(server.lastStarted) : 0,
        uptimeFormatted: running ? formatUptime(getUptime(server.lastStarted)) : 'Offline',
        statusPagePublic: !!server.statusPagePublic,
        advertisedIp: server.advertisedIp || null
    };
}

// GET /status — Public status list page (only public servers)
router.get('/status', async (req, res) => {
    try {
        const all = await serversDb.all();
        const serverManager = req.app.get('serverManager');

        const servers = all
            .map(row => row.value)
            .filter(s => s.statusPagePublic)
            .map(s => {
                const proc = serverManager?.getProcess(s.id);
                return sanitizeForPublic(s, proc);
            })
            .sort((a, b) => {
                const stateOrder = { running: 0, starting: 1, stopping: 2, crashed: 3, stopped: 4 };
                return (stateOrder[a.state] ?? 5) - (stateOrder[b.state] ?? 5)
                    || a.name.localeCompare(b.name);
            });

        res.render('status/list', {
            title: 'Server Status',
            description: 'View live status updates for hosted Minecraft servers.',
            navbar: false,
            user: null,
            servers
        });
    } catch (err) {
        log('error', `Status page error: ${err.message}`);
        res.status(500).render('errors/500', {
            title: 'Error', navbar: false, user: null, message: null
        });
    }
});

// GET /status/:id — Individual server status page (accessible to anyone with the link)
router.get('/status/:id', async (req, res) => {
    if (!UUID_RE.test(req.params.id)) {
        return res.status(404).render('errors/404', {
            title: '404', navbar: false, user: null, message: 'Server not found.'
        });
    }

    try {
        const server = await serversDb.get(`server_${req.params.id}`);
        if (!server) {
            return res.status(404).render('errors/404', {
                title: '404', navbar: false, user: null, message: 'Server not found.'
            });
        }

        const serverManager = req.app.get('serverManager');
        const proc = serverManager?.getProcess(server.id);
        const sanitized = sanitizeForPublic(server, proc);

        // Get recent events (state changes only — NEVER crash reasons)
        const events = await getEvents(server.id, {
            limit: 20,
            types: PUBLIC_EVENT_TYPES
        });
        const safeEvents = events.map(e => ({
            type: e.type,
            message: e.type === 'crashed' ? 'Server crashed' : e.message,
            createdAt: e.createdAt
        }));

        // Check if mods folder exists
        const serverDir = path.resolve(server.directory);
        const modsDir = path.join(serverDir, 'mods');
        const hasMods = fs.existsSync(modsDir) && fs.statSync(modsDir).isDirectory();
        let modsCount = 0;
        if (hasMods) {
            try {
                const envMap = await getModEnvMap(server.id);
                const modFiles = listModFiles(modsDir);
                modsCount = modFiles.filter(f => {
                    const env = f.isDisabled ? 'client' : (envMap[f.displayName] || 'both');
                    return env !== 'server';
                }).length;
            } catch { /* ignore */ }
        }

        res.render('status/server', {
            title: sanitized.name + ' — Status',
            description: `View live status updates for ${sanitized.name}.`,
            navbar: false,
            user: null,
            server: sanitized,
            events: safeEvents,
            hasMods,
            modsCount
        });
    } catch (err) {
        log('error', `Status page error for ${req.params.id}: ${err.message}`);
        res.status(500).render('errors/500', {
            title: 'Error', navbar: false, user: null, message: null
        });
    }
});

// The mods download is public, and each one stages a zip of the mods on disk
// before sending it. Without a cap, enough parallel requests from anyone with
// a status link could fill the disk the worlds are saved on. A few at a time
// across the panel, and a per-address limit on top.
const MAX_MODS_DOWNLOADS = 2;
let modsDownloads = 0;

function refuseModsDownload(req, res, message, retryAfterSeconds) {
    if (retryAfterSeconds) res.setHeader('Retry-After', String(retryAfterSeconds));
    if (req.accepts(['json', 'html']) === 'html') {
        return res.status(429).render('errors/429', {
            title: 'Too Many Requests', message, navbar: false, user: null
        });
    }
    return res.status(429).json({ error: message });
}

const modsDownloadLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 20,
    standardHeaders: true,
    legacyHeaders: false,
    // forwardedForWarning says this in the panel's own log
    validate: { xForwardedForHeader: false },
    handler: (req, res) => refuseModsDownload(req, res, 'Too many downloads. Try again later.')
});

// GET /status/:id/mods — Download mods folder as ZIP
router.get('/status/:id/mods', modsDownloadLimiter, async (req, res) => {
    if (!UUID_RE.test(req.params.id)) {
        return res.status(404).json({ error: 'Not found.' });
    }

    try {
        const server = await serversDb.get(`server_${req.params.id}`);
        if (!server) return res.status(404).json({ error: 'Server not found.' });

        const serverDir = path.resolve(server.directory);
        const modsDir = path.join(serverDir, 'mods');

        if (!fs.existsSync(modsDir) || !fs.statSync(modsDir).isDirectory()) {
            return res.status(404).json({ error: 'No mods folder found.' });
        }

        const envMap = await getModEnvMap(server.id);
        const modFiles = listModFiles(modsDir);
        const includedFiles = modFiles.filter(f => {
            const env = f.isDisabled ? 'client' : (envMap[f.displayName] || 'both');
            return env !== 'server';
        });

        if (includedFiles.length === 0) {
            return res.status(404).json({ error: 'No client-facing mods to download.' });
        }

        const safeName = server.name.replace(/[^a-zA-Z0-9_-]/g, '_');

        // Sum the mods actually going in rather than the whole folder: this
        // listing already dropped the server-only and client-disabled ones.
        const estimatedBytes = includedFiles.reduce((sum, file) => {
            try { return sum + fs.statSync(path.join(modsDir, file.onDiskName)).size; } catch { return sum; }
        }, 0);

        if (modsDownloads >= MAX_MODS_DOWNLOADS) {
            return refuseModsDownload(req, res, 'Too many downloads in progress. Try again in a minute.', 30);
        }
        modsDownloads++;
        try {
            await sendArchiveDownload(req, res, {
                filename: `${safeName}_mods.zip`,
                estimatedBytes,
                describe: `Mods download of "${server.name}"`,
                build(archive) {
                    for (const file of includedFiles) {
                        // Always write the clean .jar filename so the player's mod loader will pick it up.
                        archive.file(path.join(modsDir, file.onDiskName), { name: 'mods/' + file.displayName });
                    }
                }
            });
        } finally {
            modsDownloads--;
        }
    } catch (err) {
        log('error', `Mods download error: ${err.message}`);
        if (!res.headersSent) {
            res.status(err.status || 500).json({ error: err.status === 507 ? err.message : 'Download failed.' });
        }
    }
});

// GET /status/:id/api — JSON status for external tools/embedding
router.get('/status/:id/api', async (req, res) => {
    if (!UUID_RE.test(req.params.id)) {
        return res.status(404).json({ error: 'Not found.' });
    }

    try {
        const server = await serversDb.get(`server_${req.params.id}`);
        if (!server) return res.status(404).json({ error: 'Server not found.' });

        const serverManager = req.app.get('serverManager');
        const proc = serverManager?.getProcess(server.id);
        const sanitized = sanitizeForPublic(server, proc);

        res.json({ server: sanitized });
    } catch (err) {
        res.status(500).json({ error: 'Failed to fetch status.' });
    }
});

module.exports = router;
