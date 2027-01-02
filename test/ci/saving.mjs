// The save card, on each page that has one: the file editor, Properties,
// Settings and Backups. Used by browser.mjs, on a stopped vanilla server with
// the page signed in.

import { assert, assertStatus, sleep, makePng, pngSize } from './lib.mjs';

export async function savingSteps({ run, page, api, server: { id, name }, pageProblems }) {
    const readFile = async (path) => (await api('GET', `/servers/${id}/file?path=${encodeURIComponent(path)}`)).body?.file?.content;
    const property = async (key) => new RegExp(`^${key}=(.*)$`, 'm').exec(await readFile('server.properties'))?.[1];
    const getServer = async () => (await api('GET', `/servers/${id}`)).body.server;
    const listBackups = async () => (await api('GET', `/servers/${id}/backups`)).body.backups;
    const value = (selector) => page.eval(`document.querySelector(${JSON.stringify(selector)}).value`);
    const assertClean = async (what) => {
        const problems = await pageProblems();
        assert(problems.length === 0, `${what}:\n${problems.join('\n')}`);
    };

    const isShown = () => page.eval(`document.getElementById('save-card').checkVisibility({ visibilityProperty: true })`);
    const cardComes = () => page.waitFor(`document.getElementById('save-card').classList.contains('show')`, { timeoutMs: 5000, what: 'the save card' });
    const cardGoes = (timeoutMs = 30_000) => page.waitFor(
        `!document.getElementById('save-card').checkVisibility({ visibilityProperty: true })`, { timeoutMs, what: 'the save card to go' });
    // The toasts since the last call
    const takeToasts = () => page.eval(`[...document.querySelectorAll('.toast')].map((t) => {
        const text = t.querySelector('.toast-body').textContent.trim();
        t.remove();
        return text;
    })`);
    const assertToasts = async (...want) => {
        const got = await takeToasts();
        assert(JSON.stringify(got) === JSON.stringify(want), `toasts: ${JSON.stringify(got)}, not ${JSON.stringify(want)}`);
    };
    // Where the page sends its saves, and in place of an answer, a failure for
    // the addresses ending in one of `fail`
    const watchSaves = (...fail) => page.eval(`(() => {
        window.savedTo = [];
        window.realFetch ??= window.apiFetch;
        window.realUpload ??= window.uploadFile;
        const send = (path, real) => {
            savedTo.push(path.split('/').pop());
            if (${JSON.stringify(fail)}.includes(path.split('/').pop())) {
                return Promise.resolve({ ok: false, status: 500, data: { error: 'No, says the test.' } });
            }
            return real();
        };
        window.apiFetch = (path, options) => (['POST', 'DELETE'].includes(options?.method)
            ? send(path, () => realFetch(path, options)) : realFetch(path, options));
        window.uploadFile = (path, ...rest) => send(path, () => realUpload(path, ...rest));
    })()`);
    const assertSavedTo = async (...want) => {
        const got = await page.eval('savedTo');
        assert(got.join() === want.join(), `saved to ${got.join() || 'nothing'}, not ${want.join()}`);
    };

    // What the overlay says, where the focus is, and what a screen reader is told
    const watchOverlay = () => page.eval(`(() => {
        window.covers = [];
        window.realOverlay ??= window.showOverlay;
        window.showOverlay = (title, desc) => {
            realOverlay(title, desc);
            // Before the next message can change it
            queueMicrotask(() => covers.push({ title, focus: document.activeElement.tagName, read: document.getElementById('save-card-status').textContent }));
        };
    })()`);
    const assertUncovered = async () => assert(await page.eval(`!isOverlayVisible() && !document.querySelector('[inert]')`), 'the page is still covered');

    const setSchedule = async (on) => {
        await page.click('#scheduleEnabled');
        await cardComes();
        await page.click('#save-card-save');
        await page.waitFor(`document.querySelector('.toast.text-bg-success')`, { what: 'the schedule to save' });
        await cardGoes();
        await takeToasts();
        assert((await getServer()).backupSchedule.enabled === on, `the schedule isn't ${on ? 'on' : 'off'}`);
    };

    const openAdvanced = async () => {
        await page.click('a[href="#advancedOptions"]');
        await page.waitFor(`document.getElementById('advancedOptions').classList.contains('show')`, { what: 'Advanced Options to open' });
    };

    const editor = `/servers/${id}/edit-file?path=ci-dir/notes.txt`;
    const seedFile = async (content) => assertStatus(
        await api('POST', `/servers/${id}/edit-file`, { filePath: 'ci-dir/notes.txt', content }), 200, 'seed file');

    await run.step('saves a file and stays in the editor', async () => {
        await seedFile('before\n');
        await page.goto(editor);
        assert(!await isShown(), 'the save card is there before anything is changed');
        await page.type('#file-editor', 'after, from the browser\n');
        await cardComes();
        await page.click('#save-card-save');
        await cardGoes();
        assert(await page.eval('location.pathname + location.search') === editor, 'saving left the page');
        assert(await readFile('ci-dir/notes.txt') === 'after, from the browser\n', `file holds ${JSON.stringify(await readFile('ci-dir/notes.txt'))}`);
        await assertToasts('File saved.');

        // What was saved is what counts from here on
        await page.type('#file-editor', 'before\n');
        await cardComes();
        await page.type('#file-editor', 'after, from the browser\n');
        await cardGoes();
        await assertClean('the file editor');
    });

    await run.step('asks before it cancels changes to a file', async () => {
        await seedFile('as it was\n');
        await page.goto(editor);
        await page.type('#file-editor', 'typed');
        await cardComes();
        const dialog = (open) => page.waitFor(`getComputedStyle(document.getElementById('discardModal')).display === '${open ? 'block' : 'none'}'`,
            { what: `the dialog to ${open ? 'open' : 'close'}` });
        await page.click('#save-card-cancel');
        await dialog(true);
        await sleep(500);
        await page.click('#discardModal .btn-secondary');
        await dialog(false);
        assert(await value('#file-editor') === 'typed' && await isShown(), 'Keep Editing lost the changes');
        // Discard works at once, while the dialog is still opening
        await page.eval(`document.getElementById('save-card-cancel').click(); document.getElementById('discard-btn').click();`);
        await dialog(false);
        await cardGoes();
        assert(await value('#file-editor') === 'as it was\n', 'Discard kept the changes');
        assert(await readFile('ci-dir/notes.txt') === 'as it was\n', 'the file was saved');
        await assertClean('the file editor after Cancel');
    });

    await run.step('works the save card by keyboard', async () => {
        await seedFile('one\n');
        await page.goto(editor);
        await page.eval(`window.announced = [];
            new MutationObserver(() => announced.push(document.getElementById('save-card-status').textContent))
                .observe(document.getElementById('save-card-status'), { childList: true })`);
        const focused = () => page.eval(`document.activeElement.id`);
        await page.type('#file-editor', 'two\n');
        await page.insert('three\n');
        await cardComes();
        assert(await focused() === 'file-editor', `the card took the focus: ${await focused()}`);
        assert((await page.eval('announced')).join() === 'You have unsaved changes.', `read out: ${await page.eval('announced.join()')}`);

        // Escape then Tab leaves the editor, and the card comes next
        await page.press('Escape');
        assert(await isShown(), 'Escape closed the card');
        await page.press('Tab');
        assert(await focused() === 'save-card-cancel', `Tab went to ${await focused()}`);
        await page.press('Tab');
        assert(await focused() === 'save-card-save', `Tab went to ${await focused()}`);
        await page.press('Enter');
        await cardGoes();
        assert(await readFile('ci-dir/notes.txt') === 'two\nthree\n', 'Enter on Save didn\'t save');
        assert(await focused() === 'file-editor', `after saving, the focus is on ${await focused()}`);

        await page.press('Tab');
        assert(/ {4}/.test(await value('#file-editor')), 'Tab didn\'t add spaces');
        await cardComes();
        await page.press('s', { ctrl: true });
        await cardGoes();
        assert(/ {4}/.test(await readFile('ci-dir/notes.txt')), 'Ctrl+S didn\'t save');
        await assertClean('the file editor by keyboard');
    });

    await run.step('keeps everything typed when a save fails', async () => {
        await seedFile('safe\n');
        await page.goto(editor);
        await watchSaves('edit-file');
        await page.type('#file-editor', 'not lost\n');
        await cardComes();
        await page.click('#save-card-save');
        await page.waitFor(`document.querySelector('.toast.text-bg-danger')`, { what: 'the error' });
        assert(await value('#file-editor') === 'not lost\n' && await isShown(), 'the failed save lost the changes');
        assert(await page.eval(`!document.getElementById('save-card-save').disabled && !document.getElementById('save-card-cancel').disabled`),
            'the card stayed locked after a failed save');
        await assertToasts('No, says the test.');
        await watchSaves();
        await page.click('#save-card-save');
        await cardGoes();
        assert(await readFile('ci-dir/notes.txt') === 'not lost\n', 'the second try didn\'t save');
        await assertToasts('File saved.');
    });

    await run.step('shows what was saved after Back', async () => {
        await seedFile('the old text\n');
        await page.goto(editor);
        await page.type('#file-editor', 'the new text\n');
        await cardComes();
        await page.click('#save-card-save');
        await cardGoes();
        await page.navigation(() => page.click('a[href$="/backups"]'));
        // Chrome may bring the page back as it was, or load it again
        await page.eval('history.back()');
        await page.waitFor(`location.pathname.endsWith('/edit-file')`, { what: 'the editor to come back' });
        await sleep(1000);
        await page.settle();
        assert(await value('#file-editor') === 'the new text\n', `Back shows ${JSON.stringify(await value('#file-editor'))}`);
        assert(!await isShown(), 'Back says there are unsaved changes');
    });

    await run.step('asks before leaving with unsaved changes', async () => {
        await seedFile('here to stay\n');
        for (const [path, field] of [[editor, '#file-editor'], [`/servers/${id}/properties`, '[name="max-players"]'],
            [`/servers/${id}/edit`, '#name'], [`/servers/${id}/backups`, '#retentionCount']]) {
            await page.goto(path);
            const before = await value(field);
            await page.type(field, '7');
            await cardComes();
            // Browsers only ask someone who has used the page
            await page.press('ArrowDown');
            await page.type(field, '7');
            page.takeLeaveWarnings();
            await page.staying(() => page.click('#server-back-link'));
            assert(page.takeLeaveWarnings() === 1, `${path} didn't ask`);
            assert(await value(field) === '7' && await isShown(), `${path} lost the changes`);

            await page.type(field, before);
            await cardGoes();
            await page.navigation(() => page.click('#server-back-link'));
            assert(page.takeLeaveWarnings() === 0, `${path} asked with nothing to save`);
        }
    });

    await run.step('saves Properties', async () => {
        await page.goto(`/servers/${id}/properties`);
        await page.type('[name="max-players"]', '12');
        await cardComes();
        await page.click('#save-card-save');
        await cardGoes();
        assert(await property('max-players') === '12', 'max-players not saved');
        assert(await property('online-mode') === 'true' && await property('pvp') === 'true', 'the save switched other toggles off');
        await assertToasts('Properties saved.');
        assert(!await page.eval(`document.querySelector('.modal.show')`), 'a stopped server was offered a restart');
        await assertClean('the Properties page');
    });

    await run.step('saves Properties behind a restore-point backup', async () => {
        const before = (await listBackups()).length;
        await page.goto(`/servers/${id}/properties`);
        await watchOverlay();
        await page.type('[name="max-players"]', '13');
        await cardComes();
        await page.click('#saveBackup');
        await page.eval(`document.querySelector('[name="max-players"]').focus()`);
        await page.press('s', { ctrl: true });
        await cardGoes(120_000);
        const words = await page.eval('covers');
        assert(words[0].title === 'Creating backup…' && words.some((w) => w.title === 'Saving changes…'),
            `the overlay said ${words.map((w) => w.title).join(', ')}`);
        assert(words.every((w) => w.focus === 'BODY' && w.read.startsWith(w.title)), `behind the overlay: ${JSON.stringify(words)}`);
        await assertUncovered();
        assert(await page.eval('document.activeElement.name') === 'max-players', 'the focus didn\'t come back');
        await assertToasts('Backup created and properties saved.');
        assert(await property('max-players') === '13', 'max-players not saved');
        const backups = await listBackups();
        assert(backups.length === before + 1 && backups.some((b) => b.name === 'Pre-properties backup'),
            `backups: ${backups.map((b) => b.name).join(', ')}`);
        assert(await page.eval(`!document.getElementById('saveBackup').checked`), 'the box is still ticked');

        // Off again after a failure too, with the card still there
        await watchSaves('properties');
        await page.type('[name="max-players"]', '14');
        await cardComes();
        await page.click('#saveBackup');
        await page.click('#save-card-save');
        await page.waitFor(`document.querySelector('.toast.text-bg-danger')`, { what: 'the error' });
        assert(await isShown(), 'the failed save took the card away');
        await assertUncovered();
        await assertToasts('No, says the test.');
        // A plain save never covers the page
        await watchSaves();
        await watchOverlay();
        await page.click('#saveBackup');
        await page.click('#save-card-save');
        await cardGoes();
        assert(await page.eval('covers.length') === 0, 'a plain save covered the page');
        await takeToasts();
        await page.type('[name="max-players"]', '13');
        await cardComes();
        await page.click('#save-card-save');
        await cardGoes();
        await takeToasts();
        await assertClean('the Properties page after a restore-point save');
    });

    await run.step('uncovers the page however a restore-point save ends', async () => {
        // A panel that answers as told, on a clock that's 50 times as fast
        const endings = [
            { how: 'no answer to the save', post: 'never', says: 'Lost the connection to the panel. Reload the page to check.', shown: true },
            { how: 'no answer to anything', post: 'never', get: 'never', says: 'Lost the connection to the panel. Reload the page to check.', shown: true },
            { how: 'an answer that\'s lost on its own', post: 'never', state: 'running', done: { status: 'complete', payload: { restarted: true } }, says: 'Backup created and properties saved. Server restarted.', within: 5000 },
            { how: 'a stopped server with a lot of files', stopped: true, post: 'late', state: 'stopped', done: { status: 'complete', payload: {} }, says: 'Backup created and properties saved.', last: 'Creating backup…' },
            { how: 'no answer after the save', get: 'never', says: 'Lost the connection to the panel. Reload the page to check.', shown: true },
            { how: 'a missed message, and a server that never finishes starting', state: 'starting', event: 'Pre-properties backup created', says: 'Backup created and properties saved. The server isn\'t running yet.' },
            { how: 'a phone that slept while the server was saved', state: 'running', gap: 600_000, event: 'Pre-properties backup created', says: 'Backup created and properties saved. Server restarted.' },
            { how: 'a phone that slept before the answer', post: 'late', state: 'running', gap: 600_000, done: { status: 'complete', payload: { restarted: true } }, says: 'Backup created and properties saved. Server restarted.' },
            { how: 'a phone whose save was cut off as it slept', post: 'cut', state: 'running', gap: 600_000, event: 'Pre-properties backup created', says: 'Backup created and properties saved. Server restarted.' },
            { how: 'a phone that slept after a long silence', state: 'running', gap: 600_000, after: 160_000, event: 'Pre-properties backup created', says: 'Backup created and properties saved. Server restarted.' },
            { how: 'a clock that was put back', get: 'never', gap: -3_600_000, says: 'Lost the connection to the panel. Reload the page to check.', shown: true },
            { how: 'a proxy that gave up', post: 'proxy', state: 'running', event: 'Pre-properties backup created', says: 'Backup created and properties saved. Server restarted.' },
            { how: 'a save that never got there, as someone else made one', post: 'cut', state: 'running', theirs: true, event: 'Pre-properties backup created', done: { status: 'complete', payload: { restarted: true } }, says: 'Lost the connection to the panel. Reload the page to check.', shown: true },
            { how: 'a save that never got there', post: 'cut', state: 'running', says: 'Lost the connection to the panel. Reload the page to check.', shown: true },
            { how: 'events that only come the second time', state: 'running', eventsCut: true, event: 'Pre-properties backup created', says: 'Backup created and properties saved. Server restarted.' },
            { how: 'a missed failure', state: 'running', event: 'Save failed: disk full', says: 'Save failed: disk full', shown: true },
            { how: 'a server that crashes as it starts', state: 'crashed', done: { status: 'complete', payload: { restarted: true } }, says: 'Backup created and properties saved. The server didn\'t start.' },
            { how: 'a server that starts', state: 'running', done: { status: 'complete', payload: { restarted: true } }, says: 'Backup created and properties saved. Server restarted.' },
            { how: 'a failure while the server starts again', state: 'running', slow: true, done: { status: 'failed', error: 'disk full' }, says: 'Save failed: disk full', shown: true, last: 'Starting server…' },
        ];
        for (const ending of endings) {
            await page.goto(`/servers/${id}/properties`);
            await watchOverlay();
            await page.type('[name="max-players"]', '15');
            await cardComes();
            await page.click('#saveBackup');
            await page.eval(`(() => {
                const e = ${JSON.stringify(ending)};
                const origin = e.theirs ? 'theirs' : CRAFTBOX_CLIENT_ID;
                const never = new Promise(() => {});
                const later = window.setTimeout;
                window.setTimeout = (go, ms, ...rest) => later(go, ms / 50, ...rest);
                const now = Date.now, began = now();
                let slept = 0;
                Date.now = () => began + (now() - began) * 50 + slept;
                window.isServerStopped = () => !!e.stopped;
                // The fast clock takes messages away fast too
                window.said = [];
                const show = window.showToast;
                window.showToast = (message, type) => { said.push(message); show(message, type); };
                let sent = false, asked = 0, silentFrom;
                window.apiFetch = async (path, options) => {
                    if (options?.method === 'POST') {
                        sent = true;
                        // Time for a few looks at the server before it answers
                        if (e.post === 'late') await new Promise((go) => later(go, 500));
                        if (e.done) later(() => document.dispatchEvent(new CustomEvent('craftbox:operation', {
                            detail: { serverId: '${id}', operation: 'settings-save', ...e.done, payload: { ...e.done.payload, origin } } })), 20);
                        if (e.post === 'proxy') return { ok: false, status: 504, data: null };
                        if (e.post === 'cut') return { ok: false, status: 0, data: { error: 'network_error' } };
                        return e.post === 'never' ? never : { ok: true, status: 202, data: {} };
                    }
                    // The clock jumps, and the request that's being made fails
                    if (sent && e.gap && !slept) {
                        silentFrom ??= Date.now();
                        if (Date.now() - silentFrom >= (e.after || 0)) slept = e.gap;
                        return { ok: false, status: 0, data: { error: 'network_error' } };
                    }
                    if (sent && e.get) return never;
                    if (sent && e.eventsCut && path.includes('/events')) {
                        e.eventsCut = false;
                        return { ok: false, status: 0, data: { error: 'network_error' } };
                    }
                    if (path.includes('/events')) return { ok: true, status: 200, data: { events: sent && e.event ? [{ id: 'new', message: e.event, origin }] : [] } };
                    return { ok: true, status: 200, data: { server: { state: e.slow && asked++ < 2 ? 'starting' : e.state } } };
                };
            })()`);
            await page.click('#save-card-save');
            await page.waitFor('!isOverlayVisible()', { timeoutMs: ending.within || 30_000, what: `the overlay to go after ${ending.how}` });
            await assertUncovered();
            const said = await page.eval('said');
            assert(said.join('|') === ending.says, `after ${ending.how}, it said ${said.join('|')}`);
            if (ending.shown) assert(await isShown(), `after ${ending.how}, the card is gone`);
            else await cardGoes();
            const titles = await page.eval('covers.map((c) => c.title)');
            assert(titles[0] === (ending.stopped ? 'Creating backup…' : 'Stopping server…') && (!ending.last || titles.at(-1) === ending.last), `${ending.how}: ${titles.join(', ')}`);
        }
        // What was typed was never sent to the real panel
        await page.eval(`document.querySelector('[name="max-players"]').value = '13'; document.querySelector('[name="max-players"]').dispatchEvent(new Event('input', { bubbles: true }))`);
        await assertClean('the Properties page after a lost connection');
    });

    await run.step('saves the toggles', async () => {
        await page.goto(`/servers/${id}/properties`);
        await page.click('[name="pvp"]');
        await page.click('[name="allow-flight"]');
        await cardComes();
        await page.click('#save-card-save');
        await cardGoes();
        assert(await property('pvp') === 'false' && await property('allow-flight') === 'true', 'Properties toggles not saved');
        assert(await property('online-mode') === 'true', 'the save switched another toggle off');
        // Cancel puts a toggle back
        await page.click('[name="pvp"]');
        await cardComes();
        await page.click('#save-card-cancel');
        await cardGoes();
        assert(!await page.eval(`document.querySelector('[name="pvp"]').checked`), 'Cancel left the toggle on');

        await assertClean('the Properties toggles');
    });

    await run.step('saves the switches on Settings', async () => {
        await page.goto(`/servers/${id}/edit`);
        const line = () => page.eval(`document.getElementById('statusPagePublic-help').innerText.trim()`);
        const isOn = (toggle) => page.eval(`document.getElementById('${toggle}').checked`);
        for (const [toggle, path, label] of [['autoRestart', 'autorestart', 'Auto-restart'], ['autoStart', 'autostart', 'Auto-start'],
            ['statusPagePublic', 'statuspublic', 'Public status page']]) {
            const before = !!(await getServer())[toggle];
            await watchSaves(path);
            await page.click(`#${toggle}`);
            await cardComes();
            await page.click('#save-card-cancel');
            await cardGoes();
            assert(await isOn(toggle) === before, `Cancel left ${toggle} changed`);
            await assertSavedTo();
            await page.click(`#${toggle}`);
            await cardComes();
            await page.click('#save-card-save');
            await page.waitFor(`document.querySelector('.toast.text-bg-danger')`, { what: 'the error' });
            await assertToasts('No, says the test.');
            assert(await isShown() && await isOn(toggle) === !before, `the failed save lost ${toggle}`);
            await watchSaves();
            await page.click('#save-card-save');
            await cardGoes();
            await assertSavedTo(path);
            await assertToasts(`${label} ${before ? 'disabled' : 'enabled'}.`);
            const after = await getServer();
            assert(!!after[toggle] === !before, `${toggle} was ${before}, now ${after[toggle]}`);
            assert(await line() === (after.statusPagePublic ? 'Anyone can see this server on the status page.' : 'Only people with the direct link can see it.'),
                `the status page is ${after.statusPagePublic ? 'public' : 'unlisted'}, but it says: ${await line()}`);
        }

        // Changed elsewhere meanwhile, a switch left alone here isn't put back
        const { autoRestart } = await getServer();
        assertStatus(await api('POST', `/servers/${id}/autorestart`, { enabled: !autoRestart }), 200, 'auto-restart from elsewhere');
        await page.type('#seed', 'beside a switch');
        await page.click('#autoStart');
        await cardComes();
        await page.click('#save-card-save');
        await cardGoes();
        await assertSavedTo('statuspublic', 'edit', 'autostart');
        assert((await getServer()).autoRestart === !autoRestart, 'the save put back a switch that was changed elsewhere');
        await takeToasts();

        // A switch alone is enough to ask before leaving
        await page.click('#autoStart');
        await cardComes();
        assert(await page.eval(`!dispatchEvent(new Event('beforeunload', { cancelable: true }))`), 'the page can be left with a switch unsaved');
        await page.click('#save-card-cancel');
        await cardGoes();
        page.takeProblems();
        await assertClean('the switches');
    });

    // As picked in the browser's own window
    const pickIcon = (name, type, base64) => page.eval(`(() => {
        const files = new DataTransfer();
        files.items.add(new File([Uint8Array.from(atob('${base64}'), (c) => c.charCodeAt(0))], '${name}', { type: '${type}' }));
        const input = document.getElementById('icon-upload');
        input.files = files.files;
        input.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    const png = (width, height) => makePng(width, height).toString('base64');
    // The icon the panel has, or null
    const savedIcon = async () => {
        const base64 = await page.eval(`(async () => {
            const res = await fetch('/api/v1/servers/${id}/icon', { cache: 'no-store' });
            if (!res.ok) return null;
            return btoa(String.fromCharCode(...new Uint8Array(await res.arrayBuffer())));
        })()`);
        return base64 && Buffer.from(base64, 'base64');
    };
    const iconShown = () => page.eval(`((i) => (i.style.display === 'none' ? 'none' : i.getAttribute('src')))(document.getElementById('icon-preview'))`);
    const iconBecomes = (test, what) => page.waitFor(`((i, src) => ${test})(document.getElementById('icon-preview').style.display, document.getElementById('icon-preview').getAttribute('src') || '')`, { what });

    await run.step('saves the server icon', async () => {
        assertStatus(await api('POST', `/servers/${id}/icon/reset`), 200, 'start from the default icon');
        await page.goto(`/servers/${id}/edit`);
        await page.eval('window.offers = 0; window.offerRestart = () => { offers++; }');
        await iconBecomes(`i === 'block'`, 'the icon');
        const first = await iconShown();
        const error = () => page.eval(`document.getElementById('icon-status').textContent`);

        // Refused as they're picked
        for (const [file, type, base64, says] of [['photo.jpg', 'image/jpeg', 'AAAA', 'Only PNG files are allowed.'],
            ['broken.png', 'image/png', 'AAAA', 'Not a valid image.']]) {
            await pickIcon(file, type, base64);
            await page.waitFor(`document.getElementById('icon-status').textContent === ${JSON.stringify(says)}`, { what: `${file} to be refused` });
            assert(!await isShown() && await iconShown() === first, `${file} changed the icon`);
        }

        const remove = [() => page.click('#icon-delete-btn'), `i === 'none'`, 'Icon removed.', 'icon'];
        const pick = [() => pickIcon('wide.png', 'image/png', png(300, 120)), `i === 'block' && src.startsWith('data:image/png')`, 'Icon updated.', 'icon'];
        const reset = [() => page.click('#icon-reset-btn'), `i === 'block' && src.startsWith('/img/')`, 'Icon reset to default.', 'reset'];
        let was = first;
        for (const [change, shows, toast, path] of [remove, pick, reset]) {
            const before = await savedIcon();
            await watchSaves(path);
            await change();
            await cardComes();
            await iconBecomes(shows, `the preview for "${toast}"`);
            assert(await error() === '', `it still says: ${await error()}`);
            await page.click('#save-card-cancel');
            await cardGoes();
            await page.waitFor(`((i) => (i.style.display === 'none' ? 'none' : i.getAttribute('src')))(document.getElementById('icon-preview')) === ${JSON.stringify(was)}`, { what: 'the old icon after Cancel' });
            await assertSavedTo();
            await change();
            await cardComes();
            await page.click('#save-card-save');
            await page.waitFor(`document.querySelector('.toast.text-bg-danger')`, { what: 'the error' });
            await assertToasts('No, says the test.');
            assert(await isShown(), 'the failed save lost the icon');
            await iconBecomes(shows, 'the preview after a failed save');
            assert(String(await savedIcon()) === String(before), 'the icon changed without a save');
            const offers = await page.eval('offers');
            await watchSaves();
            await page.click('#save-card-save');
            await cardGoes();
            await assertSavedTo(path);
            await assertToasts(toast);
            assert(await page.eval('offers') === offers + 1, `${await page.eval('offers') - offers} restarts offered for "${toast}"`);
            was = await iconShown();
            const saved = await savedIcon();
            if (toast === 'Icon removed.') assert(saved === null, 'the icon is still there');
            else assert(JSON.stringify(pngSize(saved)) === JSON.stringify({ width: 64, height: 64 }), 'the saved icon isn\'t 64x64');
        }
        page.takeProblems();
        await assertClean('the server icon');
    });

    await run.step('says why a large icon was refused', async () => {
        await page.goto(`/servers/${id}/edit`);
        // The first answer is that an earlier try is still being worked on
        await page.eval(`{ const real = window.apiFetch; window.completes = 0; window.apiFetch = (path, options) => {
            if (!path.endsWith('/edit/upload/complete')) return real(path, options);
            return Promise.resolve({ ok: false, status: 409, data: completes++ ? { error: 'Refused, says the test.' }
                : { error: 'Completion already in progress.', code: 'completing' } }); }; }`);
        await page.eval(`(() => {
            const files = new DataTransfer();
            files.items.add(new File([Uint8Array.from(atob('${png(64, 64)}'), (c) => c.charCodeAt(0)), new Uint8Array(6 * 1024 * 1024)], 'large.png', { type: 'image/png' }));
            const input = document.getElementById('icon-upload');
            input.files = files.files;
            input.dispatchEvent(new Event('change', { bubbles: true }));
        })()`);
        await cardComes();
        await page.click('#saveBackup');
        await page.click('#save-card-save');
        await page.waitFor(`document.querySelector('.toast.text-bg-danger')`, { timeoutMs: 15_000, what: 'the reason' });
        await assertToasts('Refused, says the test.');
        assert(await page.eval('completes') === 2, `${await page.eval('completes')} tries`);
        await assertUncovered();
        await page.click('#save-card-cancel');
        await cardGoes();
    });

    await run.step('waits for a slow icon upload, and calls off one that stops', async () => {
        for (const { how, upload, says, titles, shown = false, calledOff = false } of [
            { how: 'a slow upload', says: 'Backup created and icon saved.', titles: ['Uploading icon…', 'Creating backup…'], upload: `
                for (let sent = 0; sent < 20; sent++) { options.onProgress(sent, 20); await wait(60_000); if (sent === 5) end('failed', 'from someone else', 'theirs'); if (sent === 9) end('failed', 'from an earlier try'); }
                options.onProgress(20, 20);
                await wait(60_000);
                later(() => end('complete'), 20);
                return { ok: true, status: 202, data: {} };` },
            { how: 'a phone that slept during an upload', says: 'Backup created and icon saved.', titles: ['Uploading icon…', 'Creating backup…'], upload: `
                options.onProgress(5, 20);
                await wait(20_000);
                slept = 600_000;
                await wait(40_000);
                options.onProgress(20, 20);
                later(() => end('complete'), 20);
                return { ok: true, status: 202, data: {} };` },
            { how: 'an upload that stops', says: 'Failed to save icon.', titles: ['Uploading icon…'], shown: true, calledOff: true, upload: `
                options.onProgress(5, 20);
                return new Promise(() => {});` },
            { how: 'an upload that starts again and stops', says: 'Failed to save icon.', titles: ['Uploading icon…', 'Creating backup…', 'Uploading icon…'], shown: true, calledOff: true, upload: `
                options.onProgress(20, 20);
                await wait(60_000);
                options.onProgress(5, 20);
                return new Promise(() => {});` },
            { how: 'an upload whose answer is lost', says: 'Lost the connection to the panel. Reload the page to check.', titles: ['Uploading icon…', 'Creating backup…', 'Saving changes…'], shown: true, upload: `
                options.onProgress(20, 20);
                return { ok: false, status: 0, data: { error: 'Upload failed.' } };` }
        ]) {
            await page.goto(`/servers/${id}/edit`);
            await watchOverlay();
            await pickIcon('wide.png', 'image/png', png(300, 120));
            await cardComes();
            await page.click('#saveBackup');
            // On a clock that's 200 times as fast
            await page.eval(`(() => {
                const later = window.setTimeout;
                window.setTimeout = (go, ms, ...rest) => later(go, ms / 200, ...rest);
                const now = Date.now, began = now();
                let slept = 0;
                Date.now = () => began + (now() - began) * 200 + slept;
                const wait = (ms) => new Promise((go) => setTimeout(go, ms));
                window.isServerStopped = () => true;
                window.said = [];
                const show = window.showToast;
                window.showToast = (message, type) => { said.push(message); show(message, type); };
                const end = (status, error, origin = CRAFTBOX_CLIENT_ID) => document.dispatchEvent(new CustomEvent('craftbox:operation', {
                    detail: { serverId: '${id}', operation: 'settings-save', status, error, payload: { origin } } }));
                window.uploadFile = async (path, file, options) => {
                    options.signal.addEventListener('abort', () => { window.calledOff = true; });
                    ${upload}
                };
            })()`);
            await page.click('#save-card-save');
            await page.waitFor('!isOverlayVisible()', { timeoutMs: 30_000, what: `the overlay to go after ${how}` });
            await assertUncovered();
            const seen = await page.eval(`({ said: said.join('|'), titles: covers.map((c) => c.title).join('|'), calledOff: !!window.calledOff })`);
            assert(seen.said === says, `after ${how}, it said ${seen.said}`);
            // The first is replaced before it's drawn
            assert(seen.titles === ['Creating backup…', ...titles].join('|'), `${how}: ${seen.titles}`);
            assert(seen.calledOff === calledOff, `${how}: called off is ${seen.calledOff}`);
            if (shown) {
                assert(await isShown(), `the card is gone after ${how}`);
                await page.click('#save-card-cancel');
            }
            await cardGoes();
        }
        page.takeProblems();
    });

    await run.step('grows the save card smoothly for the line about the backup', async () => {
        await page.goto(`/servers/${id}/edit`);
        try {
            for (const size of [{}, { width: 390, height: 700 }]) {
                await page.emulate(size);
                await page.goto(`/servers/${id}/edit`);
                // As on a running server, where the line counts
                await page.eval(`document.querySelector('.save-card-help > span').classList.remove('d-none')`);
                await page.click('#autoRestart');
                await cardComes();
                await sleep(500);
                // Stops the movement part of the way through, to measure it there
                const seen = await page.eval(`(async () => {
                    const card = document.getElementById('save-card');
                    const box = document.getElementById('saveBackup');
                    const line = card.querySelector('.save-card-help');
                    scrollTo({ top: document.documentElement.scrollHeight, behavior: 'instant' });
                    const measure = () => { const { height, bottom } = card.getBoundingClientRect();
                        return { height, bottom, opacity: Number(getComputedStyle(line).opacity), scroll: scrollY }; };
                    const moving = () => card.getAnimations({ subtree: true });
                    const stopAt = (ms) => moving().forEach((a) => { a.pause(); a.currentTime = ms; });
                    const settle = async () => { moving().forEach((a) => a.finish()); await new Promise((go) => setTimeout(go, 100)); };
                    const closed = measure();
                    box.click(); stopAt(100);
                    const opening = measure();
                    box.click(); stopAt(0);
                    const turned = measure();
                    box.click(); stopAt(200);
                    const fadingIn = measure().opacity;
                    await settle();
                    const open = measure();
                    box.click(); stopAt(50);
                    const fadingOut = measure().opacity;
                    stopAt(100);
                    const closing = measure();
                    await settle();
                    return { at: { closed, opening, turned, open, closing, end: measure() }, fading: [fadingIn, fadingOut] };
                })()`);
                const { closed, opening, turned, open, closing, end } = seen.at;
                const all = JSON.stringify(seen);
                assert(open.height > closed.height + 15 && open.opacity === 1 && closed.opacity === 0, `the line doesn't open: ${all}`);
                for (const half of [opening, closing]) {
                    assert(half.height > closed.height + 2 && half.height < open.height - 2, `it jumps: ${all}`);
                }
                assert(seen.fading.every((o) => o > 0 && o < 1), `the line doesn't fade: ${all}`);
                assert(Math.abs(turned.height - opening.height) < 2, `it jumps when unticked part of the way: ${all}`);
                assert(Math.abs(end.height - closed.height) < 1, `it doesn't close: ${all}`);
                assert(Object.values(seen.at).every((s) => s.scroll === closed.scroll && Math.abs(s.bottom - closed.bottom) < 1), `something else moves: ${all}`);
                // The next time it shows, the page keeps only the room it needs
                await page.click('#saveBackup');
                await sleep(400);
                await page.click('#save-card-cancel');
                await cardGoes();
                await sleep(400);
                await page.click('#autoRestart');
                await cardComes();
                const [kept, height] = await page.eval(`[parseInt(document.documentElement.style.getPropertyValue('--save-card-height')), document.getElementById('save-card').offsetHeight]`);
                assert(kept === height, `the page keeps ${kept} px for a card of ${height}`);
                await page.click('#save-card-cancel');
                await cardGoes();
            }
            await page.click('#autoRestart');
            await cardComes();
            await page.emulate({ reducedMotion: true });
            const heights = await page.eval(`(async () => {
                const card = document.getElementById('save-card');
                const before = card.offsetHeight;
                document.getElementById('saveBackup').click();
                await new Promise((go) => requestAnimationFrame(() => requestAnimationFrame(go)));
                const soon = card.offsetHeight;
                await new Promise((go) => setTimeout(go, 400));
                return [before, soon, card.offsetHeight];
            })()`);
            assert(heights[1] > heights[0] && heights[1] === heights[2], `it moves with animations off: ${heights}`);
        } finally {
            await page.emulate();
        }
        await page.click('#save-card-cancel');
        await cardGoes();
        await assertClean('Settings after ticking the backup');
    });

    await run.step('says "Saved!" for a moment before the save card goes', async () => {
        await seedFile('before\n');
        // What the button says, from the press until the card starts to leave
        const watchButton = () => page.eval(`(() => {
            const card = document.getElementById('save-card');
            const button = document.getElementById('save-card-save');
            window.button = [];
            window.gone = 0;
            window.places = new Set();
            const look = () => {
                places.add(['save-card-cancel', 'save-card-save'].map((el) => document.getElementById(el).offsetLeft + ' ' + document.getElementById(el).offsetWidth).join(', '));
                if (!card.classList.contains('show')) { gone ||= performance.now(); return; }
                const says = button.querySelector('.icon-label')?.textContent + (button.disabled ? ', off' : '');
                if (button.disabled && window.button.at(-1)?.says !== says) window.button.push({ says, at: performance.now() });
            };
            new MutationObserver(look).observe(card, { subtree: true, childList: true, attributes: true });
            look();
        })()`);
        const watched = () => page.eval(`({ says: button.map((b) => b.says).join(' | '), stayed: gone && gone - button.at(-1).at,
            read: document.getElementById('save-card-status').textContent, places: [...places] })`);
        const savedShows = () => page.waitFor(`button.at(-1)?.says === 'Saved!, off'`, { what: '"Saved!"' });
        try {
            for (const [path, field, backup, reducedMotion] of [[`/servers/${id}/edit`, '#advertisedIp'], [`/servers/${id}/edit`, '#advertisedIp', true],
                [`/servers/${id}/edit`, '#advertisedIp', false, true], [`/servers/${id}/properties`, '[name="max-players"]'],
                [`/servers/${id}/properties`, '[name="max-players"]', true], [`/servers/${id}/backups`, '#retentionCount'], [editor, '#file-editor']]) {
                const how = `${path}${backup ? ' with a backup' : ''}${reducedMotion ? ' with animations off' : ''}`;
                await page.emulate({ reducedMotion });
                await page.goto(path);
                await page.type(field, String((Number(await value(field)) || 10) + 1));
                await cardComes();
                if (backup) await page.click('#saveBackup');
                await watchButton();
                await page.click('#save-card-save');
                await savedShows();
                // It's all saved by now, so nothing asks before leaving
                assert(await page.eval(`window.dispatchEvent(new Event('beforeunload', { cancelable: true })) && !saveCard.hasChanges()`), `${how}: it still asks`);
                await cardGoes();
                const { says, stayed, read, places } = await watched();
                assert(says === 'Saving…, off | Saved!, off', `${how}: ${says}`);
                assert(stayed > 450 && stayed < 2000, `${how}: "Saved!" stayed for ${stayed} ms`);
                assert(places.length === 1, `${how}: the buttons moved (${places.join(' | ')})`);
                // The toast is read out, and nothing else
                assert(read === '' && (await takeToasts()).length === 1, `${how}: read out twice`);
                await assertClean(how);
            }
            await page.emulate();

            // A change made meanwhile brings Save back, and it can be saved too
            await page.goto(`/servers/${id}/edit`);
            await page.eval('window.offers = []; window.offerRestart = () => { offers.push(document.getElementById("save-card").classList.contains("show")); }');
            await openAdvanced();
            await page.type('#seed', 'first');
            await cardComes();
            await watchButton();
            // Typed from inside the page, as the moment is short
            await page.eval(`new MutationObserver((_, watcher) => {
                if (!document.getElementById('save-card-save').textContent.includes('Saved!')) return;
                watcher.disconnect();
                const seed = document.getElementById('seed');
                seed.value = 'second';
                seed.dispatchEvent(new Event('input', { bubbles: true }));
            }).observe(document.getElementById('save-card-save'), { childList: true })`);
            await page.click('#save-card-save');
            await savedShows();
            await sleep(900);
            assert(await isShown() && await page.eval(`gone === 0 && offers.length === 0 && saveCard.hasChanges()
                && document.querySelector('#save-card-save .icon-label').textContent === 'Save' && !document.getElementById('save-card-save').disabled
                && !document.getElementById('save-card-cancel').disabled && !document.getElementById('saveBackup').disabled`), 'the card went, or stayed on "Saved!", after a new change');
            await page.click('#save-card-save');
            await cardGoes();
            assert((await getServer()).seed === 'second', 'the change made meanwhile was lost');
            // The restart waits until the card has gone
            assert(await page.eval('offers.join()') === 'false', `restarts offered: ${await page.eval('offers.join()')}`);
            // And for another dialog, whatever is changed in it
            await page.type('#seed', 'third');
            await cardComes();
            await page.eval(`document.body.classList.add('modal-open')`);
            await page.click('#save-card-save');
            await cardGoes();
            await page.eval(`document.body.dispatchEvent(new Event('change', { bubbles: true }))`);
            await sleep(700);
            assert(await page.eval('offers.length') === 1, 'the restart was offered over another dialog');
            await page.eval(`document.body.classList.remove('modal-open')`);
            await page.waitFor('offers.length === 2', { what: 'the restart offer' });

            // Not once a later save has restarted the server
            await page.type('#seed', 'fourth');
            await cardComes();
            await page.eval(`{
                document.body.classList.add('modal-open');
                const behind = saveCard.saveBehindBackup;
                saveCard.saveBehindBackup = async () => {
                    saveCard.saveBehindBackup = behind;
                    window.apiFetch = ((real) => async (path, options) => {
                        if (options?.method !== 'POST') return path.includes('/events') ? { ok: true, data: { events: [] } } : { ok: true, data: { server: { state: 'running' } } };
                        setTimeout(() => document.dispatchEvent(new CustomEvent('craftbox:operation', {
                            detail: { serverId: '${id}', operation: 'settings-save', status: 'complete', payload: { restarted: true, origin: CRAFTBOX_CLIENT_ID } } })), 20);
                        window.apiFetch = real;
                        return { ok: true, status: 202, data: {} };
                    })(window.apiFetch);
                    return saveCard.saveWithBackup('${id}', () => apiFetch('/edit', { method: 'POST' }), 'settings', 'Failed.');
                };
            }`);
            await page.click('#save-card-save');
            await cardGoes();
            await page.type('#seed', 'fifth');
            await cardComes();
            await page.click('#saveBackup');
            await page.click('#save-card-save');
            await cardGoes();
            await page.eval(`document.body.classList.remove('modal-open')`);
            await sleep(1200);
            assert(await page.eval('offers.length') === 2, 'a restart was offered just after one');
            await page.goto(`/servers/${id}/edit`);
            await openAdvanced();
            await takeToasts();

            await watchSaves('edit');
            await page.type('#seed', 'refused');
            await cardComes();
            await watchButton();
            await page.click('#save-card-save');
            await page.waitFor(`document.querySelector('.toast.text-bg-danger')`, { what: 'the failure' });
            await sleep(700);
            const { says } = await watched();
            assert(says === 'Saving…, off' && await isShown(), `after a failed save: ${says}`);
            await takeToasts();
            await page.click('#save-card-cancel');
            await cardGoes();
        } finally {
            await page.emulate();
        }
        await assertClean('Settings after "Saved!"');
    });

    await run.step('offers a restart only for what a running server reads when it starts', async () => {
        await page.goto(`/servers/${id}/edit`);
        await page.eval('window.offers = 0; window.offerRestart = () => { offers++; }');
        await openAdvanced();
        const saveIt = async (what, wanted) => {
            const before = await page.eval('offers');
            await cardComes();
            await page.press('s', { ctrl: true });
            await cardGoes();
            const offers = await page.eval('offers') - before;
            assert(offers === wanted, `${offers} restarts offered after ${what}`);
        };
        const other = (selector) => page.eval(`((list) => { list.value = [...list.options].find((o) => !o.selected && !o.disabled).value;
            list.dispatchEvent(new Event('change', { bubbles: true })); })(document.querySelector('${selector}'))`);
        const was = await getServer();
        for (const [field, text, wanted] of [['#name', `${name} 3`, 0], ['#name', name, 0], ['#group', 'CI Restart', 0], ['#group', ' ', 0],
            ['#advertisedIp', 'quiet.example.com', 0], ['#advertisedIp', ' ', 0],
            ['#port', '25997', 1], ['#port', String(was.port), 1], ['#memory', '1100', 1], ['#memory', String(was.memory), 1],
            ['#javaArgs', '-Dci=2', 1], ['#seed', 'offered', 1], ['#motd-input', 'Offered', 1]]) {
            await page.type(field, text);
            await saveIt(`${field} "${text}"`, wanted);
        }
        for (const toggle of ['autoRestart', 'autoStart', 'statusPagePublic']) {
            await page.click(`#${toggle}`);
            await saveIt(toggle, 0);
        }
        for (const list of ['#gamemode', '#difficulty', '#levelType']) {
            await other(list);
            await saveIt(list, 1);
        }
        // One of each is one restart
        await page.type('#group', 'CI Both');
        await page.type('#seed', 'both');
        await page.click('#autoStart');
        await saveIt('a mix', 1);
        assertStatus(await api('POST', `/servers/${id}/group`, { group: was.group || '' }), 200, 'put the group back');
        await takeToasts();
        await assertClean('the Settings page after many saves');
    });

    await run.step('saves everything changed on Settings at once', async () => {
        await page.goto(`/servers/${id}/edit`);
        await watchSaves();
        await openAdvanced();
        await page.type('#javaArgs', '-Dci=1');
        await page.type('#seed', 'ci seed');
        await page.type('#memory', '1536');
        await page.type('#motd-input', 'Hello from CI');
        await page.type('#advertisedIp', 'play.example.com');
        await cardComes();
        await page.click('#save-card-save');
        await cardGoes();
        await assertSavedTo('edit', 'advertisedip', 'motd');
        await assertToasts('Settings saved.');
        let server = await getServer();
        assert(server.memory === 1536 && server.name === name && server.javaArgs === '-Dci=1' && server.seed === 'ci seed',
            `saved ${JSON.stringify({ memory: server.memory, name: server.name, javaArgs: server.javaArgs, seed: server.seed })}`);
        assert(server.advertisedIp === 'play.example.com', `advertised IP ${server.advertisedIp}`);
        assert(await property('motd') === 'Hello from CI', `MOTD ${await property('motd')}`);
        assert(await page.eval(`document.getElementById('server-memory-label').textContent`) === '1536', 'the page\'s header kept the old memory');

        // A new name reaches the rest of the page
        const renamed = `${name} 2`;
        for (const to of [renamed, name]) {
            await page.type('#name', to);
            await cardComes();
            await page.click('#save-card-save');
            await cardGoes();
            const shown = await page.eval(`[document.getElementById('server-name-label').textContent, document.getElementById('dup-name').value,
                document.getElementById('template-name').value, String(document.title.includes(${JSON.stringify(renamed)}))].join('|')`);
            assert(shown.startsWith(`${to}|${to} `) && shown.endsWith(`|${to}|${to === renamed}`), `after the name ${to}: ${shown}`);
            await takeToasts();
        }

        // Each part is saved only when it has changed
        for (const [field, text, to, toast] of [['#motd-input', 'Only this', 'motd', 'MOTD saved.'],
            ['#advertisedIp', ' ', 'advertisedip', 'Advertised IP cleared.'], ['#memory', '1024', 'edit', 'Settings saved.']]) {
            await watchSaves();
            await page.type(field, text);
            await cardComes();
            await page.press('s', { ctrl: true });
            await cardGoes();
            await assertSavedTo(to);
            await assertToasts(toast);
        }
        server = await getServer();
        assert(server.memory === 1024 && server.javaArgs === '-Dci=1' && server.seed === 'ci seed' && !server.advertisedIp,
            `then saved ${JSON.stringify({ memory: server.memory, javaArgs: server.javaArgs, seed: server.seed, ip: server.advertisedIp })}`);
        assert(await property('motd') === 'Only this', `then the MOTD is ${await property('motd')}`);
        await assertClean('the Settings page');
    });

    await run.step('keeps the save card for the part of Settings that failed', async () => {
        await page.goto(`/servers/${id}/edit`);
        await watchSaves('motd');
        await page.type('#seed', 'part one');
        await page.type('#motd-input', 'Part two');
        await cardComes();
        await page.click('#save-card-save');
        await page.waitFor(`document.querySelector('.toast.text-bg-danger')`, { what: 'the error' });
        await assertToasts('No, says the test.', 'Settings saved.');
        assert(await isShown() && await value('#motd-input') === 'Part two', 'the failed part was lost');
        assert((await getServer()).seed === 'part one', 'the other part wasn\'t saved');
        await watchSaves();
        await page.click('#save-card-save');
        await cardGoes();
        await assertSavedTo('motd');
        assert(await property('motd') === 'Part two', 'the second try didn\'t save the MOTD');
        await assertToasts('MOTD saved.');
    });

    await run.step('leaves a skipped field alone once it\'s right again', async () => {
        await page.goto(`/servers/${id}/edit`);
        await watchSaves();
        await openAdvanced();
        // Three parts, each held until it's let go
        await page.eval(`{ const real = window.apiFetch; window.apiFetch = async (path, options) => {
            const res = await real(path, options);
            if (options?.method === 'POST') await new Promise((go) => { window.letGo = go; });
            return res; }; }`);
        await page.type('#seed', 'part three');
        await page.type('#advertisedIp', 'skipped.example.com');
        await page.type('#motd-input', 'Part three');
        await cardComes();
        await page.click('#save-card-save');
        await page.waitFor('window.letGo', { what: 'the settings to be sent' });
        await page.eval(`document.getElementById('advertisedIp').setCustomValidity('No, says the test.'); { const go = letGo; letGo = null; go(); }`);
        await page.waitFor('window.letGo', { what: 'the MOTD to be sent' });
        await page.eval(`document.getElementById('advertisedIp').setCustomValidity(''); document.activeElement.blur(); { const go = letGo; letGo = null; go(); }`);
        await page.waitFor(`document.getElementById('save-card-cancel').disabled === false`, { what: 'the save to end' });
        await assertSavedTo('edit', 'motd');
        assert(await page.eval('document.activeElement.id') === 'save-card-save', `the focus is on "${await page.eval('document.activeElement.id')}"`);
        assert(await isShown() && await value('#advertisedIp') === 'skipped.example.com', 'the skipped part was lost');
        await page.click('#save-card-cancel');
        await cardGoes();
        await takeToasts();
        await assertClean('Settings after a part was skipped');
    });

    await run.step('offers the restart once every part of Settings is saved', async () => {
        await page.goto(`/servers/${id}/edit`);
        await page.eval('window.offers = 0; window.offerRestart = () => { offers++; }');
        await watchSaves('advertisedip');
        await page.type('#seed', 'needs a restart');
        await page.type('#advertisedIp', 'retry.example.com');
        await cardComes();
        await page.click('#save-card-save');
        await page.waitFor(`document.querySelector('.toast.text-bg-danger')`, { what: 'the error' });
        assert(await page.eval('offers') === 0, 'a restart was offered with a part still to save');
        await watchSaves();
        await page.click('#save-card-save');
        await cardGoes();
        await assertSavedTo('advertisedip');
        assert(await page.eval('offers') === 1, `${await page.eval('offers')} restarts offered`);

        // Also when the part that failed is put back by hand
        await watchSaves('advertisedip');
        await page.type('#seed', 'needs another');
        await page.type('#advertisedIp', 'refused.example.com');
        await cardComes();
        await takeToasts();
        await page.click('#save-card-save');
        await page.waitFor(`document.querySelector('.toast.text-bg-danger')`, { what: 'the error' });
        await page.type('#advertisedIp', 'retry.example.com');
        await cardGoes();
        assert(await page.eval('offers') === 1, 'a restart was offered while still typing');
        await page.press('Tab');
        assert(await page.eval('offers') === 2, `${await page.eval('offers')} restarts offered after putting it back`);

        // And when the field was never left, so it's the same as when it was entered
        await page.type('#seed', 'and another');
        await page.eval(`document.getElementById('advertisedIp').focus(); document.getElementById('advertisedIp').select();`);
        await page.insert('refused.example.com');
        await cardComes();
        await takeToasts();
        await page.press('s', { ctrl: true });
        await page.waitFor(`document.querySelector('.toast.text-bg-danger')`, { what: 'the error' });
        await page.eval(`document.getElementById('advertisedIp').select()`);
        await page.insert('retry.example.com');
        await cardGoes();
        assert(await page.eval('offers') === 2, 'a restart was offered before the field was left');
        await page.press('Tab');
        assert(await page.eval('offers') === 3, `${await page.eval('offers')} restarts offered after leaving the field`);
        await watchSaves();
    });

    await run.step('stays on Settings with unsaved changes after saving a template', async () => {
        await page.goto(`/servers/${id}/edit`);
        await page.type('#motd-input', 'Not saved yet');
        await cardComes();
        await page.type('#template-name', 'CI unsaved');
        await page.click('#template-btn');
        await page.waitFor(`document.querySelector('.toast.text-bg-success')`, { what: 'the template to save' });
        assert(await page.eval('location.pathname') === `/servers/${id}/edit` && await value('#motd-input') === 'Not saved yet' && await isShown(),
            'saving a template lost the changes');
        assert(await page.eval('!isOverlayVisible()'), 'the page is still covered');
        const template = (await api('GET', '/templates')).body.templates.find((t) => t.name === 'CI unsaved');
        assertStatus(await api('DELETE', `/templates/${template.id}`), 200, 'delete the template');
        await page.click('#save-card-cancel');
        await cardGoes();
    });

    await run.step('notices a group picked from the list', async () => {
        const { group } = await getServer();
        assertStatus(await api('POST', `/servers/${id}/group`, { group: 'CI Pick' }), 200, 'set a group');
        await page.goto(`/servers/${id}/edit`);
        await openAdvanced();
        await page.type('#group', 'Pick');
        await cardComes();
        // Back to the saved one, by picking it
        assert(await page.eval(`(() => {
            const row = [...document.querySelectorAll('.group-picker-list button')].find((b) => b.title === 'CI Pick');
            row?.click();
            return !!row;
        })()`), 'the group isn\'t in the list');
        assert(await value('#group') === 'CI Pick', `picked ${await value('#group')}`);
        await cardGoes();
        assertStatus(await api('POST', `/servers/${id}/group`, { group: group || '' }), 200, 'put the group back');
    });

    await run.step('makes one backup before everything changed on Settings', async () => {
        const before = (await listBackups()).length;
        await page.goto(`/servers/${id}/edit`);
        const offered = () => page.eval(`document.getElementById('saveBackup').checkVisibility()`);
        // Whatever changed, even a switch alone
        for (const toggle of ['#autoRestart', '#autoStart', '#statusPagePublic']) {
            await page.click(toggle);
            await cardComes();
            assert(await offered(), `no backup is offered for ${toggle} alone`);
            await page.click(toggle);
            await cardGoes();
        }
        await page.type('#advertisedIp', 'backup.example.com');
        await cardComes();
        assert(await offered(), 'no backup is offered for the advertised IP alone');
        await page.type('#seed', 'after a backup');
        await page.type('#motd-input', 'After a backup');
        assert(await offered(), 'no backup is offered');
        await page.click('#saveBackup');
        await page.click('#save-card-save');
        await cardGoes(120_000);
        assert((await listBackups()).length === before + 1, `${(await listBackups()).length - before} backups`);
        const server = await getServer();
        assert(server.seed === 'after a backup' && server.advertisedIp === 'backup.example.com' && await property('motd') === 'After a backup',
            `saved ${server.seed}, ${server.advertisedIp}, ${await property('motd')}`);

        // The backup comes before the address and the switches too
        await takeToasts();
        await watchSaves();
        await page.type('#advertisedIp', 'after.example.com');
        await page.click('#autoRestart');
        await page.click('#statusPagePublic');
        await cardComes();
        await page.click('#saveBackup');
        await page.click('#save-card-save');
        await cardGoes(120_000);
        await assertSavedTo('edit');
        await assertToasts('Backup created and settings saved.');
        const now = await getServer();
        assert(now.advertisedIp === 'after.example.com' && !!now.autoRestart === !server.autoRestart
            && !!now.statusPagePublic === !server.statusPagePublic && !!now.autoStart === !!server.autoStart, 'the switches weren\'t saved behind the backup');
        assert((await listBackups()).length === before + 2, 'no backup before the switches');
        assert(!await page.eval(`document.getElementById('saveBackup').checked`), 'the box is still ticked after the save');

        // The MOTD alone is saved behind one too
        await page.type('#motd-input', 'Line one\nLíne two');
        await cardComes();
        await page.click('#saveBackup');
        await page.click('#save-card-save');
        await cardGoes(120_000);
        assert((await listBackups()).length === before + 3, 'no backup before the MOTD');
        assert(await property('motd') === 'Line one\\nL\\u00edne two', `MOTD ${await property('motd')}`);

        // The icon alone, then with everything else a restart is for, in one go
        await takeToasts();
        await pickIcon('tall.png', 'image/png', png(90, 400));
        await cardComes();
        assert(await offered(), 'no backup is offered for the icon');
        await page.click('#saveBackup');
        await page.click('#save-card-save');
        await cardGoes(120_000);
        await assertToasts('Backup created and icon saved.');
        assert(JSON.stringify(pngSize(await savedIcon())) === JSON.stringify({ width: 64, height: 64 }), 'the icon wasn\'t saved');
        await watchSaves();
        await page.type('#seed', 'all at once');
        await page.type('#motd-input', 'All at once');
        await page.type('#advertisedIp', 'all.example.com');
        await pickIcon('wide.png', 'image/png', png(300, 120));
        await iconBecomes(`src.startsWith('data:')`, 'the picked icon');
        await cardComes();
        await page.click('#saveBackup');
        await page.click('#save-card-save');
        await cardGoes(120_000);
        await assertSavedTo('edit');
        await assertToasts('Backup created and settings saved.');
        assert((await listBackups()).length === before + 5, `${(await listBackups()).length - before} backups, not 5`);
        const all = await getServer();
        assert(all.seed === 'all at once' && all.advertisedIp === 'all.example.com' && await property('motd') === 'All at once'
            && JSON.stringify(pngSize(await savedIcon())) === JSON.stringify({ width: 64, height: 64 }),
            'not everything was saved behind the backup');

        // Refused, all of it stays on the card
        await watchSaves('edit');
        await page.type('#motd-input', 'Refused');
        await page.click('#icon-reset-btn');
        await cardComes();
        await page.click('#saveBackup');
        await page.click('#save-card-save');
        await page.waitFor(`document.querySelector('.toast.text-bg-danger')`, { what: 'the error' });
        await assertToasts('No, says the test.');
        assert(await isShown() && await value('#motd-input') === 'Refused' && (await iconShown()).startsWith('/img/'), 'the failed save lost changes');
        await page.click('#save-card-cancel');
        await cardGoes();
        await watchSaves();
        page.takeProblems();

        // Also when the file has no line for it yet
        const without = (await readFile('server.properties')).replace(/^motd=.*\r?\n/m, '');
        assertStatus(await api('POST', `/servers/${id}/edit-file`, { filePath: 'server.properties', content: without }), 200, 'remove the MOTD');
        assert(await property('motd') === undefined, 'the MOTD line is still there');
        await page.type('#motd-input', 'A new line');
        await cardComes();
        await page.click('#saveBackup');
        await page.click('#save-card-save');
        await cardGoes(120_000);
        assert(await property('motd') === 'A new line', `with no line for it, the MOTD is ${await property('motd')}`);
        await assertClean('the Settings page after restore-point saves');
    });

    await run.step('opens Advanced Options at a field that can\'t be saved', async () => {
        await page.goto(`/servers/${id}/edit`);
        await watchSaves();
        await openAdvanced();
        const before = await value('#memory');
        await page.type('#memory', '1');
        await page.click('a[href="#advancedOptions"]');
        await page.waitFor(`document.getElementById('advancedOptions').className === 'mt-3 collapse'`, { what: 'Advanced Options to close' });
        await page.click('#save-card-save');
        await page.waitFor(`document.activeElement.id === 'memory'`, { what: 'the memory field to be shown' });
        await assertSavedTo();
        await page.click('#save-card-cancel');
        await cardGoes();
        assert(await value('#memory') === before, `Cancel gave ${await value('#memory')}`);
        await assertClean('the Settings page');
    });

    await run.step('puts a star on every required field, and on no other', async () => {
        const faults = [];
        for (const path of ['edit', 'properties', 'backups']) {
            await page.goto(`/servers/${id}/${path}`);
            // The version has its own prompt, and can't be emptied
            const [required, starred] = await page.eval(`[
                [...document.querySelectorAll('main [required], .container [required]')].map((f) => f.id),
                [...document.querySelectorAll('.required-star')].map((l) => l.htmlFor).filter((f) => f !== 'version-display'),
            ].map((ids) => [...new Set(ids)].sort().join(', '))`);
            if (required !== starred) faults.push(`${path}: needs ${required}, but the stars are on ${starred}`);
            if (path === 'properties' ? required : !required) faults.push(`${path}: found ${required || 'no required fields'}`);
        }
        // The countdown is needed only while the schedule is on, and its star goes with it
        const star = () => page.eval(`document.querySelector('label[for="countdownMinutes"]').checkVisibility()`);
        const toggle = async (on) => {
            await page.click('#scheduleEnabled');
            assert(await page.eval(`document.getElementById('scheduleEnabled').checked`) === on, `the schedule isn't ${on ? 'on' : 'off'}`);
        };
        const wasOn = await page.eval(`document.getElementById('scheduleEnabled').checked`);
        if (await star() !== wasOn) faults.push('the countdown\'s star doesn\'t match the schedule');
        await toggle(!wasOn);
        if (await star() === wasOn) faults.push('the countdown\'s star didn\'t change with the schedule');
        await toggle(wasOn);
        await cardGoes();
        assert(!faults.length, faults.join('; '));
        await assertClean('the Backups page with its stars');
    });

    await run.step('turns Save off while a required field is empty', async () => {
        const isOff = () => page.eval(`document.getElementById('save-card-save').disabled`);
        const faults = [];
        const checkFields = async (fields) => {
            for (const field of fields) {
                const before = await value(field);
                for (const how of ['cleared', ...(field === '#name' ? ['only spaces'] : [])]) {
                    await page.type(field, '7');
                    await cardComes();
                    await page.clear(field);
                    if (how === 'only spaces') await page.insert('  ');
                    if (!await isShown() || !await isOff()) {
                        faults.push(`${field} ${how}: Save can be pressed`);
                        continue;
                    }
                    await page.press('Enter');
                    await page.press('s', { ctrl: true });
                }
                // Filled in again, it can be pressed, and a wrong value says so
                await page.insert('7');
                if (await isOff()) faults.push(`${field} filled in: Save is off`);
                await page.clear(field);
                await page.click('#save-card-cancel');
                await cardGoes();
                if (await value(field) !== before) faults.push(`${field}: Cancel gave ${await value(field)}`);
            }
        };

        await page.goto(`/servers/${id}/edit`);
        await watchSaves();
        await openAdvanced();
        await checkFields(['#name', '#port', '#memory']);
        // In a closed section, the card says which field it is
        const says = () => page.eval(`[document.querySelector('.save-card-text .icon-label').textContent, document.getElementById('save-card-status').textContent].join('|')`);
        const section = async (open) => {
            await page.click('a[href="#advancedOptions"]');
            await page.waitFor(`document.getElementById('advancedOptions').className === 'mt-3 collapse${open ? ' show' : ''}'`, { what: 'Advanced Options to move' });
        };
        await page.clear('#memory');
        await cardComes();
        const plain = 'You have unsaved changes.|You have unsaved changes.';
        if (await says() !== plain) faults.push(`Memory in sight: ${await says()}`);
        await section(false);
        if (await says() !== 'Memory is required.|Memory is required.') faults.push(`Memory hidden: ${await says()}`);
        await section(true);
        if (await says() !== plain) faults.push(`Memory in sight again: ${await says()}`);
        await section(false);
        await page.click('#save-card-cancel');
        await cardGoes();
        await page.type('#name', 'Changed');
        await cardComes();
        if (await says() !== plain) faults.push(`after Cancel: ${await says()}`);
        await page.click('#save-card-cancel');
        await cardGoes();
        // One empty field holds back the other parts too
        await page.type('#motd-input', 'Waiting');
        await cardComes();
        assert(!await isOff(), 'an optional field turned Save off');
        await page.clear('#name');
        if (!await isOff()) faults.push('the MOTD could be saved without a name');
        await page.click('#save-card-cancel');
        await cardGoes();
        // A seed may be empty
        await page.type('#seed', 'x');
        await page.clear('#seed');
        await page.type('#advertisedIp', 'x');
        await page.clear('#advertisedIp');
        if (await isShown() && await isOff()) faults.push('an empty optional field turned Save off');
        if (await isShown()) await page.click('#save-card-cancel');
        await cardGoes();
        await assertSavedTo();

        await page.goto(`/servers/${id}/backups`);
        await watchSaves();
        await checkFields(['#retentionCount', '#retentionDays']);
        await assertSavedTo();
        await setSchedule(true);
        await watchSaves();
        await checkFields(['#countdownMinutes']);
        await assertSavedTo();
        // Emptied while the schedule is still being saved
        await page.eval(`{ const real = window.apiFetch; window.apiFetch = async (path, options) => {
            const res = await real(path, options);
            if (path.endsWith('/backup-schedule')) await new Promise((go) => { window.letGo = go; });
            return res; }; }`);
        await page.type('#countdownMinutes', '8');
        await page.type('#retentionCount', '8');
        await cardComes();
        await page.click('#save-card-save');
        await page.waitFor('window.letGo', { what: 'the schedule to be sent' });
        await page.clear('#retentionCount');
        await page.eval('letGo()');
        await page.waitFor(`document.getElementById('save-card-cancel').disabled === false`, { what: 'the save to end' });
        await assertSavedTo('backup-schedule');
        if (!await isShown() || !await isOff()) faults.push('a field emptied during a save counted as saved');
        await page.click('#save-card-cancel');
        await cardGoes();
        await takeToasts();

        // Given a wrong value then, it's pointed out. Not if the person has moved on.
        for (const movedOn of [false, true]) {
            await page.eval('window.letGo = null; savedTo.length = 0');
            await page.type('#countdownMinutes', movedOn ? '7' : '6');
            await page.type('#retentionCount', '8');
            await cardComes();
            await page.click('#save-card-save');
            await page.waitFor('window.letGo', { what: 'the schedule to be sent' });
            await page.type('#retentionCount', '999');
            await page.eval(`document.${movedOn ? "getElementById('retentionDays').focus()" : 'activeElement.blur()'}; letGo()`);
            await page.waitFor(`document.getElementById('save-card-cancel').disabled === false`, { what: 'the save to end' });
            await assertSavedTo('backup-schedule');
            const at = await page.eval('document.activeElement.id');
            if (at !== (movedOn ? 'retentionDays' : 'retentionCount')) faults.push(`after a part was skipped, the focus was on "${at}"`);
            if (!await isShown() || await isOff()) faults.push('the card went, or Save was off, after a part was skipped');
            await page.click('#save-card-cancel');
            await cardGoes();
            await takeToasts();
        }
        await page.eval('window.apiFetch = realFetch');
        await watchSaves();

        // Off again, its own empty field holds nothing back
        await page.clear('#countdownMinutes');
        await page.type('#retentionCount', '4');
        await cardComes();
        if (!await isOff()) faults.push('an empty countdown could be saved');
        await page.click('#scheduleEnabled');
        if (await isOff()) faults.push('a hidden field turned Save off');
        // Saved as off, whatever the hidden field holds
        await page.click('#save-card-save');
        await cardGoes();
        await assertSavedTo('backup-schedule', 'backup-retention');
        if ((await getServer()).backupSchedule.enabled) faults.push('the schedule is still on');
        assert(faults.length === 0, faults.join('; '));
        await assertClean('pages with a required field empty');
    });

    await run.step('turns Duplicate and Save Template off while a name or port is empty', async () => {
        await page.goto(`/servers/${id}/edit`);
        await page.eval(`window.sent = []; { const real = window.apiFetch; window.apiFetch = (path, options) => {
            if (options && options.method === 'POST') { sent.push(path.split('/').pop()); return new Promise((answer) => { window.refuse = () => answer({ ok: false, status: 500, data: { error: 'No, says the test.' } }); }); }
            return real(path, options); }; }`);
        const faults = [];
        for (const [field, button] of [['#dup-name', '#duplicate-btn'], ['#dup-port', '#duplicate-btn'], ['#template-name', '#template-btn']]) {
            const isOff = () => page.eval(`document.querySelector('${button}').disabled`);
            const before = await value(field);
            if (await isOff()) faults.push(`${button} starts off`);
            await page.clear(field);
            if (!await isOff()) faults.push(`${field} cleared: ${button} can be pressed`);
            await page.press('Enter');
            await page.insert(before);
            if (await isOff()) faults.push(`${field} filled in: ${button} is off`);
        }
        // Not a number isn't empty, so it's left to the browser's message
        const port = await value('#dup-port');
        await page.clear('#dup-port');
        await page.insert('-');
        assert(await page.eval(`document.getElementById('dup-port').validity.badInput`), 'the port box took "-" as a number');
        if (await page.eval(`document.getElementById('duplicate-btn').disabled`)) faults.push('a wrong port turned Duplicate off');
        await page.click('#duplicate-btn');
        await page.clear('#dup-port');
        await page.insert(port);
        assert(await page.eval('sent.length') === 0, `sent ${await page.eval('sent.join()')}`);
        // Typing can't send it twice, and after a failure it's on only with a name
        const template = () => page.eval(`(({ disabled, textContent }) => \`\${textContent.replace(/\\s+/g, ' ').trim()}, \${disabled ? 'off' : 'on'}\`)(document.getElementById('template-btn'))`);
        const label = await template();
        for (const name of ['', 'Typed meanwhile']) {
            // As a double click on the dialog's button does
            await page.eval(`for (let i = 0; i < 2; i++) document.getElementById('confirm-stop-template-btn').click()`);
            await page.clear('#template-name');
            if (name) await page.insert(name);
            if (!(await template()).endsWith('Saving…, off')) faults.push(`while it saves: ${await template()}`);
            await page.eval('refuse()');
            await page.waitFor(`document.querySelector('.toast.text-bg-danger')`, { what: 'the error' });
            await takeToasts();
            const want = name ? label : label.replace(/on$/, 'off');
            if (await template() !== want) faults.push(`after a failure: ${await template()}, not ${want}`);
            if (!name) await page.insert('Named again');
        }
        assert(await page.eval('sent.join()') === 'templates,templates', `sent ${await page.eval('sent.join()')}`);
        assert(faults.length === 0, faults.join('; '));
        await takeToasts();
        page.takeProblems();
    });

    await run.step('saves the backup schedule and retention from one card', async () => {
        await page.goto(`/servers/${id}/backups`);
        await watchSaves();
        await page.type('#retentionCount', '3');
        await cardComes();
        await page.click('#save-card-save');
        await cardGoes();
        await assertSavedTo('backup-retention');
        await assertToasts('Backup retention saved.');

        // Both ways, each read back from a fresh load of the page
        const next = () => page.eval(`document.getElementById('next-backup-text').textContent.trim()`);
        for (const on of [true, false, true]) {
            const before = await next();
            const fields = () => page.eval(`document.getElementById('intervalHours').checkVisibility()`);
            await watchSaves('backup-schedule');
            await page.click('#scheduleEnabled');
            await cardComes();
            assert(await fields() === on, `the fields are ${on ? 'hidden' : 'shown'} with the schedule ${on ? 'on' : 'off'}`);
            await page.click('#save-card-cancel');
            await cardGoes();
            assert(await fields() === !on && await page.eval(`document.getElementById('scheduleEnabled').checked`) === !on, 'Cancel left the schedule changed');
            await assertSavedTo();
            await page.click('#scheduleEnabled');
            await cardComes();
            await page.click('#save-card-save');
            await page.waitFor(`document.querySelector('.toast.text-bg-danger')`, { what: 'the error' });
            await takeToasts();
            assert(await isShown() && await fields() === on, 'the failed save lost the switch');
            assert(await next() === before, 'the next backup changed before the schedule was saved');
            await watchSaves();
            await page.click('#save-card-save');
            await cardGoes();
            await assertToasts(`Scheduled backups ${on ? 'enabled' : 'disabled'}.`);
            assert(/Next backup/.test(await next()) === on, `with the schedule ${on ? 'on' : 'off'}: ${await next()}`);
            await page.goto(`/servers/${id}/backups`);
            assert(await page.eval(`document.getElementById('scheduleEnabled').checked`) === on, `the schedule isn't ${on ? 'on' : 'off'}`);
        }
        await watchSaves();
        await page.type('#countdownMinutes', '9');
        await page.type('#retentionDays', '30');
        await cardComes();
        await page.click('#save-card-save');
        await cardGoes();
        await assertSavedTo('backup-schedule', 'backup-retention');
        await assertToasts('Backup settings saved.');
        await page.goto(`/servers/${id}/backups`);
        const now = await page.eval(`['countdownMinutes', 'retentionCount', 'retentionDays'].map((f) => document.getElementById(f).value).join()`);
        assert(now === '9,3,30', `the page now has ${now}`);
        await setSchedule(false);
        page.takeProblems();
        await assertClean('the Backups page');
    });

    await run.step('keeps a backup interval that isn\'t in the list', async () => {
        assertStatus(await api('POST', `/servers/${id}/backup-schedule`, { enabled: false, intervalHours: 168 }), 200, 'set a week');
        await page.goto(`/servers/${id}/backups`);
        await setSchedule(true);
        const { intervalHours } = (await getServer()).backupSchedule;
        assert(intervalHours === 168, `turned on, it's every ${intervalHours} hours`);
        assertStatus(await api('POST', `/servers/${id}/backup-schedule`, { enabled: false, intervalHours: 24 }), 200, 'put it back');
        await assertClean('the Backups page');
    });

    await run.step('follows the retention a restored backup brings back', async () => {
        const retention = (retentionCount) => api('POST', `/servers/${id}/backup-retention`, { retentionCount, retentionDays: 30 });
        assertStatus(await retention(7), 200, 'set the retention');
        const before = new Set((await listBackups()).map((b) => b.id));
        assertStatus(await api('POST', `/servers/${id}/backups`, { name: 'CI retention' }), 202, 'back up');
        let backup;
        for (let i = 0; i < 60 && !(backup && (await getServer()).state === 'stopped'); i++) {
            await sleep(1000);
            backup = (await listBackups()).find((b) => !before.has(b.id));
        }
        assert(backup, 'no backup');
        assertStatus(await retention(9), 200, 'change the retention');

        await page.goto(`/servers/${id}/backups`);
        assert(await value('#retentionCount') === '9', `the page has ${await value('#retentionCount')}`);
        assertStatus(await api('POST', `/servers/${id}/backups/${backup.id}/restore`, {}), 202, 'restore');
        await page.waitFor(`document.getElementById('retentionCount').value === '7'`, { timeoutMs: 60_000, what: 'the restored retention' });
        assert(!await isShown(), 'a restore brought up the save card');
        await assertClean('the Backups page after a restore');
    });

    await run.step('never covers the last field on a phone, or slides with animations off', async () => {
        await seedFile('on a phone\n');
        try {
            await page.emulate({ width: 390, height: 700, reducedMotion: true });
            for (const [path, field] of [[`/servers/${id}/edit`, '#name'], [`/servers/${id}/properties`, '[name="max-players"]'],
                [`/servers/${id}/backups`, '#retentionCount'], [editor, '#file-editor']]) {
                await page.goto(path);
                assert(await page.eval(`getComputedStyle(document.getElementById('save-card')).transform`) === 'none', `the card slides on ${path}`);
                await page.type(field, '8');
                await cardComes();
                if (path !== editor) {
                    await sleep(500);
                    const hidden = await page.eval(`document.querySelector(${JSON.stringify(field)}).getBoundingClientRect().bottom
                        - document.getElementById('save-card').getBoundingClientRect().top`);
                    assert(hidden <= 0, `${path}: the card covers ${hidden} px of the field being changed`);
                }
                const { last, top, bottom, left, right } = await page.eval(`(async () => {
                    scrollTo({ top: document.documentElement.scrollHeight, behavior: 'instant' });
                    await new Promise((resolve) => setTimeout(resolve, 300));
                    const card = document.getElementById('save-card').getBoundingClientRect();
                    return { last: document.querySelector('.footer').getBoundingClientRect().bottom,
                        top: card.top, bottom: innerHeight - card.bottom, left: card.left, right: innerWidth - card.right };
                })()`);
                assert(last <= top, `${path}: the page ends at ${last}, under the card at ${top}`);
                assert(Math.abs(bottom) < 1 && left === 0 && Math.abs(right) < 1, `${path}: the card is ${left}, ${right} and ${bottom} from the edges`);
            }
        } finally {
            await page.emulate();
        }
        await assertClean('the pages on a phone');
    });
}
