// The save card (views/partials/saveCard.ejs). It slides up when a field
// differs from what was last saved, and saves only the parts that changed.
// Each page's own script adds the parts:
//
//   saveCard.add({
//       fields:    the inputs, selects and textareas it saves
//       saved:     'Settings saved.', the toast when it's the only part to save
//       validate:  check the fields' own limits before saving (default true)
//       active:    (field) => false while that field is hidden and doesn't count
//       controls:  other elements that change its fields, for the focus
//       trims:     true if the server drops spaces around its text
//       save:      async () => the result, see saveCard.result()
//   });
//
// saveCard.allSaved is the toast when more than one part was saved, and
// saveCard.afterSave(results) runs once everything asked for is saved.
// Where a backup is offered, saveCard.saveBehindBackup(parts) saves every changed
// part in one go, so the server only stops once. See saveCard.saveWithBackup().
var saveCard = (function () {
    var card = document.getElementById('save-card');
    if (!card) return null;

    var saveBtn = document.getElementById('save-card-save');
    var cancelBtn = document.getElementById('save-card-cancel');
    var backupCheck = document.getElementById('saveBackup');
    var status = document.getElementById('save-card-status');
    var textEl = card.querySelector('.save-card-text .icon-label');
    var UNSAVED = textEl.textContent;
    var discardEl = document.getElementById('discardModal');
    var SAVE_HTML = saveBtn.innerHTML;

    // Back shows the browser's own copy of the page, from before the last save
    var arrival = performance.getEntriesByType('navigation')[0];
    if (arrival && arrival.type === 'back_forward') location.reload();

    var api = { allSaved: '', afterSave: null, saveBehindBackup: null };
    var parts = [];
    var savedValues = new Map(); // field → its last saved value
    var controls = new Set();
    var visible = false;
    var saving = false;
    var incomplete = false;  // a part to save has an empty required field
    var lastField = null;
    var byTouch = false;
    var owed = [];         // saved, while another part of the same changes failed
    var restarted = null;  // the server a backup has just stopped and started
    var covered = null;    // what was made inert, while the overlay is over the page
    var phase = '';
    var leaving = null;    // the timer, while the card says "Saved!" before it goes
    var room = 0;          // the height kept for the card, at the width in roomFor
    var roomFor = 0;

    // ── What changed ──

    function valueOf(field) {
        return field.type === 'checkbox' ? field.checked : field.value;
    }

    // What the page was sent with. A browser can put typed values back when a
    // page is reopened, so the values showing now may not be the saved ones.
    function sentValue(field) {
        if (field.type === 'checkbox') return field.defaultChecked;
        if (field.type === 'number') {
            // A number box shows text that isn't a number as nothing
            var box = field.cloneNode();
            box.value = field.defaultValue;
            return box.value;
        }
        if (field.tagName !== 'SELECT') return field.defaultValue;
        var option = Array.prototype.find.call(field.options, function (o) { return o.defaultSelected; }) || field.options[0];
        return option ? option.value : '';
    }

    function fieldChanged(field) {
        // A number box gives '' for text that isn't a number
        return valueOf(field) !== savedValues.get(field) || field.validity.badInput;
    }

    function activeFields(part) {
        return part.active ? part.fields.filter(part.active) : part.fields;
    }

    function partChanged(part) {
        return activeFields(part).some(fieldChanged);
    }

    // A wrong value isn't empty, and gets its own message once Save is pressed
    function isMissing(field) {
        return field.required && !field.disabled && !field.validity.badInput && field.value.trim() === '';
    }

    function isTracked(el) {
        return savedValues.has(el) || controls.has(el);
    }

    function check() {
        var changed = parts.filter(partChanged);
        var missing = changed.flatMap(function (part) { return activeFields(part).filter(isMissing); });
        incomplete = missing.length > 0;
        show(changed.length > 0);
        saveBtn.disabled = saving || incomplete || !!leaving;

        // Nothing else says why Save is off when the field is in a closed section
        var unseen = missing.find(function (field) { return field.closest('.collapse:not(.show)'); });
        var text = unseen ? nameOf(unseen) + ' is required.' : UNSAVED;
        if (text === textEl.textContent) return;
        textEl.textContent = text;
        if (visible) status.textContent = text;
    }

    // Its label, without the unit: "Memory (MB)"
    function nameOf(field) {
        return field.labels[0].textContent.replace(/\(.*\)/, '').trim();
    }
    document.addEventListener('hidden.bs.collapse', check);
    document.addEventListener('shown.bs.collapse', check);

    function show(on) {
        if (on === visible) return;
        visible = on;
        // Filling this is what's read out, once, each time the card appears
        status.textContent = on ? UNSAVED : '';
        if (!on && backupCheck) backupCheck.checked = false;
        if (on) {
            clearTimeout(leaving);
            leaving = null;
            // It may still say "Saved!"
            setSaving(saving);
        }
        // It stays until the save has ended, even if nothing is left to save
        if (on || !(saving || leaving)) toggleCard(on);
    }

    function toggleCard(on) {
        if (!card.classList.contains('show')) room = 0;
        card.classList.toggle('show', on);
        document.documentElement.classList.toggle('has-save-card', on);
        if (!on) return;
        keepHeight();
        uncoverField();
    }

    // The button says so for a moment, and then the card goes. Anything changed
    // meanwhile brings Save back. Not read out, as the toast is.
    function showSaved() {
        saveBtn.innerHTML = '<span class="material-icons-outlined" style="font-size: 1.25rem;" aria-hidden="true">check</span><span class="icon-label">Saved!</span>';
        leaving = setTimeout(function () {
            leaving = null;
            toggleCard(false);
            finishWhenClear();
        }, 500);
    }

    // Another dialog, or the overlay, may have come up meanwhile
    function finishWhenClear() {
        if (visible || saving || leaving || owed.length === 0) return;
        // On the page for as long as any dialog is opening, open or closing
        if (document.body.classList.contains('modal-open') || isOverlayVisible()) setTimeout(finishWhenClear, 500);
        else finish();
    }

    // The card can come up over the field being changed. A tall one, such as
    // the file editor, stays put, as the line being typed may be anywhere in it.
    function uncoverField() {
        var field = document.activeElement;
        if (!isTracked(field)) return;
        var box = field.getBoundingClientRect();
        var end = document.documentElement.clientHeight;
        if (box.height > end / 2 || box.bottom < end - card.offsetHeight - 32) return;
        keepHeight();
        field.scrollIntoView({ block: 'nearest' });
    }

    api.add = function (part) {
        part.fields = Array.prototype.slice.call(part.fields);
        part.fields.forEach(function (field) {
            // `filled`: a script has just put the saved value in the field
            savedValues.set(field, part.filled ? valueOf(field) : sentValue(field));
        });
        (part.controls || []).forEach(function (el) { controls.add(el); });
        parts.push(part);
        check();
    };
    api.check = check;
    api.changed = fieldChanged;
    // For a page that's about to open another one by itself
    api.hasChanges = function () { return visible; };

    // For a value the server has changed by itself. It shows unless the person
    // has typed over the last one.
    api.refresh = function (field, value) {
        var typed = fieldChanged(field);
        if (field.type === 'checkbox') {
            if (!typed) field.checked = value;
            savedValues.set(field, value);
            return;
        }
        if (!typed) field.value = value;
        // As the field shows it, as a list may not have the value
        savedValues.set(field, typed ? String(value) : valueOf(field));
    };

    document.addEventListener('input', check);
    // Once a field is left, as clearing one to type it again can match what's saved
    function left() {
        check();
        finishWhenClear();
    }
    document.addEventListener('change', left);
    // No change event comes from a field left as it was when it was entered
    document.addEventListener('focusout', function (e) {
        if (isTracked(e.target)) left();
    });
    // Some browsers only put typed values back once the page has loaded
    window.addEventListener('pageshow', check);

    window.addEventListener('beforeunload', function (e) {
        if (!visible) return;
        e.preventDefault();
        e.returnValue = '';
    });

    // ── Focus ──

    document.addEventListener('focusin', function (e) {
        if (isTracked(e.target)) lastField = e.target;
    });
    card.addEventListener('pointerdown', function (e) { byTouch = e.pointerType === 'touch'; });
    card.addEventListener('keydown', function () { byTouch = false; });

    // Whether the person has moved on to something other than `field`
    function isElsewhere(field) {
        var at = document.activeElement;
        return !!at && at !== document.body && at !== field && !card.contains(at);
    }

    // Back to the field the person was in. Not if they've moved on to another
    // one, and not after a tap, which would bring up the on-screen keyboard.
    function returnFocus() {
        if (byTouch || !lastField || isElsewhere(null)) return;
        lastField.focus({ preventScroll: true });
    }

    // ── Save ──

    // The browser's own message, by the first field that's outside its limits
    function findInvalid(part) {
        return activeFields(part).find(function (field) {
            if (field.disabled) return false;
            return field.validity.badInput || (part.validate !== false && !field.checkValidity());
        });
    }

    function reportInvalid(field) {
        var closed = field.closest('.collapse:not(.show)');
        if (!closed) {
            field.reportValidity();
            return;
        }
        closed.addEventListener('shown.bs.collapse', function () { field.reportValidity(); }, { once: true });
        bootstrap.Collapse.getOrCreateInstance(closed, { toggle: false }).show();
    }

    function setSaving(on) {
        saving = on;
        setLocked(on);
        if (on) saveBtn.innerHTML = '<span class="spinner-border spinner-border-sm" aria-hidden="true"></span> <span class="icon-label">Saving…</span>';
        else saveBtn.innerHTML = SAVE_HTML;
    }

    function setLocked(on) {
        saveBtn.disabled = on || incomplete;
        cancelBtn.disabled = on;
        if (backupCheck) backupCheck.disabled = on;
    }

    // ── The overlay, for a save with a backup ──
    // It stays from the press until the server is back.

    var PHASES = {
        uploading: ['Uploading icon…', 'Please wait while your icon is uploaded.'],
        stopping: ['Stopping server…', 'The backup will begin once the server has stopped.'],
        backing_up: ['Creating backup…', 'Compressing server files.'],
        saving: ['Saving changes…', 'Please wait while your changes are applied.'],
        starting: ['Starting server…', 'This may take a moment.']
    };
    // Out of the page, as what's inert isn't read out
    document.body.appendChild(status);

    function showPhase(name) {
        if (!covered || name === phase) return;
        phase = name;
        showOverlay.apply(null, PHASES[name]);
        status.textContent = PHASES[name].join(' ');
    }

    function showFirstPhase() {
        showPhase(isServerStopped() ? 'backing_up' : 'stopping');
    }

    function cover() {
        // Keeps the keyboard and screen readers out of what's behind
        covered = Array.prototype.filter.call(document.body.children, function (el) { return el !== status && !el.inert; });
        phase = '';
        showFirstPhase();
        covered = covered.filter(function (el) { return !el.contains(document.getElementById('overlay-title')); });
        document.activeElement.blur();
        covered.forEach(function (el) { el.inert = true; });
    }

    function uncover() {
        if (!covered) return;
        covered.forEach(function (el) { el.inert = false; });
        covered = null;
        hideOverlay();
        status.textContent = '';
    }

    // The change is applied between the backup and the start, as "stopped"
    function followState(state) {
        // The save hasn't reached the server yet
        if (phase === 'uploading') return;
        if (state === 'stopped') {
            if (phase === 'backing_up') showPhase('saving');
        } else if (PHASES[state]) showPhase(state);
    }
    document.addEventListener('craftbox:state', function (e) { followState(e.detail.state); });

    function markSaved(part, sent) {
        sent.forEach(function (value, field) {
            if (part.trims && typeof value === 'string') {
                var trimmed = value.trim();
                if (trimmed !== value && field.value === value) field.value = trimmed;
                value = trimmed;
            }
            savedValues.set(field, value);
        });
    }

    async function save() {
        if (saving || !visible || incomplete) return;
        var changed = parts.filter(partChanged);
        for (var i = 0; i < changed.length; i++) {
            var invalid = findInvalid(changed[i]);
            if (invalid) {
                reportInvalid(invalid);
                return;
            }
        }

        setSaving(true);
        // Each step is one part, or all of them behind a backup
        var withBackup = !!(backupCheck && backupCheck.checked);
        var steps = withBackup ? [changed] : changed.map(function (part) { return [part]; });
        restarted = null;
        var results = [];
        var skipped = false;
        if (withBackup) cover();
        for (var step of steps) {
            // Changed while an earlier part was saved, so it stays on the card
            if (step.some(findInvalid)) {
                skipped = true;
                continue;
            }
            // Taken now, as more can be typed while it saves
            var sent = step.map(function (part) {
                return new Map(activeFields(part).map(function (field) { return [field, valueOf(field)]; }));
            });
            var answer = withBackup ? api.saveBehindBackup(step) : step[0].save();
            var result = await answer.catch(function (err) {
                // The card would stay locked on "Saving…"
                console.error(err);
                return { ok: false, message: 'Failed to save. Please try again.' };
            });
            result.part = step[0];
            results.push(result);
            if (result.ok) {
                step.forEach(function (part, i) { markSaved(part, sent[i]); });
                if (backupCheck) backupCheck.checked = false;
            }
        }
        if (restarted) {
            showPhase('starting');
            var state = await serverReady(restarted);
            results.filter(function (r) { return r.ok && r.restarted; }).forEach(function (r) {
                if (state === 'running') r.message += ' Server restarted.';
                else if (state) {
                    r.message += state === 'starting' ? ' The server isn\'t running yet.' : ' The server didn\'t start.';
                    r.type = 'warning';
                }
            });
        }
        uncover();
        var allSaved = !skipped && results.every(function (r) { return r.ok; });
        // A restart has just covered what was saved before it
        if (restarted) owed = [];
        owed = owed.concat(results.filter(function (r) { return r.ok; }));
        setSaving(false);
        if (allSaved && !parts.some(partChanged)) {
            setLocked(true);
            showSaved();
        }
        check();
        if (!visible && !leaving) toggleCard(false);

        showResults(results);
        // What failed may have been put back while it saved
        if (!allSaved && visible) {
            // Save is off for an empty field, as it always is
            var wrong = skipped && !incomplete && changed.map(findInvalid).find(Boolean);
            if (wrong && !isElsewhere(wrong)) {
                reportInvalid(wrong);
                return;
            }
            if (document.activeElement === document.body) saveBtn.focus();
            return;
        }
        returnFocus();
        // More may have been typed while it saved, or be about to be
        if (!visible && !leaving && (allSaved || !isTracked(document.activeElement))) finish();
    }

    // Once nothing is left to save, for everything saved since the last time
    function finish() {
        var results = owed;
        owed = [];
        if (api.afterSave && results.length > 0) api.afterSave(results, returnFocus);
    }

    function showResults(results) {
        var good = results.filter(function (r) { return r.ok; });
        results.filter(function (r) { return !r.ok; }).forEach(function (r) { showToast(r.message, 'danger'); });
        var backedUp = good.find(function (r) { return r.message; });
        if (good.length === results.length && good.length > 0) {
            if (backedUp) showToast(backedUp.message, backedUp.type || 'success');
            else showToast(good.length > 1 && api.allSaved ? api.allSaved : good[0].part.saved, 'success');
        } else {
            good.forEach(function (r) { showToast(r.message || r.part.saved, r.type || 'success'); });
        }
        good.forEach(function (r) {
            (r.warnings || []).forEach(function (warning) { showToast(warning, 'warning'); });
        });
    }

    // What a part's save() gives back, from an apiFetch() response. `message`
    // is for a failure, or for a success that says more than part.saved.
    api.result = function (res, failed) {
        if (res.ok) return { ok: true, data: res.data, warnings: (res.data && res.data.warnings) || [] };
        if (res.status === 401) return { ok: false, message: 'Your session has expired. Please sign in again.' };
        var message = res.status && res.data && (res.data.message || res.data.error);
        return { ok: false, message: message || failed };
    };

    // For a save that makes a backup first: the server stops, is backed up,
    // saved and started again in the background, and says so when it's done.
    // `send` makes the request, and `what` and `failed` are for the messages.
    // `sendsFile`: it uploads a file first, and gives uploadFile() what it's handed.
    api.saveWithBackup = async function (serverId, send, what, failed, sendsFile) {
        var upload = sendsFile ? followUpload() : null;
        var wasUp = !isServerStopped();
        var before = await saveEvents(serverId);
        if (!before) return { ok: false, message: failed };
        // Before the request, as a small server can be finished before it returns
        var done = awaitSave(serverId, upload);
        var res = await answerToBackup(serverId, done, send(upload && upload.options), upload);
        var result = api.result(res, failed);
        if (!result.ok) {
            done.cancel();
            return result;
        }
        ended = false;
        var msg = await Promise.race([done, missedEnd(serverId, before[0] && before[0].id)]);
        done.cancel();
        ended = true;
        // The server is started again after a failure too
        if (wasUp && msg.status !== 'lost') restarted = serverId;
        if (msg.status === 'lost') return { ok: false, message: msg.error };
        if (msg.status !== 'complete') {
            return { ok: false, message: 'Save failed: ' + (msg.error || 'Unknown error') };
        }
        var payload = msg.payload || { restarted: wasUp };
        if (!payload.restarted) restarted = null;
        result.backedUp = true;
        result.message = payload.warning || 'Backup created and ' + what + ' saved.';
        if (payload.warning) result.type = 'warning';
        if (payload.restarted) {
            result.restarted = true;
            restarted = serverId;
        }
        return result;
    };

    // A slow upload isn't a lost connection, so the wait for an answer starts
    // once it's done. One that stops moving is called off, so that it can't be
    // saved after the page has said it wasn't.
    function followUpload() {
        var stop = new AbortController();
        var upload = { done: false, silence: timeSilence(), stop: function () { stop.abort(); } };
        upload.options = {
            signal: stop.signal,
            onProgress: function (loaded, total) {
                upload.silence.end();
                upload.done = loaded >= total;
                if (!upload.done) showPhase('uploading');
                else if (phase === 'uploading') showFirstPhase();
            }
        };
        showPhase('uploading');
        return upload;
    }

    // The panel sends back the id this page sent with its save. Any other save or
    // backup may be someone else's, and says nothing about this one.
    function isOurs(from) {
        return !!from && from.origin === window.CRAFTBOX_CLIENT_ID;
    }

    // One that ends while the upload is still going is an earlier try
    function awaitSave(serverId, upload) {
        var next;
        async function own() {
            do {
                next = awaitOperation(serverId, 'settings-save');
                var msg = await next;
            } while (!isOurs(msg.payload) || (upload && !upload.done));
            return msg;
        }
        var done = own();
        done.cancel = function () { next.cancel(); };
        return done;
    }

    function wait(ms) {
        return new Promise(function (resolve) { setTimeout(resolve, ms); });
    }

    // A lost connection can leave a request without an answer, and the page
    // covered for good
    var LOST = 'Lost the connection to the panel. Reload the page to check.';
    // A short drop is no reason to give up on a long backup
    var LOST_AFTER = 3 * 60 * 1000;
    var ACCEPTED = { ok: true, status: 202, data: {} };
    var NO_ANSWER = { ok: false, status: 408, data: { message: LOST } };
    // The time without an answer, added up each time it's looked at. A phone that
    // sleeps stops the page too, so a long gap counts as one slow look, and the
    // panel is asked again before it's given up.
    function timeSilence() {
        var total, at, spared;
        function end() {
            total = 0;
            at = Date.now();
            spared = false;
        }
        end();
        return {
            end: end,
            isTooLong: function () {
                var gap = Date.now() - at;
                at += gap;
                // Less than 0 if the clock was put back
                total += Math.max(0, Math.min(gap, 20000));
                if (total < LOST_AFTER) return false;
                // Once only, as every gap is long in a tab that's in the background
                if (gap <= 20000 || spared) return true;
                spared = true;
                return false;
            }
        };
    }
    function limit(promise, otherwise, ms) {
        return Promise.race([promise, wait(ms || 60000).then(function () { return otherwise; })]);
    }

    // This one answers once the files have been looked through and the server has
    // stopped. That's slow for a big world, so it's only given up when the panel
    // stops answering anything for a while, or after about 10 minutes. The answer can be
    // lost on its own too, and then `done` shows that the save went through.
    async function answerToBackup(serverId, done, request, upload) {
        var answered = false;
        async function lost() {
            var silence = timeSilence();
            for (var tries = 0; tries < 120 && !silence.isTooLong() && !answered; tries++) {
                await wait(5000);
                // It can also start again, after it was done
                if (upload && !upload.done && !answered) {
                    if (upload.silence.isTooLong()) {
                        upload.stop();
                        return { ok: false, status: 0 };
                    }
                    tries = 0;
                    silence.end();
                    continue;
                }
                // "stopped" says nothing yet, so the overlay doesn't follow this
                if (!answered && (await ask('/api/v1/servers/' + serverId)).ok) silence.end();
            }
            if (upload && !answered) upload.stop();
            return NO_ANSWER;
        }
        var finished = done.then(function () { return wait(5000); })
            .then(function () { return ACCEPTED; });
        var res = await Promise.race([request, finished, lost()]);
        answered = true;
        // Cut off once everything was sent, by a phone that slept or a proxy that
        // gave up. It may still be saving, so how it ends is looked up.
        var says = res.data && (res.data.error || res.data.message);
        if ((res.status === 0 || (res.status >= 500 && !says)) && (!upload || upload.done)) return ACCEPTED;
        return res;
    }

    function ask(path) {
        return limit(apiFetch(path), NO_ANSWER, 10000);
    }

    async function serverState(serverId) {
        var res = await ask('/api/v1/servers/' + serverId);
        var state = res.ok && res.data ? res.data.server.state : null;
        followState(state);
        return state;
    }

    // Waits for the server to start, though not for ever. Gives back the state,
    // or null if the panel can't be reached.
    async function serverReady(serverId) {
        for (var tries = 0, missed = 0; tries < 90 && missed < 10; tries++) {
            var state = await serverState(serverId);
            if (['running', 'stopped', 'crashed'].includes(state)) return state;
            missed = state ? 0 : missed + 1;
            await wait(2000);
        }
        return state;
    }

    // What the saves behind a backup have recorded, newest first, or null if
    // the panel can't be reached
    async function saveEvents(serverId) {
        var res = await ask('/api/v1/servers/' + serverId + '/events?types=action&limit=200');
        return res.ok && res.data ? res.data.events.filter(function (e) {
            return isOurs(e) && /^(Save failed: |Pre-.* backup created$)/.test(e.message);
        }) : null;
    }

    // The end of a save is only said once, and is missed if the connection
    // drops just then. A server that has settled has finished, and its events
    // say how it went.
    var ended = true;
    async function missedEnd(serverId, lastId) {
        var settled = 0;
        var silence = timeSilence();
        while (!ended && settled < 2 && !silence.isTooLong()) {
            await wait(5000);
            if (ended) break;
            var state = await serverState(serverId);
            // It's only started again once the change has been made, or has failed
            settled = ['starting', 'running', 'stopped', 'crashed'].includes(state) ? settled + 1 : 0;
            if (state) silence.end();
        }
        if (ended) return new Promise(function () {});
        var lost = { status: 'lost', error: LOST };
        if (settled < 2) return lost;
        var events = await saveEvents(serverId);
        if (!events) {
            await wait(5000);
            events = await saveEvents(serverId) || [];
        }
        var last = events[0];
        // An older one is from another save, so this one never got that far
        if (!last || last.id === lastId) return lost;
        return last.message.startsWith('Save failed: ')
            ? { status: 'failed', error: last.message.slice('Save failed: '.length) }
            : { status: 'complete' };
    }

    // ── Cancel ──

    function putBack() {
        parts.forEach(function (part) {
            part.fields.filter(fieldChanged).forEach(function (field) {
                var value = savedValues.get(field);
                if (field.type === 'checkbox') field.checked = value;
                else field.value = value;
                // So whatever follows the field, such as a preview, follows this too
                field.dispatchEvent(new Event('input', { bubbles: true }));
                field.dispatchEvent(new Event('change', { bubbles: true }));
            });
        });
        check();
        returnFocus();
        finish();
    }

    cancelBtn.addEventListener('click', function () {
        if (!discardEl) {
            putBack();
            return;
        }
        bootstrap.Modal.getOrCreateInstance(discardEl).show();
    });
    if (discardEl) {
        var discarding = false;
        document.getElementById('discard-btn').addEventListener('click', function () {
            discarding = true;
            bootstrap.Modal.getInstance(discardEl).hide();
        });
        // Bootstrap won't close a dialog that's still opening
        discardEl.addEventListener('shown.bs.modal', function () {
            if (discarding) bootstrap.Modal.getInstance(discardEl).hide();
        });
        discardEl.addEventListener('hidden.bs.modal', function () {
            if (discarding) putBack();
            discarding = false;
        });
    }

    // ── Keys ──

    saveBtn.addEventListener('click', save);

    document.addEventListener('keydown', function (e) {
        if (e.defaultPrevented || e.isComposing) return;
        var isSaveKey = (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 's';
        var isEnter = e.key === 'Enter' && e.target.tagName === 'INPUT' && e.target.type !== 'checkbox' && isTracked(e.target);
        if (!isSaveKey && !isEnter) return;
        // Ctrl+S never opens the browser's own save window here
        e.preventDefault();
        if (e.repeat || document.querySelector('.modal.show') || isOverlayVisible()) return;
        save();
    });

    // ── Room for the card ──

    // The page is given the card's height at the bottom, so it never covers
    // the last field (see "Save Card" in app.css). Kept when the card gets
    // shorter, as the end of the page would move.
    function keepHeight() {
        if (card.offsetWidth !== roomFor) room = 0;
        roomFor = card.offsetWidth;
        room = Math.max(room, card.offsetHeight);
        document.documentElement.style.setProperty('--save-card-height', room + 'px');
    }
    new ResizeObserver(keepHeight).observe(card);

    // An on-screen keyboard covers the bottom of the page without resizing it,
    // so the card is lifted by as much as is covered. `floor` sits where the
    // card would without that. Not when zoomed in, which looks the same from here.
    var viewport = window.visualViewport;
    var floor = document.createElement('div');
    floor.className = 'save-card-floor';
    document.body.appendChild(floor);
    function liftCard() {
        var covered = viewport.scale > 1.01 ? 0
            : Math.max(0, floor.getBoundingClientRect().bottom - viewport.height - viewport.offsetTop);
        document.documentElement.style.setProperty('--save-card-lift', Math.round(covered) + 'px');
    }
    if (viewport) {
        viewport.addEventListener('resize', liftCard);
        viewport.addEventListener('scroll', liftCard);
    }

    return api;
})();
