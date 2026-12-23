pragma Singleton
pragma ComponentBehavior: Bound

import QtQuick
import Quickshell
import Quickshell.Io
import qs.Common
import qs.Services

// Plugin-local singleton shared by every Roon surface. Owns the Node bridge
// process (dist/roon-bridge.cjs), mirrors its state reactively and exposes
// the commands the UI calls. Speaks newline-delimited JSON over stdio.
Singleton {
    id: root

    readonly property string pluginId: "roon"

    // --- source -----------------------------------------------------------------
    // What the plugin shows: "roon" (the Core, through the extension API) or "arc" (Loom ARC's daemon arcd on this
    // machine). The bridge decides from the user's choice and from what is there, see bridge/src/source.js.
    property string source: "roon"
    property bool roonReady: false
    property bool arcReady: false
    readonly property bool bothSources: roonReady && arcReady
    readonly property bool arcMode: source === "arc"
    readonly property string sourceName: arcMode ? "ARC" : "Roon"
    // The Roon zone to go back to after a look at ARC.
    property string _roonZoneId: ""

    // Roon desktop app via Bottles: "flatpak" | "native" | "none"
    property string bottlesKind: "none"
    property bool roonInstalled: false
    // Loom, the native Roon remote (github.com/noas-slopware/loom): its backend
    // `loomd` (package loomd) on PATH.
    property bool loomInstalled: false
    // Its ARC counterpart: `arcd` (package arcd) on PATH.
    property bool arcInstalled: false
    // Live IPC state from loomd (via bridge/src/loom.js).
    property bool loomConnected: false
    property string loomZoneId: ""
    property var loomNowPlaying: ({})
    property var loomSignalPath: ({})
    property var loomDsp: ({})
    property var loomSearchResults: ({})
    property int _loomSearchId: 0
    signal loomSearchReady()
    // Which app "Open" uses: "auto" prefers Loom, then Roon in Bottles.
    // "duxroon" is the value settings saved before Loom's rename.
    readonly property string appChoice: {
        const v = String(setting("roonAppChoice", "auto") || "auto");
        return v === "duxroon" ? "loom" : v;
    }
    // ARC has one app here, Loom ARC.
    readonly property bool useLoom: arcMode ? arcInstalled : loomInstalled && (appChoice === "auto" || appChoice === "loom")
    readonly property bool roonAppAvailable: useLoom || (!arcMode && roonInstalled && appChoice !== "loom")
    readonly property string appName: arcMode ? "Loom ARC" : (useLoom ? "Loom" : "Roon")
    readonly property string defaultAppCommand: bottlesKind === "native" ? "bottles-cli run -p Roon -b Roon" : "flatpak run --command=bottles-cli com.usebottles.bottles run -p Roon -b Roon"

    // --- wiring ---------------------------------------------------------------
    property string pluginDir: ""
    property string stateDir: ""
    property int attachCount: 0
    property bool wantRunning: false
    property bool _stopping: false
    property bool _restartRequested: false
    property int _restartDelay: 1000
    property int _nextId: 1
    property var _pending: ({})
    property var settings: ({})

    // --- bridge / connection --------------------------------------------------
    property string bridgeState: "stopped"        // stopped | starting | running | crashed
    property int bridgePid: 0
    // starting | discovering | unauthorized | paired | disconnected, and for ARC signed_out | no_core
    property string connectionState: "starting"
    property string coreName: ""
    property string coreId: ""
    property string coreHost: ""
    property int coreHttpPort: 0
    property string artBase: ""   // arcd's image server
    property string statusMessage: ""
    // How this machine's bridge shows up in Roon → Settings → Extensions ("DMS Roon (<host>)").
    property string extensionName: "DMS Roon"
    property bool mprisAvailable: false
    property bool mprisActive: false
    property string lastError: ""
    // Lyrics Roon pushed per zone (LRC text), via the web display connection.
    property var lyricsByZone: ({})
    readonly property string lyrics: lyricsByZone[selectedZoneId] ?? ""
    // Roon has lyrics for the track but only unsynced ones, which it doesn't send out.
    property var lyricsUnsyncedByZone: ({})
    readonly property bool roonUnsyncedOnly: !!lyricsUnsyncedByZone[selectedZoneId]
    // ARC's lyrics without times.
    property var plainLyricsByZone: ({})
    readonly property string plainLyrics: plainLyricsByZone[selectedZoneId] ?? ""
    // Roon's loudness outline for the track (0..1 per slice), same source as lyrics.
    property var waveformByZone: ({})
    readonly property var waveform: waveformByZone[selectedZoneId] ?? []
    // Album-art accent from DMS, as long as the art it reads is the shown source's (its player is the active one).
    readonly property bool artAccent: MprisController.activePlayer?.identity === (arcMode ? "Loom ARC" : "Roon")
    readonly property color accent: artAccent ? MediaAccentService.accent : Theme.primary
    readonly property color accentContainer: artAccent ? MediaAccentService.accentContainer : Theme.primaryContainer
    readonly property color accentContainerText: artAccent ? MediaAccentService.onAccentContainer : Theme.onPrimaryContainer
    // "flat" | "wavy" | "spectrum" (Roon's waveform)
    readonly property string seekStyle: String(setting("seekStyle", "spectrum"))
    readonly property bool lyricsDisplayEnabled: !!setting("lyricsDisplayZone", true)
    readonly property bool paired: connectionState === "paired"

    // --- zones ----------------------------------------------------------------
    property var zones: []
    property var zoneById: ({})
    property string selectedZoneId: ""
    readonly property var selectedZone: zoneById[selectedZoneId] ?? null
    readonly property var outputs: selectedZone?.outputs ?? []
    readonly property var primaryOutput: outputs.length > 0 ? outputs[0] : null
    readonly property var nowPlaying: selectedZone?.nowPlaying ?? null
    readonly property bool hasTrack: nowPlaying !== null
    readonly property string state: selectedZone?.state ?? "stopped"
    readonly property bool isPlaying: state === "playing" || state === "loading"
    readonly property string title: nowPlaying?.title ?? ""
    readonly property string rawArtist: nowPlaying?.artist ?? ""
    // While Loom follows the same zone, its names win: they follow Roon's name language setting (桃寝ちのい, not the
    // romanized "chinoi momone" the extension API reports), as Loom and Roon's own apps show them.
    readonly property bool loomSameZone: loomConnected && loomZoneId !== "" && loomZoneId === selectedZoneId
    readonly property var loomArtists: loomSameZone && Array.isArray(loomNowPlaying.mainPerformers)
        ? loomNowPlaying.mainPerformers.map(p => p && p.name ? p.name : "").filter(n => n.length > 0) : []
    readonly property string artist: loomArtists.length > 0 ? loomArtists.join(", ") : formatArtists(rawArtist)
    readonly property string album: loomSameZone && loomNowPlaying.albumTitle ? loomNowPlaying.albumTitle : (nowPlaying?.album ?? "")
    readonly property string imageKey: nowPlaying?.imageKey ?? ""
    readonly property int length: nowPlaying?.length ?? 0
    readonly property bool canPlay: selectedZone?.isPlayAllowed ?? false
    readonly property bool canPause: selectedZone?.isPauseAllowed ?? false
    readonly property bool canNext: selectedZone?.isNextAllowed ?? false
    readonly property bool canPrevious: selectedZone?.isPreviousAllowed ?? false
    readonly property bool canSeek: selectedZone?.isSeekAllowed ?? false
    readonly property bool shuffle: selectedZone?.settings?.shuffle ?? false
    readonly property string loop: selectedZone?.settings?.loop ?? "disabled"
    readonly property bool autoRadio: selectedZone?.settings?.autoRadio ?? false
    readonly property int queueItemsRemaining: selectedZone?.queueItemsRemaining ?? 0

    // Interpolated playback position (seconds) for the selected zone.
    property real position: 0
    property real _seekBase: 0
    property double _seekAt: 0
    property int _consumers: 0
    property string _trackKey: ""

    // --- queue / browse / search -------------------------------------------------
    property var queue: []
    property bool queueSubscribed: false
    property var browseItems: []
    property var browseList: null
    property var browseBreadcrumbs: []
    property bool browseLoading: false
    property int browseCount: 0
    property string browseHierarchy: "browse"
    property string searchQuery: ""
    property var searchGroups: []
    property bool searchLoading: false

    signal coreConnected
    signal coreDisconnected
    signal unauthorizedSeen
    signal trackChanged
    signal zoneListUpdated
    signal browseReady
    signal browseMessage(string message, bool isError)
    signal searchResultsReady
    signal bridgeError(string title, string detail)
    signal popoutRequested
    signal browseModalRequested

    // --- settings -----------------------------------------------------------------
    function setting(key, fallback) {
        const v = settings ? settings[key] : undefined;
        return v === undefined || v === null ? fallback : v;
    }

    function reloadSettings() {
        const before = settings || {};
        settings = SettingsData.getPluginSettingsForPlugin(pluginId) || {};
        if (bridgeState === "running") {
            const keys = ["connectionMode", "manualHost", "manualPort", "mprisEnabled"];
            if (keys.some(k => before[k] !== settings[k]))
                _pushSettings();
            // The display service is registered once at startup.
            if ((before.lyricsDisplayZone ?? true) !== (settings.lyricsDisplayZone ?? true))
                restartBridge();
        }
    }

    Connections {
        target: PluginService
        function onPluginDataChanged(changedPluginId) {
            if (changedPluginId === root.pluginId)
                root.reloadSettings();
        }
    }

    // SettingsData re-reads plugin_settings.json when the file changes on disk
    // without PluginService.pluginDataChanged; pick those changes up too.
    Connections {
        target: SettingsData
        function onPluginSettingsChanged() {
            root.reloadSettings();
        }
    }

    // --- lifecycle ----------------------------------------------------------------
    function _cleanPath(p) {
        p = String(p || "");
        if (p.startsWith("file://"))
            p = p.substring(7);
        return p;
    }

    function attach() {
        attachCount += 1;
        stopTimer.stop();
        if (!pluginDir) {
            pluginDir = _cleanPath(PluginService.getPluginPath(pluginId));
            const sp = _cleanPath(PluginService.getPluginStatePath(pluginId));
            stateDir = sp.substring(0, sp.lastIndexOf("/")) + "/roon";
        }
        reloadSettings();
        detectRoonApp();
        wantRunning = true;
        if (!bridge.running)
            startBridge();
    }

    function detach() {
        attachCount = Math.max(0, attachCount - 1);
        if (attachCount === 0)
            stopTimer.restart();
    }

    function startBridge() {
        if (!pluginDir) {
            console.warn("[roon] cannot start bridge: plugin directory unknown");
            return;
        }
        _stopping = false;
        const cmd = ["node", "--no-deprecation", pluginDir + "/dist/roon-bridge.cjs", "--state-dir", stateDir];
        if (lyricsDisplayEnabled)
            cmd.push("--display-zone");
        bridge.command = cmd;
        bridgeState = "starting";
        bridge.running = true;
        helloTimer.restart();
    }

    function stopBridge() {
        wantRunning = false;
        _stopping = true;
        restartTimer.stop();
        helloTimer.stop();
        if (bridge.running) {
            send({ type: "shutdown" });
            killTimer.restart();
        }
    }

    function restartBridge() {
        _restartDelay = 1000;
        if (bridge.running) {
            _restartRequested = true;
            _stopping = true;
            send({ type: "shutdown" });
            killTimer.restart();
        } else {
            wantRunning = true;
            startBridge();
        }
    }

    function _onExited(exitCode) {
        helloTimer.stop();
        killTimer.stop();
        const wasStopping = _stopping;
        bridgeState = wasStopping ? "stopped" : "crashed";
        bridgePid = 0;
        mprisActive = false;
        _pending = {};
        connectionState = "disconnected";
        roonReady = arcReady = false;
        _setZones([]);
        if (_restartRequested) {
            _restartRequested = false;
            _stopping = false;
            startBridge();
            return;
        }
        if (wantRunning && !wasStopping) {
            console.warn("[roon] bridge exited with", exitCode, "- restarting in", _restartDelay, "ms");
            restartTimer.interval = _restartDelay;
            _restartDelay = Math.min(30000, _restartDelay * 2);
            restartTimer.restart();
        }
        _stopping = false;
    }

    Timer {
        id: stopTimer
        interval: 2500
        onTriggered: if (root.attachCount === 0) root.stopBridge()
    }

    Timer {
        id: killTimer
        interval: 600
        onTriggered: bridge.running = false
    }

    Timer {
        id: restartTimer
        interval: 1000
        onTriggered: if (root.wantRunning && !bridge.running) root.startBridge()
    }

    Timer {
        id: helloTimer
        interval: 10000
        onTriggered: {
            if (root.bridgeState === "starting" && bridge.running) {
                console.warn("[roon] bridge did not say hello, restarting");
                root.restartBridge();
            }
        }
    }

    Component.onDestruction: {
        _stopping = true;
        if (bridge.running) {
            send({ type: "shutdown" });
            bridge.running = false;
        }
    }

    Process {
        id: bridge
        stdinEnabled: true
        stdout: SplitParser {
            onRead: line => root.handleLine(line)
        }
        stderr: SplitParser {
            onRead: line => {
                if (line && line.trim())
                    console.warn("[roon-bridge]", line);
            }
        }
        onExited: (exitCode, exitStatus) => root._onExited(exitCode)
    }

    // --- protocol -------------------------------------------------------------------
    function send(msg) {
        if (!bridge.running)
            return false;
        bridge.write(JSON.stringify(msg) + "\n");
        return true;
    }

    // request(msg, cb): cb(ok, data, error)
    function request(msg, cb) {
        const id = _nextId++;
        msg.id = id;
        if (cb)
            _pending[id] = cb;
        if (!send(msg)) {
            delete _pending[id];
            if (cb)
                cb(false, null, "bridge not running");
            return false;
        }
        return true;
    }

    // Fire-and-forget command whose failure becomes a toast.
    function command(msg, label) {
        const from = sourceName;
        request(msg, (ok, data, err) => {
            if (!ok)
                bridgeError(from + ": " + (label || msg.type) + " failed", err || "");
        });
    }

    function handleLine(line) {
        if (!line || !line.trim())
            return;
        let msg;
        try {
            msg = JSON.parse(line);
        } catch (e) {
            console.warn("[roon] unparsable bridge line:", line);
            return;
        }
        switch (msg.type) {
        case "hello":
            bridgeState = "running";
            bridgePid = msg.pid || 0;
            mprisAvailable = !!msg.mprisAvailable;
            extensionName = msg.extensionName || "DMS Roon";
            _restartDelay = 1000;
            helloTimer.stop();
            _showSource("roon"); // a new bridge starts there
            _pushSettings();
            break;
        case "sources":
            roonReady = !!msg.roon;
            arcReady = !!msg.arc;
            _showSource(msg.active === "arc" ? "arc" : "roon");
            break;
        case "status":
            _onStatus(msg);
            break;
        case "zones":
            _setZones(msg.zones || []);
            break;
        case "zone_changed":
            _updateZone(msg.zone);
            break;
        case "seek":
            if (msg.zoneId === selectedZoneId)
                _applySeek(msg.position);
            break;
        case "queue":
            if (msg.zoneId === selectedZoneId)
                queue = msg.items || [];
            break;
        case "reply": {
            const cb = _pending[msg.id];
            if (cb) {
                delete _pending[msg.id];
                cb(!!msg.ok, msg.data, msg.error);
            }
            break;
        }
        case "mpris":
            mprisActive = !!msg.active;
            break;
        case "waveform": {
            const map = Object.assign({}, waveformByZone);
            if (msg.waveform && msg.waveform.length > 0)
                map[msg.zoneId] = msg.waveform;
            else
                delete map[msg.zoneId];
            waveformByZone = map;
            break;
        }
        case "lyrics_unsynced": {
            const map = Object.assign({}, lyricsUnsyncedByZone);
            if (msg.value)
                map[msg.zoneId] = true;
            else
                delete map[msg.zoneId];
            lyricsUnsyncedByZone = map;
            break;
        }
        case "lyrics_plain": {
            const map = Object.assign({}, plainLyricsByZone);
            if (msg.text)
                map[msg.zoneId] = msg.text;
            else
                delete map[msg.zoneId];
            plainLyricsByZone = map;
            break;
        }
        case "lyrics": {
            const map = Object.assign({}, lyricsByZone);
            if (msg.lrc)
                map[msg.zoneId] = msg.lrc;
            else
                delete map[msg.zoneId];
            lyricsByZone = map;
            break;
        }
        case "loom_state": {
            loomConnected = !!msg.connected;
            if (!loomConnected) {
                loomZoneId = "";
                loomNowPlaying = ({});
                loomSignalPath = ({});
                loomDsp = ({});
            } else {
                loomZoneId = msg.zoneId || "";
                loomNowPlaying = msg.nowPlaying || ({});
                loomSignalPath = msg.signalPath || ({});
                loomDsp = msg.dsp || ({});
                // Bidirectional active-zone sync: follow Loom's zone switch.
                if (msg.zoneId && msg.zoneId !== selectedZoneId && zones.some(z => z.zoneId === msg.zoneId))
                    selectZone(msg.zoneId, true);
            }
            break;
        }
        case "loom_search_result": {
            loomSearchResults = msg.results || ({});
            loomSearchReady();
            break;
        }
        case "error":
            lastError = msg.message || "";
            console.warn("[roon-bridge error]", msg.code, msg.message);
            if (msg.code === "uncaught" || msg.code === "handler")
                bridgeError("Roon bridge error", (msg.message || "").split("\n")[0]);
            break;
        case "log":
            if (msg.level === "error" || msg.level === "warn")
                console.warn("[roon-bridge]", msg.message);
            else
                console.log("[roon-bridge]", msg.message);
            break;
        default:
            break;
        }
    }

    // The user's pick, kept across restarts.
    function setSource(name) {
        PluginService.savePluginState(pluginId, "source", name);
        send({ type: "set_source", source: name });
    }

    // Nothing of one source stays on screen for the other; the bridge sends the new one's state right after.
    function _showSource(name) {
        if (name === source)
            return;
        if (source === "roon")
            _roonZoneId = selectedZoneId;
        source = name;
        connectionState = "starting";
        coreName = coreId = coreHost = artBase = statusMessage = "";
        coreHttpPort = 0;
        selectedZoneId = "";
        queue = [];
        browseItems = [];
        browseList = null;
        browseBreadcrumbs = [];
        browseCount = 0;
        browseLoading = false;
        searchQuery = "";
        searchGroups = [];
        searchLoading = false;
        loomSearchResults = ({});
        _setZones([]);
        _syncSelected();
    }

    // For replies about the library: one that comes after the source changed is dropped.
    function _sourceRequest(msg, cb) {
        const from = source;
        request(msg, (ok, data, err) => {
            if (from === source)
                cb(ok, data, err);
        });
    }

    // Lyrics and waveforms belong to zones, and ARC's zone is "arc".
    function _dropZoneData() {
        const others = map => {
            const kept = {};
            for (const id in map)
                if ((id === "arc") !== arcMode)
                    kept[id] = map[id];
            return kept;
        };
        lyricsByZone = others(lyricsByZone);
        waveformByZone = others(waveformByZone);
        lyricsUnsyncedByZone = others(lyricsUnsyncedByZone);
        plainLyricsByZone = others(plainLyricsByZone);
    }

    function _pushSettings() {
        send({ type: "set_source", source: String(PluginService.loadPluginState(pluginId, "source", "") || "") });
        const mode = setting("connectionMode", "discovery");
        send({ type: "set_connection", mode: mode, host: String(setting("manualHost", "")), port: Number(setting("manualPort", 9330)) || 9330 });
        send({ type: "mpris", enabled: !!setting("mprisEnabled", true) });
        if (selectedZoneId)
            send({ type: "select_zone", zoneId: selectedZoneId });
        if (queueSubscribed && selectedZoneId)
            send({ type: "queue_subscribe", zoneId: selectedZoneId, max: 50 });
    }

    function _onStatus(msg) {
        const prev = connectionState;
        connectionState = msg.state || "disconnected";
        coreName = msg.coreName || "";
        coreId = msg.coreId || "";
        coreHost = msg.host || "";
        coreHttpPort = msg.httpPort || 0;
        artBase = msg.artBase || "";
        statusMessage = msg.message || "";
        if (connectionState !== "paired")
            _dropZoneData();
        if (connectionState === "paired" && prev !== "paired")
            coreConnected();
        else if (connectionState === "disconnected" && prev === "paired")
            coreDisconnected();
        else if (connectionState === "unauthorized" && prev !== "unauthorized")
            unauthorizedSeen();
    }

    // --- zones ------------------------------------------------------------------------
    function _setZones(list) {
        const map = {};
        for (const z of list)
            map[z.zoneId] = z;
        zones = list;
        zoneById = map;
        _ensureSelection();
        _syncSelected();
        zoneListUpdated();
    }

    function _updateZone(z) {
        if (!z || !z.zoneId)
            return;
        const map = Object.assign({}, zoneById);
        map[z.zoneId] = z;
        let found = false;
        const list = zones.map(o => {
            if (o.zoneId === z.zoneId) {
                found = true;
                return z;
            }
            return o;
        });
        if (!found)
            list.push(z);
        zoneById = map;
        zones = list;
        if (z.zoneId === selectedZoneId)
            _syncSelected();
    }

    function findZoneByName(name) {
        const n = String(name || "").toLowerCase();
        if (!n)
            return null;
        return zones.find(z => z.name.toLowerCase() === n) || zones.find(z => z.name.toLowerCase().startsWith(n)) || zones.find(z => z.name.toLowerCase().includes(n)) || null;
    }

    function _ensureSelection() {
        if (zones.length === 0)
            return;
        if (selectedZoneId && zoneById[selectedZoneId]) {
            return;
        }
        if (arcMode) {
            selectZone(zones[0].zoneId, true);
            return;
        }
        let fromLoom = false;
        // Back from ARC: Loom's zone if it moved meanwhile, else the one from before.
        const back = _roonZoneId ? (loomConnected && zoneById[loomZoneId]) || zoneById[_roonZoneId] : null;
        _roonZoneId = "";
        if (back) {
            selectZone(back.zoneId, back.zoneId === loomZoneId);
            return;
        }
        let pick = findZoneByName(setting("defaultZoneName", ""));
        if (!pick && loomConnected && loomZoneId && zoneById[loomZoneId]) {
            pick = zoneById[loomZoneId];
            fromLoom = true;
        }
        if (!pick) {
            const last = PluginService.loadPluginState(pluginId, "lastZoneId", "");
            if (last && zoneById[last])
                pick = zoneById[last];
        }
        if (!pick)
            pick = zones.find(z => z.state === "playing") || zones[0];
        selectZone(pick.zoneId, fromLoom);
    }

    function selectZone(zoneId, fromLoom) {
        if (!zoneId || zoneId === selectedZoneId)
            return;
        selectedZoneId = zoneId;
        queue = [];
        _trackKey = "";
        if (!arcMode)
            PluginService.savePluginState(pluginId, "lastZoneId", zoneId);
        send({ type: "select_zone", zoneId: zoneId, fromLoom: !!fromLoom });
        _syncSelected();
    }

    function _syncSelected() {
        const np = nowPlaying;
        const key = np ? (np.imageKey + "|" + np.title + "|" + np.artist) : "";
        if (np) {
            if (key === _trackKey)
                _reanchor(np.position);
            else
                _applySeek(np.position);
        } else {
            _seekBase = 0;
            _seekAt = 0;
            position = 0;
        }
        if (key !== _trackKey) {
            _trackKey = key;
            trackChanged();
        }
    }

    // Seek reports arrive right as Roon's whole-second position ticks, so they
    // anchor the clock. Zone updates (volume, state, ...) carry the same whole
    // second but land mid-second; re-anchoring on those pulls the clock back
    // by up to a second, so keep it unless they really disagree.
    function _reanchor(pos) {
        const reported = Number(pos) || 0;
        if (isPlaying && _seekAt > 0 && Math.abs(currentPosition() - reported) < 1.5)
            return;
        _applySeek(reported);
    }

    function _applySeek(pos) {
        _seekBase = Number(pos) || 0;
        _seekAt = Date.now();
        position = _seekBase;
    }

    function acquire() {
        _consumers += 1;
    }

    function release() {
        _consumers = Math.max(0, _consumers - 1);
    }

    Timer {
        interval: 500
        repeat: true
        running: root.isPlaying && root._consumers > 0 && root._seekAt > 0
        onTriggered: {
            const p = root._seekBase + (Date.now() - root._seekAt) / 1000;
            root.position = root.length > 0 ? Math.min(root.length, p) : p;
        }
    }

    // --- art -----------------------------------------------------------------------------
    function artUrl(key, size) {
        if (/^https?:/.test(key || ""))
            return key; // a streaming service's picture, in ARC
        const base = artBase || (coreHost && coreHttpPort ? "http://" + coreHost + ":" + coreHttpPort : "");
        if (!key || !base)
            return "";
        const s = size || 256;
        return base + "/api/image/" + encodeURIComponent(key) + "?scale=fit&width=" + s + "&height=" + s + "&format=image/jpeg";
    }

    function nowPlayingArtUrl(size) {
        return artUrl(imageKey, size);
    }

    // --- transport commands ------------------------------------------------------------
    function _control(action) {
        if (!selectedZoneId)
            return;
        command({ type: "control", zoneId: selectedZoneId, action: action }, action);
    }

    function playPause() {
        _control("playpause");
    }
    function play() {
        _control("play");
    }
    function pause() {
        _control("pause");
    }
    function stop() {
        _control("stop");
    }
    function next() {
        _control("next");
    }
    function previous() {
        _control("previous");
    }

    function seek(seconds) {
        if (!selectedZoneId)
            return;
        // Roon seeks to whole seconds; round up so a lyric line's own time is reached.
        const target = Math.ceil(seconds);
        _applySeek(target);
        command({ type: "seek", zoneId: selectedZoneId, how: "absolute", seconds: target }, "seek");
    }

    function seekRelative(delta) {
        if (!selectedZoneId)
            return;
        _applySeek(Math.max(0, position + delta));
        command({ type: "seek", zoneId: selectedZoneId, how: "relative", seconds: Math.round(delta) }, "seek");
    }

    function findOutput(outputId) {
        for (const z of zones)
            for (const o of z.outputs || [])
                if (o.outputId === outputId)
                    return o;
        return null;
    }

    function setVolume(outputId, value) {
        command({ type: "volume", outputId: outputId, how: "absolute", value: value }, "volume");
    }

    function volumeStep(outputId, dir) {
        const out = findOutput(outputId);
        if (!out || !out.volume)
            return;
        if (out.volume.type === "incremental")
            command({ type: "volume", outputId: outputId, how: "relative", value: dir > 0 ? 1 : -1 }, "volume");
        else
            command({ type: "volume", outputId: outputId, how: "relative_step", value: (dir > 0 ? 1 : -1) * Number(setting("wheelVolumeStep", 2)) }, "volume");
    }

    function toggleMute(outputId) {
        command({ type: "mute", outputId: outputId, how: "toggle" }, "mute");
    }

    function setShuffle(on) {
        if (!selectedZoneId)
            return;
        command({ type: "settings", zoneId: selectedZoneId, shuffle: !!on }, "shuffle");
    }

    function cycleLoop() {
        if (!selectedZoneId)
            return;
        command({ type: "settings", zoneId: selectedZoneId, loop: "next" }, "loop");
    }

    function setRadio(on) {
        if (!selectedZoneId)
            return;
        command({ type: "settings", zoneId: selectedZoneId, autoRadio: !!on }, "radio");
    }

    function transferTo(zoneId) {
        if (!selectedZoneId || !zoneId)
            return;
        command({ type: "transfer", fromZoneId: selectedZoneId, toZoneId: zoneId }, "transfer");
    }

    function groupOutputs(outputIds) {
        command({ type: "group", outputIds: outputIds }, "group");
    }

    function ungroupOutputs(outputIds) {
        command({ type: "ungroup", outputIds: outputIds }, "ungroup");
    }

    // --- queue -------------------------------------------------------------------------
    // Refcounted: the popout and dash queue views come and go independently.
    property int _queueUsers: 0

    function subscribeQueue() {
        _queueUsers += 1;
        if (queueSubscribed)
            return;
        queueSubscribed = true;
        if (selectedZoneId)
            send({ type: "queue_subscribe", zoneId: selectedZoneId, max: 50 });
    }

    function unsubscribeQueue() {
        _queueUsers = Math.max(0, _queueUsers - 1);
        if (_queueUsers > 0 || !queueSubscribed)
            return;
        queueSubscribed = false;
        send({ type: "queue_unsubscribe" });
        queue = [];
    }

    function playFromHere(queueItemId) {
        if (!selectedZoneId)
            return;
        command({ type: "play_from_here", zoneId: selectedZoneId, queueItemId: queueItemId }, "play from queue");
    }

    // --- browse (popout session) --------------------------------------------------------
    function _browseRequest(msg) {
        browseLoading = true;
        msg.type = msg.type || "browse";
        msg.session = "popout";
        if (selectedZoneId)
            msg.zoneId = selectedZoneId;
        _sourceRequest(msg, (ok, data, err) => {
            browseLoading = false;
            if (!ok) {
                bridgeError(sourceName + " browse failed", err || "");
                return;
            }
            _onBrowse(data);
        });
    }

    function _onBrowse(data) {
        if (!data)
            return;
        if (data.action === "list") {
            browseItems = data.items || [];
            browseList = data.list;
            browseBreadcrumbs = data.breadcrumbs || [];
            browseCount = data.list ? data.list.count : browseItems.length;
            browseHierarchy = data.hierarchy || browseHierarchy;
        } else if (data.action === "message") {
            browseMessage(data.message || "", !!data.isError);
        } else if (data.action === "none") {
            // An action ran (e.g. Play Now); refresh the current level.
            _browseRequest({ refresh: true });
            return;
        }
        browseReady();
    }

    function browseHome() {
        browseHierarchy = "browse";
        _browseRequest({ hierarchy: "browse", popAll: true });
    }

    function browseHierarchyRoot(hierarchy) {
        browseHierarchy = hierarchy;
        _browseRequest({ hierarchy: hierarchy, popAll: true });
    }

    function browseItem(itemKey) {
        _browseRequest({ itemKey: itemKey });
    }

    function browseInput(itemKey, text) {
        _browseRequest({ itemKey: itemKey, input: text });
    }

    function browseBack() {
        if (browseBreadcrumbs.length <= 1) {
            browseHome();
            return;
        }
        _browseRequest({ popLevels: 1 });
    }

    function browseRefresh() {
        _browseRequest({ refresh: true });
    }

    function browseSearch(text) {
        browseHierarchy = "search";
        _browseRequest({ hierarchy: "search", input: text, popAll: true });
    }

    function loadMore() {
        if (browseLoading || browseItems.length >= browseCount)
            return;
        browseLoading = true;
        _sourceRequest({ type: "load", session: "popout", offset: browseItems.length, count: 100 }, (ok, data, err) => {
            browseLoading = false;
            if (ok && data)
                browseItems = browseItems.concat(data.items || []);
        });
    }

    // Play something from the popout browser without navigating the UI into it.
    function playBrowseItem(itemKey, mode) {
        _sourceRequest({ type: "play_item", session: "popout", itemKey: itemKey, mode: mode || "play_now", zoneId: selectedZoneId }, (ok, data, err) => {
            if (!ok)
                bridgeError(sourceName + " play failed", err || "");
            else if (data && data.message)
                browseMessage(data.message, !data.ok);
            browseRefresh();
        });
    }

    // --- search (launcher session) ------------------------------------------------------
    function search(query, category) {
        searchQuery = query;
        if (!paired) {
            searchLoading = false;
            searchGroups = [];
            return false;
        }
        searchLoading = true;
        _sourceRequest({ type: "search", session: "launcher", query: query, category: category || "", limit: 8, zoneId: selectedZoneId }, (ok, data, err) => {
            // A newer search replaced this one; its own reply updates the results.
            if (query !== searchQuery || (ok && data && data.superseded))
                return;
            searchLoading = false;
            searchGroups = ok && data ? (data.groups || []) : [];
            if (!ok)
                bridgeError(sourceName + " search failed", err || "");
            searchResultsReady();
        });
        return true;
    }

    function playRef(ref, mode, cb) {
        request({ type: "play_item", ref: ref, mode: mode || "play_now", zoneId: selectedZoneId }, (ok, data, err) => {
            if (!ok)
                bridgeError(sourceName + " play failed", err || "");
            if (cb)
                cb(ok, data, err);
        });
    }

    // Open a search result (album, artist, playlist...) in the popout's browser.
    function openRef(ref) {
        browseLoading = true;
        _sourceRequest({ type: "open_item", ref: ref, session: "popout", zoneId: selectedZoneId }, (ok, data, err) => {
            browseLoading = false;
            if (!ok) {
                bridgeError(sourceName + " browse failed", err || "");
                return;
            }
            _onBrowse(data);
            browseModalRequested();
        });
    }

    function openBrowser() {
        if (browseItems.length === 0 && paired)
            browseHome();
        browseModalRequested();
    }

    // --- misc ---------------------------------------------------------------------------
    function forgetCore() {
        send({ type: "forget_core" });
    }

    function detectRoonApp() {
        const script = 'if flatpak info com.usebottles.bottles >/dev/null 2>&1; then echo bottles=flatpak; elif command -v bottles-cli >/dev/null 2>&1; then echo bottles=native; else echo bottles=none; fi; ' +
            'for d in "$HOME/.var/app/com.usebottles.bottles/data/bottles/bottles/Roon" "${XDG_DATA_HOME:-$HOME/.local/share}/bottles/bottles/Roon"; do ' +
            'if [ -f "$d/bottle.yml" ] && ls "$d"/drive_c/users/*/AppData/Local/Roon/Application/Roon.exe >/dev/null 2>&1; then echo roon=1; break; fi; done; ' +
            'if command -v loomd >/dev/null 2>&1 || [ -x "$HOME/.local/bin/loomd" ]; then echo loom=1; fi; ' +
            'if command -v arcd >/dev/null 2>&1 || [ -x "$HOME/.local/bin/arcd" ]; then echo arcd=1; fi';
        Proc.runCommand("roon.detectApp", ["sh", "-c", script], (stdout, exitCode) => {
            const out = String(stdout || "");
            const m = out.match(/bottles=(\w+)/);
            bottlesKind = m ? m[1] : "none";
            roonInstalled = out.indexOf("roon=1") !== -1;
            loomInstalled = out.indexOf("loom=1") !== -1;
            arcInstalled = out.indexOf("arcd=1") !== -1;
        }, 0, 15000);
    }

    function installRoonApp() {
        if (bottlesKind === "none" || !pluginDir)
            return false;
        Quickshell.execDetached(["sh", pluginDir + "/assets/install-roon-bottles.sh", bottlesKind]);
        return true;
    }

    function openRoonApp() {
        if (useLoom)
            return openLoom();
        return openRoonDesktop();
    }

    // Roon's own desktop app (Bottles). Enabling extensions happens there, so the
    // "enable DMS Roon" prompts open this one even when Loom is the default.
    function openRoonDesktop() {
        const title = String(setting("roonWindowTitle", "Roon") || "Roon");
        try {
            if (CompositorService.isNiri) {
                const wins = NiriService.windows || [];
                const w = wins.find(x => x.title === title) || wins.find(x => x.title && x.title.startsWith(title));
                if (w) {
                    NiriService.focusWindow(w.id);
                    return true;
                }
            }
        } catch (e) {
            console.warn("[roon] window focus failed:", e);
        }
        const cmd = String(setting("roonAppCommand", "") || defaultAppCommand);
        Quickshell.execDetached(["sh", "-c", cmd]);
        return false;
    }

    function sendLoom(payload) {
        if (!loomConnected && !(payload && payload.cmd === "open"))
            return false;
        send({ type: "loom_cmd", payload: payload });
        return true;
    }

    function toggleFavorite() { sendLoom({ cmd: "toggleFavorite" }); }
    function addListenLater() { sendLoom({ cmd: "addListenLater" }); }
    function loadDsp() { sendLoom({ cmd: "loadDsp" }); }
    function setDspEnabled(on) { sendLoom({ cmd: "setDspEnabled", enabled: !!on }); }
    function loadDspPreset(oid) { sendLoom({ cmd: "loadDspPreset", oid: String(oid) }); }
    function loomSearch(query) {
        const q = String(query || "").trim();
        // For ARC the library search is this same one: its results come along by themselves.
        if (!loomConnected || !q || arcMode)
            return;
        sendLoom({ cmd: "search", id: ++_loomSearchId, query: q });
    }

    // Everything goes through loomd (arcd for ARC): it raises the running Loom frontend (whichever one
    // is installed) or starts one. The bridge starts loomd first if it isn't up yet.
    // On niri, also focus the frontend's window by app-id.
    readonly property var loomAppIds: ["codes.noa.Loom", "codes.noa.LoomKirigami", "codes.noa.LoomGtk"].map(id => arcMode ? id + ".Arc" : id)
    function openLoom(opts) {
        opts = opts || ({});
        let focused = false;
        try {
            if (CompositorService.isNiri) {
                const w = (NiriService.windows || []).find(x => loomAppIds.indexOf(x.app_id) !== -1);
                if (w) {
                    NiriService.focusWindow(w.id);
                    focused = true;
                }
            }
        } catch (e) {
            console.warn("[roon] Loom focus failed:", e);
        }
        const payload = Object.assign({ cmd: "open", raise: true }, opts);
        if (!payload.zone && selectedZoneId && !arcMode)
            payload.zone = selectedZoneId;
        sendLoom(payload);
        return focused;
    }

    // Playback position right now, interpolated from the last seek report.
    function currentPosition() {
        if (!_seekAt)
            return _seekBase;
        const p = _seekBase + (isPlaying ? (Date.now() - _seekAt) / 1000 : 0);
        return length > 0 ? Math.min(length, p) : p;
    }

    // Roon joins credits with " / "; show them as a natural list instead.
    function formatArtists(raw) {
        const parts = String(raw || "").split(" / ").map(p => p.trim()).filter(p => p.length > 0);
        if (parts.length <= 1)
            return parts.join("");
        return parts.join(", ");
    }

    function formatTime(seconds) {
        const s = Math.max(0, Math.floor(seconds || 0));
        const m = Math.floor(s / 60);
        const h = Math.floor(m / 60);
        const ss = String(s % 60).padStart(2, "0");
        if (h > 0)
            return h + ":" + String(m % 60).padStart(2, "0") + ":" + ss;
        return m + ":" + ss;
    }

    function pillText() {
        if (!hasTrack)
            return "";
        const fmt = setting("pillFormat", "title-artist");
        if (fmt === "title" || !artist)
            return title;
        if (fmt === "artist-title")
            return artist + " – " + title;
        return title + " • " + artist;
    }
}
