"use strict";

const crypto = require("node:crypto");
const https = require("node:https");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { spawn, execFile } = require("node:child_process");
const { once } = require("node:events");
const { digest } = require("./tunnelBuild.json");
const { waitForPage, checkPage } = require("./tunnelReady");

// Same request that cloudflared makes for a Quick Tunnel. Doing it here lets
// the app reconnect to an address whose DNS record is already published.
async function requestAddress(signal) {
  const response = await fetch("https://api.trycloudflare.com/tunnel", {
    method: "POST", headers: { "Content-Type": "application/json" }, redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
  });
  if (!response.ok) throw new Error("Tunnel request failed: " + response.status);
  const { result } = await response.json();
  const address = { id: result?.id, host: result?.hostname, account: result?.account_tag, secret: result?.secret, published: false };
  if (!validAddress(address)) throw new Error("Unexpected tunnel response");
  return address;
}

function validAddress(address) {
  return /^[0-9a-f-]{36}$/.test(address?.id) && /^[a-z0-9-]+\.trycloudflare\.com$/.test(address.host) &&
    /^[0-9a-f]+$/.test(address.account) && /^[\w+/=-]+$/.test(address.secret);
}

async function loadAddress(file) {
  try {
    const address = JSON.parse(await fs.readFile(file, "utf8"));
    return validAddress(address) ? address : null;
  } catch {
    return null;
  }
}

async function saveAddress(file, address) {
  if (!file) return;
  await fs.writeFile(file + ".tmp", JSON.stringify(address), { mode: 0o600 });
  await fs.rename(file + ".tmp", file);
}

// After a crash, the previous connector would keep receiving part of the
// visits to the same address. The name filter protects against PID reuse.
function killOrphan(pid) {
  if (!Number.isInteger(pid)) return;
  return new Promise(resolve => execFile(
    path.join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe"),
    ["/F", "/FI", "PID eq " + pid, "/FI", "IMAGENAME eq cloudflared.exe"],
    { windowsHide: true, timeout: 5000 }, () => resolve(),
  ));
}

async function openTunnel(handler, onLost, signal, file) {
  const saved = await loadAddress(file);
  if (saved) {
    await killOrphan(saved.pid);
    try {
      return await connectTunnel(handler, onLost, signal, file, saved);
    } catch {
      // Cloudflare drops addresses that stay disconnected for a while. Only
      // replace this one if a new one is available: the PC may be offline.
      signal.throwIfAborted();
    }
  }
  const address = await requestAddress(signal);
  return connectTunnel(handler, onLost, signal, file, address);
}

async function connectTunnel(handler, onLost, signal, file, address) {
  const dir = process.resourcesPath && __dirname.includes("app.asar")
    ? path.join(process.resourcesPath, "tunnel")
    : path.resolve(__dirname, "../../build/tunnel");
  const binary = path.join(dir, "cloudflared.exe");
  async function verifyBinary() {
    const hash = crypto.createHash("sha256");
    const stream = require("node:fs").createReadStream(binary, { highWaterMark: 1024 * 1024, signal });
    for await (const chunk of stream) hash.update(chunk);
    if (hash.digest("hex") !== digest) throw new Error("Invalid tunnel binary");
  }

  // Even an orphaned tunnel cannot forward traffic to another application
  // that happens to reuse this port. Only this process has the TLS key.
  const name = crypto.randomUUID() + ".invalid";
  const [pem] = await Promise.all([
    require("selfsigned").generate([{ name: "commonName", value: name }], {
      keyType: "ec", curve: "P-256", algorithm: "sha256",
      extensions: [{ name: "subjectAltName", altNames: [{ type: 2, value: name }] }],
    }),
    verifyBinary(),
  ]);
  const server = https.createServer({
    key: pem.private, cert: pem.cert, maxHeaderSize: 8192, highWaterMark: 512 * 1024,
    requestTimeout: 15000, headersTimeout: 10000, keepAliveTimeout: 5000,
  }, handler);
  server.on("secureConnection", socket => socket.setNoDelay(true));
  server.maxConnections = 64;
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "wd-tunnel-"));
  // Losing the connector before it is ready only ends this attempt.
  const attempt = new AbortController();
  let child;
  let ready = false;
  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    child?.kill();
    server.close();
    server.closeAllConnections();
    fs.rm(temp, { recursive: true, force: true }).catch(() => {});
  }

  try {
    signal.throwIfAborted();
    const ca = path.join(temp, "origin.pem");
    const config = path.join(temp, "config.yml");
    await fs.writeFile(ca, pem.cert);
    await fs.writeFile(config, "{}\n");
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    signal.throwIfAborted();
    signal.addEventListener("abort", close, { once: true });
    child = spawn(binary, [
      "tunnel", "--config", config, "--no-autoupdate", "--metrics", "127.0.0.1:0", "--ha-connections", "1",
      "--origin-ca-pool", ca, "--origin-server-name", name,
      "--url", "https://127.0.0.1:" + server.address().port, "run", address.id,
    ], {
      windowsHide: true, cwd: temp, stdio: ["ignore", "ignore", "pipe"],
      env: { SystemRoot: process.env.SystemRoot, TEMP: temp, TMP: temp, USERPROFILE: temp,
        TUNNEL_CRED_CONTENTS: JSON.stringify({ AccountTag: address.account, TunnelSecret: address.secret, TunnelID: address.id }) },
    });
    address.pid = child.pid;
    const registered = new Promise((resolve, reject) => {
      let log = "";
      const timeout = setTimeout(() => reject(new Error("Tunnel timed out")), 30000);
      child.on("error", err => { clearTimeout(timeout); reject(err); });
      child.once("exit", () => {
        clearTimeout(timeout);
        reject(new Error("Tunnel stopped"));
        if (!closed) {
          close();
          if (ready) onLost();
          else attempt.abort();
        }
      });
      child.stderr.on("data", chunk => {
        log = (log + chunk).slice(-16384);
        if (log.includes("Registered tunnel connection")) {
          clearTimeout(timeout);
          resolve();
        }
      });
    });
    await Promise.all([registered, saveAddress(file, address)]);
    const origin = "https://" + address.host;
    await waitForPage(origin, AbortSignal.any([signal, attempt.signal]), address.published ? { record: async () => {}, limit: 20000 } : {});
    if (!address.published) {
      address.published = true;
      await saveAddress(file, address);
    }
    if (closed) throw new Error("Tunnel stopped");
    ready = true;
    return { origin, close, check: () => checkPage(origin) };
  } catch (error) {
    close();
    throw error;
  }
}

module.exports = { openTunnel };
