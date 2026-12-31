// Works out where every tag of Craftbox's Docker image should point. The publish
// workflow publishes by it, and its check compares it with what's on Docker Hub,
// so the two can't disagree.
//
//   latest, X, X.Y   the newest stable release, of all or of that line
//   beta             the newest beta or stable release
//   alpha            the newest release of any kind, such as an rc
//   next             the same as alpha, and gone once 1.4.0 is out
//
// So a tag never moves to a lower version, and a fix to an old line moves only
// that line's tags. An exact version's tag is made once, and never moves.
//
// A release runs the workflow in its own tag, and 1.3.3 and earlier don't have
// this. Copy this script and docker-image.yml to an old line before releasing
// from it, and never re-run the publish job of 1.3.3 or earlier: it would
// replace that version's image, and 1.3.1 or earlier would move "latest" back.
//
// It goes by published releases, not images. If a newer release's image failed,
// re-run that release to move the tags. Nothing here can delete next from
// Docker Hub. Once 1.4.0's image is up, delete it there by hand: that release's
// check fails until it's gone, and can then be re-run.
//
//   node .github/scripts/image-tags.mjs tags <version> [--published]
//   node .github/scripts/image-tags.mjs on-docker-hub <version>
//   node .github/scripts/image-tags.mjs check [--released <version>]
//
// tags prints the image's tags, its version first. With --published, it stops
// unless the version is a published release. on-docker-hub prints yes or no.
//
// check fails when any tag is wrong, and says what it points to and what it
// should. A release under a day old may still be on its way, so its version can
// be missing. With --released, that version must be there, and Docker Hub gets a
// few minutes to show it. Docker Hub keeps no history, so an exact version that
// was replaced within a week of its release isn't noticed.
//
// It reads GitHub and Docker Hub with no credentials (GH_TOKEN only raises
// GitHub's rate limit), and changes nothing.
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';

const REPO = 'diamonddigitaldev/Craftbox';
const IMAGE = 'willtda/craftbox';

// The stable release that ends next.
const NEXT_ENDS = '1.4.0';

// Releases whose image was never published, and won't be. They count for nothing.
const NO_IMAGE = new Set(['1.0.0-beta.22', '1.2.0-beta.2']);

// Images from before Craftbox had releases on GitHub.
const NO_RELEASE = new Set(['1.0.0-beta.1', '1.0.0-beta.2']);

// Releases whose image was first pushed over a week late, so it wasn't moved.
const PUSHED_LATE = new Set([]);

const DAY = 24 * 60 * 60 * 1000;
// An exact tag pushed this long after its release was moved, not just late.
const LATE = 7 * DAY;

const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

/** @returns {{ numbers: number[], pre: string[] } | null} null when it isn't a version */
function parse(version) {
    const m = VERSION.exec(version ?? '');
    return m && { numbers: m.slice(1, 4).map(Number), pre: m[4]?.split('.') ?? [] };
}

/** Semantic versioning's order: above 0 when a is higher than b. */
function compare(a, b) {
    const [x, y] = [parse(a), parse(b)];
    for (let i = 0; i < 3; i++) if (x.numbers[i] !== y.numbers[i]) return x.numbers[i] - y.numbers[i];
    if (!x.pre.length || !y.pre.length) return y.pre.length - x.pre.length;
    for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
        const [p, q] = [x.pre[i], y.pre[i]];
        if (p === q) continue;
        if (p === undefined) return -1;
        if (q === undefined) return 1;
        const [np, nq] = [/^\d+$/.test(p), /^\d+$/.test(q)];
        if (np && nq) return Number(p) - Number(q);
        if (np !== nq) return np ? -1 : 1;
        return p < q ? -1 : 1;
    }
    return 0;
}

const isStable = (version) => !parse(version).pre.length;
// Any other pre-release, such as an rc, is only for alpha.
const isForBeta = (version) => isStable(version) || parse(version).pre[0].toLowerCase() === 'beta';
const newest = (versions) => versions.reduce((best, v) => (best === null || compare(v, best) > 0 ? v : best), null);

/**
 * Where each tag should point. null is a tag that shouldn't be there.
 * @param {string[]} versions
 * @returns {Record<string, string | null>}
 */
export function tagTargets(versions) {
    const all = versions.filter((v) => parse(v) && !NO_IMAGE.has(v));
    const stable = all.filter(isStable);
    const lines = {};
    for (const version of stable) {
        const [major, minor] = parse(version).numbers;
        for (const line of [`${major}.${minor}`, `${major}`]) lines[line] = newest([version, lines[line] ?? version]);
    }
    const [latest, alpha] = [newest(stable), newest(all)];
    return {
        ...lines,
        latest: latest ?? alpha,
        beta: newest(all.filter(isForBeta)),
        alpha,
        next: latest && compare(latest, NEXT_ENDS) >= 0 ? null : alpha,
    };
}

/**
 * The tags a release's image gets: its version, then each tag that belongs to it.
 * @param {string} version The release being published
 * @param {string[]} released Every published release's version
 * @returns {string[]}
 */
export function imageTags(version, released) {
    if (!parse(version)) throw new Error(`"${version}" isn't a version.`);
    const targets = tagTargets([...released, version]);
    return [version, ...Object.keys(targets).filter((tag) => targets[tag] === version)];
}

/**
 * What's wrong with the image's tags on Docker Hub.
 * @param {{ version: string, at: number }[]} releases Every published release, and when it was
 * @param {Map<string, { digest: string, pushed: number }>} tags Every tag on Docker Hub
 * @param {{ now: number, justReleased?: string }} options
 * @returns {{ problems: { problem: string, fix?: string }[], waiting: string[] }}
 */
export function checkImage(releases, tags, { now, justReleased }) {
    const ours = releases.filter((r) => !NO_IMAGE.has(r.version));
    const missing = ours.filter((r) => !tags.has(r.version));
    const waiting = missing.filter((r) => r.version !== justReleased && now - r.at < DAY).map((r) => r.version);
    const problems = missing.filter((r) => !waiting.includes(r.version))
        .map(({ version }) => ({ problem: `${version} is released, but has no image.`, fix: 'Re-run its release, or add it to NO_IMAGE in image-tags.mjs if it won\'t get one.' }));

    // An exact tag that moved was pushed again long after its release, or now
    // names another version's image.
    for (const { version, at } of ours) {
        const pushed = tags.get(version)?.pushed;
        if (pushed - at > LATE && !PUSHED_LATE.has(version)) problems.push({
            problem: `${version} was pushed ${Math.floor((pushed - at) / DAY)} days after its release, and an exact version must never move.`,
            fix: 'If that was its first push, add it to PUSHED_LATE in image-tags.mjs.',
        });
    }
    // Left behind by a release that was withdrawn, or pushed by hand.
    const released = new Set(releases.map((r) => r.version));
    for (const [version, { pushed }] of tags) {
        if (parse(version) && !released.has(version) && !NO_RELEASE.has(version) && now - pushed >= DAY) problems.push({ problem: `${version} has an image, but isn't a published release.` });
    }
    const versionsOf = Map.groupBy([...tags.keys()].filter(parse), (v) => tags.get(v).digest);
    for (const same of versionsOf.values()) {
        if (same.length > 1) problems.push({ problem: `${same.sort(compare).join(' and ')} are the same image, and an exact version must never move.` });
    }

    const targets = tagTargets(releases.map((r) => r.version));
    for (const tag of new Set([...Object.keys(targets), ...[...tags.keys()].filter((t) => !parse(t))])) {
        const [got, want] = [tags.get(tag), targets[tag] ?? null];
        if (want ? got && tags.has(want) && got.digest === tags.get(want).digest : !got) continue;
        // A tag that should be gone waits for the newest stable release's image.
        if (waiting.includes(want ?? targets.latest)) continue;
        const named = !got ? 'nothing' : versionsOf.get(got.digest)?.join(' and ') ?? `an image with no version, ${got.digest}`;
        problems.push({
            problem: `${tag} points to ${named}, and should ${want ? `point to ${want}` : 'be gone'}.`,
            fix: !want ? 'Delete it on Docker Hub.' : tags.has(want) ? `docker buildx imagetools create -t ${IMAGE}:${tag} ${IMAGE}:${want}` : undefined,
        });
    }
    return { problems, waiting };
}

/** Fetches JSON, trying again when the answer is a passing failure. A 404 is null. */
async function read(url, headers = {}) {
    for (let attempt = 1; ; attempt++) {
        let failure;
        try {
            const response = await fetch(url, { headers, signal: AbortSignal.timeout(30_000) });
            if (response.ok) return await response.json();
            if (response.status === 404) return null;
            failure = new Error(`${new URL(url).host} answered ${response.status} for ${url}.`);
            if (response.status < 500 && response.status !== 429) attempt = 3;
        } catch (error) {
            failure = new Error(`Couldn't read ${url}: ${error.message}`, { cause: error });
        }
        if (attempt >= 3) throw failure;
        await sleep(attempt * 2000);
    }
}

async function readReleases() {
    const token = process.env.GH_TOKEN;
    const headers = { accept: 'application/vnd.github+json', ...(token && { authorization: `Bearer ${token}` }) };
    const releases = [];
    for (let page = 1; ; page++) {
        const some = await read(`https://api.github.com/repos/${REPO}/releases?per_page=100&page=${page}`, headers);
        if (!some) throw new Error(`GitHub has no ${REPO}.`);
        releases.push(...some);
        if (some.length < 100) break;
    }
    const found = releases.map((r) => ({ ...r, version: r.tag_name.replace(/^v/, '') }))
        .filter((r) => !r.draft && parse(r.version)).map((r) => ({ version: r.version, at: Date.parse(r.published_at) }));
    // There are always some, so none is a failed read.
    if (!found.length) throw new Error(`GitHub gave no releases for ${REPO}.`);
    return found;
}

async function readDockerHub() {
    const tags = new Map();
    let url = `https://hub.docker.com/v2/repositories/${IMAGE}/tags?page_size=100`;
    while (url) {
        const page = await read(url);
        if (!page) throw new Error(`Docker Hub has no ${IMAGE}.`);
        for (const { name, digest, tag_last_pushed: pushed } of page.results) {
            if (!digest || !pushed) throw new Error(`Docker Hub gave no digest or date for ${IMAGE}:${name}.`);
            tags.set(name, { digest, pushed: Date.parse(pushed) });
        }
        url = page.next;
    }
    return tags;
}

/**
 * Checks every tag on Docker Hub, and prints what it finds.
 * @param {{ justReleased?: string, wait?: number }} options wait: how long to give Docker Hub to catch up, in ms
 * @returns {Promise<boolean>} Whether every tag is right
 */
export async function check({ justReleased, wait = 0 } = {}) {
    const until = Date.now() + wait;
    let result;
    for (;;) {
        const releases = await readReleases();
        if (justReleased && !releases.some((r) => r.version === justReleased)) throw new Error(`${justReleased} isn't a published release.`);
        result = checkImage(releases, await readDockerHub(), { now: Date.now(), justReleased });
        if (!result.problems.length || Date.now() >= until) break;
        await sleep(15_000);
    }
    const { problems, waiting } = result;
    console.log(`${IMAGE} on Docker Hub:${problems.length || waiting.length ? '' : ' every tag is right.'}`);
    for (const { problem, fix } of problems) console.log(`  ${problem}${fix ? `\n      ${fix}` : ''}`);
    for (const version of waiting) console.log(`  ${version} was released under a day ago and isn't there yet, so its tags weren't checked.`);
    return !problems.length;
}

// Older versions of Node would skip what's below, and look like a pass.
if (import.meta.main === undefined) throw new Error('image-tags.mjs needs Node.js 24.2 or later.');

if (import.meta.main) {
    const { positionals, values } = parseArgs({ allowPositionals: true, options: { released: { type: 'string' }, published: { type: 'boolean' } } });
    const command = positionals[0];
    const version = positionals[1]?.replace(/^v/, '');
    const released = values.released?.replace(/^v/, '');
    if (command === 'tags') {
        const all = (await readReleases()).map((r) => r.version);
        if (values.published && !all.includes(version)) throw new Error(`${version} isn't a published release.`);
        console.log(imageTags(version, all).join('\n'));
    } else if (command === 'on-docker-hub') {
        if (!parse(version)) throw new Error(`"${version}" isn't a version.`);
        console.log(await read(`https://hub.docker.com/v2/repositories/${IMAGE}/tags/${version}`) ? 'yes' : 'no');
    } else if (command === 'check') {
        process.exitCode = await check({ justReleased: released, wait: released ? 5 * 60_000 : 0 }) ? 0 : 1;
    } else {
        console.error('Give tags or on-docker-hub with a version, or check.');
        process.exitCode = 2;
    }
}
