"use strict";

const { contextBridge, ipcRenderer, webUtils } = require("electron");

contextBridge.exposeInMainWorld("waterdrop", {
  appInfo: () => ipcRenderer.invoke("waterdrop:app-info"),
  setSettings: (patch) => ipcRenderer.invoke("waterdrop:set-settings", patch),
  chooseDownloadDir: () => ipcRenderer.invoke("waterdrop:choose-download-dir"),
  saveFile: (id, transferId) => ipcRenderer.invoke("waterdrop:save-file", id, transferId),
  importFile: (payload) => ipcRenderer.invoke("waterdrop:import-file", payload),
  cancelTransfer: (transferId) => ipcRenderer.invoke("waterdrop:cancel-transfer", transferId),
  getPathForFile: (file) => {
    try {
      return webUtils?.getPathForFile ? webUtils.getPathForFile(file) || "" : "";
    } catch {
      return "";
    }
  },
  onTransferProgress: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("waterdrop:transfer-progress", listener);
    return () => ipcRenderer.removeListener("waterdrop:transfer-progress", listener);
  },
  startFileDrag: (id) => ipcRenderer.send("waterdrop:start-file-drag", id),
  revealPath: (filePath) => ipcRenderer.invoke("waterdrop:reveal-path", filePath),
  openExternal: (url) => ipcRenderer.invoke("waterdrop:open-external", url),
  copyText: (text) => ipcRenderer.invoke("waterdrop:copy-text", text),
  copyImage: (id) => ipcRenderer.invoke("waterdrop:copy-image", id),
  configureServe: () => ipcRenderer.invoke("waterdrop:configure-serve"),
  tailscaleStatus: () => ipcRenderer.invoke("waterdrop:tailscale-status"),

  // Auto-update bridge.
  update: {
    status: () => ipcRenderer.invoke("waterdrop:update-status"),
    check: (opts) => ipcRenderer.invoke("waterdrop:update-check", opts),
    download: () => ipcRenderer.invoke("waterdrop:update-download"),
    install: () => ipcRenderer.invoke("waterdrop:update-install"),
    onStatus: (callback) => {
      const listener = (_event, status) => callback(status);
      ipcRenderer.on("waterdrop:update-status", listener);
      return () => ipcRenderer.removeListener("waterdrop:update-status", listener);
    },
  },
});
