#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createProtocol } = require("./protocol");
const { RoonBridge } = require("./roon");
const { BrowseSessions } = require("./browse");
const { MprisBridge } = require("./mpris");
const { RoonDisplay, LyricsStore } = require("./lyrics");
const { LoomClient, readLoomManualHost } = require("./loom");
const { ArcClient, ARC_ZONE } = require("./arc");
const { ArcBrowse } = require("./arc-browse");
const { pickSource } = require("./source");
const { hostExtensionId, hostDisplayName } = require("./identity");

const VERSION = "0.4.0";
// How long Roon may be away (a Core starting up or reconnecting) before the plugin moves on to ARC by itself.
const ROON_GONE_MS = 10000;

function usage() {
  return [
    "roon-bridge: Roon sidecar for the Dux Modular Shell (DMS) Roon plugin",
    "",
    "  --state-dir <dir>      where roon-state.json (pairing token) and bridge.pid live",
    "  --cache-dir <dir>      where lyric sidecars go (default $XDG_CACHE_HOME/DankMaterialShell/plugins/roon)",
    "  --display-zone         host a Roon display so the core sends lyrics",
    "  --extension-id <id>    Roon extension id (default codes.noa.dms-roon.<host>)",
    "  --host <host>          connect directly instead of SOOD discovery",
    "  --port <port>          websocket port for --host (default 9330)",
    "  --linger <seconds>     keep running this long after stdin closes (dev)",
    "  --version | --help",
    "",
    "Speaks newline-delimited JSON on stdin/stdout.",
  ].join("\n");
}

function parseArgs(argv) {
  const out = {
    stateDir: "",
    cacheDir: "",
    displayZone: false,
    extensionId: hostExtensionId(os.hostname()),
    displayName: hostDisplayName(os.hostname()),
    displayVersion: VERSION,
    publisher: "Noa Himesaka",
    email: "himesaka@noa.codes",
    website: "https://github.com/NoaHimesaka1873/dms-plugin-roon",
    mode: "discovery",
    host: "",
    loomHost: "",
    port: 9330,
    linger: 0,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    switch (a) {
      case "--state-dir":
        out.stateDir = next();
        break;
      case "--cache-dir":
        out.cacheDir = next();
        break;
      case "--display-zone":
        out.displayZone = true;
        break;
      case "--extension-id":
        out.extensionId = next();
        break;
      case "--host":
        out.host = next();
        out.mode = "manual";
        break;
      case "--port":
        out.port = Number(next()) || 9330;
        break;
      case "--mode":
        out.mode = next();
        break;
      case "--linger":
        out.linger = Number(next()) || 0;
        break;
      case "--version":
        console.log(VERSION);
        process.exit(0);
        break;
      case "--help":
      case "-h":
        console.log(usage());
        process.exit(0);
        break;
      default:
        console.error("unknown argument: " + a);
        console.error(usage());
        process.exit(2);
    }
  }
  if (!out.stateDir) {
    const base = process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state");
    out.stateDir = path.join(base, "DankMaterialShell", "plugins", "roon");
  }
  if (!out.cacheDir) {
    const base = process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache");
    out.cacheDir = path.join(base, "DankMaterialShell", "plugins", "roon");
  }
  return out;
}

function otherBridgeRunning(pidFile) {
  let pid;
  try {
    pid = Number(fs.readFileSync(pidFile, "utf8").trim());
  } catch {
    return 0;
  }
  if (!pid || pid === process.pid) return 0;
  try {
    process.kill(pid, 0);
  } catch {
    return 0;
  }
  try {
    const cmd = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8");
    if (!cmd.includes("roon-bridge") && !cmd.includes("bridge/src/index.js")) return 0;
  } catch {
    /* not linux, trust the pid */
  }
  return pid;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  // The Core address saved in Loom; manual mode's own host wins over it.
  opts.loomHost = readLoomManualHost();
  fs.mkdirSync(opts.stateDir, { recursive: true });
  const pidFile = path.join(opts.stateDir, "bridge.pid");

  let shuttingDown = false;
  const proto = createProtocol({ onMessage: handle, onEnd: onStdinEnd });
  const log = (level, message) => proto.log(level, message);

  const other = otherBridgeRunning(pidFile);
  if (other) {
    proto.send({ type: "hello", version: VERSION, pid: process.pid, mprisAvailable: false, extensionId: opts.extensionId, extensionName: opts.displayName });
    proto.send({ type: "status", state: "disconnected", coreName: "", coreId: "", host: "", httpPort: 0, message: `another bridge is running (pid ${other})` });
    process.exit(3);
  }
  fs.writeFileSync(pidFile, String(process.pid));

  const bridge = new RoonBridge({ ...opts, log });
  const browse = new BrowseSessions(bridge);
  const lyrics = new LyricsStore(opts.cacheDir, log);
  const mpris = new MprisBridge(bridge, log);
  const display = opts.displayZone ? new RoonDisplay({ stateDir: opts.stateDir, log }) : null;
  const loom = new LoomClient(log);
  const arc = new ArcClient(log);
  const arcBrowse = new ArcBrowse(arc);

  // The shown source. Everything the QML gets about zones, queue, lyrics and Loom is the shown source's; the other one
  // stays connected and quiet. ARC is off until the QML asks (set_source): a shell still running the plugin's older QML
  // sees Roon only, as before.
  let source = "roon";
  let choice = null;
  let roonGone = false;
  let roonGoneTimer = null;
  const roonPaired = () => bridge.status.state === "paired";
  const api = () => (source === "arc" ? arc : bridge);
  const library = () => (source === "arc" ? arcBrowse : browse);
  const sendMpris = () => proto.send({ type: "mpris", active: mpris.active, busName: "org.mpris.MediaPlayer2.roon" });
  const loomStateNow = () => (source === "arc" ? (arc.connected ? arc.loomState() : null) : loom.state);
  const sendLoomState = (st) => proto.send({ type: "loom_state", connected: !!st, ...(st || {}) });
  const sendSources = () => proto.send({ type: "sources", active: source, roon: roonPaired(), arc: choice !== null && arc.available });

  const watchRoon = () => {
    clearTimeout(roonGoneTimer);
    roonGoneTimer = null;
    if (roonPaired()) {
      roonGone = false;
    } else if (!roonGone) {
      roonGoneTimer = setTimeout(() => {
        roonGone = true;
        updateSource();
      }, ROON_GONE_MS);
    }
  };

  function updateSource() {
    if (choice === null || shuttingDown) return;
    const next = pickSource({ choice, roon: roonPaired(), arc: arc.available, roonGone });
    if (next === source) return sendSources();
    source = next;
    log("info", `source: ${source}`);
    bridge.stopQueue();
    arc.stopQueue();
    sendSources();
    proto.send({ type: "status", ...api().status });
    sendLoomState(loomStateNow());
    proto.send({ type: "zones", zones: api().normalizedZones() });
    arc.setActive(source === "arc");
    subscribeQueue();
    updateMpris();
  }

  // arcd has an MPRIS player of its own, so the bridge's only stands for a Roon zone that is shown.
  function updateMpris() {
    const before = mpris.active;
    if (mprisWanted && source === "roon" && bridge.selectedZoneId && bridge.transport) mpris.enable();
    else mpris.disable();
    if (mpris.active !== before) sendMpris();
  }

  function subscribeQueue() {
    if (!queueWanted) return;
    if (source === "arc") arc.subscribeQueue(queueMax);
    else if (bridge.selectedZoneId && bridge.transport) bridge.subscribeQueue(bridge.selectedZoneId, queueMax);
  }

  // An event of one source goes to the QML while that source is the shown one.
  const show = (from, emitter, event, send) => emitter.on(event, (x) => {
    if (source === from) send(x);
  });
  for (const [from, emitter] of [["roon", bridge], ["arc", arc]]) {
    show(from, emitter, "status", (s) => proto.send({ type: "status", ...s }));
    show(from, emitter, "zones", (zones) => proto.send({ type: "zones", zones }));
    show(from, emitter, "zone_changed", (zone) => proto.send({ type: "zone_changed", zone }));
    show(from, emitter, "seek", (s) => proto.send({ type: "seek", ...s }));
    show(from, emitter, "queue", (q) => proto.send({ type: "queue", ...q }));
  }
  show("arc", arc, "loomState", sendLoomState);
  arc.on("available", updateSource);
  let wasPaired = false;
  bridge.on("status", () => {
    if (roonPaired() === wasPaired) return;
    wasPaired = !wasPaired;
    if (choice !== null) watchRoon();
    updateSource();
  });
  arc.on("searchResult", (res) => {
    // The library's own search is Loom's too: its results go along for "Open in Loom ARC".
    if (source === "arc") proto.send({ type: "loom_search_result", id: res.id, results: res.results });
  });
  loom.on("state", (st) => {
    if (source === "roon") sendLoomState(st);
    mpris.setLoomState(st);
    if (typeof st.manualCoreHost === "string") bridge.setLoomHost(st.manualCoreHost);
  });
  loom.on("disconnected", () => {
    if (source === "roon") sendLoomState(null);
    mpris.setLoomState(null);
  });
  loom.on("searchResult", (res) => {
    if (source === "roon") proto.send({ type: "loom_search_result", id: res.id, results: res.results });
  });
  let mprisWanted = false;
  let queueWanted = false;
  let queueMax = 50;

  proto.send({ type: "hello", version: VERSION, pid: process.pid, mprisAvailable: mpris.available, extensionId: opts.extensionId, extensionName: opts.displayName });

  bridge.on("zones", () => mpris.update());
  bridge.on("zone_changed", (zone) => {
    if (zone.zoneId === bridge.selectedZoneId) mpris.update();
  });
  bridge.on("seek", (s) => mpris.onSeek(s.zoneId, s.position));
  const onLyrics = (l) => {
    if (!lyrics.set(l.zoneId, l.key, l.lrc, l.track)) return;
    const entry = lyrics.get(l.zoneId);
    proto.send({ type: "lyrics", zoneId: l.zoneId, lrc: entry ? entry.lrc : "" });
  };
  const waveforms = new Map();
  // Zones where Roon has lyrics (a key) but no LRC: unsynced text Roon keeps to its own app.
  const unsynced = new Set();
  const onUnsynced = (l) => {
    const has = !!l.key && !(l.lrc && l.lrc.trim());
    if (has === unsynced.has(l.zoneId)) return;
    if (has) unsynced.add(l.zoneId);
    else unsynced.delete(l.zoneId);
    proto.send({ type: "lyrics_unsynced", zoneId: l.zoneId, value: has });
  };
  const clearLyrics = () => {
    for (const zoneId of lyrics.zones()) if (zoneId !== ARC_ZONE) onLyrics({ zoneId, key: null, lrc: "", track: "" });
    for (const zoneId of waveforms.keys()) proto.send({ type: "waveform", zoneId, waveform: [] });
    waveforms.clear();
    for (const zoneId of unsynced) proto.send({ type: "lyrics_unsynced", zoneId, value: false });
    unsynced.clear();
    lyrics.clearState(ARC_ZONE);
  };
  arc.on("lyrics", (l) => {
    const ev = l || { zoneId: ARC_ZONE, key: null, lrc: "", plain: "", track: "", meta: null };
    lyrics.report(ev);
    onLyrics(ev);
    proto.send({ type: "lyrics_plain", zoneId: ARC_ZONE, text: ev.plain });
  });
  if (display) {
    display.on("waveform", (w) => {
      const key = w.waveform ? w.waveform.join(",") : "";
      if ((waveforms.get(w.zoneId) || "") === key) return;
      if (key) waveforms.set(w.zoneId, key);
      else waveforms.delete(w.zoneId);
      proto.send({ type: "waveform", zoneId: w.zoneId, waveform: w.waveform || [] });
    });
    display.on("lyrics", (l) => {
      lyrics.report(l);
      onLyrics(l);
      onUnsynced(l);
    });
    display.on("cleared", clearLyrics);
    bridge.on("selected", (zoneId) => display.follow(zoneId));
  }
  bridge.on("paired", () => {
    if (display) {
      display.follow(bridge.selectedZoneId);
      display.start(bridge.status.host, bridge.status.httpPort);
    }
    updateMpris();
    if (source === "roon") subscribeQueue();
  });
  bridge.on("unpaired", () => {
    browse.sessions.clear();
    if (display) display.stop();
    clearLyrics();
    if (mpris.active) {
      mpris.disable();
      sendMpris();
    }
  });

  // The source a command is for: named by its zone or output. One for the source that isn't shown any more (a click right
  // as it changed) still goes where it was meant.
  const forZone = (m) => (m.zoneId === ARC_ZONE || m.outputId === ARC_ZONE || (!m.zoneId && !m.outputId && source === "arc") ? arc : bridge);
  const roonOnly = () => {
    if (source === "arc") throw new Error("ARC plays on this machine only");
    return bridge;
  };

  const handlers = {
    ping: () => ({ pong: Date.now() }),
    // "roon", "arc" or "" (never picked). The answer comes as a `sources` message.
    set_source: (m) => {
      const first = choice === null;
      choice = m.source === "arc" || m.source === "roon" ? m.source : "";
      if (first) {
        watchRoon();
        arc.start();
      }
      updateSource();
      return { active: source };
    },
    select_zone: (m) => {
      if (m.zoneId === ARC_ZONE) return { selectedZoneId: ARC_ZONE }; // ARC's only zone
      bridge.selectZone(m.zoneId || null);
      mpris.setZone(bridge.selectedZoneId);
      updateMpris();
      if (source === "roon" && queueWanted && bridge.selectedZoneId && bridge.transport && bridge.queueZoneId !== bridge.selectedZoneId) subscribeQueue();
      if (!m.fromLoom && bridge.selectedZoneId) loom.send({ cmd: "setZone", zoneId: bridge.selectedZoneId });
      return { selectedZoneId: bridge.selectedZoneId };
    },
    loom_cmd: (m) => ({ ok: (source === "arc" ? arc : loom).send(m.payload || {}) }),
    control: (m) => forZone(m).control(m.zoneId || bridge.selectedZoneId, m.action),
    seek: (m) => forZone(m).seek(m.zoneId || bridge.selectedZoneId, m.how, m.seconds),
    volume: (m) => forZone(m).volume(m.outputId, m.how, m.value),
    mute: (m) => forZone(m).mute(m.outputId, m.how || "toggle"),
    settings: (m) => forZone(m).settings(m.zoneId || bridge.selectedZoneId, m),
    transfer: (m) => roonOnly().transfer(m.fromZoneId || bridge.selectedZoneId, m.toZoneId),
    group: (m) => roonOnly().group(m.outputIds),
    ungroup: (m) => roonOnly().ungroup(m.outputIds),
    queue_subscribe: (m) => {
      queueWanted = true;
      queueMax = Number(m.max) || 50;
      if (source === "arc") {
        arc.subscribeQueue(queueMax);
        return { zoneId: ARC_ZONE };
      }
      if (m.zoneId === ARC_ZONE) return { zoneId: null };
      bridge.subscribeQueue(m.zoneId || bridge.selectedZoneId, queueMax);
      return { zoneId: bridge.queueZoneId };
    },
    queue_unsubscribe: () => {
      queueWanted = false;
      bridge.stopQueue();
      arc.stopQueue();
    },
    play_from_here: (m) => forZone(m).playFromHere(m.zoneId || bridge.selectedZoneId, m.queueItemId),
    browse: (m) => library().browse(m.session || "popout", m),
    load: (m) => library().load(m.session || "popout", m),
    reset_session: (m) => library().reset(m.session || "popout"),
    search: (m) => library().search(String(m.query || ""), { category: m.category || "", limit: Number(m.limit) || 10, zoneId: m.zoneId, key: m.session || "launcher" }),
    play_item: (m) => {
      const zoneId = m.zoneId || bridge.selectedZoneId;
      if (m.ref) return library().playRef(m.ref, m.mode || "play_now", zoneId);
      return library().playItem(m.session || "popout", m.itemKey, m.mode || "play_now", zoneId);
    },
    open_item: (m) => library().openRef(m.ref, { zoneId: m.zoneId || bridge.selectedZoneId, key: m.session || "popout" }),
    mpris: (m) => {
      mprisWanted = !!m.enabled;
      updateMpris();
      sendMpris();
      return { active: mpris.active, available: mpris.available };
    },
    set_connection: (m) => ({ restarted: bridge.setConnection({ mode: m.mode, host: m.host, port: m.port }) }),
    forget_core: () => {
      bridge.forgetCore();
    },
    status: () => ({ ...api().status, source, selectedZoneId: source === "arc" ? ARC_ZONE : bridge.selectedZoneId, mpris: mpris.active }),
    zones: () => ({ zones: api().normalizedZones() }),
    lyrics: (m) => {
      const zoneId = m.zoneId || bridge.selectedZoneId;
      const entry = zoneId === ARC_ZONE ? lyrics.get(ARC_ZONE) : lyrics.current(zoneId, bridge.zones.get(zoneId));
      return { lrc: entry ? entry.lrc : "", displayZone: opts.displayZone };
    },
    shutdown: () => {
      shutdown(0);
    },
  };

  function handle(msg) {
    const fn = handlers[msg.type];
    if (!fn) {
      if (msg.id != null) proto.fail(msg.id, `unknown message type: ${msg.type}`, "unknown_type");
      else proto.send({ type: "error", code: "unknown_type", message: `unknown message type: ${msg.type}` });
      return;
    }
    let result;
    try {
      result = fn(msg);
    } catch (e) {
      if (msg.id != null) proto.fail(msg.id, e);
      else proto.send({ type: "error", code: "handler", message: e.message, request: msg.type });
      return;
    }
    Promise.resolve(result).then(
      (data) => {
        if (msg.id != null) proto.reply(msg.id, data);
      },
      (e) => {
        if (msg.id != null) proto.fail(msg.id, e);
        else proto.send({ type: "error", code: "handler", message: e && e.message ? e.message : String(e), request: msg.type });
      }
    );
  }

  function onStdinEnd() {
    if (opts.linger > 0) setTimeout(() => shutdown(0), opts.linger * 1000);
    else shutdown(0);
  }

  function shutdown(code) {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      clearTimeout(roonGoneTimer);
      loom.stop();
      arc.stop();
      mpris.disable();
      if (display) display.stop();
      bridge.stop();
    } catch {
      /* best effort */
    }
    try {
      if (fs.readFileSync(pidFile, "utf8").trim() === String(process.pid)) fs.unlinkSync(pidFile);
    } catch {
      /* ignore */
    }
    setTimeout(() => process.exit(code), 150).unref();
  }

  process.on("SIGTERM", () => shutdown(0));
  process.on("SIGINT", () => shutdown(0));
  process.on("SIGHUP", () => shutdown(0));
  process.on("uncaughtException", (e) => {
    proto.send({ type: "error", code: "uncaught", message: e && e.stack ? e.stack : String(e) });
  });
  process.on("unhandledRejection", (e) => {
    proto.send({ type: "error", code: "unhandled", message: e && e.stack ? e.stack : String(e) });
  });

  bridge.start();
  loom.start();
}

main();
