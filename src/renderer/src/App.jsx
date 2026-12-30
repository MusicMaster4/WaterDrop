import {
  AlertCircle,
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronUp,
  Clock3,
  Copy,
  Download,
  ExternalLink,
  FileArchive,
  FileAudio,
  FileCode2,
  FileImage,
  FileText,
  FileVideo,
  Folder,
  HardDriveDownload,
  Info,
  Link2,
  MonitorUp,
  MoreHorizontal,
  Pencil,
  QrCode,
  RefreshCw,
  Search,
  Send,
  Share2,
  Server,
  Settings2,
  Shield,
  ShieldCheck,
  Smartphone,
  Trash2,
  UploadCloud,
  Wifi,
  X,
  Zap,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ShareDialog } from "./ShareDialog";
import { VideoFrames } from "./VideoFrames";
import logoUrl from "./logo.png";
import {
  PAGE_UPLOAD_LOCK_MS,
  STALE_UPLOAD_LOCK_MS,
  STALLED_BACKGROUND_UPLOAD_MS,
  claimQueuedUpload,
  clearQueuedUpload,
  isUploadQueueSupported,
  listQueuedUploads,
  markQueuedUploadFailed,
  queueUpload,
  recoverInterruptedUploads,
  releaseQueuedUpload,
  requestBackgroundUploadSync,
  touchQueuedUploadLock,
  updateQueuedUploadProgress,
  uploadRecordToView,
} from "./uploadQueue";
import {
  canParallelDownload,
  canParallelUpload,
  createSpeedTracker,
  parallelDownload,
  parallelUpload,
  singleShotUpload,
} from "./transfer";

const TAILSCALE_URL = "https://tailscale.com/download";
const TAILSCALE_IOS_URL = "https://apps.apple.com/app/tailscale/id1470499037";
const TAILSCALE_ANDROID_URL = "https://play.google.com/store/apps/details?id=com.tailscale.ipn";
const APK_RELEASES_URL = "https://github.com/MusicMaster4/WaterDrop/releases";

// First-run setup guide: Welcome → This PC → Android App → Pair Phone → Finish.
const ONBOARDING_STEPS = ["Welcome", "This PC", "Android App", "Pair Phone", "Finish"];
const LAST_ONBOARD_STEP = ONBOARDING_STEPS.length - 1;
const UPLOAD_STALL_MS = Math.max(90 * 1000, STALE_UPLOAD_LOCK_MS);
// Drain several files at once while each file >= 1 MB also fans out across
// parallel adaptive chunks and multi-origin TCP pools.
const MAX_CONCURRENT_UPLOADS = 3;
// Only mirror small files asynchronously into IndexedDB for offline retry so
// large files NEVER freeze at 1% waiting on a full disk copy into IndexedDB.
const INDEXEDDB_MIRROR_MAX_BYTES = 25 * 1024 * 1024;

function shareRequest(url, method, limit, signal) {
  return request(url, {
    method, signal, headers: { "X-WaterDrop-Share": "1" },
    body: limit == null ? undefined : JSON.stringify({ limit }),
  });
}

const apiDefault = {
  share: (id, method, limit, signal) => shareRequest("api/shares/" + id, method, limit, signal),
  framesUrl: id => `api/files/${id}/frames`,
  getInfo: () => request("api/info"),
  getFiles: () => request("api/files"),
  eventsUrl: "api/events",
  uploadUrl: "api/files",
  rawUploadUrl: "api/files/raw",
  downloadUrl: (id) => `api/files/${id}/download`,
  previewUrl: (id) => `api/files/${id}/preview`,
  cancelUpload: (id) => request(`api/uploads/${id}`, { method: "DELETE" }),
  createFolder: (name) => request("api/folders", { method: "POST", body: JSON.stringify({ name }) }),
  renameFolder: (id, name) => request(`api/folders/${id}`, { method: "PATCH", body: JSON.stringify({ name }) }),
  renameFile: (id, name) => request(`api/files/${id}`, { method: "PATCH", body: JSON.stringify({ name }) }),
  clearFiles: () => request("api/files", { method: "DELETE" }),
  deleteFile: (id) => request(`api/files/${id}`, { method: "DELETE" }),
  configureServe: () => request("api/tailscale/serve", { method: "POST" }),
};

function buildApi(baseUrl = "") {
  const prefix = baseUrl || "";
  const join = (path) => new URL(path, prefix || window.location.href).toString();
  return {
    share: (id, method, limit, signal) => shareRequest(join("api/shares/" + id), method, limit, signal),
    framesUrl: id => join(`api/files/${id}/frames`),
    getInfo: () => request(join("api/info")),
    getFiles: () => request(join("api/files")),
    eventsUrl: join("api/events"),
    uploadUrl: join("api/files"),
    rawUploadUrl: join("api/files/raw"),
    downloadUrl: (id) => join(`api/files/${id}/download`),
    previewUrl: (id) => join(`api/files/${id}/preview`),
    cancelUpload: (id) => request(join(`api/uploads/${id}`), { method: "DELETE" }),
    createFolder: (name) => request(join("api/folders"), { method: "POST", body: JSON.stringify({ name }) }),
    renameFolder: (id, name) => request(join(`api/folders/${id}`), { method: "PATCH", body: JSON.stringify({ name }) }),
    renameFile: (id, name) => request(join(`api/files/${id}`), { method: "PATCH", body: JSON.stringify({ name }) }),
    clearFiles: () => request(join("api/files"), { method: "DELETE" }),
    deleteFile: (id) => request(join(`api/files/${id}`), { method: "DELETE" }),
    configureServe: () => request(join("api/tailscale/serve"), { method: "POST" }),
  };
}

export default function App() {
  const isDesktop = Boolean(window.waterdrop);
  const fileInputRef = useRef(null);
  const dragDepth = useRef(0);
  const noticeTimeoutRef = useRef(null);
  const serviceWorkerRegistrationRef = useRef(null);
  const drainingUploadsRef = useRef(false);
  const lastUploadPauseNoticeRef = useRef(0);
  const downloadAbortRef = useRef(new Map());
  const uploadAbortRef = useRef(new Map());
  // Live File/Blob handles kept in memory so uploads start at T=0ms without
  // waiting on a slow IndexedDB blob copy, and can retry/resume instantaneously.
  const liveUploadsRef = useRef(new Map());
  const activeUploadIdsRef = useRef(new Set());
  const nativeTrackersRef = useRef(new Map());
  const preparingUploadKeysRef = useRef(new Set());
  // Reachable direct HTTPS origins (HTTP/1.1 -> 6 parallel TCP connections per
  // origin, e.g. 12 total across 2 ports). Empty array falls back cleanly to
  // this page's origin (Tailscale Serve).
  const transferBasesRef = useRef([]);
  const [api, setApi] = useState(apiDefault);
  const [appInfo, setAppInfo] = useState(null);
  const [info, setInfo] = useState(null);
  const [files, setFiles] = useState([]);
  const [pending, setPending] = useState([]);
  const [settings, setSettings] = useState({});
  const [uploads, setUploads] = useState([]);
  const [downloads, setDownloads] = useState([]);
  const [dockCollapsed, setDockCollapsed] = useState(false);
  const [textDraft, setTextDraft] = useState("");
  const [textComposerOpen, setTextComposerOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [sortBy, setSortBy] = useState("recent");
  const [createFolderUpload, setCreateFolderUpload] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [busy, setBusy] = useState(true);
  const [qrOpen, setQrOpen] = useState(false);
  const [notice, setNotice] = useState(null);
  const [confirmDelete, setConfirmDelete] = useState(null);
  const [confirmClear, setConfirmClear] = useState(false);
  const [shareFile, setShareFile] = useState(null);
  const [previewFile, setPreviewFile] = useState(null);
  const [update, setUpdate] = useState(null);
  const [showOnboarding, setShowOnboarding] = useState(false);
  const [uploadSupport, setUploadSupport] = useState({
    queue: isUploadQueueSupported(),
    serviceWorker: false,
    backgroundFetch: false,
    backgroundSync: false,
  });

  const notify = useCallback((message, kind = "info", action) => {
    if (!message) return;
    if (noticeTimeoutRef.current) window.clearTimeout(noticeTimeoutRef.current);
    setNotice({ id: crypto.randomUUID(), message, kind, action });
    // Warnings stay visible longer — they usually need the user to act.
    noticeTimeoutRef.current = window.setTimeout(() => {
      setNotice(null);
      noticeTimeoutRef.current = null;
    }, kind === "warn" ? 8000 : 4800);
  }, []);

  useEffect(() => () => {
    if (noticeTimeoutRef.current) window.clearTimeout(noticeTimeoutRef.current);
  }, []);

  const refreshFiles = useCallback(async ({ silent = false } = {}) => {
    try {
      const result = await api.getFiles();
      const nextFiles = result.files || [];
      const landedIds = nextFiles.map((file) => file.id).filter(Boolean);
      const deletedUploadIds = Array.isArray(result.deletedUploads) ? result.deletedUploads.filter(Boolean) : [];
      const closedIds = Array.from(new Set([...landedIds, ...deletedUploadIds]));
      if (closedIds.length && isUploadQueueSupported()) {
        Promise.allSettled(closedIds.map((id) => clearQueuedUpload(id))).catch(() => {});
        setUploads((items) =>
          items.filter((item) => !item.queued || !closedIds.includes(item.id))
        );
      }
      setFiles(nextFiles);
      setPending((result.pending || []).filter((item) => !closedIds.includes(item.id)));
      setSettings(result.settings || {});
    } catch (err) {
      if (!silent) notify(err.message || "Could not refresh files", "warn");
    }
  }, [api, notify]);

  const refreshInfo = useCallback(async ({ silent = false } = {}) => {
    try {
      const result = await api.getInfo();
      setInfo(result);
    } catch (err) {
      if (!silent) notify(err.message || "Could not refresh network", "warn");
    }
  }, [api, notify]);

  const refreshQueuedUploads = useCallback(async () => {
    if (!isUploadQueueSupported()) return;
    try {
      const records = await listQueuedUploads();
      setUploads((items) => {
        const liveById = new Map();
        for (const item of items) {
          if (!item.queued || activeUploadIdsRef.current.has(item.id) || item.status === "done") {
            liveById.set(item.id, item);
          }
        }
        for (const record of records) {
          if (!liveById.has(record.id)) {
            liveById.set(record.id, uploadRecordToView(record));
          }
        }
        return Array.from(liveById.values()).sort(sortUploads);
      });
    } catch (err) {
      notify(err.message || "Could not read upload queue", "warn");
    }
  }, [notify]);

  const registerBackgroundUpload = useCallback(async () => {
    const registration = serviceWorkerRegistrationRef.current;
    if (!registration) return false;
    try {
      return await requestBackgroundUploadSync(registration);
    } catch {
      return false;
    }
  }, []);

  const notifyUploadPaused = useCallback((message = "Upload paused. It will retry when possible.") => {
    const now = Date.now();
    if (now - lastUploadPauseNoticeRef.current < 30 * 1000) return;
    lastUploadPauseNoticeRef.current = now;
    notify(message, "warn");
  }, [notify]);

  const abortBackgroundFetchUpload = useCallback(async (id) => {
    if (!id || isDesktop) return false;
    const bgFetch = await serviceWorkerRegistrationRef.current?.backgroundFetch
      ?.get(id)
      .catch(() => null);
    if (!bgFetch?.abort) return false;
    await bgFetch.abort();
    return true;
  }, [isDesktop]);

  const drainQueuedUploads = useCallback(async () => {
    if (drainingUploadsRef.current || !api.rawUploadUrl) return;
    drainingUploadsRef.current = true;
    try {
      const queue = [];
      const seenIds = new Set();

      // 1) Prioritize live in-memory files (instant start, zero IndexedDB copy).
      for (const [id, entry] of liveUploadsRef.current.entries()) {
        if (activeUploadIdsRef.current.has(id)) continue;
        seenIds.add(id);
        queue.push({ kind: "live", id, entry });
      }

      // 2) Also drain any persisted IndexedDB uploads (e.g. from Share Target
      //    or a previous page session).
      if (isUploadQueueSupported()) {
        await recoverInterruptedUploads("Upload interrupted by app suspend");
        const records = await listQueuedUploads();
        for (const record of records) {
          if (seenIds.has(record.id) || activeUploadIdsRef.current.has(record.id)) continue;
          seenIds.add(record.id);
          queue.push({ kind: "queued", id: record.id, record });
        }
      }

      if (!queue.length) return;

      const runNext = async () => {
        while (queue.length) {
          const item = queue.shift();
          if (!item || activeUploadIdsRef.current.has(item.id)) continue;

          if (item.kind === "live") {
            const { entry } = item;
            activeUploadIdsRef.current.add(item.id);
            try {
              await uploadLiveItem({
                api,
                entry,
                transferBases: transferBasesRef.current,
                uploadAbortRef,
                liveUploadsRef,
                notifyUploadPaused,
                refreshFiles,
                registerBackgroundUpload,
                setUploads,
              });
            } finally {
              activeUploadIdsRef.current.delete(item.id);
            }
            continue;
          }

          let record = item.record;
          const activeBackgroundFetch = isDesktop
            ? null
            : await serviceWorkerRegistrationRef.current?.backgroundFetch
              ?.get(record.id)
              .catch(() => null);
          if (activeBackgroundFetch) {
            if (!isStalledBackgroundUpload(record)) continue;
            await activeBackgroundFetch.abort?.().catch(() => {});
            const released = await releaseQueuedUpload(record.id, "Background upload stalled").catch(() => null);
            record = released || { ...record, status: "queued", lockedUntil: 0 };
          }
          const forceClaim = record.status === "syncing";
          if (forceClaim) {
            await releaseQueuedUpload(record.id, "Background fetch did not start").catch(() => {});
          }
          const claimed = await claimQueuedUpload(record.id, { force: forceClaim });
          if (!claimed) continue;
          activeUploadIdsRef.current.add(claimed.id);
          try {
            await uploadQueuedRecord({
              api,
              record: claimed,
              transferBases: transferBasesRef.current,
              uploadAbortRef,
              notifyUploadPaused,
              refreshFiles,
              registerBackgroundUpload,
              setUploads,
            });
          } finally {
            activeUploadIdsRef.current.delete(claimed.id);
          }
        }
      };

      const pool = Array.from(
        { length: Math.min(MAX_CONCURRENT_UPLOADS, queue.length) },
        () => runNext()
      );
      await Promise.all(pool);
    } finally {
      drainingUploadsRef.current = false;
      await refreshQueuedUploads();
    }
  }, [api, isDesktop, notifyUploadPaused, refreshFiles, refreshQueuedUploads, registerBackgroundUpload]);

  useEffect(() => {
    if (!("serviceWorker" in navigator) || !window.isSecureContext) {
      setUploadSupport({
        queue: isUploadQueueSupported(),
        serviceWorker: false,
        backgroundFetch: false,
        backgroundSync: false,
      });
      return undefined;
    }

    let active = true;
    const swUrl = new URL("waterdrop-sw.js", window.location.href);
    const scope = new URL("./", window.location.href).pathname;
    navigator.serviceWorker.register(swUrl, { scope }).then(async (registration) => {
      const readyRegistration = await navigator.serviceWorker.ready;
      if (!active) return;
      serviceWorkerRegistrationRef.current = readyRegistration || registration;
      setUploadSupport({
        queue: isUploadQueueSupported(),
        serviceWorker: true,
        backgroundFetch: Boolean((readyRegistration || registration).backgroundFetch?.fetch),
        backgroundSync: Boolean((readyRegistration || registration).sync?.register),
      });
      registerBackgroundUpload();
    }).catch(() => {
      if (!active) return;
      setUploadSupport({
        queue: isUploadQueueSupported(),
        serviceWorker: false,
        backgroundFetch: false,
        backgroundSync: false,
      });
    });

    const onMessage = (event) => {
      const type = event.data?.type || "";
      if (!type.startsWith("WATERDROP_UPLOAD_")) return;
      refreshFiles({ silent: true })
        .then(refreshQueuedUploads)
        .then(() => {
          if (type === "WATERDROP_UPLOAD_QUEUED") drainQueuedUploads();
        });
    };
    navigator.serviceWorker.addEventListener("message", onMessage);
    return () => {
      active = false;
      navigator.serviceWorker.removeEventListener("message", onMessage);
    };
  }, [drainQueuedUploads, refreshFiles, refreshQueuedUploads, registerBackgroundUpload]);

  useEffect(() => {
    let mounted = true;
    async function boot() {
      try {
        if (isDesktop) {
          const desktopInfo = await window.waterdrop.appInfo();
          if (!mounted) return;
          setAppInfo(desktopInfo);
          setSettings(desktopInfo.settings || {});
          setApi(buildApi(desktopInfo.server.localUrl));
          if (!desktopInfo.settings?.onboardingComplete) setShowOnboarding(true);
        }
      } catch (err) {
        notify(err.message || "Desktop bridge failed", "warn");
      } finally {
        if (mounted) setBusy(false);
      }
    }
    boot();
    return () => {
      mounted = false;
    };
  }, [isDesktop, notify]);

  useEffect(() => {
    if (busy) return;
    refreshInfo();
    refreshFiles().then(refreshQueuedUploads).then(drainQueuedUploads);
  }, [busy, drainQueuedUploads, refreshFiles, refreshInfo, refreshQueuedUploads]);

  // Probe all advertised direct HTTPS origins in parallel. Each reachable
  // HTTP/1.1 origin gives the browser 6 independent TCP connections (12 across
  // 2 ports), bypassing Tailscale Serve's HTTP/2 proxy hop and single-TCP HoL
  // blocking; unreachable ports silently fall back to this page's origin.
  const directTransferKey = (
    info?.network?.httpsDirectUrls?.length
      ? info.network.httpsDirectUrls
      : info?.network?.httpsDirectUrl
        ? [info.network.httpsDirectUrl]
        : []
  ).join("|");
  useEffect(() => {
    const candidates = directTransferKey ? directTransferKey.split("|").filter(Boolean) : [];
    if (isDesktop || !candidates.length) {
      transferBasesRef.current = [];
      return undefined;
    }
    let cancelled = false;
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 2800);

    Promise.all(
      candidates.map(async (candidate) => {
        try {
          const parsed = new URL(candidate);
          if (parsed.origin === window.location.origin) return candidate;
          const res = await fetch(new URL("api/ping", candidate), {
            cache: "no-store",
            signal: controller.signal,
          });
          return res.ok ? candidate : null;
        } catch {
          return null;
        }
      })
    )
      .then((results) => {
        if (!cancelled) transferBasesRef.current = results.filter(Boolean);
      })
      .finally(() => window.clearTimeout(timer));

    return () => {
      cancelled = true;
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [directTransferKey, isDesktop]);

  // Subscribe to native Desktop IPC transfer progress (fast direct disk import
  // and direct disk save / ZIP export).
  useEffect(() => {
    if (!isDesktop || !window.waterdrop?.onTransferProgress) return undefined;
    return window.waterdrop.onTransferProgress(({ transferId, kind, loadedBytes, totalBytes }) => {
      if (!transferId) return;
      let tracker = nativeTrackersRef.current.get(transferId);
      if (!tracker) {
        tracker = createSpeedTracker();
        nativeTrackersRef.current.set(transferId, tracker);
      }
      const speedBps = tracker.update(loadedBytes);
      const etaSeconds = tracker.getEta(loadedBytes, totalBytes);
      const percent = totalBytes > 0 ? Math.min(99.5, (loadedBytes / totalBytes) * 100) : 0;

      if (kind === "download") {
        setDownloads((items) =>
          items.map((item) =>
            item.id === transferId && item.status === "downloading"
              ? {
                  ...item,
                  size: totalBytes || item.size,
                  loadedBytes,
                  progress: percent,
                  speedBps,
                  etaSeconds,
                }
              : item
          )
        );
      } else if (kind === "upload") {
        setUploads((items) =>
          items.map((item) =>
            item.id === transferId && item.status === "uploading"
              ? {
                  ...item,
                  size: totalBytes || item.size,
                  loadedBytes,
                  progress: percent,
                  speedBps,
                  etaSeconds,
                }
              : item
          )
        );
      }
    });
  }, [isDesktop]);

  useEffect(() => {
    if (busy) return undefined;
    let fileRefreshTimer = null;
    const refreshQuietly = () => refreshFiles({ silent: true });
    const refreshQuietlyDebounced = () => {
      if (fileRefreshTimer) window.clearTimeout(fileRefreshTimer);
      fileRefreshTimer = window.setTimeout(() => {
        fileRefreshTimer = null;
        refreshFiles({ silent: true });
      }, 120);
    };
    const retryUploadsQuietly = () => {
      registerBackgroundUpload();
      refreshFiles({ silent: true }).then(refreshQueuedUploads).then(drainQueuedUploads);
    };
    const refreshInterval = window.setInterval(refreshQuietly, window.EventSource ? 15000 : 3000);
    const uploadRetryInterval = window.setInterval(retryUploadsQuietly, 15000);
    let events = null;
    if (window.EventSource && api.eventsUrl) {
      events = new EventSource(api.eventsUrl);
      events.addEventListener("files", refreshQuietlyDebounced);
      events.addEventListener("network", () => refreshInfo({ silent: true }));
      events.addEventListener("upload-progress", (event) => {
        try {
          const payload = JSON.parse(event.data || "{}");
          if (!payload.id) return;
          setPending((items) =>
            items.map((item) =>
              item.id === payload.id
                ? {
                    ...item,
                    receivedBytes: Number(payload.receivedBytes || 0),
                    size: Number(payload.totalSize || item.size || 0),
                  }
                : item
            )
          );
        } catch {}
      });
    }
    const onVisible = () => {
      if (document.visibilityState === "visible") {
        refreshQuietly();
        refreshInfo({ silent: true });
        retryUploadsQuietly();
      }
    };
    const onOnline = () => {
      retryUploadsQuietly();
    };
    window.addEventListener("online", onOnline);
    window.addEventListener("focus", onOnline);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      if (fileRefreshTimer) window.clearTimeout(fileRefreshTimer);
      window.clearInterval(refreshInterval);
      window.clearInterval(uploadRetryInterval);
      events?.close();
      window.removeEventListener("online", onOnline);
      window.removeEventListener("focus", onOnline);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [api, busy, drainQueuedUploads, refreshFiles, refreshInfo, refreshQueuedUploads, registerBackgroundUpload]);

  // The main process supervises Tailscale Serve for the lifetime of WaterDrop.
  // Poll the UI until the QR carries the real phone link; if a later refresh
  // observes that it was lost, resume polling while the main process repairs it.
  const servePublished = Boolean(info?.network?.servePathConfigured);
  useEffect(() => {
    if (busy || servePublished) return undefined;
    let cancelled = false;
    let attempts = 0;
    let timer = null;
    const poll = async () => {
      attempts += 1;
      await refreshInfo({ silent: true });
      if (!cancelled) {
        // Fast feedback during startup, then a low-cost ongoing refresh so the
        // status cannot stay stale after a long Tailscale outage.
        timer = window.setTimeout(poll, attempts < 12 ? 5000 : 30000);
      }
    };
    timer = window.setTimeout(poll, 5000);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [busy, servePublished, refreshInfo]);

  useEffect(() => {
    if (!isDesktop || !window.waterdrop?.update) return undefined;
    let active = true;
    window.waterdrop.update.status().then((status) => {
      if (active) setUpdate(status);
    });
    const unsubscribe = window.waterdrop.update.onStatus((status) => {
      if (!active) return;
      setUpdate(status);
    });
    return () => {
      active = false;
      unsubscribe?.();
    };
  }, [isDesktop]);

  const checkForUpdate = useCallback(async () => {
    if (!window.waterdrop?.update) return;
    const status = await window.waterdrop.update.check({ silent: false });
    setUpdate(status);
  }, []);

  const downloadUpdate = useCallback(async () => {
    if (!window.waterdrop?.update) return;
    const result = await window.waterdrop.update.download();
    if (!result.ok) setUpdate({ state: "error", message: result.message || "Download failed" });
  }, []);

  const installUpdate = useCallback(async () => {
    if (!window.waterdrop?.update) return;
    await window.waterdrop.update.install();
  }, []);

  const network = info?.network || appInfo?.network || {};
  const preferredUrl = network.preferredUrl || network.localUrl || appInfo?.server?.localUrl || "";
  const stats = useMemo(() => {
    const totalBytes = files.reduce((sum, file) => sum + Number(file.size || 0), 0);
    return {
      count: files.length,
      totalBytes,
      nextExpiry: files.reduce((min, file) => Math.min(min, file.expiresAt || Infinity), Infinity),
    };
  }, [files]);
  const uploadModeTitle = isDesktop
    ? "Uploads run while WaterDrop is open."
    : uploadSupport.backgroundFetch
    ? "Background uploads can continue through the browser task UI."
    : uploadSupport.backgroundSync
    ? "Queued uploads can retry in the background on this browser."
    : uploadSupport.queue
      ? "Queued uploads resume when this page is open."
      : "Standard upload: keep this page open.";

  // Placeholders for uploads still in flight anywhere on the tailnet. Drop any
  // whose real file has already landed so the swap has no flicker or duplicate.
  const placeholders = useMemo(
    () => pending.filter((item) => !files.some((file) => file.id === item.id)),
    [pending, files]
  );

  // Map each fileId to its active (or just-finished) download so the FileCard
  // itself lights up right where the user clicked/tapped.
  const activeDownloadByFileId = useMemo(() => {
    const map = new Map();
    for (const dl of downloads) {
      if (dl.fileId) map.set(dl.fileId, dl);
    }
    return map;
  }, [downloads]);

  const hasTransfers = downloads.length > 0 || uploads.length > 0;

  // Shelf view: filter by the search box, then apply the chosen sort order.
  const visibleFiles = useMemo(() => {
    const term = query.trim().toLowerCase();
    const matched = term
      ? files.filter((file) => [file.name, file.linkUrl].some(value => value?.toLowerCase().includes(term)))
      : files;
    if (sortBy === "name") {
      return [...matched].sort((a, b) =>
        String(a.name || "").localeCompare(String(b.name || ""), undefined, { sensitivity: "base" })
      );
    }
    if (sortBy === "size") {
      return [...matched].sort((a, b) => Number(b.size || 0) - Number(a.size || 0));
    }
    return matched; // "recent": the server already lists newest first
  }, [files, query, sortBy]);

  // Re-render once a minute so the "expires in" countdowns stay honest without
  // any network traffic.
  const [, setClockTick] = useState(0);
  useEffect(() => {
    const timer = window.setInterval(() => setClockTick((tick) => tick + 1), 60 * 1000);
    return () => window.clearInterval(timer);
  }, []);

  // Paste-to-upload: Ctrl+V with files/images on the clipboard drops them on the
  // shelf. Pastes aimed at inputs (search box, text composer) are left alone.
  const uploadFilesRef = useRef(null);
  uploadFilesRef.current = uploadFiles;
  useEffect(() => {
    const onPaste = (event) => {
      const target = event.target;
      if (target?.closest?.("input, textarea, [contenteditable]")) return;
      const pasted = Array.from(event.clipboardData?.files || []);
      if (!pasted.length) return;
      event.preventDefault();
      uploadFilesRef.current?.(pasted);
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, []);

  async function copyText(text, label = "Copied") {
    if (!text) return;
    try {
      if (window.waterdrop) {
        await window.waterdrop.copyText(text);
      } else {
        await navigator.clipboard.writeText(text);
      }
      notify(label, "ok");
      return true;
    } catch {
      notify("Copy failed", "warn");
      return false;
    }
  }

  async function publishServe() {
    try {
      const result = window.waterdrop
        ? await window.waterdrop.configureServe()
        : await api.configureServe();
      if (!result.ok) throw new Error(result.message || "Serve failed");
      notify("/drop published", "ok");
      await refreshInfo();
    } catch (err) {
      notify(err.message || "Could not publish /drop", "warn");
    }
  }

  async function chooseFolder() {
    if (!window.waterdrop) return;
    const result = await window.waterdrop.chooseDownloadDir();
    if (result.ok) {
      if (result.settings) {
        setSettings(result.settings);
      } else {
        setSettings((current) => ({ ...current, downloadDir: result.downloadDir }));
      }
      notify("Folder saved", "ok");
    }
  }

  async function updateSetting(patch) {
    if (!window.waterdrop) return;
    const result = await window.waterdrop.setSettings(patch);
    if (result.ok) {
      setSettings(result.settings || {});
      notify("Setting saved", "ok");
    } else {
      notify(result.message || "Setting failed", "warn");
    }
  }

  async function finishOnboarding({ startOnLogin }) {
    if (window.waterdrop) {
      const result = await window.waterdrop.setSettings({
        onboardingComplete: true,
        startOnLogin: Boolean(startOnLogin),
      });
      if (result.ok) setSettings(result.settings || {});
    }
    setShowOnboarding(false);
    notify("Setup complete", "ok");
    await refreshInfo({ silent: true });
  }

  function rerunSetup() {
    setShowOnboarding(true);
  }

  function pickFiles() {
    fileInputRef.current?.click();
  }

  function onFilesPicked(event) {
    const picked = Array.from(event.target.files || []);
    event.target.value = "";
    uploadFiles(picked);
  }

  function onDrop(event) {
    event.preventDefault();
    dragDepth.current = 0;
    setDragging(false);
    if (isWaterDropDrag(event)) return;
    uploadFiles(Array.from(event.dataTransfer.files || []));
  }

  function onDragEnter(event) {
    event.preventDefault();
    if (isWaterDropDrag(event)) return;
    dragDepth.current += 1;
    setDragging(true);
  }

  function onDragLeave(event) {
    event.preventDefault();
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (dragDepth.current === 0) setDragging(false);
  }

  async function uploadFiles(picked, { groupSelection = createFolderUpload } = {}) {
    const valid = picked.filter(Boolean);
    if (!valid.length) return;
    const accepted = [];
    let duplicates = 0;

    for (const file of valid) {
      const preparationKey = filePreparationKey(file);
      if (preparingUploadKeysRef.current.has(preparationKey)) {
        duplicates += 1;
        continue;
      }
      preparingUploadKeysRef.current.add(preparationKey);
      const localPath =
        isDesktop && window.waterdrop?.getPathForFile
          ? window.waterdrop.getPathForFile(file)
          : "";
      accepted.push({
        file,
        localPath,
        preparationKey,
        upload: {
          id: crypto.randomUUID(),
          name: file.name || "unnamed-file",
          size: Number(file.size || 0),
          loadedBytes: 0,
          progress: 0,
          speedBps: 0,
          etaSeconds: 0,
          compressed: false,
          parallelCount: 1,
          status: "uploading",
          createdAt: Date.now(),
          queued: false,
          native: Boolean(localPath && window.waterdrop?.importFile),
        },
      });
    }

    if (duplicates > 0) {
      notify(
        duplicates === 1
          ? "This file is already being uploaded."
          : `${duplicates} files are already being uploaded.`,
        "info"
      );
    }
    if (!accepted.length) return;

    setDockCollapsed(false);
    setUploads((items) =>
      accepted.reduce((next, item) => upsertUpload(next, item.upload), items)
    );

    let targetFolder = null;
    if (groupSelection) {
      try {
        const result = await api.createFolder();
        targetFolder = result.folder;
        await refreshFiles({ silent: true });
      } catch (err) {
        const abandonedIds = new Set(accepted.map((item) => item.upload.id));
        accepted.forEach((item) => preparingUploadKeysRef.current.delete(item.preparationKey));
        setUploads((items) => items.filter((item) => !abandonedIds.has(item.id)));
        notify(err.message || "Could not create folder", "warn");
        return;
      }
    }

    const nativeItems = [];
    const networkItems = [];
    for (const item of accepted) {
      preparingUploadKeysRef.current.delete(item.preparationKey);
      if (item.upload.native) {
        nativeItems.push(item);
      } else {
        networkItems.push(item);
      }
    }

    // Desktop fast path: stream straight from local disk in one pass (20x–50x faster).
    if (nativeItems.length) {
      const queue = [...nativeItems];
      const runNative = async () => {
        while (queue.length) {
          const item = queue.shift();
          if (!item) return;
          await uploadViaNativeImport({
            item,
            targetFolder,
            activeUploadIdsRef,
            nativeTrackersRef,
            refreshFiles,
            setUploads,
            notify,
          });
        }
      };
      const pool = Array.from(
        { length: Math.min(MAX_CONCURRENT_UPLOADS, queue.length) },
        () => runNative()
      );
      Promise.all(pool);
    }

    // Network path (Phone / Browser / Clipboard paste / Text): start uploading
    // the live File handle IMMEDIATELY (0ms IndexedDB wait, no BackgroundFetch
    // hijack). Small files are mirrored to IndexedDB asynchronously in the
    // background for offline retry without ever delaying transfer start.
    if (networkItems.length) {
      if (!api.rawUploadUrl) {
        networkItems.forEach((item) => uploadOneLegacy(item.file, targetFolder, item.upload));
        return;
      }
      for (const item of networkItems) {
        const { file, upload } = item;
        const entry = {
          id: upload.id,
          file,
          name: upload.name,
          size: upload.size,
          mimeType: file.type || "application/octet-stream",
          folderId: targetFolder?.id || "",
          folderName: targetFolder?.name || "",
          createdAt: upload.createdAt,
          attempts: 0,
          mirrored: false,
        };
        liveUploadsRef.current.set(upload.id, entry);

        if (isUploadQueueSupported() && upload.size <= INDEXEDDB_MIRROR_MAX_BYTES) {
          queueUpload(file, api.rawUploadUrl, {
            id: upload.id,
            createdAt: upload.createdAt,
            folderId: targetFolder?.id,
            folderName: targetFolder?.name,
          })
            .then(() => {
              entry.mirrored = true;
            })
            .catch(() => {});
        }
      }
      if (targetFolder) {
        notify(`Uploading ${networkItems.length} files to ${targetFolder.name}…`, "info");
      }
      drainQueuedUploads();
    }
  }

  async function sendTextDraft(event) {
    event.preventDefault();
    if (!textDraft.trim()) return;
    const file = createTextUploadFile(textDraft);
    setTextDraft("");
    setTextComposerOpen(false);
    await uploadFiles([file], { groupSelection: false });
  }

  function clearTextDraft() {
    setTextDraft("");
  }

  async function dismissUpload(upload) {
    if (!upload) return;
    liveUploadsRef.current.delete(upload.id);
    if (upload.queued) {
      try {
        await clearQueuedUpload(upload.id);
      } catch (err) {
        notify(err.message || "Could not remove upload", "warn");
        return;
      }
    }
    setUploads((items) => items.filter((item) => item.id !== upload.id));
  }

  async function retryUpload(upload) {
    if (!upload) return;
    if (liveUploadsRef.current.has(upload.id)) {
      setUploads((items) =>
        upsertUpload(items, { ...upload, status: "uploading", lastError: "" })
      );
      drainQueuedUploads();
      return;
    }
    if (upload.queued) {
      await releaseQueuedUpload(upload.id, "").catch(() => {});
      drainQueuedUploads();
    }
  }

  async function cancelUpload(upload) {
    if (!upload) return;
    let serverError = null;
    try {
      liveUploadsRef.current.delete(upload.id);
      const controller = uploadAbortRef.current.get(upload.id);
      if (controller) {
        controller.abort();
        uploadAbortRef.current.delete(upload.id);
      }
      if (upload.native && window.waterdrop?.cancelTransfer) {
        await window.waterdrop.cancelTransfer(upload.id).catch(() => {});
      }
      if (upload.queued || isUploadQueueSupported()) {
        await clearQueuedUpload(upload.id).catch(() => {});
      }
      await abortBackgroundFetchUpload(upload.id).catch(() => {});
      await api.cancelUpload?.(upload.id).catch((err) => {
        serverError = err;
      });
      setUploads((items) => items.filter((item) => item.id !== upload.id));
      notify(
        serverError
          ? "Upload cancelled locally."
          : "Upload cancelled",
        serverError ? "warn" : "info"
      );
      await refreshFiles({ silent: true });
    } catch (err) {
      notify(err.message || "Could not cancel upload", "warn");
    }
  }

  function uploadOneLegacy(file, targetFolder = null, pendingUpload = null) {
    const id = pendingUpload?.id || crypto.randomUUID();
    const speedTracker = createSpeedTracker();
    setUploads((items) => upsertUpload(items, {
      id,
      name: file.name,
      size: file.size,
      loadedBytes: 0,
      progress: 0,
      speedBps: 0,
      etaSeconds: 0,
      status: "uploading",
      createdAt: pendingUpload?.createdAt || Date.now(),
      queued: false,
    }));

    const xhr = new XMLHttpRequest();
    const useRawUpload = Boolean(api.rawUploadUrl);
    xhr.open("POST", useRawUpload ? api.rawUploadUrl : api.uploadUrl, true);
    if (useRawUpload) {
      xhr.setRequestHeader("Content-Type", file.type || "application/octet-stream");
      xhr.setRequestHeader("X-WaterDrop-File-Name", encodeURIComponent(file.name || "unnamed-file"));
      xhr.setRequestHeader("X-WaterDrop-Mime-Type", file.type || "application/octet-stream");
      xhr.setRequestHeader("X-WaterDrop-Upload-Id", id);
      if (targetFolder?.id) xhr.setRequestHeader("X-WaterDrop-Folder-Id", targetFolder.id);
    }
    let lastEmitAt = 0;
    xhr.upload.onprogress = (event) => {
      if (!event.lengthComputable) return;
      const now = Date.now();
      if (now - lastEmitAt < 80) return;
      lastEmitAt = now;
      const speedBps = speedTracker.update(event.loaded, now);
      const progress = Math.min(99.5, (event.loaded / event.total) * 100);
      setUploads((items) =>
        items.map((item) =>
          item.id === id
            ? {
                ...item,
                loadedBytes: event.loaded,
                progress,
                speedBps,
                etaSeconds: speedTracker.getEta(event.loaded, event.total),
              }
            : item
        )
      );
    };
    xhr.onload = async () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        setUploads((items) =>
          items.map((item) =>
            item.id === id ? { ...item, loadedBytes: file.size, progress: 100, status: "done" } : item
          )
        );
        window.setTimeout(() => {
          setUploads((items) => items.filter((item) => item.id !== id));
        }, 1800);
        await refreshFiles();
      } else {
        setUploads((items) =>
          items.map((item) => (item.id === id ? { ...item, status: "error" } : item))
        );
        notify(`Upload failed: ${file.name}`, "warn");
      }
    };
    xhr.onerror = () => {
      setUploads((items) =>
        items.map((item) => (item.id === id ? { ...item, status: "error" } : item))
      );
      notify(`Upload failed: ${file.name}`, "warn");
    };
    if (useRawUpload) {
      xhr.send(file);
    } else {
      const data = new FormData();
      data.append("files", file, file.name);
      xhr.send(data);
    }
  }

  async function downloadFile(file) {
    if (window.waterdrop) {
      const downloadId = crypto.randomUUID();
      setDockCollapsed(false);
      setDownloads((items) => [
        ...items,
        {
          id: downloadId,
          fileId: file.id,
          name: isFolderEntry(file) ? `${file.name}.zip` : file.name || "download",
          size: Number(file.size || 0),
          loadedBytes: 0,
          progress: 0,
          speedBps: 0,
          etaSeconds: 0,
          status: "downloading",
          native: true,
          createdAt: Date.now(),
        },
      ]);
      try {
        const result = await window.waterdrop.saveFile(file.id, downloadId);
        nativeTrackersRef.current.delete(downloadId);
        if (result.ok) {
          setDownloads((items) =>
            items.map((item) =>
              item.id === downloadId
                ? { ...item, loadedBytes: item.size, progress: 100, status: "done" }
                : item
            )
          );
          window.setTimeout(() => {
            setDownloads((items) => items.filter((item) => item.id !== downloadId));
          }, 2200);
          notify(isFolderEntry(file) ? "ZIP saved to folder" : "Saved to folder", "ok", {
            label: "Reveal",
            run: () => window.waterdrop.revealPath(result.destination),
          });
          await refreshFiles();
          return;
        }
        setDownloads((items) => items.filter((item) => item.id !== downloadId));
        if (result.aborted) {
          notify("Save cancelled", "info");
          return;
        }
        notify(result.message || "Save failed", "warn");
      } catch (err) {
        nativeTrackersRef.current.delete(downloadId);
        setDownloads((items) => items.filter((item) => item.id !== downloadId));
        notify(err?.message || "Save failed", "warn");
      }
      return;
    }
    await browserDownload(file);
  }

  function shouldAccelerateDownload(file) {
    return !isFolderEntry(file) && canParallelDownload(file);
  }

  // Accelerated adaptive multi-origin download with streaming byte-level
  // progress (never stuck at 1%) and automatic failover to native download.
  async function browserDownload(file) {
    if (shouldAccelerateDownload(file)) {
      const downloadId = crypto.randomUUID();
      const controller = new AbortController();
      downloadAbortRef.current.set(downloadId, controller);
      setDockCollapsed(false);
      setDownloads((items) => [
        ...items,
        {
          id: downloadId,
          fileId: file.id,
          name: file.name || "download",
          size: Number(file.size || 0),
          loadedBytes: 0,
          progress: 0,
          speedBps: 0,
          etaSeconds: 0,
          compressed: false,
          parallelCount: 1,
          status: "downloading",
          createdAt: Date.now(),
        },
      ]);
      const directBases = transferBasesRef.current;
      const fallbackUrl = api.downloadUrl(file.id);
      const isDirect = directBases.length > 0;
      try {
        const result = await parallelDownload(file, isDirect ? directBases : [fallbackUrl], {
          fallbackUrl,
          isDirect,
          signal: controller.signal,
          onProgress: (stats) => {
            setDownloads((items) =>
              items.map((item) =>
                item.id === downloadId
                  ? {
                      ...item,
                      loadedBytes: stats.loadedBytes,
                      progress: stats.percent,
                      speedBps: stats.speedBps,
                      etaSeconds: stats.etaSeconds,
                      compressed: stats.compressed,
                      parallelCount: stats.parallelCount,
                    }
                  : item
              )
            );
          },
        });
        setDownloads((items) =>
          items.map((item) =>
            item.id === downloadId
              ? {
                  ...item,
                  loadedBytes: Number(file.size || 0),
                  progress: 100,
                  compressed: Boolean(result?.compressed),
                  status: "done",
                }
              : item
          )
        );
        window.setTimeout(() => {
          setDownloads((items) => items.filter((item) => item.id !== downloadId));
        }, 2200);
        window.setTimeout(() => refreshFiles({ silent: true }), 500);
        return;
      } catch (err) {
        setDownloads((items) => items.filter((item) => item.id !== downloadId));
        if (err?.name === "AbortError") {
          notify("Download cancelled", "info");
          return;
        }
        notify("Switching to browser download…", "warn");
        // Fall through to the native download below.
      } finally {
        downloadAbortRef.current.delete(downloadId);
      }
    }
    nativeDownload(file);
  }

  function cancelDownload(download) {
    if (!download?.id) return;
    if (download.native && window.waterdrop?.cancelTransfer) {
      window.waterdrop.cancelTransfer(download.id).catch(() => {});
      return;
    }
    downloadAbortRef.current.get(download.id)?.abort();
  }

  function dismissDownload(download) {
    if (!download?.id) return;
    if (download.native && window.waterdrop?.cancelTransfer) {
      window.waterdrop.cancelTransfer(download.id).catch(() => {});
    }
    downloadAbortRef.current.get(download.id)?.abort();
    downloadAbortRef.current.delete(download.id);
    setDownloads((items) => items.filter((item) => item.id !== download.id));
  }

  function trackNativeDownloadLaunch(file) {
    const launchId = crypto.randomUUID();
    setDockCollapsed(false);
    setDownloads((items) => [
      ...items,
      {
        id: launchId,
        fileId: file.id,
        name: isFolderEntry(file) ? `${file.name}.zip` : file.name || "download",
        size: Number(file.size || 0),
        loadedBytes: 0,
        progress: 0,
        speedBps: 0,
        etaSeconds: 0,
        status: "browser",
        createdAt: Date.now(),
      },
    ]);
    window.setTimeout(() => {
      setDownloads((items) => items.filter((item) => item.id !== launchId));
    }, 2800);
    window.setTimeout(() => refreshFiles({ silent: true }), 1000);
  }

  function nativeDownload(file) {
    trackNativeDownloadLaunch(file);
    const anchor = document.createElement("a");
    anchor.href = api.downloadUrl(file.id);
    anchor.download = file.name || "download";
    anchor.rel = "noopener";
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
  }

  async function renameEntry(file) {
    const isFolder = isFolderEntry(file);
    const nextName = window.prompt(isFolder ? "Folder name" : "File name", file.name);
    if (nextName === null) return;
    const trimmed = nextName.trim();
    if (!trimmed || trimmed === file.name) return;
    try {
      const result = isFolder
        ? await api.renameFolder(file.id, trimmed)
        : await api.renameFile(file.id, trimmed);
      const renamed = result.folder || result.file;
      setFiles((items) => items.map((item) => (item.id === file.id ? renamed : item)));
      if (previewFile?.id === file.id) setPreviewFile(renamed);
      notify(isFolder ? "Folder renamed" : "File renamed", "ok");
    } catch (err) {
      notify(err.message || "Rename failed", "warn");
    }
  }

  // Absolute download link built on the phone-reachable URL, so a copied link
  // works on any device in the tailnet, not just this one.
  function copyFileLink(file) {
    const base = preferredUrl || window.location.href;
    const root = base.endsWith("/") ? base : `${base}/`;
    copyText(new URL(`api/files/${file.id}/download`, root).toString(), "Link copied");
  }

  function startExternalDrag(file, event) {
    if (!window.waterdrop?.startFileDrag) return;
    if (isFolderEntry(file)) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = "copy";
      event.dataTransfer.setData("application/x-waterdrop-file", file.id);
      event.dataTransfer.setData("text/plain", file.name);
    }
    window.waterdrop.startFileDrag(file.id);
  }

  async function clearFiles() {
    try {
      const deletedIds = files.map((file) => file.id);
      const result = await api.clearFiles();
      if (isUploadQueueSupported()) {
        await Promise.allSettled(deletedIds.map((id) => clearQueuedUpload(id)));
      }
      setUploads((items) => items.filter((item) => !deletedIds.includes(item.id)));
      setConfirmClear(false);
      setConfirmDelete(null);
      setPreviewFile(null);
      notify(`Cleared ${result.deleted || 0} files`, "ok");
      await refreshFiles();
    } catch (err) {
      notify(err.message || "Clear failed", "warn");
    }
  }

  async function deleteFile(file) {
    try {
      await api.deleteFile(file.id);
      if (isUploadQueueSupported()) {
        await clearQueuedUpload(file.id).catch(() => {});
      }
      setUploads((items) => items.filter((item) => item.id !== file.id));
      setConfirmDelete(null);
      notify("Deleted", "ok");
      await refreshFiles();
    } catch (err) {
      notify(err.message || "Delete failed", "warn");
    }
  }

  async function copyImage(file) {
    if (!file) return { ok: false, message: "No image selected" };
    if (window.waterdrop?.copyImage) {
      const result = await window.waterdrop.copyImage(file.id);
      if (!result.ok) notify(result.message || "Copy failed", "warn");
      return result;
    }
    try {
      const response = await fetch(api.previewUrl(file.id));
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const blob = await response.blob();
      await navigator.clipboard.write([new ClipboardItem({ [blob.type]: blob })]);
      return { ok: true };
    } catch (err) {
      notify(err.message || "Copy failed", "warn");
      return { ok: false, message: err.message || "Copy failed" };
    }
  }

  async function copyFileText(file) {
    if (file.linkUrl) return copyText(file.linkUrl, "Link copied");
    if (!isTextFile(file)) return;
    try {
      const response = await fetch(api.previewUrl(file.id), { cache: "no-store" });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      await copyText(await response.text(), "Text copied");
    } catch (err) {
      notify(err.message || "Copy failed", "warn");
    }
  }

  return (
    <>
      <div className="grain" aria-hidden="true" />
      {showOnboarding && (
        <Onboarding
          apkUrl={info?.apkReleasesUrl || APK_RELEASES_URL}
          network={network}
          qrSvg={info?.qrSvg || ""}
          initialStartOnLogin={Boolean(settings.startOnLogin)}
          onCopyUrl={(url) => copyText(url, "Address copied")}
          onRefreshInfo={refreshInfo}
          onFinish={finishOnboarding}
        />
      )}
      <div className="shell" hidden={showOnboarding}>
        <aside className="conn">
          <div className="url-row">
            <div className="url-box mono" title={network.directUrl || preferredUrl}>
              {network.directUrl || preferredUrl || "Preparing..."}
            </div>
            <button
              className="icon-btn"
              title="Copy direct address"
              onClick={() => copyText(network.directUrl || preferredUrl, "Address copied")}
            >
              <Copy size={16} />
            </button>
            <button className="icon-btn only-mobile" title="QR" onClick={() => setQrOpen((open) => !open)}>
              {qrOpen ? <ChevronDown size={17} /> : <QrCode size={17} />}
            </button>
          </div>

          <div className={`qr-collapsible ${qrOpen ? "is-open" : ""}`}>
            <div className="qr-frame">
              {info?.qrSvg ? (
                <div className="qr-svg" dangerouslySetInnerHTML={{ __html: info.qrSvg }} />
              ) : (
                <span className="qr-empty mono small">QR</span>
              )}
            </div>
            <div className="conn-meta mono small">
              <span className="muted">Android APK pair</span>
              <span className={network.tailnetIp ? "ok-text" : "danger"}>
                {network.tailnetIp ? "direct ready" : "tailscale offline"}
              </span>
            </div>
          </div>

          <div className="conn-actions">
            <button className="btn btn-ghost btn-sm" onClick={refreshInfo}>
              <RefreshCw size={14} /> Refresh
            </button>
            <button
              className="btn btn-ghost btn-sm"
              onClick={() => openExternal(info?.apkReleasesUrl || APK_RELEASES_URL)}
            >
              <Smartphone size={14} /> Android APK
            </button>
            {network.servePathConfigured && network.serveUrl && (
              <a className="btn btn-ghost btn-sm" href={network.serveUrl} target="_blank" rel="noreferrer">
                <ExternalLink size={14} /> Web
              </a>
            )}
          </div>

          {isDesktop && (
            <div className="settings-panel only-desktop">
              <div className="card-title mono small muted">Settings</div>
              <label className="toggle-row">
                <span>
                  <span className="toggle-title">Start on login</span>
                  <span className="toggle-sub mono small muted">Silent tray launch.</span>
                </span>
                <input
                  className="switch"
                  type="checkbox"
                  checked={Boolean(settings.startOnLogin)}
                  onChange={(event) => updateSetting({ startOnLogin: event.target.checked })}
                />
              </label>
              <label className="toggle-row">
                <span>
                  <span className="toggle-title">Close to tray</span>
                  <span className="toggle-sub mono small muted">Server stays ready.</span>
                </span>
                <input
                  className="switch"
                  type="checkbox"
                  checked={settings.minimizeToTray !== false}
                  onChange={(event) => updateSetting({ minimizeToTray: event.target.checked })}
                />
              </label>
              <label className="toggle-row">
                <span>
                  <span className="toggle-title">Keep files for</span>
                  <span className="toggle-sub mono small muted">Shelf auto-expiry.</span>
                </span>
                <select
                  className="settings-select mono small"
                  value={Number(settings.retentionDays) || 7}
                  onChange={(event) => updateSetting({ retentionDays: Number(event.target.value) })}
                >
                  <option value={1}>1 day</option>
                  <option value={3}>3 days</option>
                  <option value={7}>7 days</option>
                  <option value={14}>14 days</option>
                  <option value={30}>30 days</option>
                </select>
              </label>
              <label className="toggle-row">
                <span>
                  <span className="toggle-title">Instant external links</span>
                  <span className="toggle-sub mono small muted">Keeps an address ready.</span>
                </span>
                <input
                  className="switch"
                  type="checkbox"
                  checked={settings.instantLinks === true}
                  onChange={(event) => updateSetting({ instantLinks: event.target.checked })}
                />
              </label>
              <label className="toggle-row">
                <span>
                  <span className="toggle-title">External link visits</span>
                  <span className="toggle-sub mono small muted">Applies to new links.</span>
                </span>
                <input type="number" min="1" max="100" className="settings-select visit-limit mono"
                  key={settings.shareLimit} defaultValue={settings.shareLimit || 1}
                  onKeyDown={e => { if (e.key === "Enter") e.currentTarget.blur(); }}
                  onBlur={async e => {
                    const input = e.currentTarget;
                    const value = input.valueAsNumber;
                    if (!Number.isInteger(value) || value < 1 || value > 100) {
                      input.value = settings.shareLimit || 1;
                      return notify("Choose 1–100 visits", "warn");
                    }
                    try {
                      await api.share("limit", "PATCH", value);
                      setSettings(old => ({ ...old, shareLimit: value }));
                      notify("Visit limit saved", "ok");
                    } catch (err) {
                      input.value = settings.shareLimit || 1;
                      notify(err.message, "warn");
                    }
                  }} />
              </label>
              <div className="update-row">
                <span className="mono small muted">
                  v{formatAppVersion(update?.currentVersion || appInfo?.version || "?")}
                </span>
                <button className="btn btn-ghost btn-xs" onClick={checkForUpdate}>
                  <RefreshCw size={13} /> Check updates
                </button>
              </div>
              <UpdateInline
                update={update}
                onDownload={downloadUpdate}
                onInstall={installUpdate}
              />
              <div className="setup-row">
                <span className="mono small muted">Setup guide</span>
                <button className="btn btn-ghost btn-xs" onClick={rerunSetup}>
                  <RefreshCw size={13} /> Re-run setup
                </button>
              </div>
            </div>
          )}

          <div className="conn-foot mono small faint">
            <Shield size={14} />
            <span>Loopback + Tailnet clients only.</span>
          </div>
        </aside>

        <main className={`work ${hasTransfers ? "has-transfers" : ""}`}>
          <div className="work-head">
            <div className="shelf-count mono small">
              <span>{stats.count} items</span>
              <span className="sep" />
              <span>{formatBytes(stats.totalBytes)}</span>
              <span className="sep" />
              <span>{Number.isFinite(stats.nextExpiry) ? `next ${timeLeft(stats.nextExpiry)}` : `${Number(settings.retentionDays) || 7} day shelf`}</span>
            </div>
            <div className="work-head-actions">
              <button className="icon-btn" title="Refresh files" onClick={refreshFiles}>
                <RefreshCw size={16} />
              </button>
              {files.length > 0 && (
                confirmClear ? (
                  <span className="confirm clear-confirm">
                    <button className="icon-btn danger" title="Clear all files" onClick={clearFiles}>
                      <Check size={16} />
                    </button>
                    <button className="icon-btn" title="Cancel" onClick={() => setConfirmClear(false)}>
                      <X size={16} />
                    </button>
                  </span>
                ) : (
                  <button className="icon-btn danger" title="Clear all files" onClick={() => setConfirmClear(true)}>
                    <Trash2 size={16} />
                  </button>
                )
              )}
              <button className="btn btn-solid btn-sm" title={uploadModeTitle} onClick={pickFiles}>
                <UploadCloud size={15} /> Upload
              </button>
            </div>
          </div>

          {notice && (
            <div
              className={`status-line ${notice.kind === "warn" ? "is-warn" : notice.kind === "ok" ? "is-ok" : ""}`}
              role="status"
              aria-live="polite"
            >
              <span className={`dot ${notice.kind === "ok" ? "dot-ok" : notice.kind === "warn" ? "dot-warn" : "dot-idle"}`} />
              <span>{notice.message}</span>
              {notice.action && (
                <button className="status-action" onClick={notice.action.run}>
                  {notice.action.label}
                </button>
              )}
            </div>
          )}

          {isDesktop && (
            <div className="folder-row only-desktop">
              <Folder size={16} />
              <span className="folder-path mono small" title={settings.downloadDir}>
                {settings.downloadDir || appInfo?.paths?.downloadDir || "Downloads"}
              </span>
              <button className="btn btn-ghost btn-xs" onClick={chooseFolder}>
                Choose
              </button>
            </div>
          )}

          <button
            className={`dropzone ${dragging ? "is-drag" : ""}`}
            onClick={pickFiles}
            onDrop={onDrop}
            onDragOver={(event) => event.preventDefault()}
            onDragEnter={onDragEnter}
            onDragLeave={onDragLeave}
            title={uploadModeTitle}
          >
            {createFolderUpload ? (
              <Folder className="dz-icon" size={34} strokeWidth={1.5} />
            ) : (
              <UploadCloud className="dz-icon" size={34} strokeWidth={1.5} />
            )}
            <span className="dz-title">{createFolderUpload ? "Drop files into a new folder" : "Drop files"}</span>
          </button>

          <form
            className={`text-compose ${textComposerOpen ? "is-open" : "is-collapsed"}`}
            onSubmit={sendTextDraft}
          >
            <button
              className="text-compose-head"
              type="button"
              onClick={() => setTextComposerOpen((open) => !open)}
              aria-expanded={textComposerOpen}
            >
              <span className="text-compose-label">
                <FileText size={16} />
                <span className="mono small muted">Text</span>
              </span>
              <span className="text-compose-summary mono small faint">
                {textDraft ? formatBytes(new Blob([textDraft]).size) : "Paste or type text"}
              </span>
              {textComposerOpen ? <ChevronDown size={16} /> : <Send size={16} />}
            </button>
            {textComposerOpen && (
              <>
                <textarea
                  className="text-compose-input"
                  value={textDraft}
                  onChange={(event) => setTextDraft(event.target.value)}
                  aria-label="Text to send"
                  placeholder="Paste text..."
                  rows={4}
                  spellCheck={true}
                  autoFocus
                />
                <div className="text-compose-actions">
                  <button
                    className="btn btn-ghost btn-xs"
                    type="button"
                    onClick={clearTextDraft}
                    disabled={!textDraft}
                  >
                    <X size={13} /> Clear
                  </button>
                  <button className="btn btn-solid btn-xs" type="submit" disabled={!textDraft.trim()}>
                    <Send size={13} /> Send Text
                  </button>
                </div>
              </>
            )}
          </form>

          <label className="bulk-toggle">
            <input
              type="checkbox"
              checked={createFolderUpload}
              onChange={(event) => setCreateFolderUpload(event.target.checked)}
            />
            <span>
              <span className="bulk-title">Create Folder</span>
              <span className="bulk-sub mono small muted">Group the next selection as a ZIP-downloadable folder.</span>
            </span>
          </label>

          <input ref={fileInputRef} type="file" multiple hidden onChange={onFilesPicked} />

          {files.length > 0 && (
            <div className="shelf-tools">
              <label className="shelf-search">
                <Search size={14} aria-hidden="true" />
                <input
                  type="search"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder="Search files..."
                  aria-label="Search files"
                />
                {query && (
                  <button className="shelf-search-clear" type="button" title="Clear search" onClick={() => setQuery("")}>
                    <X size={14} />
                  </button>
                )}
              </label>
              <select
                className="settings-select mono small"
                value={sortBy}
                onChange={(event) => setSortBy(event.target.value)}
                aria-label="Sort files"
              >
                <option value="recent">Newest</option>
                <option value="name">Name</option>
                <option value="size">Size</option>
              </select>
            </div>
          )}

          <section className="shelf">
            {files.length === 0 && placeholders.length === 0 ? (
              <div className="empty">NO FILES ON THE SHELF</div>
            ) : visibleFiles.length === 0 && placeholders.length === 0 ? (
              <div className="empty">NO FILES MATCH YOUR SEARCH</div>
            ) : (
              <>
                {placeholders.map((item) => (
                  <PlaceholderCard item={item} key={item.id} />
                ))}
                {visibleFiles.map((file) => (
                <FileCard
                  activeDownload={activeDownloadByFileId.get(file.id) || null}
                  api={api}
                  confirmDelete={confirmDelete === file.id}
                  file={file}
                  isDesktop={isDesktop}
                  key={file.id}
                  onCopyHash={() => copyText(file.sha256, "Hash copied")}
                  onCopyLink={() => isFolderEntry(file) ? copyFileLink(file) : setShareFile(file)}
                  onCopyText={() => copyFileText(file)}
                  onDelete={() => deleteFile(file)}
                  onDownload={() => downloadFile(file)}
                  onNativeDownloadStart={() => trackNativeDownloadLaunch(file)}
                  onPreview={() => file.linkUrl ? openExternal(file.linkUrl) : setPreviewFile(file)}
                  onRename={() => renameEntry(file)}
                  onRequestDelete={() => setConfirmDelete(file.id)}
                  onCancelDelete={() => setConfirmDelete(null)}
                  onStartDrag={(event) => startExternalDrag(file, event)}
                />
                ))}
              </>
            )}
          </section>
        </main>
      </div>

      {shareFile && <ShareDialog file={shareFile} api={api} limit={settings.shareLimit || 1}
        onCopy={copyText} onPrivate={() => copyFileLink(shareFile)} onClose={() => setShareFile(null)} />}
      {!showOnboarding && hasTransfers && (
        <TransferDock
          collapsed={dockCollapsed}
          downloads={downloads}
          onCancelDownload={cancelDownload}
          onCancelUpload={cancelUpload}
          onDismissDownload={dismissDownload}
          onDismissUpload={dismissUpload}
          onRetryUpload={retryUpload}
          onToggleCollapse={() => setDockCollapsed((c) => !c)}
          uploads={uploads}
        />
      )}

      {previewFile && (
        <PreviewModal
          api={api}
          file={previewFile}
          isDesktop={isDesktop}
          onClose={() => setPreviewFile(null)}
          onCopyImage={() => copyImage(previewFile)}
          onCopyText={() => copyFileText(previewFile)}
          onDownload={() => downloadFile(previewFile)}
          onRename={() => renameEntry(previewFile)}
        />
      )}

    </>
  );
}

function openExternal(url) {
  if (!/^https?:\/\//i.test(url)) return;
  if (window.waterdrop?.openExternal) {
    window.waterdrop.openExternal(url);
  } else {
    window.open(url, "_blank", "noreferrer");
  }
}

function createTextUploadFile(text) {
  const name = textUploadName(text);
  const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
  try {
    return new File([blob], name, { type: "text/plain", lastModified: Date.now() });
  } catch {
    blob.name = name;
    blob.lastModified = Date.now();
    return blob;
  }
}

function textUploadName(text) {
  const firstLine = String(text || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  const base = (firstLine || "Text")
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 48);
  const stamp = new Date().toISOString().slice(0, 16).replace("T", " ").replace(":", ".");
  return `${base || "Text"} ${stamp}.txt`;
}

function Onboarding({ apkUrl, network, qrSvg, initialStartOnLogin, onCopyUrl, onRefreshInfo, onFinish }) {
  const [step, setStep] = useState(0);
  const [direction, setDirection] = useState("fwd");
  const [tsStatus, setTsStatus] = useState(null);
  const [tsChecking, setTsChecking] = useState(false);
  const [startOnLogin, setStartOnLogin] = useState(initialStartOnLogin);
  const [finishing, setFinishing] = useState(false);

  const checkTailscale = useCallback(async () => {
    setTsChecking(true);
    try {
      if (window.waterdrop?.tailscaleStatus) {
        const result = await window.waterdrop.tailscaleStatus();
        setTsStatus(result.ok ? result.status : { found: false });
      } else {
        setTsStatus(network || { found: false });
      }
      await onRefreshInfo?.({ silent: true });
    } finally {
      setTsChecking(false);
    }
  }, [network, onRefreshInfo]);

  useEffect(() => {
    if (step === 1 || step === 3) checkTailscale();
  }, [step, checkTailscale]);

  function go(next) {
    setDirection(next > step ? "fwd" : "back");
    setStep(Math.max(0, Math.min(LAST_ONBOARD_STEP, next)));
  }

  async function finish() {
    setFinishing(true);
    await onFinish({ startOnLogin });
    setFinishing(false);
  }

  const ts = tsStatus || network || {};
  const tsState = !ts.found
    ? { dot: "dot-warn", msg: "Tailscale isn't installed on this PC yet. Install it, then re-check." }
    : !ts.loggedIn
      ? { dot: "dot-warn", msg: "Tailscale is installed but not signed in. Open Tailscale and log in." }
      : !ts.running
        ? { dot: "dot-warn", msg: "Tailscale is signed in but not connected. Connect it, then re-check." }
        : { dot: "dot-ok", msg: ts.dnsName ? `Connected as ${ts.dnsName}` : "Connected and ready." };
  const directReady = Boolean(network?.tailnetIp || ts?.tailnetIp);
  const directAddr = network?.directUrl || network?.preferredUrl || "";

  return (
    <section className="onboarding">
      <aside className="onb-rail">
        <div className="onb-brand">
          <img className="onb-brand-mark" src={logoUrl} alt="WaterDrop logo" />
          <span className="onb-brand-name">WaterDrop</span>
        </div>
        <ol className="onb-steps">
          {ONBOARDING_STEPS.map((label, i) => (
            <li className="onb-step" key={label}>
              <span className={`onb-dot ${i < step ? "is-done" : i === step ? "is-active" : ""}`}>
                {i < step ? <Check size={11} strokeWidth={3} /> : i + 1}
              </span>
              <span className={`onb-label ${i === step ? "is-active" : ""}`}>{label}</span>
            </li>
          ))}
        </ol>
        <p className="onb-foot mono small faint">Private file shelf, your network only.</p>
      </aside>

      <div className="onb-pane">
        <div className="onb-body">
          <div className={`onb-view onb-anim-${direction}`} key={step}>
            {step === 0 && (
              <div className="onb-welcome">
                <span className="onb-iris" aria-hidden="true" />
                <img className="onb-hero-mark" src={logoUrl} alt="WaterDrop logo" />
                <h1 className="onb-title">Welcome to WaterDrop</h1>
                <p className="onb-lead">
                  A private, AirDrop-style shelf linking this PC directly to the WaterDrop Android
                  app over Tailscale. No cloud, no web proxy, full wire speed.
                </p>
                <ul className="onb-chips">
                  <li>Direct Tailnet tunnel</li>
                  <li>Native Android APK + 16× parallel streams</li>
                  <li>Original bytes, no re-encoding</li>
                </ul>
              </div>
            )}

            {step === 1 && (
              <div className="onb-step-body">
                <h1 className="onb-title">Install Tailscale on this PC</h1>
                <p className="onb-lead">
                  WaterDrop reaches your phone through Tailscale — a private encrypted tunnel
                  between your own devices. Install it here and sign in to your account.
                </p>
                <div className="onb-card">
                  <div className="status-line">
                    <span className={`dot ${tsChecking ? "dot-idle" : tsState.dot}`} />
                    <span>{tsChecking ? "Checking Tailscale…" : tsState.msg}</span>
                  </div>
                </div>
                <div className="onb-actions">
                  <button className="btn btn-ghost btn-sm" onClick={() => openExternal(TAILSCALE_URL)}>
                    <ExternalLink size={14} /> Get Tailscale
                  </button>
                  <button className="btn btn-ghost btn-sm" onClick={checkTailscale} disabled={tsChecking}>
                    <RefreshCw size={14} /> Re-check
                  </button>
                </div>
              </div>
            )}

            {step === 2 && (
              <div className="onb-step-body">
                <h1 className="onb-title">Install on your phone</h1>
                <p className="onb-lead">
                  Install Tailscale (same account) and the <b>WaterDrop Android app</b> so your
                  phone connects straight to this PC without needing a browser.
                </p>
                <div className="onb-phone-steps">
                  <div className="onb-phone-step">
                    <span className="onb-phone-num">1</span>
                    <h3 className="onb-phone-title">Tailscale</h3>
                    <p className="onb-phone-desc">Sign in with the same account and connect.</p>
                    <div className="onb-phone-links">
                      <button className="onb-link" onClick={() => openExternal(TAILSCALE_ANDROID_URL)}>Google Play ↗</button>
                      <button className="onb-link" onClick={() => openExternal(TAILSCALE_IOS_URL)}>App Store ↗</button>
                    </div>
                  </div>
                  <div className="onb-phone-step">
                    <span className="onb-phone-num">2</span>
                    <h3 className="onb-phone-title">WaterDrop APK</h3>
                    <p className="onb-phone-desc">Download the latest Android APK from Releases.</p>
                    <div className="onb-phone-links">
                      <button className="onb-link" onClick={() => openExternal(apkUrl)}>Get Android APK ↗</button>
                    </div>
                  </div>
                  <div className="onb-phone-step">
                    <span className="onb-phone-num">3</span>
                    <h3 className="onb-phone-title">Open &amp; Scan</h3>
                    <p className="onb-phone-desc">Tap Scan QR on the next step to link permanently.</p>
                  </div>
                </div>
              </div>
            )}

            {step === 3 && (
              <div className="onb-step-body">
                <h1 className="onb-title">Pair your phone</h1>
                <p className="onb-lead">
                  Open the <b>WaterDrop</b> app on Android and scan this QR code. Your phone links
                  directly over Tailscale — no website publishing or certificates needed.
                </p>
                <div className="onb-pair-grid">
                  <div className="onb-pair-qr">
                    <div className="qr-frame onb-qr-frame">
                      {qrSvg ? (
                        <div className="qr-svg" dangerouslySetInnerHTML={{ __html: qrSvg }} />
                      ) : (
                        <span className="qr-empty mono small">Waiting for Tailscale…</span>
                      )}
                    </div>
                  </div>
                  <div className="onb-pair-info">
                    <div className="onb-card">
                      <div className="status-line">
                        <span className={`dot ${directReady ? "dot-ok" : "dot-warn"}`} />
                        <span>
                          {directReady
                            ? "Direct Tailnet link ready for Android pairing."
                            : "Connect Tailscale on this PC to generate your pairing QR."}
                        </span>
                      </div>
                      {directAddr && (
                        <div className="onb-url mono small" title={directAddr}>{directAddr}</div>
                      )}
                    </div>
                    <div className="onb-actions">
                      {directAddr && (
                        <button className="btn btn-solid btn-sm" onClick={() => onCopyUrl?.(directAddr)}>
                          <Copy size={14} /> Copy address
                        </button>
                      )}
                      <button className="btn btn-ghost btn-sm" onClick={checkTailscale} disabled={tsChecking}>
                        <RefreshCw size={14} /> Refresh
                      </button>
                    </div>
                  </div>
                </div>
                <p className="onb-note mono small faint">
                  You can always scan this QR code later from the left sidebar.
                </p>
              </div>
            )}

            {step === 4 && (
              <div className="onb-step-body">
                <span className="onb-hero-mark onb-hero-mark-sm"><ShieldCheck size={44} strokeWidth={1.35} /></span>
                <h1 className="onb-title">You're all set</h1>
                <p className="onb-lead">
                  Drop files into WaterDrop on this PC or share straight from your Android phone.
                  Should WaterDrop start automatically when this computer boots?
                </p>
                <div className="onb-segmented" role="radiogroup" aria-label="Start on login">
                  <button
                    type="button"
                    className={`onb-seg ${startOnLogin ? "is-selected" : ""}`}
                    role="radio"
                    aria-checked={startOnLogin}
                    onClick={() => setStartOnLogin(true)}
                  >
                    Yes, start on boot
                  </button>
                  <button
                    type="button"
                    className={`onb-seg ${!startOnLogin ? "is-selected" : ""}`}
                    role="radio"
                    aria-checked={!startOnLogin}
                    onClick={() => setStartOnLogin(false)}
                  >
                    No, I'll open it
                  </button>
                </div>
                <p className="onb-note mono small faint">You can change this anytime in Settings.</p>
              </div>
            )}
          </div>
        </div>

        <div className="onb-nav">
          <button className="btn btn-ghost" onClick={() => go(step - 1)} hidden={step === 0}>
            <ArrowLeft size={15} /> Back
          </button>
          {step === LAST_ONBOARD_STEP ? (
            <button className="btn btn-solid" onClick={finish} disabled={finishing}>
              {finishing ? "Finishing…" : "Finish"} <Check size={15} />
            </button>
          ) : (
            <button className="btn btn-solid" onClick={() => go(step + 1)}>
              Next <ArrowRight size={15} />
            </button>
          )}
        </div>
      </div>
    </section>
  );
}

function UpdateInline({ update, onDownload, onInstall }) {
  if (!update) return null;
  const { state } = update;
  if (state === "idle") return null;

  return (
    <div className={`update-inline ${state === "error" ? "is-error" : ""}`} role="status">
      {state === "checking" && <span className="mono small muted">Checking for updates...</span>}
      {state === "up-to-date" && <span className="mono small muted">{update.message || "You're on the latest version."}</span>}
      {state === "dev" && <span className="mono small muted">Updates run only in the installed app.</span>}
      {state === "error" && <span className="mono small danger">{update.message || "Update check failed."}</span>}
      {state === "available" && (
        <>
          <span className="mono small muted">Version {formatAppVersion(update.version)} is available.</span>
          <button className="btn btn-solid btn-xs" onClick={onDownload}>
            <Download size={13} /> Download &amp; Update
          </button>
        </>
      )}
      {state === "downloading" && (
        <>
          <div className="update-progress" aria-label={`Downloading ${update.percent || 0}%`}>
            <span style={{ width: `${update.percent || 0}%` }} />
          </div>
          <span className="mono small muted">{update.percent || 0}%</span>
        </>
      )}
      {state === "downloaded" && (
        <>
          <span className="mono small muted">Version {formatAppVersion(update.version || "")} is ready.</span>
          <button className="btn btn-solid btn-xs" onClick={onInstall}>
            <RefreshCw size={13} /> Install &amp; Restart
          </button>
        </>
      )}
    </div>
  );
}

function formatPercent(value) {
  const pct = Math.max(0, Math.min(100, Number(value || 0)));
  if (pct >= 100) return "100%";
  if (pct > 0 && pct < 10) return `${pct.toFixed(1)}%`;
  return `${Math.round(pct)}%`;
}

function formatEta(seconds) {
  if (!seconds || seconds <= 0) return "";
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.ceil(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  return `${Math.ceil(minutes / 60)}h`;
}

// Floating transfer dock anchored at the bottom edge (mobile full-width sheet,
// desktop bottom-right command tray) so active uploads & downloads are always
// visible regardless of scroll position. Each card separates header, dedicated
// 100%-width progress track, and telemetry footer so speed never crushes the bar.
function TransferDock({
  collapsed,
  downloads,
  onCancelDownload,
  onCancelUpload,
  onDismissDownload,
  onDismissUpload,
  onRetryUpload,
  onToggleCollapse,
  uploads,
}) {
  const allItems = [
    ...downloads.map((item) => ({ kind: "download", item })),
    ...uploads.map((item) => ({ kind: "upload", item })),
  ];
  const activeCount = allItems.filter(({ item }) =>
    ["downloading", "uploading", "preparing", "syncing", "browser"].includes(item.status)
  ).length;
  const totalSpeed = allItems.reduce(
    (sum, { item }) =>
      sum + (["downloading", "uploading"].includes(item.status) ? Number(item.speedBps || 0) : 0),
    0
  );
  const showHeader = allItems.length > 1 || collapsed;

  return (
    <aside
      className={`transfer-dock ${collapsed ? "is-collapsed" : ""}`}
      aria-label="Active transfers"
      aria-live="polite"
    >
      {showHeader && (
        <button
          type="button"
          className="transfer-dock-head"
          onClick={onToggleCollapse}
          aria-expanded={!collapsed}
        >
          <span className="transfer-dock-title mono small">
            {activeCount > 0
              ? `${activeCount} active ${activeCount === 1 ? "transfer" : "transfers"}`
              : `${allItems.length} ${allItems.length === 1 ? "transfer" : "transfers"}`}
          </span>
          {totalSpeed > 0 && (
            <span className="transfer-dock-speed mono small tabnum">
              {formatBytes(totalSpeed)}/s
            </span>
          )}
          <span className="transfer-dock-chevron" aria-hidden="true">
            {collapsed ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
          </span>
        </button>
      )}
      {!collapsed && (
        <div className="transfer-dock-list">
          {allItems.map(({ kind, item }) => (
            <TransferCard
              key={item.id}
              kind={kind}
              item={item}
              onCancel={kind === "download" ? () => onCancelDownload(item) : () => onCancelUpload(item)}
              onDismiss={kind === "download" ? () => onDismissDownload(item) : () => onDismissUpload(item)}
              onRetry={kind === "upload" ? () => onRetryUpload(item) : undefined}
            />
          ))}
        </div>
      )}
    </aside>
  );
}

function TransferCard({ kind, item, onCancel, onDismiss, onRetry }) {
  const isDone = item.status === "done";
  const isError = item.status === "error";
  const isQueued = item.status === "queued";
  const isBrowser = item.status === "browser";
  const isActive =
    item.status === "downloading" ||
    item.status === "uploading" ||
    item.status === "preparing" ||
    item.status === "syncing";
  const loadedBytes = Number(item.loadedBytes || 0);
  const totalBytes = Number(item.size || 0);
  const progress = isDone ? 100 : Math.max(0, Math.min(100, Number(item.progress || 0)));
  const isIndeterminate = isBrowser || (isActive && loadedBytes <= 0 && progress <= 0);
  const speedBps = Number(item.speedBps || 0);
  const etaSeconds = Number(item.etaSeconds || 0);

  const pctLabel = isDone
    ? "Done"
    : isBrowser
      ? "Started"
      : isError
        ? "Error"
        : isQueued
          ? "Paused"
          : isIndeterminate
            ? "Starting"
            : formatPercent(progress);

  const canRetry = kind === "upload" && (isQueued || isError) && Boolean(onRetry);
  const showCancel = isActive;
  const showDismiss = isDone || isError || isQueued || isBrowser;

  const boostTag = item.compressed
    ? "gzip"
    : Number(item.parallelCount || 0) >= 2
      ? `${item.parallelCount}×`
      : "";

  return (
    <div
      className={`tx-card is-${kind} ${isDone ? "is-done" : ""} ${isError ? "is-error" : ""} ${isActive || isBrowser ? "is-active" : ""}`}
    >
      <div className="tx-head">
        <span className={`tx-badge is-${kind} ${isDone ? "is-done" : isError ? "is-error" : ""}`} aria-hidden="true">
          {isDone ? (
            <Check size={14} strokeWidth={2.5} />
          ) : isError ? (
            <AlertCircle size={14} />
          ) : kind === "download" ? (
            <ArrowDown size={14} className={isActive || isBrowser ? "tx-arrow-drop" : ""} />
          ) : (
            <ArrowUp size={14} className={isActive ? "tx-arrow-rise" : ""} />
          )}
        </span>
        <span className="tx-name" title={item.name}>
          {item.name}
        </span>
        <span
          className={`tx-pct mono small tabnum ${isDone ? "ok" : isError ? "err" : isQueued ? "queued" : ""}`}
        >
          {pctLabel}
        </span>
        {canRetry && (
          <button
            type="button"
            className="icon-btn tx-icon-btn"
            title="Retry upload"
            aria-label={`Retry ${item.name}`}
            onClick={onRetry}
          >
            <RefreshCw size={13} />
          </button>
        )}
        {showCancel && (
          <button
            type="button"
            className="icon-btn tx-icon-btn"
            title="Cancel"
            aria-label={`Cancel ${item.name}`}
            onClick={onCancel}
          >
            <X size={14} />
          </button>
        )}
        {!showCancel && showDismiss && (
          <button
            type="button"
            className="icon-btn tx-icon-btn"
            title="Dismiss"
            aria-label={`Dismiss ${item.name}`}
            onClick={onDismiss}
          >
            <X size={14} />
          </button>
        )}
      </div>

      <div
        className={`tx-track ${isIndeterminate ? "is-indeterminate" : ""}`}
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={isIndeterminate ? undefined : Math.round(progress)}
        aria-label={`${kind === "download" ? "Downloading" : "Uploading"} ${item.name}`}
      >
        <div
          className={`tx-fill is-${kind} ${isDone ? "is-done" : ""} ${isError ? "is-error" : ""} ${isQueued ? "is-queued" : ""}`}
          style={isIndeterminate ? undefined : { width: `${progress}%` }}
        />
      </div>

      <div className="tx-foot mono small tabnum">
        <span className="tx-telemetry">
          {isDone ? (
            <span className="tx-state-ok">{kind === "download" ? "Saved" : "Uploaded"}</span>
          ) : isBrowser ? (
            <span className="muted">Downloading in browser…</span>
          ) : isError ? (
            <span className="danger">{item.lastError || "Transfer failed"}</span>
          ) : isQueued ? (
            <span className="muted">{item.lastError || "Paused · tap retry"}</span>
          ) : speedBps > 0 ? (
            <>
              <span className="tx-speed">{formatBytes(speedBps)}/s</span>
              {etaSeconds > 0 ? (
                <span className="muted">· {formatEta(etaSeconds)} left</span>
              ) : progress >= 99 ? (
                <span className="muted">· Finalizing…</span>
              ) : null}
              {boostTag && (
                <span className="tx-boost" title={item.compressed ? "Compressed on the fly" : `${item.parallelCount} parallel connections`}>
                  <Zap size={10} /> {boostTag}
                </span>
              )}
            </>
          ) : (
            <span className="muted">
              {progress >= 99 ? "Finalizing…" : "Connecting…"}
            </span>
          )}
        </span>
        <span className="tx-bytes muted">
          {isActive && totalBytes > 0 && loadedBytes > 0
            ? `${formatBytes(loadedBytes)} / ${formatBytes(totalBytes)}`
            : totalBytes > 0
              ? formatBytes(totalBytes)
              : ""}
        </span>
      </div>
    </div>
  );
}

function PlaceholderCard({ item }) {
  const name = item.name || "Incoming file";
  const total = Number(item.size || 0);
  const received = Number(item.receivedBytes || 0);
  const hasProgress = total > 0 && received > 0;
  const pct = hasProgress ? Math.min(99.5, (received / total) * 100) : 0;

  return (
    <article className="file file-placeholder" aria-label={`Receiving ${name}`} aria-busy="true">
      <div className="file-tile file-tile-loading shimmer">
        <UploadCloud className="placeholder-icon" size={22} strokeWidth={1.5} aria-hidden="true" />
      </div>
      <div className="file-body">
        <div className="file-name" title={name}>
          {name}
        </div>
        <div className="file-meta mono small tabnum">
          <span>
            {hasProgress
              ? `${formatBytes(received)} / ${formatBytes(total)}`
              : total
                ? formatBytes(total)
                : "Receiving…"}
          </span>
          <span className="placeholder-status">
            <UploadCloud size={12} /> {hasProgress ? formatPercent(pct) : "uploading"}
          </span>
        </div>
        {hasProgress ? (
          <div className="placeholder-progress" aria-hidden="true">
            <span className="placeholder-progress-fill" style={{ width: `${pct}%` }} />
          </div>
        ) : (
          <span className="placeholder-line shimmer" aria-hidden="true" />
        )}
      </div>
      <div className="file-actions">
        <span className="placeholder-pill shimmer" aria-hidden="true" />
      </div>
    </article>
  );
}

function FileCard({
  activeDownload,
  api,
  confirmDelete,
  file,
  isDesktop,
  onCancelDelete,
  onCopyHash,
  onCopyLink,
  onCopyText,
  onDelete,
  onDownload,
  onNativeDownloadStart,
  onPreview,
  onRename,
  onRequestDelete,
  onStartDrag,
}) {
  const Icon = iconFor(file);
  const isFolder = isFolderEntry(file);
  const isImage = isImageFile(file);
  const isVideo = isVideoFile(file);
  const isPdf = isPdfFile(file);
  const isText = isTextFile(file);
  const dlActive = Boolean(activeDownload && (activeDownload.status === "downloading" || activeDownload.status === "browser"));
  const dlDone = Boolean(activeDownload && activeDownload.status === "done");
  const dlPct = Number(activeDownload?.progress || 0);
  const dlIndeterminate = Boolean(
    activeDownload &&
      (activeDownload.status === "browser" ||
        (activeDownload.status === "downloading" && Number(activeDownload.loadedBytes || 0) <= 0 && dlPct <= 0))
  );
  const title = file.linkUrl ? "Open " + file.linkUrl : isFolder ? "Open folder." : isDesktop ? "Click to preview. Drag to copy." : "Click to preview.";
  function onCardKeyDown(event) {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    onPreview();
  }

  return (
    <article
      aria-label={file.linkUrl ? title : `Preview ${file.name}`}
      className={`file ${isFolder ? "file-folder" : ""} ${dlActive ? "is-downloading" : ""} ${dlDone ? "is-download-done" : ""}`}
      draggable={isDesktop && !isFolder}
      onClick={onPreview}
      onDragStart={isDesktop ? onStartDrag : undefined}
      onKeyDown={onCardKeyDown}
      tabIndex={0}
      title={title}
    >
      <div className={`file-tile ${isImage || isVideo || isPdf ? "has-preview" : ""}`}>
        {isFolder ? (
          <>
            <Folder size={34} strokeWidth={1.35} />
            <span className="file-badge mono">ZIP</span>
          </>
        ) : file.linkUrl ? (
          <ExternalLink size={27} />
        ) : isImage ? (
          <img className="file-preview-img" src={api.previewUrl(file.id)} alt="" loading="lazy" draggable={false} />
        ) : isVideo ? (
          <>
            <VideoFrames url={api.framesUrl(file.id)} />
            <span className="file-badge mono">VIDEO</span>
          </>
        ) : isPdf ? (
          <>
            <object
              className="file-preview-pdf"
              data={`${api.previewUrl(file.id)}#toolbar=0&navpanes=0&scrollbar=0`}
              type="application/pdf"
              draggable={false}
              aria-label={`Preview of ${file.name}`}
            >
              <Icon size={26} strokeWidth={1.45} />
            </object>
            <span className="pdf-icon-preview" aria-hidden="true">
              <Icon size={30} strokeWidth={1.35} />
            </span>
            <span className="file-badge mono">PDF</span>
          </>
        ) : (
          <Icon size={26} strokeWidth={1.45} />
        )}
      </div>
      <div className="file-body">
        <div className="file-name" title={file.linkUrl || file.name}>
          {file.linkUrl || file.name}
        </div>
        <div className="file-meta mono small">
          <span>{isFolder ? `${file.itemCount || 0} files` : formatBytes(file.size)}</span>
          {isFolder && <span>{formatBytes(file.size)}</span>}
          <span>
            <Clock3 size={12} /> {timeLeft(file.expiresAt)}
          </span>
          <span>
            <Download size={12} /> {file.downloads || 0}
          </span>
        </div>
        {isFolder ? (
          <button
            className="file-sha mono small"
            onClick={(event) => {
              event.stopPropagation();
              onRename?.();
            }}
            onKeyDown={(event) => event.stopPropagation()}
            title="Rename folder"
          >
            <Pencil size={12} /> Rename
          </button>
        ) : (
          <button
            className="file-sha mono small"
            onClick={(event) => {
              event.stopPropagation();
              onCopyHash();
            }}
            onKeyDown={(event) => event.stopPropagation()}
            title={file.sha256}
          >
            <Info size={12} /> {shortHash(file.sha256)}
          </button>
        )}
      </div>
      <div
        className="file-actions"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => event.stopPropagation()}
      >
        {isDesktop ? (
          <>
            <button
              className={`btn btn-solid btn-xs tabnum ${dlActive ? "is-busy" : ""} ${dlDone ? "is-done" : ""}`}
              onClick={onDownload}
            >
              {dlDone ? (
                <>
                  <Check size={14} /> Saved
                </>
              ) : dlActive ? (
                <>
                  <ArrowDown size={14} className="tx-arrow-drop" /> {dlPct > 0 ? formatPercent(dlPct) : "Saving…"}
                </>
              ) : (
                <>
                  <HardDriveDownload size={14} /> Save
                </>
              )}
            </button>
            {isText && (
              <button className="btn btn-ghost btn-xs" onClick={onCopyText}>
                <Copy size={14} /> Copy
              </button>
            )}
          </>
        ) : (
          <>
            <a
              className={`btn btn-solid btn-xs tabnum ${dlActive ? "is-busy" : ""} ${dlDone ? "is-done" : ""}`}
              href={api.downloadUrl(file.id)}
              download
              onClick={(event) => {
                // Take over with the accelerated multi-connection download
                // whenever supported; for native fallbacks (iOS Safari / ZIP
                // folders / >512 MB), let the browser's native link proceed
                // while still firing immediate visual feedback on card & dock.
                if (!isFolder && canParallelDownload(file)) {
                  event.preventDefault();
                  onDownload();
                  return;
                }
                onNativeDownloadStart?.();
              }}
            >
              {dlDone ? (
                <>
                  <Check size={14} /> Done
                </>
              ) : activeDownload?.status === "browser" ? (
                <>
                  <ArrowDown size={14} className="tx-arrow-drop" /> Started
                </>
              ) : dlActive ? (
                <>
                  <ArrowDown size={14} className="tx-arrow-drop" /> {dlPct > 0 ? formatPercent(dlPct) : "Starting…"}
                </>
              ) : (
                <>
                  <Download size={14} /> Get
                </>
              )}
            </a>
            {isText && (
              <button className="btn btn-ghost btn-xs" onClick={onCopyText}>
                <Copy size={14} /> Copy
              </button>
            )}
          </>
        )}
        <button className="icon-btn" title={isFolder ? "Copy Tailscale link" : "Share file"} onClick={onCopyLink}>
          {isFolder ? <Link2 size={16} /> : <Share2 size={16} />}
        </button>
        {confirmDelete ? (
          <span className="confirm">
            <button className="icon-btn danger" title="Delete now" onClick={onDelete}>
              <Check size={16} />
            </button>
            <button className="icon-btn" title="Cancel" onClick={onCancelDelete}>
              <X size={16} />
            </button>
          </span>
        ) : (
          <button className="icon-btn danger" title="Delete" onClick={onRequestDelete}>
            <Trash2 size={16} />
          </button>
        )}
      </div>
      {(dlActive || dlDone) && (
        <div
          className={`file-progress-rail ${dlIndeterminate ? "is-indeterminate" : ""} ${dlDone ? "is-done" : ""}`}
          aria-hidden="true"
        >
          <span style={dlIndeterminate ? undefined : { width: `${dlDone ? 100 : dlPct}%` }} />
        </div>
      )}
    </article>
  );
}

function PreviewModal({ api, file, isDesktop, onClose, onCopyImage, onCopyText, onDownload, onRename }) {
  const kind = previewKindFor(file);
  const previewUrl = kind === "folder" ? "" : api.previewUrl(file.id);
  const [contextMenu, setContextMenu] = useState(null);
  const [closing, setClosing] = useState(false);
  const closeTimer = useRef(null);

  const requestClose = useCallback(() => {
    setClosing((already) => {
      if (already) return already;
      closeTimer.current = window.setTimeout(() => onClose(), 200);
      return true;
    });
  }, [onClose]);

  useEffect(() => () => window.clearTimeout(closeTimer.current), []);

  const copyImageFromPreview = useCallback(async () => {
    if (kind !== "image") return;
    setContextMenu((menu) => (menu ? { ...menu, busy: true } : menu));
    const result = await onCopyImage?.();
    if (result?.ok) {
      setContextMenu((menu) => (menu ? { ...menu, busy: false, copied: true } : menu));
      window.setTimeout(() => setContextMenu(null), 650);
      return;
    }
    setContextMenu((menu) => (menu ? { ...menu, busy: false } : menu));
  }, [kind, onCopyImage]);

  useEffect(() => {
    const onKeyDown = (event) => {
      if (event.key === "Escape") {
        if (contextMenu) {
          setContextMenu(null);
          return;
        }
        requestClose();
      }
      if (kind === "image" && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "c") {
        event.preventDefault();
        copyImageFromPreview();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [contextMenu, copyImageFromPreview, kind, requestClose]);

  useEffect(() => {
    if (!contextMenu) return undefined;
    const closeContextMenu = () => setContextMenu(null);
    document.addEventListener("click", closeContextMenu);
    window.addEventListener("blur", closeContextMenu);
    return () => {
      document.removeEventListener("click", closeContextMenu);
      window.removeEventListener("blur", closeContextMenu);
    };
  }, [contextMenu]);

  return (
    <div
      className={`preview-overlay ${closing ? "closing" : ""}`}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) requestClose();
      }}
    >
      <section className="preview-dialog" aria-label={`Preview ${file.name}`} aria-modal="true" role="dialog">
        <header className="preview-head">
          <div className="preview-title-block">
            <div className="preview-title" title={file.name}>
              {file.name}
            </div>
            <div className="preview-meta mono small">
              <span>{formatBytes(file.size)}</span>
              <span>{kind === "folder" ? `${file.itemCount || 0} files` : file.mimeType || "application/octet-stream"}</span>
              <span>{timeLeft(file.expiresAt)}</span>
            </div>
          </div>
          <button className="icon-btn" title="Close preview" onClick={requestClose}>
            <X size={16} />
          </button>
        </header>

        <div className={`preview-body preview-${kind}`}>
          {kind === "folder" && <FolderPreview file={file} />}
          {kind === "image" && (
            <img
              className="preview-media"
              src={previewUrl}
              alt={file.name}
              onContextMenu={(event) => {
                event.preventDefault();
                setContextMenu({
                  x: Math.min(event.clientX, window.innerWidth - 190),
                  y: Math.min(event.clientY, window.innerHeight - 56),
                  busy: false,
                  copied: false,
                });
              }}
            />
          )}
          {kind === "video" && <video className="preview-media" src={previewUrl} controls autoPlay={false} />}
          {kind === "audio" && (
            <div className="preview-audio-wrap">
              <FileAudio size={44} strokeWidth={1.3} />
              <audio className="preview-audio" src={previewUrl} controls />
            </div>
          )}
          {kind === "pdf" && <iframe className="preview-frame" title={file.name} src={previewUrl} />}
          {kind === "text" && <TextPreview file={file} url={previewUrl} />}
          {kind === "other" && (
            <div className="preview-empty">
              <MoreHorizontal size={42} strokeWidth={1.35} />
              <span>No inline preview for this file type.</span>
            </div>
          )}
        </div>

        <footer className="preview-foot">
          <button className="btn btn-solid btn-sm" onClick={onDownload}>
            {isDesktop ? <HardDriveDownload size={14} /> : <Download size={14} />}
            {isDesktop ? "Save" : "Get"}
          </button>
          {kind === "text" && (
            <button className="btn btn-ghost btn-sm" onClick={onCopyText}>
              <Copy size={14} /> Copy
            </button>
          )}
          <button className="btn btn-ghost btn-sm" onClick={onRename}>
            <Pencil size={14} /> Rename
          </button>
          {kind !== "folder" && (
            <a className="btn btn-ghost btn-sm" href={previewUrl} target="_blank" rel="noreferrer">
              <ExternalLink size={14} /> Open
            </a>
          )}
        </footer>
      </section>
      {contextMenu && (
        <div
          className="context-menu"
          style={{ left: contextMenu.x, top: contextMenu.y }}
          onMouseDown={(event) => event.stopPropagation()}
          role="menu"
        >
          <button className="context-menu-item" onClick={copyImageFromPreview} role="menuitem">
            <Copy size={14} />
            {contextMenu.copied ? "Copied" : contextMenu.busy ? "Copying..." : "Copy image"}
          </button>
        </div>
      )}
    </div>
  );
}

function TextPreview({ file, url }) {
  const [state, setState] = useState({ status: "loading", text: "" });

  useEffect(() => {
    const limit = 2 * 1024 * 1024;
    if (Number(file.size || 0) > limit) {
      setState({ status: "too-large", text: "" });
      return undefined;
    }

    const controller = new AbortController();
    setState({ status: "loading", text: "" });
    fetch(url, { cache: "no-store", signal: controller.signal })
      .then((response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return response.text();
      })
      .then((text) => setState({ status: "ready", text }))
      .catch((err) => {
        if (err.name !== "AbortError") setState({ status: "error", text: err.message });
      });
    return () => controller.abort();
  }, [file.size, url]);

  if (state.status === "loading") {
    return <div className="preview-empty mono">Loading preview...</div>;
  }
  if (state.status === "too-large") {
    return <div className="preview-empty">Text preview is limited to 2 MB.</div>;
  }
  if (state.status === "error") {
    return <div className="preview-empty">Could not load preview.</div>;
  }
  return <pre className="preview-text">{state.text || " "}</pre>;
}

function FolderPreview({ file }) {
  const files = Array.isArray(file.files) ? file.files : [];
  if (!files.length) {
    return (
      <div className="preview-empty">
        <Folder size={42} strokeWidth={1.35} />
        <span>This folder is empty.</span>
      </div>
    );
  }
  return (
    <div className="folder-preview-list">
      {files.map((child) => {
        const Icon = iconFor(child);
        return (
          <div className="folder-preview-row" key={child.id}>
            <Icon size={16} strokeWidth={1.5} />
            {child.linkUrl ? (
              <button className="btn btn-ghost folder-preview-name" onClick={() => openExternal(child.linkUrl)}>
                {child.linkUrl}
              </button>
            ) : <span className="folder-preview-name" title={child.name}>{child.name}</span>}
            <span className="mono small muted">{formatBytes(child.size)}</span>
          </div>
        );
      })}
    </div>
  );
}

async function request(url, options = {}) {
  const response = await fetch(url, {
    cache: "no-store",
    ...options,
    headers: {
      ...(options.body instanceof FormData ? {} : { "Content-Type": "application/json" }),
      ...(options.headers || {}),
    },
  });
  const text = await response.text();
  const body = text ? JSON.parse(text) : {};
  if (!response.ok) {
    throw Object.assign(new Error(body.error || body.message || `HTTP ${response.status}`), { pending: body.pending === true });
  }
  return body;
}

// Desktop fast path: stream straight from the local file path into WaterDrop
// storage in one pass with inline SHA-256 + CRC32 and live IPC progress.
async function uploadViaNativeImport({
  item,
  targetFolder,
  activeUploadIdsRef,
  nativeTrackersRef,
  refreshFiles,
  setUploads,
  notify,
}) {
  const { file, localPath, upload } = item;
  activeUploadIdsRef.current.add(upload.id);
  try {
    const result = await window.waterdrop.importFile({
      id: upload.id,
      filePath: localPath,
      name: upload.name,
      mimeType: file.type || "application/octet-stream",
      folderId: targetFolder?.id || "",
    });
    if (result?.aborted || result?.deleted) {
      setUploads((items) => items.filter((entry) => entry.id !== upload.id));
      await refreshFiles({ silent: true });
      return;
    }
    if (!result?.ok) {
      setUploads((items) =>
        upsertUpload(items, {
          ...upload,
          status: "error",
          lastError: result?.message || "Import failed",
        })
      );
      notify(result?.message || `Upload failed: ${upload.name}`, "warn");
      return;
    }
    setUploads((items) =>
      upsertUpload(items, {
        ...upload,
        loadedBytes: upload.size,
        progress: 100,
        status: "done",
      })
    );
    window.setTimeout(() => {
      setUploads((items) => items.filter((entry) => entry.id !== upload.id));
    }, 1800);
    await refreshFiles();
  } catch (err) {
    setUploads((items) =>
      upsertUpload(items, {
        ...upload,
        status: "error",
        lastError: err?.message || "Import failed",
      })
    );
    notify(err?.message || `Upload failed: ${upload.name}`, "warn");
  } finally {
    nativeTrackersRef.current.delete(upload.id);
    activeUploadIdsRef.current.delete(upload.id);
  }
}

// Shared high-speed network uploader used by both live in-memory files (instant
// T=0ms start!) and IndexedDB-recovered queued uploads. Never aborts on tab
// switch (`visibilitychange`); supports adaptive multi-origin parallel chunks,
// on-the-fly gzip compression, per-chunk retries, failover, and resume.
async function runNetworkUpload({
  api,
  id,
  blob,
  name,
  size,
  mimeType,
  folderId,
  resume,
  transferBases,
  uploadAbortRef,
  onProgress,
}) {
  const controller = new AbortController();
  uploadAbortRef.current.set(id, controller);

  const directBases = Array.isArray(transferBases) ? transferBases.filter(Boolean) : [];
  const isDirect = directBases.length > 0;
  const fallbackUrl = api.rawUploadUrl;
  const uploadUrls = isDirect ? directBases : [fallbackUrl];

  let lastActivityAt = Date.now();
  const markActivity = () => {
    lastActivityAt = Date.now();
  };
  const onOffline = () => controller.abort();
  const onPageHide = () => controller.abort();
  const stallTimer = window.setInterval(() => {
    if (Date.now() - lastActivityAt > UPLOAD_STALL_MS) {
      controller.abort();
    }
  }, 5000);
  const heartbeat = window.setInterval(markActivity, 15000);

  window.addEventListener("offline", onOffline);
  window.addEventListener("pagehide", onPageHide);

  try {
    if (canParallelUpload({ blob, size })) {
      return await parallelUpload({
        blob,
        uploadUrls,
        fallbackUrl,
        isDirect,
        resume,
        id,
        name,
        mimeType,
        folderId,
        signal: controller.signal,
        onProgress,
        onActivity: markActivity,
      });
    }
    return await singleShotUpload({
      blob,
      uploadUrl: uploadUrls[0],
      fallbackUrl,
      id,
      name,
      mimeType,
      folderId,
      signal: controller.signal,
      onProgress,
      onActivity: markActivity,
    });
  } finally {
    window.clearInterval(stallTimer);
    window.clearInterval(heartbeat);
    window.removeEventListener("offline", onOffline);
    window.removeEventListener("pagehide", onPageHide);
    uploadAbortRef.current.delete(id);
  }
}

async function uploadLiveItem({
  api,
  entry,
  transferBases,
  uploadAbortRef,
  liveUploadsRef,
  notifyUploadPaused,
  refreshFiles,
  registerBackgroundUpload,
  setUploads,
}) {
  const baseView = {
    id: entry.id,
    name: entry.name,
    size: entry.size,
    loadedBytes: 0,
    progress: 0,
    speedBps: 0,
    etaSeconds: 0,
    compressed: false,
    parallelCount: 1,
    createdAt: entry.createdAt,
    folderId: entry.folderId,
    folderName: entry.folderName,
    queued: false,
  };

  setUploads((items) => upsertUpload(items, { ...baseView, status: "uploading" }));

  try {
    const result = await runNetworkUpload({
      api,
      id: entry.id,
      blob: entry.file,
      name: entry.name,
      size: entry.size,
      mimeType: entry.mimeType,
      folderId: entry.folderId,
      resume: entry.attempts > 0,
      transferBases,
      uploadAbortRef,
      onProgress: (stats) => {
        setUploads((items) =>
          upsertUpload(items, {
            ...baseView,
            status: "uploading",
            loadedBytes: stats.loadedBytes,
            progress: stats.percent,
            speedBps: stats.speedBps,
            etaSeconds: stats.etaSeconds,
            compressed: stats.compressed,
            parallelCount: stats.parallelCount,
          })
        );
      },
    });

    liveUploadsRef.current.delete(entry.id);
    if (isUploadQueueSupported()) {
      clearQueuedUpload(entry.id).catch(() => {});
    }
    if (result?.deleted) {
      setUploads((items) => items.filter((item) => item.id !== entry.id));
      await refreshFiles({ silent: true });
      return;
    }
    setUploads((items) =>
      upsertUpload(items, {
        ...baseView,
        loadedBytes: entry.size,
        progress: 100,
        status: "done",
      })
    );
    window.setTimeout(() => {
      setUploads((items) => items.filter((item) => item.id !== entry.id));
    }, 1800);
    await refreshFiles();
  } catch (err) {
    // If cancelled by the user, the entry was already removed from liveUploadsRef.
    if (!liveUploadsRef.current.has(entry.id)) {
      setUploads((items) => items.filter((item) => item.id !== entry.id));
      return;
    }
    entry.attempts += 1;
    const message = err?.name === "AbortError" ? "Upload paused" : err?.message || "Upload paused";
    setUploads((items) =>
      upsertUpload(items, {
        ...baseView,
        status: "queued",
        lastError: message,
      })
    );
    if (entry.mirrored) {
      await markQueuedUploadFailed(entry.id, message).catch(() => {});
      await registerBackgroundUpload();
    }
    notifyUploadPaused?.();
  }
}

async function uploadQueuedRecord({
  api,
  record,
  transferBases = [],
  uploadAbortRef,
  notifyUploadPaused,
  refreshFiles,
  registerBackgroundUpload,
  setUploads,
}) {
  const view = {
    ...uploadRecordToView(record),
    loadedBytes: 0,
    speedBps: 0,
    etaSeconds: 0,
    compressed: false,
    parallelCount: 1,
  };
  setUploads((items) => upsertUpload(items, { ...view, status: "uploading", progress: 0 }));

  let lastPersistedProgress = 0;
  const lockTimer = window.setInterval(() => {
    touchQueuedUploadLock(record.id).catch(() => {});
  }, Math.max(5000, Math.floor(PAGE_UPLOAD_LOCK_MS / 3)));

  try {
    const result = await runNetworkUpload({
      api,
      id: record.id,
      blob: record.blob,
      name: record.name,
      size: Number(record.size || record.blob?.size || 0),
      mimeType: record.mimeType,
      folderId: record.folderId,
      resume: Number(record.attempts || 0) > 0,
      transferBases,
      uploadAbortRef,
      onProgress: (stats) => {
        setUploads((items) =>
          upsertUpload(items, {
            ...view,
            status: "uploading",
            loadedBytes: stats.loadedBytes,
            progress: stats.percent,
            speedBps: stats.speedBps,
            etaSeconds: stats.etaSeconds,
            compressed: stats.compressed,
            parallelCount: stats.parallelCount,
          })
        );
        const rounded = Math.round(stats.percent);
        if (rounded - lastPersistedProgress >= 10) {
          lastPersistedProgress = rounded;
          updateQueuedUploadProgress(record.id, rounded).catch(() => {});
        }
      },
    });

    await clearQueuedUpload(record.id);
    if (result?.deleted) {
      setUploads((items) => items.filter((item) => item.id !== record.id));
      await refreshFiles({ silent: true });
      return;
    }
    setUploads((items) =>
      upsertUpload(items, {
        ...view,
        queued: false,
        loadedBytes: view.size,
        status: "done",
        progress: 100,
      })
    );
    window.setTimeout(() => {
      setUploads((items) => items.filter((item) => item.id !== record.id));
    }, 1800);
    await refreshFiles();
  } catch (err) {
    const queued = await markQueuedUploadFailed(record.id, err?.message || "Upload paused");
    if (!queued) {
      setUploads((items) => items.filter((item) => item.id !== record.id));
      return;
    }
    setUploads((items) => upsertUpload(items, uploadRecordToView(queued)));
    await registerBackgroundUpload();
    notifyUploadPaused?.();
  } finally {
    window.clearInterval(lockTimer);
  }
}

function upsertUpload(items, upload) {
  const next = items.filter((item) => item.id !== upload.id);
  next.push(upload);
  return next.sort(sortUploads);
}

function sortUploads(a, b) {
  return Number(a.createdAt || 0) - Number(b.createdAt || 0);
}

function filePreparationKey(file) {
  return [file?.name || "", Number(file?.size || 0), Number(file?.lastModified || 0), file?.type || ""].join("\u0000");
}

function isStalledBackgroundUpload(upload) {
  if (!upload || upload.status !== "syncing") return false;
  const startedAt = Number(upload.syncStartedAt || upload.updatedAt || upload.createdAt || 0);
  return Boolean(startedAt && Date.now() - startedAt >= STALLED_BACKGROUND_UPLOAD_MS);
}

function isWaterDropDrag(event) {
  return Array.from(event.dataTransfer?.types || []).includes("application/x-waterdrop-file");
}

function iconFor(file) {
  if (isFolderEntry(file)) return Folder;
  const type = String(file.mimeType || "");
  const name = String(file.name || "").toLowerCase();
  if (type.startsWith("image/")) return FileImage;
  if (isPdfFile(file)) return FileText;
  if (type.startsWith("video/")) return FileVideo;
  if (type.startsWith("audio/")) return FileAudio;
  if (type.includes("zip") || type.includes("compressed") || /\.(zip|rar|7z|tar|gz)$/.test(name)) return FileArchive;
  if (type.includes("text") || /\.(txt|md|csv|log|json|xml|html|css|js|ts|py)$/.test(name)) {
    return /\.(js|ts|py|css|html|json|xml)$/.test(name) ? FileCode2 : FileText;
  }
  return MoreHorizontal;
}

function isFolderEntry(file) {
  return file?.kind === "folder";
}

function isImageFile(file) {
  if (isFolderEntry(file)) return false;
  return String(file.mimeType || "").startsWith("image/");
}

function isVideoFile(file) {
  if (isFolderEntry(file)) return false;
  return String(file.mimeType || "").startsWith("video/");
}

function isAudioFile(file) {
  if (isFolderEntry(file)) return false;
  return String(file.mimeType || "").startsWith("audio/");
}

function isPdfFile(file) {
  if (isFolderEntry(file)) return false;
  const type = String(file.mimeType || "").toLowerCase();
  const name = String(file.name || "").toLowerCase();
  return type === "application/pdf" || name.endsWith(".pdf");
}

function isTextFile(file) {
  if (isFolderEntry(file)) return false;
  const type = String(file.mimeType || "").toLowerCase();
  const name = String(file.name || "").toLowerCase();
  return (
    type.startsWith("text/") ||
    ["application/json", "application/xml", "application/javascript", "application/x-javascript"].includes(type) ||
    /\.(txt|md|csv|log|json|xml|html|css|js|ts|jsx|tsx|py|rb|go|rs|java|c|cpp|h|hpp|sh|ps1|yaml|yml)$/.test(name)
  );
}

function previewKindFor(file) {
  if (isFolderEntry(file)) return "folder";
  if (isImageFile(file)) return "image";
  if (isVideoFile(file)) return "video";
  if (isAudioFile(file)) return "audio";
  if (isPdfFile(file)) return "pdf";
  if (isTextFile(file)) return "text";
  return "other";
}

function formatBytes(value) {
  const bytes = Number(value || 0);
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let current = bytes / 1024;
  let index = 0;
  while (current >= 1024 && index < units.length - 1) {
    current /= 1024;
    index += 1;
  }
  return `${current >= 100 ? current.toFixed(0) : current >= 10 ? current.toFixed(1) : current.toFixed(2)} ${units[index]}`;
}

function timeLeft(timestamp) {
  const ms = Number(timestamp || 0) - Date.now();
  if (ms <= 0) return "expired";
  const minutes = Math.ceil(ms / 60000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.ceil(minutes / 60);
  if (hours < 48) return `${hours}h`;
  return `${Math.ceil(hours / 24)}d`;
}

function shortHash(hash) {
  if (!hash) return "no hash";
  return `${hash.slice(0, 10)}...${hash.slice(-6)}`;
}

function formatAppVersion(version) {
  const raw = String(version || "");
  // Stable release: pad the patch to two digits (e.g. 0.1.2 -> 0.1.02).
  const stable = raw.match(/^(\d+)\.(\d+)\.(\d+)$/);
  if (stable) {
    return `${Number(stable[1])}.${Number(stable[2])}.${String(Number(stable[3])).padStart(2, "0")}`;
  }
  // Beta channel: its internal id is "-testing.N" (electron-updater reserves
  // "beta" for cascading updates), but users see it labelled as "beta".
  const beta = raw.match(/^(\d+)\.(\d+)\.(\d+)-testing\.(\d+)$/);
  if (beta) {
    const base = `${Number(beta[1])}.${Number(beta[2])}.${String(Number(beta[3])).padStart(2, "0")}`;
    return `${base}-beta.${Number(beta[4])}`;
  }
  return raw;
}
