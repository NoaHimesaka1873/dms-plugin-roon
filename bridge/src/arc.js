"use strict";

const { EventEmitter } = require("node:events");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");

const ZONE = "arc";
const SPAWN_EVERY_MS = 30000;
const SPAWN_TRIES = 3;
// The socket file is there a moment before arcd listens on it.
const CONNECT_AGAIN_MS = 250;
const CONNECT_TRIES = 20;
const CALL_TIMEOUT_MS = 30000;
const ROWS_TIMEOUT_MS = 10000;

// arcd's socket (docs/arc-ipc.md in noas-slopware/loom): ARC_DAEMON_SOCKET (a bare name lives in /tmp),
// else /tmp/codes.noa.Arcd-<uid>.
function socketPath() {
  const env = (process.env.ARC_DAEMON_SOCKET || "").trim();
  if (env) return env.startsWith("/") ? env : `/tmp/${env}`;
  return `/tmp/codes.noa.Arcd-${process.getuid()}`;
}

function findArcd() {
  const dirs = (process.env.PATH || "").split(":").filter(Boolean);
  dirs.push(path.join(os.homedir(), ".local", "bin"), "/usr/local/bin", "/usr/bin");
  for (const d of dirs) {
    const bin = path.join(d, "arcd");
    try {
      fs.accessSync(bin, fs.constants.X_OK);
      return bin;
    } catch {
      /* try next */
    }
  }
  return null;
}

// Whether somebody signed in to ARC and chose a Core on this machine, read from arcd's own state while it isn't running.
function signedInOnDisk() {
  const base = process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state");
  try {
    const st = JSON.parse(fs.readFileSync(path.join(base, "arc", "state.json"), "utf8"));
    return !!st.accountToken && !!st.coreId;
  } catch {
    return false;
  }
}

const obj = (v) => (v && typeof v === "object" && !Array.isArray(v) ? v : {});
const arr = (v) => (Array.isArray(v) ? v : []);
const names = (people) => arr(people).map((p) => (p && p.name) || "").filter(Boolean);

// Loom ARC as a source: a client of arcd (Loom's IPC v1), with the same commands and the same zone, queue and
// position shapes as RoonBridge. ARC has one zone, this machine, with the id "arc".
//
// Emits: status, zones, zone_changed, seek, queue, lyrics, loomState, searchResult, available.
// It connects as a "bridge", so arcd never takes it for a frontend, and it never stops or replaces an arcd.
class ArcClient extends EventEmitter {
  constructor(log) {
    super();
    this.log = log || (() => {});
    this.sock = null;
    this.connected = false; // the snapshot is here
    this.active = false;
    this.props = {};
    this.models = new Map();
    this.zoneSent = "";
    this.position = 0;
    this.queueMax = 0;
    this._track = "";
    this._buf = "";
    this._nextId = 1;
    this._calls = new Map();
    this._rowWaits = new Set();
    this._running = false;
    this._watch = null;
    this._timer = null;
    this._spawnTimer = null;
    this._spawns = 0; // since arcd last answered
    this._pendingOpen = null;
    this._available = false;
    this._statusSent = "";
    this._queueSent = "";
    this._lyrics = {};
    this._lyricsSent = "";
  }

  // --- connection -----------------------------------------------------------

  start() {
    if (this._running) return;
    this._running = true;
    const sp = socketPath();
    // arcd puts its socket there when it starts: that is the moment to connect, nothing polls for it.
    try {
      this._watch = fs.watch(path.dirname(sp), (_, name) => {
        if (name === path.basename(sp) && !this.sock) this._connect(CONNECT_TRIES);
      });
      this._watch.on("error", (e) => this.log("warn", `arcd socket watch: ${e.message}`));
      this._watch.unref();
    } catch (e) {
      this.log("warn", `arcd socket watch: ${e.message}`);
    }
    this._connect(1);
    this._changed();
  }

  stop() {
    this._running = false;
    this.active = false;
    if (this._watch) this._watch.close();
    this._watch = null;
    clearTimeout(this._timer);
    clearTimeout(this._spawnTimer);
    this._timer = this._spawnTimer = null;
    const sock = this.sock;
    this.sock = null;
    if (sock) sock.destroy();
    this._lost();
  }

  // The shown source. arcd is started only when ARC is it.
  setActive(on) {
    this.active = !!on;
    this._spawns = 0;
    if (this.active) this._ensure();
  }

  // Start arcd when ARC is wanted and nobody answers. The socket watch does the rest. One that doesn't come up gets
  // SPAWN_TRIES chances, SPAWN_EVERY_MS apart; after that picking ARC again (or "Open") starts it.
  _ensure() {
    if (!this._running || this.sock || this._spawnTimer || this._spawns >= SPAWN_TRIES) return;
    const bin = findArcd();
    if (!bin) return;
    this._spawns++;
    this._spawnTimer = setTimeout(() => {
      this._spawnTimer = null;
      if (this.active) this._ensure();
    }, SPAWN_EVERY_MS);
    this._spawnTimer.unref();
    try {
      const child = spawn(bin, [], { detached: true, stdio: "ignore" });
      child.on("error", (e) => this.log("warn", `failed to launch arcd: ${e.message}`));
      child.unref();
      this.log("info", `launched arcd: ${bin}`);
    } catch (e) {
      this.log("warn", `failed to launch arcd: ${e.message}`);
    }
  }

  _connect(tries) {
    if (!this._running || this.sock) return;
    clearTimeout(this._timer);
    this._timer = null;
    const sp = socketPath();
    if (!fs.existsSync(sp)) return;
    const sock = net.createConnection(sp);
    this.sock = sock;
    this._buf = "";
    let up = false;
    sock.setEncoding("utf8");
    sock.on("connect", () => {
      up = true;
      this._write({ v: 1, cmd: "hello", client: "dms-plugin-roon", role: "bridge", subscribe: "full" });
    });
    sock.on("data", (chunk) => {
      this._buf += chunk;
      const lines = this._buf.split("\n");
      this._buf = lines.pop();
      for (const line of lines) {
        if (!line.trim() || this.sock !== sock) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue; // not a line of the protocol
        }
        this._onMessage(msg);
      }
    });
    sock.on("error", () => {});
    sock.on("close", () => {
      if (this.sock !== sock) return;
      this.sock = null;
      if (up) {
        this._lost();
        if (this.active) this._ensure();
      } else if (tries > 1) {
        this._timer = setTimeout(() => this._connect(tries - 1), CONNECT_AGAIN_MS);
      } else if (this.active) {
        this._ensure(); // a stale socket: a new arcd replaces it
      }
    });
  }

  _lost() {
    const was = this.connected;
    this.connected = false;
    this.props = {};
    this.models.clear();
    this.zoneSent = this._queueSent = this._track = this._lyricsSent = "";
    this._lyrics = {};
    for (const { reject, timer } of this._calls.values()) {
      clearTimeout(timer);
      reject(new Error("Loom ARC has stopped"));
    }
    this._calls.clear();
    for (const wait of [...this._rowWaits]) wait.check(true);
    if (was) {
      this.emit("zones", []);
      this.emit("loomState", null);
      this.emit("lyrics", null);
    }
    this._changed();
  }

  _write(o) {
    if (!this.sock || this.sock.destroyed) return false;
    this.sock.write(JSON.stringify(o) + "\n");
    return true;
  }

  // A plain command of the DMS bridge (open, search, toggleFavorite, addListenLater). `open` starts arcd first.
  send(o) {
    if (!this.connected && o && o.cmd === "open") {
      this._pendingOpen = o;
      this._spawns = 0;
      this._ensure();
      return true;
    }
    return this.connected && this._write(o);
  }

  call(method, args = {}) {
    return new Promise((resolve, reject) => {
      if (!this.connected) return reject(new Error("Loom ARC isn't running"));
      const id = this._nextId++;
      const timer = setTimeout(() => {
        this._calls.delete(id);
        reject(new Error("Loom ARC didn't answer"));
      }, CALL_TIMEOUT_MS);
      this._calls.set(id, { resolve, reject, timer });
      this._write({ cmd: "call", id, method, args });
    });
  }

  // --- what arcd says -------------------------------------------------------

  _onMessage(m) {
    switch (m.event) {
      case "hello":
        if (m.backend !== "arc") {
          this.log("warn", "the daemon on arcd's socket isn't arcd");
          const sock = this.sock;
          this.sock = null;
          sock.destroy();
        }
        break;
      case "snapshot": {
        this.props = obj(m.props);
        for (const [id, model] of Object.entries(obj(m.models))) this._reset(id, model);
        this.position = Number(obj(m.position).sec) || 0;
        this._track = this._trackKey();
        this.connected = true;
        this._spawns = 0;
        clearTimeout(this._spawnTimer);
        this._spawnTimer = null;
        this._changed();
        this.emit("zones", this.normalizedZones());
        this.zoneSent = JSON.stringify(this._zone());
        this._sendLoomState();
        this._lyrics = obj(m.lyrics);
        this._sendLyrics();
        this._sendQueue();
        if (this._pendingOpen) {
          const open = this._pendingOpen;
          this._pendingOpen = null;
          this._write(open);
        }
        break;
      }
      case "props":
        this._onProps(obj(m.changes));
        break;
      case "position":
        this.position = Number(m.sec) || 0;
        this.emit("seek", { zoneId: ZONE, position: this.position });
        break;
      case "lyrics":
        this._lyrics = m;
        this._sendLyrics();
        break;
      case "modelReset":
      case "modelMeta":
        this._reset(m.id, m);
        this._modelChanged(m.id);
        break;
      case "modelRows": {
        const model = this.models.get(m.id);
        if (!model) break;
        arr(m.rows).forEach((r, i) => (model.rows[m.start + i] = r));
        this._modelChanged(m.id);
        break;
      }
      case "result": {
        const c = this._calls.get(m.id);
        if (!c) break;
        this._calls.delete(m.id);
        clearTimeout(c.timer);
        if (m.ok) c.resolve(m.result);
        else c.reject(new Error(m.error === "notInArc" ? "ARC can't do that" : String(m.error || "failed")));
        break;
      }
      case "searchResult":
        this.emit("searchResult", m);
        break;
      default:
        break;
    }
  }

  _reset(id, m) {
    const old = this.models.get(id);
    const model = !old || m.rows || m.reset ? { rows: [] } : old;
    if (m.rows) model.rows = m.rows.slice();
    model.count = Number(m.count) || 0;
    model.loading = !!m.loading;
    this.models.set(id, model);
  }

  _modelChanged(id) {
    for (const wait of [...this._rowWaits]) if (wait.id === id) wait.check(false);
    if (id === "queue") {
      this._sendQueue();
      this._sendZone();
      this._sendLyrics();
    }
  }

  _onProps(changes) {
    Object.assign(this.props, changes);
    const has = (...keys) => keys.some((k) => k in changes);
    if (has("zones", "nowPlayingInfo")) {
      const track = this._trackKey();
      if (track !== this._track) {
        // Another track: the last position belongs to the one before it.
        this._track = track;
        this.position = Number(obj(obj(this._rawZone()).nowPlaying).position) || 0;
      }
    }
    if (has("arc:session", "arc:connection", "arc:offline", "coreId", "coreName", "artBase")) this._changed();
    if (has("zones", "nowPlayingInfo", "queueInfo")) this._sendZone();
    if (has("queueInfo", "artBase")) this._sendQueue();
    if (has("nowPlayingInfo", "signalPath", "zones")) this._sendLoomState();
    if (has("zones", "nowPlayingInfo", "queueInfo")) this._sendLyrics();
  }

  // --- status ---------------------------------------------------------------

  // Signed in with a Core chosen. Being offline is fine, downloads play. While arcd isn't running its saved state says so.
  get available() {
    if (this.connected) return obj(this.props["arc:session"]).state === "loggedIn" && !!this.props.coreId;
    return this._running && !!findArcd() && signedInOnDisk();
  }

  get status() {
    const st = { state: "paired", coreName: "", coreId: "", host: "", httpPort: 0, artBase: "", message: "" };
    if (!this.connected) {
      const installed = !!findArcd();
      st.state = installed ? "starting" : "disconnected";
      st.message = installed ? "Starting Loom ARC…" : "Loom ARC isn't installed";
      return st;
    }
    st.coreName = this.props.coreName || "";
    st.coreId = this.props.coreId || "";
    st.artBase = this.props.artBase || "";
    if (obj(this.props["arc:session"]).state !== "loggedIn") {
      st.state = "signed_out";
      st.message = "Not signed in";
    } else if (!st.coreId) {
      st.state = "no_core";
      st.message = "No Core chosen";
    } else if (obj(this.props["arc:offline"]).active) {
      st.message = "Offline: downloads only";
    }
    return st;
  }

  _changed() {
    const status = this.status;
    const key = JSON.stringify(status);
    if (key !== this._statusSent) {
      this._statusSent = key;
      this.emit("status", status);
    }
    const available = this.available;
    if (available !== this._available) {
      this._available = available;
      this.emit("available", available);
    }
  }

  // --- the zone -------------------------------------------------------------

  _rawZone() {
    return arr(this.props.zones)[0] || null;
  }

  _trackKey() {
    const np = obj(obj(this._rawZone()).nowPlaying);
    const info = obj(this.props.nowPlayingInfo);
    return [info.trackKey || "", np.title || "", np.artist || ""].join("|");
  }

  _nowPlaying() {
    const np = obj(obj(this._rawZone()).nowPlaying);
    if (!np.title) return null;
    // Credits come joined with " / ", as Roon's extension API sends them, so the lyrics lookup can take the first one.
    const artist = names(obj(this.props.nowPlayingInfo).mainPerformers).join(" / ") || np.artist || "";
    const title = np.title;
    const album = np.album || "";
    return {
      title,
      artist,
      album,
      line1: title,
      line2: artist,
      line3: album,
      oneLine: artist ? `${title} - ${artist}` : title,
      twoLine1: title,
      twoLine2: artist,
      imageKey: np.image || "",
      artUrl: this.artUrl(np.image, 512),
      length: Math.round(Number(np.length) || 0),
      position: this.position,
    };
  }

  _zone() {
    const z = this._rawZone();
    if (!z) return null;
    const queue = obj(this.props.queueInfo);
    const np = this._nowPlaying();
    return {
      zoneId: ZONE,
      name: z.name || "",
      state: z.state || "stopped",
      isPlayAllowed: !!z.canPlay,
      isPauseAllowed: !!z.canPause,
      isNextAllowed: !!z.canNext,
      isPreviousAllowed: !!z.canPrevious,
      isSeekAllowed: !!z.canSeek,
      queueItemsRemaining: Number(queue.trackCountRemaining) || 0,
      queueTimeRemaining: Number(queue.lengthSecondsRemaining) || 0,
      settings: { loop: z.loop || "disabled", shuffle: !!z.shuffle, autoRadio: !!z.radio },
      outputs: arr(z.outputs).map((o) => ({
        outputId: o.id,
        zoneId: ZONE,
        name: o.name || "",
        state: z.state || "stopped",
        volume: o.hasVolume ? { type: "number", min: o.min, max: o.max, value: o.volume, step: o.step || 1, isMuted: !!o.muted } : null,
      })),
      nowPlaying: np && { ...np, position: 0 },
    };
  }

  normalizedZones() {
    const z = this._zone();
    if (!z) return [];
    if (z.nowPlaying) z.nowPlaying.position = this.position;
    return [z];
  }

  _sendZone() {
    if (!this.connected) return;
    const key = JSON.stringify(this._zone());
    if (key === this.zoneSent) return;
    this.zoneSent = key;
    const z = this.normalizedZones()[0];
    if (z) this.emit("zone_changed", z);
  }

  artUrl(key, size) {
    if (!key) return "";
    if (/^https?:\/\//.test(key)) return key;
    if (!this.props.artBase) return "";
    const s = size || 256;
    return `${this.props.artBase}/api/image/${encodeURIComponent(key)}?scale=fit&width=${s}&height=${s}`;
  }

  // What loomd's mini state says, for the same places in the plugin (names, format, signal path, favourite).
  loomState() {
    const info = obj(this.props.nowPlayingInfo);
    const np = obj(obj(this._rawZone()).nowPlaying);
    const performers = arr(info.mainPerformers).length ? info.mainPerformers : arr(info.performedBy);
    return {
      event: "state",
      zoneId: ZONE,
      nowPlaying: {
        oid: info.oid || "",
        trackKey: info.trackKey || "",
        albumKey: info.albumKey || "",
        artistKey: (performers[0] && performers[0].key) || "",
        title: np.title || "",
        artist: np.artist || "",
        album: np.album || "",
        format: info.format || "",
        favorite: !!info.favorite,
        listenLater: !!info.listenLater,
        mainPerformers: performers,
        albumTitle: info.albumTitle || "",
      },
      signalPath: this.props.signalPath || {},
      dsp: { supported: false },
    };
  }

  _sendLoomState() {
    if (this.connected) this.emit("loomState", this.loomState());
  }

  // arcd clears the lyrics before the next track's props go out, so what is held here is never the last track's. It says
  // nothing for a track that has none; its queue row does.
  _sendLyrics() {
    if (!this.connected) return;
    const { lrc, plain } = this._lyrics;
    const np = this._nowPlaying();
    const row = obj((this.models.get("queue") || { rows: [] }).rows[Number(obj(this.props.queueInfo).currentIndex) || 0]);
    const event = {
      zoneId: ZONE,
      key: lrc || plain ? "arc" : null,
      lrc: lrc || "",
      plain: plain || "",
      pending: !!np && !lrc && !plain && !(row.title === np.title && row.hasLyrics === false),
      track: this._trackKey(),
      meta: np && { title: np.title, artist: np.artist, album: np.album, length: np.length },
    };
    const key = JSON.stringify(event);
    if (key === this._lyricsSent) return;
    this._lyricsSent = key;
    this.emit("lyrics", event);
  }

  // --- queue ----------------------------------------------------------------

  subscribeQueue(max) {
    this.queueMax = max || 50;
    this._queueSent = "";
    this._sendQueue();
  }

  stopQueue() {
    this.queueMax = 0;
  }

  // The playing track and what comes after it, as Roon's queue subscription has it.
  _sendQueue() {
    const model = this.models.get("queue");
    if (!this.queueMax || !this.connected || !model) return;
    const info = obj(this.props.queueInfo);
    // The rows and the position come one after the other; with only one of them here this would be another queue.
    if (info.count !== undefined && Number(info.count) !== model.count) return;
    const from = Math.max(0, Number(info.currentIndex) || 0);
    const to = Math.min(model.count, from + this.queueMax);
    for (let i = from; i < to; i++) {
      if (model.rows[i] && model.rows[i].id !== undefined) continue;
      this._write({ cmd: "fetchRows", id: "queue", start: from, count: to - from });
      return; // its modelRows comes back here
    }
    const items = model.rows.slice(from, to).map((r) => ({
      queueItemId: r.id,
      title: r.title || "",
      subtitle: names(r.artists).join(" / ") || r.artist || "",
      album: r.album || "",
      imageKey: r.image || "",
      artUrl: this.artUrl(r.image, 128),
      length: r.length || 0,
    }));
    const key = JSON.stringify(items);
    if (key === this._queueSent) return;
    this._queueSent = key;
    this.emit("queue", { zoneId: ZONE, items });
  }

  // --- library lists --------------------------------------------------------

  // {rows, count} of a list, once it is loaded and those rows are here.
  rows(id, start, count) {
    return new Promise((resolve, reject) => {
      let asked;
      let holes = 0;
      // Once per version of the list, the rest comes in with modelRows. Asked again while that leaves fewer and fewer
      // holes: arcd up to 1.0.0-beta.6 announces a row that is in the list twice in one of its places only.
      const ask = (model, missing) => {
        if (asked === model && missing >= holes) return;
        asked = model;
        holes = missing;
        this._write({ cmd: "fetchRows", id, start, count: Math.min(250, count) });
      };
      const wait = {
        id,
        check: (gone) => {
          const model = this.models.get(id);
          if (gone) return finish(() => reject(new Error("Loom ARC has stopped")));
          if (!model) return ask(null, 0); // some lists only exist once they are asked for
          if (model.loading && !model.count) return undefined;
          const end = Math.min(start + count, model.count);
          const got = model.rows.slice(start, end);
          const missing = Math.max(0, end - start) - got.filter((r) => r && Object.keys(r).length).length;
          if (!missing)
            return finish(() => resolve({ rows: got, count: model.count }));
          return ask(model, missing);
        },
      };
      const finish = (fn) => {
        clearTimeout(timer);
        this._rowWaits.delete(wait);
        fn();
      };
      const timer = setTimeout(() => finish(() => reject(new Error("The list didn't load"))), ROWS_TIMEOUT_MS);
      if (!this.connected) return finish(() => reject(new Error("Loom ARC isn't running")));
      this._rowWaits.add(wait);
      wait.check(false);
    });
  }

  // --- commands, as RoonBridge has them ---------------------------------------

  control(_zoneId, action) {
    // play and pause must not toggle: a second press of the same key changes nothing.
    const method = { play: "arc:resume", pause: "arc:pause", playpause: "playpause", stop: "stop", next: "next", previous: "previous" }[action];
    return method ? this.call(method) : Promise.reject(new Error(`unknown action: ${action}`));
  }

  seek(_zoneId, how, seconds) {
    const n = Number(seconds) || 0;
    return this.call("seek", { seconds: Math.max(0, how === "relative" ? this.position + n : n) });
  }

  _output() {
    return obj(arr(obj(this._rawZone()).outputs)[0]);
  }

  volume(_outputId, how, value) {
    const n = Number(value) || 0;
    if (how === "absolute" || !how) return this.call("volume", { value: n });
    if (!n) return Promise.resolve();
    const step = Math.abs(n) * (how === "relative_step" ? Number(this._output().step) || 1 : 1);
    return this.call("volumeStep", { dir: n < 0 ? "down" : "up", step });
  }

  mute(_outputId, how) {
    if (how === "toggle") return this.call("mute");
    return this.call("muteAll", { on: how === "mute" });
  }

  async settings(_zoneId, s) {
    if (s.shuffle !== undefined) await this.call("shuffle", { on: !!s.shuffle });
    if (s.autoRadio !== undefined) await this.call("radio", { on: !!s.autoRadio });
    if (s.loop !== undefined) {
      const order = ["disabled", "loop", "loop_one"];
      const now = order.indexOf(obj(this._rawZone()).loop);
      await this.call("loop", { mode: s.loop === "next" ? order[(now + 1) % order.length] : s.loop });
    }
  }

  playFromHere(_zoneId, queueItemId) {
    return this.call("queueFrom", { id: String(queueItemId) });
  }
}

module.exports = { ArcClient, ARC_ZONE: ZONE, names };
