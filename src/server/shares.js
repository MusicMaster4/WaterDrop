"use strict";

const { randomBytes } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { pipeline } = require("node:stream/promises");
const { openTunnel } = require("./tunnel");

const page = fs.readFileSync(path.join(__dirname, "download.html"), "utf8");
const token = () => randomBytes(32).toString("base64url");
const MINUTE = 60000;
const MAX_LINKS = 64;
// Answer before clients time out. They ask again while the tunnel starts.
const START_WAIT = 20000;
// Leave time to come back for a link after a slow start.
const READY_IDLE = 10 * MINUTE;
const CHECK_EVERY = 2 * MINUTE;

function validLimit(value) {
  return Number.isInteger(value) && value >= 1 && value <= 100;
}

// No private router, URLs, directory serving or user-supplied paths here.
// Only the private side can mint capabilities, always for an existing file.
function createShares(store, connect = openTunnel, startWait = START_WAIT) {
  const links = new Map();
  const tickets = new Map();
  const revisions = new WeakMap();
  let tunnel, starting, controller, idle;
  let transfers = 0;
  let waiting = 0;
  let promised = false;
  let missedFailure = 0;
  let retry, failures = 0;
  let checkedAt = 0;
  let stopped = false;
  const addressFile = store.dataDir && path.join(store.dataDir, "tunnel.json");

  function live(entry) {
    return entry && Date.now() < entry.until && store.get(entry.file.id) === entry.file;
  }

  // Publishing an address takes minutes, so once links are in use keep an
  // empty gateway connected and let a click only mint the link.
  function warm() {
    return !stopped && store.settings.instantLinks === true;
  }

  function keepWarm() {
    if (!warm() || tunnel || starting || retry) return;
    start();
    starting.catch(() => {});
  }

  function retryLater() {
    if (!warm() || retry) return;
    retry = setTimeout(() => { retry = null; keepWarm(); }, Math.min(5000 * 2 ** failures++, 10 * MINUTE));
    retry.unref();
  }

  // Replace an address that Cloudflare no longer routes here. A PC that is
  // merely offline keeps it, along with its links, until it reconnects.
  function watch(current, wait = CHECK_EVERY, gone = 0) {
    if (!current.check) return;
    setTimeout(async () => {
      if (tunnel !== current) return;
      const state = await current.check();
      if (tunnel !== current) return;
      if (state === "ok") checkedAt = Date.now();
      gone = state === "gone" ? gone + 1 : 0;
      if (gone === 6) stopTunnel();
      else watch(current, state === "ok" ? CHECK_EVERY : 10000, gone);
    }, wait).unref();
  }

  // The PC may have just woken up: never hand out a link that does not open.
  async function ensureReachable() {
    const current = tunnel;
    if (!current?.check || Date.now() - checkedAt < CHECK_EVERY + 30000) return;
    const until = Date.now() + startWait;
    for (;;) {
      const state = await current.check();
      if (state === "ok") { checkedAt = Date.now(); return; }
      if (tunnel !== current || Date.now() >= until) throw Object.assign(new Error("Tunnel unavailable"), { pending: state === "gone" });
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
  }

  function stopTunnel() {
    clearTimeout(idle);
    idle = null;
    controller?.abort();
    tunnel = null;
    links.clear();
    tickets.clear();
    retryLater();
  }

  function stopIdle() {
    idle = null;
    if (!warm()) stopTunnel();
  }

  function sweep(idleMs = 15000) {
    for (const table of [links, tickets]) {
      for (const [key, entry] of table) if (!live(entry)) table.delete(key);
    }
    if (tunnel && !warm() && !starting && !links.size && !tickets.size && !transfers && !idle) {
      // Keep only the empty gateway warm. Used links and tickets stay spent.
      idle = setTimeout(stopIdle, idleMs);
      idle.unref();
    }
  }
  const timer = setInterval(sweep, 30000);
  timer.unref();
  const onChange = () => sweep();
  store.on("files-changed", onChange);

  function start() {
    clearTimeout(retry);
    retry = null;
    controller = new AbortController();
    const { signal } = controller;
    starting = connect(handle, stopTunnel, signal, warm() ? addressFile : undefined)
      .then(result => {
        if (signal.aborted) return;
        tunnel = result;
        promised = false;
        failures = 0;
        checkedAt = Date.now();
        watch(result);
        idle = setTimeout(stopIdle, READY_IDLE);
        idle.unref();
      })
      .catch(err => {
        // Clients between two requests still need to learn about the failure.
        if (!waiting && promised) missedFailure = Date.now();
        promised = false;
        retryLater();
        throw err;
      })
      .finally(() => { starting = null; });
  }

  // Resolves to false when the tunnel needs longer than one request may take.
  async function started() {
    let timer;
    waiting++;
    try {
      return await Promise.race([
        starting.then(() => true),
        new Promise(resolve => { timer = setTimeout(resolve, startWait, false); }),
      ]);
    } finally {
      waiting--;
      clearTimeout(timer);
    }
  }

  async function create(id, isGone = () => false) {
    const file = store.get(id);
    if (stopped || !file || file.kind === "folder") throw new Error("File unavailable");
    const revision = revisions.get(file);
    const limit = validLimit(store.settings.shareLimit) ? store.settings.shareLimit : 1;
    if (store.settings.instantLinks == null) {
      store.settings.instantLinks = true;
      await store.saveSettings();
      store.notifyFilesChanged("share-settings");
    }
    if (!tunnel && !starting) {
      const missed = Date.now() - missedFailure < 15000;
      missedFailure = 0;
      if (missed) throw new Error("Tunnel unavailable");
      start();
    }
    if (starting && !await started()) {
      promised = true;
      throw Object.assign(new Error("Tunnel is still starting"), { pending: true });
    }
    await ensureReachable();
    // Never mint a link that nobody will receive.
    if (isGone()) throw new Error("Request cancelled");
    sweep();
    if (!tunnel || stopped || store.get(id) !== file || revisions.get(file) !== revision || links.size >= MAX_LINKS) {
      throw new Error("Share unavailable");
    }
    clearTimeout(idle);
    idle = null;
    const key = token();
    const until = Math.min(file.expiresAt, Date.now() + 24 * 60 * MINUTE);
    links.set(key, { file, until, remaining: limit });
    return { url: tunnel.origin + "/#" + key, limit, expiresAt: until };
  }

  function handle(req, res) {
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("Referrer-Policy", "same-origin");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("X-Robots-Tag", "noindex, nofollow, noarchive");
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    res.setHeader("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'; sandbox");
    route(req, res).catch(() => {
      if (res.headersSent) res.destroy();
      else { res.writeHead(410); res.end(); }
    });
  }

  function showPage(res, status) {
    const nonce = token();
    res.writeHead(status, {
      "Content-Type": "text/html; charset=utf-8",
      "X-WaterDrop-Page": "1",
      "Content-Security-Policy": `default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; connect-src 'self'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'`,
    });
    res.end(page.replaceAll("NONCE", nonce));
  }

  async function route(req, res) {
    if (req.method === "GET" && req.url === "/") return showPage(res, 200);
    if (!tunnel || req.method !== "POST" || !["/claim", "/download"].includes(req.url) ||
        req.headers.origin !== tunnel.origin || req.headers.range || req.headers["transfer-encoding"] ||
        !["43", "50"].includes(req.headers["content-length"])) {
      res.writeHead(404);
      res.end();
      return;
    }
    let body = "";
    for await (const chunk of req) body += chunk.toString();
    // Never await between checking and consuming an access or a ticket.
    if (req.url === "/claim") {
      const entry = links.get(body);
      if (!live(entry)) { res.writeHead(410); res.end(); return; }
      if (--entry.remaining === 0) links.delete(body);
      const ticket = token();
      const until = Math.min(entry.until, Date.now() + 10 * MINUTE);
      tickets.set(ticket, { file: entry.file, until });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ name: entry.file.name, size: entry.file.size, ticket, until, ttlMs: until - Date.now() }));
      return;
    }
    const key = /^ticket=([\w-]{43})$/.exec(body)?.[1];
    const entry = tickets.get(key);
    if (!live(entry)) return showPage(res, 410);
    tickets.delete(key);
    transfers++;
    try {
      const { file } = entry;
      const name = file.name.replace(/[\u202a-\u202e\u2066-\u2069]/g, "");
      const encoded = encodeURIComponent(name).replace(/['()*]/g, c => "%" + c.charCodeAt(0).toString(16));
      res.writeHead(200, {
        "Content-Disposition": `attachment; filename="${name.replace(/[^a-zA-Z0-9_. -]/g, "_")}"; filename*=UTF-8''${encoded}`,
        "Content-Length": file.size,
        "Content-Type": "application/octet-stream",
        "Accept-Ranges": "none",
      });
      await pipeline(fs.createReadStream(store.pathFor(file), { highWaterMark: 1024 * 1024 }), res);
      store.scheduleDownloadRecord(file.id);
    } finally {
      transfers--;
      sweep(90_000);
    }
  }

  function revoke(id) {
    const file = store.get(id);
    if (file) revisions.set(file, Symbol());
    for (const table of [links, tickets]) {
      for (const [key, entry] of table) if (entry.file.id === id) table.delete(key);
    }
    sweep();
  }

  return {
    create, revoke,
    // Call at startup and when the setting changes.
    refresh() {
      // Without instant links, every connection uses a new address.
      if (addressFile && store.settings.instantLinks === false) fs.promises.rm(addressFile, { force: true }).catch(() => {});
      keepWarm();
      sweep();
    },
    close() {
      stopped = true;
      clearTimeout(retry);
      clearInterval(timer);
      store.off("files-changed", onChange);
      stopTunnel();
    },
  };
}

module.exports = { createShares, validLimit };
