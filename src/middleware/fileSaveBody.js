const express = require('express');
const { MAX_TEXT_BYTES } = require('../utils/fileBrowser');

// JSON writes a control character as six bytes (\u001b), so a file at the
// limit can arrive as up to six times its size, plus its path. This only bounds
// the request: the route checks the file's own size.
const MAX_BODY_BYTES = MAX_TEXT_BYTES * 6 + 100 * 1024;

const FILE_SAVE_PATH = /^\/api\/v1\/servers\/[^/]+\/edit-file\/?$/i;

const parseBody = express.json({ limit: MAX_BODY_BYTES });

function isFileSave(req) {
    return req.method === 'POST' && FILE_SAVE_PATH.test(req.path);
}

function sendTooLarge(res) {
    return res.status(413).json({
        error: `This file is over the ${MAX_TEXT_BYTES / (1024 * 1024)} MB limit.`,
        maxBytes: MAX_TEXT_BYTES
    });
}

function parseFileSave(req, res, next) {
    parseBody(req, res, (err) => {
        if (err?.type === 'entity.too.large') return sendTooLarge(res);
        next(err);
    });
}

module.exports = { isFileSave, parseFileSave, sendTooLarge };
