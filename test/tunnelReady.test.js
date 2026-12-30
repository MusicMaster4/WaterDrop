"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { waitForPage, checkPage } = require("../src/server/tunnelReady");

const origin = "https://example.trycloudflare.com";
const ready = () => new Response("WaterDrop", { headers: { "x-waterdrop-page": "1" } });

test("probe immediately when DNS is ready, without a fixed sleep or visit", async () => {
  const calls = [];
  await waitForPage(origin, new AbortController().signal, {
    record: async host => calls.push(host),
    request: async (url, opts) => {
      calls.push(url);
      assert.equal(opts.redirect, "error");
      return ready();
    },
    sleep: async () => assert.fail("Unexpected delay"),
  });
  assert.deepEqual(calls, ["example.trycloudflare.com", origin]);
});

test("blocked DNS hints fall back to HTTPS and retry until the real page is served", async () => {
  const delays = [];
  const attempts = [new Error("network"), new Response("", { status: 502 }), new Response("wrong page"), ready()];
  await waitForPage(origin, new AbortController().signal, {
    record: async () => { throw new Error("DNS blocked"); },
    request: async () => {
      const result = attempts.shift();
      if (result instanceof Error) throw result;
      return result;
    },
    sleep: async ms => { delays.push(ms); assert.ok(delays.length <= 4); },
  });
  assert.equal(attempts.length, 0);
  assert.deepEqual(delays.slice(1), [300, 600, 1200]);
});

test("stopping a tunnel cancels its readiness check", async () => {
  const controller = new AbortController();
  await assert.rejects(waitForPage(origin, controller.signal, {
    record: async () => { controller.abort(); },
    request: async () => assert.fail("Probe after cancellation"),
  }), { name: "AbortError" });
});

test("an address is only gone when Cloudflare says so, never because the PC is offline", async () => {
  const offline = async () => { throw new Error("network"); };
  const never = async () => assert.fail("Unexpected DNS query");
  assert.equal(await checkPage(origin, { request: async () => ready(), exists: never }), "ok");
  assert.equal(await checkPage(origin, { request: async () => new Response("", { status: 530 }), exists: never }), "gone");
  assert.equal(await checkPage(origin, { request: async () => new Response("other"), exists: never }), "gone");
  assert.equal(await checkPage(origin, { request: offline, exists: async () => false }), "gone");
  assert.equal(await checkPage(origin, { request: offline, exists: async () => true }), "offline");
  assert.equal(await checkPage(origin, { request: offline, exists: offline }), "offline");
});
