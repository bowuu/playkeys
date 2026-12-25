/**
 * Playkeys - Background Service Worker (Manifest V3)
 * Handles tab discovery, session state persistence, auto-injection,
 * command routing, dynamic toolbar state icons, and tab focusing.
 */

import {
  backfillLegacyServers,
  getPatternPermissionMap,
  isDefaultPlexUrl,
  matchesConfiguredServer,
  saveCustomServer
} from '../shared/servers.js';
import {
  DEFAULT_SEEK_STEP,
  DEFAULT_VOLUME_STEP,
  SEEK_STEP_OPTIONS,
  VOLUME_STEP_OPTIONS,
  resolveStepOption
} from '../shared/shortcuts.js';
import {
  EXPORT_PREF_DEFAULTS,
  findLegacySyncMigrations,
  normalizeIndicatorStyle
} from '../shared/prefs.js';

// In-memory cache hydrated from chrome.storage.session on service worker wake-up
const tabStates = new Map();
let lastActivePlexTabId = null;
let pinnedPlexTabId = null;
let sessionLoaded = false;
let sessionLoadPromise = null;

const DYNAMIC_SCRIPT_MAIN_ID = 'playkeys-custom-origins-main';
const DYNAMIC_SCRIPT_ISOLATED_ID = 'playkeys-custom-origins-isolated';
const LEGACY_DYNAMIC_SCRIPT_ID = 'playkeys-custom-origins';

// Serialized promise chains & locks to avoid concurrent update races
let badgeQueue = Promise.resolve();
let dynamicScriptsQueue = Promise.resolve();
let sessionPersistQueue = Promise.resolve();
let actionQueue = Promise.resolve();
const injectingTabs = new Map();

// Ephemeral in-memory flyout <-> popout handoff snapshot (never persisted to disk)
const POPOUT_HANDOFF_TTL_MS = 5000;
let inMemoryPopoutHandoff = null;

// Single-flight coalescing for syncCustomOriginsAndTabs()
let syncOriginsPromise = null;
let syncOriginsDirty = false;
const QUICK_CONNECT_TTL_MS = 25000;

// Cached preferences & toolbar state signature
let toolbarIndicatorStyle = null; // 'icon' | 'badge' | 'off'
let cachedSeekStepSeconds = null;
let cachedVolumeStepPercent = null;
let lastVisualSignature = '';
let lastToolbarTitle = '';
let lastRenderedVisualState = 'idle';
let pendingIdleTimer = null;
let immediateIdleUntil = 0;
const IDLE_DEBOUNCE_MS = 900;

const STATE_ICONS = {
  idle: {
    16: '/icons/icon16.png',
    32: '/icons/icon32.png',
    48: '/icons/icon48.png',
    128: '/icons/icon128.png'
  },
  playing: {
    16: '/icons/icon-playing16.png',
    32: '/icons/icon-playing32.png',
    48: '/icons/icon-playing48.png',
    128: '/icons/icon-playing128.png'
  },
  paused: {
    16: '/icons/icon-paused16.png',
    32: '/icons/icon-paused32.png',
    48: '/icons/icon-paused48.png',
    128: '/icons/icon-paused128.png'
  }
};

// Legacy badge appearance definitions (when user opts into Corner Badge)
const BADGE_COLORS = {
  PLAY_BG: '#E04F26',
  PLAY_TEXT: '#FFFFFF',
  PAUSE_BG: '#475569',
  PAUSE_TEXT: '#FFFFFF'
};

/**
 * Hydrate tabStates and tab pointers from chrome.storage.session
 */
async function ensureSessionLoaded() {
  if (sessionLoaded) return;
  if (sessionLoadPromise) return sessionLoadPromise;

  sessionLoadPromise = (async () => {
    try {
      if (chrome.storage.session) {
        const data = await chrome.storage.session.get({
          sessionTabStates: {},
          lastActivePlexTabId: null,
          pinnedPlexTabId: null
        });
        for (const [idStr, state] of Object.entries(data.sessionTabStates || {})) {
          const id = Number(idStr);
          if (Number.isInteger(id) && state) {
            tabStates.set(id, state);
          }
        }
        if (Number.isInteger(data.lastActivePlexTabId)) {
          lastActivePlexTabId = data.lastActivePlexTabId;
        }
        if (Number.isInteger(data.pinnedPlexTabId)) {
          pinnedPlexTabId = data.pinnedPlexTabId;
        }
      }
      sessionLoaded = true;
    } catch (err) {
      console.warn('[Playkeys Background] Session load error:', err);
    } finally {
      sessionLoadPromise = null;
    }
  })();

  return sessionLoadPromise;
}

/**
 * Strip X-Plex-Token query parameters from artworkUrl before persisting to session storage.
 */
function sanitizeStateForSession(state) {
  if (!state || typeof state !== 'object') return state;
  if (typeof state.artworkUrl !== 'string' || !state.artworkUrl) return state;
  try {
    const parsed = new URL(state.artworkUrl);
    if (parsed.searchParams.has('X-Plex-Token')) {
      parsed.searchParams.delete('X-Plex-Token');
      return { ...state, artworkUrl: parsed.toString() };
    }
  } catch {
    return { ...state, artworkUrl: '' };
  }
  return state;
}

/**
 * Whitelist, clamp lengths, and validate URLs for incoming PLEX_STATE_UPDATE payloads.
 */
function sanitizeIncomingPlayerState(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const clampStr = (val, max = 300) => (typeof val === 'string' ? val.slice(0, max) : '');
  const clampNum = (val, min = 0, max = 1e9) => {
    const n = Number(val);
    return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : 0;
  };
  let artworkUrl = '';
  if (typeof raw.artworkUrl === 'string' && raw.artworkUrl.trim()) {
    try {
      const parsed = new URL(raw.artworkUrl.trim());
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        artworkUrl = parsed.toString().slice(0, 2048);
      }
    } catch {
      artworkUrl = '';
    }
  }
  const clampId = (val) => {
    if (typeof val === 'number' && Number.isSafeInteger(val)) return val;
    if (typeof val === 'string') {
      const trimmed = val.trim();
      return trimmed && trimmed.length <= 40 ? trimmed : null;
    }
    return null;
  };
  return {
    hasMedia: Boolean(raw.hasMedia),
    isPlaying: Boolean(raw.isPlaying),
    isPaused: Boolean(raw.isPaused),
    isEnded: Boolean(raw.isEnded),
    isStopped: Boolean(raw.isStopped),
    title: clampStr(raw.title, 300),
    artist: clampStr(raw.artist, 300),
    album: clampStr(raw.album, 300),
    mediaType: clampStr(raw.mediaType, 40),
    artworkUrl,
    duration: clampNum(raw.duration, 0, 86400 * 7),
    currentTime: clampNum(raw.currentTime, 0, 86400 * 7),
    timestamp: clampNum(raw.timestamp, 0, Number.MAX_SAFE_INTEGER) || Date.now(),
    volume: clampNum(raw.volume, 0, 1),
    isMuted: Boolean(raw.isMuted),
    isShuffle: Boolean(raw.isShuffle),
    repeatMode: ['off', 'one', 'all'].includes(raw.repeatMode) ? raw.repeatMode : 'off',
    canRate: Boolean(raw.canRate),
    userRating: Math.round(clampNum(raw.userRating, 0, 10)),
    audioCodec: clampStr(raw.audioCodec, 40),
    videoCodec: clampStr(raw.videoCodec, 40),
    bitrate: clampNum(raw.bitrate, 0, 1e7),
    audioBitrate: clampNum(raw.audioBitrate, 0, 1e7),
    bitDepth: Math.round(clampNum(raw.bitDepth, 0, 128)),
    samplingRate: Math.round(clampNum(raw.samplingRate, 0, 1e8)),
    channels: Math.round(clampNum(raw.channels, 0, 64)),
    videoHeight: Math.round(clampNum(raw.videoHeight, 0, 16384)),
    playQueueID: clampId(raw.playQueueID),
    playQueueItemID: clampId(raw.playQueueItemID),
    ratingKey: clampStr(raw.ratingKey, 80)
  };
}

function isMeaningfullySameState(prev, next) {
  if (!prev || !next) return false;
  return (
    prev.hasMedia === next.hasMedia &&
    prev.isPlaying === next.isPlaying &&
    prev.isPaused === next.isPaused &&
    prev.isEnded === next.isEnded &&
    prev.isStopped === next.isStopped &&
    prev.title === next.title &&
    prev.artist === next.artist &&
    prev.album === next.album &&
    prev.mediaType === next.mediaType &&
    prev.artworkUrl === next.artworkUrl &&
    prev.duration === next.duration &&
    prev.volume === next.volume &&
    prev.isMuted === next.isMuted &&
    prev.isShuffle === next.isShuffle &&
    prev.repeatMode === next.repeatMode &&
    prev.canRate === next.canRate &&
    prev.userRating === next.userRating &&
    prev.audioCodec === next.audioCodec &&
    prev.videoCodec === next.videoCodec &&
    prev.bitrate === next.bitrate &&
    prev.audioBitrate === next.audioBitrate &&
    prev.bitDepth === next.bitDepth &&
    prev.samplingRate === next.samplingRate &&
    prev.channels === next.channels &&
    prev.videoHeight === next.videoHeight &&
    prev.playQueueID === next.playQueueID &&
    prev.playQueueItemID === next.playQueueItemID &&
    prev.ratingKey === next.ratingKey &&
    Math.abs((prev.currentTime || 0) - (next.currentTime || 0)) < 1
  );
}

/**
 * Persist session state to chrome.storage.session (serialized, stripping X-Plex-Token)
 */
function persistSessionState() {
  sessionPersistQueue = sessionPersistQueue
    .then(async () => {
      if (!chrome.storage.session) return;
      const serialized = {};
      for (const [tabId, state] of tabStates.entries()) {
        serialized[String(tabId)] = sanitizeStateForSession(state);
      }
      await chrome.storage.session.set({
        sessionTabStates: serialized,
        lastActivePlexTabId,
        pinnedPlexTabId
      });
    })
    .catch((err) => {
      console.warn('[Playkeys Background] Session persist error:', err);
    });
  return sessionPersistQueue;
}

/**
 * Remove cached state and tab pointers for a closed or navigated tab
 */
function clearTabState(tabId, { clearPinned = false } = {}) {
  let changed = false;
  if (tabStates.delete(tabId)) changed = true;
  if (lastActivePlexTabId === tabId) {
    lastActivePlexTabId = null;
    changed = true;
  }
  if (clearPinned && pinnedPlexTabId === tabId) {
    pinnedPlexTabId = null;
    changed = true;
  }
  return changed;
}

let cachedCustomOrigins = null;
let cachedCustomServers = null;
let cachedAllGrantedServers = null;
let cachedBuiltinServerEnabled = null;
let routingConfigPromise = null;
let cacheGen = 0;

function invalidateCustomOriginsCache() {
  cacheGen += 1;
  cachedCustomOrigins = null;
  cachedCustomServers = null;
  cachedAllGrantedServers = null;
  cachedBuiltinServerEnabled = null;
  routingConfigPromise = null;
}

async function getBuiltinServerEnabled() {
  if (cachedBuiltinServerEnabled !== null) return cachedBuiltinServerEnabled;
  const myGen = cacheGen;
  try {
    const data = await chrome.storage.sync.get({ builtinServerEnabled: true });
    const value = data.builtinServerEnabled !== false;
    if (myGen === cacheGen) cachedBuiltinServerEnabled = value;
    return value;
  } catch {
    if (myGen === cacheGen) cachedBuiltinServerEnabled = true;
    return true;
  }
}

async function getToolbarIndicatorStyle() {
  if (toolbarIndicatorStyle !== null) return toolbarIndicatorStyle;
  try {
    const data = await chrome.storage.sync.get({ toolbarIndicatorStyle: 'icon' });
    toolbarIndicatorStyle = normalizeIndicatorStyle(data.toolbarIndicatorStyle);
  } catch {
    toolbarIndicatorStyle = 'icon';
  }
  return toolbarIndicatorStyle;
}

async function getShortcutSteps() {
  if (cachedSeekStepSeconds !== null && cachedVolumeStepPercent !== null) {
    return { seekStepSeconds: cachedSeekStepSeconds, volumeStepPercent: cachedVolumeStepPercent };
  }
  try {
    const data = await chrome.storage.sync.get({
      seekStepSeconds: DEFAULT_SEEK_STEP,
      volumeStepPercent: DEFAULT_VOLUME_STEP
    });
    cachedSeekStepSeconds = resolveStepOption(
      data.seekStepSeconds,
      SEEK_STEP_OPTIONS,
      DEFAULT_SEEK_STEP
    );
    cachedVolumeStepPercent = resolveStepOption(
      data.volumeStepPercent,
      VOLUME_STEP_OPTIONS,
      DEFAULT_VOLUME_STEP
    );
  } catch {
    cachedSeekStepSeconds = DEFAULT_SEEK_STEP;
    cachedVolumeStepPercent = DEFAULT_VOLUME_STEP;
  }
  return { seekStepSeconds: cachedSeekStepSeconds, volumeStepPercent: cachedVolumeStepPercent };
}

if (chrome.storage?.onChanged) {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'sync') return;
    if (changes.customOrigins || changes.customServers || changes.builtinServerEnabled) {
      syncCustomOriginsAndTabs().then(() => notifyExtensionViewsTabsChanged());
    }
    if (changes.toolbarIndicatorStyle) {
      toolbarIndicatorStyle = normalizeIndicatorStyle(changes.toolbarIndicatorStyle.newValue);
      lastVisualSignature = '';
      lastToolbarTitle = '';
      refreshGlobalBadge();
    }
    if (changes.seekStepSeconds) {
      cachedSeekStepSeconds = resolveStepOption(
        changes.seekStepSeconds.newValue,
        SEEK_STEP_OPTIONS,
        DEFAULT_SEEK_STEP
      );
    }
    if (changes.volumeStepPercent) {
      cachedVolumeStepPercent = resolveStepOption(
        changes.volumeStepPercent.newValue,
        VOLUME_STEP_OPTIONS,
        DEFAULT_VOLUME_STEP
      );
    }
  });
}

async function runSyncCustomOriginsAndTabs() {
  await ensureSessionLoaded();
  const prevTrackedIds = new Set(tabStates.keys());
  if (lastActivePlexTabId) prevTrackedIds.add(lastActivePlexTabId);
  if (pinnedPlexTabId) prevTrackedIds.add(pinnedPlexTabId);

  invalidateCustomOriginsCache();
  await updateDynamicContentScripts();
  try {
    const [allTabs, config] = await Promise.all([
      chrome.tabs.query({}),
      getServerRoutingConfig()
    ]);
    let stateChanged = false;
    for (const t of allTabs) {
      if (!t.id || !t.url) continue;
      if (!isConfiguredPlexUrlWithConfig(t.url, config)) {
        const wasTracked = prevTrackedIds.has(t.id);
        const matchesDisabled = isKnownDisabledPlexUrlWithConfig(t.url, config);
        if (clearTabState(t.id, { clearPinned: true })) {
          stateChanged = true;
        }
        if (!t.discarded && (wasTracked || matchesDisabled)) {
          chrome.tabs.sendMessage(t.id, { action: 'disableIfUnauthorized' }).catch(() => {});
        }
      }
    }
    if (stateChanged) {
      await persistSessionState();
    }
  } catch (err) {
    console.warn('[Playkeys Background] Tab deactivation sync notice:', err);
  }
  await injectIntoAllOpenPlexTabs();
  await refreshGlobalBadge({ immediateIdle: true });
}

function syncCustomOriginsAndTabs() {
  if (syncOriginsPromise) {
    syncOriginsDirty = true;
    return syncOriginsPromise;
  }
  syncOriginsPromise = (async () => {
    do {
      syncOriginsDirty = false;
      await runSyncCustomOriginsAndTabs();
    } while (syncOriginsDirty);
  })().finally(() => {
    syncOriginsPromise = null;
  });
  return syncOriginsPromise;
}

if (chrome.permissions?.onAdded) {
  chrome.permissions.onAdded.addListener(async (permissions) => {
    invalidateCustomOriginsCache();
    const addedOrigins = Array.isArray(permissions?.origins) ? permissions.origins : [];
    if (addedOrigins.length === 0 || !chrome.storage?.session) return;

    try {
      const stored = await chrome.storage.session.get({ pendingQuickConnectServer: null });
      const pending = stored?.pendingQuickConnectServer;
      if (!pending || !pending.pattern) return;
      if (Date.now() - (Number(pending.timestamp) || 0) > QUICK_CONNECT_TTL_MS) {
        await chrome.storage.session.remove?.('pendingQuickConnectServer')?.catch?.(() => {});
        return;
      }
      if (!addedOrigins.includes(pending.pattern)) return;

      await chrome.storage.session.remove?.('pendingQuickConnectServer')?.catch?.(() => {});
      await saveCustomServer(pending);
      await syncCustomOriginsAndTabs();
      notifyExtensionViewsTabsChanged();
    } catch (err) {
      console.warn('[Playkeys Background] Quick connect completion notice:', err);
    }
  });
}
if (chrome.permissions?.onRemoved) {
  chrome.permissions.onRemoved.addListener(async () => {
    await syncCustomOriginsAndTabs();
    notifyExtensionViewsTabsChanged();
  });
}

/**
 * Get all configured custom servers whose runtime host permissions are currently granted (including disabled)
 */
async function getAllGrantedCustomServers() {
  if (cachedAllGrantedServers !== null) return cachedAllGrantedServers;
  const myGen = cacheGen;

  try {
    const data = await chrome.storage.sync.get({ customServers: [], customOrigins: [] });
    const servers = Array.isArray(data.customServers) ? data.customServers : [];
    const origins = Array.isArray(data.customOrigins) ? data.customOrigins : [];

    // Backfill patterns from customOrigins if any legacy entry lacks a customServers record
    const serverList = backfillLegacyServers(servers, origins);

    const permMap = await getPatternPermissionMap(serverList);
    const granted = serverList.filter((srv) => srv?.pattern && permMap.get(srv.pattern));
    if (myGen === cacheGen) cachedAllGrantedServers = granted;
    return granted;
  } catch (err) {
    console.warn('[Playkeys Background] Storage access error:', err);
    return [];
  }
}

/**
 * Get configured and enabled custom servers whose runtime host permissions are currently granted
 */
async function getGrantedCustomServers() {
  if (cachedCustomServers !== null) return cachedCustomServers;
  const myGen = cacheGen;
  const allGranted = await getAllGrantedCustomServers();
  const enabled = allGranted.filter((srv) => srv.enabled !== false);
  if (myGen === cacheGen) cachedCustomServers = enabled;
  return enabled;
}

/**
 * Get configured and enabled custom origins whose runtime host permissions are currently granted
 */
async function getGrantedCustomOrigins() {
  if (cachedCustomOrigins !== null) return cachedCustomOrigins;
  const myGen = cacheGen;

  const grantedServers = await getGrantedCustomServers();
  const origins = Array.from(new Set(grantedServers.map((s) => s.pattern)));
  if (myGen === cacheGen) cachedCustomOrigins = origins;
  return origins;
}

/**
 * Preload routing configuration once for synchronous per-tab URL matching
 */
async function getServerRoutingConfig() {
  if (
    cachedBuiltinServerEnabled !== null &&
    cachedCustomServers !== null &&
    cachedAllGrantedServers !== null
  ) {
    return {
      builtinEnabled: cachedBuiltinServerEnabled,
      enabledCustomServers: cachedCustomServers,
      allGrantedServers: cachedAllGrantedServers
    };
  }
  if (routingConfigPromise) return routingConfigPromise;

  const myGen = cacheGen;
  const job = (async () => {
    const [builtinEnabled, allGrantedServers] = await Promise.all([
      getBuiltinServerEnabled(),
      getAllGrantedCustomServers()
    ]);
    const enabledCustomServers = allGrantedServers.filter((srv) => srv.enabled !== false);
    if (myGen === cacheGen) {
      cachedCustomServers = enabledCustomServers;
    }
    return { builtinEnabled, enabledCustomServers, allGrantedServers };
  })().finally(() => {
    if (routingConfigPromise === job) {
      routingConfigPromise = null;
    }
  });

  routingConfigPromise = job;
  return job;
}

function isConfiguredPlexUrlWithConfig(url, config) {
  if (!url || !/^https?:\/\//i.test(url)) return false;
  if (isDefaultPlexUrl(url)) {
    return config.builtinEnabled;
  }
  return config.enabledCustomServers.some((server) => matchesConfiguredServer(url, server));
}

function isKnownDisabledPlexUrlWithConfig(url, config) {
  if (!url || !/^https?:\/\//i.test(url)) return false;
  if (isDefaultPlexUrl(url)) {
    return !config.builtinEnabled;
  }
  return config.allGrantedServers.some(
    (server) => server.enabled === false && matchesConfiguredServer(url, server)
  );
}

/**
 * Determine if a URL is an enabled, authorized Plex Web URL
 */
async function isConfiguredPlexUrl(url) {
  if (!url || !/^https?:\/\//i.test(url)) return false;
  const config = await getServerRoutingConfig();
  return isConfiguredPlexUrlWithConfig(url, config);
}

/**
 * Detect tabs that look like a local/self-hosted/reverse-proxied Plex server without granted permissions
 */
function isLikelyUnconfiguredPlexUrl(url, title = '') {
  if (!url || !/^https?:\/\//i.test(url)) return false;
  return (
    url.includes(':32400') ||
    url.includes('/web/index.html') ||
    /#!\/server\//i.test(url) ||
    (/\/desktop(\/|$|\?|#)/i.test(url) && /\bplex\b/i.test(title))
  );
}

/**
 * Serialize toolbar icon/badge updates so icon, badge, and title stay consistent
 */
function enqueueBadgeUpdate(task) {
  badgeQueue = badgeQueue.then(task).catch((err) => {
    console.warn('[Playkeys Background] Toolbar indicator notice:', err);
  });
  return badgeQueue;
}

/**
 * Commit toolbar state icon (or optional legacy corner badge) with visual/title separation
 */
async function commitToolbarIndicator(style, visualState, title) {
  const visualSignature = `${style}|${visualState}`;
  const needsVisualUpdate = visualSignature !== lastVisualSignature;
  const needsTitleUpdate = title !== lastToolbarTitle;
  if (!needsVisualUpdate && !needsTitleUpdate) return;

  if (needsVisualUpdate) {
    if (style === 'icon') {
      await chrome.action.setBadgeText({ text: '' });
      await chrome.action.setIcon({ path: STATE_ICONS[visualState] });
    } else if (style === 'off') {
      await chrome.action.setBadgeText({ text: '' });
      await chrome.action.setIcon({ path: STATE_ICONS.idle });
    } else {
      // Legacy 'badge' mode
      await chrome.action.setIcon({ path: STATE_ICONS.idle });
      if (visualState === 'idle') {
        await chrome.action.setBadgeText({ text: '' });
      } else if (visualState === 'playing') {
        await chrome.action.setBadgeText({ text: '▶' });
        await chrome.action.setBadgeBackgroundColor({ color: BADGE_COLORS.PLAY_BG });
        if (chrome.action.setBadgeTextColor) {
          await chrome.action.setBadgeTextColor({ color: BADGE_COLORS.PLAY_TEXT });
        }
      } else {
        await chrome.action.setBadgeText({ text: '\u0964\u0964' });
        await chrome.action.setBadgeBackgroundColor({ color: BADGE_COLORS.PAUSE_BG });
        if (chrome.action.setBadgeTextColor) {
          await chrome.action.setBadgeTextColor({ color: BADGE_COLORS.PAUSE_TEXT });
        }
      }
    }
    lastVisualSignature = visualSignature;
    lastRenderedVisualState = visualState;
  }

  if (needsTitleUpdate) {
    await chrome.action.setTitle({ title });
    lastToolbarTitle = title;
  }
}

/**
 * Apply toolbar state icon with brief idle debounce to prevent flicker during track skips
 */
async function applyToolbarIndicator(state, emptyTitle = 'Playkeys (Idle)', { immediateIdle = false } = {}) {
  const style = await getToolbarIndicatorStyle();
  const isIdle =
    !state ||
    !state.hasMedia ||
    state.isEnded ||
    Boolean(state.isStopped);

  let visualState = 'idle';
  let title = emptyTitle;

  if (!isIdle && state.isPlaying) {
    visualState = 'playing';
    const metaTitle = state.title ? `${state.title}${state.artist ? ' - ' + state.artist : ''}` : 'Playing';
    title = `Playkeys: ▶ ${metaTitle}`;
  } else if (!isIdle && state.isPaused) {
    visualState = 'paused';
    const metaTitle = state.title ? `${state.title}${state.artist ? ' - ' + state.artist : ''}` : 'Paused';
    title = `Playkeys: ⏸ ${metaTitle}`;
  }

  if (visualState !== 'idle') {
    if (pendingIdleTimer) {
      clearTimeout(pendingIdleTimer);
      pendingIdleTimer = null;
    }
    await commitToolbarIndicator(style, visualState, title);
    return;
  }

  if (!immediateIdle && Date.now() >= immediateIdleUntil && lastRenderedVisualState === 'playing') {
    if (!pendingIdleTimer) {
      pendingIdleTimer = setTimeout(() => {
        pendingIdleTimer = null;
        refreshGlobalBadge({ immediateIdle: true });
      }, IDLE_DEBOUNCE_MS);
    }
    return;
  }

  if (pendingIdleTimer) {
    clearTimeout(pendingIdleTimer);
    pendingIdleTimer = null;
  }
  await commitToolbarIndicator(style, 'idle', title);
}

/**
 * Verify a tab still exists and points to a configured Plex URL
 */
async function getValidPlexTab(tabId) {
  if (!tabId) return null;
  try {
    const tab = await chrome.tabs.get(tabId);
    if (tab && !tab.discarded && (await isConfiguredPlexUrl(tab.url))) {
      return tab;
    }
  } catch {
    // Tab closed
  }
  clearTabState(tabId, { clearPinned: true });
  return null;
}

/**
 * Pick the highest-priority tab from cached tabStates without probing all browser tabs
 */
async function findBestCachedPlexTab() {
  await ensureSessionLoaded();

  if (pinnedPlexTabId) {
    const pinnedTab = await getValidPlexTab(pinnedPlexTabId);
    if (pinnedTab) return pinnedTab;
    pinnedPlexTabId = null;
    await persistSessionState();
  }

  const orderedIds = Array.from(tabStates.keys());
  if (lastActivePlexTabId && tabStates.has(lastActivePlexTabId)) {
    orderedIds.sort((a, b) => (a === lastActivePlexTabId ? -1 : b === lastActivePlexTabId ? 1 : 0));
  }

  let dirty = false;

  // Priority 1: Playing tab
  for (const tabId of orderedIds) {
    const state = tabStates.get(tabId);
    if (state?.isPlaying) {
      const tab = await getValidPlexTab(tabId);
      if (tab) {
        if (dirty) await persistSessionState();
        return tab;
      }
      if (!tabStates.has(tabId)) dirty = true;
    }
  }

  // Priority 2: Paused tab with active media
  for (const tabId of orderedIds) {
    const state = tabStates.get(tabId);
    if (state?.hasMedia && !state?.isEnded) {
      const tab = await getValidPlexTab(tabId);
      if (tab) {
        if (dirty) await persistSessionState();
        return tab;
      }
      if (!tabStates.has(tabId)) dirty = true;
    }
  }

  // Priority 3: Last active Plex tab
  if (lastActivePlexTabId) {
    const tab = await getValidPlexTab(lastActivePlexTabId);
    if (tab) {
      if (dirty) await persistSessionState();
      return tab;
    }
    if (!tabStates.has(lastActivePlexTabId)) dirty = true;
  }

  if (dirty) await persistSessionState();
  return null;
}

/**
 * List all open configured Plex tabs with their cached playback summary
 */
async function listOpenPlexTabs(prequeriedTabs = null) {
  await ensureSessionLoaded();
  const [tabs, config] = await Promise.all([
    prequeriedTabs || chrome.tabs.query({}),
    getServerRoutingConfig()
  ]);
  const result = [];
  for (const tab of tabs) {
    if (tab.id && !tab.discarded && isConfiguredPlexUrlWithConfig(tab.url, config)) {
      const state = tabStates.get(tab.id) || null;
      result.push({
        id: tab.id,
        title: tab.title || 'Plex Web',
        url: tab.url,
        isPlaying: Boolean(state?.isPlaying),
        hasMedia: Boolean(state?.hasMedia && !state?.isEnded),
        trackTitle: state?.title || '',
        artist: state?.artist || ''
      });
    }
  }
  return result;
}

/**
 * Refresh the global toolbar indicator using the highest-priority active Plex tab
 */
async function refreshGlobalBadge({ immediateIdle = false } = {}) {
  return enqueueBadgeUpdate(async () => {
    const bestTab = await findBestCachedPlexTab();
    if (bestTab) {
      const state = tabStates.get(bestTab.id) || null;
      await applyToolbarIndicator(state, 'Playkeys (Idle)', { immediateIdle });
      return;
    }

    const [tabs, config] = await Promise.all([chrome.tabs.query({}), getServerRoutingConfig()]);
    for (const tab of tabs) {
      if (!tab.discarded && isConfiguredPlexUrlWithConfig(tab.url, config)) {
        await applyToolbarIndicator(tabStates.get(tab.id) || null, 'Playkeys', { immediateIdle });
        return;
      }
    }

    await applyToolbarIndicator(null, 'Playkeys (No Plex tab open)', { immediateIdle: true });
  });
}

/**
 * Ensure both main-world bridge and isolated content script are running in the target tab (deduplicated)
 */
async function ensureScriptsInjected(tabId) {
  if (!tabId) return null;
  if (injectingTabs.has(tabId)) {
    return injectingTabs.get(tabId);
  }

  const job = (async () => {
    try {
      return await chrome.tabs.sendMessage(tabId, { action: 'getState' });
    } catch {
      try {
        await chrome.scripting.executeScript({
          target: { tabId },
          files: ['content/main-bridge.js'],
          world: 'MAIN'
        });
        await chrome.scripting.executeScript({
          target: { tabId },
          files: ['content/content.js'],
          world: 'ISOLATED'
        });
        await new Promise((r) => setTimeout(r, 120));
        return await chrome.tabs.sendMessage(tabId, { action: 'getState' }).catch(() => null);
      } catch (err) {
        console.warn('[Playkeys Background] Auto-inject notice for tab', tabId, err.message);
      }
    }
    return null;
  })().finally(() => {
    injectingTabs.delete(tabId);
  });

  injectingTabs.set(tabId, job);
  return job;
}

/**
 * Inject content scripts into all currently open authorized Plex tabs
 */
async function injectIntoAllOpenPlexTabs() {
  try {
    const [tabs, config] = await Promise.all([chrome.tabs.query({}), getServerRoutingConfig()]);
    const targets = tabs.filter(
      (tab) => tab.id && !tab.discarded && isConfiguredPlexUrlWithConfig(tab.url, config)
    );
    if (targets.length > 0) {
      let updated = false;
      await Promise.allSettled(
        targets.map(async (tab) => {
          const state = sanitizeIncomingPlayerState(await ensureScriptsInjected(tab.id));
          if (state) {
            tabStates.set(tab.id, state);
            updated = true;
          }
        })
      );
      if (updated) {
        await persistSessionState();
      }
    }
  } catch (err) {
    console.warn('[Playkeys Background] Batch injection notice:', err);
  }
}

async function getLastFocusedNormalWindowId() {
  try {
    const win = await chrome.windows?.getLastFocused?.({ windowTypes: ['normal'] });
    if (win && win.state !== 'minimized') return win.id;
  } catch {
    // Ignore window lookup errors
  }
  return null;
}

/**
 * Tab Discovery: Find the most appropriate authorized Plex tab
 */
async function discoverBestPlexTab(prequeriedTabs = null) {
  const cachedBest = await findBestCachedPlexTab();
  if (
    cachedBest &&
    (pinnedPlexTabId === cachedBest.id || tabStates.get(cachedBest.id)?.isPlaying)
  ) {
    return cachedBest;
  }

  const [tabs, config] = await Promise.all([
    prequeriedTabs || chrome.tabs.query({}),
    getServerRoutingConfig()
  ]);
  const plexTabs = tabs.filter(
    (tab) => tab.id && !tab.discarded && isConfiguredPlexUrlWithConfig(tab.url, config)
  );

  if (plexTabs.length === 0) return null;

  const tabsToProbe = cachedBest
    ? plexTabs.filter((tab) => !tabStates.has(tab.id) || (tab.audible && !tabStates.get(tab.id)?.isPlaying))
    : plexTabs;

  if (tabsToProbe.length > 0) {
    let anyUpdated = false;
    await Promise.allSettled(
      tabsToProbe.map(async (tab) => {
        const existingState = sanitizeIncomingPlayerState(await ensureScriptsInjected(tab.id));
        if (existingState) {
          tabStates.set(tab.id, existingState);
          anyUpdated = true;
        }
      })
    );
    if (anyUpdated) {
      await persistSessionState();
    }

    const probedBest = await findBestCachedPlexTab();
    if (probedBest) return probedBest;
  }

  if (cachedBest) return cachedBest;

  const focusedWinId = await getLastFocusedNormalWindowId();
  return (
    (focusedWinId ? plexTabs.find((t) => t.active && t.windowId === focusedWinId) : null) ||
    plexTabs.find((t) => t.active) ||
    plexTabs[0]
  );
}

/**
 * Focus the window and tab containing Plex
 */
async function focusTab(tabId, { preserveWindowOrder = false } = {}) {
  try {
    const tab = await chrome.tabs.get(tabId);
    if (!tab) return false;

    await chrome.tabs.update(tabId, { active: true });
    if (preserveWindowOrder) {
      const win = await chrome.windows.get(tab.windowId);
      if (win && win.state === 'minimized') {
        await chrome.windows.update(tab.windowId, { focused: true });
      }
      return true;
    }

    await chrome.windows.update(tab.windowId, { focused: true });
    return true;
  } catch (err) {
    console.warn('[Playkeys Background] Focus tab error:', err);
    return false;
  }
}

/**
 * Send a single action message to a specific tab, injecting scripts once if needed
 */
async function sendTabAction(tabId, actionName, value = null) {
  try {
    return await chrome.tabs.sendMessage(tabId, {
      action: actionName,
      value
    });
  } catch {
    await ensureScriptsInjected(tabId);
    try {
      return await chrome.tabs.sendMessage(tabId, {
        action: actionName,
        value
      });
    } catch (err) {
      console.warn('[Playkeys Background] Action dispatch failed:', err);
      return { success: false, error: err.message };
    }
  }
}

/**
 * Pause any other open Plex tabs that are currently playing before starting another tab
 */
async function pauseOtherPlayingPlexTabs(targetTabId) {
  await ensureSessionLoaded();
  const [tabs, config] = await Promise.all([chrome.tabs.query({}), getServerRoutingConfig()]);
  const playingOthers = [];

  for (const t of tabs) {
    if (!t.id || t.id === targetTabId || t.discarded) continue;
    if (!isConfiguredPlexUrlWithConfig(t.url, config)) continue;
    const cached = tabStates.get(t.id);
    if (cached?.isPlaying || t.audible) {
      playingOthers.push(t.id);
    }
  }

  if (playingOthers.length === 0) return false;

  let anyPaused = false;
  await Promise.allSettled(
    playingOthers.map(async (otherId) => {
      const pauseRes = await sendTabAction(otherId, 'pause');
      if (pauseRes?.success === false) return;
      anyPaused = true;
      const prev = tabStates.get(otherId);
      if (prev) {
        tabStates.set(otherId, {
          ...prev,
          isPlaying: false,
          isPaused: true,
          timestamp: Date.now()
        });
      }
    })
  );

  return anyPaused;
}

/**
 * Send an action command to the active (or targeted) Plex tab.
 * Playback lifecycle actions are serialized to prevent concurrent toggle races.
 */
async function executePlayerActionInternal(actionName, value = null, { targetTabId = null } = {}) {
  await ensureSessionLoaded();
  let tab = null;
  if (Number.isInteger(targetTabId)) {
    tab = await getValidPlexTab(targetTabId);
    if (!tab) {
      return { success: false, error: 'Target tab unavailable' };
    }
  } else {
    tab = await discoverBestPlexTab();
  }

  if (!tab) {
    console.log('[Playkeys Background] No active Plex tab found for command:', actionName);
    return { success: false, error: 'No Plex tab found' };
  }

  let effectiveAction = actionName;
  let willStartPlayback = actionName === 'play' || actionName === 'playQueueItem';

  if (actionName === 'playPause') {
    const fresh = sanitizeIncomingPlayerState(await sendTabAction(tab.id, 'getState'));
    const state = fresh || tabStates.get(tab.id);
    if (fresh) {
      tabStates.set(tab.id, fresh);
    }
    if (!state?.isPlaying) {
      willStartPlayback = true;
      effectiveAction = 'play';
    } else {
      effectiveAction = 'pause';
    }
  }

  let pausedOthers = false;
  if (willStartPlayback) {
    pausedOthers = await pauseOtherPlayingPlexTabs(tab.id);
    if (pausedOthers) {
      await new Promise((r) => setTimeout(r, 80));
    }
  }

  const result = await sendTabAction(tab.id, effectiveAction, value);

  if (actionName === 'stop' && result?.success !== false) {
    const prev = tabStates.get(tab.id) || {};
    tabStates.set(tab.id, {
      ...prev,
      isPlaying: false,
      isPaused: true,
      isStopped: true,
      timestamp: Date.now()
    });
    if (Number.isInteger(targetTabId)) lastActivePlexTabId = tab.id;
    await persistSessionState();
    await refreshGlobalBadge({ immediateIdle: true });
  } else if ((willStartPlayback && result?.success !== false) || pausedOthers) {
    if (willStartPlayback && result?.success !== false) {
      const updated = sanitizeIncomingPlayerState(await sendTabAction(tab.id, 'getState'));
      if (updated) {
        tabStates.set(tab.id, updated);
      }
      lastActivePlexTabId = tab.id;
    }
    await persistSessionState();
    await refreshGlobalBadge();
  } else if (Number.isInteger(targetTabId) && result?.success !== false && lastActivePlexTabId !== tab.id) {
    lastActivePlexTabId = tab.id;
    await persistSessionState();
  }

  return result;
}

function dispatchPlayerAction(actionName, value = null, options = {}) {
  if (
    actionName === 'playPause' ||
    actionName === 'play' ||
    actionName === 'pause' ||
    actionName === 'stop' ||
    actionName === 'playQueueItem'
  ) {
    const run = actionQueue.then(() => executePlayerActionInternal(actionName, value, options));
    actionQueue = run.catch(() => {});
    return run;
  }
  return executePlayerActionInternal(actionName, value, options);
}

/**
 * Find the best visible normal Chrome window for opening the toolbar flyout popup.
 */
async function findBestNormalWindowForPopup() {
  if (!chrome.action?.openPopup) {
    console.warn('[Playkeys Background] chrome.action.openPopup is unavailable in this Chrome version.');
    return null;
  }

  const normalWindows = await chrome.windows.getAll({ windowTypes: ['normal'] });
  const focusedWin = normalWindows.find((w) => w.focused && w.state !== 'minimized');
  if (focusedWin) return focusedWin;

  const lastFocused = await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null);
  if (lastFocused && lastFocused.state !== 'minimized') {
    return lastFocused;
  }

  return normalWindows.find((w) => w.state !== 'minimized') || null;
}

/**
 * Open the normal toolbar flyout popup in the best active normal browser window.
 */
async function openToolbarPopupInBestWindow() {
  const targetWin = await findBestNormalWindowForPopup();
  if (!targetWin) {
    return false;
  }

  const wasFocused = Boolean(targetWin.focused);
  if (!wasFocused) {
    await chrome.windows.update(targetWin.id, { focused: true });
  }

  try {
    await chrome.action.openPopup({ windowId: targetWin.id });
    return true;
  } catch {
    if (!wasFocused) {
      await new Promise((r) => setTimeout(r, 80));
      try {
        await chrome.action.openPopup({ windowId: targetWin.id });
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }
}

/**
 * Toggle the normal toolbar flyout popup without un-minimizing Chrome or touching popout windows.
 */
async function toggleToolbarPopup() {
  try {
    if (chrome.runtime?.getContexts) {
      const contexts = await chrome.runtime.getContexts({ contextTypes: ['POPUP'] });
      const toolbarPopupContexts = contexts.filter(
        (ctx) => !ctx.documentUrl || !ctx.documentUrl.includes('popout=1')
      );
      if (toolbarPopupContexts.length > 0) {
        await chrome.runtime.sendMessage({ type: 'CLOSE_TOOLBAR_POPUP' }).catch(() => {});
        return;
      }
    }

    await openToolbarPopupInBestWindow();
  } catch (err) {
    console.warn('[Playkeys Background] Failed to toggle toolbar popup:', err);
  }
}

async function findExistingPopoutWindow() {
  const popoutUrl = chrome.runtime.getURL('popup/popup.html?popout=1');
  const popoutBase = chrome.runtime.getURL('popup/popup.html');
  const matchesPopoutTab = (t) => {
    const candidate = t?.url || t?.pendingUrl || '';
    if (!candidate) return false;
    if (candidate === popoutUrl || t?.pendingUrl === popoutUrl) return true;
    try {
      const parsed = new URL(candidate);
      return `${parsed.origin}${parsed.pathname}` === popoutBase && parsed.searchParams.get('popout') === '1';
    } catch {
      return false;
    }
  };
  const popups = await chrome.windows.getAll({ populate: true, windowTypes: ['popup'] });
  return popups.find((w) => w.tabs && w.tabs.some(matchesPopoutTab)) || null;
}

async function openOrFocusPopoutWindow({ width, height } = {}) {
  const popoutUrl = chrome.runtime.getURL('popup/popup.html?popout=1');
  const existing = await findExistingPopoutWindow();
  if (existing) {
    const updateOpts = existing.state === 'minimized'
      ? { state: 'normal', focused: true }
      : { focused: true };
    await chrome.windows.update(existing.id, updateOpts);
    return { success: true, reused: true, windowId: existing.id };
  }

  let savedBounds = null;
  try {
    if (chrome.storage.local) {
      const stored = await chrome.storage.local.get({ popoutBounds: null });
      savedBounds = stored.popoutBounds || null;
    }
  } catch {
    // Ignore local storage errors
  }

  const requestedWidth = Number(savedBounds?.width) || Number(width) || 386;
  const requestedHeight = Number(savedBounds?.height) || Number(height) || 588;
  const createOpts = {
    url: popoutUrl,
    type: 'popup',
    width: Math.max(200, Math.min(1600, Math.round(requestedWidth))),
    height: Math.max(140, Math.min(1200, Math.round(requestedHeight)))
  };
  if (
    Number.isInteger(savedBounds?.left) &&
    Number.isInteger(savedBounds?.top) &&
    savedBounds.left > -10000 &&
    savedBounds.top > -10000 &&
    savedBounds.left < 10000 &&
    savedBounds.top < 10000
  ) {
    createOpts.left = savedBounds.left;
    createOpts.top = savedBounds.top;
  }

  let created;
  try {
    created = await chrome.windows.create(createOpts);
  } catch {
    // Fallback without saved coordinates if monitor setup changed
    delete createOpts.left;
    delete createOpts.top;
    created = await chrome.windows.create(createOpts);
  }
  if (created?.id) {
    setTimeout(() => {
      chrome.windows.update(created.id, { focused: true }).catch(() => {});
    }, 200);
  }
  return { success: true, windowId: created?.id || null };
}

async function savePopoutWindowBounds(win) {
  if (
    !win ||
    (win.state && win.state !== 'normal') ||
    !chrome.storage?.local ||
    !Number.isFinite(win.width) ||
    !Number.isFinite(win.height) ||
    win.width < 200 ||
    win.height < 140
  ) {
    return;
  }
  const hasValidCoords =
    Number.isFinite(win.left) &&
    Number.isFinite(win.top) &&
    win.left > -10000 &&
    win.top > -10000 &&
    win.left < 10000 &&
    win.top < 10000;
  await chrome.storage.local
    .set({
      popoutBounds: {
        width: Math.round(win.width),
        height: Math.round(win.height),
        left: hasValidCoords ? Math.round(win.left) : null,
        top: hasValidCoords ? Math.round(win.top) : null
      }
    })
    .catch(() => {});
}

/**
 * Close the standalone popout window and return to the toolbar flyout popup.
 */
async function dockPopoutToFlyout(senderWindowId = null) {
  const targetWin = await findBestNormalWindowForPopup().catch(() => null);
  if (!targetWin) {
    return {
      success: false,
      reopenedFlyout: false,
      error: 'No visible browser window available to dock into'
    };
  }

  const existing = await findExistingPopoutWindow();
  const targetPopoutId = existing?.id || (Number.isInteger(senderWindowId) ? senderWindowId : null);
  if (existing) {
    await savePopoutWindowBounds(existing);
  }
  const reopenedFlyout = await openToolbarPopupInBestWindow().catch(() => false);
  if (reopenedFlyout && targetPopoutId) {
    await chrome.windows.remove(targetPopoutId).catch(() => {});
  }
  return { success: reopenedFlyout, reopenedFlyout };
}

/**
 * Toggle the standalone popout window: restore if minimized, close if open, create if absent.
 */
async function togglePopoutWindow() {
  try {
    const existing = await findExistingPopoutWindow();
    if (existing) {
      if (existing.state === 'minimized') {
        await chrome.windows.update(existing.id, { state: 'normal', focused: true });
        return;
      }
      await savePopoutWindowBounds(existing);
      await chrome.windows.remove(existing.id);
      return;
    }
    await openOrFocusPopoutWindow();
  } catch (err) {
    console.warn('[Playkeys Background] Failed to toggle popout window:', err);
  }
}

/**
 * Global Keyboard Shortcuts Router (chrome.commands)
 */
chrome.commands.onCommand.addListener(async (command) => {
  switch (command) {
    case 'play_pause':
      await dispatchPlayerAction('playPause');
      break;
    case 'next_track':
      await dispatchPlayerAction('next');
      break;
    case 'prev_track':
      await dispatchPlayerAction('previous');
      break;
    case 'stop_playback':
      immediateIdleUntil = Date.now() + 1200;
      await dispatchPlayerAction('stop');
      break;
    case 'volume_up': {
      const { volumeStepPercent } = await getShortcutSteps();
      await dispatchPlayerAction('volumeUp', volumeStepPercent / 100);
      break;
    }
    case 'volume_down': {
      const { volumeStepPercent } = await getShortcutSteps();
      await dispatchPlayerAction('volumeDown', volumeStepPercent / 100);
      break;
    }
    case 'toggle_mute':
      await dispatchPlayerAction('toggleMute');
      break;
    case 'seek_forward': {
      const { seekStepSeconds } = await getShortcutSteps();
      await dispatchPlayerAction('seekBy', seekStepSeconds);
      break;
    }
    case 'seek_backward': {
      const { seekStepSeconds } = await getShortcutSteps();
      await dispatchPlayerAction('seekBy', -seekStepSeconds);
      break;
    }
    case 'toggle_popup':
      await toggleToolbarPopup();
      break;
    case 'toggle_popout':
      await togglePopoutWindow();
      break;
    default:
      console.warn('[Playkeys Background] Unknown command:', command);
  }
});

/**
 * Allow internal control messages only from extension pages (flyout popup, popout window, options tab),
 * rejecting messages sent by content scripts inside web pages.
 */
function isExtensionPageSender(sender) {
  if (!sender || sender.id !== chrome.runtime.id) return false;
  const extBaseUrl = chrome.runtime.getURL('');
  if (sender.tab?.url && !sender.tab.url.startsWith(extBaseUrl)) {
    return false;
  }
  if (typeof sender.url === 'string') {
    return sender.url.startsWith(extBaseUrl);
  }
  return !sender.tab;
}

function notifyExtensionViewsTabsChanged() {
  if (!chrome.runtime?.sendMessage) return;
  try {
    Promise.resolve(chrome.runtime.sendMessage({ type: 'PLEX_TABS_CHANGED' })).catch(() => {});
  } catch {
    // Ignore when no extension UI views are open
  }
}

/**
 * Message Listener: Synchronize state updates, handle popup & options requests
 */
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || !message.type) return;

  const tabId = sender.tab ? sender.tab.id : null;

  switch (message.type) {
    case 'VERIFY_PLEX_TAB': {
      if (sender.id && sender.id !== chrome.runtime.id) return;
      if (sender.frameId && sender.frameId !== 0) {
        sendResponse({ authorized: false });
        return;
      }
      (async () => {
        const tabUrl = sender.tab?.url || '';
        const authorized = await isConfiguredPlexUrl(tabUrl);
        sendResponse({ authorized });
      })();
      return true;
    }

    case 'PLEX_STATE_UPDATE': {
      if (sender.id && sender.id !== chrome.runtime.id) return;
      if (sender.frameId && sender.frameId !== 0) return;
      const sanitizedState = sanitizeIncomingPlayerState(message.state);
      if (!sanitizedState) {
        sendResponse({ received: false, ignored: true });
        return;
      }
      (async () => {
        await ensureSessionLoaded();
        const tabUrl = sender.tab?.url || '';
        if (tabId && (await isConfiguredPlexUrl(tabUrl))) {
          const prev = tabStates.get(tabId);
          tabStates.set(tabId, sanitizedState);
          const anotherTabPlaying = Array.from(tabStates.entries()).some(
            ([id, st]) => id !== tabId && st?.isPlaying
          );
          const hasDifferentPin = Boolean(pinnedPlexTabId && pinnedPlexTabId !== tabId);
          const prevActive = lastActivePlexTabId;
          const prevActiveHasMedia = Boolean(prevActive && tabStates.get(prevActive)?.hasMedia);
          if (
            (!hasDifferentPin &&
              (sanitizedState.isPlaying ||
                (!anotherTabPlaying && (sanitizedState.hasMedia || !prevActiveHasMedia)))) ||
            (hasDifferentPin && !lastActivePlexTabId)
          ) {
            lastActivePlexTabId = tabId;
          }

          const changed = prevActive !== lastActivePlexTabId || !isMeaningfullySameState(prev, sanitizedState);
          if (changed) {
            await persistSessionState();
            await refreshGlobalBadge();
          }
          sendResponse({ received: true });
        } else {
          sendResponse({ received: false, ignored: true });
        }
      })();
      return true;
    }

    case 'PLEX_TAB_CLOSING': {
      if (sender.id && sender.id !== chrome.runtime.id) return;
      if (sender.frameId && sender.frameId !== 0) return;
      (async () => {
        await ensureSessionLoaded();
        const tabUrl = sender.tab?.url || '';
        if (tabId && (!tabUrl || (await isConfiguredPlexUrl(tabUrl)) || tabStates.has(tabId))) {
          // Preserve pinnedPlexTabId across page reloads; tabs.onRemoved / non-Plex navigation clears it
          const changed = clearTabState(tabId, { clearPinned: false });
          if (changed) {
            await persistSessionState();
            await refreshGlobalBadge();
            notifyExtensionViewsTabsChanged();
          }
        }
        sendResponse({ received: true });
      })();
      return true;
    }

    case 'GET_ACTIVE_PLEX_TAB': {
      if (!isExtensionPageSender(sender)) return;
      (async () => {
        try {
          const allTabs = await chrome.tabs.query({});
          const tab = await discoverBestPlexTab(allTabs);
          if (!tab) {
            const [config, focusedWinId] = await Promise.all([
              getServerRoutingConfig(),
              getLastFocusedNormalWindowId()
            ]);
            const unconfiguredCandidates = allTabs.filter(
              (t) =>
                t.url &&
                !t.discarded &&
                isLikelyUnconfiguredPlexUrl(t.url, t.title || '') &&
                !isConfiguredPlexUrlWithConfig(t.url, config) &&
                !isKnownDisabledPlexUrlWithConfig(t.url, config)
            );
            const unconfiguredPlexTab =
              (focusedWinId
                ? unconfiguredCandidates.find((t) => t.active && t.windowId === focusedWinId)
                : null) ||
              unconfiguredCandidates.find((t) => t.active) ||
              unconfiguredCandidates[0] ||
              null;

            sendResponse({
              tab: null,
              state: null,
              plexTabs: [],
              pinnedTabId: pinnedPlexTabId,
              unconfiguredTab: unconfiguredPlexTab
                ? { id: unconfiguredPlexTab.id, url: unconfiguredPlexTab.url }
                : null
            });
            return;
          }

          let state = tabStates.get(tab.id) || null;
          const hadCachedState = Boolean(state);
          if (
            message.forceFresh ||
            !state ||
            (state.isPlaying && Date.now() - (state.timestamp || 0) > 400)
          ) {
            try {
              const freshState = sanitizeIncomingPlayerState(
                await chrome.tabs.sendMessage(tab.id, { action: 'getState' })
              );
              if (freshState) {
                state = freshState;
                tabStates.set(tab.id, freshState);
                if (!hadCachedState) {
                  await persistSessionState();
                }
              }
            } catch {
              // Script initializing
            }
          }

          const plexTabs = await listOpenPlexTabs(allTabs);
          sendResponse({
            tab: { id: tab.id, title: tab.title, url: tab.url },
            state,
            plexTabs,
            pinnedTabId: pinnedPlexTabId
          });
        } catch (err) {
          console.warn('[Playkeys Background] GET_ACTIVE_PLEX_TAB error:', err);
          sendResponse({
            tab: null,
            state: null,
            plexTabs: [],
            pinnedTabId: pinnedPlexTabId
          });
        }
      })();
      return true;
    }

    case 'SET_PINNED_PLEX_TAB': {
      if (!isExtensionPageSender(sender)) return;
      (async () => {
        await ensureSessionLoaded();
        const nextId = Number.isInteger(message.tabId) ? message.tabId : null;
        if (nextId !== null) {
          const valid = await getValidPlexTab(nextId);
          if (!valid) {
            sendResponse({ success: false, error: 'Tab not found' });
            return;
          }
          pinnedPlexTabId = nextId;
          lastActivePlexTabId = nextId;
        } else {
          pinnedPlexTabId = null;
        }
        await persistSessionState();
        await refreshGlobalBadge();
        sendResponse({ success: true, pinnedTabId: pinnedPlexTabId });
      })();
      return true;
    }

    case 'EXECUTE_PLAYER_ACTION': {
      if (!isExtensionPageSender(sender)) return;
      (async () => {
        const targetTabId = Number.isInteger(message.tabId) ? message.tabId : null;
        const result = await dispatchPlayerAction(message.action, message.value, { targetTabId });
        sendResponse(result);
      })();
      return true;
    }

    case 'FOCUS_PLEX_TAB': {
      if (!isExtensionPageSender(sender)) return;
      (async () => {
        let targetTabId = null;
        if (Number.isInteger(message.tabId)) {
          const valid = await getValidPlexTab(message.tabId);
          targetTabId = valid ? valid.id : null;
        } else {
          targetTabId = (await discoverBestPlexTab())?.id || null;
        }
        if (targetTabId) {
          const ok = await focusTab(targetTabId, {
            preserveWindowOrder: Boolean(message.preserveWindowOrder)
          });
          sendResponse({ success: ok });
        } else {
          sendResponse({ success: false, error: 'No tab found' });
        }
      })();
      return true;
    }

    case 'SAVE_POPOUT_HANDOFF': {
      if (!isExtensionPageSender(sender)) return;
      const target = message.target === 'flyout' ? 'flyout' : 'popout';
      inMemoryPopoutHandoff = message.snapshot && typeof message.snapshot === 'object'
        ? { target, snapshot: message.snapshot, timestamp: Date.now() }
        : null;
      sendResponse({ success: true });
      return;
    }

    case 'TAKE_POPOUT_HANDOFF': {
      if (!isExtensionPageSender(sender)) return;
      const target = message.target === 'flyout' ? 'flyout' : 'popout';
      if (
        inMemoryPopoutHandoff &&
        Date.now() - inMemoryPopoutHandoff.timestamp > POPOUT_HANDOFF_TTL_MS
      ) {
        inMemoryPopoutHandoff = null;
      }
      if (inMemoryPopoutHandoff && inMemoryPopoutHandoff.target === target) {
        const snapshot = inMemoryPopoutHandoff.snapshot;
        inMemoryPopoutHandoff = null;
        sendResponse({ snapshot });
        return;
      }
      sendResponse({ snapshot: null });
      return;
    }

    case 'CLEAR_POPOUT_HANDOFF': {
      if (!isExtensionPageSender(sender)) return;
      inMemoryPopoutHandoff = null;
      sendResponse({ success: true });
      return;
    }

    case 'CLEAR_PENDING_QUICK_CONNECT': {
      if (!isExtensionPageSender(sender)) return;
      chrome.storage?.session?.remove?.('pendingQuickConnectServer')?.catch?.(() => {});
      sendResponse({ success: true });
      return;
    }

    case 'OPEN_POPOUT_WINDOW': {
      if (!isExtensionPageSender(sender)) return;
      (async () => {
        try {
          const result = await openOrFocusPopoutWindow({
            width: message.width,
            height: message.height
          });
          sendResponse(result);
        } catch (err) {
          console.warn('[Playkeys Background] Failed to open popout window:', err);
          sendResponse({ success: false, error: err.message });
        }
      })();
      return true;
    }

    case 'DOCK_POPOUT_TO_FLYOUT': {
      if (!isExtensionPageSender(sender)) return;
      (async () => {
        try {
          const result = await dockPopoutToFlyout(sender?.tab?.windowId ?? null);
          sendResponse(result);
        } catch (err) {
          console.warn('[Playkeys Background] Failed to dock popout window to flyout:', err);
          sendResponse({ success: false, error: err.message });
        }
      })();
      return true;
    }

    case 'SYNC_CUSTOM_ORIGINS': {
      if (!isExtensionPageSender(sender)) return;
      (async () => {
        await syncCustomOriginsAndTabs();
        sendResponse({ success: true });
      })();
      return true;
    }
  }
});

/**
 * Register dynamic MAIN and ISOLATED content scripts for granted custom origins (serialized)
 */
function updateDynamicContentScripts() {
  dynamicScriptsQueue = dynamicScriptsQueue
    .then(async () => {
      const customOrigins = await getGrantedCustomOrigins();
      if (!chrome.scripting || !chrome.scripting.registerContentScripts) {
        return;
      }

      try {
        const idsToCheck = [DYNAMIC_SCRIPT_MAIN_ID, DYNAMIC_SCRIPT_ISOLATED_ID, LEGACY_DYNAMIC_SCRIPT_ID];
        const existing = (await chrome.scripting.getRegisteredContentScripts({ ids: idsToCheck })) || [];
        const hasLegacy = existing.some((item) => item.id === LEGACY_DYNAMIC_SCRIPT_ID);
        if (hasLegacy) {
          await chrome.scripting.unregisterContentScripts({ ids: [LEGACY_DYNAMIC_SCRIPT_ID] });
        }

        const existingMain = existing.find((item) => item.id === DYNAMIC_SCRIPT_MAIN_ID);
        const existingIso = existing.find((item) => item.id === DYNAMIC_SCRIPT_ISOLATED_ID);
        const sortedDesired = [...customOrigins].sort();
        const sameMatches = (entry) => {
          if (!entry || !Array.isArray(entry.matches)) return false;
          const sortedExisting = [...entry.matches].sort();
          return (
            sortedExisting.length === sortedDesired.length &&
            sortedExisting.every((m, idx) => m === sortedDesired[idx])
          );
        };

        if (customOrigins.length === 0) {
          const toRemove = existing
            .filter((item) => item.id !== LEGACY_DYNAMIC_SCRIPT_ID)
            .map((item) => item.id);
          if (toRemove.length > 0) {
            await chrome.scripting.unregisterContentScripts({ ids: toRemove });
          }
          return;
        }

        if (existingMain && existingIso) {
          if (sameMatches(existingMain) && sameMatches(existingIso)) {
            return;
          }
          if (typeof chrome.scripting.updateContentScripts === 'function') {
            await chrome.scripting.updateContentScripts([
              {
                id: DYNAMIC_SCRIPT_MAIN_ID,
                matches: customOrigins,
                js: ['content/main-bridge.js'],
                world: 'MAIN',
                runAt: 'document_start'
              },
              {
                id: DYNAMIC_SCRIPT_ISOLATED_ID,
                matches: customOrigins,
                js: ['content/content.js'],
                world: 'ISOLATED',
                runAt: 'document_idle'
              }
            ]);
            console.log('[Playkeys Background] Dynamic origins updated:', customOrigins);
            return;
          }
        }

        const toUnregister = existing
          .filter((item) => item.id !== LEGACY_DYNAMIC_SCRIPT_ID)
          .map((item) => item.id);
        if (toUnregister.length > 0) {
          await chrome.scripting.unregisterContentScripts({ ids: toUnregister });
        }
        await chrome.scripting.registerContentScripts([
          {
            id: DYNAMIC_SCRIPT_MAIN_ID,
            matches: customOrigins,
            js: ['content/main-bridge.js'],
            world: 'MAIN',
            runAt: 'document_start'
          },
          {
            id: DYNAMIC_SCRIPT_ISOLATED_ID,
            matches: customOrigins,
            js: ['content/content.js'],
            world: 'ISOLATED',
            runAt: 'document_idle'
          }
        ]);
        console.log('[Playkeys Background] Dynamic origins registered:', customOrigins);
      } catch (err) {
        console.warn('[Playkeys Background] Dynamic script registration notice:', err);
      }
    })
    .catch((err) => {
      console.warn('[Playkeys Background] Dynamic script queue notice:', err);
    });

  return dynamicScriptsQueue;
}

async function handleFocusedPlexTab(tabId) {
  if (!tabId) return;
  await ensureSessionLoaded();
  const tab = await getValidPlexTab(tabId);
  if (!tab) return;
  const hasDifferentPin = Boolean(pinnedPlexTabId && pinnedPlexTabId !== tabId);
  if (!hasDifferentPin && lastActivePlexTabId !== tabId) {
    lastActivePlexTabId = tabId;
    await persistSessionState();
    const anotherTabPlaying = Array.from(tabStates.entries()).some(
      ([id, st]) => id !== tabId && st?.isPlaying
    );
    if (!anotherTabPlaying) {
      await refreshGlobalBadge();
    }
  }
}

/**
 * Tab cleanup and navigation listeners
 */
chrome.tabs.onRemoved.addListener(async (tabId) => {
  await ensureSessionLoaded();
  if (clearTabState(tabId, { clearPinned: true })) {
    await persistSessionState();
    await refreshGlobalBadge({ immediateIdle: true });
    notifyExtensionViewsTabsChanged();
  }
});

chrome.tabs.onActivated?.addListener(({ tabId }) => {
  handleFocusedPlexTab(tabId);
});

chrome.windows?.onFocusChanged?.addListener(async (windowId) => {
  if (!windowId || windowId === chrome.windows.WINDOW_ID_NONE) return;
  try {
    const [activeTab] = await chrome.tabs.query({ active: true, windowId });
    if (activeTab?.id) {
      await handleFocusedPlexTab(activeTab.id);
    }
  } catch {
    // Ignore focus query errors
  }
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  if (!changeInfo.url && changeInfo.status !== 'complete' && changeInfo.discarded !== true) return;

  if (changeInfo.discarded === true) {
    await ensureSessionLoaded();
    if (clearTabState(tabId, { clearPinned: true })) {
      await persistSessionState();
      await refreshGlobalBadge({ immediateIdle: true });
      notifyExtensionViewsTabsChanged();
    }
    return;
  }

  if (changeInfo.url) {
    await ensureSessionLoaded();
    const isPlex = /^https?:\/\//i.test(changeInfo.url) && (await isConfiguredPlexUrl(changeInfo.url));
    if (!isPlex && clearTabState(tabId, { clearPinned: true })) {
      await persistSessionState();
      await refreshGlobalBadge();
      notifyExtensionViewsTabsChanged();
    }
  }

  if (changeInfo.status === 'complete' && tab?.url && !tab.discarded && /^https?:\/\//i.test(tab.url)) {
    if (await isConfiguredPlexUrl(tab.url)) {
      await ensureSessionLoaded();
      const wasTracked = tabStates.has(tabId);
      const state = sanitizeIncomingPlayerState(await ensureScriptsInjected(tabId));
      if (state) {
        const prev = tabStates.get(tabId);
        tabStates.set(tabId, state);
        if (!wasTracked || !isMeaningfullySameState(prev, state)) {
          await persistSessionState();
          await refreshGlobalBadge();
        }
      }
      if (!wasTracked) {
        notifyExtensionViewsTabsChanged();
      }
    }
  }
});

async function migrateStoredSyncPrefs() {
  try {
    const data = await chrome.storage.sync.get(EXPORT_PREF_DEFAULTS);
    const patch = findLegacySyncMigrations(data);
    if (patch) {
      await chrome.storage.sync.set(patch);
    }
  } catch (err) {
    console.warn('[Playkeys Background] Prefs migration skipped:', err);
  }
}

// Initialization on install / browser startup
chrome.runtime.onInstalled.addListener(async () => {
  console.log('[Playkeys Background] Installed / Updated');
  await migrateStoredSyncPrefs();
  await ensureSessionLoaded();
  let pruned = false;
  const idsToValidate = new Set(tabStates.keys());
  if (lastActivePlexTabId !== null) idsToValidate.add(lastActivePlexTabId);
  if (pinnedPlexTabId !== null) idsToValidate.add(pinnedPlexTabId);
  for (const tabId of idsToValidate) {
    const valid = await getValidPlexTab(tabId);
    if (!valid) pruned = true;
  }
  if (pruned) await persistSessionState();
  await updateDynamicContentScripts();
  await injectIntoAllOpenPlexTabs();
  await refreshGlobalBadge();
});

chrome.runtime.onStartup.addListener(async () => {
  await updateDynamicContentScripts();
  await injectIntoAllOpenPlexTabs();
  await refreshGlobalBadge();
});
