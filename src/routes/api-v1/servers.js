const express = require('express');
const os = require('os');
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const StreamZip = require('node-stream-zip');
const { DownloadReporter, sendFileDownload, sendArchiveDownload } = require('../../utils/download');
const { v4: uuidv4 } = require('uuid');
const router = express.Router();
const { serversDb, backupsDb, eventsDb, SERVERS_DIR } = require('../../db');
const { findServer } = require('../../utils/findServer');
const { isUuid } = require('../../utils/uuid');
const {
    ensureBackupDir,
    resolveBackupPath,
    listBackups,
    tryAcquireBackupLock,
    releaseBackupLock
} = require('../../mc/BackupManager');
const { getProvider, listProviders } = require('../../mc/serverTypes');
const { downloadServerJar } = require('../../mc/downloader');
const { log } = require('../../utils/log');
const { logEvent } = require('../../utils/eventLogger');
const { getEvents } = require('../../utils/eventLogger');
const { getProcessMemory, getProcessCpu, getDirectorySize, getUptime, formatSize, formatUptime } = require('../../utils/resourceStats');
const { clearStatsHistory, getStatsHistory } = require('../../utils/statsHistory');
const { DEFAULT_ICON_PATH, makeIcon, setServerIcon, resetServerIcon, removeServerIcon, getIconPath, copyDefaultIcon } = require('../../utils/serverIcon');
const { writeServerProperties, writeEula, parseServerProperties, readLevelName, updateServerProperties } = require('../../mc/serverProperties');
const { PROPERTY_META } = require('../../mc/propertyMeta');
const { worldTypeFor, worldTypesFor } = require('../../mc/worldTypes');
const { getContentType } = require('../../utils/contentType');
const { copyModEnvMap, setModEnvMap, getModEnvMap } = require('../../utils/modEnvironment');
const { isZipFile, cleanupTempFiles } = require('../../utils/uploadSafety');
const { createDgupRouter, multerShim } = require('../../middleware/dgup');
const { sendTooLarge } = require('../../middleware/fileSaveBody');
const { syncServerConfig } = require('../../mc/syncServerConfig');
const { STATES } = require('../../mc/stateMachine');
const { isPathInside, leadsInside, isEntryInside, isPlainName } = require('../../utils/pathSafety');
const { notifyDashboard, notifyContentChanged, originOf } = require('../../utils/liveUpdates');
const { normalizeGroupName, getGroupColor, getStoredGroupColor, setGroupColor, pruneGroupMetaIfEmpty, GROUP_NAME_ERROR, GROUP_COLOR_REGEX } = require('../../utils/serverGroups');
const { MC_VERSION_RE, isReleaseVersion } = require('../../utils/mcVersion');
const { pickLatestBuild, compareBuilds } = require('../../mc/serverTypes/_channels');
const {
    isEditableFile, survivesEditing, listDirectory, safeEntryName, newNameError,
    readTextWindow, parseReadWindow, MAX_TEXT_BYTES
} = require('../../utils/fileBrowser');
const { readConsoleTail } = require('../../utils/consoleLog');
const { cleanupServerData } = require('../../utils/serverCleanup');
const { planServerArchive, planServerCopy, runServerCopy } = require('../../utils/serverCopy');
const { addServerFiles, assertFits, readServerEntries, extractServerEntries, describeRefused, nameList } = require('../../utils/serverArchive');
const { portClashWarnings, serverIpOf } = require('../../utils/portClash');
const { installModpack, parseMrpack, resolveLoader, pickLoaderFromArray } = require('../../mc/modpackInstaller');
const { assertWhitelistedUrl } = require('../../utils/httpDownload');
const modrinth = require('../../services/modrinth');
const { sendModrinthError } = require('./modrinth');
const { updateContent } = require('../../services/modrinthContent');

// Shared 404 helper — returns the server record or sends 404 JSON and returns null.
// The caller must `return` after a null result.
async function loadServerOr404(req, res) {
    const server = await findServer(req.params.id);
    if (!server) {
        res.status(404).json({ error: 'Server not found.' });
        return null;
    }
    return server;
}

// A server record as the API returns it: the on-disk `directory` is internal.
function publicServer(server) {
    const s = { ...server };
    delete s.directory;
    return s;
}

// `latest` is accepted wherever a version is, and means the type's newest
// stable version: the one GET /versions reports as `latest`. Resolved before
// anything is saved, so a record never stores the word itself. Throws an
// httpError: 400 when the type has no stable version, 502 when upstream fails.
async function resolveVersion(type, version) {
    if (version !== 'latest') return version;
    let result;
    try {
        result = await getProvider(type).listVersions({ channel: 'stable' });
    } catch (err) {
        throw httpError(502, `Could not look up the latest ${type} version: ${err.message}`);
    }
    if (!result?.latest) throw httpError(400, `No stable ${type} version is available.`);
    return result.latest;
}

// Downgrade guard for version changes (edit + upgrade-jar). Release ids compare
// numerically; snapshot/pre/rc ids don't, so fall back to the provider's
// newest-first version list and compare positions. Ids missing from the list
// are allowed through — the guard is a convenience net, and blocking would
// strand servers whose version has left the upstream listing.
async function isVersionDowngrade(type, currentVersion, newVersion, logLabel) {
    if (isReleaseVersion(currentVersion) && isReleaseVersion(newVersion)) {
        const curParts = currentVersion.split('.').map(Number);
        const newParts = newVersion.split('.').map(Number);
        for (let i = 0; i < Math.max(curParts.length, newParts.length); i++) {
            const diff = (newParts[i] || 0) - (curParts[i] || 0);
            if (diff < 0) return true;
            if (diff > 0) return false;
        }
        return false;
    }
    try {
        const provider = getProvider(type);
        const result = await provider.listVersions({ channel: 'all' });
        const ids = (result?.versions || []).map(v => v.id);
        const curIdx = ids.indexOf(currentVersion);
        const newIdx = ids.indexOf(newVersion);
        if (curIdx !== -1 && newIdx !== -1) return newIdx > curIdx;
        log('warn', `Downgrade check skipped for ${logLabel}: "${currentVersion}" or "${newVersion}" not in the ${type} version list.`);
    } catch (err) {
        log('warn', `Downgrade check skipped for ${logLabel}: ${err.message}`);
    }
    return false;
}

// Best-effort delete — used on failure paths, which must never throw over a
// leftover temp file while they are already handling the real error.
function removeQuietly(target) {
    try {
        if (fs.existsSync(target)) fs.rmSync(target, { recursive: true, force: true });
    } catch (err) {
        log('warn', `Failed to remove ${target}: ${err.message}`);
    }
}

// Forge/NeoForge keep versioned launcher libraries on disk; move the old tree
// aside before an upgrade so a failed install can be rolled back. Returns null
// for other types (nothing to stash).
function stashLoaderLibraries(type, id, serverName) {
    if (type !== 'forge' && type !== 'neoforge') return null;
    const libSubdir = type === 'neoforge'
        ? path.join(SERVERS_DIR, id, 'libraries', 'net', 'neoforged', 'neoforge')
        : path.join(SERVERS_DIR, id, 'libraries', 'net', 'minecraftforge', 'forge');
    if (!fs.existsSync(libSubdir)) return null;

    const backupPath = libSubdir + '.tmp';
    fs.renameSync(libSubdir, backupPath);
    log('info', `[${serverName}] Moved old ${type} libraries to .tmp before upgrade.`);
    return {
        commit() {
            removeQuietly(backupPath);
        },
        rollback() {
            if (!fs.existsSync(backupPath)) return;
            try {
                // An installer that failed partway has already written a partial
                // tree back at the original path; clear it, or the rename below
                // fails (EEXIST/ENOTEMPTY) and takes the caller's error handling
                // down with it.
                removeQuietly(libSubdir);
                fs.renameSync(backupPath, libSubdir);
                log('info', `[${serverName}] Restored old ${type} libraries after failed upgrade.`);
            } catch (err) {
                // Never throw from a rollback — the caller is mid-failure and
                // still has to reset the server state and report the error.
                log('error', `[${serverName}] Failed to restore old ${type} libraries: ${err.message}`);
            }
        }
    };
}

// An error carrying the HTTP status it should surface as. Lets the mutation
// logic below be shared between a synchronous route response and a background
// task that reports over the WebSocket instead.
function httpError(status, message) {
    const err = new Error(message);
    err.status = status;
    return err;
}

// Run `apply` behind a restore point: stop the server (a live world can't be
// zipped consistently), back it up, apply the change, then restart if it had
// been running. Because the backup strictly predates every change, restoring it
// undoes the change completely — which a backup taken *after* the save cannot do.
//
// Responds 202 immediately; completion is broadcast as `operation` over the
// WebSocket. If the backup or the change fails, the server is put back the way
// it was found and the failure is broadcast.
async function runWithRestorePoint({ req, res, server, label, operation, apply, warnings = [] }) {
    const id = server.id;
    const serverManager = req.app.get('serverManager');
    const initiatedBy = req.user.username;
    // So the page that asked can tell this save from someone else's
    const origin = originOf(req);
    const from = origin ? { origin } : {};
    const { planBackup, runBackupJob, tryAcquireBackupLock, releaseBackupLock, formatSize } = require('../../mc/BackupManager');

    if (serverManager.getState(server) === STATES.PROVISIONING) {
        return res.status(409).json({ error: 'Wait for the server to finish provisioning.' });
    }

    if (!tryAcquireBackupLock(id)) {
        return res.status(409).json({ error: 'A backup is already in progress for this server.' });
    }

    let lockOwnedByRoute = true;
    try {
        // Before the server is stopped, so a backup that can't be made changes nothing
        await planBackup(id);

        const proc = serverManager?.getProcess(id);
        const wasRunning = !!proc && ['running', 'starting'].includes(proc.state);
        if (wasRunning) {
            await serverManager.stopServer(id, { initiatedBy });
            await proc.waitForState(STATES.STOPPED, 60000);
        }

        await serverManager.setOperationalState(id, STATES.BACKING_UP);
        lockOwnedByRoute = false; // handed off to the task below
        res.status(202).json({ success: true, status: 'started', warnings });

        (async () => {
            let result;
            try {
                const backup = await runBackupJob(id, label, 'manual');
                logEvent(id, 'action', `${label} created`, { initiatedBy, ...from }).catch(() => {});
                serverManager.broadcastOperation(id, 'backup', 'complete', {
                    backup: { ...backup, sizeFormatted: formatSize(backup.size) }
                });
                await serverManager.setOperationalState(id, STATES.STOPPED);

                result = await apply();
            } catch (err) {
                // The backup or the change itself failed (a failed jar download rolls
                // itself back) — put the server back as we found it.
                log('error', `${operation} with restore point failed for ${id}: ${err.message}`);
                logEvent(id, 'action', `Save failed: ${err.message}`, { initiatedBy, ...from }).catch(() => {});
                try {
                    await serverManager.setOperationalState(id, STATES.STOPPED);
                    if (wasRunning) await serverManager.startServer(id, { initiatedBy });
                } catch (restoreErr) {
                    log('error', `Failed to restore run state for ${id}: ${restoreErr.message}`);
                }
                serverManager.broadcastOperation(id, operation, 'failed', err.message, origin ? from : undefined);
                return;
            }

            // The change is saved. Bringing the server back up is best-effort from
            // here — a restart that fails is a warning, never a failed save.
            let warning = null;
            if (wasRunning) {
                try {
                    await clearStatsHistory(id);
                    await serverManager.startServer(id, { initiatedBy });
                } catch (err) {
                    warning = `Saved, but the server failed to start: ${err.message}`;
                    log('error', `Restart after ${operation} failed for ${id}: ${err.message}`);
                }
            }
            notifyDashboard(req);
            serverManager.broadcastOperation(id, operation, 'complete', {
                ...result,
                restarted: wasRunning && !warning,
                warning,
                ...from
            });
        })();
    } catch (err) {
        if (lockOwnedByRoute) releaseBackupLock(id);
        log('error', `Restore-point setup failed for ${id}: ${err.message}`);
        if (!res.headersSent) {
            res.status(err.status || 500).json({ error: err.message });
        }
    }
}

// Replace an existing server's jar without risking the one it can currently
// run: download into a sidecar and swap only once the provider reports success.
// A failed download — including a checksum mismatch, which makes downloadServerJar
// delete the file it wrote — therefore destroys the sidecar, never the live jar.
// Forge/NeoForge run their installer in the server directory and only write a
// marker at this path, so the swap is correct for them too; their libraries are
// handled separately by stashLoaderLibraries().
// `source` is a version id, or the download URL for custom servers.
async function downloadJarSafely(type, source, jarPath) {
    const tmpPath = jarPath + '.tmp';
    removeQuietly(tmpPath); // stale sidecar from an interrupted run
    try {
        const result = await downloadServerJar(type, source, null, tmpPath);
        if (fs.existsSync(jarPath)) fs.unlinkSync(jarPath);
        fs.renameSync(tmpPath, jarPath);
        return result;
    } catch (err) {
        removeQuietly(tmpPath);
        throw err;
    }
}


// Transfer archives are .cbx files (a zip container with a Craftbox manifest).
const IMPORT_EXTENSIONS = ['.cbx'];
const IMPORT_EXT_ERROR = 'Only .cbx transfer archives are allowed.';

// Every multer instance below sets defParamCharset: browsers send the filename
// as raw UTF-8 with no charset parameter, and multer decodes a charset-less
// name as latin1, so a non-ASCII name arrived mangled (ünïcode → Ã¼nÃ¯code)
// and was written to disk that way.

// Multer config for transfer archive import — no size cap (the archive is
// streamed to disk on upload and streamed out of the zip on extraction, so
// size is bounded by disk space, not memory).
const importUpload = multer({
    dest: os.tmpdir(),
    defParamCharset: 'utf8',
    fileFilter: (_req, file, cb) => {
        const name = file.originalname.toLowerCase();
        if (IMPORT_EXTENSIONS.some(ext => name.endsWith(ext))) {
            cb(null, true);
        } else {
            cb(new Error(IMPORT_EXT_ERROR));
        }
    }
});

// Multer config for .mrpack modpack upload — .mrpack only, 2 GiB cap
const mrpackUpload = multer({
    dest: os.tmpdir(),
    defParamCharset: 'utf8',
    limits: { fileSize: 2 * 1024 * 1024 * 1024 },
    fileFilter: (_req, file, cb) => {
        if (file.originalname.toLowerCase().endsWith('.mrpack')) {
            cb(null, true);
        } else {
            cb(new Error('Only .mrpack files are allowed.'));
        }
    }
});

// Multer config for server icon upload — PNG only, 20 MB limit
const iconUpload = multer({
    dest: os.tmpdir(),
    defParamCharset: 'utf8',
    limits: { fileSize: 20 * 1024 * 1024 },
    fileFilter: (_req, file, cb) => {
        if (file.mimetype !== 'image/png') {
            return cb(new Error('Only PNG files are allowed.'));
        }
        cb(null, true);
    }
});

// GET /servers — JSON list of all servers
router.get('/servers', async (req, res) => {
    try {
        const all = await serversDb.all();
        const serverManager = req.app.get('serverManager');

        const servers = all.map(row => {
            const s = publicServer(row.value);
            if (serverManager) {
                const proc = serverManager.getProcess(s.id);
                if (proc) s.state = proc.state;
            }
            return s;
        });

        res.json({ servers });
    } catch (err) {
        res.status(500).json({ error: 'Failed to fetch servers.' });
    }
});

// GET /servers/:id — JSON single server
router.get('/servers/:id', async (req, res) => {
    try {
        const server = await loadServerOr404(req, res);
        if (!server) return;

        const s = publicServer(server);

        const serverManager = req.app.get('serverManager');
        if (serverManager) {
            const proc = serverManager.getProcess(s.id);
            if (proc) s.state = proc.state;
        }

        res.json({ server: s });
    } catch (err) {
        res.status(500).json({ error: 'Failed to fetch server.' });
    }
});

// GET /server-types — List available server types
router.get('/server-types', (req, res) => {
    res.json({ types: listProviders() });
});

// GET /versions — Fetch versions for a server type
// (?type=vanilla|paper|...&channel=stable|all — defaults to stable)
router.get('/versions', async (req, res) => {
    const type = req.query.type || 'vanilla';
    const channel = req.query.channel === 'all' ? 'all' : 'stable';
    const provider = getProvider(type);
    if (!provider) {
        return res.status(400).json({ error: `Unknown server type: ${type}` });
    }

    try {
        const result = await provider.listVersions({ channel });
        if (!result) {
            return res.json({ versions: [], latest: null });
        }

        // Providers return newest-first chronological order; keep it verbatim —
        // snapshot ids ("25w03a") have no numeric ordering to re-sort by.
        res.json({ versions: result.versions, latest: result.latest });
    } catch (err) {
        log('error', `Failed to fetch versions for ${type}: ${err.message}`);
        res.status(500).json({ error: `Failed to fetch versions for ${type}.` });
    }
});

// GET /versions/:type/builds/:version — Get builds for a version
router.get('/versions/:type/builds/:version', async (req, res) => {
    const provider = getProvider(req.params.type);
    if (!provider) {
        return res.status(400).json({ error: 'Unknown server type.' });
    }

    try {
        const builds = await provider.getBuilds(req.params.version);
        res.json({ builds: builds || [] });
    } catch (err) {
        log('error', `Failed to fetch builds for ${req.params.type} ${req.params.version}: ${err.message}`);
        res.status(500).json({ error: 'Failed to fetch builds.' });
    }
});

// POST /servers/:id/autorestart — Toggle auto-restart
router.post('/servers/:id/autorestart', async (req, res) => {
    try {
        const server = await loadServerOr404(req, res);
        if (!server) return;

        server.autoRestart = !!req.body.enabled;
        await serversDb.set(`server_${server.id}`, server);

        const serverManager = req.app.get('serverManager');
        const proc = serverManager?.getProcess(server.id);
        if (proc) proc.config.autoRestart = server.autoRestart;

        res.json({ autoRestart: server.autoRestart });
    } catch (err) {
        res.status(500).json({ error: 'Failed to update setting.' });
    }
});

// POST /servers/:id/autostart — Toggle auto-start
router.post('/servers/:id/autostart', async (req, res) => {
    try {
        const server = await loadServerOr404(req, res);
        if (!server) return;

        server.autoStart = !!req.body.enabled;
        await serversDb.set(`server_${server.id}`, server);

        const serverManager = req.app.get('serverManager');
        const proc = serverManager?.getProcess(server.id);
        if (proc) proc.config.autoStart = server.autoStart;

        res.json({ autoStart: server.autoStart });
    } catch (err) {
        res.status(500).json({ error: 'Failed to update setting.' });
    }
});

// POST /servers/:id/group — Assign the server to a dashboard group (null/empty to ungroup)
router.post('/servers/:id/group', async (req, res) => {
    try {
        const server = await loadServerOr404(req, res);
        if (!server) return;

        const { valid, value } = normalizeGroupName(req.body.group);
        if (!valid) {
            return res.status(400).json({ error: GROUP_NAME_ERROR });
        }

        const previousGroup = server.group || null;
        server.group = value;
        await serversDb.set(`server_${server.id}`, server);

        const serverManager = req.app.get('serverManager');
        const proc = serverManager?.getProcess(server.id);
        if (proc) proc.config.group = server.group;

        // Groups are implicit — drop the old group's stored color if it emptied.
        // Best-effort: the move already persisted, so a prune failure must not
        // fail the request.
        if (previousGroup && previousGroup !== server.group) {
            try {
                await pruneGroupMetaIfEmpty(previousGroup);
            } catch (err) {
                log('error', `Group cleanup failed for "${previousGroup}": ${err.message}`);
            }
        }

        const color = server.group ? await getGroupColor(server.group) : null;
        if (previousGroup !== server.group) {
            log('info', server.group
                ? `Server "${server.name}" (${server.id}) moved to group "${server.group}"${previousGroup ? ` (was "${previousGroup}")` : ''}`
                : `Server "${server.name}" (${server.id}) removed from group "${previousGroup}"`);
        }
        notifyDashboard(req);
        res.json({ group: server.group, color });
    } catch (err) {
        log('error', `Failed to update group for ${req.params.id}: ${err.message}`);
        res.status(500).json({ error: 'Failed to update setting.' });
    }
});

// GET /servers/:id/check-upgrade — Check if a newer build is available
router.get('/servers/:id/check-upgrade', async (req, res) => {
    try {
        const server = await loadServerOr404(req, res);
        if (!server) return;

        const type = server.serverType || 'vanilla';
        const provider = getProvider(type);
        if (!provider) return res.json({ upgradeAvailable: false });

        // Vanilla has a getBuilds() for the provider interface, but a Mojang
        // release is one jar with no builds, so it always returns null.
        if (type === 'custom' || type === 'vanilla' || (!provider.getBuilds && !provider.getLatestBuild)) {
            return res.json({ upgradeAvailable: false, reason: 'No build tracking for this server type.' });
        }

        // Providers with no user-facing build picker (Fabric) expose the newest
        // build directly instead of a list.
        let preferred = null;
        if (provider.getLatestBuild) {
            preferred = await provider.getLatestBuild(server.version);
        } else {
            const builds = await provider.getBuilds(server.version);
            // The newest build for the version, matching what a fresh install
            // or an upgrade actually downloads.
            if (builds && builds.length > 0) preferred = pickLatestBuild(builds);
        }
        if (!preferred) {
            return res.json({ upgradeAvailable: false, reason: 'No builds published for this version.' });
        }

        const latestBuild = preferred.build;
        const currentBuild = server.build;

        // A server imported from a .cbx, duplicated, or provisioned before build
        // tracking existed can have no recorded build. Reporting "no upgrade
        // available" left it permanently stuck, because upgrading is the only
        // thing that records a build: upgrade-jar passes a null build to the
        // provider, which installs the newest and writes it back. So offer the
        // upgrade rather than refusing it.
        if (currentBuild == null) {
            return res.json({
                upgradeAvailable: true,
                currentBuild: null,
                latestBuild,
                channel: preferred.channel || null,
                reason: `No build recorded for this server. Upgrading installs build ${latestBuild} and records it.`
            });
        }

        const upgradeAvailable = compareBuilds(latestBuild, currentBuild) > 0;
        res.json({
            upgradeAvailable,
            currentBuild,
            latestBuild,
            channel: preferred.channel || null
        });
    } catch (err) {
        log('error', `Check-upgrade failed for ${req.params.id}: ${err.message}`);
        res.status(500).json({ error: 'Failed to check for updates.' });
    }
});

// POST /servers/:id/upgrade-jar — Kick off a jar download. Returns 202 immediately;
// completion is reported via the per-server WebSocket as
// { type: 'operation', operation: 'jar-upgrade', status: 'complete'|'failed', ... }.
router.post('/servers/:id/upgrade-jar', async (req, res) => {
    const server = await loadServerOr404(req, res);
    if (!server) return;

    const serverManager = req.app.get('serverManager');
    const liveState = serverManager.getState(server);
    if (liveState === STATES.PROVISIONING) {
        return res.status(409).json({ error: 'Wait for the server to finish provisioning.' });
    }
    if (!['stopped', 'crashed'].includes(liveState)) {
        return res.status(409).json({ error: 'Stop the server before upgrading the jar.' });
    }

    const type = server.serverType || 'vanilla';
    const provider = getProvider(type);
    if (!provider) return res.status(400).json({ error: 'Unknown server type.' });

    // Optional version upgrade in the same operation (edit page "Accept Risk"
    // flow) — same rules as the edit endpoint: format check, upgrades only.
    // Custom servers have no tracked version; they upgrade by jar URL instead.
    let targetVersion = String(req.body?.version || '').trim();
    const targetUrl = String(req.body?.jarUrl || '').trim();
    let isVersionChange = false;

    if (type === 'custom') {
        if (!targetUrl) {
            return res.status(400).json({ error: 'Custom servers upgrade by URL. Provide jarUrl.' });
        }
        try {
            const parsed = new URL(targetUrl);
            if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error();
        } catch {
            return res.status(400).json({ error: 'Invalid jar download URL.' });
        }
    } else {
        if (targetVersion === 'latest') {
            try {
                targetVersion = await resolveVersion(type, targetVersion);
            } catch (err) {
                return res.status(err.status || 500).json({ error: err.message });
            }
        }
        isVersionChange = !!targetVersion && targetVersion !== server.version;
        if (isVersionChange) {
            if (!MC_VERSION_RE.test(targetVersion)) {
                return res.status(400).json({ error: 'Invalid version format.' });
            }
            if (await isVersionDowngrade(type, server.version, targetVersion, server.id)) {
                return res.status(400).json({ error: 'Version downgrades aren\'t permitted.' });
            }
        }
    }

    const initiatedBy = req.user.username;

    // Optional Modrinth update of the server's mods/plugins once the new jar
    // is in, so they move to the versions built for it. Only a version change
    // asks for it in the panel, but a build upgrade may too.
    const updateMods = (req.body?.updateContent === true || req.body?.updateContent === 'true')
        && !!getContentType(type);

    // Optional pre-upgrade backup — mirrors the restart-with-backup flow:
    // claim the backup lock synchronously so the 409 happens before the 202.
    const backupFirst = req.body?.backup === true || req.body?.backup === 'true';
    const { planBackup, runBackupJob, tryAcquireBackupLock, releaseBackupLock, formatSize } = require('../../mc/BackupManager');
    if (backupFirst && !tryAcquireBackupLock(server.id)) {
        return res.status(409).json({ error: 'A backup is already in progress for this server.' });
    }

    let lockOwnedByRoute = backupFirst;
    try {
        if (backupFirst) await planBackup(server.id);
        await serverManager.setOperationalState(server.id, backupFirst ? STATES.BACKING_UP : STATES.UPGRADING_JAR);
        lockOwnedByRoute = false;
        res.status(202).json({ success: true, status: 'started' });

        (async () => {
            let libStash = null;
            try {
                if (backupFirst) {
                    const backup = await runBackupJob(server.id, 'Pre-upgrade backup', 'manual');
                    logEvent(server.id, 'action', 'Pre-upgrade backup created', { initiatedBy }).catch(() => {});
                    serverManager.broadcastOperation(server.id, 'backup', 'complete', {
                        backup: { ...backup, sizeFormatted: formatSize(backup.size) }
                    });
                    await serverManager.setOperationalState(server.id, STATES.STOPPED);
                    await serverManager.setOperationalState(server.id, STATES.UPGRADING_JAR);
                }

                libStash = isVersionChange ? stashLoaderLibraries(type, server.id, server.name) : null;
                const jarPath = path.join(SERVERS_DIR, server.id, server.jarFile || 'server.jar');
                const source = type === 'custom'
                    ? targetUrl
                    : (isVersionChange ? targetVersion : server.version);
                const result = await downloadJarSafely(type, source, jarPath);
                libStash?.commit();

                const fresh = await findServer(server.id);
                if (fresh) {
                    if (type === 'custom') fresh.customJarUrl = targetUrl;
                    if (isVersionChange) fresh.version = targetVersion;
                    if (result?.build) fresh.build = result.build;
                    fresh.javaMajor = result?.javaMajor || null;
                    await serversDb.set(`server_${server.id}`, fresh);
                    const freshProc = serverManager?.getProcess(server.id);
                    if (freshProc) Object.assign(freshProc.config, fresh);
                }

                // The jar upgrade has landed whatever happens here: a failed
                // mod update is reported beside it, not as an upgrade failure.
                let contentUpdate = null;
                if (updateMods && fresh) {
                    try {
                        contentUpdate = await updateContent(fresh);
                    } catch (err) {
                        log('warn', `Mod update after the jar upgrade of ${server.id} failed: ${err.message}`);
                        contentUpdate = { updated: [], installed: [], skipped: [], error: err.message };
                    }
                    if (contentUpdate.updated.length > 0 || contentUpdate.installed.length > 0) {
                        const names = contentUpdate.updated.map(u => `"${u.newFilename}"`)
                            .concat(contentUpdate.installed.map(i => `"${i.filename}"`)).join(', ');
                        logEvent(server.id, 'action', `Updated ${names} from Modrinth`, { initiatedBy }).catch(() => {});
                        log('info', `Updated ${names} from Modrinth on server ${server.id}.`);
                        notifyContentChanged(req, server.id, 'plugins');
                    }
                }

                await serverManager.setOperationalState(server.id, STATES.STOPPED);
                const doneMsg = type === 'custom'
                    ? 'Jar replaced from new URL'
                    : isVersionChange
                        ? `Upgraded from ${server.version} to ${targetVersion}${result?.build ? ` (build ${result.build})` : ''}`
                        : `Jar upgraded to build ${result?.build || 'latest'}`;
                logEvent(server.id, 'jar_upgrade', doneMsg, { initiatedBy }).catch(() => {});
                log('info', `Server "${server.name}": ${doneMsg}.`);
                if (isVersionChange) notifyDashboard(req);
                serverManager.broadcastOperation(server.id, 'jar-upgrade', 'complete', {
                    build: result?.build || null,
                    version: isVersionChange ? targetVersion : server.version,
                    ...(contentUpdate ? { contentUpdate } : {})
                });
            } catch (err) {
                libStash?.rollback();
                log('error', `Jar upgrade failed for ${server.id}: ${err.message}`);
                logEvent(server.id, 'jar_upgrade_fail', `Jar upgrade failed: ${err.message}`, { initiatedBy }).catch(() => {});
                try {
                    await serverManager.setOperationalState(server.id, STATES.STOPPED);
                } catch (_) {}
                serverManager.broadcastOperation(server.id, 'jar-upgrade', 'failed', err.message);
            }
        })();
    } catch (err) {
        if (lockOwnedByRoute) releaseBackupLock(server.id);
        log('error', `Jar upgrade setup failed for ${req.params.id}: ${err.message}`);
        if (!res.headersSent) {
            if (err.status) return res.status(err.status).json({ error: err.message });
            res.status(500).json({ error: `Failed to upgrade jar: ${err.message}` });
        }
    }
});

// The backup schedule's numeric settings, with the range each accepts and how
// a refusal reads (the Backups page shows it as is).
const BACKUP_SETTINGS = {
    intervalHours: { min: 1, max: 168, error: 'The backup interval must be a whole number of hours between 1 and 168.' },
    countdownMinutes: { min: 1, max: 30, error: 'The warning countdown must be a whole number of minutes between 1 and 30.' },
    retentionCount: { min: 0, max: 100, error: 'The number of backups to keep must be a whole number between 0 and 100.' },
    retentionDays: { min: 0, max: 365, error: 'The number of days to keep backups for must be a whole number between 0 and 365.' }
};

// Read the named backup settings from a request body, all or nothing: a
// setting left out (or null, which is what the page sends for an empty box)
// keeps its value, and anything else must be a whole number in range, as a
// number or a string of digits. parseInt used to take '12abc' as 12 and 1.5
// as 1, and an out-of-range value was dropped while the request still
// answered 200.
function readBackupSettings(body, keys) {
    const values = {};
    for (const key of keys) {
        const raw = body[key];
        if (raw == null) continue;
        const n = typeof raw === 'number' ? raw
            : typeof raw === 'string' && /^\d+$/.test(raw.trim()) ? Number(raw) : NaN;
        const { min, max, error } = BACKUP_SETTINGS[key];
        if (!Number.isInteger(n) || n < min || n > max) return { error };
        values[key] = n;
    }
    return { values };
}

// POST /servers/:id/backup-schedule — Update backup schedule settings
router.post('/servers/:id/backup-schedule', async (req, res) => {
    try {
        const server = await loadServerOr404(req, res);
        if (!server) return;

        const body = req.body || {};
        if (body.enabled != null && ![true, false, 'true', 'false'].includes(body.enabled)) {
            return res.status(400).json({ error: 'enabled must be true or false.' });
        }
        const { values, error } = readBackupSettings(body, ['intervalHours', 'countdownMinutes']);
        if (error) return res.status(400).json({ error });

        if (!server.backupSchedule) {
            server.backupSchedule = {
                enabled: false,
                intervalHours: 24,
                countdownMinutes: 5,
                retentionCount: 5,
                retentionDays: 0
            };
        }

        if (body.enabled != null) server.backupSchedule.enabled = body.enabled === true || body.enabled === 'true';
        Object.assign(server.backupSchedule, values);

        delete server.backupSchedule.nextBackupAt;

        await serversDb.set(`server_${server.id}`, server);

        const backupScheduler = req.app.get('backupScheduler');
        if (backupScheduler) {
            if (server.backupSchedule.enabled) {
                await backupScheduler.restartSchedule(server.id);
            } else {
                backupScheduler.stopSchedule(server.id);
            }
        }

        const nextBackupAt = backupScheduler?.getNextBackupTime(server.id);
        res.json({
            backupSchedule: server.backupSchedule,
            nextBackupAt: nextBackupAt ? nextBackupAt.toISOString() : null
        });
    } catch (err) {
        log('error', `Failed to update backup schedule: ${err.message}`);
        res.status(500).json({ error: 'Failed to update backup schedule.' });
    }
});

// POST /servers/:id/backup-retention — Update retention policy
router.post('/servers/:id/backup-retention', async (req, res) => {
    try {
        const server = await loadServerOr404(req, res);
        if (!server) return;

        const { values, error } = readBackupSettings(req.body || {}, ['retentionCount', 'retentionDays']);
        if (error) return res.status(400).json({ error });

        if (!server.backupSchedule) {
            server.backupSchedule = {
                enabled: false,
                intervalHours: 24,
                countdownMinutes: 5,
                retentionCount: 5,
                retentionDays: 0
            };
        }

        Object.assign(server.backupSchedule, values);

        await serversDb.set(`server_${server.id}`, server);
        res.json({ backupSchedule: server.backupSchedule });
    } catch (err) {
        log('error', `Failed to update backup retention: ${err.message}`);
        res.status(500).json({ error: 'Failed to update retention policy.' });
    }
});

// GET /servers/:id/events — Event history for a server
router.get('/servers/:id/events', async (req, res) => {
    try {
        const server = await loadServerOr404(req, res);
        if (!server) return;

        // Same clamp shape as /console: only a missing/unparseable value takes
        // the default. There was no lower bound here at all, so limit=-5 reached
        // getEvents and slice(0, -5) quietly dropped the five newest events.
        const rawLimit = parseInt(req.query.limit, 10);
        const limit = Math.min(Math.max(Number.isNaN(rawLimit) ? 50 : rawLimit, 1), 200);
        const types = req.query.types ? req.query.types.split(',') : null;
        const events = await getEvents(server.id, { limit, types });

        res.json({ events });
    } catch (err) {
        res.status(500).json({ error: 'Failed to fetch events.' });
    }
});

// GET /servers/:id/stats — Resource stats for a server
router.get('/servers/:id/stats', async (req, res) => {
    try {
        const server = await loadServerOr404(req, res);
        if (!server) return;

        const serverManager = req.app.get('serverManager');
        const statsCollector = req.app.get('statsCollector');
        const proc = serverManager?.getProcess(server.id);

        const cached = statsCollector?.getLatestStats(server.id);

        let stats;
        if (cached && proc && proc.state === 'running') {
            stats = { ...cached };
            stats.uptime = getUptime(server.lastStarted);
            stats.uptimeFormatted = formatUptime(stats.uptime);
            stats.playerCount = proc.players.size;
            stats.players = Array.from(proc.players);
        } else {
            stats = {
                state: proc?.state || server.state,
                uptime: 0,
                uptimeFormatted: 'Offline',
                cpuPercent: null,
                memoryBytes: null,
                memoryFormatted: null,
                memoryAllocatedMb: server.memory || 2048,
                diskBytes: null,
                diskFormatted: null,
                playerCount: 0,
                players: []
            };

            if (proc && proc.state === 'running') {
                stats.uptime = getUptime(server.lastStarted);
                stats.uptimeFormatted = formatUptime(stats.uptime);
                stats.playerCount = proc.players.size;
                stats.players = Array.from(proc.players);

                if (proc.child?.pid) {
                    stats.memoryBytes = getProcessMemory(proc.child.pid);
                    if (stats.memoryBytes) {
                        stats.memoryFormatted = formatSize(stats.memoryBytes);
                    }
                    stats.cpuPercent = getProcessCpu(proc.child.pid);
                    if (stats.cpuPercent !== null) {
                        stats.cpuPercent = Math.round(stats.cpuPercent * 10) / 10;
                    }
                }
            }
        }

        const serverDir = path.resolve(server.directory);
        stats.diskBytes = getDirectorySize(serverDir);
        stats.diskFormatted = formatSize(stats.diskBytes);

        const history = await getStatsHistory(server.id);
        res.json({ stats, history });
    } catch (err) {
        res.status(500).json({ error: 'Failed to fetch stats.' });
    }
});

// POST /servers/:id/statuspublic — Toggle status page visibility
router.post('/servers/:id/statuspublic', async (req, res) => {
    try {
        const server = await loadServerOr404(req, res);
        if (!server) return;

        server.statusPagePublic = !!req.body.enabled;
        await serversDb.set(`server_${server.id}`, server);

        res.json({ statusPagePublic: server.statusPagePublic });
    } catch (err) {
        res.status(500).json({ error: 'Failed to update setting.' });
    }
});

// POST /servers/:id/advertisedip — Update advertised IP
router.post('/servers/:id/advertisedip', async (req, res) => {
    try {
        const server = await loadServerOr404(req, res);
        if (!server) return;

        server.advertisedIp = String(req.body.value || '').trim() || null;
        await serversDb.set(`server_${server.id}`, server);

        res.json({ advertisedIp: server.advertisedIp });
    } catch (err) {
        res.status(500).json({ error: 'Failed to update setting.' });
    }
});

// sharp throws on bytes it cannot decode — that's a client problem, not a
// server fault.
const isNotAnImage = (err) => /unsupported image|input buffer|input file/i.test(err.message || '');

// Shared by the multipart route and the DGUP complete step, which synthesizes
// an identical req.file — the response body is the same either way.
const uploadIconHandler = async (req, res) => {
    try {
        const server = await loadServerOr404(req, res);
        if (!server) return;

        if (!req.file) {
            return res.status(400).json({ error: 'No file uploaded.' });
        }

        await setServerIcon(req.params.id, req.file.path);
        fs.unlink(req.file.path, () => {});

        log('info', `Server "${server.name}" icon updated.`);
        res.json({ success: true });
    } catch (err) {
        if (req.file) fs.unlink(req.file.path, () => {});
        if (isNotAnImage(err)) {
            log('warn', `Icon upload rejected ("${req.file?.originalname || 'unknown'}"): not a decodable image`);
            return res.status(400).json({ error: 'Not a valid image.' });
        }
        log('error', `Failed to update server icon: ${err.message}`);
        res.status(500).json({ error: 'Failed to update server icon.' });
    }
};

// POST /servers/:id/icon — Upload server icon (single multipart request)
router.post('/servers/:id/icon', multerShim(iconUpload.single('icon')), uploadIconHandler);

// POST /servers/:id/icon/upload/{init,chunk,complete,cancel} — DGUP chunked icon upload
const ICON_UPLOAD = {
    field: 'icon',
    fileMode: 'single',
    maxBytes: 20 * 1024 * 1024,
    ext: ['.png'],
    extError: 'Only PNG files are allowed.',
    mimetype: 'image/png',
    validate: async (req) => {
        const server = await findServer(req.params.id);
        return server ? null : { status: 404, error: 'Server not found.' };
    }
};
router.use('/servers/:id/icon/upload', createDgupRouter({ ...ICON_UPLOAD, routeKey: 'icon' }, uploadIconHandler));

// POST /servers/:id/icon/reset — Reset server icon to Craftbox default
router.post('/servers/:id/icon/reset', async (req, res) => {
    try {
        const server = await loadServerOr404(req, res);
        if (!server) return;

        const success = resetServerIcon(req.params.id);
        if (!success) {
            return res.status(500).json({ error: 'Default icon not found.' });
        }

        log('info', `Server "${server.name}" icon reset to default.`);
        res.json({ success: true });
    } catch (err) {
        log('error', `Failed to reset server icon: ${err.message}`);
        res.status(500).json({ error: 'Failed to reset server icon.' });
    }
});

// GET /servers/:id/icon — Get current server icon (binary PNG)
router.get('/servers/:id/icon', async (req, res) => {
    try {
        const server = await loadServerOr404(req, res);
        if (!server) return;

        const iconPath = getIconPath(req.params.id);
        if (!fs.existsSync(iconPath)) {
            return res.status(404).json({ error: 'No icon set.' });
        }

        const serverDir = path.resolve(SERVERS_DIR, req.params.id);
        if (!isPathInside(serverDir, iconPath)) {
            return res.status(403).json({ error: 'Access denied.' });
        }

        res.type('image/png').sendFile(path.resolve(iconPath));
    } catch (err) {
        res.status(500).json({ error: 'Failed to fetch icon.' });
    }
});

// DELETE /servers/:id/icon — Remove server icon entirely
router.delete('/servers/:id/icon', async (req, res) => {
    try {
        const server = await loadServerOr404(req, res);
        if (!server) return;

        removeServerIcon(req.params.id);

        log('info', `Server "${server.name}" icon removed.`);
        res.json({ success: true });
    } catch (err) {
        log('error', `Failed to remove server icon: ${err.message}`);
        res.status(500).json({ error: 'Failed to remove server icon.' });
    }
});

const DEFAULT_MOTD = 'A Minecraft Server';

// An MOTD as server.properties holds it, which older versions don't read as UTF-8
function escapeMotd(motd) {
    return String(motd).replace(/[^\x00-\x7F]/g, ch => {
        const hex = ch.charCodeAt(0).toString(16).padStart(4, '0');
        return '\\u' + hex;
    });
}

// POST /servers/:id/motd — Update server MOTD
router.post('/servers/:id/motd', async (req, res) => {
    try {
        const server = await loadServerOr404(req, res);
        if (!server) return;

        const motd = escapeMotd(req.body.motd ?? DEFAULT_MOTD);
        const serverDir = path.join(SERVERS_DIR, server.id);
        updateServerProperties(serverDir, { motd });

        log('info', `Server "${server.name}" MOTD updated.`);
        res.json({ success: true });
    } catch (err) {
        log('error', `Failed to update MOTD: ${err.message}`);
        res.status(500).json({ error: 'Failed to update MOTD.' });
    }
});

// ═══════════════════════════════════════════
// Lifecycle mutations
// ═══════════════════════════════════════════

// Shared field validation for every server-creation route (create,
// from-modpack, from-mrpack) so the rules cannot drift apart.
// Returns { error } on failure, otherwise the normalized values.
function validateBaseServerFields(body) {
    const { name, port, memory, javaArgs, eula, gamemode, difficulty, levelType, seed, group } = body || {};

    if (!name || !port || !memory) {
        return { error: 'All required fields must be filled.' };
    }

    const trimmedName = String(name).trim();
    if (trimmedName.length < 1 || trimmedName.length > 50) {
        return { error: 'Server name must be 1-50 characters.' };
    }
    if (!/^[a-zA-Z0-9 _\-]+$/.test(trimmedName)) {
        return { error: 'Server name can only contain letters, numbers, spaces, hyphens, and underscores.' };
    }

    const portNum = parseInt(port, 10);
    if (isNaN(portNum) || portNum < 1024 || portNum > 65535) {
        return { error: 'Port must be between 1024 and 65535.' };
    }

    const memoryNum = parseInt(memory, 10);
    if (isNaN(memoryNum) || memoryNum < 512 || memoryNum > 65536) {
        return { error: 'Memory must be between 512 and 65536 MB.' };
    }

    // Multipart/DGUP requests carry eula as the string 'true'/'false'
    if (!eula || eula === 'false') {
        return { error: 'You must accept the Minecraft EULA.' };
    }

    const validGamemodes = ['survival', 'creative', 'adventure', 'spectator'];
    const validDifficulties = ['peaceful', 'easy', 'normal', 'hard'];

    const groupResult = normalizeGroupName(group);
    if (!groupResult.valid) {
        return { error: GROUP_NAME_ERROR };
    }

    // Blank means the default (or, for a modpack, the pack's own). Which
    // spelling a version reads is settled once the version is known.
    const levelTypeStr = String(levelType || '').trim();
    if (levelTypeStr && !worldTypeFor(levelTypeStr, '')) {
        return { error: `Unknown world type: ${levelTypeStr}.` };
    }

    return {
        trimmedName,
        portNum,
        memoryNum,
        safeJavaArgs: String(javaArgs || '').trim(),
        gamemodeStr: validGamemodes.includes(gamemode) ? gamemode : 'survival',
        difficultyStr: validDifficulties.includes(difficulty) ? difficulty : 'normal',
        levelTypeStr,
        seedStr: String(seed || '').trim(),
        group: groupResult.value
    };
}

// POST /servers — Create a new server
router.post('/servers', async (req, res) => {
    const { version, serverType, customJarUrl } = req.body;

    const base = validateBaseServerFields(req.body);
    if (base.error) {
        return res.status(400).json({ error: base.error });
    }
    const { trimmedName, portNum, memoryNum, safeJavaArgs, gamemodeStr, difficultyStr, seedStr } = base;

    const type = serverType || 'vanilla';
    const provider = getProvider(type);
    if (!provider) {
        return res.status(400).json({ error: 'Invalid server type.' });
    }

    if (type === 'custom') {
        if (!customJarUrl || typeof customJarUrl !== 'string' || customJarUrl.trim().length === 0) {
            return res.status(400).json({ error: 'A download URL is required for custom server jars.' });
        }
        try {
            const parsed = new URL(customJarUrl.trim());
            if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error();
        } catch {
            return res.status(400).json({ error: 'Invalid jar download URL.' });
        }
    }

    let versionStr = String(version || '').trim();
    if (type !== 'custom') {
        if (!versionStr || (!MC_VERSION_RE.test(versionStr) && versionStr !== 'latest')) {
            return res.status(400).json({ error: 'Invalid Minecraft version format.' });
        }
        try {
            versionStr = await resolveVersion(type, versionStr);
        } catch (err) {
            return res.status(err.status || 500).json({ error: err.message });
        }
    }

    // In the spelling this version reads; the default when none was asked for
    const levelTypeStr = base.levelTypeStr
        ? worldTypeFor(base.levelTypeStr, versionStr)
        : worldTypesFor(versionStr)[0].value;
    if (!levelTypeStr) {
        return res.status(400).json({ error: `World type ${base.levelTypeStr} isn't available for Minecraft ${versionStr}.` });
    }

    const id = uuidv4();
    const serverDir = path.join(SERVERS_DIR, id);
    const initiatedBy = req.user.username;

    try {
        const logsDir = path.join(serverDir, 'logs');
        fs.mkdirSync(logsDir, { recursive: true });

        const contentType = getContentType(type);
        if (contentType) {
            fs.mkdirSync(path.join(serverDir, contentType.folder), { recursive: true });
        }

        copyDefaultIcon(id);
        log('info', `Creating server "${trimmedName}" (${id}), ${type} ${type === 'custom' ? '' : versionStr}`);

        // Record the server in DB up front in PROVISIONING state. The user will be
        // redirected to /servers/:id and can subscribe via WebSocket while the jar
        // downloads in the background.
        const server = {
            id,
            name: trimmedName,
            serverType: type,
            build: null,
            state: STATES.PROVISIONING,
            port: portNum,
            memory: memoryNum,
            javaArgs: safeJavaArgs,
            version: versionStr,
            gamemode: gamemodeStr,
            difficulty: difficultyStr,
            levelType: levelTypeStr,
            seed: seedStr,
            customJarUrl: type === 'custom' ? customJarUrl.trim() : null,
            jarFile: 'server.jar',
            eula: true,
            autoRestart: false,
            autoStart: false,
            statusPagePublic: false,
            group: base.group,
            createdAt: new Date().toISOString(),
            lastStarted: null,
            lastStopped: null,
            exitCode: null,
            crashReason: null,
            directory: path.join('data', 'servers', id)
        };

        await serversDb.set(`server_${id}`, server);

        notifyDashboard(req);
        res.status(201).json({
            success: true,
            server: publicServer(server),
            warnings: await portClashWarnings(server.port, { excludeId: server.id })
        });

        const serverManager = req.app.get('serverManager');
        (async () => {
            try {
                const jarVersion = type === 'custom' ? customJarUrl.trim() : versionStr;
                const downloadResult = await downloadServerJar(type, jarVersion, null, path.join(serverDir, 'server.jar'));

                writeServerProperties(serverDir, {
                    serverPort: portNum,
                    gamemode: gamemodeStr,
                    difficulty: difficultyStr,
                    levelType: levelTypeStr,
                    levelSeed: seedStr
                }, { version: versionStr });
                writeEula(serverDir);

                const fresh = await findServer(id);
                if (fresh) {
                    fresh.build = downloadResult?.build || null;
                    fresh.javaMajor = downloadResult?.javaMajor || null;
                    fresh.state = STATES.STOPPED;
                    await serversDb.set(`server_${id}`, fresh);
                }

                if (serverManager) {
                    await serverManager.setOperationalState(id, STATES.STOPPED);
                    serverManager.broadcastOperation(id, 'create', 'complete', {
                        build: downloadResult?.build || null
                    });
                }
                logEvent(id, 'action', 'Server created', { initiatedBy }).catch(() => {});
                log('info', `Server "${trimmedName}" (${id}) provisioned successfully.`);
            } catch (err) {
                log('error', `Failed to provision server "${trimmedName}" (${id}): ${err.message}`);
                await markProvisionFailed(req, id, 'create', err.message, 'Provisioning failed');
            }
        })();
    } catch (err) {
        log('error', `Failed to create server: ${err.message}`);
        if (!res.headersSent) {
            res.status(500).json({ error: `Failed to create server: ${err.message}` });
        }
    }
});

// A server that failed provisioning is useless half-built state. Rather than
// leave it parked in CRASHED for the user to puzzle over, flag it as a failed
// provision: the console page shows a blocking "Server Setup Failed" modal —
// rendered from this persisted state on page load AND pushed live over the
// WebSocket — and the modal deletes the server on the user's behalf.
//
// The record is deliberately KEPT here rather than deleted. Deleting now would
// race the client's page load / WebSocket subscribe: a fast failure (e.g. a
// Folia version with no stable build) throws before any subscriber exists, so
// the live broadcast reaches nobody and an immediate delete leaves the
// freshly-loaded page with a 404 and no way to explain what happened.
//
// Import/duplicate failures keep the ordinary crash banner instead — their
// on-disk state comes from user archives and may be worth inspecting.
// Grace period before a failed-provision server is auto-removed. Long enough
// not to race a normal console-page load (whose modal deletes it immediately),
// short enough to feel like automatic cleanup for a user who never opens it.
const PROVISION_FAIL_PURGE_MS = 10000;

async function markProvisionFailed(req, id, operation, errMessage, crashPrefix) {
    const serverManager = req.app.get('serverManager');
    const crashReason = `${crashPrefix}: ${errMessage}`;

    if (serverManager) {
        try {
            await serverManager.setOperationalState(id, STATES.CRASHED, { crashReason });
        } catch (_) { /* ignore */ }
    }
    // Flag it so the console page shows the failure MODAL (auto-delete flow)
    // rather than the ordinary crash banner. Written after setOperationalState
    // so it survives that call's own state write.
    const fresh = await findServer(id);
    if (fresh) {
        fresh.provisionFailed = true;
        await serversDb.set(`server_${id}`, fresh);
    }
    logEvent(id, 'action', crashReason, { initiatedBy: req.user.username }).catch(() => {});
    if (serverManager) serverManager.broadcastOperation(id, operation, 'failed', errMessage);
    notifyDashboard(req);
    log('info', `Server ${id} flagged as failed provisioning: ${errMessage}`);

    // Safety net: if nobody opens the console page (its modal deletes the
    // server on the user's behalf), auto-purge after the grace period. A
    // present user's delete usually wins, making this a no-op.
    const timer = setTimeout(async () => {
        try {
            const current = await findServer(id);
            if (!current || !current.provisionFailed) return; // already removed
            serverManager?.removeProcess(id);
            req.app.get('backupScheduler')?.stopSchedule(id);
            await serversDb.delete(`server_${id}`);
            notifyDashboard(req);
            await cleanupServerData(id, current.group);
            log('info', `Auto-removed failed-provision server ${id} after grace period.`);
        } catch (err) {
            log('error', `Auto-removal of failed server ${id} failed: ${err.message}`);
        }
    }, PROVISION_FAIL_PURGE_MS);
    timer.unref?.(); // don't keep the process alive for this
}

// ── Modpack server creation (Modrinth) ──

// Builds the DB record both modpack creation routes share. Same shape as the
// plain create route plus the modpack metadata block (kept for a future
// "update modpack" feature).
function buildModpackServerRecord({ id, base, serverType, version, modpackMeta }) {
    return {
        id,
        name: base.trimmedName,
        serverType,
        build: null,
        state: STATES.PROVISIONING,
        port: base.portNum,
        memory: base.memoryNum,
        javaArgs: base.safeJavaArgs,
        version,
        gamemode: base.gamemodeStr,
        difficulty: base.difficultyStr,
        // Provisional: the install settles it against the pack, then the
        // record is synced from server.properties
        levelType: base.levelTypeStr || null,
        seed: base.seedStr,
        customJarUrl: null,
        jarFile: 'server.jar',
        eula: true,
        autoRestart: false,
        autoStart: false,
        statusPagePublic: false,
        group: base.group,
        createdAt: new Date().toISOString(),
        lastStarted: null,
        lastStopped: null,
        exitCode: null,
        crashReason: null,
        directory: path.join('data', 'servers', id),
        modpack: modpackMeta
    };
}

// Background provisioning shared by both modpack creation routes. Runs after
// the 201 response; streams per-phase progress over the 'modpack-install'
// operation and finishes with STOPPED + complete or CRASHED + failed, exactly
// like the plain create flow.
async function provisionModpackServer({ req, id, serverDir, name, base, mrpack, iconUrl, cleanup }) {
    const serverManager = req.app.get('serverManager');
    const initiatedBy = req.user.username;
    try {
        const result = await installModpack({
            serverId: id,
            serverDir,
            mrpack,
            baseConfig: {
                port: base.portNum,
                gamemode: base.gamemodeStr,
                difficulty: base.difficultyStr,
                levelType: base.levelTypeStr,
                seed: base.seedStr
            },
            iconUrl,
            onProgress: (phase, done, total) => {
                serverManager?.broadcastOperation(id, 'modpack-install', 'progress', { phase, done, total });
            }
        });

        // Client-only mods were installed pre-disabled — tag them so the
        // /plugins page shows them as Client Only and the status page offers
        // them in its mods download. The server dir is new, so no merge needed.
        if (result.clientOnlyMods.length > 0) {
            await setModEnvMap(id, Object.fromEntries(
                result.clientOnlyMods.map(name => [name, 'client'])
            ));
        }

        // The manifest is authoritative for loader + MC version; the record's
        // provisional values (from Modrinth version metadata) are replaced.
        const fresh = await findServer(id);
        if (fresh) {
            fresh.serverType = result.serverType;
            fresh.version = result.mcVersion;
            fresh.build = result.build;
            fresh.javaMajor = result.javaMajor || null;
            fresh.state = STATES.STOPPED;
            if (fresh.modpack) {
                fresh.modpack.installedAt = new Date().toISOString();
                if (!fresh.modpack.name) fresh.modpack.name = result.manifestName;
                if (!fresh.modpack.versionNumber) fresh.modpack.versionNumber = result.manifestVersionId;
            }
            await serversDb.set(`server_${id}`, fresh);
            // A seed or world type the pack ships survives a blank one; mirror
            // them so the settings page shows them (and a save there doesn't
            // clear them).
            await syncServerConfig(id);
        }

        if (serverManager) {
            await serverManager.setOperationalState(id, STATES.STOPPED);
            serverManager.broadcastOperation(id, 'modpack-install', 'complete', {
                build: result.build,
                warnings: result.warnings
            });
        }
        const packLabel = result.manifestName || 'modpack';
        const clientNote = result.clientOnlyMods.length > 0
            ? `, ${result.clientOnlyMods.length} client-only`
            : '';
        const summary = `${result.filesInstalled} files, ${result.modsInstalled} mods${clientNote}`;
        logEvent(id, 'action', `Installed modpack "${packLabel}"${result.manifestVersionId ? ` ${result.manifestVersionId}` : ''} (${summary})`, { initiatedBy }).catch(() => {});
        log('info', `Server "${name}" (${id}) provisioned from modpack "${packLabel}" (${summary}).`);
    } catch (err) {
        log('error', `Modpack install failed for "${name}" (${id}): ${err.message}`);
        await markProvisionFailed(req, id, 'modpack-install', err.message, 'Modpack install failed');
    } finally {
        if (cleanup) cleanup();
    }
}

// POST /servers/from-modpack — Create a server from a Modrinth modpack.
// The client sends only { projectId, versionId } plus the base fields; all
// pack metadata is re-fetched server-side so it cannot be spoofed.
router.post('/servers/from-modpack', async (req, res) => {
    const base = validateBaseServerFields(req.body);
    if (base.error) {
        return res.status(400).json({ error: base.error });
    }

    const { projectId, versionId } = req.body;
    if (typeof projectId !== 'string' || !modrinth.ID_RE.test(projectId)
        || typeof versionId !== 'string' || !modrinth.ID_RE.test(versionId)) {
        return res.status(400).json({ error: 'Invalid modpack reference.' });
    }

    let project, version;
    try {
        project = await modrinth.getProject(projectId);
        version = await modrinth.getVersion(versionId);
    } catch (err) {
        return sendModrinthError(res, err);
    }

    if (project.project_type !== 'modpack') {
        return res.status(400).json({ error: 'That Modrinth project is not a modpack.' });
    }
    if (version.project_id !== project.id) {
        return res.status(400).json({ error: 'That version does not belong to the selected modpack.' });
    }
    if (modrinth.isQuiltOnly(version.loaders)) {
        return res.status(400).json({ error: 'Quilt modpacks are not supported by Craftbox.' });
    }
    const serverType = pickLoaderFromArray(version.loaders);
    if (!serverType) {
        return res.status(400).json({ error: 'This modpack does not target a supported server loader (Fabric, Forge, or NeoForge).' });
    }

    const file = (version.files || []).find(f => f.primary) || (version.files || [])[0];
    if (!file || !/\.mrpack$/i.test(file.filename || '')) {
        return res.status(400).json({ error: 'This modpack version has no installable .mrpack package.' });
    }
    try {
        assertWhitelistedUrl(file.url);
    } catch {
        return res.status(400).json({ error: 'This modpack version has no allowed download source.' });
    }

    const id = uuidv4();
    const serverDir = path.join(SERVERS_DIR, id);

    try {
        fs.mkdirSync(path.join(serverDir, 'logs'), { recursive: true });
        fs.mkdirSync(path.join(serverDir, getContentType(serverType).folder), { recursive: true });
        copyDefaultIcon(id);

        const server = buildModpackServerRecord({
            id,
            base,
            serverType,
            version: String((version.game_versions || [])[0] || ''),
            modpackMeta: {
                projectId: project.id,
                versionId: version.id,
                name: project.title,
                versionNumber: version.version_number,
                iconUrl: project.icon_url || null,
                source: 'modrinth',
                installedAt: null
            }
        });
        await serversDb.set(`server_${id}`, server);

        log('info', `Creating server "${base.trimmedName}" (${id}) from Modrinth modpack "${project.title}" ${version.version_number}`);
        notifyDashboard(req);
        res.status(201).json({
            success: true,
            server: publicServer(server),
            warnings: await portClashWarnings(server.port, { excludeId: server.id })
        });

        provisionModpackServer({
            req,
            id,
            serverDir,
            name: base.trimmedName,
            base,
            mrpack: { url: file.url, sha512: file.hashes?.sha512 || null },
            iconUrl: project.icon_url || null
        });
    } catch (err) {
        log('error', `Failed to create server from modpack: ${err.message}`);
        if (!res.headersSent) {
            res.status(500).json({ error: `Failed to create server: ${err.message}` });
        }
    }
});

// POST /servers/from-mrpack — Create a server from an uploaded .mrpack file.
// Shared by the single multipart route and the DGUP chunked mount below; the
// pack is parsed and the loader resolved BEFORE any record exists so a
// malformed or Quilt pack fails with a clean 400.
const createFromMrpackHandler = async (req, res) => {
    const tmpPath = req.file?.path;
    const cleanupTemp = () => {
        if (tmpPath) fs.promises.unlink(tmpPath).catch(() => {});
    };
    const rejectUpload = (status, message) => {
        log('warn', `Modpack upload rejected ("${req.file?.originalname || 'unknown'}"): ${message}`);
        return res.status(status).json({ error: message });
    };

    if (!tmpPath) {
        return rejectUpload(400, 'No modpack uploaded.');
    }

    const base = validateBaseServerFields(req.body);
    if (base.error) {
        cleanupTemp();
        return rejectUpload(400, base.error);
    }

    if (!isZipFile(tmpPath)) {
        cleanupTemp();
        return rejectUpload(400, 'Not a valid .mrpack file.');
    }

    let manifest;
    let loaderInfo;
    try {
        const parsed = await parseMrpack(tmpPath);
        manifest = parsed.manifest;
        // installModpack reopens the archive itself — close this handle so the
        // background phase has sole ownership.
        try { await parsed.zip.close(); } catch { /* ignore */ }
        loaderInfo = resolveLoader(manifest.dependencies);
    } catch (err) {
        cleanupTemp();
        return rejectUpload(400, err.message);
    }

    const id = uuidv4();
    const serverDir = path.join(SERVERS_DIR, id);

    try {
        fs.mkdirSync(path.join(serverDir, 'logs'), { recursive: true });
        fs.mkdirSync(path.join(serverDir, getContentType(loaderInfo.serverType).folder), { recursive: true });
        copyDefaultIcon(id);

        const server = buildModpackServerRecord({
            id,
            base,
            serverType: loaderInfo.serverType,
            version: loaderInfo.mcVersion,
            modpackMeta: {
                projectId: null,
                versionId: null,
                name: manifest.name || null,
                versionNumber: manifest.versionId || null,
                iconUrl: null,
                source: 'file',
                installedAt: null
            }
        });
        await serversDb.set(`server_${id}`, server);

        log('info', `Creating server "${base.trimmedName}" (${id}) from uploaded modpack "${manifest.name || req.file.originalname}"`);
        notifyDashboard(req);
        res.status(201).json({
            success: true,
            server: publicServer(server),
            warnings: await portClashWarnings(server.port, { excludeId: server.id })
        });

        provisionModpackServer({
            req,
            id,
            serverDir,
            name: base.trimmedName,
            base,
            mrpack: { localPath: tmpPath },
            iconUrl: null,
            cleanup: cleanupTemp
        });
    } catch (err) {
        cleanupTemp();
        log('error', `Failed to create server from uploaded modpack: ${err.message}`);
        if (!res.headersSent) {
            res.status(500).json({ error: `Failed to create server: ${err.message}` });
        }
    }
};

router.post('/servers/from-mrpack', multerShim(mrpackUpload.single('mrpack')), createFromMrpackHandler);

// POST /servers/from-mrpack/upload/{init,chunk,complete,cancel} — DGUP chunked
// upload for .mrpack files too large for a single request (e.g. behind
// Cloudflare Tunnel's 100 MB body cap). complete() runs the handler unchanged;
// the base form fields arrive in the complete request body.
router.use('/servers/from-mrpack/upload', createDgupRouter({
    routeKey: 'mrpack',
    field: 'mrpack',
    fileMode: 'single',
    maxBytes: 2 * 1024 * 1024 * 1024,
    ext: ['.mrpack'],
    extError: 'Only .mrpack files are allowed.',
    mimetype: 'application/x-modrinth-modpack+zip'
}, createFromMrpackHandler));

// POST /servers/:id/start
router.post('/servers/:id/start', async (req, res) => {
    if (!await loadServerOr404(req, res)) return;
    const serverManager = req.app.get('serverManager');
    try {
        await clearStatsHistory(req.params.id);
        await serverManager.startServer(req.params.id, { initiatedBy: req.user.username });
        logEvent(req.params.id, 'action', 'Server start requested', { initiatedBy: req.user.username }).catch(() => {});
        res.json({ success: true, message: 'Server is starting...' });
    } catch (err) {
        res.status(err.status === 409 ? 409 : 400).json({ error: err.message });
    }
});

// POST /servers/:id/stop
router.post('/servers/:id/stop', async (req, res) => {
    if (!await loadServerOr404(req, res)) return;
    const serverManager = req.app.get('serverManager');
    try {
        await clearStatsHistory(req.params.id);
        await serverManager.stopServer(req.params.id, { initiatedBy: req.user.username });
        logEvent(req.params.id, 'action', 'Server stop requested', { initiatedBy: req.user.username }).catch(() => {});
        res.json({ success: true, message: 'Server is stopping...' });
    } catch (err) {
        res.status(err.status === 409 ? 409 : 400).json({ error: err.message });
    }
});

// POST /servers/:id/restart
router.post('/servers/:id/restart', async (req, res) => {
    const server = await loadServerOr404(req, res);
    if (!server) return;
    const serverManager = req.app.get('serverManager');
    const id = req.params.id;
    const initiatedBy = req.user.username;
    const createBackupFirst = req.body?.backup === 'true' || req.body?.backup === true;

    if (serverManager.getState(server) === STATES.PROVISIONING) {
        return res.status(409).json({ error: 'Wait for the server to finish provisioning.' });
    }

    if (!createBackupFirst) {
        try {
            await clearStatsHistory(id);
            await serverManager.restartServer(id, { initiatedBy });
            logEvent(id, 'action', 'Server restart requested', { initiatedBy }).catch(() => {});
            return res.json({ success: true, message: 'Server is restarting...' });
        } catch (err) {
            return res.status(err.status === 409 ? 409 : 400).json({ error: err.message });
        }
    }

    // Restart-with-backup: stop → backup (long) → start. Fire-and-forget so the
    // browser doesn't time out on the backup. Completion broadcast via WebSocket.
    const { planBackup, runBackupJob, tryAcquireBackupLock, releaseBackupLock, formatSize } = require('../../mc/BackupManager');

    if (!tryAcquireBackupLock(id)) {
        return res.status(409).json({ error: 'A backup is already in progress for this server.' });
    }

    let lockOwnedByRoute = true;
    try {
        const proc = serverManager?.getProcess(id);
        // Refused up front: found only at the start after the backup, a port
        // clash would leave the server down and read as a failed backup.
        if (proc) serverManager.assertPortFree(proc);
        await planBackup(id);
        if (proc && ['running', 'starting'].includes(proc.state)) {
            await serverManager.stopServer(id, { initiatedBy });
            await proc.waitForState('stopped', 60000);
        }

        await syncServerConfig(id);
        await serverManager.setOperationalState(id, STATES.BACKING_UP);
        lockOwnedByRoute = false;
        res.status(202).json({ success: true, status: 'started', message: 'Backup started; server will restart on completion.' });

        (async () => {
            try {
                const backup = await runBackupJob(id, 'Pre-restart backup', 'manual');
                logEvent(id, 'action', 'Pre-restart backup created', { initiatedBy }).catch(() => {});
                serverManager.broadcastOperation(id, 'backup', 'complete', {
                    backup: { ...backup, sizeFormatted: formatSize(backup.size) }
                });

                await serverManager.setOperationalState(id, STATES.STOPPED);
                await clearStatsHistory(id);
                await serverManager.startServer(id, { initiatedBy });
                logEvent(id, 'action', 'Server restarted with backup', { initiatedBy }).catch(() => {});
            } catch (err) {
                log('error', `Restart-with-backup failed for ${id}: ${err.message}`);
                logEvent(id, 'backup_create_fail', `Pre-restart backup failed: ${err.message}`, { initiatedBy }).catch(() => {});
                try {
                    await serverManager.setOperationalState(id, STATES.STOPPED);
                } catch (_) {}
                serverManager.broadcastOperation(id, 'backup', 'failed', err.message);
            }
        })();
    } catch (err) {
        if (lockOwnedByRoute) releaseBackupLock(id);
        log('error', `Restart-with-backup setup failed for ${id}: ${err.message}`);
        if (!res.headersSent) {
            res.status(err.status || 500).json({ error: err.message });
        }
    }
});

// POST /servers/:id/command — Send a console command to a running server
router.post('/servers/:id/command', async (req, res) => {
    if (!await loadServerOr404(req, res)) return;

    const raw = req.body?.command;
    if (typeof raw !== 'string') {
        return res.status(400).json({ error: 'Missing or invalid "command" field.' });
    }
    const line = raw.trim().slice(0, 1000);
    if (line.length === 0) {
        return res.status(400).json({ error: 'Command cannot be empty.' });
    }

    const serverManager = req.app.get('serverManager');
    const proc = serverManager.getProcess(req.params.id);
    if (!proc || proc.state !== 'running') {
        return res.status(409).json({ error: 'Server is not running.' });
    }

    proc.sendCommand(line);
    res.json({ success: true });
});

// POST /servers/:id/kill
router.post('/servers/:id/kill', async (req, res) => {
    if (!await loadServerOr404(req, res)) return;
    const serverManager = req.app.get('serverManager');
    try {
        await clearStatsHistory(req.params.id);
        await serverManager.killServer(req.params.id, { initiatedBy: req.user.username });
        logEvent(req.params.id, 'action', 'Server force-killed', { initiatedBy: req.user.username }).catch(() => {});
        res.json({ success: true, message: 'Server force-killed.' });
    } catch (err) {
        res.status(err.status === 409 ? 409 : 400).json({ error: err.message });
    }
});

// Import handler — shared by the multipart route and the DGUP complete step,
// which synthesizes an identical req.file. Responds 201 immediately;
// extraction continues in the background and completes via the WS 'operation'
// message.
const importServerHandler = async (req, res) => {
    const tmpPath = req.file?.path;
    const cleanupTemp = () => {
        if (tmpPath) fs.promises.unlink(tmpPath).catch(() => {});
    };

    // Every rejection is logged — a silent 400 leaves nothing server-side to
    // diagnose "my archive won't import" reports with.
    const rejectImport = (status, message) => {
        log('warn', `Import rejected ("${req.file?.originalname || 'unknown'}"): ${message}`);
        return res.status(status).json({ error: message });
    };

    if (!tmpPath) {
        return rejectImport(400, 'No archive uploaded.');
    }

    // .cbx is a zip container — check the magic bytes, not just the extension.
    if (!isZipFile(tmpPath)) {
        cleanupTemp();
        return rejectImport(400, 'Not a valid Craftbox transfer archive.');
    }

    // node-stream-zip reads entry data from disk on demand — archive size is
    // bounded by disk space, not process memory.
    const zip = new StreamZip.async({ file: tmpPath });
    const discard = async () => {
        // Close the zip's file handle before unlinking — Windows cannot delete
        // an open file.
        try { await zip.close(); } catch { /* ignore */ }
        cleanupTemp();
    };

    try {
        let zipEntries;
        try {
            zipEntries = await zip.entries();
        } catch {
            await discard();
            return rejectImport(400, 'Failed to read archive.');
        }

        if (!zipEntries['craftbox-manifest.json']) {
            await discard();
            return rejectImport(400, 'Not a Craftbox export archive.');
        }

        let manifest;
        try {
            manifest = JSON.parse((await zip.entryData('craftbox-manifest.json')).toString('utf8'));
        } catch {
            await discard();
            return rejectImport(400, 'Export manifest is corrupted.');
        }
        if (manifest.format !== 'craftbox-server-export') {
            await discard();
            return rejectImport(400, 'Not a Craftbox export archive.');
        }
        if (manifest.formatVersion !== 1) {
            await discard();
            return rejectImport(400, 'This archive was created by a newer version of Craftbox and cannot be imported.');
        }

        // Sanity-check the embedded server object before touching disk or DB.
        const source = manifest.server;
        if (!source || typeof source !== 'object' || !isUuid(source.id)) {
            await discard();
            return rejectImport(400, 'Export manifest is invalid.');
        }
        const trimmedName = String(source.name || '').trim();
        if (trimmedName.length < 1 || trimmedName.length > 50 || !/^[a-zA-Z0-9 _\-]+$/.test(trimmedName)) {
            await discard();
            return rejectImport(400, 'Export manifest contains an invalid server name.');
        }
        if (!getProvider(source.serverType || 'vanilla')) {
            await discard();
            return rejectImport(400, 'Export manifest contains an unknown server type.');
        }
        const portNum = parseInt(source.port, 10);
        if (isNaN(portNum) || portNum < 1024 || portNum > 65535) {
            await discard();
            return rejectImport(400, 'Export manifest contains an invalid port.');
        }
        const memoryNum = parseInt(source.memory, 10);
        if (isNaN(memoryNum) || memoryNum < 512 || memoryNum > 65536) {
            await discard();
            return rejectImport(400, 'Export manifest contains an invalid memory value.');
        }
        if (source.jarFile && !isPlainName(source.jarFile)) {
            await discard();
            return rejectImport(400, 'Export manifest contains an invalid jar file name.');
        }

        const backupSchedule = source.backupSchedule || {};
        const backupSettings = readBackupSettings(backupSchedule, Object.keys(BACKUP_SETTINGS));
        if (backupSettings.error) {
            await discard();
            return rejectImport(400, 'Export manifest contains invalid backup settings.');
        }

        // Reject unsafe or unexpected archive entries up front (zip-slip).
        const knownRootFiles = new Set(['craftbox-manifest.json', 'modenv.json', 'backups.json', 'events.json']);
        for (const entry of Object.values(zipEntries)) {
            const entryName = String(entry.name).replace(/\\/g, '/');
            if (entryName.startsWith('/') || /^[a-zA-Z]:/.test(entryName) || entryName.split('/').includes('..')) {
                await discard();
                return rejectImport(400, 'Archive contains unsafe paths.');
            }
            if (!entryName.startsWith('server/') && !entryName.startsWith('backups/') && !knownRootFiles.has(entryName)) {
                await discard();
                return rejectImport(400, `Archive contains an unexpected entry: ${entryName}`);
            }
        }

        // Keep the source UUID when it is free on this instance; otherwise re-key.
        let finalId = String(source.id).toLowerCase();
        if (await findServer(finalId) || fs.existsSync(path.join(SERVERS_DIR, finalId))) {
            finalId = uuidv4();
        }

        // The archive's server.properties isn't unpacked yet, so its server-ip
        // is taken as every address, which can only warn more, never less.
        const warnings = await portClashWarnings(portNum, { excludeId: finalId });
        if (warnings.length > 0) log('warn', `Import of "${trimmedName}": ${warnings[0]}`);

        if (source.autoStart) warnings.push('Auto-start is off for this server.');

        // What a link out of the server's folder led to isn't in the archive
        const importDir = path.join(SERVERS_DIR, finalId);
        const serverEntries = await readServerEntries(zip, importDir, 'server/');
        const missing = serverEntries.links.filter(link => link.inside === null);
        if (missing.length > 0) {
            warnings.push(`This archive doesn't include ${nameList(missing.map(link => link.relative.split(path.sep).join('/')))}.`);
        }

        const groupResult = normalizeGroupName(source.group);
        const importedServer = {
            ...source,
            id: finalId,
            name: trimmedName,
            state: STATES.PROVISIONING,
            port: portNum,
            memory: memoryNum,
            jarFile: source.jarFile || 'server.jar',
            group: groupResult.valid ? groupResult.value : null,
            // Starting it is for whoever imports it to choose
            autoStart: false,
            // The archive is a snapshot, so the advertised address comes across
            // with everything else — a move to a host that answers on a
            // different name is an edit away, and losing it silently was worse
            // than carrying one that needs changing. Length-capped to the same
            // 253 characters the settings field accepts (a full DNS name),
            // since a manifest is untrusted input and this renders on the
            // public status page.
            advertisedIp: typeof source.advertisedIp === 'string' && source.advertisedIp.trim()
                ? source.advertisedIp.trim().slice(0, 253)
                : null,
            exitCode: null,
            crashReason: null,
            crashDetected: false,
            lastStarted: null,
            lastStopped: null,
            directory: path.join('data', 'servers', finalId)
        };
        // Says nothing about this copy
        delete importedServer.provisionFailed;
        if (source.backupSchedule) {
            importedServer.backupSchedule = { ...backupSchedule, ...backupSettings.values };
            delete importedServer.backupSchedule.nextBackupAt;
        }

        await serversDb.set(`server_${finalId}`, importedServer);

        // Color the group the archive named, but never repaint one this
        // instance already has: a group is implicit and shared by every server
        // in it, so an import must not restyle servers that were here first.
        if (importedServer.group && GROUP_COLOR_REGEX.test(String(manifest.groupColor || ''))
            && !(await getStoredGroupColor(importedServer.group))) {
            await setGroupColor(importedServer.group, manifest.groupColor);
        }

        log('info', `Importing server "${trimmedName}" (${finalId}) from "${req.file.originalname}": `
            + `${Object.keys(zipEntries).length} archive entries`
            + `${zipEntries['backups.json'] ? ', with backups' : ''}`
            + `${zipEntries['events.json'] ? ', with events' : ''}`
            + `${finalId === String(source.id).toLowerCase() ? '' : ` (re-keyed from ${source.id})`}`
            + `, extracting in background`);
        notifyDashboard(req);
        res.status(201).json({ success: true, server: publicServer(importedServer), warnings });

        const serverManager = req.app.get('serverManager');
        const initiatedBy = req.user.username;
        (async () => {
            try {
                const serverDir = importDir;
                await fs.promises.mkdir(serverDir, { recursive: true });

                // Extract server files (streamed, so any archive size works)
                const refused = describeRefused(await extractServerEntries(zip, serverDir, serverEntries));
                if (refused) {
                    warnings.push(refused);
                    log('warn', `Import of "${trimmedName}": ${refused}`);
                    logEvent(finalId, 'action', refused, { initiatedBy }).catch(() => {});
                }
                await fs.promises.mkdir(path.join(serverDir, 'logs'), { recursive: true });

                const streamEntryTo = (entryName, target) => new Promise((resolve, reject) => {
                    zip.stream(entryName).then((stm) => {
                        const out = fs.createWriteStream(target);
                        stm.on('error', reject);
                        out.on('error', reject);
                        out.on('finish', resolve);
                        stm.pipe(out);
                    }).catch(reject);
                });

                // Mod environment map (disabled/client-only mods)
                if (zipEntries['modenv.json']) {
                    try {
                        const modEnv = JSON.parse((await zip.entryData('modenv.json')).toString('utf8'));
                        if (modEnv && typeof modEnv === 'object') await setModEnvMap(finalId, modEnv);
                    } catch { /* non-fatal */ }
                }

                // Backups — records are always re-keyed; filenames validated
                if (zipEntries['backups.json']) {
                    let backupRecords = [];
                    try { backupRecords = JSON.parse((await zip.entryData('backups.json')).toString('utf8')); } catch { /* skip */ }
                    if (Array.isArray(backupRecords)) {
                        ensureBackupDir(finalId);
                        let restoredBackups = 0;
                        for (const record of backupRecords) {
                            if (!record || typeof record.filename !== 'string') continue;
                            if (!zipEntries[`backups/${record.filename}`]) continue;
                            let backupPath;
                            try { backupPath = resolveBackupPath(finalId, record.filename); } catch { continue; }
                            await streamEntryTo(`backups/${record.filename}`, backupPath);
                            const newBackupId = uuidv4();
                            await backupsDb.set(`backup_${newBackupId}`, { ...record, id: newBackupId, serverId: finalId });
                            restoredBackups++;
                        }
                        log('info', `Import of "${trimmedName}": restored ${restoredBackups} of ${backupRecords.length} backup(s)`);
                    }
                }

                // Event history — re-keyed, capped at the event log's own limit
                if (zipEntries['events.json']) {
                    let eventRecords = [];
                    try { eventRecords = JSON.parse((await zip.entryData('events.json')).toString('utf8')); } catch { /* skip */ }
                    if (Array.isArray(eventRecords)) {
                        let restoredEvents = 0;
                        for (const record of eventRecords.slice(0, 500)) {
                            if (!record || typeof record !== 'object') continue;
                            const newEventId = uuidv4();
                            try {
                                await eventsDb.set(`event_${newEventId}`, { ...record, id: newEventId, serverId: finalId });
                            } catch { continue; }
                            restoredEvents++;
                        }
                        log('info', `Import of "${trimmedName}": restored ${restoredEvents} event record(s)`);
                    }
                }

                // Keep DB ↔ server.properties/eula.txt consistent on the new host
                await syncServerConfig(finalId);

                if (importedServer.backupSchedule?.enabled) {
                    const backupScheduler = req.app.get('backupScheduler');
                    if (backupScheduler) {
                        await backupScheduler.restartSchedule(finalId);
                    }
                }

                if (serverManager) {
                    await serverManager.setOperationalState(finalId, STATES.STOPPED);
                    serverManager.broadcastOperation(finalId, 'import', 'complete', { warnings });
                }
                logEvent(finalId, 'action', 'Imported from Craftbox export archive', { initiatedBy }).catch(() => {});
                log('info', `Server "${trimmedName}" (${finalId}) imported from export archive.`);
            } catch (err) {
                log('error', `Failed to import server ${finalId}: ${err.message}`);
                logEvent(finalId, 'action', `Import failed: ${err.message}`, { initiatedBy }).catch(() => {});
                if (serverManager) {
                    try {
                        await serverManager.setOperationalState(finalId, STATES.CRASHED, {
                            crashReason: 'Import failed: ' + err.message
                        });
                    } catch (_) {}
                    serverManager.broadcastOperation(finalId, 'import', 'failed', err.message);
                }
            } finally {
                await discard();
            }
        })();
    } catch (err) {
        await discard();
        log('error', `Failed to import server: ${err.message}`);
        if (!res.headersSent) {
            res.status(500).json({ error: `Failed to import server: ${err.message}` });
        }
    }
};

// POST /servers/import — Import a server from a Craftbox export archive
// (created by GET /servers/:id/export) as a single multipart request.
router.post('/servers/import', multerShim(importUpload.single('archive')), importServerHandler);

// POST /servers/import/upload/{init,chunk,complete,cancel} — DGUP chunked
// import for archives too large for a single request (e.g. behind Cloudflare
// Tunnel's 100 MB body cap). complete() runs importServerHandler unchanged.
router.use('/servers/import/upload', createDgupRouter({
    routeKey: 'import',
    field: 'archive',
    fileMode: 'single',
    maxBytes: Infinity,
    ext: IMPORT_EXTENSIONS,
    extError: IMPORT_EXT_ERROR,
    mimetype: 'application/x-craftbox-export+zip'
}, importServerHandler));

// POST /servers/:id/duplicate
router.post('/servers/:id/duplicate', async (req, res) => {
    const id = req.params.id;
    const server = await loadServerOr404(req, res);
    if (!server) return;

    const serverManager = req.app.get('serverManager');
    const stopFirst = req.body.stopFirst === 'true' || req.body.stopFirst === true;
    const startAfter = req.body.startAfter === 'true' || req.body.startAfter === true;

    const currentState = async () => serverManager.getState(await findServer(id) || server);
    // Why a server in `state` can't be duplicated now, or null if it can
    const busyReason = (state) => {
        // Between its stop and its start a restarting server reads as stopped
        if (serverManager.isRestarting(id)) return 'Server is restarting. Wait for it to come back up.';
        if ([STATES.STOPPED, STATES.CRASHED].includes(state)) return null;
        if (![STATES.STARTING, STATES.RUNNING, STATES.STOPPING].includes(state)) return 'Wait for the server to finish its current task.';
        return stopFirst ? null : 'Stop the server before duplicating it.';
    };
    const busy = busyReason(await currentState());
    if (busy) return res.status(409).json({ error: busy });

    const { name, port } = req.body;
    const includeWorld = req.body.includeWorld === 'true' || req.body.includeWorld === true;

    const trimmedName = String(name || '').trim();
    if (trimmedName.length < 1 || trimmedName.length > 50 || !/^[a-zA-Z0-9 _\-]+$/.test(trimmedName)) {
        return res.status(400).json({ error: 'Invalid server name.' });
    }

    const portNum = parseInt(port, 10);
    if (isNaN(portNum) || portNum < 1024 || portNum > 65535) {
        return res.status(400).json({ error: 'Port must be between 1024 and 65535.' });
    }

    const newId = uuidv4();
    const sourceDir = path.join(SERVERS_DIR, id);
    const newDir = path.join(SERVERS_DIR, newId);
    const initiatedBy = req.user.username;

    // Before the server is stopped, so a copy that can't be made changes nothing
    try {
        const { bytes } = await planServerCopy(sourceDir, newDir, { includeWorld });
        assertFits(SERVERS_DIR, bytes, 'to duplicate this server');
    } catch (err) {
        log('error', `Failed to duplicate server ${id}: ${err.message}`);
        return res.status(err.status || 500).json({
            error: err.status ? err.message : `Failed to duplicate server: ${err.message}`
        });
    }

    // Checking the files can take a while, so the server may have started since
    const state = await currentState();
    const busyNow = busyReason(state);
    if (busyNow) return res.status(409).json({ error: busyNow });
    // Only a server this request stopped is started again
    let restartSource = async () => {};
    if (![STATES.STOPPED, STATES.CRASHED].includes(state)) {
        try {
            const proc = serverManager.getProcess(id);
            const stopHere = state !== STATES.STOPPING;
            if (stopHere) await serverManager.stopServer(id);
            // One already stopping is still saving its world
            await proc.waitForState(STATES.STOPPED, 60000);
            if (serverManager.isRestarting(id)) {
                return res.status(409).json({ error: busyReason(STATES.STOPPED) });
            }
            if (stopHere && startAfter) {
                restartSource = () => serverManager.startServer(id, { initiatedBy }).catch(err =>
                    log('error', `Failed to restart source server after duplicate: ${err.message}`));
            }
        } catch (err) {
            log('error', `Failed to stop server before duplicate: ${err.message}`);
            return res.status(500).json({ error: `Failed to stop server: ${err.message}` });
        }
    }

    try {
        const newServer = {
            ...server,
            id: newId,
            name: trimmedName,
            port: portNum,
            state: STATES.PROVISIONING,
            createdAt: new Date().toISOString(),
            lastStarted: null,
            lastStopped: null,
            exitCode: null,
            crashReason: null,
            directory: path.join('data', 'servers', newId),
            backupSchedule: {
                enabled: server.backupSchedule?.enabled || false,
                intervalHours: server.backupSchedule?.intervalHours || 24,
                countdownMinutes: server.backupSchedule?.countdownMinutes || 5,
                retentionCount: server.backupSchedule?.retentionCount || 5,
                retentionDays: server.backupSchedule?.retentionDays || 0
            }
        };

        await serversDb.set(`server_${newId}`, newServer);
        notifyDashboard(req);
        res.status(201).json({
            success: true,
            server: publicServer(newServer),
            warning: null,
            // The copy keeps the source's server.properties, server-ip included
            warnings: await portClashWarnings(portNum, { excludeId: newId, serverIp: serverIpOf(id) })
        });

        (async () => {
            try {
                await runServerCopy(await planServerCopy(sourceDir, newDir, { includeWorld }));

                await fs.promises.mkdir(path.join(newDir, 'logs'), { recursive: true });

                updateServerProperties(newDir, { 'server-port': String(portNum) });

                await copyModEnvMap(id, newId);

                if (newServer.backupSchedule?.enabled) {
                    const backupScheduler = req.app.get('backupScheduler');
                    if (backupScheduler) {
                        await backupScheduler.restartSchedule(newId);
                    }
                }

                if (serverManager) {
                    await serverManager.setOperationalState(newId, STATES.STOPPED);
                    serverManager.broadcastOperation(newId, 'duplicate', 'complete', {});
                }
                logEvent(newId, 'action', `Duplicated from "${server.name}"`, { initiatedBy }).catch(() => {});
                log('info', `Server "${trimmedName}" (${newId}) duplicated from "${server.name}" (${id}).`);
            } catch (err) {
                log('error', `Failed to duplicate server ${id} → ${newId}: ${err.message}`);
                logEvent(newId, 'action', `Duplication failed: ${err.message}`, { initiatedBy }).catch(() => {});
                if (serverManager) {
                    try {
                        await serverManager.setOperationalState(newId, STATES.CRASHED, {
                            crashReason: 'Duplication failed: ' + err.message
                        });
                    } catch (_) {}
                    serverManager.broadcastOperation(newId, 'duplicate', 'failed', err.message);
                }
            }

            // Whether or not the copy worked
            await restartSource();
        })();
    } catch (err) {
        log('error', `Failed to duplicate server ${id}: ${err.message}`);
        restartSource();
        if (!res.headersSent) {
            res.status(500).json({ error: `Failed to duplicate server: ${err.message}` });
        }
    }
});

// DELETE /servers/:id — Delete a server entirely
router.delete('/servers/:id', async (req, res) => {
    const id = req.params.id;
    const server = await loadServerOr404(req, res);
    if (!server) return;

    const serverManager = req.app.get('serverManager');
    const proc = serverManager?.getProcess(id);
    const liveState = proc ? proc.state : server.state;
    // A restarting server is momentarily `stopped`; deleting in that window
    // tears down the directory while a respawn is already queued.
    if (serverManager?.isRestarting(id)) {
        return res.status(409).json({ error: 'Server is restarting. Wait for it to come back up.' });
    }
    if (!['stopped', 'crashed'].includes(liveState)) {
        return res.status(409).json({ error: 'Stop the server before deleting it.' });
    }

    try {
        serverManager?.removeProcess(id);

        const backupScheduler = req.app.get('backupScheduler');
        if (backupScheduler) backupScheduler.stopSchedule(id);

        // Delete the DB record first so the user's UI immediately reflects the
        // server as gone. Filesystem cleanup runs asynchronously below.
        await serversDb.delete(`server_${id}`);
        log('info', `Server "${server.name}" (${id}) marked for deletion.`);

        notifyDashboard(req);
        res.json({ success: true });

        // Background cleanup — failures only orphan data, they don't affect the
        // user's view (the record is already gone).
        (async () => {
            await cleanupServerData(id, server.group);
            log('info', `Server "${server.name}" (${id}) cleanup complete.`);
        })();
    } catch (err) {
        log('error', `Failed to delete server ${id}: ${err.message}`);
        if (!res.headersSent) {
            res.status(500).json({ error: `Failed to delete server: ${err.message}` });
        }
    }
});

// The icon change sent with /edit: a picture, ready to be written, or 'default'
// or 'none'. Undefined when there isn't one. Checked here so that a bad one is
// refused before anything is stopped or saved.
async function readIconChange(req) {
    if (req.file) {
        try {
            return await makeIcon(req.file.path);
        } catch (err) {
            throw isNotAnImage(err) ? httpError(400, 'Not a valid image.') : err;
        } finally {
            fs.unlink(req.file.path, () => {});
        }
    }
    const icon = req.body?.icon;
    if (icon === undefined) return undefined;
    if (icon !== 'default' && icon !== 'none') throw httpError(400, 'icon must be a PNG file, default or none.');
    if (icon === 'default' && !fs.existsSync(DEFAULT_ICON_PATH)) throw httpError(500, 'Default icon not found.');
    return icon;
}

// What /edit can also save, in `extras`: an object, or JSON text beside a file.
// A server's record has these too, so at the top of the body they're ignored, as
// they always were. Someone may be sending a whole record back.
const EXTRA_SWITCHES = ['autoRestart', 'autoStart', 'statusPagePublic'];
function readExtras(sent) {
    if (sent === undefined) return {};
    if (typeof sent === 'string') {
        try { sent = JSON.parse(sent); } catch { sent = null; }
    }
    if (!sent || typeof sent !== 'object' || Array.isArray(sent)) throw httpError(400, 'extras must be an object.');
    const extras = {};
    for (const key of EXTRA_SWITCHES) {
        if (sent[key] === undefined) continue;
        if (![true, false, 'true', 'false'].includes(sent[key])) throw httpError(400, `${key} must be true or false.`);
        extras[key] = String(sent[key]) === 'true';
    }
    if (sent.advertisedIp !== undefined) extras.advertisedIp = String(sent.advertisedIp || '').trim() || null;
    return extras;
}

// Shared by the plain route and the chunked upload's complete step, as the icon
// route's handler is.
const editServerHandler = async (req, res) => {
    const id = req.params.id;
    let icon;
    try {
        icon = await readIconChange(req);
    } catch (err) {
        if (!err.status) log('error', `Failed to read the icon for ${id}: ${err.message}`);
        return res.status(err.status || 500).json({ error: err.status ? err.message : 'Failed to update server icon.' });
    }
    const server = await loadServerOr404(req, res);
    if (!server) return;

    const { name, port, memory, javaArgs, gamemode, difficulty, seed, version, customJarUrl, group, motd } = req.body;

    let extras;
    try {
        extras = readExtras(req.body.extras);
    } catch (err) {
        return res.status(err.status).json({ error: err.message });
    }

    // Everything above has been checked by the time this runs. The rest is saved
    // with the settings, so one backup and one restart cover them all.
    const saveEdit = async (applyEdit, warnings) => {
        const apply = async () => {
            const result = await applyEdit();
            try {
                if (Object.keys(extras).length > 0) {
                    await serversDb.set(`server_${id}`, { ...(await findServer(id)), ...extras });
                    Object.assign(server, extras);
                    const proc = req.app.get('serverManager')?.getProcess(id);
                    if (proc) Object.assign(proc.config, extras);
                }
                if (motd !== undefined) {
                    updateServerProperties(path.join(SERVERS_DIR, id), { motd: escapeMotd(motd ?? DEFAULT_MOTD) });
                    log('info', `Server "${server.name}" MOTD updated.`);
                }
                if (icon === 'default') resetServerIcon(id);
                else if (icon === 'none') removeServerIcon(id);
                else if (icon) await fs.promises.writeFile(getIconPath(id), icon);
                if (icon) log('info', `Server "${server.name}" icon updated.`);
            } catch (err) {
                // The settings before it are saved by now
                notifyDashboard(req);
                throw httpError(500, `Not everything was saved. Reload the page to check. ${err.message}`);
            }
            return result;
        };

        // A backup taken after the save can't undo it — so when one is asked for,
        // it is taken first and the edit is applied on the far side of it.
        if (req.body.backup === true || req.body.backup === 'true') {
            return runWithRestorePoint({
                req, res, server,
                label: 'Pre-edit backup',
                operation: 'settings-save',
                apply,
                warnings
            });
        }

        try {
            const { versionChanged, jarChanged } = await apply();
            notifyDashboard(req);
            res.json({ success: true, server: publicServer(server), versionChanged, jarChanged, warnings });
        } catch (err) {
            res.status(err.status || 500).json({ error: err.message });
        }
    };

    // All of them can be sent without the settings
    const sent = (key) => req.body[key] !== undefined;
    if ((icon || sent('motd') || sent('extras')) && !['name', 'port', 'memory', 'javaArgs', 'gamemode', 'difficulty', 'levelType', 'seed',
        'version', 'customJarUrl', 'group'].some(sent)) {
        return saveEdit(async () => ({ versionChanged: false, jarChanged: false }), []);
    }

    const trimmedName = String(name).trim();
    if (trimmedName.length < 1 || trimmedName.length > 50 || !/^[a-zA-Z0-9 _\-]+$/.test(trimmedName)) {
        return res.status(400).json({ error: 'Invalid server name.' });
    }

    const portNum = parseInt(port, 10);
    if (isNaN(portNum) || portNum < 1024 || portNum > 65535) {
        return res.status(400).json({ error: 'Port must be between 1024 and 65535.' });
    }

    const memoryNum = parseInt(memory, 10);
    if (isNaN(memoryNum) || memoryNum < 512 || memoryNum > 65536) {
        return res.status(400).json({ error: 'Memory must be between 512 and 65536 MB.' });
    }

    const validGamemodes = ['survival', 'creative', 'adventure', 'spectator'];
    const validDifficulties = ['peaceful', 'easy', 'normal', 'hard'];
    const gamemodeStr = validGamemodes.includes(gamemode) ? gamemode : server.gamemode;
    const difficultyStr = validDifficulties.includes(difficulty) ? difficulty : server.difficulty;
    const seedStr = String(seed || '').trim();
    const safeJavaArgs = String(javaArgs || '').trim();

    const groupResult = normalizeGroupName(group);
    if (!groupResult.valid) {
        return res.status(400).json({ error: GROUP_NAME_ERROR });
    }

    const type = server.serverType || 'vanilla';
    let newVersion = String(version || '').trim();
    if (type !== 'custom' && newVersion === 'latest') {
        try {
            newVersion = await resolveVersion(type, newVersion);
        } catch (err) {
            return res.status(err.status || 500).json({ error: err.message });
        }
    }

    // World Type in the spelling the (possibly new) version reads. A known type
    // is translated, the value already in the file (a modpack's own type) is
    // kept as it is, and anything else is refused. When none is sent, a version
    // change still translates the file's value, so crossing 1.19 keeps it.
    const targetVersion = type !== 'custom' && newVersion ? newVersion : server.version;
    const fileLevelType = parseServerProperties(path.join(SERVERS_DIR, id))['level-type'];
    const sentLevelType = String(req.body.levelType ?? '').trim();
    let levelTypeStr;
    if (sentLevelType) {
        levelTypeStr = worldTypeFor(sentLevelType, targetVersion)
            || (sentLevelType === fileLevelType ? fileLevelType : null);
        if (!levelTypeStr) {
            return res.status(400).json({ error: `World type ${sentLevelType} isn't available for Minecraft ${targetVersion}.` });
        }
    } else if (fileLevelType && targetVersion !== server.version) {
        const translated = worldTypeFor(fileLevelType, targetVersion);
        if (translated && translated !== fileLevelType) levelTypeStr = translated;
    }

    const changesVersion = type !== 'custom' && newVersion && newVersion !== server.version;
    if (changesVersion) {
        if (!MC_VERSION_RE.test(newVersion)) {
            return res.status(400).json({ error: 'Invalid version format.' });
        }
        try {
            if (await isVersionDowngrade(type, server.version, newVersion, id)) {
                return res.status(400).json({ error: 'Version downgrades aren\'t permitted.' });
            }
        } catch (err) {
            return res.status(err.status || 500).json({ error: err.message });
        }
    }

    // Everything that mutates the server, deferred into one closure so the
    // backup path can run it only once a restore point exists. Throws
    // httpError; callers map that to a status code or a WebSocket failure.
    const applyEdit = async () => {
        let versionChanged = false;

        if (changesVersion) {
            const proc = req.app.get('serverManager')?.getProcess(id);
            if (proc && !['stopped', 'crashed'].includes(proc.state)) {
                throw httpError(409, 'Stop the server before changing the version.');
            }

            const libStash = stashLoaderLibraries(type, id, server.name);
            try {
                const jarPath = path.join(SERVERS_DIR, id, server.jarFile || 'server.jar');
                const result = await downloadJarSafely(type, newVersion, jarPath);
                libStash?.commit();
                const oldVersion = server.version;
                server.version = newVersion;
                if (result?.build) server.build = result.build;
                // Set-or-clear so a stale Java requirement never survives a version change
                server.javaMajor = result?.javaMajor || null;
                versionChanged = true;
                log('info', `Server "${server.name}" upgraded from ${oldVersion} to ${newVersion}.`);
            } catch (err) {
                libStash?.rollback();
                log('error', `Version upgrade failed for ${id}: ${err.message}`);
                throw httpError(500, `Failed to upgrade version: ${err.message}`);
            }
        }

        let jarChanged = false;
        if (type === 'custom' && customJarUrl) {
            const newUrl = String(customJarUrl).trim();
            if (newUrl && newUrl !== (server.customJarUrl || '')) {
                const proc = req.app.get('serverManager')?.getProcess(id);
                if (proc && !['stopped', 'crashed'].includes(proc.state)) {
                    throw httpError(409, 'Stop the server before changing the jar URL.');
                }

                try {
                    const jarPath = path.join(SERVERS_DIR, id, server.jarFile || 'server.jar');
                    await downloadJarSafely('custom', newUrl, jarPath);
                    server.customJarUrl = newUrl;
                    jarChanged = true;
                    log('info', `Server "${server.name}" jar replaced from new URL.`);
                } catch (err) {
                    log('error', `Custom jar download failed for ${id}: ${err.message}`);
                    throw httpError(500, `Failed to download jar: ${err.message}`);
                }
            }
        }

        // `server` was snapshotted when the request arrived, and the restore-point
        // path stops the server, backs it up and restarts it around this call — so
        // its runtime fields are stale by now. Take those from the current record
        // instead of writing our copy back: persisting a stale `state: "running"`
        // makes _ensureProcess rebuild the process in that state, and the restart
        // then dies with "Cannot start server in state: running".
        const current = await findServer(id);
        if (current) {
            server.state = current.state;
            server.crashReason = current.crashReason;
            server.exitCode = current.exitCode;
            server.lastStarted = current.lastStarted;
            server.lastStopped = current.lastStopped;
            // These have routes of their own, which can be used during a backup
            for (const key of [...EXTRA_SWITCHES, 'advertisedIp', 'backupSchedule']) {
                server[key] = current[key];
            }
        }

        const previousGroup = server.group || null;
        server.name = trimmedName;
        server.port = portNum;
        server.memory = memoryNum;
        server.javaArgs = safeJavaArgs;
        server.gamemode = gamemodeStr;
        server.difficulty = difficultyStr;
        if (levelTypeStr !== undefined) server.levelType = levelTypeStr;
        server.seed = seedStr;
        server.group = groupResult.value;
        await serversDb.set(`server_${id}`, server);

        // Best-effort cleanup of the old group's color if it emptied — a failure
        // here must not fail the edit, which already saved.
        if (previousGroup && previousGroup !== server.group) {
            try {
                await pruneGroupMetaIfEmpty(previousGroup);
            } catch (err) {
                log('error', `Group cleanup failed for "${previousGroup}": ${err.message}`);
            }
        }

        const serverDir = path.join(SERVERS_DIR, id);
        if (fs.existsSync(path.join(serverDir, 'server.properties'))) {
            updateServerProperties(serverDir, {
                'server-port': String(portNum),
                'gamemode': gamemodeStr,
                'difficulty': difficultyStr,
                ...(levelTypeStr !== undefined ? { 'level-type': levelTypeStr } : {}),
                'level-seed': seedStr
            }, { version: server.version });
        }

        const proc = req.app.get('serverManager')?.getProcess(id);
        if (proc) Object.assign(proc.config, server);

        return { versionChanged, jarChanged };
    };

    // Moving onto a port another server uses is allowed, with a warning.
    // Saving a port that was already shared says nothing new, so it doesn't
    // warn again (the Settings page shows it beside the field either way).
    const warnings = Number(server.port) !== portNum
        ? await portClashWarnings(portNum, { excludeId: id, serverIp: serverIpOf(id) })
        : [];

    return saveEdit(applyEdit, warnings);
};

// POST /servers/:id/edit — Edit server settings (name, port, memory, javaArgs, gamemode, difficulty, seed, version, customJarUrl, motd, icon, extras)
router.post('/servers/:id/edit', multerShim(iconUpload.single('icon')), editServerHandler);

// POST /servers/:id/edit/upload/{init,chunk,complete,cancel} — the same, with a large icon sent in chunks
router.use('/servers/:id/edit/upload', createDgupRouter({ ...ICON_UPLOAD, routeKey: 'edit-icon' }, editServerHandler));

// POST /servers/:id/properties — Update server.properties
// A partial update: a key left out of the body keeps its current value. That
// includes toggles — the properties form sends every one explicitly, and an API
// client changing one key must not switch every boolean it omits off.
router.post('/servers/:id/properties', async (req, res) => {
    const id = req.params.id;
    const server = await loadServerOr404(req, res);
    if (!server) return;

    const body = req.body || {};
    // Checked before any restore-point backup starts, and never coerced to false.
    const badToggle = Object.keys(body).find(key =>
        PROPERTY_META[key]?.type === 'boolean' && ![true, false, 'true', 'false'].includes(body[key]));
    if (badToggle) {
        return res.status(400).json({ error: `${badToggle} must be true or false.` });
    }

    const applyProperties = async () => {
        const serverDir = path.join(SERVERS_DIR, id);
        const currentProps = parseServerProperties(serverDir);
        const updates = {};

        for (const key of Object.keys(currentProps)) {
            // `backup` is this endpoint's own flag, never a Minecraft property.
            if (key === 'backup' || body[key] === undefined) continue;
            updates[key] = String(body[key]);
        }

        // Game mode and difficulty are shown and taken as names; a server
        // before 1.14 is written the numbers it reads
        updateServerProperties(serverDir, updates, { version: server.version });
        await syncServerConfig(id);

        const changed = Object.keys(updates).filter(key => updates[key] !== currentProps[key]);
        if (changed.length > 0) {
            log('info', `Server "${server.name}" properties updated: ${changed.join(', ')}.`);
        }
        return {};
    };

    // Warn, as /edit does, when this moves the server onto a port (or an
    // address) that shares one with another server. Only keys already in the
    // file are written, so only those can change anything.
    const fileProps = parseServerProperties(path.join(SERVERS_DIR, id));
    const sent = (key) => (key in fileProps && body[key] !== undefined ? String(body[key]).trim() : fileProps[key] || '');
    const newPort = parseInt(sent('server-port'), 10);
    const warnings = newPort && (sent('server-port') !== (fileProps['server-port'] || '') || sent('server-ip') !== (fileProps['server-ip'] || ''))
        ? await portClashWarnings(newPort, { excludeId: id, serverIp: sent('server-ip') })
        : [];

    // As with /edit: a backup only rolls the change back if it predates it.
    if (req.body?.backup === true || req.body?.backup === 'true') {
        return runWithRestorePoint({
            req, res, server,
            label: 'Pre-properties backup',
            operation: 'settings-save',
            apply: applyProperties,
            warnings
        });
    }

    await applyProperties();
    res.json({ success: true, warnings });
});

// Where ServerProcess writes the console log for a server.
function consolePathFor(server) {
    return path.join(path.resolve(SERVERS_DIR, server.id), 'logs', 'craftbox-console.log');
}

// Resolve a caller-supplied path against a server's directory.
// Returns null once a response has been sent — the caller must `return`.
function resolveServerPath(req, res, server, rawPath) {
    const serverDir = path.resolve(SERVERS_DIR, server.id);
    const targetPath = path.resolve(serverDir, rawPath || '');
    if (!isPathInside(serverDir, targetPath)) {
        res.status(403).json({ error: 'Access denied.' });
        return null;
    }
    return { serverDir, targetPath };
}

// A directory relative to the server root with '/' separators ('' for the
// root itself) — the form the files page addresses directories by, so a
// content-changed broadcast can be matched to the page showing that directory.
function relativeDir(serverDir, absDir) {
    return path.relative(serverDir, absDir).split(path.sep).filter(Boolean).join('/');
}

// GET /servers/:id/files?path= — List a directory inside the server.
router.get('/servers/:id/files', async (req, res) => {
    try {
        const server = await loadServerOr404(req, res);
        if (!server) return;

        const resolved = resolveServerPath(req, res, server, req.query.path);
        if (!resolved) return;
        const { targetPath } = resolved;

        if (!fs.existsSync(targetPath) || !fs.statSync(targetPath).isDirectory()) {
            return res.status(404).json({ error: 'Directory not found.' });
        }

        res.json({ path: String(req.query.path || ''), files: listDirectory(targetPath) });
    } catch (err) {
        log('error', `Failed to list files for ${req.params.id}: ${err.message}`);
        res.status(500).json({ error: 'Failed to list files.' });
    }
});

// GET /servers/:id/file?path=[&offset=&limit=|&tail=] — Read a text file.
//
// Binary files are refused here and must be fetched from /download instead;
// this mirrors what the file editor will open (see utils/fileBrowser).
//
// Unlike /download this works while the server is running, which makes it the
// way to read a log or an append-only feed a plugin is still writing to. Such
// a file has no bound worth trusting, so a whole-file read is capped and
// callers past the cap ask for a byte window instead.
router.get('/servers/:id/file', async (req, res) => {
    try {
        const server = await loadServerOr404(req, res);
        if (!server) return;

        if (!req.query.path) return res.status(400).json({ error: 'No path specified.' });

        const resolved = resolveServerPath(req, res, server, req.query.path);
        if (!resolved) return;
        const { targetPath } = resolved;

        if (!fs.existsSync(targetPath) || fs.statSync(targetPath).isDirectory()) {
            return res.status(404).json({ error: 'File not found.' });
        }
        if (!isEditableFile(targetPath)) {
            return res.status(400).json({ error: 'This file is not text and cannot be read as text. Use /download instead.' });
        }

        const readWindow = parseReadWindow(req.query);
        if (readWindow.error) return res.status(400).json({ error: readWindow.error });

        const stat = fs.statSync(targetPath);
        if (!readWindow.windowed && stat.size > MAX_TEXT_BYTES) {
            return res.status(413).json({
                error: `File is ${formatSize(stat.size)}, over the ${formatSize(MAX_TEXT_BYTES)} whole-file limit. `
                    + 'Read part of it with ?tail= or ?offset=&limit= (bytes).',
                size: stat.size,
                maxBytes: MAX_TEXT_BYTES
            });
        }

        const read = readTextWindow(targetPath, readWindow);
        res.json({
            file: {
                name: path.basename(targetPath),
                path: String(req.query.path),
                size: read.size,
                modifiedISO: stat.mtime.toISOString(),
                offset: read.offset,
                length: read.length,
                truncated: read.truncated,
                content: read.content
            }
        });
    } catch (err) {
        log('error', `Failed to read file for ${req.params.id}: ${err.message}`);
        res.status(500).json({ error: 'Failed to read file.' });
    }
});

// GET /servers/:id/download?path= — Stream any single file, text or binary.
// Requires the server stopped: a running server holds handles on world data and
// jars, and on Windows reading them fails with EBUSY mid-stream.
router.get('/servers/:id/download', async (req, res) => {
    const server = await loadServerOr404(req, res);
    if (!server) return;

    const serverManager = req.app.get('serverManager');
    const fileName = req.query.path ? path.basename(String(req.query.path)) : 'file';
    const reporter = new DownloadReporter({
        req, serverManager, serverId: server.id, label: fileName
    });
    const reject = (status, error) => {
        reporter.failed(error);
        res.status(status).json({ error });
    };

    const liveState = serverManager.getState(server);
    if (liveState === STATES.PROVISIONING) {
        return reject(409, 'Wait for the server to finish provisioning.');
    }
    if (!['stopped', 'crashed'].includes(liveState)) {
        return reject(409, 'Stop the server before downloading files.');
    }

    if (!req.query.path) return reject(400, 'No path specified.');

    const resolved = resolveServerPath(req, res, server, req.query.path);
    if (!resolved) return reporter.failed('Access denied.');
    const { targetPath } = resolved;

    if (!fs.existsSync(targetPath) || fs.statSync(targetPath).isDirectory()) {
        return reject(404, 'File not found.');
    }

    sendFileDownload(res, targetPath, {
        filename: path.basename(targetPath),
        reporter,
        onError: (err) => {
            if (err.code === 'EBUSY') {
                reject(409, 'File is currently in use by the server. Try again later or stop the server first.');
            } else {
                reject(500, 'Failed to download file.');
            }
        }
    });
});

// ── File management ─────────────────────────────────────────────────────────
// Creating things (upload, mkdir) works in any state, matching /edit-file,
// which already writes into a running server's directory. Delete and rename
// are gated on a stopped server: they are the destructive pair, and a running
// server holds open handles on world data and jars.

// No extension filter and no size cap. This is a general file manager, and an
// authenticated user can already edit any text file and download the whole
// directory — an allowlist here would be theatre rather than a boundary.
// Files stream to disk, so size is bounded by disk space, not memory.
const fileUpload = multer({ dest: os.tmpdir(), defParamCharset: 'utf8' });

// Returns false once a response has been sent — the caller must `return`.
function requireStoppedForFiles(req, res, server, verb) {
    const liveState = req.app.get('serverManager').getState(server);
    if (liveState === STATES.PROVISIONING) {
        res.status(409).json({ error: 'Wait for the server to finish provisioning.' });
        return false;
    }
    if (!['stopped', 'crashed'].includes(liveState)) {
        res.status(409).json({ error: `Stop the server before ${verb} files.` });
        return false;
    }
    return true;
}

// The files a running server holds open: its jar, its world folders, its logs,
// and the mods/plugins the JVM has loaded. Overwriting one of these mid-session
// is what corrupts a live server — and on Linux the write SUCCEEDS silently
// rather than failing with EBUSY the way it does on Windows, so the state has
// to be checked up front instead of waiting for copyFileSync to throw.
//
// Reading server.properties per request is cheap next to the upload itself, and
// level-name can change under us, so it is resolved fresh rather than cached.
function heldOpenTargets(server, serverDir) {
    const level = readLevelName(serverDir);
    const dirs = ['logs', level, `${level}_nether`, `${level}_the_end`];
    const content = getContentType(server.serverType);
    if (content) dirs.push(content.folder);

    return {
        files: [path.resolve(serverDir, server.jarFile || 'server.jar')],
        dirs: dirs.map(d => path.join(serverDir, d)).filter(d => fs.existsSync(d))
    };
}

function isHeldOpen(targets, destPath) {
    const resolved = path.resolve(destPath);
    return targets.files.includes(resolved)
        // A folder can be reached under another name through a link
        || targets.dirs.some(dir => leadsInside(dir, resolved));
}

// Craftbox mirrors a few server.properties / eula.txt values in the database,
// so touching either from the file manager has to re-sync them exactly as
// /edit-file does, or the panel keeps reporting the old port and EULA state.
async function syncIfConfigFile(serverId, serverDir, ...targets) {
    const touched = targets.some(p => p
        && path.dirname(p) === serverDir
        && ['server.properties', 'eula.txt'].includes(path.basename(p)));
    if (touched) await syncServerConfig(serverId);
}

// Shared by the multipart and DGUP paths, as uploadPluginsHandler is.
const uploadFilesHandler = async (req, res) => {
    const server = await loadServerOr404(req, res);
    if (!server) {
        cleanupTempFiles(req.files);
        return;
    }

    const resolved = resolveServerPath(req, res, server, req.body.path);
    if (!resolved) {
        cleanupTempFiles(req.files);
        return;
    }
    const { serverDir, targetPath: targetDir } = resolved;

    if (!fs.existsSync(targetDir) || !fs.statSync(targetDir).isDirectory()) {
        cleanupTempFiles(req.files);
        return res.status(404).json({ error: 'Directory not found.' });
    }

    if (!req.files || req.files.length === 0) {
        return res.status(400).json({ error: 'No files uploaded.' });
    }

    // Uploading stays allowed while a server runs (see the note above
    // requireStoppedForFiles) — but replacing a file it currently holds open
    // does not. New files are unaffected: nothing can be holding a handle on a
    // name that isn't there yet.
    const liveState = req.app.get('serverManager').getState(server);
    const heldOpen = ['stopped', 'crashed'].includes(liveState)
        ? null
        : heldOpenTargets(server, serverDir);

    const uploaded = [];
    const rejected = [];
    let replaced = 0;

    try {
        for (const file of req.files) {
            const safeName = safeEntryName(file.originalname);
            if (!safeName) {
                rejected.push({ name: file.originalname, reason: 'invalid filename' });
                continue;
            }

            const destPath = path.join(targetDir, safeName);
            // Catches a name that survived sanitising but resolves outside the
            // directory anyway — most plausibly an existing symlink at destPath.
            if (!isPathInside(targetDir, destPath)) {
                rejected.push({ name: safeName, reason: 'invalid path' });
                continue;
            }

            let existing = null;
            try { existing = fs.statSync(destPath); } catch { /* nothing there yet */ }
            if (existing && existing.isDirectory()) {
                rejected.push({ name: safeName, reason: 'a folder with that name already exists' });
                continue;
            }

            if (existing && heldOpen && isHeldOpen(heldOpen, destPath)) {
                rejected.push({ name: safeName, reason: 'file is in use by the server' });
                continue;
            }

            try {
                fs.copyFileSync(file.path, destPath);
            } catch (err) {
                // Backstop for anything the check above doesn't know to expect:
                // on Windows a held-open file fails here rather than silently
                // winning. One bad file shouldn't sink the batch, so report it
                // like any other rejection.
                rejected.push({
                    name: safeName,
                    reason: ['EBUSY', 'EPERM', 'EACCES'].includes(err.code)
                        ? 'file is in use by the server'
                        : 'could not be written'
                });
                continue;
            }

            if (existing) replaced++;
            uploaded.push(safeName);
        }
    } finally {
        cleanupTempFiles(req.files);
    }

    if (uploaded.length > 0) {
        log('info', `Uploaded ${uploaded.length} file(s) to "${req.body.path || '/'}" `
            + `on server ${server.name} (${server.id})`);
        await syncIfConfigFile(server.id, serverDir, ...uploaded.map(n => path.join(targetDir, n)));
        notifyContentChanged(req, server.id, 'files', { path: relativeDir(serverDir, targetDir) });
    }

    res.json({ success: true, count: uploaded.length, uploaded, replaced, rejected });
};

// POST /servers/:id/files/upload — Upload file(s) into a directory.
// The `path` body field picks the destination (omitted = server root). On the
// multipart path it must precede the files in the stream, or multer will not
// have parsed it by the time the handler runs.
router.post('/servers/:id/files/upload', multerShim(fileUpload.any()), uploadFilesHandler);

// POST /servers/:id/files/upload/{init,chunk,complete,cancel} — DGUP chunked
// upload for files too large for a single request (e.g. behind Cloudflare
// Tunnel's 100 MB body cap). complete() runs uploadFilesHandler unchanged.
router.use('/servers/:id/files/upload', createDgupRouter({
    routeKey: 'files',
    field: 'files',
    fileMode: 'array',
    maxBytes: Infinity,
    ext: null,                              // any file type, as above
    mimetype: 'application/octet-stream',
    // The destination directory rides on `complete`, not `init` (see the
    // `fields` option in public/js/dgup.js), so the server's existence is the
    // only thing there is to preflight here.
    validate: async (req) => {
        const server = await findServer(req.params.id);
        if (!server) return { status: 404, error: 'Server not found.' };
        return null;
    }
}, uploadFilesHandler));

// POST /servers/:id/files/delete — Delete a file, or a directory and its contents.
router.post('/servers/:id/files/delete', async (req, res) => {
    const server = await loadServerOr404(req, res);
    if (!server) return;
    if (!requireStoppedForFiles(req, res, server, 'deleting')) return;

    if (!req.body.path) return res.status(400).json({ error: 'No path specified.' });

    const serverDir = path.resolve(SERVERS_DIR, server.id);
    const targetPath = path.resolve(serverDir, req.body.path);
    if (targetPath === serverDir) {
        return res.status(400).json({ error: 'The server directory itself cannot be deleted.' });
    }
    if (!isEntryInside(serverDir, targetPath)) return res.status(403).json({ error: 'Access denied.' });

    // lstat, not stat: a symlink should be unlinked, not followed and emptied.
    let stat;
    try {
        stat = fs.lstatSync(targetPath);
    } catch {
        return res.status(404).json({ error: 'File not found.' });
    }

    try {
        if (stat.isDirectory()) {
            fs.rmSync(targetPath, { recursive: true, force: true });
        } else {
            fs.unlinkSync(targetPath);
        }
    } catch (err) {
        if (['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY'].includes(err.code)) {
            return res.status(409).json({ error: 'File is currently in use by the server. Try again later or stop the server first.' });
        }
        log('error', `Failed to delete ${req.body.path}: ${err.message}`);
        return res.status(500).json({ error: 'Failed to delete file.' });
    }

    log('info', `Deleted ${stat.isDirectory() ? 'folder' : 'file'} "${req.body.path}" `
        + `from server ${server.name} (${server.id})`);
    await syncIfConfigFile(server.id, serverDir, targetPath);
    notifyContentChanged(req, server.id, 'files', { path: relativeDir(serverDir, path.dirname(targetPath)) });
    res.json({ success: true });
});

// POST /servers/:id/files/rename — Rename a file or directory in place.
router.post('/servers/:id/files/rename', async (req, res) => {
    const server = await loadServerOr404(req, res);
    if (!server) return;
    if (!requireStoppedForFiles(req, res, server, 'renaming')) return;

    if (!req.body.path) return res.status(400).json({ error: 'No path specified.' });

    const nameError = newNameError(req.body.newName);
    if (nameError) return res.status(400).json({ error: nameError });
    const newName = safeEntryName(req.body.newName);
    if (!newName) return res.status(400).json({ error: 'Invalid name.' });

    const resolved = resolveServerPath(req, res, server, req.body.path);
    if (!resolved) return;
    const { serverDir, targetPath } = resolved;

    if (targetPath === serverDir) {
        return res.status(400).json({ error: 'The server directory itself cannot be renamed.' });
    }
    if (!fs.existsSync(targetPath)) return res.status(404).json({ error: 'File not found.' });

    const destPath = path.join(path.dirname(targetPath), newName);
    if (!isPathInside(serverDir, destPath)) {
        return res.status(403).json({ error: 'Access denied.' });
    }

    // Changing only the case is a legitimate rename, but on a case-insensitive
    // filesystem the destination "already exists" — it is the source.
    const caseOnly = destPath.toLowerCase() === targetPath.toLowerCase();
    if (!caseOnly && fs.existsSync(destPath)) {
        return res.status(409).json({ error: 'Something with that name already exists here.' });
    }

    try {
        fs.renameSync(targetPath, destPath);
    } catch (err) {
        if (['EBUSY', 'EPERM', 'EACCES'].includes(err.code)) {
            return res.status(409).json({ error: 'File is currently in use by the server. Try again later or stop the server first.' });
        }
        log('error', `Failed to rename ${req.body.path}: ${err.message}`);
        return res.status(500).json({ error: 'Failed to rename file.' });
    }

    log('info', `Renamed "${req.body.path}" to "${newName}" on server ${server.name} (${server.id})`);
    await syncIfConfigFile(server.id, serverDir, targetPath, destPath);
    notifyContentChanged(req, server.id, 'files', { path: relativeDir(serverDir, path.dirname(targetPath)) });
    res.json({ success: true, name: newName });
});

// POST /servers/:id/files/mkdir — Create a directory.
router.post('/servers/:id/files/mkdir', async (req, res) => {
    const server = await loadServerOr404(req, res);
    if (!server) return;

    const nameError = newNameError(req.body.name);
    if (nameError) return res.status(400).json({ error: nameError });
    const name = safeEntryName(req.body.name);
    if (!name) return res.status(400).json({ error: 'Invalid folder name.' });

    const resolved = resolveServerPath(req, res, server, req.body.path);
    if (!resolved) return;
    const { serverDir, targetPath: parentDir } = resolved;

    if (!fs.existsSync(parentDir) || !fs.statSync(parentDir).isDirectory()) {
        return res.status(404).json({ error: 'Directory not found.' });
    }

    const destPath = path.join(parentDir, name);
    if (!isPathInside(parentDir, destPath)) {
        return res.status(403).json({ error: 'Access denied.' });
    }
    if (fs.existsSync(destPath)) {
        return res.status(409).json({ error: 'Something with that name already exists here.' });
    }

    try {
        fs.mkdirSync(destPath);
    } catch (err) {
        log('error', `Failed to create folder ${name}: ${err.message}`);
        return res.status(500).json({ error: 'Failed to create folder.' });
    }

    log('info', `Created folder "${name}" in "${req.body.path || '/'}" `
        + `on server ${server.name} (${server.id})`);
    notifyContentChanged(req, server.id, 'files', { path: relativeDir(serverDir, parentDir) });
    res.json({ success: true, name });
});

// POST /servers/:id/files/mkfile — Create an empty file.
//
// Ungated like mkdir: a name that isn't on disk yet cannot be one the running
// server is holding open. No extension check either — the file manager already
// takes any file by upload, and the panel decides editable-vs-downloadable when
// it lists the directory.
router.post('/servers/:id/files/mkfile', async (req, res) => {
    const server = await loadServerOr404(req, res);
    if (!server) return;

    const nameError = newNameError(req.body.name);
    if (nameError) return res.status(400).json({ error: nameError });
    const name = safeEntryName(req.body.name);
    if (!name) return res.status(400).json({ error: 'Invalid file name.' });

    const resolved = resolveServerPath(req, res, server, req.body.path);
    if (!resolved) return;
    const { serverDir, targetPath: parentDir } = resolved;

    if (!fs.existsSync(parentDir) || !fs.statSync(parentDir).isDirectory()) {
        return res.status(404).json({ error: 'Directory not found.' });
    }

    const destPath = path.join(parentDir, name);
    if (!isPathInside(parentDir, destPath)) {
        return res.status(403).json({ error: 'Access denied.' });
    }
    if (fs.existsSync(destPath)) {
        return res.status(409).json({ error: 'Something with that name already exists here.' });
    }

    try {
        // 'wx' rather than a plain write: creating a file must never truncate
        // an existing one, including one that appeared since the check above.
        fs.writeFileSync(destPath, '', { flag: 'wx' });
    } catch (err) {
        if (err.code === 'EEXIST') {
            return res.status(409).json({ error: 'Something with that name already exists here.' });
        }
        log('error', `Failed to create file ${name}: ${err.message}`);
        return res.status(500).json({ error: 'Failed to create file.' });
    }

    log('info', `Created file "${name}" in "${req.body.path || '/'}" `
        + `on server ${server.name} (${server.id})`);
    // An empty server.properties / eula.txt created in the root has to re-sync
    // the mirrored database fields, exactly as uploading or deleting one does.
    await syncIfConfigFile(server.id, serverDir, destPath);
    notifyContentChanged(req, server.id, 'files', { path: relativeDir(serverDir, parentDir) });
    res.json({ success: true, name });
});

// GET /servers/:id/console?limit=&source= — Read recent console output.
//
// The WebSocket is the live feed but rejects bearer tokens, so this is how an
// API-key client reads the console. Two sources, because they differ:
//   file   — <serverDir>/logs/craftbox-console.log. Durable and timestamped;
//            survives a panel restart. The default.
//   memory — the live process buffer. Shorter, untimestamped, lost whenever the
//            process object is rebuilt, but it holds the few `[Craftbox] ...`
//            lines emitted after the log stream closes on exit.
// `auto` (the default) prefers the file and falls back to memory when a server
// has never been started on this install.
router.get('/servers/:id/console', async (req, res) => {
    try {
        const server = await loadServerOr404(req, res);
        if (!server) return;

        // `|| 200` here would have turned an explicit limit=0 into the default
        // instead of clamping it to 1, so only a missing/unparseable value
        // falls back — every parsed number goes through the clamp.
        const rawLimit = parseInt(req.query.limit, 10);
        const limit = Math.min(Math.max(Number.isNaN(rawLimit) ? 200 : rawLimit, 1), 1000);
        const source = String(req.query.source || 'auto').toLowerCase();
        if (!['auto', 'file', 'memory'].includes(source)) {
            return res.status(400).json({ error: 'source must be one of: auto, file, memory.' });
        }

        const proc = req.app.get('serverManager')?.getProcess(server.id);
        const logPath = consolePathFor(server);
        const hasLog = fs.existsSync(logPath);

        // Memory when asked for it, or when auto has nothing on disk to read.
        if (source === 'memory' || (source === 'auto' && !hasLog)) {
            const buffered = proc?.lastLines || [];
            return res.json({
                source: 'memory',
                truncated: buffered.length > limit,
                lines: buffered.slice(-limit).map(line => ({ timestamp: null, line }))
            });
        }

        // source === 'file' with nothing written yet is an empty log, not an error.
        if (!hasLog) return res.json({ source: 'file', truncated: false, lines: [] });

        const { lines, truncated } = readConsoleTail(logPath, limit);
        res.json({ source: 'file', truncated, lines });
    } catch (err) {
        log('error', `Failed to read console for ${req.params.id}: ${err.message}`);
        res.status(500).json({ error: 'Failed to read console output.' });
    }
});

// GET /servers/:id/export — Server transfer archive (.cbx): server files and
// Craftbox settings always, backups and event history when requested.
// Importable on another instance via POST /servers/import.
router.get('/servers/:id/export', async (req, res) => {
    const server = await loadServerOr404(req, res);
    if (!server) return;

    const serverManager = req.app.get('serverManager');
    const reporter = new DownloadReporter({
        req, serverManager, serverId: server.id, label: 'server export'
    });
    const refuse = (status, error) => {
        reporter.failed(error);
        res.status(status).json({ error });
    };

    const liveState = serverManager.getState(server);
    if (liveState === STATES.PROVISIONING) {
        return refuse(409, 'Wait for the server to finish provisioning.');
    }
    if (!['stopped', 'crashed'].includes(liveState)) {
        return refuse(409, 'Stop the server before exporting.');
    }

    const serverDir = path.join(SERVERS_DIR, server.id);
    if (!fs.existsSync(serverDir)) return refuse(404, 'Server directory not found.');

    const includeBackups = req.query.backups === 'true';
    const includeEvents = req.query.events === 'true';

    // Hold the backup lock while the archive is packed so a scheduled backup
    // can't write a partial zip into it. Released the moment packing ends —
    // the client's download no longer keeps a scheduled backup waiting.
    let lockHeld = false;
    if (includeBackups) {
        if (!tryAcquireBackupLock(server.id)) {
            return refuse(409, 'A backup is currently in progress. Try again when it completes.');
        }
        lockHeld = true;
    }
    const releaseLock = () => {
        if (lockHeld) {
            releaseBackupLock(server.id);
            lockHeld = false;
        }
    };

    try {
        const backups = includeBackups ? await listBackups(server.id) : [];
        let events = [];
        if (includeEvents) {
            events = await getEvents(server.id, { limit: Infinity });
        }
        const modEnv = await getModEnvMap(server.id);

        const manifest = {
            format: 'craftbox-server-export',
            formatVersion: 1,
            exportedAt: new Date().toISOString(),
            craftboxVersion: require('../../../package.json').version,
            server,
            // A group's color lives in its own record keyed by name, not on the
            // server, so the archive has to carry it separately or the group
            // arrives on the far side wearing the default. A new manifest field
            // needs no formatVersion bump: older importers ignore keys they do
            // not know, and only unexpected *files* are rejected on import.
            groupColor: await getStoredGroupColor(server.group),
            includes: { backups: includeBackups, events: includeEvents },
            backupCount: backups.length,
            eventCount: events.length
        };

        const safeName = server.name.replace(/[^a-zA-Z0-9_-]/g, '_');

        // Sized before packing so a doomed export fails with a legible 507
        // rather than filling the staging disk, and so the progress report has
        // a denominator to count towards.
        const plan = await planServerArchive(serverDir, { action: 'exported' });
        let estimatedBytes = plan.bytes;
        if (includeBackups) {
            estimatedBytes += backups.reduce((sum, b) => sum + (Number(b.size) || 0), 0);
        }

        log('info', `Exporting server "${server.name}" (${server.id}), backups: ${includeBackups} (${backups.length}), events: ${includeEvents} (${events.length})`);

        // A .cbx transfer archive is a zip container with a Craftbox manifest at
        // its root. The dedicated media type stops browsers from "correcting"
        // the extension back to .zip on download.
        const sent = await sendArchiveDownload(req, res, {
            filename: `${safeName}.cbx`,
            contentType: 'application/x-craftbox-export+zip',
            estimatedBytes,
            reporter,
            describe: `Export of "${server.name}" (${server.id})`,
            onPacked: releaseLock,
            build(archive) {
                archive.append(JSON.stringify(manifest, null, 2), { name: 'craftbox-manifest.json' });
                archive.append(JSON.stringify(modEnv, null, 2), { name: 'modenv.json' });
                addServerFiles(archive, plan, 'server/');

                if (includeBackups) {
                    archive.append(JSON.stringify(backups, null, 2), { name: 'backups.json' });
                    for (const b of backups) {
                        try {
                            const zipPath = resolveBackupPath(server.id, b.filename);
                            if (fs.existsSync(zipPath)) {
                                archive.file(zipPath, { name: `backups/${b.filename}` });
                            }
                        } catch { /* skip backups with invalid filenames */ }
                    }
                }
                if (includeEvents) {
                    archive.append(JSON.stringify(events, null, 2), { name: 'events.json' });
                }
            }
        });
        releaseLock();

        if (res.writableFinished) {
            log('info', `Export of "${server.name}" (${server.id}) completed, ${formatSize(sent)} sent`);
        }
    } catch (err) {
        releaseLock();
        log('error', `Export failed for ${server.name}: ${err.message}`);
        reporter.failed(err.message);
        if (!res.headersSent) {
            res.status(err.status || 500).json({ error: err.status ? err.message : 'Export failed.' });
        }
    }
});

// POST /servers/:id/edit-file — Save a text file in the server directory
router.post('/servers/:id/edit-file', async (req, res) => {
    const id = req.params.id;
    const server = await loadServerOr404(req, res);
    if (!server) return;

    const filePath = req.body.filePath;
    if (!filePath) {
        return res.status(400).json({ error: 'No file path specified.' });
    }

    const serverDir = path.resolve(SERVERS_DIR, id);
    const targetPath = path.resolve(serverDir, filePath);

    if (!isPathInside(serverDir, targetPath)) {
        return res.status(403).json({ error: 'Access denied.' });
    }

    if (!isEditableFile(targetPath)) {
        return res.status(400).json({ error: 'This file is not text and cannot be edited.' });
    }

    try {
        const content = req.body.content || '';
        if (Buffer.byteLength(content, 'utf8') > MAX_TEXT_BYTES) return sendTooLarge(res);
        if (!await survivesEditing(targetPath)) {
            return res.status(400).json({ error: 'This file is not text and cannot be edited.' });
        }

        fs.writeFileSync(targetPath, content, 'utf8');
        log('info', `File edited: ${filePath} on server ${server.name} (${id})`);

        const editedFile = path.basename(targetPath);
        if (editedFile === 'server.properties' || editedFile === 'eula.txt') {
            await syncServerConfig(id);
        }

        // Size and modified time moved, which a files page on this directory shows.
        notifyContentChanged(req, id, 'files', { path: relativeDir(serverDir, path.dirname(targetPath)) });
        res.json({ success: true, file: path.basename(targetPath) });
    } catch (err) {
        log('error', `Failed to save file ${filePath}: ${err.message}`);
        res.status(500).json({ error: `Failed to save file: ${err.message}` });
    }
});

module.exports = router;
