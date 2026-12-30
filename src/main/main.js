"use strict";

// Give libuv enough worker threads so 12+ parallel chunk writes, zlib streams,
// and SHA-256 hashing never serialize behind the default 4-thread pool.
if (!process.env.UV_THREADPOOL_SIZE) {
  process.env.UV_THREADPOOL_SIZE = "16";
}

const { app, BrowserWindow, Menu, Tray, clipboard, dialog, ipcMain, nativeImage, shell } = require("electron");
const path = require("path");
const fs = require("fs");
const { createDropServer } = require("../server/dropServer");
const tailscale = require("./tailscale");
const { webLink } = require("../server/content");
const { renderFrames } = require("./videoFrames");
const { createServeSupervisor } = require("./serveSupervisor");
const { initUpdater } = require("./updater");

let mainWindow = null;
let dropServer = null;
let tray = null;
let isQuitting = false;
let dragIconImage = null;
let appIconImage = null;
const serveSupervisor = createServeSupervisor({
  tailscale,
  getPort: () => dropServer?.port,
  onError: (context, err) => logDiagnostic(context, err),
});

// Write startup problems somewhere we can read them from an installed build,
// where there is no console. Failing to log must never itself crash the app.
function logDiagnostic(context, err) {
  const line = `[${new Date().toISOString()}] ${context}: ${err && err.stack ? err.stack : err}\n`;
  console.error(line);
  try {
    fs.appendFileSync(path.join(app.getPath("userData"), "waterdrop-main.log"), line);
  } catch {
    /* logging is best-effort */
  }
}

// A crash in the main process during startup leaves the app as an invisible,
// stuck process (no window, ghost tray). Surface it instead of dying silently.
process.on("uncaughtException", (err) => logDiagnostic("uncaughtException", err));
process.on("unhandledRejection", (err) => logDiagnostic("unhandledRejection", err));

const FALLBACK_DRAG_ICON =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAACXBIWXMAAAsTAAALEwEAmpwYAAACaElEQVRYhcWXwUtUQRzH30XTkpDV3e2mHt33XC2yOkuyBFqQLhtdxTLpT0itQ9GlcFGUMm0LWZKlS6EEpXSpEIMOWpDVSVcDT2bNzO9h/GKGZllXV98b560D38t7b37fz/x+w+P3M4ycBQB1hEKcUHuBUPhNmY37EY/xP1Y/AFhGvoWIhwiDIULh735Nd4HZJAwGEbF4J/MZr4y3gTCY3gJBGAwXyjwLYiC75p6lfbdyAIBp8AunGuThyCiOPBpTB6Fw3yDU/qyyee7jJ/T5KrG83Iezs3OKWbDneQY23G5c/bmGtbUmlpQcFgqFLPFMoQy/DBXyi23RjLlUezSmlAVDpe655lKjYwlvAb4ufsdAIJgXgL9b/PbDGwBCAZubI3nNpSKRc+Jb7QDJ5LM9zaUmJlJ6Af4QhqZZ5xggHK53nAXDyUcvXk46NpeanHqlD6Cz86prgK6ubn0AlhV2DcDLoA2gosLvGoDv0Qbg9wdcA/B/gjaAk42nRdCG4ycwGr3kCKDx1Bl9ADd6+kTQx4knOL/wBVtaz+8J0Nt3Sx/A0nJalCEWuywApmfeYlVVTV7zYPAYpldW9QFQZou/W1nZUUwkngqId+8/4LXu6xiub9hiXlp6BFOp545iugKQENXVNTg0/EBASDU1nc2c3I25AOBNgZsNy+kV7Om9iR0dV/D2nbs4Pp7EltYLouZO0y5FKKwrt2Q6JFuy/oMCoBTu8bbc4i1y4U8Pm4yxkBxMBg8AIJ49mhUTBm8KZs7gNSIW5c6HHGLAy3KI4ZRCfJt5znhu8omF31CVmWEH0w0ei1+4TM2z1j96Zhr0dLxoBwAAAABJRU5ErkJggg==";

const gotLock = app.requestSingleInstanceLock();

if (!gotLock) {
  app.quit();
}

function appRoot() {
  return app.getAppPath();
}

function rendererDir() {
  return path.join(appRoot(), "dist", "renderer");
}

// Candidate icon locations, in priority order. `dist/renderer/icon.ico` is
// always bundled (Vite copies it from public/), so it works even if `assets/`
// is ever missing from the package — no more crashing on a missing icon.
function iconCandidates() {
  return [
    path.join(appRoot(), "assets", "icon.ico"),
    path.join(rendererDir(), "icon.ico"),
    path.join(__dirname, "..", "renderer", "public", "icon.ico"),
  ];
}

// Always returns a usable, non-empty NativeImage (falls back to an embedded
// image), so Tray/BrowserWindow creation can never fail on a bad icon path.
function appIcon() {
  if (appIconImage && !appIconImage.isEmpty()) return appIconImage;
  for (const candidate of iconCandidates()) {
    try {
      if (!fs.existsSync(candidate)) continue;
      const image = nativeImage.createFromPath(candidate);
      if (!image.isEmpty()) {
        appIconImage = image;
        return appIconImage;
      }
    } catch (err) {
      logDiagnostic(`icon load failed (${candidate})`, err);
    }
  }
  appIconImage = nativeImage.createFromDataURL(FALLBACK_DRAG_ICON);
  return appIconImage;
}

function dragIcon() {
  if (dragIconImage && !dragIconImage.isEmpty()) return dragIconImage;
  const base = appIcon();
  const resized = base.resize({ width: 32, height: 32 });
  dragIconImage = resized.isEmpty() ? base : resized;
  return dragIconImage;
}

function isValidFileId(id) {
  return typeof id === "string" && /^[0-9a-f-]{36}$/i.test(id);
}

function isImageEntry(file) {
  return String(file?.mimeType || "").toLowerCase().startsWith("image/");
}

function shouldStartHidden() {
  return process.argv.includes("--hidden") || process.argv.includes("--background");
}

async function startServer() {
  const dataDir = path.join(app.getPath("userData"), "storage");
  dropServer = await createDropServer({
    dataDir,
    defaultDownloadDir: app.getPath("downloads"),
    rendererDir: rendererDir(),
    renderFrames,
  });
  return dropServer;
}

let httpsRenewTimer = null;
let httpsRetryTimer = null;
let httpsRetryAttempt = 0;
const activeNativeTransfers = new Map();

// Stand up the direct HTTPS listener pool with a Tailscale-issued cert so phones
// can open parallel HTTP/1.1 connections straight to this process. Best-effort:
// if Tailscale isn't ready yet at boot, retry with gentle backoff until up.
async function autoEnableDirectHttps() {
  try {
    if (!dropServer?.startHttps) return false;
    const state = await tailscale.status();
    if (!state.running || !state.loggedIn || !state.dnsName) {
      scheduleHttpsRetry();
      return false;
    }
    const certDir = path.join(app.getPath("userData"), "certs");
    await fs.promises.mkdir(certDir, { recursive: true });
    const certPath = path.join(certDir, `${state.dnsName}.crt`);
    const keyPath = path.join(certDir, `${state.dnsName}.key`);
    const result = await tailscale.provisionCert(state.dnsName, certPath, keyPath);
    if (!result.ok) {
      logDiagnostic("direct https cert unavailable", result.message);
      scheduleHttpsRetry();
      return false;
    }
    const [cert, key] = await Promise.all([
      fs.promises.readFile(certPath),
      fs.promises.readFile(keyPath),
    ]);
    await dropServer.startHttps({ cert, key });
    httpsRetryAttempt = 0;
    if (httpsRetryTimer) {
      clearTimeout(httpsRetryTimer);
      httpsRetryTimer = null;
    }
    return true;
  } catch (err) {
    logDiagnostic("direct https enable error", err);
    scheduleHttpsRetry();
    return false;
  }
}

function scheduleHttpsRetry() {
  if (isQuitting || !dropServer || dropServer.getHttpsPort?.() || httpsRetryTimer) return;
  const delays = [10_000, 20_000, 45_000, 120_000];
  const delay = delays[Math.min(httpsRetryAttempt, delays.length - 1)];
  httpsRetryAttempt += 1;
  httpsRetryTimer = setTimeout(() => {
    httpsRetryTimer = null;
    autoEnableDirectHttps();
  }, delay);
  httpsRetryTimer.unref?.();
}

function scheduleHttpsRenewal() {
  if (httpsRenewTimer) return;
  httpsRenewTimer = setInterval(() => autoEnableDirectHttps(), 12 * 60 * 60 * 1000);
  httpsRenewTimer.unref?.();
}

function emitTransferProgress(payload) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    mainWindow.webContents.send("waterdrop:transfer-progress", payload);
  } catch {}
}

async function createWindow() {
  const preload = path.join(__dirname, "preload.js");
  mainWindow = new BrowserWindow({
    width: 1180,
    height: 760,
    minWidth: 920,
    minHeight: 620,
    backgroundColor: "#08080a",
    title: "WaterDrop",
    show: !shouldStartHidden(),
    icon: appIcon(),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      preload,
      sandbox: false,
    },
  });

  mainWindow.on("close", (event) => {
    if (isQuitting || !dropServer.store.settings.minimizeToTray) return;
    event.preventDefault();
    mainWindow.hide();
  });

  const devUrl = process.env.WATERDROP_RENDERER_URL;
  const targetUrl = devUrl ? `${devUrl}/?desktop=1` : `${dropServer.localUrl}?desktop=1`;
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  mainWindow.webContents.on("will-navigate", event => event.preventDefault());
  await mainWindow.loadURL(targetUrl);

  if (process.env.WATERDROP_OPEN_DEVTOOLS === "1") {
    mainWindow.webContents.openDevTools({ mode: "detach" });
  }
}

function showMainWindow() {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function createTray() {
  if (tray) return;
  try {
    tray = new Tray(appIcon());
  } catch (err) {
    // A tray failure must never prevent the app window from opening.
    logDiagnostic("tray creation failed", err);
    return;
  }
  tray.setToolTip("WaterDrop");
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: "Open WaterDrop", click: showMainWindow },
      { type: "separator" },
      {
        label: "Quit",
        click: () => {
          isQuitting = true;
          app.quit();
        },
      },
    ])
  );
  tray.on("click", showMainWindow);
  tray.on("double-click", showMainWindow);
}

function applyLoginSettings() {
  const settings = dropServer.store.settings;
  app.setLoginItemSettings({
    openAtLogin: Boolean(settings.startOnLogin),
    openAsHidden: true,
    args: ["--hidden"],
  });
}

function wireIpc() {
  ipcMain.handle("waterdrop:app-info", async () => ({
    version: app.getVersion(),
    platform: process.platform,
    isPackaged: app.isPackaged,
    server: {
      port: dropServer.port,
      basePath: dropServer.basePath,
      localUrl: dropServer.localUrl,
    },
    settings: dropServer.store.settings,
    loginItem: app.getLoginItemSettings({ args: ["--hidden"] }),
    paths: {
      dataDir: dropServer.store.dataDir,
      downloadDir: dropServer.store.settings.downloadDir,
    },
    network: await tailscale.inspect(dropServer.port, {
      httpsPort: dropServer.getHttpsPort?.(),
      httpsPorts: dropServer.getHttpsPorts?.(),
    }),
  }));

  ipcMain.handle("waterdrop:set-settings", async (_event, patch) => {
    const allowed = ["startOnLogin", "startMinimized", "minimizeToTray", "onboardingComplete", "instantLinks"];
    for (const key of allowed) {
      if (Object.prototype.hasOwnProperty.call(patch || {}, key)) {
        dropServer.store.settings[key] = Boolean(patch[key]);
      }
    }
    if (Object.prototype.hasOwnProperty.call(patch || {}, "retentionDays")) {
      const days = Number(patch.retentionDays);
      if (Number.isFinite(days)) {
        dropServer.store.settings.retentionDays = Math.min(30, Math.max(1, Math.round(days)));
      }
    }
    await dropServer.store.saveSettings();
    dropServer.store.shares.refresh();
    applyLoginSettings();
    return {
      ok: true,
      settings: dropServer.store.settings,
      loginItem: app.getLoginItemSettings({ args: ["--hidden"] }),
    };
  });

  ipcMain.handle("waterdrop:choose-download-dir", async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: "Choose download folder",
      properties: ["openDirectory", "createDirectory"],
      defaultPath: dropServer.store.settings.downloadDir || app.getPath("downloads"),
    });
    if (result.canceled || !result.filePaths[0]) {
      return { ok: false, canceled: true };
    }
    const downloadDir = await dropServer.store.setDownloadDir(result.filePaths[0]);
    return { ok: true, downloadDir, settings: dropServer.store.settings };
  });

  ipcMain.handle("waterdrop:save-file", async (_event, id, transferId = "") => {
    const controller = transferId ? new AbortController() : null;
    if (controller) activeNativeTransfers.set(transferId, controller);
    try {
      const destination = await dropServer.store.copyToDownloadDir(id, null, {
        signal: controller?.signal,
        onProgress: transferId
          ? ({ loadedBytes, totalBytes }) =>
              emitTransferProgress({
                transferId,
                kind: "download",
                loadedBytes,
                totalBytes,
              })
          : undefined,
      });
      return { ok: true, destination };
    } catch (err) {
      if (err?.name === "AbortError" || err?.code === "ABORT_ERR") {
        return { ok: false, aborted: true, message: "Download cancelled" };
      }
      return { ok: false, message: err.message };
    } finally {
      if (transferId) activeNativeTransfers.delete(transferId);
    }
  });

  ipcMain.handle("waterdrop:import-file", async (_event, payload = {}) => {
    const { id, filePath, name, mimeType, folderId } = payload || {};
    if (!filePath || typeof filePath !== "string") {
      return { ok: false, message: "Missing local file path" };
    }
    const transferId = id || "";
    const controller = transferId ? new AbortController() : null;
    if (controller) activeNativeTransfers.set(transferId, controller);
    try {
      const result = await dropServer.store.importFromLocalPath({
        id: transferId,
        sourcePath: filePath,
        originalName: name,
        mimeType,
        folderId,
        signal: controller?.signal,
        onProgress: transferId
          ? ({ loadedBytes, totalBytes }) =>
              emitTransferProgress({
                transferId,
                kind: "upload",
                loadedBytes,
                totalBytes,
              })
          : undefined,
      });
      return { ok: true, ...result };
    } catch (err) {
      if (err?.name === "AbortError" || err?.code === "ABORT_ERR") {
        return { ok: false, aborted: true, message: "Upload cancelled" };
      }
      return { ok: false, message: err.message || "Import failed" };
    } finally {
      if (transferId) activeNativeTransfers.delete(transferId);
    }
  });

  ipcMain.handle("waterdrop:cancel-transfer", async (_event, transferId) => {
    const controller = activeNativeTransfers.get(transferId);
    if (!controller) return { ok: false };
    controller.abort();
    return { ok: true };
  });

  ipcMain.on("waterdrop:start-file-drag", (event, id) => {
    try {
      if (!isValidFileId(id)) return;
      const filePath = dropServer.store.prepareDragFile(id);
      event.sender.startDrag({
        file: filePath,
        files: [filePath],
        icon: dragIcon(),
      });
    } catch (err) {
      console.error("Could not start file drag", err);
    }
  });

  ipcMain.handle("waterdrop:reveal-path", async (_event, filePath) => {
    if (!filePath) return { ok: false };
    shell.showItemInFolder(filePath);
    return { ok: true };
  });

  ipcMain.handle("waterdrop:open-external", async (_event, url) => {
    url = webLink(url);
    if (!url) return { ok: false, message: "Invalid URL" };
    await shell.openExternal(url);
    return { ok: true };
  });

  ipcMain.handle("waterdrop:copy-text", async (_event, text) => {
    clipboard.writeText(String(text || ""));
    return { ok: true };
  });

  ipcMain.handle("waterdrop:copy-image", async (_event, id) => {
    try {
      if (!isValidFileId(id)) return { ok: false, message: "Invalid file id" };
      const file = dropServer.store.get(id);
      if (!file) return { ok: false, message: "File not found" };
      if (!isImageEntry(file)) return { ok: false, message: "Only images can be copied" };
      const image = nativeImage.createFromPath(dropServer.store.pathFor(file));
      if (image.isEmpty()) return { ok: false, message: "Could not read image" };
      clipboard.writeImage(image);
      return { ok: true };
    } catch (err) {
      return { ok: false, message: err.message || "Copy failed" };
    }
  });

  ipcMain.handle("waterdrop:configure-serve", async () => serveSupervisor.ensureAvailable());

  // Fresh Tailscale status for the onboarding "re-check" buttons. Unlike
  // app-info (a startup snapshot), this re-runs the CLI on demand so the guide
  // reflects the user installing/connecting Tailscale while it is open.
  ipcMain.handle("waterdrop:tailscale-status", async () => {
    try {
      return {
        ok: true,
        status: await tailscale.inspect(dropServer.port, {
          httpsPort: dropServer.getHttpsPort?.(),
          httpsPorts: dropServer.getHttpsPorts?.(),
        }),
      };
    } catch (err) {
      return { ok: false, message: err.message || "Could not read Tailscale status" };
    }
  });
}

if (gotLock) {
  app.whenReady().then(async () => {
    try {
      if (process.platform === "win32") {
        app.setAppUserModelId("dev.jubarte.waterdrop");
      }
      Menu.setApplicationMenu(null);
      await startServer();
      // Keep the phone link published for the whole lifetime of the app. This
      // also restores it after Tailscale restarts, updates, or reconnects.
      serveSupervisor.start();
      autoEnableDirectHttps(); // best-effort: direct HTTPS unlocks full-speed parallel transfers
      scheduleHttpsRenewal();
      applyLoginSettings();
      createTray();
      wireIpc();
      await createWindow();
      initUpdater(mainWindow);

      app.on("activate", async () => {
        if (BrowserWindow.getAllWindows().length === 0) {
          await createWindow();
        }
      });
    } catch (err) {
      logDiagnostic("startup failed", err);
      dialog.showErrorBox(
        "WaterDrop could not start",
        `${(err && err.message) || err}\n\nDetails were written to:\n${path.join(
          app.getPath("userData"),
          "waterdrop-main.log"
        )}`
      );
      app.quit();
    }
  });

  app.on("second-instance", (_event, commandLine) => {
    if (!commandLine.includes("--hidden") && !commandLine.includes("--background")) {
      showMainWindow();
    }
  });
}

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

app.on("before-quit", async (event) => {
  isQuitting = true;
  if (httpsRetryTimer) {
    clearTimeout(httpsRetryTimer);
    httpsRetryTimer = null;
  }
  for (const controller of activeNativeTransfers.values()) controller.abort();
  activeNativeTransfers.clear();
  serveSupervisor.stop();
  if (!dropServer) return;
  event.preventDefault();
  const server = dropServer;
  dropServer = null;
  await server.close();
  app.quit();
});
