"use strict";

const { names } = require("./arc");
const { BrowseSessions } = require("./browse");

const SEARCH_TIMEOUT_MS = 15000;

// The library home. Each is a list Loom ARC keeps itself, in the order (and with the filter) its own window shows.
const SECTIONS = [
  { title: "Playlists", model: "playlists", kind: "playlist" },
  { title: "Albums", model: "albums", kind: "album" },
  { title: "Artists", model: "artists", kind: "artist" },
  { title: "Tracks", model: "library:tracks", kind: "track" },
  { title: "Composers", model: "library:composers", kind: "composer" },
  { title: "Compositions", model: "library:works", kind: "work" },
  { title: "Listen Later", model: "list:listenlater", kind: "" },
];

// Loom's search view, as Roon names the categories.
const SEARCH_GROUPS = [
  ["albums", "Albums", "album"],
  ["artists", "Artists", "artist"],
  ["tracks", "Tracks", "track"],
  ["playlists", "Playlists", "playlist"],
  ["composers", "Composers", "composer"],
  ["works", "Compositions", "work"],
  ["stations", "Live Radio", "station"],
];

const ALBUM_GROUPS = { mainAlbums: "Main Albums", otherAlbums: "Singles & EPs", appearanceAlbums: "Appearances", compilations: "Compilations" };

const MODES = {
  play_now: "Play Now",
  play_from_here: "Play From Here",
  shuffle: "Shuffle",
  add_next: "Add Next",
  queue: "Queue",
  start_radio: "Start Radio",
};

// What each kind can do, in Roon's order.
const CAN = {
  album: ["play_now", "shuffle", "add_next", "queue", "start_radio"],
  playlist: ["play_now", "shuffle", "add_next", "queue"],
  track: ["play_now", "add_next", "queue", "start_radio"],
  artist: ["play_now", "start_radio"],
  composer: ["play_now"],
  work: ["play_now"],
  station: ["play_now"],
};

const RADIO = { album: "albumRadio", track: "trackRadio", artist: "artistRadio" };
const OPENS = new Set(["album", "playlist", "artist"]);

// arcd's image keys (Rows.cpp): base64url of what follows /image/ in the Core's URL.
function imageKey(uri) {
  const s = String(uri || "");
  const at = s.indexOf("/image/");
  if (at >= 0 && s.includes("__ROON_IMAGE_SIZE")) return Buffer.from(s.slice(at + 7)).toString("base64url");
  return s.startsWith("https://") ? s : "";
}

const performers = (track) =>
  names((Array.isArray(track.credits) ? track.credits : []).filter((c) => c && c.type === "MainPerformer").map((c) => c.artist));

// The library of Loom ARC with BrowseSessions' interface: levels of items per session, items named by keys. arcd has
// plain lists instead of a browse service, so the levels are kept here. Nothing here opens a page in arcd (openAlbum and
// the like), because an open Loom ARC window would follow.
class ArcBrowse {
  constructor(arc) {
    this.arc = arc;
    this.sessions = new Map();
    this.refs = new Map();
    this.seq = 0;
    this.searchSeq = 0;
    this.newest = new Map(); // session -> its newest search
    this.searches = new Map(); // request id -> {resolve, reject, timer}
    arc.on("searchResult", (m) => {
      const s = this.searches.get(m.id);
      if (!s) return;
      this.searches.delete(m.id);
      clearTimeout(s.timer);
      s.resolve(m.results || {});
    });
  }

  clear() {
    this.sessions.clear();
    this.refs.clear();
  }

  reset(key) {
    this.sessions.delete(key);
  }

  // --- nodes: {title, subtitle, image, hint, kind, oid, open?, run?} -------------

  _row(row, kind) {
    const k = kind || row.kind;
    const artist = names(row.artists).join(", ");
    const subtitle = k === "album" ? row.artist : k === "track" ? row.artist || artist : row.subtitle;
    return this._node(k, row.oid || row.key, row.title || row.name, subtitle, row.image, { available: row.available !== false });
  }

  _node(kind, oid, title, subtitle, image, more = {}) {
    const node = { kind, oid, title: title || "", subtitle: subtitle || "", image: image || "", ...more };
    node.hint = OPENS.has(kind) ? "list" : "action_list";
    if (more.available === false) {
      node.hint = null;
      node.subtitle = "Unavailable";
      node.kind = "";
    }
    return node;
  }

  _action(node, mode) {
    return { title: MODES[mode], hint: "action", run: () => this._play(node, mode) };
  }

  // An item that offers a node's actions, as Roon's "Play Album".
  _playItem(node) {
    const what = { album: "Play Album", playlist: "Play Playlist", artist: "Play Artist" }[node.kind];
    return { ...node, title: what, subtitle: "", hint: "action_list", actions: true };
  }

  // --- levels: {title, subtitle, image, items(offset, count) -> {items, count}} ---

  _fixed(title, items, more = {}) {
    return { title, subtitle: "", image: "", ...more, items: async (offset, count) => ({ items: items.slice(offset, offset + count), count: items.length }) };
  }

  _home() {
    return this._fixed("Loom ARC", SECTIONS.map((s) => ({ title: s.title, hint: "list", section: s })));
  }

  async _level(node) {
    if (node.section) {
      const { title, model, kind } = node.section;
      return {
        title,
        subtitle: "",
        image: "",
        items: async (offset, count) => {
          const r = await this.arc.rows(model, offset, count);
          return { items: r.rows.map((row) => this._row(row, kind)), count: r.count };
        },
      };
    }
    if (node.actions || !OPENS.has(node.kind)) {
      const modes = CAN[node.kind].slice();
      if (node.container) modes.splice(1, 0, "play_from_here");
      return this._fixed(node.name || node.title, modes.map((m) => this._action(node, m)), { subtitle: node.subtitle, image: node.image });
    }
    const more = { subtitle: node.subtitle, image: node.image };
    const play = this._playItem({ ...node, name: node.title });
    if (node.kind === "artist") {
      const r = await this.arc.call("arc:browse", { list: "artist/albums", artistId: node.oid });
      const items = [play];
      for (const g of r.groups || []) {
        const albums = (g.items || [])
          .map((i) => (r.objects || {})[i.albumId])
          .filter(Boolean)
          .map((a) => this._node("album", a.albumId, a.title, a.albumArtist, imageKey(a.imageUri)));
        if (albums.length) items.push({ title: ALBUM_GROUPS[g.type] || g.collaboratorName || "Albums", hint: "header" }, ...albums);
      }
      return this._fixed(node.title, items, more);
    }
    const { tracks } = await this.arc.call("arc:fetchContainerTracks", { type: node.kind, id: node.oid });
    const items = tracks.map((t, index) => {
      const album = t.album || {};
      const title = node.kind === "album" && t.trackNumber > 0 ? `${t.trackNumber}. ${t.title}` : t.title;
      return this._node("track", t.trackId, title, performers(t).join(", ") || album.albumArtist, imageKey(album.imageUri || t.discImageUri), {
        available: t.isAvailableForPlayback !== false,
        container: { kind: node.kind, oid: node.oid, index },
      });
    });
    return this._fixed(node.title, [play, ...items], more);
  }

  // --- playing ----------------------------------------------------------------

  async _play(node, mode = "play_now") {
    const { kind, oid } = node;
    if (!kind || !CAN[kind]) throw new Error("Nothing playable here");
    if (!CAN[kind].includes(mode) && !(mode === "play_from_here" && node.container)) throw new Error(`ARC can't do "${MODES[mode] || mode}" here`);
    const container = (type, id, more) => this.arc.call(type === "album" ? "arc:playAlbum" : "arc:playPlaylist", { [`${type}Id`]: id, index: 0, shuffle: false, ...more });
    if (mode === "start_radio") await this.arc.call("arc:startRadio", { type: RADIO[kind], objectId: oid });
    else if (mode === "play_from_here") await container(node.container.kind, node.container.oid, { index: node.container.index });
    else if (mode === "shuffle") await container(kind, oid, { shuffle: true });
    else if (mode === "add_next" || mode === "queue") {
      const at = mode === "queue" ? "end" : "next";
      if (kind === "track") await this.arc.call("arc:queueTracks", { trackIds: [oid], mode: at });
      else await this.arc.call("arc:queueContainer", { type: kind, id: oid, mode: at });
    } else await this.arc.call("activateRow", { kind, oid });
    return { ok: true, message: MODES[mode], action: MODES[mode] };
  }

  // --- sessions ---------------------------------------------------------------

  _session(key) {
    let s = this.sessions.get(key);
    if (!s) {
      s = { stack: [] };
      this.sessions.set(key, s);
    }
    return s;
  }

  _public(node, key) {
    return {
      title: node.title,
      subtitle: node.subtitle || "",
      imageKey: node.image || "",
      artUrl: this.arc.artUrl(node.image, 128),
      itemKey: key || "",
      hint: node.hint || null,
      inputPrompt: null,
    };
  }

  async _page(level, offset, count) {
    const page = await level.items(offset, count);
    if (!offset) level.keys = new Map();
    level.count = page.count;
    return page.items.map((node) => {
      const key = node.hint && node.hint !== "header" ? `arc${++this.seq}` : "";
      if (key) level.keys.set(key, node);
      return this._public(node, key);
    });
  }

  _list(s) {
    const level = s.stack[s.stack.length - 1];
    return {
      title: level.title,
      subtitle: level.subtitle || "",
      count: level.count || 0,
      level: s.stack.length - 1,
      hint: null,
      imageKey: level.image || "",
      artUrl: this.arc.artUrl(level.image, 256),
    };
  }

  async _show(s, hierarchy, count = 100) {
    const level = s.stack[s.stack.length - 1];
    const items = await this._page(level, 0, count);
    return { action: "list", message: "", isError: false, item: null, list: this._list(s), items, offset: 0, breadcrumbs: s.stack.map((l) => l.title), hierarchy: hierarchy || "browse" };
  }

  _find(s, itemKey) {
    for (let i = s.stack.length - 1; i >= 0; i--) {
      const node = s.stack[i].keys && s.stack[i].keys.get(itemKey);
      if (node) return { node, at: i };
    }
    throw new Error("This list has changed, open it again");
  }

  async browse(key, { hierarchy, itemKey, input, popAll, popLevels, count } = {}) {
    const s = this._session(key);
    if (hierarchy === "search" && input) {
      const level = await this._searchLevel(String(input));
      s.stack = [this._home(), level];
      return this._show(s, "search", count);
    }
    if (popAll || !s.stack.length) s.stack = [this._home()];
    if (popLevels) s.stack.splice(Math.max(1, s.stack.length - Number(popLevels)));
    if (itemKey) {
      const { node, at } = this._find(s, itemKey);
      if (node.run) {
        await node.run();
        s.stack.splice(Math.max(1, at)); // back to the list the actions were opened from
        return { action: "none", message: "", isError: false, item: null, list: null, items: [], offset: 0, breadcrumbs: s.stack.map((l) => l.title), hierarchy: "browse" };
      }
      const level = await this._level(node);
      s.stack.splice(at + 1);
      s.stack.push(level);
    }
    return this._show(s, hierarchy, count);
  }

  async load(key, { offset = 0, count = 100 } = {}) {
    const s = this._session(key);
    if (!s.stack.length) s.stack = [this._home()];
    const items = await this._page(s.stack[s.stack.length - 1], Number(offset) || 0, Number(count) || 100);
    return { items, offset: Number(offset) || 0, list: this._list(s), breadcrumbs: s.stack.map((l) => l.title) };
  }

  playItem(key, itemKey, mode) {
    return this._play(this._find(this._session(key), itemKey).node, mode);
  }

  // --- search -----------------------------------------------------------------

  // [[category, nodes]], or null when a newer search has replaced this one (arcd keeps one).
  async _results(query) {
    const id = `lib${++this.searchSeq}`;
    const view = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.searches.delete(id);
        reject(new Error("Loom ARC didn't answer"));
      }, SEARCH_TIMEOUT_MS);
      this.searches.set(id, { resolve, timer });
      if (!this.arc.send({ cmd: "search", id, query })) {
        clearTimeout(timer);
        this.searches.delete(id);
        reject(new Error("Loom ARC isn't running"));
      }
    });
    if (view.terms !== query.trim()) return null;
    if (view.state === "error") throw new Error("The search failed");
    return SEARCH_GROUPS.map(([list, title, kind]) => [title, (view[list] || []).map((row) => this._row(row, kind))]).filter(([, nodes]) => nodes.length);
  }

  async _searchLevel(query) {
    const groups = (await this._results(query)) || [];
    return this._fixed(`"${query}"`, groups.flatMap(([title, nodes]) => [{ title, hint: "header" }, ...nodes]));
  }

  async search(query, { category = "", limit = 10, key = "launcher" } = {}) {
    const seq = (this.newest.get(key) || 0) + 1;
    this.newest.set(key, seq);
    const found = await this._results(query);
    if (!found || this.newest.get(key) !== seq) return { query, groups: [], superseded: true };
    this.refs.clear();
    const groups = found
      .filter(([title]) => BrowseSessions.categoryMatches(title, category))
      .map(([title, nodes]) => ({
        category: title,
        items: nodes.slice(0, limit).map((node) => {
          const ref = `arc${++this.seq}`;
          this.refs.set(ref, node);
          return { ref, ...this._public(node, ref) };
        }),
      }));
    return { query, groups };
  }

  _ref(ref) {
    const node = this.refs.get(String(ref));
    if (!node) throw new Error("unknown search result (search again)");
    return node;
  }

  async playRef(ref, mode) {
    return this._play(this._ref(ref), mode);
  }

  async openRef(ref, { key = "popout" } = {}) {
    const level = await this._level(this._ref(ref));
    const s = this._session(key);
    s.stack = [this._home(), level];
    return this._show(s);
  }
}

module.exports = { ArcBrowse };
