const fs = require('fs');
const path = require('path');
const { formatSize } = require('./formatSize');
const { leadsInside } = require('./pathSafety');
const { getDirectorySize } = require('./resourceStats');
const { isWithin, isWorld } = require('./serverCopy');

const LINK_MODE = 0o120000;
// The longest path Linux allows. A link's entry holds only where it leads.
const MAX_TARGET = 4096;

/** Add what planServerArchive worked out to an archive, beneath `prefix`. */
function addServerFiles(archive, { entries }, prefix = '') {
    for (const { type, name, from, target } of entries) {
        if (type === 'link') archive.symlink(prefix + name, target);
        else archive.file(from, { name: prefix + name });
    }
}

/** Throw a 507 if `needed` bytes don't fit in `folder`. `what` starts the message. */
function assertFits(folder, needed, what, freed = 0) {
    let free;
    try {
        const stat = fs.statfsSync(folder);
        free = stat.bavail * stat.bsize + freed;
    } catch {
        return; // statfs unsupported: skip the check
    }
    if (needed <= free) return;
    throw Object.assign(
        new Error(`Not enough free space ${what} (${formatSize(needed)} needed, ${formatSize(free)} free).`),
        { status: 507 }
    );
}

const isLinkEntry = (entry) => !entry.isDirectory && ((entry.attr >>> 16) & 0o170000) === LINK_MODE;

/**
 * Sort a zip's entries beneath `prefix` into { files, dirs, links, bytes }, each
 * with its `relative` path in the server's folder. A link has its `target` too.
 * Throws if an entry would land outside the folder.
 */
async function readServerEntries(zip, serverDir, prefix = '') {
    const root = path.resolve(serverDir);
    const found = { files: [], dirs: [], links: [], bytes: 0 };
    for (const entry of Object.values(await zip.entries())) {
        if (!entry.name.startsWith(prefix) || entry.name === prefix) continue;
        const relative = path.normalize(entry.name.slice(prefix.length)).replace(/[\\/]+$/, '');
        const target = path.resolve(root, relative);
        if (target === root || !isWithin(root, target)) {
            throw new Error(`Zip entry escapes target directory: ${entry.name}`);
        }
        if (entry.isDirectory) {
            found.dirs.push({ relative });
        } else if (isLinkEntry(entry) && entry.size <= MAX_TARGET) {
            found.links.push({ relative, target: (await zip.entryData(entry.name)).toString('utf8') });
        } else {
            found.files.push({ relative, name: entry.name });
            found.bytes += entry.size;
        }
    }
    return found;
}

// Where a link in the archive leads, if that is in the server's folder
function targetInside(root, { relative, target }) {
    const place = path.resolve(root, path.dirname(relative), target);
    return !path.isAbsolute(target) && isWithin(root, place) ? place : null;
}

/**
 * Unpack sorted entries into the server's folder. Nothing is written through a
 * link that leads out of it.
 */
async function extractServerEntries(zip, serverDir, { files, dirs, links }) {
    const root = path.resolve(serverDir);
    // Few folders hold most files, so each is only checked once
    const checked = new Map();
    const openFolder = async (folder) => {
        if (!checked.has(folder)) {
            const inside = leadsInside(root, folder);
            if (inside) await fs.promises.mkdir(folder, { recursive: true });
            checked.set(folder, inside);
        }
        return checked.get(folder);
    };
    for (const { relative } of dirs) await openFolder(path.join(root, relative));
    for (const { relative, name } of files) {
        const place = path.join(root, relative);
        if (await openFolder(path.dirname(place)) && leadsInside(root, place)) await zip.extract(name, place);
    }
    // Last, so that no file above was written through one. A link can lead to
    // another, and Windows has to know what is at the end of it.
    let waiting = links.map(link => ({ target: targetInside(root, link), place: path.join(root, link.relative) }))
        .filter(({ target }) => target);
    for (let left = Infinity; waiting.length > 0;) {
        const ready = waiting.length < left ? waiting.filter(({ target }) => fs.existsSync(target)) : waiting;
        left = waiting.length;
        for (const { target, place } of ready) {
            if (await openFolder(path.dirname(place))) await makeLink(target, place);
        }
        waiting = waiting.filter(link => !ready.includes(link));
    }
}

async function makeLink(target, place, { absolute = false } = {}) {
    const stat = await fs.promises.stat(target).catch(() => null);
    const isDir = !!stat?.isDirectory();
    try {
        if (process.platform === 'win32' && isDir) {
            // A junction needs no administrator rights
            await fs.promises.symlink(target, place, 'junction');
        } else {
            const written = absolute ? target : path.relative(path.dirname(place), target) || '.';
            await fs.promises.symlink(written, place, isDir ? 'dir' : 'file');
        }
    } catch (err) {
        if (err.code === 'EEXIST') return; // kept from before
        if (err.code !== 'EPERM') throw err;
        // Windows may not allow a link to a file, so it gets the file itself
        if (stat?.isFile()) await fs.promises.copyFile(target, place);
    }
}

/**
 * Work out what a restore does with the server's folder as it is now. Nothing
 * is changed.
 *
 * What a link out of the folder led to isn't in the backup. So whatever is
 * there now is kept, be it that link or something else, and nothing is ever
 * put back that leads out of the folder unless the server has it already.
 *
 * Returns the paths to `remove`, the size of them as `freed`, the links to make
 * again as `relink`, and as `kept` and `missing` the names the backup lacks.
 */
async function planRestore(serverDir, links) {
    const root = await fs.promises.realpath(serverDir);
    const plan = { remove: [], freed: 0, relink: [], kept: [], missing: [] };
    const keep = [path.join(root, 'logs')];
    for (const link of links) {
        if (targetInside(root, link)) continue;
        const name = link.relative.split(path.sep).join('/');
        const place = path.join(root, link.relative);
        const now = await fs.promises.lstat(place).catch(() => null);
        const parent = await fs.promises.realpath(path.dirname(place)).catch(() => null);
        const isInside = parent !== null && isWithin(root, parent);
        // A folder it's in is a link itself, and is about to become a real one
        if (!now || (!isInside && !now.isSymbolicLink())) {
            plan.missing.push(name);
            continue;
        }
        if (isInside) {
            keep.push(path.join(parent, path.basename(place)));
        } else {
            const target = path.resolve(parent, await fs.promises.readlink(place));
            plan.relink.push({ place, target });
        }
        const before = path.resolve(path.dirname(place), link.target);
        const isSame = now.isSymbolicLink() && await leadsToSame(place, before);
        if (!isSame || await isWorld(place)) plan.kept.push(name);
    }

    const collect = async (folder) => {
        for (const name of await fs.promises.readdir(folder)) {
            const place = path.join(folder, name);
            if (keep.some(kept => isWithin(kept, place))) continue;
            const stat = await fs.promises.lstat(place);
            if (stat.isDirectory() && keep.some(kept => isWithin(place, kept))) {
                await collect(place);
            } else {
                plan.remove.push(place);
                plan.freed += stat.isDirectory() ? getDirectorySize(place) : stat.isFile() ? stat.size : 0;
            }
        }
    };
    await collect(root);
    return plan;
}

async function leadsToSame(link, target) {
    const real = await fs.promises.realpath(link).catch(() => null);
    return real !== null && real === await fs.promises.realpath(target).catch(() => null);
}

/** Make the links again that planRestore found, once the files are back. */
async function relinkServerFiles({ relink }) {
    for (const { place, target } of relink) {
        await fs.promises.mkdir(path.dirname(place), { recursive: true });
        await makeLink(target, place, { absolute: true });
    }
}

// `"world"`, or `"world" and 2 more`
const nameList = (names) => `"${names[0]}"${names.length > 1 ? ` and ${names.length - 1} more` : ''}`;

/** What to say about the names a backup lacks, or null if there are none. */
function describeGaps({ kept, missing }) {
    const said = [];
    if (kept.length > 0) {
        said.push(`This backup doesn't include ${nameList(kept)}, so the current ${kept.length > 1 ? 'ones were' : 'one was'} kept.`);
    }
    if (missing.length > 0) said.push(`This backup doesn't include ${nameList(missing)}.`);
    return said.join(' ') || null;
}

module.exports = {
    addServerFiles, assertFits, readServerEntries, targetInside, extractServerEntries,
    planRestore, relinkServerFiles, describeGaps, nameList
};
