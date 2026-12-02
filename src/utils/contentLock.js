// Which servers are having their mods or plugins changed from Modrinth right
// now. An install or update swaps jars in the content folder over a minute or
// more of downloads with the server stopped, but without moving it into an
// operational state, so this is what keeps a start, backup, restore or jar
// upgrade from running in the middle of it: a server started half way through
// would come up without a mod, or with a mix of versions.

const busy = new Set();

function contentBusyError() {
    const err = new Error('Mods or plugins are being installed or updated. Wait for that to finish.');
    err.httpStatus = 409;
    err.status = 409;
    return err;
}

/** Claim the server's content folder, or throw a 409 if it is already claimed. */
function claimContent(serverId) {
    if (busy.has(serverId)) throw contentBusyError();
    busy.add(serverId);
}

function releaseContent(serverId) {
    busy.delete(serverId);
}

function isContentBusy(serverId) {
    return busy.has(serverId);
}

/** Throw a 409 while the server's content folder is claimed. */
function assertContentIdle(serverId) {
    if (busy.has(serverId)) throw contentBusyError();
}

module.exports = { claimContent, releaseContent, isContentBusy, assertContentIdle };
