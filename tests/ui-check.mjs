#!/usr/bin/env node
/**
 * Playkeys UI Layout & Visual Contact-Sheet Check (Zero external dependencies)
 * Runs against Chrome/Edge CDP using Node's built-in http + WebSocket modules.
 * Usage: node tests/ui-check.mjs [--no-sheet]
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveAccentTokens } from '../shared/accents.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const OUTPUT_DIR = path.join(__dirname, 'output');
const SKIP_SHEET = process.argv.includes('--no-sheet');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
};

const SAMPLE_ARTWORK_SVG = encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256">
    <defs>
      <radialGradient id="g" cx="50%" cy="50%" r="55%">
        <stop offset="0%" stop-color="#f59e0b"/>
        <stop offset="45%" stop-color="#e04f26"/>
        <stop offset="100%" stop-color="#1e293b"/>
      </radialGradient>
    </defs>
    <rect width="256" height="256" fill="#0f172a"/>
    <circle cx="128" cy="128" r="96" fill="url(#g)" opacity="0.9"/>
    <circle cx="128" cy="128" r="32" fill="#0f172a"/>
  </svg>`
);
const SAMPLE_ARTWORK_URL = `data:image/svg+xml;charset=utf-8,${SAMPLE_ARTWORK_SVG}`;

function findChromeBinary() {
  if (process.env.CHROME_PATH && fs.existsSync(process.env.CHROME_PATH)) {
    return process.env.CHROME_PATH;
  }
  const candidates =
    process.platform === 'win32'
      ? [
          'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
          'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
          path.join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe'),
          'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
          'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
        ]
      : process.platform === 'darwin'
        ? [
            '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
            '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
          ]
        : ['google-chrome', 'chromium', 'chromium-browser', 'microsoft-edge'];

  for (const candidate of candidates) {
    if (!candidate) continue;
    if (candidate.includes(path.sep) || candidate.includes('/')) {
      if (fs.existsSync(candidate)) return candidate;
    } else {
      return candidate;
    }
  }
  throw new Error('Could not find Chrome/Edge binary. Set CHROME_PATH env var.');
}

function startStaticServer() {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
      const safePath = path.normalize(urlPath).replace(/^(\.\.[/\\])+/, '');
      const filePath = path.join(ROOT, safePath === '/' ? 'popup/popup.html' : safePath);
      if (!filePath.startsWith(ROOT) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      const ext = path.extname(filePath).toLowerCase();
      res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
      fs.createReadStream(filePath).pipe(res);
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

function launchChrome(chromePath, userDataDir) {
  return new Promise((resolve, reject) => {
    const args = [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--remote-debugging-port=0',
      `--user-data-dir=${userDataDir}`,
      'about:blank',
    ];
    const proc = spawn(chromePath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    const timeout = setTimeout(() => {
      proc.kill();
      reject(new Error(`Timed out waiting for Chrome DevTools WS URL.\n${stderr}`));
    }, 10000);

    const onData = (chunk) => {
      stderr += chunk.toString();
      const match = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (match) {
        clearTimeout(timeout);
        resolve({ proc, browserWsUrl: match[1] });
      }
    };
    proc.stderr.on('data', onData);
    proc.stdout.on('data', onData);
    proc.on('error', (err) => {
      clearTimeout(timeout);
      reject(err);
    });
  });
}

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.events = new Map();
  }

  async connect() {
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', (e) => reject(e.error || new Error('WebSocket error')), { once: true });
    });
    this.ws.addEventListener('message', (msg) => {
      const data = JSON.parse(msg.data);
      if (data.id && this.pending.has(data.id)) {
        const { resolve, reject } = this.pending.get(data.id);
        this.pending.delete(data.id);
        if (data.error) reject(new Error(`${data.error.message} (${data.error.code})`));
        else resolve(data.result);
      } else if (data.method) {
        const listeners = this.events.get(data.method) || [];
        listeners.forEach((fn) => fn(data.params));
      }
    });
  }

  on(method, fn) {
    const list = this.events.get(method) || [];
    list.push(fn);
    this.events.set(method, list);
  }

  off(method, fn) {
    const list = this.events.get(method);
    if (!list) return;
    this.events.set(
      method,
      list.filter((item) => item !== fn)
    );
  }

  send(method, params = {}, sessionId = undefined) {
    const id = this.nextId++;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify(payload));
    });
  }

  close() {
    this.ws.close();
  }
}

function buildChromeMockScript(scenario, baseUrl) {
  const defaultArtworkUrl = baseUrl ? `${baseUrl}/options/preview-cover.jpg` : SAMPLE_ARTWORK_URL;
  const cfg = JSON.stringify({
    storage: {
      popupTheme: scenario.theme || 'dark',
      popupBackground: scenario.background || 'blur',
      ratingMode: scenario.ratingMode || 'half_stars',
      progressBarStyle: scenario.progressStyle || 'wave',
      accentColor: scenario.accentColor || 'ember',
      customAccentHex: '#f43f5e',
      toolbarIndicatorStyle: 'icon',
      highlightUnknownTracks: Boolean(scenario.highlightUnknownTracks),
      customServers: scenario.customServers || [],
      customOrigins: scenario.customOrigins || [],
      builtinServerEnabled: true,
      builtinServerName: scenario.builtinServerName || '',
      defaultLaunchServerId: 'builtin',
      popupShortcuts: {},
    },
    hasTab: scenario.hasTab !== false,
    activeTabUrl: scenario.activeTabUrl || 'https://app.plex.tv/desktop/#!/',
    unconfiguredTab: scenario.unconfiguredTab || null,
    canRate: scenario.canRate !== false,
    userRating: scenario.userRating ?? 0,
    hasMedia: scenario.hasMedia !== false,
    isPlaying: scenario.isPlaying ?? true,
    audioCodec: scenario.audioCodec ?? 'MP3',
    videoCodec: scenario.videoCodec ?? '',
    bitrate: scenario.bitrate ?? 274,
    audioBitrate: scenario.audioBitrate ?? 0,
    bitDepth: scenario.bitDepth ?? 0,
    samplingRate: scenario.samplingRate ?? 0,
    channels: scenario.channels ?? 0,
    videoHeight: scenario.videoHeight ?? 0,
    title: scenario.title ?? 'Rock Track',
    artist: scenario.artist ?? 'Artist Name',
    album: scenario.album ?? 'Album Name',
    mediaType: scenario.mediaType ?? '',
    pinnedTabId: scenario.pinnedTabId ?? null,
    artworkUrl: scenario.artworkUrl ?? defaultArtworkUrl,
    queueTitles: scenario.queueTitles || null,
    queueCount: scenario.queueCount ?? 10,
    queueSelectedItemId: scenario.queueSelectedItemId ?? 1001,
    localStorage: scenario.localStorage || {},
    themeCache: scenario.themeCache || null,
  });

  return `(() => {
    const CFG = ${cfg};
    try {
      if (CFG.themeCache) {
        localStorage.setItem('playkeys_theme_cache', JSON.stringify(CFG.themeCache));
      } else {
        localStorage.removeItem('playkeys_theme_cache');
      }
    } catch {}

    const activeTab = CFG.hasTab
      ? { id: 101, url: CFG.activeTabUrl, title: 'Plex', active: true }
      : null;

    const queueCount = Math.max(1, CFG.queueCount || 10);
    const defaultQueueTitles = ['Pop Track', 'Rock Track', 'Country Track', 'Latin Track', 'EDM Track', 'House Track', 'Metal Track', 'Jazz Track', 'Classical Track', 'Ambient Track'];
    const queueItems = Array.from({ length: queueCount }, (_, idx) => ({
      playQueueItemID: 1000 + idx,
      title: (CFG.queueTitles && CFG.queueTitles[idx]) ?? defaultQueueTitles[idx] ?? ('Queue Track ' + (idx + 1)),
      artist: 'Artist Name',
      album: 'Album Name',
      duration: 95 + idx * 4,
      artworkUrl: CFG.artworkUrl,
    }));

    const playerState = {
      hasMedia: CFG.hasMedia,
      isPlaying: CFG.isPlaying,
      isPaused: CFG.hasMedia && !CFG.isPlaying,
      mediaType: CFG.mediaType,
      title: CFG.hasMedia ? CFG.title : '',
      artist: CFG.hasMedia ? CFG.artist : '',
      album: CFG.hasMedia ? CFG.album : '',
      artworkUrl: CFG.hasMedia ? CFG.artworkUrl : '',
      duration: CFG.hasMedia ? 95 : 0,
      currentTime: CFG.hasMedia ? 47 : 0,
      timestamp: Date.now(),
      volume: 0.85,
      isMuted: false,
      isShuffle: false,
      repeatMode: 'off',
      canRate: CFG.hasMedia && CFG.canRate,
      userRating: CFG.userRating,
      audioCodec: CFG.audioCodec,
      bitrate: CFG.bitrate,
      audioBitrate: CFG.audioBitrate,
      bitDepth: CFG.bitDepth,
      samplingRate: CFG.samplingRate,
      channels: CFG.channels,
      videoHeight: CFG.videoHeight,
      videoCodec: CFG.videoCodec,
    };

    window.__mockLocalStorageWrites = [];
    window.__mockWindowsUpdates = [];
    let mockWinState = CFG.windowState || 'normal';

    window.chrome = {
      windows: {
        getCurrent() {
          return Promise.resolve({ id: 777, state: mockWinState, type: 'popup' });
        },
        update(windowId, updateInfo) {
          window.__mockWindowsUpdates.push({ windowId, ...updateInfo });
          if (updateInfo?.state) mockWinState = updateInfo.state;
          return Promise.resolve({ id: windowId, state: mockWinState, ...updateInfo });
        },
      },
      storage: {
        local: {
          get(defaults, cb) {
            const out = typeof defaults === 'object' && defaults !== null ? { ...defaults } : {};
            for (const key of Object.keys(out)) {
              if (CFG.localStorage && Object.prototype.hasOwnProperty.call(CFG.localStorage, key)) {
                out[key] = CFG.localStorage[key];
              }
            }
            if (cb) cb(out);
            return Promise.resolve(out);
          },
          set(patch, cb) {
            window.__mockLocalStorageWrites.push(patch);
            if (patch && typeof patch === 'object') {
              Object.assign(CFG.localStorage, patch);
            }
            if (cb) cb();
            return Promise.resolve();
          },
        },
        sync: {
          get(defaults, cb) {
            const base = typeof defaults === 'object' && defaults !== null ? { ...defaults } : {};
            for (const key of Object.keys(base)) {
              if (Object.prototype.hasOwnProperty.call(CFG.storage, key)) {
                base[key] = CFG.storage[key];
              }
            }
            if (typeof defaults === 'string') {
              const out = { [defaults]: CFG.storage[defaults] };
              if (cb) cb(out);
              return Promise.resolve(out);
            }
            if (cb) cb(base);
            return Promise.resolve(base);
          },
          set(patch, cb) {
            Object.assign(CFG.storage, patch || {});
            if (cb) cb();
            return Promise.resolve();
          },
        },
        onChanged: { addListener() {} },
      },
      permissions: {
        contains(_opts, cb) {
          if (cb) cb(true);
          return Promise.resolve(true);
        },
        request(_opts, cb) {
          if (cb) cb(true);
          return Promise.resolve(true);
        },
        remove(_opts, cb) {
          if (cb) cb(true);
          return Promise.resolve(true);
        },
      },
      commands: {
        getAll(cb) {
          const list = [
            { name: 'play_pause', shortcut: 'MediaPlayPause' },
            { name: 'next_track', shortcut: 'MediaNextTrack' },
            { name: 'prev_track', shortcut: 'MediaPrevTrack' },
            { name: 'stop_playback', shortcut: 'MediaStop' },
          ];
          if (cb) cb(list);
          return Promise.resolve(list);
        },
      },
      tabs: {
        create() { return Promise.resolve({ id: 202 }); },
      },
      runtime: {
        openOptionsPage() {},
        onMessage: {
          addListener(fn) {
            window.__mockRuntimeMessageListeners = window.__mockRuntimeMessageListeners || [];
            window.__mockRuntimeMessageListeners.push(fn);
          },
        },
        sendMessage(msg) {
          if (!msg) return Promise.resolve({});
          window.__mockRuntimeMessages = window.__mockRuntimeMessages || [];
          window.__mockRuntimeMessages.push(msg);
          if (msg.type === 'GET_ACTIVE_PLEX_TAB') {
            return Promise.resolve({
              tab: activeTab,
              state: CFG.hasTab ? playerState : null,
              unconfiguredTab: CFG.unconfiguredTab,
              pinnedTabId: CFG.pinnedTabId,
              plexTabs: activeTab ? [{ ...activeTab, isPlaying: CFG.isPlaying, isPaused: !CFG.isPlaying, title: playerState.title }] : [],
            });
          }
          if (msg.type === 'EXECUTE_PLAYER_ACTION') {
            if (msg.action === 'getQueue' || msg.action === 'refreshQueue') {
              return Promise.resolve({
                success: true,
                queue: {
                  playQueueID: 1,
                  playQueueTitle: 'Play Queue',
                  selectedItemID: CFG.queueSelectedItemId ?? 1001,
                  totalCount: queueItems.length,
                  shuffled: false,
                  items: queueItems,
                },
              });
            }
            return Promise.resolve({ success: true });
          }
          return Promise.resolve({ success: true });
        },
      },
    };
  })();`;
}

async function runScenario(cdp, baseUrl, scenario) {
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  const errors = [];
  let onException = null;
  let onConsole = null;
  let onLoad = null;

  try {
    await cdp.send('Page.enable', {}, sessionId);
    await cdp.send('Runtime.enable', {}, sessionId);
    await cdp.send('DOM.enable', {}, sessionId);

    const isPopout = Boolean(scenario.popout);
    const vpWidth = scenario.viewport?.width || 370;
    const vpHeight = scenario.viewport?.height || 600;
    await cdp.send(
      'Emulation.setDeviceMetricsOverride',
      { width: vpWidth, height: vpHeight, deviceScaleFactor: 1, mobile: false },
      sessionId
    );

    const { identifier } = await cdp.send(
      'Page.addScriptToEvaluateOnNewDocument',
      { source: buildChromeMockScript(scenario, baseUrl) },
      sessionId
    );

    onException = (params) => {
      if (params?.exceptionDetails) {
        const desc = params.exceptionDetails.exception?.description || '';
        errors.push(desc ? `${params.exceptionDetails.text}: ${desc}` : params.exceptionDetails.text || 'Runtime exception');
      }
    };
    cdp.on('Runtime.exceptionThrown', onException);

    onConsole = (params) => {
      if (params?.type === 'error' || params?.type === 'assert') {
        const text = (params.args || [])
          .map((arg) => arg.value ?? arg.description ?? '')
          .filter(Boolean)
          .join(' ');
        errors.push(text || `Console ${params.type}`);
      }
    };
    cdp.on('Runtime.consoleAPICalled', onConsole);

    const loadDone = new Promise((resolve) => {
      onLoad = () => resolve();
      cdp.on('Page.loadEventFired', onLoad);
    });

    const pagePath = scenario.page || (isPopout ? '/popup/popup.html?popout=1' : '/popup/popup.html');
    await cdp.send('Page.navigate', { url: `${baseUrl}${pagePath}` }, sessionId);
    await loadDone;
    await new Promise((r) => setTimeout(r, 240));

    if (scenario.tab === 'queue') {
      await cdp.send(
        'Runtime.evaluate',
        { expression: `document.getElementById('btnQueue')?.click()`, awaitPromise: true },
        sessionId
      );
      await new Promise((r) => setTimeout(r, 220));
    }

    if (scenario.openVolume) {
      await cdp.send(
        'Runtime.evaluate',
        { expression: `document.getElementById('btnVolumeTrigger')?.click()`, awaitPromise: true },
        sessionId
      );
      await new Promise((r) => setTimeout(r, 120));
    }

    if (scenario.optionsTab) {
      await cdp.send(
        'Runtime.evaluate',
        {
          expression: `document.querySelector('.nav-item[data-tab="${scenario.optionsTab}"]')?.click()`,
          awaitPromise: true,
        },
        sessionId
      );
      await new Promise((r) => setTimeout(r, 150));
    }

    let customResult = null;
    if (scenario.customScript) {
      const customEval = await cdp.send(
        'Runtime.evaluate',
        {
          returnByValue: true,
          awaitPromise: true,
          expression: scenario.customScript,
        },
        sessionId
      );
      if (customEval.exceptionDetails) {
        errors.push(customEval.exceptionDetails.text || 'Custom script exception');
      } else {
        customResult = customEval.result?.value ?? null;
      }
    }

    const metricsRes = await cdp.send(
      'Runtime.evaluate',
      {
        returnByValue: true,
        expression: `(() => {
          const bodyRect = document.body.getBoundingClientRect();
          const docEl = document.documentElement;
          const art = document.querySelector('.artwork-wrapper')?.getBoundingClientRect();
          const header = document.querySelector('.header')?.getBoundingClientRect();
          const title = document.getElementById('trackTitle')?.getBoundingClientRect();
          const album = document.getElementById('trackAlbum');
          const albumRect = album?.getBoundingClientRect();
          const rating = document.getElementById('ratingSection');
          const ratingRect = rating?.getBoundingClientRect();
          const pillRow = document.getElementById('qualityPillRow');
          const pillRect = pillRow && !pillRow.classList.contains('hidden') ? pillRow.getBoundingClientRect() : null;
          const feedbackBottomRect = pillRect || (rating && !rating.classList.contains('hidden') ? ratingRect : null);
          const timeline = document.querySelector('.timeline-section');
          const timelineRect = timeline?.getBoundingClientRect();
          const playBtn = document.getElementById('btnPlayPause')?.getBoundingClientRect();
          const btnShuffle = document.getElementById('btnShuffle')?.getBoundingClientRect();
          const transportPill = document.querySelector('.transport-pill')?.getBoundingClientRect();
          const btnQueueRect = document.getElementById('btnQueue')?.getBoundingClientRect();
          const btnVolumeRect = document.getElementById('btnVolumeTrigger')?.getBoundingClientRect();
          const volPop = document.getElementById('volumePopover');
          const volPopRect = volPop && !volPop.classList.contains('hidden') ? volPop.getBoundingClientRect() : null;
          const queuePanel = document.getElementById('tabQueuePanel');
          const playerPanel = document.getElementById('tabPlayerPanel');
          const optionsBtn = document.getElementById('openOptionsBtn')?.getBoundingClientRect();
          const banner = document.getElementById('unconfiguredBanner');
          const starBg = document.querySelector('.star-bg');
          const thumbBtn = document.querySelector('.thumb-btn');
          const starSlot = document.querySelector('.star-slot');
          return {
            bodyWidth: Math.round(bodyRect.width),
            bodyHeight: Math.round(bodyRect.height),
            scrollWidth: docEl.scrollWidth,
            clientWidth: docEl.clientWidth,
            scrollHeight: docEl.scrollHeight,
            clientHeight: docEl.clientHeight,
            artworkWidth: art ? Math.round(art.width) : 0,
            artworkHeight: art ? Math.round(art.height) : 0,
            artworkTopGap: art && header ? Math.round(art.top - header.bottom) : null,
            artworkBottomGap: art && title ? Math.round(title.top - art.bottom) : null,
            albumToStarsGap: albumRect && ratingRect && !rating?.classList.contains('hidden') ? Math.round(ratingRect.top - albumRect.bottom) : null,
            pillToTimelineGap: feedbackBottomRect && timelineRect && getComputedStyle(timeline).display !== 'none' ? Math.round(timelineRect.top - feedbackBottomRect.bottom) : null,
            timelineToControlsGap: timelineRect && playBtn && getComputedStyle(timeline).display !== 'none' ? Math.round(playBtn.top - timelineRect.bottom) : null,
            mediaInfoFlexDirection: (() => {
              const mib = document.querySelector('.media-info-block');
              return mib ? getComputedStyle(mib).flexDirection : '';
            })(),
            artRect: art ? { top: Math.round(art.top), bottom: Math.round(art.bottom), left: Math.round(art.left), right: Math.round(art.right) } : null,
            headerBottom: header ? Math.round(header.bottom) : null,
            titleRect: title ? { top: Math.round(title.top), bottom: Math.round(title.bottom), left: Math.round(title.left), right: Math.round(title.right) } : null,
            timelineVisible: (() => {
              const tl = document.querySelector('.timeline-section');
              return Boolean(tl && getComputedStyle(tl).display !== 'none');
            })(),
            ratingHeight: rating && !rating.classList.contains('hidden') ? Math.round(ratingRect.height) : 0,
            starHeight: starSlot ? Math.round(starSlot.getBoundingClientRect().height) : 0,
            thumbHeight: thumbBtn ? Math.round(thumbBtn.getBoundingClientRect().height) : 0,
            starFill: starBg ? getComputedStyle(starBg).fill : '',
            thumbColor: thumbBtn ? getComputedStyle(thumbBtn).color : '',
            seekSliderHeight: document.getElementById('seekBar') ? Math.round(document.getElementById('seekBar').getBoundingClientRect().height * 10) / 10 : 0,
            minimalBarHeight: (() => {
              const w = document.getElementById('seekBarWrapper');
              if (!w || !w.classList.contains('minimal-mode')) return 0;
              return Math.round(parseFloat(getComputedStyle(w, '::before').height || '0') * 10) / 10;
            })(),
            waveStrokeWidth: document.getElementById('wavePlayed') ? parseFloat(getComputedStyle(document.getElementById('wavePlayed')).strokeWidth) : 0,
            playBtnBottom: playBtn ? Math.round(playBtn.bottom) : 0,
            shuffleRight: btnShuffle ? Math.round(btnShuffle.right) : 0,
            transportLeft: transportPill ? Math.round(transportPill.left) : 0,
            transportRight: transportPill ? Math.round(transportPill.right) : 0,
            queueLeft: btnQueueRect ? Math.round(btnQueueRect.left) : 0,
            volTriggerTop: btnVolumeRect ? Math.round(btnVolumeRect.top) : 0,
            volPopoverRect: volPopRect ? {
              top: Math.round(volPopRect.top),
              bottom: Math.round(volPopRect.bottom),
              left: Math.round(volPopRect.left),
              right: Math.round(volPopRect.right),
            } : null,
            queueVisible: Boolean(queuePanel && !queuePanel.classList.contains('hidden')),
            playerVisible: Boolean(playerPanel && !playerPanel.classList.contains('hidden')),
            btnQueueDisplayed: (() => {
              const btn = document.getElementById('btnQueue');
              return Boolean(btn && getComputedStyle(btn).display !== 'none');
            })(),
            btnQueueActive: Boolean(document.getElementById('btnQueue')?.classList.contains('active')),
            btnQueuePressed: document.getElementById('btnQueue')?.getAttribute('aria-pressed') || '',
            popoutSplitActive: document.body.classList.contains('popout-split-view'),
            playerPanelRect: playerPanel && !playerPanel.classList.contains('hidden') ? {
              left: Math.round(playerPanel.getBoundingClientRect().left),
              right: Math.round(playerPanel.getBoundingClientRect().right),
              top: Math.round(playerPanel.getBoundingClientRect().top),
              bottom: Math.round(playerPanel.getBoundingClientRect().bottom),
            } : null,
            queuePanelRect: queuePanel && !queuePanel.classList.contains('hidden') ? {
              left: Math.round(queuePanel.getBoundingClientRect().left),
              right: Math.round(queuePanel.getBoundingClientRect().right),
              top: Math.round(queuePanel.getBoundingClientRect().top),
              bottom: Math.round(queuePanel.getBoundingClientRect().bottom),
            } : null,
            optionsBtnBottom: optionsBtn ? Math.round(optionsBtn.bottom) : 0,
            bannerVisible: Boolean(banner && !banner.classList.contains('hidden')),
            qualityVideoFields: Array.from(document.querySelectorAll('#qualityPillVideo .quality-field')).map((el) => el.textContent),
            qualityAudioFields: Array.from(document.querySelectorAll('#qualityPillAudio .quality-field')).map((el) => el.textContent),
            qualitySeparatorContent: (() => {
              const second = document.querySelector('#qualityPillAudio .quality-field + .quality-field');
              return second ? getComputedStyle(second, '::before').content : '';
            })(),
            qualityGroupCenter: (() => {
              const v = document.getElementById('qualityPillVideo');
              const a = document.getElementById('qualityPillAudio');
              if (!v || !a || v.classList.contains('hidden') || a.classList.contains('hidden')) return null;
              return (v.getBoundingClientRect().left + a.getBoundingClientRect().right) / 2;
            })(),
            qualityGap: (() => {
              const v = document.getElementById('qualityPillVideo');
              const a = document.getElementById('qualityPillAudio');
              if (!v || !a || v.classList.contains('hidden') || a.classList.contains('hidden')) return null;
              return Math.round(a.getBoundingClientRect().left - v.getBoundingClientRect().right);
            })(),
            queueMetaText: document.getElementById('queueMeta')?.textContent || '',
            queueItemCount: document.querySelectorAll('#queueList .queue-item').length,
            pinVisible: Boolean(document.getElementById('pinnedBadgeIcon') && !document.getElementById('pinnedBadgeIcon').classList.contains('hidden')),
            popoutBtnVisible: Boolean(document.getElementById('popoutBtn') && !document.getElementById('popoutBtn').classList.contains('hidden')),
            unpopoutBtnVisible: Boolean(document.getElementById('unpopoutBtn') && !document.getElementById('unpopoutBtn').classList.contains('hidden')),
            unpopoutRect: (() => {
              const btn = document.getElementById('unpopoutBtn');
              if (!btn || btn.classList.contains('hidden')) return null;
              const r = btn.getBoundingClientRect();
              return { left: Math.round(r.left), right: Math.round(r.right), top: Math.round(r.top), bottom: Math.round(r.bottom), width: Math.round(r.width), height: Math.round(r.height) };
            })(),
            resetPopoutSizeBtnVisible: Boolean(document.getElementById('resetPopoutSizeBtn') && !document.getElementById('resetPopoutSizeBtn').classList.contains('hidden')),
            resetPopoutSizeRect: (() => {
              const btn = document.getElementById('resetPopoutSizeBtn');
              if (!btn || btn.classList.contains('hidden')) return null;
              const r = btn.getBoundingClientRect();
              return { left: Math.round(r.left), right: Math.round(r.right), top: Math.round(r.top), bottom: Math.round(r.bottom), width: Math.round(r.width), height: Math.round(r.height) };
            })(),
            headerOptionsRect: (() => {
              const btn = document.getElementById('optionsBtn');
              if (!btn) return null;
              const r = btn.getBoundingClientRect();
              return { left: Math.round(r.left), right: Math.round(r.right), top: Math.round(r.top), bottom: Math.round(r.bottom), width: Math.round(r.width), height: Math.round(r.height) };
            })(),
            qualityTextTransform: document.getElementById('qualityPillAudio') ? getComputedStyle(document.getElementById('qualityPillAudio')).textTransform : '',
            previewVisible: Boolean(document.getElementById('livePreviewPhone')),
            sidebarPreviewHidden: Boolean(document.getElementById('sidebarLivePreview')?.classList.contains('hidden')),
            aboutLinkCount: document.querySelectorAll('.about-link-btn').length,
            seekStepCount: document.querySelectorAll('#seekStepGrid .step-pill').length,
            volumeStepCount: document.querySelectorAll('#volumeStepGrid .step-pill').length,
            optionsVersion: document.querySelector('.version-tag')?.textContent || '',
            connectionLabel: document.querySelector('#connectionBadge .status-label')?.textContent || '',
            connectionTitle: document.getElementById('connectionBadge')?.title || '',
          };
        })()`,
      },
      sessionId
    );

    const m = metricsRes.result.value;

    // Resize viewport to exact body height for non-popout screenshots so the contact sheet frames cleanly
    let screenshotBase64 = null;
    if (scenario.capture && !SKIP_SHEET) {
      if (!isPopout && !scenario.page) {
        await cdp.send(
          'Emulation.setDeviceMetricsOverride',
          { width: m.bodyWidth, height: m.bodyHeight, deviceScaleFactor: 1, mobile: false },
          sessionId
        );
        await new Promise((r) => setTimeout(r, 60));
      }
      const shot = await cdp.send('Page.captureScreenshot', { format: 'png' }, sessionId);
      screenshotBase64 = shot.data;
    }

    await cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier }, sessionId);
    return { metrics: m, customResult, errors, screenshotBase64 };
  } finally {
    if (onException) cdp.off('Runtime.exceptionThrown', onException);
    if (onConsole) cdp.off('Runtime.consoleAPICalled', onConsole);
    if (onLoad) cdp.off('Page.loadEventFired', onLoad);
    await cdp.send('Target.closeTarget', { targetId }).catch(() => {});
  }
}

async function renderContactSheet(cdp, items) {
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  const cardsHtml = items
    .map(
      (item) => `
      <div class="card">
        <div class="label">${item.title}</div>
        <div class="meta">${item.meta}</div>
        <div class="frame"><img src="data:image/png;base64,${item.screenshotBase64}" /></div>
      </div>`
    )
    .join('');

  const html = `<!DOCTYPE html>
  <html><head><meta charset="utf-8"><style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      background: #0d0f14;
      color: #f8fafc;
      font-family: "Segoe UI", system-ui, sans-serif;
      padding: 24px;
    }
    h1 { font-size: 20px; margin-bottom: 16px; color: #f8fafc; }
    .grid {
      display: grid;
      grid-template-columns: repeat(4, auto);
      gap: 20px;
      align-items: start;
      justify-content: start;
    }
    .card {
      display: flex;
      flex-direction: column;
      gap: 6px;
      background: #161922;
      border: 1px solid rgba(255,255,255,0.1);
      border-radius: 12px;
      padding: 12px;
    }
    .label { font-size: 13px; font-weight: 700; color: #f2643d; }
    .meta { font-size: 11px; color: #94a3b8; margin-bottom: 4px; }
    .frame {
      border-radius: 8px;
      overflow: hidden;
      border: 1px solid rgba(255,255,255,0.12);
      background: #121316;
    }
    .frame img { display: block; width: 250px; height: auto; }
  </style></head>
  <body>
    <h1>Playkeys UI Matrix Contact Sheet</h1>
    <div class="grid">${cardsHtml}</div>
  </body></html>`;

  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  try {
    await cdp.send('Page.enable', {}, sessionId);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1200, height: 900, deviceScaleFactor: 1, mobile: false }, sessionId);
    await cdp.send('Page.setDocumentContent', { frameId: targetId, html }, sessionId);
    await new Promise((r) => setTimeout(r, 200));
    const sizeRes = await cdp.send(
      'Runtime.evaluate',
      { returnByValue: true, expression: `({ w: document.documentElement.scrollWidth, h: document.documentElement.scrollHeight })` },
      sessionId
    );
    const { w, h } = sizeRes.result.value;
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false }, sessionId);
    await new Promise((r) => setTimeout(r, 80));
    const shot = await cdp.send('Page.captureScreenshot', { format: 'png' }, sessionId);
    const outPath = path.join(OUTPUT_DIR, 'contact-sheet.png');
    fs.writeFileSync(outPath, Buffer.from(shot.data, 'base64'));
    return outPath;
  } finally {
    await cdp.send('Target.closeTarget', { targetId }).catch(() => {});
  }
}

async function main() {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
  const chromePath = findChromeBinary();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'playkeys-ui-test-'));
  const { server, baseUrl } = await startStaticServer();
  const { proc, browserWsUrl } = await launchChrome(chromePath, userDataDir);
  const cdp = new CdpClient(browserWsUrl);

  const captures = [];
  try {
    await cdp.connect();

    // 1. Baseline: Dark + Blur + Half Stars
    const baseline = await runScenario(cdp, baseUrl, {
      theme: 'dark',
      background: 'blur',
      ratingMode: 'half_stars',
      userRating: 7,
      capture: true,
    });
    assert.equal(baseline.errors.length, 0, `Console errors: ${baseline.errors.join('; ')}`);
    assert.equal(baseline.metrics.bodyWidth, 370);
    assert.ok(baseline.metrics.bodyHeight <= 600, `Popup height ${baseline.metrics.bodyHeight} exceeds 600px`);
    assert.equal(baseline.metrics.artworkWidth, 244);
    assert.equal(baseline.metrics.artworkHeight, 244);
    assert.ok(baseline.metrics.playBtnBottom <= baseline.metrics.bodyHeight, 'Play button clipped');
    assert.ok(baseline.metrics.shuffleRight < baseline.metrics.transportLeft, 'Shuffle overlaps transport pill');
    assert.ok(baseline.metrics.transportRight < baseline.metrics.queueLeft, 'Transport pill overlaps queue button');
    assert.equal(baseline.metrics.popoutBtnVisible, true, 'Popout button should be visible in normal flyout');
    assert.equal(baseline.metrics.unpopoutBtnVisible, false, 'Un-popout button should be hidden in normal flyout');
    assert.equal(baseline.metrics.resetPopoutSizeBtnVisible, false, 'Reset size button should be hidden in normal flyout');
    assert.equal(baseline.metrics.queueItemCount, 0, 'Queue rows should stay deferred while on Player view');
    captures.push({
      title: 'Dark + Blur (Stars)',
      meta: `${baseline.metrics.bodyWidth}x${baseline.metrics.bodyHeight} | art ${baseline.metrics.artworkWidth}`,
      screenshotBase64: baseline.screenshotBase64,
    });

    // 2. Dark + Blur + Thumbs (must match Stars height and inactive color)
    const thumbs = await runScenario(cdp, baseUrl, {
      theme: 'dark',
      background: 'blur',
      ratingMode: 'thumbs',
      userRating: 0,
      capture: true,
    });
    assert.equal(thumbs.errors.length, 0);
    assert.equal(thumbs.metrics.bodyHeight, baseline.metrics.bodyHeight, 'Thumbs changed popup height vs Stars');
    assert.equal(thumbs.metrics.ratingHeight, baseline.metrics.ratingHeight, 'Rating row height mismatch');
    assert.equal(thumbs.metrics.thumbColor, baseline.metrics.starFill, 'Blur thumb color does not match star-bg');
    captures.push({
      title: 'Dark + Blur (Thumbs)',
      meta: `${thumbs.metrics.bodyWidth}x${thumbs.metrics.bodyHeight} | ${thumbs.metrics.thumbColor}`,
      screenshotBase64: thumbs.screenshotBase64,
    });

    // 3. Light + Blur + Thumbs (check light theme color parity)
    const lightStars = await runScenario(cdp, baseUrl, {
      theme: 'light',
      background: 'blur',
      ratingMode: 'half_stars',
      userRating: 0,
    });
    const lightThumbs = await runScenario(cdp, baseUrl, {
      theme: 'light',
      background: 'blur',
      ratingMode: 'thumbs',
      userRating: 0,
      capture: true,
    });
    assert.equal(lightThumbs.errors.length, 0);
    assert.equal(lightThumbs.metrics.thumbColor, lightStars.metrics.starFill, 'Light Blur thumb color mismatch');
    captures.push({
      title: 'Light + Blur (Thumbs)',
      meta: `${lightThumbs.metrics.bodyWidth}x${lightThumbs.metrics.bodyHeight} | ${lightThumbs.metrics.thumbColor}`,
      screenshotBase64: lightThumbs.screenshotBase64,
    });

    // 4. Black + Spotlight + Half Stars
    const blackSpot = await runScenario(cdp, baseUrl, {
      theme: 'black',
      background: 'spotlight',
      ratingMode: 'half_stars',
      userRating: 8,
      capture: true,
    });
    assert.equal(blackSpot.errors.length, 0);
    assert.equal(blackSpot.metrics.bodyHeight, baseline.metrics.bodyHeight);
    captures.push({
      title: 'Black + Spotlight',
      meta: `${blackSpot.metrics.bodyWidth}x${blackSpot.metrics.bodyHeight} | art ${blackSpot.metrics.artworkWidth}`,
      screenshotBase64: blackSpot.screenshotBase64,
    });

    // 5. Dark + Blur + Ratings Off
    const ratingsOff = await runScenario(cdp, baseUrl, {
      theme: 'dark',
      background: 'blur',
      ratingMode: 'off',
      capture: true,
    });
    assert.equal(ratingsOff.errors.length, 0);
    assert.equal(ratingsOff.metrics.artworkWidth, 244, 'Artwork should stay 244px when ratings are off');
    assert.ok(ratingsOff.metrics.bodyHeight < baseline.metrics.bodyHeight, 'Popup should shrink cleanly when ratings are off');
    captures.push({
      title: 'Ratings Hidden',
      meta: `${ratingsOff.metrics.bodyWidth}x${ratingsOff.metrics.bodyHeight} | art ${ratingsOff.metrics.artworkWidth}`,
      screenshotBase64: ratingsOff.screenshotBase64,
    });

    // 6. Queue Tab (must match Player height)
    const queueView = await runScenario(cdp, baseUrl, {
      theme: 'dark',
      background: 'blur',
      ratingMode: 'half_stars',
      tab: 'queue',
      capture: true,
    });
    assert.equal(queueView.errors.length, 0);
    assert.equal(queueView.metrics.bodyHeight, baseline.metrics.bodyHeight, 'Queue height must match Player height');
    assert.ok(queueView.metrics.queueMetaText.includes('10 items') && queueView.metrics.queueMetaText.includes('19m'), `Unexpected queue meta: ${queueView.metrics.queueMetaText}`);
    assert.equal(queueView.metrics.queueItemCount, 10, 'Queue tab should render all queue rows when opened');
    captures.push({
      title: 'Queue Tab',
      meta: `${queueView.metrics.bodyWidth}x${queueView.metrics.bodyHeight}`,
      screenshotBase64: queueView.screenshotBase64,
    });

    // 7. No Plex Tab Empty State (must match Player height)
    const emptyView = await runScenario(cdp, baseUrl, {
      theme: 'dark',
      background: 'blur',
      hasTab: false,
      capture: true,
    });
    assert.equal(emptyView.errors.length, 0);
    assert.equal(emptyView.metrics.bodyHeight, baseline.metrics.bodyHeight, 'Empty state height must match Player height');
    captures.push({
      title: 'No Plex Tab',
      meta: `${emptyView.metrics.bodyWidth}x${emptyView.metrics.bodyHeight}`,
      screenshotBase64: emptyView.screenshotBase64,
    });

    // 8. Unconfigured Server Banner (shown on empty state; must fit <= 600px without clipping buttons)
    const bannerView = await runScenario(cdp, baseUrl, {
      theme: 'dark',
      background: 'blur',
      hasTab: false,
      unconfiguredTab: { id: 102, url: 'http://192.168.1.50:32400/web' },
      capture: true,
    });
    assert.equal(bannerView.errors.length, 0);
    assert.equal(bannerView.metrics.bannerVisible, true, 'Unconfigured banner should be visible');
    assert.ok(bannerView.metrics.bodyHeight <= 600, `Banner popup height ${bannerView.metrics.bodyHeight} exceeds 600px`);
    assert.ok(bannerView.metrics.optionsBtnBottom <= bannerView.metrics.bodyHeight, 'Empty state button clipped with banner');
    captures.push({
      title: 'Detected Server Banner',
      meta: `${bannerView.metrics.bodyWidth}x${bannerView.metrics.bodyHeight} | banner visible`,
      screenshotBase64: bannerView.screenshotBase64,
    });

    // 9. Popout Default Size (370 x baseline height) + Un-popout button
    const popoutDefault = await runScenario(cdp, baseUrl, {
      popout: true,
      viewport: { width: 370, height: baseline.metrics.bodyHeight },
      theme: 'dark',
      background: 'blur',
      ratingMode: 'half_stars',
      userRating: 7,
      capture: true,
      customScript: `(async () => {
        document.getElementById('unpopoutBtn')?.click();
        await new Promise((r) => setTimeout(r, 40));
        return {
          messages: window.__mockRuntimeMessages || [],
          handoffRaw: localStorage.getItem('playkeys_popout_handoff'),
        };
      })()`,
    });
    assert.equal(popoutDefault.errors.length, 0);
    assert.equal(popoutDefault.metrics.popoutBtnVisible, false, 'Popout button should be hidden in popout window');
    assert.equal(popoutDefault.metrics.unpopoutBtnVisible, true, 'Un-popout button should be visible in popout window');
    assert.equal(popoutDefault.metrics.resetPopoutSizeBtnVisible, false, 'Reset size button should be hidden at default popout size');
    assert.ok(popoutDefault.metrics.unpopoutRect && popoutDefault.metrics.headerOptionsRect && popoutDefault.metrics.unpopoutRect.right <= popoutDefault.metrics.headerOptionsRect.left, 'Un-popout button should sit left of settings button');
    assert.ok(popoutDefault.customResult?.messages?.some((m) => m.type === 'DOCK_POPOUT_TO_FLYOUT'), 'Expected unpopoutBtn click to send DOCK_POPOUT_TO_FLYOUT');
    assert.ok(popoutDefault.customResult?.messages?.some((m) => m.type === 'SAVE_POPOUT_HANDOFF' && m.target === 'flyout'), 'Expected unpopoutBtn click to send SAVE_POPOUT_HANDOFF in memory');
    assert.equal(popoutDefault.customResult?.handoffRaw, null, 'Expected handoff snapshot NOT to be written to localStorage');
    assert.ok(popoutDefault.metrics.scrollHeight <= popoutDefault.metrics.clientHeight, 'Popout default overflowed vertically');
    assert.ok(Math.abs(popoutDefault.metrics.artworkWidth - baseline.metrics.artworkWidth) <= 4, `Popout default art ${popoutDefault.metrics.artworkWidth} != popup ${baseline.metrics.artworkWidth}`);
    captures.push({
      title: `Popout (370x${baseline.metrics.bodyHeight})`,
      meta: `art ${popoutDefault.metrics.artworkWidth}x${popoutDefault.metrics.artworkHeight}`,
      screenshotBase64: popoutDefault.screenshotBase64,
    });

    // 10. Popout Compact (320 x 460)
    const popoutSmall = await runScenario(cdp, baseUrl, {
      popout: true,
      viewport: { width: 320, height: 460 },
      theme: 'dark',
      background: 'blur',
      ratingMode: 'half_stars',
      userRating: 7,
      capture: true,
    });
    assert.equal(popoutSmall.errors.length, 0);
    assert.equal(popoutSmall.metrics.popoutBtnVisible, false);
    assert.equal(popoutSmall.metrics.unpopoutBtnVisible, true);
    assert.equal(popoutSmall.metrics.resetPopoutSizeBtnVisible, true, 'Reset size button should appear when popout is resized smaller than default');
    assert.ok(popoutSmall.metrics.resetPopoutSizeRect && popoutSmall.metrics.unpopoutRect && popoutSmall.metrics.resetPopoutSizeRect.right <= popoutSmall.metrics.unpopoutRect.left, 'Reset size button should sit left of un-popout button');
    assert.ok(popoutSmall.metrics.scrollHeight <= popoutSmall.metrics.clientHeight, 'Popout small overflowed vertically');
    assert.ok(popoutSmall.metrics.playBtnBottom <= 460, 'Popout small clipped play button');
    assert.ok(popoutSmall.metrics.shuffleRight <= popoutSmall.metrics.transportLeft, 'Popout compact shuffle overlaps transport pill');
    assert.ok(popoutSmall.metrics.transportRight <= popoutSmall.metrics.queueLeft, 'Popout compact transport pill overlaps queue button');
    captures.push({
      title: 'Popout (320x460)',
      meta: `art ${popoutSmall.metrics.artworkWidth}x${popoutSmall.metrics.artworkHeight}`,
      screenshotBase64: popoutSmall.screenshotBase64,
    });

    // 11. Popout Large (520 x 760) + Reset Window Size button action
    const popoutLarge = await runScenario(cdp, baseUrl, {
      popout: true,
      viewport: { width: 520, height: 760 },
      theme: 'dark',
      background: 'blur',
      ratingMode: 'half_stars',
      userRating: 7,
      capture: true,
      customScript: `(async () => {
        document.getElementById('resetPopoutSizeBtn')?.click();
        await new Promise((r) => setTimeout(r, 80));
        return {
          updates: window.__mockWindowsUpdates,
          storageWrites: window.__mockLocalStorageWrites,
          frameW: window.outerWidth - window.innerWidth,
          frameH: window.outerHeight - window.innerHeight,
        };
      })()`,
    });
    assert.equal(popoutLarge.errors.length, 0);
    assert.equal(popoutLarge.metrics.popoutBtnVisible, false);
    assert.equal(popoutLarge.metrics.unpopoutBtnVisible, true);
    assert.equal(popoutLarge.metrics.resetPopoutSizeBtnVisible, true);
    assert.ok(popoutLarge.metrics.resetPopoutSizeRect && popoutLarge.metrics.unpopoutRect && popoutLarge.metrics.resetPopoutSizeRect.right <= popoutLarge.metrics.unpopoutRect.left, 'Reset size button should sit left of un-popout button');
    assert.ok(popoutLarge.customResult?.updates?.length >= 1, 'Expected resetPopoutSizeBtn click to call chrome.windows.update');
    const lastWinUpdate = popoutLarge.customResult.updates[popoutLarge.customResult.updates.length - 1];
    const expectedFrameW = popoutLarge.customResult.frameW >= 0 && popoutLarge.customResult.frameW <= 48 ? popoutLarge.customResult.frameW : 16;
    const expectedFrameH = popoutLarge.customResult.frameH >= 16 && popoutLarge.customResult.frameH <= 96 ? popoutLarge.customResult.frameH : 38;
    assert.equal(lastWinUpdate.state, 'normal');
    assert.equal(lastWinUpdate.width, 370 + expectedFrameW);
    assert.equal(lastWinUpdate.height, 550 + expectedFrameH);
    const lastBoundsWrite = popoutLarge.customResult.storageWrites.findLast((w) => w && w.popoutBounds);
    assert.ok(lastBoundsWrite, 'Expected resetPopoutSizeBtn to persist popoutBounds');
    assert.equal(lastBoundsWrite.popoutBounds.width, 370 + expectedFrameW);
    assert.equal(lastBoundsWrite.popoutBounds.height, 550 + expectedFrameH);
    assert.ok(popoutLarge.metrics.scrollHeight <= popoutLarge.metrics.clientHeight, 'Popout large overflowed vertically');
    assert.ok(popoutLarge.metrics.artworkWidth >= 340, 'Popout large artwork did not scale up');
    assert.ok(popoutLarge.metrics.artworkBottomGap <= 32, `Popout large artwork drifted from title (${popoutLarge.metrics.artworkBottomGap}px)`);
    assert.ok(popoutLarge.metrics.albumToStarsGap >= 8 && popoutLarge.metrics.pillToTimelineGap >= 8, `Popout large vertical gaps collapsed (${popoutLarge.metrics.albumToStarsGap}, ${popoutLarge.metrics.pillToTimelineGap})`);
    assert.ok(Math.abs(popoutLarge.metrics.albumToStarsGap - popoutLarge.metrics.pillToTimelineGap) <= 16, `Popout large spacing unbalanced (${popoutLarge.metrics.albumToStarsGap} vs ${popoutLarge.metrics.pillToTimelineGap})`);
    assert.ok(popoutLarge.metrics.timelineToControlsGap <= 48, `Popout large timeline-to-controls gap too big (${popoutLarge.metrics.timelineToControlsGap}px)`);
    captures.push({
      title: 'Popout (520x760)',
      meta: `art ${popoutLarge.metrics.artworkWidth}x${popoutLarge.metrics.artworkHeight}`,
      screenshotBase64: popoutLarge.screenshotBase64,
    });

    // 11b. Popout Tiny Square (260 x 260) - Inline horizontal mode prevents artwork/header overlap
    const popoutTinySquare = await runScenario(cdp, baseUrl, {
      popout: true,
      viewport: { width: 260, height: 260 },
      theme: 'dark',
      background: 'blur',
      ratingMode: 'half_stars',
      userRating: 7,
      capture: true,
    });
    assert.equal(popoutTinySquare.errors.length, 0);
    assert.equal(popoutTinySquare.metrics.mediaInfoFlexDirection, 'row', 'Tiny square popout should use inline horizontal layout');
    assert.equal(popoutTinySquare.metrics.timelineVisible, true, 'Tiny square (260px height) should retain timeline');
    assert.ok(popoutTinySquare.metrics.artRect.top >= popoutTinySquare.metrics.headerBottom, 'Tiny square artwork overlaps header');
    assert.ok(popoutTinySquare.metrics.artRect.right <= popoutTinySquare.metrics.titleRect.left, 'Tiny square artwork overlaps title text');
    assert.ok(popoutTinySquare.metrics.scrollHeight <= popoutTinySquare.metrics.clientHeight, 'Tiny square popout overflowed vertically');
    assert.ok(popoutTinySquare.metrics.scrollWidth <= popoutTinySquare.metrics.clientWidth, 'Tiny square popout overflowed horizontally');
    assert.ok(popoutTinySquare.metrics.playBtnBottom <= 260, 'Tiny square popout clipped play button');
    captures.push({
      title: 'Popout Tiny Square (260x260)',
      meta: `art ${popoutTinySquare.metrics.artworkWidth}x${popoutTinySquare.metrics.artworkHeight}`,
      screenshotBase64: popoutTinySquare.screenshotBase64,
    });

    // 11c. Popout Horizontal Mini (360 x 220) - Inline layout with timeline
    const popoutHorizontalMini = await runScenario(cdp, baseUrl, {
      popout: true,
      viewport: { width: 360, height: 220 },
      theme: 'dark',
      background: 'blur',
      ratingMode: 'half_stars',
      userRating: 7,
      capture: true,
    });
    assert.equal(popoutHorizontalMini.errors.length, 0);
    assert.equal(popoutHorizontalMini.metrics.mediaInfoFlexDirection, 'row', 'Horizontal mini popout should use inline horizontal layout');
    assert.equal(popoutHorizontalMini.metrics.timelineVisible, true, 'Horizontal mini (220px height) should retain timeline');
    assert.ok(popoutHorizontalMini.metrics.artRect.top >= popoutHorizontalMini.metrics.headerBottom, 'Horizontal mini artwork overlaps header');
    assert.ok(popoutHorizontalMini.metrics.artRect.right <= popoutHorizontalMini.metrics.titleRect.left, 'Horizontal mini artwork overlaps title text');
    assert.ok(popoutHorizontalMini.metrics.scrollHeight <= popoutHorizontalMini.metrics.clientHeight, 'Horizontal mini popout overflowed vertically');
    assert.ok(popoutHorizontalMini.metrics.playBtnBottom <= 220, 'Horizontal mini popout clipped play button');
    captures.push({
      title: 'Popout Horizontal (360x220)',
      meta: `art ${popoutHorizontalMini.metrics.artworkWidth}x${popoutHorizontalMini.metrics.artworkHeight}`,
      screenshotBase64: popoutHorizontalMini.screenshotBase64,
    });

    // 11d. Popout Ultra-Compact Strip (320 x 150) - Timeline hidden, inline art + controls + compact volume popover
    const popoutStrip = await runScenario(cdp, baseUrl, {
      popout: true,
      viewport: { width: 320, height: 150 },
      theme: 'dark',
      background: 'blur',
      ratingMode: 'half_stars',
      userRating: 7,
      openVolume: true,
      capture: true,
    });
    assert.equal(popoutStrip.errors.length, 0);
    assert.equal(popoutStrip.metrics.mediaInfoFlexDirection, 'row', 'Ultra-compact strip should use inline horizontal layout');
    assert.equal(popoutStrip.metrics.timelineVisible, false, 'Ultra-compact strip (150px height) should hide timeline');
    assert.ok(popoutStrip.metrics.artRect.top >= popoutStrip.metrics.headerBottom, 'Strip artwork overlaps header');
    assert.ok(popoutStrip.metrics.artRect.right <= popoutStrip.metrics.titleRect.left, 'Strip artwork overlaps title text');
    assert.ok(popoutStrip.metrics.scrollHeight <= popoutStrip.metrics.clientHeight, 'Strip popout overflowed vertically');
    assert.ok(popoutStrip.metrics.playBtnBottom <= 150, 'Strip popout clipped play button');
    assert.ok(popoutStrip.metrics.volPopoverRect && popoutStrip.metrics.volPopoverRect.top >= 0, 'Compact strip volume popover clipped above viewport');
    captures.push({
      title: 'Popout Strip (320x150)',
      meta: `art ${popoutStrip.metrics.artworkWidth}x${popoutStrip.metrics.artworkHeight}`,
      screenshotBase64: popoutStrip.screenshotBase64,
    });

    // 11e. Popout Tiny Empty State (260 x 220)
    const popoutTinyEmpty = await runScenario(cdp, baseUrl, {
      popout: true,
      hasTab: false,
      viewport: { width: 260, height: 220 },
      theme: 'dark',
      background: 'blur',
      capture: true,
    });
    assert.equal(popoutTinyEmpty.errors.length, 0);
    assert.ok(popoutTinyEmpty.metrics.scrollHeight <= popoutTinyEmpty.metrics.clientHeight, 'Tiny empty popout overflowed vertically');
    assert.ok(popoutTinyEmpty.metrics.optionsBtnBottom > 0 && popoutTinyEmpty.metrics.optionsBtnBottom <= 220, 'Tiny empty popout clipped Server Settings button');
    captures.push({
      title: 'Popout Empty (260x220)',
      meta: `btn bottom ${popoutTinyEmpty.metrics.optionsBtnBottom}`,
      screenshotBase64: popoutTinyEmpty.screenshotBase64,
    });

    // 11f. Popout Single-Row Micro-Strip (320 x 70) - Matches minimum Windows drag height without overlap or scrollbar
    const popoutMicroStrip = await runScenario(cdp, baseUrl, {
      popout: true,
      viewport: { width: 320, height: 70 },
      theme: 'dark',
      background: 'blur',
      ratingMode: 'half_stars',
      userRating: 7,
      capture: true,
    });
    assert.equal(popoutMicroStrip.errors.length, 0);
    assert.equal(popoutMicroStrip.metrics.mediaInfoFlexDirection, 'row', 'Micro-strip should keep inline horizontal art + text');
    assert.equal(popoutMicroStrip.metrics.timelineVisible, false, 'Micro-strip (70px height) should hide timeline');
    assert.equal(popoutMicroStrip.metrics.resetPopoutSizeBtnVisible, true, 'Micro-strip should expose Reset Window Size button');
    assert.ok(popoutMicroStrip.metrics.artworkWidth >= 30, 'Micro-strip artwork shrank too small');
    assert.ok(popoutMicroStrip.metrics.artRect.right <= popoutMicroStrip.metrics.titleRect.left, 'Micro-strip artwork overlaps title text');
    assert.ok(popoutMicroStrip.metrics.titleRect.right <= popoutMicroStrip.metrics.transportLeft, 'Micro-strip title overlaps transport pill');
    assert.ok(popoutMicroStrip.metrics.transportRight <= popoutMicroStrip.metrics.resetPopoutSizeRect.left, 'Micro-strip transport pill overlaps Reset Size button');
    assert.ok(popoutMicroStrip.metrics.resetPopoutSizeRect.right <= 320, 'Micro-strip Reset Size button clipped horizontally');
    assert.ok(popoutMicroStrip.metrics.playBtnBottom <= 70, 'Micro-strip clipped play button vertically');
    assert.ok(popoutMicroStrip.metrics.scrollHeight <= popoutMicroStrip.metrics.clientHeight, 'Micro-strip overflowed vertically');
    assert.ok(popoutMicroStrip.metrics.scrollWidth <= popoutMicroStrip.metrics.clientWidth, 'Micro-strip overflowed horizontally');
    captures.push({
      title: 'Popout Micro (320x70)',
      meta: `art ${popoutMicroStrip.metrics.artworkWidth}x${popoutMicroStrip.metrics.artworkHeight}`,
      screenshotBase64: popoutMicroStrip.screenshotBase64,
    });

    // 11g. Popout Single-Row Empty Micro-Strip (320 x 70)
    const popoutMicroEmpty = await runScenario(cdp, baseUrl, {
      popout: true,
      hasTab: false,
      viewport: { width: 320, height: 70 },
      theme: 'dark',
      background: 'blur',
      capture: true,
    });
    assert.equal(popoutMicroEmpty.errors.length, 0);
    assert.ok(popoutMicroEmpty.metrics.scrollHeight <= popoutMicroEmpty.metrics.clientHeight, 'Micro empty popout overflowed vertically');
    assert.ok(popoutMicroEmpty.metrics.scrollWidth <= popoutMicroEmpty.metrics.clientWidth, 'Micro empty popout overflowed horizontally');
    assert.ok(popoutMicroEmpty.metrics.optionsBtnBottom > 0 && popoutMicroEmpty.metrics.optionsBtnBottom <= 70, 'Micro empty popout clipped Server Settings button');
    captures.push({
      title: 'Popout Micro Empty (320x70)',
      meta: `btn bottom ${popoutMicroEmpty.metrics.optionsBtnBottom}`,
      screenshotBase64: popoutMicroEmpty.screenshotBase64,
    });

    // 11h. Popout Tall Single-Column (640 x 1050) - Art stays tightly paired above title
    const popoutTall = await runScenario(cdp, baseUrl, {
      popout: true,
      viewport: { width: 640, height: 1050 },
      theme: 'dark',
      background: 'blur',
      ratingMode: 'half_stars',
      userRating: 7,
      capture: false,
    });
    assert.equal(popoutTall.errors.length, 0);
    assert.equal(popoutTall.metrics.queueVisible, false, 'Tall narrow popout (< 820px wide) should keep single-column view');
    assert.ok(popoutTall.metrics.artworkWidth >= 400, 'Tall popout artwork did not scale up');
    assert.ok(popoutTall.metrics.artworkBottomGap <= 32, `Tall popout artwork drifted from title (${popoutTall.metrics.artworkBottomGap}px)`);
    assert.ok(popoutTall.metrics.albumToStarsGap >= 8 && popoutTall.metrics.pillToTimelineGap >= 8, `Tall popout vertical gaps collapsed (${popoutTall.metrics.albumToStarsGap}, ${popoutTall.metrics.pillToTimelineGap})`);
    assert.ok(Math.abs(popoutTall.metrics.albumToStarsGap - popoutTall.metrics.pillToTimelineGap) <= 16, `Tall popout spacing unbalanced (${popoutTall.metrics.albumToStarsGap} vs ${popoutTall.metrics.pillToTimelineGap})`);
    assert.ok(popoutTall.metrics.timelineToControlsGap <= 48, `Tall popout timeline-to-controls gap too big (${popoutTall.metrics.timelineToControlsGap}px)`);
    assert.ok(popoutTall.metrics.scrollHeight <= popoutTall.metrics.clientHeight, 'Tall popout overflowed vertically');

    // 11i. Popout Desktop Split View (1100 x 780) - Side-by-side Player + Queue
    const popoutSplit = await runScenario(cdp, baseUrl, {
      popout: true,
      viewport: { width: 1100, height: 780 },
      theme: 'dark',
      background: 'blur',
      ratingMode: 'half_stars',
      userRating: 7,
      capture: true,
    });
    assert.equal(popoutSplit.errors.length, 0);
    assert.equal(popoutSplit.metrics.playerVisible, true, 'Split view should show player panel');
    assert.equal(popoutSplit.metrics.queueVisible, true, 'Split view should pin queue panel visible');
    assert.equal(popoutSplit.metrics.popoutSplitActive, true, 'Split view body class should be active');
    assert.equal(popoutSplit.metrics.btnQueueDisplayed, true, 'Split view should keep Play Queue toggle button visible');
    assert.equal(popoutSplit.metrics.btnQueueActive, true, 'Split view should mark Play Queue toggle button active');
    assert.equal(popoutSplit.metrics.btnQueuePressed, 'true', 'Split view should set aria-pressed="true" on Play Queue toggle');
    assert.equal(popoutSplit.metrics.queueItemCount, 10, 'Split view should render queue rows immediately');
    assert.ok(popoutSplit.metrics.playerPanelRect && popoutSplit.metrics.queuePanelRect, 'Expected both split panel rects');
    assert.ok(popoutSplit.metrics.queuePanelRect.left >= popoutSplit.metrics.playerPanelRect.right, 'Queue panel should sit strictly right of player panel');
    assert.ok(popoutSplit.metrics.artworkWidth >= 320, `Split view artwork too small (${popoutSplit.metrics.artworkWidth})`);
    assert.ok(popoutSplit.metrics.artworkBottomGap <= 32, `Split view artwork drifted from title (${popoutSplit.metrics.artworkBottomGap}px)`);
    assert.ok(popoutSplit.metrics.albumToStarsGap >= 8 && popoutSplit.metrics.pillToTimelineGap >= 8, `Split view vertical gaps collapsed (${popoutSplit.metrics.albumToStarsGap}, ${popoutSplit.metrics.pillToTimelineGap})`);
    assert.ok(Math.abs(popoutSplit.metrics.albumToStarsGap - popoutSplit.metrics.pillToTimelineGap) <= 16, `Split view spacing unbalanced (${popoutSplit.metrics.albumToStarsGap} vs ${popoutSplit.metrics.pillToTimelineGap})`);
    assert.ok(popoutSplit.metrics.timelineToControlsGap <= 48, `Split view timeline-to-controls gap too big (${popoutSplit.metrics.timelineToControlsGap}px)`);
    assert.ok(popoutSplit.metrics.scrollHeight <= popoutSplit.metrics.clientHeight, 'Split view popout overflowed vertically');
    assert.ok(popoutSplit.metrics.scrollWidth <= popoutSplit.metrics.clientWidth, 'Split view popout overflowed horizontally');
    captures.push({
      title: 'Popout Split (1100x780)',
      meta: `art ${popoutSplit.metrics.artworkWidth}x${popoutSplit.metrics.artworkHeight} | dual pane`,
      screenshotBase64: popoutSplit.screenshotBase64,
    });

    // 11j. Popout Desktop Expanded Player Only (1100 x 780) - Toggling Play Queue off/on
    const popoutExpandedHidden = await runScenario(cdp, baseUrl, {
      popout: true,
      viewport: { width: 1100, height: 780 },
      theme: 'dark',
      background: 'blur',
      ratingMode: 'half_stars',
      userRating: 7,
      capture: true,
      customScript: `(async () => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const btn = document.getElementById('btnQueue');
        btn?.click();
        await sleep(60);
        return {
          writesAfterHide: window.__mockLocalStorageWrites.slice(),
          hiddenQueueVisible: !document.getElementById('tabQueuePanel')?.classList.contains('hidden'),
          hiddenSplitClass: document.body.classList.contains('popout-split-view'),
        };
      })()`,
    });
    assert.equal(popoutExpandedHidden.errors.length, 0);
    assert.equal(popoutExpandedHidden.metrics.playerVisible, true, 'Expanded player-only should show player panel');
    assert.equal(popoutExpandedHidden.metrics.queueVisible, false, 'Expanded player-only should hide queue panel');
    assert.equal(popoutExpandedHidden.metrics.popoutSplitActive, false, 'Expanded player-only should clear popout-split-view class');
    assert.equal(popoutExpandedHidden.metrics.btnQueueDisplayed, true, 'Expanded player-only should keep queue toggle visible');
    assert.equal(popoutExpandedHidden.metrics.btnQueueActive, false, 'Expanded player-only should clear active state on queue toggle');
    assert.equal(popoutExpandedHidden.metrics.btnQueuePressed, 'false', 'Expanded player-only should set aria-pressed="false" on queue toggle');
    assert.ok(popoutExpandedHidden.metrics.artworkWidth > popoutSplit.metrics.artworkWidth, `Expanded player-only artwork (${popoutExpandedHidden.metrics.artworkWidth}) should grow past split artwork (${popoutSplit.metrics.artworkWidth})`);
    assert.ok(popoutExpandedHidden.metrics.artworkBottomGap <= 32, `Expanded player-only artwork drifted from title (${popoutExpandedHidden.metrics.artworkBottomGap}px)`);
    assert.ok(popoutExpandedHidden.metrics.albumToStarsGap >= 8 && popoutExpandedHidden.metrics.pillToTimelineGap >= 8, `Expanded player-only vertical gaps collapsed (${popoutExpandedHidden.metrics.albumToStarsGap}, ${popoutExpandedHidden.metrics.pillToTimelineGap})`);
    assert.ok(Math.abs(popoutExpandedHidden.metrics.albumToStarsGap - popoutExpandedHidden.metrics.pillToTimelineGap) <= 16, `Expanded player-only spacing unbalanced (${popoutExpandedHidden.metrics.albumToStarsGap} vs ${popoutExpandedHidden.metrics.pillToTimelineGap})`);
    assert.ok(popoutExpandedHidden.metrics.timelineToControlsGap <= 48, `Expanded player-only timeline-to-controls gap too big (${popoutExpandedHidden.metrics.timelineToControlsGap}px)`);
    assert.ok(popoutExpandedHidden.metrics.scrollHeight <= popoutExpandedHidden.metrics.clientHeight, 'Expanded player-only overflowed vertically');
    assert.ok(popoutExpandedHidden.metrics.scrollWidth <= popoutExpandedHidden.metrics.clientWidth, 'Expanded player-only overflowed horizontally');
    assert.deepEqual(
      popoutExpandedHidden.customResult.writesAfterHide.findLast((w) => 'popoutSplitQueueOpen' in (w || {})),
      { popoutSplitQueueOpen: false },
      'Clicking queue toggle in expanded mode should persist popoutSplitQueueOpen=false'
    );
    captures.push({
      title: 'Popout Wide No-Queue (1100x780)',
      meta: `art ${popoutExpandedHidden.metrics.artworkWidth}x${popoutExpandedHidden.metrics.artworkHeight} | expanded`,
      screenshotBase64: popoutExpandedHidden.screenshotBase64,
    });

    // 11k. Popout Desktop Persisted Closed Queue + Re-open Toggle (1100 x 780)
    const popoutReopenSplit = await runScenario(cdp, baseUrl, {
      popout: true,
      viewport: { width: 1100, height: 780 },
      theme: 'dark',
      background: 'blur',
      ratingMode: 'half_stars',
      userRating: 7,
      localStorage: { popoutSplitQueueOpen: false },
      customScript: `(async () => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const initQueueVisible = !document.getElementById('tabQueuePanel')?.classList.contains('hidden');
        const initSplitClass = document.body.classList.contains('popout-split-view');
        const initPressed = document.getElementById('btnQueue')?.getAttribute('aria-pressed');
        document.getElementById('btnQueue')?.click();
        await sleep(160);
        return {
          initQueueVisible,
          initSplitClass,
          initPressed,
          writes: window.__mockLocalStorageWrites.slice(),
        };
      })()`,
    });
    assert.equal(popoutReopenSplit.errors.length, 0);
    assert.equal(popoutReopenSplit.customResult.initQueueVisible, false, 'Persisted popoutSplitQueueOpen=false should start with queue hidden');
    assert.equal(popoutReopenSplit.customResult.initSplitClass, false);
    assert.equal(popoutReopenSplit.customResult.initPressed, 'false');
    assert.equal(popoutReopenSplit.metrics.queueVisible, true, 'Clicking queue toggle should reopen split queue');
    assert.equal(popoutReopenSplit.metrics.popoutSplitActive, true);
    assert.equal(popoutReopenSplit.metrics.btnQueueActive, true);
    assert.equal(popoutReopenSplit.metrics.btnQueuePressed, 'true');
    assert.equal(popoutReopenSplit.metrics.queueItemCount, 10, 'Reopening split queue should render queue items');
    assert.deepEqual(
      popoutReopenSplit.customResult.writes.findLast((w) => 'popoutSplitQueueOpen' in (w || {})),
      { popoutSplitQueueOpen: true }
    );

    // 11l. Popout Square Split View (920 x 920) & Minimum Split View (820 x 480) + Hyperlink-style Track Text Hitboxes
    const popoutSquareSplit = await runScenario(cdp, baseUrl, {
      popout: true,
      viewport: { width: 920, height: 920 },
      theme: 'dark',
      background: 'blur',
      ratingMode: 'half_stars',
      userRating: 8,
      title: 'Inu Hoozuki',
      artist: 'otoha',
      album: 'platinum anthem',
      capture: true,
      customScript: `(async () => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const metaRect = document.querySelector('.meta-details').getBoundingClientRect();
        const titleEl = document.getElementById('trackTitle');
        const artistEl = document.getElementById('trackArtist');
        const albumEl = document.getElementById('trackAlbum');
        const titleRect = titleEl.getBoundingClientRect();
        const artistRect = artistEl.getBoundingClientRect();
        const albumRect = albumEl.getBoundingClientRect();
        const artistInnerRect = artistEl.querySelector('.meta-scroll-inner').getBoundingClientRect();

        const clickAt = (x, y) => {
          const hit = document.elementFromPoint(x, y);
          hit?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
          return hit;
        };

        const beforeCount = (window.__mockRuntimeMessages || []).length;
        const leftBlankHit = clickAt(metaRect.left + 20, artistRect.top + artistRect.height / 2);
        const rightBlankHit = clickAt(metaRect.right - 20, artistRect.top + artistRect.height / 2);
        await sleep(30);
        const navMsgsAfterBlank = (window.__mockRuntimeMessages || []).slice(beforeCount).filter((m) => m.type === 'EXECUTE_PLAYER_ACTION');

        const padHit = clickAt(artistInnerRect.left - 3, artistRect.top + artistRect.height / 2);
        await sleep(30);
        const navMsgsAfterPad = (window.__mockRuntimeMessages || []).slice(beforeCount).filter((m) => m.type === 'EXECUTE_PLAYER_ACTION');

        const titleCenterHit = clickAt(titleRect.left + titleRect.width / 2, titleRect.top + titleRect.height / 2);
        await sleep(30);
        const navMsgsAfterTitle = (window.__mockRuntimeMessages || []).slice(beforeCount).filter((m) => m.type === 'EXECUTE_PLAYER_ACTION');

        return {
          metaWidth: Math.round(metaRect.width),
          titleWidth: Math.round(titleRect.width),
          artistWidth: Math.round(artistRect.width),
          albumWidth: Math.round(albumRect.width),
          leftBlankTag: leftBlankHit?.className || '',
          rightBlankTag: rightBlankHit?.className || '',
          navMsgsAfterBlankCount: navMsgsAfterBlank.length,
          padHitId: padHit?.id || padHit?.parentElement?.id || '',
          navMsgsAfterPadAction: navMsgsAfterPad.map((m) => m.action),
          titleCenterId: titleCenterHit?.id || titleCenterHit?.parentElement?.id || '',
          navMsgsAfterTitleAction: navMsgsAfterTitle.map((m) => m.action),
        };
      })()`,
    });
    assert.equal(popoutSquareSplit.errors.length, 0);
    assert.equal(popoutSquareSplit.metrics.popoutSplitActive, true);
    assert.ok(popoutSquareSplit.metrics.artworkBottomGap <= 32, `Square split artwork drifted from title (${popoutSquareSplit.metrics.artworkBottomGap}px)`);
    assert.ok(popoutSquareSplit.metrics.albumToStarsGap >= 8 && popoutSquareSplit.metrics.pillToTimelineGap >= 8, `Square split vertical gaps collapsed (${popoutSquareSplit.metrics.albumToStarsGap}, ${popoutSquareSplit.metrics.pillToTimelineGap})`);
    assert.ok(popoutSquareSplit.metrics.albumToStarsGap <= 75 && popoutSquareSplit.metrics.pillToTimelineGap <= 75, `Square split gap still oversized (${popoutSquareSplit.metrics.albumToStarsGap}, ${popoutSquareSplit.metrics.pillToTimelineGap})`);
    assert.ok(Math.abs(popoutSquareSplit.metrics.albumToStarsGap - popoutSquareSplit.metrics.pillToTimelineGap) <= 16, `Square split spacing unbalanced (${popoutSquareSplit.metrics.albumToStarsGap} vs ${popoutSquareSplit.metrics.pillToTimelineGap})`);
    assert.ok(popoutSquareSplit.metrics.timelineToControlsGap <= 48, `Square split timeline-to-controls gap too big (${popoutSquareSplit.metrics.timelineToControlsGap}px)`);
    assert.ok(popoutSquareSplit.customResult.artistWidth < popoutSquareSplit.customResult.metaWidth * 0.4, `Artist hitbox too wide (${popoutSquareSplit.customResult.artistWidth} of ${popoutSquareSplit.customResult.metaWidth})`);
    assert.ok(popoutSquareSplit.customResult.titleWidth < popoutSquareSplit.customResult.metaWidth * 0.5, `Title hitbox too wide (${popoutSquareSplit.customResult.titleWidth} of ${popoutSquareSplit.customResult.metaWidth})`);
    assert.ok(popoutSquareSplit.customResult.albumWidth < popoutSquareSplit.customResult.metaWidth * 0.5, `Album hitbox too wide (${popoutSquareSplit.customResult.albumWidth} of ${popoutSquareSplit.customResult.metaWidth})`);
    assert.equal(popoutSquareSplit.customResult.leftBlankTag, 'meta-details', 'Blank area left of artist text should hit meta-details container');
    assert.equal(popoutSquareSplit.customResult.rightBlankTag, 'meta-details', 'Blank area right of artist text should hit meta-details container');
    assert.equal(popoutSquareSplit.customResult.navMsgsAfterBlankCount, 0, 'Clicking blank area beside track text should not trigger navigation');
    assert.equal(popoutSquareSplit.customResult.padHitId, 'trackArtist', 'Clicking within a few pixels beside text should hit trackArtist');
    assert.deepEqual(popoutSquareSplit.customResult.navMsgsAfterPadAction, ['navigateArtist']);
    assert.equal(popoutSquareSplit.customResult.titleCenterId, 'trackTitle');
    assert.deepEqual(popoutSquareSplit.customResult.navMsgsAfterTitleAction, ['navigateArtist', 'navigateAlbum']);
    captures.push({
      title: 'Popout Square Split (920x920)',
      meta: `a->s ${popoutSquareSplit.metrics.albumToStarsGap}px | p->tl ${popoutSquareSplit.metrics.pillToTimelineGap}px`,
      screenshotBase64: popoutSquareSplit.screenshotBase64,
    });

    const popoutMinSplit = await runScenario(cdp, baseUrl, {
      popout: true,
      viewport: { width: 820, height: 480 },
      theme: 'dark',
      background: 'blur',
      ratingMode: 'half_stars',
      userRating: 7,
      capture: false,
    });
    assert.equal(popoutMinSplit.errors.length, 0);
    assert.equal(popoutMinSplit.metrics.popoutSplitActive, true);
    assert.ok(popoutMinSplit.metrics.scrollHeight <= popoutMinSplit.metrics.clientHeight, 'Minimum split view (820x480) overflowed vertically');
    assert.ok(popoutMinSplit.metrics.scrollWidth <= popoutMinSplit.metrics.clientWidth, 'Minimum split view (820x480) overflowed horizontally');

    // Single-column tall popout (735 x 920): toggling Queue must NOT shift bottom playback bar or progress bar
    const popoutSingleQueueStable = await runScenario(cdp, baseUrl, {
      popout: true,
      viewport: { width: 735, height: 920 },
      theme: 'dark',
      background: 'blur',
      ratingMode: 'half_stars',
      userRating: 5,
      capture: true,
      customScript: `(async () => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const controls = document.querySelector('.single-row-controls');
        const btnQueue = document.getElementById('btnQueue');
        const pill = document.getElementById('qualityPillRow');
        const timeline = document.querySelector('.timeline-section');
        const beforeControlsTop = Math.round(controls.getBoundingClientRect().top);
        const beforeControlsBottom = Math.round(controls.getBoundingClientRect().bottom);
        const beforeBtnQueueTop = Math.round(btnQueue.getBoundingClientRect().top);
        const beforeTimelineTop = Math.round(timeline.getBoundingClientRect().top);
        const pillToTimelineGap = Math.round(timeline.getBoundingClientRect().top - pill.getBoundingClientRect().bottom);

        btnQueue.click();
        await sleep(60);
        const queueVisible = !document.getElementById('tabQueuePanel')?.classList.contains('hidden');
        const queueControlsTop = Math.round(controls.getBoundingClientRect().top);
        const queueControlsBottom = Math.round(controls.getBoundingClientRect().bottom);
        const queueBtnQueueTop = Math.round(btnQueue.getBoundingClientRect().top);

        btnQueue.click();
        await sleep(60);
        const restoredControlsTop = Math.round(controls.getBoundingClientRect().top);

        return {
          beforeControlsTop,
          beforeControlsBottom,
          beforeBtnQueueTop,
          beforeTimelineTop,
          pillToTimelineGap,
          queueVisible,
          queueControlsTop,
          queueControlsBottom,
          queueBtnQueueTop,
          restoredControlsTop,
        };
      })()`,
    });
    assert.equal(popoutSingleQueueStable.errors.length, 0);
    assert.equal(popoutSingleQueueStable.metrics.popoutSplitActive, false, '735x920 should remain single-column');
    assert.equal(popoutSingleQueueStable.customResult.queueVisible, true, 'Queue toggle should open Queue panel');
    assert.ok(popoutSingleQueueStable.metrics.artworkBottomGap <= 32, `Single-column tall artwork drifted from title (${popoutSingleQueueStable.metrics.artworkBottomGap}px)`);
    assert.ok(popoutSingleQueueStable.metrics.albumToStarsGap >= 8 && popoutSingleQueueStable.metrics.pillToTimelineGap >= 8, `Single-column tall vertical gaps collapsed (${popoutSingleQueueStable.metrics.albumToStarsGap}, ${popoutSingleQueueStable.metrics.pillToTimelineGap})`);
    assert.ok(Math.abs(popoutSingleQueueStable.metrics.albumToStarsGap - popoutSingleQueueStable.metrics.pillToTimelineGap) <= 16, `Single-column tall spacing unbalanced (${popoutSingleQueueStable.metrics.albumToStarsGap} vs ${popoutSingleQueueStable.metrics.pillToTimelineGap})`);
    assert.ok(popoutSingleQueueStable.metrics.timelineToControlsGap <= 48, `Single-column tall timeline-to-controls gap too big (${popoutSingleQueueStable.metrics.timelineToControlsGap}px)`);
    assert.ok(
      Math.abs(popoutSingleQueueStable.customResult.queueControlsTop - popoutSingleQueueStable.customResult.beforeControlsTop) <= 1,
      `Bottom controls shifted on Queue open (${popoutSingleQueueStable.customResult.beforeControlsTop} -> ${popoutSingleQueueStable.customResult.queueControlsTop})`
    );
    assert.ok(
      Math.abs(popoutSingleQueueStable.customResult.queueBtnQueueTop - popoutSingleQueueStable.customResult.beforeBtnQueueTop) <= 1,
      `Queue button shifted under cursor (${popoutSingleQueueStable.customResult.beforeBtnQueueTop} -> ${popoutSingleQueueStable.customResult.queueBtnQueueTop})`
    );
    assert.ok(
      Math.abs(popoutSingleQueueStable.customResult.restoredControlsTop - popoutSingleQueueStable.customResult.beforeControlsTop) <= 1,
      `Bottom controls shifted on Queue close (${popoutSingleQueueStable.customResult.beforeControlsTop} -> ${popoutSingleQueueStable.customResult.restoredControlsTop})`
    );
    captures.push({
      title: 'Popout Single Tall (735x920)',
      meta: `a->s ${popoutSingleQueueStable.metrics.albumToStarsGap}px | p->tl ${popoutSingleQueueStable.customResult.pillToTimelineGap}px | shift ${popoutSingleQueueStable.customResult.queueControlsTop - popoutSingleQueueStable.customResult.beforeControlsTop}px`,
      screenshotBase64: popoutSingleQueueStable.screenshotBase64,
    });

    // Overflowing metadata title still triggers marquee bounce cleanly with padding-aware overflow math
    const longTitleRes = await runScenario(cdp, baseUrl, {
      theme: 'dark',
      background: 'blur',
      title: 'A Very Long Track Title That Exceeds Popup Width Cleanly',
      artist: 'Short',
      album: 'Album',
      customScript: `(() => {
        const metaRect = document.querySelector('.meta-details').getBoundingClientRect();
        const titleEl = document.getElementById('trackTitle');
        const artistEl = document.getElementById('trackArtist');
        return {
          titleBouncing: titleEl.classList.contains('is-bouncing'),
          titleWidth: Math.round(titleEl.getBoundingClientRect().width),
          metaWidth: Math.round(metaRect.width),
          artistWidth: Math.round(artistEl.getBoundingClientRect().width),
        };
      })()`,
    });
    assert.equal(longTitleRes.errors.length, 0);
    assert.equal(longTitleRes.customResult.titleBouncing, true, 'Overflowing trackTitle should still enable bouncing');
    assert.ok(longTitleRes.customResult.titleWidth <= longTitleRes.customResult.metaWidth + 1, 'Overflowing trackTitle should stay bounded to meta-details width');
    assert.ok(longTitleRes.customResult.artistWidth < 100, 'Short artist below long title should still keep compact hitbox');

    // Paused overflowing metadata stays static with ellipsis, bounces on hover, and stops on mouseleave
    const pausedLongTitleRes = await runScenario(cdp, baseUrl, {
      theme: 'dark',
      background: 'blur',
      isPlaying: false,
      title: 'A Very Long Track Title That Exceeds Popup Width Cleanly',
      artist: 'Short',
      album: 'Album',
      customScript: `(() => {
        const titleEl = document.getElementById('trackTitle');
        const inner = titleEl.querySelector('.meta-scroll-inner');
        const initialBouncing = titleEl.classList.contains('is-bouncing');
        const initialEllipsis = getComputedStyle(inner).textOverflow;
        const initialAnims = inner.getAnimations().length;

        titleEl.dispatchEvent(new MouseEvent('mouseenter', { bubbles: false }));
        const hoverBouncing = titleEl.classList.contains('is-bouncing');
        const hoverAnims = inner.getAnimations().length;
        const hoverTime = hoverAnims ? Math.round(inner.getAnimations()[0].currentTime || 0) : -1;

        titleEl.dispatchEvent(new MouseEvent('mouseleave', { bubbles: false }));
        const leaveBouncing = titleEl.classList.contains('is-bouncing');
        const leaveAnims = inner.getAnimations().length;

        return {
          initialBouncing,
          initialEllipsis,
          initialAnims,
          hoverBouncing,
          hoverAnims,
          hoverTime,
          leaveBouncing,
          leaveAnims,
        };
      })()`,
    });
    assert.equal(pausedLongTitleRes.errors.length, 0);
    assert.equal(pausedLongTitleRes.customResult.initialBouncing, false, 'Paused overflowing trackTitle should not bounce initially');
    assert.equal(pausedLongTitleRes.customResult.initialEllipsis, 'ellipsis', 'Paused overflowing trackTitle should show ellipsis');
    assert.equal(pausedLongTitleRes.customResult.initialAnims, 0, 'Paused overflowing trackTitle should have no active animations');
    assert.equal(pausedLongTitleRes.customResult.hoverBouncing, true, 'Paused overflowing trackTitle should bounce on hover');
    assert.equal(pausedLongTitleRes.customResult.hoverAnims, 1, 'Hovering paused trackTitle should start bounce animation');
    assert.ok(pausedLongTitleRes.customResult.hoverTime >= 2100, 'Hovering paused trackTitle should skip long initial dwell');
    assert.equal(pausedLongTitleRes.customResult.leaveBouncing, false, 'Leaving paused trackTitle should stop bouncing');
    assert.equal(pausedLongTitleRes.customResult.leaveAnims, 0, 'Leaving paused trackTitle should cancel animations');

    // 12. Options Page full 4-tab walkthrough, live preview updates, legacy server backfill & About links
    const optionsView = await runScenario(cdp, baseUrl, {
      page: '/options/options.html',
      viewport: { width: 1200, height: 820 },
      customOrigins: ['http://192.168.1.50/*'],
      customScript: `(async () => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const waitFor = async (pred, timeoutMs = 1000) => {
          const start = Date.now();
          while (Date.now() - start < timeoutMs) {
            if (pred()) return true;
            await sleep(25);
          }
          return false;
        };

        const preview = document.getElementById('livePreviewPhone');
        document.querySelector('#accentColorGrid .accent-pill[data-accent="cyan"]')?.click();
        document.querySelector('#popupThemeGrid .mode-card[data-theme="light"]')?.click();
        document.querySelector('#popupBackgroundGrid .mode-card[data-background="spotlight"]')?.click();
        document.querySelector('#ratingModeGrid .mode-card[data-mode="thumbs"]')?.click();
        document.querySelector('#progressBarStyleGrid .mode-card[data-style="minimal"]')?.click();
        await sleep(80);
        const previewState = {
          theme: preview?.dataset.previewTheme,
          background: preview?.dataset.previewBackground,
          thumbsVisible: !document.getElementById('previewThumbs')?.classList.contains('hidden'),
          timelineStyle: document.getElementById('previewTimeline')?.dataset.style,
          metaLabel: document.getElementById('previewMetaLabel')?.textContent || '',
        };

        const advCard = document.getElementById('advancedDiagnosticsCard');
        const advBadge = document.getElementById('advancedActiveBadge');
        const advToggle = document.getElementById('highlightUnknownTracksToggle');
        const advInitialOpen = Boolean(advCard?.open);
        const advInitialBadgeHidden = Boolean(advBadge?.classList.contains('hidden'));
        advCard?.querySelector('summary')?.click();
        await sleep(30);
        const advOpenAfterClick = Boolean(advCard?.open);
        advToggle?.click();
        await sleep(30);
        const advBadgeVisibleWhenEnabled = !advBadge?.classList.contains('hidden');
        const advToggleChecked = Boolean(advToggle?.checked);
        advToggle?.click();
        await sleep(30);
        const advBadgeHiddenWhenDisabled = Boolean(advBadge?.classList.contains('hidden'));

        document.getElementById('btnToggleCustomPicker')?.click();
        await sleep(30);
        const pickerOpen = !document.getElementById('customColorPopover')?.classList.contains('hidden');
        const hexInput = document.getElementById('customAccentHexInput');
        hexInput.value = '#22c55e';
        hexInput.dispatchEvent(new Event('change', { bubbles: true }));
        await sleep(30);
        const customHexText = document.getElementById('customAccentHex')?.textContent || '';
        const previewAccentAfterCustom = document.getElementById('livePreviewPhone')?.style.getPropertyValue('--preview-accent') || '';

        document.querySelector('.nav-item[data-tab="shortcuts"]')?.click();
        await sleep(60);
        const shortcutRows = document.querySelectorAll('#popupShortcutsBody tr').length;
        const shortcutsSidebarHidden = Boolean(document.getElementById('sidebarLivePreview')?.classList.contains('hidden'));
        const firstBindBtn = document.querySelector('#popupShortcutsBody .shortcut-bind-btn');
        firstBindBtn?.click();
        await sleep(20);
        const listeningBeforeTab = Boolean(document.querySelector('#popupShortcutsBody .shortcut-bind-btn.is-listening'));
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', code: 'Tab', bubbles: true }));
        await sleep(20);
        const listeningAfterTab = Boolean(document.querySelector('#popupShortcutsBody .shortcut-bind-btn.is-listening'));
        document.querySelector('#popupShortcutsBody .shortcut-bind-btn')?.click();
        await sleep(20);
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', code: 'KeyK', bubbles: true }));
        await sleep(20);
        const boundTextAfterK = document.querySelector('#popupShortcutsBody .shortcut-bind-btn')?.textContent || '';
        document.querySelector('#popupShortcutsBody .shortcut-bind-btn')?.click();
        await sleep(20);
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', code: 'Backspace', bubbles: true }));
        await sleep(20);
        const boundTextAfterClear = document.querySelector('#popupShortcutsBody .shortcut-bind-btn')?.textContent || '';

        document.querySelector('.nav-item[data-tab="servers"]')?.click();
        await waitFor(() => document.querySelectorAll('#customServerList .server-item').length === 1);
        const serverCountText = document.getElementById('serverCountBadge')?.textContent || '';
        const customServerRows = document.querySelectorAll('#customServerList .server-item').length;
        const firstServerPattern = document.querySelector('#customServerList .server-pattern')?.textContent || '';
        const legacyCheckbox = document.querySelector('#customServerList .server-enable-checkbox');
        legacyCheckbox?.click();
        await waitFor(() => document.querySelector('#customServerList .disabled-tag')?.textContent === 'Disabled');
        const legacyDisabledText = document.querySelector('#customServerList .disabled-tag')?.textContent || '';

        // Rename built-in app.plex.tv (including Escape cancel, Save, and Live Preview sync)
        document.querySelector('#builtinServerRow .btn-rename-server')?.click();
        await waitFor(() => Boolean(document.querySelector('#builtinServerRow .server-rename-input')));
        const builtinEscInput = document.querySelector('#builtinServerRow .server-rename-input');
        builtinEscInput.value = 'Should Not Save';
        builtinEscInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
        await waitFor(() => !document.querySelector('#builtinServerRow .server-rename-input'));
        const builtinNameAfterEsc = document.querySelector('#builtinServerRow .server-name')?.textContent || '';

        document.querySelector('#builtinServerRow .btn-rename-server')?.click();
        await waitFor(() => Boolean(document.querySelector('#builtinServerRow .server-rename-input')));
        const builtinInput = document.querySelector('#builtinServerRow .server-rename-input');
        builtinInput.value = 'Cloud Plex';
        document.querySelector('#builtinServerRow .server-rename-form')?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        await waitFor(() => document.querySelector('#builtinServerRow .server-name')?.textContent === 'Cloud Plex');
        const builtinRenamedText = document.querySelector('#builtinServerRow .server-name')?.textContent || '';
        const previewConnLabelText = document.getElementById('previewConnLabel')?.textContent || '';

        // Rename custom server and reset back to default
        document.querySelector('#customServerList .btn-rename-server')?.click();
        await waitFor(() => Boolean(document.querySelector('#customServerList .server-rename-input')));
        const customInput = document.querySelector('#customServerList .server-rename-input');
        customInput.value = 'Home NAS';
        document.querySelector('#customServerList .server-rename-form')?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        await waitFor(() => document.querySelector('#customServerList .server-name')?.textContent === 'Home NAS');
        const customRenamedText = document.querySelector('#customServerList .server-name')?.textContent || '';

        document.querySelector('#customServerList .btn-rename-server')?.click();
        await waitFor(() => Boolean(document.querySelector('#customServerList .server-rename-reset')));
        document.querySelector('#customServerList .server-rename-reset')?.click();
        await waitFor(() => (document.querySelector('#customServerList .server-name')?.textContent || '').includes('192.168.1.50'));
        const customResetText = document.querySelector('#customServerList .server-name')?.textContent || '';

        document.querySelector('.nav-item[data-tab="about"]')?.click();
        await sleep(60);
        const aboutVisible = !document.getElementById('section-about')?.classList.contains('hidden');

        return {
          previewState,
          advState: {
            advInitialOpen,
            advInitialBadgeHidden,
            advOpenAfterClick,
            advBadgeVisibleWhenEnabled,
            advToggleChecked,
            advBadgeHiddenWhenDisabled,
          },
          pickerOpen,
          customHexText,
          previewAccentAfterCustom,
          shortcutRows,
          shortcutsSidebarHidden,
          listeningBeforeTab,
          listeningAfterTab,
          boundTextAfterK,
          boundTextAfterClear,
          serverCountText,
          customServerRows,
          firstServerPattern,
          legacyDisabledText,
          builtinNameAfterEsc,
          builtinRenamedText,
          previewConnLabelText,
          customRenamedText,
          customResetText,
          aboutVisible,
        };
      })()`,
    });
    assert.equal(optionsView.errors.length, 0, `Options errors: ${optionsView.errors.join('; ')}`);
    assert.ok(optionsView.metrics.optionsVersion.includes(`v${manifest.version}`), `Options version mismatch: ${optionsView.metrics.optionsVersion}`);
    assert.equal(optionsView.metrics.previewVisible, true, 'Options should render live preview phone');
    assert.equal(optionsView.metrics.aboutLinkCount, 2, 'Options About page should include CWS and GitHub links');
    assert.equal(optionsView.metrics.seekStepCount, 7, 'Options should render 7 seek step pills');
    assert.equal(optionsView.metrics.volumeStepCount, 7, 'Options should render 7 volume step pills');
    assert.equal(optionsView.customResult.previewState.theme, 'light', 'Live preview theme should switch to light');
    assert.equal(optionsView.customResult.previewState.background, 'spotlight', 'Live preview background should switch to spotlight');
    assert.equal(optionsView.customResult.previewState.thumbsVisible, true, 'Live preview should switch to thumbs rating');
    assert.equal(optionsView.customResult.previewState.timelineStyle, 'minimal', 'Live preview timeline should switch to minimal');
    assert.equal(optionsView.customResult.advState.advInitialOpen, false, 'Advanced & Diagnostics card should be collapsed by default');
    assert.equal(optionsView.customResult.advState.advInitialBadgeHidden, true, 'Advanced active badge should be hidden when disabled');
    assert.equal(optionsView.customResult.advState.advOpenAfterClick, true, 'Advanced & Diagnostics card should expand when summary clicked');
    assert.equal(optionsView.customResult.advState.advToggleChecked, true, 'Highlight Missing Track Titles toggle should check when clicked');
    assert.equal(optionsView.customResult.advState.advBadgeVisibleWhenEnabled, true, 'Advanced active badge should show when diagnostic option is enabled');
    assert.equal(optionsView.customResult.advState.advBadgeHiddenWhenDisabled, true, 'Advanced active badge should hide when diagnostic option is disabled');
    assert.equal(optionsView.customResult.pickerOpen, true, 'Custom color picker popover should open');
    assert.equal(optionsView.customResult.customHexText, '#22C55E', 'Custom hex label should update');
    const expectedLightGreen = resolveAccentTokens('custom', '#22c55e', 'light').accent;
    assert.equal(optionsView.customResult.previewAccentAfterCustom, expectedLightGreen, 'Live preview accent should update to AA-adjusted custom hex');
    assert.ok(optionsView.customResult.shortcutRows >= 8, `Expected >= 8 popup shortcut rows, got ${optionsView.customResult.shortcutRows}`);
    assert.equal(optionsView.customResult.shortcutsSidebarHidden, true, 'Sidebar live preview should hide on Shortcuts tab');
    assert.equal(optionsView.customResult.listeningBeforeTab, true, 'Clicking bind button should enter listening state');
    assert.equal(optionsView.customResult.listeningAfterTab, false, 'Pressing Tab should cancel shortcut listening without binding Tab');
    assert.equal(optionsView.customResult.boundTextAfterK, 'K', 'Pressing KeyK should bind K');
    assert.equal(optionsView.customResult.boundTextAfterClear, 'Unassigned', 'Pressing Backspace should clear popup shortcut');
    assert.equal(optionsView.customResult.customServerRows, 1, 'Legacy customOrigins should backfill 1 server row');
    assert.equal(optionsView.customResult.serverCountText, '2 Servers', `Unexpected server count: ${optionsView.customResult.serverCountText}`);
    assert.ok(optionsView.customResult.firstServerPattern.includes('http://192.168.1.50/*'), 'Backfilled server pattern missing');
    assert.equal(optionsView.customResult.legacyDisabledText, 'Disabled', 'Toggling backfilled legacy server should persist Disabled state');
    assert.equal(optionsView.customResult.builtinNameAfterEsc, 'Plex Web (app.plex.tv)', 'Escape should cancel built-in server rename without saving');
    assert.equal(optionsView.customResult.builtinRenamedText, 'Cloud Plex', 'Built-in app.plex.tv should rename inline');
    assert.equal(optionsView.customResult.previewConnLabelText, 'Cloud Plex', 'Live preview connection pill should reflect renamed built-in server');
    assert.equal(optionsView.customResult.customRenamedText, 'Home NAS', 'Custom server should rename inline');
    assert.ok(optionsView.customResult.customResetText.includes('192.168.1.50'), 'Reset should restore default custom server name');
    assert.equal(optionsView.customResult.aboutVisible, true, 'About tab should become visible when clicked');

    // 12b. Flyout green connection pill renders custom server names for both app.plex.tv and custom/long URLs
    const renamedBuiltinPopup = await runScenario(cdp, baseUrl, {
      theme: 'dark',
      background: 'blur',
      builtinServerName: 'Cloud Plex',
    });
    assert.equal(renamedBuiltinPopup.errors.length, 0);
    assert.equal(renamedBuiltinPopup.metrics.connectionLabel, 'Cloud Plex');
    assert.ok(renamedBuiltinPopup.metrics.connectionTitle.includes('app.plex.tv'));

    const renamedCustomPopup = await runScenario(cdp, baseUrl, {
      theme: 'dark',
      background: 'blur',
      activeTabUrl: 'http://192.168.100.200:32400/web/index.html#!/',
      customServers: [
        {
          id: 'srv_long',
          pattern: 'http://192.168.100.200/*',
          displayName: '192.168.100.200:32400',
          displayUrl: 'http://192.168.100.200:32400/web',
          customName: 'Home NAS',
          enabled: true,
        },
      ],
    });
    assert.equal(renamedCustomPopup.errors.length, 0);
    assert.equal(renamedCustomPopup.metrics.connectionLabel, 'Home NAS');
    assert.ok(renamedCustomPopup.metrics.connectionTitle.includes('192.168.100.200:32400'));
    assert.ok(renamedCustomPopup.metrics.headerOptionsRect.right <= renamedCustomPopup.metrics.bodyWidth, 'Header options button clipped with custom server pill');

    const longCustomPopup = await runScenario(cdp, baseUrl, {
      theme: 'dark',
      background: 'blur',
      activeTabUrl: 'http://192.168.100.200:32400/web/index.html#!/',
      customServers: [
        {
          id: 'srv_very_long',
          pattern: 'http://192.168.100.200/*',
          displayName: '192.168.100.200:32400',
          displayUrl: 'http://192.168.100.200:32400/web',
          customName: 'My Extremely Long Plex Media Server Label',
          enabled: true,
        },
      ],
    });
    assert.equal(longCustomPopup.errors.length, 0);
    assert.equal(longCustomPopup.metrics.connectionLabel, 'My Extremely Long Plex Media Server Label');
    assert.equal(longCustomPopup.metrics.headerOptionsRect.width, baseline.metrics.headerOptionsRect.width, 'Long server label should truncate inside pill without shrinking header icon buttons');
    assert.ok(longCustomPopup.metrics.headerOptionsRect.right <= longCustomPopup.metrics.bodyWidth, 'Header options button clipped with long server pill');

    // Lossy Audio-only Quality Pill check (codec + bitrate only, kbps casing)
    const lossyAudioRes = await runScenario(cdp, baseUrl, {
      audioCodec: 'mp3',
      bitDepth: 16,
      samplingRate: 44100,
      channels: 2,
      bitrate: 320,
    });
    assert.equal(lossyAudioRes.errors.length, 0);
    assert.deepEqual(lossyAudioRes.metrics.qualityVideoFields, []);
    assert.deepEqual(lossyAudioRes.metrics.qualityAudioFields, ['MP3', '320 kbps']);
    assert.equal(lossyAudioRes.metrics.qualityTextTransform, 'none');

    // Lossless Audio-only Quality Pills check (bit depth + sampling rate on left, FLAC + 4-digit kbps bitrate on right)
    const losslessRes = await runScenario(cdp, baseUrl, {
      audioCodec: 'flac',
      bitDepth: 24,
      samplingRate: 96000,
      channels: 2,
      bitrate: 2900,
      pinnedTabId: 101,
      capture: true,
    });
    assert.equal(losslessRes.errors.length, 0);
    assert.equal(losslessRes.metrics.pinVisible, true, 'Pinned indicator should appear when active tab is pinned');
    assert.deepEqual(losslessRes.metrics.qualityVideoFields, ['24-bit', '96 kHz']);
    assert.deepEqual(losslessRes.metrics.qualityAudioFields, ['FLAC', '2900 kbps']);
    assert.equal(losslessRes.metrics.qualitySeparatorContent, '"\u25A0"');
    assert.equal(losslessRes.metrics.qualityGap, 6);
    assert.ok(
      Math.abs(losslessRes.metrics.qualityGroupCenter - losslessRes.metrics.bodyWidth / 2) <= 1,
      `Lossless pill group center ${losslessRes.metrics.qualityGroupCenter} not centered on ${losslessRes.metrics.bodyWidth / 2}`
    );
    captures.push({
      title: 'Lossless FLAC + Pin',
      meta: `${losslessRes.metrics.bodyWidth}x${losslessRes.metrics.bodyHeight} | 24-bit • 96 kHz`,
      screenshotBase64: losslessRes.screenshotBase64,
    });

    // Video + Audio split Quality Pills check (video codec/res on left; audio codec/channels/bitrate on right, no bit depth/sampling rate)
    const videoRes = await runScenario(cdp, baseUrl, {
      videoHeight: 1080,
      videoCodec: 'h264',
      audioCodec: 'eac3',
      channels: 6,
      audioBitrate: 640,
      bitDepth: 24,
      samplingRate: 48000,
      bitrate: 12400,
      capture: true,
    });
    assert.equal(videoRes.errors.length, 0);
    assert.deepEqual(videoRes.metrics.qualityVideoFields, ['H.264', '1080p']);
    assert.deepEqual(videoRes.metrics.qualityAudioFields, ['E-AC-3', '5.1', '640 kbps']);
    assert.equal(videoRes.metrics.qualitySeparatorContent, '"\u25A0"');
    assert.equal(videoRes.metrics.qualityGap, 6);
    assert.ok(
      Math.abs(videoRes.metrics.qualityGroupCenter - videoRes.metrics.bodyWidth / 2) <= 1,
      `Pill group center ${videoRes.metrics.qualityGroupCenter} not centered on ${videoRes.metrics.bodyWidth / 2}`
    );
    captures.push({
      title: 'Video H.264 + 5.1',
      meta: `${videoRes.metrics.bodyWidth}x${videoRes.metrics.bodyHeight} | E-AC-3 • 5.1`,
      screenshotBase64: videoRes.screenshotBase64,
    });

    const videoStereoRes = await runScenario(cdp, baseUrl, {
      videoHeight: 1080,
      videoCodec: 'h264',
      audioCodec: 'aac',
      channels: 2,
      audioBitrate: 128,
      bitrate: 3200,
    });
    assert.equal(videoStereoRes.errors.length, 0);
    assert.deepEqual(videoStereoRes.metrics.qualityVideoFields, ['H.264', '1080p']);
    assert.deepEqual(videoStereoRes.metrics.qualityAudioFields, ['AAC', '2.0 ch', '128 kbps']);
    assert.equal(videoStereoRes.metrics.qualityGap, 6, 'Stereo 2.0 ch video+audio pills should stay on one row');
    assert.ok(
      Math.abs(videoStereoRes.metrics.qualityGroupCenter - videoStereoRes.metrics.bodyWidth / 2) <= 1,
      `Stereo pill group center ${videoStereoRes.metrics.qualityGroupCenter} not centered on ${videoStereoRes.metrics.bodyWidth / 2}`
    );

    // 13. Progress bar thickness consistency checks (flat/dot = 4px, minimal = 7px, wave = 3px)
    const flatBar = await runScenario(cdp, baseUrl, { progressStyle: 'flat' });
    const dotBar = await runScenario(cdp, baseUrl, { progressStyle: 'dot' });
    const minimalBar = await runScenario(cdp, baseUrl, { progressStyle: 'minimal' });
    assert.equal(flatBar.metrics.seekSliderHeight, 4, 'Classic Flat height should be 4px');
    assert.equal(dotBar.metrics.seekSliderHeight, 4, 'Classic Dot height should be 4px');
    assert.equal(minimalBar.metrics.minimalBarHeight, 7, 'Minimal Bar visual track height should be 7px');
    assert.ok(minimalBar.metrics.seekSliderHeight >= 22, `Minimal Bar hit target should be >= 22px, got ${minimalBar.metrics.seekSliderHeight}`);
    assert.equal(baseline.metrics.waveStrokeWidth, 3, 'Wave played stroke width should be 3px');

    // 14. Upward volume popover placement from bottom bar
    const volOpen = await runScenario(cdp, baseUrl, { openVolume: true });
    assert.equal(volOpen.errors.length, 0);
    assert.ok(volOpen.metrics.volPopoverRect, 'Volume popover should be visible');
    assert.ok(volOpen.metrics.volPopoverRect.top >= 0, 'Volume popover clipped above viewport');
    assert.ok(volOpen.metrics.volPopoverRect.bottom <= volOpen.metrics.volTriggerTop, 'Volume popover should open upward above trigger');
    assert.ok(volOpen.metrics.volPopoverRect.right <= volOpen.metrics.bodyWidth, 'Volume popover clipped on right edge');

    // 15. Popup interactive controls (remaining-time toggle, optimistic volume/shuffle shortcuts, Escape popover prevention & Play Queue live filter)
    const interactiveRes = await runScenario(cdp, baseUrl, {
      theme: 'dark',
      background: 'blur',
      isPlaying: false,
      customScript: `(async () => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const durBtn = document.getElementById('totalDuration');
        const initialDur = durBtn?.textContent || '';
        durBtn?.click();
        await sleep(40);
        const remainingDur = durBtn?.textContent || '';
        const remainingPressed = durBtn?.getAttribute('aria-pressed');

        // Optimistic volume step + Escape popover dismissal (must preventDefault so Chrome flyout stays open)
        document.getElementById('btnVolumeTrigger')?.click();
        await sleep(30);
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'w', code: 'KeyW', bubbles: true }));
        await sleep(20);
        const volAfterW = document.getElementById('volumePercent')?.textContent || '';
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', code: 'KeyF', bubbles: true }));
        await sleep(20);
        const shuffleActiveAfterF = Boolean(document.getElementById('btnShuffle')?.classList.contains('active'));
        const escPopEvent = new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true });
        document.dispatchEvent(escPopEvent);
        await sleep(20);
        const volPopoverClosed = Boolean(document.getElementById('volumePopover')?.classList.contains('hidden'));

        document.getElementById('btnQueue')?.click();
        await sleep(220);
        document.getElementById('btnToggleQueueFilter')?.click();
        await sleep(40);
        const filterInput = document.getElementById('queueFilterInput');
        filterInput.value = 'Jazz';
        filterInput.dispatchEvent(new Event('input', { bubbles: true }));
        await sleep(40);
        const visibleFiltered = Array.from(document.querySelectorAll('#queueList .queue-item')).filter((el) => !el.classList.contains('hidden')).length;
        const matchedTitle = document.querySelector('#queueList .queue-item:not(.hidden) .queue-item-title')?.textContent || '';

        filterInput.value = 'NoSuchTrackXYZ';
        filterInput.dispatchEvent(new Event('input', { bubbles: true }));
        await sleep(40);
        const emptyNoticeVisible = !document.getElementById('queueFilterEmpty')?.classList.contains('hidden');

        // Back to Player and verify star rating drag-left-of-first-star clears rating to 0
        document.getElementById('btnQueue')?.click();
        await sleep(80);
        const starRow = document.getElementById('starRatingRow');
        const starRect = starRow.getBoundingClientRect();
        const startX = starRect.left + starRect.width * 0.55;
        const centerY = starRect.top + starRect.height / 2;
        starRow.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 1, clientX: startX, clientY: centerY }));
        window.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 1, clientX: starRect.left - 12, clientY: centerY }));
        const hoverClearedNow = starRow.getAttribute('aria-valuenow');
        window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 1, clientX: starRect.left - 12, clientY: centerY }));
        await sleep(40);
        const ratingAfterDragLeft = starRow.getAttribute('aria-valuenow');
        const sentClearRating = (window.__mockRuntimeMessages || []).some(
          (m) => m.type === 'EXECUTE_PLAYER_ACTION' && m.action === 'setRating' && m.value === 0
        );

        return {
          initialDur,
          remainingDur,
          remainingPressed,
          volAfterW,
          shuffleActiveAfterF,
          escPopPrevented: escPopEvent.defaultPrevented,
          volPopoverClosed,
          visibleFiltered,
          matchedTitle,
          emptyNoticeVisible,
          hoverClearedNow,
          ratingAfterDragLeft,
          sentClearRating,
        };
      })()`,
    });
    assert.equal(interactiveRes.errors.length, 0, `Interactive errors: ${interactiveRes.errors.join('; ')}`);
    assert.equal(interactiveRes.customResult.initialDur, '1:35');
    assert.equal(interactiveRes.customResult.remainingDur, '-0:48');
    assert.equal(interactiveRes.customResult.remainingPressed, 'true');
    assert.equal(interactiveRes.customResult.volAfterW, '90%');
    assert.equal(interactiveRes.customResult.shuffleActiveAfterF, true);
    assert.equal(interactiveRes.customResult.escPopPrevented, true, 'Escape on open popover should preventDefault to avoid dismissing toolbar flyout');
    assert.equal(interactiveRes.customResult.volPopoverClosed, true);
    assert.equal(interactiveRes.customResult.visibleFiltered, 1);
    assert.equal(interactiveRes.customResult.matchedTitle, 'Jazz Track');
    assert.equal(interactiveRes.customResult.emptyNoticeVisible, true);
    assert.equal(interactiveRes.customResult.hoverClearedNow, '0', 'Dragging left of first star should preview 0 stars');
    assert.equal(interactiveRes.customResult.ratingAfterDragLeft, '0', 'Releasing left of first star should clear rating to 0');
    assert.equal(interactiveRes.customResult.sentClearRating, true, 'Releasing left of first star should dispatch setRating(0)');

    // 16. Highlight unknown tracks setting renders warning row with high-contrast dark/light colors
    for (const [themeName, expectedRgb] of [
      ['dark', 'rgb(253, 224, 71)'],
      ['light', 'rgb(146, 64, 14)'],
    ]) {
      const unknownRes = await runScenario(cdp, baseUrl, {
        theme: themeName,
        background: 'solid',
        highlightUnknownTracks: true,
        queueTitles: ['Pop Track', 'Unknown Track', 'Country Track'],
        tab: 'queue',
        customScript: `(() => {
          const unknownTitle = document.querySelector('#queueList .queue-item.is-unknown-track .queue-item-title');
          return {
            exists: Boolean(unknownTitle),
            text: unknownTitle?.textContent || '',
            color: unknownTitle ? getComputedStyle(unknownTitle).color : ''
          };
        })()`,
      });
      assert.equal(unknownRes.errors.length, 0);
      assert.equal(unknownRes.customResult.exists, true, `${themeName}: unknown track row should be flagged`);
      assert.equal(unknownRes.customResult.text, '🚨⚠️ UNKNOWN TRACK ⚠️🚨');
      assert.equal(unknownRes.customResult.color, expectedRgb, `${themeName}: unexpected unknown-track text color`);
    }

    // 17. Theme-init pre-paint cache restoration & Space key on seekBar + Queue metadata enrichment re-render
    const cacheAndEnrichRes = await runScenario(cdp, baseUrl, {
      theme: 'light',
      background: 'solid',
      accentColor: 'cyan',
      themeCache: {
        popupTheme: 'light',
        popupBackground: 'solid',
        tokens: {
          accent: '#0e7490',
          hover: '#0891b2',
          contrast: '#ffffff',
          subtle: 'rgba(14, 116, 144, 0.14)',
          glow: 'rgba(14, 116, 144, 0.28)',
          borderActive: 'rgba(14, 116, 144, 0.45)',
        },
      },
      queueTitles: ['Pop Track', 'Unknown Track', 'Country Track'],
      customScript: `(async () => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const seekBar = document.getElementById('seekBar');
        seekBar?.focus();
        seekBar?.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', code: 'Space', bubbles: true }));
        await sleep(30);
        const spaceSentPlayPause = (window.__mockRuntimeMessages || []).some(
          (m) => m.type === 'EXECUTE_PLAYER_ACTION' && m.action === 'playPause'
        );

        document.getElementById('btnQueue')?.click();
        await sleep(140);
        const titleBefore = document.querySelectorAll('#queueList .queue-item-title')[1]?.textContent || '';

        const updatedItems = Array.from(document.querySelectorAll('#queueList .queue-item')).map((el, idx) => ({
          playQueueItemID: Number(el.dataset.itemId),
          title: idx === 1 ? 'Enriched Track Title' : (el.querySelector('.queue-item-title')?.textContent || ''),
          artist: 'Artist Name',
          album: 'Album Name',
          duration: 120,
          artworkUrl: '',
        }));
        for (const fn of window.__mockRuntimeMessageListeners || []) {
          fn(
            {
              type: 'PLEX_QUEUE_UPDATE',
              queue: {
                playQueueID: 1,
                playQueueTitle: 'Play Queue',
                selectedItemID: 1001,
                totalCount: updatedItems.length,
                shuffled: false,
                items: updatedItems,
              },
            },
            { tab: { id: 101 } }
          );
        }
        await sleep(40);
        const titleAfter = document.querySelectorAll('#queueList .queue-item-title')[1]?.textContent || '';
        return {
          rootTheme: document.documentElement.dataset.theme,
          rootBackground: document.documentElement.dataset.background,
          rootAccent: document.documentElement.style.getPropertyValue('--accent'),
          spaceSentPlayPause,
          titleBefore,
          titleAfter,
        };
      })()`,
    });
    assert.equal(cacheAndEnrichRes.errors.length, 0, `Cache/Enrich errors: ${cacheAndEnrichRes.errors.join('; ')}`);
    assert.equal(cacheAndEnrichRes.customResult.rootTheme, 'light');
    assert.equal(cacheAndEnrichRes.customResult.rootBackground, 'solid');
    assert.equal(cacheAndEnrichRes.customResult.rootAccent, '#0e7490');
    assert.equal(cacheAndEnrichRes.customResult.spaceSentPlayPause, true, 'Space on focused seekBar should dispatch playPause');
    assert.equal(cacheAndEnrichRes.customResult.titleBefore, 'Unknown Track');
    assert.equal(cacheAndEnrichRes.customResult.titleAfter, 'Enriched Track Title', 'Queue DOM should re-render when metadata is enriched for existing playQueueItemID');

    // 18. Play Queue auto-scroll follows track changes in Dual-Pane Popout & Single-Pane Queue view unless filtering
    const dualQueueScrollRes = await runScenario(cdp, baseUrl, {
      popout: true,
      viewport: { width: 1100, height: 780 },
      theme: 'dark',
      background: 'solid',
      queueCount: 35,
      queueSelectedItemId: 1001,
      customScript: `(async () => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const queueList = document.getElementById('queueList');
        const isRowInView = (id) => {
          const row = queueList?.querySelector('.queue-item[data-item-id="' + id + '"]');
          if (!row || !queueList) return false;
          const lr = queueList.getBoundingClientRect();
          const rr = row.getBoundingClientRect();
          return rr.top >= lr.top - 2 && rr.bottom <= lr.bottom + 2;
        };
        const emitQueue = (items, selectedItemID, totalCount = 60) => {
          for (const fn of window.__mockRuntimeMessageListeners || []) {
            fn(
              {
                type: 'PLEX_QUEUE_UPDATE',
                queue: {
                  playQueueID: 1,
                  playQueueTitle: 'Play Queue',
                  selectedItemID,
                  totalCount,
                  shuffled: false,
                  items,
                },
              },
              { tab: { id: 101 } }
            );
          }
        };

        await sleep(160);
        const initialInView = isRowInView(1001);
        const baseItems = Array.from({ length: 35 }, (_, idx) => ({
          playQueueItemID: 1000 + idx,
          title: 'Queue Track ' + (idx + 1),
          artist: 'Artist Name',
          album: 'Album Name',
          duration: 120 + idx,
          artworkUrl: '',
        }));
        emitQueue(baseItems, 1024);
        await sleep(500);
        const afterFastPathInView = isRowInView(1024);
        const afterFastPathScrollTop = queueList.scrollTop;

        const shiftedItems = Array.from({ length: 35 }, (_, idx) => ({
          playQueueItemID: 1014 + idx,
          title: 'Queue Track ' + (idx + 15),
          artist: 'Artist Name',
          album: 'Album Name',
          duration: 120 + idx,
          artworkUrl: '',
        }));
        emitQueue(shiftedItems, 1024);
        await sleep(140);
        const afterShiftInView = isRowInView(1024);

        const filterInput = document.getElementById('queueFilterInput');
        filterInput.value = 'Queue Track 3';
        filterInput.dispatchEvent(new Event('input', { bubbles: true }));
        queueList.scrollTop = 0;
        await sleep(40);
        const scrollTopBeforeFilteredChange = queueList.scrollTop;
        emitQueue(shiftedItems, 1031);
        await sleep(160);
        const scrollTopDuringFilter = queueList.scrollTop;

        return {
          initialInView,
          afterFastPathInView,
          afterFastPathScrollTop,
          afterShiftInView,
          scrollTopBeforeFilteredChange,
          scrollTopDuringFilter,
        };
      })()`,
    });
    assert.equal(dualQueueScrollRes.errors.length, 0, `Dual queue scroll errors: ${dualQueueScrollRes.errors.join('; ')}`);
    assert.equal(dualQueueScrollRes.customResult.initialInView, true);
    assert.equal(dualQueueScrollRes.customResult.afterFastPathInView, true, 'Track switch via media key / fast path should scroll active queue row into view');
    assert.ok(dualQueueScrollRes.customResult.afterFastPathScrollTop > 100, 'Queue container should have scrolled down to center row 1024');
    assert.equal(dualQueueScrollRes.customResult.afterShiftInView, true, 'Shifted /playQueues window should keep active row centered in view');
    assert.equal(dualQueueScrollRes.customResult.scrollTopDuringFilter, dualQueueScrollRes.customResult.scrollTopBeforeFilteredChange, 'Active queue filter should suppress auto-scrolling');

    const singlePaneFlushScrollRes = await runScenario(cdp, baseUrl, {
      theme: 'dark',
      background: 'solid',
      queueCount: 35,
      queueSelectedItemId: 1001,
      customScript: `(async () => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const items = Array.from({ length: 35 }, (_, idx) => ({
          playQueueItemID: 1000 + idx,
          title: 'Queue Track ' + (idx + 1),
          artist: 'Artist Name',
          album: 'Album Name',
          duration: 120 + idx,
          artworkUrl: '',
        }));
        for (const fn of window.__mockRuntimeMessageListeners || []) {
          fn(
            {
              type: 'PLEX_QUEUE_UPDATE',
              queue: {
                playQueueID: 1,
                playQueueTitle: 'Play Queue',
                selectedItemID: 1026,
                totalCount: 35,
                shuffled: false,
                items,
              },
            },
            { tab: { id: 101 } }
          );
        }
        await sleep(40);
        document.getElementById('btnQueue')?.click();
        await sleep(420);
        const queueList = document.getElementById('queueList');
        const activeRow = queueList?.querySelector('.queue-item[data-item-id="1026"]');
        const lr = queueList.getBoundingClientRect();
        const rr = activeRow?.getBoundingClientRect();
        return {
          hasActiveRow: Boolean(activeRow && activeRow.classList.contains('active')),
          inView: Boolean(rr && rr.top >= lr.top - 2 && rr.bottom <= lr.bottom + 2),
        };
      })()`,
    });
    assert.equal(singlePaneFlushScrollRes.errors.length, 0, `Single-pane queue flush errors: ${singlePaneFlushScrollRes.errors.join('; ')}`);
    assert.equal(singlePaneFlushScrollRes.customResult.hasActiveRow, true);
    assert.equal(singlePaneFlushScrollRes.customResult.inView, true, 'Switching to Single-Pane Queue tab after buffered track skip should scroll active row into view');

    console.log('ALL 26 UI CHECKS PASSED');
    console.log(`- Baseline Popup: ${baseline.metrics.bodyWidth}x${baseline.metrics.bodyHeight} (art ${baseline.metrics.artworkWidth}x${baseline.metrics.artworkHeight})`);
    console.log(`- Popout Default: art ${popoutDefault.metrics.artworkWidth}x${popoutDefault.metrics.artworkHeight}, Compact: art ${popoutSmall.metrics.artworkWidth}, Large: art ${popoutLarge.metrics.artworkWidth}, Tiny: ${popoutTinySquare.metrics.artworkWidth}, Horiz: ${popoutHorizontalMini.metrics.artworkWidth}, Strip: ${popoutStrip.metrics.artworkWidth}`);
    console.log(`- Queue Height: ${queueView.metrics.bodyHeight}px | Empty Height: ${emptyView.metrics.bodyHeight}px | Banner Height: ${bannerView.metrics.bodyHeight}px`);

    if (!SKIP_SHEET && captures.length > 0) {
      const sheetPath = await renderContactSheet(cdp, captures);
      console.log(`Contact sheet saved: ${sheetPath}`);
    }
  } finally {
    cdp.close();
    if (!proc.killed) {
      const exited = new Promise((resolve) => proc.once('exit', resolve));
      proc.kill();
      await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 1500))]);
    }
    server.close();
    try {
      fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
    } catch {
      // Ignore locked temp profile files on Windows
    }
  }
}

main().catch((err) => {
  console.error('UI CHECK FAILED:', err);
  process.exit(1);
});
