"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
process.env.POCKET_CLOUD_SITE_CONFIG = "none";

const {
  STREAMING_SERVICES,
  getServiceById,
  detectServiceFromUrl,
  normalizeHttpUrl,
  buildLaunchUrl,
  createBookmarkStore,
} = require("../lib/services");
const { createCdpClient } = require("../lib/cdp-client");
const { extractCatalogFromPage, scrollCatalogMore } = require("../lib/catalog-scraper");
const { createBrowserController } = require("../lib/browser-controller");
const { createRpcClient } = require("../lib/rpc");
const { createTvOrchestrator, buildPiStartMoonlightCmd } = require("../lib/tv-orchestrator");
const { assertPublicHttpUrl } = require("../lib/img-proxy");
const { createMediaCasterApp } = require("../server");

function makeMockCdp(initialUrl = "https://www.netflix.com/watch/123") {
  let reachable = true;
  let currentUrl = initialUrl;
  const calls = [];
  const evalResults = [];

  return {
    calls,
    setReachable(v) {
      reachable = Boolean(v);
    },
    queueEval(val) {
      evalResults.push(val);
    },
    async isReachable() {
      return reachable;
    },
    async navigate(url) {
      calls.push({ method: "navigate", url });
      currentUrl = url;
      return {};
    },
    async send(method, params) {
      calls.push({ method, params });
      return {};
    },
    async evaluate(expr) {
      calls.push({ method: "evaluate", expr });
      if (evalResults.length) return evalResults.shift();
      if (expr.includes("needsAuth")) {
        return {
          serviceId: "youtube",
          url: currentUrl,
          title: "YouTube",
          needsAuth: false,
          authReason: null,
          sections: ["Recommended"],
          quickTabs: [{ id: "home", label: "Home", url: "https://www.youtube.com/" }],
          items: [
            {
              id: "item-0",
              title: "Cool Video",
              subtitle: "Creator · 100K views",
              duration: "10:12",
              thumb: "https://i.ytimg.com/vi/abc123/hqdefault.jpg",
              href: "https://www.youtube.com/watch?v=abc123",
              clickIndex: 0,
              section: "Recommended",
            },
          ],
          count: 1,
        };
      }
      if (expr.includes("viewportWidth")) {
        return {
          url: currentUrl,
          title: "Netflix — Stranger Things",
          viewportWidth: 1280,
          viewportHeight: 720,
          fullscreen: true,
          hasVideo: true,
          paused: false,
          currentTime: 120,
          duration: 3000,
          muted: false,
          volume: 85,
        };
      }
      return { usedVideo: true, paused: true, clicked: true, label: "Skip Intro" };
    },
    async startScreencast(_opts, onFrame) {
      calls.push({ method: "startScreencast" });
      onFrame({ buffer: Buffer.from([0xff, 0xd8, 0xff, 0xd9]), metadata: {} });
      return async () => {
        calls.push({ method: "stopScreencast" });
      };
    },
    async setUserAgent(ua) {
      calls.push({ method: "setUserAgent", ua });
      return {};
    },
    async captureScreenshot() {
      calls.push({ method: "captureScreenshot" });
      return Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    },
    async dispatchClick(x, y) {
      calls.push({ method: "dispatchClick", x, y });
      return { x, y };
    },
    async dispatchScroll(x, y, deltaY) {
      calls.push({ method: "dispatchScroll", x, y, deltaY });
      return { x, y, deltaY };
    },
    async dispatchKey(key) {
      calls.push({ method: "dispatchKey", key });
      return { key };
    },
    async insertText(text, opts) {
      calls.push({ method: "insertText", text, opts });
      return { length: text.length, submitted: Boolean(opts && opts.submit) };
    },
    close() {
      calls.push({ method: "close" });
    },
  };
}

function httpGetRaw(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) });
      });
    }).on("error", reject);
  });
}

function httpReqJson(url, method = "GET", body = null) {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? JSON.stringify(body) : null;
    const req = http.request(
      url,
      {
        method,
        headers: payload
          ? { "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(payload)) }
          : {},
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          resolve({ status: res.statusCode, data: JSON.parse(text) });
        });
      }
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

describe("services & bookmarks", () => {
  it("exposes the 5 pinned streaming services and detects URLs", () => {
    const ids = STREAMING_SERVICES.map((s) => s.id);
    assert.deepEqual(ids, ["netflix", "youtube", "disney", "max", "prime"]);
    assert.equal(getServiceById("MAX").name, "HBO Max");
    assert.equal(detectServiceFromUrl("https://www.netflix.com/watch/80057281").id, "netflix");
    assert.equal(detectServiceFromUrl("https://youtu.be/dQw4w9WgXcQ").id, "youtube");
    assert.equal(detectServiceFromUrl("https://www.disneyplus.com/home").id, "disney");
    assert.equal(detectServiceFromUrl("https://play.max.com/video/watch").id, "max");
    assert.equal(detectServiceFromUrl("https://www.amazon.com/gp/video/detail/B00").id, "prime");
  });

  it("validates URLs and builds search launch URLs", () => {
    assert.throws(() => normalizeHttpUrl("javascript:alert(1)"), /Only http/);
    assert.equal(normalizeHttpUrl("www.netflix.com/browse"), "https://www.netflix.com/browse");
    const yt = buildLaunchUrl({ serviceId: "youtube", query: "lo fi beats" });
    assert.equal(yt.url, "https://www.youtube.com/results?search_query=lo%20fi%20beats");
    assert.equal(yt.service.id, "youtube");
  });

  it("persists bookmarks CRUD to JSON file", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mc-bm-"));
    try {
      const bmPath = path.join(tmpDir, "bookmarks.json");
      const store = createBookmarkStore(bmPath);
      const added = store.add({ title: "My Show", url: "https://www.netflix.com/title/800" });
      assert.equal(added.serviceId, "netflix");
      assert.equal(store.list().length, 1);
      assert.equal(store.remove(added.id), true);
      assert.equal(store.list().length, 0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("browser-controller", () => {
  it("builds Widevine/Sunshine-safe Chrome flags and launches when CDP unreachable", async () => {
    const cdp = makeMockCdp();
    let probeCount = 0;
    cdp.isReachable = async () => {
      probeCount += 1;
      return probeCount >= 2;
    };
    const dockerCalls = [];
    const execDocker = async (args) => {
      dockerCalls.push(args);
      if (args.join(" ").includes("command -v google-chrome-stable")) {
        return { stdout: "/usr/bin/google-chrome-stable\n", stderr: "" };
      }
      return { stdout: "", stderr: "" };
    };

    const bc = createBrowserController({
      cdp,
      execDocker,
      sleep: async () => {},
    });
    const flags = bc.buildChromeFlags("https://www.netflix.com/browse");
    assert.ok(flags.includes("--disable-gpu-compositing"));
    assert.ok(flags.includes("--remote-debugging-port=9222"));

    const res = await bc.openService({ serviceId: "netflix" });
    assert.equal(res.ok, true);
    assert.equal(res.startedBrowser, true);
    assert.ok(dockerCalls.some((a) => {
      const joined = a.join(" ");
      return joined.includes("google-chrome-stable") && joined.includes("--user-data-dir");
    }));
  });

  it("routes media controls, normalized clicks, keys, typing, and screenshots via CDP", async () => {
    const cdp = makeMockCdp("https://www.youtube.com/watch?v=abc");
    const dockerCalls = [];
    const bc = createBrowserController({
      cdp,
      execDocker: async (args) => {
        dockerCalls.push(args);
        return { stdout: "", stderr: "" };
      },
    });

    await bc.controlMedia({ command: "toggle" });
    await bc.controlMedia({ command: "seekDelta", value: 15 });
    await bc.controlMedia({ command: "skip" });
    await bc.controlMedia({ command: "volume", value: 65 });
    assert.ok(dockerCalls.some((a) => a.join(" ").includes("pactl set-sink-volume @DEFAULT_SINK@ 65%")));

    const clickRes = await bc.sendInput({ type: "click", nx: 0.5, ny: 0.25 });
    assert.equal(clickRes.x, 640);
    assert.equal(clickRes.y, 180);

    await bc.sendInput({ type: "key", key: "ArrowDown" });
    await bc.sendInput({ type: "type", text: "dune", submit: true });
    const shot = await bc.captureScreen();
    assert.equal(shot.contentType, "image/jpeg");
    assert.ok(shot.buffer.length > 0);
  });
});

describe("tv-orchestrator", () => {
  it("handles stream cast, room switch, disc handoff, and game cast", async () => {
    const execCalls = [];
    const httpCalls = [];
    const cdp = makeMockCdp();
    const browser = createBrowserController({
      cdp,
      execDocker: async () => ({ stdout: "/usr/bin/google-chrome-stable\n", stderr: "" }),
    });

    const fakeRpc = {
      async getClusterNodes() {
        return [
          { nodeId: "media-box-1", online: true, lanIp: "192.0.2.35", services: [] },
          { nodeId: "media-box-2", online: true, lanIp: "192.0.2.54", services: [] },
        ];
      },
      async execOnNode(node, cmd) {
        execCalls.push({ nodeId: node.nodeId, cmd });
        if (cmd.includes("KODI_READY")) return { ok: true, stdout: "KODI_READY\n", stderr: "" };
        return { ok: true, stdout: "", stderr: "" };
      },
      resolveAppUrl(_nodes, _name, fb) {
        return fb;
      },
      async httpRequestJson(url, opts = {}) {
        httpCalls.push({ url, method: opts.method || "GET", body: opts.body });
        if (url.endsWith("/api/state")) {
          return { ok: true, status: 200, data: { disc: { inserted: true, title: "Planet Earth" }, library: [] } };
        }
        return { ok: true, status: 200, data: { ok: true } };
      },
    };

    const orch = createTvOrchestrator({
      rpc: fakeRpc,
      browser,
      sunshineHostIp: "192.0.2.26",
      sleep: async () => {},
      execDocker: async () => ({ stdout: "", stderr: "" }),
    });

    // 1. Cast Netflix to Downstairs TV
    const streamOut = await orch.castStream({ displayId: "media-box-1", serviceId: "netflix" });
    assert.equal(streamOut.session.mode, "stream");
    assert.ok(execCalls.some((c) => c.nodeId === "media-box-1" && c.cmd.includes("192.0.2.26")));

    // 2. Switch room Downstairs -> Upstairs
    const swOut = await orch.switchRoom({ fromDisplayId: "media-box-1", toDisplayId: "media-box-2" });
    assert.equal(swOut.session.displayId, "media-box-2");
    assert.ok(execCalls.some((c) => c.nodeId === "media-box-1" && c.cmd.includes("kodi-standalone")));
    assert.ok(execCalls.some((c) => c.nodeId === "media-box-2" && c.cmd.includes("192.0.2.26")));

    // 3. Cast Disc to Upstairs TV (restores Kodi first, then calls Disc Caster)
    const discOut = await orch.castDisc({ displayId: "media-box-2", source: "disc", title: "Planet Earth" });
    assert.equal(discOut.session.mode, "disc");
    assert.ok(httpCalls.some((c) => c.url.endsWith("/api/cast") && c.body.target === "kodi:media-box-2"));

    // 4. Cast Game to Downstairs TV
    const gameOut = await orch.castGame({
      displayId: "media-box-1",
      game: { title: "Super Mario 64", system: "n64", hostId: "server-1", sourceType: "retropie" },
    });
    assert.equal(gameOut.session.mode, "game");
    assert.ok(httpCalls.some((c) => c.url.endsWith("/api/cast/launch") && c.body.displayId === "media-box-1"));

    // 5. Stop Downstairs TV
    const stopOut = await orch.stopDisplay({ displayId: "media-box-1" });
    assert.equal(stopOut.stoppedMode, "game");
    assert.ok(httpCalls.some((c) => c.url.endsWith("/api/cast/stop")));
  });
});

describe("media-caster HTTP API", () => {
  it("serves overview, stream controls, bookmarks, screenshots, and static UI", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mc-srv-"));
    const cdp = makeMockCdp();
    const browser = createBrowserController({
      cdp,
      execDocker: async () => ({ stdout: "/usr/bin/google-chrome-stable\n", stderr: "" }),
    });
    const fakeRpc = {
      async getClusterNodes() {
        return [{ nodeId: "media-box-1", online: true, lanIp: "192.0.2.35", services: [] }];
      },
      async execOnNode() {
        return { ok: true, stdout: "", stderr: "" };
      },
      resolveAppUrl(_nodes, _name, fb) {
        return fb;
      },
      async httpRequestJson() {
        return { ok: true, status: 200, data: { disc: { inserted: false }, library: [], history: [], games: [], systems: [] } };
      },
    };
    const orchestrator = createTvOrchestrator({
      rpc: fakeRpc,
      browser,
      execDocker: async () => ({ stdout: "", stderr: "" }),
    });

    const app = createMediaCasterApp({
      port: 0,
      disableMqtt: true,
      dataDir: tmpDir,
      cdp,
      browser,
      rpc: fakeRpc,
      orchestrator,
    });

    const info = await app.start();
    const base = `http://127.0.0.1:${info.port}/media-caster`;
    try {
      const health = await httpReqJson(`${base}/api/health`);
      assert.equal(health.status, 200);
      assert.equal(health.data.ok, true);
      assert.equal(health.data.app, "media-caster");

      const ov = await httpReqJson(`${base}/api/overview`);
      assert.equal(ov.status, 200);
      assert.equal(ov.data.services.length, 5);

      const launch = await httpReqJson(`${base}/api/stream/launch`, "POST", {
        displayId: "tablet",
        serviceId: "youtube",
      });
      assert.equal(launch.status, 200);
      assert.equal(launch.data.session.serviceId, "youtube");

      const ctrl = await httpReqJson(`${base}/api/stream/control`, "POST", { command: "skip" });
      assert.equal(ctrl.status, 200);

      const inp = await httpReqJson(`${base}/api/stream/input`, "POST", { type: "click", nx: 0.5, ny: 0.5 });
      assert.equal(inp.status, 200);

      const screen = await httpGetRaw(`${base}/api/stream/screen`);
      assert.equal(screen.status, 200);
      assert.equal(screen.headers["content-type"], "image/jpeg");
      assert.ok(screen.body.length > 0);

      const bmCreate = await httpReqJson(`${base}/api/bookmarks`, "POST", {
        title: "YouTube Home",
        url: "https://www.youtube.com/",
      });
      assert.equal(bmCreate.status, 201);
      const bmDel = await httpReqJson(`${base}/api/bookmarks/${bmCreate.data.bookmark.id}`, "DELETE");
      assert.equal(bmDel.status, 200);
      assert.equal(bmDel.data.bookmarks.length, 0);

      const ui = await httpGetRaw(`${base}/`);
      assert.equal(ui.status, 200);
      assert.ok(ui.body.toString("utf8").includes("Media Caster"));

      const manifest = await httpGetRaw(`${base}/manifest.json`);
      assert.equal(manifest.status, 200);
      assert.ok(JSON.parse(manifest.body.toString("utf8")).share_target);

      const browseOut = await httpReqJson(`${base}/api/browse`, "POST", { serviceId: "youtube" });
      assert.equal(browseOut.status, 200);
      assert.equal(browseOut.data.catalog.items.length, 1);
      assert.equal(browseOut.data.catalog.items[0].title, "Cool Video");

      const catGet = await httpReqJson(`${base}/api/browse/catalog`);
      assert.equal(catGet.status, 200);
      assert.equal(catGet.data.catalog.count, 1);

      const moreOut = await httpReqJson(`${base}/api/browse/more`, "POST");
      assert.equal(moreOut.status, 200);

      const playOut = await httpReqJson(`${base}/api/browse/play`, "POST", {
        displayId: "tablet",
        href: "https://www.youtube.com/watch?v=abc123",
        title: "Cool Video",
        serviceId: "youtube",
      });
      assert.equal(playOut.status, 200);
      assert.equal(playOut.data.session.title, "Cool Video");

      const castCur = await httpReqJson(`${base}/api/browse/cast-current`, "POST", { displayId: "tablet" });
      assert.equal(castCur.status, 200);

      const blockedImg = await httpReqJson(`${base}/api/img-proxy?url=${encodeURIComponent("http://127.0.0.1:8080/secret.png")}`);
      assert.equal(blockedImg.status, 403);

      const mjpegChunk = await new Promise((resolve, reject) => {
        const req = http.get(`${base}/api/stream/mjpeg`, (res) => {
          assert.equal(res.statusCode, 200);
          assert.ok(String(res.headers["content-type"]).includes("multipart/x-mixed-replace"));
          res.once("data", (chunk) => {
            req.destroy();
            resolve(chunk);
          });
        });
        req.on("error", reject);
      });
      assert.ok(mjpegChunk.toString("utf8").includes("--frame"));
    } finally {
      await app.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("cdp screencast, catalog scraper & img-proxy", () => {
  it("streams screencast frames and sends ack via CDP WebSocket", async () => {
    const sent = [];
    class FakeWs {
      constructor() {
        this.readyState = 1;
        this.listeners = new Map();
        setTimeout(() => this.emit("open", {}), 0);
      }
      addEventListener(ev, fn) {
        if (!this.listeners.has(ev)) this.listeners.set(ev, []);
        this.listeners.get(ev).push(fn);
      }
      emit(ev, payload) {
        for (const fn of this.listeners.get(ev) || []) fn(payload);
      }
      send(raw) {
        const msg = JSON.parse(raw);
        sent.push(msg);
        if (msg.method === "Page.startScreencast") {
          setTimeout(() => {
            this.emit("message", {
              data: JSON.stringify({
                method: "Page.screencastFrame",
                params: { data: Buffer.from("jpegdata").toString("base64"), sessionId: 42, metadata: {} },
              }),
            });
          }, 5);
        }
        if (msg.id) {
          setTimeout(() => {
            this.emit("message", { data: JSON.stringify({ id: msg.id, result: {} }) });
          }, 1);
        }
      }
      close() {
        this.readyState = 3;
      }
    }

    const cdp = createCdpClient({
      fetchJson: async () => [{ id: "p1", type: "page", url: "https://youtube.com", webSocketDebuggerUrl: "ws://fake/p1" }],
      WebSocket: FakeWs,
    });

    const frames = [];
    const stop = await cdp.startScreencast({ quality: 60 }, (frame) => frames.push(frame));
    await new Promise((r) => setTimeout(r, 25));
    await stop();
    await cdp.setUserAgent("SmartTV");
    cdp.close();

    assert.equal(frames.length, 1);
    assert.equal(frames[0].buffer.toString("utf8"), "jpegdata");
    assert.ok(sent.some((m) => m.method === "Page.screencastFrameAck" && m.params.sessionId === 42));
    assert.ok(sent.some((m) => m.method === "Page.stopScreencast"));
    assert.ok(sent.some((m) => m.method === "Emulation.setUserAgentOverride" && m.params.userAgent === "SmartTV"));
  });

  it("extracts YouTube/Netflix catalogs, detects needsAuth, and scrolls for more", async () => {
    const cdp = makeMockCdp("https://www.netflix.com/login");
    cdp.queueEval({
      serviceId: "netflix",
      url: "https://www.netflix.com/login",
      title: "Netflix",
      needsAuth: true,
      authReason: "sign-in",
      sections: [],
      quickTabs: [],
      items: [],
    });
    const loginCat = await extractCatalogFromPage(cdp);
    assert.equal(loginCat.needsAuth, true);
    assert.equal(loginCat.authReason, "sign-in");

    const moreCat = await scrollCatalogMore(cdp, { amount: 900, waitMs: 5 });
    assert.equal(moreCat.count, 1);
  });

  it("blocks private, loopback, non-http URLs and rejects SVG MIME in img-proxy", async () => {
    await assert.rejects(() => assertPublicHttpUrl("http://127.0.0.1/a.jpg"), /blocked/i);
    await assert.rejects(() => assertPublicHttpUrl("http://172.16.0.5/a.jpg"), /blocked/i);
    await assert.rejects(() => assertPublicHttpUrl("http://localhost:8080/a.jpg"), /blocked/i);
    await assert.rejects(() => assertPublicHttpUrl("file:///etc/passwd"), /Only http/i);
    const ok = await assertPublicHttpUrl("https://i.ytimg.com/vi/abc/hqdefault.jpg", async () => [{ address: "142.250.190.46" }]);
    assert.equal(ok.hostname, "i.ytimg.com");

    const svgSrv = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "image/svg+xml" });
      res.end("<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>");
    });
    await new Promise((r) => svgSrv.listen(0, "127.0.0.1", r));
    try {
      const { createImageProxy } = require("../lib/img-proxy");
      const proxy = createImageProxy({ assertUrlFn: async (u) => new URL(u) });
      const sPort = svgSrv.address().port;
      await assert.rejects(() => proxy.fetchImage(`http://127.0.0.1:${sPort}/xss.svg`), /not an allowed raster/i);
    } finally {
      await new Promise((r) => svgSrv.close(r));
    }
  });

  it("rpc.execOnNode posts { command, timeoutMs } to /api/exec and buildPiStartMoonlightCmd prefers moonlight.sh", async () => {
    const reqs = [];
    const rpc = createRpcClient({
      clusterAgentUrl: "http://127.0.0.1:8088",
      clusterToken: "test-tok",
      httpRequestJson: async (url, opts) => {
        reqs.push({ url, opts });
        if (url.endsWith("/api/cluster/overview")) {
          return {
            ok: true,
            status: 200,
            data: {
              nodes: [
                {
                  nodeId: "media-box-2",
                  online: true,
                  status: { lanIp: "192.0.2.54", port: 8080, platform: "linux", services: [] },
                },
              ],
            },
          };
        }
        if (url === "http://192.0.2.54:8080/api/exec") {
          return { ok: true, status: 200, data: { exitCode: 0, stdout: "OK\n", stderr: "" } };
        }
        return { ok: false, status: 404, data: {} };
      },
    });

    const out = await rpc.execOnNode("media-box-2", "echo hi", 4000);
    assert.equal(out.ok, true);
    assert.equal(out.exitCode, 0);
    const execReq = reqs.find((r) => r.url.endsWith("/api/exec"));
    assert.ok(execReq);
    assert.deepEqual(execReq.opts.body, { command: "echo hi", timeoutMs: 4000 });
    assert.equal(execReq.opts.headers["X-Cluster-Token"], "test-tok");

    const mlCmd = buildPiStartMoonlightCmd("192.0.2.26", "Desktop");
    const shIdx = mlCmd.indexOf("/opt/retropie/supplementary/moonlight/moonlight.sh");
    const binIdx = mlCmd.indexOf("/opt/retropie/supplementary/moonlight/bin/moonlight");
    assert.ok(shIdx >= 0 && binIdx > shIdx);
  });

  it("supports air-gapped vault status and CDP auto-login without leaking secrets", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mc-vault-api-"));
    const cdp = makeMockCdp("https://www.netflix.com/login");
    const origEval = cdp.evaluate.bind(cdp);
    cdp.evaluate = async (expr) => {
      if (expr.includes("FOCUS_VISIBLE") || expr.includes("offsetParent") && expr.includes("sels")) {
        return { found: true, selector: 'input[type="email"]', type: "email" };
      }
      if (expr.includes("submitSelectors")) {
        return { clicked: true, selector: 'button[type="submit"]' };
      }
      return origEval(expr);
    };
    const browser = createBrowserController({
      cdp,
      execDocker: async () => ({ stdout: "/usr/bin/google-chrome-stable\n", stderr: "" }),
    });
    const fakeVault = {
      async getMetadataStatus() {
        return {
          configured: true,
          keyPresent: true,
          keyFingerprint: "abcdef123456",
          serviceAccountPresent: true,
          sheetUrl: "http://localhost:3000/#sheet=test",
          entries: [{ site: "Netflix", serviceId: "netflix", hasUsername: true, hasPassword: true, canDecrypt: true }],
        };
      },
      async resolveSecret(q) {
        assert.equal(q, "netflix");
        return { site: "Netflix", serviceId: "netflix", username: "hidden-user@example.com", password: "TopSecretPassword!" };
      },
    };
    const fakeRpc = {
      async getClusterNodes() { return []; },
      resolveAppUrl(_n, _a, fb) { return fb; },
    };

    const app = createMediaCasterApp({
      port: 0,
      disableMqtt: true,
      dataDir: tmpDir,
      cdp,
      browser,
      rpc: fakeRpc,
      vaultClient: fakeVault,
      orchestrator: createTvOrchestrator({ rpc: fakeRpc, browser, execDocker: async () => ({ stdout: "", stderr: "" }) }),
    });
    const info = await app.start();
    const base = `http://127.0.0.1:${info.port}/media-caster`;
    try {
      const st = await httpReqJson(`${base}/api/vault/status`);
      assert.equal(st.status, 200);
      assert.equal(st.data.configured, true);
      assert.deepEqual(st.data.availableServices, ["netflix"]);
      assert.equal(JSON.stringify(st.data).includes("TopSecretPassword!"), false);
      assert.equal(JSON.stringify(st.data).includes("hidden-user@example.com"), false);

      const loginRes = await httpReqJson(`${base}/api/stream/vault-login`, "POST", { serviceId: "netflix" });
      assert.equal(loginRes.status, 200);
      assert.equal(loginRes.data.filledUsername, true);
      assert.equal(loginRes.data.filledPassword, true);
      assert.equal(JSON.stringify(loginRes.data).includes("TopSecretPassword!"), false);
      assert.equal(JSON.stringify(loginRes.data).includes("hidden-user@example.com"), false);

      const typed = cdp.calls.filter((c) => c.method === "insertText").map((c) => c.text);
      assert.deepEqual(typed, ["hidden-user@example.com", "TopSecretPassword!"]);
    } finally {
      await app.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
