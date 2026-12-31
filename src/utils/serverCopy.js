const fs = require('fs');
const path = require('path');
const { readLevelName } = require('../mc/serverProperties');

// Whether `target` is `dir` or somewhere beneath it. Text only: links are
// followed by the caller.
function isWithin(dir, target) {
    const relative = path.relative(dir, target);
    return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

// path.relative, as Windows ignores case in names
const isSamePlace = (a, b) => path.relative(a, b) === '';

// The real path of something that may not exist, through the nearest folder
// above it that does. Windows has two spellings of a long folder name.
async function realPlace(place) {
    const parent = path.dirname(place);
    return fs.promises.realpath(place).catch(async () =>
        parent === place ? place : path.join(await realPlace(parent), path.basename(place)));
}

// Where the server keeps its worlds, relative to its folder. Bukkit's
// world-container puts them in a folder of their own.
async function worldContainer(root) {
    const config = await fs.promises.readFile(path.join(root, 'bukkit.yml'), 'utf8').catch(() => '');
    const setting = /^[ \t]+world-container:[ \t]*(?:"([^"\n]*)"|'([^'\n]*)'|([^#\n]*))/m.exec(config);
    return (setting?.[1] ?? setting?.[2] ?? setting?.[3] ?? '').trim() || '.';
}

// The three folders one world uses: Paper, Purpur and Folia split it.
const splitFolders = (level) => [level, `${level}_nether`, `${level}_the_end`];

function refusal(message) {
    return Object.assign(new Error(message), { status: 409 });
}

// The names Minecraft gives a world's region files, and its files for each player
const WORLD_FILE = /^(?:r\.-?\d+\.-?\d+\.mca|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.(?:dat|json))$/i;
// The parts of a world that can't be left out without saying so
const WORLD_PART = /^(?:region|entities|poi|dimensions|DIM-?\d+|playerdata|players|stats|advancements|data)$/i;
// Linux keeps this at the root of a disk, for root alone to read
const DISK_FOLDER = 'lost+found';

const namesIn = (folder) => fs.promises.readdir(folder).catch(() => []);
// Whether `place` is there but can't be read
const isUnreadable = (place) => fs.promises.readdir(place).then(() => false, err => !['ENOENT', 'ENOTDIR'].includes(err.code));

async function isWorld(folder) {
    const names = await namesIn(folder);
    return names.includes('level.dat') || names.includes('level.dat_old');
}

// Whether `folder`, linked from `relative` in a world, holds what Minecraft
// keeps there
async function isPartOfWorld(folder, relative) {
    const [parent, name] = ['', ...relative.split(path.sep)].slice(-2);
    // dimensions/<namespace>/<name> each hold what a DIM folder does
    let places = [folder];
    const levels = name === 'dimensions' ? 2 : parent === 'dimensions' ? 1 : 0;
    for (let i = 0; i < levels; i++) {
        places = (await Promise.all(places.map(async place =>
            (await namesIn(place)).map(child => path.join(place, child))))).flat();
    }
    for (const place of places) {
        for (const inner of ['.', 'region', 'data']) {
            if ((await namesIn(path.join(place, inner))).some(file => WORLD_FILE.test(file))) return true;
        }
    }
    return name === 'data' && (await namesIn(folder)).some(file => file.endsWith('.dat'));
}

/**
 * Work out what goes in an archive of a server's folder, by the same rules as
 * a copy of it, except that a link out of the folder is only followed when it
 * leads to a world, or to part of one:
 *
 * - A folder around a linked world is followed for its worlds alone.
 * - Every other link out of the folder stays a link, inside a world too.
 * - The logs are included.
 *
 * `action` is what the refusal says can't be done to the world. Without it a
 * world that can't be read stays a link. Returns { entries, bytes, world }, where
 * `world` is the main world's place in the folder, or null if it has none. An entry's `name` is its place in the archive, and `from`
 * the file or folder to read. A link has a `target` instead: relative when it
 * leads within the folder, and absolute when it doesn't.
 */
async function planServerArchive(serverDir, { action = null } = {}) {
    const root = await fs.promises.realpath(serverDir);
    const { steps, bytes, world } = await planServerCopy(root, root, { includeWorld: true, archive: { action } });
    const entries = [];
    for (const { type, from, to, target } of steps) {
        const name = path.relative(root, to).split(path.sep).join('/');
        if (!name) continue;
        if (type !== 'link') {
            entries.push({ type, name, from });
        } else if (isWithin(root, target)) {
            entries.push({ type, name, target: path.relative(path.dirname(to), target) || '.' });
        } else {
            entries.push({ type, name, target });
        }
    }
    return { entries, bytes, world };
}

/**
 * Work out how to copy a server's folder so the copy never uses the original's
 * world.
 *
 * - A link within the folder leads to the same place in the copy.
 * - A world that links out of the folder is copied for real, and so is anything
 *   a world's own links lead to. So is server.properties, which gets the
 *   copy's own port.
 * - Any other link out of the folder (a shared mods folder, say) stays a link.
 * - Without the world, the folders level-name names are left out, and so are
 *   other worlds that link out of the folder.
 * - The logs stay behind.
 *
 * Nothing is written. Returns the steps for runServerCopy and the bytes needed.
 * `archive` is for planServerArchive, which has rules of its own.
 */
async function planServerCopy(sourceDir, newDir, { includeWorld, archive = null }) {
    const root = await fs.promises.realpath(sourceDir);
    const container = path.normalize(await worldContainer(root));
    const level = path.normalize(readLevelName(root));
    const outside = [container, level, path.join(container, level)].some(place =>
        path.isAbsolute(place) || place === '..' || place.startsWith('..' + path.sep));
    // The copy keeps both settings, so it would open the original's world
    if (outside && !archive) {
        throw refusal("This server can't be duplicated because its world is outside its folder.");
    }
    // "." keeps the world loose in the server's own folder
    const looseWorld = path.resolve(root, container, level) === root;
    const current = looseWorld || outside ? [] : splitFolders(path.join(container, level));

    // The default names count too, in case a world was generated under them
    // before level-name changed. So does the folder one of them links to, when
    // that is in the server's folder as well.
    const worlds = new Set();
    for (const name of [...current, ...splitFolders('world'), ...splitFolders(path.join(container, 'world'))]) {
        const folder = path.resolve(root, name);
        for (const place of [folder, await fs.promises.realpath(folder).catch(() => folder)]) {
            if (place !== root && isWithin(root, place)) worlds.add(path.relative(root, place));
        }
    }
    const isLeftOut = (relative) => !includeWorld && [...worlds].some(world => isWithin(world, relative));
    const isNear = (names, relative) => names.some(name => isWithin(name, relative) || isWithin(relative, name));

    // Where in the copy each folder linked from outside went, by its real path
    const copied = new Map();
    const steps = [];
    let bytes = 0;

    // A running server can remove a file while its size is being checked
    const ignoreMissing = (err) => { if (err.code !== 'ENOENT') throw err; };

    // `inWorld` is whether `from` is part of a world being copied. `chain` holds
    // the real folders followed to reach it, so a link that leads back up to
    // one of them is caught rather than followed forever.
    async function walk(from, relative, inWorld, chain) {
        const to = path.join(newDir, relative);
        const stat = await fs.promises.lstat(from).catch(ignoreMissing);
        if (!stat) return;
        if (stat.isSymbolicLink()) return walkLink(from, relative, inWorld, chain);
        if (stat.isDirectory()) {
            steps.push({ type: 'dir', from, to, mode: stat.mode & 0o7777 });
            const names = await fs.promises.readdir(from).catch(ignoreMissing) || [];
            const nowInWorld = inWorld || (relative !== '' && names.includes('level.dat'))
                || [...worlds].some(world => isWithin(world, relative));
            // The world first, so a second link to its folder becomes the link
            const children = names.map(name => path.join(relative, name));
            const near = new Set(children.filter(child => isNear(current, child)));
            for (const child of [...near, ...children.filter(child => !near.has(child))]) {
                if ((!archive && isSamePlace(child, 'logs')) || isLeftOut(child)) continue;
                if (archive && path.basename(child) === DISK_FOLDER) continue;
                await walk(path.join(from, path.basename(child)), child, nowInWorld, chain);
            }
        } else if (stat.isFile()) {
            steps.push({ type: 'file', from, to });
            bytes += stat.size;
        }
        // Pipes and sockets belong to a running program, so aren't copied
    }

    async function walkLink(from, relative, inWorld, chain) {
        const to = path.join(newDir, relative);
        const isProperties = isSamePlace(relative, 'server.properties');

        let target;
        try {
            target = await fs.promises.realpath(from);
        } catch {
            // The world may be on a disk that isn't there right now
            if (archive) await refuseIfMissed(relative, inWorld);
            else if (inWorld || (includeWorld && isNear(current, relative))) throw cannotOpen(relative, 'copied');
            if (archive || (!isProperties && !isNear([...worlds], relative))) await keepLink(from, to);
            return;
        }

        const inside = placeInCopy(target);
        if (inside !== null) {
            if (!isLeftOut(inside)) await linkInside(to, inside, target);
            return;
        }

        const parents = [...chain, await fs.promises.realpath(path.dirname(from))];
        const loops = parents.some(parent => isWithin(target, parent));
        if (archive) {
            if (loops) return keepLink(from, to, target);
            if (await isUnreadable(target)) await refuseIfMissed(relative, inWorld);
            if (await isEmptyWorld(target, relative)) {
                throw refusal(`The world can't be ${archive.action} because the link "${shown(relative)}" leads to an empty folder.`);
            }
            const isPlace = inWorld || [...worlds].some(world => isWithin(world, relative));
            if (await isWorld(target) || (isPlace && await isPartOfWorld(target, relative))) {
                copied.set(target, relative);
                return walk(target, relative, true, parents);
            }
            if (isAroundWorld(relative) && await holdsWorlds(target, relative)) return walkAround(target, relative, parents);
            return keepLink(from, to, target);
        }

        const holdsWorld = looseWorld || isNear([...worlds], relative);
        if (!inWorld && !isProperties && !holdsWorld) {
            if (!fs.existsSync(path.join(target, 'level.dat'))) return keepLink(from, to, target);
            if (!includeWorld) return;
        }

        if (loops) {
            throw refusal("The world can't be copied because its folder links back to itself.");
        }
        copied.set(target, relative);
        await walk(target, relative, inWorld, parents);
    }

    const shown = (relative) => relative.split(path.sep).join('/');
    const cannotOpen = (relative, action) =>
        refusal(`The world can't be ${action} because the link "${shown(relative)}" can't be opened.`);

    // An archive without the world, or without a part of it, isn't made quietly
    async function refuseIfMissed(relative, inWorld) {
        if (!archive.action) return;
        if ((inWorld && await isWorldPart(relative)) || current.some(world => isWithin(relative, world))) {
            throw cannotOpen(relative, archive.action);
        }
    }

    // Whether `relative` is where Minecraft keeps such a part. A mod or datapack
    // in a world can have a data folder of its own, which isn't one.
    const isWorldPart = (relative) => WORLD_PART.test(path.basename(relative)) && holdsParts(path.dirname(relative));
    async function holdsParts(relative) {
        if (relative === '.') return looseWorld;
        if (worlds.has(relative) || await isWorld(path.join(root, relative))) return true;
        if (/^(?:DIM-?\d+|players)$/i.test(path.basename(relative))) return holdsParts(path.dirname(relative));
        // dimensions/<namespace>/<name>, where the name can have folders too
        const parts = relative.split(path.sep);
        const at = parts.lastIndexOf('dimensions', -3);
        return at !== -1 && holdsParts(parts.slice(0, at).join(path.sep) || '.');
    }

    // A disk that isn't mounted often leaves an empty folder where it goes. The
    // world of a server that has never run may well be empty.
    async function isEmptyWorld(target, relative) {
        if (!archive.action || current.length === 0 || !fs.existsSync(path.join(root, 'logs', 'latest.log'))) return false;
        if (!isWithin(relative, current[0]) && !isSamePlace(relative, path.join(current[0], 'region'))) return false;
        const names = await fs.promises.readdir(target).catch(() => null);
        return names !== null && names.every(name => name === DISK_FOLDER);
    }

    const isAroundWorld = (relative) => [...worlds].some(world => isWithin(relative, world));

    // Whether a linked folder around the places for worlds has one in it
    async function holdsWorlds(folder, relative) {
        for (const name of await namesIn(folder)) {
            const [inner, place] = [path.join(folder, name), path.join(relative, name)];
            if (await isUnreadable(inner)) await refuseIfMissed(place, false);
            if (await isWorld(inner)) return true;
            if (isAroundWorld(place) && (await isPartOfWorld(inner, place) || await holdsWorlds(inner, place))) return true;
        }
        return false;
    }

    // Only the worlds in such a folder, with links to whatever else it holds
    async function walkAround(folder, relative, chain) {
        const { mode } = await fs.promises.stat(folder);
        steps.push({ type: 'dir', from: folder, to: path.join(newDir, relative), mode: mode & 0o7777 });
        const children = [];
        for (const name of await namesIn(folder)) {
            const stat = await fs.promises.lstat(path.join(folder, name)).catch(ignoreMissing);
            if (stat && name !== DISK_FOLDER) children.push({ name, stat });
        }
        // The real folders first, so a second link to one becomes the link
        children.sort((a, b) => a.stat.isSymbolicLink() - b.stat.isSymbolicLink());
        for (const { name, stat } of children) {
            const [inner, place] = [path.join(folder, name), path.join(relative, name)];
            if (await isUnreadable(inner)) await refuseIfMissed(place, false);
            if (stat.isSymbolicLink()) {
                await walkLink(inner, place, false, chain);
            } else if (await isWorld(inner) || (isAroundWorld(place) && await isPartOfWorld(inner, place))) {
                copied.set(inner, place);
                await walk(inner, place, true, chain);
            } else if (isAroundWorld(place) && await holdsWorlds(inner, place)) {
                await walkAround(inner, place, chain);
            } else {
                steps.push({ type: 'link', to: path.join(newDir, place), target: inner, isDir: stat.isDirectory() });
            }
        }
    }

    // Where the copy has its own version of `target`, or null if it has none.
    function placeInCopy(target) {
        for (const [folder, place] of [[root, ''], ...copied]) {
            if (isWithin(folder, target)) return path.join(place, path.relative(folder, target));
        }
        return null;
    }

    async function linkInside(to, inside, target) {
        const isDir = (await fs.promises.stat(target)).isDirectory();
        steps.push({ type: 'link', to, target: path.join(newDir, inside), isDir, relative: true });
    }

    async function keepLink(from, to, realTarget = null) {
        let target = path.resolve(path.dirname(from), await fs.promises.readlink(from));
        // One that leads nowhere can still name a place in the original
        for (const original of [root, path.resolve(sourceDir)]) {
            if (isWithin(original, target)) target = path.resolve(newDir, path.relative(original, target));
        }
        const real = await realPlace(target);
        if (isWithin(root, real)) target = path.resolve(newDir, path.relative(root, real));
        const isDir = await fs.promises.stat(from).then(s => s.isDirectory(), () => false);
        steps.push({ type: 'link', to, target, isDir, realTarget });
    }

    await walk(root, '', looseWorld && includeWorld, []);

    // A link kept early on can lead into a folder that was copied later
    const settled = steps.flatMap(step => {
        const inside = step.realTarget ? placeInCopy(step.realTarget) : null;
        if (inside === null) return [step];
        return isLeftOut(inside) ? [] : [{ ...step, target: path.join(newDir, inside), relative: true }];
    });
    return { steps: settled, bytes, world: current[0] ?? null };
}

/** Make the copy planServerCopy worked out. */
async function runServerCopy({ steps }) {
    for (const step of steps) {
        if (step.type === 'dir') {
            await fs.promises.mkdir(step.to, { recursive: true });
        } else if (step.type === 'file') {
            await fs.promises.copyFile(step.from, step.to);
        } else {
            // A junction needs no administrator rights on Windows
            const windowsFolder = process.platform === 'win32' && step.isDir;
            const target = step.relative && !windowsFolder ? path.relative(path.dirname(step.to), step.target) || '.' : path.resolve(step.target);
            await fs.promises.symlink(target, step.to, windowsFolder ? 'junction' : step.isDir ? 'dir' : 'file');
        }
    }
    // Last, and deepest first, so a read-only folder can still be filled
    for (const step of [...steps].reverse()) {
        // Craftbox and the server write here, whatever the original allowed.
        // Some disks have no permissions to set, which is no reason to fail.
        if (step.type === 'dir') await fs.promises.chmod(step.to, step.mode | 0o700).catch(() => {});
    }
}

module.exports = { DISK_FOLDER, isWithin, planServerArchive, planServerCopy, runServerCopy };
