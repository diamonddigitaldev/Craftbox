// Which of a Modrinth project's versions to put on a server.

/**
 * The version to install when none was asked for: the newest release, or the
 * newest beta or alpha when there is no release. `versions` is newest first,
 * as Modrinth lists them, and already filtered to what the server can run.
 */
function preferredVersion(versions) {
    const list = versions || [];
    return list.find(v => v.version_type === 'release') || list[0];
}

/**
 * The version an installed one should move to: as above, except that someone
 * already on a beta or alpha keeps being offered whatever is newest.
 * @param {object} installed - the installed Modrinth version
 * @param {object|undefined} newestRelease - the newest release the server can run
 * @param {object|undefined} newest - the newest version of any type it can run
 */
function preferredUpdate(installed, newestRelease, newest) {
    if (installed.version_type !== 'release') return newest || null;
    return newestRelease || newest || null;
}

module.exports = { preferredVersion, preferredUpdate };
