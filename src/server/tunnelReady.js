"use strict";

const { Resolver } = require("node:dns").promises;
const { setTimeout: delay } = require("node:timers/promises");

// The provider can take many minutes to publish a new hostname. Restarting
// the tunnel gets another hostname and starts that wait over, so be patient.
const PUBLISH_LIMIT = 30 * 60000;

// Ask the provider's authoritative nameservers for a readiness hint only.
// Asking a recursive resolver before publication can cache NXDOMAIN for
// a minute. Never connect to an address returned by the hint: the actual
// HTTPS request still uses the system resolver and full TLS validation.
async function findAuthority(local, authority) {
  const servers = await local.resolveNs("trycloudflare.com");
  const name = servers.find(ns => /^[a-z0-9-]+\.ns\.cloudflare\.com$/i.test(ns));
  if (!name) throw new Error("Unknown DNS provider");
  authority.setServers(await local.resolve4(name));
}

async function waitForRecord(host, signal) {
  const local = new Resolver({ tries: 1, timeout: 1500 });
  const authority = new Resolver({ tries: 1, timeout: 1500 });
  const cancel = () => { local.cancel(); authority.cancel(); };
  signal.throwIfAborted();
  signal.addEventListener("abort", cancel, { once: true });
  try {
    await findAuthority(local, authority);
    let failures = 0;
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      try {
        if ((await authority.resolve4(host)).length) return;
        failures = 0;
      } catch (err) {
        // Tolerate a lost packet, but give up on networks that block DNS.
        if (err.code === "ENOTFOUND" || err.code === "ENODATA") failures = 0;
        else if (++failures === 4) throw err;
      }
      await delay(Math.min(350 * (attempt + 1), 4000), null, { signal });
    }
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

async function waitForPage(origin, signal, { record = waitForRecord, request = fetch, sleep = delay, limit = PUBLISH_LIMIT } = {}) {
  const start = Date.now();
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(limit)]);
  try {
    await record(new URL(origin).hostname, deadline);
  } catch {
    deadline.throwIfAborted();
    // Some networks block direct DNS queries. Give the record time to
    // propagate before falling back to the system resolver on those networks.
    await sleep(Math.max(0, 13000 - (Date.now() - start)), null, { signal: deadline });
  }

  // Probe only the empty page. No link secret or visit is involved.
  for (let attempt = 0; ; attempt++) {
    deadline.throwIfAborted();
    const response = await request(origin, {
      redirect: "error", signal: AbortSignal.any([deadline, AbortSignal.timeout(4000)]),
    }).catch(() => null);
    await response?.body?.cancel().catch(() => {});
    if (response?.ok && response.headers.get("x-waterdrop-page") === "1") return;
    await sleep(Math.min(300 * 2 ** attempt, 3000), null, { signal: deadline });
  }
}

async function recordExists(host) {
  const local = new Resolver({ tries: 1, timeout: 1500 });
  const authority = new Resolver({ tries: 1, timeout: 1500 });
  await findAuthority(local, authority);
  try {
    return (await authority.resolve4(host)).length > 0;
  } catch (err) {
    if (err.code === "ENOTFOUND") return false;
    throw err;
  }
}

// "gone" means Cloudflare answered and the address does not lead here.
// "offline" says nothing about the address, which may still recover.
async function checkPage(origin, { exists = recordExists, request = fetch } = {}) {
  try {
    const response = await request(origin, { redirect: "error", signal: AbortSignal.timeout(4000) });
    await response.body?.cancel().catch(() => {});
    return response.ok && response.headers.get("x-waterdrop-page") === "1" ? "ok" : "gone";
  } catch {
    return await exists(new URL(origin).hostname).catch(() => true) ? "offline" : "gone";
  }
}

module.exports = { waitForPage, checkPage };
