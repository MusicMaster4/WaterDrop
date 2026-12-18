"use strict";

const crypto = require("node:crypto");
const https = require("node:https");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { digest } = require("./tunnelBuild.json");
const { waitForPage } = require("./tunnelReady");

async function openTunnel(handler, onLost, signal) {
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
    await waitForPage(origin, signal);
    if (closed) throw new Error("Tunnel stopped");
    return { origin, close };
  } catch (error) {
    close();
    throw error;
  }
}

module.exports = { openTunnel };
