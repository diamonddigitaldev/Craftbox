const fs = require('fs');
const { isUtf8 } = require('buffer');
const path = require('path');
const { firstStartProperties } = require('./worldTypes');
const { isAtLeast } = require('../utils/mcVersion');

// Before 1.14 Minecraft reads gamemode and difficulty as numbers. A name
// fails to parse, so the server quietly plays Survival on Easy and rewrites
// the file with those numbers. 1.14 onwards reads a number or a name, and
// rewrites a number as its name. (Probed on the real server jars, 1.8.9 to
// 26.3.) Craftbox keeps names everywhere else and writes numbers where the
// version needs them; 1.14's snapshots get numbers too, being read either way.
const MODE_NAMES = {
    gamemode: ['survival', 'creative', 'adventure', 'spectator'],
    difficulty: ['peaceful', 'easy', 'normal', 'hard']
};

function readsModeNames(version) {
    return isAtLeast(version, '1.14', '19w15a');
}

/** `props` with gamemode and difficulty in the form `version` reads. */
function modeValuesFor(props, version) {
    if (readsModeNames(version)) return props;
    const result = { ...props };
    for (const [key, names] of Object.entries(MODE_NAMES)) {
        const id = key in result ? names.indexOf(String(result[key])) : -1;
        if (id !== -1) result[key] = String(id);
    }
    return result;
}

/** A gamemode or difficulty value as its name, whichever form the file holds. */
function modeNameOf(key, value) {
    const text = String(value ?? '').trim();
    const names = MODE_NAMES[key];
    return names && /^\d$/.test(text) && names[Number(text)] ? names[Number(text)] : text;
}

const DEFAULT_PROPERTIES = {
    'server-port': 25565,
    'gamemode': 'survival',
    'difficulty': 'normal',
    'max-players': 20,
    'motd': 'A Minecraft Server',
    'online-mode': true,
    'pvp': true,
    'spawn-protection': 16,
    'view-distance': 10,
    'enable-command-block': false,
    'allow-flight': false,
    'level-name': 'world',
    'level-seed': '',
    'white-list': false,
    'enforce-whitelist': false,
    'spawn-npcs': true,
    'spawn-animals': true,
    'spawn-monsters': true,
    'generate-structures': true,
    'enable-query': false,
    'enable-rcon': false,
    'enable-status': true,
    'sync-chunk-writes': true,
    'simulation-distance': 10,
    'max-tick-time': 60000,
    'max-world-size': 29999984,
    'network-compression-threshold': 256,
    'rate-limit': 0,
    'entity-broadcast-range-percentage': 100
};

// Craftbox's defaults for a server on `version`, with the settings Minecraft
// only reads when it generates a world placed after the seed.
function defaultsFor(version) {
    const props = {};
    for (const [key, value] of Object.entries(DEFAULT_PROPERTIES)) {
        props[key] = value;
        if (key === 'level-seed') Object.assign(props, firstStartProperties(version));
    }
    return props;
}

// Map writeServerProperties overrides (camelCase keys, or raw kebab-case keys)
// to server.properties keys.
function resolveOverrides(overrides) {
    const props = {};
    if (overrides.serverPort !== undefined) props['server-port'] = overrides.serverPort;
    if (overrides.maxPlayers !== undefined) props['max-players'] = overrides.maxPlayers;
    if (overrides.motd !== undefined) props['motd'] = overrides.motd;
    if (overrides.gamemode !== undefined) props['gamemode'] = overrides.gamemode;
    if (overrides.difficulty !== undefined) props['difficulty'] = overrides.difficulty;
    if (overrides.viewDistance !== undefined) props['view-distance'] = overrides.viewDistance;
    if (overrides.levelSeed !== undefined) props['level-seed'] = overrides.levelSeed;
    if (overrides.levelType !== undefined) props['level-type'] = overrides.levelType;

    // Allow raw property overrides (`level-seed`, `rcon.password`)
    Object.entries(overrides).forEach(([key, value]) => {
        if (key.includes('-') || key.includes('.')) props[key] = value;
    });
    return props;
}

/**
 * Write a server.properties file to the given directory.
 * @param {string} serverDir - Path to the server directory
 * @param {object} overrides - Properties to override defaults
 * @param {object} [options]
 * @param {boolean} [options.mergeExisting] - Keep a server.properties already in
 *   the directory (e.g. one a modpack shipped): only the overrides are forced,
 *   and defaults fill in just the keys it leaves out.
 * @param {string} [options.version] - The server's Minecraft version, which
 *   decides the world-generation defaults (see worldTypes.js)
 */
function writeServerProperties(serverDir, overrides = {}, { mergeExisting = false, version = '' } = {}) {
    const managed = resolveOverrides(overrides);

    if (mergeExisting && fs.existsSync(path.join(serverDir, 'server.properties'))) {
        // Edit the existing lines in place rather than re-serialising parsed
        // values, which would drop escapes such as `minecraft\:normal` or the
        // unicode escapes Minecraft writes for a MOTD's colour codes.
        const existing = parseServerProperties(serverDir);
        const missingDefaults = {};
        for (const [key, value] of Object.entries(defaultsFor(version))) {
            if (!(key in existing)) missingDefaults[key] = value;
        }
        updateServerProperties(serverDir, { ...missingDefaults, ...managed }, { version });
        return;
    }

    const props = modeValuesFor({ ...defaultsFor(version), ...managed }, version);

    const lines = ['#Minecraft server properties', `#Generated by Craftbox on ${new Date().toISOString()}`];
    for (const [key, value] of Object.entries(props)) {
        lines.push(`${key}=${value}`);
    }

    fs.writeFileSync(path.join(serverDir, 'server.properties'), escapeChars(lines.join('\n') + '\n', NOT_ASCII));
}

/**
 * Write eula.txt with eula=true.
 * @param {string} serverDir - Path to the server directory
 */
function writeEula(serverDir) {
    const content = [
        '#By changing the setting below to TRUE you are indicating your agreement to our EULA (https://aka.ms/MinecraftEULA).',
        `#${new Date().toISOString()}`,
        'eula=true'
    ].join('\n') + '\n';

    fs.writeFileSync(path.join(serverDir, 'eula.txt'), content);
}

// server.properties is UTF-8 now, but older Minecraft versions and many modpacks
// use ISO-8859-1, the Java Properties encoding. Bytes that aren't valid UTF-8
// are read as that, or characters such as é and § would be lost.
function readPropertiesFile(filePath) {
    const bytes = fs.readFileSync(filePath);
    const encoding = isUtf8(bytes) ? 'utf8' : 'latin1';
    return { content: bytes.toString(encoding), encoding };
}

const NOT_ASCII = /[^\0-\x7f]/;
const NOT_LATIN1 = /[^\0-\xff]/;

// `text` with each character `pattern` matches as a Java Properties escape,
// which every Minecraft version reads the same. A lone backslash before one
// means nothing to Java, but would turn the escape into plain text, so it goes.
function escapeChars(text, pattern) {
    return text.replace(new RegExp(`(\\\\*)(${pattern.source})`, 'g'), (match, slashes, c) =>
        '\\\\'.repeat(slashes.length >> 1) + '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
}

// Undo the Java Properties escapes Minecraft adds when it rewrites the file.
// Escapes are matched whole, so the second half of an escaped backslash never
// starts another. Any other escape (a line break, say) is left as it is: the
// Properties page couldn't show it and save it back.
function unescapeValue(raw) {
    return raw.replace(/\\(?:u([0-9a-fA-F]{4})|.)/g, (escape, hex) => {
        if (hex && parseInt(hex, 16) > 0x7f) return String.fromCharCode(parseInt(hex, 16));
        return escape === '\\:' || escape === '\\=' ? escape[1] : escape;
    });
}

// A property line's key and its value, still escaped. Null for a comment, a
// blank line or anything else. Java Properties ignores whitespace around the
// `=`, which hand-edited files (a modpack's, say) sometimes have.
function splitPropertyLine(line) {
    const trimmed = line.trim();
    const eqIdx = trimmed.startsWith('#') ? -1 : trimmed.indexOf('=');
    if (eqIdx === -1) return null;
    return { key: trimmed.substring(0, eqIdx).trim(), raw: trimmed.substring(eqIdx + 1).trimStart() };
}

// Write `content` in the encoding the file was read in.
function writePropertiesFile(filePath, content, encoding) {
    let bytes;
    if (encoding === 'latin1') {
        // ISO-8859-1 has no character past U+00FF, so those become escapes
        bytes = Buffer.from(escapeChars(content, NOT_LATIN1), 'latin1');
        // Replacing a value can leave bytes that would be read back as UTF-8
        // and say something else. Escapes read the same either way.
        if (isUtf8(bytes)) bytes = Buffer.from(escapeChars(content, NOT_ASCII), 'latin1');
    } else {
        bytes = Buffer.from(content, 'utf8');
    }
    fs.writeFileSync(filePath, bytes);
}

/**
 * Parse an existing server.properties file into a key-value object.
 */
function parseServerProperties(serverDir) {
    const filePath = path.join(serverDir, 'server.properties');
    if (!fs.existsSync(filePath)) return {};
    const { content } = readPropertiesFile(filePath);
    const props = {};
    for (const line of content.split('\n')) {
        const property = splitPropertyLine(line);
        if (property) props[property.key] = unescapeValue(property.raw);
    }
    return props;
}

/**
 * The folder name Minecraft reads from `level-name`, with every escape decoded.
 * parseServerProperties leaves some in place, as the Properties page needs.
 */
function readLevelName(serverDir) {
    const filePath = path.join(serverDir, 'server.properties');
    if (!fs.existsSync(filePath)) return 'world';
    let level = '';
    for (const line of readPropertiesFile(filePath).content.split('\n')) {
        const property = splitPropertyLine(line);
        if (property?.key === 'level-name') level = property.raw;
    }
    const controls = { t: '\t', n: '\n', r: '\r', f: '\f' };
    return level.replace(/\\(?:u([0-9a-fA-F]{4})|(.))/g, (escape, hex, c) =>
        hex ? String.fromCharCode(parseInt(hex, 16)) : controls[c] || c) || 'world';
}

/**
 * Update specific keys in an existing server.properties file,
 * preserving comments and ordering. A value that hasn't changed keeps the
 * escapes it has in the file.
 * @param {object} [options]
 * @param {string} [options.version] - The server's Minecraft version. Given,
 *   gamemode and difficulty are written in the form it reads (numbers before
 *   1.14); left out, they're written as given.
 */
function updateServerProperties(serverDir, updates, { version } = {}) {
    const filePath = path.join(serverDir, 'server.properties');
    if (!fs.existsSync(filePath)) return;
    if (version !== undefined) updates = modeValuesFor(updates, version);
    const { content, encoding } = readPropertiesFile(filePath);
    const lines = content.split('\n');
    const updatedKeys = new Set();
    // Older Minecraft versions don't read the file as UTF-8, so a new value's
    // accents are written as escapes
    const written = (value) => (encoding === 'utf8' ? escapeChars(String(value), NOT_ASCII) : value);

    const result = lines.map(line => {
        const property = splitPropertyLine(line);
        if (!property || !(property.key in updates)) return line;
        const { key, raw } = property;
        updatedKeys.add(key);
        return key + '=' + (unescapeValue(raw) === String(updates[key]) ? raw : written(updates[key]));
    });

    // Append new keys not already in the file, ahead of the final newline
    const trailingNewline = result.length > 1 && result[result.length - 1] === '';
    if (trailingNewline) result.pop();
    for (const [key, value] of Object.entries(updates)) {
        if (!updatedKeys.has(key)) {
            result.push(key + '=' + written(value));
        }
    }
    if (trailingNewline) result.push('');

    writePropertiesFile(filePath, result.join('\n'), encoding);
}

module.exports = {
    writeServerProperties, writeEula, parseServerProperties, readLevelName, updateServerProperties, DEFAULT_PROPERTIES,
    modeValuesFor, modeNameOf
};
