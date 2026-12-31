const { serversDb } = require('../db');
const { isUuid } = require('./uuid');

/**
 * A server's record, or null if there is none. Every server's id is a UUID, so
 * nothing else is looked up.
 * @param {string} id
 */
async function findServer(id) {
    return isUuid(id) ? serversDb.get(`server_${id}`) : null;
}

module.exports = { findServer };
