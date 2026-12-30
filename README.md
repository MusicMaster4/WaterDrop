<p align="center">
  <img src="docs/readme/banner.png" alt="WaterDrop" width="880" />
</p>

<p align="center">
  <a href="https://github.com/MusicMaster4/WaterDrop/releases/latest"><img src="https://img.shields.io/github/v/release/MusicMaster4/WaterDrop?style=flat-square&color=eaeaea&labelColor=101014&label=release" alt="Latest release" /></a>
  <a href="https://github.com/MusicMaster4/WaterDrop/actions/workflows/release.yml"><img src="https://img.shields.io/github/actions/workflow/status/MusicMaster4/WaterDrop/release.yml?style=flat-square&color=8fb89a&labelColor=101014&label=build" alt="Build status" /></a>
  <img src="https://img.shields.io/badge/platform-Windows-101014?style=flat-square&color=aeb2b8" alt="Windows" />
  <img src="https://img.shields.io/badge/license-non--commercial-101014?style=flat-square&color=cf7a6b" alt="Non-commercial license" />
</p>

<p align="center">
  <b>Private AirDrop-style file sharing for your Tailscale network.</b><br />
  Drop files on your PC, scan a QR code with your phone, and download them from a private shelf. The shelf stays private. You can also create a temporary external link for one file.
</p>

## What WaterDrop Does

WaterDrop is a small Windows desktop app for moving files between your computer and devices on the same Tailscale tailnet.

- Share files through a private `/drop/` shelf served from your own PC.
- Upload from desktop or phone without transcoding, compression, or quality loss.
- Download, preview, delete, and clear files from a responsive browser UI.
- Keep each file's original bytes and show its SHA-256 hash.
- Auto-expire files after 7 days.
- Keep serving from the system tray when the window is closed.

## Screenshots

These screenshots are captured from the real app using synthetic demo files and an example tailnet URL.

<p align="center">
  <img src="docs/readme/waterdrop-desktop.png" alt="WaterDrop desktop app with QR code, settings, upload area, and file shelf" width="900" />
</p>

<p align="center">
  <img src="docs/readme/waterdrop-mobile.png" alt="WaterDrop mobile shelf with upload and download controls" width="360" />
</p>

## Install

Download the latest Windows installer from GitHub Releases:

**[Download WaterDrop for Windows](https://github.com/MusicMaster4/WaterDrop/releases/latest)**

1. Download `WaterDrop-<version>-Setup.exe`.
2. Run the installer and choose the install location.
3. Open WaterDrop and keep Tailscale connected on the devices you want to use.

The installer is currently unsigned. Windows SmartScreen may show "Windows protected your PC" on first launch. Choose **More info** and then **Run anyway** if you trust this build.

## Tailscale Requirement

WaterDrop uses [Tailscale](https://tailscale.com/download) to make your PC reachable from your own devices without exposing the shelf to the public internet.

1. Install Tailscale on your Windows PC and sign in.
2. Install Tailscale on your phone or other device and sign in to the same account.
3. Keep Tailscale connected on both devices.

WaterDrop can still run locally without Tailscale, but the phone QR flow needs a connected tailnet.

## First-Time Setup

The first time you open WaterDrop, a short setup guide walks you from install to
your first drop. You can re-run it anytime from **Settings → Re-run setup**.

These screenshots are captured from the real app using an example tailnet URL —
no personal data.

### 1. Welcome

<p align="center">
  <img src="docs/readme/01-welcome.png" alt="WaterDrop welcome screen" width="820" />
</p>

### 2. Install Tailscale on this PC

WaterDrop checks that Tailscale is installed, signed in, and connected. Use
**Re-check** after you install or connect it.

<p align="center">
  <img src="docs/readme/02-tailscale-pc.png" alt="WaterDrop Tailscale setup step for this PC" width="820" />
</p>

### 3. Set up your phone

Add your phone to the same Tailscale account so it can reach this computer's shelf.

<p align="center">
  <img src="docs/readme/03-phone.png" alt="WaterDrop phone setup step" width="820" />
</p>

### 4. Publish your shelf

Publish the private `/drop` path once so the QR code carries a real,
phone-ready HTTPS link over Tailscale Serve.

<p align="center">
  <img src="docs/readme/04-publish.png" alt="WaterDrop publish /drop step" width="820" />
</p>

### 5. Finish

Choose whether WaterDrop starts automatically at boot, then you land on the
shelf ready to drop files.

<p align="center">
  <img src="docs/readme/05-finish.png" alt="WaterDrop finish setup step" width="820" />
</p>

## How To Use

1. Open WaterDrop on your PC.
2. If `/drop` is not published yet, click **Publish** once.
3. Scan the QR code with your phone.
4. Upload files by dragging them into the app or tapping **Upload**.
5. Download files with **Save** on desktop or **Get** on mobile.

When WaterDrop publishes `/drop`, it runs:

```powershell
tailscale serve --bg --yes --set-path /drop http://127.0.0.1:<port>
```

On desktop, file cards can also be dragged out of WaterDrop into another folder or app.

## Links and video previews

Send an HTTP or HTTPS address as text. Tap its card to open it in your browser, or use Copy to get the address. The original text is still available through Save or Download. WaterDrop does not fetch web addresses to build previews.

The PC samples 30 frames across each supported video and sends a single JPEG sheet to the shelf. The app cycles through the frames every 250 ms. Videos that Chromium cannot decode keep a generic video icon and remain downloadable.

## Large files on Android

Keep Tailscale connected on both devices. For individual files of at least 16 MiB, Android starts transferring on the paired route while checking whether it can reach the PC directly on the same IPv4 subnet. Android compares the first completed chunks and returns to the paired connection when local throughput is substantially lower. After a local connection drops, the workers share a reconnect attempt. The transfer badge shows the number of parallel workers. A 500 Mbps connection carries at most 62.5 MB/s before overhead. On a local transfer, the Wi-Fi link, PC network adapter and storage determine the actual limit.

The local path uses the PC's existing Tailscale HTTPS certificate. Android checks its hostname, trust chain and public-key pin. The paired connection issues a two-minute ticket for one file ID and one direction. Android refreshes the ticket over the paired connection during long transfers. Only the reachability check and that file's chunks can use the ticket. Shelf browsing and management remain on the private connection.

If HTTPS certificates are unavailable, the Wi-Fi isolates clients, or a firewall blocks the connection, the app continues over Tailscale. On a trusted network, administrators can allow the installed WaterDrop executable to receive TCP from the local subnet on the first direct HTTPS port (normally 41843). Check existing explicit block rules first, as Windows gives them precedence. Keep the rule scoped to the intended executable, interface, subnet and port. No router port forwarding is needed.

## External links

Choose **Share file → Create external link** on the PC or **⋮ → Share external link → Create link** on Android. Keep the PC awake and WaterDrop running. The first link can take several minutes while Cloudflare publishes the address. You can close the window meanwhile and create the link later. After that, **Settings → Instant external links** keeps the address ready and links appear at once. Use **Copy Tailscale link** for private transfers.

- Each external link allows one visit by default. Adjust **Settings → External link visits** on either device to allow 1–100 visits on new links. The PC stores this setting.
- Anyone with the full link can use it. Opening the page with JavaScript enabled consumes a visit and grants one download for up to ten minutes. Reloading, link scanners that run JavaScript, or an interrupted transfer can use up the link. Ordinary metadata previews do not. Send a new link when needed.
- Links expire after 24 hours or when the file expires, whichever comes first. Revoking links for the file, deleting it, stopping WaterDrop or losing the tunnel invalidates unused visits and download tickets. Revocation cannot recover bytes already sent or stop an approved stream.
- Sharing uses a temporary [Cloudflare Quick Tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/do-more-with-tunnels/trycloudflare/) to a separate loopback HTTPS listener. It has no shelf routes. Cloudflare terminates HTTPS and can see the transfer. This is not end-to-end encryption. Quick Tunnels have no uptime guarantee. Use Tailscale for sensitive material.

## Privacy Model

- The private shelf accepts loopback and Tailscale client addresses. Restrict access to trusted devices with Tailscale ACLs. Clients with shelf access can manage files, create links and change the visit limit.
- Files stay on the PC until deleted or expired (seven days by default). External transfers stream from the PC without uploading a stored copy to a hosting service.
- Keep the pairing QR and shelf address private. Creating an external link leaves Tailscale Serve unchanged.
- Windows builds fetch the pinned cloudflared binary and its license from upstream and verify their SHA-256 digests. The app starts the tunnel only on explicit sharing and keeps the empty tunnel ready for up to 90 seconds after the last download to speed up consecutive shares. A new tunnel waits up to ten minutes for its first link. Used links and tickets remain invalid.
- Creating the first external link turns on **Instant external links**. While it is on, WaterDrop keeps one empty tunnel connected and reconnects to the same address at startup. The address serves only a blank landing page without a valid link. Its credentials stay in the app data folder on the PC. Cloudflare can drop an address after the PC is off or asleep for around half an hour. WaterDrop then prepares a new one in the background, which can take several minutes. Turn the setting off to connect only when sharing. That also deletes the saved address, so former recipients no longer know it.
- Do not enable Tailscale Funnel on the port that serves `/drop`. Funnel publishes the whole port. WaterDrop refuses HTTP visits that Tailscale marks as Funnel traffic, but it cannot recognize raw TCP forwarding.

## Transfer benchmark

With Node, JDK 17 and the Android SDK configured, run `node scripts/benchmark-transfer.js 256:0:0 256:80:20`. Each argument specifies MiB, aggregate Mbps (zero for unlimited) and added request latency in milliseconds, separated by colons. The script starts a temporary loopback shelf and runs the Android transfer engine on the desktop JVM. It verifies SHA-256 on upload and download, then writes timings to `output/transfer-*.csv`. Allow three times the largest test file size in free temporary space. This benchmark excludes the VPN, physical Wi-Fi and Android MediaStore.

To model a faster local path, run `node scripts/benchmark-transfer.js --lan=500 5437:80:20`. The test runs two separate loopback links and uses a temporary TLS certificate trusted only by the test client. The local link can carry 500 Mbps and the paired route can carry 80 Mbps. To test recovery from two connection drops after the first 128 and 256 MiB on the TLS link, run `node scripts/benchmark-transfer.js --lan=500 --disconnect=128,256 1024:24:150`. Rates are reported in decimal MB/s and include the time to retry failed chunks.

## Updates

WaterDrop checks for GitHub Releases from inside the installed app. When a new version is available, it can download the update and restart into the new version while preserving your settings, shelf data, and download folder.

## Build From Source

WaterDrop is an Electron app with a React/Vite renderer and a local Node HTTP file server.

```powershell
git clone https://github.com/MusicMaster4/WaterDrop.git waterdrop
cd waterdrop
npm install
npm start
```

For live renderer development:

```powershell
npm run dev
```

Run tests:

```powershell
npm test
```

Build the Windows installer:

```powershell
npm run dist
```

The installer is written to `release/` as `WaterDrop-<version>-Setup.exe`.

## Project Structure

- `src/main/` - Electron main process, tray behavior, app settings, Tailscale integration, and updater bridge.
- `src/server/` - local HTTP server, upload/download API, file metadata, retention cleanup, and static renderer serving.
- `src/renderer/` - React UI used by both the desktop window and the phone browser page.
- `.github/workflows/release.yml` - automated Windows build and GitHub Release publishing.

## Release Flow

Pushes to `main` or `master` that touch app code trigger the release workflow. The workflow resolves the next version, builds the Windows installer, uploads update metadata, and publishes a GitHub Release.

Manual workflow runs can publish a `patch`, `minor`, or `major` release, or produce a test build artifact without publishing.

## License

WaterDrop uses a custom non-commercial license. You may use, copy, modify, and distribute it for personal, educational, evaluation, or internal purposes, but you may not sell, monetize, or sell modified versions without prior written permission. See [LICENSE](LICENSE).
