"use strict";

const fs = require("node:fs");
const path = require("node:path");
const EventEmitter = require("node:events");
// Patched copy of node-roon-api, see vendor/node-roon-api/lib.js for what changed.
const RoonApi = require("../vendor/node-roon-api");
const RoonApiTransport = require("node-roon-api-transport");
const RoonApiBrowse = require("node-roon-api-browse");
const RoonApiImage = require("node-roon-api-image");
const RoonApiStatus = require("node-roon-api-status");

const SOOD_SERVICE_ID = "00720724-5143-4a9b-abac-0e50cba674bb";
const UNAUTHORIZED_AFTER_MS = 5000;
const OTHER_ZONE_SEEK_THROTTLE_MS = 5000;
const DEFAULT_PORT = 9330;
const RETRY_MIN_MS = 1000;
const RETRY_MAX_MS = 30000;
// Before the extension id carried the host name, every machine registered as this one.
const LEGACY_EXTENSION_ID = "codes.noa.dms-roon";

// The manual host field gets "http://", a path or "host:port" pasted into it,
// and node-roon-api builds ws://<host>:<port>/api from it. Keep the host part
// (IPv6 literals in brackets) and let an inline :port win over the port setting.
function normalizeHost(raw) {
  let host = String(raw == null ? "" : raw).trim();
  host = host.replace(/^(?:wss?|https?):\/\//i, "").replace(/\/.*$/, "");
  let port = 0;
  const m = host.match(/^\[([^\]]+)\](?::(\d+))?$/) || host.match(/^([^:]+):(\d+)$/);
  if (m) {
    host = m[1].includes(":") ? `[${m[1]}]` : m[1];
    if (m[2]) port = Number(m[2]);
  } else if (host.split(":").length > 2) {
    host = `[${host}]`; // bare IPv6 literal
  }
  return { host, port: port > 0 && port < 65536 ? port : 0 };
}

// Why a connection failed, in a few words for the status line.
function describeError(err) {
  if (!err) return "";
  const code = err.code || (err.cause && err.cause.code) || "";
  switch (code) {
    case "ECONNREFUSED":
      return "connection refused";
    case "ENOTFOUND":
    case "EAI_AGAIN":
      return "host not found";
    case "EHOSTUNREACH":
    case "ENETUNREACH":
      return "no route to host";
    case "ETIMEDOUT":
      return "timed out";
    default:
      break;
  }
  const message = String(err.message || "");
  if (/handshake has timed out/i.test(message)) return "timed out";
  const http = message.match(/Unexpected server response: (\d+)/);
  if (http) return `HTTP ${http[1]}, not a Roon Server`;
  return message;
}

// roon-state.json keeps the pairing state per extension id, because a token the
// Core hands out belongs to the extension id it was issued for:
//   { "extensions": { "<extension id>": { "tokens": { "<core id>": "..." }, "paired_core_id": "..." } } }
// A file from before (flat {tokens, paired_core_id}) was written under the old
// shared id and is filed under it, so a new per-host id starts unpaired.
function migrateStateFile(file) {
  if (!file || typeof file !== "object" || Array.isArray(file)) return { extensions: {} };
  if (file.extensions && typeof file.extensions === "object") return file;
  const out = { extensions: {} };
  const legacy = {};
  for (const [k, v] of Object.entries(file)) legacy[k] = v;
  if (Object.keys(legacy).length) out.extensions[LEGACY_EXTENSION_ID] = legacy;
  return out;
}

// Owns the Roon connection (discovery or manual), the zone cache and the
// transport commands. Emits: status, zones, zone_changed, seek, queue, selected, paired, unpaired.
class RoonBridge extends EventEmitter {
  constructor(opts) {
    super();
    this.opts = opts;
    const manual = normalizeHost(opts.host);
    this.opts.host = manual.host;
    this.opts.port = manual.port || Number(opts.port) || DEFAULT_PORT;
    // The Core address saved in Loom (Loom.conf core/manualHost, or loomd's live
    // manualCoreHost): a Core that multicast discovery can't find, like one over Tailscale.
    this.loomHost = normalizeHost(opts.loomHost);
    this.stateFile = path.join(opts.stateDir, "roon-state.json");
    this.roon = null;
    this.core = null;
    this.transport = null;
    this.browseSvc = null;
    this.zones = new Map();
    this.status = { state: "starting", coreName: "", coreId: "", host: "", httpPort: 0, message: "" };
    this.selectedZoneId = null;
    this.queueSub = null;
    this.queueZoneId = null;
    this.queueItems = [];
    this._seekLast = new Map();
    this._coreSeenTimer = null;
    this._manualMoo = null;
    this._retry = 0;
    this._retryTimer = null;
    this._stopped = false;
  }

  log(level, message) {
    if (this.opts.log) this.opts.log(level, message);
  }

  // --- persisted state (pairing token) -------------------------------------

  _readStateFile() {
    try {
      return migrateStateFile(JSON.parse(fs.readFileSync(this.stateFile, "utf8")));
    } catch {
      return migrateStateFile(null);
    }
  }

  loadState() {
    const entry = this._readStateFile().extensions[this.opts.extensionId];
    return entry && typeof entry === "object" ? { ...entry } : {};
  }

  saveState(state) {
    const file = this._readStateFile();
    file.extensions[this.opts.extensionId] = state || {};
    fs.mkdirSync(this.opts.stateDir, { recursive: true });
    const tmp = this.stateFile + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(file, null, 2));
    fs.renameSync(tmp, this.stateFile);
  }

  // --- lifecycle -------------------------------------------------------------

  start() {
    const o = this.opts;
    this.roon = new RoonApi({
      extension_id: o.extensionId,
      display_name: o.displayName,
      display_version: o.displayVersion,
      publisher: o.publisher,
      email: o.email,
      website: o.website,
      log_level: "none",
      get_persisted_state: () => this.loadState(),
      set_persisted_state: (s) => this.saveState(s),
      core_paired: (core) => this._onPaired(core),
      core_unpaired: (core) => this._onUnpaired(core),
    });
    this.svcStatus = new RoonApiStatus(this.roon);
    this.roon.init_services({
      required_services: [RoonApiTransport, RoonApiBrowse, RoonApiImage],
      provided_services: [this.svcStatus],
    });
    this.svcStatus.set_status("Waiting for Dux Modular Shell", false);
    this._connect();
  }

  stop() {
    this._stopped = true;
    this._disconnect();
    this.stopQueue();
  }

  // Where the bridge connects right now: the manual host when manual mode has
  // one, else the Core address saved in Loom, else SOOD discovery.
  _target() {
    if (this.opts.mode === "manual" && this.opts.host)
      return { mode: "manual", host: this.opts.host, port: this.opts.port, via: "" };
    if (this.loomHost.host)
      return { mode: "manual", host: this.loomHost.host, port: this.loomHost.port || this.opts.port, via: " (the Core address set in Loom)" };
    return { mode: "discovery", host: "", port: 0, via: "" };
  }

  static _sameTarget(a, b) {
    return a.mode === b.mode && a.host === b.host && a.port === b.port;
  }

  // Settings changed. Reconnects when that changes where the bridge connects.
  setConnection({ mode, host, port }) {
    const before = this._target();
    const manual = normalizeHost(host);
    this.opts.mode = mode === "manual" ? "manual" : "discovery";
    this.opts.host = manual.host;
    this.opts.port = manual.port || Number(port) || DEFAULT_PORT;
    if (RoonBridge._sameTarget(before, this._target())) return false;
    this._retarget();
    return true;
  }

  // Loom's Core address changed (loomd's manualCoreHost).
  setLoomHost(raw) {
    const before = this._target();
    this.loomHost = normalizeHost(raw);
    if (RoonBridge._sameTarget(before, this._target())) return false;
    this._retarget();
    return true;
  }

  forgetCore() {
    const state = this.loadState();
    delete state.tokens;
    delete state.paired_core_id;
    this.saveState(state);
    this._retarget();
  }

  // Connect somewhere else. node-roon-api pairs with the first core that registers
  // us and then ignores every other one until that core sends pairing:1/pair; a
  // new address may well be another core, so start over like a fresh bridge does.
  _retarget() {
    this._disconnect();
    if (this.roon) this.roon.forget_paired_core();
    this._retry = 0;
    // Give SOOD's sockets a moment to close before discovery binds them again.
    this._retryTimer = setTimeout(() => {
      this._retryTimer = null;
      this._connect();
    }, 250);
  }

  // Close every connection. A paired core reports core_unpaired on the way out.
  _disconnect() {
    if (this._coreSeenTimer) clearTimeout(this._coreSeenTimer);
    if (this._retryTimer) clearTimeout(this._retryTimer);
    this._coreSeenTimer = null;
    this._retryTimer = null;
    try {
      if (this.roon && this.roon.stop_discovery) this.roon.stop_discovery();
      if (this.roon && this.roon.disconnect_all) this.roon.disconnect_all();
      if (this._manualMoo) {
        const moo = this._manualMoo;
        this._manualMoo = null;
        moo.transport.close();
      }
    } catch (e) {
      this.log("warn", "disconnect: " + e.message);
    }
  }

  _connect() {
    if (this._stopped) return;
    if (this._target().mode === "manual") {
      this._manualConnect();
      return;
    }
    this._setStatus({ state: "discovering", coreName: "", coreId: "", host: "", httpPort: 0, message: "Looking for Roon Server on the local network" });
    this.roon.start_discovery();
    this._hookSood();
  }

  _hookSood() {
    const sood = this.roon._sood;
    if (!sood || sood.__dmsHooked) return;
    sood.__dmsHooked = true;
    sood.on("message", (msg) => {
      if (!msg || !msg.props || msg.props.service_id !== SOOD_SERVICE_ID) return;
      this._coreSeen(msg.from && msg.from.ip, msg.props);
    });
  }

  // A core answered but has not paired us yet: after a grace period report
  // "unauthorized" so the UI can tell the user to press Enable in Roon.
  _coreSeen(ip, props) {
    if (this.status.state === "paired") return;
    this.lastSeenCore = { ip, props };
    if (this._coreSeenTimer) return;
    if (this.status.state === "unauthorized" && this.status.host === (ip || "")) return;
    this._coreSeenTimer = setTimeout(() => {
      this._coreSeenTimer = null;
      if (this.status.state === "paired" || this._stopped) return;
      this._setStatus({
        state: "unauthorized",
        host: ip || "",
        httpPort: Number(props.http_port) || 0,
        coreName: props.display_name || props.name || ip || "",
        message: `Enable "${this.opts.displayName}" in Roon → Settings → Extensions`,
      });
    }, UNAUTHORIZED_AFTER_MS);
  }

  // One WebSocket to the manual host (or Loom's). node-roon-api registers on it
  // once it opens; when it closes, for any reason, try again with backoff.
  _manualConnect() {
    if (this._stopped || this._manualMoo) return;
    const target = this._target();
    if (target.mode !== "manual") return;
    const { host, port, via } = target;
    this._setStatus({ state: "discovering", coreName: "", coreId: "", host, httpPort: port, message: `Connecting to ${host}:${port}${via}` });
    let opened = false;
    let error = null;
    const moo = this.roon.ws_connect({
      host,
      port,
      onopen: () => {
        opened = true;
        if (this._manualMoo === moo) this._coreSeen(host, { http_port: port });
      },
      onerror: (_moo, err) => {
        error = err || error;
      },
      onclose: () => this._manualClosed(moo, target, opened, error),
    });
    this._manualMoo = moo;
  }

  _manualClosed(moo, target, opened, error) {
    if (this._manualMoo !== moo) return; // closed on purpose (reconnect, stop)
    this._manualMoo = null;
    if (this._coreSeenTimer) clearTimeout(this._coreSeenTimer);
    this._coreSeenTimer = null;
    if (this._stopped) return;
    const delay = Math.min(RETRY_MAX_MS, RETRY_MIN_MS * 2 ** this._retry);
    this._retry = Math.min(this._retry + 1, 5);
    const where = `${target.host}:${target.port}`;
    const why = describeError(error);
    const what = opened ? `Lost the connection to ${where}` : `Can't reach ${where}${why ? ` (${why})` : ""}`;
    this.log("info", `${what}${target.via}; retrying in ${delay / 1000} s`);
    this._setStatus({
      state: "disconnected",
      coreName: "",
      coreId: "",
      host: target.host,
      httpPort: target.port,
      message: `${what}. Retrying in ${Math.round(delay / 1000)}\u00a0s.`,
    });
    this._retryTimer = setTimeout(() => {
      this._retryTimer = null;
      this._manualConnect();
    }, delay);
  }

  _onPaired(core) {
    this.core = core;
    this._retry = 0;
    if (this._coreSeenTimer) {
      clearTimeout(this._coreSeenTimer);
      this._coreSeenTimer = null;
    }
    this.transport = core.services.RoonApiTransport;
    this.browseSvc = core.services.RoonApiBrowse;
    const t = core.moo.transport;
    this._setStatus({
      state: "paired",
      coreName: core.display_name || "",
      coreId: core.core_id || "",
      host: t.host || "",
      httpPort: Number(t.port) || 0,
      message: "",
    });
    this.svcStatus.set_status("Connected to Dux Modular Shell", false);
    this.transport.subscribe_zones((resp, body) => this._onZones(resp, body));
    this.emit("paired", core);
  }

  _onUnpaired(core) {
    if (this.core && core && core.core_id && this.core.core_id !== core.core_id) return;
    this.core = null;
    this.transport = null;
    this.browseSvc = null;
    this.zones.clear();
    this.stopQueue();
    this._setStatus({ state: "disconnected", message: "Roon Server connection lost" });
    this.emit("zones", []);
    this.emit("unpaired");
  }

  _setStatus(patch) {
    Object.assign(this.status, patch);
    this.emit("status", { ...this.status });
  }

  // --- zones -----------------------------------------------------------------

  artUrl(imageKey, size) {
    if (!imageKey || !this.status.host || !this.status.httpPort) return "";
    const s = Number(size) || 256;
    return `http://${this.status.host}:${this.status.httpPort}/api/image/${encodeURIComponent(imageKey)}?scale=fit&width=${s}&height=${s}&format=image/jpeg`;
  }

  normalizeZone(z) {
    const np = z.now_playing || null;
    const three = (np && np.three_line) || {};
    const two = (np && np.two_line) || {};
    const one = (np && np.one_line) || {};
    return {
      zoneId: z.zone_id,
      name: z.display_name || "",
      state: z.state || "stopped",
      isPlayAllowed: !!z.is_play_allowed,
      isPauseAllowed: !!z.is_pause_allowed,
      isNextAllowed: !!z.is_next_allowed,
      isPreviousAllowed: !!z.is_previous_allowed,
      isSeekAllowed: !!z.is_seek_allowed,
      queueItemsRemaining: z.queue_items_remaining || 0,
      queueTimeRemaining: z.queue_time_remaining || 0,
      settings: {
        loop: (z.settings && z.settings.loop) || "disabled",
        shuffle: !!(z.settings && z.settings.shuffle),
        autoRadio: !!(z.settings && z.settings.auto_radio),
      },
      outputs: (z.outputs || []).map((o) => ({
        outputId: o.output_id,
        zoneId: o.zone_id,
        name: o.display_name || "",
        state: o.state || "",
        volume: o.volume
          ? {
              type: o.volume.type || "number",
              min: o.volume.min,
              max: o.volume.max,
              value: o.volume.value,
              step: o.volume.step,
              isMuted: !!o.volume.is_muted,
            }
          : null,
      })),
      nowPlaying: np
        ? {
            title: three.line1 || one.line1 || "",
            artist: three.line2 || "",
            album: three.line3 || "",
            line1: three.line1 || one.line1 || "",
            line2: three.line2 || "",
            line3: three.line3 || "",
            oneLine: one.line1 || "",
            twoLine1: two.line1 || "",
            twoLine2: two.line2 || "",
            imageKey: np.image_key || "",
            artUrl: this.artUrl(np.image_key, 512),
            length: np.length || 0,
            position: np.seek_position != null ? np.seek_position : z.seek_position || 0,
          }
        : null,
    };
  }

  normalizedZones() {
    return Array.from(this.zones.values()).map((z) => this.normalizeZone(z));
  }

  _emitZones() {
    this.emit("zones", this.normalizedZones());
  }

  _onZones(resp, body) {
    if (resp === "Subscribed") {
      this.zones.clear();
      (body.zones || []).forEach((z) => this.zones.set(z.zone_id, z));
      this._emitZones();
      return;
    }
    if (resp !== "Changed" || !body) return;
    let structural = false;
    (body.zones_removed || []).forEach((id) => {
      this.zones.delete(id);
      structural = true;
    });
    (body.zones_added || []).forEach((z) => {
      this.zones.set(z.zone_id, z);
      structural = true;
    });
    (body.zones_changed || []).forEach((z) => {
      this.zones.set(z.zone_id, z);
      if (!structural) this.emit("zone_changed", this.normalizeZone(z));
    });
    if (structural) this._emitZones();
    (body.zones_seek_changed || []).forEach((s) => {
      const z = this.zones.get(s.zone_id);
      if (!z) return;
      if (z.now_playing) z.now_playing.seek_position = s.seek_position;
      z.seek_position = s.seek_position;
      z.queue_time_remaining = s.queue_time_remaining;
      const now = Date.now();
      const last = this._seekLast.get(s.zone_id) || 0;
      const selected = s.zone_id === this.selectedZoneId;
      if (selected || now - last >= OTHER_ZONE_SEEK_THROTTLE_MS) {
        this._seekLast.set(s.zone_id, now);
        this.emit("seek", { zoneId: s.zone_id, position: s.seek_position, queueTimeRemaining: s.queue_time_remaining });
      }
    });
  }

  findOutput(outputId) {
    for (const z of this.zones.values()) {
      for (const o of z.outputs || []) if (o.output_id === outputId) return o;
    }
    return null;
  }

  selectZone(zoneId) {
    this.selectedZoneId = zoneId || null;
    if (this.queueSub && this.queueZoneId !== this.selectedZoneId) {
      const max = this.queueMax;
      this.stopQueue();
      if (this.selectedZoneId) this.subscribeQueue(this.selectedZoneId, max);
    }
    this.emit("selected", this.selectedZoneId);
  }

  // --- transport commands (promises) ----------------------------------------

  _call(fn) {
    return new Promise((resolve, reject) => {
      if (!this.transport) return reject(new Error("not paired"));
      try {
        fn((err, body) => (err ? reject(new Error(String(err))) : resolve(body)));
      } catch (e) {
        reject(e);
      }
    });
  }

  control(zoneId, action) {
    if (!zoneId) return Promise.reject(new Error("zoneId required"));
    return this._call((cb) => this.transport.control(zoneId, action, cb));
  }

  seek(zoneId, how, seconds) {
    return this._call((cb) => this.transport.seek(zoneId, how || "absolute", Number(seconds) || 0, cb));
  }

  volume(outputId, how, value) {
    return this._call((cb) => this.transport.change_volume(outputId, how || "absolute", Number(value) || 0, cb));
  }

  mute(outputId, how) {
    if (how === "toggle") {
      const o = this.findOutput(outputId);
      how = o && o.volume && o.volume.is_muted ? "unmute" : "mute";
    }
    return this._call((cb) => this.transport.mute(outputId, how, cb));
  }

  settings(zoneId, s) {
    const patch = {};
    if (s.shuffle !== undefined) patch.shuffle = !!s.shuffle;
    if (s.loop !== undefined) patch.loop = s.loop;
    if (s.autoRadio !== undefined) patch.auto_radio = !!s.autoRadio;
    return this._call((cb) => this.transport.change_settings(zoneId, patch, cb));
  }

  transfer(fromZoneId, toZoneId) {
    return this._call((cb) => this.transport.transfer_zone(fromZoneId, toZoneId, cb));
  }

  group(outputIds) {
    return this._call((cb) => this.transport.group_outputs(outputIds || [], cb));
  }

  ungroup(outputIds) {
    return this._call((cb) => this.transport.ungroup_outputs(outputIds || [], cb));
  }

  playFromHere(zoneId, queueItemId) {
    return new Promise((resolve, reject) => {
      if (!this.transport) return reject(new Error("not paired"));
      this.transport.play_from_here(zoneId, queueItemId, (msg, body) => {
        if (msg && msg.name === "Success") resolve(body);
        else reject(new Error(msg ? msg.name : "NetworkError"));
      });
    });
  }

  // --- queue -----------------------------------------------------------------

  normalizeQueueItem(i) {
    const three = i.three_line || {};
    const one = i.one_line || {};
    return {
      queueItemId: i.queue_item_id,
      title: three.line1 || one.line1 || "",
      subtitle: three.line2 || "",
      album: three.line3 || "",
      imageKey: i.image_key || "",
      artUrl: this.artUrl(i.image_key, 128),
      length: i.length || 0,
    };
  }

  subscribeQueue(zoneId, max) {
    this.stopQueue();
    if (!this.transport || !zoneId) return;
    this.queueZoneId = zoneId;
    this.queueMax = Number(max) || 50;
    this.queueItems = [];
    this.queueSub = this.transport.subscribe_queue(zoneId, this.queueMax, (resp, body) => {
      if (resp === "Subscribed") {
        this.queueItems = (body && body.items) || [];
      } else if (resp === "Changed") {
        for (const ch of (body && body.changes) || []) {
          if (ch.operation === "remove") this.queueItems.splice(ch.index, ch.count);
          else if (ch.operation === "insert") this.queueItems.splice(ch.index, 0, ...(ch.items || []));
        }
      } else {
        return;
      }
      this.emit("queue", { zoneId, items: this.queueItems.map((i) => this.normalizeQueueItem(i)) });
    });
  }

  stopQueue() {
    if (this.queueSub) {
      try {
        this.queueSub.unsubscribe(() => {});
      } catch {
        /* connection may be gone */
      }
    }
    this.queueSub = null;
    this.queueZoneId = null;
    this.queueItems = [];
  }
}

module.exports = { RoonBridge };
