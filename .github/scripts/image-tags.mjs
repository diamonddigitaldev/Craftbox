// Works out which Docker tags a release gets. A tag that moves only ever moves
// to a higher version, so a late fix to an old line can't pull anyone back.
//
// A release runs the workflow in its own tag, and 1.3.1 and earlier don't have
// this. Copy this script and docker-image.yml to an old line before releasing
// from it, and never re-run the publish job of 1.3.1 or earlier: either one
// would move "latest" back.
//
//   latest, X, X.Y   the newest stable release, of all or of that line
//   beta             the newest beta or stable release
//   alpha, next      the newest release of any kind
//
// It goes by published releases, not images. If a newer release's image failed,
// re-run that release to move the tags.
//
// Reads the release's version from TAG and every published release's tag from
// stdin, one a line. Prints the tags, one a line.
import { text } from 'node:stream/consumers';

const VERSION = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

/** @returns {{ numbers: number[], pre: string[] } | null} null when it isn't a version */
function parse(tag) {
    const m = VERSION.exec(tag);
    return m && { numbers: m.slice(1, 4).map(Number), pre: m[4]?.split('.') ?? [] };
}

/** Semantic versioning's order: above 0 when a is higher than b. */
function compare(a, b) {
    for (let i = 0; i < 3; i++) if (a.numbers[i] !== b.numbers[i]) return a.numbers[i] - b.numbers[i];
    if (!a.pre.length || !b.pre.length) return b.pre.length - a.pre.length;
    for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i++) {
        const [x, y] = [a.pre[i], b.pre[i]];
        if (x === y) continue;
        if (x === undefined) return -1;
        if (y === undefined) return 1;
        const [nx, ny] = [/^\d+$/.test(x), /^\d+$/.test(y)];
        if (nx && ny) return Number(x) - Number(y);
        if (nx !== ny) return nx ? -1 : 1;
        return x < y ? -1 : 1;
    }
    return 0;
}

const isStable = (v) => !v.pre.length;
const isAlpha = (v) => /^alpha/i.test(v.pre[0] ?? '');

/**
 * @param {string} tag The release being published
 * @param {string[]} published Every published release's tag
 * @returns {string[]}
 */
export function imageTags(tag, published) {
    const version = parse(tag);
    if (!version) throw new Error(`"${tag}" isn't a version.`);
    const others = published.map(parse).filter(Boolean);
    const newest = (group) => group(version) && others.every((v) => !group(v) || compare(v, version) <= 0);

    const [major, minor] = version.numbers;
    const tags = [tag.replace(/^v/, '')];
    if (newest((v) => isStable(v) && v.numbers[0] === major && v.numbers[1] === minor)) tags.push(`${major}.${minor}`);
    if (newest((v) => isStable(v) && v.numbers[0] === major)) tags.push(`${major}`);
    if (newest(isStable)) tags.push('latest');
    if (newest((v) => !isAlpha(v))) tags.push('beta');
    if (newest(() => true)) tags.push('alpha', 'next');
    return tags;
}

if (import.meta.main) {
    const published = (await text(process.stdin)).split(/\s+/).filter(Boolean);
    // The release itself is always among them, so an empty list is a failed read
    if (!published.includes(process.env.TAG)) throw new Error(`${process.env.TAG} isn't in the list of published releases.`);
    console.log(imageTags(process.env.TAG, published).join('\n'));
}
