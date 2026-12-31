const fs = require('fs');
const path = require('path');
const { pipeline } = require('stream/promises');
const { formatSize } = require('./formatSize');
const { leadsInside } = require('./pathSafety');
const { DISK_FOLDER, isWithin, planServerArchive } = require('./serverCopy');

const LINK_MODE = 0o120000;
// The longest path Linux allows. A link's entry holds only where it leads.
const MAX_TARGET = 4096;
// As many links as Linux follows to open one path
const MAX_LINKS = 40;
// How a disk that holds no links refuses one. Windows also needs administrator
// rights for a link to a file.
const NO_LINKS = ['EPERM', 'EOPNOTSUPP', 'ENOTSUP', 'ENOSYS'];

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
 * with its `relative` path in the server's folder. A link has its `target` too,
 * and the place it ends up `inside` the folder, or null if it leads out of it.
 * Throws if an entry would land outside the folder, or beneath a link or file.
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
            // Windows writes \\ between folders, and the archive may be from there
            const target = (await zip.entryData(entry.name)).toString('utf8').replace(/\\/g, '/');
            found.links.push({ relative, target, name: entry.name });
        } else {
            found.files.push({ relative, name: entry.name, size: entry.size });
            found.bytes += entry.size;
        }
    }

    const links = new Map(found.links.map(link => [keyOf(link.relative), link.target]));
    const files = new Set(found.files.map(file => keyOf(file.relative)));
    const dirs = new Set(found.dirs.map(dir => keyOf(dir.relative)));
    const hasClash = ({ relative }) => {
        const key = keyOf(relative);
        if (links.has(key) && (files.has(key) || dirs.has(key))) return true;
        for (let above = path.dirname(key); above !== '.'; above = path.dirname(above)) {
            if (links.has(above) || files.has(above)) return true;
        }
        return false;
    };
    const clash = [...found.files, ...found.dirs, ...found.links].find(hasClash);
    if (clash) throw new Error(`Zip entry escapes target directory: ${clash.name || clash.relative}`);
    for (const link of found.links) link.inside = followInside(links, link);
    return found;
}

// Windows ignores case in names
const keyOf = (relative) => process.platform === 'win32' ? relative.toLowerCase() : relative;

// Where a link ends up in the server's folder, through any other link in the
// archive. Null if it leads out on the way, on Linux or Windows.
function followInside(links, { relative, target }) {
    const at = path.dirname(relative).split(path.sep).filter(part => part !== '.');
    let waiting = [target];
    for (let followed = 0; waiting.length > 0;) {
        const next = waiting.shift();
        if (next.includes('/') || /^[a-z]:/i.test(next)) {
            if (path.posix.isAbsolute(next) || /^[a-z]:/i.test(next)) return null;
            waiting = [...next.split('/'), ...waiting];
        } else if (next === '..') {
            if (at.length === 0) return null;
            at.pop();
        } else if (next !== '' && next !== '.') {
            at.push(next);
            const leads = links.get(keyOf(at.join(path.sep)));
            if (leads === undefined) continue;
            if (++followed > MAX_LINKS) return null;
            at.pop();
            waiting.unshift(leads);
        }
    }
    return at.join(path.sep) || '.';
}

/**
 * Unpack sorted entries into the server's folder. Nothing is written through a
 * link that leads out of it. Returns the names of any links that couldn't be made.
 */
async function extractServerEntries(zip, serverDir, { files, dirs, links }) {
    // Both ends of a link need it, or the link would lead out and back in
    const root = await fs.promises.realpath(serverDir);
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
        if (!await openFolder(path.dirname(place)) || !leadsInside(root, place)) continue;
        // The logs folder is kept, and a file never goes in place of a folder
        if (fs.statSync(place, { throwIfNoEntry: false })?.isDirectory()) continue;
        // Not zip.extract, which picks another place if there's a folder here
        await pipeline(await zip.stream(name), fs.createWriteStream(place));
    }
    // Last, so that no file above was written through one
    const refused = [];
    let copies = [];
    for (const { relative, inside } of links) {
        if (inside === null) continue;
        const link = {
            name: relative.split(path.sep).join('/'), place: path.join(root, relative), target: path.join(root, inside)
        };
        if (!await openFolder(path.dirname(link.place)) || !leadsInside(root, link.target)) refused.push(link.name);
        else if (!await makeLink(link.target, link.place)) copies.push(link);
    }
    // A disk that holds no links gets copies. One that others are copied into
    // waits for them, or it would lack what they hold.
    while (copies.length > 0) {
        const next = copies.find(({ target }) =>
            !copies.some(({ place }) => place !== target && isWithin(target, place))) || copies[0];
        copies = copies.filter(link => link !== next);
        if (!await copyInstead(next)) refused.push(next.name);
    }
    return refused;
}

async function copyInstead({ target, place }) {
    if (!fs.existsSync(target) || fs.existsSync(place)) return false;
    try {
        await fs.promises.cp(target, place, { recursive: true });
        return true;
    } catch {
        await fs.promises.rm(place, { recursive: true, force: true });
        return false;
    }
}

// Make a link at `place`. Returns false if that isn't possible there.
async function makeLink(target, place, { isOutside = false } = {}) {
    const stat = await fs.promises.stat(target).catch(() => null);
    const isDir = !!stat?.isDirectory();
    try {
        if (process.platform === 'win32' && isDir) {
            // A junction needs no administrator rights
            await fs.promises.symlink(target, place, 'junction');
        } else {
            // From where the folder really is, as that's where .. starts
            const folder = await fs.promises.realpath(path.dirname(place));
            const written = isOutside ? target : path.relative(folder, target) || '.';
            await fs.promises.symlink(written, place, isDir ? 'dir' : 'file');
        }
        return true;
    } catch (err) {
        // One may have been kept from before
        if (err.code === 'EEXIST') return (await fs.promises.lstat(place)).isSymbolicLink();
        if (!NO_LINKS.includes(err.code)) throw err;
        return false;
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
 * `needed` is the space the backup's files take up. Throws, with a status, if a
 * folder that has to go can't be read, as it couldn't be emptied either.
 */
async function planRestore(serverDir, { files, links, bytes }) {
    const root = await fs.promises.realpath(serverDir);
    const plan = { remove: [], needed: bytes, freed: 0, relink: [], kept: [], missing: [] };
    const logs = path.join(root, 'logs');
    const keep = [logs];
    const outside = links.filter(({ inside }) => inside === null);
    // The links that a backup made now would follow to a world
    const now = outside.length === 0 ? null : await planServerArchive(root).catch(() => null);
    const followed = new Set(now?.entries.filter(entry => entry.type !== 'link').map(entry => entry.name));
    const isWorldLink = ({ relative }, name) => !now || followed.has(name) || (now.world !== null && isWithin(relative, now.world));
    for (const link of outside) {
        const name = link.relative.split(path.sep).join('/');
        const place = path.join(root, link.relative);
        const stat = await fs.promises.lstat(place).catch(() => null);
        const parent = await fs.promises.realpath(path.dirname(place)).catch(() => null);
        const isInside = parent !== null && isWithin(root, parent);
        // A folder it's in is a link itself, and is about to become a real one
        if (!stat || (!isInside && !stat.isSymbolicLink())) {
            plan.missing.push(name);
            continue;
        }
        if (isInside) {
            keep.push(path.join(parent, path.basename(place)));
        } else {
            const target = path.resolve(parent, await fs.promises.readlink(place));
            plan.relink.push({ name, place, target });
        }
        const before = path.resolve(path.dirname(place), link.target);
        const isSame = stat.isSymbolicLink() && await leadsToSame(place, before);
        if (!isSame || isWorldLink(link, name)) plan.kept.push(name);
    }

    // The logs are written over, not removed
    for (const { relative, size } of files) {
        const place = path.join(root, relative);
        if (!isWithin(logs, place)) continue;
        if (!leadsInside(root, place)) plan.needed -= size;
        else plan.freed += fs.statSync(place, { throwIfNoEntry: false })?.size || 0;
    }

    // What to remove in a folder, and whether that is all it holds. A folder that
    // keeps something stays, and so does one that is a disk of its own.
    // A running server can delete one meanwhile.
    const orGone = (err) => {
        if (err.code === 'ENOENT') return null;
        throw Object.assign(err, { status: 409 });
    };
    const collect = async (folder, dev) => {
        const found = { remove: [], isAll: true };
        for (const name of await fs.promises.readdir(folder).catch(orGone) || []) {
            const place = path.join(folder, name);
            const isKept = name === DISK_FOLDER || keep.some(kept => isWithin(kept, place));
            const stat = isKept ? null : await fs.promises.lstat(place).catch(orGone);
            if (!stat && !isKept) continue;
            const inner = stat?.isDirectory() ? await collect(place, stat.dev) : null;
            if (stat && (!inner || (inner.isAll && stat.dev === dev))) {
                found.remove.push(place);
                if (stat.isFile()) plan.freed += stat.size;
            } else {
                found.isAll = false;
                for (const each of inner?.remove || []) found.remove.push(each);
            }
        }
        return found;
    };
    plan.remove = (await collect(root, (await fs.promises.lstat(root)).dev)).remove;
    return plan;
}

async function leadsToSame(link, target) {
    const real = await fs.promises.realpath(link).catch(() => null);
    return real !== null && real === await fs.promises.realpath(target).catch(() => null);
}

/**
 * Make the links again that planRestore found, once the files are back. Returns
 * the names of any that couldn't be made.
 */
async function relinkServerFiles({ relink }) {
    const refused = [];
    for (const { name, place, target } of relink) {
        await fs.promises.mkdir(path.dirname(place), { recursive: true });
        if (!await makeLink(target, place, { isOutside: true })) refused.push(name);
    }
    return refused;
}

// `"world"`, or `"world" and 2 more`
const nameList = (names) => `"${names[0]}"${names.length > 1 ? ` and ${names.length - 1} more` : ''}`;

/** What to say about links that couldn't be made, if there are any. */
const describeRefused = (names) => names.length > 0 ? `Couldn't restore the link ${nameList(names)}.` : null;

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
    addServerFiles, assertFits, readServerEntries, extractServerEntries,
    planRestore, relinkServerFiles, describeGaps, describeRefused, nameList
};
