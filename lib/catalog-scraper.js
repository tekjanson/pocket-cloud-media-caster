"use strict";

const { detectServiceFromUrl } = require("./services");

/**
 * Build the self-contained browser DOM script that detects auth gates and extracts visual cards.
 */
function buildExtractCatalogScript(serviceIdHint = null) {
  return `(() => {
    const hint = ${JSON.stringify(serviceIdHint || null)};
    const href = String(location.href || '');
    const lowerUrl = href.toLowerCase();
    const title = String(document.title || '');
    const host = String(location.hostname || '').toLowerCase();

    let serviceId = hint;
    if (host.includes('youtube.com') || host.includes('youtu.be')) serviceId = 'youtube';
    else if (host.includes('netflix.com')) serviceId = 'netflix';
    else if (host.includes('disneyplus.com')) serviceId = 'disney';
    else if (host.includes('max.com') || host.includes('hbomax.com')) serviceId = 'max';
    else if (host.includes('amazon.com') || host.includes('primevideo.com')) serviceId = 'prime';

    const bodyText = (document.body && document.body.innerText ? document.body.innerText : '').slice(0, 3000);
    const hasPasswordInput = Boolean(document.querySelector('input[type="password"]'));
    const hasEmailLogin = Boolean(
      document.querySelector('input[name="userLoginId"], input[name="email"], input[id="ap_email"], input[type="email"][autocomplete*="email"]')
    );
    const isLoginUrl = /\\/(?:login|signin|sign-in|ap\\/signin|auth|account\\/login)/i.test(lowerUrl) || host.includes('accounts.google.com');
    const isProfileUrl = /\\/(?:profiles|selectprofile|who-is-watching)/i.test(lowerUrl) || /who['’]s\\s+watching/i.test(bodyText);

    let needsAuth = false;
    let authReason = null;
    if (isProfileUrl) {
      needsAuth = true;
      authReason = 'profile-picker';
    } else if (isLoginUrl || hasPasswordInput || (hasEmailLogin && serviceId !== 'youtube')) {
      needsAuth = true;
      authReason = 'sign-in';
    }

    const items = [];
    const seen = new Set();

    function absUrl(raw) {
      const s = String(raw || '').trim();
      if (!s || s.startsWith('data:') || s.startsWith('javascript:')) return '';
      try { return new URL(s, href).toString(); } catch { return ''; }
    }

    function pickBgThumb(el) {
      if (!el) return '';
      const st = el.style && el.style.backgroundImage ? el.style.backgroundImage : '';
      const m = st.match(/url\\(["']?([^"')]+)["']?\\)/i);
      return m ? absUrl(m[1]) : '';
    }

    function pickImg(root) {
      if (!root) return '';
      const img = root.querySelector('img');
      if (img) {
        const src = img.currentSrc || img.getAttribute('src') || img.getAttribute('data-src') || '';
        const u = absUrl(src);
        if (u) return u;
      }
      const bg = pickBgThumb(root);
      if (bg) return bg;
      const styled = root.querySelector('[style*="background-image"]');
      return styled ? pickBgThumb(styled) : '';
    }

    function ytWatchThumb(watchHref) {
      try {
        const u = new URL(watchHref);
        const v = u.searchParams.get('v');
        if (v) return 'https://i.ytimg.com/vi/' + encodeURIComponent(v) + '/hqdefault.jpg';
      } catch {}
      return '';
    }

    function addItem(node, raw) {
      if (items.length >= 60) return;
      const cleanTitle = String(raw.title || '').replace(/\\s+/g, ' ').trim();
      const cleanHref = raw.href ? absUrl(raw.href) : '';
      if (!cleanTitle && !cleanHref) return;
      const dedupeKey = (cleanHref || cleanTitle).toLowerCase();
      if (seen.has(dedupeKey)) return;
      seen.add(dedupeKey);

      const clickIndex = items.length;
      try {
        if (node && typeof node.setAttribute === 'function') {
          node.setAttribute('data-mc-idx', String(clickIndex));
        }
      } catch {}

      items.push({
        id: 'item-' + clickIndex,
        title: cleanTitle || cleanHref,
        subtitle: String(raw.subtitle || '').replace(/\\s+/g, ' ').trim(),
        duration: String(raw.duration || '').replace(/\\s+/g, ' ').trim(),
        thumb: raw.thumb || (serviceId === 'youtube' && cleanHref ? ytWatchThumb(cleanHref) : ''),
        href: cleanHref,
        clickIndex,
        section: String(raw.section || 'Featured').replace(/\\s+/g, ' ').trim() || 'Featured',
      });
    }

    if (serviceId === 'youtube') {
      const cards = document.querySelectorAll('ytd-rich-item-renderer, ytd-video-renderer, ytd-compact-video-renderer, ytd-grid-video-renderer, yt-lockup-view-model');
      for (const card of cards) {
        const link = card.querySelector('a#video-title-link, a#video-title, a.yt-lockup-view-model-wiz__title, a[href*="/watch?v="], a[href*="/shorts/"]');
        const titleEl = card.querySelector('#video-title, .yt-lockup-view-model-wiz__title, h3') || link;
        const chanEl = card.querySelector('#channel-name a, #channel-name #text, ytd-channel-name a, .ytd-channel-name, .yt-content-metadata-view-model-wiz__metadata-row');
        const metaEl = card.querySelector('#metadata-line');
        const durEl = card.querySelector('ytd-thumbnail-overlay-time-status-renderer #text, badge-shape .badge-shape-wiz__text, .yt-badge-shape__text');
        const cardHref = link ? link.getAttribute('href') : '';
        if (!cardHref || (!cardHref.includes('/watch?v=') && !cardHref.includes('/shorts/'))) continue;
        const subParts = [
          chanEl ? chanEl.textContent : '',
          metaEl ? metaEl.textContent : '',
        ].map((s) => String(s || '').replace(/\\s+/g, ' ').trim()).filter(Boolean);
        addItem(link || card, {
          title: titleEl ? (titleEl.getAttribute('title') || titleEl.getAttribute('aria-label') || titleEl.textContent) : '',
          subtitle: subParts.join(' · '),
          duration: durEl ? durEl.textContent : '',
          thumb: pickImg(card),
          href: cardHref,
          section: lowerUrl.includes('/results') ? 'Search Results' : 'YouTube',
        });
      }
      if (items.length === 0) {
        const watchLinks = document.querySelectorAll('a[href*="/watch?v="], a[href*="/shorts/"]');
        for (const link of watchLinks) {
          const ttl = link.getAttribute('title') || link.getAttribute('aria-label') || link.textContent;
          if (!String(ttl || '').trim()) continue;
          addItem(link, {
            title: ttl,
            subtitle: 'YouTube',
            thumb: pickImg(link.closest('ytd-rich-item-renderer, ytd-video-renderer, yt-lockup-view-model') || link),
            href: link.getAttribute('href'),
            section: lowerUrl.includes('/results') ? 'Search Results' : 'YouTube',
          });
        }
      }
    } else if (serviceId === 'netflix') {
      const rows = document.querySelectorAll('.lolomoRow, [data-uia="search-gallery"]');
      if (rows.length > 0) {
        for (const row of rows) {
          const hd = row.querySelector('.rowHeader, .rowTitle, h2, h3');
          const secName = hd ? hd.textContent : 'Browse';
          const tiles = row.querySelectorAll('.title-card-container, .slider-item, [data-uia="title-card"]');
          for (const tile of tiles) {
            const link = tile.querySelector('a[href*="/watch/"], a[href*="/title/"], a[href]');
            const img = tile.querySelector('img');
            const ttl = (link && (link.getAttribute('aria-label') || link.textContent)) ||
              (img && img.getAttribute('alt')) ||
              (tile.querySelector('.fallback-text') && tile.querySelector('.fallback-text').textContent) || '';
            addItem(link || tile, {
              title: ttl,
              subtitle: secName,
              thumb: pickImg(tile),
              href: link ? link.getAttribute('href') : '',
              section: secName,
            });
          }
        }
      } else {
        const tiles = document.querySelectorAll('.title-card-container, [data-uia="title-card"], a[href*="/watch/"], a[href*="/title/"]');
        for (const tile of tiles) {
          const link = tile.tagName === 'A' ? tile : tile.querySelector('a[href]');
          const img = tile.querySelector('img');
          const ttl = (link && (link.getAttribute('aria-label') || link.textContent)) || (img && img.getAttribute('alt')) || '';
          addItem(link || tile, {
            title: ttl,
            subtitle: 'Netflix',
            thumb: pickImg(tile),
            href: link ? link.getAttribute('href') : '',
            section: 'Netflix',
          });
        }
      }
    } else if (serviceId === 'disney') {
      const tiles = document.querySelectorAll('[data-testid*="set-item"], a[href*="/video/"], a[href*="/entity-"], [data-gv2containerkey] a');
      for (const tile of tiles) {
        const link = tile.tagName === 'A' ? tile : tile.querySelector('a[href]');
        const img = tile.querySelector('img');
        const rowEl = tile.closest('[data-testid*="set"], section');
        const hd = rowEl && rowEl.querySelector('h2, h3, h4');
        const ttl = tile.getAttribute('aria-label') || (link && link.getAttribute('aria-label')) || (img && img.getAttribute('alt')) || tile.textContent;
        addItem(link || tile, {
          title: ttl,
          subtitle: hd ? hd.textContent : 'Disney+',
          thumb: pickImg(tile),
          href: link ? link.getAttribute('href') : '',
          section: hd ? hd.textContent : 'Disney+',
        });
      }
    } else if (serviceId === 'max') {
      const tiles = document.querySelectorAll('[data-testid*="tile"], a[href*="/video/watch/"], a[href*="/show/"], a[href*="/movie/"]');
      for (const tile of tiles) {
        const link = tile.tagName === 'A' ? tile : tile.querySelector('a[href]');
        const img = tile.querySelector('img');
        const rowEl = tile.closest('section, [data-testid*="rail"], [data-testid*="carousel"]');
        const hd = rowEl && rowEl.querySelector('h2, h3');
        const ttl = tile.getAttribute('aria-label') || (link && link.getAttribute('aria-label')) || (img && img.getAttribute('alt')) || tile.textContent;
        addItem(link || tile, {
          title: ttl,
          subtitle: hd ? hd.textContent : 'HBO Max',
          thumb: pickImg(tile),
          href: link ? link.getAttribute('href') : '',
          section: hd ? hd.textContent : 'HBO Max',
        });
      }
    } else if (serviceId === 'prime') {
      const tiles = document.querySelectorAll('[data-testid*="card"], article, a[href*="/detail/"], a[href*="/gp/video/detail/"]');
      for (const tile of tiles) {
        const link = tile.tagName === 'A' ? tile : tile.querySelector('a[href*="/detail/"], a[href]');
        const img = tile.querySelector('img');
        const rowEl = tile.closest('section, [data-testid*="carousel"]');
        const hd = rowEl && rowEl.querySelector('h2, h3');
        const ttl = (link && (link.getAttribute('aria-label') || link.getAttribute('title'))) || (img && img.getAttribute('alt')) || tile.getAttribute('aria-label') || tile.textContent;
        addItem(link || tile, {
          title: ttl,
          subtitle: hd ? hd.textContent : 'Prime Video',
          thumb: pickImg(tile),
          href: link ? link.getAttribute('href') : '',
          section: hd ? hd.textContent : 'Prime Video',
        });
      }
    }

    const knownServices = new Set(['youtube', 'netflix', 'disney', 'max', 'prime']);
    if (items.length === 0 && !needsAuth && !knownServices.has(serviceId)) {
      const links = document.querySelectorAll('a[href]');
      for (const link of links) {
        if (items.length >= 40) break;
        const img = link.querySelector('img');
        if (!img) continue;
        const rect = link.getBoundingClientRect ? link.getBoundingClientRect() : { width: 120, height: 80 };
        if (rect.width < 60 || rect.height < 40) continue;
        const ttl = link.getAttribute('aria-label') || link.getAttribute('title') || img.getAttribute('alt') || link.textContent;
        if (!String(ttl || '').trim()) continue;
        addItem(link, {
          title: ttl,
          subtitle: host,
          thumb: pickImg(link),
          href: link.getAttribute('href'),
          section: 'Browse',
        });
      }
    }

    const sections = Array.from(new Set(items.map((x) => x.section)));
    const quickTabs = serviceId === 'youtube'
      ? [
          { id: 'home', label: 'Home', url: 'https://www.youtube.com/' },
          { id: 'subscriptions', label: 'Subscriptions', url: 'https://www.youtube.com/feed/subscriptions' },
          { id: 'history', label: 'History', url: 'https://www.youtube.com/feed/history' },
          { id: 'live', label: 'Live', url: 'https://www.youtube.com/channel/UC4R8DWoMoI7CAwX8_LjQHig' },
        ]
      : [];

    return {
      serviceId,
      url: href,
      title,
      needsAuth,
      authReason,
      sections,
      quickTabs,
      items,
      count: items.length,
    };
  })()`;
}

/**
 * Extract visual cards and auth status from the active Chrome page via CDP.
 */
async function extractCatalogFromPage(cdp, { serviceIdHint = null } = {}) {
  const raw = await cdp.evaluate(buildExtractCatalogScript(serviceIdHint), { timeoutMs: 6000 });
  if (!raw || typeof raw !== "object") {
    return {
      serviceId: serviceIdHint || null,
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
  const detected = detectServiceFromUrl(raw.url);
  return {
    serviceId: raw.serviceId || (detected ? detected.id : serviceIdHint) || null,
    url: raw.url || "",
    title: raw.title || "",
    needsAuth: Boolean(raw.needsAuth),
    authReason: raw.authReason || null,
    sections: Array.isArray(raw.sections) ? raw.sections : [],
    quickTabs: Array.isArray(raw.quickTabs) ? raw.quickTabs : [],
    items: Array.isArray(raw.items) ? raw.items : [],
    count: Array.isArray(raw.items) ? raw.items.length : 0,
  };
}

/**
 * Scroll Chrome down to hydrate more lazy-loaded tiles and re-extract the catalog.
 */
async function scrollCatalogMore(cdp, { amount = 1400, waitMs = 650, serviceIdHint = null } = {}) {
  const delta = Number(amount) || 1400;
  await cdp.evaluate(`window.scrollBy({ top: ${delta}, behavior: 'smooth' })`, { timeoutMs: 3000 }).catch(() => {});
  await new Promise((r) => setTimeout(r, waitMs));
  return extractCatalogFromPage(cdp, { serviceIdHint });
}

/**
 * Navigate to or click a chosen catalog item inside Chrome.
 */
async function activateCatalogItem(cdp, { href = null, clickIndex = null } = {}) {
  const cleanHref = String(href || "").trim();
  if (cleanHref && /^https?:\/\//i.test(cleanHref)) {
    await cdp.navigate(cleanHref);
    return { ok: true, method: "navigate", href: cleanHref };
  }
  if (clickIndex !== null && clickIndex !== undefined && Number.isFinite(Number(clickIndex))) {
    const idx = Math.max(0, Math.floor(Number(clickIndex)));
    const clicked = await cdp.evaluate(`(() => {
      const el = document.querySelector('[data-mc-idx="${idx}"]');
      if (!el) return { clicked: false };
      el.scrollIntoView({ block: 'center', inline: 'center' });
      el.click();
      return { clicked: true };
    })()`);
    if (clicked && clicked.clicked) {
      return { ok: true, method: "click", clickIndex: idx };
    }
  }
  throw Object.assign(new Error("Item has neither a valid URL nor a clickable DOM target"), { statusCode: 400 });
}

module.exports = {
  buildExtractCatalogScript,
  extractCatalogFromPage,
  scrollCatalogMore,
  activateCatalogItem,
};
