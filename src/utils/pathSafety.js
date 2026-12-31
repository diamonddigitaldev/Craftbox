const fs = require('fs');
const path = require('path');

// Whether `target` is written as `baseDir` or something beneath it. Reads
// nothing from the disk.
function isWrittenInside(baseDir, target) {
    const relative = path.relative(path.resolve(baseDir), path.resolve(target));
    return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

// Verify `target` resolves to a location strictly inside `baseDir`, even
// when intermediate directories are symlinks. A path that is already outside as
// written is refused before the disk is asked about it.
function isPathInside(baseDir, target) {
    return isWrittenInside(baseDir, target) && leadsInside(baseDir, target);
}

// Whether `target` really is in `baseDir` once every link in both is followed,
// however it is written. Only for a path isPathInside has allowed: this asks
// the disk about it, wherever it is. `target` may not yet exist
// (e.g. on write) — realpath the deepest existing ancestor and check that.
// path.resolve alone only normalizes the path string; it does not follow
// symlinks, so a symlink inside the server dir pointing at /etc/passwd
// would pass a naive startsWith() containment check.
function leadsInside(baseDir, target) {
    let realBase;
    try {
        realBase = fs.realpathSync(baseDir);
    } catch {
        return false;
    }

    let probe = path.resolve(target);
    for (;;) {
        // lstat, so a link is checked like any other entry
        try {
            fs.lstatSync(probe);
            break;
        } catch (err) {
            if (!['ENOENT', 'ENOTDIR'].includes(err.code)) return false;
        }
        const parent = path.dirname(probe);
        if (parent === probe) return false; // hit FS root without finding anything
        probe = parent;
    }

    let realProbe;
    try {
        realProbe = fs.realpathSync(probe);
    } catch {
        return false;
    }

    return realProbe === realBase || realProbe.startsWith(realBase + path.sep);
}

// Whether `target` itself sits in `baseDir`, wherever it leads if it's a link.
// Only for removing it: that takes away the link and leaves its target alone.
function isEntryInside(baseDir, target) {
    const entry = path.resolve(target);
    return entry !== path.resolve(baseDir) && isPathInside(baseDir, path.dirname(entry));
}

// Whether `name` is a single file name, on Linux and Windows alike.
function isPlainName(name) {
    return typeof name === 'string' && !/^[. ]*$/.test(name) && !/[\\/\0]/.test(name);
}

module.exports = { isPathInside, leadsInside, isEntryInside, isPlainName };
