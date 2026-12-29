// Finds the text in Craftbox's source that people can read: string literals in
// the scripts, and the text and labels in the templates. Comments aren't text.
// No parser is installed for the unit tests, so this is a small scanner that
// knows only enough JavaScript to tell strings, comments and regexes apart.
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '../..');

const REGEX_AFTER = /(?:^|[(,=:[!&|?{};+\-*%<>~^]|\b(?:return|typeof|case|in|of|do|else))$/;

/**
 * The string literals in some JavaScript, in order. A template literal is one
 * string, with its ${} parts scanned as code and left out of its text.
 * @param {string} code
 * @returns {{ text: string, index: number }[]}
 */
function jsStrings(code) {
    const found = [];
    let i = 0;

    // Scans code up to the end, or to the } that closes a ${
    function scan(inTemplate) {
        let depth = 0;
        let before = '';
        while (i < code.length) {
            const c = code[i];
            if (c === '/' && code[i + 1] === '/') {
                const end = code.indexOf('\n', i);
                i = end === -1 ? code.length : end;
            } else if (c === '/' && code[i + 1] === '*') {
                const end = code.indexOf('*/', i + 2);
                i = end === -1 ? code.length : end + 2;
            } else if (c === '/' && REGEX_AFTER.test(before.trimEnd())) {
                let inClass = false;
                for (i++; i < code.length && (inClass || code[i] !== '/'); i++) {
                    if (code[i] === '\\') i++;
                    else if (code[i] === '[') inClass = true;
                    else if (code[i] === ']') inClass = false;
                }
                i++;
                before = '/r/';
            } else if (c === '\'' || c === '"') {
                const start = i;
                let text = '';
                for (i++; i < code.length && code[i] !== c; i++) {
                    if (code[i] === '\\') text += code[i++];
                    text += code[i];
                }
                i++;
                found.push({ text, index: start });
                before = '\'s\'';
            } else if (c === '`') {
                const entry = { text: '', index: i };
                found.push(entry);
                for (i++; i < code.length && code[i] !== '`';) {
                    if (code[i] === '\\') {
                        entry.text += code.slice(i, i + 2);
                        i += 2;
                    } else if (code[i] === '$' && code[i + 1] === '{') {
                        i += 2;
                        scan(true);
                        entry.text += '${}';
                    } else {
                        entry.text += code[i++];
                    }
                }
                i++;
                before = '`t`';
            } else {
                if (c === '{') depth++;
                if (c === '}' && depth-- === 0 && inTemplate) {
                    i++;
                    return;
                }
                before = (before + c).slice(-12);
                i++;
            }
        }
    }
    scan(false);
    return found;
}

// Same length as what it replaces, so an index still gives the right line
const blank = (text) => text.replace(/[^\n]/g, ' ');

/**
 * The text in an EJS template: what's between its tags, the attributes a
 * browser shows, and the strings in its code. Icon names aren't text.
 * @param {string} source
 * @returns {{ text: string, index: number }[]}
 */
function ejsStrings(source) {
    const found = [];
    let html = source.replace(/<%#[\s\S]*?%>|<!--[\s\S]*?-->/g, blank);
    html = html.replace(/<%[-=_]?([\s\S]*?)[-_]?%>/g, (tag, code, at) => {
        const from = at + tag.indexOf(code);
        for (const { text, index } of jsStrings(code)) found.push({ text, index: from + index });
        return blank(tag);
    });
    html = html.replace(/<(script|style)\b[\s\S]*?<\/\1>/g, (tag, name, at) => {
        const from = tag.indexOf('>') + 1;
        if (name === 'script') for (const { text, index } of jsStrings(tag.slice(from, -9))) found.push({ text, index: at + from + index });
        return blank(tag);
    });
    html = html.replace(/<span[^>]*\bmaterial-icons[^>]*>[^<]*<\/span>/g, blank);
    html = html.replace(/<[^>]*>/g, (tag, at) => {
        for (const m of tag.matchAll(/\b(?:title|alt|placeholder|content|value|label|aria-label|data-label)="([^"]*)"/g)) found.push({ text: m[1], index: at + m.index });
        // Not a space, so two cells on one line stay two strings
        return tag.replace(/[^\n]/g, '\0');
    });
    for (const m of html.matchAll(/[^\s\0](?:[^\n\0]*[^\s\0])?/g)) found.push({ text: m[0], index: m.index });
    return found;
}

/**
 * Every string in the panel's scripts and templates, with where it is.
 * @returns {{ where: string, text: string, line: string }[]}
 */
function uiStrings() {
    const found = [];
    for (const dir of ['src', 'public/js', 'views']) {
        for (const entry of fs.readdirSync(path.join(ROOT, dir), { recursive: true })) {
            const file = path.join(dir, entry).replaceAll('\\', '/');
            const read = { '.js': jsStrings, '.ejs': ejsStrings }[path.extname(file)];
            if (!read) continue;
            const source = fs.readFileSync(path.join(ROOT, file), 'utf8');
            const lines = source.split('\n');
            for (const { text, index } of read(source)) {
                const number = source.slice(0, index).split('\n').length;
                found.push({ where: `${file}:${number}`, text, line: lines[number - 1] });
            }
        }
    }
    return found;
}

module.exports = { jsStrings, ejsStrings, uiStrings };
