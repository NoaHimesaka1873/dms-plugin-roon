"use strict";

// A fake Roon Core for the bridge's offline tests: the extension API (MOO/1 over a
// WebSocket) on 127.0.0.1 only. It never talks to anything else.
//
//  - registry:1/info and registry:1/register. register waits for approve() unless
//    autoApprove; with pairFirst the Core asks pairing:1/pair before it answers
//    "Registered", the order that broke upstream node-roon-api.
//  - transport:2/subscribe_zones answers one zone.
//  - browse:1/browse and load keep one stack of levels per multi_session_key like
//    Roon does: item keys belong to the level they were listed on, and using one
//    after that level was popped or replaced answers "InvalidItemKey". Every reply
//    comes after `delayMs`, so requests from two callers can interleave.
//  - "Registered" lists the services the extension asked for, like the Core.
// Emits "request" (name, body) for every request the extension sends.

const EventEmitter = require("node:events");
const { WebSocketServer } = require("ws");

function encode(verb, name, requestId, body) {
  let header = `MOO/1 ${verb} ${name}\nRequest-Id: ${requestId}\n`;
  if (body === undefined) return Buffer.from(header + "\n");
  const json = Buffer.from(JSON.stringify(body));
  header += `Content-Length: ${json.length}\nContent-Type: application/json\n`;
  return Buffer.concat([Buffer.from(header + "\n"), json]);
}

function decode(buf) {
  const text = buf.toString("utf8");
  const end = text.indexOf("\n\n");
  const lines = text.slice(0, end).split("\n");
  const first = lines[0].match(/^MOO\/1 ([A-Z]+) (.*)$/);
  const msg = { verb: first[1], name: first[2], headers: {}, body: undefined };
  for (const l of lines.slice(1)) {
    const m = l.match(/^([^:]+): *(.*)$/);
    if (m) msg.headers[m[1]] = m[2];
  }
  msg.requestId = msg.headers["Request-Id"];
  if (msg.headers["Content-Length"]) msg.body = JSON.parse(text.slice(end + 2));
  return msg;
}

const CATEGORIES = ["Artists", "Albums", "Tracks", "Playlists"];

const SERVICES = ["com.roonlabs.transport:2", "com.roonlabs.browse:1", "com.roonlabs.image:1"];

class FakeCore extends EventEmitter {
  constructor({ coreId = "fake-core-1", name = "Fake Core", pairFirst = false, autoApprove = false, delayMs = 15 } = {}) {
    super();
    this.coreId = coreId;
    this.name = name;
    this.pairFirst = pairFirst;
    this.autoApprove = autoApprove;
    this.delayMs = delayMs;
    this.registrations = []; // register bodies, in order
    this.requests = []; // every request name the extension sent
    this.zoneSubscribers = []; // extension id of each subscribe_zones
    this.pending = []; // registers waiting for approve()
    this.sockets = new Set();
    this.sessions = new Map(); // multi_session_key -> { gen, stack: [{ title, items }] }
    this.keySeq = 0;
  }

  listen(port = 0) {
    return new Promise((resolve) => {
      this.wss = new WebSocketServer({ host: "127.0.0.1", port, path: "/api" }, () => {
        this.port = this.wss.address().port;
        resolve(this.port);
      });
      this.wss.on("connection", (ws) => this._onConnection(ws));
    });
  }

  close() {
    for (const ws of this.sockets) ws.terminate();
    return new Promise((resolve) => (this.wss ? this.wss.close(() => resolve()) : resolve()));
  }

  // Answer the registers that are waiting (what Enable in Roon, or loomd's auto-approve, does).
  approve() {
    const waiting = this.pending.splice(0);
    for (const p of waiting) this._registered(p.ws, p.requestId, p.reg);
  }

  _onConnection(ws) {
    this.sockets.add(ws);
    ws.coreReqId = 1000;
    ws.on("close", () => this.sockets.delete(ws));
    ws.on("message", (data) => {
      const msg = decode(Buffer.from(data));
      if (msg.verb !== "REQUEST") return; // replies to the Core's own requests
      this.requests.push(msg.name);
      this._onRequest(ws, msg);
      this.emit("request", msg.name, msg.body);
    });
  }

  _send(ws, verb, name, requestId, body) {
    if (ws.readyState === ws.OPEN) ws.send(encode(verb, name, requestId, body));
  }

  _later(fn) {
    setTimeout(fn, this.delayMs);
  }

  _registered(ws, requestId, reg) {
    if (this.pairFirst) this._send(ws, "REQUEST", "com.roonlabs.pairing:1/pair", ws.coreReqId++, {});
    const wanted = [...(reg.required_services || []), ...(reg.optional_services || [])];
    this._send(ws, "CONTINUE", "Registered", requestId, {
      core_id: this.coreId,
      display_name: this.name,
      display_version: "2.0 (fake)",
      token: `token-for-${reg.extension_id}`,
      provided_services: SERVICES.filter((svc) => wanted.includes(svc)),
      http_port: this.port,
    });
  }

  _onRequest(ws, msg) {
    const { name, requestId, body } = msg;
    switch (name) {
      case "com.roonlabs.registry:1/info":
        this._send(ws, "COMPLETE", "Success", requestId, { core_id: this.coreId, display_name: this.name, display_version: "2.0 (fake)" });
        return;
      case "com.roonlabs.registry:1/register":
        this.registrations.push(body);
        ws.extensionId = body && body.extension_id;
        if (this.autoApprove) this._registered(ws, requestId, body);
        else this.pending.push({ ws, requestId, reg: body });
        return;
      case "com.roonlabs.transport:2/subscribe_zones":
        this.zoneSubscribers.push(ws.extensionId);
        this._send(ws, "CONTINUE", "Subscribed", requestId, {
          zones: [{ zone_id: "z1", display_name: "Fake Zone", state: "stopped", outputs: [{ output_id: "o1", zone_id: "z1", display_name: "Fake Output" }] }],
        });
        return;
      case "com.roonlabs.browse:1/browse":
        this._later(() => this._browse(ws, requestId, body || {}));
        return;
      case "com.roonlabs.browse:1/load":
        this._later(() => this._load(ws, requestId, body || {}));
        return;
      default:
        this._send(ws, "COMPLETE", "Success", requestId, {});
    }
  }

  _session(key) {
    let s = this.sessions.get(key);
    if (!s) {
      s = { stack: [{ title: "Explore", items: [] }] };
      this.sessions.set(key, s);
    }
    return s;
  }

  _items(titles, hint) {
    return titles.map((title) => ({ title, item_key: `k${++this.keySeq}`, hint }));
  }

  _list(s) {
    const top = s.stack[s.stack.length - 1];
    return { title: top.title, count: top.items.length, level: s.stack.length - 1 };
  }

  _browse(ws, requestId, b) {
    const s = this._session(b.multi_session_key || "");
    if (b.pop_all) s.stack = [{ title: "Explore", items: [] }];
    if (b.pop_levels) s.stack.splice(Math.max(1, s.stack.length - Number(b.pop_levels)));
    if (b.hierarchy === "search" && b.input != null) {
      // A new search replaces the level and every key listed before.
      s.stack = [{ title: `Search: ${b.input}`, query: b.input, items: this._items(CATEGORIES, "list") }];
    } else if (b.item_key) {
      const top = s.stack[s.stack.length - 1];
      const item = top.items.find((i) => i.item_key === b.item_key);
      if (!item) {
        this._send(ws, "COMPLETE", "InvalidItemKey", requestId, {});
        return;
      }
      if (item.hint === "list") {
        const q = s.stack[0].query || "";
        s.stack.push({ title: item.title, items: this._items([1, 2, 3].map((n) => `${q} ${item.title.toLowerCase()} ${n}`), "action_list") });
      } else if (item.hint === "action_list") {
        s.stack.push({ title: item.title, items: this._items(["Play Now", "Add Next", "Queue"], "action") });
      } else {
        this._send(ws, "COMPLETE", "Success", requestId, { action: "none" });
        return;
      }
    }
    this._send(ws, "COMPLETE", "Success", requestId, { action: "list", list: this._list(s) });
  }

  _load(ws, requestId, b) {
    const s = this._session(b.multi_session_key || "");
    const top = s.stack[s.stack.length - 1];
    const offset = Number(b.offset) || 0;
    const count = Number(b.count) || 100;
    this._send(ws, "COMPLETE", "Success", requestId, { items: top.items.slice(offset, offset + count), offset, list: this._list(s) });
  }
}

module.exports = { FakeCore, encode, decode };
