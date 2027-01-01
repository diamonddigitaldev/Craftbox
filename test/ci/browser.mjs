// Browser test: the panel in headless Chrome, so the pages' own scripts run.
// Every page must load without an uncaught exception, a console error, a CSP
// violation, a failed request or an error toast; then the main flows are
// driven through the real UI: signing in, creating a server from the create
// page, starting it, sending console commands and recalling them, and saving
// a file, Properties (plainly and with a restore-point backup) and Settings.
//
//   CRAFTBOX_URL=http://localhost:6464 node test/ci/browser.mjs
//
// Chrome is found on PATH or at its usual install path; CHROME_PATH overrides.

import {
    waitForPanel, openPanel, apiClient, provisionServer, waitForState, withUpstream, panelPages,
    CI_USER, createRunner, assert, assertStatus
} from './lib.mjs';
import { launchChrome } from './chrome.mjs';

const PROVISION_TIMEOUT = 10 * 60_000;
const START_TIMEOUT = 5 * 60_000;
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

const run = createRunner('Browser test');
await waitForPanel();
const { key } = await openPanel();
const api = apiClient(key);
const browser = await launchChrome();
const page = await browser.newPage();

// Whatever went wrong on the page since the last check, plus any error toast
// its scripts are showing
async function pageProblems() {
    const toasts = await page.eval(`[...document.querySelectorAll('.toast.text-bg-danger')]
        .map((t) => 'error toast: ' + t.textContent.trim().replace(/\\s+/g, ' '))`);
    return [...page.takeProblems(), ...toasts];
}
async function assertClean(what) {
    const problems = await pageProblems();
    assert(problems.length === 0, `${what}:\n${problems.join('\n')}`);
}
const readFile = async (id, path) => (await api('GET', `/servers/${id}/file?path=${encodeURIComponent(path)}`)).body?.file?.content;

let vanilla = null;
let fabric = null;
await run.step('sets up servers to show (over the API)', async () => {
    const base = { version: 'latest', memory: 1024, eula: true };
    vanilla = await provisionServer(api, { ...base, name: 'CI Browser', serverType: 'vanilla', port: 25565, group: 'CI Group' },
        { timeoutMs: PROVISION_TIMEOUT, label: 'vanilla' });
    fabric = await provisionServer(api, { ...base, name: 'CI Browser Fabric', serverType: 'fabric', port: 25566 },
        { timeoutMs: PROVISION_TIMEOUT, label: 'fabric' });
    assertStatus(await api('POST', `/servers/${vanilla.id}/files/mkdir`, { name: 'ci-dir' }), [200, 201], 'mkdir');
});

console.log('Signing in');
let signedIn = false;
await run.step('signs in through the login form', async () => {
    assert(await page.goto('/dashboard') === '/login', 'not sent to sign in');
    await page.type('#username', CI_USER.username);
    await page.type('#password', CI_USER.password);
    await page.waitFor(`!document.querySelector('button[type="submit"]').disabled`, { what: 'the Sign In button to enable' });
    const landed = await page.navigation(() => page.click('button[type="submit"]'));
    assert(landed === '/dashboard', `landed on ${landed}`);
    await assertClean('the dashboard after signing in');
    signedIn = true;
});

if (signedIn && vanilla && fabric) {
    console.log('Pages');
    await run.step('loads every page without a script error', async () => {
        const failures = [];
        for (const [path] of panelPages(vanilla, fabric)) {
            await page.goto(path);
            const problems = await pageProblems();
            if (problems.length) failures.push(`${path}\n    ${problems.join('\n    ')}`);
        }
        assert(failures.length === 0, failures.join('\n'));
    });
    await run.step('leaves icons out of selected text', async () => {
        await page.goto('/dashboard');
        const { icons, names, selected } = await page.eval(`(() => {
            const all = [...document.querySelectorAll('.material-icons-outlined, .material-icons-round, img')];
            getSelection().selectAllChildren(document.body);
            return {
                icons: all.filter((el) => getComputedStyle(el).userSelect !== 'none').map((el) => el.outerHTML),
                names: [...new Set(all.map((el) => el.textContent.trim()).filter((name) => name.includes('_')))],
                selected: getSelection().toString()
            };
        })()`);
        assert(icons.length === 0, `selectable: ${icons.join(', ')}`);
        assert(names.length > 0, 'no icon to look for on the dashboard');
        const copied = names.filter((name) => selected.includes(name));
        assert(copied.length === 0, `copied with the text: ${copied.join(', ')}`);
        assert(selected.includes('CI Browser Fabric'), 'the text around the icons can\'t be selected');
    });

    await run.step('draws its own toasts like the scripts\' ones', async () => {
        assert(await page.goto('/dashboard/groups/no-such-group') === '/dashboard', 'a missing group didn\'t go to the dashboard');
        const [drawn, made] = await page.eval(`(async () => {
            const first = document.querySelector('.toast.text-bg-danger.show');
            if (!first) throw new Error('no toast for a missing group');
            showToast(first.querySelector('.toast-body').textContent, 'danger');
            await new Promise((resolve) => setTimeout(resolve, 500));
            const toasts = [...document.querySelectorAll('.toast')];
            return toasts.map((toast) => JSON.stringify([toast, ...toast.querySelectorAll('*')].map((el) => {
                const { width, height } = el.getBoundingClientRect();
                return [el.tagName, [...el.classList].sort().join(' '), el.getAttribute('role'), el.ariaLabel, width, height];
            })));
        })()`);
        assert(drawn === made, `the page's: ${drawn}\nthe script's: ${made}`);
        await page.eval(`document.querySelectorAll('.toast-close').forEach((button) => button.click())`);
        await page.waitFor(`!document.querySelector('.toast.show')`, { what: 'both toasts to go' });
        await assertClean('the dashboard after its toasts');
    });

    console.log('Flows');
    await run.step('exports a server from Settings', async () => {
        await page.goto(`/servers/${fabric.id}/edit`);
        page.takeProblems();
        await page.click('#export-btn');
        const toast = await page.waitFor(`[...document.querySelectorAll('.toast')]
            .map((t) => t.textContent.trim()).find((t) => /Downloaded|failed|cancelled/.test(t))`, { timeoutMs: 60_000, what: 'the export to finish' });
        assert(/Downloaded server export/.test(toast), toast);
        const problems = await pageProblems();
        assert(problems.length === 0, problems.join('\n'));
    });
    await run.step('warns beside a port field when another server uses the port', async () => {
        // Other scripts sharing this panel may have servers on these ports
        // too, so each check looks for its own server's name
        const hint = (id) => page.eval(`(() => {
            const h = document.querySelector('[data-port-clash-for="${id}"]');
            return h && !h.classList.contains('d-none') ? h.textContent : '';
        })()`);
        const warning = /^Port \d+ is also used by .+\. Only one of them can run at a time\.$/;
        await page.goto('/servers/create');
        let text = await hint('port');
        assert(warning.test(text) && text.includes('"CI Browser"'), `create page on 25565: "${text}"`);
        await page.type('#port', '25566');
        text = await hint('port');
        assert(text.includes('"CI Browser Fabric"') && !text.includes('"CI Browser"'), `create page on 25566: "${text}"`);
        await page.type('#port', '25599');
        assert(await hint('port') === '', `create page on 25599: "${await hint('port')}"`);

        await page.goto(`/servers/${vanilla.id}/edit`);
        text = await hint('port');
        assert(!text.includes('"CI Browser"'), `Settings counts the server's own port: "${text}"`);
        // Duplicate offers the next port up, which is the Fabric server's
        text = await hint('dup-port');
        assert(warning.test(text) && text.includes('"CI Browser Fabric"'), `Duplicate on 25566: "${text}"`);
        await assertClean('the create and Settings pages');
    });

    let created = null;
    await run.step('creates a server from the create page', async () => {
        await page.goto('/servers/create');
        await page.waitFor(`document.getElementById('version').value`, { what: 'the newest version to be filled in' });
        await page.type('#name', 'CI Browser Created');
        await page.type('#port', '25567');
        await page.click('#eula');
        await page.waitFor(`!document.getElementById('create-btn').disabled`, { what: 'the Create button to enable' });
        const landed = await page.navigation(() => page.click('#create-btn'));
        created = new RegExp(`^/servers/(${UUID})$`).exec(landed)?.[1];
        assert(created, `landed on ${landed}`);
        await assertClean('the new server\'s console page');
        const server = await waitForState(api, created, ['stopped'], { timeoutMs: PROVISION_TIMEOUT, label: 'created' });
        const latest = (await api('GET', '/versions?type=vanilla')).body?.latest;
        assert(server.name === 'CI Browser Created' && server.port === 25567 && server.serverType === 'vanilla' && server.version === latest,
            `created ${JSON.stringify({ name: server.name, port: server.port, type: server.serverType, version: server.version })}`);
    });

    if (created) {
        await run.step('starts it from its page, runs console commands and recalls them', async () => {
            await page.goto(`/servers/${created}`);
            await withUpstream(['mojang'], async () => {
                await page.waitFor(`!document.querySelector('[data-action="start"]').disabled`, { what: 'Start to enable' });
                await page.click('[data-action="start"]');
                await waitForState(api, created, ['running'], { timeoutMs: START_TIMEOUT, label: 'created' });
            });
            await page.waitFor(`!document.getElementById('console-input').disabled`, { what: 'the console input to enable' });
            await page.waitFor(`/Done \\(/.test(document.getElementById('console-output').textContent)`, { what: 'the "Done" line' });
            await page.type('#console-input', 'list');
            await page.press('Enter');
            await page.waitFor(`/There are \\d+ (of a max of \\d+ )?players online/i.test(document.getElementById('console-output').textContent)`,
                { what: 'the reply to "list"' });
            assert(await page.eval(`document.getElementById('console-input').value`) === '', 'the input kept the command');

            // Up and down, as in a terminal
            const recalls = async (key, want) => {
                await page.press(key);
                const got = await page.eval(`document.getElementById('console-input').value`);
                assert(got === want, `${key} gave "${got}", not "${want}"`);
            };
            await page.type('#console-input', 'whitelist ci');
            await page.press('Enter');
            await page.type('#console-input', 'say dra');
            await recalls('ArrowUp', 'whitelist ci');
            await recalls('ArrowUp', 'list');
            await recalls('ArrowUp', 'list');
            await recalls('ArrowDown', 'whitelist ci');
            await recalls('ArrowDown', 'say dra');
            await recalls('ArrowDown', 'say dra');
            // A recalled command can be edited and sent, after a reload too
            await page.goto(`/servers/${created}`);
            await page.waitFor(`!document.getElementById('console-input').disabled`, { what: 'the console input after a reload' });
            await page.eval(`document.getElementById('console-input').focus()`);
            await recalls('ArrowUp', 'whitelist ci');
            assert(await page.eval(`!document.getElementById('console-send').disabled`), 'Send is disabled on a recalled command');
            await page.eval(`document.getElementById('console-input').setSelectionRange(0, 12)`);
            await page.insert('say recalled and edited');
            await page.press('Enter');
            await page.waitFor(`/\\[Server\\] recalled and edited/.test(document.getElementById('console-output').textContent)`,
                { what: 'the edited command to run' });
            await recalls('ArrowUp', 'say recalled and edited');

            await page.click('[data-action="stop"]');
            await waitForState(api, created, ['stopped'], { timeoutMs: 120_000, label: 'created' });
            await page.waitFor(`!document.querySelector('[data-action="start"]').disabled`, { what: 'Start to enable after stopping' });
            await assertClean('the console page');
        });
        await run.step('stops it, exports it and starts it again', async () => {
            await withUpstream(['mojang'], async () => {
                assertStatus(await api('POST', `/servers/${created}/start`), 200, 'start');
                await waitForState(api, created, ['running'], { timeoutMs: START_TIMEOUT, label: 'created' });
            });
            await page.goto(`/servers/${created}/edit`);
            await page.click('#export-btn');
            await page.waitFor(`document.getElementById('stopExportModal').classList.contains('show')`, { what: 'the export dialog' });
            assert(await page.eval(`document.getElementById('exportStartAfter').checked`), 'Start server after export is off');
            await page.click('#confirm-stop-export-btn');
            await page.waitFor(`[...document.querySelectorAll('.toast')].some((t) => /Downloaded server export/.test(t.textContent))`,
                { timeoutMs: 180_000, what: 'the export to finish' });
            await waitForState(api, created, ['running'], { timeoutMs: START_TIMEOUT, label: 'created' });
            await assertClean('the Settings page');
            assertStatus(await api('POST', `/servers/${created}/stop`), 200, 'stop');
            await waitForState(api, created, ['stopped'], { timeoutMs: 120_000, label: 'created' });
        });
    }

    await run.step('saves a file in the editor', async () => {
        assertStatus(await api('POST', `/servers/${vanilla.id}/edit-file`, { filePath: 'ci-dir/notes.txt', content: 'before\n' }), 200, 'seed file');
        await page.goto(`/servers/${vanilla.id}/edit-file?path=ci-dir/notes.txt`);
        await page.type('#file-editor', 'after, from the browser\n');
        const landed = await page.navigation(() => page.click('button[type="submit"][form="editor-form"]'));
        assert(landed === `/servers/${vanilla.id}/files/ci-dir`, `landed on ${landed}`);
        const content = await readFile(vanilla.id, 'ci-dir/notes.txt');
        assert(content === 'after, from the browser\n', `file holds ${JSON.stringify(content)}`);
        await assertClean('the file editor');
    });

    await run.step('saves Properties', async () => {
        await page.goto(`/servers/${vanilla.id}/properties`);
        await page.type('#properties-form [name="max-players"]', '12');
        // It reloads with ?saved=1, which restart-modal.js reads and drops
        const landed = await page.navigation(() => page.click('#properties-form button[type="submit"]'));
        assert(landed === `/servers/${vanilla.id}/properties`, `landed on ${landed}`);
        const props = await readFile(vanilla.id, 'server.properties');
        assert(/^max-players=12$/m.test(props), 'max-players not saved');
        assert(/^online-mode=true$/m.test(props) && /^pvp=true$/m.test(props), 'the save switched other toggles off');
        await assertClean('the Properties page');
    });

    await run.step('saves Properties behind a restore-point backup', async () => {
        const before = (await api('GET', `/servers/${vanilla.id}/backups`)).body.backups.length;
        await page.goto(`/servers/${vanilla.id}/properties`);
        await page.type('#properties-form [name="max-players"]', '13');
        await page.click('#saveBackup');
        const landed = await page.navigation(() => page.click('#properties-form button[type="submit"]'), { timeoutMs: 120_000 });
        assert(landed === `/servers/${vanilla.id}/properties`, `landed on ${landed}`);
        assert(/^max-players=13$/m.test(await readFile(vanilla.id, 'server.properties')), 'max-players not saved');
        const backups = (await api('GET', `/servers/${vanilla.id}/backups`)).body.backups;
        assert(backups.length === before + 1 && backups.some((b) => b.name === 'Pre-properties backup'),
            `backups: ${backups.map((b) => b.name).join(', ')}`);
        await assertClean('the Properties page after a restore-point save');
    });

    await run.step('saves the toggles', async () => {
        await page.goto(`/servers/${vanilla.id}/properties`);
        await page.click('#properties-form [name="pvp"]');
        await page.click('#properties-form [name="allow-flight"]');
        await page.navigation(() => page.click('#properties-form button[type="submit"]'));
        const props = await readFile(vanilla.id, 'server.properties');
        assert(/^pvp=false$/m.test(props) && /^allow-flight=true$/m.test(props), 'Properties toggles not saved');
        assert(/^online-mode=true$/m.test(props), 'the save switched another toggle off');

        await page.goto(`/servers/${vanilla.id}/edit`);
        const line = () => page.eval(`document.getElementById('statusPagePublic-help').innerText.trim()`);
        for (const id of ['autoRestart', 'autoStart', 'statusPagePublic']) {
            const before = (await api('GET', `/servers/${vanilla.id}`)).body.server[id];
            await page.click(`#${id}`);
            await page.waitFor(`document.querySelector('.toast.text-bg-success')`, { what: `${id} to save` });
            const after = (await api('GET', `/servers/${vanilla.id}`)).body.server[id];
            assert(!!after === !before, `${id} was ${before}, now ${after}`);
            const isPublic = (await api('GET', `/servers/${vanilla.id}`)).body.server.statusPagePublic;
            assert(await line() === (isPublic ? 'Anyone can see this server on the status page.' : 'Only people with the direct link can see it.'),
                `the status page is ${isPublic ? 'public' : 'unlisted'}, but it says: ${await line()}`);
            await page.eval(`document.querySelectorAll('.toast').forEach((t) => t.remove())`);
        }

        // On, then off again, each read back from a fresh load of the page
        for (const on of [true, false]) {
            await page.goto(`/servers/${vanilla.id}/backups`);
            await page.click('#scheduleEnabled');
            await page.waitFor(`document.querySelector('.toast.text-bg-success')`, { what: 'the schedule to save' });
            await page.goto(`/servers/${vanilla.id}/backups`);
            assert(await page.eval(`document.getElementById('scheduleEnabled').checked`) === on, `the schedule isn't ${on ? 'on' : 'off'}`);
        }
        await assertClean('the toggles');
    });

    await run.step('saves Settings', async () => {
        await page.goto(`/servers/${vanilla.id}/edit`);
        await page.click('a[href="#advancedOptions"]');
        await page.waitFor(`document.getElementById('advancedOptions').classList.contains('show')`, { what: 'Advanced Options to open' });
        await page.type('#memory', '1536');
        const landed = await page.navigation(() => page.click('#edit-server-form button[type="submit"]'));
        assert(landed === `/servers/${vanilla.id}/edit`, `landed on ${landed}`);
        const server = (await api('GET', `/servers/${vanilla.id}`)).body.server;
        assert(server.memory === 1536 && server.name === 'CI Browser', `memory ${server.memory}, name ${server.name}`);
        await assertClean('the Settings page');
    });
}

await browser.close();
run.finish();
