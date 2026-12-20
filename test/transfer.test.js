"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");

// The renderer is ESM under Vite, while the package and Node tests use CJS.
const source = readFileSync(require.resolve("../src/renderer/src/transfer.js"));
const engine = import("data:text/javascript;base64," + source.toString("base64"));
const origin = "https://example.test/drop/";
const file = { id: "abc", name: "test.mp4", size: 1024 * 1024 };
const quarter = file.size / 4;

function browser(t, { fetch, upload } = {}) {
  let saved;
  const requests = [];
  const globals = {
    window: {
      location: { href: origin },
      // Run backoff delays immediately. Leave idle watchdogs dormant.
      setTimeout: (callback, ms) => ms < 10_000 ? setTimeout(callback, 0) : null,
      clearTimeout,
    },
    document: { body: { appendChild() {} }, createElement: () => ({ click() {}, remove() {} }) },
    fetch: fetch || (() => { throw new Error("Unexpected fetch"); }),
    XMLHttpRequest: class {
      upload = {};
      headers = {};
      open() {}
      setRequestHeader(name, value) { this.headers[name] = value; }
      abort() { this.onabort(); }
      send(body) {
        const offset = Number(this.headers["X-WaterDrop-Chunk-Offset"]);
        requests.push([offset, body.size]);
        this.upload.onload();
        const reply = upload(offset, body);
        if (reply === null) return this.onerror();
        this.status = reply.status || 200;
        this.responseText = JSON.stringify(reply);
        this.onload();
      }
    },
  };
  for (const [key, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous);
      else delete globalThis[key];
    });
  }
  t.mock.method(URL, "createObjectURL", (blob) => {
    saved = blob;
    return "blob:test";
  });
  return { requests, saved: () => saved };
}

async function uploadFile(options) {
  const { parallelUpload } = await engine;
  return parallelUpload({ ...file, blob: new Blob([new Uint8Array(file.size)]), uploadUrl: origin, ...options });
}

test("large files keep short retries on narrow links and grow chunks on fast links", async () => {
  const { computeAdaptiveChunkSize, MAX_CHUNK_BYTES, MAX_FAST_CHUNK_BYTES } = await engine;
  const size = 4 * 1024 ** 3;
  const chunk = (isUpload, speedBps, allocatedCount = 4) => computeAdaptiveChunkSize({
    isUpload, speedBps, allocatedCount, remaining: size, totalSize: size, activeWorkers: 4, isParallel: true,
  });
  assert.equal(chunk(true, 0, 0), quarter);
  for (const upload of [false, true]) {
    assert.equal(chunk(upload, 64 * 1024), quarter);
    assert.equal(chunk(upload, 100 * 1024 ** 2), upload ? MAX_CHUNK_BYTES : MAX_FAST_CHUNK_BYTES);
  }
});

test("a conflicting range refreshes status and sends only the gaps", async (t) => {
  const { requests } = browser(t, {
    fetch: () => Response.json({ exists: true, totalSize: file.size, received: [[quarter / 2, file.size - quarter / 2]] }),
    upload: (offset, body) => {
      if (offset === 0 && body.size === quarter) return { status: 409 };
      if (offset === 0) return { files: [file] };
      return { ok: true };
    },
  });
  assert.deepEqual(await uploadFile(), file);
  assert.deepEqual(requests, [[0, quarter], [quarter, quarter], [0, quarter / 2]]);
});

test("resume polls finalization until commit without posting more chunks", async (t) => {
  let polls = 0;
  const { requests } = browser(t, {
    fetch: () => Response.json(++polls === 1
      ? { exists: true, finalizing: true, received: [[0, file.size]] }
      : { completed: true, file }),
  });
  assert.deepEqual(await uploadFile({ resume: true }), file);
  assert.equal(polls, 2);
  assert.deepEqual(requests, []);
});

test("an unavailable resume plan does not silently restart a large upload", async (t) => {
  const { requests } = browser(t, { fetch: () => new Response(null, { status: 503 }) });
  await assert.rejects(uploadFile({ resume: true }), /confirm upload status/);
  assert.deepEqual(requests, []);
});

test("partial range acknowledgments never clear the queue without a confirmed file", async (t) => {
  browser(t, {
    fetch: () => Response.json({ exists: true, received: [[0, quarter]] }),
    upload: () => ({ ok: true }),
  });
  await assert.rejects(uploadFile(), /confirm upload status/);
});

test("a lost response checks acknowledged ranges before resending payloads", async (t) => {
  let polls = 0;
  const { requests } = browser(t, {
    fetch: () => Response.json(++polls === 1
      ? { exists: true, received: [[0, quarter]] }
      : { completed: true, file }),
    upload: (offset) => offset === 0 ? null : { ok: true },
  });
  assert.deepEqual(await uploadFile(), file);
  assert.equal(requests.filter(([offset]) => offset === 0).length, 1);
  assert.equal(polls, 2);
});

test("download retries just the uncompressed suffix after a broken stream", async (t) => {
  const { parallelDownload } = await engine;
  const offsets = [];
  const { saved } = browser(t, {
    fetch: (url) => {
      const params = new URL(url).searchParams;
      offsets.push([Number(params.get("offset")), Number(params.get("length"))]);
      if (offsets.length > 1) return new Response("def");
      return new Response(new ReadableStream({
        start(controller) { controller.enqueue(new TextEncoder().encode("abc")); },
        pull(controller) { controller.error(new Error("Socket closed")); },
      }), { headers: { "X-WaterDrop-Uncompressed-Length": "6" } });
    },
  });
  await parallelDownload({ ...file, size: 6 }, [origin]);
  assert.deepEqual(offsets, [[0, 6], [3, 3]]);
  assert.equal(await saved().text(), "abcdef");
});

test("truncated gzip chunks retry in full before saving", async (t) => {
  const { parallelDownload } = await engine;
  const offsets = [];
  const { saved } = browser(t, {
    fetch: (url) => {
      offsets.push(new URL(url).searchParams.get("offset"));
      if (offsets.length > 1) return new Response("abcdef");
      return new Response("bad", { headers: { "X-WaterDrop-Compressed": "1" } });
    },
  });
  await parallelDownload({ ...file, size: 6 }, [origin]);
  assert.deepEqual(offsets, ["0", "0"]);
  assert.equal(await saved().text(), "abcdef");
});

test("range fallback rejects a mismatched Content-Range even at the correct length", async (t) => {
  const { parallelDownload } = await engine;
  const { saved } = browser(t, {
    fetch: (url) => url.includes("/chunk?")
      ? new Response(null, { status: 404 })
      : new Response("bad", { status: 206, headers: { "Content-Range": "bytes 1-3/4" } }),
  });
  await assert.rejects(parallelDownload({ ...file, size: 3 }, [origin]), /Unexpected download range/);
  assert.equal(saved(), undefined);
});

test("slow server acknowledgments keep uploads small despite immediate XHR progress", async (t) => {
  let now = 1_000;
  t.mock.method(Date, "now", () => now);
  const size = 16 * file.size;
  let received = 0;
  const { requests } = browser(t, {
    upload: (_, body) => {
      now += 20_000;
      received += body.size;
      return received === size ? { files: [{ ...file, size }] } : { ok: true };
    },
  });
  await uploadFile({ blob: new Blob([new Uint8Array(size)]) });
  assert.equal(requests.length, size / quarter);
  assert.ok(requests.every(([, length]) => length === quarter));
});

test("a failed download stops sibling streams before returning", async (t) => {
  const { parallelDownload } = await engine;
  let stopped = false;
  const { saved } = browser(t, {
    fetch: (url, { signal }) => {
      if (new URL(url).searchParams.get("offset") === "0") {
        return new Response(null, { status: 500 });
      }
      return new Promise((_, reject) => {
        signal.addEventListener("abort", () => {
          stopped = true;
          reject(signal.reason);
        });
      });
    },
  });
  await assert.rejects(parallelDownload(file, [origin]), /HTTP 500/);
  assert.equal(stopped, true);
  assert.equal(saved(), undefined);
});
