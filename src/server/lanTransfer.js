"use strict";

const { randomBytes, X509Certificate, createHash } = require("node:crypto");
const { isIPv4 } = require("node:net");
const os = require("node:os");

function isPrivateV4(ip) {
  if (!isIPv4(ip)) return false;
  const [a, b] = ip.split(".").map(Number);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

// A paired native client can move chunks over local TLS. No browsing, management,
// raw HTTP or long-lived credentials on the LAN. Each grant requires a fresh
// request on the existing private control plane at least every two minutes.
class LanTransfers {
  constructor() {
    this.grants = new Map();
    this.identity = null;
  }

  configure(cert, port) {
    const leaf = new X509Certificate(cert);
    const host = leaf.subjectAltName?.split(", ")
      .find((value) => /^DNS:[a-z0-9-]+\.[a-z0-9-]+\.ts\.net$/i.test(value))?.slice(4).toLowerCase();
    const key = leaf.publicKey.export({ type: "spki", format: "der" });
    this.identity = host ? {
      host, port, pin: "sha256/" + createHash("sha256").update(key).digest("base64"),
    } : null;
    this.grants.clear();
  }

  issue(id, direction, interfaces = os.networkInterfaces()) {
    if (!this.identity || !["download", "upload"].includes(direction)) return null;
    const addresses = Object.values(interfaces).flat()
      .filter((nic) => nic && !nic.internal && isPrivateV4(nic.address))
      .map((nic) => nic.address);
    if (!addresses.length) return null;
    const now = Date.now();
    for (const [key, entry] of this.grants) {
      if (entry.expires <= now || this.grants.size >= 256) this.grants.delete(key);
      else break;
    }
    const token = randomBytes(32).toString("hex");
    this.grants.set(token, { id, direction, expires: now + 120_000 });
    return { ...this.identity, addresses, token };
  }

  allows(req, ip) {
    if (!this.identity || !req.socket.encrypted || !isPrivateV4(ip) || req.headers.origin ||
        req.headers.host !== this.identity.host + (this.identity.port === 443 ? "" : ":" + this.identity.port)) return false;
    const grant = this.grants.get(req.headers["x-waterdrop-ticket"]);
    if (!grant || grant.expires <= Date.now()) return false;
    if (req.method === "HEAD" && req.url === "/drop/api/ping") return true;
    if (grant.direction === "download") {
      return req.method === "GET" && req.url.startsWith("/drop/api/files/" + grant.id + "/chunk?");
    }
    return req.method === "POST" && req.url === "/drop/api/files/raw" &&
      req.headers["x-waterdrop-upload-id"] === grant.id &&
      /^\d+$/.test(req.headers["x-waterdrop-chunk-offset"]) &&
      /^\d+$/.test(req.headers["x-waterdrop-total-size"]);
  }
}

module.exports = { LanTransfers, isPrivateV4 };
