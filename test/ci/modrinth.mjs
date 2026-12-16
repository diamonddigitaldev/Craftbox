// Modrinth test: Craftbox's Modrinth integration against the real Modrinth,
// so it runs weekly rather than on every PR. The proxied search and
// lookups, installing a mod with its required dependency into a Fabric
// server and starting it with them loaded, a plugin into Paper, updating
// older mods, and with a version upgrade, and a whole server created from a
// published modpack, then started.
//
//   CRAFTBOX_URL=http://localhost:6464 node test/ci/modrinth.mjs

import {
    waitForPanel, openPanel, apiClient, provisionServer, waitForState, withUpstream, transientError,
    openSocket, createRunner, assert, assertStatus
} from './lib.mjs';

const PROVISION_TIMEOUT = 15 * 60_000;
const START_TIMEOUT = 10 * 60_000;
const FABRIC_API = 'P7dR8mSH';
// Simply Optimized: a small (a dozen or so server-side mods) Fabric pack
// built to run on servers too
const MODPACK = 'BYfVnHa7';

// The Minecraft version the update checks start from: old enough that the
// mods have newer versions for it, and newer ones for later Minecraft
const OLD_MC = '1.21.4';

const run = createRunner('Modrinth test');
await waitForPanel();
const panel = await openPanel();
const api = apiClient(panel.key);

// A Modrinth lookup through Craftbox, which answers 502 or 429 when
// Modrinth is down or rate limiting
async function modrinth(method, path, body) {
    return withUpstream(['modrinth'], async () => {
        const res = await api(method, path, body);
        if (res.status === 502 || res.status === 429) throw transientError(`${path}: HTTP ${res.status} ${res.text}`);
        return res;
    });
}
// The newest Minecraft version that both Craftbox's `type` and the project
// have: a mod can take weeks to catch up with a new Minecraft release
async function newestSupported(type, project) {
    const ids = (await api('GET', `/versions?type=${type}`)).body.versions.map((v) => v.id);
    const versions = (await modrinth('GET', `/modrinth/projects/${project}/versions?loader=${type}`)).body.versions;
    const supported = new Set(versions.flatMap((v) => v.gameVersions));
    const newest = ids.find((id) => supported.has(id));
    assert(newest, `no Minecraft version with both ${type} and ${project}`);
    return newest;
}
// What Craftbox should pick from a list of versions, newest first
const preferred = (versions) => versions.find((v) => v.versionType === 'release') || versions[0];
async function startAndStop(id, label) {
    await withUpstream(['mojang'], async () => {
        assertStatus(await api('POST', `/servers/${id}/start`), 200, 'start');
        await waitForState(api, id, ['running'], { timeoutMs: START_TIMEOUT, label });
    });
    assertStatus(await api('POST', `/servers/${id}/stop`), 200, 'stop');
    await waitForState(api, id, ['stopped'], { timeoutMs: 180_000, label });
}

console.log('Search and lookups');
await run.step('searches modpacks, mods and plugins', async () => {
    const packs = await modrinth('GET', '/modrinth/search?projectType=modpack&limit=5');
    assert(packs.status === 200 && packs.body.hits.length === 5 && packs.body.totalHits > 5, `modpacks: ${packs.status} ${packs.text.slice(0, 200)}`);
    const mods = await modrinth('GET', '/modrinth/search?projectType=mod&loader=fabric&query=lithium');
    assert(mods.body.hits?.some((h) => h.slug === 'lithium'), `lithium not found: ${mods.text.slice(0, 200)}`);
    const plugins = await modrinth('GET', '/modrinth/search?projectType=mod&loader=paper&query=luckperms');
    assert(plugins.body.hits?.some((h) => h.slug === 'luckperms'), `luckperms not found: ${plugins.text.slice(0, 200)}`);
    assertStatus(await api('GET', '/modrinth/search?projectType=mod&query=lithium'), 400, 'a mod search without a loader');
});
await run.step('looks up a project and only the versions asked for', async () => {
    const project = (await modrinth('GET', '/modrinth/projects/lithium')).body?.project;
    assert(project?.slug === 'lithium' && project.projectType === 'mod', JSON.stringify(project));
    const mc = await newestSupported('fabric', 'lithium');
    const versions = (await modrinth('GET', `/modrinth/projects/lithium/versions?loader=fabric&gameVersion=${mc}`)).body.versions;
    assert(versions.length > 0, `no Lithium for Fabric ${mc}`);
    assert(versions.every((v) => ['release', 'beta', 'alpha'].includes(v.versionType)), `types: ${versions.map((v) => v.versionType).join(', ')}`);
    const off = versions.filter((v) => !v.loaders.includes('fabric') || !v.gameVersions.includes(mc));
    assert(off.length === 0, `versions outside the filter: ${off.map((v) => v.versionNumber).join(', ')}`);
    assertStatus(await modrinth('GET', '/modrinth/projects/no-such-project-ci-0000'), 404, 'an unknown project');
});

console.log('Installs');
await run.step('installs a mod with its required dependency, and starts with them', async () => {
    const version = await newestSupported('fabric', 'appleskin');
    const server = await provisionServer(api, {
        name: 'CI Modrinth Fabric', serverType: 'fabric', version, port: 25565, memory: 2048, eula: true
    }, { timeoutMs: PROVISION_TIMEOUT, label: 'fabric' });
    const res = await modrinth('POST', `/servers/${server.id}/modrinth-install`, { projectId: 'appleskin' });
    assert(res.status === 200, `install: ${res.status} ${res.text}`);
    const projects = res.body.installed.map((i) => i.projectId);
    assert(projects.length === 2 && projects.includes(FABRIC_API), `installed ${JSON.stringify(res.body.installed)}`);
    const installed = (await modrinth('GET', `/servers/${server.id}/modrinth-installed`)).body.projects;
    assert(Object.keys(installed).length === 2 && installed[FABRIC_API], `recognised: ${JSON.stringify(installed)}`);
    assertStatus(await modrinth('POST', `/servers/${server.id}/modrinth-install`, { projectId: 'appleskin' }), 409, 'installing it again');
    await startAndStop(server.id, 'fabric with mods');
    const log = (await api('GET', `/servers/${server.id}/console?limit=400`)).body.lines.map((l) => l.line).join('\n');
    assert(/appleskin/i.test(log) && /fabric-api|fabric api/i.test(log), 'the mods weren\'t loaded');
});
await run.step('installs a plugin into a Paper server', async () => {
    const version = await newestSupported('paper', 'luckperms');
    const server = await provisionServer(api, {
        name: 'CI Modrinth Paper', serverType: 'paper', version, port: 25566, memory: 2048, eula: true
    }, { timeoutMs: PROVISION_TIMEOUT, label: 'paper' });
    const res = await modrinth('POST', `/servers/${server.id}/modrinth-install`, { projectId: 'luckperms' });
    assert(res.status === 200 && res.body.installed.length === 1, `install: ${res.status} ${res.text}`);
    const files = (await api('GET', `/servers/${server.id}/plugins`)).body.files.map((f) => f.name);
    assert(files.includes(res.body.installed[0].filename), `plugins: ${files.join(', ')}`);
});

console.log('Updates');
let updates = null;
// The oldest version of a project for Fabric on OLD_MC, installed
async function installOldest(id, project) {
    const versions = (await modrinth('GET', `/modrinth/projects/${project}/versions?loader=fabric&gameVersion=${OLD_MC}`)).body.versions;
    assert(versions?.length > 1, `${project} has no older version for Fabric ${OLD_MC}`);
    const oldest = versions[versions.length - 1];
    const res = await modrinth('POST', `/servers/${id}/modrinth-install`, { projectId: project, versionId: oldest.id });
    assert(res.status === 200, `install ${project}: ${res.status} ${res.text}`);
    return res.body.installed[0];
}
const modFiles = async (id) => (await api('GET', `/servers/${id}/plugins`)).body.files;
await run.step('reports and applies updates, and a client-only mod stays client-only', async () => {
    updates = await provisionServer(api, {
        name: 'CI Modrinth Updates', serverType: 'fabric', version: OLD_MC, port: 25568, memory: 2048, eula: true
    }, { timeoutMs: PROVISION_TIMEOUT, label: 'fabric updates' });
    const fapi = await installOldest(updates.id, 'fabric-api');
    const lithium = await installOldest(updates.id, 'lithium');
    assert(fapi.projectId === FABRIC_API, `projectId ${fapi.projectId}, not the project's id`);
    assertStatus(await api('POST', `/servers/${updates.id}/plugins/environment`,
        { filename: lithium.filename, environment: 'client' }), 200, 'client-only');

    const state = (await modrinth('GET', `/servers/${updates.id}/modrinth-installed`)).body;
    for (const mod of [fapi, lithium]) {
        const u = state.updates?.[mod.projectId];
        assert(u?.updateAvailable && u.filename === mod.filename && u.latest.versionNumber !== mod.versionNumber,
            `no update for ${mod.filename}: ${JSON.stringify(state.updates)}`);
    }
    // A dependency already there, in another version, isn't installed again
    const apple = await modrinth('POST', `/servers/${updates.id}/modrinth-install`, { projectId: 'appleskin' });
    assert(apple.status === 200 && apple.body.installed.length === 1, `appleskin: ${apple.text}`);

    const one = await modrinth('POST', `/servers/${updates.id}/modrinth-update`, { filenames: [fapi.filename] });
    assert(one.status === 200 && one.body.updated.length === 1 && one.body.updated[0].projectId === FABRIC_API, `update one: ${one.text}`);
    const rest = await modrinth('POST', `/servers/${updates.id}/modrinth-update`, {});
    assert(rest.status === 200 && rest.body.updated.length === 1 && rest.body.updated[0].filename === lithium.filename, `update the rest: ${rest.text}`);
    const files = await modFiles(updates.id);
    const names = files.map((f) => f.name);
    assert(names.filter((n) => /^fabric-api/.test(n)).length === 1 && names.includes(one.body.updated[0].newFilename), names.join(', '));
    assert(files.find((f) => f.name === rest.body.updated[0].newFilename)?.environment === 'client', 'lithium is no longer client-only');
    const after = (await modrinth('GET', `/servers/${updates.id}/modrinth-installed`)).body.updates;
    assert(Object.keys(after).length === 0, `still to update: ${JSON.stringify(after)}`);
});
await run.step('a version upgrade updates the mods for the new version', async () => {
    assert(updates, 'no server from the previous step');
    for (const f of await modFiles(updates.id)) {
        assertStatus(await api('POST', `/servers/${updates.id}/plugins/delete`, { filename: f.name }), 200, 'delete');
    }
    const fapi = await installOldest(updates.id, 'fabric-api');
    const mc = await newestSupported('fabric', 'fabric-api');
    const socket = await openSocket({ cookie: panel.session.cookie });
    socket.send({ type: 'subscribe', serverId: updates.id });
    const since = socket.mark();
    await withUpstream(['fabric', 'modrinth'], async () => {
        assertStatus(await api('POST', `/servers/${updates.id}/upgrade-jar`, { version: mc, updateContent: true }), 202, 'upgrade-jar');
    });
    const done = await socket.waitFor((m) => m.type === 'operation' && m.operation === 'jar-upgrade' && m.status !== 'progress',
        { timeoutMs: PROVISION_TIMEOUT, what: 'the jar upgrade', since });
    socket.close();
    assert(done.status === 'complete' && done.payload.version === mc, JSON.stringify(done));
    const updated = done.payload.contentUpdate?.updated || [];
    assert(updated.length === 1 && updated[0].filename === fapi.filename, `contentUpdate: ${JSON.stringify(done.payload.contentUpdate)}`);
    const latest = preferred((await modrinth('GET', `/modrinth/projects/fabric-api/versions?loader=fabric&gameVersion=${mc}`)).body.versions);
    assert(updated[0].toVersion === latest.versionNumber, `${updated[0].toVersion}, expected for ${mc} is ${latest.versionNumber}`);
    const names = (await modFiles(updates.id)).map((f) => f.name);
    assert(names.length === 1 && names[0] === updated[0].newFilename, names.join(', '));
});

console.log('Modpacks');
await run.step('creates a server from a Modrinth modpack, and starts it', async () => {
    const versions = (await modrinth('GET', `/modrinth/projects/${MODPACK}/versions?loader=fabric`)).body.versions;
    const version = versions?.[0];
    assert(version, 'no Fabric version of the modpack');
    const server = await provisionServer(api, {
        projectId: MODPACK, versionId: version.id, name: 'CI Modpack', port: 25567, memory: 3072, eula: true
    }, { path: '/servers/from-modpack', timeoutMs: PROVISION_TIMEOUT, label: 'modpack', upstreams: ['modrinth', 'fabric', 'mojang'] });
    assert(server.modpack?.projectId === MODPACK && server.modpack.versionId === version.id && server.modpack.source === 'modrinth',
        `modpack record: ${JSON.stringify(server.modpack)}`);
    assert(server.serverType === 'fabric' && version.gameVersions.includes(server.version), `${server.serverType} ${server.version}`);
    const mods = (await api('GET', `/servers/${server.id}/plugins`)).body.files;
    assert(mods.length > 3, `only ${mods.length} mods installed`);
    console.log(`    ${version.name}: ${mods.length} mods, ${mods.filter((m) => m.environment === 'client').length} client-only`);
    await startAndStop(server.id, 'modpack');
});

run.finish();
