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
 */
async function planServerCopy(sourceDir, newDir, { includeWorld }) {
    const root = await fs.promises.realpath(sourceDir);
    const container = path.normalize(await worldContainer(root));
    const level = path.normalize(readLevelName(root));
    // The copy keeps both settings, so it would open the original's world
    if ([container, level, path.join(container, level)].some(place =>
        path.isAbsolute(place) || place === '..' || place.startsWith('..' + path.sep))) {
        throw refusal("This server can't be duplicated because its world is outside its folder.");
    }
    // "." keeps the world loose in the server's own folder
    const looseWorld = path.resolve(root, container, level) === root;
    const current = looseWorld ? [] : splitFolders(path.join(container, level));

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
            steps.push({ type: 'dir', to, mode: stat.mode & 0o7777 });
            const names = await fs.promises.readdir(from).catch(ignoreMissing) || [];
            const isWorld = inWorld || (relative !== '' && names.includes('level.dat'))
                || [...worlds].some(world => isWithin(world, relative));
            // The world first, so a second link to its folder becomes the link
            const children = names.map(name => path.join(relative, name));
            const near = new Set(children.filter(child => isNear(current, child)));
            for (const child of [...near, ...children.filter(child => !near.has(child))]) {
                if (isSamePlace(child, 'logs') || isLeftOut(child)) continue;
                await walk(path.join(from, path.basename(child)), child, isWorld, chain);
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
            if (inWorld || (includeWorld && isNear(current, relative))) {
                throw refusal(`The world can't be copied because the link "${relative.split(path.sep).join('/')}" can't be opened.`);
            }
            if (!isProperties && !isNear([...worlds], relative)) await keepLink(from, to);
            return;
        }

        const inside = placeInCopy(target);
        if (inside !== null) {
            if (!isLeftOut(inside)) await linkInside(to, inside, target);
            return;
        }

        const holdsWorld = looseWorld || isNear([...worlds], relative);
        if (!inWorld && !isProperties && !holdsWorld) {
            if (!fs.existsSync(path.join(target, 'level.dat'))) return keepLink(from, to, target);
            if (!includeWorld) return;
        }

        const parents = [...chain, await fs.promises.realpath(path.dirname(from))];
        if (parents.some(parent => isWithin(target, parent))) {
            throw refusal("The world can't be copied because its folder links back to itself.");
        }
        copied.set(target, relative);
        await walk(target, relative, inWorld, parents);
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
    return { steps: settled, bytes };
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

module.exports = { planServerCopy, runServerCopy };
