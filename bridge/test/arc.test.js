"use strict";

// ARC as a source: against a fake arcd, never a real one. Both daemons' sockets point into each test's own directory.

const test = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const EventEmitter = require("node:events");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { FakeCore } = require("./fake-core");
const { pickSource } = require("../src/source");
const { ArcClient } = require("../src/arc");
const { ArcBrowse } = require("../src/arc-browse");

const DIST = path.join(__dirname, "..", "..", "dist", "roon-bridge.cjs");

test("source: the pick wins while both are there, else the one that is, Roon first while it may still come", () => {
  const roon = true, arc = true, roonGone = true;
  assert.equal(pickSource({ roon, arc }), "roon");
  assert.equal(pickSource({ roon, arc, choice: "arc" }), "arc");
  assert.equal(pickSource({ roon, arc, choice: "roon" }), "roon");
  assert.equal(pickSource({ arc }), "roon", "the Core may be starting up");
  assert.equal(pickSource({ arc, roonGone }), "arc");
  assert.equal(pickSource({ arc, roonGone, choice: "roon" }), "arc");
  assert.equal(pickSource({ roon, choice: "arc" }), "roon");
  assert.equal(pickSource({}), "roon");
  assert.equal(pickSource({ choice: "arc", roonGone }), "arc");
});

function until(what, emitter, cond, ms = 5000) {
  return new Promise((resolve, reject) => {
    const check = () => {
      const v = cond();
      if (!v) return;
      clearTimeout(timer);
      emitter.off("msg", check);
      resolve(v);
    };
    const timer = setTimeout(() => {
      emitter.off("msg", check);
      reject(new Error(`timed out: ${what}`));
    }, ms);
    emitter.on("msg", check);
    check();
  });
}

const TRACK = { title: "Song", artist: "Ann, Bo", album: "Record", image: "aW1n", length: 200, position: 0 };
const props = (over = {}) => ({
  "arc:session": { state: "loggedIn" },
  "arc:connection": { state: "connected" },
  coreId: "core-arc",
  coreName: "Home",
  artBase: "http://127.0.0.1:1/token",
  zones: [{ id: "arc", name: "desk", state: "playing", canPlay: false, canPause: true, canNext: true, canPrevious: true, canSeek: true, loop: "loop", shuffle: false, radio: true,
    outputs: [{ id: "arc", name: "Speakers", hasVolume: true, min: 0, max: 100, step: 2, volume: 40, muted: false }], nowPlaying: TRACK }],
  nowPlayingInfo: { trackKey: "50:1", albumKey: "47:1", format: "FLAC", favorite: true, mainPerformers: [{ key: "94:1", name: "Ann" }, { key: "94:2", name: "Bo" }] },
  queueInfo: { currentIndex: 1, count: 3, trackCountRemaining: 2, lengthSecondsRemaining: 300 },
  signalPath: { label: "Lossless" },
  ...over,
});
const QUEUE = ["Old", "Song", "Next"].map((title, i) => ({ id: String(i), title, artist: "Ann", album: "Record", image: "", length: 100, hasLyrics: i !== 1 }));

function fakeArcd(t, dir, { snapshot = {}, onCall = () => ({}) } = {}) {
  const e = new EventEmitter();
  e.sock = path.join(dir, "arcd.sock");
  e.got = [];
  e.clients = [];
  e.send = (m) => e.clients.forEach((c) => c.write(JSON.stringify(m) + "\n"));
  const server = net.createServer((c) => {
    e.clients.push(c);
    c.on("error", () => {});
    c.on("close", () => (e.clients = e.clients.filter((x) => x !== c)));
    let buf = "";
    c.on("data", (d) => {
      buf += d;
      const lines = buf.split("\n");
      buf = lines.pop();
      for (const m of lines.map((l) => JSON.parse(l))) {
        e.got.push(m);
        if (m.cmd === "hello") {
          e.send({ event: "hello", backend: "arc" });
          e.send({ event: "snapshot", props: props(), models: { queue: { count: 3, rows: QUEUE } }, position: { sec: 12, playing: true }, lyrics: {}, ...snapshot });
        } else if (m.cmd === "call") {
          e.send({ event: "result", id: m.id, ok: true, result: onCall(m) });
        }
        e.emit("msg", m);
      }
    });
  });
  e.listen = () => new Promise((r) => server.listen(e.sock, r));
  e.stop = () => {
    server.close();
    e.clients.forEach((c) => c.destroy());
  };
  t.after(e.stop);
  return e;
}

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dms-roon-arc-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// The built bridge with its own state, stand-ins for both daemons first on PATH, and nothing else of the machine's.
function runDist(t, dir, args = []) {
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin, { recursive: true });
  for (const n of ["loomd", "arcd"]) fs.writeFileSync(path.join(bin, n), `#!/bin/sh\necho ${n} >> ${dir}/started\n`, { mode: 0o755 });
  const proc = spawn(process.execPath, ["--no-deprecation", DIST, "--state-dir", path.join(dir, "state"), "--cache-dir", path.join(dir, "cache"), ...args], {
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, HOME: dir, LOOM_DAEMON_SOCKET: path.join(dir, "loomd.sock"), ARC_DAEMON_SOCKET: path.join(dir, "arcd.sock"),
      XDG_CONFIG_HOME: path.join(dir, "config"), XDG_CACHE_HOME: path.join(dir, "cache"), XDG_STATE_HOME: path.join(dir, "xdg-state") },
    stdio: ["pipe", "pipe", "inherit"],
  });
  t.after(() => proc.kill());
  const b = new EventEmitter();
  b.msgs = [];
  let buf = "";
  let id = 0;
  proc.stdout.on("data", (d) => {
    buf += d;
    const lines = buf.split("\n");
    buf = lines.pop();
    for (const l of lines) b.msgs.push(JSON.parse(l));
    b.emit("msg");
  });
  b.send = (m) => proc.stdin.write(JSON.stringify(m) + "\n");
  b.request = async (m) => {
    const n = ++id;
    b.send({ ...m, id: n });
    return until(`reply to ${m.type}`, b, () => b.msgs.find((x) => x.type === "reply" && x.id === n));
  };
  b.last = (type) => b.msgs.filter((m) => m.type === type).pop();
  b.started = () => (fs.existsSync(path.join(dir, "started")) ? fs.readFileSync(path.join(dir, "started"), "utf8") : "");
  b.stop = async () => {
    b.send({ type: "shutdown" });
    await new Promise((r) => proc.on("exit", r));
  };
  return b;
}

test("dist bridge: ARC stays away until asked for, the toggle switches everything over and back", async (t) => {
  const dir = tmpDir(t);
  const core = new FakeCore({ coreId: "core-one", autoApprove: true });
  const port = await core.listen();
  t.after(() => core.close());
  const arcd = fakeArcd(t, dir);
  await arcd.listen();
  const b = runDist(t, dir);
  b.send({ type: "set_connection", mode: "manual", host: "127.0.0.1", port });
  await until("paired", b, () => b.msgs.some((m) => m.type === "status" && m.state === "paired"));
  assert.equal(arcd.got.length, 0, "an older QML never asks for a source");
  assert.ok(!b.last("sources"));

  await b.request({ type: "set_source", source: "" });
  await until("both available", b, () => b.last("sources").arc && b.last("sources").roon);
  assert.equal(b.last("sources").active, "roon");
  assert.deepEqual([arcd.got[0].role, arcd.got[0].subscribe], ["bridge", "full"]);
  assert.ok(!b.msgs.some((m) => JSON.stringify(m).includes("core-arc")), "nothing of ARC's while Roon is shown");

  b.send({ type: "queue_subscribe", max: 50 });
  let from = b.msgs.length;
  assert.equal((await b.request({ type: "set_source", source: "arc" })).data.active, "arc");
  const seen = b.msgs.slice(from).filter((m) => ["sources", "status", "loom_state", "zones", "queue"].includes(m.type));
  assert.deepEqual(seen.map((m) => m.type), ["sources", "status", "loom_state", "zones", "queue"]);
  assert.deepEqual([seen[1].state, seen[1].coreName, seen[1].artBase], ["paired", "Home", "http://127.0.0.1:1/token"]);
  const zone = seen[3].zones[0];
  assert.deepEqual([zone.zoneId, zone.nowPlaying.artist, zone.nowPlaying.position, zone.settings.loop], ["arc", "Ann / Bo", 12, "loop"]);
  assert.deepEqual(zone.outputs[0].volume, { type: "number", min: 0, max: 100, value: 40, step: 2, isMuted: false });
  assert.deepEqual(seen[4].items.map((i) => i.title), ["Song", "Next"], "from the playing track on");
  assert.deepEqual([seen[2].nowPlaying.favorite, seen[2].signalPath.label], [true, "Lossless"]);

  for (const [m, method, args] of [
    [{ type: "control", zoneId: "arc", action: "play" }, "arc:resume", {}],
    [{ type: "control", zoneId: "arc", action: "pause" }, "arc:pause", {}],
    [{ type: "settings", zoneId: "arc", loop: "next" }, "loop", { mode: "loop_one" }],
    [{ type: "seek", zoneId: "arc", how: "relative", seconds: -5 }, "seek", { seconds: 7 }],
    [{ type: "volume", outputId: "arc", how: "relative_step", value: -3 }, "volumeStep", { dir: "down", step: 6 }],
    [{ type: "mute", outputId: "arc", how: "toggle" }, "mute", {}],
    [{ type: "play_from_here", zoneId: "arc", queueItemId: "2" }, "queueFrom", { id: "2" }],
  ]) {
    assert.ok((await b.request(m)).ok, method);
    const c = arcd.got.filter((x) => x.cmd === "call").pop();
    assert.deepEqual([c.method, c.args], [method, args]);
  }
  assert.equal((await b.request({ type: "transfer", fromZoneId: "arc", toZoneId: "x" })).ok, false);

  arcd.send({ event: "position", sec: 30, playing: true });
  await until("seek", b, () => b.msgs.some((m) => m.type === "seek" && m.zoneId === "arc" && m.position === 30));
  arcd.send({ event: "lyrics", lrc: "[00:01.00]la", plain: "" });
  await until("lyrics", b, () => b.msgs.some((m) => m.type === "lyrics" && m.zoneId === "arc" && m.lrc));

  from = b.msgs.length;
  await b.request({ type: "set_source", source: "roon" });
  assert.deepEqual([b.last("sources").active, b.last("status").coreId], ["roon", "core-one"]);
  arcd.send({ event: "position", sec: 31, playing: true });
  await b.request({ type: "status" });
  assert.ok(!b.msgs.slice(from).some((m) => m.type === "seek" && m.zoneId === "arc"));

  // arcd goes away and nobody is signed in on disk: ARC isn't there any more, Roon stays.
  arcd.stop();
  await until("ARC gone", b, () => !b.last("sources").arc);
  assert.ok(!b.started().includes("arcd"), "arcd is started only for ARC");
  assert.ok(!b.msgs.some((m) => m.type === "error"), JSON.stringify(b.msgs.filter((m) => m.type === "error")));
  await b.stop();
});

test("dist bridge: ARC picked while arcd isn't running starts it once and connects when its socket appears", async (t) => {
  const dir = tmpDir(t);
  const core = new FakeCore({ coreId: "core-one", autoApprove: true });
  const port = await core.listen();
  t.after(() => core.close());
  fs.mkdirSync(path.join(dir, "xdg-state", "arc"), { recursive: true });
  fs.writeFileSync(path.join(dir, "xdg-state", "arc", "state.json"), JSON.stringify({ accountToken: "x", coreId: "core-arc" }));
  const b = runDist(t, dir);
  b.send({ type: "set_connection", mode: "manual", host: "127.0.0.1", port });
  await until("paired", b, () => b.msgs.some((m) => m.type === "status" && m.state === "paired"));
  await b.request({ type: "set_source", source: "arc" });
  assert.deepEqual([b.last("sources").active, b.last("status").state], ["arc", "starting"]);
  b.send({ type: "loom_cmd", payload: { cmd: "open", raise: true } });
  const arcd = fakeArcd(t, dir);
  await arcd.listen();
  await until("ARC up", b, () => b.last("status").state === "paired" && b.last("status").coreId === "core-arc");
  await until("open passed on", arcd, () => arcd.got.some((m) => m.cmd === "open"));
  // The started script writes its line on its own time; the socket here can be quicker.
  const starts = () => b.started().split("\n").filter((l) => l === "arcd").length;
  for (let i = 0; i < 100 && !starts(); i++) await new Promise((r) => setTimeout(r, 20));
  await b.stop();
  assert.equal(starts(), 1);
});

test("dist bridge: with no Roon around it moves on to ARC by itself, and off it after signing out", async (t) => {
  const dir = tmpDir(t);
  const arcd = fakeArcd(t, dir);
  await arcd.listen();
  const b = runDist(t, dir);
  b.send({ type: "set_connection", mode: "manual", host: "127.0.0.1", port: 9 });
  await b.request({ type: "set_source", source: "" });
  await until("ARC there", b, () => b.last("sources").arc);
  assert.equal(b.last("sources").active, "roon", "not at once: the Core may be starting");
  await until("moved on", b, () => b.last("sources").active === "arc", 13000);
  assert.equal(b.last("status").state, "paired");
  arcd.send({ event: "props", changes: { "arc:session": { state: "loggedOut" } } });
  await until("signed out", b, () => !b.last("sources").arc && b.last("sources").active === "roon");
  await b.stop();
});

function client(t, dir) {
  const saved = process.env.ARC_DAEMON_SOCKET;
  process.env.ARC_DAEMON_SOCKET = path.join(dir, "arcd.sock");
  const arc = new ArcClient();
  t.after(() => {
    arc.stop();
    if (saved === undefined) delete process.env.ARC_DAEMON_SOCKET;
    else process.env.ARC_DAEMON_SOCKET = saved;
  });
  return arc;
}

test("queue: one too big to come inline is asked for from the playing track on, once per change", async (t) => {
  const dir = tmpDir(t);
  const row = (i) => ({ id: String(i), title: `Track ${i}`, artist: "Ann", album: "Album", length: 100 });
  const info = (currentIndex) => ({ ...props().queueInfo, currentIndex, count: 320 });
  const arcd = fakeArcd(t, dir, { snapshot: { props: { ...props(), queueInfo: info(230) }, models: { queue: { count: 320, loading: false } } } });
  await arcd.listen();
  const asks = [];
  arcd.on("msg", (m) => {
    if (m.cmd !== "fetchRows") return;
    asks.push([m.start, m.count]);
    const count = Math.min(m.count, 250, 320 - m.start);
    arcd.send({ event: "modelRows", id: "queue", start: m.start, rows: Array.from({ length: count }, (_, i) => row(m.start + i)) });
  });
  const arc = client(t, dir);
  const next = () => new Promise((r) => arc.once("queue", r));
  arc.start();
  await new Promise((r) => arc.once("zones", r));
  let got = next();
  arc.subscribeQueue(50);
  let { items } = await got;
  assert.deepEqual([items.length, items[0].title, items[49].title], [50, "Track 230", "Track 279"]);
  // The end of the queue: only what is left.
  got = next();
  arcd.send({ event: "props", changes: { queueInfo: info(300) } });
  ({ items } = await got);
  assert.deepEqual([items.length, items[0].title, items[19].title], [20, "Track 300", "Track 319"]);
  // Another order: the old rows are gone.
  got = next();
  arcd.send({ event: "modelMeta", id: "queue", count: 260, reset: true });
  arcd.send({ event: "props", changes: { queueInfo: { ...info(0), count: 260 } } });
  ({ items } = await got);
  assert.deepEqual([items.length, items[0].title], [50, "Track 0"]);
  assert.deepEqual(asks, [[230, 50], [300, 20], [0, 50]]);
});

test("library: a row arcd announces in one of its two places only is asked for again", async (t) => {
  const dir = tmpDir(t);
  const arcd = fakeArcd(t, dir, { snapshot: { models: { queue: { count: 0, rows: [] }, albums: { count: 3, loading: false } } } });
  await arcd.listen();
  const arc = client(t, dir);
  const row = (n) => ({ key: `47:${n}`, oid: `47:${n}`, title: `Album ${n}`, artist: "Ann" });
  let asks = 0;
  arcd.on("msg", (m) => {
    if (m.cmd !== "fetchRows") return;
    if (asks++) return arcd.send({ event: "modelRows", id: "albums", start: 0, rows: [row(1), row(2), row(1)] });
    arcd.send({ event: "modelRows", id: "albums", start: 0, rows: [{}, {}, {}] });
    return arcd.send({ event: "modelRows", id: "albums", start: 1, rows: [row(2), row(1)] });
  });
  arc.start();
  await new Promise((r) => arc.once("zones", r));
  const browse = new ArcBrowse(arc);
  const home = await browse.browse("popout", { popAll: true });
  const albums = await browse.browse("popout", { itemKey: home.items.find((i) => i.title === "Albums").itemKey });
  assert.deepEqual(albums.items.map((i) => i.title), ["Album 1", "Album 2", "Album 1"]);
  assert.equal(asks, 2);
});

test("library: Play From Here starts the album at that track and goes back to it; a newer search wins", async (t) => {
  const dir = tmpDir(t);
  const calls = [];
  const arcd = fakeArcd(t, dir, {
    snapshot: { models: { albums: { count: 1, rows: [{ oid: "47:1", title: "Album", artist: "Ann" }] } } },
    onCall: (m) => {
      calls.push([m.method, m.args]);
      return m.method === "arc:fetchContainerTracks" ? { tracks: [1, 2].map((n) => ({ trackId: `50:${n}`, title: `T${n}`, trackNumber: n, album: { albumArtist: "Ann" } })) } : {};
    },
  });
  await arcd.listen();
  const arc = client(t, dir);
  arc.start();
  await new Promise((r) => arc.once("zones", r));
  const browse = new ArcBrowse(arc);
  const go = (from, title) => browse.browse("popout", { itemKey: from.items.find((i) => i.title === title).itemKey });
  const album = await go(await go(await browse.browse("popout", { popAll: true }), "Albums"), "Album");
  assert.deepEqual(album.items.map((i) => i.title), ["Play Album", "1. T1", "2. T2"]);
  const done = await go(await go(album, "2. T2"), "Play From Here");
  assert.deepEqual([done.action, done.breadcrumbs], ["none", ["Loom ARC", "Albums", "Album"]]);
  assert.deepEqual(calls.pop(), ["arc:playAlbum", { albumId: "47:1", index: 1, shuffle: false }]);

  // arcd keeps one search and answers both with the newest.
  const searches = [];
  arcd.on("msg", (m) => {
    if (m.cmd !== "search" || searches.push(m) < 2) return;
    for (const s of searches) arcd.send({ event: "searchResult", id: s.id, results: { terms: "ab", state: "done", albums: [{ oid: "47:1", title: "Album", artist: "Ann" }] } });
  });
  const [older, newer] = await Promise.all([browse.search("a"), browse.search("ab")]);
  assert.equal(older.superseded, true);
  assert.deepEqual(newer.groups.map((g) => [g.category, g.items[0].title]), [["Albums", "Album"]]);
});
