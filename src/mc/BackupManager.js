const fs = require('fs');
const path = require('path');
const { ZipArchive } = require('archiver');
const StreamZip = require('node-stream-zip');
const { v4: uuidv4 } = require('uuid');
const { backupsDb, serversDb, BACKUPS_DIR, SERVERS_DIR } = require('../db');
const { findServer } = require('../utils/findServer');
const { log } = require('../utils/log');
const { formatSize } = require('../utils/formatSize');
const { planServerArchive } = require('../utils/serverCopy');
const {
    addServerFiles, assertFits, readServerEntries, extractServerEntries, planRestore, relinkServerFiles, describeGaps,
    describeRefused
} = require('../utils/serverArchive');

// Prevent concurrent backups for the same server
const activeLocks = new Map();

/**
 * Whether a backup is currently in progress for this server.
 */
function isBackupInProgress(serverId) {
    return activeLocks.has(serverId);
}

/**
 * Synchronously claim the backup lock. Returns true if claimed, false if already held.
 * Caller must call releaseBackupLock(serverId) when the backup work completes.
 */
function tryAcquireBackupLock(serverId) {
    if (activeLocks.has(serverId)) return false;
    activeLocks.set(serverId, true);
    return true;
}

/**
 * Release a previously claimed backup lock.
 */
function releaseBackupLock(serverId) {
    activeLocks.delete(serverId);
}

/**
 * Ensure the backup directory for a server exists.
 */
function ensureBackupDir(serverId) {
    const dir = path.join(BACKUPS_DIR, serverId);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
}

/**
 * Resolve and validate a backup zip path stays within the expected directory.
 */
function resolveBackupPath(serverId, filename) {
    const expectedBase = path.resolve(BACKUPS_DIR, serverId);
    const zipPath = path.resolve(BACKUPS_DIR, serverId, filename);
    if (!zipPath.startsWith(expectedBase + path.sep) && zipPath !== expectedBase) {
        throw new Error('Invalid backup filename.');
    }
    return zipPath;
}

/**
 * Generate a safe filename from an ISO timestamp.
 * Replaces colons with hyphens for Windows compatibility.
 */
function safeTimestamp() {
    return new Date().toISOString().replace(/:/g, '-').replace(/\.\d+Z$/, 'Z');
}

/**
 * Create a backup of the full server directory.
 * Acquires the per-server backup lock for the duration of the work.
 * @param {string} serverId
 * @param {string} name - Human-readable label
 * @param {'manual'|'scheduled'} type
 * @returns {Promise<object>} The backup record
 */
async function createBackup(serverId, name, type = 'manual') {
    if (!tryAcquireBackupLock(serverId)) {
        throw new Error('A backup is already in progress for this server.');
    }
    try {
        return await _doCreateBackup(serverId, name, type);
    } finally {
        releaseBackupLock(serverId);
    }
}

/**
 * Run the backup work assuming the lock has already been claimed by the caller
 * (via tryAcquireBackupLock). Releases the lock when done. Used by HTTP routes
 * that need to claim the lock synchronously before responding 202.
 * @param {string} serverId
 * @param {string} name
 * @param {'manual'|'scheduled'} type
 */
async function runBackupJob(serverId, name, type = 'manual') {
    if (!isBackupInProgress(serverId)) {
        throw new Error('runBackupJob called without an acquired lock.');
    }
    try {
        return await _doCreateBackup(serverId, name, type);
    } finally {
        releaseBackupLock(serverId);
    }
}

/**
 * Work out what a backup of the server holds. Changes nothing, so it can run
 * before a server is stopped. Throws, with a status, if the world can't be read
 * or the backup might not fit: it's only known to be smaller than the files.
 * @param {string} serverId
 */
async function planBackup(serverId) {
    const serverDir = path.join(SERVERS_DIR, serverId);
    if (!fs.existsSync(serverDir)) throw new Error('Server directory not found.');
    const plan = await planServerArchive(serverDir, { action: 'backed up' });
    assertFits(BACKUPS_DIR, plan.bytes, 'for this backup');
    return plan;
}

async function _doCreateBackup(serverId, name, type) {
    const server = await findServer(serverId);
    if (!server) throw new Error('Server not found.');

    const plan = await planBackup(serverId);

    const backupDir = ensureBackupDir(serverId);
    const timestamp = safeTimestamp();
    const filename = `${timestamp}_${type}.zip`;
    const zipPath = path.join(backupDir, filename);

    log('info', `[${server.name}] Creating ${type} backup: ${filename}`);

    await new Promise((resolve, reject) => {
        const output = fs.createWriteStream(zipPath);
        const archive = new ZipArchive({ zlib: { level: 5 } });

        let failure = null;
        const fail = (err) => {
            if (failure) return;
            failure = err;
            archive.abort();
            output.destroy();
        };
        // Windows can't delete the partial file until it's closed
        output.on('close', () => {
            if (!failure) return resolve();
            try { fs.unlinkSync(zipPath); } catch {}
            reject(failure);
        });
        output.on('error', fail);
        archive.on('error', fail);
        archive.on('warning', (err) => log('warn', `[${server.name}] Backup: ${err.message}`));

        archive.pipe(output);
        addServerFiles(archive, plan);

        // Embed server DB config so restores are exact
        archive.append(JSON.stringify(server, null, 2), { name: 'craftbox-config.json' });

        archive.finalize().catch(fail);
    });

    const stat = fs.statSync(zipPath);
    const id = uuidv4();

    const backup = {
        id,
        serverId,
        name: name || (type === 'manual' ? 'Manual Backup' : 'Scheduled Backup'),
        filename,
        size: stat.size,
        createdAt: new Date().toISOString(),
        type
    };

    await backupsDb.set(`backup_${id}`, backup);

    log('info', `[${server.name}] Backup created: ${filename} (${formatSize(stat.size)})`);
    return backup;
}

// Open a backup and work out what restoring it does, then hand both to `use`.
// Nothing has been changed if this throws before `use` is called.
async function withRestorePlan(serverId, backupId, use) {
    const backup = await backupsDb.get(`backup_${backupId}`);
    if (!backup || backup.serverId !== serverId) throw new Error('Backup not found.');

    const server = await findServer(serverId);
    if (!server) throw new Error('Server not found.');

    const zipPath = resolveBackupPath(serverId, backup.filename);
    if (!fs.existsSync(zipPath)) throw new Error('Backup file not found on disk.');

    const serverDir = path.join(SERVERS_DIR, serverId);

    // node-stream-zip streams entries from disk, so archive size is not limited
    // by process memory.
    const zip = new StreamZip.async({ file: zipPath });
    try {
        const entries = await readServerEntries(zip, serverDir);
        const plan = await planRestore(serverDir, entries);
        assertFits(SERVERS_DIR, plan.needed, 'to restore this backup', plan.freed);
        return await use({ backup, server, serverDir, zip, entries, plan });
    } finally {
        try { await zip.close(); } catch { /* ignore */ }
    }
}

/**
 * Check that a backup can be restored. Changes nothing, so it can run before a
 * server is stopped. Throws, with a status, if it doesn't fit.
 * @param {string} serverId
 * @param {string} backupId
 */
async function checkRestore(serverId, backupId) {
    await withRestorePlan(serverId, backupId, () => {});
}

/**
 * Restore a backup over the server directory.
 * The server MUST be stopped before calling this.
 *
 * A world that was linked from elsewhere comes back as a real folder. Its files
 * at the other end of the link are left alone.
 * @param {string} serverId
 * @param {string} backupId
 * @returns {Promise<{warning: string|null}>} What the backup didn't hold, if anything
 */
async function restoreBackup(serverId, backupId) {
    return withRestorePlan(serverId, backupId, async ({ backup, server, serverDir, zip, entries, plan }) => {
        log('info', `[${server.name}] Restoring backup: ${backup.filename}`);

        // Clear server directory contents (preserve logs/ folder)
        for (const place of plan.remove) fs.rmSync(place, { recursive: true, force: true });

        // craftbox-config.json is metadata, not a server file
        const hasConfig = entries.files.some(file => file.name === 'craftbox-config.json');
        const refused = await extractServerEntries(zip, serverDir, {
            ...entries, files: entries.files.filter(file => file.name !== 'craftbox-config.json')
        });
        refused.push(...await relinkServerFiles(plan));

        // Restore server DB config from backup if present
        if (hasConfig) {
            try {
                const savedConfig = JSON.parse((await zip.entryData('craftbox-config.json')).toString('utf8'));
                // Read again, as auto-start may have been changed while the
                // files were extracted
                const current = await findServer(serverId);
                if (!current) throw new Error('Server not found.');
                // Fields that must NOT be overwritten (runtime/identity, and
                // whether the server starts by itself)
                const preserve = ['id', 'directory', 'jarFile', 'state', 'autoStart', 'exitCode',
                    'crashReason', 'crashDetected', 'lastStarted', 'createdAt'];
                for (const key of Object.keys(savedConfig)) {
                    if (!preserve.includes(key)) {
                        current[key] = savedConfig[key];
                    }
                }
                // A record has no address until one is set, and an older one may
                // not have these switches
                if (current.advertisedIp && !savedConfig.advertisedIp) current.advertisedIp = null;
                for (const key of ['autoRestart', 'statusPagePublic']) {
                    if (savedConfig[key] === undefined) current[key] = false;
                }
                await serversDb.set(`server_${serverId}`, current);
                log('info', `[${server.name}] Server configuration restored from backup.`);
            } catch (err) {
                log('warn', `[${server.name}] Failed to restore config from backup: ${err.message}`);
            }
        }

        const warning = [describeGaps(plan), describeRefused(refused)].filter(Boolean).join(' ') || null;
        if (warning) log('warn', `[${server.name}] ${warning}`);
        log('info', `[${server.name}] Backup restored successfully.`);
        return { warning };
    });
}

/**
 * Delete a backup (file + DB record).
 * @param {string} serverId
 * @param {string} backupId
 */
async function deleteBackup(serverId, backupId) {
    const backup = await backupsDb.get(`backup_${backupId}`);
    if (!backup || backup.serverId !== serverId) throw new Error('Backup not found.');

    const zipPath = resolveBackupPath(serverId, backup.filename);
    if (fs.existsSync(zipPath)) {
        fs.unlinkSync(zipPath);
    }

    await backupsDb.delete(`backup_${backupId}`);
    log('info', `Deleted backup: ${backup.filename}`);
}

/**
 * List all backups for a server, sorted by createdAt descending.
 * @param {string} serverId
 * @returns {Promise<object[]>}
 */
async function listBackups(serverId) {
    const all = await backupsDb.all();
    return all
        .map(entry => entry.value)
        .filter(b => b.serverId === serverId)
        .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
}

/**
 * Apply retention policy — delete backups that exceed count or age limits.
 * @param {string} serverId
 * @param {number} retentionCount - Keep last N (0 = unlimited)
 * @param {number} retentionDays - Keep from last N days (0 = unlimited, takes priority if both set)
 */
async function applyRetention(serverId, retentionCount, retentionDays) {
    if (!retentionCount && !retentionDays) return;

    const backups = await listBackups(serverId); // Already sorted desc by date

    const toDeleteIds = new Set();
    const toDelete = [];

    // Age-based: delete backups older than N days
    if (retentionDays > 0) {
        const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000);
        for (const b of backups) {
            if (new Date(b.createdAt) < cutoff) {
                toDeleteIds.add(b.id);
            }
        }
    }

    // Count-based: keep only the newest N backups
    if (retentionCount > 0 && backups.length > retentionCount) {
        for (const b of backups.slice(retentionCount)) {
            toDeleteIds.add(b.id);
        }
    }

    for (const b of backups) {
        if (toDeleteIds.has(b.id)) toDelete.push(b);
    }

    for (const b of toDelete) {
        try {
            await deleteBackup(serverId, b.id);
        } catch (err) {
            log('error', `Failed to delete backup ${b.id} during retention: ${err.message}`);
        }
    }

    if (toDelete.length > 0) {
        log('info', `Retention policy: deleted ${toDelete.length} backup(s) for server ${serverId}`);
    }
}

/**
 * Delete all backups for a server (used when deleting a server).
 * @param {string} serverId
 */
async function deleteAllBackups(serverId) {
    const backups = await listBackups(serverId);
    for (const b of backups) {
        try {
            await backupsDb.delete(`backup_${b.id}`);
        } catch {}
    }

    // Remove the entire backup directory
    const dir = path.join(BACKUPS_DIR, serverId);
    if (fs.existsSync(dir)) {
        fs.rmSync(dir, { recursive: true, force: true });
    }

    log('info', `Deleted all backups for server ${serverId}`);
}


module.exports = {
    createBackup,
    runBackupJob,
    planBackup,
    checkRestore,
    restoreBackup,
    deleteBackup,
    listBackups,
    applyRetention,
    deleteAllBackups,
    ensureBackupDir,
    resolveBackupPath,
    formatSize,
    isBackupInProgress,
    tryAcquireBackupLock,
    releaseBackupLock
};
