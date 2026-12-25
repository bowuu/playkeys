/**
 * Playkeys - Shared Preferences Schema, Validation, Export & Migration
 * Centralizes storage defaults, legacy alias migrations, and backup JSON parsing.
 */

import {
  DEFAULT_ACCENT_ID,
  DEFAULT_BACKGROUND_ID,
  DEFAULT_CUSTOM_HEX,
  VALID_ACCENT_IDS,
  VALID_BACKGROUND_IDS,
  VALID_THEME_IDS,
  normalizeBackgroundStyle,
  normalizeHex
} from './accents.js';
import {
  DEFAULT_POPUP_SHORTCUTS,
  DEFAULT_SEEK_STEP,
  DEFAULT_VOLUME_STEP,
  SEEK_STEP_OPTIONS,
  VOLUME_STEP_OPTIONS,
  resolvePopupShortcuts,
  resolveStepOption
} from './shortcuts.js';
import {
  MAX_CUSTOM_SERVERS,
  MAX_SYNC_ITEM_BYTES,
  backfillLegacyServers,
  estimateSyncItemBytes,
  getUrlOriginSafe,
  isValidServerId,
  normalizeServerCustomName,
  normalizeServerInput,
  stripUrlCredentialsAndQuery
} from './servers.js';

export const SETTINGS_SCHEMA_VERSION = 2;
export const DEFAULT_THEME_ID = 'dark';
export const DEFAULT_RATING_MODE = 'half_stars';
export const DEFAULT_PROGRESS_STYLE = 'wave';
export const DEFAULT_INDICATOR_STYLE = 'icon';
export const DEFAULT_HIGHLIGHT_UNKNOWN_TRACKS = false;

export const VALID_THEMES = VALID_THEME_IDS;
export const VALID_BACKGROUNDS = VALID_BACKGROUND_IDS;
export const VALID_RATING_MODES = new Set(['half_stars', 'whole_stars', 'thumbs', 'off']);
export const VALID_PROGRESS_STYLES = new Set(['wave', 'flat', 'dot', 'minimal']);
export const VALID_INDICATOR_STYLES = new Set(['icon', 'badge', 'off']);

// Map retired preference values -> current values (null-prototype to avoid prototype lookup hits)
const LEGACY_VALUE_ALIASES = Object.assign(Object.create(null), {
  popupBackground: Object.assign(Object.create(null), { aura: 'blur' }),
  progressBarStyle: Object.assign(Object.create(null), { squiggle: 'wave' })
});

export const EXPORT_PREF_DEFAULTS = Object.freeze({
  popupTheme: DEFAULT_THEME_ID,
  accentColor: DEFAULT_ACCENT_ID,
  customAccentHex: DEFAULT_CUSTOM_HEX,
  popupBackground: DEFAULT_BACKGROUND_ID,
  ratingMode: DEFAULT_RATING_MODE,
  progressBarStyle: DEFAULT_PROGRESS_STYLE,
  toolbarIndicatorStyle: DEFAULT_INDICATOR_STYLE,
  highlightUnknownTracks: DEFAULT_HIGHLIGHT_UNKNOWN_TRACKS,
  popupShortcuts: DEFAULT_POPUP_SHORTCUTS,
  seekStepSeconds: DEFAULT_SEEK_STEP,
  volumeStepPercent: DEFAULT_VOLUME_STEP,
  customServers: [],
  builtinServerEnabled: true,
  builtinServerName: '',
  defaultLaunchServerId: 'builtin'
});

export function normalizeThemeStyle(raw) {
  return VALID_THEMES.has(raw) ? raw : DEFAULT_THEME_ID;
}

export { normalizeBackgroundStyle };

export function normalizeRatingMode(raw) {
  return VALID_RATING_MODES.has(raw) ? raw : DEFAULT_RATING_MODE;
}

export function normalizeProgressStyle(raw) {
  const mapped = LEGACY_VALUE_ALIASES.progressBarStyle[raw] || raw;
  return VALID_PROGRESS_STYLES.has(mapped) ? mapped : DEFAULT_PROGRESS_STYLE;
}

export function normalizeIndicatorStyle(raw) {
  return VALID_INDICATOR_STYLES.has(raw) ? raw : DEFAULT_INDICATOR_STYLE;
}

/**
 * Normalize all UI/behavioral preference values read from storage.sync.
 * Transparently upgrades legacy enum values (e.g. 'aura' -> 'blur', 'squiggle' -> 'wave').
 */
export function resolveStoredPrefs(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const mappedBg = LEGACY_VALUE_ALIASES.popupBackground[src.popupBackground] || src.popupBackground;
  const mappedProgress = LEGACY_VALUE_ALIASES.progressBarStyle[src.progressBarStyle] || src.progressBarStyle;

  return {
    popupTheme: VALID_THEMES.has(src.popupTheme) ? src.popupTheme : DEFAULT_THEME_ID,
    accentColor: VALID_ACCENT_IDS.has(src.accentColor) ? src.accentColor : DEFAULT_ACCENT_ID,
    customAccentHex: normalizeHex(src.customAccentHex, DEFAULT_CUSTOM_HEX),
    popupBackground: VALID_BACKGROUNDS.has(mappedBg) ? mappedBg : DEFAULT_BACKGROUND_ID,
    ratingMode: VALID_RATING_MODES.has(src.ratingMode) ? src.ratingMode : DEFAULT_RATING_MODE,
    progressBarStyle: VALID_PROGRESS_STYLES.has(mappedProgress) ? mappedProgress : DEFAULT_PROGRESS_STYLE,
    toolbarIndicatorStyle: VALID_INDICATOR_STYLES.has(src.toolbarIndicatorStyle)
      ? src.toolbarIndicatorStyle
      : DEFAULT_INDICATOR_STYLE,
    highlightUnknownTracks:
      typeof src.highlightUnknownTracks === 'boolean'
        ? src.highlightUnknownTracks
        : DEFAULT_HIGHLIGHT_UNKNOWN_TRACKS,
    popupShortcuts: resolvePopupShortcuts(src.popupShortcuts),
    seekStepSeconds: resolveStepOption(src.seekStepSeconds, SEEK_STEP_OPTIONS, DEFAULT_SEEK_STEP),
    volumeStepPercent: resolveStepOption(src.volumeStepPercent, VOLUME_STEP_OPTIONS, DEFAULT_VOLUME_STEP)
  };
}

/**
 * Return a minimal storage.sync patch for any legacy values still present in live storage.
 * Returns null if no migration is needed.
 */
export function findLegacySyncMigrations(raw = {}) {
  if (!raw || typeof raw !== 'object') return null;
  const patch = {};
  let changed = false;

  if (typeof raw.popupBackground === 'string' && LEGACY_VALUE_ALIASES.popupBackground[raw.popupBackground]) {
    patch.popupBackground = LEGACY_VALUE_ALIASES.popupBackground[raw.popupBackground];
    changed = true;
  }
  if (typeof raw.progressBarStyle === 'string' && LEGACY_VALUE_ALIASES.progressBarStyle[raw.progressBarStyle]) {
    patch.progressBarStyle = LEGACY_VALUE_ALIASES.progressBarStyle[raw.progressBarStyle];
    changed = true;
  }

  return changed ? patch : null;
}

/**
 * Format an export filename with a human-readable local date stamp.
 * @param {Date} [now]
 * @returns {string}
 */
export function formatExportFilename(now = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  const dateStamp = [
    now.getFullYear(),
    pad(now.getMonth() + 1),
    pad(now.getDate())
  ].join('-');
  return `playkeys-settings-${dateStamp}.json`;
}

/**
 * Build a normalized, canonical JSON payload for settings backup export.
 */
export function buildExportPayload(rawData = {}, now = new Date()) {
  const resolved = resolveStoredPrefs(rawData);
  const backfilledServers = backfillLegacyServers(rawData.customServers, rawData.customOrigins);
  const customServers = backfilledServers
    .filter((srv) => srv && typeof srv === 'object' && srv.pattern)
    .map((srv) => {
      const customName = normalizeServerCustomName(srv.customName);
      const safeDisplayUrl = stripUrlCredentialsAndQuery(srv.displayUrl) || srv.displayUrl;
      return {
        id: srv.id,
        pattern: srv.pattern,
        displayName: srv.displayName,
        displayUrl: safeDisplayUrl,
        ...(customName ? { customName } : {}),
        enabled: srv.enabled !== false,
        addedAt: Number(srv.addedAt) || undefined
      };
    });

  return {
    app: 'Playkeys for Plex Web',
    schemaVersion: SETTINGS_SCHEMA_VERSION,
    exportedAt: now.toISOString(),
    settings: {
      ...resolved,
      customServers,
      builtinServerEnabled: rawData.builtinServerEnabled !== false,
      builtinServerName: normalizeServerCustomName(rawData.builtinServerName),
      defaultLaunchServerId:
        typeof rawData.defaultLaunchServerId === 'string' && rawData.defaultLaunchServerId
          ? rawData.defaultLaunchServerId
          : 'builtin'
    }
  };
}

/**
 * Parse, migrate (from schemaVersion 1 or flat JSON), and validate an imported settings JSON string.
 * Throws on invalid JSON, empty/unrecognized objects, or zero valid settings.
 */
export function parseAndMigrateImport(rawText) {
  const parsed = JSON.parse(rawText);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Invalid settings JSON structure.');
  }
  const hasSettingsProp = Object.hasOwn(parsed, 'settings');
  if (hasSettingsProp && (!parsed.settings || typeof parsed.settings !== 'object' || Array.isArray(parsed.settings))) {
    throw new Error('Invalid settings JSON structure.');
  }
  const rawSrc = hasSettingsProp ? parsed.settings : parsed;

  const src = Object.create(null);
  for (const [key, value] of Object.entries(rawSrc)) {
    if (!Object.hasOwn(src, key)) {
      src[key] = value;
    }
  }

  const nextSync = {};

  if (typeof src.popupTheme === 'string' && VALID_THEMES.has(src.popupTheme)) {
    nextSync.popupTheme = src.popupTheme;
  }
  if (typeof src.accentColor === 'string' && VALID_ACCENT_IDS.has(src.accentColor)) {
    nextSync.accentColor = src.accentColor;
  }
  if (typeof src.customAccentHex === 'string') {
    const validHex = normalizeHex(src.customAccentHex, '');
    if (validHex) {
      nextSync.customAccentHex = validHex;
    }
  }
  if (typeof src.popupBackground === 'string') {
    const mappedBg = LEGACY_VALUE_ALIASES.popupBackground[src.popupBackground] || src.popupBackground;
    if (VALID_BACKGROUNDS.has(mappedBg)) {
      nextSync.popupBackground = mappedBg;
    }
  }
  if (typeof src.ratingMode === 'string' && VALID_RATING_MODES.has(src.ratingMode)) {
    nextSync.ratingMode = src.ratingMode;
  }
  if (typeof src.progressBarStyle === 'string') {
    const mappedStyle = LEGACY_VALUE_ALIASES.progressBarStyle[src.progressBarStyle] || src.progressBarStyle;
    if (VALID_PROGRESS_STYLES.has(mappedStyle)) {
      nextSync.progressBarStyle = mappedStyle;
    }
  }
  if (typeof src.toolbarIndicatorStyle === 'string' && VALID_INDICATOR_STYLES.has(src.toolbarIndicatorStyle)) {
    nextSync.toolbarIndicatorStyle = src.toolbarIndicatorStyle;
  }
  if (typeof src.highlightUnknownTracks === 'boolean') {
    nextSync.highlightUnknownTracks = src.highlightUnknownTracks;
  }
  if (src.popupShortcuts && typeof src.popupShortcuts === 'object' && !Array.isArray(src.popupShortcuts)) {
    nextSync.popupShortcuts = resolvePopupShortcuts(src.popupShortcuts);
  }
  if (
    typeof src.seekStepSeconds === 'number' ||
    (typeof src.seekStepSeconds === 'string' && src.seekStepSeconds.trim() !== '')
  ) {
    const num = Number(src.seekStepSeconds);
    if (SEEK_STEP_OPTIONS.includes(num)) {
      nextSync.seekStepSeconds = resolveStepOption(num, SEEK_STEP_OPTIONS, DEFAULT_SEEK_STEP);
    }
  }
  if (
    typeof src.volumeStepPercent === 'number' ||
    (typeof src.volumeStepPercent === 'string' && src.volumeStepPercent.trim() !== '')
  ) {
    const num = Number(src.volumeStepPercent);
    if (VOLUME_STEP_OPTIONS.includes(num)) {
      nextSync.volumeStepPercent = resolveStepOption(num, VOLUME_STEP_OPTIONS, DEFAULT_VOLUME_STEP);
    }
  }

  const candidateOrigins = new Set();
  const seenServerKeys = new Set();
  const validServerIds = new Set(['builtin']);
  if (Array.isArray(src.customServers) || Array.isArray(src.customOrigins)) {
    const rawServers = backfillLegacyServers(
      Array.isArray(src.customServers) ? src.customServers : [],
      Array.isArray(src.customOrigins) ? src.customOrigins : []
    );
    const validServers = [];
    for (const entry of rawServers) {
      if (validServers.length >= MAX_CUSTOM_SERVERS) break;
      try {
        if (!entry || typeof entry !== 'object') continue;
        const candidateUrl =
          typeof entry.displayUrl === 'string' && entry.displayUrl.trim()
            ? entry.displayUrl
            : typeof entry.pattern === 'string'
              ? entry.pattern.replace(/\*+$/, '')
              : '';
        if (!candidateUrl) continue;
        const norm = normalizeServerInput(candidateUrl);
        if (norm.pattern === 'https://app.plex.tv/*') continue;
        const dedupKey = getUrlOriginSafe(norm.displayUrl) || norm.pattern;
        if (seenServerKeys.has(dedupKey)) continue;
        seenServerKeys.add(dedupKey);
        candidateOrigins.add(norm.pattern);
        const trimmedId = typeof entry.id === 'string' ? entry.id.trim().slice(0, 80) : '';
        const id =
          isValidServerId(trimmedId) && !validServerIds.has(trimmedId)
            ? trimmedId
            : `srv_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        validServerIds.add(id);
        const customName = normalizeServerCustomName(entry.customName);
        validServers.push({
          id,
          pattern: norm.pattern,
          displayName: norm.displayName,
          displayUrl: norm.displayUrl,
          name: `Custom Server (${norm.displayName})`,
          ...(customName ? { customName } : {}),
          enabled: entry.enabled !== false,
          addedAt: Number(entry.addedAt) || Date.now()
        });
      } catch {
        // Skip invalid server entry
      }
    }
    nextSync.customServers = validServers;
    nextSync.customOrigins = Array.from(candidateOrigins);
  }

  if (typeof src.builtinServerEnabled === 'boolean') {
    nextSync.builtinServerEnabled = src.builtinServerEnabled;
  }
  if (typeof src.builtinServerName === 'string') {
    nextSync.builtinServerName = normalizeServerCustomName(src.builtinServerName);
  }
  if (typeof src.defaultLaunchServerId === 'string' && src.defaultLaunchServerId) {
    const trimmedDefaultId = src.defaultLaunchServerId.trim();
    if (nextSync.customServers) {
      nextSync.defaultLaunchServerId = validServerIds.has(trimmedDefaultId)
        ? trimmedDefaultId
        : 'builtin';
    } else if (isValidServerId(trimmedDefaultId)) {
      nextSync.defaultLaunchServerId = trimmedDefaultId;
    }
  }

  for (const [key, val] of Object.entries(nextSync)) {
    if (estimateSyncItemBytes(key, val) > MAX_SYNC_ITEM_BYTES) {
      throw new Error(`Setting "${key}" exceeds Chrome sync storage size limit.`);
    }
  }

  const importedKeys = Object.keys(nextSync);
  if (importedKeys.length === 0) {
    throw new Error('No recognized Playkeys settings found in file.');
  }

  return {
    schemaVersion: Number(parsed?.schemaVersion) || 1,
    nextSync,
    importedKeys,
    candidateOrigins: Array.from(candidateOrigins)
  };
}
