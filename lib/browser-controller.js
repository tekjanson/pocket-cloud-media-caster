"use strict";

const { execFile } = require("child_process");
const { createCdpClient } = require("./cdp-client");
const { buildLaunchUrl, detectServiceFromUrl } = require("./services");
const { extractCatalogFromPage, scrollCatalogMore, activateCatalogItem } = require("./catalog-scraper");

const SMART_TV_USER_AGENT =
  "Mozilla/5.0 (SMART-TV; Linux; Tizen 6.0) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/4.0 Chrome/76.0.3809.146 TV Safari/537.36";

const CATEGORY_URLS = {
  youtube: {
    home: "https://www.youtube.com/",
    subscriptions: "https://www.youtube.com/feed/subscriptions",
    history: "https://www.youtube.com/feed/history",
    live: "https://www.youtube.com/channel/UC4R8DWoMoI7CAwX8_LjQHig",
  },
};

function defaultExecDocker(args, { timeoutMs = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile("docker", args, { timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        const msg = (stderr || err.message || "docker command failed").trim();
        return reject(Object.assign(new Error(msg), { code: err.code, stdout, stderr }));
      }
      resolve({ stdout: String(stdout || ""), stderr: String(stderr || "") });
    });
  });
}

function shellQuote(val) {
  return `'${String(val || "").replace(/'/g, `'\\''`)}'`;
}

const SKIP_BUTTON_JS = `(() => {
  const selectors = [
    '.ytp-ad-skip-button',
    '.ytp-ad-skip-button-modern',
    '.ytp-skip-ad-button',
    '[data-uia="player-skip-intro"]',
    '[data-uia="player-skip-recap"]',
    '[data-uia="next-episode-seamless-button"]',
    '[data-testid="skip-button"]',
    '.skip__button',
    '.atvwebplayersdk-skipelement-button',
    '.atvwebplayersdk-nextupcard-button'
  ];
  for (const sel of selectors) {
    const el = document.querySelector(sel);
    if (el && el.offsetParent !== null) {
      el.click();
      return { clicked: true, label: (el.innerText || sel).trim().slice(0, 60) };
    }
  }
  const btns = Array.from(document.querySelectorAll('button, [role="button"]'));
  for (const btn of btns) {
    const txt = (btn.innerText || btn.getAttribute('aria-label') || '').trim();
    if (/^(skip(\\s+(intro|recap|ad|ads))?|next\\s+episode|continue\\s+watching)$/i.test(txt) && btn.offsetParent !== null) {
      btn.click();
      return { clicked: true, label: txt.slice(0, 60) };
    }
  }
  return { clicked: false };
})()`;

const PLAYER_STATE_JS = `(() => {
  const vids = Array.from(document.querySelectorAll('video'));
  let best = null;
  let bestArea = -1;
  for (const v of vids) {
    const r = v.getBoundingClientRect();
    const area = (r.width || 0) * (r.height || 0);
    if (area > bestArea || (!best && v)) {
      best = v;
      bestArea = area;
    }
  }
  return {
    url: location.href,
    title: document.title || '',
    viewportWidth: window.innerWidth || 1280,
    viewportHeight: window.innerHeight || 720,
    fullscreen: Boolean(document.fullscreenElement),
    hasVideo: Boolean(best),
    paused: best ? Boolean(best.paused) : true,
    currentTime: best && Number.isFinite(best.currentTime) ? Math.floor(best.currentTime) : 0,
    duration: best && Number.isFinite(best.duration) ? Math.floor(best.duration) : 0,
    muted: best ? Boolean(best.muted) : false,
    volume: best && Number.isFinite(best.volume) ? Math.round(best.volume * 100) : 100
  };
})()`;

/**
 * Controls the centralized persistent Google Chrome session running inside steam-headless.
 */
function createBrowserController(opts = {}) {
  const container = opts.container || process.env.CHROME_CONTAINER || "steam-headless";
  const profileDir = opts.profileDir || process.env.CHROME_PROFILE_DIR || "/home/steamheadless/.config/media-caster-chrome";
  const cdpHost = opts.cdpHost || process.env.CDP_HOST || "127.0.0.1";
  const cdpPort = parseInt(opts.cdpPort || process.env.CDP_PORT || "9222", 10) || 9222;
  const execDocker = opts.execDocker || defaultExecDocker;
  const cdp = opts.cdp || createCdpClient({ host: cdpHost, port: cdpPort });
  const sleep = opts.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));

  let cachedChromeInstalled = null;
  let usingTvUserAgent = false;

  async function ensureDesktopUserAgent() {
    if (!usingTvUserAgent) return;
    usingTvUserAgent = false;
    if (typeof cdp.setUserAgent === "function") {
      await cdp.setUserAgent("").catch(() => {});
    }
  }

  function buildChromeFlags(initialUrl = "about:blank") {
    return [
      `--user-data-dir=${profileDir}`,
      `--remote-debugging-port=${cdpPort}`,
      "--remote-debugging-address=127.0.0.1",
      "--start-fullscreen",
      "--window-size=1280,720",
      "--no-first-run",
      "--no-default-browser-check",
      "--autoplay-policy=no-user-gesture-required",
      "--disable-infobars",
      "--disable-session-crashed-bubble",
      "--disable-features=HardwareMediaKeyHandling",
      "--disable-gpu-compositing",
      initialUrl || "about:blank",
    ];
  }

  async function isChromeInstalled({ force = false } = {}) {
    if (cachedChromeInstalled !== null && !force) return cachedChromeInstalled;
    try {
      const res = await execDocker(["exec", container, "bash", "-lc", "command -v google-chrome-stable"], { timeoutMs: 3500 });
      cachedChromeInstalled = Boolean(res.stdout && res.stdout.trim());
    } catch {
      cachedChromeInstalled = false;
    }
    return cachedChromeInstalled;
  }

  async function ensureBrowserRunning(initialUrl = "about:blank") {
    if (await cdp.isReachable()) {
      return { started: false, running: true };
    }

    const installed = await isChromeInstalled({ force: true });
    if (!installed) {
      throw Object.assign(
        new Error(`google-chrome-stable is not installed in '${container}'. Run ./scripts/setup-media-caster.sh first.`),
        { statusCode: 503 }
      );
    }

    const flags = buildChromeFlags(initialUrl).map(shellQuote).join(" ");
    const prepAndLaunch = [
      `mkdir -p ${shellQuote(profileDir)}`,
      `pgrep -u steamheadless -x chrome >/dev/null 2>&1 || rm -f ${shellQuote(profileDir + "/SingletonLock")} ${shellQuote(profileDir + "/SingletonCookie")} ${shellQuote(profileDir + "/SingletonSocket")}`,
      `XDG_RUNTIME_DIR=/run/user/1000 WAYLAND_DISPLAY=wayland-0 DISPLAY=:0 PULSE_SERVER=unix:/run/user/1000/pulse/native nohup google-chrome-stable ${flags} >/tmp/media-caster-chrome.log 2>&1 </dev/null &`,
    ].join(" && ");

    await execDocker(["exec", "-u", "steamheadless", container, "bash", "-lc", prepAndLaunch], { timeoutMs: 8000 });

    const deadline = Date.now() + 12000;
    while (Date.now() < deadline) {
      if (await cdp.isReachable()) {
        return { started: true, running: true };
      }
      await sleep(350);
    }
    throw Object.assign(new Error("Chrome started but CDP port did not respond within 12s"), { statusCode: 504 });
  }

  async function openService({ serviceId = null, url = null, query = null } = {}) {
    const resolved = buildLaunchUrl({ serviceId, url, query });
    const launchState = await ensureBrowserRunning(resolved.url);
    await ensureDesktopUserAgent();
    if (!launchState.started) {
      await cdp.navigate(resolved.url);
    }
    return {
      ok: true,
      url: resolved.url,
      service: resolved.service,
      startedBrowser: launchState.started,
    };
  }

  async function browseService({ serviceId = null, url = null, query = null, category = null } = {}) {
    let targetUrl = url;
    const svcKey = String(serviceId || "").trim().toLowerCase();
    const catKey = String(category || "").trim().toLowerCase();
    if (!targetUrl && svcKey && catKey && CATEGORY_URLS[svcKey] && CATEGORY_URLS[svcKey][catKey]) {
      targetUrl = CATEGORY_URLS[svcKey][catKey];
    }
    const resolved = buildLaunchUrl({ serviceId, url: targetUrl, query });
    const launchState = await ensureBrowserRunning(resolved.url);
    await ensureDesktopUserAgent();
    if (!launchState.started) {
      await cdp.navigate(resolved.url);
    }

    const hint = (resolved.service && resolved.service.id) || svcKey || null;
    let catalog = null;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await sleep(attempt === 0 ? 900 : 500);
      catalog = await extractCatalogFromPage(cdp, { serviceIdHint: hint }).catch(() => null);
      if (catalog && (catalog.needsAuth || catalog.items.length >= 4)) break;
    }
    if (hint === "youtube" && !query && !url && !category && catalog && !catalog.needsAuth && catalog.items.length === 0) {
      const liveFallbackUrl = CATEGORY_URLS.youtube.live;
      await cdp.navigate(liveFallbackUrl);
      for (let attempt = 0; attempt < 4; attempt += 1) {
        await sleep(attempt === 0 ? 1100 : 500);
        catalog = await extractCatalogFromPage(cdp, { serviceIdHint: "youtube" }).catch(() => catalog);
        if (catalog && catalog.items.length >= 4) break;
      }
    }
    if (!catalog) {
      catalog = await extractCatalogFromPage(cdp, { serviceIdHint: hint }).catch(() => ({
        serviceId: hint,
        url: resolved.url,
        title: "",
        needsAuth: false,
        authReason: null,
        sections: [],
        quickTabs: [],
        items: [],
        count: 0,
      }));
    }

    return {
      ok: true,
      url: catalog.url || resolved.url,
      service: resolved.service,
      startedBrowser: launchState.started,
      catalog,
    };
  }

  async function getCatalog() {
    if (!(await cdp.isReachable())) {
      return {
        serviceId: null,
        url: "",
        title: "",
        needsAuth: false,
        authReason: null,
        sections: [],
        quickTabs: [],
        items: [],
        count: 0,
      };
    }
    return extractCatalogFromPage(cdp);
  }

  async function loadMoreCatalog() {
    if (!(await cdp.isReachable())) {
      throw Object.assign(new Error("Browser is not running"), { statusCode: 409 });
    }
    return scrollCatalogMore(cdp);
  }

  async function playCatalogItem({ href = null, clickIndex = null, autoFullscreen = true } = {}) {
    await ensureBrowserRunning("about:blank");
    await ensureDesktopUserAgent();
    const act = await activateCatalogItem(cdp, { href, clickIndex });
    await sleep(1100);
    await cdp
      .evaluate(
        `(() => {
          const v = document.querySelector('video');
          if (!v) return false;
          if (v.paused) v.play().catch(() => {});
          if (${Boolean(autoFullscreen)} && !document.fullscreenElement) {
            const ytFs = document.querySelector('.ytp-fullscreen-button');
            if (ytFs) {
              ytFs.click();
            } else {
              const target = document.querySelector('#movie_player') || v;
              if (target && target.requestFullscreen) target.requestFullscreen().catch(() => {});
            }
          }
          return true;
        })()`,
        { userGesture: true }
      )
      .catch(() => {});
    return act;
  }

  async function openYouTubeTvMode() {
    await ensureBrowserRunning("https://www.youtube.com/tv");
    if (typeof cdp.setUserAgent === "function") {
      await cdp.setUserAgent(SMART_TV_USER_AGENT);
      usingTvUserAgent = true;
    }
    await cdp.navigate("https://www.youtube.com/tv");
    return { ok: true, url: "https://www.youtube.com/tv" };
  }

  async function getPlayerState() {
    const reachable = await cdp.isReachable();
    if (!reachable) {
      return {
        running: false,
        url: "",
        title: "",
        service: null,
        viewportWidth: 1280,
        viewportHeight: 720,
        fullscreen: false,
        hasVideo: false,
        paused: true,
        currentTime: 0,
        duration: 0,
        muted: false,
        volume: 100,
      };
    }
    try {
      const state = await cdp.evaluate(PLAYER_STATE_JS);
      const service = detectServiceFromUrl(state && state.url);
      return {
        running: true,
        ...(state || {}),
        service: service ? { id: service.id, name: service.name, badge: service.badge, color: service.color } : null,
      };
    } catch {
      return {
        running: true,
        url: "",
        title: "",
        service: null,
        viewportWidth: 1280,
        viewportHeight: 720,
        fullscreen: false,
        hasVideo: false,
        paused: true,
        currentTime: 0,
        duration: 0,
        muted: false,
        volume: 100,
      };
    }
  }

  async function setSystemVolume(pct) {
    const clamped = Math.max(0, Math.min(100, Math.round(Number(pct) || 0)));
    await execDocker(
      [
        "exec",
        "-u",
        "steamheadless",
        container,
        "bash",
        "-lc",
        `XDG_RUNTIME_DIR=/run/user/1000 PULSE_SERVER=unix:/run/user/1000/pulse/native pactl set-sink-volume @DEFAULT_SINK@ ${clamped}%`,
      ],
      { timeoutMs: 4000 }
    ).catch(() => {});
    return clamped;
  }

  async function controlMedia({ command, value = null } = {}) {
    const cmd = String(command || "").trim().toLowerCase();
    if (!cmd) throw Object.assign(new Error("Missing command"), { statusCode: 400 });

    if (!(await cdp.isReachable())) {
      throw Object.assign(new Error("Browser is not running yet — launch a streaming service first"), { statusCode: 409 });
    }

    if (cmd === "play" || cmd === "pause" || cmd === "toggle") {
      const res = await cdp.evaluate(`(() => {
        const v = document.querySelector('video');
        if (!v) return { usedVideo: false };
        if (${JSON.stringify(cmd)} === 'play') v.play();
        else if (${JSON.stringify(cmd)} === 'pause') v.pause();
        else if (v.paused) v.play();
        else v.pause();
        return { usedVideo: true, paused: v.paused };
      })()`);
      if (!res || !res.usedVideo) {
        await cdp.dispatchKey("Space");
      }
      return { ok: true, command: cmd, ...(res || {}) };
    }

    if (cmd === "seekdelta") {
      const delta = Number(value) || 0;
      const res = await cdp.evaluate(`(() => {
        const v = document.querySelector('video');
        if (!v) return { usedVideo: false };
        const dur = Number.isFinite(v.duration) ? v.duration : Infinity;
        v.currentTime = Math.max(0, Math.min(dur, (v.currentTime || 0) + (${delta})));
        return { usedVideo: true, currentTime: Math.floor(v.currentTime) };
      })()`);
      if (!res || !res.usedVideo) {
        await cdp.dispatchKey(delta < 0 ? "ArrowLeft" : "ArrowRight");
      }
      return { ok: true, command: cmd, delta, ...(res || {}) };
    }

    if (cmd === "seekto") {
      const sec = Math.max(0, Number(value) || 0);
      const res = await cdp.evaluate(`(() => {
        const v = document.querySelector('video');
        if (!v) return { usedVideo: false };
        const dur = Number.isFinite(v.duration) ? v.duration : Infinity;
        v.currentTime = Math.max(0, Math.min(dur, ${sec}));
        return { usedVideo: true, currentTime: Math.floor(v.currentTime) };
      })()`);
      return { ok: true, command: cmd, currentTime: res ? res.currentTime : sec };
    }

    if (cmd === "mute") {
      const res = await cdp.evaluate(`(() => {
        const v = document.querySelector('video');
        if (!v) return { usedVideo: false };
        v.muted = !v.muted;
        return { usedVideo: true, muted: v.muted };
      })()`);
      if (!res || !res.usedVideo) {
        await cdp.dispatchKey("m");
      }
      return { ok: true, command: cmd, ...(res || {}) };
    }

    if (cmd === "volume") {
      const clamped = Math.max(0, Math.min(100, Math.round(Number(value) || 0)));
      await cdp.evaluate(`(() => {
        const v = document.querySelector('video');
        if (v) { v.muted = false; v.volume = ${clamped / 100}; }
        return true;
      })()`).catch(() => {});
      await setSystemVolume(clamped);
      return { ok: true, command: cmd, volume: clamped };
    }

    if (cmd === "fullscreen") {
      const res = await cdp.evaluate(
        `(() => {
          const ytFs = document.querySelector('.ytp-fullscreen-button');
          if (ytFs) {
            ytFs.click();
            return { fullscreen: !document.fullscreenElement, toggled: true };
          }
          if (document.fullscreenElement) {
            document.exitFullscreen().catch(() => {});
            return { fullscreen: false, toggled: true };
          }
          const target = document.querySelector('#movie_player') || document.querySelector('video') || document.documentElement;
          if (target && target.requestFullscreen) {
            target.requestFullscreen().catch(() => {});
            return { fullscreen: true, toggled: true };
          }
          return { toggled: false };
        })()`,
        { userGesture: true }
      );
      if (!res || !res.toggled) {
        await cdp.dispatchKey("f");
      }
      return { ok: true, command: cmd, ...(res || {}) };
    }

    if (cmd === "skip") {
      const res = await cdp.evaluate(SKIP_BUTTON_JS);
      return { ok: true, command: cmd, ...(res || { clicked: false }) };
    }

    if (cmd === "back") {
      await cdp.evaluate("window.history.back()");
      return { ok: true, command: cmd };
    }

    if (cmd === "home") {
      const state = await getPlayerState();
      const svc = state.service ? detectServiceFromUrl(state.url) : null;
      if (svc) {
        await cdp.navigate(svc.url);
      }
      return { ok: true, command: cmd, url: svc ? svc.url : state.url };
    }

    if (cmd === "reload") {
      await cdp.send("Page.reload", {}, 6000);
      return { ok: true, command: cmd };
    }

    throw Object.assign(new Error(`Unsupported control command '${command}'`), { statusCode: 400 });
  }

  async function sendInput({ type, nx = 0.5, ny = 0.5, deltaY = 360, key = null, text = null, submit = false } = {}) {
    const kind = String(type || "").trim().toLowerCase();
    if (!(await cdp.isReachable())) {
      throw Object.assign(new Error("Browser is not running"), { statusCode: 409 });
    }
    const state = await getPlayerState();
    const vw = state.viewportWidth || 1280;
    const vh = state.viewportHeight || 720;

    if (kind === "click") {
      const x = Math.max(0, Math.min(vw - 1, Math.round((Number(nx) || 0) * vw)));
      const y = Math.max(0, Math.min(vh - 1, Math.round((Number(ny) || 0) * vh)));
      await cdp.dispatchClick(x, y);
      return { ok: true, type: kind, x, y, viewportWidth: vw, viewportHeight: vh };
    }

    if (kind === "scroll") {
      const x = Math.max(0, Math.min(vw - 1, Math.round((Number(nx) || 0.5) * vw)));
      const y = Math.max(0, Math.min(vh - 1, Math.round((Number(ny) || 0.5) * vh)));
      await cdp.dispatchScroll(x, y, Number(deltaY) || 360);
      return { ok: true, type: kind, x, y, deltaY: Number(deltaY) || 360 };
    }

    if (kind === "key") {
      if (!key) throw Object.assign(new Error("Missing key"), { statusCode: 400 });
      await cdp.dispatchKey(key);
      return { ok: true, type: kind, key };
    }

    if (kind === "type") {
      if (text == null) throw Object.assign(new Error("Missing text"), { statusCode: 400 });
      const res = await cdp.insertText(String(text), { submit: Boolean(submit) });
      return { ok: true, type: kind, ...res };
    }

    throw Object.assign(new Error(`Unsupported input type '${type}'`), { statusCode: 400 });
  }

  async function captureScreen() {
    if (!(await cdp.isReachable())) {
      throw Object.assign(new Error("Browser is not running"), { statusCode: 409 });
    }
    const state = await getPlayerState();
    const buffer = await cdp.captureScreenshot({ quality: 68, format: "jpeg" });
    return {
      buffer,
      contentType: "image/jpeg",
      width: state.viewportWidth || 1280,
      height: state.viewportHeight || 720,
    };
  }

  async function attachMjpegClient(res) {
    if (!(await cdp.isReachable())) {
      throw Object.assign(new Error("Browser is not running"), { statusCode: 409 });
    }
    const boundary = "frame";
    res.writeHead(200, {
      "Content-Type": `multipart/x-mixed-replace; boundary=${boundary}`,
      "Cache-Control": "no-store, no-cache, must-revalidate",
      Pragma: "no-cache",
      Connection: "keep-alive",
      "X-Content-Type-Options": "nosniff",
      "X-Accel-Buffering": "no",
    });

    function writeJpegFrame(buf) {
      if (!buf || !buf.length || res.writableEnded || res.destroyed) return;
      try {
        res.write(`--${boundary}\r\nContent-Type: image/jpeg\r\nContent-Length: ${buf.length}\r\n\r\n`);
        res.write(buf);
        res.write("\r\n");
      } catch {}
    }

    const initial = await cdp.captureScreenshot({ quality: 65, format: "jpeg" }).catch(() => null);
    if (initial) writeJpegFrame(initial);

    let stopCast = null;
    if (typeof cdp.startScreencast === "function") {
      stopCast = await cdp
        .startScreencast({ format: "jpeg", quality: 65, maxWidth: 1280, maxHeight: 720, everyNthFrame: 1 }, ({ buffer }) => {
          writeJpegFrame(buffer);
        })
        .catch(() => null);
    }

    const cleanup = () => {
      if (stopCast) {
        const fn = stopCast;
        stopCast = null;
        fn().catch(() => {});
      }
      if (!res.writableEnded) {
        try { res.end(); } catch {}
      }
    };
    res.on("close", cleanup);
    res.on("error", cleanup);
    return cleanup;
  }

  async function pauseIfRunning() {
    if (!(await cdp.isReachable())) return false;
    await cdp.evaluate("(() => { const v = document.querySelector('video'); if (v && !v.paused) v.pause(); return true; })()").catch(() => {});
    return true;
  }

  async function stopBrowser({ terminate = false } = {}) {
    await pauseIfRunning();
    if (terminate) {
      cdp.close();
      await execDocker(["exec", "-u", "steamheadless", container, "bash", "-lc", "pkill -TERM -x chrome 2>/dev/null || true"], {
        timeoutMs: 5000,
      }).catch(() => {});
    }
    return { ok: true, terminated: Boolean(terminate) };
  }

  return {
    container,
    profileDir,
    buildChromeFlags,
    isChromeInstalled,
    ensureBrowserRunning,
    openService,
    browseService,
    getCatalog,
    loadMoreCatalog,
    playCatalogItem,
    openYouTubeTvMode,
    getPlayerState,
    controlMedia,
    sendInput,
    captureScreen,
    attachMjpegClient,
    pauseIfRunning,
    stopBrowser,
  };
}

module.exports = {
  createBrowserController,
};
