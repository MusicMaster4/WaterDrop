"use strict";

// Usage: node scripts/benchmark-transfer.js [--lan=500] [--disconnect=128,256] [MiB:Mbps:RTTms ...]
// Measures the real Android transfer engine on the desktop JVM and Node shelf.
// A single shared byte clock caps aggregate payload throughput across workers.
// This models bandwidth + request latency, not radio loss, Android storage or VPN CPU.
const { spawn } = require("node:child_process");
const fs = require("node:fs/promises");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { Transform, pipeline } = require("node:stream");
const { createDropServer } = require("../src/server/dropServer");

function sharedThrottle(mbps, onBytes) {
  let next = 0;
  return function throttle() {
    return new Transform({
      transform(data, _, cb) {
        onBytes?.(data.length);
        const now = performance.now();
        next = Math.max(next, now - 10) + (mbps ? data.length / (mbps * 125) : 0);
        if (next <= now) cb(null, data);
        else setTimeout(cb, next - now, null, data);
      },
    });
  };
}

async function shapedPort(server, mbps, rtt, proxies) {
  if (!mbps && !rtt) return server.port;
  const throttle = sharedThrottle(mbps);
  const proxy = http.createServer((req, res) => {
    const upstream = http.request({
      hostname: "127.0.0.1", port: server.port, path: req.url, method: req.method,
      headers: { ...req.headers, host: "127.0.0.1:" + server.port },
    }, (incoming) => {
      // A slow upload can time out on the client before the simulated link
      // drains its buffered bytes. Discard the late ACK without crashing.
      if (res.destroyed) return incoming.resume();
      res.writeHead(incoming.statusCode, incoming.headers);
      pipeline(incoming, throttle(), res, () => {});
    });
    upstream.on("error", () => res.destroy());
    setTimeout(() => {
      if (req.destroyed || upstream.destroyed) return upstream.destroy();
      pipeline(req, throttle(), upstream, () => {});
    }, rtt);
  });
  proxy.requestTimeout = 0;
  proxies.push(proxy);
  await new Promise((resolve, reject) => proxy.once("error", reject).listen(0, "127.0.0.1", resolve));
  return proxy.address().port;
}

// Exercise real TLS and ticket renewal over a second loopback link. Substitute
// the source address only inside this isolated fixture for the LAN peer check.
async function localFixture(server, root, proxies, mbps, faults) {
  const host = "pc.bench.ts.net";
  const identity = await require("selfsigned").generate([{ name: "commonName", value: host }], {
    extensions: [{ name: "subjectAltName", altNames: [{ type: 2, value: host }] }],
  });
  const cert = path.join(root, "fixture.crt");
  await fs.writeFile(cert, identity.cert);
  const port = await server.startHttps({ cert: identity.cert, key: identity.private, poolSize: 1, preferredPort: 48500 });
  const lan = server.store.lanTransfers;
  const allows = lan.allows.bind(lan);
  lan.allows = (req, ip) => allows(req, ip === "127.0.0.1" ? "192.168.1.10" : ip);
  const issue = lan.issue.bind(lan);
  lan.issue = (id, direction) => issue(id, direction, { fixture: [{ address: "192.168.1.1" }] });
  const sockets = new Set();
  let bytes = 0;
  const throttle = sharedThrottle(mbps, (n) => {
    bytes += n;
    if (faults.length && bytes >= faults[0] * 1024 * 1024) {
      console.log("Simulating a disconnect after", faults.shift(), "MiB");
      for (const socket of sockets) socket.destroy();
    }
  });
  const net = require("node:net");
  const relay = net.createServer((inbound) => {
    sockets.add(inbound);
    inbound.on("close", () => sockets.delete(inbound));
    const outbound = net.connect(port, "127.0.0.1");
    pipeline(inbound, throttle(), outbound, () => {});
    pipeline(outbound, throttle(), inbound, () => {});
  });
  await new Promise((resolve, reject) => relay.once("error", reject).listen(0, "127.0.0.1", resolve));
  lan.identity.port = relay.address().port;
  proxies.push(relay);
  return { cert, bytes: () => bytes };
}

async function run() {
  const args = process.argv.slice(2);
  const local = /^--lan=([1-9]\d*)$/.exec(args[0]);
  if (local) args.shift();
  const faults = local && /^--disconnect=(\d+(?:,\d+)*)$/.exec(args[0]);
  if (faults) args.shift();
  const disconnects = faults ? faults[1].split(",").map(Number) : [];
  if (!args.length) args.push("256:0:0", "128:80:30");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "waterdrop-bench-"));
  const results = path.resolve("output", "transfer-" + Date.now() + ".csv");
  await fs.mkdir(path.dirname(results), { recursive: true });
  await fs.writeFile(results, "profile,MiB,direction,seconds,MBps,peakWorkers\n");
  console.log(results);
  const server = await createDropServer({
    dataDir: path.join(root, "data"), defaultDownloadDir: root, rendererDir: root, port: 48331,
    bindHost: "127.0.0.1",
  });
  const proxies = [];
  try {
    const lan = local && await localFixture(server, root, proxies, Number(local[1]), disconnects);
    const plan = [];
    for (const arg of args) {
      if (!/^\d+:\d+(?:\.\d+)?:\d+$/.test(arg)) throw Error("Expected MiB:Mbps:RTTms");
      const [size, mbps, rtt] = arg.split(":").map(Number);
      const port = await shapedPort(server, mbps, rtt, proxies);
      const label = mbps + "Mbps-" + rtt + "ms" + (local ? "-lan" + local[1] : "");
      plan.push([port, size, label].join(":"));
    }
    const win = process.platform === "win32";
    const gradleArgs = [
      ":app:testDebugUnitTest", "--tests", "dev.jubarte.waterdrop.TransferBenchmarkTest",
      "--console=plain", "-PbenchRun=" + Date.now(),
    ];
    const child = spawn(win ? "cmd.exe" : "./gradlew",
      win ? ["/d", "/c", "gradlew.bat", ...gradleArgs] : gradleArgs, {
      cwd: path.resolve("android"), stdio: "inherit",
      env: { ...process.env, WATERDROP_BENCH_CERT: lan?.cert || "", WATERDROP_BENCH_PLAN: plan.join(","), WATERDROP_BENCH_RESULTS: results },
    });
    await new Promise((resolve, reject) => {
      child.on("error", reject);
      child.on("exit", (code) => code === 0 ? resolve() : reject(Error("Gradle exited " + code)));
    });
    const csv = await fs.readFile(results, "utf8");
    console.log(csv);
    if (lan) {
      console.log("Total bytes on simulated TLS link:", lan.bytes());
      if (lan.bytes() < 1024 * 1024 || disconnects.length) throw Error("Local profile did not run in full");
    }
    if (csv.trim().split("\n").length !== 1 + args.length * 2) throw Error("Incomplete benchmark");
  } finally {
    for (const proxy of proxies) proxy.close();
    await server.close();
    await fs.rm(root, { recursive: true, force: true });
  }
}

run().catch((err) => { console.error(err); process.exitCode = 1; });
