const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { eventsDb, insertRows, countRows } = require('./tempDb');
const { logEvent, getEvents, prepareEvents, deleteServerEvents } = require('../../src/utils/eventLogger');

const everything = { limit: Infinity };

// `count` events a second apart, stored in no particular order
function addEvents(serverId, count) {
    const rows = Array.from({ length: count }, (_, i) => {
        const n = (i * 7) % count;
        const id = randomUUID();
        const createdAt = new Date(Date.UTC(2026, 0, 1) + n * 1000).toISOString();
        return [`event_${id}`, { id, serverId, type: n % 2 ? 'player_join' : 'player_leave', message: `event ${n}`, createdAt }];
    });
    insertRows(eventsDb, rows);
}

test('an oversized event log is shortened at startup', async () => {
    addEvents('long', 3000);
    addEvents('short', 20);
    prepareEvents();
    const kept = await getEvents('long', everything);
    assert.equal(kept.length, 500);
    assert.equal(kept[0].message, 'event 2999');
    assert.equal(kept[499].message, 'event 2500');
    assert.equal((await getEvents('short', everything)).length, 20);
    assert.equal(countRows(eventsDb), 520);
});

test('the event log stays at 500 while a server keeps running', async () => {
    for (let i = 0; i < 520; i++) await logEvent('busy', i % 2 ? 'player_leave' : 'player_join', `visit ${i}`);
    const events = await getEvents('busy', everything);
    assert.equal(events.length, 500);
    assert.equal(events[0].message, 'visit 519');
    assert.equal(events[499].message, 'visit 20');
    assert.equal((await getEvents('short', everything)).length, 20, "another server's log is left alone");
});

test('events are read newest first, by type, up to the limit', async () => {
    const joins = await getEvents('long', { limit: 3, types: ['player_join'] });
    assert.deepEqual(joins.map((e) => e.message), ['event 2999', 'event 2997', 'event 2995']);
    assert.equal((await getEvents('long')).length, 50);
    assert.deepEqual(await getEvents('unknown'), []);
});

test("one server's events are found by index", () => {
    const plan = eventsDb.driver.database.prepare(`EXPLAIN QUERY PLAN SELECT json FROM events
        WHERE json_extract(json, '$.serverId') = ? ORDER BY json_extract(json, '$.createdAt') DESC, rowid DESC`).all('long');
    assert.deepEqual(plan.map((step) => step.detail), ['SEARCH events USING INDEX events_by_server (<expr>=?)']);
});

test("clearing a server's events leaves the others", async () => {
    await deleteServerEvents('long');
    assert.equal((await getEvents('long')).length, 0);
    assert.equal((await getEvents('short', everything)).length, 20);
});
