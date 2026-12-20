"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { randomUUID } = require("node:crypto");
const { LanTransfers } = require("../src/server/lanTransfer");

test("local transfer grants require TLS, the correct host, file, direction and a fresh ticket", async () => {
  const lan = new LanTransfers();
  const id = randomUUID();
  const host = "desktop.test.ts.net";
  const net = { wifi: [{ address: "192.168.0.1" }, { address: "100.70.1.10" }, { address: "8.8.8.8" }] };
  assert.equal(lan.issue(id, "download", net), null);
  const { cert } = await require("selfsigned").generate([{ name: "commonName", value: host }], {
    extensions: [{ name: "subjectAltName", altNames: [{ type: 2, value: host }] }],
  });
  lan.configure(cert, 4433);
  const ticket = lan.issue(id, "download", net);
  assert.deepEqual(ticket.addresses, ["192.168.0.1"]);
  assert.match(ticket.pin, /^sha256\/.{44}$/);
  const headers = { host: host + ":4433", "x-waterdrop-ticket": ticket.token };
  const req = { method: "GET", url: "/drop/api/files/" + id + "/chunk?offset=0&length=3",
    headers, socket: { encrypted: true } };
  const allow = (changes = {}, addr = "192.168.0.2") => lan.allows({ ...req, ...changes }, addr);
  assert.ok(allow());
  assert.ok(!allow({}, "203.0.113.1"));
  assert.ok(!allow({ socket: {} }));
  assert.ok(!allow({ headers: { ...headers, origin: "https://other.example" } }));
  assert.ok(!allow({ headers: { ...headers, host: "other.test.ts.net:4433" } }));
  assert.ok(!allow({ headers: { ...headers, "x-waterdrop-ticket": "wrong" } }));
  assert.ok(!allow({ url: req.url.replace(id, randomUUID()) }));
  assert.ok(!allow({ url: "/drop/api/files" }));
  assert.ok(!allow({ method: "DELETE" }));
  assert.ok(allow({ method: "HEAD", url: "/drop/api/ping" }));
  const upload = { method: "POST", url: "/drop/api/files/raw", headers: {
    ...headers, "x-waterdrop-upload-id": id, "x-waterdrop-chunk-offset": "0", "x-waterdrop-total-size": "3",
  } };
  assert.ok(!allow(upload));
  upload.headers["x-waterdrop-ticket"] = lan.issue(id, "upload", net).token;
  assert.ok(allow(upload));
  upload.headers["x-waterdrop-upload-id"] = randomUUID();
  assert.ok(!allow(upload));
  lan.grants.get(ticket.token).expires = 0;
  assert.ok(!allow());
});
