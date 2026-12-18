"use strict";

const { execFile } = require("child_process");
const fs = require("fs");
const http = require("http");
const os = require("os");

const CANDIDATES = {
  win32: [
    "C:\\Program Files\\Tailscale\\tailscale.exe",
    "C:\\Program Files (x86)\\Tailscale\\tailscale.exe",
  ],
  darwin: [
    "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
    "/opt/homebrew/bin/tailscale",
    "/usr/local/bin/tailscale",
  ],
  linux: ["/usr/bin/tailscale", "/usr/local/bin/tailscale"],
};

function exePath() {
  const candidates = CANDIDATES[process.platform] || [];
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {}
  }
  return process.platform === "win32" ? "tailscale.exe" : "tailscale";
}

function run(args, timeout = 8000) {
  return new Promise((resolve) => {
    execFile(exePath(), args, { timeout, windowsHide: true }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        err,
        stdout: stdout || "",
        stderr: stderr || "",
        message: err ? String(stderr || err.message || err) : "",
      });
    });
  });
}

async function status() {
  const result = await run(["status", "--json"]);
  if (!result.ok && !result.stdout) {
    return {
      found: false,
      running: false,
      loggedIn: false,
      dnsName: null,
      tailnetIp: null,
      backendState: null,
      message: result.message,
    };
  }

  try {
    const data = JSON.parse(result.stdout);
    const backendState = data.BackendState || null;
    const self = data.Self || {};
    const ips = self.TailscaleIPs || data.TailscaleIPs || [];
    const tailnetIp = ips.find((ip) => /^\d+\.\d+\.\d+\.\d+$/.test(ip)) || null;
    const dnsName = self.DNSName ? String(self.DNSName).replace(/\.$/, "") : null;
    return {
      found: true,
      running: backendState === "Running",
      loggedIn: backendState !== "NeedsLogin" && backendState !== "NoState",
      dnsName,
      tailnetIp,
      backendState,
      magicDns: Boolean(data.CurrentTailnet && data.CurrentTailnet.MagicDNSEnabled),
      message: "",
    };
  } catch (err) {
    return {
      found: true,
      running: false,
      loggedIn: false,
      dnsName: null,
      tailnetIp: null,
      backendState: null,
      message: `Could not parse Tailscale status: ${err.message}`,
    };
  }
}

async function serveStatus() {
  const result = await run(["serve", "status", "--json"]);
  if (!result.ok && !result.stdout) {
    return { ok: false, config: null, message: result.message };
  }
  try {
    return { ok: true, config: JSON.parse(result.stdout), message: "" };
  } catch (err) {
    return { ok: false, config: null, message: `Could not parse serve status: ${err.message}` };
  }
}

function findServeHandler(config, pathName = "/drop") {
  const web = config && config.Web ? config.Web : {};
  for (const [host, value] of Object.entries(web)) {
    const handlers = value && value.Handlers ? value.Handlers : {};
    if (handlers[pathName]) {
      return {
        host,
        path: pathName,
        proxy: handlers[pathName].Proxy || null,
        handler: handlers[pathName],
      };
    }
  }
  return null;
}

function findTcpServeForward(config, port) {
  const tcp = config && config.TCP ? config.TCP : {};
  const entry = tcp[String(port)];
  return entry && typeof entry.TCPForward === "string" ? entry.TCPForward : null;
}

function tcpForwardTargetsPort(forward, port) {
  const raw = String(forward || "").trim().replace(/^tcp:\/\//i, "");
  const match = raw.match(/^(127\.0\.0\.1|localhost|\[::1\]):(\d+)$/i);
  return Boolean(match && Number(match[2]) === Number(port));
}

function proxyTargetsPort(proxy, port) {
  try {
    const target = new URL(String(proxy || ""));
    const host = target.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    return (
      target.protocol === "http:" &&
      ["127.0.0.1", "localhost", "::1"].includes(host) &&
      Number(target.port) === Number(port) &&
      (target.pathname === "/" || target.pathname === "")
    );
  } catch {
    return false;
  }
}

function probeLocalOrigin(port, timeout = 2500) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (reachable, message = "") => {
      if (settled) return;
      settled = true;
      resolve({ reachable, message });
    };
    const req = http.get(
      { host: "127.0.0.1", port, path: "/drop/", timeout },
      (res) => {
        let bytes = 0;
        res.on("data", (chunk) => { bytes += chunk.length; });
        res.on("end", () => {
          const reachable = res.statusCode === 200 && bytes > 0;
          finish(reachable, reachable ? "" : `Local /drop/ returned HTTP ${res.statusCode} with ${bytes} bytes`);
        });
        res.on("error", (err) => finish(false, err.message));
      }
    );
    req.on("timeout", () => req.destroy(new Error("Local /drop/ probe timed out")));
    req.on("error", (err) => finish(false, err.message));
  });
}

function buildPairUrl({ directUrl, httpsDirectUrls = [], serveUrl, dnsName, hostName }) {
  const endpoints = [directUrl, ...httpsDirectUrls, serveUrl].filter(Boolean);
  if (!endpoints.length) return null;
  const params = new URLSearchParams();
  params.set("v", "1");
  const label = (dnsName ? dnsName.split(".")[0] : "") || hostName || os.hostname() || "WaterDrop PC";
  params.set("name", label);
  if (directUrl) params.set("direct", directUrl);
  if (httpsDirectUrls.length) params.set("https", httpsDirectUrls.join(","));
  if (serveUrl) params.set("serve", serveUrl);
  return `waterdrop://pair?${params.toString()}`;
}

async function inspect(port, { httpsPort, httpsPorts } = {}) {
  const ts = await status();
  const serve = await serveStatus();
  const handler = serve.ok ? findServeHandler(serve.config, "/drop") : null;
  const serveProxyMatches = Boolean(handler && proxyTargetsPort(handler.proxy, port));
  const tcpForward = serve.ok ? findTcpServeForward(serve.config, port) : null;
  const serveTcpMatches = Boolean(tcpForward && tcpForwardTargetsPort(tcpForward, port));
  const origin = serveProxyMatches || serveTcpMatches
    ? await probeLocalOrigin(port)
    : { reachable: false, message: handler ? "Tailscale Serve points to a different WaterDrop port" : "" };
  const servePathConfigured = serveProxyMatches && origin.reachable;
  const serveTcpConfigured = serveTcpMatches && origin.reachable;
  const serveUrl = ts.dnsName ? `https://${ts.dnsName}/drop/` : null;
  const directUrl = ts.tailnetIp ? `http://${ts.tailnetIp}:${port}/drop/` : null;
  const localUrl = `http://127.0.0.1:${port}/drop/`;
  const hostName = (ts.dnsName ? ts.dnsName.split(".")[0] : "") || os.hostname() || "WaterDrop PC";
  // Direct HTTPS listeners (own Tailscale cert) on multiple ports give phones
  // 6 independent HTTP/1.1 TCP connections per origin (e.g. 12 total).
  const resolvedHttpsPorts = Array.isArray(httpsPorts) && httpsPorts.length
    ? httpsPorts.filter((p) => Number.isInteger(Number(p)) && Number(p) > 0)
    : httpsPort
      ? [httpsPort]
      : [];
  const httpsDirectUrls = ts.dnsName
    ? resolvedHttpsPorts.map((p) => `https://${ts.dnsName}:${p}/drop/`)
    : [];
  const httpsDirectUrl = httpsDirectUrls[0] || null;
  // Native Android APK pairing URI: connects directly to the PC over WireGuard
  // (http://<tailnetIp>:<port>/drop/) without needing Tailscale Serve or HTTPS
  // certificates, while also listing HTTPS/Serve endpoints as automatic fallbacks.
  const pairUrl = buildPairUrl({
    directUrl,
    httpsDirectUrls,
    serveUrl: servePathConfigured ? serveUrl : null,
    dnsName: ts.dnsName,
    hostName,
  });

  return {
    ...ts,
    hostName,
    serveOk: serve.ok,
    serveMessage: serve.message || origin.message,
    servePathPresent: Boolean(handler),
    serveProxyMatches,
    serveOriginReachable: origin.reachable,
    servePathConfigured,
    serveTcpConfigured,
    serveTcpForward: tcpForward,
    serveProxy: handler ? handler.proxy : null,
    serveUrl,
    directUrl,
    httpsDirectUrl,
    httpsDirectUrls,
    pairUrl,
    localUrl,
    preferredUrl: directUrl || (servePathConfigured && serveUrl ? serveUrl : null) || localUrl,
    serveCommand: `tailscale serve --bg --yes --set-path /drop http://127.0.0.1:${port}`,
  };
}

// Ask Tailscale to issue (and thereafter renew) a TLS cert for this node's
// MagicDNS name, written to the given files. Needs HTTPS certs enabled on the
// tailnet; best-effort — the caller falls back to Serve/local if it fails.
async function provisionCert(dnsName, certPath, keyPath) {
  if (!dnsName) return { ok: false, message: "No MagicDNS name" };
  const result = await run(["cert", "--cert-file", certPath, "--key-file", keyPath, dnsName], 45000);
  if (!result.ok) {
    return { ok: false, message: result.message || "tailscale cert failed" };
  }
  return { ok: true, message: result.stdout.trim() || "cert ready" };
}

// Expose the raw HTTP port via Tailscale's userspace TCP forwarder so native
// clients can reach http://<tailnetIp>:<port>/drop/ directly over WireGuard
// even when Windows Firewall blocks WaterDrop.exe — eliminating both TLS
// double-encryption and Go reverse-proxy overhead.
async function configureTcpServe(port) {
  const numericPort = Number(port);
  if (!Number.isInteger(numericPort) || numericPort <= 0) {
    return { ok: false, message: "Invalid port" };
  }
  const result = await run(
    ["serve", "--bg", "--yes", `--tcp=${numericPort}`, `tcp://127.0.0.1:${numericPort}`],
    15000
  );
  return {
    ok: result.ok,
    message: result.ok ? result.stdout.trim() : result.message || "tailscale tcp serve failed",
  };
}

async function configureServe(port) {
  const target = `http://127.0.0.1:${port}`;
  const result = await run(["serve", "--bg", "--yes", "--set-path", "/drop", target], 15000);
  if (!result.ok) {
    return { ok: false, message: result.message || "tailscale serve failed" };
  }
  // Best-effort raw TCP forwarder alongside /drop HTTPS Serve.
  await configureTcpServe(port).catch(() => {});
  const info = await inspect(port);
  if (!info.servePathConfigured) {
    return {
      ok: false,
      message: info.serveMessage || "Tailscale Serve was configured, but /drop/ is not reachable",
      info,
    };
  }
  return { ok: true, message: result.stdout.trim(), info };
}

module.exports = {
  buildPairUrl,
  configureServe,
  configureTcpServe,
  exePath,
  findServeHandler,
  findTcpServeForward,
  inspect,
  probeLocalOrigin,
  provisionCert,
  proxyTargetsPort,
  run,
  serveStatus,
  status,
  tcpForwardTargetsPort,
};
