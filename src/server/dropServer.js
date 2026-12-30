"use strict";

const Busboy = require("busboy");
const QRCode = require("qrcode");
const crypto = require("crypto");
const EventEmitter = require("events");
const fs = require("fs");
const http = require("http");
const https = require("https");
const mime = require("mime-types");
const os = require("os");
const path = require("path");
const { Transform, pipeline } = require("stream");
const { promisify } = require("util");
const zlib = require("zlib");
const pkg = require("../../package.json");
const tailscale = require("../main/tailscale");
const { createShares, validLimit } = require("./shares");
const { detectLink, videoFile, webLink } = require("./content");
const { LanTransfers, isPrivateV4 } = require("./lanTransfer");
const { frameCache } = require("./frames");

const streamPipeline = promisify(pipeline);
const fsp = fs.promises;
const BASE_PATH = "/drop";
const DEFAULT_PORT = 41737;
// Direct HTTPS listeners (HTTP/1.1) served with a Tailscale-issued cert.
// Opening a small pool of ports gives phones multiple distinct browser origins
// (6 parallel HTTP/1.1 TCP connections per origin -> 12 parallel TCP streams),
// bypassing both Tailscale Serve's proxy hop and HTTP/2 single-connection HoL
// blocking while remaining a trusted secure context.
const DEFAULT_HTTPS_PORT = 41843;
const HTTPS_DIRECT_POOL_SIZE = 3;
const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const UPLOAD_HIGH_WATER_MARK = 2 * 1024 * 1024;
const DOWNLOAD_HIGH_WATER_MARK = 1 * 1024 * 1024;
const SERVER_SOCKET_HIGH_WATER_MARK = 512 * 1024;
const LOCAL_TRANSFER_HIGH_WATER_MARK = 4 * 1024 * 1024;
const CHUNK_WRITE_COALESCE_BYTES = 1 * 1024 * 1024;
const CHUNK_WRITE_MAX_INFLIGHT_BYTES = 4 * 1024 * 1024;
const SESSION_HASH_CACHE_MAX_BYTES = 24 * 1024 * 1024;
const READ_HANDLE_POOL_MAX = 24;
const READ_HANDLE_IDLE_MS = 15 * 1000;
const COMPRESSIBLE_MIN_BYTES = 16 * 1024;
const COMPRESSIBLE_SAMPLE_BYTES = 32 * 1024;
const UPLOAD_PROGRESS_EMIT_INTERVAL_MS = 300;
const SERVER_KEEP_ALIVE_TIMEOUT_MS = 65 * 1000;
const SERVER_HEADERS_TIMEOUT_MS = 70 * 1000;
const SSE_HEARTBEAT_MS = 25 * 1000;
const DOWNLOAD_RECORD_DELAY_MS = 25;
const DOWNLOAD_METADATA_DEBOUNCE_MS = 1000;
// Backstop so a dropped connection mid-upload can't leave a shimmer placeholder
// stuck on every device forever.
const PENDING_UPLOAD_TIMEOUT_MS = 60 * 60 * 1000;
// A stalled chunked-upload assembly (some chunks never arrive) is torn down after
// this long so its temp file and placeholder don't linger.
const UPLOAD_SESSION_TIMEOUT_MS = 60 * 60 * 1000;
// If a queued/background upload retries after the user has deleted its completed
// file, acknowledge the retry without recreating the deleted item.
const DELETED_UPLOAD_TOMBSTONE_MS = RETENTION_MS;

class FileStore extends EventEmitter {
  constructor({ dataDir, defaultDownloadDir }) {
    super();
    this.dataDir = dataDir;
    this.filesDir = path.join(dataDir, "files");
    this.tmpDir = path.join(dataDir, "tmp");
    this.dragDir = path.join(dataDir, "drag");
    this.metaPath = path.join(dataDir, "files.json");
    this.deletedUploadsPath = path.join(dataDir, "deleted-uploads.json");
    this.settingsPath = path.join(dataDir, "settings.json");
    this.defaultDownloadDir = defaultDownloadDir;
    this.filesSaveQueue = Promise.resolve();
    this.deletedUploadsSaveQueue = Promise.resolve();
    this.pendingDownloadRecords = new Set();
    this.pendingDownloadSaveTimer = null;
    // In-flight uploads, keyed by the id the finished file will receive, so every
    // connected device can show a live "loading" placeholder while bytes arrive.
    this.pendingUploads = new Map();
    // In-flight chunked uploads (parallel multi-connection transfers), keyed by
    // the same id. Each session assembles positioned chunk writes into one temp
    // file, then hashes + commits it exactly like a single-shot upload.
    this.uploadSessions = new Map();
    // Shared read FileHandle pool so parallel chunk downloads reuse one open OS
    // handle per file instead of repeating stat + open + AV scan + close on
    // every chunk request.
    this.readHandles = new Map();
    this.files = [];
    this.deletedUploads = {};
    this.settings = {
      downloadDir: defaultDownloadDir,
      retentionDays: 7,
      shareLimit: 1,
      // Unset until the first external link, then on unless turned off.
      instantLinks: null,
      startOnLogin: false,
      startMinimized: true,
      minimizeToTray: true,
      onboardingComplete: false,
    };
  }

  async init() {
    await fsp.mkdir(this.filesDir, { recursive: true });
    await fsp.mkdir(this.tmpDir, { recursive: true });
    await fsp.mkdir(this.dragDir, { recursive: true });
    await this.cleanupTemporaryUploads();
    await this.load();
    await this.cleanupExpired();
    // Backfill small legacy text entries without reading large payloads.
    for (const file of this.files) {
      if (file.storedName && !file.linkUrl) await detectLink(file, this.pathFor(file));
    }
  }

  async load() {
    this.files = await readJson(this.metaPath, []);
    this.deletedUploads = normalizeDeletedUploads(await readJson(this.deletedUploadsPath, {}));
    this.settings = {
      ...this.settings,
      ...(await readJson(this.settingsPath, {})),
    };
  }

  async saveFiles() {
    this.filesSaveQueue = this.filesSaveQueue
      .catch(() => {})
      .then(() => writeJsonAtomic(this.metaPath, this.files));
    await this.filesSaveQueue;
  }

  async saveDeletedUploads() {
    this.deletedUploadsSaveQueue = this.deletedUploadsSaveQueue
      .catch(() => {})
      .then(() => writeJsonAtomic(this.deletedUploadsPath, this.deletedUploads));
    await this.deletedUploadsSaveQueue;
  }

  async saveSettings() {
    await writeJsonAtomic(this.settingsPath, this.settings);
  }

  async setDownloadDir(downloadDir) {
    this.settings.downloadDir = downloadDir || this.defaultDownloadDir;
    await this.saveSettings();
    return this.settings.downloadDir;
  }

  list() {
    const now = Date.now();
    return this.files
      .filter((file) => file.expiresAt > now)
      .filter((file) => !file.folderId)
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((file) => toPublicFile(file, this));
  }

  addPendingUpload({ id, name, size }) {
    if (this.isDeletedUpload(id)) return null;
    this.clearPendingUpload(id);
    const entry = {
      id,
      name: safeDisplayName(name),
      size: Number(size) > 0 ? Number(size) : 0,
      receivedBytes: 0,
      lastProgressEmitAt: 0,
      createdAt: Date.now(),
      timer: null,
    };
    entry.timer = setTimeout(() => this.removePendingUpload(id, "upload-timeout"), PENDING_UPLOAD_TIMEOUT_MS);
    entry.timer.unref?.();
    this.pendingUploads.set(id, entry);
    this.notifyFilesChanged("upload-start");
    return entry;
  }

  updatePendingProgress(id, receivedBytes, totalSize = 0, { force = false } = {}) {
    const entry = this.pendingUploads.get(id);
    if (!entry) return;
    const nextReceived = Math.max(0, Number(receivedBytes || 0));
    if (totalSize > 0 && !entry.size) entry.size = Number(totalSize);
    entry.receivedBytes = entry.size > 0 ? Math.min(entry.size, nextReceived) : nextReceived;
    const now = Date.now();
    if (!force && now - entry.lastProgressEmitAt < UPLOAD_PROGRESS_EMIT_INTERVAL_MS) return;
    entry.lastProgressEmitAt = now;
    this.emit("upload-progress", {
      id,
      receivedBytes: entry.receivedBytes,
      totalSize: entry.size,
      at: now,
    });
  }

  clearPendingUpload(id) {
    const entry = this.pendingUploads.get(id);
    if (!entry) return false;
    clearTimeout(entry.timer);
    this.pendingUploads.delete(id);
    return true;
  }

  removePendingUpload(id, reason = "upload-cancelled") {
    if (!this.clearPendingUpload(id)) return false;
    this.notifyFilesChanged(reason);
    return true;
  }

  listPendingUploads() {
    return Array.from(this.pendingUploads.values())
      .filter((entry) => !this.isDeletedUpload(entry.id))
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((entry) => ({
        id: entry.id,
        name: entry.name,
        size: entry.size,
        receivedBytes: entry.receivedBytes || 0,
        createdAt: entry.createdAt,
        pending: true,
      }));
  }

  get(id) {
    const file = this.files.find((entry) => entry.id === id);
    if (!file || file.expiresAt <= Date.now()) return null;
    return file;
  }

  getFolder(id) {
    const folder = this.get(id);
    if (!folder || folder.kind !== "folder") return null;
    return folder;
  }

  getFolderChildren(folderId) {
    const now = Date.now();
    return this.files
      .filter((entry) => entry.folderId === folderId && entry.expiresAt > now)
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  // Effective retention, honoring the user's retentionDays setting (1-30 days).
  retentionMs() {
    const days = Number(this.settings.retentionDays);
    const clamped = Number.isFinite(days) ? Math.min(30, Math.max(1, Math.round(days))) : 7;
    return clamped * 24 * 60 * 60 * 1000;
  }

  retentionDays() {
    return Math.round(this.retentionMs() / (24 * 60 * 60 * 1000));
  }

  async createFolder({ name } = {}) {
    const now = Date.now();
    const entry = {
      id: crypto.randomUUID(),
      kind: "folder",
      name: safeDisplayName(name || this.nextFolderName()),
      size: 0,
      createdAt: now,
      expiresAt: now + this.retentionMs(),
      downloads: 0,
      lastDownloadedAt: null,
    };
    this.files.push(entry);
    await this.saveFiles();
    this.notifyFilesChanged("folder-create");
    return toPublicFile(entry, this);
  }

  async renameFolder(id, name) {
    const folder = this.getFolder(id);
    if (!folder) return null;
    folder.name = safeDisplayName(name || folder.name);
    await this.saveFiles();
    this.notifyFilesChanged("folder-rename");
    return toPublicFile(folder, this);
  }

  async renameFile(id, name) {
    const file = this.get(id);
    if (!file || file.kind === "folder") return null;
    file.name = safeDisplayName(name || file.name);
    await this.saveFiles();
    this.notifyFilesChanged("file-rename");
    return toPublicFile(file, this);
  }

  nextFolderName() {
    const used = new Set(
      this.files
        .filter((entry) => entry.kind === "folder" && entry.expiresAt > Date.now())
        .map((entry) => String(entry.name || "").toLowerCase())
    );
    for (let i = 1; i < 1000; i += 1) {
      const name = `Folder${i}`;
      if (!used.has(name.toLowerCase())) return name;
    }
    return `Folder${Date.now()}`;
  }

  async addFromTemp({ id, tempPath, originalName, mimeType, size, sha256, crc32, folderId }) {
    if (this.isDeletedUpload(id) || (folderId && this.isDeletedUpload(folderId))) {
      await removeIfExists(tempPath);
      this.clearPendingUpload(id);
      this.notifyFilesChanged("upload-deleted");
      return null;
    }
    const folder = folderId ? this.getFolder(folderId) : null;
    const ext = safeExtension(originalName);
    const storedName = `${id}${ext}`;
    const finalPath = path.join(this.filesDir, storedName);
    await fsp.rename(tempPath, finalPath);
    const now = Date.now();
    const entry = {
      id,
      name: safeDisplayName(originalName),
      storedName,
      mimeType: mimeType || mime.lookup(originalName) || "application/octet-stream",
      size,
      sha256,
      createdAt: now,
      expiresAt: folder ? folder.expiresAt : now + this.retentionMs(),
      downloads: 0,
      lastDownloadedAt: null,
    };
    await detectLink(entry, finalPath);
    if (Number.isInteger(crc32)) entry.crc32 = crc32 >>> 0;
    if (folder) entry.folderId = folder.id;
    this.files.push(entry);
    try {
      await this.saveFiles();
    } catch (err) {
      // A failed metadata commit must not look like a completed upload to
      // the next status check or retry with this ID.
      const index = this.files.indexOf(entry);
      if (index !== -1) this.files.splice(index, 1);
      await removeIfExists(finalPath);
      throw err;
    }
    // The finished file carries the same id as its placeholder, so the single
    // "upload" broadcast swaps shimmer for the real card everywhere at once.
    this.clearPendingUpload(id);
    this.notifyFilesChanged("upload");
    return toPublicFile(entry, this);
  }

  isDeletedUpload(id) {
    if (!isValidFileId(id)) return false;
    const expiresAt = Number(this.deletedUploads[id] || 0);
    if (!expiresAt) return false;
    if (expiresAt > Date.now()) return true;
    delete this.deletedUploads[id];
    this.saveDeletedUploads().catch((err) => console.error("Could not save deleted upload metadata", err));
    return false;
  }

  async rememberDeletedUploads(ids) {
    const now = Date.now();
    let changed = false;
    for (const id of ids) {
      if (!isValidFileId(id)) continue;
      this.deletedUploads[id] = now + DELETED_UPLOAD_TOMBSTONE_MS;
      changed = true;
    }
    changed = this.cleanupDeletedUploads(now) || changed;
    if (changed) await this.saveDeletedUploads();
  }

  cleanupDeletedUploads(now = Date.now()) {
    let changed = false;
    for (const [id, expiresAt] of Object.entries(this.deletedUploads)) {
      if (!isValidFileId(id) || Number(expiresAt || 0) <= now) {
        delete this.deletedUploads[id];
        changed = true;
      }
    }
    return changed;
  }

  listDeletedUploadIds() {
    if (this.cleanupDeletedUploads()) {
      this.saveDeletedUploads().catch((err) => console.error("Could not save deleted upload metadata", err));
    }
    return Object.keys(this.deletedUploads);
  }

  async cancelInFlightUploads(ids, reason = "upload-deleted") {
    const uniqueIds = Array.from(new Set(ids.filter(isValidFileId)));
    let changed = false;
    for (const id of uniqueIds) {
      changed = this.clearPendingUpload(id) || changed;
      const session = this.uploadSessions.get(id);
      if (session) {
        clearTimeout(session.timer);
        session.aborted = true;
        this.uploadSessions.delete(id);
        await closeSessionResources(session);
        try {
          await removeIfExists(session.tempPath);
        } catch (err) {
          console.error("Could not remove cancelled upload temp file", err);
        }
        changed = true;
      }
    }
    if (changed) this.notifyFilesChanged(reason);
    return changed;
  }

  async cancelUpload(id) {
    if (!isValidFileId(id)) return { ok: false, cancelled: false, reason: "invalid-id" };
    if (this.get(id)) return { ok: true, cancelled: false, completed: true };
    await this.rememberDeletedUploads([id]);
    const changed = await this.cancelInFlightUploads([id], "upload-cancelled");
    await this.removeUploadTempFiles(id);
    if (!changed) this.notifyFilesChanged("upload-cancelled");
    return { ok: true, cancelled: true };
  }

  async cleanupTemporaryUploads() {
    await removeDirIfExists(this.tmpDir);
    await fsp.mkdir(this.tmpDir, { recursive: true });
  }

  async removeUploadTempFiles(id) {
    if (!isValidFileId(id)) return;
    let entries;
    try {
      entries = await fsp.readdir(this.tmpDir);
    } catch {
      return;
    }
    const prefix = `${id}.`;
    const names = entries.filter(
      (name) => name === `${id}.chunked.upload` || (name.startsWith(prefix) && name.endsWith(".upload"))
    );
    await Promise.allSettled(names.map((name) => removeIfExists(path.join(this.tmpDir, name))));
  }

  // --- Chunked (parallel) upload assembly ---------------------------------
  // A file is uploaded as adaptive byte-range chunks over multiple parallel
  // connections at once. One shared FileHandle stays open across the whole
  // session (avoiding per-chunk open/close & AV scan stalls on Windows) while
  // positioned pwrite calls land concurrently. Completed contiguous prefixes
  // are hashed incrementally while hot in the OS page cache so finalization is
  // nearly instantaneous.

  getUploadSessionStatus(id) {
    if (!isValidFileId(id)) return { exists: false };
    if (this.isDeletedUpload(id)) return { deleted: true, exists: false };
    const session = this.uploadSessions.get(id);
    const existing = this.get(id);
    if (existing && !session?.finalizing) {
      return { completed: true, exists: false, file: toPublicFile(existing, this) };
    }
    if (!session || session.aborted) return { exists: false };
    return {
      exists: true,
      finalizing: Boolean(session.finalizing),
      totalSize: session.totalSize,
      receivedBytes: session.receivedBytes,
      received: Array.from(session.received.entries()),
    };
  }

  getOrCreateUploadSession({ id, name, totalSize, mimeType, folderId }) {
    let session = this.uploadSessions.get(id);
    if (session) return session;
    const tempPath = path.join(this.tmpDir, `${id}.chunked.upload`);
    session = {
      id,
      name: safeDisplayName(name),
      mimeType,
      folderId: folderId || "",
      totalSize,
      tempPath,
      handle: null,
      received: new Map(), // offset -> bytes, so retried chunks aren't double-counted
      receivedBytes: 0,
      liveBytes: 0,
      lastRefresh: Date.now(),
      covered: [], // Sorted, merged committed ranges. Usually just one contiguous prefix.
      writing: new Map(), // offset -> { length, done } for concurrent requests
      hash: crypto.createHash("sha256"),
      crc32: 0,
      hashedOffset: 0,
      hashCache: new Map(), // offset -> Buffer[] for zero-read in-order hashing
      hashCacheBytes: 0,
      hashChain: Promise.resolve(),
      aborted: false,
      finalizing: null, // Shared commit promise for retries of the last chunk
      timer: null,
      ready: null,
    };
    // Open a single read/write handle once. Avoiding truncate(totalSize) avoids
    // synchronous NTFS zero-fill stalls when the first chunk lands at a high offset.
    session.ready = (async () => {
      const handle = await fsp.open(tempPath, "w+");
      if (session.aborted) {
        await handle.close().catch(() => {});
        return;
      }
      session.handle = handle;
    })();
    session.timer = setTimeout(() => {
      this.abortUploadSession(id, "upload-timeout").catch(() => {});
    }, UPLOAD_SESSION_TIMEOUT_MS);
    session.timer.unref?.();
    this.uploadSessions.set(id, session);
    // Same shimmer placeholder a single-shot upload shows.
    this.addPendingUpload({ id, name, size: totalSize });
    return session;
  }

  async writeUploadChunk({ id, name, mimeType, folderId, totalSize, offset, length, encoding = "", req }) {
    const session = this.getOrCreateUploadSession({ id, name, totalSize, mimeType, folderId });
    await session.ready;
    if (session.totalSize !== totalSize || session.folderId !== (folderId || "")) {
      req.resume();
      throw new Error("Upload session metadata mismatch");
    }
    if (session.aborted) {
      req.resume();
      const err = new Error("Upload session aborted");
      err.code = "UPLOAD_ABORTED";
      throw err;
    }
    // Idempotent retry of an already committed chunk — drain without rewriting.
    const active = session.writing.get(offset);
    if (session.received.get(offset) === length || active?.length === length) {
      // Only the original request may write, hash and account for these bytes.
      await Promise.all([drainReadable(req), active?.done.catch(() => {})]);
      if (session.received.get(offset) !== length) throw new Error("Original chunk failed");
      return session;
    }

    const end = offset + length;
    if (overlapsUploadRange(session, offset, end)) {
      req.resume();
      const err = new Error("Overlapping upload chunk");
      err.code = "UPLOAD_CONFLICT";
      throw err;
    }
    let live = 0;
    const reportLiveProgress = (bytes) => {
      // Expire only idle sessions. A large video on a slow link can easily
      // outlive the one-hour guard even while it is actively transferring.
      if (bytes > 0 && !session.aborted && !session.finalizing && Date.now() - session.lastRefresh > 30_000) {
        session.lastRefresh = Date.now();
        session.timer.refresh();
        this.pendingUploads.get(id)?.timer.refresh();
      }
      session.liveBytes += bytes - live;
      live = bytes;
      this.updatePendingProgress(id, session.receivedBytes + session.liveBytes, session.totalSize);
    };

    try {
      const done = writeRequestToHandle({
        session,
        offset,
        expectedLength: length,
        encoding,
        req,
        onBytes: reportLiveProgress,
      });
      session.writing.set(offset, { length, done });
      const written = await done;
      if (written !== length) {
        throw new Error(`Chunk length mismatch (expected ${length}, wrote ${written})`);
      }
      addCommittedRange(session.covered, offset, end);
      session.received.set(offset, written);
      session.receivedBytes += written;
      scheduleSessionIncrementalHash(session);
      return session;
    } finally {
      reportLiveProgress(0);
      session.writing.delete(offset);
    }
  }

  async finalizeUploadSession({ id, originalName, mimeType }) {
    const session = this.uploadSessions.get(id);
    if (!session) return null;
    clearTimeout(session.timer);
    await waitForSessionWrites(session);
    scheduleSessionIncrementalHash(session);
    try {
      await session.hashChain;
    } catch {}

    let sha256 = "";
    let crc32Value = null;
    const incrementalComplete = !session.aborted && session.hashedOffset === session.totalSize;
    await closeSessionHandle(session);

    if (session.aborted) {
      await removeIfExists(session.tempPath);
      return null;
    }
    if (incrementalComplete) {
      sha256 = session.hash.digest("hex");
      crc32Value = session.crc32 >>> 0;
    } else {
      const hashed = await hashAndCrcFile(session.tempPath);
      sha256 = hashed.sha256;
      crc32Value = hashed.crc32;
    }
    return this.addFromTemp({
      id,
      tempPath: session.tempPath,
      originalName: originalName || session.name,
      mimeType: mimeType || session.mimeType,
      size: session.totalSize,
      sha256,
      crc32: crc32Value,
      folderId: session.folderId,
    });
  }

  async abortUploadSession(id, reason = "upload-cancelled") {
    const session = this.uploadSessions.get(id);
    if (!session) return false;
    clearTimeout(session.timer);
    session.aborted = true;
    this.uploadSessions.delete(id);
    await closeSessionResources(session);
    await removeIfExists(session.tempPath);
    this.removePendingUpload(id, reason);
    return true;
  }

  async acquireReadHandle(filePath) {
    while (true) {
      let entry = this.readHandles.get(filePath);
      if (entry && !entry.closing) {
        if (entry.timer) {
          clearTimeout(entry.timer);
          entry.timer = null;
        }
        entry.refs += 1;
        this.readHandles.delete(filePath);
        this.readHandles.set(filePath, entry);
        try {
          await entry.ready;
        } catch (err) {
          entry.refs -= 1;
          throw err;
        }
        if (!entry.closing && entry.handle) return entry;
        this.releaseReadHandle(filePath, entry);
        continue;
      }

      this.evictIdleReadHandles(READ_HANDLE_POOL_MAX - 1);
      entry = {
        filePath,
        handle: null,
        size: 0,
        refs: 1,
        timer: null,
        closing: false,
        closeWaiters: [],
        ready: null,
      };
      entry.ready = (async () => {
        try {
          const handle = await fsp.open(filePath, "r");
          const stat = await handle.stat();
          if (entry.closing) {
            await handle.close().catch(() => {});
            return;
          }
          entry.handle = handle;
          entry.size = stat.size;
        } catch (err) {
          if (this.readHandles.get(filePath) === entry) {
            this.readHandles.delete(filePath);
          }
          throw err;
        }
      })();
      this.readHandles.set(filePath, entry);
      try {
        await entry.ready;
      } catch (err) {
        entry.refs -= 1;
        throw err;
      }
      if (!entry.closing && entry.handle) return entry;
      this.releaseReadHandle(filePath, entry);
    }
  }

  releaseReadHandle(filePath, entry) {
    if (!entry) return;
    entry.refs = Math.max(0, entry.refs - 1);
    if (entry.refs > 0) return;

    if (entry.closing) {
      this.finalizeReadHandleClose(filePath, entry);
      return;
    }

    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      entry.timer = null;
      if (entry.refs > 0) return;
      entry.closing = true;
      this.finalizeReadHandleClose(filePath, entry);
    }, READ_HANDLE_IDLE_MS);
    entry.timer.unref?.();
  }

  evictIdleReadHandles(maxRemaining) {
    for (const [key, entry] of this.readHandles.entries()) {
      if (this.readHandles.size <= maxRemaining) break;
      if (entry.refs === 0 && !entry.closing) {
        if (entry.timer) {
          clearTimeout(entry.timer);
          entry.timer = null;
        }
        entry.closing = true;
        this.finalizeReadHandleClose(key, entry);
      }
    }
  }

  finalizeReadHandleClose(filePath, entry) {
    if (this.readHandles.get(filePath) === entry) {
      this.readHandles.delete(filePath);
    }
    const handle = entry.handle;
    entry.handle = null;
    const finishWaiters = () => {
      const waiters = entry.closeWaiters.splice(0, entry.closeWaiters.length);
      waiters.forEach((resolve) => resolve());
    };
    if (!handle) {
      finishWaiters();
      return;
    }
    handle.close().catch(() => {}).finally(finishWaiters);
  }

  async closeReadHandle(filePath) {
    const entry = this.readHandles.get(filePath);
    if (!entry) return;
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    entry.closing = true;
    this.readHandles.delete(filePath);
    try {
      await entry.ready;
    } catch {}
    if (entry.refs <= 0) {
      const handle = entry.handle;
      entry.handle = null;
      if (handle) await handle.close().catch(() => {});
      const waiters = entry.closeWaiters.splice(0, entry.closeWaiters.length);
      waiters.forEach((resolve) => resolve());
      return;
    }
    await new Promise((resolve) => entry.closeWaiters.push(resolve));
  }

  async closeAllReadHandles() {
    const paths = Array.from(this.readHandles.keys());
    await Promise.allSettled(paths.map((filePath) => this.closeReadHandle(filePath)));
  }

  async abortAllUploadSessions(reason = "shutdown") {
    const ids = Array.from(this.uploadSessions.keys());
    await Promise.allSettled(ids.map((id) => this.abortUploadSession(id, reason)));
  }

  // Fast single-pass desktop import straight from disk (no IndexedDB copy, no
  // HTTP loopback serialization, inline SHA-256 + CRC32).
  async importFromLocalPath({ id, sourcePath, originalName, mimeType, folderId, onProgress, signal }) {
    const uploadId = isValidFileId(id) ? id : crypto.randomUUID();
    const resolvedFolderId = isValidFileId(folderId) ? folderId : "";
    if (this.isDeletedUpload(uploadId) || (resolvedFolderId && this.isDeletedUpload(resolvedFolderId))) {
      return { deleted: true, file: null };
    }
    if (resolvedFolderId && !this.getFolder(resolvedFolderId)) {
      throw new Error("Folder not found");
    }
    const existing = this.get(uploadId);
    if (existing) {
      return { duplicate: true, file: toPublicFile(existing, this) };
    }

    if (signal?.aborted) throw createAbortError();

    const stat = await fsp.stat(sourcePath);
    if (!stat.isFile()) throw new Error("Selected item is not a file");
    const totalSize = stat.size;
    const displayName = safeDisplayName(originalName || path.basename(sourcePath));
    const resolvedMime = mimeType || mime.lookup(displayName) || "application/octet-stream";
    const tempPath = path.join(this.tmpDir, `${uploadId}.${crypto.randomUUID()}.upload`);

    this.addPendingUpload({ id: uploadId, name: displayName, size: totalSize });

    const hash = crypto.createHash("sha256");
    let crc = 0;
    let copied = 0;
    let lastEmitAt = 0;

    const readStream = fs.createReadStream(sourcePath, { highWaterMark: LOCAL_TRANSFER_HIGH_WATER_MARK });
    const writeStream = fs.createWriteStream(tempPath, { highWaterMark: LOCAL_TRANSFER_HIGH_WATER_MARK });
    const meter = new Transform({
      highWaterMark: LOCAL_TRANSFER_HIGH_WATER_MARK,
      transform: (chunk, _encoding, callback) => {
        copied += chunk.length;
        hash.update(chunk);
        crc = crc32Update(crc, chunk);
        this.updatePendingProgress(uploadId, copied, totalSize);
        const now = Date.now();
        if (onProgress && (now - lastEmitAt >= 60 || copied >= totalSize)) {
          lastEmitAt = now;
          onProgress({ loadedBytes: copied, totalBytes: totalSize });
        }
        callback(null, chunk);
      },
    });

    try {
      await streamPipeline(readStream, meter, writeStream, signal ? { signal } : {});
      const file = await this.addFromTemp({
        id: uploadId,
        tempPath,
        originalName: displayName,
        mimeType: resolvedMime,
        size: copied,
        sha256: hash.digest("hex"),
        crc32: crc >>> 0,
        folderId: resolvedFolderId,
      });
      if (!file) return { deleted: true, file: null };
      onProgress?.({ loadedBytes: copied, totalBytes: totalSize });
      return { file };
    } catch (err) {
      this.removePendingUpload(uploadId, signal?.aborted ? "upload-cancelled" : "upload-failed");
      await removeIfExists(tempPath).catch(() => {});
      throw err;
    }
  }

  async recordDownload(id) {
    if (!this.applyDownloadRecord(id)) return;
    await this.saveFiles();
  }

  applyDownloadRecord(id) {
    const file = this.files.find((entry) => entry.id === id);
    if (!file) return false;
    file.downloads = Number(file.downloads || 0) + 1;
    file.lastDownloadedAt = Date.now();
    this.notifyFilesChanged("download");
    return true;
  }

  scheduleDownloadRecord(id) {
    const entry = { id, timer: null };
    entry.timer = setTimeout(() => {
      this.pendingDownloadRecords.delete(entry);
      if (this.applyDownloadRecord(id)) this.scheduleDownloadSave();
    }, DOWNLOAD_RECORD_DELAY_MS);
    entry.timer.unref();
    this.pendingDownloadRecords.add(entry);
  }

  scheduleDownloadSave() {
    if (this.pendingDownloadSaveTimer) {
      clearTimeout(this.pendingDownloadSaveTimer);
    }
    this.pendingDownloadSaveTimer = setTimeout(() => {
      this.pendingDownloadSaveTimer = null;
      this.saveFiles().catch((err) => console.error("Could not save download metadata", err));
    }, DOWNLOAD_METADATA_DEBOUNCE_MS);
    this.pendingDownloadSaveTimer.unref();
  }

  async flushPendingDownloadRecords() {
    const pending = Array.from(this.pendingDownloadRecords);
    const hadPendingSave = Boolean(this.pendingDownloadSaveTimer);
    this.pendingDownloadRecords.clear();
    if (this.pendingDownloadSaveTimer) {
      clearTimeout(this.pendingDownloadSaveTimer);
      this.pendingDownloadSaveTimer = null;
    }

    let changed = false;
    for (const entry of pending) {
      clearTimeout(entry.timer);
      changed = this.applyDownloadRecord(entry.id) || changed;
    }
    if (changed || hadPendingSave) await this.saveFiles();
  }

  async delete(id) {
    const index = this.files.findIndex((entry) => entry.id === id);
    if (index === -1) return false;
    const [file] = this.files.splice(index, 1);
    const payloads = file.kind === "folder" ? this.files.filter((entry) => entry.folderId === file.id) : [file];
    const deletedIds = [file.id, ...payloads.map((entry) => entry.id)];
    if (file.kind === "folder") {
      this.files = this.files.filter((entry) => entry.folderId !== file.id);
    }
    await Promise.all(
      payloads.flatMap((entry) => [
        this.closeReadHandle(this.pathFor(entry)).then(() => removeIfExists(this.pathFor(entry))),
        removeDirIfExists(path.join(this.dragDir, entry.id)),
      ])
    );
    await removeDirIfExists(path.join(this.dragDir, file.id));
    await this.saveFiles();
    await this.rememberDeletedUploads(deletedIds);
    await this.cancelInFlightUploads(deletedIds);
    this.notifyFilesChanged("delete");
    return true;
  }

  async clear() {
    const files = this.files;
    const deletedIds = [
      ...files.map((file) => file.id),
      ...Array.from(this.pendingUploads.keys()),
      ...Array.from(this.uploadSessions.keys()),
    ];
    this.files = [];
    await Promise.all(
      files
        .filter((file) => file.kind !== "folder")
        .map((file) => this.closeReadHandle(this.pathFor(file)).then(() => removeIfExists(this.pathFor(file))))
    );
    await removeDirIfExists(this.dragDir);
    await fsp.mkdir(this.dragDir, { recursive: true });
    await this.saveFiles();
    await this.rememberDeletedUploads(deletedIds);
    await this.cancelInFlightUploads(deletedIds);
    if (files.length || deletedIds.length) this.notifyFilesChanged("clear");
    return files.filter((file) => !file.folderId).length;
  }

  prepareDragFile(id) {
    const file = this.get(id);
    if (!file) throw new Error("File not found");
    if (file.kind === "folder") throw new Error("Drag folders from the saved ZIP.");

    const source = this.pathFor(file);
    const dragFileRoot = path.join(this.dragDir, file.id);
    if (!isPathInside(this.dragDir, dragFileRoot)) {
      throw new Error("Invalid drag path");
    }

    fs.mkdirSync(dragFileRoot, { recursive: true });
    const dragFileDir = fs.mkdtempSync(path.join(dragFileRoot, "drag-"));
    const destination = path.join(dragFileDir, safeDisplayName(file.name));
    if (!isPathInside(dragFileDir, destination)) {
      throw new Error("Invalid drag file name");
    }

    try {
      fs.linkSync(source, destination);
    } catch {
      fs.copyFileSync(source, destination);
    }

    return destination;
  }

  async copyToDownloadDir(id, targetDir, { onProgress, signal } = {}) {
    const file = this.get(id);
    if (!file) throw new Error("File not found");
    const destinationDir = targetDir || this.settings.downloadDir || this.defaultDownloadDir;
    await fsp.mkdir(destinationDir, { recursive: true });
    const destinationName = file.kind === "folder" ? ensureZipName(file.name) : file.name;
    const destination = await uniqueDestination(destinationDir, destinationName);
    if (file.kind === "folder") {
      await writeFolderZipToPath(this, file, destination, { onProgress, signal });
    } else {
      await copyFileWithProgress(this.pathFor(file), destination, { onProgress, signal });
    }
    return destination;
  }

  async cleanupExpired() {
    const now = Date.now();
    const deletedUploadsChanged = this.cleanupDeletedUploads(now);
    const expiredFolderIds = new Set(
      this.files.filter((file) => file.kind === "folder" && file.expiresAt <= now).map((file) => file.id)
    );
    const expired = this.files.filter((file) => file.expiresAt <= now || expiredFolderIds.has(file.folderId));
    if (!expired.length) {
      if (deletedUploadsChanged) await this.saveDeletedUploads();
      return 0;
    }
    const expiredIds = new Set(expired.map((file) => file.id));
    this.files = this.files.filter((file) => !expiredIds.has(file.id));
    await Promise.all(
      expired.flatMap((file) => {
        const tasks = [removeDirIfExists(path.join(this.dragDir, file.id))];
        if (file.kind !== "folder") {
          tasks.push(this.closeReadHandle(this.pathFor(file)).then(() => removeIfExists(this.pathFor(file))));
        }
        return tasks;
      })
    );
    await this.saveFiles();
    await this.rememberDeletedUploads(expired.map((file) => file.id));
    this.notifyFilesChanged("expire");
    return expired.length;
  }

  pathFor(file) {
    return path.join(this.filesDir, file.storedName);
  }

  notifyFilesChanged(reason) {
    this.emit("files-changed", { reason, at: Date.now() });
  }

  notifyNetworkChanged(reason = "https-ready") {
    this.emit("network-changed", { reason, at: Date.now() });
  }
}

async function createDropServer({ dataDir, defaultDownloadDir, rendererDir, port = DEFAULT_PORT, renderFrames, connectTunnel, bindHost = "0.0.0.0" }) {
  const store = new FileStore({ dataDir, defaultDownloadDir });
  await store.init();
  store.lanTransfers = new LanTransfers();
  store.frames = frameCache(renderFrames);
  store.shares = createShares(store, connectTunnel);
  const eventClients = new Set();

  let actualPort;
  let actualHttpsPorts = [];
  let httpsServers = [];
  let isClosing = false;

  const requestListener = (req, res) => {
    if (isClosing) res.setHeader("Connection", "close");
    res.once("finish", () => {
      if (isClosing && !res.socket?.destroyed) {
        res.socket?.end();
      }
    });
    handleRequest({
      req,
      res,
      store,
      rendererDir,
      getPort: () => actualPort,
      getHttpsPort: () => actualHttpsPorts[0] || null,
      getHttpsPorts: () => [...actualHttpsPorts],
      eventClients,
    }).catch((err) => {
      if (err?.code === "UPLOAD_ABORTED") return;
      console.error(err);
      if (!res.headersSent) sendJson(res, 500, { error: "Internal server error" });
      else if (!res.destroyed) res.destroy();
    });
  };

  const configureServerSockets = (srv, eventName) => {
    srv.on(eventName, (socket) => {
      socket.setNoDelay(true);
      socket.setKeepAlive(true, 15 * 1000);
    });
    // Keep warm keep-alive pools alive across chunks/files so browsers never
    // pay repeated TCP + TLS handshakes mid-transfer.
    srv.keepAliveTimeout = SERVER_KEEP_ALIVE_TIMEOUT_MS;
    srv.headersTimeout = SERVER_HEADERS_TIMEOUT_MS;
    srv.maxRequestsPerSocket = 0;
    // Big transfers can legitimately hold a single request open for a long time on
    // a slow link; the client's own stall detection handles truly dead uploads.
    srv.requestTimeout = 0;
  };

  const server = http.createServer({ highWaterMark: SERVER_SOCKET_HIGH_WATER_MARK }, requestListener);
  configureServerSockets(server, "connection");

  actualPort = await listenWithFallback(server, port, bindHost);
  const cleanupTimer = setInterval(() => {
    store.cleanupExpired().catch((err) => console.error("Cleanup failed", err));
  }, 60 * 60 * 1000);
  cleanupTimer.unref();

  // Bring up (or hot-swap the cert of) the direct HTTPS listener pool.
  // Plain HTTP/1.1 over TLS — deliberately not HTTP/2 — across multiple ports
  // so browsers get 6 independent TCP connections per origin (e.g. 12 total).
  async function startHttps({ cert, key, preferredPort = DEFAULT_HTTPS_PORT, poolSize = HTTPS_DIRECT_POOL_SIZE }) {
    if (!cert || !key) throw new Error("HTTPS needs a cert and key");
    if (httpsServers.length) {
      for (const secure of httpsServers) {
        secure.setSecureContext({ cert, key });
      }
      store.lanTransfers.configure(cert, actualHttpsPorts[0]);
      return actualHttpsPorts[0] || null;
    }
    const targetCount = Math.max(1, Math.min(4, Number(poolSize) || HTTPS_DIRECT_POOL_SIZE));
    const startedServers = [];
    const startedPorts = [];
    let nextPreferred = preferredPort;
    try {
      for (let i = 0; i < targetCount; i += 1) {
        const secure = https.createServer(
          { cert, key, minVersion: "TLSv1.2", highWaterMark: SERVER_SOCKET_HIGH_WATER_MARK },
          requestListener
        );
        configureServerSockets(secure, "secureConnection");
        const boundPort = await listenWithFallback(secure, nextPreferred, bindHost);
        startedServers.push(secure);
        startedPorts.push(boundPort);
        nextPreferred = boundPort + 1;
      }
    } catch (err) {
      if (!startedServers.length) throw err;
      // If at least one direct HTTPS listener came up, keep it usable.
    }
    store.lanTransfers.configure(cert, startedPorts[0]);
    httpsServers = startedServers;
    actualHttpsPorts = startedPorts;
    store.notifyNetworkChanged("https-ready");
    return actualHttpsPorts[0] || null;
  }

  store.shares.refresh();

  return {
    port: actualPort,
    basePath: BASE_PATH,
    localUrl: `http://127.0.0.1:${actualPort}${BASE_PATH}/`,
    store,
    startHttps,
    getHttpsPort: () => actualHttpsPorts[0] || null,
    getHttpsPorts: () => [...actualHttpsPorts],
    async close() {
      isClosing = true;
      store.shares.close();
      clearInterval(cleanupTimer);
      for (const client of eventClients) client.end();
      await store.abortAllUploadSessions("shutdown");
      await store.closeAllReadHandles();
      const allServers = [server, ...httpsServers];
      const closers = allServers.map((srv) => new Promise((resolve) => srv.close(resolve)));
      // Close idle keep-alive sockets immediately and sweep again on the next
      // tick so sockets that just finished a response don't stall shutdown for
      // the full 65s keepAliveTimeout.
      for (const srv of allServers) srv.closeIdleConnections?.();
      const sweepTimer = setInterval(() => {
        for (const srv of allServers) srv.closeIdleConnections?.();
      }, 25);
      sweepTimer.unref?.();
      try {
        await Promise.all(closers);
      } finally {
        clearInterval(sweepTimer);
      }
      await store.flushPendingDownloadRecords();
    },
  };
}

async function handleRequest({ req, res, store, rendererDir, getPort, getHttpsPort, getHttpsPorts, eventClients }) {
  // Tailscale proxies Funnel visitors through loopback, where they would look
  // like this PC. Tailscale sets this header itself and strips forged copies.
  if (req.headers["tailscale-funnel-request"] !== undefined) {
    sendJson(res, 403, { error: "The private shelf is not available on the public internet." });
    return;
  }
  const remote = normalizeAddress(req.socket.remoteAddress);
  const ticketed = req.headers["x-waterdrop-ticket"] !== undefined;
  const localInterface = isPrivateV4(normalizeAddress(req.socket.localAddress));
  const allowed = ticketed || localInterface
    ? store.lanTransfers.allows(req, remote)
    : isAllowedRemote(remote);
  if (!allowed) {
    sendJson(res, 403, { error: "WaterDrop only accepts loopback or Tailscale clients." });
    return;
  }

  // The shelf is private even when a browser on this PC visits a public link.
  // Only allow browser requests from the shelf or our direct transfer origins.
  const origin = req.headers.origin;
  const host = (req.headers.host || "").split(":")[0].toLowerCase();
  const tailscaleHost = /^[a-z0-9-]+\.[a-z0-9-]+\.ts\.net$/.test(host);
  const shareTarget = req.url === "/share-target" || req.url === BASE_PATH + "/share-target";
  const sameHost = origin === "http://" + req.headers.host || origin === "https://" + req.headers.host;
  const sameDevice = tailscaleHost && origin && /^https:\/\/[a-z0-9.-]+(:\d+)?$/i.test(origin)
    && origin.split("/")[2].split(":")[0] === host;
  const devOrigin = origin === process.env.WATERDROP_RENDERER_URL;
  if ((!isAllowedRemote(host) && !tailscaleHost && host !== os.hostname().toLowerCase()) ||
      (origin && !shareTarget && !sameHost && !sameDevice && !devOrigin)) {
    sendJson(res, 403, { error: "Untrusted origin" });
    return;
  }
  if (req.method === "OPTIONS") {
    res.writeHead(204, corsHeaders());
    res.end();
    return;
  }

  const url = new URL(req.url, `http://${req.headers.host || "waterdrop.local"}`);
  const pathname = url.pathname;

  if (pathname === BASE_PATH) {
    redirect(res, `${BASE_PATH}/`);
    return;
  }

  if (pathname === "/share-target") {
    await handleShareTarget({ req, res, store, redirectTo: "/" });
    return;
  }

  if (pathname.startsWith("/api/")) {
    await handleApi({ req, res, url, relative: pathname, store, getPort, getHttpsPort, getHttpsPorts, eventClients });
    return;
  }

  if (pathname.startsWith(`${BASE_PATH}/`)) {
    const relative = pathname.slice(BASE_PATH.length);
    if (relative === "/share-target") {
      await handleShareTarget({ req, res, store, redirectTo: `${BASE_PATH}/` });
      return;
    }
    if (relative.startsWith("/api/")) {
      await handleApi({ req, res, url, relative, store, getPort, getHttpsPort, getHttpsPorts, eventClients });
      return;
    }
    await serveStatic({ req, res, pathname: relative, rendererDir });
    return;
  }

  if (
    pathname === "/" ||
    pathname === "/index.html" ||
    pathname === "/icon.ico" ||
    pathname === "/manifest.webmanifest" ||
    pathname === "/waterdrop-sw.js" ||
    pathname.startsWith("/assets/")
  ) {
    await serveStatic({ req, res, pathname, rendererDir });
    return;
  }

  sendJson(res, 404, { error: "Not found" });
}

async function handleApi({ req, res, url, relative, store, getPort, getHttpsPort, getHttpsPorts, eventClients }) {
  if (relative.startsWith(BASE_PATH + "/api/")) {
    relative = relative.slice(BASE_PATH.length);
  }

  if (req.method === "GET" && relative === "/api/info") {
    const network = await tailscale.inspect(getPort(), {
      httpsPort: getHttpsPort?.(),
      httpsPorts: getHttpsPorts?.(),
    });
    const qrPayload = network.pairUrl || network.preferredUrl;
    const qrSvg = await QRCode.toString(qrPayload, {
      type: "svg",
      margin: 1,
      color: { dark: "#08080a", light: "#ffffff" },
    });
    sendJson(res, 200, {
      name: "WaterDrop",
      version: pkg.version,
      basePath: BASE_PATH,
      retentionDays: store.retentionDays(),
      pairUrl: qrPayload,
      apkReleasesUrl: "https://github.com/MusicMaster4/WaterDrop/releases",
      network,
      qrSvg,
    });
    return;
  }

  if ((req.method === "GET" || req.method === "HEAD") && relative === "/api/ping") {
    // Lightweight reachability + identity probe used by the Android APK and
    // direct-origin probing to discover host name, version, and transfer ports.
    sendJson(res, 200, {
      ok: true,
      name: "WaterDrop",
      host: os.hostname(),
      version: pkg.version,
      basePath: BASE_PATH,
      port: getPort(),
      httpsPorts: getHttpsPorts?.() || [],
    });
    return;
  }

  if (req.method === "POST" && relative === "/api/lan-transfer") {
    const id = req.headers["x-waterdrop-transfer-id"];
    if (req.headers.origin || !isValidFileId(id)) return sendJson(res, 403, { error: "Private action required" });
    const direction = req.headers["x-waterdrop-direction"];
    if (store.getFolder(id)) return sendJson(res, 404, { error: "File required" });
    const ticket = store.lanTransfers.issue(id, direction);
    return sendJson(res, ticket ? 200 : 404, ticket || { error: "LAN transfer unavailable" });
  }

  if (req.method === "POST" && relative === "/api/tailscale/serve") {
    const result = await tailscale.configureServe(getPort());
    sendJson(res, result.ok ? 200 : 500, result);
    return;
  }

  const share = relative.match(/^\/api\/shares\/([a-f0-9-]+|limit)$/);
  if (share) {
    // Require an explicit same-origin action or the native Android client.
    // A plain cross-site form cannot set this header.
    if (req.headers["x-waterdrop-share"] !== "1" ||
        (req.headers.origin && req.headers.origin !== "http://" + req.headers.host &&
         req.headers.origin !== "https://" + req.headers.host &&
         req.headers.origin !== process.env.WATERDROP_RENDERER_URL)) {
      return sendJson(res, 403, { error: "Private action required" });
    }
    const id = share[1];
    if (id === "limit" && req.method === "PATCH") {
      const { limit } = await readRequestJson(req);
      if (!validLimit(limit)) return sendJson(res, 400, { error: "Choose 1–100 accesses" });
      store.settings.shareLimit = limit;
      await store.saveSettings();
      store.notifyFilesChanged("share-settings");
      return sendJson(res, 200, { limit });
    }
    const file = store.get(id);
    if (!file || file.kind === "folder") return sendJson(res, 404, { error: "File unavailable" });
    if (req.method === "DELETE") {
      store.shares.revoke(id);
      return sendJson(res, 200, { ok: true });
    }
    if (req.method === "POST") {
      try {
        return sendJson(res, 201, await store.shares.create(id, () => req.socket.destroyed));
      } catch (err) {
        if (err.pending) {
          return sendJson(res, 503, { pending: true, error: "The external address is still being published. Try again in a few minutes." });
        }
        return sendJson(res, 503, { error: "Could not start the secure tunnel. Check the PC connection and try again." });
      }
    }
    return sendJson(res, 405, { error: "Method not allowed" });
  }

  if (req.method === "GET" && relative === "/api/files") {
    await store.cleanupExpired();
    sendJson(res, 200, {
      files: store.list(),
      pending: store.listPendingUploads(),
      deletedUploads: store.listDeletedUploadIds(),
      settings: store.settings,
    });
    return;
  }

  if (req.method === "GET" && relative === "/api/events") {
    handleEvents(req, res, store, eventClients);
    return;
  }

  if (req.method === "POST" && relative === "/api/files") {
    await handleUpload(req, res, store);
    return;
  }

  if (req.method === "POST" && relative === "/api/files/raw") {
    await handleRawUpload(req, res, store);
    return;
  }

  if (req.method === "POST" && relative === "/api/folders") {
    const body = await readRequestJson(req);
    const folder = await store.createFolder({ name: body.name });
    sendJson(res, 201, { folder });
    return;
  }

  if (req.method === "DELETE" && relative === "/api/files") {
    const deleted = await store.clear();
    sendJson(res, 200, { ok: true, deleted });
    return;
  }

  const uploadMatch = relative.match(/^\/api\/uploads\/([a-f0-9-]+)(?:\/(status))?$/);
  if (uploadMatch) {
    const id = uploadMatch[1];
    const action = uploadMatch[2];
    if (req.method === "GET" && action === "status") {
      sendJson(res, 200, store.getUploadSessionStatus(id));
      return;
    }
    if (req.method === "DELETE" && !action) {
      const result = await store.cancelUpload(id);
      sendJson(res, result.ok ? 200 : 400, result.ok ? result : { error: "Invalid upload id" });
      return;
    }
  }

  const folderMatch = relative.match(/^\/api\/folders\/([a-f0-9-]+)$/);
  if (folderMatch) {
    const id = folderMatch[1];
    if (req.method === "PATCH") {
      const body = await readRequestJson(req);
      const folder = await store.renameFolder(id, body.name);
      sendJson(res, folder ? 200 : 404, folder ? { folder } : { error: "Folder not found" });
      return;
    }
  }

  const fileMatch = relative.match(/^\/api\/files\/([a-f0-9-]+)(?:\/(download|preview|chunk|frames))?$/);
  if (fileMatch) {
    const id = fileMatch[1];
    const action = fileMatch[2];
    if (req.method === "GET" && action === "frames") {
      const file = store.get(id);
      if (!file || !file.storedName || !videoFile(file)) return sendJson(res, 404, { error: "Video unavailable" });
      const current = () => store.get(id) === file;
      const frames = await store.frames(file, 'http://127.0.0.1:' + getPort() + BASE_PATH + '/', current);
      if (!frames || !current()) return sendJson(res, 404, { error: "Preview unavailable" });
      res.writeHead(200, { ...corsHeaders(), "Cache-Control": "private, max-age=3600", "Content-Type": "image/jpeg" });
      return res.end(frames);
    }
    if ((req.method === "GET" || req.method === "HEAD") && action === "download") {
      await handleDownload(req, res, store, id);
      return;
    }
    if ((req.method === "GET" || req.method === "HEAD") && action === "chunk") {
      await handleDownloadChunk(req, res, store, id, url);
      return;
    }
    if (req.method === "PATCH" && !action) {
      const body = await readRequestJson(req);
      const file = await store.renameFile(id, body.name);
      sendJson(res, file ? 200 : 404, file ? { file } : { error: "File not found" });
      return;
    }
    if ((req.method === "GET" || req.method === "HEAD") && action === "preview") {
      await handlePreview(req, res, store, id);
      return;
    }
    if (req.method === "DELETE" && !action) {
      const deleted = await store.delete(id);
      sendJson(res, deleted ? 200 : 404, { ok: deleted });
      return;
    }
  }

  sendJson(res, 404, { error: "API route not found" });
}

async function handleRawUpload(req, res, store) {
  const originalName = decodeHeaderValue(req.headers["x-waterdrop-file-name"]) || "unnamed-file";
  const mimeType = cleanHeaderValue(req.headers["x-waterdrop-mime-type"]) || cleanMimeType(req.headers["content-type"]);
  const requestedId = cleanHeaderValue(req.headers["x-waterdrop-upload-id"]);
  const requestedFolderId = cleanHeaderValue(req.headers["x-waterdrop-folder-id"]);
  const folderId = isValidFileId(requestedFolderId) ? requestedFolderId : "";
  const id = isValidFileId(requestedId) ? requestedId : crypto.randomUUID();
  if (store.isDeletedUpload(id) || (folderId && store.isDeletedUpload(folderId))) {
    req.resume();
    sendJson(res, 200, { files: [], deleted: true, duplicate: true });
    return;
  }
  if (folderId && !store.getFolder(folderId)) {
    req.resume();
    sendJson(res, 404, { error: "Folder not found" });
    return;
  }
  const existingFile = store.get(id);
  const pendingSession = store.uploadSessions.get(id);
  if (existingFile && !pendingSession?.finalizing) {
    req.resume();
    sendJson(res, 200, { files: [toPublicFile(existingFile, store)], duplicate: true });
    return;
  }

  // Parallel multi-connection upload: each request carries one byte-range chunk.
  // The whole-file path below stays the fallback for small files and clients that
  // don't chunk.
  const chunkOffsetHeader = cleanHeaderValue(req.headers["x-waterdrop-chunk-offset"]);
  const totalSizeHeader = cleanHeaderValue(req.headers["x-waterdrop-total-size"]);
  if (chunkOffsetHeader !== "" && totalSizeHeader !== "") {
    await handleChunkUpload(req, res, store, {
      id,
      originalName,
      mimeType,
      folderId,
      chunkOffsetHeader,
      totalSizeHeader,
    });
    return;
  }

  if (pendingSession) {
    req.resume();
    sendJson(res, 409, { error: "Chunked upload in progress" });
    return;
  }
  const tempPath = path.join(store.tmpDir, `${id}.${crypto.randomUUID()}.upload`);
  const hash = crypto.createHash("sha256");
  const chunkEncoding = cleanHeaderValue(req.headers["x-waterdrop-chunk-encoding"]).toLowerCase();
  const declaredTotal = Number(
    cleanHeaderValue(req.headers["x-waterdrop-chunk-length"]) ||
    cleanHeaderValue(req.headers["x-waterdrop-total-size"]) ||
    cleanHeaderValue(req.headers["content-length"]) ||
    0
  );
  let crc = 0;
  let size = 0;

  const meter = new Transform({
    highWaterMark: UPLOAD_HIGH_WATER_MARK,
    transform(chunk, _encoding, callback) {
      size += chunk.length;
      hash.update(chunk);
      crc = crc32Update(crc, chunk);
      store.updatePendingProgress(id, size, declaredTotal);
      callback(null, chunk);
    },
  });

  // Announce the upload before streaming so every device shows a placeholder
  // while the bytes are still in flight.
  store.addPendingUpload({ id, name: originalName, size: declaredTotal });

  try {
    const decoder = createDecompressStream(chunkEncoding);
    const stages = decoder
      ? [req, decoder, meter, fs.createWriteStream(tempPath, { highWaterMark: UPLOAD_HIGH_WATER_MARK })]
      : [req, meter, fs.createWriteStream(tempPath, { highWaterMark: UPLOAD_HIGH_WATER_MARK })];
    await streamPipeline(...stages);
    const finishedElsewhere = store.get(id);
    if (finishedElsewhere) {
      await removeIfExists(tempPath);
      sendJson(res, 200, { files: [toPublicFile(finishedElsewhere, store)], duplicate: true });
      return;
    }
    const file = await store.addFromTemp({
      id,
      tempPath,
      originalName,
      mimeType,
      size,
      sha256: hash.digest("hex"),
      crc32: crc >>> 0,
      folderId,
    });
    if (!file) {
      sendJson(res, 200, { files: [], deleted: true, duplicate: true });
      return;
    }
    sendJson(res, 201, { files: [file] });
  } catch (err) {
    store.removePendingUpload(id, "upload-failed");
    await removeIfExists(tempPath);
    if (req.aborted) {
      err.code = "UPLOAD_ABORTED";
      throw err;
    }
    sendJson(res, 500, { error: `Upload failed: ${err.message}` });
  }
}

async function handleChunkUpload(req, res, store, { id, originalName, mimeType, folderId, chunkOffsetHeader, totalSizeHeader }) {
  const offset = Number(chunkOffsetHeader);
  const totalSize = Number(totalSizeHeader);
  const encoding = cleanHeaderValue(req.headers["x-waterdrop-chunk-encoding"]).toLowerCase();
  const uncompressedLengthHeader = cleanHeaderValue(req.headers["x-waterdrop-chunk-length"]);
  const length = Number(uncompressedLengthHeader || cleanHeaderValue(req.headers["content-length"]));
  if (
    !Number.isSafeInteger(offset) || offset < 0 ||
    !Number.isSafeInteger(totalSize) || totalSize <= 0 ||
    !Number.isSafeInteger(length) || length <= 0 ||
    offset + length > totalSize ||
    (encoding && encoding !== "gzip" && encoding !== "deflate-raw")
  ) {
    req.resume();
    sendJson(res, 400, { error: "Invalid upload chunk" });
    return;
  }

  try {
    const session = await store.writeUploadChunk({
      id,
      name: originalName,
      mimeType,
      folderId,
      totalSize,
      offset,
      length,
      encoding,
      req,
    });

    // A timed-out request can retry while the final hash or metadata save is
    // pending. Share the commit, including its failure, with every such retry.
    if (session.receivedBytes === session.totalSize) {
      const duplicate = Boolean(session.finalizing);
      if (!duplicate) {
        session.finalizing = store.finalizeUploadSession({ id, originalName, mimeType })
          .catch(async (err) => {
            if (store.uploadSessions.get(id) === session) await store.abortUploadSession(id, "upload-failed");
            throw err;
          })
          .finally(() => {
            if (store.uploadSessions.get(id) === session) store.uploadSessions.delete(id);
          });
      }
      const file = await session.finalizing;
      if (!file) sendJson(res, 200, { files: [], deleted: true, duplicate: true });
      else if (duplicate) sendJson(res, 200, { files: [file], duplicate: true });
      else sendJson(res, 201, { files: [file] });
      return;
    }

    sendJson(res, 200, { ok: true, received: session.receivedBytes, total: session.totalSize });
  } catch (err) {
    if (req.aborted || err?.code === "UPLOAD_ABORTED") {
      err.code = "UPLOAD_ABORTED";
      throw err;
    }
    // One failed chunk doesn't kill the file — the client just retries it.
    sendJson(res, err.code === "UPLOAD_CONFLICT" ? 409 : 500, { error: `Chunk failed: ${err.message}` });
  }
}

async function handleShareTarget({ req, res, store, redirectTo }) {
  if (req.method === "GET" || req.method === "HEAD") {
    redirect(res, redirectTo, 302);
    return;
  }
  if (req.method !== "POST") {
    sendJson(res, 405, { error: "Method not allowed" });
    return;
  }
  try {
    await handleUpload(req, res, store, { redirectTo });
  } catch (err) {
    if (err?.code === "UPLOAD_ABORTED") throw err;
    console.error("Share target upload failed", err);
    if (!res.headersSent) {
      redirect(res, redirectTo, 303);
      return;
    }
    throw err;
  }
}

async function handleUpload(req, res, store, { redirectTo = "" } = {}) {
  const contentType = req.headers["content-type"] || "";
  if (!contentType.includes("multipart/form-data")) {
    if (redirectTo) {
      redirect(res, redirectTo, 303);
      return;
    }
    sendJson(res, 415, { error: "Expected multipart/form-data" });
    return;
  }

  const busboy = Busboy({
    headers: req.headers,
    highWaterMark: UPLOAD_HIGH_WATER_MARK,
    fileHwm: UPLOAD_HIGH_WATER_MARK,
    limits: { files: 128 },
  });
  const uploadPromises = [];
  const tempPaths = [];
  const pendingIds = [];
  const fields = new Map();

  busboy.on("file", (_fieldName, fileStream, info) => {
    const originalName = info.filename || "unnamed-file";
    const id = crypto.randomUUID();
    const tempPath = path.join(store.tmpDir, `${id}.upload`);
    tempPaths.push(tempPath);
    pendingIds.push(id);
    // Per-file size isn't known upfront in multipart, so the placeholder shows
    // the name and a shimmer until the real file lands.
    store.addPendingUpload({ id, name: originalName, size: 0 });
    const hash = crypto.createHash("sha256");
    let crc = 0;
    let size = 0;

    const meter = new Transform({
      highWaterMark: UPLOAD_HIGH_WATER_MARK,
      transform(chunk, _encoding, callback) {
        size += chunk.length;
        hash.update(chunk);
        crc = crc32Update(crc, chunk);
        store.updatePendingProgress(id, size, 0);
        callback(null, chunk);
      },
    });

    const promise = streamPipeline(
      fileStream,
      meter,
      fs.createWriteStream(tempPath, { highWaterMark: UPLOAD_HIGH_WATER_MARK })
    ).then(() =>
      store.addFromTemp({
        id,
        tempPath,
        originalName,
        mimeType: info.mimeType,
        size,
        sha256: hash.digest("hex"),
        crc32: crc >>> 0,
      })
    );

    uploadPromises.push(promise);
  });

  busboy.on("field", (name, value) => {
    if (!fields.has(name)) fields.set(name, value);
  });

  let aborted = false;
  busboy.on("error", (err) => {
    if (!aborted) console.error("Upload parser failed", err);
  });

  req.pipe(busboy);

  try {
    await new Promise((resolve, reject) => {
      req.on("aborted", () => {
        aborted = true;
        const err = new Error("Upload aborted");
        err.code = "UPLOAD_ABORTED";
        reject(err);
      });
      busboy.on("finish", resolve);
      busboy.on("error", reject);
    });
  } catch (err) {
    if (err.code === "UPLOAD_ABORTED") {
      await Promise.allSettled(uploadPromises);
      await Promise.allSettled(tempPaths.map((tempPath) => removeIfExists(tempPath)));
      pendingIds.forEach((id) => store.removePendingUpload(id, "upload-failed"));
      throw err;
    }
    throw err;
  }

  if (redirectTo && uploadPromises.length === 0) {
    const sharedText = buildSharedTextUpload(fields);
    if (sharedText) {
      const id = crypto.randomUUID();
      const tempPath = path.join(store.tmpDir, `${id}.upload`);
      tempPaths.push(tempPath);
      pendingIds.push(id);
      store.addPendingUpload({ id, name: sharedText.name, size: sharedText.body.length });
      uploadPromises.push(
        fsp.writeFile(tempPath, sharedText.body).then(() =>
          store.addFromTemp({
            id,
            tempPath,
            originalName: sharedText.name,
            mimeType: "text/plain",
            size: sharedText.body.length,
            sha256: crypto.createHash("sha256").update(sharedText.body).digest("hex"),
          })
        )
      );
    }
  }

  try {
    const files = await Promise.all(uploadPromises);
    if (redirectTo) {
      redirect(res, redirectTo, 303);
      return;
    }
    sendJson(res, 201, { files });
  } catch (err) {
    await Promise.allSettled(tempPaths.map((tempPath) => removeIfExists(tempPath)));
    pendingIds.forEach((id) => store.removePendingUpload(id, "upload-failed"));
    if (redirectTo) {
      redirect(res, redirectTo, 303);
      return;
    }
    sendJson(res, 500, { error: `Upload failed: ${err.message}` });
  }
}

function buildSharedTextUpload(fields) {
  const title = cleanSharedText(fields.get("title"));
  const text = cleanSharedText(fields.get("text"));
  const url = cleanSharedText(fields.get("url"));
  const lines = [];
  if (title) lines.push(title);
  if (url) lines.push(url);
  if (text && text !== url) lines.push(text);
  if (!lines.length) return null;

  const body = Buffer.from(`${lines.join("\n\n")}\n`, "utf8");
  const safeTitle = (title || "shared-link")
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
  return {
    body,
    name: `${safeTitle || "shared-link"}.txt`,
  };
}

function cleanSharedText(value) {
  return typeof value === "string" ? value.trim() : "";
}

async function handleDownload(req, res, store, id) {
  const file = store.get(id);
  if (file?.kind === "folder") {
    await sendFolderZip({ req, res, store, folder: file });
    return;
  }
  // An accelerated download issues many parallel range requests for one file;
  // it tags every request but the first with X-WaterDrop-No-Count so the file
  // still registers as a single logical download.
  const noCount = cleanHeaderValue(req.headers["x-waterdrop-no-count"]);
  await sendStoredFile({
    req,
    res,
    store,
    id,
    disposition: "attachment",
    cacheControl: "private, max-age=0, no-transform",
    recordDownload: !noCount,
  });
}

// High-speed byte-slice download endpoint for parallel transfers. Unlike Range
// requests (206), returning 200 OK lets us transparently apply fast streaming
// gzip (level 1) on compressible files without violating HTTP Range semantics —
// the browser's C++ network stack decompresses automatically at wire speed.
async function handleDownloadChunk(req, res, store, id, url) {
  const file = store.get(id);
  if (!file || file.kind === "folder") {
    sendJson(res, 404, { error: "File not found" });
    return;
  }

  const filePath = store.pathFor(file);
  let readEntry;
  try {
    readEntry = await store.acquireReadHandle(filePath);
  } catch {
    sendJson(res, 404, { error: "File payload is missing" });
    return;
  }

  let released = false;
  const releaseEntry = () => {
    if (released) return;
    released = true;
    store.releaseReadHandle(filePath, readEntry);
  };

  try {
    const fileSize = readEntry.size;
    const offset = Number(url.searchParams.get("offset"));
    const length = Number(url.searchParams.get("length"));
    if (
      !Number.isInteger(offset) || offset < 0 ||
      !Number.isInteger(length) || length <= 0 ||
      offset + length > fileSize
    ) {
      releaseEntry();
      sendJson(res, 400, { error: "Invalid download chunk range" });
      return;
    }

    const noCount = cleanHeaderValue(req.headers["x-waterdrop-no-count"]);
    if (!noCount && req.method !== "HEAD") {
      recordDownloadAfterResponse(res, store, id);
    }

    const acceptsGzip = /\bgzip\b/i.test(String(req.headers["accept-encoding"] || ""));
    const useGzip =
      req.method !== "HEAD" &&
      acceptsGzip &&
      length >= COMPRESSIBLE_MIN_BYTES &&
      (await isFileCompressible(file, filePath, fileSize));

    const headers = {
      ...corsHeaders(),
      "Cache-Control": "private, max-age=0, no-transform",
      "Content-Type": "application/octet-stream",
      "X-Content-Type-Options": "nosniff",
      "X-WaterDrop-Uncompressed-Length": String(length),
    };

    if (useGzip) {
      releaseEntry();
      headers["Content-Encoding"] = "gzip";
      headers["Vary"] = "Accept-Encoding";
      headers["X-WaterDrop-Compressed"] = "1";
      res.writeHead(200, headers);
      const fileStream = fs.createReadStream(filePath, {
        start: offset,
        end: offset + length - 1,
        highWaterMark: Math.min(DOWNLOAD_HIGH_WATER_MARK, length),
      });
      const gzip = zlib.createGzip({ level: 1, chunkSize: 128 * 1024 });
      const destroyAll = (err) => {
        fileStream.destroy();
        gzip.destroy();
        if (err && !res.destroyed) res.destroy(err);
      };
      fileStream.on("error", destroyAll);
      gzip.on("error", destroyAll);
      res.on("close", () => {
        fileStream.destroy();
        gzip.destroy();
      });
      fileStream.pipe(gzip).pipe(res);
      return;
    }

    headers["Content-Length"] = String(length);
    res.writeHead(200, headers);
    if (req.method === "HEAD") {
      releaseEntry();
      res.end();
      return;
    }
    await streamHandleRangeToResponse(res, readEntry.handle, offset, length);
    releaseEntry();
  } catch (err) {
    releaseEntry();
    if (!res.headersSent) throw err;
    if (!res.destroyed) res.destroy(err);
  }
}

async function handlePreview(req, res, store, id) {
  const file = store.get(id);
  if (file?.kind === "folder") {
    sendJson(res, 415, { error: "Folders can be downloaded as ZIP files." });
    return;
  }
  await sendStoredFile({
    req,
    res,
    store,
    id,
    disposition: "inline",
    cacheControl: "private, max-age=60, no-transform",
    recordDownload: false,
  });
}

async function sendFolderZip({ req, res, store, folder }) {
  const entries = await buildZipEntries(store, folder);
  const totalSize = calculateZipSize(entries);
  const encodedName = encodeRFC5987(ensureZipName(folder.name));
  res.writeHead(200, {
    ...corsHeaders(),
    "Cache-Control": "private, max-age=0, no-transform",
    "Content-Disposition": `attachment; filename="${asciiFileName(ensureZipName(folder.name))}"; filename*=UTF-8''${encodedName}`,
    "Content-Length": String(totalSize),
    "Content-Type": "application/zip",
    "X-Content-Type-Options": "nosniff",
  });
  if (req.method === "HEAD") {
    res.end();
    return;
  }
  recordDownloadAfterResponse(res, store, folder.id);
  try {
    await writeZipToStream(entries, res);
  } catch (err) {
    if (!res.destroyed) res.destroy(err);
  }
}

async function sendStoredFile({ req, res, store, id, disposition, cacheControl, recordDownload }) {
  const file = store.get(id);
  if (!file) {
    sendJson(res, 404, { error: "File not found" });
    return;
  }

  const filePath = store.pathFor(file);
  let stat;
  try {
    stat = await fsp.stat(filePath);
  } catch {
    sendJson(res, 404, { error: "File payload is missing" });
    return;
  }

  const range = parseRange(req.headers.range, stat.size);
  const encodedName = encodeRFC5987(file.name);
  const commonHeaders = {
    ...corsHeaders(),
    "Accept-Ranges": "bytes",
    "Cache-Control": cacheControl,
    "Content-Disposition": `${disposition}; filename="${asciiFileName(file.name)}"; filename*=UTF-8''${encodedName}`,
    "Content-Type": file.mimeType || "application/octet-stream",
    "Content-Security-Policy": "sandbox; default-src 'none'",
    "ETag": `"sha256-${file.sha256}"`,
    "Last-Modified": new Date(file.createdAt).toUTCString(),
    "X-Content-Type-Options": "nosniff",
    "X-WaterDrop-SHA256": file.sha256,
  };

  if (range && range.invalid) {
    res.writeHead(416, { ...commonHeaders, "Content-Range": `bytes */${stat.size}` });
    res.end();
    return;
  }

  // The ETag is the file's content hash, so a matching If-None-Match means the
  // client already holds these exact bytes — answer 304 and skip the transfer.
  if (!range && cleanHeaderValue(req.headers["if-none-match"]) === commonHeaders.ETag) {
    res.writeHead(304, commonHeaders);
    res.end();
    return;
  }

  if (recordDownload && req.method !== "HEAD") recordDownloadAfterResponse(res, store, id);

  if (range) {
    res.writeHead(206, {
      ...commonHeaders,
      "Content-Length": range.end - range.start + 1,
      "Content-Range": `bytes ${range.start}-${range.end}/${stat.size}`,
    });
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    pipeFileToResponse(res, filePath, {
      start: range.start,
      end: range.end,
      highWaterMark: Math.min(DOWNLOAD_HIGH_WATER_MARK, range.end - range.start + 1),
    });
    return;
  }

  res.writeHead(200, {
    ...commonHeaders,
    "Content-Length": stat.size,
  });
  if (req.method === "HEAD") {
    res.end();
    return;
  }
  pipeFileToResponse(res, filePath, { highWaterMark: DOWNLOAD_HIGH_WATER_MARK });
}

function pipeFileToResponse(res, filePath, options) {
  const fileStream = fs.createReadStream(filePath, options);
  fileStream.on("error", (err) => {
    if (!res.destroyed) res.destroy(err);
  });
  res.on("close", () => fileStream.destroy());
  fileStream.pipe(res);
}

// Double-buffered positioned reader over a shared open FileHandle: starts
// disk read N+1 before writing buffer N to the socket so disk I/O overlaps
// completely with TCP flushing, with zero per-chunk open/stat/close overhead.
async function streamHandleRangeToResponse(res, handle, offset, length) {
  const block = Math.min(DOWNLOAD_HIGH_WATER_MARK, length);
  const buffers = [Buffer.allocUnsafe(block)];
  if (length > block) buffers.push(Buffer.allocUnsafe(Math.min(block, length - block)));

  async function readBlock(index, position) {
    const buf = buffers[index % 2];
    const count = Math.min(buf.length, length - position);
    let filled = 0;
    while (filled < count) {
      const { bytesRead } = await handle.read(buf, filled, count - filled, offset + position + filled);
      if (!bytesRead) throw new Error("Unexpected EOF reading download");
      filled += bytesRead;
    }
    return count === buf.length ? buf : buf.subarray(0, count);
  }

  let index = 0;
  let sent = 0;
  let pending = readBlock(index, sent);
  try {
    while (pending && !res.destroyed) {
      const data = await pending;
      if (res.destroyed) return;
      sent += data.length;
      pending = sent < length ? readBlock(++index, sent) : null;
      // Observe prefetch errors even when a slow client delays the next await.
      pending?.catch(() => {});
      // Only the write callback guarantees the buffer is safe to reuse.
      await new Promise((resolve, reject) => {
        const onClose = () => resolve();
        res.once("close", onClose);
        res.write(data, (err) => {
          res.off("close", onClose);
          if (err) reject(err);
          else resolve();
        });
      });
    }
    if (!res.destroyed) res.end();
  } finally {
    // Do not release the shared handle until the speculative read finishes.
    await pending?.catch(() => {});
  }
}

// Stream one upload chunk straight into the session's shared open FileHandle at
// its byte offset, double-buffering coalesced pwrite calls so the TCP socket
// keeps draining while disk writes run concurrently, and retaining in-order
// chunk buffers within a bounded RAM ring so incremental hashing skips disk reads.
function writeRequestToHandle({ session, offset, expectedLength, encoding, req, onBytes }) {
  return new Promise((resolve, reject) => {
    let decoder = null;
    try {
      decoder = createDecompressStream(encoding);
    } catch (err) {
      reject(err);
      return;
    }
    const source = decoder ? req.pipe(decoder) : req;
    const keepForHash =
      offset >= session.hashedOffset &&
      session.hashCacheBytes + expectedLength <= SESSION_HASH_CACHE_MAX_BYTES;
    if (keepForHash) session.hashCacheBytes += expectedLength;
    const hashParts = keepForHash ? [] : null;
    let hashCacheCommitted = false;

    let settled = false;
    let written = 0;
    let writePos = offset;
    let pending = [];
    let pendingBytes = 0;
    let inFlightDiskBytes = 0;
    let writeChain = Promise.resolve();
    let writeErr = null;

    const releaseHashReservation = () => {
      if (keepForHash && !hashCacheCommitted) {
        hashCacheCommitted = true;
        session.hashCacheBytes = Math.max(0, session.hashCacheBytes - expectedLength);
      }
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      releaseHashReservation();
      if (decoder && !decoder.destroyed) decoder.destroy();
      writeChain.catch(() => {}).finally(() => reject(err));
    };

    const enqueueWrite = () => {
      if (pendingBytes === 0) return;
      const merged = pending.length === 1 ? pending[0] : Buffer.concat(pending, pendingBytes);
      if (hashParts) hashParts.push(merged);
      const batchBytes = pendingBytes;
      const batchPos = writePos;
      pending = [];
      pendingBytes = 0;
      writePos += batchBytes;
      inFlightDiskBytes += batchBytes;
      writeChain = writeChain.then(async () => {
        try {
          if (session.aborted || !session.handle) {
            const err = new Error("Upload session aborted");
            err.code = "UPLOAD_ABORTED";
            throw err;
          }
          let posInBuf = 0;
          while (posInBuf < merged.length) {
            const { bytesWritten } = await session.handle.write(
              merged,
              posInBuf,
              merged.length - posInBuf,
              batchPos + posInBuf
            );
            if (bytesWritten <= 0) throw new Error("Short disk write");
            posInBuf += bytesWritten;
          }
        } catch (err) {
          if (!writeErr) writeErr = err;
        } finally {
          inFlightDiskBytes = Math.max(0, inFlightDiskBytes - batchBytes);
          if (!settled && source.isPaused?.() && inFlightDiskBytes < CHUNK_WRITE_MAX_INFLIGHT_BYTES / 2) {
            source.resume();
          }
        }
      });
    };

    if (decoder) {
      req.on("error", (err) => decoder.destroy(err));
      req.on("aborted", () => {
        const err = new Error("Upload aborted");
        err.code = "UPLOAD_ABORTED";
        decoder.destroy(err);
      });
    } else {
      req.on("aborted", () => {
        const err = new Error("Upload aborted");
        err.code = "UPLOAD_ABORTED";
        fail(err);
      });
    }

    source.on("data", (chunk) => {
      if (settled) return;
      if (writeErr) {
        fail(writeErr);
        return;
      }
      if (session.aborted || !session.handle) {
        const err = new Error("Upload session aborted");
        err.code = "UPLOAD_ABORTED";
        fail(err);
        return;
      }
      written += chunk.length;
      if (written > expectedLength) {
        fail(new Error(`Chunk exceeded expected length (${written} > ${expectedLength})`));
        return;
      }
      pending.push(chunk);
      pendingBytes += chunk.length;
      onBytes?.(written);
      if (pendingBytes >= CHUNK_WRITE_COALESCE_BYTES) {
        enqueueWrite();
        if (inFlightDiskBytes >= CHUNK_WRITE_MAX_INFLIGHT_BYTES) {
          source.pause();
        }
      }
    });

    source.on("error", fail);
    source.on("end", () => {
      if (settled) return;
      enqueueWrite();
      writeChain.then(() => {
        if (settled) return;
        if (writeErr) {
          fail(writeErr);
          return;
        }
        if (hashParts && written === expectedLength && !session.hashCache.has(offset)) {
          hashCacheCommitted = true;
          session.hashCache.set(offset, hashParts);
        } else {
          releaseHashReservation();
        }
        settled = true;
        resolve(written);
      }, fail);
    });
  });
}

// Advance SHA-256 + CRC32 incrementally over every contiguous completed chunk
// starting at session.hashedOffset — hashing directly from the bounded RAM ring
// when available and falling back to handle.read() for out-of-order chunks.
function scheduleSessionIncrementalHash(session) {
  session.hashChain = session.hashChain
    .catch(() => {})
    .then(async () => {
      if (session.aborted || !session.handle) return;
      while (!session.aborted && session.handle && session.received.has(session.hashedOffset)) {
        const curOffset = session.hashedOffset;
        const chunkLen = session.received.get(curOffset);
        const cachedParts = session.hashCache?.get(curOffset);
        if (cachedParts) {
          session.hashCache.delete(curOffset);
          session.hashCacheBytes = Math.max(0, session.hashCacheBytes - chunkLen);
          for (let i = 0; i < cachedParts.length; i += 1) {
            const part = cachedParts[i];
            session.hash.update(part);
            session.crc32 = crc32Update(session.crc32, part);
          }
          session.hashedOffset += chunkLen;
          continue;
        }
        if (!session.hashScratch) {
          session.hashScratch = Buffer.allocUnsafe(DOWNLOAD_HIGH_WATER_MARK);
        }
        const scratch = session.hashScratch;
        let remaining = chunkLen;
        let readPos = curOffset;
        while (remaining > 0) {
          if (session.aborted || !session.handle) return;
          const toRead = Math.min(scratch.length, remaining);
          const { bytesRead } = await session.handle.read(scratch, 0, toRead, readPos);
          if (bytesRead <= 0) return;
          const slice = bytesRead === scratch.length ? scratch : scratch.subarray(0, bytesRead);
          session.hash.update(slice);
          session.crc32 = crc32Update(session.crc32, slice);
          readPos += bytesRead;
          remaining -= bytesRead;
        }
        session.hashedOffset += chunkLen;
      }
    });
}

// Half-open ranges. Search the merged runs, not the per-chunk retry map.
function firstRangeAfter(ranges, offset) {
  let low = 0;
  let high = ranges.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (ranges[mid].end <= offset) low = mid + 1;
    else high = mid;
  }
  return low;
}

function overlapsUploadRange(session, start, end) {
  const next = session.covered[firstRangeAfter(session.covered, start)];
  if (next && next.start < end) return true;
  for (const [offset, write] of session.writing) {
    if (offset < end && offset + write.length > start) return true;
  }
  return false;
}

function addCommittedRange(ranges, start, end) {
  const index = firstRangeAfter(ranges, start);
  const left = ranges[index - 1];
  const right = ranges[index];
  if (left?.end === start) {
    left.end = end;
    if (right?.start === end) {
      left.end = right.end;
      ranges.splice(index, 1);
    }
  } else if (right?.start === end) {
    right.start = start;
  } else {
    ranges.splice(index, 0, { start, end });
  }
}

async function waitForSessionWrites(session) {
  await Promise.allSettled(Array.from(session.writing.values(), (write) => write.done));
}

async function closeSessionHandle(session) {
  const handle = session?.handle;
  if (session) {
    session.hashScratch = null;
    session.hashCache?.clear();
    session.hashCacheBytes = 0;
  }
  if (!handle) return;
  session.handle = null;
  try {
    await handle.close();
  } catch {}
}

async function closeSessionResources(session) {
  if (!session) return;
  try {
    await session.ready;
  } catch {}
  await waitForSessionWrites(session);
  try {
    await session.hashChain;
  } catch {}
  await closeSessionHandle(session);
}

async function drainReadable(stream) {
  if (!stream || stream.readableEnded) return;
  for await (const _chunk of stream) {
    /* drain */
  }
}

function createDecompressStream(encoding) {
  if (!encoding || encoding === "identity") return null;
  if (encoding === "gzip") return zlib.createGunzip({ chunkSize: 128 * 1024 });
  if (encoding === "deflate-raw") return zlib.createInflateRaw({ chunkSize: 128 * 1024 });
  throw new Error(`Unsupported chunk encoding: ${encoding}`);
}

function createAbortError() {
  const err = new Error("Aborted");
  err.name = "AbortError";
  err.code = "ABORT_ERR";
  return err;
}

// Fallback full-file SHA-256 + CRC32 computation (only used if chunks arrived
// with unexpected overlapping ranges that bypassed incremental hashing).
function hashAndCrcFile(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    let crc = 0;
    const stream = fs.createReadStream(filePath, { highWaterMark: LOCAL_TRANSFER_HIGH_WATER_MARK });
    stream.on("data", (chunk) => {
      hash.update(chunk);
      crc = crc32Update(crc, chunk);
    });
    stream.on("error", reject);
    stream.on("end", () => resolve({ sha256: hash.digest("hex"), crc32: crc >>> 0 }));
  });
}

async function copyFileWithProgress(sourcePath, destinationPath, { onProgress, signal } = {}) {
  if (signal?.aborted) throw createAbortError();
  const stat = await fsp.stat(sourcePath);
  const totalBytes = stat.size;
  if (!onProgress && !signal) {
    await fsp.copyFile(sourcePath, destinationPath);
    return;
  }
  let copied = 0;
  let lastEmitAt = 0;
  const readStream = fs.createReadStream(sourcePath, { highWaterMark: LOCAL_TRANSFER_HIGH_WATER_MARK });
  const writeStream = fs.createWriteStream(destinationPath, { highWaterMark: LOCAL_TRANSFER_HIGH_WATER_MARK });
  const meter = new Transform({
    highWaterMark: LOCAL_TRANSFER_HIGH_WATER_MARK,
    transform(chunk, _encoding, callback) {
      copied += chunk.length;
      const now = Date.now();
      if (onProgress && (now - lastEmitAt >= 60 || copied >= totalBytes)) {
        lastEmitAt = now;
        onProgress({ loadedBytes: copied, totalBytes });
      }
      callback(null, chunk);
    },
  });

  try {
    await streamPipeline(readStream, meter, writeStream, signal ? { signal } : {});
    onProgress?.({ loadedBytes: copied, totalBytes });
  } catch (err) {
    await removeIfExists(destinationPath).catch(() => {});
    throw err;
  }
}

function recordDownloadAfterResponse(res, store, id) {
  res.once("finish", () => {
    store.scheduleDownloadRecord(id);
  });
}

async function writeFolderZipToPath(store, folder, destination, { onProgress, signal } = {}) {
  const entries = await buildZipEntries(store, folder);
  const totalBytes = calculateZipSize(entries);
  const output = fs.createWriteStream(destination, { highWaterMark: LOCAL_TRANSFER_HIGH_WATER_MARK });
  try {
    await writeZipToStream(entries, output, { onProgress, totalBytes, signal });
  } catch (err) {
    output.destroy();
    await removeIfExists(destination).catch(() => {});
    throw err;
  }
}

async function buildZipEntries(store, folder) {
  const children = store.getFolderChildren(folder.id);
  const usedNames = new Set();
  const entries = [];
  for (const child of children) {
    const filePath = store.pathFor(child);
    const stat = await fsp.stat(filePath);
    if (stat.size > 0xffffffff) throw new Error("ZIP download does not support files over 4 GB");
    const name = uniqueArchiveName(usedNames, safeDisplayName(child.name));
    let crc32 = Number.isInteger(child.crc32) ? child.crc32 >>> 0 : null;
    if (crc32 === null) {
      crc32 = await crc32File(filePath);
      child.crc32 = crc32;
    }
    entries.push({
      name,
      path: filePath,
      size: stat.size,
      crc32,
      modifiedAt: child.createdAt || Date.now(),
    });
  }
  return entries;
}

function calculateZipSize(entries) {
  let total = 22; // End of Central Directory record
  for (const entry of entries) {
    const nameLen = Buffer.byteLength(entry.name, "utf8");
    total += 30 + nameLen + entry.size + 46 + nameLen;
  }
  return total;
}

async function writeZipToStream(entries, stream, { onProgress, totalBytes = 0, signal } = {}) {
  if (entries.length > 0xffff) throw new Error("ZIP download does not support more than 65535 files");
  const expectedTotal = totalBytes || calculateZipSize(entries);
  let offset = 0;
  let lastEmitAt = 0;
  const centralRecords = [];

  const emitProgress = (force = false) => {
    if (!onProgress) return;
    const now = Date.now();
    if (force || now - lastEmitAt >= 60) {
      lastEmitAt = now;
      onProgress({ loadedBytes: offset, totalBytes: expectedTotal });
    }
  };

  for (const entry of entries) {
    if (signal?.aborted) throw createAbortError();
    const nameBuffer = Buffer.from(entry.name, "utf8");
    const { time, date } = dosDateTime(entry.modifiedAt);
    const localOffset = offset;
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(0, 8);
    localHeader.writeUInt16LE(time, 10);
    localHeader.writeUInt16LE(date, 12);
    localHeader.writeUInt32LE(entry.crc32 >>> 0, 14);
    localHeader.writeUInt32LE(entry.size, 18);
    localHeader.writeUInt32LE(entry.size, 22);
    localHeader.writeUInt16LE(nameBuffer.length, 26);
    localHeader.writeUInt16LE(0, 28);
    await writeBuffer(stream, localHeader);
    await writeBuffer(stream, nameBuffer);
    offset += localHeader.length + nameBuffer.length;

    for await (const chunk of fs.createReadStream(entry.path, { highWaterMark: DOWNLOAD_HIGH_WATER_MARK })) {
      if (signal?.aborted) throw createAbortError();
      await writeBuffer(stream, chunk);
      offset += chunk.length;
      emitProgress();
    }

    centralRecords.push({ entry, nameBuffer, time, date, localOffset });
  }

  const centralStart = offset;
  for (const record of centralRecords) {
    if (signal?.aborted) throw createAbortError();
    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(20, 6);
    header.writeUInt16LE(0, 8);
    header.writeUInt16LE(0, 10);
    header.writeUInt16LE(record.time, 12);
    header.writeUInt16LE(record.date, 14);
    header.writeUInt32LE(record.entry.crc32 >>> 0, 16);
    header.writeUInt32LE(record.entry.size, 20);
    header.writeUInt32LE(record.entry.size, 24);
    header.writeUInt16LE(record.nameBuffer.length, 28);
    header.writeUInt16LE(0, 30);
    header.writeUInt16LE(0, 32);
    header.writeUInt16LE(0, 34);
    header.writeUInt16LE(0, 36);
    header.writeUInt32LE(0, 38);
    header.writeUInt32LE(record.localOffset, 42);
    await writeBuffer(stream, header);
    await writeBuffer(stream, record.nameBuffer);
    offset += header.length + record.nameBuffer.length;
  }

  const centralSize = offset - centralStart;
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(centralRecords.length, 8);
  end.writeUInt16LE(centralRecords.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(centralStart, 16);
  end.writeUInt16LE(0, 20);
  await writeBuffer(stream, end);
  offset += end.length;
  emitProgress(true);
  await endStream(stream);
}

function writeBuffer(stream, buffer) {
  return new Promise((resolve, reject) => {
    if (stream.destroyed) {
      reject(new Error("Stream closed"));
      return;
    }
    const onError = (err) => {
      cleanup();
      reject(err);
    };
    const onDrain = () => {
      cleanup();
      resolve();
    };
    const cleanup = () => {
      stream.off("error", onError);
      stream.off("drain", onDrain);
    };
    stream.once("error", onError);
    if (stream.write(buffer)) {
      cleanup();
      resolve();
      return;
    }
    stream.once("drain", onDrain);
  });
}

function endStream(stream) {
  return new Promise((resolve, reject) => {
    if (stream.writableEnded || stream.destroyed) {
      resolve();
      return;
    }
    stream.once("error", reject);
    stream.end(resolve);
  });
}

async function serveStatic({ req, res, pathname, rendererDir }) {
  if (req.method !== "GET" && req.method !== "HEAD") {
    sendJson(res, 405, { error: "Method not allowed" });
    return;
  }

  let relPath = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  if (relPath.includes("..")) {
    sendJson(res, 400, { error: "Bad static path" });
    return;
  }

  let filePath = path.join(rendererDir, relPath);
  if (!isPathInside(rendererDir, filePath)) {
    sendJson(res, 400, { error: "Bad static path" });
    return;
  }

  try {
    const stat = await fsp.stat(filePath);
    if (stat.isDirectory()) filePath = path.join(filePath, "index.html");
  } catch {
    filePath = path.join(rendererDir, "index.html");
  }

  const noStoreAsset = /(?:^|[\\/])(?:index\.html|waterdrop-sw\.js|manifest\.webmanifest)$/.test(filePath);
  let body = null;
  let size;
  try {
    if (req.method === "HEAD") {
      size = (await fsp.stat(filePath)).size;
    } else {
      // Renderer assets are deliberately read before headers are committed.
      // Streaming files directly out of an ASAR can fail after writeHead(),
      // which aborts the socket and is surfaced by Tailscale Serve as HTTP 502.
      body = await fsp.readFile(filePath);
      size = body.length;
    }
  } catch {
    sendJson(res, 503, { error: "Renderer has not been built yet. Run npm run build." });
    return;
  }

  res.writeHead(200, {
    ...corsHeaders(),
    "Cache-Control": noStoreAsset ? "no-store" : "public, max-age=31536000, immutable",
    "Content-Length": size,
    "Content-Type": mime.lookup(filePath) || "application/octet-stream",
  });
  if (req.method === "HEAD") {
    res.end();
    return;
  }
  res.end(body);
}

function handleEvents(req, res, store, eventClients) {
  res.writeHead(200, {
    ...corsHeaders(),
    "Cache-Control": "no-store, no-transform",
    "Connection": "keep-alive",
    "Content-Type": "text/event-stream; charset=utf-8",
    "X-Accel-Buffering": "no",
  });
  eventClients.add(res);
  res.write(": connected\n\n");

  const sendChange = (event) => writeSse(res, "files", event);
  const sendProgress = (event) => writeSse(res, "upload-progress", event);
  const sendNetwork = (event) => writeSse(res, "network", event);
  const heartbeat = setInterval(() => res.write(": keep-alive\n\n"), SSE_HEARTBEAT_MS);
  heartbeat.unref();
  store.on("files-changed", sendChange);
  store.on("upload-progress", sendProgress);
  store.on("network-changed", sendNetwork);

  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    eventClients.delete(res);
    store.off("files-changed", sendChange);
    store.off("upload-progress", sendProgress);
    store.off("network-changed", sendNetwork);
  };
  req.on("close", close);
  res.on("close", close);
}

function writeSse(res, event, payload) {
  res.write(`event: ${event}\n`);
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

function parseRange(header, size) {
  if (!header) return null;
  const match = String(header).match(/^bytes=(\d*)-(\d*)$/);
  if (!match) return { invalid: true };
  let start = match[1] === "" ? null : Number(match[1]);
  let end = match[2] === "" ? null : Number(match[2]);

  if (start === null && end === null) return { invalid: true };
  if (start === null) {
    const suffix = end;
    start = Math.max(size - suffix, 0);
    end = size - 1;
  } else if (end === null || end >= size) {
    end = size - 1;
  }

  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start < 0 || start >= size) {
    return { invalid: true };
  }
  return { start, end };
}

async function listenWithFallback(server, preferredPort, bindHost) {
  for (let offset = 0; offset < 30; offset += 1) {
    const port = preferredPort + offset;
    try {
      await new Promise((resolve, reject) => {
        const onError = (err) => {
          server.off("listening", onListening);
          reject(err);
        };
        const onListening = () => {
          server.off("error", onError);
          resolve();
        };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(port, bindHost);
      });
      return port;
    } catch (err) {
      if (err.code !== "EADDRINUSE") throw err;
    }
  }
  throw new Error("Could not find an open port for WaterDrop.");
}

function isAllowedRemote(remoteAddress) {
  const ip = normalizeAddress(remoteAddress);
  if (!ip) return false;
  if (ip === "127.0.0.1" || ip === "::1" || ip === "localhost") return true;
  if (ip.startsWith("127.") && require("node:net").isIPv4(ip)) return true;
  if (isTailscaleIpv4(ip)) return true;
  if (ip.toLowerCase().startsWith("fd7a:115c:a1e0:")) return true;
  return false;
}

function normalizeAddress(remoteAddress) {
  if (!remoteAddress) return "";
  if (remoteAddress.startsWith("::ffff:")) return remoteAddress.slice(7);
  return remoteAddress;
}

function isTailscaleIpv4(ip) {
  if (!require("node:net").isIPv4(ip)) return false;
  const parts = ip.split(".").map(Number);
  return parts.length === 4 && parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127;
}

function isValidFileId(id) {
  return typeof id === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
}

function toPublicFile(file, store = null) {
  if (file.kind === "folder") {
    const children = store ? store.getFolderChildren(file.id) : [];
    const size = children.reduce((sum, child) => sum + Number(child.size || 0), 0);
    return {
      id: file.id,
      kind: "folder",
      name: file.name,
      mimeType: "application/zip",
      size,
      itemCount: children.length,
      files: children.map((child) => toPublicFolderChild(child)),
      createdAt: file.createdAt,
      expiresAt: file.expiresAt,
      expiresInMs: Math.max(0, file.expiresAt - Date.now()),
      downloads: file.downloads || 0,
      lastDownloadedAt: file.lastDownloadedAt || null,
    };
  }
  return {
    ...toPublicFolderChild(file),
    expiresInMs: Math.max(0, file.expiresAt - Date.now()),
    downloads: file.downloads || 0,
    lastDownloadedAt: file.lastDownloadedAt || null,
  };
}

function toPublicFolderChild(file) {
  const linkUrl = webLink(file.linkUrl);
  const mimeType = videoFile(file) && !file.mimeType?.startsWith("video/")
    ? mime.lookup(file.name) || "video/mp4"
    : file.mimeType;
  return {
    id: file.id,
    kind: "file",
    name: file.name,
    mimeType,
    ...(linkUrl ? { linkUrl } : {}),
    size: file.size,
    sha256: file.sha256,
    createdAt: file.createdAt,
    expiresAt: file.expiresAt,
  };
}

function sendJson(res, status, payload) {
  const body = Buffer.from(JSON.stringify(payload));
  res.writeHead(status, {
    ...corsHeaders(),
    "Cache-Control": "no-store",
    "Content-Length": body.length,
    "Content-Type": "application/json; charset=utf-8",
  });
  res.end(body);
}

function corsHeaders() {
  return {
    "Access-Control-Allow-Headers": "X-WaterDrop-Share, Content-Type, Range, X-WaterDrop-File-Name, X-WaterDrop-Mime-Type, X-WaterDrop-Upload-Id, X-WaterDrop-Folder-Id, X-WaterDrop-Chunk-Offset, X-WaterDrop-Total-Size, X-WaterDrop-No-Count, X-WaterDrop-Chunk-Encoding, X-WaterDrop-Chunk-Length",
    "Access-Control-Allow-Methods": "GET, HEAD, POST, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Origin": "*",
    // Cache preflights so cross-origin chunk/range transfers to the direct HTTPS
    // origin don't pay an OPTIONS round-trip per request.
    "Access-Control-Max-Age": "600",
    "Access-Control-Expose-Headers": "Accept-Ranges, Content-Disposition, Content-Length, Content-Range, ETag, Last-Modified, X-WaterDrop-SHA256, X-WaterDrop-Uncompressed-Length, X-WaterDrop-Compressed",
  };
}

function redirect(res, location, status = 308) {
  res.writeHead(status, { Location: location });
  res.end();
}

async function readJson(filePath, fallback) {
  try {
    return JSON.parse(await fsp.readFile(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

function normalizeDeletedUploads(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const normalized = {};
  for (const [id, expiresAt] of Object.entries(value)) {
    if (isValidFileId(id) && Number(expiresAt || 0) > Date.now()) {
      normalized[id] = Number(expiresAt);
    }
  }
  return normalized;
}

async function readRequestJson(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(chunk);
    if (Buffer.concat(chunks).length > 64 * 1024) throw new Error("Request body too large");
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {};
  return JSON.parse(text);
}

async function writeJsonAtomic(filePath, value) {
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  await fsp.writeFile(tmpPath, `${JSON.stringify(value, null, 2)}\n`);
  await fsp.rename(tmpPath, filePath);
}

async function removeIfExists(filePath) {
  try {
    await fsp.unlink(filePath);
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }
}

async function removeDirIfExists(dirPath) {
  await fsp.rm(dirPath, { recursive: true, force: true });
}

function safeDisplayName(name) {
  const base = path.basename(String(name || "unnamed-file")).replace(/[<>:"/\\|?*\x00-\x1f]/g, "_");
  return base || "unnamed-file";
}

function safeExtension(name) {
  const ext = path.extname(safeDisplayName(name)).slice(0, 24);
  return ext.replace(/[^a-zA-Z0-9.]/g, "");
}

function ensureZipName(name) {
  const safeName = safeDisplayName(name || "folder");
  return /\.zip$/i.test(safeName) ? safeName : `${safeName}.zip`;
}

function uniqueArchiveName(usedNames, name) {
  const safeName = safeDisplayName(name);
  const parsed = path.parse(safeName);
  for (let i = 0; i < 1000; i += 1) {
    const candidate = i === 0 ? safeName : `${parsed.name} (${i})${parsed.ext}`;
    const key = candidate.toLowerCase();
    if (!usedNames.has(key)) {
      usedNames.add(key);
      return candidate;
    }
  }
  throw new Error("Could not find a unique ZIP entry name");
}

const INCOMPRESSIBLE_EXTENSIONS = new Set([
  ".jpg", ".jpeg", ".png", ".gif", ".webp", ".avif", ".heic", ".heif", ".jxl",
  ".mp4", ".m4v", ".mov", ".mkv", ".webm", ".avi", ".flv", ".3gp", ".m2ts",
  ".mp3", ".aac", ".m4a", ".ogg", ".opus", ".flac", ".wma",
  ".zip", ".rar", ".7z", ".gz", ".tgz", ".bz2", ".xz", ".zst", ".lz4", ".br",
  ".apk", ".ipa", ".jar", ".war", ".docx", ".xlsx", ".pptx", ".odt", ".ods", ".odp",
  ".epub", ".woff", ".woff2", ".deb", ".rpm", ".cab", ".dmg", ".pkg",
]);

function isLikelyIncompressible(name, mimeType) {
  const ext = path.extname(String(name || "")).toLowerCase();
  if (INCOMPRESSIBLE_EXTENSIONS.has(ext)) return true;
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

// Fast 32 KB compressibility probe cached per file so compressible files get
// 3x-15x faster wire transfers via gzip level 1, while incompressible binaries
// pay zero compression CPU overhead.
async function isFileCompressible(file, filePath, statSize) {
  if (statSize < COMPRESSIBLE_MIN_BYTES) return false;
  if (typeof file._compressible === "boolean") return file._compressible;
  if (isLikelyIncompressible(file.name, file.mimeType)) {
    file._compressible = false;
    return false;
  }
  let handle = null;
  try {
    const sampleSize = Math.min(statSize, COMPRESSIBLE_SAMPLE_BYTES);
    const sample = Buffer.allocUnsafe(sampleSize);
    handle = await fsp.open(filePath, "r");
    const { bytesRead } = await handle.read(sample, 0, sampleSize, 0);
    if (bytesRead < 1024) {
      file._compressible = false;
      return false;
    }
    const slice = bytesRead === sampleSize ? sample : sample.subarray(0, bytesRead);
    const compressed = zlib.gzipSync(slice, { level: 1 });
    file._compressible = compressed.length < bytesRead * 0.92;
    return file._compressible;
  } catch {
    return false;
  } finally {
    if (handle) await handle.close().catch(() => {});
  }
}

async function crc32File(filePath) {
  let crc = 0;
  for await (const chunk of fs.createReadStream(filePath, { highWaterMark: LOCAL_TRANSFER_HIGH_WATER_MARK })) {
    crc = crc32Update(crc, chunk);
  }
  return crc >>> 0;
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let value = i;
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[i] = value >>> 0;
  }
  return table;
})();

function crc32Update(crc, buffer) {
  if (typeof zlib.crc32 === "function") {
    return zlib.crc32(buffer, crc >>> 0) >>> 0;
  }
  let next = (crc ^ 0xffffffff) >>> 0;
  for (let i = 0; i < buffer.length; i += 1) {
    next = CRC32_TABLE[(next ^ buffer[i]) & 0xff] ^ (next >>> 8);
  }
  return (next ^ 0xffffffff) >>> 0;
}

function dosDateTime(timestamp) {
  const date = new Date(timestamp || Date.now());
  const year = Math.max(1980, date.getFullYear());
  return {
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2),
    date: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
  };
}

function asciiFileName(name) {
  return safeDisplayName(name).replace(/[^\x20-\x7e]/g, "_").replace(/"/g, "'");
}

function encodeRFC5987(value) {
  return encodeURIComponent(value).replace(/['()*]/g, (char) => `%${char.charCodeAt(0).toString(16)}`);
}

function decodeHeaderValue(value) {
  const raw = cleanHeaderValue(value);
  if (!raw) return "";
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function cleanHeaderValue(value) {
  if (Array.isArray(value)) value = value[0];
  return String(value || "").replace(/[\r\n]/g, "").trim();
}

function cleanMimeType(value) {
  return cleanHeaderValue(value).split(";")[0].trim();
}

async function uniqueDestination(directory, fileName) {
  const safeName = safeDisplayName(fileName);
  const parsed = path.parse(safeName);
  for (let i = 0; i < 1000; i += 1) {
    const candidate =
      i === 0
        ? path.join(directory, safeName)
        : path.join(directory, `${parsed.name} (${i})${parsed.ext}`);
    try {
      await fsp.access(candidate);
    } catch {
      return candidate;
    }
  }
  throw new Error("Could not find a free destination file name");
}

function isPathInside(parent, child) {
  const relative = path.relative(parent, child);
  return relative && !relative.startsWith("..") && !path.isAbsolute(relative);
}

module.exports = {
  BASE_PATH,
  DEFAULT_PORT,
  FileStore,
  createDropServer,
};
