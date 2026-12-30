const session = require('express-session');
const { QuickDB } = require('quick.db');
const path = require('path');
const { log } = require('./utils/log');

const Store = session.Store;

const REAP_BATCH = 1000;

class QuickDBStore extends Store {
    /**
     * @param {object} options
     * @param {QuickDB} options.db - A quick.db table instance for sessions
     * @param {number} [options.ttl=3600000] - Session TTL in milliseconds (default: 1 hour)
     * @param {number} [options.reapInterval=600000] - Cleanup interval in ms (default: 10 min)
     */
    constructor(options = {}) {
        super(options);
        this.db = options.db;
        this.ttl = options.ttl || 60 * 60 * 1000; // 1 hour
        this.reapInterval = options.reapInterval || 10 * 60 * 1000; // 10 minutes

        this.sqlite = this.db.driver.database;
        try {
            this.sqlite.exec(`CREATE INDEX IF NOT EXISTS ${this.db.tableName}_by_expiry
                ON ${this.db.tableName} (json_extract(json, '$.expires'))`);
        } catch (err) {
            log('warn', `Failed to index sessions: ${err.message}`);
        }

        // Clean up expired sessions now and then periodically
        this._reap();
        this._reapTimer = setInterval(() => this._reap(), this.reapInterval);
        this._reapTimer.unref();
    }

    async get(sid, callback) {
        try {
            const data = await this.db.get(`sess_${sid}`);
            if (!data) return callback(null, null);

            // Check expiry
            if (data.expires && Date.now() > data.expires) {
                await this.destroy(sid, () => {});
                return callback(null, null);
            }

            callback(null, data.session);
        } catch (err) {
            callback(err);
        }
    }

    async set(sid, session, callback) {
        try {
            const expires = Date.now() + this.ttl;
            await this.db.set(`sess_${sid}`, { session, expires });
            if (callback) callback(null);
        } catch (err) {
            if (callback) callback(err);
        }
    }

    async destroy(sid, callback) {
        try {
            await this.db.delete(`sess_${sid}`);
            if (callback) callback(null);
        } catch (err) {
            if (callback) callback(err);
        }
    }

    async touch(sid, session, callback) {
        try {
            const data = await this.db.get(`sess_${sid}`);
            if (data) {
                data.expires = Date.now() + this.ttl;
                data.session = session;
                await this.db.set(`sess_${sid}`, data);
            }
            if (callback) callback(null);
        } catch (err) {
            if (callback) callback(err);
        }
    }

    /**
     * Remove all expired sessions, a batch at a time so that a large number of
     * them doesn't hold up the panel.
     */
    async _reap() {
        try {
            const now = Date.now();
            const table = this.db.tableName;
            const removeBatch = this.sqlite.prepare(`DELETE FROM ${table} WHERE ID IN (
                SELECT ID FROM ${table} WHERE json_extract(json, '$.expires') < ? LIMIT ${REAP_BATCH})`);
            while (removeBatch.run(now).changes === REAP_BATCH) {
                await new Promise((resolve) => setImmediate(resolve));
            }
        } catch {
            // Ignore reap errors — best effort cleanup
        }
    }

    /**
     * Stop the reap timer (for graceful shutdown).
     */
    stopReap() {
        if (this._reapTimer) {
            clearInterval(this._reapTimer);
            this._reapTimer = null;
        }
    }
}

module.exports = QuickDBStore;
