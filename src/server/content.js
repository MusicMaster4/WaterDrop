"use strict";

const fs = require("node:fs/promises");

function webLink(value) {
  if (typeof value !== "string" || value.length > 8192) return null;
  const text = value.trim();
  if (!/^https?:\/\/[^/]/i.test(text) || /[\s\\\x00-\x1f\x7f<>"]/.test(text)) return null;
  try {
    const url = new URL(text);
    return url.hostname && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

async function detectLink(file, location) {
  if (!file.size || file.size > 8192 || !(/^text\/(plain|uri-list)\b/i.test(file.mimeType) || /\.txt$/i.test(file.name))) return;
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(await fs.readFile(location)).trim();
    // Android and Web Share often include the title alongside the URL.
    // Keep the original bytes intact, and show the actual destination on the card.
    const candidates = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    if (candidates.length > 3) return;
    const urls = candidates.map(webLink).filter(Boolean);
    if (urls.length === 1) file.linkUrl = urls[0];
  } catch { /* Missing or non-UTF8 files remain ordinary shelf entries. */ }
}

function videoFile(file) {
  return /^video\//i.test(file.mimeType) || /\.(mp4|m4v|mov|webm|mkv|avi|3gp)$/i.test(file.name);
}

module.exports = { detectLink, webLink, videoFile };
