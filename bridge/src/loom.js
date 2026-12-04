"use strict";

const { EventEmitter } = require("node:events");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");

const RECONNECT_MS = 3000;
const SPAWN_EVERY_MS = 30000;
const SPAWN_SETTLE_MS = 600;

// loomd's IPC v1 socket (docs/ipc-protocol.md in noas-slopware/loom): LOOM_DAEMON_SOCKET
// (a bare name lives in /tmp), else /tmp/codes.noa.Loomd-<uid>.
function socketPath() {
  const env = (process.env.LOOM_DAEMON_SOCKET || "").trim();
  if (env) return env.startsWith("/") ? env : `/tmp/${env}`;
  const uid = typeof process.getuid === "function" ? process.getuid() : 1000;
  return `/tmp/codes.noa.Loomd-${uid}`;
}

// loomd from PATH (loomd package) or a local install.
function findLoomd() {
  const dirs = (process.env.PATH || "").split(":").filter(Boolean);
  dirs.push(path.join(os.homedir(), ".local", "bin"), "/usr/local/bin", "/usr/bin");
  for (const d of dirs) {
    const bin = path.join(d, "loomd");
    try {
      fs.accessSync(bin, fs.constants.X_OK);
      return bin;
    } catch {
      /* try next */
    }
  }
  return null;
}

// One value from a QSettings INI file ("[section]" then "key=value"; QSettings
// quotes values with special characters).
function iniValue(text, section, key) {
  let inSection = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith("[")) {
      inSection = line.toLowerCase() === `[${section}]`;
      continue;
    }
    if (!inSection) continue;
    const eq = line.indexOf("=");
    if (eq <= 0 || line.slice(0, eq).trim() !== key) continue;
    let value = line.slice(eq + 1).trim();
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1).replace(/\\(.)/g, "$1");
    return value;
  }
  return "";
}

// The Core address saved in Loom (core/manualHost), for a Core that multicast
// discovery can't find (Tailscale, routed subnets), so setting it once in Loom
// works here too. loomd reads Loom.conf; a setup that still has only the file
// from before the rename (DuxRoon.conf) is read the way loomd migrates it.
function readLoomManualHost() {
  const configHome = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  for (const name of ["Loom.conf", "DuxRoon.conf"]) {
    let text;
    try {
      text = fs.readFileSync(path.join(configHome, "noa.codes", name), "utf8");
    } catch {
      continue;
    }
    return iniValue(text, "core", "manualHost");
  }
  return "";
}

// Client for loomd's `mini` subscription (the DMS bridge role). Emits:
// connected, state (loomd's mini state), searchResult, disconnected.
class LoomClient extends EventEmitter {
  constructor(log) {
    super();
    this.log = log || (() => {});
    this.sock = null;
    this.connected = false;
    this.state = null;
    this._buf = "";
    this._timer = null;
    this._stopped = false;
    this._lastSpawn = 0;
    // An "open" sent before loomd is up; delivered once the socket connects.
    this._pendingOpen = null;
  }

  // Start loomd when its socket isn't there or nobody answers on it (a stale
  // socket from a loomd that died), at most every SPAWN_EVERY_MS.
  _maybeSpawnLoomd() {
    const now = Date.now();
    if (now - this._lastSpawn < SPAWN_EVERY_MS) return false;
    const bin = findLoomd();
    if (!bin) return false;
    this._lastSpawn = now;
    try {
      const child = spawn(bin, [], { detached: true, stdio: "ignore" });
      child.on("error", (e) => this.log("warn", `failed to launch loomd: ${e.message}`));
      child.unref();
      this.log("info", `launched loomd: ${bin}`);
      return true;
    } catch (e) {
      this.log("warn", `failed to launch loomd: ${e && e.message ? e.message : e}`);
      return false;
    }
  }

  start() {
    this._stopped = false;
    this._connect();
  }

  stop() {
    this._stopped = true;
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
    if (this.sock) {
      const sock = this.sock;
      this.sock = null;
      sock.destroy();
    }
    if (this.connected) {
      this.connected = false;
      this.state = null;
      this.emit("disconnected");
    }
  }

  send(obj) {
    if (!this.connected && obj && obj.cmd === "open") {
      // loomd opens a frontend itself when none is connected; start it first.
      this._pendingOpen = obj;
      if (!this.sock && !this._stopped) {
        this._lastSpawn = 0;
        this._retryIn(0);
      }
      return true;
    }
    if (!this.connected || !this.sock || this.sock.destroyed) return false;
    this.sock.write(JSON.stringify(obj) + "\n");
    return true;
  }

  _retryIn(ms) {
    if (this._stopped) return;
    if (this._timer) clearTimeout(this._timer);
    this._timer = setTimeout(() => {
      this._timer = null;
      this._connect();
    }, ms);
    this._timer.unref();
  }

  _connect() {
    if (this._stopped || this.sock) return;
    const sp = socketPath();
    if (!fs.existsSync(sp)) {
      this._retryIn(this._maybeSpawnLoomd() ? SPAWN_SETTLE_MS : RECONNECT_MS);
      return;
    }
    const sock = net.createConnection(sp);
    this.sock = sock;
    this._buf = "";
    sock.setEncoding("utf8");
    sock.on("connect", () => {
      this.connected = true;
      this.emit("connected");
      this.send({ v: 1, cmd: "hello", client: "dms-plugin-roon", role: "bridge", subscribe: "mini" });
      if (this._pendingOpen) {
        const pending = this._pendingOpen;
        this._pendingOpen = null;
        this.send(pending);
      }
    });
    sock.on("data", (chunk) => {
      this._buf += chunk;
      let nl;
      while ((nl = this._buf.indexOf("\n")) >= 0) {
        const line = this._buf.slice(0, nl).trim();
        this._buf = this._buf.slice(nl + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue; // not a line of the protocol
        }
        if (msg.event === "state") {
          this.state = msg;
          this.emit("state", msg);
        } else if (msg.event === "searchResult") {
          this.emit("searchResult", msg);
        }
      }
    });
    let refused = false;
    sock.on("error", (e) => {
      refused = !!e && (e.code === "ECONNREFUSED" || e.code === "ENOENT");
    });
    sock.on("close", () => {
      if (this.sock !== sock) return;
      this.sock = null;
      const was = this.connected;
      this.connected = false;
      this.state = null;
      if (was) this.emit("disconnected");
      this._retryIn(refused && this._maybeSpawnLoomd() ? SPAWN_SETTLE_MS : RECONNECT_MS);
    });
  }
}

module.exports = { LoomClient, readLoomManualHost, socketPath };
