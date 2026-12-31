const express = require('express');
const fs = require('fs');
const router = express.Router();
const { DownloadReporter, sendFileDownload } = require('../../utils/download');
const { backupsDb } = require('../../db');
const { findServer } = require('../../utils/findServer');
const { isUuid } = require('../../utils/uuid');
const { log } = require('../../utils/log');
const { logEvent } = require('../../utils/eventLogger');
const {
    runBackupJob,
    planBackup,
    checkRestore,
    restoreBackup,
    deleteBackup,
    listBackups,
    applyRetention,
    formatSize,
    tryAcquireBackupLock,
    releaseBackupLock,
    resolveBackupPath
} = require('../../mc/BackupManager');
const { STATES } = require('../../mc/stateMachine');
const { syncServerConfig } = require('../../mc/syncServerConfig');
const { notifyContentChanged } = require('../../utils/liveUpdates');

// Refuse with the reason: a state conflict or a full disk is no server fault
function refuseSetup(res, err, what) {
    if (res.headersSent) return;
    res.status(err.status || 500).json({ error: err.status ? err.message : `${what} failed: ${err.message}` });
}

async function getServerWithState(req) {
    const id = req.params.id;
    const server = await findServer(id);
    if (!server) return null;
    const serverManager = req.app.get('serverManager');
    if (serverManager) {
        const proc = serverManager.getProcess(id);
        if (proc) server.state = proc.state;
    }
    return server;
}

// GET /servers/:id/backups — List backups
router.get('/servers/:id/backups', async (req, res) => {
    const server = await getServerWithState(req);
    if (!server) return res.status(404).json({ error: 'Server not found.' });

    const backups = await listBackups(server.id);
    const backupsFormatted = backups.map(b => ({
        ...b,
        sizeFormatted: formatSize(b.size)
    }));

    res.json({ backups: backupsFormatted });
});

// GET /servers/:id/backups/:backupId/download — Stream a backup archive.
router.get('/servers/:id/backups/:backupId/download', async (req, res) => {
    const server = await getServerWithState(req);
    const reporter = new DownloadReporter({
        req,
        serverManager: req.app.get('serverManager'),
        serverId: server ? server.id : req.params.id,
        label: 'backup archive'
    });
    const reject = (status, error) => {
        reporter.failed(error);
        res.status(status).json({ error });
    };

    if (!isUuid(req.params.backupId)) return reject(400, 'Invalid backup ID.');
    if (!server) return reject(404, 'Server not found.');

    // Check ownership, not just existence — a backup id from another server
    // must not be readable through this server's route.
    const backup = await backupsDb.get(`backup_${req.params.backupId}`);
    if (!backup || backup.serverId !== server.id) {
        return reject(404, 'Backup not found.');
    }

    let zipPath;
    try {
        zipPath = resolveBackupPath(server.id, backup.filename);
    } catch {
        return reject(403, 'Access denied.');
    }
    if (!fs.existsSync(zipPath)) {
        return reject(404, 'Backup file not found on disk.');
    }

    const safeName = server.name.replace(/[^a-zA-Z0-9_-]/g, '_');
    const safeFilename = backup.filename.replace(/[^a-zA-Z0-9._-]/g, '_');

    // Size comes off the file rather than the record: a backup whose zip was
    // replaced or truncated on disk would otherwise advertise a Content-Length
    // the body never matches, and the browser reports a corrupt download.
    sendFileDownload(res, zipPath, {
        filename: `${safeName}_backup_${safeFilename}`,
        contentType: 'application/zip',
        reporter,
        onError: (err) => {
            log('error', `Backup download error: ${err.message}`);
            reject(500, 'Download failed.');
        }
    });
});

// POST /servers/:id/backups — Kick off a manual backup. Returns 202 immediately;
// completion (or failure) is reported via the per-server WebSocket as
// { type: 'operation', operation: 'backup', status: 'complete'|'failed', ... }.
router.post('/servers/:id/backups', async (req, res) => {
    const server = await getServerWithState(req);
    if (!server) return res.status(404).json({ error: 'Server not found.' });

    const serverManager = req.app.get('serverManager');
    const stopFirst = req.body?.stopFirst === 'true' || req.body?.stopFirst === true;
    const startAfter = req.body?.startAfter === 'true' || req.body?.startAfter === true;
    const initiatedBy = req.user.username;
    let backupName = (req.body?.name && String(req.body.name).trim()) || 'Manual Backup';
    if (backupName.length > 50 || !/^[A-Za-z0-9 _\-]+$/.test(backupName)) {
        backupName = 'Manual Backup';
    }

    // getServerWithState already overlaid the live state, so read it from the
    // record rather than from `proc` — a provisioning server normally has no
    // process yet, and a `proc &&` guard would wave it straight through.
    if (server.state === STATES.PROVISIONING) {
        return res.status(409).json({ error: 'Wait for the server to finish provisioning.' });
    }

    // stopFirst deliberately does not bypass the provisioning check above: it
    // means "stop a running server for me", not "interrupt whatever is going on".
    if (![STATES.STOPPED, STATES.CRASHED].includes(server.state) && !stopFirst) {
        return res.status(409).json({ error: 'Server must be stopped to create a backup.' });
    }

    // Atomically claim the backup lock so a concurrent request cannot also start.
    if (!tryAcquireBackupLock(server.id)) {
        return res.status(409).json({ error: 'A backup is already in progress for this server.' });
    }

    let lockOwnedByRoute = true;
    try {
        // Before the server is stopped, so a backup that can't be made changes nothing
        await planBackup(server.id);

        // Checking the files can take a while, so the server may have started since
        const { state } = await getServerWithState(req) || server;
        if (state === STATES.RUNNING || state === STATES.STARTING) {
            if (!stopFirst) throw Object.assign(new Error('Server must be stopped to create a backup.'), { status: 409 });
            await serverManager.stopServer(server.id, { initiatedBy });
            await serverManager.getProcess(server.id).waitForState(STATES.STOPPED, 60000);
        }

        await serverManager.setOperationalState(server.id, STATES.BACKING_UP);
        lockOwnedByRoute = false; // hand off to IIFE
        res.status(202).json({ success: true, status: 'started' });

        // Fire-and-forget: long backup work runs after the response is sent.
        (async () => {
            try {
                const backup = await runBackupJob(server.id, backupName, 'manual');

                const schedule = server.backupSchedule || {};
                await applyRetention(server.id, schedule.retentionCount || 0, schedule.retentionDays || 0);

                logEvent(server.id, 'backup_create', `Manual backup created (${formatSize(backup.size)})`, { initiatedBy }).catch(() => {});

                let warning = null;
                if (startAfter) {
                    try {
                        await serverManager.setOperationalState(server.id, STATES.STOPPED);
                        await serverManager.startServer(server.id, { initiatedBy });
                    } catch (err) {
                        log('error', `Failed to start server after backup: ${err.message}`);
                        warning = 'Backup created, but server failed to start: ' + err.message;
                    }
                } else {
                    await serverManager.setOperationalState(server.id, STATES.STOPPED);
                }

                serverManager.broadcastOperation(server.id, 'backup', 'complete', {
                    backup: { ...backup, sizeFormatted: formatSize(backup.size) },
                    warning
                });
            } catch (err) {
                log('error', `Backup creation failed for ${server.name}: ${err.message}`);
                logEvent(server.id, 'backup_create_fail', `Manual backup failed: ${err.message}`, { initiatedBy }).catch(() => {});
                try {
                    await serverManager.setOperationalState(server.id, STATES.STOPPED);
                } catch (_) {}
                serverManager.broadcastOperation(server.id, 'backup', 'failed', err.message);
            }
        })();
    } catch (err) {
        if (lockOwnedByRoute) releaseBackupLock(server.id);
        log('error', `Backup setup failed for ${server.name}: ${err.message}`);
        refuseSetup(res, err, 'Backup');
    }
});

// POST /servers/:id/backups/:backupId/restore — Kick off a backup restore. Returns
// 202 immediately; completion is reported via the per-server WebSocket as
// { type: 'operation', operation: 'restore', status: 'complete'|'failed', ... }.
router.post('/servers/:id/backups/:backupId/restore', async (req, res) => {
    if (!isUuid(req.params.backupId)) {
        return res.status(400).json({ error: 'Invalid backup ID.' });
    }
    const server = await getServerWithState(req);
    if (!server) return res.status(404).json({ error: 'Server not found.' });

    const serverManager = req.app.get('serverManager');
    const startAfter = req.body?.startAfter === 'true' || req.body?.startAfter === true;
    const initiatedBy = req.user.username;
    const backupId = req.params.backupId;

    // Restoring over a directory that is still being assembled would race the
    // provisioning job and leave a half-built server behind.
    if (server.state === STATES.PROVISIONING) {
        return res.status(409).json({ error: 'Wait for the server to finish provisioning.' });
    }

    try {
        // Before the server is stopped, so a restore that doesn't fit changes
        // nothing. The job reports anything else that's wrong with the backup.
        await checkRestore(server.id, backupId).catch(err => { if (err.status) throw err; });

        const { state } = await getServerWithState(req) || server;
        if (state === STATES.RUNNING || state === STATES.STARTING) {
            await serverManager.stopServer(server.id, { initiatedBy });
            await serverManager.getProcess(server.id).waitForState(STATES.STOPPED, 60000);
        }

        await serverManager.setOperationalState(server.id, STATES.RESTORING);
        res.status(202).json({ success: true, status: 'started' });

        (async () => {
            try {
                const backup = await backupsDb.get(`backup_${backupId}`);
                const { warning: gaps } = await restoreBackup(server.id, backupId);
                await syncServerConfig(server.id);

                const restoreDetail = backup?.createdAt
                    ? `Restored from backup (${backup.createdAt})`
                    : 'Restored from backup';
                logEvent(server.id, 'backup_restore', restoreDetail, { initiatedBy }).catch(() => {});

                let warning = gaps;
                if (startAfter) {
                    try {
                        await serverManager.setOperationalState(server.id, STATES.STOPPED);
                        await serverManager.startServer(server.id, { initiatedBy });
                    } catch (err) {
                        log('error', `Failed to start server after restore: ${err.message}`);
                        warning = [gaps, 'Backup restored, but server failed to start: ' + err.message].filter(Boolean).join(' ');
                    }
                } else {
                    await serverManager.setOperationalState(server.id, STATES.STOPPED);
                }

                serverManager.broadcastOperation(server.id, 'restore', 'complete', { warning });
            } catch (err) {
                log('error', `Restore failed for ${server.name}: ${err.message}`);
                logEvent(server.id, 'backup_restore_fail', `Backup restore failed: ${err.message}`, { initiatedBy }).catch(() => {});
                try {
                    await serverManager.setOperationalState(server.id, STATES.STOPPED);
                } catch (_) {}
                serverManager.broadcastOperation(server.id, 'restore', 'failed', err.message);
            }
        })();
    } catch (err) {
        log('error', `Restore setup failed for ${server.name}: ${err.message}`);
        refuseSetup(res, err, 'Restore');
    }
});

// DELETE /servers/:id/backups/:backupId — Delete a backup
router.delete('/servers/:id/backups/:backupId', async (req, res) => {
    if (!isUuid(req.params.backupId)) {
        return res.status(400).json({ error: 'Invalid backup ID.' });
    }
    const server = await getServerWithState(req);
    if (!server) return res.status(404).json({ error: 'Server not found.' });

    try {
        await deleteBackup(server.id, req.params.backupId);
        logEvent(server.id, 'backup_delete', 'Backup deleted', { initiatedBy: req.user.username }).catch(() => {});
        notifyContentChanged(req, server.id, 'backups');
        res.json({ success: true });
    } catch (err) {
        log('error', `Backup delete failed: ${err.message}`);
        res.status(500).json({ error: `Delete failed: ${err.message}` });
    }
});

module.exports = router;
