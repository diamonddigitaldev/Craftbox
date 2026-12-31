const ServerProcess = require('./ServerProcess');
const { serversDb } = require('../db');
const { findServer } = require('../utils/findServer');
const { STATES, canPerformAction, canTransition } = require('./stateMachine');
const { syncServerConfig } = require('./syncServerConfig');
const { log } = require('../utils/log');
const { addressesOverlap, serverIpOf } = require('../utils/portClash');
const { assertContentIdle } = require('../utils/contentLock');

class ServerManager {
    constructor() {
        this.processes = new Map(); // serverId -> ServerProcess
        this._serverIds = { ids: Promise.resolve(new Set()), readAt: -Infinity };
    }

    /**
     * Get or create a ServerProcess for a given server ID.
     */
    getProcess(serverId) {
        return this.processes.get(serverId) || null;
    }

    /**
     * The authoritative state for a server record: the live process state when
     * one exists, otherwise the persisted one.
     *
     * Guards written as `proc && proc.state` silently pass when there is no
     * ServerProcess — and processes are created lazily, only on start or on a
     * WebSocket subscribe, so a server being provisioned in the background
     * usually has none. That is exactly the case those guards most need to
     * catch, so read the state through here instead.
     * @param {{ id: string, state: string }} server
     * @returns {string}
     */
    getState(server) {
        const proc = this.getProcess(server.id);
        return proc ? proc.state : server.state;
    }

    /**
     * Whether a server exists, for status pages. They are open to anyone, so
     * the database is read at most once a second however many ask.
     * @param {string} serverId
     * @returns {Promise<boolean>}
     */
    async knowsServer(serverId) {
        if (this.processes.has(serverId)) return true;
        if (performance.now() - this._serverIds.readAt > 1000) {
            this._serverIds = {
                ids: serversDb.all().then(rows => new Set(rows.map(row => row.id.replace(/^server_/, '')))),
                readAt: performance.now()
            };
        }
        return (await this._serverIds.ids).has(serverId);
    }

    /**
     * Lazily create a ServerProcess shell for subscription purposes.
     * Unlike _ensureProcess, this NEVER rebuilds an existing proc (it is safe
     * to call on every WebSocket subscribe). Used so that WS subscribers can
     * register against a live object before the server is ever started —
     * otherwise the subsequent setState(STARTING) broadcast has no audience.
     */
    async getOrCreateProcess(serverId) {
        let proc = this.processes.get(serverId);
        if (proc) return proc;
        // While a server is being set up its files are still arriving: a copy
        // has the original's server.properties for a moment, and syncing from
        // that would give it the original's port.
        const server = await findServer(serverId);
        const config = server?.state === STATES.PROVISIONING ? server : await syncServerConfig(serverId);
        if (!config) return null;
        // The server may have been started while its settings loaded
        proc = this.processes.get(serverId);
        if (proc) return proc;
        proc = new ServerProcess(config);
        this.processes.set(serverId, proc);
        return proc;
    }

    /**
     * Ensure a ServerProcess instance exists for a server (lazy init).
     * If the cached process is stopped/crashed, rebuild it from current DB
     * state so that restored or edited config values (memory, javaArgs,
     * version, serverType, etc.) take effect on the next start.
     */
    /**
     * True while a server is between the exit of its old process and the start
     * of its replacement during a restart.
     *
     * A restart routes through `stopped`, so for roughly two seconds every
     * state check says the server is stopped and every power action looks
     * legal. Acting in that window rebuilds the process out from under the
     * pending respawn, which then starts a second JVM on the same port and in
     * the same directory. Treat it as a state conflict instead.
     * @param {string} serverId
     */
    isRestarting(serverId) {
        return this.getProcess(serverId)?._restarting === true;
    }

    /** Throw a 409-tagged error if a restart is mid-flight. */
    _assertNotRestarting(serverId) {
        if (!this.isRestarting(serverId)) return;
        const err = new Error('Server is restarting. Wait for it to come back up.');
        err.status = 409;
        throw err;
    }

    /**
     * The other server whose JVM holds `port` at an address overlapping
     * `serverIp` (or held it until a moment ago and is restarting), or null.
     * @param {string} serverId - the server asking, which is skipped
     */
    portHolder(serverId, port, serverIp) {
        for (const [id, proc] of this.processes) {
            if (id === serverId || !(proc.child || proc._restarting)) continue;
            if (proc.boundPort === Number(port) && addressesOverlap(proc.boundIp, serverIp)) return proc;
        }
        return null;
    }

    /**
     * Throw a 409-tagged error if another server holds the port `proc` would
     * listen on. Left to the JVM, the second server fails to bind and dies
     * with a BindException, which reads as a crash.
     */
    assertPortFree(proc) {
        const port = Number(proc.config.port);
        const holder = this.portHolder(proc.id, port, serverIpOf(proc.id));
        if (!holder) return;
        const err = new Error(`Port ${port} is in use by "${holder.config.name}". Stop that server, or change this one's port.`);
        err.status = 409;
        throw err;
    }

    async _ensureProcess(serverId) {
        let proc = this.processes.get(serverId);

        if (proc && ['stopped', 'crashed'].includes(proc.state)) {
            // Refresh config from DB + server.properties
            const config = await syncServerConfig(serverId);
            if (!config) throw new Error('Server not found.');

            const oldProc = proc;
            proc = new ServerProcess(config);

            // Migrate WebSocket subscribers so dashboard clients stay connected
            for (const ws of oldProc.subscribers) {
                proc.subscribers.add(ws);
            }
            oldProc.subscribers.clear();
            oldProc.removeAllListeners();

            this.processes.set(serverId, proc);
            return proc;
        }

        if (proc) return proc;

        // Sync DB from server.properties before creating the process
        const config = await syncServerConfig(serverId);
        if (!config) throw new Error('Server not found.');

        proc = new ServerProcess(config);
        this.processes.set(serverId, proc);
        return proc;
    }

    /**
     * Start a Minecraft server.
     * @param {string} serverId
     * @param {{ initiatedBy?: string }} [opts]
     */
    async startServer(serverId, opts = {}) {
        // Before _ensureProcess: a restarting server reads as `stopped`, so the
        // rebuild branch would fire and orphan the pending respawn timer.
        this._assertNotRestarting(serverId);
        // Not while a Modrinth install or update is swapping its jars
        assertContentIdle(serverId);
        const proc = await this._ensureProcess(serverId);

        if (!canPerformAction(proc.state, 'start')) {
            throw new Error(`Cannot start server in state: ${proc.state}`);
        }
        this.assertPortFree(proc);

        if (opts.initiatedBy) proc._initiatedBy = opts.initiatedBy;
        await proc.start();
    }

    /**
     * Stop a Minecraft server gracefully.
     * @param {string} serverId
     * @param {{ initiatedBy?: string }} [opts]
     */
    async stopServer(serverId, opts = {}) {
        this._assertNotRestarting(serverId);
        const proc = this.getProcess(serverId);
        if (!proc) throw new Error('Server is not running.');

        if (!canPerformAction(proc.state, 'stop')) {
            throw new Error(`Cannot stop server in state: ${proc.state}`);
        }

        if (opts.initiatedBy) proc._initiatedBy = opts.initiatedBy;
        await proc.stop();
    }

    /**
     * Restart a Minecraft server.
     * @param {string} serverId
     * @param {{ initiatedBy?: string }} [opts]
     */
    async restartServer(serverId, opts = {}) {
        this._assertNotRestarting(serverId);
        const proc = this.getProcess(serverId);
        if (!proc) throw new Error('Server is not running.');

        if (!canPerformAction(proc.state, 'restart')) {
            throw new Error(`Cannot restart server in state: ${proc.state}`);
        }
        // A port edited while the server ran takes effect on this restart, so
        // check it before stopping rather than leave the server down.
        this.assertPortFree(proc);

        if (opts.initiatedBy) proc._initiatedBy = opts.initiatedBy;
        await proc.restart();
    }

    /**
     * Force kill a Minecraft server.
     * @param {string} serverId
     * @param {{ initiatedBy?: string }} [opts]
     */
    async killServer(serverId, opts = {}) {
        this._assertNotRestarting(serverId);
        const proc = this.getProcess(serverId);
        if (!proc) throw new Error('Server is not running.');

        if (!canPerformAction(proc.state, 'kill')) {
            throw new Error(`Cannot kill server in state: ${proc.state}`);
        }

        if (opts.initiatedBy) proc._initiatedBy = opts.initiatedBy;
        await proc.kill();
    }

    /**
     * Set an operational state (backing_up, restoring, upgrading_jar, provisioning,
     * crashed) that exists outside the normal process lifecycle. Persists to DB
     * and broadcasts via WebSocket. `crashReason` is optional and only used when
     * transitioning to CRASHED.
     * @param {string} serverId
     * @param {'backing_up'|'restoring'|'upgrading_jar'|'provisioning'|'stopped'|'crashed'} newState
     * @param {{ crashReason?: string }} [opts]
     */
    async setOperationalState(serverId, newState, opts = {}) {
        const { STATES } = require('./stateMachine');
        const allowed = [
            STATES.BACKING_UP,
            STATES.RESTORING,
            STATES.UPGRADING_JAR,
            STATES.PROVISIONING,
            STATES.STOPPED,
            STATES.CRASHED
        ];
        if (!allowed.includes(newState)) {
            throw new Error(`Invalid operational state: ${newState}`);
        }

        const server = await findServer(serverId);
        if (!server) throw new Error('Server not found.');

        // A restarting server reads as `stopped` for a couple of seconds, which
        // would otherwise let a backup or jar upgrade claim it — and then be
        // overwritten when the respawn lands. Crash reporting still gets through,
        // since a restart that dies on the way back up must be recordable.
        if (this.isRestarting(serverId) && newState !== STATES.CRASHED) {
            const err = new Error('Server is restarting. Wait for it to come back up.');
            err.status = 409;
            throw err;
        }

        // A backup, restore or jar upgrade would read or replace a content
        // folder a Modrinth install or update is still swapping jars in.
        if ([STATES.BACKING_UP, STATES.RESTORING, STATES.UPGRADING_JAR].includes(newState)) {
            assertContentIdle(serverId);
        }

        // Honour the transition table. This used to write any allowed target
        // state unconditionally, which meant every backup/restore/jar-upgrade
        // flow bypassed the state machine entirely — a provisioning server
        // could be moved straight to backing_up and then reported as stopped
        // while its directory was still being assembled.
        // Re-asserting the current state stays a no-op: several failure paths
        // set stopped defensively without knowing whether it is already set.
        const current = this.getState(server);
        if (current !== newState && !canTransition(current, newState)) {
            // Tagged 409 so routes report a state conflict rather than a 500 —
            // this fires when two operations race, which is the caller's
            // problem to retry, not a server fault.
            const err = new Error(`Cannot move server from ${current} to ${newState}.`);
            err.status = 409;
            throw err;
        }

        server.state = newState;
        if (newState === STATES.CRASHED && opts.crashReason) {
            server.crashReason = opts.crashReason;
        } else if (newState === STATES.STOPPED) {
            server.crashReason = null;
        }
        await serversDb.set(`server_${serverId}`, server);

        const proc = this.getProcess(serverId);
        if (proc) {
            proc.state = newState;
            proc.broadcast({
                type: 'state',
                serverId,
                state: newState,
                exitCode: null,
                crashReason: server.crashReason ?? null
            });
        }
    }

    /**
     * Broadcast a long-running operation outcome to subscribed WebSocket clients.
     * Only authenticated subscribers receive these (the broadcast filter in
     * ServerProcess generates no publicMsg for unknown types).
     * @param {string} serverId
     * @param {'backup'|'restore'|'jar-upgrade'|'settings-save'|'create'|'duplicate'|'import'|'modpack-install'|'download'} operation
     * @param {'complete'|'failed'|'progress'|'cancelled'} status
     * @param {object|string} payloadOrError - error message on failed, payload object otherwise
     * @param {object} [failedPayload] - on failed, a payload to send beside the
     *   error (a download's `dl` token, so the page can tell which one failed)
     */
    broadcastOperation(serverId, operation, status, payloadOrError, failedPayload) {
        const proc = this.getProcess(serverId);
        if (!proc) return;
        const data = { type: 'operation', serverId, operation, status };
        if (status === 'failed') {
            data.error = String(payloadOrError);
            if (failedPayload) data.payload = failedPayload;
        } else {
            data.payload = payloadOrError || {};
        }
        proc.broadcast(data);
    }

    /**
     * Tell a server's subscribers that one of its listings changed, so a page
     * showing it can refetch instead of waiting for a reload. Sent after the
     * change has landed on disk / in the DB, never before.
     * @param {string} serverId
     * @param {'files'|'plugins'|'backups'} scope - which listing changed
     * @param {object} [extra] - scope detail (`path` for files, `origin` client id)
     */
    broadcastContentChanged(serverId, scope, extra = {}) {
        const proc = this.getProcess(serverId);
        if (!proc) return;
        proc.broadcast({ type: 'content-changed', serverId, scope, ...extra });
    }

    /**
     * Remove a ServerProcess from the registry (for server deletion).
     */
    removeProcess(serverId) {
        const proc = this.processes.get(serverId);
        if (proc) {
            proc.destroy();
            this.processes.delete(serverId);
        }
    }

    /**
     * Stop all running servers gracefully (for container shutdown).
     * Returns a promise that resolves when all servers are stopped.
     */
    async stopAll() {
        const running = [];
        for (const [id, proc] of this.processes) {
            if (['running', 'starting'].includes(proc.state)) {
                running.push({ id, proc });
            }
        }

        if (running.length === 0) {
            log('info', 'No running servers to stop.');
            return;
        }

        log('info', `Stopping ${running.length} running server(s)...`);

        const stopPromises = running.map(({ id, proc }) => {
            return new Promise((resolve) => {
                const onStateChange = (state) => {
                    if (['stopped', 'crashed'].includes(state)) {
                        clearTimeout(timeout);
                        proc.removeListener('stateChange', onStateChange);
                        resolve();
                    }
                };

                const timeout = setTimeout(() => {
                    log('warn', `[${proc.config.name}] Shutdown timeout, force killing.`);
                    proc.removeListener('stateChange', onStateChange);
                    proc._killTree();
                    resolve();
                }, 30000);

                proc.on('stateChange', onStateChange);

                proc._initiatedBy = 'System';
                proc.stop().catch((err) => {
                    log('warn', `[${proc.config.name}] stop() failed: ${err.message}`);
                    clearTimeout(timeout);
                    proc.removeListener('stateChange', onStateChange);
                    resolve();
                });
            });
        });

        await Promise.all(stopPromises);
        log('info', 'All servers stopped.');
    }

    /**
     * Auto-start servers that have the autoStart flag.
     */
    async autoStartServers() {
        try {
            const all = await serversDb.all();
            const autoStartServers = all.filter(row => row.value?.autoStart);

            for (const row of autoStartServers) {
                const server = row.value;
                log('info', `Auto-starting server "${server.name}" (${server.id})...`);
                try {
                    await this.startServer(server.id, { initiatedBy: 'Auto Start' });
                } catch (err) {
                    log('error', `Failed to auto-start "${server.name}": ${err.message}`);
                }
            }
        } catch (err) {
            log('error', `Failed to check auto-start servers: ${err.message}`);
        }
    }
}

module.exports = ServerManager;
