"use strict";

const fs = require("fs");
const http = require("http");
const https = require("https");
const os = require("os");
const path = require("path");

const HOME = process.env.HOME || os.homedir();

function parseEnvFile(filePath) {
  const out = {};
  try {
    if (!fs.existsSync(filePath)) return out;
    const raw = fs.readFileSync(filePath, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq < 1) continue;
      const k = trimmed.slice(0, eq).trim();
      let v = trimmed.slice(eq + 1).trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
        v = v.slice(1, -1);
      }
      out[k] = v;
    }
  } catch {}
  return out;
}

function loadConfigEnv() {
  const nodeEnv = parseEnvFile(path.join(HOME, ".cluster", "node.env"));
  const homeClusterEnv = parseEnvFile(path.join(HOME, ".cluster", "cluster.env"));
  return {
    agentPort: parseInt(process.env.AGENT_PORT || nodeEnv.AGENT_PORT || nodeEnv.PORT || "8088", 10) || 8088,
    clusterToken: (
      process.env.CLUSTER_TOKEN ||
      nodeEnv.CLUSTER_TOKEN ||
      homeClusterEnv.CLUSTER_TOKEN ||
      ""
    ).trim(),
    selfNodeId: (process.env.NODE_ID || nodeEnv.NODE_ID || os.hostname().replace(/\.local$/i, "")).trim(),
  };
}

/**
 * Issue an HTTP/HTTPS JSON request with timeout and structured response.
 */
function httpRequestJson(urlStr, { method = "GET", headers = {}, body = null, timeoutMs = 8000 } = {}) {
  return new Promise((resolve, reject) => {
    let u;
    try {
      u = new URL(urlStr);
    } catch (err) {
      return reject(err);
    }
    const transport = u.protocol === "https:" ? https : http;
    const reqHeaders = { Accept: "application/json", ...headers };
    let payload = null;
    if (body !== null && body !== undefined && method !== "GET" && method !== "HEAD") {
      payload = typeof body === "string" ? body : JSON.stringify(body);
      if (!reqHeaders["Content-Type"]) reqHeaders["Content-Type"] = "application/json";
      reqHeaders["Content-Length"] = String(Buffer.byteLength(payload));
    }
    const req = transport.request(
      u,
      { method, headers: reqHeaders, timeout: timeoutMs },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let data = text;
          try {
            data = text ? JSON.parse(text) : {};
          } catch {}
          resolve({
            ok: res.statusCode >= 200 && res.statusCode < 300,
            status: res.statusCode,
            data,
          });
        });
      }
    );
    req.on("timeout", () => req.destroy(new Error(`Request timed out after ${timeoutMs}ms (${urlStr})`)));
    req.on("error", reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function b64PythonCmd(pySrc) {
  const b64 = Buffer.from(String(pySrc || ""), "utf8").toString("base64");
  return `python3 -c 'import base64; exec(base64.b64decode("${b64}").decode("utf-8"))'`;
}

/**
 * Create a lightweight cluster RPC helper for node discovery and command execution.
 */
function createRpcClient(opts = {}) {
  const cfg = loadConfigEnv();
  const clusterAgentUrl = (opts.clusterAgentUrl || process.env.CLUSTER_AGENT_URL || `http://127.0.0.1:${cfg.agentPort}`).replace(/\/+$/, "");
  const peersFile = opts.peersFile || path.join(HOME, ".cluster", "peers.json");
  const clusterToken = opts.clusterToken !== undefined ? opts.clusterToken : cfg.clusterToken;
  const selfNodeId = opts.selfNodeId || cfg.selfNodeId;
  const requestJson = opts.httpRequestJson || httpRequestJson;

  function authHeaders() {
    return clusterToken ? { "X-Cluster-Token": clusterToken } : {};
  }

  function resolveNodeHost(node) {
    if (!node) return null;
    if (node.nodeId === selfNodeId) return "127.0.0.1";
    if (node.lanIp && node.lanIp !== "unknown") return node.lanIp;
    if (node.hostname) return node.hostname;
    if (node.tailscaleIp) return node.tailscaleIp;
    return null;
  }

  function normalizeOverviewNode(n) {
    const st = (n && n.status) || {};
    return {
      nodeId: n.nodeId,
      alias: n.alias || n.nodeId,
      online: Boolean(n.online),
      platform: st.platform || n.platform || (String(n.nodeId || "").startsWith("android-") ? "android" : "linux"),
      lanIp: st.lanIp || n.lanIp || null,
      tailscaleIp: st.tailscaleIp || n.tailscaleIp || null,
      hostname: st.hostname || n.hostname || null,
      port: st.port || n.port || 8080,
      roles: Array.isArray(st.roles) ? st.roles : Array.isArray(n.roles) ? n.roles : [],
      services: Array.isArray(st.services) ? st.services : Array.isArray(n.services) ? n.services : [],
    };
  }

  function loadPeersFallback() {
    try {
      if (!fs.existsSync(peersFile)) return [];
      const raw = JSON.parse(fs.readFileSync(peersFile, "utf8"));
      const peers = Array.isArray(raw) ? raw : raw.peers || raw.nodes || [];
      return peers
        .filter((p) => p && (p.id || p.nodeId))
        .map((p) => ({
          nodeId: p.id || p.nodeId,
          online: p.online !== false,
          platform: p.platform || "linux",
          roles: Array.isArray(p.roles) ? p.roles : [],
          lanIp: p.lanIp || p.host || null,
          tailscaleIp: p.tailscaleIp || null,
          hostname: p.mdnsHost || p.hostname || null,
          port: p.agentPort || p.port || 8080,
          services: Array.isArray(p.services) ? p.services : [],
        }));
    } catch {
      return [];
    }
  }

  async function getClusterNodes() {
    try {
      const res = await requestJson(`${clusterAgentUrl}/api/cluster/overview`, {
        headers: authHeaders(),
        timeoutMs: 4500,
      });
      if (res.ok && res.data && Array.isArray(res.data.nodes)) {
        return res.data.nodes.map(normalizeOverviewNode);
      }
    } catch {}
    return loadPeersFallback();
  }

  async function execOnNode(node, command, timeoutMs = 15000) {
    let target = typeof node === "object" && node ? node : null;
    const nodeId = typeof node === "string" ? node : target && target.nodeId;
    if (!nodeId) throw new Error("Missing nodeId for execOnNode");

    if (!target || !resolveNodeHost(target)) {
      const nodes = await getClusterNodes();
      target = nodes.find((n) => n && n.nodeId === nodeId) || target;
    }

    const host = resolveNodeHost(target);
    if (!host) {
      throw new Error(`No reachable host for node '${nodeId}'`);
    }
    const port = (target && target.port) || 8080;
    const res = await requestJson(`http://${host}:${port}/api/exec`, {
      method: "POST",
      headers: authHeaders(),
      body: { command, timeoutMs },
      timeoutMs: timeoutMs + 3000,
    });
    if (!res.ok) {
      const detail = res.data && (res.data.error || JSON.stringify(res.data));
      throw new Error(`Node '${nodeId}' /api/exec HTTP ${res.status}: ${detail || "failed"}`);
    }
    const data = res.data || {};
    const exitCode = data.exitCode !== undefined ? data.exitCode : data.code !== undefined ? data.code : 0;
    return {
      ok: data.ok !== false && exitCode === 0,
      code: exitCode,
      exitCode,
      stdout: data.stdout || "",
      stderr: data.stderr || "",
    };
  }

  function resolveAppUrl(nodes, appName, fallbackUrl, defaultPath) {
    const cleanFallback = String(fallbackUrl || "").replace(/\/+$/, "");
    for (const n of nodes || []) {
      if (!n || n.online === false) continue;
      const svcs = Array.isArray(n.services) ? n.services : [];
      const running = svcs.some((s) => s && s.name === appName && s.state === "run");
      if (!running) continue;
      const host = resolveNodeHost(n);
      if (host) {
        const port = appName === "disc-caster" ? 8095 : appName === "game-caster" ? 3400 : null;
        if (port) return `http://${host}:${port}${defaultPath}`;
      }
    }
    return cleanFallback;
  }

  return {
    clusterAgentUrl,
    selfNodeId,
    authHeaders,
    httpRequestJson: requestJson,
    getClusterNodes,
    execOnNode,
    resolveAppUrl,
  };
}

module.exports = {
  httpRequestJson,
  b64PythonCmd,
  createRpcClient,
};
