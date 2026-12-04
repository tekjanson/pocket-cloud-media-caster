"use strict";

const dns = require("dns");
const http = require("http");
const https = require("https");
const net = require("net");

const ALLOWED_IMAGE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
  "image/gif",
  "image/avif",
]);

function isPrivateIp(ip) {
  const s = String(ip || "").trim().toLowerCase();
  if (!s) return true;
  if (s === "::1" || s.startsWith("fe80:") || s.startsWith("fc") || s.startsWith("fd")) return true;
  const v4 = s.startsWith("::ffff:") ? s.slice(7) : s;
  if (net.isIPv4(v4)) {
    const parts = v4.split(".").map((n) => parseInt(n, 10));
    const [a, b] = parts;
    if (a === 127 || a === 10 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  return false;
}

function isBlockedHostname(hostname) {
  const h = String(hostname || "").trim().toLowerCase();
  if (!h) return true;
  if (h === "localhost" || h.endsWith(".local") || h.endsWith(".internal")) return true;
  if (net.isIP(h)) return isPrivateIp(h);
  return false;
}

async function assertPublicHttpUrl(rawUrl, lookupFn = dns.promises.lookup) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || "").trim());
  } catch {
    throw Object.assign(new Error("Invalid image URL"), { statusCode: 400 });
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw Object.assign(new Error("Only http/https image URLs are allowed"), { statusCode: 400 });
  }
  if (isBlockedHostname(parsed.hostname)) {
    throw Object.assign(new Error("Private or local hostnames are blocked"), { statusCode: 403 });
  }
  if (!net.isIP(parsed.hostname) && typeof lookupFn === "function") {
    const res = await lookupFn(parsed.hostname, { all: true }).catch(() => []);
    for (const rec of res) {
      if (rec && isPrivateIp(rec.address)) {
        throw Object.assign(new Error("Resolved private IP is blocked"), { statusCode: 403 });
      }
    }
  }
  return parsed;
}

/**
 * Create a bounded-cache SSRF-safe HTTP/HTTPS image proxy for streaming thumbnails.
 */
function createImageProxy({ lookupFn = dns.promises.lookup, maxEntries = 120, ttlMs = 300000, assertUrlFn = null } = {}) {
  const verifyUrl = typeof assertUrlFn === "function" ? assertUrlFn : (u) => assertPublicHttpUrl(u, lookupFn);
  const cache = new Map();

  function getCached(url) {
    const entry = cache.get(url);
    if (!entry) return null;
    if (Date.now() - entry.at > ttlMs) {
      cache.delete(url);
      return null;
    }
    return entry;
  }

  function setCached(url, data) {
    if (cache.size >= maxEntries) {
      const oldest = cache.keys().next().value;
      if (oldest) cache.delete(oldest);
    }
    cache.set(url, { ...data, at: Date.now() });
  }

  async function fetchOnce(parsedUrl) {
    return new Promise((resolve, reject) => {
      const transport = parsedUrl.protocol === "https:" ? https : http;
      const req = transport.request(
        parsedUrl,
        {
          method: "GET",
          timeout: 6000,
          headers: {
            "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/128.0.0.0 Safari/537.36",
            Accept: "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
          },
        },
        (res) => {
          const status = res.statusCode || 500;
          if (status >= 300 && status < 400 && res.headers.location) {
            res.resume();
            return resolve({ redirect: new URL(res.headers.location, parsedUrl).toString() });
          }
          if (status < 200 || status >= 300) {
            res.resume();
            return reject(Object.assign(new Error(`Upstream image HTTP ${status}`), { statusCode: 502 }));
          }
          const ct = String(res.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
          if (!ALLOWED_IMAGE_MIMES.has(ct)) {
            res.resume();
            return reject(Object.assign(new Error("Upstream response is not an allowed raster image"), { statusCode: 415 }));
          }
          const chunks = [];
          let total = 0;
          const maxBytes = 2 * 1024 * 1024;
          res.on("data", (c) => {
            total += c.length;
            if (total > maxBytes) {
              req.destroy();
              reject(Object.assign(new Error("Image exceeded 2MB limit"), { statusCode: 413 }));
              return;
            }
            chunks.push(c);
          });
          res.on("end", () => resolve({ contentType: ct, buffer: Buffer.concat(chunks) }));
        }
      );
      req.on("timeout", () => req.destroy(Object.assign(new Error("Image fetch timed out"), { statusCode: 504 })));
      req.on("error", (e) => reject(Object.assign(new Error(e.message || "Image fetch error"), { statusCode: 502 })));
      req.end();
    });
  }

  async function fetchImage(rawUrl) {
    const initial = await verifyUrl(rawUrl);
    const cacheKey = initial.toString();
    const hit = getCached(cacheKey);
    if (hit) return { contentType: hit.contentType, buffer: hit.buffer };

    let current = initial;
    for (let hop = 0; hop < 3; hop += 1) {
      const out = await fetchOnce(current);
      if (out.redirect) {
        current = await verifyUrl(out.redirect);
        continue;
      }
      setCached(cacheKey, out);
      return out;
    }
    throw Object.assign(new Error("Too many image redirects"), { statusCode: 502 });
  }

  return {
    fetchImage,
  };
}

module.exports = {
  isPrivateIp,
  isBlockedHostname,
  assertPublicHttpUrl,
  createImageProxy,
};
