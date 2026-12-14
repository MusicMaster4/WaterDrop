"use strict";

const { BrowserWindow } = require("electron");

// Runs in an isolated Chromium renderer. No preload, filesystem access,
// third-party codecs or network requests to URLs supplied by the sender.
async function sampleVideo(id) {
  const video = document.createElement("video");
  video.muted = true;
  video.preload = "metadata";
  const wait = event => new Promise((resolve, reject) => {
    video["on" + event] = resolve;
    video.onerror = () => reject(new Error("Unsupported video"));
  });
  const ready = wait("loadedmetadata");
  video.src = "api/files/" + id + "/preview";
  await ready;
  const { duration, videoWidth: w, videoHeight: h } = video;
  if (!Number.isFinite(duration) || duration <= 0 || !w || !h) throw new Error("Invalid video");
  const canvas = document.createElement("canvas");
  const width = 256, height = 160;
  canvas.width = width * 6;
  canvas.height = height * 5;
  const ctx = canvas.getContext("2d", { alpha: false });
  const scale = Math.min(width / w, height / h);
  for (let i = 0; i < 30; i++) {
    const seek = wait("seeked");
    video.currentTime = duration * ((i + 0.5) / 30);
    await seek;
    ctx.drawImage(video, (i % 6) * width + (width - w * scale) / 2,
      Math.floor(i / 6) * height + (height - h * scale) / 2, w * scale, h * scale);
  }
  return canvas.toDataURL("image/jpeg", 0.78).split(",")[1];
}

async function renderFrames(base, id) {
  const win = new BrowserWindow({
    show: false, skipTaskbar: true,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false },
  });
  const timeout = setTimeout(() => win.destroy(), 45000);
  try {
    await win.loadURL(base + "frames.html");
    const jpeg = await win.webContents.executeJavaScript(`(${sampleVideo})(${JSON.stringify(id)})`);
    return Buffer.from(jpeg, "base64");
  } finally {
    clearTimeout(timeout);
    if (!win.isDestroyed()) win.destroy();
  }
}

module.exports = { renderFrames };
