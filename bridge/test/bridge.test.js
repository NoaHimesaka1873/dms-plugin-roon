"use strict";

// Offline tests: a fake Core on 127.0.0.1 and a fake loomd on a temp socket; loomd is
// never launched. The tests that let the bridge start SOOD discovery run only inside a
// private network namespace (`npm run test:netns`), where multicast reaches nothing.
// Run with `npm test` (or `npm run test:netns` for all of them) in bridge/.

const childProcess = require("node:child_process");
// LoomClient starts loomd when its socket is missing; tests must never do that.
const realSpawn = childProcess.spawn;
childProcess.spawn = () => {
  throw new Error("tests must not launch loomd");
};

const test = require("node:test");
const assert = require("node:assert/strict");
const EventEmitter = require("node:events");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { FakeCore } = require("./fake-core");
const { RoonBridge } = require("../src/roon");
const { BrowseSessions } = require("../src/browse");
const { LoomClient, readLoomManualHost } = require("../src/loom");
const { hostExtensionId, hostDisplayName } = require("../src/identity");

// No test talks to the user's own loomd: the default socket is one that never exists.
const NO_LOOMD = path.join(os.tmpdir(), `dms-roon-test-no-loomd-${process.pid}`);
process.env.LOOM_DAEMON_SOCKET = NO_LOOMD;

const BRIDGE_DIR = path.join(__dirname, "..");
const DIST = path.join(BRIDGE_DIR, "..", "dist", "roon-bridge.cjs");
// Only a loopback interface: a private network namespace, safe for SOOD.
const PRIVATE_NET = Object.keys(os.networkInterfaces()).every((n) => n === "lo");
const NEEDS_NETNS = PRIVATE_NET ? false : "starts SOOD discovery: run `npm run test:netns`";

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dms-roon-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// Resolves with cond()'s value once it is truthy. cond is checked now and again on
// every event in `sources` ([emitter, event] pairs), never on a timer.
function until(what, ms, cond, sources) {
  return new Promise((resolve, reject) => {
    const off = [];
    const finish = (fn, v) => {
      clearTimeout(timer);
      off.forEach((f) => f());
      fn(v);
    };
    const check = () => {
      let v;
      try {
        v = cond();
      } catch (e) {
        return finish(reject, e);
      }
      if (v) finish(resolve, v);
    };
    const timer = setTimeout(() => finish(reject, new Error(`timed out waiting for ${what}`)), ms);
    for (const [em, ev] of sources) {
      em.on(ev, check);
      off.push(() => em.off(ev, check));
    }
    check();
  });
}

async function freePort() {
  const srv = net.createServer();
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const { port } = srv.address();
  await new Promise((r) => srv.close(r));
  return port;
}

function startBridge(t, { stateDir, port, extensionId = "codes.noa.dms-roon.test-host", manual = true, loomHost = "" }) {
  const statuses = [];
  const bridge = new RoonBridge({
    stateDir,
    extensionId,
    displayName: "DMS Roon (test-host)",
    displayVersion: "0",
    publisher: "test",
    email: "test@example.invalid",
    website: "",
    mode: manual ? "manual" : "discovery",
    host: manual ? `127.0.0.1:${port}` : "",
    port: 9330,
    loomHost,
    log: () => {},
  });
  bridge.on("status", (s) => statuses.push(s));
  bridge.start();
  t.after(() => bridge.stop());
  return { bridge, statuses };
}

const onStatus = (bridge) => [[bridge, "status"]];

// --- identity -------------------------------------------------------------------

test("extension id and name per host, with Loom's slug rules", () => {
  assert.equal(hostExtensionId("nanamori-chu-gorakubu"), "codes.noa.dms-roon.nanamori-chu-gorakubu");
  // 49 characters: cut to 32, then the trailing '-' goes.
  assert.equal(hostExtensionId("there-s-no-freaking-way-i-ll-be-your-lover-unless"), "codes.noa.dms-roon.there-s-no-freaking-way-i-ll-be");
  assert.equal(hostExtensionId("My_Host.local"), "codes.noa.dms-roon.my-host-local");
  // One '-' per UTF-16 unit, not collapsed (QString semantics in Loom).
  assert.equal(hostExtensionId("a😀b"), "codes.noa.dms-roon.a--b");
  assert.equal(hostExtensionId("Ünï"), "codes.noa.dms-roon.-n");
  assert.equal(hostExtensionId("host--"), "codes.noa.dms-roon.host");
  assert.equal(hostExtensionId(""), "codes.noa.dms-roon");
  assert.equal(hostDisplayName("there-s-no-freaking-way-i-ll-be-your-lover-unless"), "DMS Roon (there-s-no-freaking-way-i-ll-be-your-lover-unless)");
  assert.equal(hostDisplayName(""), "DMS Roon");
});

// --- pairing --------------------------------------------------------------------

test("pair before Registered: upstream node-roon-api throws, the vendored copy pairs", () => {
  const run = (lib) =>
    JSON.parse(
      childProcess
        .execFileSync(process.execPath, [path.join(__dirname, "pairing-order.js"), lib], { cwd: BRIDGE_DIR, timeout: 20000 })
        .toString()
        .trim()
    );
  const upstream = run("node_modules/node-roon-api");
  assert.equal(upstream.uncaught, "Cannot read properties of undefined (reading 'core_id')");
  // The throw also loses the Registered reply that came in the same read: never paired.
  assert.equal(upstream.paired, null);
  const vendored = run("vendor/node-roon-api");
  assert.deepEqual(vendored, { uncaught: null, paired: "fake-core-1" });
});

test("bridge reaches paired when the Core sends pair before Registered", async (t) => {
  const core = new FakeCore({ pairFirst: true });
  const port = await core.listen();
  t.after(() => core.close());
  const stateDir = tmpDir(t);
  const { bridge, statuses } = startBridge(t, { stateDir, port });
  await until("register", 3000, () => core.pending.length === 1, [[core, "request"]]);
  assert.equal(core.registrations[0].extension_id, "codes.noa.dms-roon.test-host");
  assert.equal(core.registrations[0].display_name, "DMS Roon (test-host)");
  assert.equal(core.registrations[0].token, undefined);
  core.approve();
  await until("paired", 2000, () => bridge.status.state === "paired", onStatus(bridge));
  assert.equal(bridge.status.coreId, "fake-core-1");
  assert.equal(bridge.roon.paired_core_id, "fake-core-1");
  assert.ok(statuses.some((s) => s.state === "discovering" && /^Connecting to 127\.0\.0\.1:\d+$/.test(s.message)));
  await until("zones", 1000, () => bridge.zones.size === 1, [[bridge, "zones"]]);
  const saved = JSON.parse(fs.readFileSync(path.join(stateDir, "roon-state.json"), "utf8"));
  assert.deepEqual(saved.extensions["codes.noa.dms-roon.test-host"].tokens, { "fake-core-1": "token-for-codes.noa.dms-roon.test-host" });
});

test("not approved: unauthorized after the grace period, named after this host's extension", async (t) => {
  const core = new FakeCore();
  const port = await core.listen();
  t.after(() => core.close());
  const { bridge } = startBridge(t, { stateDir: tmpDir(t), port });
  await until("unauthorized", 7000, () => bridge.status.state === "unauthorized", onStatus(bridge));
  assert.equal(bridge.status.message, 'Enable "DMS Roon (test-host)" in Roon → Settings → Extensions');
  core.approve();
  await until("paired", 2000, () => bridge.status.state === "paired", onStatus(bridge));
});

test("old shared-id state: its token stays with the old id, the per-host id registers without it", async (t) => {
  const stateDir = tmpDir(t);
  const file = path.join(stateDir, "roon-state.json");
  fs.writeFileSync(file, JSON.stringify({ tokens: { "fake-core-1": "old-shared-token" }, paired_core_id: "fake-core-1" }));
  const core = new FakeCore({ autoApprove: true });
  const port = await core.listen();
  t.after(() => core.close());

  const first = startBridge(t, { stateDir, port });
  await until("paired", 3000, () => first.bridge.status.state === "paired", onStatus(first.bridge));
  assert.equal(core.registrations[0].token, undefined);
  const saved = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual(saved.extensions["codes.noa.dms-roon"], { tokens: { "fake-core-1": "old-shared-token" }, paired_core_id: "fake-core-1" });
  assert.equal(saved.extensions["codes.noa.dms-roon.test-host"].tokens["fake-core-1"], "token-for-codes.noa.dms-roon.test-host");
  first.bridge.stop();

  // The same file under the old id (an empty host name, or --extension-id) still has its token.
  const legacy = startBridge(t, { stateDir, port, extensionId: "codes.noa.dms-roon" });
  await until("paired (legacy id)", 3000, () => legacy.bridge.status.state === "paired", onStatus(legacy.bridge));
  assert.equal(core.registrations[1].token, "old-shared-token");
});

// --- manual host ----------------------------------------------------------------

test("manual host that isn't up yet: says why, retries with backoff, pairs once the Core is there", async (t) => {
  const port = await freePort();
  const { bridge, statuses } = startBridge(t, { stateDir: tmpDir(t), port });
  const failures = () => statuses.filter((s) => s.state === "disconnected");
  await until("first failure", 3000, () => failures().length >= 1, onStatus(bridge));
  assert.equal(failures()[0].message, `Can't reach 127.0.0.1:${port} (connection refused). Retrying in 1\u00a0s.`);
  await until("second failure", 3000, () => failures().length >= 2, onStatus(bridge));
  assert.match(failures()[1].message, /Retrying in 2\u00a0s\.$/);

  const core = new FakeCore({ autoApprove: true });
  await core.listen(port);
  t.after(() => core.close());
  await until("paired after retry", 6000, () => bridge.status.state === "paired", onStatus(bridge));

  // The Core goes away: reported, and the bridge keeps trying from 1 s again.
  const before = statuses.length;
  for (const ws of core.sockets) ws.terminate();
  await until("lost", 2000, () => statuses.slice(before).some((s) => s.state === "disconnected" && s.message.startsWith("Lost the connection")), onStatus(bridge));
  await until("paired again", 4000, () => bridge.status.state === "paired", onStatus(bridge));
});

test("Loom's Core address with a pasted URL; manual host forms", async (t) => {
  const core = new FakeCore({ autoApprove: true });
  const port = await core.listen();
  t.after(() => core.close());
  const { bridge } = startBridge(t, { stateDir: tmpDir(t), port, manual: false, loomHost: `http://127.0.0.1:${port}/display/` });
  await until("paired via Loom's address", 3000, () => bridge.status.state === "paired", onStatus(bridge));
  assert.equal(bridge.status.host, "127.0.0.1");
  assert.equal(bridge.status.httpPort, port);
  // Manual mode's own host wins over Loom's; the same target means no reconnect.
  assert.equal(bridge.setConnection({ mode: "manual", host: `127.0.0.1:${port}`, port: 9330 }), false);
  assert.equal(bridge.setConnection({ mode: "manual", host: "[::1]", port }), true);
  assert.deepEqual([bridge._target().host, bridge._target().port], ["[::1]", port]);
  assert.equal(bridge.setConnection({ mode: "manual", host: "fe80::1", port }), true);
  assert.equal(bridge._target().host, "[fe80::1]");
});

test("discovery, then manual right away: SOOD fully stopped, discovery starts again later", { skip: NEEDS_NETNS }, async (t) => {
  const core = new FakeCore({ autoApprove: true });
  const port = await core.listen();
  t.after(() => core.close());
  const { bridge } = startBridge(t, { stateDir: tmpDir(t), port, manual: false });
  assert.equal(bridge.status.message, "Looking for Roon Server on the local network");
  // What DMS does right after hello: set_connection, inside SOOD's 200 ms socket setup.
  bridge.setConnection({ mode: "manual", host: "127.0.0.1", port });
  await until("paired", 3000, () => bridge.status.state === "paired", onStatus(bridge));
  // Past the 200 ms setup: no scan interval left behind, no interface timer.
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(bridge.roon.scanIntervalId, 0);
  assert.equal(bridge.roon._sood.interface_timer, 0);
  // Back to discovery: SOOD really starts again (upstream's start_discovery was a no-op here).
  bridge.setConnection({ mode: "discovery", host: "", port: 9330 });
  await until("discovering", 2000, () => bridge.status.state === "discovering" && bridge.status.message.startsWith("Looking"), onStatus(bridge));
  await new Promise((r) => setTimeout(r, 300));
  assert.notEqual(bridge.roon.scanIntervalId, 0);
  assert.notEqual(bridge.roon._sood.interface_timer, 0);
});

// --- search ---------------------------------------------------------------------

test("searches typed in a row: one at a time per session, older ones superseded, none fail", async (t) => {
  const core = new FakeCore({ autoApprove: true, delayMs: 20 });
  const port = await core.listen();
  t.after(() => core.close());
  const { bridge } = startBridge(t, { stateDir: tmpDir(t), port });
  await until("paired", 3000, () => bridge.status.state === "paired", onStatus(bridge));
  const browse = new BrowseSessions(bridge);

  // What the old code did: every search walked the same session at once.
  const unserialized = await Promise.allSettled(["a", "ab", "abc"].map((q) => browse._search(q, { limit: 3, key: "launcher" }, () => false)));
  assert.ok(
    unserialized.some((r) => r.status === "rejected" && /InvalidItemKey/.test(r.reason.message)),
    "concurrent walks on one session should break each other"
  );

  const results = await Promise.allSettled(["d", "da", "dan", "danc"].map((q) => browse.search(q, { limit: 3, key: "launcher" })));
  assert.deepEqual(
    results.map((r) => r.status),
    ["fulfilled", "fulfilled", "fulfilled", "fulfilled"]
  );
  const last = results[3].value;
  assert.equal(last.query, "danc");
  assert.equal(last.superseded, undefined);
  assert.deepEqual(
    last.groups.map((g) => g.category),
    ["Artists", "Albums", "Tracks", "Playlists"]
  );
  assert.equal(last.groups[1].items[0].title, "danc albums 1");
  assert.ok(results.slice(0, 3).every((r) => r.value.superseded === true));

  // A result of the shown search plays, also with another search queued behind it.
  const ref = last.groups[1].items[0].ref;
  const [played] = await Promise.all([browse.playRef(ref, "play_now", "z1"), browse.search("zzz", { key: "launcher" })]);
  assert.equal(played.ok, true);
  assert.equal(played.action, "Play Now");
});

// --- Loom ---------------------------------------------------------------------

// Emits "line" for every JSON line a client sends and "connection" per client.
function fakeLoomd(t, dir) {
  const ev = new EventEmitter();
  ev.sock = path.join(dir, "loomd.sock");
  ev.lines = [];
  ev.clients = [];
  const server = net.createServer((c) => {
    ev.clients.push(c);
    let buf = "";
    c.setEncoding("utf8");
    c.on("data", (d) => {
      buf += d;
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        ev.lines.push(JSON.parse(buf.slice(0, nl)));
        buf = buf.slice(nl + 1);
        ev.emit("line");
      }
    });
    ev.emit("connection");
  });
  ev.ready = new Promise((r) => server.listen(ev.sock, r));
  ev.send = (obj) => ev.clients.forEach((c) => c.write(JSON.stringify(obj) + "\n"));
  t.after(() => {
    ev.clients.forEach((c) => c.destroy());
    server.close();
  });
  return ev;
}

test("Loom client speaks loomd's IPC v1 mini subscription", async (t) => {
  const dir = tmpDir(t);
  const loomd = fakeLoomd(t, dir);
  await loomd.ready;
  process.env.LOOM_DAEMON_SOCKET = loomd.sock;
  const client = new LoomClient(() => {});
  const states = [];
  const results = [];
  client.on("state", (s) => states.push(s));
  client.on("searchResult", (r) => results.push(r));
  client.start();
  t.after(() => {
    client.stop();
    process.env.LOOM_DAEMON_SOCKET = NO_LOOMD;
  });
  const lines = [[loomd, "line"]];
  await until("hello", 2000, () => loomd.lines.length >= 1, lines);
  assert.deepEqual(loomd.lines[0], { v: 1, cmd: "hello", client: "dms-plugin-roon", role: "bridge", subscribe: "mini" });
  loomd.send({ v: 1, event: "hello", version: "0.1.0", protocol: 1 });
  loomd.send({ event: "state", zoneId: "z1", manualCoreHost: "100.64.0.7", internalLink: "connected", nowPlaying: { title: "t" }, signalPath: null, dsp: { supported: false } });
  await until("state", 2000, () => states.length === 1, [[client, "state"]]);
  assert.equal(states[0].manualCoreHost, "100.64.0.7");
  assert.ok(client.send({ cmd: "setZone", zoneId: "z2" }));
  assert.ok(client.send({ cmd: "search", id: 3, query: "abc" }));
  await until("commands", 2000, () => loomd.lines.length >= 3, lines);
  assert.deepEqual(loomd.lines.slice(1), [
    { cmd: "setZone", zoneId: "z2" },
    { cmd: "search", id: 3, query: "abc" },
  ]);
  loomd.send({ event: "searchResult", id: 3, results: { terms: "abc", state: "done", albums: [] } });
  await until("searchResult", 2000, () => results.length === 1, [[client, "searchResult"]]);
  assert.equal(results[0].results.terms, "abc");
});

test("Loom's Core address: Loom.conf, else the DuxRoon.conf loomd would migrate", (t) => {
  const dir = tmpDir(t);
  const saved = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = dir;
  t.after(() => (saved === undefined ? delete process.env.XDG_CONFIG_HOME : (process.env.XDG_CONFIG_HOME = saved)));
  const conf = path.join(dir, "noa.codes");
  fs.mkdirSync(conf);
  assert.equal(readLoomManualHost(), "");
  fs.writeFileSync(path.join(conf, "DuxRoon.conf"), "[core]\nmanualHost=100.64.0.9\n");
  assert.equal(readLoomManualHost(), "100.64.0.9");
  fs.writeFileSync(path.join(conf, "Loom.conf"), "[General]\nmanualHost=nope\n\n[core]\nuniqueId=abc\n");
  assert.equal(readLoomManualHost(), "");
  fs.writeFileSync(path.join(conf, "Loom.conf"), '[core]\nuniqueId=abc\nmanualHost="core.tail1234.ts.net"\n');
  assert.equal(readLoomManualHost(), "core.tail1234.ts.net");
});

// --- the bundled bridge, end to end -------------------------------------------------

// Runs dist/roon-bridge.cjs with a fake loomd and a temp config. Returns the process,
// its messages (and an emitter that fires "msg" for each) and send().
function runDist(t, dir, args, loomd) {
  // If the fake loomd were gone, the bridge would launch loomd: a stand-in comes first on PATH.
  fs.mkdirSync(path.join(dir, "bin"), { recursive: true });
  fs.writeFileSync(path.join(dir, "bin", "loomd"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const proc = realSpawn(process.execPath, ["--no-deprecation", DIST, "--state-dir", path.join(dir, "state"), "--cache-dir", path.join(dir, "cache"), ...args], {
    env: {
      ...process.env,
      PATH: `${path.join(dir, "bin")}:${process.env.PATH}`,
      LOOM_DAEMON_SOCKET: loomd.sock,
      XDG_CONFIG_HOME: path.join(dir, "config"),
      XDG_CACHE_HOME: path.join(dir, "cache"),
    },
    stdio: ["pipe", "pipe", "inherit"],
  });
  t.after(() => proc.kill());
  const out = new EventEmitter();
  const msgs = [];
  let buf = "";
  proc.stdout.on("data", (d) => {
    buf += d;
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      msgs.push(JSON.parse(buf.slice(0, nl)));
      buf = buf.slice(nl + 1);
      out.emit("msg");
    }
  });
  const send = (m) => proc.stdin.write(JSON.stringify(m) + "\n");
  const stop = async () => {
    send({ type: "shutdown" });
    await new Promise((r) => proc.on("exit", r));
  };
  return { proc, msgs, out, send, stop };
}

test("dist bridge: hello names the extension, follows Loom's Core address, searches", async (t) => {
  const dir = tmpDir(t);
  const core1 = new FakeCore({ coreId: "core-one", autoApprove: true });
  const core2 = new FakeCore({ coreId: "core-two", autoApprove: true });
  const port1 = await core1.listen();
  const port2 = await core2.listen();
  t.after(() => core1.close());
  t.after(() => core2.close());
  const loomd = fakeLoomd(t, dir);
  await loomd.ready;
  fs.mkdirSync(path.join(dir, "config", "noa.codes"), { recursive: true });
  fs.writeFileSync(path.join(dir, "config", "noa.codes", "Loom.conf"), `[core]\nmanualHost=127.0.0.1:${port1}\n`);
  // Without Loom's address the bridge would fall back to SOOD discovery: make sure it's read.
  const savedConfig = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = path.join(dir, "config");
  assert.equal(readLoomManualHost(), `127.0.0.1:${port1}`);
  if (savedConfig === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = savedConfig;

  const b = runDist(t, dir, [], loomd);
  const msg = [[b.out, "msg"]];
  const hello = await until("hello", 5000, () => b.msgs.find((m) => m.type === "hello"), msg);
  assert.equal(hello.extensionId, hostExtensionId(os.hostname()));
  assert.equal(hello.extensionName, hostDisplayName(os.hostname()));
  await until("paired with core one", 5000, () => b.msgs.some((m) => m.type === "status" && m.state === "paired" && m.coreId === "core-one"), msg);
  assert.equal(core1.registrations[0].extension_id, hostExtensionId(os.hostname()));
  assert.ok(b.msgs.some((m) => m.type === "status" && m.message === `Connecting to 127.0.0.1:${port1} (the Core address set in Loom)`));

  // What the QML sends at startup: discovery mode, no manual host. Loom's address keeps it off SOOD.
  b.send({ type: "set_connection", id: 1, mode: "discovery", host: "", port: 9330 });
  const r1 = await until("set_connection reply", 3000, () => b.msgs.find((m) => m.type === "reply" && m.id === 1), msg);
  assert.deepEqual(r1.data, { restarted: false });

  // loomd reports a new manualCoreHost: the bridge moves over.
  await until("bridge on loomd", 3000, () => loomd.clients.length === 1, [[loomd, "connection"]]);
  loomd.send({ event: "state", zoneId: "", manualCoreHost: `127.0.0.1:${port2}`, nowPlaying: {}, dsp: {} });
  await until("paired with core two", 5000, () => b.msgs.some((m) => m.type === "status" && m.state === "paired" && m.coreId === "core-two"), msg);
  assert.ok(b.msgs.some((m) => m.type === "loom_state" && m.connected === true));

  for (let i = 0; i < 3; i++) b.send({ type: "search", id: 10 + i, session: "launcher", query: "q" + "x".repeat(i), limit: 2 });
  const replies = await until("search replies", 5000, () => {
    const r = b.msgs.filter((m) => m.type === "reply" && m.id >= 10);
    return r.length === 3 ? r : null;
  }, msg);
  assert.ok(replies.every((r) => r.ok), JSON.stringify(replies.filter((r) => !r.ok)));
  const final = replies.find((r) => r.id === 12).data;
  assert.equal(final.query, "qxx");
  assert.equal(final.groups.length, 4);
  assert.ok(!b.msgs.some((m) => m.type === "error"), JSON.stringify(b.msgs.filter((m) => m.type === "error")));
  await b.stop();
});

test("dist bridge as DMS starts it: --display-zone, discovery, then set_connection manual", { skip: NEEDS_NETNS }, async (t) => {
  const dir = tmpDir(t);
  const core1 = new FakeCore({ coreId: "core-one", autoApprove: true });
  const core2 = new FakeCore({ coreId: "core-two", autoApprove: true });
  const port1 = await core1.listen();
  const port2 = await core2.listen();
  t.after(() => core1.close());
  t.after(() => core2.close());
  const loomd = fakeLoomd(t, dir);
  await loomd.ready;
  const id = hostExtensionId(os.hostname());

  const b = runDist(t, dir, ["--display-zone"], loomd);
  const msg = [[b.out, "msg"]];
  await until("discovering", 5000, () => b.msgs.some((m) => m.type === "status" && m.state === "discovering" && m.message === "Looking for Roon Server on the local network"), msg);
  b.send({ type: "set_connection", id: 1, mode: "manual", host: "127.0.0.1", port: port1 });
  await until("paired with core one", 5000, () => b.msgs.some((m) => m.type === "status" && m.state === "paired" && m.coreId === "core-one"), msg);
  // The display connection follows the main one: registered, zones subscribed on both.
  const both = (core) => core.zoneSubscribers.includes(id) && core.zoneSubscribers.includes("com.roonlabs.display_zone");
  await until("both connections on core one", 3000, () => both(core1), [[core1, "request"]]);

  // Another Core: main and display connection both move and pair there.
  b.send({ type: "set_connection", id: 2, mode: "manual", host: `127.0.0.1:${port2}`, port: 9330 });
  await until("paired with core two", 5000, () => b.msgs.some((m) => m.type === "status" && m.state === "paired" && m.coreId === "core-two"), msg);
  await until("both connections on core two", 3000, () => both(core2), [[core2, "request"]]);
  assert.ok(!b.msgs.some((m) => m.type === "error"), JSON.stringify(b.msgs.filter((m) => m.type === "error")));
  await b.stop();
});
