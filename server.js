"use strict";

const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

const { loadShared } = require("./lib/shared-loader");
const { STREAMING_SERVICES, createBookmarkStore } = require("./lib/services");
const { createRpcClient } = require("./lib/rpc");
const { createCdpClient } = require("./lib/cdp-client");
const { createBrowserController } = require("./lib/browser-controller");
const { createTvOrchestrator } = require("./lib/tv-orchestrator");
const { createImageProxy } = require("./lib/img-proxy");
const { createVaultLoginHelper } = require("./lib/vault-login");

const appKit = loadShared("app-kit");
const eventBus = loadShared("event-bus");

const PUBLIC_DIR = path.join(__dirname, "public");
const PKG_VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(__dirname, "package.json"), "utf8")).version || "1.0.0";
  } catch {
    return "1.0.0";
  }
})();

/**
 * Create the Media Caster HTTP server and orchestrator instance.
 */
function createMediaCasterApp(opts = {}) {
  const port = opts.port !== undefined ? opts.port : parseInt(process.env.PORT || "3900", 10) || 3900;
  const siteConfig = appKit.loadSiteConfig();
  const defaultDisplayId = (siteConfig.nodes && siteConfig.nodes.tvDownstairs) || "media-box-1";
  const basePath = appKit.normalizeBasePath(
    opts.basePath !== undefined ? opts.basePath : process.env.BASE_PATH || "/media-caster"
  );
  const nodeId = opts.nodeId || process.env.NODE_ID || os.hostname().replace(/\.local$/i, "");
  const dataDir = opts.dataDir || null;

  const disableMqtt = Boolean(opts.disableMqtt || process.env.DISABLE_MQTT === "1");
  const bus = disableMqtt
    ? null
    : opts.bus ||
      eventBus.createBusClient({
        app: "media-caster",
        instanceId: nodeId,
        nodeId,
        version: PKG_VERSION,
        url: `http://127.0.0.1:${port}${basePath}/`,
        capabilities: ["streaming-caster", "tv-remote", "disc-bridge", "game-bridge"],
        primaryHost: process.env.MQTT_HOST || undefined,
        fallbackHost: process.env.MQTT_FALLBACK_HOST || undefined,
        port: parseInt(process.env.MQTT_PORT || "1883", 10) || 1883,
        clusterAgentUrl: opts.clusterAgentUrl || process.env.CLUSTER_AGENT_URL || "http://127.0.0.1:8080",
        clusterToken: process.env.CLUSTER_TOKEN || "",
        autoDiscover: opts.autoDiscover !== false,
      });

  const rpc = opts.rpc || createRpcClient({ clusterAgentUrl: opts.clusterAgentUrl });
  const cdp = opts.cdp || createCdpClient({ host: opts.cdpHost, port: opts.cdpPort });
  const browser =
    opts.browser ||
    createBrowserController({
      cdp,
      execDocker: opts.execDocker,
      container: opts.container,
      profileDir: opts.profileDir,
    });
  const bookmarks =
    opts.bookmarks ||
    createBookmarkStore(
      opts.bookmarksPath || (dataDir ? path.join(dataDir, "bookmarks.json") : null)
    );
  const imageProxy = opts.imageProxy || createImageProxy();
  const vaultLogin = opts.vaultLogin || createVaultLoginHelper({ vaultClient: opts.vaultClient });
  const orchestrator =
    opts.orchestrator ||
    createTvOrchestrator({
      rpc,
      browser,
      bus,
      sunshineHostIp: opts.sunshineHostIp,
      discCasterUrl: opts.discCasterUrl,
      gameCasterUrl: opts.gameCasterUrl,
      execDocker: opts.execDocker,
    });

  const handleStatic = appKit.createStaticHandler({
    publicDir: PUBLIC_DIR,
    appDir: __dirname,
    basePath,
    cacheControl: "no-cache",
  });

  const sendJson = (res, statusCode, payload, req = null) =>
    appKit.sendJson(res, statusCode, payload, { req });

  const server = http.createServer(async (req, res) => {
    try {
      const urlObj = new URL(req.url || "/", `http://127.0.0.1:${port}`);
      const rawPath = urlObj.pathname;

      if (basePath && (rawPath === "/" || rawPath === basePath)) {
        res.writeHead(302, { Location: `${basePath}/` });
        return res.end();
      }

      const p = appKit.stripBasePath(rawPath, basePath);

      if (p === "/api/health" && req.method === "GET") {
        const [chromeInstalled, player] = await Promise.all([
          browser.isChromeInstalled().catch(() => false),
          browser.getPlayerState().catch(() => ({ running: false })),
        ]);
        return sendJson(
          res,
          200,
          {
            ok: true,
            app: "media-caster",
            version: PKG_VERSION,
            nodeId,
            chromeInstalled,
            browserRunning: Boolean(player && player.running),
            activeSessions: orchestrator.getSessionsList().length,
            mqttConnected: Boolean(bus && bus.getSnapshot && bus.getSnapshot().connected),
          },
          req
        );
      }

      if (p === "/api/overview" && req.method === "GET") {
        const [displays, player, chromeInstalled, discs, games] = await Promise.all([
          orchestrator.listDisplays(),
          browser.getPlayerState(),
          browser.isChromeInstalled().catch(() => false),
          orchestrator.getDiscSnapshot(),
          orchestrator.getGameSnapshot({ limit: 12 }),
        ]);
        return sendJson(
          res,
          200,
          {
            ok: true,
            version: PKG_VERSION,
            nodeId,
            chromeInstalled,
            displays,
            services: STREAMING_SERVICES,
            bookmarks: bookmarks.list(),
            activeSessions: orchestrator.getSessionsMap(),
            player,
            upstreams: {
              discCaster: { online: Boolean(discs && discs.online), url: discs && discs.url },
              gameCaster: { online: Boolean(games && games.online), url: games && games.url },
            },
          },
          req
        );
      }

      if (p === "/api/stream/status" && req.method === "GET") {
        const [player, displays] = await Promise.all([
          browser.getPlayerState(),
          orchestrator.listDisplays(),
        ]);
        return sendJson(
          res,
          200,
          {
            ok: true,
            player,
            displays,
            activeSessions: orchestrator.getSessionsMap(),
          },
          req
        );
      }

      if (p === "/api/stream/screen" && req.method === "GET") {
        const shot = await browser.captureScreen();
        res.writeHead(200, {
          "Content-Type": shot.contentType || "image/jpeg",
          "Content-Length": String(shot.buffer.length),
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
          "X-Viewport-Width": String(shot.width || 1280),
          "X-Viewport-Height": String(shot.height || 720),
        });
        return res.end(shot.buffer);
      }

      if (p === "/api/stream/mjpeg" && req.method === "GET") {
        return browser.attachMjpegClient(res);
      }

      if (p === "/api/browse" && req.method === "POST") {
        const body = await appKit.readJsonBody(req);
        const out = await orchestrator.browsePlatform({
          serviceId: body.serviceId || null,
          url: body.url || null,
          query: body.query || null,
          category: body.category || null,
        });
        return sendJson(res, 200, out, req);
      }

      if (p === "/api/browse/catalog" && req.method === "GET") {
        const catalog = await browser.getCatalog();
        return sendJson(res, 200, { ok: true, catalog }, req);
      }

      if (p === "/api/browse/more" && req.method === "POST") {
        const catalog = await browser.loadMoreCatalog();
        return sendJson(res, 200, { ok: true, catalog }, req);
      }

      if (p === "/api/browse/play" && req.method === "POST") {
        const body = await appKit.readJsonBody(req);
        const out = await orchestrator.castItemToDisplay({
          displayId: body.displayId || defaultDisplayId,
          href: body.href || null,
          clickIndex: body.clickIndex !== undefined ? body.clickIndex : null,
          title: body.title || null,
          serviceId: body.serviceId || null,
        });
        return sendJson(res, 200, out, req);
      }

      if (p === "/api/browse/cast-current" && req.method === "POST") {
        const body = await appKit.readJsonBody(req);
        const out = await orchestrator.castCurrentPageToDisplay({
          displayId: body.displayId || defaultDisplayId,
        });
        return sendJson(res, 200, out, req);
      }

      if (p === "/api/stream/youtube-tv" && req.method === "POST") {
        const body = await appKit.readJsonBody(req);
        const out = await orchestrator.castYouTubeTv({
          displayId: body.displayId || defaultDisplayId,
        });
        return sendJson(res, 200, out, req);
      }

      if (p === "/api/vault/status" && req.method === "GET") {
        const status = await vaultLogin.getSafeVaultStatus();
        return sendJson(res, 200, status, req);
      }

      if (p === "/api/stream/vault-login" && req.method === "POST") {
        const body = await appKit.readJsonBody(req);
        const out = await vaultLogin.autoLoginWithVault({
          cdp,
          browser,
          serviceId: body.serviceId || null,
        });
        return sendJson(res, 200, out, req);
      }

      if (p === "/api/img-proxy" && req.method === "GET") {
        const target = urlObj.searchParams.get("url") || "";
        const img = await imageProxy.fetchImage(target);
        res.writeHead(200, {
          "Content-Type": img.contentType,
          "Content-Length": String(img.buffer.length),
          "Cache-Control": "public, max-age=300",
          "Content-Security-Policy": "default-src 'none'; sandbox",
          "X-Content-Type-Options": "nosniff",
        });
        return res.end(img.buffer);
      }

      if (p === "/api/stream/launch" && req.method === "POST") {
        const body = await appKit.readJsonBody(req);
        const out = await orchestrator.castStream({
          displayId: body.displayId || defaultDisplayId,
          serviceId: body.serviceId || null,
          url: body.url || null,
          query: body.query || null,
        });
        return sendJson(res, 200, out, req);
      }

      if (p === "/api/stream/control" && req.method === "POST") {
        const body = await appKit.readJsonBody(req);
        const out = await browser.controlMedia({
          command: body.command,
          value: body.value !== undefined ? body.value : null,
        });
        return sendJson(res, 200, out, req);
      }

      if (p === "/api/stream/input" && req.method === "POST") {
        const body = await appKit.readJsonBody(req);
        const out = await browser.sendInput({
          type: body.type,
          nx: body.nx,
          ny: body.ny,
          deltaY: body.deltaY,
          key: body.key,
          text: body.text,
          submit: body.submit,
        });
        return sendJson(res, 200, out, req);
      }

      if (p === "/api/tv/switch" && req.method === "POST") {
        const body = await appKit.readJsonBody(req);
        const out = await orchestrator.switchRoom({
          fromDisplayId: body.fromDisplayId,
          toDisplayId: body.toDisplayId,
        });
        return sendJson(res, 200, out, req);
      }

      if (p === "/api/tv/stop" && req.method === "POST") {
        const body = await appKit.readJsonBody(req);
        const out = await orchestrator.stopDisplay({
          displayId: body.displayId || defaultDisplayId,
          pauseBrowser: body.pauseBrowser !== false,
        });
        return sendJson(res, 200, out, req);
      }

      if (p === "/api/bookmarks" && req.method === "GET") {
        return sendJson(res, 200, { ok: true, bookmarks: bookmarks.list() }, req);
      }

      if (p === "/api/bookmarks" && req.method === "POST") {
        const body = await appKit.readJsonBody(req);
        const entry = bookmarks.add({
          title: body.title,
          url: body.url,
          serviceId: body.serviceId || null,
        });
        return sendJson(res, 201, { ok: true, bookmark: entry, bookmarks: bookmarks.list() }, req);
      }

      if (p.startsWith("/api/bookmarks/") && req.method === "DELETE") {
        const id = decodeURIComponent(p.slice("/api/bookmarks/".length));
        const removed = bookmarks.remove(id);
        if (!removed) return sendJson(res, 404, { ok: false, error: "Bookmark not found" }, req);
        return sendJson(res, 200, { ok: true, id, bookmarks: bookmarks.list() }, req);
      }

      if (p === "/api/discs" && req.method === "GET") {
        const snap = await orchestrator.getDiscSnapshot();
        return sendJson(res, 200, { ok: true, ...snap }, req);
      }

      if (p === "/api/discs/cast" && req.method === "POST") {
        const body = await appKit.readJsonBody(req);
        const out = await orchestrator.castDisc({
          displayId: body.displayId || defaultDisplayId,
          source: body.source || "disc",
          title: body.title || null,
          fileRel: body.fileRel || null,
          resume: body.resume || "auto",
        });
        return sendJson(res, 200, out, req);
      }

      if (p === "/api/discs/control" && req.method === "POST") {
        const body = await appKit.readJsonBody(req);
        const out = await orchestrator.controlDisc({
          command: body.command,
          value: body.value !== undefined ? body.value : null,
          eject: Boolean(body.eject),
        });
        return sendJson(res, 200, out, req);
      }

      if (p === "/api/games" && req.method === "GET") {
        const q = urlObj.searchParams.get("q") || "";
        const system = urlObj.searchParams.get("system") || "";
        const limit = parseInt(urlObj.searchParams.get("limit") || "30", 10) || 30;
        const snap = await orchestrator.getGameSnapshot({ q, system, limit });
        return sendJson(res, 200, { ok: true, ...snap }, req);
      }

      if (p === "/api/games/cast" && req.method === "POST") {
        const body = await appKit.readJsonBody(req);
        const out = await orchestrator.castGame({
          displayId: body.displayId || defaultDisplayId,
          game: body.game,
        });
        return sendJson(res, 200, out, req);
      }

      if (p === "/api/games/stop" && req.method === "POST") {
        const body = await appKit.readJsonBody(req);
        const out = await orchestrator.stopDisplay({
          displayId: body.displayId || defaultDisplayId,
          pauseBrowser: false,
        });
        return sendJson(res, 200, out, req);
      }

      if (req.method === "GET" || req.method === "HEAD") {
        return handleStatic(rawPath, req, res);
      }

      return sendJson(res, 404, { ok: false, error: "Not found" }, req);
    } catch (err) {
      const code = err && err.statusCode ? err.statusCode : 500;
      return sendJson(res, code, { ok: false, error: err.message || "Internal error" }, req);
    }
  });

  async function start() {
    if (bus && typeof bus.start === "function") bus.start();
    await new Promise((resolve) => server.listen(port, "0.0.0.0", resolve));
    const addr = server.address();
    console.log(`[media-caster] listening on http://0.0.0.0:${addr.port}${basePath || "/"} (node=${nodeId})`);
    return { port: addr.port, basePath };
  }

  async function stop() {
    cdp.close();
    if (bus && typeof bus.stop === "function") bus.stop();
    await new Promise((resolve) => server.close(() => resolve()));
  }

  return {
    server,
    start,
    stop,
    browser,
    bookmarks,
    orchestrator,
  };
}

if (require.main === module) {
  const app = createMediaCasterApp();
  app.start().catch((err) => {
    console.error("[media-caster] fatal:", err);
    process.exit(1);
  });
  const shutdown = () => {
    app.stop().finally(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

module.exports = {
  createMediaCasterApp,
};
