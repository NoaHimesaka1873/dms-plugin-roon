"use strict";

const { EventEmitter } = require("node:events");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");

// loomd's IPC v1 socket (docs/ipc-protocol.md in noas-slopware/loom).
function socketPath() {
  const env = (process.env.LOOM_DAEMON_SOCKET || "").trim();
  if (env) return env.startsWith("/") ? env : `/tmp/${env}`;
  const uid = typeof process.getuid === "function" ? process.getuid() : 1000;
  return `/tmp/codes.noa.Loomd-${uid}`;
}

// loomd from PATH (loom-backend package) or a local install.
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

// Read Loom's saved manual Core IP/hostname (for Tailscale / routed subnets)
// so setting it once in Loom works for DMS Roon too.
function readDuxRoonManualHost() {
  const configHome = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  const confs = [path.join(configHome, "noa.codes", "Loom.conf")];
  let text = "";
  for (const conf of confs) {
    try {
      text = fs.readFileSync(conf, "utf8");
      break;
    } catch {
      /* try next */
    }
  }
  if (!text) return "";
  let inCore = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith("[")) {
      inCore = line.toLowerCase() === "[core]";
      continue;
    }
    if (!inCore) continue;
    const eq = line.indexOf("=");
    if (eq > 0 && line.slice(0, eq).trim() === "manualHost") {
      return line.slice(eq + 1).trim();
    }
  }
  return "";
}

class DuxRoonClient extends EventEmitter {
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

  _maybeSpawnBackend() {
    const now = Date.now();
    if (now - this._lastSpawn < 30000) return false;
    const bin = findLoomd();
    if (!bin) return false;
    this._lastSpawn = now;
    try {
      const child = spawn(bin, [], { detached: true, stdio: "ignore" });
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
      try {
        this.sock.destroy();
      } catch {
        /* ignore */
      }
      this.sock = null;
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
        if (this._timer) {
          clearTimeout(this._timer);
          this._timer = null;
        }
        this._lastSpawn = 0;
        this._connect();
      }
      return true;
    }
    if (!this.connected || !this.sock || this.sock.destroyed) return false;
    try {
      this.sock.write(JSON.stringify(obj) + "\n");
      return true;
    } catch {
      return false;
    }
  }

  _schedule() {
    if (this._stopped || this._timer) return;
    this._timer = setTimeout(() => {
      this._timer = null;
      this._connect();
    }, 3000);
    if (this._timer.unref) this._timer.unref();
  }

  _connect() {
    if (this._stopped || this.sock) return;
    const sp = socketPath();
    if (!fs.existsSync(sp)) {
      if (this._maybeSpawnBackend()) {
        // Give the freshly launched loomd ~600ms to bind its socket.
        if (!this._timer) {
          this._timer = setTimeout(() => {
            this._timer = null;
            this._connect();
          }, 600);
          if (this._timer.unref) this._timer.unref();
        }
        return;
      }
      this._schedule();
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
        try {
          const msg = JSON.parse(line);
          if (msg.event === "state") {
            this.state = msg;
            this.emit("state", msg);
          } else if (msg.event === "searchResult") {
            this.emit("searchResult", msg);
          }
        } catch {
          /* ignore malformed line */
        }
      }
    });
    const onDone = () => {
      if (this.sock !== sock) return;
      this.sock = null;
      const was = this.connected;
      this.connected = false;
      this.state = null;
      if (was) this.emit("disconnected");
      this._schedule();
    };
    sock.on("error", onDone);
    sock.on("close", onDone);
  }
}

module.exports = { DuxRoonClient, readDuxRoonManualHost, socketPath };
