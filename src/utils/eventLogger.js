const { v4: uuidv4 } = require('uuid');
const { eventsDb } = require('../db');
const { log } = require('./log');

// The newest this many are kept for each server
const MAX_EVENTS = 500;

// Which server an event belongs to, and when it happened. Indexed by
// prepareEvents, so one server's events are found without reading the rest.
const SERVER_ID = `json_extract(json, '$.serverId')`;
const CREATED_AT = `json_extract(json, '$.createdAt')`;
const prepare = (sql) => eventsDb.driver.database.prepare(sql);

// Set once at boot by src/server.js. Kept as an injected function rather than a
// direct ServerManager import so this module stays free of the process layer
// (which requires this one — importing both ways would be circular).
let broadcaster = null;

/**
 * Register the sink that pushes newly logged events to WebSocket subscribers.
 * @param {(serverId: string, event: object) => void} fn
 */
function setEventBroadcaster(fn) {
    broadcaster = fn;
}

/**
 * Log a structured event for a server, then push it to anyone watching.
 *
 * Broadcasting from here rather than from each call site is what makes the
 * event log live for *every* event type — backups, jar upgrades and user
 * actions are all logged through this function, and previously none of them
 * reached a socket.
 */
async function logEvent(serverId, type, message, extra = {}) {
    const event = {
        id: uuidv4(),
        serverId,
        type,
        message,
        createdAt: new Date().toISOString(),
        ...extra
    };
    try {
        await eventsDb.set(`event_${event.id}`, event);
        pruneEvents(serverId);
    } catch (err) {
        log('error', `Failed to log event: ${err.message}`);
    }

    // After the write, so a client that reacts by refetching sees this event.
    if (broadcaster) {
        try {
            broadcaster(serverId, event);
        } catch (err) {
            log('warn', `Failed to broadcast event: ${err.message}`);
        }
    }
    return event;
}

/**
 * Get events for a server, newest first.
 */
async function getEvents(serverId, { limit = 50, types = null } = {}) {
    let events = prepare(`SELECT json FROM events WHERE ${SERVER_ID} = ? ORDER BY ${CREATED_AT} DESC, rowid DESC`)
        .all(serverId)
        .map(row => JSON.parse(row.json));

    if (types) {
        events = events.filter(e => types.includes(e.type));
    }

    return events.slice(0, limit);
}

/**
 * Delete a server's events past the newest MAX_EVENTS.
 */
function pruneEvents(serverId) {
    prepare(`DELETE FROM events WHERE ID IN (
        SELECT ID FROM events WHERE ${SERVER_ID} = ?
        ORDER BY ${CREATED_AT} DESC, rowid DESC LIMIT -1 OFFSET ${MAX_EVENTS})`).run(serverId);
}

/**
 * Index the events, and shorten any log that grew past MAX_EVENTS in an
 * earlier version. Called once at startup.
 */
function prepareEvents() {
    try {
        eventsDb.driver.database.exec(`CREATE INDEX IF NOT EXISTS events_by_server ON events (${SERVER_ID}, ${CREATED_AT})`);
        const servers = prepare(`SELECT ${SERVER_ID} AS id FROM events GROUP BY 1 HAVING COUNT(*) > ${MAX_EVENTS}`).all();
        for (const { id } of servers) pruneEvents(id);
    } catch (err) {
        log('error', `Failed to prepare the event log: ${err.message}`);
    }
}

/**
 * Delete all events for a server (used when server is deleted).
 */
async function deleteServerEvents(serverId) {
    try {
        prepare(`DELETE FROM events WHERE ${SERVER_ID} = ?`).run(serverId);
    } catch (err) {
        log('error', `Failed to delete server events: ${err.message}`);
    }
}

module.exports = { logEvent, setEventBroadcaster, getEvents, prepareEvents, deleteServerEvents };
