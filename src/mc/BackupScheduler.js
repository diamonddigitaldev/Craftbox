const { serversDb } = require('../db');
const { findServer } = require('../utils/findServer');
const { log } = require('../utils/log');
const { logEvent } = require('../utils/eventLogger');
const {
    runBackupJob, planBackup, applyRetention, listBackups, formatSize, tryAcquireBackupLock, releaseBackupLock
} = require('./BackupManager');
const { STATES } = require('./stateMachine');

/**
 * Check if a Minecraft version supports tellraw (added in 1.7.2).
 *
 * Handles both id eras: legacy 1.x.y and the year.drop.patch versioning that
 * started in 2026 ("26.2"), where the leading number is a year rather than a
 * fixed 1. Snapshot ids ("25w03a") map by snapshot year; pre/rc suffixes
 * resolve like their target release.
 *
 * Falls back to false (plain `say`) for missing, pre-1.0 or unparseable ids.
 */
function supportsTellraw(version) {
    if (!version || typeof version !== 'string') return false;

    const snapshot = /^(\d{2})w\d{2}/.exec(version);
    if (snapshot) {
        // 1.7.2 landed late in 2013, so only 14w+ is unambiguously post-tellraw
        return parseInt(snapshot[1], 10) >= 14;
    }

    const cleaned = version.replace(/[ _-]?(?:pre|rc).*$/i, '');
    const parts = cleaned.split('.').map(Number);
    if (parts.some(Number.isNaN)) return false;  // pre-1.0 ids ("b1.7.3", "rd-132211")

    const major = parts[0] || 0;
    if (major > 1) return true;   // year.drop.patch era (26.x+) — well past 1.7.2
    if (major < 1) return false;  // classic/indev ids ("0.30")

    // Legacy 1.x.y versioning. NeoForge-style pseudo ids ("1.26.1" for MC 26.1)
    // land here too and still read as newer than 1.7.2.
    const minor = parts[1] || 0;
    const patch = parts[2] || 0;
    if (minor > 7) return true;
    if (minor === 7 && patch >= 2) return true;
    return false;
}

/**
 * Build a chat command for the backup countdown/notification.
 * Uses tellraw with formatting on 1.7.2+, plain say on older versions.
 */
function chatCommand(version, prefix, message, color) {
    if (supportsTellraw(version)) {
        return `tellraw @a [{"text":"${prefix}","color":"green","bold":true},{"text":"${message}","color":"${color}","bold":false}]`;
    }
    return `say ${prefix}${message}`;
}

class BackupScheduler {
    constructor(serverManager) {
        this.serverManager = serverManager;
        // serverId -> { backupTimer, countdownTimers[], nextBackupAt }
        this.timers = new Map();
    }

    /**
     * Initialize schedules for all servers that have backupSchedule.enabled.
     * Called once at boot BEFORE serverManager.autoStartServers().
     * Also checks for missed backups while Craftbox was offline.
     */
    async init() {
        try {
            const all = await serversDb.all();
            for (const row of all) {
                const server = row.value;
                if (server?.backupSchedule?.enabled) {
                    // Catch up first. A catch-up backup resets the cycle and clears
                    // the stored due time, so starting the schedule before it would
                    // have this boot's timers counting down from a time that has
                    // just been superseded.
                    await this._catchUpIfMissed(server);
                    await this.startSchedule(server.id);
                }
            }
        } catch (err) {
            log('error', `BackupScheduler init failed: ${err.message}`);
        }
    }

    /**
     * Read-modify-write the stored due time, awaited.
     *
     * Pass null to remove it. Re-reads the record rather than writing back a
     * caller's copy, so this never reinstates fields that changed in between,
     * and does nothing at all if the server has since been deleted.
     */
    async _persistNextBackupAt(serverId, nextBackupAt) {
        try {
            const server = await findServer(serverId);
            if (!server?.backupSchedule) return;
            if (nextBackupAt) {
                server.backupSchedule.nextBackupAt = nextBackupAt.toISOString();
            } else {
                delete server.backupSchedule.nextBackupAt;
            }
            await serversDb.set(`server_${serverId}`, server);
        } catch (err) {
            log('error', `Failed to persist nextBackupAt for ${serverId}: ${err.message}`);
        }
    }

    /**
     * If a scheduled backup was missed while Craftbox was offline, run one now.
     *
     * `nextBackupAt` is the schedule's own answer to when the next backup is due,
     * and the only thing that knows about deferrals — re-saving a schedule pushes
     * the due time out by a full interval. So a stored time still in the future
     * means nothing was missed, however old the last backup happens to be.
     * Measuring from the last backup instead is what used to run a deferred
     * backup on the old timing the first time Craftbox restarted.
     *
     * Only a record with no stored time falls back to that measurement: a
     * schedule enabled before this field existed, or one that has not yet
     * completed a cycle.
     */
    async _catchUpIfMissed(server) {
        try {
            const schedule = server.backupSchedule;
            const intervalMs = (schedule.intervalHours || 24) * 60 * 60 * 1000;
            const dueAt = schedule.nextBackupAt ? new Date(schedule.nextBackupAt).getTime() : NaN;
            let missedSince;

            if (!Number.isNaN(dueAt)) {
                if (dueAt > Date.now()) return;  // still ahead of us — nothing was missed
                missedSince = `due ${new Date(dueAt).toISOString()}`;
            } else {
                const backups = await listBackups(server.id);
                const lastScheduled = backups.find(b => b.type === 'scheduled');

                if (!lastScheduled) {
                    // No scheduled backup has ever been made — don't force one on first boot
                    return;
                }

                const timeSinceLast = Date.now() - new Date(lastScheduled.createdAt).getTime();
                if (timeSinceLast <= intervalMs) return;
                missedSince = `last: ${lastScheduled.createdAt}`;
            }

            if (this.serverManager.getState(server) === STATES.PROVISIONING) {
                log('info', `[${server.name}] Skipping catch-up backup: server is still provisioning.`);
                return;
            }
            log('info', `[${server.name}] Missed scheduled backup detected (${missedSince}). Creating catch-up backup...`);

            // Stop server if running before creating backup
            const proc = this.serverManager.getProcess(server.id);
            const wasRunning = proc && proc.state === STATES.RUNNING;
            let canBackUp = true;
            const isFree = await this._withBackupLock(server.id, async (runJob) => {
                canBackUp = !wasRunning || await this._canBackUp(server, 'Catch-up backup');
                if (!canBackUp) return;
                if (wasRunning) {
                    log('info', `[${server.name}] Stopping server for catch-up backup...`);
                    await this.serverManager.stopServer(server.id, { initiatedBy: 'Backup Scheduler' });
                    await proc.waitForState(STATES.STOPPED, 60000);
                }
                await this._runScheduledBackup(server, 'Scheduled Backup (Catch-up)', 'Catch-up backup', runJob);
            });
            if (!isFree) {
                log('info', `[${server.name}] Skipping catch-up backup: another backup is already in progress.`);
                return;
            }

            // The cycle restarts from this backup, so drop the due time it just
            // satisfied. startSchedule runs straight after and would otherwise
            // read a time already in the past and fire again on its 1s grace.
            await this._persistNextBackupAt(server.id, null);
            if (server.backupSchedule) delete server.backupSchedule.nextBackupAt;

            // Restart if it was running before
            if (wasRunning && canBackUp) {
                log('info', `[${server.name}] Restarting server after catch-up backup...`);
                await this.serverManager.startServer(server.id, { initiatedBy: 'Backup Scheduler' });
            }
        } catch (err) {
            log('error', `[${server.name}] Catch-up backup check failed: ${err.message}`);
        }
    }

    /**
     * Start the backup schedule for a server.
     *
     * Uses setTimeout chains so backups always fire exactly on the interval
     * boundary. The countdown is a pre-phase that ends when the backup starts.
     *
     * Timeline for 1h interval, 5m countdown:
     *   T+55m — countdown starts: "backup in 5 min", "4 min", ...
     *   T+60m — backup executes (stop, zip, restart)
     *   T+115m — next countdown starts
     *   T+120m — next backup executes
     */
    async startSchedule(serverId) {
        this.stopSchedule(serverId);

        const server = await findServer(serverId);
        if (!server?.backupSchedule?.enabled) return;

        const schedule = server.backupSchedule;
        const intervalMs = (schedule.intervalHours || 24) * 60 * 60 * 1000;
        const countdownMs = (schedule.countdownMinutes || 5) * 60 * 1000;

        this.timers.set(serverId, {
            backupTimer: null,
            countdownTimers: [],
            nextBackupAt: null
        });

        // If a persisted nextBackupAt exists, compute remaining time instead of full interval
        let initialDelayMs = intervalMs;
        if (schedule.nextBackupAt) {
            const remaining = new Date(schedule.nextBackupAt).getTime() - Date.now();
            // Use remaining time if still in the future, otherwise fire soon (1s grace)
            initialDelayMs = remaining > 1000 ? remaining : 1000;
        }

        this._scheduleCycle(serverId, intervalMs, countdownMs, initialDelayMs);

        log('info', `Backup schedule started for server ${serverId}: every ${schedule.intervalHours}h, next at ${this.timers.get(serverId).nextBackupAt.toISOString()}`);
    }

    /**
     * Schedule one backup cycle: countdown timer + backup timer.
     * Called on start and after each backup completes to chain the next cycle.
     *
     * @param {string} serverId
     * @param {number} intervalMs   — full interval between backups
     * @param {number} countdownMs  — countdown warning period before backup
     * @param {number} [delayMs]    — override delay for this cycle (used on restart to honor persisted time)
     */
    _scheduleCycle(serverId, intervalMs, countdownMs, delayMs) {
        const entry = this.timers.get(serverId);
        if (!entry) return;

        const effectiveDelay = delayMs != null ? delayMs : intervalMs;
        const nextBackupAt = new Date(Date.now() + effectiveDelay);
        entry.nextBackupAt = nextBackupAt;

        // Persist nextBackupAt to DB so it survives restarts
        this._persistNextBackupAt(serverId, nextBackupAt);

        // Schedule countdown to start at (delay - countdown) before backup
        const countdownDelay = Math.max(effectiveDelay - countdownMs, 0);
        const countdownTimer = setTimeout(() => {
            this._startCountdown(serverId);
        }, countdownDelay);
        countdownTimer.unref();
        entry.countdownTimers.push(countdownTimer);

        // Schedule backup at exactly the delay boundary
        const backupTimer = setTimeout(async () => {
            // Cancel any remaining countdown chat timers
            for (const t of entry.countdownTimers) clearTimeout(t);
            entry.countdownTimers = [];

            try {
                await this._executeBackup(serverId);
            } catch (err) {
                log('error', `Scheduled backup failed for ${serverId}: ${err.message}`);
            }

            // Chain the next cycle (always uses full interval from here on)
            if (this.timers.has(serverId)) {
                this._scheduleCycle(serverId, intervalMs, countdownMs);
            }
        }, effectiveDelay);
        backupTimer.unref();
        entry.backupTimer = backupTimer;
    }

    /**
     * Stop the backup schedule for a server. Cancels this process's timers only —
     * the stored due time is left alone deliberately.
     *
     * Shutdown runs through here via stopAll, and wiping the due time there is
     * what made a deferred backup revert to its old timing on the next boot: the
     * deferral only exists as that stored time, so erasing it left the catch-up
     * check with nothing to go on. Whoever ends a schedule for real owns clearing
     * it — the schedule endpoint does so on every save, and import strips any
     * value carried in from another instance.
     */
    stopSchedule(serverId) {
        const entry = this.timers.get(serverId);
        if (!entry) return;

        if (entry.backupTimer) clearTimeout(entry.backupTimer);
        for (const t of entry.countdownTimers) {
            clearTimeout(t);
        }
        this.timers.delete(serverId);

        log('info', `Backup schedule stopped for server ${serverId}`);
    }

    /**
     * Restart the schedule (e.g. after settings change).
     */
    async restartSchedule(serverId) {
        log('info', `Restarting backup schedule for server ${serverId}...`);
        this.stopSchedule(serverId);
        await this.startSchedule(serverId);
        log('info', `Backup schedule restarted for server ${serverId}`);
    }

    /**
     * Get the next scheduled backup time for a server.
     */
    getNextBackupTime(serverId) {
        const entry = this.timers.get(serverId);
        return entry?.nextBackupAt || null;
    }

    /**
     * Send countdown chat messages to the server. Only sends if the server is
     * running — the backup itself fires on its own timer regardless.
     */
    async _startCountdown(serverId) {
        try {
            const server = await findServer(serverId);
            if (!server) return;

            const proc = this.serverManager.getProcess(serverId);
            const schedule = server.backupSchedule || {};
            const countdownMinutes = schedule.countdownMinutes || 5;
            const entry = this.timers.get(serverId);

            // Only send chat messages if server is running
            if (!proc || proc.state !== STATES.RUNNING) return;

            log('info', `[${server.name}] Scheduled backup: starting ${countdownMinutes}m countdown...`);

            for (let m = countdownMinutes; m >= 1; m--) {
                const delayMs = (countdownMinutes - m) * 60 * 1000;
                const label = m === 1 ? '1 minute' : `${m} minutes`;
                const timer = setTimeout(() => {
                    const p = this.serverManager.getProcess(serverId);
                    if (p && p.state === STATES.RUNNING) {
                        p.sendCommand(chatCommand(server.version, '[Craftbox] ', `Server backup in ${label}...`, 'yellow'));
                    }
                }, delayMs);
                timer.unref();
                if (entry) entry.countdownTimers.push(timer);
            }
        } catch (err) {
            log('error', `Backup countdown failed for ${serverId}: ${err.message}`);
        }
    }

    /**
     * Hold the backup lock from before a server is checked and stopped until its
     * backup is made, so another backup can't start in between. Returns false,
     * without calling `use`, if one is already in progress.
     * @param {string} serverId
     * @param {(runJob: Function) => Promise<void>} use - `runJob` makes the backup and releases the lock
     */
    async _withBackupLock(serverId, use) {
        if (!tryAcquireBackupLock(serverId)) return false;
        let isHeld = true;
        try {
            await use((name) => {
                isHeld = false;
                return runBackupJob(serverId, name, 'scheduled');
            });
        } finally {
            if (isHeld) releaseBackupLock(serverId);
        }
        return true;
    }

    /**
     * The backup itself, once the server is stopped: BACKING_UP → create →
     * retention → STOPPED, logged either way and never thrown. The outcome is
     * then broadcast as a `backup` operation exactly as a manual one is, so a
     * backups page that is open sees the new archive (and whatever retention
     * pruned) without a reload, and one that loaded mid-backup gets its
     * overlay released. Sent after the state is back to STOPPED, the same
     * order the manual route uses.
     * @param {object} server - the server record (name, id, backupSchedule)
     * @param {string} backupName
     * @param {string} label - for the log line: "Scheduled backup" / "Catch-up backup"
     * @param {Function} runJob - from _withBackupLock
     */
    async _runScheduledBackup(server, backupName, label, runJob) {
        const schedule = server.backupSchedule || {};
        let backup = null;

        await this.serverManager.setOperationalState(server.id, STATES.BACKING_UP);
        let failure = null;
        try {
            backup = await runJob(backupName);
            await applyRetention(server.id, schedule.retentionCount || 0, schedule.retentionDays || 0);
            logEvent(server.id, 'backup_create', `Scheduled backup created (${formatSize(backup.size)})`, { initiatedBy: 'Backup Scheduler' }).catch(() => {});
            log('info', `[${server.name}] ${label} completed.`);
        } catch (err) {
            failure = err;
        } finally {
            await this.serverManager.setOperationalState(server.id, STATES.STOPPED);
        }

        if (failure) {
            this._reportFailure(server, label, failure);
        } else {
            this.serverManager.broadcastOperation(server.id, 'backup', 'complete', {
                backup: { ...backup, sizeFormatted: formatSize(backup.size) },
                scheduled: true,
                warning: null
            });
        }
    }

    _reportFailure(server, label, err) {
        log('error', `[${server.name}] ${label} failed: ${err.message}`);
        logEvent(server.id, 'backup_create_fail', `Scheduled backup failed: ${err.message}`, { initiatedBy: 'Backup Scheduler' }).catch(() => {});
        this.serverManager.broadcastOperation(server.id, 'backup', 'failed', err.message);
    }

    /**
     * Whether a backup can be made, checked before a running server is stopped
     * for it. One that can't is reported like any other failed backup.
     */
    async _canBackUp(server, label) {
        try {
            await planBackup(server.id);
            return true;
        } catch (err) {
            this._reportFailure(server, label, err);
            return false;
        }
    }

    /**
     * Execute the actual backup: stop the server if running, create backup,
     * apply retention, and restart if the server was running before.
     */
    async _executeBackup(serverId) {
        const server = await findServer(serverId);
        if (!server) return;

        // A provisioning server has no process yet, so it would otherwise fall
        // into the "not running, back up directly" branch below and archive a
        // half-assembled directory. setOperationalState would refuse the
        // transition anyway; skip cleanly rather than logging a failure.
        if (this.serverManager.getState(server) === STATES.PROVISIONING) {
            log('info', `[${server.name}] Skipping scheduled backup: server is still provisioning.`);
            return;
        }

        const isFree = await this._withBackupLock(serverId, runJob => this._stopAndBackUp(server, runJob));
        if (!isFree) log('info', `[${server.name}] Skipping scheduled backup: another backup is already in progress.`);
    }

    async _stopAndBackUp(server, runJob) {
        const serverId = server.id;
        const p = this.serverManager.getProcess(serverId);

        if (!p || [STATES.STOPPED, STATES.CRASHED].includes(p.state)) {
            // Server not running — just backup directly
            log('info', `[${server.name}] Scheduled backup: server already stopped, creating backup...`);
            await this._runScheduledBackup(server, 'Scheduled Backup', 'Scheduled backup', runJob);
            return;
        }

        if (!await this._canBackUp(server, 'Scheduled backup')) return;

        // Capture current state before stopping to decide whether to restart
        const stateBeforeStop = p.state;

        if (p.state === STATES.RUNNING || p.state === STATES.STARTING) {
            p.sendCommand(chatCommand(server.version, '[Craftbox] ', 'Server stopping for backup...', 'red'));
            // Wait a few seconds for the message to go through before stopping
            await new Promise(res => setTimeout(res, 3000));
            await this.serverManager.stopServer(serverId, { initiatedBy: 'Backup Scheduler' });
            await p.waitForState(STATES.STOPPED, 60000);
        }

        log('info', `[${server.name}] Scheduled backup: creating backup...`);
        await this._runScheduledBackup(server, 'Scheduled Backup', 'Scheduled backup', runJob);

        // Only restart if the server was running before the backup
        if (stateBeforeStop === STATES.RUNNING) {
            log('info', `[${server.name}] Scheduled backup: restarting server...`);
            await this.serverManager.startServer(serverId, { initiatedBy: 'Backup Scheduler' });
        } else {
            log('info', `[${server.name}] Scheduled backup: server was not running (state: ${stateBeforeStop}), leaving stopped.`);
        }
    }

    /**
     * Stop all timers (called during graceful shutdown).
     */
    stopAll() {
        for (const [serverId] of this.timers) {
            this.stopSchedule(serverId);
        }
        log('info', 'All backup schedules stopped.');
    }
}

module.exports = BackupScheduler;
