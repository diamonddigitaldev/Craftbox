const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { isEditableFile, survivesEditing, MAX_TEXT_BYTES } = require('../../src/utils/fileBrowser');

test('survivesEditing reads the whole file, not just its start', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'craftbox-text-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = (name, ...parts) => {
        const to = path.join(dir, name);
        fs.writeFileSync(to, Buffer.concat(parts.map((p) => Buffer.from(p))));
        return to;
    };
    const start = 'plain text\n'.repeat(1000);

    assert.equal(survivesEditing(file('utf8.txt', start, 'é 🎮 \x1b[31mred\n')), true);
    assert.equal(survivesEditing(file('empty.txt')), true);
    assert.equal(survivesEditing(path.join(dir, 'new.txt')), true, 'a file about to be written');

    for (const [name, byte] of [['latin1.txt', 0xe9], ['nul.txt', 0]]) {
        const bad = file(name, start, [byte], '\nmore\n');
        assert.equal(isEditableFile(bad), true, `${name} looks like text from its start`);
        assert.equal(survivesEditing(bad), false, name);
    }

    assert.equal(survivesEditing(file('cut.txt', start, [0xc3])), false, 'ends mid-character');
    const huge = path.join(dir, 'huge.log');
    fs.writeFileSync(huge, Buffer.alloc(MAX_TEXT_BYTES + 1, 0xe9));
    assert.equal(survivesEditing(huge), true, 'too big for the editor to open');
});
