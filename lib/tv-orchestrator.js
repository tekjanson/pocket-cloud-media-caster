"use strict";

const { loadShared } = require("./shared-loader");
const appKit = loadShared("app-kit");

function shellQuote(val) {
  return `'${String(val || "").replace(/'/g, `'\\''`)}'`;
}

function getDisplayCatalog() {
  const site = appKit.loadSiteConfig();
  const tvDownstairs = (site.nodes && site.nodes.tvDownstairs) || "media-box-1";
  const tvUpstairs = (site.nodes && site.nodes.tvUpstairs) || "media-box-2";
  return Object.freeze([
    {
      id: tvDownstairs,
      name: "Downstairs TV",
      room: "Downstairs",
      kind: "pi",
      kodiTargetId: `kodi:${tvDownstairs}`,
    },
    {
      id: tvUpstairs,
      name: "Upstairs TV",
      room: "Upstairs",
      kind: "pi",
      kodiTargetId: `kodi:${tvUpstairs}`,
    },
    {
      id: "tablet",
      name: "This Tablet",
      room: "Tablet / Host",
      kind: "tablet",
      kodiTargetId: "browser:web",
    },
  ]);
}

const DISPLAY_CATALOG = getDisplayCatalog();

function buildPiStartMoonlightCmd(sunshineHostIp, streamApp = "Desktop") {
  const conf = "/opt/retropie/configs/all/moonlight/global.conf";
  return [
    "pkill -TERM -f '[a]utostart\\.sh' 2>/dev/null || true",
    'for p in kodi-standalone kodi kodi.bin kodi.bin_v7 emulationstatio moonlight moonlight-qt; do pkill -TERM -x "$p" 2>/dev/null || true; done',
    "for i in 1 2 3 4 5; do pgrep -x '(kodi\\.bin_v7|kodi\\.bin|kodi|moonlight|moonlight-qt)' >/dev/null || break; sleep 1; done",
    'for p in kodi.bin_v7 kodi.bin moonlight moonlight-qt; do pkill -KILL -x "$p" 2>/dev/null || true; done',
    `ML_BIN=""; for cand in /opt/retropie/supplementary/moonlight/moonlight.sh /opt/retropie/supplementary/moonlight/bin/moonlight "$(command -v moonlight-qt 2>/dev/null)" "$(command -v moonlight 2>/dev/null)"; do [ -n "$cand" ] && [ -x "$cand" ] && ML_BIN="$cand" && break; done`,
    '[ -n "$ML_BIN" ] || { echo "moonlight binary not found" >&2; exit 1; }',
    `if [ "$(basename "$ML_BIN")" = "moonlight-qt" ]; then nohup "$ML_BIN" stream ${shellQuote(sunshineHostIp)} ${shellQuote(streamApp)} >/tmp/media-caster-moonlight.log 2>&1 </dev/null & else nohup "$ML_BIN" stream ${fsConfArg(conf)} -app ${shellQuote(streamApp)} ${shellQuote(sunshineHostIp)} >/tmp/media-caster-moonlight.log 2>&1 </dev/null & fi`,
    "sleep 2",
    `if ! pgrep -x '(moonlight|moonlight-qt)' >/dev/null 2>&1; then cat /tmp/media-caster-moonlight.log >&2 2>/dev/null || true; exit 1; fi`,
  ].join("\n");
}

function fsConfArg(conf) {
  return `$([ -f ${shellQuote(conf)} ] && printf '%s' "-config ${conf}")`;
}

function buildPiStopMoonlightCmd({ restoreKodi = true } = {}) {
  const lines = [
    'for p in moonlight moonlight-qt; do pkill -TERM -x "$p" 2>/dev/null || true; done',
    "for i in 1 2 3 4; do pgrep -x '(moonlight|moonlight-qt)' >/dev/null || break; sleep 1; done",
    'for p in moonlight moonlight-qt; do pkill -KILL -x "$p" 2>/dev/null || true; done',
  ];
  if (restoreKodi) {
    lines.push("if ! pgrep -x '(kodi\\.bin_v7|kodi\\.bin|kodi)' >/dev/null 2>&1; then nohup kodi-standalone >/dev/null 2>&1 </dev/null & fi");
    lines.push("sleep 1");
  }
  return lines.join("\n");
}

/**
 * Coordinates TV displays, Moonlight/Kodi switching, Disc Caster, and Game Caster.
 */
function createTvOrchestrator({ rpc, browser, bus = null, sunshineHostIp = null, discCasterUrl = null, gameCasterUrl = null, sleep = null, execDocker = null } = {}) {
  const siteConfig = appKit.loadSiteConfig();
  const displayCatalog = getDisplayCatalog();
  const defaultDisplayId = displayCatalog[0].id;
  const serverNodeId = (siteConfig.nodes && siteConfig.nodes.server) || "server-1";
  const hostIp = sunshineHostIp || process.env.SUNSHINE_HOST_IP || (siteConfig.endpoints && siteConfig.endpoints.sunshineHostIp) || "127.0.0.1";
  const fallbackDiscUrl = (discCasterUrl || process.env.DISC_CASTER_URL || (siteConfig.endpoints && siteConfig.endpoints.discCasterUrl) || "http://127.0.0.1:8095/disc-caster").replace(/\/+$/, "");
  const fallbackGameUrl = (gameCasterUrl || process.env.GAME_CASTER_URL || (siteConfig.endpoints && siteConfig.endpoints.gameCasterUrl) || "http://127.0.0.1:3400/game-caster").replace(/\/+$/, "");
  const waitMs = sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));

  const sessions = new Map();

  function publishState() {
    if (!bus || typeof bus.publish !== "function") return;
    bus.publish(
      "pocketcloud/v1/media-caster/state",
      {
        sessions: getSessionsList(),
        updatedAt: new Date().toISOString(),
      },
      { retain: true }
    );
  }

  function getSessionsList() {
    return Array.from(sessions.values());
  }

  function getSessionsMap() {
    const out = {};
    for (const [k, v] of sessions.entries()) {
      out[k] = v;
    }
    return out;
  }

  function getDisplayMeta(displayId) {
    const meta = displayCatalog.find((d) => d.id === displayId);
    if (!meta) {
      throw Object.assign(new Error(`Unknown display '${displayId}'`), { statusCode: 400 });
    }
    return meta;
  }

  async function listDisplays() {
    const nodes = await rpc.getClusterNodes();
    return displayCatalog.map((d) => {
      if (d.kind === "tablet") {
        return {
          ...d,
          online: true,
          lanIp: null,
          activeSession: sessions.get(d.id) || null,
        };
      }
      const node = nodes.find((n) => n.nodeId === d.id);
      return {
        ...d,
        online: Boolean(node && node.online !== false),
        lanIp: node ? node.lanIp || null : null,
        activeSession: sessions.get(d.id) || null,
      };
    });
  }

  async function resolveNodeOrThrow(nodeId) {
    const nodes = await rpc.getClusterNodes();
    const node = nodes.find((n) => n.nodeId === nodeId);
    if (!node || node.online === false) {
      throw Object.assign(new Error(`Display '${nodeId}' is offline or not in cluster inventory`), { statusCode: 503 });
    }
    return node;
  }

  async function upstreamUrls() {
    const nodes = await rpc.getClusterNodes().catch(() => []);
    return {
      discUrl: rpc.resolveAppUrl(nodes, "disc-caster", fallbackDiscUrl, "/disc-caster"),
      gameUrl: rpc.resolveAppUrl(nodes, "game-caster", fallbackGameUrl, "/game-caster"),
    };
  }

  async function stopUpstreamDiscIfActive(displayId) {
    const prev = sessions.get(displayId);
    if (!prev || prev.mode !== "disc") return false;
    try {
      const { discUrl } = await upstreamUrls();
      await rpc.httpRequestJson(`${discUrl}/api/control`, {
        method: "POST",
        body: { command: "stop" },
        timeoutMs: 4000,
      });
    } catch {}
    return true;
  }

  async function stopSteamHeadlessEmulators() {
    const cmd = 'for p in retroarch dolphin-emu dolphin-emu-nog; do pkill -TERM -x "$p" 2>/dev/null || true; done';
    if (typeof execDocker === "function") {
      await execDocker(["exec", browser.container || "steam-headless", "bash", "-lc", cmd], { timeoutMs: 3000 }).catch(() => {});
      return;
    }
    await new Promise((resolve) => {
      try {
        require("child_process").execFile(
          "docker",
          ["exec", browser.container || "steam-headless", "bash", "-lc", cmd],
          { timeout: 3000 },
          () => resolve()
        );
      } catch {
        resolve();
      }
    });
  }

  async function waitForKodiReady(piNode, maxWaitMs = 6000) {
    const deadline = Date.now() + maxWaitMs;
    const probeCmd =
      "curl -s -m 1 -H 'Content-Type: application/json' -d '{\"jsonrpc\":\"2.0\",\"method\":\"JSONRPC.Ping\",\"id\":1}' http://127.0.0.1:8080/jsonrpc | grep -q pong && echo KODI_READY || true";
    while (Date.now() < deadline) {
      try {
        const res = await rpc.execOnNode(piNode, probeCmd, 3000);
        if (String(res.stdout || "").includes("KODI_READY")) return true;
      } catch {}
      await waitMs(700);
    }
    return false;
  }

  async function startMoonlightOnPi(displayId) {
    const node = await resolveNodeOrThrow(displayId);
    const res = await rpc.execOnNode(node, buildPiStartMoonlightCmd(hostIp, "Desktop"), 18000);
    if (!res.ok) {
      throw Object.assign(new Error(`Failed to start Moonlight on '${displayId}': ${res.stderr || res.stdout}`), {
        statusCode: 500,
      });
    }
    return node;
  }

  async function stopMoonlightOnPi(displayId, { restoreKodi = true } = {}) {
    const node = await resolveNodeOrThrow(displayId);
    await rpc.execOnNode(node, buildPiStopMoonlightCmd({ restoreKodi }), 15000);
    return node;
  }

  async function browsePlatform({ serviceId = null, url = null, query = null, category = null } = {}) {
    await stopSteamHeadlessEmulators();
    return browser.browseService({ serviceId, url, query, category });
  }

  async function castStream({ displayId = defaultDisplayId, serviceId = null, url = null, query = null } = {}) {
    const meta = getDisplayMeta(displayId);
    await stopUpstreamDiscIfActive(displayId);
    await stopSteamHeadlessEmulators();

    const opened = await browser.openService({ serviceId, url, query });
    if (meta.kind === "pi") {
      await startMoonlightOnPi(meta.id);
    }

    const session = {
      displayId: meta.id,
      displayName: meta.name,
      mode: "stream",
      serviceId: opened.service ? opened.service.id : null,
      title: opened.service ? opened.service.name : opened.url,
      url: opened.url,
      startedAt: new Date().toISOString(),
    };
    sessions.set(meta.id, session);
    publishState();
    return { ok: true, session, startedBrowser: opened.startedBrowser };
  }

  async function castItemToDisplay({ displayId = defaultDisplayId, href = null, clickIndex = null, title = null, serviceId = null } = {}) {
    const meta = getDisplayMeta(displayId);
    const prev = sessions.get(meta.id);
    await stopUpstreamDiscIfActive(meta.id);
    await stopSteamHeadlessEmulators();

    const act = await browser.playCatalogItem({ href, clickIndex, autoFullscreen: true });
    if (meta.kind === "pi" && !(prev && prev.mode === "stream")) {
      await startMoonlightOnPi(meta.id);
    }

    const session = {
      displayId: meta.id,
      displayName: meta.name,
      mode: "stream",
      serviceId: serviceId || null,
      title: title || href || "Streaming Video",
      url: href || "",
      startedAt: new Date().toISOString(),
    };
    sessions.set(meta.id, session);
    publishState();
    return { ok: true, action: act, session };
  }

  async function castCurrentPageToDisplay({ displayId = defaultDisplayId } = {}) {
    const meta = getDisplayMeta(displayId);
    const prev = sessions.get(meta.id);
    await stopUpstreamDiscIfActive(meta.id);
    await stopSteamHeadlessEmulators();

    const state = await browser.getPlayerState();
    if (!state || !state.running) {
      throw Object.assign(new Error("Browser is not running — pick a platform first"), { statusCode: 409 });
    }
    if (meta.kind === "pi" && !(prev && prev.mode === "stream")) {
      await startMoonlightOnPi(meta.id);
    }

    const session = {
      displayId: meta.id,
      displayName: meta.name,
      mode: "stream",
      serviceId: state.service ? state.service.id : null,
      title: state.title || (state.service ? state.service.name : state.url) || "Streaming",
      url: state.url || "",
      startedAt: new Date().toISOString(),
    };
    sessions.set(meta.id, session);
    publishState();
    return { ok: true, session };
  }

  async function castYouTubeTv({ displayId = defaultDisplayId } = {}) {
    const meta = getDisplayMeta(displayId);
    await stopUpstreamDiscIfActive(meta.id);
    await stopSteamHeadlessEmulators();
    await browser.openYouTubeTvMode();
    if (meta.kind === "pi") {
      await startMoonlightOnPi(meta.id);
    }
    const session = {
      displayId: meta.id,
      displayName: meta.name,
      mode: "stream",
      serviceId: "youtube",
      title: "YouTube TV (Link App)",
      url: "https://www.youtube.com/tv",
      startedAt: new Date().toISOString(),
    };
    sessions.set(meta.id, session);
    publishState();
    return { ok: true, session };
  }

  async function switchRoom({ fromDisplayId, toDisplayId }) {
    const fromMeta = getDisplayMeta(fromDisplayId);
    const toMeta = getDisplayMeta(toDisplayId);
    if (fromMeta.id === toMeta.id) {
      throw Object.assign(new Error("Source and destination TVs must be different"), { statusCode: 400 });
    }
    const active = sessions.get(fromMeta.id);
    const mode = active ? active.mode : "stream";

    if (mode === "disc") {
      const { discUrl } = await upstreamUrls();
      const res = await rpc.httpRequestJson(`${discUrl}/api/media/switch-target`, {
        method: "POST",
        body: { target: toMeta.kodiTargetId },
        timeoutMs: 12000,
      });
      if (!res.ok) {
        throw Object.assign(new Error((res.data && res.data.error) || "Disc Caster switch-target failed"), {
          statusCode: res.status || 502,
        });
      }
      const nextSession = { ...active, displayId: toMeta.id, displayName: toMeta.name, switchedAt: new Date().toISOString() };
      sessions.delete(fromMeta.id);
      sessions.set(toMeta.id, nextSession);
      publishState();
      return { ok: true, mode, session: nextSession };
    }

    if (fromMeta.kind === "pi") {
      await stopMoonlightOnPi(fromMeta.id, { restoreKodi: true });
    }
    if (toMeta.kind === "pi") {
      await startMoonlightOnPi(toMeta.id);
    }

    const nextSession = active
      ? { ...active, displayId: toMeta.id, displayName: toMeta.name, switchedAt: new Date().toISOString() }
      : {
          displayId: toMeta.id,
          displayName: toMeta.name,
          mode: "stream",
          serviceId: null,
          title: "Streaming Session",
          startedAt: new Date().toISOString(),
        };
    sessions.delete(fromMeta.id);
    sessions.set(toMeta.id, nextSession);
    publishState();
    return { ok: true, mode, session: nextSession };
  }

  async function stopDisplay({ displayId, pauseBrowser = true } = {}) {
    const meta = getDisplayMeta(displayId);
    const active = sessions.get(meta.id) || null;
    const mode = active ? active.mode : "stream";

    if (mode === "disc") {
      const { discUrl } = await upstreamUrls();
      await rpc.httpRequestJson(`${discUrl}/api/control`, {
        method: "POST",
        body: { command: "stop" },
        timeoutMs: 6000,
      }).catch(() => {});
    } else if (mode === "game") {
      const { gameUrl } = await upstreamUrls();
      await rpc.httpRequestJson(`${gameUrl}/api/cast/stop`, {
        method: "POST",
        body: { restoreKodi: true },
        timeoutMs: 10000,
      }).catch(() => {});
      if (meta.kind === "pi") {
        await stopMoonlightOnPi(meta.id, { restoreKodi: true }).catch(() => {});
      }
    } else {
      if (pauseBrowser) {
        await browser.pauseIfRunning().catch(() => {});
      }
      if (meta.kind === "pi") {
        await stopMoonlightOnPi(meta.id, { restoreKodi: true });
      }
    }

    sessions.delete(meta.id);
    publishState();
    return { ok: true, displayId: meta.id, stoppedMode: mode };
  }

  async function castDisc({ displayId = defaultDisplayId, source = "disc", title = null, fileRel = null, resume = "auto" } = {}) {
    const meta = getDisplayMeta(displayId);
    if (meta.kind === "pi") {
      const prev = sessions.get(meta.id);
      if (prev && (prev.mode === "stream" || prev.mode === "game")) {
        await browser.pauseIfRunning().catch(() => {});
        const piNode = await stopMoonlightOnPi(meta.id, { restoreKodi: true });
        await waitForKodiReady(piNode, 6000);
      } else {
        const piNode = await resolveNodeOrThrow(meta.id);
        await rpc.execOnNode(
          piNode,
          "if pgrep -x '(moonlight|moonlight-qt)' >/dev/null 2>&1; then pkill -TERM -x moonlight; pkill -TERM -x moonlight-qt; sleep 1; nohup kodi-standalone >/dev/null 2>&1 </dev/null & fi",
          8000
        ).catch(() => {});
        await waitForKodiReady(piNode, 4000);
      }
    }

    const { discUrl } = await upstreamUrls();
    const res = await rpc.httpRequestJson(`${discUrl}/api/cast`, {
      method: "POST",
      body: {
        target: meta.kodiTargetId,
        source,
        ...(title ? { title } : {}),
        ...(fileRel ? { fileRel } : {}),
        resume,
      },
      timeoutMs: 15000,
    });
    if (!res.ok) {
      throw Object.assign(new Error((res.data && res.data.error) || "Disc Caster cast failed"), {
        statusCode: res.status || 502,
      });
    }

    const session = {
      displayId: meta.id,
      displayName: meta.name,
      mode: "disc",
      serviceId: "disc",
      title: title || fileRel || "Disc Playback",
      target: meta.kodiTargetId,
      startedAt: new Date().toISOString(),
    };
    sessions.set(meta.id, session);
    publishState();
    return { ok: true, session, upstream: res.data };
  }

  async function controlDisc({ command, value = null, eject = false } = {}) {
    const { discUrl } = await upstreamUrls();
    if (eject) {
      const res = await rpc.httpRequestJson(`${discUrl}/api/eject`, { method: "POST", body: {}, timeoutMs: 10000 });
      if (!res.ok) throw Object.assign(new Error((res.data && res.data.error) || "Eject failed"), { statusCode: res.status || 502 });
      return res.data;
    }
    const res = await rpc.httpRequestJson(`${discUrl}/api/control`, {
      method: "POST",
      body: { command, ...(value !== null ? { value } : {}) },
      timeoutMs: 8000,
    });
    if (!res.ok) throw Object.assign(new Error((res.data && res.data.error) || "Disc control failed"), { statusCode: res.status || 502 });
    return res.data;
  }

  async function castGame({ displayId = defaultDisplayId, game } = {}) {
    const meta = getDisplayMeta(displayId);
    if (!game || typeof game !== "object") {
      throw Object.assign(new Error("Missing game descriptor"), { statusCode: 400 });
    }
    await stopUpstreamDiscIfActive(meta.id);
    await browser.pauseIfRunning().catch(() => {});

    const { gameUrl } = await upstreamUrls();
    const res = await rpc.httpRequestJson(`${gameUrl}/api/cast/launch`, {
      method: "POST",
      body: {
        game,
        displayId: meta.id === "tablet" ? serverNodeId : meta.id,
        autoSelectHost: true,
      },
      timeoutMs: 25000,
    });
    if (!res.ok) {
      throw Object.assign(new Error((res.data && res.data.error) || "Game Caster launch failed"), {
        statusCode: res.status || 502,
      });
    }

    const session = {
      displayId: meta.id,
      displayName: meta.name,
      mode: "game",
      serviceId: "game",
      title: game.title || game.name || game.appName || "Game",
      system: game.system || game.sourceType || "",
      startedAt: new Date().toISOString(),
    };
    sessions.set(meta.id, session);
    publishState();
    return { ok: true, session, upstream: res.data };
  }

  async function getDiscSnapshot() {
    const { discUrl } = await upstreamUrls();
    try {
      const [stateRes, progRes] = await Promise.all([
        rpc.httpRequestJson(`${discUrl}/api/state`, { timeoutMs: 3000 }),
        rpc.httpRequestJson(`${discUrl}/api/media/progress`, { timeoutMs: 3000 }).catch(() => ({ ok: false })),
      ]);
      if (!stateRes.ok) {
        return { online: false, url: discUrl, error: `HTTP ${stateRes.status}` };
      }
      return {
        online: true,
        url: discUrl,
        state: stateRes.data || {},
        progress: progRes.ok ? progRes.data : null,
      };
    } catch (err) {
      return { online: false, url: discUrl, error: err.message };
    }
  }

  async function getGameSnapshot({ q = "", system = "", limit = 30 } = {}) {
    const { gameUrl } = await upstreamUrls();
    try {
      const qs = new URLSearchParams();
      if (q) qs.set("q", q);
      if (system) qs.set("system", system);
      qs.set("limit", String(limit || 30));
      const [ovRes, libRes] = await Promise.all([
        rpc.httpRequestJson(`${gameUrl}/api/overview`, { timeoutMs: 3500 }),
        rpc.httpRequestJson(`${gameUrl}/api/library/games?${qs.toString()}`, { timeoutMs: 4500 }).catch(() => ({ ok: false })),
      ]);
      if (!ovRes.ok) {
        return { online: false, url: gameUrl, error: `HTTP ${ovRes.status}` };
      }
      const ov = ovRes.data || {};
      return {
        online: true,
        url: gameUrl,
        activeSession: ov.activeSession || null,
        history: Array.isArray(ov.history) ? ov.history : [],
        systems: ov.discovery && ov.discovery.systems ? ov.discovery.systems : [],
        games: libRes.ok && libRes.data && Array.isArray(libRes.data.games) ? libRes.data.games : [],
      };
    } catch (err) {
      return { online: false, url: gameUrl, error: err.message };
    }
  }

  return {
    DISPLAY_CATALOG: displayCatalog,
    buildPiStartMoonlightCmd,
    buildPiStopMoonlightCmd,
    getSessionsList,
    getSessionsMap,
    listDisplays,
    browsePlatform,
    castStream,
    castItemToDisplay,
    castCurrentPageToDisplay,
    castYouTubeTv,
    switchRoom,
    stopDisplay,
    castDisc,
    controlDisc,
    castGame,
    getDiscSnapshot,
    getGameSnapshot,
  };
}

module.exports = {
  DISPLAY_CATALOG,
  buildPiStartMoonlightCmd,
  buildPiStopMoonlightCmd,
  createTvOrchestrator,
};
