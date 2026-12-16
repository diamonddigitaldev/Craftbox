const { log } = require('../utils/log');

/**
 * Warn once when a request arrives through a reverse proxy that TRUST_PROXY
 * doesn't cover: every client then shares the proxy's address, so a few failed
 * sign-ins by one lock out all of them. The address itself is never logged.
 * @param {number|false} trustProxy - the resolved TRUST_PROXY
 */
function forwardedForWarning(trustProxy) {
    let warned = !!trustProxy;
    return (req, res, next) => {
        if (!warned && req.headers['x-forwarded-for'] !== undefined) {
            warned = true;
            log('warn', 'A request came with X-Forwarded-For, but TRUST_PROXY is off. Behind a reverse proxy, set TRUST_PROXY=1, or every client shares one address for the rate limits.');
        }
        next();
    };
}

module.exports = forwardedForWarning;
