"use strict";

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");

const STREAMING_SERVICES = Object.freeze([
  {
    id: "netflix",
    name: "Netflix",
    url: "https://www.netflix.com/browse",
    searchUrl: "https://www.netflix.com/search?q={q}",
    color: "#e50914",
    badge: "NF",
    hosts: ["netflix.com"],
  },
  {
    id: "youtube",
    name: "YouTube",
    url: "https://www.youtube.com/",
    searchUrl: "https://www.youtube.com/results?search_query={q}",
    color: "#ff0000",
    badge: "YT",
    hosts: ["youtube.com", "youtu.be"],
  },
  {
    id: "disney",
    name: "Disney+",
    url: "https://www.disneyplus.com/home",
    searchUrl: "https://www.disneyplus.com/search",
    color: "#113ccf",
    badge: "D+",
    hosts: ["disneyplus.com"],
  },
  {
    id: "max",
    name: "HBO Max",
    url: "https://play.max.com/",
    searchUrl: "https://play.max.com/search",
    color: "#002be7",
    badge: "MAX",
    hosts: ["max.com", "hbomax.com"],
  },
  {
    id: "prime",
    name: "Prime Video",
    url: "https://www.amazon.com/gp/video/storefront",
    searchUrl: "https://www.amazon.com/s?k={q}&i=instant-video",
    color: "#00a8e1",
    badge: "PV",
    hosts: ["primevideo.com", "amazon.com"],
  },
]);

/**
 * Look up a pinned streaming service descriptor by ID.
 */
function getServiceById(id) {
  const key = String(id || "").trim().toLowerCase();
  if (!key) return null;
  return STREAMING_SERVICES.find((s) => s.id === key) || null;
}

/**
 * Detect which pinned streaming service owns the given URL, if any.
 */
function detectServiceFromUrl(rawUrl) {
  const s = String(rawUrl || "").trim();
  if (!s) return null;
  let host;
  try {
    host = new URL(s).hostname.toLowerCase();
  } catch {
    return null;
  }
  for (const svc of STREAMING_SERVICES) {
    if (svc.hosts.some((h) => host === h || host.endsWith("." + h))) {
      return svc;
    }
  }
  return null;
}

/**
 * Validate and normalize an arbitrary http(s) URL.
 */
function normalizeHttpUrl(rawUrl) {
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed) {
    throw Object.assign(new Error("Missing URL"), { statusCode: 400 });
  }
  const hasScheme = /^[a-z][a-z0-9+.-]*:/i.test(trimmed);
  const withScheme = hasScheme ? trimmed : `https://${trimmed}`;
  let parsed;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw Object.assign(new Error(`Invalid URL: '${trimmed}'`), { statusCode: 400 });
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw Object.assign(new Error("Only http:// and https:// URLs are allowed"), { statusCode: 400 });
  }
  return parsed.toString();
}

/**
 * Resolve target launch URL from serviceId, explicit URL, and optional search query.
 */
function buildLaunchUrl({ serviceId = null, url = null, query = null } = {}) {
  const q = String(query || "").trim();
  if (url) {
    const cleanUrl = normalizeHttpUrl(url);
    const detected = detectServiceFromUrl(cleanUrl);
    return { url: cleanUrl, service: detected };
  }

  const svc = getServiceById(serviceId);
  if (!svc) {
    if (q) {
      const yt = getServiceById("youtube");
      return {
        url: yt.searchUrl.replace("{q}", encodeURIComponent(q)),
        service: yt,
      };
    }
    throw Object.assign(new Error("Provide serviceId or url"), { statusCode: 400 });
  }

  if (q && svc.searchUrl) {
    const targetUrl = svc.searchUrl.includes("{q}")
      ? svc.searchUrl.replace("{q}", encodeURIComponent(q))
      : svc.searchUrl;
    return { url: targetUrl, service: svc };
  }
  return { url: svc.url, service: svc };
}

/**
 * Create a JSON-file-backed store for custom streaming bookmarks.
 */
function createBookmarkStore(filePath = null) {
  const resolvedPath = filePath || path.join(os.homedir(), ".cluster", "media-caster-bookmarks.json");

  function readAll() {
    try {
      if (!fs.existsSync(resolvedPath)) return [];
      const parsed = JSON.parse(fs.readFileSync(resolvedPath, "utf8"));
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  function writeAll(items) {
    fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });
    fs.writeFileSync(resolvedPath, JSON.stringify(items, null, 2));
  }

  function list() {
    return readAll();
  }

  function add({ title, url, serviceId = null }) {
    const cleanUrl = normalizeHttpUrl(url);
    const detected = getServiceById(serviceId) || detectServiceFromUrl(cleanUrl);
    const cleanTitle = String(title || "").trim() || (detected ? detected.name : new URL(cleanUrl).hostname);
    const listNow = readAll();
    const existing = listNow.find((b) => b && b.url === cleanUrl);
    if (existing) {
      existing.title = cleanTitle;
      existing.serviceId = detected ? detected.id : null;
      existing.updatedAt = new Date().toISOString();
      writeAll(listNow);
      return existing;
    }
    const entry = {
      id: crypto.randomBytes(6).toString("hex"),
      title: cleanTitle,
      url: cleanUrl,
      serviceId: detected ? detected.id : null,
      badge: detected ? detected.badge : "WEB",
      color: detected ? detected.color : "#e11d48",
      createdAt: new Date().toISOString(),
    };
    listNow.unshift(entry);
    writeAll(listNow.slice(0, 60));
    return entry;
  }

  function remove(id) {
    const key = String(id || "").trim();
    if (!key) return false;
    const prev = readAll();
    const next = prev.filter((b) => b && b.id !== key);
    if (next.length === prev.length) return false;
    writeAll(next);
    return true;
  }

  return {
    filePath: resolvedPath,
    list,
    add,
    remove,
  };
}

module.exports = {
  STREAMING_SERVICES,
  getServiceById,
  detectServiceFromUrl,
  normalizeHttpUrl,
  buildLaunchUrl,
  createBookmarkStore,
};
