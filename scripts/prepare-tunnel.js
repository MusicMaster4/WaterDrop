"use strict";

// Pin both upstream assets so packaged builds never execute an unverified
// download or depend on a cloudflared installation in the user's PATH.
const fs = require("node:fs/promises");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { version, digest } = require("../src/server/tunnelBuild.json");
const dir = path.resolve(__dirname, "../build/tunnel");

async function asset(name, url, expected) {
  const dest = path.join(dir, name);
  const matches = bytes => createHash("sha256").update(bytes).digest("hex") === expected;
  if (matches(await fs.readFile(dest).catch(() => Buffer.alloc(0)))) return;
  const response = await fetch(url);
  if (!response.ok) throw new Error("Failed to fetch " + name + ": " + response.status);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (!matches(bytes)) throw new Error("Invalid digest for " + name);
  await fs.writeFile(dest, bytes);
}

async function prepare() {
  await fs.mkdir(dir, { recursive: true });
  await asset("cloudflared.exe", `https://github.com/cloudflare/cloudflared/releases/download/${version}/cloudflared-windows-amd64.exe`, digest);
  await asset("LICENSE", `https://raw.githubusercontent.com/cloudflare/cloudflared/${version}/LICENSE`,
    "58d1e17ffe5109a7ae296caafcadfdbe6a7d176f0bc4ab01e12a689b0499d8bd");
}

if (process.platform === "win32") prepare().catch(err => { console.error(err); process.exitCode = 1; });
