"use strict";

// Vendored from github:roonlabs/node-roon-api (see lib.js), patched for dms-plugin-roon:
//  1. onclose fires once for every socket, also one that never opened (refused, host not
//     found, timed out). Upstream only called it after a successful open, so a Core that
//     was unreachable on the first try was never tried again (manual host, SOOD and the
//     display connection all wait for onclose to reconnect).
//  2. The opening handshake times out after HANDSHAKE_TIMEOUT_MS; a blackholed host
//     (Tailscale peer asleep, DERP still coming up) otherwise hangs for the kernel's
//     TCP SYN timeout.
//  3. onerror gets the error, so callers can say why a connection failed.

// force polyfill websockets in Node to support Node 22+
if (typeof(window) == "undefined" || typeof(WebSocket) == "undefined") global.WebSocket = require('ws');

const HANDSHAKE_TIMEOUT_MS = 15000; // dms-plugin-roon

function Transport(ip, port, logger) {
    this.host = ip;
    this.port = port;

    this.interval = null;
    this.is_alive = null;

    this.ws = new WebSocket("ws://" + ip + ":" + port + "/api", { handshakeTimeout: HANDSHAKE_TIMEOUT_MS }); // dms-plugin-roon
    if (typeof(window) != "undefined") this.ws.binaryType = 'arraybuffer';
    this.logger = logger;

    this.ws.on('pong', () => this.is_alive = true);
    this.ws.onopen = () => {
        this.is_alive = true;
        this.interval = setInterval(() => {
            if (!this.ws) {
                this.close();
                return;
            }
            if (this.is_alive === false) {
                logger.log(`Roon API Connection to ${this.host}:${this.port} closed due to missed heartbeat`);
                return this.ws.terminate();
            }
            this.is_alive = false;
            this.ws.ping();
        }, 10000)

        this._isonopencalled = true;
        this.onopen();
    };

    this.ws.onclose = () => {
        this.is_alive = false;
        clearInterval(this.interval);
        this.interval = null;
        this.close();
    };

    this.ws.onerror = (ev) => {
        this.onerror(ev && ev.error ? ev.error : ev); // dms-plugin-roon
    }

    this.ws.onmessage = (event) => {
        if (!this.moo) {
            return;
        }
        const msg = this.moo.parse(event.data);
        if (!msg) {
            this.close();
            return;
        }
        this.onmessage(msg);
    };
}

Transport.prototype.send = function(buf) {
    if (!this.ws) {
        this.close();
        return;
    }
    this.ws.send(buf, { binary: true, mask: true});
};

Transport.prototype.close = function() {
    if (this.ws) {
        clearInterval(this.interval);
        this.ws.close();
        this.ws = undefined;
    }

    if (!this._onclosecalled) { // dms-plugin-roon: also for a socket that never opened
        this._onclosecalled = true;
        this.onclose();
    }

    if (this.moo) {
        this.moo.clean_up();
        this.moo = undefined;
    }
};

Transport.prototype.onopen = function() { };
Transport.prototype.onclose = function() { };
Transport.prototype.onerror = function() { };
Transport.prototype.onmessage = function() { };

exports = module.exports = Transport;
