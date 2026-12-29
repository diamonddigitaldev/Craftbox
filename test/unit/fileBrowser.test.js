const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { isEditableFile, survivesEditing, MAX_TEXT_BYTES } = require('../../src/utils/fileBrowser');

test('survivesEditing reads the whole file, not just its start', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'craftbox-text-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = (name, ...parts) => {
        const to = path.join(dir, name);
        fs.writeFileSync(to, Buffer.concat(parts.map((p) => Buffer.from(p))));
        return to;
    };
    const start = 'plain text\n'.repeat(1000);

    assert.equal(await survivesEditing(file('utf8.txt', start, 'é 🎮 \x1b[31mred\n')), true);
    assert.equal(await survivesEditing(file('empty.txt')), true);
    assert.equal(await survivesEditing(path.join(dir, 'new.txt')), true, 'a file about to be written');

    for (const [name, byte] of [['latin1.txt', 0xe9], ['nul.txt', 0]]) {
        const bad = file(name, start, [byte], '\nmore\n');
        assert.equal(isEditableFile(bad), true, `${name} looks like text from its start`);
        assert.equal(await survivesEditing(bad), false, name);
    }

    assert.equal(await survivesEditing(file('cut.txt', start, [0xc3])), false, 'ends mid-character');

    // Read in pieces of 64 KB: a character may fall across two of them
    const split = file('split.txt', 'a'.repeat(64 * 1024 - 1), 'é');
    assert.equal(await survivesEditing(split), true, 'a character across two pieces');
    const huge = Buffer.alloc(MAX_TEXT_BYTES + 1024, 'a');
    assert.equal(await survivesEditing(file('huge.log', huge)), true, 'over the editor limit');
    huge[huge.length - 10] = 0xe9;
    assert.equal(await survivesEditing(file('huge-latin1.log', huge)), false, 'over the editor limit, not UTF-8');
});
