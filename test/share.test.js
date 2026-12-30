"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter, once } = require("node:events");
const { createDropServer } = require("../src/server/dropServer");
const { webLink } = require("../src/server/content");
const { createShares } = require("../src/server/shares");

const headers = { "X-WaterDrop-Share": "1" };

async function setup(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "wd-share-"));
  let gateway;
  let renders = 0;
  const server = await createDropServer({
    dataDir: root, rendererDir: root, port: 48921,
    connectTunnel: async (handle, lost, signal) => {
      gateway = http.createServer(handle).listen(0, "127.0.0.1");
      await once(gateway, "listening");
      signal.addEventListener("abort", () => gateway.close());
      return { origin: "http://127.0.0.1:" + gateway.address().port };
    },
    renderFrames: async () => {
      renders++;
      return Buffer.from("frames");
    },
  });
  t.after(async () => {
    await server.close();
    await fs.rm(root, { recursive: true, force: true });
  });
  const api = (route, options) => fetch(server.localUrl + "api/" + route, options);
  async function upload(body, name = "hello.txt", type = "text/plain") {
    const res = await api("files/raw", { method: "POST", body, headers: {
      "X-WaterDrop-File-Name": encodeURIComponent(name), "X-WaterDrop-Mime-Type": type,
    } });
    return (await res.json()).files[0];
  }
  const share = async id => new URL((await (await api("shares/" + id, { method: "POST", headers })).json()).url);
  return { api, upload, share, server, renders: () => renders };
}

function claim(link) {
  return fetch(link.origin + "/claim", { method: "POST", body: link.hash.slice(1), headers: { Origin: link.origin } });
}
function download(link, ticket, extra = {}) {
  return fetch(link.origin + "/download", {
    method: "POST", body: new URLSearchParams({ ticket }), headers: { Origin: link.origin, ...extra },
  });
}

test("link cards preserve text, show canonical destinations and reject unsafe schemes", async t => {
  const { upload, api } = await setup(t);
  for (const bad of ["javascript:alert(1)", "file:///test", "https://foo@other.test", "https://", "https://foo\\a", "https://a.test x"]) {
    assert.equal(webLink(bad), null);
  }
  const text = "Example title\n\nHTTPS://example.org/a?q=1#demo\n";
  const file = await upload(text);
  assert.equal(file.linkUrl, "https://example.org/a?q=1#demo");
  assert.equal((await (await api("files")).json()).files[0].linkUrl, file.linkUrl);
  assert.equal(await (await api("files/" + file.id + "/preview")).text(), text);
  assert.equal((await upload("regular text")).linkUrl, undefined);
  assert.equal((await upload("https://a.test\nhttps://b.test")).linkUrl, undefined);
  assert.equal((await upload("https://a.test/" + "z".repeat(8192))).linkUrl, undefined);
});

test("the gateway has no shelf routes and spends one access and one ticket atomically", async t => {
  const { upload, share, api } = await setup(t);
  const file = await upload("actual payload", "música.txt");
  const route = "shares/" + file.id;
  assert.equal((await api(route, { method: "POST" })).status, 403);
  assert.equal((await api(route, { method: "POST", headers: { ...headers, Origin: "https://outside.test" } })).status, 403);
  const link = await share(file.id);
  const landing = await fetch(link);
  assert.equal(landing.status, 200);
  assert.match(landing.headers.get("cache-control"), /no-store/);
  assert.match(landing.headers.get("content-security-policy"), /frame-ancestors 'none'/);
  assert.doesNotMatch(await landing.text(), /música|actual payload/);
  for (const route of ["/api/files", "/drop/", "/drop/api/files", "/download", "/claim"]) {
    assert.equal((await fetch(link.origin + route)).status, 404);
  }
  const results = await Promise.all(Array.from({ length: 12 }, () => claim(link)));
  assert.equal(results.filter(r => r.status === 410).length, 11);
  const { ticket, name } = await results.find(r => r.ok).json();
  assert.equal(name, file.name);
  assert.equal((await download(link, ticket, { Range: "bytes=0-1" })).status, 404);
  assert.equal((await download(link, ticket, { Origin: "https://other.test" })).status, 404);
  const attempts = await Promise.all([download(link, ticket), download(link, ticket)]);
  assert.equal(attempts.filter(r => r.status === 410).length, 1);
  const ok = attempts.find(r => r.ok);
  assert.match(ok.headers.get("content-disposition"), /^attachment;/);
  assert.equal(await ok.text(), "actual payload");
});

test("consecutive links reuse an empty tunnel without restoring spent capabilities", async t => {
  const { upload, share } = await setup(t);
  const file = await upload("payload");
  const first = await share(file.id);
  const { ticket, ttlMs } = await (await claim(first)).json();
  assert.ok(ttlMs > 0 && ttlMs <= 600000);
  assert.equal(await (await download(first, ticket)).text(), "payload");
  const next = await share(file.id);
  assert.equal(next.origin, first.origin);
  assert.notEqual(next.hash, first.hash);
  assert.equal((await claim(first)).status, 410);
  const replay = await download(first, ticket);
  assert.equal(replay.status, 410);
  assert.match(await replay.text(), /Link indisponível/);
  assert.equal((await claim(next)).status, 200);
});

test("saved limits apply only to new links, and revocation/deletion invalidate outstanding tickets", async t => {
  const { api, upload, share, server } = await setup(t);
  const file = await upload("bytes");
  const first = await share(file.id);
  const limit = value => api("shares/limit", { method: "PATCH", headers, body: JSON.stringify({ limit: value }) });
  for (const value of [0, -1, 1.5, 101, "4"]) assert.equal((await limit(value)).status, 400);
  assert.equal((await limit(2)).status, 200);
  assert.equal(JSON.parse(await fs.readFile(server.store.settingsPath, "utf8")).shareLimit, 2);
  const second = await share(file.id);
  assert.notEqual(first.hash, second.hash);
  const { ticket } = await (await claim(first)).json();
  assert.equal((await claim(first)).status, 410);
  assert.equal((await claim(second)).status, 200);
  assert.equal((await claim(second)).status, 200);
  assert.equal((await claim(second)).status, 410);
  const third = await share(file.id);
  await api("shares/" + file.id, { method: "DELETE", headers });
  assert.equal((await claim(third)).status, 410);
  assert.equal((await download(first, ticket)).status, 410);
  const last = await share(file.id);
  const data = await (await claim(last)).json();
  await api("files/" + file.id, { method: "DELETE" });
  assert.equal((await download(last, data.ticket)).status, 410);
  assert.equal((await claim(last)).status, 410);
});

test("video sheets are generated once per file and never count as downloads", async t => {
  const { api, upload, renders } = await setup(t);
  const file = await upload("video", "test.mp4", "application/octet-stream");
  assert.equal(file.mimeType, "video/mp4");
  const route = "files/" + file.id + "/frames";
  const result = await Promise.all([api(route), api(route)]);
  assert.equal(renders(), 1);
  assert.equal(await result[0].text(), "frames");
  assert.equal((await (await api("files")).json()).files[0].downloads, 0);
  await api("files/" + file.id, { method: "DELETE" });
  assert.equal((await api(route)).status, 404);
});

test("expired files invalidate both unopened links and active reservations", async t => {
  const { api, upload, share, server } = await setup(t);
  const file = await upload("expires");
  const link = await share(file.id);
  const spare = await share(file.id);
  const { ticket } = await (await claim(link)).json();
  server.store.get(file.id).expiresAt = Date.now() - 1;
  assert.equal((await claim(spare)).status, 410);
  assert.equal((await download(link, ticket)).status, 410);
  assert.equal((await api("shares/" + file.id, { method: "POST", headers })).status, 404);
});

function gate(startWait, instantLinks = false) {
  const file = { id: "f", name: "a.txt", size: 1, kind: "file", expiresAt: Date.now() + 1e6 };
  const store = Object.assign(new EventEmitter(), { get: id => id === "f" ? file : undefined, settings: { instantLinks }, saveSettings: async () => {}, notifyFilesChanged() {} });
  const starts = [];
  const shares = createShares(store, (handle, lost, signal) => new Promise((resolve, reject) => {
    starts.push({ resolve, reject, signal });
  }), startWait);
  return { shares, starts, store };
}

test("a slow tunnel stays alive between requests and is never restarted", async t => {
  const { shares, starts } = gate(20);
  t.after(shares.close);
  for (let i = 0; i < 3; i++) await assert.rejects(shares.create("f"), { pending: true });
  assert.equal(starts.length, 1);
  assert.equal(starts[0].signal.aborted, false);
  // Ready while nobody is asking: the next request gets a link right away.
  starts[0].resolve({ origin: "https://a.trycloudflare.com" });
  await new Promise(setImmediate);
  await assert.rejects(shares.create("f", () => true), /cancelled/);
  assert.match((await shares.create("f")).url, /^https:\/\/a\.trycloudflare\.com\/#[\w-]{43}$/);
  assert.equal(starts.length, 1);
});

test("a tunnel failure between requests is reported once, then a retry starts over", async t => {
  const { shares, starts } = gate(20);
  t.after(shares.close);
  await assert.rejects(shares.create("f"), { pending: true });
  starts[0].reject(new Error("Tunnel stopped"));
  await new Promise(setImmediate);
  await assert.rejects(shares.create("f"), err => !err.pending);
  assert.equal(starts.length, 1);
  await assert.rejects(shares.create("f"), { pending: true });
  assert.equal(starts.length, 2);
  // A client that is waiting gets the failure itself and can retry at once.
  const waiting = shares.create("f");
  starts[1].reject(new Error("Tunnel stopped"));
  await assert.rejects(waiting, /Tunnel stopped/);
  await assert.rejects(shares.create("f"), { pending: true });
  assert.equal(starts.length, 3);
});

test("the first link turns instant links on, and a declined setting stays off", async t => {
  const on = gate(20, null);
  const off = gate(20, false);
  t.after(on.shares.close);
  t.after(off.shares.close);
  on.shares.refresh();
  off.shares.refresh();
  assert.equal(on.starts.length + off.starts.length, 0);
  await assert.rejects(on.shares.create("f"), { pending: true });
  await assert.rejects(off.shares.create("f"), { pending: true });
  assert.equal(on.store.settings.instantLinks, true);
  assert.equal(off.store.settings.instantLinks, false);
});

test("instant links connect at startup and stay connected without any link", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const { shares, starts, store } = gate(20, true);
  t.after(shares.close);
  const settle = () => new Promise(setImmediate);
  shares.refresh();
  assert.equal(starts.length, 1);
  // A failure in the background retries by itself.
  starts[0].reject(new Error("offline"));
  await settle();
  t.mock.timers.tick(5000);
  assert.equal(starts.length, 2);
  let state = "ok";
  starts[1].resolve({ origin: "https://a.trycloudflare.com", check: async () => state });
  await settle();
  for (let i = 0; i < 60; i++) { t.mock.timers.tick(60000); await settle(); }
  assert.equal(starts[1].signal.aborted, false);
  const { url } = await shares.create("f");
  assert.match(url, /^https:\/\/a\.trycloudflare/);
  // Offline keeps the address. Gone replaces it.
  state = "offline";
  for (let i = 0; i < 60; i++) { t.mock.timers.tick(60000); await settle(); }
  assert.equal(starts[1].signal.aborted, false);
  state = "gone";
  for (let i = 0; i < 12; i++) { t.mock.timers.tick(10000); await settle(); }
  assert.equal(starts[1].signal.aborted, true);
  assert.equal(starts.length, 3);
  // Turning the setting off lets the empty tunnel close.
  starts[2].resolve({ origin: "https://b.trycloudflare.com", check: async () => "ok" });
  await settle();
  store.settings.instantLinks = false;
  shares.refresh();
  t.mock.timers.tick(10 * 60000);
  await settle();
  assert.equal(starts[2].signal.aborted, true);
  t.mock.timers.tick(60 * 60000);
  assert.equal(starts.length, 3);
});

test("after waking up, a link is only created once its address answers", async t => {
  const { shares, starts } = gate(20, true);
  t.after(shares.close);
  let state = "ok";
  let checks = 0;
  shares.refresh();
  starts[0].resolve({ origin: "https://a.trycloudflare.com", check: async () => { checks++; return state; } });
  await new Promise(setImmediate);
  await shares.create("f");
  assert.equal(checks, 0);
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 200000);
  state = "ok";
  await shares.create("f");
  assert.equal(checks, 1);
  Date.now.mock.mockImplementation(() => now + 900000 + checks * 100);
  state = "gone";
  await assert.rejects(shares.create("f"), { pending: true });
  state = "offline";
  await assert.rejects(shares.create("f"), { pending: false });
});

test("the address is only saved while instant links are on", async t => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "wd-share-"));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  const saved = path.join(dataDir, "tunnel.json");
  await fs.writeFile(saved, "{}");
  const files = [];
  const store = Object.assign(new EventEmitter(), {
    dataDir, settings: { instantLinks: true }, saveSettings: async () => {}, notifyFilesChanged() {},
    get: id => ({ id, kind: "file", expiresAt: Date.now() + 1e6 }),
  });
  const shares = createShares(store, (handle, lost, signal, file) => { files.push(file); return new Promise(() => {}); }, 20);
  t.after(shares.close);
  shares.refresh();
  await fs.access(saved);
  store.settings.instantLinks = false;
  shares.refresh();
  await new Promise(resolve => setTimeout(resolve, 50));
  await assert.rejects(fs.access(saved));
  const other = createShares(store, (handle, lost, signal, file) => { files.push(file); return new Promise(() => {}); }, 20);
  t.after(other.close);
  await assert.rejects(other.create("f"), { pending: true });
  assert.deepEqual(files, [saved, undefined]);
});
