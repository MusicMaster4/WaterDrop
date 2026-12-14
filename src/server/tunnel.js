"use strict";

const crypto = require("node:crypto");
const https = require("node:https");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { digest } = require("./tunnelBuild.json");

async function openTunnel(handler, onLost, signal) {
  const dir = process.resourcesPath && __dirname.includes("app.asar")
    ? path.join(process.resourcesPath, "tunnel")
    : path.resolve(__dirname, "../../build/tunnel");
  const binary = path.join(dir, "cloudflared.exe");
  const hash = crypto.createHash("sha256").update(await fs.readFile(binary)).digest("hex");
  if (hash !== digest) throw new Error("Invalid tunnel binary");

  // Even an orphaned tunnel cannot forward traffic to another application
  // that happens to reuse this port. Only this process has the TLS key.
  const name = crypto.randomUUID() + ".invalid";
  const pem = await require("selfsigned").generate([{ name: "commonName", value: name }], {
    keyType: "ec", curve: "P-256", algorithm: "sha256",
    extensions: [{ name: "subjectAltName", altNames: [{ type: 2, value: name }] }],
  });
  const server = https.createServer({
    key: pem.private, cert: pem.cert, maxHeaderSize: 8192,
    requestTimeout: 15000, headersTimeout: 10000, keepAliveTimeout: 5000,
  }, handler);
  server.maxConnections = 64;
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "wd-tunnel-"));
  let child;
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
      "tunnel", "--config", config, "--no-autoupdate", "--metrics", "127.0.0.1:0",
      "--origin-ca-pool", ca, "--origin-server-name", name,
      "--url", "https://127.0.0.1:" + server.address().port,
    ], {
      windowsHide: true, cwd: temp, stdio: ["ignore", "ignore", "pipe"],
      env: { SystemRoot: process.env.SystemRoot, TEMP: temp, TMP: temp, USERPROFILE: temp },
    });
    const origin = await new Promise((resolve, reject) => {
      let log = "";
      const timeout = setTimeout(() => reject(new Error("Tunnel timed out")), 30000);
      child.on("error", err => { clearTimeout(timeout); reject(err); });
      child.once("exit", () => {
        clearTimeout(timeout);
        reject(new Error("Tunnel stopped"));
        if (!closed) { close(); onLost(); }
      });
      child.stderr.on("data", chunk => {
        log = (log + chunk).slice(-16384);
        const url = log.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com(?=\s)/)?.[0];
        if (url && log.includes("Registered tunnel connection")) {
          clearTimeout(timeout);
          resolve(url);
        }
      });
    });
    // Wait for DNS propagation and a round trip through the actual tunnel.
    // The landing page is inert without a fragment. Never probe a live key.
    const { setTimeout: delay } = require("node:timers/promises");
    for (let attempt = 0; attempt < 12; attempt++) {
      await delay(attempt ? 2500 : 13000, null, { signal });
      if (closed) break;
      const response = await fetch(origin, {
        redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(4000)]),
      }).catch(() => null);
      if (response?.ok && response.headers.get("x-waterdrop-page") === "1") {
        await response.body.cancel();
        return { origin, close };
      }
      await response?.body?.cancel();
    }
    throw new Error("Share page unavailable");
  } catch (error) {
    close();
    throw error;
  }
}

module.exports = { openTunnel };
