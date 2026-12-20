// High-speed adaptive multi-connection transfer engine.
//
// Combines four complementary speedups so both uploads and downloads run near
// wire speed across fast LANs AND poor/high-latency/lossy mobile links:
//   1. Multi-origin parallel HTTP/1.1 TCP pools (6 connections per direct HTTPS
//      origin -> up to 16 independent TCP streams across 3 ports, or 8 pipelined
//      HTTP/2 streams on Tailscale Serve to bypass per-stream flow windows).
//   2. Adaptive chunks sized from observed throughput, including server ACKs
//      on uploads. Small initial requests limit retry cost on narrow links.
//   3. Transparent fast gzip compression for compressible files (probed in <1ms;
//      already-compressed media/archives bypass compression with zero CPU cost).
//   4. Streaming byte-level progress (`ReadableStream` reader on download, XHR
//      upload progress on upload), per-chunk automatic retry, direct->fallback
//      failover, and server-assisted resume on retries.

export const MIN_CHUNK_BYTES = 256 * 1024;
export const LARGE_FILE_MIN_CHUNK_BYTES = 2 * 1024 * 1024;
export const HUGE_FILE_MIN_CHUNK_BYTES = 3 * 1024 * 1024;
export const INITIAL_SMALL_CHUNK_BYTES = 512 * 1024;
export const INITIAL_LARGE_CHUNK_BYTES = 2 * 1024 * 1024;
export const DOWNLOAD_CHUNK_SIZE = 4 * 1024 * 1024;
export const UPLOAD_CHUNK_SIZE = 4 * 1024 * 1024;
export const MAX_CHUNK_BYTES = 16 * 1024 * 1024;
export const MAX_FAST_CHUNK_BYTES = 24 * 1024 * 1024;
export const PER_ORIGIN_CONNECTIONS = 6;
export const INITIAL_PARALLEL_WORKERS = 4;
export const MAX_PARALLEL_DOWNLOADS = 16;
export const MAX_PARALLEL_UPLOADS = 16;
export const SERVE_PARALLEL_STREAMS = 8;

// Start multi-connection acceleration at 1 MB so photos, PDFs, audio, and
// videos all benefit immediately instead of waiting for 8–12 MB.
export const DOWNLOAD_PARALLEL_MIN_BYTES = 1 * 1024 * 1024;
export const UPLOAD_PARALLEL_MIN_BYTES = 1 * 1024 * 1024;
export const COMPRESS_MIN_BYTES = 32 * 1024;
export const COMPRESS_PROBE_BYTES = 64 * 1024;

const RETRY_DELAYS_MS = [250, 600, 1400, 2800];
const PROGRESS_THROTTLE_MS = 80;
// Once a download starts, only time out when the stream stops progressing.
const CHUNK_IDLE_TIMEOUT_MS = 12 * 1000;
const DOWNLOAD_RESPONSE_TIMEOUT_MS = 30 * 1000;
const UPLOAD_RESPONSE_TIMEOUT_MS = 90 * 1000;

const INCOMPRESSIBLE_EXT_RE =
  /\.(?:jpe?g|png|gif|webp|avif|heic|heif|jxl|mp4|m4v|mov|mkv|webm|avi|flv|3gp|m2ts|mp3|aac|m4a|ogg|opus|flac|wma|zip|rar|7z|gz|tgz|bz2|xz|zst|lz4|br|apk|ipa|jar|war|docx|xlsx|pptx|odt|ods|odp|epub|woff2?|deb|rpm|cab|dmg|pkg)$/i;

export function getDownloadParallelMaxBytes() {
  if (typeof navigator === "undefined") return 512 * 1024 * 1024;
  const ua = navigator.userAgent || "";
  const isMobile = /Android|iPhone|iPad|iPod|Mobile/i.test(ua);
  const mem = Number(navigator.deviceMemory || 0);
  if (!isMobile && mem >= 8) return 1024 * 1024 * 1024;
  return 512 * 1024 * 1024;
}

export const DOWNLOAD_PARALLEL_MAX_BYTES = 512 * 1024 * 1024;

// iOS Safari's handling of programmatic Blob downloads is unreliable (it often
// opens the file inline instead of saving), so there we keep the native <a
// download> path untouched. Upload acceleration is unaffected and stays on.
export function looksLikeIos() {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent || "";
  const platform = navigator.platform || "";
  const iOsUa = /iPad|iPhone|iPod/.test(ua);
  const iPadOs = platform === "MacIntel" && Number(navigator.maxTouchPoints || 0) > 1;
  return iOsUa || iPadOs;
}

export function canParallelDownload(file) {
  const size = Number(file?.size || 0);
  return (
    typeof fetch === "function" &&
    typeof Blob === "function" &&
    typeof URL !== "undefined" &&
    typeof URL.createObjectURL === "function" &&
    typeof document !== "undefined" &&
    "download" in document.createElement("a") &&
    !looksLikeIos() &&
    size > 0 &&
    size <= getDownloadParallelMaxBytes()
  );
}

export function canParallelUpload(recordOrFile) {
  const blob = recordOrFile?.blob || recordOrFile;
  const size = Number(recordOrFile?.size || blob?.size || 0);
  return (
    typeof fetch === "function" &&
    typeof AbortController === "function" &&
    typeof XMLHttpRequest === "function" &&
    blob &&
    typeof blob.slice === "function" &&
    size >= UPLOAD_PARALLEL_MIN_BYTES
  );
}

export function isLikelyIncompressible(name, mimeType) {
  if (INCOMPRESSIBLE_EXT_RE.test(String(name || ""))) return true;
  const mimeLower = String(mimeType || "").toLowerCase();
  if (mimeLower.startsWith("video/")) return true;
  if (
    mimeLower.startsWith("image/") &&
    !/(?:svg|bmp|tiff|x-icon|vnd\.microsoft\.icon|x-portable)/.test(mimeLower)
  ) {
    return true;
  }
  if (
    mimeLower.startsWith("audio/") &&
    !/(?:wav|wave|aiff|pcm|basic)/.test(mimeLower)
  ) {
    return true;
  }
  return false;
}

export function createSpeedTracker() {
  const samples = [];
  let smoothedBps = 0;

  return {
    update(loadedBytes, now = Date.now()) {
      const bytes = Math.max(0, Number(loadedBytes || 0));
      samples.push({ at: now, bytes });
      const cutoff = now - 2500;
      while (samples.length > 2 && samples[0].at < cutoff) {
        samples.shift();
      }
      const first = samples[0];
      const dtMs = now - first.at;
      if (dtMs >= 160 && bytes > first.bytes) {
        const windowBps = ((bytes - first.bytes) / dtMs) * 1000;
        smoothedBps = smoothedBps > 0 ? smoothedBps * 0.45 + windowBps * 0.55 : windowBps;
      }
      return smoothedBps;
    },
    getSpeed() {
      return smoothedBps;
    },
    getEta(loadedBytes, totalBytes) {
      if (smoothedBps <= 0 || !totalBytes || loadedBytes >= totalBytes) return 0;
      return Math.max(1, Math.ceil((totalBytes - loadedBytes) / smoothedBps));
    },
  };
}

function canUseCompressionStream() {
  return typeof CompressionStream === "function" && typeof Response === "function";
}

async function compressBlobGzip(blob) {
  const stream = blob.stream().pipeThrough(new CompressionStream("gzip"));
  return new Response(stream).blob();
}

async function probeCompressible(blob, name, mimeType) {
  if (!canUseCompressionStream()) return false;
  if (!blob || blob.size < COMPRESS_MIN_BYTES) return false;
  if (isLikelyIncompressible(name, mimeType)) return false;
  try {
    const sampleSize = Math.min(blob.size, COMPRESS_PROBE_BYTES);
    const sample = blob.slice(0, sampleSize);
    const compressed = await compressBlobGzip(sample);
    return compressed.size < sampleSize * 0.9;
  } catch {
    return false;
  }
}

function roundToStep(value, step) {
  return Math.max(step, Math.round(value / step) * step);
}

export function createAdaptiveConcurrency({
  initialWorkers,
  maxWorkers,
  minEvalMs = 450,
  maxWaitMs = 1500,
  now = Date.now(),
}) {
  let phase = maxWorkers > initialWorkers ? "baseline" : "settled";
  let targetWorkers = initialWorkers;
  let bestWorkers = initialWorkers;
  let bestBps = 0;
  let phaseStartMs = now;
  let phaseStartBytes = 0;
  let phaseChunks = 0;
  let phaseErrors = 0;

  return {
    getTarget() {
      return targetWorkers;
    },
    onError(totalBytes = 0, atMs = Date.now()) {
      phaseErrors += 1;
      if (phase === "probing") {
        targetWorkers = bestWorkers;
        phase = "settled";
        phaseStartMs = atMs;
        phaseStartBytes = totalBytes;
      }
      return targetWorkers;
    },
    onChunkComplete(totalBytes, atMs = Date.now()) {
      if (phase === "settled") return targetWorkers;
      phaseChunks += 1;
      const elapsedMs = atMs - phaseStartMs;
      if (elapsedMs < minEvalMs) return targetWorkers;
      if (phaseChunks < 2 && elapsedMs < maxWaitMs) return targetWorkers;

      const windowBytes = Math.max(0, totalBytes - phaseStartBytes);
      const windowBps = (windowBytes / elapsedMs) * 1000;
      const step = windowBps >= 25 * 1024 * 1024 ? 4 : 2;

      if (phase === "baseline") {
        bestBps = windowBps;
        bestWorkers = targetWorkers;
        if (phaseErrors === 0 && targetWorkers < maxWorkers) {
          targetWorkers = Math.min(maxWorkers, targetWorkers + step);
          phase = "probing";
        } else {
          phase = "settled";
        }
      } else if (phase === "probing") {
        if (phaseErrors === 0 && windowBps >= bestBps * 1.1 && targetWorkers < maxWorkers) {
          bestBps = windowBps;
          bestWorkers = targetWorkers;
          targetWorkers = Math.min(maxWorkers, targetWorkers + step);
        } else if (phaseErrors === 0 && windowBps >= bestBps * 1.04) {
          bestBps = windowBps;
          bestWorkers = targetWorkers;
          phase = "settled";
        } else {
          targetWorkers = bestWorkers;
          phase = "settled";
        }
      }
      phaseStartMs = atMs;
      phaseStartBytes = totalBytes;
      phaseChunks = 0;
      phaseErrors = 0;
      return targetWorkers;
    },
  };
}

export function computeAdaptiveChunkSize({
  remaining,
  totalSize,
  allocatedCount,
  activeWorkers,
  speedBps,
  isParallel,
  isUpload = false,
}) {
  if (!isParallel) return remaining;

  // XHR may queue an entire request before the first byte is acknowledged.
  if (isUpload && (allocatedCount < activeWorkers || speedBps <= 0)) {
    return Math.min(remaining, MIN_CHUNK_BYTES);
  }

  const initialChunk =
    totalSize <= 12 * 1024 * 1024
      ? INITIAL_SMALL_CHUNK_BYTES
      : totalSize <= 32 * 1024 * 1024
        ? 1024 * 1024
        : INITIAL_LARGE_CHUNK_BYTES;

  // First wave uses nimble chunks to establish baseline throughput/RTT while
  // live stream progress ticks smoothly on every network packet.
  if (allocatedCount < activeWorkers || speedBps <= 0) {
    const evenInitial = Math.max(
      MIN_CHUNK_BYTES,
      roundToStep(Math.ceil(totalSize / Math.max(2, activeWorkers * 2)), 64 * 1024)
    );
    return Math.min(remaining, Math.min(initialChunk, evenInitial));
  }

  const minFloor =
    totalSize >= 64 * 1024 * 1024
      ? HUGE_FILE_MIN_CHUNK_BYTES
      : totalSize >= 16 * 1024 * 1024
        ? LARGE_FILE_MIN_CHUNK_BYTES
        : MIN_CHUNK_BYTES;
  const maxAllowed = isUpload ? MAX_CHUNK_BYTES : MAX_FAST_CHUNK_BYTES;
  const targetSeconds = isUpload ? 4.0 : 5.5;
  const perWorkerBps = speedBps / Math.max(1, activeWorkers);
  let target = roundToStep(perWorkerBps * targetSeconds, MIN_CHUNK_BYTES);
  // Keep the large-file floor on fast links, but limit it to roughly ten
  // seconds of work per connection when bandwidth is scarce.
  const retryBudget = roundToStep(perWorkerBps * 10, MIN_CHUNK_BYTES);
  target = Math.max(Math.min(minFloor, retryBudget), Math.min(maxAllowed, target));

  // Split the tail evenly across active workers so nobody gets stuck waiting on
  // one huge final chunk while all other connections sit idle.
  if (remaining <= target * activeWorkers) {
    const split = roundToStep(Math.ceil(remaining / Math.max(1, activeWorkers)), 64 * 1024);
    target = Math.max(MIN_CHUNK_BYTES, Math.min(target, split));
  }

  return Math.min(remaining, target);
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }
    const timer = window.setTimeout(() => {
      signal?.removeEventListener?.("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      window.clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    signal?.addEventListener?.("abort", onAbort, { once: true });
  });
}

// Observe new workers immediately, including those spawned during ramp-up.
// A failed transfer must stop all requests before a resume can take its place.
async function runWorkers(initialWorkers, signal, runWorker) {
  if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
  const controller = new AbortController();
  const abort = () => controller.abort();
  const workers = [];
  let failure;
  const spawn = () => {
    const workerId = workers.length;
    workers.push(runWorker(workerId, controller.signal, spawn).catch((err) => {
      failure ??= err;
      abort();
    }));
  };
  signal?.addEventListener("abort", abort, { once: true });
  try {
    for (let i = 0; i < initialWorkers; i += 1) spawn();
    for (const worker of workers) await worker;
    if (failure) throw failure;
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
  } finally {
    signal?.removeEventListener("abort", abort);
  }
}

function normalizeOriginList(urls, fallbackUrl) {
  const list = Array.isArray(urls) ? urls.filter(Boolean) : urls ? [urls] : [];
  if (!list.length && fallbackUrl) list.push(fallbackUrl);
  return Array.from(new Set(list));
}

function buildChunkDownloadUrl(baseOrDownloadUrl, fileId, start, length) {
  // If passed a base URL ending in `/drop/` or `/`, build the fast chunk URL.
  // If passed a full `/api/files/:id/download` URL, rewrite the trailing segment.
  const raw = String(baseOrDownloadUrl || "");
  let chunkUrl;
  if (/\/api\/files\/[^/]+\/download(?:[?#].*)?$/.test(raw)) {
    chunkUrl = new URL(raw.replace(/\/download(?:[?#].*)?$/, "/chunk"), window.location.href);
  } else {
    chunkUrl = new URL(`api/files/${fileId}/chunk`, raw || window.location.href);
  }
  chunkUrl.searchParams.set("offset", String(start));
  chunkUrl.searchParams.set("length", String(length));
  return chunkUrl.toString();
}

function buildRangeDownloadUrl(baseOrDownloadUrl, fileId) {
  const raw = String(baseOrDownloadUrl || "");
  if (/\/api\/files\/[^/]+\/download(?:[?#].*)?$/.test(raw)) return raw;
  return new URL(`api/files/${fileId}/download`, raw || window.location.href).toString();
}

function buildUploadEndpoint(baseOrUploadUrl) {
  const raw = String(baseOrUploadUrl || "");
  if (/\/api\/files\/raw(?:[?#].*)?$/.test(raw)) return raw;
  return new URL("api/files/raw", raw || window.location.href).toString();
}

function buildUploadStatusEndpoint(baseOrUploadUrl, id) {
  const raw = String(baseOrUploadUrl || "");
  if (/\/api\/files\/raw(?:[?#].*)?$/.test(raw)) {
    return raw.replace(/\/api\/files\/raw(?:[?#].*)?$/, `/api/uploads/${id}/status`);
  }
  return new URL(`api/uploads/${id}/status`, raw || window.location.href).toString();
}

// Download one file with adaptive multi-origin parallelism, streaming byte-level
// progress (via ReadableStream reader — never stuck at 1% waiting on an 8 MB
// chunk!), transparent fast gzip compression on compressible files, per-chunk
// retries, and automatic failover from direct HTTPS back to page origin.
export async function parallelDownload(
  file,
  downloadUrls,
  { fallbackUrl = "", isDirect = false, onProgress, signal } = {}
) {
  const size = Number(file.size || 0);
  if (size <= 0) {
    saveBlob(new Blob([], { type: file.mimeType || "application/octet-stream" }), file.name || "download");
    return { compressed: false, parallelCount: 1 };
  }

  const primaryOrigins = normalizeOriginList(downloadUrls, fallbackUrl);
  const healthyDirect = isDirect ? [...primaryOrigins] : [];
  const fallbackOrigin = fallbackUrl || primaryOrigins[0];

  const isMultiChunk = size >= DOWNLOAD_PARALLEL_MIN_BYTES;
  const maxWorkers = !isMultiChunk
    ? 1
    : isDirect
      ? Math.min(MAX_PARALLEL_DOWNLOADS, healthyDirect.length * PER_ORIGIN_CONNECTIONS)
      : SERVE_PARALLEL_STREAMS;
  const initialWorkers = !isMultiChunk
    ? 1
    : size < 4 * 1024 * 1024
      ? Math.min(maxWorkers, 2)
      : Math.min(maxWorkers, INITIAL_PARALLEL_WORKERS);

  const speedTracker = createSpeedTracker();
  const concurrency = createAdaptiveConcurrency({ initialWorkers, maxWorkers });
  const parts = [];
  let cursor = 0;
  let allocatedSeq = 0;
  let receivedBytes = 0;
  let compressed = false;
  let useChunkEndpoint = true;
  let activeWorkerCount = 0;
  let peakWorkerCount = initialWorkers;
  let lastEmitAt = 0;

  const emitProgress = (force = false) => {
    const now = Date.now();
    if (!force && now - lastEmitAt < PROGRESS_THROTTLE_MS) return;
    lastEmitAt = now;
    const speedBps = speedTracker.update(receivedBytes, now);
    const percent = size > 0 ? Math.min(99.9, (receivedBytes / size) * 100) : 0;
    onProgress?.({
      loadedBytes: receivedBytes,
      totalBytes: size,
      percent,
      speedBps,
      etaSeconds: speedTracker.getEta(receivedBytes, size),
      compressed,
      parallelCount: Math.max(1, activeWorkerCount),
    });
  };

  const pickOrigin = (workerId, attempt) => {
    if (healthyDirect.length > 0 && attempt < 2) {
      return {
        origin: healthyDirect[(workerId + attempt) % healthyDirect.length],
        direct: true,
      };
    }
    return { origin: fallbackOrigin, direct: false };
  };

  const allocateTask = () => {
    if (cursor >= size) return null;
    const remaining = size - cursor;
    const length = computeAdaptiveChunkSize({
      remaining,
      totalSize: size,
      allocatedCount: allocatedSeq,
      activeWorkers: Math.max(1, activeWorkerCount),
      speedBps: speedTracker.getSpeed(),
      isParallel: isMultiChunk,
      isUpload: false,
    });
    const task = {
      seq: allocatedSeq++,
      pieces: [],
      saved: 0,
      start: cursor,
      end: cursor + length,
    };
    cursor += length;
    return task;
  };

  const fetchTaskOnce = async (task, origin, signal) => {
    const start = task.start + task.saved;
    const expected = task.end - start;
    const controller = new AbortController();
    let timedOut = false;
    const onParentAbort = () => controller.abort();
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    signal?.addEventListener?.("abort", onParentAbort, { once: true });

    let stallTimer = null;
    const resetStallTimer = (timeoutMs = CHUNK_IDLE_TIMEOUT_MS) => {
      if (stallTimer) window.clearTimeout(stallTimer);
      stallTimer = window.setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs);
    };
    resetStallTimer(DOWNLOAD_RESPONSE_TIMEOUT_MS);

    const pieces = [];
    let chunkReceived = 0;
    let canKeepPrefix = false;
    const append = (value) => {
      if (!value?.byteLength) return;
      if (chunkReceived + value.byteLength > expected) {
        canKeepPrefix = false;
        throw new Error("Oversized download chunk");
      }
      resetStallTimer();
      pieces.push(value);
      chunkReceived += value.byteLength;
      receivedBytes += value.byteLength;
      emitProgress();
    };
    try {
      const headers = {};
      if (task.seq !== 0) headers["X-WaterDrop-No-Count"] = "1";

      let response;
      if (useChunkEndpoint) {
        const url = buildChunkDownloadUrl(origin, file.id, start, expected);
        response = await fetch(url, { headers, signal: controller.signal, cache: "no-store" });
        if (response.status === 404) {
          useChunkEndpoint = false;
          response.body?.cancel().catch(() => {});
          response = null;
        }
      }
      if (!response) {
        headers.Range = `bytes=${start}-${task.end - 1}`;
        const url = buildRangeDownloadUrl(origin, file.id);
        response = await fetch(url, { headers, signal: controller.signal, cache: "no-store" });
        if (response.status === 206) {
          if (response.headers.get("Content-Range") !== `bytes ${start}-${task.end - 1}/${size}`) {
            throw new Error("Unexpected download range");
          }
        } else if (!(start === 0 && expected === size && response.status === 200)) {
          throw new Error(`Expected 206, got ${response.status}`);
        }
      } else if (response.status !== 200) {
        throw new Error(`HTTP ${response.status}`);
      }

      const encoded = response.headers.get("X-WaterDrop-Compressed") === "1";
      if (encoded) compressed = true;
      const announced = response.headers.get("X-WaterDrop-Uncompressed-Length");
      if (announced != null && Number(announced) !== expected) {
        throw new Error("Unexpected download length");
      }
      // A failed gzip stream may not have passed its integrity check.
      canKeepPrefix = !encoded && !response.headers.get("Content-Encoding")
        && (announced != null || response.status === 206 || Number(response.headers.get("Content-Length")) === expected);

      if (response.body && typeof response.body.getReader === "function") {
        const reader = response.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          append(value);
        }
      } else {
        append(new Uint8Array(await response.arrayBuffer()));
      }

      if (chunkReceived !== expected) {
        throw new Error(`Chunk size mismatch (expected ${expected}, got ${chunkReceived})`);
      }
      // Release network buffers as chunks finish. The final Blob can refer
      // directly to these Blobs instead of copying the entire file at once.
      return new Blob(task.pieces.length ? task.pieces.concat(pieces) : pieces);
    } catch (err) {
      controller.abort();
      if (canKeepPrefix && chunkReceived > 0 && chunkReceived < expected && !signal.aborted) {
        task.pieces.push(new Blob(pieces));
        task.saved += chunkReceived;
      } else if (chunkReceived > 0) {
        receivedBytes -= chunkReceived;
        emitProgress(true);
      }
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
      if (timedOut) throw new Error("Chunk download timed out");
      throw err;
    } finally {
      if (stallTimer) window.clearTimeout(stallTimer);
      signal?.removeEventListener?.("abort", onParentAbort);
    }
  };

  const runWorker = async (workerId, signal, spawnWorker) => {
    activeWorkerCount += 1;
    peakWorkerCount = Math.max(peakWorkerCount, activeWorkerCount);
    try {
      while (true) {
        if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
        if (activeWorkerCount > concurrency.getTarget()) return;
        const task = allocateTask();
        if (!task) return;

        let lastErr = null;
        let success = false;
        for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt += 1) {
          if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
          const { origin, direct } = pickOrigin(workerId, attempt);
          try {
            parts[task.seq] = await fetchTaskOnce(task, origin, signal);
            success = true;

            const desired = concurrency.onChunkComplete(receivedBytes);
            while (!signal.aborted && activeWorkerCount < desired && cursor < size) {
              spawnWorker();
            }
            break;
          } catch (err) {
            if (err?.name === "AbortError") throw err;
            lastErr = err;
            concurrency.onError(receivedBytes);
            if (direct) {
              const idx = healthyDirect.indexOf(origin);
              if (idx !== -1) healthyDirect.splice(idx, 1);
            }
            if (attempt < RETRY_DELAYS_MS.length) {
              await sleep(RETRY_DELAYS_MS[attempt], signal);
            }
          }
        }
        if (!success) throw lastErr || new Error("Download failed");
      }
    } finally {
      activeWorkerCount = Math.max(0, activeWorkerCount - 1);
    }
  };

  emitProgress(true);
  await runWorkers(initialWorkers, signal, runWorker);
  emitProgress(true);
  const blob = new Blob(parts, { type: file.mimeType || "application/octet-stream" });
  saveBlob(blob, file.name || "download");
  return { compressed, parallelCount: peakWorkerCount };
}

function saveBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.rel = "noopener";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 60 * 1000);
}

async function fetchUploadStatus(url, signal) {
  if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.addEventListener("abort", abort, { once: true });
  const timer = window.setTimeout(abort, CHUNK_IDLE_TIMEOUT_MS);
  try {
    const res = await fetch(url, { cache: "no-store", signal: controller.signal });
    if (!res.ok) throw new Error(`Upload status HTTP ${res.status}`);
    return await res.json();
  } finally {
    window.clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}

// Compute missing byte intervals when resuming a partially uploaded file.
function computeMissingRanges(totalSize, receivedEntries) {
  if (!Array.isArray(receivedEntries) || !receivedEntries.length) {
    return { ranges: [{ start: 0, end: totalSize }], receivedBytes: 0 };
  }
  const sorted = receivedEntries
    .map(([offset, length]) => [Number(offset), Number(offset) + Number(length)])
    .filter(([s, e]) => Number.isFinite(s) && Number.isFinite(e) && e > s)
    .sort((a, b) => a[0] - b[0]);

  const merged = [];
  for (const [s, e] of sorted) {
    const clampedStart = Math.max(0, Math.min(totalSize, s));
    const clampedEnd = Math.max(clampedStart, Math.min(totalSize, e));
    if (clampedEnd <= clampedStart) continue;
    if (!merged.length || clampedStart > merged[merged.length - 1][1]) {
      merged.push([clampedStart, clampedEnd]);
    } else {
      merged[merged.length - 1][1] = Math.max(merged[merged.length - 1][1], clampedEnd);
    }
  }

  const ranges = [];
  let cursor = 0;
  let receivedBytes = 0;
  for (const [s, e] of merged) {
    if (s > cursor) ranges.push({ start: cursor, end: s });
    receivedBytes += e - s;
    cursor = e;
  }
  if (cursor < totalSize) ranges.push({ start: cursor, end: totalSize });
  return { ranges, receivedBytes };
}

// Upload a small file (< 1 MB) in a single fast request with optional gzip
// compression, direct HTTPS routing with fallback, and smooth byte telemetry.
export async function singleShotUpload({
  blob,
  uploadUrl,
  fallbackUrl = "",
  id,
  name,
  mimeType,
  folderId,
  signal,
  onProgress,
  onActivity,
}) {
  const size = Number(blob?.size || 0);
  const speedTracker = createSpeedTracker();
  const useGzip = await probeCompressible(blob, name, mimeType);
  let body = blob;
  let compressed = false;
  if (useGzip) {
    try {
      const zipped = await compressBlobGzip(blob);
      if (zipped.size < size * 0.95) {
        body = zipped;
        compressed = true;
      }
    } catch {}
  }

  const targets = normalizeOriginList([uploadUrl], fallbackUrl);
  if (fallbackUrl && !targets.includes(fallbackUrl)) targets.push(fallbackUrl);

  const attemptUpload = (targetUrl) =>
    new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new DOMException("Aborted", "AbortError"));
        return;
      }
      const xhr = new XMLHttpRequest();
      let lastEmitAt = 0;
      const cleanup = () => signal?.removeEventListener?.("abort", onAbort);
      const onAbort = () => xhr.abort();

      xhr.open("POST", buildUploadEndpoint(targetUrl), true);
      xhr.setRequestHeader("Content-Type", mimeType || "application/octet-stream");
      xhr.setRequestHeader("X-WaterDrop-File-Name", encodeURIComponent(name || "unnamed-file"));
      xhr.setRequestHeader("X-WaterDrop-Mime-Type", mimeType || "application/octet-stream");
      xhr.setRequestHeader("X-WaterDrop-Upload-Id", id);
      if (folderId) xhr.setRequestHeader("X-WaterDrop-Folder-Id", folderId);
      if (compressed) {
        xhr.setRequestHeader("X-WaterDrop-Chunk-Encoding", "gzip");
        xhr.setRequestHeader("X-WaterDrop-Chunk-Length", String(size));
      }

      const report = (wireLoaded, wireTotal, force = false) => {
        const now = Date.now();
        if (!force && now - lastEmitAt < PROGRESS_THROTTLE_MS) return;
        lastEmitAt = now;
        const ratio = wireTotal > 0 ? Math.min(1, wireLoaded / wireTotal) : 0;
        const loadedBytes = Math.round(ratio * size);
        const speedBps = speedTracker.update(loadedBytes, now);
        onProgress?.({
          loadedBytes,
          totalBytes: size,
          percent: size > 0 ? Math.min(99.5, (loadedBytes / size) * 100) : 99,
          speedBps,
          etaSeconds: speedTracker.getEta(loadedBytes, size),
          compressed,
          parallelCount: 1,
        });
      };

      xhr.upload.onprogress = (event) => {
        onActivity?.();
        if (!event.lengthComputable) return;
        report(event.loaded, event.total);
      };
      xhr.upload.onload = () => {
        onActivity?.();
        report(body.size || 1, body.size || 1, true);
      };
      xhr.onload = () => {
        cleanup();
        onActivity?.();
        if (xhr.status < 200 || xhr.status >= 300) {
          reject(new Error(`HTTP ${xhr.status}`));
          return;
        }
        try {
          resolve(xhr.responseText ? JSON.parse(xhr.responseText) : {});
        } catch {
          resolve({});
        }
      };
      xhr.onerror = () => {
        cleanup();
        reject(new Error("Network error"));
      };
      xhr.onabort = () => {
        cleanup();
        reject(new DOMException("Aborted", "AbortError"));
      };
      signal?.addEventListener?.("abort", onAbort, { once: true });
      xhr.send(body);
    });

  let lastErr = null;
  for (let i = 0; i < targets.length; i += 1) {
    try {
      return await attemptUpload(targets[i]);
    } catch (err) {
      if (err?.name === "AbortError") throw err;
      lastErr = err;
    }
  }
  throw lastErr || new Error("Upload failed");
}

// Upload one file with adaptive multi-origin parallelism, smart gzip
// compression on compressible files, per-chunk retries, failover, and
// server-assisted resume so retries never re-send already-committed chunks.
export async function parallelUpload({
  blob,
  uploadUrl,
  uploadUrls = null,
  fallbackUrl = "",
  isDirect = false,
  resume = false,
  id,
  name,
  mimeType,
  folderId,
  signal,
  onProgress,
  onActivity,
}) {
  const size = blob.size;
  const primaryOrigins = normalizeOriginList(uploadUrls || uploadUrl, fallbackUrl);
  const healthyDirect = isDirect ? [...primaryOrigins] : [];
  const fallbackOrigin = fallbackUrl || primaryOrigins[0];

  const maxWorkers = isDirect
    ? Math.min(MAX_PARALLEL_UPLOADS, healthyDirect.length * PER_ORIGIN_CONNECTIONS)
    : SERVE_PARALLEL_STREAMS;
  const initialWorkers =
    size < 4 * 1024 * 1024
      ? Math.min(maxWorkers, 2)
      : Math.min(maxWorkers, INITIAL_PARALLEL_WORKERS);

  const statusUrl = buildUploadStatusEndpoint(fallbackOrigin, id);
  const readStatus = async (requireCommit) => {
    let lastError;
    let retries = RETRY_DELAYS_MS.length;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      if (attempt) await sleep(RETRY_DELAYS_MS[attempt - 1] ?? 3000, signal);
      let info;
      try {
        info = await fetchUploadStatus(statusUrl, signal);
      } catch (err) {
        if (signal?.aborted) throw err;
        lastError = err;
        continue;
      }
      onActivity?.();
      if (info?.deleted) return { file: { deleted: true } };
      if (info?.completed && info.file) return { file: info.file };
      // A responsive server hashing a large file can take longer than the
      // usual five-second retry window. Allow another 30 seconds to commit.
      if (info?.finalizing) retries = RETRY_DELAYS_MS.length + 10;
      if (info?.finalizing || info?.completed || requireCommit) continue;
      if (info?.exists === false) return computeMissingRanges(size, []);
      if (info?.exists && Array.isArray(info.received)) {
        if (info.totalSize != null && Number(info.totalSize) !== size) {
          throw new Error("Upload size changed");
        }
        const plan = computeMissingRanges(size, info.received);
        if (plan.ranges.length) return plan;
        // An older server may have received every range but still be hashing.
      }
    }
    throw new Error("Could not confirm upload status. Retry to resume.", { cause: lastError });
  };

  // Never invent new adaptive boundaries if the previous plan is unknown.
  let plan = resume && id ? await readStatus(false) : computeMissingRanges(size, []);
  if (plan.file) return plan.file;

  const enableCompression = await probeCompressible(blob, name, mimeType);
  const speedTracker = createSpeedTracker();
  const concurrency = createAdaptiveConcurrency({ initialWorkers, maxWorkers });
  const inFlightBytes = new Map();
  let rangeIdx = 0;
  let rangeCursor = plan.ranges[0].start;
  let completedBytes = plan.receivedBytes;
  let acknowledgedPerStream = 0;
  let allocatedCount = 0;
  let activeWorkerCount = 0;
  let compressedAny = false;
  let lastEmitAt = 0;
  let resultFile = null;
  let refreshPlan = false;

  const currentLoadedBytes = () => {
    let active = 0;
    for (const v of inFlightBytes.values()) active += v;
    return Math.min(size, completedBytes + active);
  };

  const emitProgress = (force = false) => {
    const now = Date.now();
    if (!force && now - lastEmitAt < PROGRESS_THROTTLE_MS) return;
    lastEmitAt = now;
    const loaded = currentLoadedBytes();
    const speedBps = speedTracker.update(loaded, now);
    const percent = size > 0 ? Math.min(99.5, (loaded / size) * 100) : 0;
    onProgress?.({
      loadedBytes: loaded,
      totalBytes: size,
      percent,
      speedBps,
      etaSeconds: speedTracker.getEta(loaded, size),
      compressed: compressedAny,
      parallelCount: Math.max(1, activeWorkerCount),
    });
  };

  const hasMore = () => {
    if (resultFile || refreshPlan) return false;
    while (rangeIdx < plan.ranges.length && rangeCursor >= plan.ranges[rangeIdx].end) {
      rangeIdx += 1;
      if (rangeIdx < plan.ranges.length) rangeCursor = plan.ranges[rangeIdx].start;
    }
    return rangeIdx < plan.ranges.length;
  };

  const allocateChunk = () => {
    if (!hasMore()) return null;
    const currentRange = plan.ranges[rangeIdx];
    const remainingInRange = currentRange.end - rangeCursor;
    const length = computeAdaptiveChunkSize({
      remaining: remainingInRange,
      totalSize: size - plan.receivedBytes,
      allocatedCount,
      activeWorkers: Math.max(1, activeWorkerCount),
      speedBps: acknowledgedPerStream * activeWorkerCount,
      isParallel: true,
      isUpload: true,
    });
    const task = {
      id: allocatedCount++,
      start: rangeCursor,
      end: rangeCursor + length,
      length,
    };
    rangeCursor += length;
    return task;
  };

  const pickOrigin = (workerId, attempt) => {
    if (healthyDirect.length > 0 && attempt < 2) {
      return {
        origin: healthyDirect[(workerId + attempt) % healthyDirect.length],
        direct: true,
      };
    }
    return { origin: fallbackOrigin, direct: false };
  };

  const prepareChunk = async (task) => {
    const slice = blob.slice(task.start, task.end);
    let payload = slice;
    let chunkCompressed = false;
    if (enableCompression && task.length >= COMPRESS_MIN_BYTES) {
      try {
        const zipped = await compressBlobGzip(slice);
        if (zipped.size < task.length * 0.95) {
          payload = zipped;
          chunkCompressed = true;
          compressedAny = true;
        }
      } catch {}
    }

    return { payload, chunkCompressed };
  };

  const sendChunkOnce = (task, { payload, chunkCompressed }, origin, signal) => {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new DOMException("Aborted", "AbortError"));
        return;
      }

      const xhr = new XMLHttpRequest();
      let timedOut = false;
      let stallTimer = null;
      const resetStallTimer = (timeoutMs = CHUNK_IDLE_TIMEOUT_MS) => {
        if (stallTimer) window.clearTimeout(stallTimer);
        stallTimer = window.setTimeout(() => {
          timedOut = true;
          xhr.abort();
        }, timeoutMs);
      };

      const cleanup = () => {
        if (stallTimer) window.clearTimeout(stallTimer);
        signal?.removeEventListener?.("abort", onAbort);
      };
      const onAbort = () => xhr.abort();

      xhr.open("POST", buildUploadEndpoint(origin), true);
      xhr.setRequestHeader("Content-Type", mimeType || "application/octet-stream");
      xhr.setRequestHeader("X-WaterDrop-File-Name", encodeURIComponent(name || "unnamed-file"));
      xhr.setRequestHeader("X-WaterDrop-Mime-Type", mimeType || "application/octet-stream");
      xhr.setRequestHeader("X-WaterDrop-Upload-Id", id);
      xhr.setRequestHeader("X-WaterDrop-Chunk-Offset", String(task.start));
      xhr.setRequestHeader("X-WaterDrop-Total-Size", String(size));
      if (folderId) xhr.setRequestHeader("X-WaterDrop-Folder-Id", folderId);
      if (chunkCompressed) {
        xhr.setRequestHeader("X-WaterDrop-Chunk-Encoding", "gzip");
        xhr.setRequestHeader("X-WaterDrop-Chunk-Length", String(task.length));
      }

      xhr.upload.onprogress = (event) => {
        resetStallTimer();
        onActivity?.();
        if (!event.lengthComputable || event.total <= 0) return;
        const rawLoaded = Math.min(task.length, Math.round((event.loaded / event.total) * task.length));
        inFlightBytes.set(task.id, rawLoaded);
        emitProgress();
      };
      xhr.upload.onload = () => {
        // XHR reports completion when bytes enter the socket buffer. A slow
        // uplink can still be sending those bytes long after this event.
        resetStallTimer(UPLOAD_RESPONSE_TIMEOUT_MS);
        onActivity?.();
        inFlightBytes.set(task.id, task.length);
        emitProgress();
      };
      xhr.onload = () => {
        cleanup();
        onActivity?.();
        if (xhr.status < 200 || xhr.status >= 300) {
          const error = new Error(`HTTP ${xhr.status}`);
          error.status = xhr.status;
          reject(error);
          return;
        }
        try {
          resolve(xhr.responseText ? JSON.parse(xhr.responseText) : {});
        } catch {
          resolve({});
        }
      };
      xhr.onerror = () => {
        cleanup();
        reject(new Error("Network error"));
      };
      xhr.onabort = () => {
        cleanup();
        if (timedOut) {
          reject(new Error("Chunk upload timed out"));
          return;
        }
        reject(new DOMException("Aborted", "AbortError"));
      };

      resetStallTimer();
      signal?.addEventListener?.("abort", onAbort, { once: true });
      xhr.send(payload);
    });
  };

  const runWorker = async (workerId, signal, spawnWorker) => {
    activeWorkerCount += 1;
    try {
      while (true) {
        if (signal.aborted) throw new DOMException("Aborted", "AbortError");
        if (activeWorkerCount > concurrency.getTarget()) return;
        const task = allocateChunk();
        if (!task) return;

        // Gzip at most once even when we have to retry on another route.
        const body = await prepareChunk(task);
        for (let attempt = 0; ; attempt += 1) {
          if (resultFile || refreshPlan) return;
          const { origin, direct } = pickOrigin(workerId, attempt);
          const started = Date.now();
          let data;
          try {
            data = await sendChunkOnce(task, body, origin, signal);
          } catch (err) {
            const sent = inFlightBytes.get(task.id) === task.length;
            inFlightBytes.delete(task.id);
            if (signal.aborted || err?.name === "AbortError") throw err;
            if (resultFile || refreshPlan) return;
            if (err.status === 409) {
              // A concurrent attempt committed a different range. Drain our
              // in-flight requests before recalculating the remaining gaps.
              refreshPlan = true;
              return;
            }
            concurrency.onError(completedBytes - plan.receivedBytes);
            if (direct) {
              const idx = healthyDirect.indexOf(origin);
              if (idx !== -1) healthyDirect.splice(idx, 1);
            }
            if (attempt < RETRY_DELAYS_MS.length) await sleep(RETRY_DELAYS_MS[attempt], signal);
            if (resultFile || refreshPlan) return;
            if (sent) {
              // A lost response need not cost another full chunk upload.
              const info = await fetchUploadStatus(statusUrl, signal).catch(() => null);
              if (info?.deleted) resultFile = { deleted: true };
              if (info?.completed && info.file) resultFile = info.file;
              if (resultFile) return;
              if (info?.finalizing) {
                refreshPlan = true;
                return;
              }
              if (info?.received?.some(([s, n]) => s === task.start && n === task.length)) {
                completedBytes += task.length;
                break;
              }
            }
            if (attempt >= RETRY_DELAYS_MS.length) throw err;
            emitProgress(true);
            continue;
          }

          // React immediately to lower rates and ease into faster ones.
          const rate = (task.length * 1000) / Math.max(1, Date.now() - started);
          acknowledgedPerStream = !acknowledgedPerStream || rate < acknowledgedPerStream
            ? rate
            : (acknowledgedPerStream * 3 + rate) / 4;
          inFlightBytes.delete(task.id);
          completedBytes += task.length;
          emitProgress();
          if (data?.deleted) resultFile = { deleted: true };
          else if (data?.files?.[0]) resultFile = data.files[0];
          const desired = concurrency.onChunkComplete(completedBytes - plan.receivedBytes);
          while (!signal.aborted && activeWorkerCount < desired && hasMore()) {
            spawnWorker();
          }
          break;
        }
      }
    } finally {
      activeWorkerCount -= 1;
    }
  };

  for (let round = 0; ; round += 1) {
    emitProgress(true);
    await runWorkers(initialWorkers, signal, runWorker);
    if (resultFile || !refreshPlan) break;
    if (round >= RETRY_DELAYS_MS.length) throw new Error("Conflicting upload ranges");
    await sleep(RETRY_DELAYS_MS[round], signal);
    plan = await readStatus(false);
    if (plan.file) return plan.file;
    completedBytes = plan.receivedBytes;
    rangeIdx = 0;
    rangeCursor = plan.ranges[0].start;
    refreshPlan = false;
  }

  // Individual range ACKs alone do not prove the file was committed.
  if (!resultFile) resultFile = (await readStatus(true)).file;
  if (!resultFile.deleted) completedBytes = size;
  emitProgress(true);
  return resultFile;
}
