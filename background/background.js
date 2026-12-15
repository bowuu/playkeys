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
const injectingTabs = new Map();

// Cached preferences & toolbar state signature
let toolbarIndicatorStyle = null; // 'icon' | 'badge' | 'off'
let cachedSeekStepSeconds = null;
let cachedVolumeStepPercent = null;
let lastToolbarSignature = '';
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
    } catch (err) {
      console.warn('[Playkeys Background] Session load error:', err);
    } finally {
      sessionLoaded = true;
      sessionLoadPromise = null;
    }
  })();

  return sessionLoadPromise;
}

/**
 * Persist session state to chrome.storage.session
 */
async function persistSessionState() {
  try {
    if (!chrome.storage.session) return;
    const serialized = {};
    for (const [tabId, state] of tabStates.entries()) {
      serialized[String(tabId)] = state;
    }
    await chrome.storage.session.set({
      sessionTabStates: serialized,
      lastActivePlexTabId,
      pinnedPlexTabId
    });
  } catch (err) {
    console.warn('[Playkeys Background] Session persist error:', err);
  }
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

function invalidateCustomOriginsCache() {
  cachedCustomOrigins = null;
  cachedCustomServers = null;
  cachedAllGrantedServers = null;
  cachedBuiltinServerEnabled = null;
  routingConfigPromise = null;
}

async function getBuiltinServerEnabled() {
  if (cachedBuiltinServerEnabled !== null) return cachedBuiltinServerEnabled;
  try {
    const data = await chrome.storage.sync.get({ builtinServerEnabled: true });
    cachedBuiltinServerEnabled = data.builtinServerEnabled !== false;
  } catch {
    cachedBuiltinServerEnabled = true;
  }
  return cachedBuiltinServerEnabled;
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
      invalidateCustomOriginsCache();
    }
    if (changes.toolbarIndicatorStyle) {
      toolbarIndicatorStyle = normalizeIndicatorStyle(changes.toolbarIndicatorStyle.newValue);
      lastToolbarSignature = '';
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

async function syncCustomOriginsAndTabs() {
  await ensureSessionLoaded();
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
        if (clearTabState(t.id, { clearPinned: true })) {
          stateChanged = true;
        }
        chrome.tabs.sendMessage(t.id, { action: 'disableIfUnauthorized' }).catch(() => {});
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

if (chrome.permissions?.onAdded) {
  chrome.permissions.onAdded.addListener(async (permissions) => {
    invalidateCustomOriginsCache();
    const addedOrigins = Array.isArray(permissions?.origins) ? permissions.origins : [];
    if (addedOrigins.length === 0 || !chrome.storage?.session) return;

    try {
      const stored = await chrome.storage.session.get({ pendingQuickConnectServer: null });
      const pending = stored?.pendingQuickConnectServer;
      if (!pending || !pending.pattern) return;
      if (Date.now() - (Number(pending.timestamp) || 0) > 120000) {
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
  chrome.permissions.onRemoved.addListener(invalidateCustomOriginsCache);
}

/**
 * Get all configured custom servers whose runtime host permissions are currently granted (including disabled)
 */
async function getAllGrantedCustomServers() {
  if (cachedAllGrantedServers !== null) return cachedAllGrantedServers;

  try {
    const data = await chrome.storage.sync.get({ customServers: [], customOrigins: [] });
    const servers = Array.isArray(data.customServers) ? data.customServers : [];
    const origins = Array.isArray(data.customOrigins) ? data.customOrigins : [];

    // Backfill patterns from customOrigins if any legacy entry lacks a customServers record
    const serverList = backfillLegacyServers(servers, origins);

    const permMap = await getPatternPermissionMap(serverList);
    const granted = serverList.filter((srv) => srv?.pattern && permMap.get(srv.pattern));
    cachedAllGrantedServers = granted;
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
  const allGranted = await getAllGrantedCustomServers();
  cachedCustomServers = allGranted.filter((srv) => srv.enabled !== false);
  return cachedCustomServers;
}

/**
 * Get configured and enabled custom origins whose runtime host permissions are currently granted
 */
async function getGrantedCustomOrigins() {
  if (cachedCustomOrigins !== null) return cachedCustomOrigins;

  const grantedServers = await getGrantedCustomServers();
  cachedCustomOrigins = Array.from(new Set(grantedServers.map((s) => s.pattern)));
  return cachedCustomOrigins;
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

  routingConfigPromise = (async () => {
    const [builtinEnabled, allGrantedServers] = await Promise.all([
      getBuiltinServerEnabled(),
      getAllGrantedCustomServers()
    ]);
    const enabledCustomServers = allGrantedServers.filter((srv) => srv.enabled !== false);
    cachedCustomServers = enabledCustomServers;
    return { builtinEnabled, enabledCustomServers, allGrantedServers };
  })().finally(() => {
    routingConfigPromise = null;
  });

  return routingConfigPromise;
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
 * Commit toolbar state icon (or optional legacy corner badge) with deduplication
 */
async function commitToolbarIndicator(style, visualState, title) {
  const signature = `${style}|${visualState}|${title}`;
  if (signature === lastToolbarSignature) return;
  lastToolbarSignature = signature;
  lastRenderedVisualState = visualState;

  if (style === 'icon') {
    await chrome.action.setBadgeText({ text: '' });
    await chrome.action.setIcon({ path: STATE_ICONS[visualState] });
    await chrome.action.setTitle({ title });
    return;
  }

  if (style === 'off') {
    await chrome.action.setBadgeText({ text: '' });
    await chrome.action.setIcon({ path: STATE_ICONS.idle });
    await chrome.action.setTitle({ title });
    return;
  }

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
  await chrome.action.setTitle({ title });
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

  // Priority 1: Playing tab
  for (const tabId of orderedIds) {
    const state = tabStates.get(tabId);
    if (state?.isPlaying) {
      const tab = await getValidPlexTab(tabId);
      if (tab) return tab;
    }
  }

  // Priority 2: Paused tab with active media
  for (const tabId of orderedIds) {
    const state = tabStates.get(tabId);
    if (state?.hasMedia && !state?.isEnded) {
      const tab = await getValidPlexTab(tabId);
      if (tab) return tab;
    }
  }

  // Priority 3: Last active Plex tab
  if (lastActivePlexTabId) {
    const tab = await getValidPlexTab(lastActivePlexTabId);
    if (tab) return tab;
  }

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
      if (isConfiguredPlexUrlWithConfig(tab.url, config)) {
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
      await Promise.allSettled(targets.map((tab) => ensureScriptsInjected(tab.id)));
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
        const existingState = await ensureScriptsInjected(tab.id);
        if (existingState) {
          tabStates.set(tab.id, existingState);
          anyUpdated = true;
          return;
        }
        try {
          const state = await chrome.tabs.sendMessage(tab.id, { action: 'getState' });
          if (state) {
            tabStates.set(tab.id, state);
            anyUpdated = true;
          }
        } catch {
          // Ignore unready tab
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

  await Promise.allSettled(
    playingOthers.map(async (otherId) => {
      await sendTabAction(otherId, 'pause');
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

  return true;
}

/**
 * Send an action command to the active (or targeted) Plex tab
 */
async function dispatchPlayerAction(actionName, value = null, { targetTabId = null } = {}) {
  await ensureSessionLoaded();
  const tab = Number.isInteger(targetTabId)
    ? (await getValidPlexTab(targetTabId)) || (await discoverBestPlexTab())
    : await discoverBestPlexTab();

  if (!tab) {
    console.log('[Playkeys Background] No active Plex tab found for command:', actionName);
    return { success: false, error: 'No Plex tab found' };
  }

  if (Number.isInteger(targetTabId)) {
    lastActivePlexTabId = tab.id;
  }

  let effectiveAction = actionName;
  let willStartPlayback = actionName === 'play' || actionName === 'playQueueItem';

  if (actionName === 'playPause') {
    const fresh = await sendTabAction(tab.id, 'getState');
    const state = fresh && typeof fresh.isPlaying === 'boolean' ? fresh : tabStates.get(tab.id);
    if (fresh && typeof fresh.isPlaying === 'boolean') {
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
    lastActivePlexTabId = tab.id;
    if (pausedOthers) {
      await new Promise((r) => setTimeout(r, 80));
      lastActivePlexTabId = tab.id;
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
    await persistSessionState();
    await refreshGlobalBadge({ immediateIdle: true });
  } else if ((willStartPlayback && result?.success !== false) || pausedOthers) {
    if (willStartPlayback && result?.success !== false) {
      const updated = await sendTabAction(tab.id, 'getState');
      if (updated && typeof updated.isPlaying === 'boolean') {
        tabStates.set(tab.id, updated);
      }
      lastActivePlexTabId = tab.id;
    }
    await persistSessionState();
    await refreshGlobalBadge();
  }

  return result;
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
  const popups = await chrome.windows.getAll({ populate: true, windowTypes: ['popup'] });
  return popups.find((w) => w.tabs && w.tabs.some((t) => t.url === popoutUrl)) || null;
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
  if (Number.isInteger(savedBounds?.left) && Number.isInteger(savedBounds?.top)) {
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
    !chrome.storage?.local ||
    !Number.isFinite(win.width) ||
    !Number.isFinite(win.height) ||
    win.width < 200 ||
    win.height < 140
  ) {
    return;
  }
  await chrome.storage.local
    .set({
      popoutBounds: {
        width: Math.round(win.width),
        height: Math.round(win.height),
        left: Number.isFinite(win.left) ? Math.round(win.left) : null,
        top: Number.isFinite(win.top) ? Math.round(win.top) : null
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
  if (targetPopoutId) {
    await chrome.windows.remove(targetPopoutId).catch(() => {});
  }
  const reopenedFlyout = await openToolbarPopupInBestWindow().catch(() => false);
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
      await refreshGlobalBadge({ immediateIdle: true });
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
      (async () => {
        const tabUrl = sender.tab?.url || '';
        const authorized = await isConfiguredPlexUrl(tabUrl);
        sendResponse({ authorized });
      })();
      return true;
    }

    case 'PLEX_STATE_UPDATE': {
      (async () => {
        await ensureSessionLoaded();
        const tabUrl = sender.tab?.url || '';
        if (tabId && (await isConfiguredPlexUrl(tabUrl))) {
          tabStates.set(tabId, message.state);
          const anotherTabPlaying = Array.from(tabStates.entries()).some(
            ([id, st]) => id !== tabId && st?.isPlaying
          );
          const hasDifferentPin = Boolean(pinnedPlexTabId && pinnedPlexTabId !== tabId);
          if (
            (!hasDifferentPin &&
              (message.state?.isPlaying || message.state?.hasMedia || !anotherTabPlaying)) ||
            (hasDifferentPin && !lastActivePlexTabId)
          ) {
            lastActivePlexTabId = tabId;
          }

          await persistSessionState();
          await refreshGlobalBadge();
          sendResponse({ received: true });
        } else {
          sendResponse({ received: false, ignored: true });
        }
      })();
      return true;
    }

    case 'PLEX_TAB_CLOSING': {
      (async () => {
        await ensureSessionLoaded();
        if (tabId) {
          // Preserve pinnedPlexTabId across page reloads; tabs.onRemoved / non-Plex navigation clears it
          const changed = clearTabState(tabId, { clearPinned: false });
          await persistSessionState();
          await refreshGlobalBadge();
          if (changed) notifyExtensionViewsTabsChanged();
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
              const freshState = await chrome.tabs.sendMessage(tab.id, { action: 'getState' });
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
        const targetTabId = message.tabId || (await discoverBestPlexTab())?.id;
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
        const existing = await chrome.scripting.getRegisteredContentScripts({ ids: idsToCheck });
        if (existing && existing.length > 0) {
          await chrome.scripting.unregisterContentScripts({
            ids: existing.map((item) => item.id)
          });
        }

        if (customOrigins.length > 0) {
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
        }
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
      const state = await ensureScriptsInjected(tabId);
      if (state && !wasTracked) {
        tabStates.set(tabId, state);
        await persistSessionState();
        await refreshGlobalBadge();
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
  await updateDynamicContentScripts();
  await injectIntoAllOpenPlexTabs();
  await refreshGlobalBadge();
});

chrome.runtime.onStartup.addListener(async () => {
  await updateDynamicContentScripts();
  await injectIntoAllOpenPlexTabs();
  await refreshGlobalBadge();
});
