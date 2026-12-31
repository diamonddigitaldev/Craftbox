// Stands in for src/db.js with an empty database in a temporary folder. Load
// it before anything that uses the database.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after } = require('node:test');
const { QuickDB } = require('quick.db');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'craftbox-test-'));
const db = new QuickDB({ filePath: path.join(dir, 'test.sqlite') });
// Nothing here has to survive a power cut
db.driver.database.pragma('synchronous = OFF');
const tables = { db };
for (const name of ['users', 'servers', 'config', 'backups', 'events', 'templates', 'sessions', 'stats', 'groups']) {
    tables[`${name}Db`] = db.table(name);
}
tables.apiKeysDb = db.table('api_keys');
tables.modMetadataDb = db.table('mod_metadata');

const dbPath = require.resolve('../../src/db');
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: tables };

after(() => {
    db.driver.database.close();
    fs.rmSync(dir, { recursive: true, force: true });
});

// Add many rows at once
tables.insertRows = (table, rows) => {
    const insert = table.driver.database.prepare(`INSERT INTO ${table.tableName} (ID, json) VALUES (?, ?)`);
    table.driver.database.transaction(() => {
        for (const [id, value] of rows) insert.run(id, JSON.stringify(value));
    })();
};
tables.countRows = (table) => table.driver.database.prepare(`SELECT COUNT(*) AS n FROM ${table.tableName}`).get().n;

module.exports = tables;
