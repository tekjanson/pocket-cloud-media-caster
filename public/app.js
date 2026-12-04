(function () {
  "use strict";

  const { el, showToast, copyTextToClipboard } = window.PocketUI || {};
  const BASE = window.location.pathname.replace(/\/+$/, "").replace(/\/index\.html$/, "");

  const state = {
    selectedDisplayId: localStorage.getItem("mc_selected_display") || "",
    activePlatform: "youtube",
    viewMode: "cards",
    activeSection: "All",
    overview: null,
    vaultStatus: null,
    catalog: null,
    discs: null,
    games: null,
    isSeeking: false,
    loadingCatalog: false,
  };

  function apiUrl(p) {
    return `${BASE}${p}`;
  }

  async function apiJson(p, opts = {}) {
    const res = await fetch(apiUrl(p), {
      method: opts.method || "GET",
      headers: opts.body ? { "Content-Type": "application/json" } : {},
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.ok === false) {
      throw new Error(data.error || `Request failed (${res.status})`);
    }
    return data;
  }

  function notify(msg, kind) {
    if (typeof showToast === "function") showToast(msg, kind);
  }

  function formatTime(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const r = s % 60;
    const mm = h > 0 ? String(m).padStart(2, "0") : String(m);
    const ss = String(r).padStart(2, "0");
    return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
  }

  function activeSessionForSelected() {
    const sessions = (state.overview && state.overview.activeSessions) || {};
    return sessions[state.selectedDisplayId] || null;
  }

  function renderRooms() {
    const wrap = document.getElementById("roomPills");
    const displays = (state.overview && state.overview.displays) || [
      { id: "media-box-1", name: "Downstairs TV", online: true, activeSession: null },
      { id: "media-box-2", name: "Upstairs TV", online: true, activeSession: null },
      { id: "tablet", name: "Preview Only", kind: "tablet", online: true, activeSession: null },
    ];
    if (!state.selectedDisplayId || !displays.some((d) => d.id === state.selectedDisplayId)) {
      state.selectedDisplayId = displays[0].id;
    }

    const nodes = displays.map((d) => {
      const active = d.id === state.selectedDisplayId;
      const sess = d.activeSession;
      const dotClass = !d.online ? "dot offline" : sess ? "dot live" : "dot";
      const label = d.kind === "tablet" ? "Tablet Only" : d.name;
      return el(
        "button",
        {
          type: "button",
          className: `room-pill${active ? " active" : ""}`,
          on: {
            click: () => {
              state.selectedDisplayId = d.id;
              localStorage.setItem("mc_selected_display", d.id);
              renderRooms();
              renderNowPlaying();
            },
          },
        },
        [el("span", { className: dotClass }), el("span", { textContent: label })]
      );
    });
    wrap.replaceChildren(...nodes);
  }

  function renderNowPlaying() {
    const player = (state.overview && state.overview.player) || {};
    const sess = activeSessionForSelected();
    const badge = document.getElementById("npBadge");
    const title = document.getElementById("npTitle");
    const sub = document.getElementById("npSub");
    const timeEl = document.getElementById("npTime");
    const slider = document.getElementById("seekSlider");
    const playBtn = document.getElementById("btnPlayPause");

    if (sess && sess.mode === "disc") {
      badge.textContent = "DISC";
      title.textContent = sess.title || "Disc Playback";
      sub.textContent = `On ${sess.displayName || state.selectedDisplayId}`;
      timeEl.textContent = "Kodi";
      playBtn.textContent = "⏯";
      return;
    }

    if (sess && sess.mode === "game") {
      badge.textContent = "GAME";
      title.textContent = sess.title || "Game Stream";
      sub.textContent = `On ${sess.displayName || state.selectedDisplayId}`;
      timeEl.textContent = "Moonlight";
      playBtn.textContent = "⏯";
      return;
    }

    if (player.running && (player.service || player.url)) {
      const svc = player.service;
      badge.textContent = svc ? svc.badge : "WEB";
      title.textContent = player.title || (svc ? svc.name : player.url);
      sub.textContent = sess ? `Casting on ${sess.displayName}` : "Browsing on tablet";
      const cur = Number(player.currentTime) || 0;
      const dur = Number(player.duration) || 0;
      timeEl.textContent = `${formatTime(cur)} / ${formatTime(dur)}`;
      if (!state.isSeeking) {
        slider.max = String(dur > 0 ? dur : 100);
        slider.value = String(dur > 0 ? Math.min(dur, cur) : 0);
      }
      playBtn.textContent = player.hasVideo ? (player.paused ? "▶" : "⏸") : "⏯";
    } else {
      badge.textContent = "IDLE";
      title.textContent = "Nothing casting yet";
      sub.textContent = "Tap any video or platform above";
      timeEl.textContent = "0:00 / 0:00";
    }
  }

  function setViewMode(mode) {
    state.viewMode = mode;
    const isLive = mode === "live";
    document.getElementById("btnModeCards").classList.toggle("active", !isLive);
    document.getElementById("btnModeLive").classList.toggle("active", isLive);
    document.getElementById("cardsView").hidden = isLive;
    document.getElementById("liveView").hidden = !isLive;

    const img = document.getElementById("liveStreamImg");
    const empty = document.getElementById("liveEmpty");
    if (isLive) {
      empty.hidden = false;
      img.onload = () => { empty.hidden = true; };
      img.onerror = () => { empty.hidden = false; };
      img.src = `${apiUrl("/api/stream/mjpeg")}?t=${Date.now()}`;
    } else {
      img.removeAttribute("src");
    }
  }

  function renderChips(catalog) {
    const bar = document.getElementById("chipsBar");
    const quick = (catalog && Array.isArray(catalog.quickTabs) && catalog.quickTabs) || [];
    const sections = (catalog && Array.isArray(catalog.sections) && catalog.sections) || [];
    const chips = [];

    for (const qt of quick) {
      chips.push(
        el("button", {
          type: "button",
          className: "chip-btn",
          textContent: qt.label,
          on: { click: () => browsePlatform(state.activePlatform, { category: qt.id }) },
        })
      );
    }

    if (sections.length > 1) {
      const allBtn = el("button", {
        type: "button",
        className: `chip-btn${state.activeSection === "All" ? " active" : ""}`,
        textContent: "All",
        on: {
          click: () => {
            state.activeSection = "All";
            renderCatalog();
          },
        },
      });
      chips.push(allBtn);
      for (const sec of sections.slice(0, 8)) {
        chips.push(
          el("button", {
            type: "button",
            className: `chip-btn${state.activeSection === sec ? " active" : ""}`,
            textContent: sec,
            on: {
              click: () => {
                state.activeSection = sec;
                renderCatalog();
              },
            },
          })
        );
      }
    }

    bar.hidden = chips.length === 0;
    bar.replaceChildren(...chips);
  }

  function buildThumbNode(item) {
    const wrap = el("div", { className: "video-thumb-wrap" });
    if (item.thumb) {
      const img = el("img", {
        className: "video-thumb",
        src: apiUrl(`/api/img-proxy?url=${encodeURIComponent(item.thumb)}`),
        alt: item.title || "Video thumbnail",
        loading: "lazy",
      });
      img.addEventListener("error", () => {
        img.replaceWith(el("div", { className: "video-thumb-fallback", textContent: "▶" }));
      });
      wrap.appendChild(img);
    } else {
      wrap.appendChild(el("div", { className: "video-thumb-fallback", textContent: "▶" }));
    }
    if (item.duration) {
      wrap.appendChild(el("span", { className: "duration-badge", textContent: item.duration }));
    }
    return wrap;
  }

  function renderCatalog() {
    const grid = document.getElementById("catalogGrid");
    const status = document.getElementById("catalogStatus");
    const authBanner = document.getElementById("authBanner");
    const footer = document.getElementById("catalogFooter");
    const ytBtn = document.getElementById("btnYoutubeTvMode");
    const catalog = state.catalog;

    ytBtn.hidden = state.activePlatform !== "youtube";

    if (state.loadingCatalog) {
      status.textContent = "Loading videos & shows…";
      return;
    }

    if (!catalog) {
      authBanner.hidden = true;
      footer.hidden = true;
      status.textContent = "Tap any platform above to browse videos and shows on your tablet.";
      grid.replaceChildren();
      renderChips(null);
      return;
    }

    renderChips(catalog);
    authBanner.hidden = !catalog.needsAuth;

    const allItems = Array.isArray(catalog.items) ? catalog.items : [];
    const filtered =
      state.activeSection === "All"
        ? allItems
        : allItems.filter((x) => x.section === state.activeSection);

    if (catalog.needsAuth) {
      status.textContent = `${catalog.authReason === "profile-picker" ? "Profile picker" : "Sign-in"} detected — interact live below.`;
    } else if (filtered.length > 0) {
      status.textContent = `${filtered.length} titles ready — tap any card to play on ${state.selectedDisplayId === "tablet" ? "Preview" : state.selectedDisplayId}`;
    } else {
      status.textContent = "No video cards detected on this page — switch to Live Screen to interact directly.";
    }

    const cards = filtered.map((item) =>
      el(
        "button",
        {
          type: "button",
          className: "video-card",
          on: {
            click: () => playCatalogItem(item),
          },
        },
        [
          buildThumbNode(item),
          el("div", { className: "video-meta" }, [
            el("div", { className: "video-title", textContent: item.title || "Untitled" }),
            el("div", { className: "video-sub", textContent: item.subtitle || item.section || "" }),
          ]),
        ]
      )
    );
    grid.replaceChildren(...cards);
    footer.hidden = filtered.length === 0;
  }

  function renderBookmarks() {
    const grid = document.getElementById("bookmarksGrid");
    const list = (state.overview && state.overview.bookmarks) || [];
    if (!list.length) {
      grid.replaceChildren(el("div", { className: "hint", textContent: "No saved bookmarks yet." }));
      return;
    }
    const cards = list.map((b) =>
      el("div", { className: "bookmark-card" }, [
        el(
          "button",
          {
            type: "button",
            className: "bookmark-launch",
            on: { click: () => browsePlatform(b.serviceId || "youtube", { url: b.url }) },
          },
          [
            el("div", { className: "bookmark-title", textContent: b.title || b.url }),
            el("div", { className: "bookmark-url", textContent: b.url }),
          ]
        ),
        el("button", {
          type: "button",
          className: "btn btn-sm btn-danger",
          textContent: "✕",
          "aria-label": `Delete bookmark ${b.title || b.url}`,
          on: { click: () => removeBookmark(b.id) },
        }),
      ])
    );
    grid.replaceChildren(...cards);
  }

  function renderDiscs() {
    const banner = document.getElementById("discsStatusBanner");
    const hero = document.getElementById("insertedDiscCard");
    const listEl = document.getElementById("discLibraryList");
    const data = state.discs;

    if (!data) {
      banner.hidden = true;
      hero.replaceChildren(el("div", { className: "hint", textContent: "Loading Disc Caster status…" }));
      listEl.replaceChildren();
      return;
    }
    if (!data.online) {
      banner.hidden = false;
      banner.textContent = `Disc Caster (${data.url || "MacBook Pro"}) offline: ${data.error || "unreachable"}`;
      hero.replaceChildren();
      listEl.replaceChildren();
      return;
    }
    banner.hidden = true;
    const st = data.state || {};
    const discInfo = st.disc || {};
    if (discInfo.inserted) {
      hero.replaceChildren(
        el("div", {}, [
          el("div", { className: "card-title", textContent: discInfo.title || discInfo.volumeName || "Inserted Disc" }),
          el("div", { className: "hint", textContent: `Type: ${discInfo.type || "DVD/CD"}` }),
        ]),
        el("div", { className: "room-actions" }, [
          el("button", {
            type: "button",
            className: "btn btn-primary",
            textContent: "▶ Cast Disc to Selected TV",
            on: { click: () => castDisc({ source: "disc", title: discInfo.title || discInfo.volumeName || "Disc" }) },
          }),
          el("button", {
            type: "button",
            className: "btn btn-sm",
            textContent: "⏏ Eject",
            on: { click: () => controlDisc({ eject: true }) },
          }),
        ])
      );
    } else {
      hero.replaceChildren(el("div", { className: "hint", textContent: "No DVD or CD inserted in MacBook Pro SuperDrive." }));
    }

    const lib = Array.isArray(st.library) ? st.library : [];
    const items = lib.slice(0, 30).map((item) => {
      const rel = item.rel || item.fileRel || item.path || item.name;
      const title = item.title || item.name || rel;
      return el("div", { className: "media-item" }, [
        el("div", { className: "media-item-meta" }, [
          el("div", { className: "media-item-title", textContent: title }),
          el("div", { className: "media-item-sub", textContent: item.kind || item.ext || rel }),
        ]),
        el("button", {
          type: "button",
          className: "btn btn-sm btn-primary",
          textContent: "Cast",
          on: { click: () => castDisc({ source: "file", fileRel: rel, title }) },
        }),
      ]);
    });
    listEl.replaceChildren(...(items.length ? items : [el("div", { className: "hint", textContent: "No ripped library files found." })]));
  }

  function renderGames() {
    const banner = document.getElementById("gamesStatusBanner");
    const listEl = document.getElementById("gamesList");
    const sysSelect = document.getElementById("gameSystemSelect");
    const data = state.games;

    if (!data) {
      banner.hidden = true;
      listEl.replaceChildren(el("div", { className: "hint", textContent: "Loading Game Caster library…" }));
      return;
    }
    if (!data.online) {
      banner.hidden = false;
      banner.textContent = `Game Caster (${data.url || "cluster"}) offline: ${data.error || "unreachable"}`;
      listEl.replaceChildren();
      return;
    }
    banner.hidden = true;
    const currentSys = sysSelect.value;
    const systems = Array.isArray(data.systems) ? data.systems : [];
    const options = [el("option", { value: "", textContent: "All Systems" })];
    for (const s of systems) {
      const id = s.id || s;
      options.push(el("option", { value: id, textContent: s.name || s.label || id }));
    }
    sysSelect.replaceChildren(...options);
    sysSelect.value = currentSys;

    const games = (data.games && data.games.length ? data.games : data.history) || [];
    const cards = games.slice(0, 36).map((g) => {
      const title = g.title || g.name || g.appName || "Game";
      const sub = [g.system || g.sourceType, g.hostId].filter(Boolean).join(" · ");
      return el("div", { className: "media-item" }, [
        el("div", { className: "media-item-meta" }, [
          el("div", { className: "media-item-title", textContent: title }),
          el("div", { className: "media-item-sub", textContent: sub || "Ready to cast" }),
        ]),
        el("button", {
          type: "button",
          className: "btn btn-sm btn-primary",
          textContent: "Play on TV",
          on: { click: () => castGame(g) },
        }),
      ]);
    });
    listEl.replaceChildren(...(cards.length ? cards : [el("div", { className: "hint", textContent: "No matching games found." })]));
  }

  function selectPlatform(platformId) {
    state.activePlatform = platformId;
    document.querySelectorAll(".platform-pill").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.platform === platformId);
    });
    const isDiscs = platformId === "discs";
    const isGames = platformId === "games";
    document.getElementById("streamingStage").hidden = isDiscs || isGames;
    document.getElementById("discsStage").hidden = !isDiscs;
    document.getElementById("gamesStage").hidden = !isGames;

    if (isDiscs) {
      loadDiscs();
    } else if (isGames) {
      loadGames();
    } else {
      browsePlatform(platformId);
    }
  }

  async function browsePlatform(serviceId, opts = {}) {
    state.loadingCatalog = true;
    state.activeSection = "All";
    renderCatalog();
    try {
      const data = await apiJson("/api/browse", {
        method: "POST",
        body: {
          serviceId,
          url: opts.url || null,
          query: opts.query || null,
          category: opts.category || null,
        },
      });
      state.catalog = data.catalog || null;
      state.loadingCatalog = false;
      if (state.catalog && state.catalog.needsAuth) {
        setViewMode("live");
      } else if (state.catalog && state.catalog.items && state.catalog.items.length > 0 && !opts.keepMode) {
        setViewMode("cards");
      }
      renderCatalog();
      await pollStatus();
    } catch (err) {
      state.loadingCatalog = false;
      renderCatalog();
      notify(err.message, "error");
    }
  }

  async function refreshCurrentCatalog() {
    try {
      const data = await apiJson("/api/browse/catalog");
      state.catalog = data.catalog || null;
      if (state.catalog && !state.catalog.needsAuth && state.catalog.items && state.catalog.items.length > 0) {
        setViewMode("cards");
      }
      renderCatalog();
    } catch (err) {
      notify(err.message, "error");
    }
  }

  async function loadMoreVideos() {
    try {
      const data = await apiJson("/api/browse/more", { method: "POST" });
      state.catalog = data.catalog || state.catalog;
      renderCatalog();
    } catch (err) {
      notify(err.message, "error");
    }
  }

  async function playCatalogItem(item) {
    try {
      notify(`Casting "${item.title || "video"}" to ${state.selectedDisplayId}…`);
      await apiJson("/api/browse/play", {
        method: "POST",
        body: {
          displayId: state.selectedDisplayId,
          href: item.href || null,
          clickIndex: item.clickIndex,
          title: item.title || null,
          serviceId: (state.catalog && state.catalog.serviceId) || state.activePlatform,
        },
      });
      await refreshOverview();
      notify("Playing on TV!");
    } catch (err) {
      notify(err.message, "error");
    }
  }

  async function castCurrentScreen() {
    try {
      notify(`Casting current screen to ${state.selectedDisplayId}…`);
      await apiJson("/api/browse/cast-current", {
        method: "POST",
        body: { displayId: state.selectedDisplayId },
      });
      await refreshOverview();
      notify("Casting to TV!");
    } catch (err) {
      notify(err.message, "error");
    }
  }

  async function launchYoutubeTvMode() {
    try {
      notify(`Opening YouTube TV pairing on ${state.selectedDisplayId}…`);
      await apiJson("/api/stream/youtube-tv", {
        method: "POST",
        body: { displayId: state.selectedDisplayId },
      });
      setViewMode("live");
      await refreshOverview();
      notify("YouTube TV Mode ready — pair your YouTube app!");
    } catch (err) {
      notify(err.message, "error");
    }
  }

  async function refreshOverview() {
    try {
      const [data, vault] = await Promise.all([
        apiJson("/api/overview"),
        apiJson("/api/vault/status").catch(() => null),
      ]);
      state.overview = data;
      state.vaultStatus = vault;
      const linkVault = document.getElementById("linkOpenVault");
      if (linkVault && vault && vault.sheetUrl) {
        linkVault.href = vault.sheetUrl;
      }
      document.getElementById("subStatus").textContent = `Connected · v${data.version || "1.2.0"} · ${data.nodeId || "server"}`;
      renderRooms();
      renderNowPlaying();
      renderBookmarks();
    } catch (err) {
      document.getElementById("subStatus").textContent = `Status error: ${err.message}`;
    }
  }

  async function runVaultAutoLogin() {
    try {
      notify(`Injecting Waymark Vault credentials for ${state.activePlatform}…`);
      const res = await apiJson("/api/stream/vault-login", {
        method: "POST",
        body: { serviceId: state.activePlatform },
      });
      notify(res.message || "Submitted vault login!");
      setTimeout(refreshCurrentCatalog, 2200);
    } catch (err) {
      notify(err.message, "error");
    }
  }

  async function pollStatus() {
    if (!state.overview) return;
    try {
      const data = await apiJson("/api/stream/status");
      state.overview.player = data.player;
      state.overview.displays = data.displays;
      state.overview.activeSessions = data.activeSessions;
      renderRooms();
      renderNowPlaying();
    } catch {}
  }

  async function loadDiscs() {
    try {
      state.discs = await apiJson("/api/discs");
    } catch (err) {
      state.discs = { online: false, error: err.message };
    }
    renderDiscs();
  }

  async function loadGames() {
    try {
      const q = document.getElementById("gameSearchInput").value.trim();
      const sys = document.getElementById("gameSystemSelect").value;
      const qs = new URLSearchParams();
      if (q) qs.set("q", q);
      if (sys) qs.set("system", sys);
      state.games = await apiJson(`/api/games?${qs.toString()}`);
    } catch (err) {
      state.games = { online: false, error: err.message };
    }
    renderGames();
  }

  async function sendMediaCommand(command, value = null) {
    const sess = activeSessionForSelected();
    try {
      if (sess && sess.mode === "disc") {
        await apiJson("/api/discs/control", {
          method: "POST",
          body: { command: command === "seekDelta" ? "seek" : command, ...(value !== null ? { value } : {}) },
        });
      } else {
        await apiJson("/api/stream/control", {
          method: "POST",
          body: { command, ...(value !== null ? { value } : {}) },
        });
      }
      await pollStatus();
    } catch (err) {
      notify(err.message, "error");
    }
  }

  async function sendRemoteInput(payload) {
    try {
      await apiJson("/api/stream/input", { method: "POST", body: payload });
    } catch (err) {
      notify(err.message, "error");
    }
  }

  async function moveRoom() {
    const displays = ((state.overview && state.overview.displays) || []).filter((d) => d.kind !== "tablet");
    const fromId = state.selectedDisplayId;
    const other = displays.find((d) => d.id !== fromId);
    const toId = other ? other.id : (fromId === "media-box-1" ? "media-box-2" : "media-box-1");
    try {
      await apiJson("/api/tv/switch", { method: "POST", body: { fromDisplayId: fromId, toDisplayId: toId } });
      state.selectedDisplayId = toId;
      localStorage.setItem("mc_selected_display", toId);
      await refreshOverview();
      notify(`Moved to ${toId}`);
    } catch (err) {
      notify(err.message, "error");
    }
  }

  async function stopSelectedTv() {
    try {
      await apiJson("/api/tv/stop", { method: "POST", body: { displayId: state.selectedDisplayId, pauseBrowser: true } });
      await refreshOverview();
      notify("TV stopped & Kodi restored");
    } catch (err) {
      notify(err.message, "error");
    }
  }

  async function saveCurrentBookmark() {
    const player = (state.overview && state.overview.player) || {};
    const url = (state.catalog && state.catalog.url) || player.url;
    if (!url) {
      notify("Open a show or page first", "error");
      return;
    }
    try {
      const data = await apiJson("/api/bookmarks", {
        method: "POST",
        body: { title: (state.catalog && state.catalog.title) || player.title || url, url, serviceId: state.activePlatform },
      });
      state.overview.bookmarks = data.bookmarks;
      renderBookmarks();
      notify("Bookmark saved!");
    } catch (err) {
      notify(err.message, "error");
    }
  }

  async function removeBookmark(id) {
    try {
      const data = await apiJson(`/api/bookmarks/${encodeURIComponent(id)}`, { method: "DELETE" });
      state.overview.bookmarks = data.bookmarks;
      renderBookmarks();
    } catch (err) {
      notify(err.message, "error");
    }
  }

  async function castDisc(opts) {
    try {
      await apiJson("/api/discs/cast", { method: "POST", body: { displayId: state.selectedDisplayId, ...opts } });
      await refreshOverview();
      notify("Disc playback started!");
    } catch (err) {
      notify(err.message, "error");
    }
  }

  async function controlDisc(opts) {
    try {
      await apiJson("/api/discs/control", { method: "POST", body: opts });
      await loadDiscs();
    } catch (err) {
      notify(err.message, "error");
    }
  }

  async function castGame(game) {
    try {
      await apiJson("/api/games/cast", { method: "POST", body: { displayId: state.selectedDisplayId, game } });
      await refreshOverview();
      notify("Game launched on TV!");
    } catch (err) {
      notify(err.message, "error");
    }
  }

  function handleShareTargetParams() {
    const params = new URLSearchParams(window.location.search);
    const raw = params.get("cast_url") || params.get("share_url") || params.get("share_text") || "";
    const match = raw.match(/https?:\/\/[^\s]+/i);
    if (!match) return false;
    const sharedUrl = match[0];
    window.history.replaceState({}, document.title, window.location.pathname);
    apiJson("/api/stream/launch", {
      method: "POST",
      body: { displayId: state.selectedDisplayId, url: sharedUrl },
    })
      .then(() => {
        notify(`Casting shared link to ${state.selectedDisplayId}!`);
        refreshOverview();
      })
      .catch((err) => notify(err.message, "error"));
    return true;
  }

  function bindLiveTouchpad() {
    const stage = document.getElementById("liveStage");
    let startY = null;
    let moved = false;

    stage.addEventListener("pointerdown", (ev) => {
      startY = ev.clientY;
      moved = false;
    });
    stage.addEventListener("pointermove", (ev) => {
      if (startY === null) return;
      if (Math.abs(ev.clientY - startY) > 12) moved = true;
    });
    stage.addEventListener("pointerup", (ev) => {
      const rect = stage.getBoundingClientRect();
      if (!rect.width || !rect.height) {
        startY = null;
        return;
      }
      if (moved && startY !== null) {
        const deltaY = Math.round((startY - ev.clientY) * 2.5);
        sendRemoteInput({ type: "scroll", nx: 0.5, ny: 0.5, deltaY });
      } else {
        const nx = Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width));
        const ny = Math.max(0, Math.min(1, (ev.clientY - rect.top) / rect.height));
        const ripple = document.getElementById("tapRipple");
        ripple.style.left = `${nx * 100}%`;
        ripple.style.top = `${ny * 100}%`;
        ripple.hidden = false;
        setTimeout(() => { ripple.hidden = true; }, 320);
        sendRemoteInput({ type: "click", nx, ny });
      }
      startY = null;
      moved = false;
    });
    stage.addEventListener(
      "wheel",
      (ev) => {
        ev.preventDefault();
        sendRemoteInput({ type: "scroll", nx: 0.5, ny: 0.5, deltaY: Math.round(ev.deltaY) || 240 });
      },
      { passive: false }
    );
  }

  function bindEvents() {
    document.querySelectorAll(".platform-pill").forEach((btn) => {
      btn.addEventListener("click", () => selectPlatform(btn.dataset.platform));
    });

    document.getElementById("btnMoveRoom").addEventListener("click", moveRoom);
    document.getElementById("btnStopTv").addEventListener("click", stopSelectedTv);

    document.getElementById("searchForm").addEventListener("submit", (ev) => {
      ev.preventDefault();
      const val = document.getElementById("searchQueryInput").value.trim();
      if (!val) {
        browsePlatform(state.activePlatform);
        return;
      }
      if (/^https?:\/\//i.test(val)) {
        browsePlatform(state.activePlatform, { url: val });
      } else {
        browsePlatform(state.activePlatform, { query: val });
      }
    });

    document.getElementById("btnModeCards").addEventListener("click", () => setViewMode("cards"));
    document.getElementById("btnModeLive").addEventListener("click", () => setViewMode("live"));
    document.getElementById("btnCastCurrent").addEventListener("click", castCurrentScreen);
    document.getElementById("btnBookmarkCurrent").addEventListener("click", saveCurrentBookmark);
    document.getElementById("btnVaultAutoLogin").addEventListener("click", runVaultAutoLogin);
    document.getElementById("btnSignedInRefresh").addEventListener("click", refreshCurrentCatalog);
    document.getElementById("btnLoadMore").addEventListener("click", loadMoreVideos);
    document.getElementById("btnYoutubeTvMode").addEventListener("click", launchYoutubeTvMode);

    document.getElementById("btnTabletApps").addEventListener("click", () => {
      document.getElementById("appsModal").hidden = false;
    });
    document.getElementById("btnCloseModal").addEventListener("click", () => {
      document.getElementById("appsModal").hidden = true;
    });
    document.getElementById("btnModalYoutubeTv").addEventListener("click", () => {
      document.getElementById("appsModal").hidden = true;
      launchYoutubeTvMode();
    });
    document.getElementById("btnCopyBookmarklet").addEventListener("click", () => {
      const originBase = `${window.location.origin}${BASE}/`;
      const code = `javascript:void(window.open('${originBase}?cast_url='+encodeURIComponent(location.href),'_blank'))`;
      if (typeof copyTextToClipboard === "function") {
        copyTextToClipboard(code).then(() => notify("Cast bookmarklet copied!"));
      }
    });

    bindLiveTouchpad();

    const keyMap = [
      ["btnKeyUp", "ArrowUp"],
      ["btnKeyDown", "ArrowDown"],
      ["btnKeyLeft", "ArrowLeft"],
      ["btnKeyRight", "ArrowRight"],
      ["btnKeyEnter", "Enter"],
      ["btnKeyEsc", "Escape"],
      ["btnKeyTab", "Tab"],
      ["btnKeyBackspace", "Backspace"],
    ];
    for (const [id, key] of keyMap) {
      document.getElementById(id).addEventListener("click", () => sendRemoteInput({ type: "key", key }));
    }
    document.getElementById("btnScrollUp").addEventListener("click", () => sendRemoteInput({ type: "scroll", deltaY: -450 }));
    document.getElementById("btnScrollDown").addEventListener("click", () => sendRemoteInput({ type: "scroll", deltaY: 450 }));
    document.getElementById("btnReloadPage").addEventListener("click", () => sendMediaCommand("reload"));

    document.getElementById("btnTypeOnly").addEventListener("click", () => {
      const inp = document.getElementById("typeInput");
      if (!inp.value) return;
      sendRemoteInput({ type: "type", text: inp.value, submit: false });
      inp.value = "";
    });
    document.getElementById("typeForm").addEventListener("submit", (ev) => {
      ev.preventDefault();
      const inp = document.getElementById("typeInput");
      sendRemoteInput({ type: "type", text: inp.value, submit: true });
      inp.value = "";
    });

    document.getElementById("btnRw10").addEventListener("click", () => sendMediaCommand("seekDelta", -10));
    document.getElementById("btnPlayPause").addEventListener("click", () => sendMediaCommand("toggle"));
    document.getElementById("btnFf10").addEventListener("click", () => sendMediaCommand("seekDelta", 10));
    document.getElementById("btnSkip").addEventListener("click", () => sendMediaCommand("skip"));
    document.getElementById("btnRw30").addEventListener("click", () => sendMediaCommand("seekDelta", -30));
    document.getElementById("btnFf30").addEventListener("click", () => sendMediaCommand("seekDelta", 30));
    document.getElementById("btnMute").addEventListener("click", () => sendMediaCommand("mute"));
    document.getElementById("btnVolDown").addEventListener("click", () => {
      const cur = (state.overview && state.overview.player && state.overview.player.volume) ?? 80;
      sendMediaCommand("volume", Math.max(0, cur - 10));
    });
    document.getElementById("btnVolUp").addEventListener("click", () => {
      const cur = (state.overview && state.overview.player && state.overview.player.volume) ?? 80;
      sendMediaCommand("volume", Math.min(100, cur + 10));
    });
    document.getElementById("btnFullscreen").addEventListener("click", () => sendMediaCommand("fullscreen"));
    document.getElementById("btnBack").addEventListener("click", () => sendMediaCommand("back"));
    document.getElementById("btnHome").addEventListener("click", () => sendMediaCommand("home"));
    document.getElementById("btnExpandRemote").addEventListener("click", () => {
      const drawer = document.getElementById("remoteDrawer");
      const btn = document.getElementById("btnExpandRemote");
      drawer.hidden = !drawer.hidden;
      btn.setAttribute("aria-expanded", String(!drawer.hidden));
    });

    const slider = document.getElementById("seekSlider");
    slider.addEventListener("pointerdown", () => { state.isSeeking = true; });
    slider.addEventListener("change", () => {
      state.isSeeking = false;
      sendMediaCommand("seekTo", Number(slider.value) || 0);
    });

    document.getElementById("btnSearchGames").addEventListener("click", loadGames);
    document.getElementById("gameSystemSelect").addEventListener("change", loadGames);
  }

  bindEvents();
  refreshOverview().then(() => {
    const handledShare = handleShareTargetParams();
    if (!handledShare && state.overview && state.overview.chromeInstalled) {
      browsePlatform("youtube");
    }
  });
  setInterval(pollStatus, 2500);
})();
