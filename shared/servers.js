/**
 * Playkeys - Shared Server Origin Utilities
 * Normalizes custom Plex server URLs, matches Chrome origin patterns,
 * and persists custom server configurations in chrome.storage.sync.
 */

export const MAX_SERVER_CUSTOM_NAME_LENGTH = 48;

/**
 * Normalize an optional user-supplied server nickname.
 * Collapses whitespace, strips control chars, and enforces max display length.
 * @param {unknown} raw
 * @returns {string}
 */
export function normalizeServerCustomName(raw) {
  if (typeof raw !== 'string') return '';
  const collapsed = raw.replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
  if (!collapsed) return '';
  return collapsed.slice(0, MAX_SERVER_CUSTOM_NAME_LENGTH).trim();
}

/**
 * Format a server or tab URL into a compact host[:port] label.
 * @param {string} urlStr
 * @param {string} fallback
 * @returns {string}
 */
export function formatHostDisplay(urlStr, fallback = 'Plex Web') {
  try {
    const url = new URL(urlStr);
    return url.port ? `${url.hostname}:${url.port}` : url.hostname.replace(/^www\./, '');
  } catch {
    return fallback;
  }
}

/**
 * Check whether a URL points to the built-in Plex Web app (app.plex.tv).
 * @param {string} url
 * @returns {boolean}
 */
export function isDefaultPlexUrl(url) {
  return typeof url === 'string' && /^https:\/\/app\.plex\.tv(\/|$)/i.test(url);
}

/**
 * Convert user-entered server URL into a Chrome MV3 match pattern and metadata.
 * Chrome match patterns omit port numbers: <scheme>://<hostname>/*
 * @param {string} rawInput
 * @returns {{ pattern: string, displayName: string, displayUrl: string, hostname: string }}
 */
export function normalizeServerInput(rawInput) {
  let urlString = String(rawInput || '').trim();
  if (!urlString) {
    throw new Error('Please enter a server URL.');
  }

  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(urlString)) {
    urlString = 'http://' + urlString;
  }

  let parsed;
  try {
    parsed = new URL(urlString);
  } catch (err) {
    throw new Error(`Invalid URL format: ${err.message}`);
  }

  const scheme = parsed.protocol.replace(':', '').toLowerCase();
  if (scheme !== 'http' && scheme !== 'https') {
    throw new Error('Only http and https protocols are supported.');
  }

  if (!parsed.hostname) {
    throw new Error('Invalid URL format: missing hostname.');
  }

  if (parsed.hostname.startsWith('[') || parsed.hostname.includes(':')) {
    throw new Error('IPv6 literal addresses are not supported by Chrome origin permissions.');
  }

  const pattern = `${scheme}://${parsed.hostname}/*`;
  const displayName = parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname;
  const displayUrl = parsed.origin + (parsed.pathname !== '/' ? parsed.pathname : '');

  return {
    pattern,
    displayName,
    displayUrl,
    hostname: parsed.hostname
  };
}

/**
 * Match a tab URL against a Chrome extension match pattern (ignoring port, per Chrome semantics).
 * @param {string} url
 * @param {string} pattern
 * @returns {boolean}
 */
export function matchesOriginPattern(url, pattern) {
  if (!url || !pattern) return false;
  if (pattern === '<all_urls>') return /^https?:\/\//i.test(url);

  const match = /^(https?|\*):\/\/([^/]+)\/(.*)$/i.exec(pattern);
  if (!match) return false;

  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }

  const [, patScheme, patHost, patPath] = match;
  const urlScheme = parsed.protocol.replace(':', '').toLowerCase();

  if (patScheme === '*') {
    if (urlScheme !== 'http' && urlScheme !== 'https') return false;
  } else if (patScheme.toLowerCase() !== urlScheme) {
    return false;
  }

  const urlHost = parsed.hostname.toLowerCase();
  const targetHost = patHost.toLowerCase();
  if (targetHost.startsWith('*.')) {
    const baseDomain = targetHost.slice(2);
    if (urlHost !== baseDomain && !urlHost.endsWith('.' + baseDomain)) {
      return false;
    }
  } else if (targetHost !== '*' && urlHost !== targetHost) {
    return false;
  }

  if (patPath === '*') return true;

  const fullPath = parsed.pathname + parsed.search;
  const pathRegex = new RegExp(
    '^/' + patPath.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$'
  );
  return pathRegex.test(fullPath);
}

/**
 * Match a tab URL against a saved custom server entry, enforcing port & scheme
 * from displayUrl when available (so sharing a host IP with TrueNAS/etc. on another port stays isolated).
 * @param {string} url
 * @param {{ pattern?: string, displayUrl?: string }} server
 * @returns {boolean}
 */
export function matchesConfiguredServer(url, server) {
  if (!url || !server || !server.pattern) return false;
  if (!matchesOriginPattern(url, server.pattern)) return false;
  if (!server.displayUrl) return true;

  try {
    const tabUrl = new URL(url);
    const srvUrl = new URL(server.displayUrl);
    const tabPort = tabUrl.port || (tabUrl.protocol === 'https:' ? '443' : '80');
    const srvPort = srvUrl.port || (srvUrl.protocol === 'https:' ? '443' : '80');
    return tabUrl.protocol === srvUrl.protocol && tabPort === srvPort;
  } catch {
    return true;
  }
}

export function getUrlOriginSafe(urlStr) {
  if (!urlStr) return '';
  try {
    return new URL(urlStr).origin;
  } catch {
    return '';
  }
}

/**
 * Resolve the user-facing display label for a Plex tab URL, honoring custom server names
 * for both the built-in app.plex.tv origin and custom servers, with host[:port] fallback.
 * @param {string} urlStr
 * @param {{ customServers?: Array<object>, customOrigins?: Array<string>, builtinServerName?: string }} [config]
 * @returns {string}
 */
export function resolveServerDisplayLabel(urlStr, config = {}) {
  const hostFallback = formatHostDisplay(urlStr);
  if (!urlStr) return hostFallback;

  if (isDefaultPlexUrl(urlStr)) {
    return normalizeServerCustomName(config?.builtinServerName) || hostFallback;
  }

  const servers = backfillLegacyServers(config?.customServers, config?.customOrigins);
  let bestMatch = null;
  let bestScore = -1;

  for (const srv of servers) {
    if (!matchesConfiguredServer(urlStr, srv)) continue;
    let score = 0;
    if (srv.displayUrl && urlStr.startsWith(srv.displayUrl)) {
      score = srv.displayUrl.length;
    } else if (srv.displayUrl) {
      score = 1;
    }
    if (score > bestScore) {
      bestScore = score;
      bestMatch = srv;
    }
  }

  const customName = normalizeServerCustomName(bestMatch?.customName);
  return customName || hostFallback;
}

/**
 * Save or update a custom server entry in chrome.storage.sync.
 * @param {{ pattern: string, displayName: string, displayUrl: string, customName?: string }} normalized
 * @returns {Promise<{ added: boolean, updated: boolean, server: object }>}
 */
export async function saveCustomServer(normalized) {
  const data = await chrome.storage.sync.get({ customServers: [], customOrigins: [] });
  const servers = Array.isArray(data.customServers) ? [...data.customServers] : [];
  const origins = Array.isArray(data.customOrigins) ? [...data.customOrigins] : [];

  if (!origins.includes(normalized.pattern)) {
    origins.push(normalized.pattern);
  }

  const normOrigin = getUrlOriginSafe(normalized.displayUrl);
  const existingIndex = servers.findIndex((s) => {
    if (s.displayUrl && normalized.displayUrl) {
      if (s.displayUrl === normalized.displayUrl) return true;
      const srvOrigin = getUrlOriginSafe(s.displayUrl);
      return Boolean(srvOrigin && normOrigin && srvOrigin === normOrigin);
    }
    return s.pattern === normalized.pattern;
  });
  if (existingIndex !== -1) {
    const existing = servers[existingIndex];
    const nextCustomName =
      normalized.customName !== undefined
        ? normalizeServerCustomName(normalized.customName)
        : normalizeServerCustomName(existing.customName);
    const updatedServer = {
      ...existing,
      pattern: normalized.pattern,
      displayName: normalized.displayName,
      displayUrl: normalized.displayUrl,
      name: `Custom Server (${normalized.displayName})`,
      enabled: true
    };
    if (nextCustomName) {
      updatedServer.customName = nextCustomName;
    } else {
      delete updatedServer.customName;
    }
    servers[existingIndex] = updatedServer;
    await chrome.storage.sync.set({ customServers: servers, customOrigins: origins });
    return { added: false, updated: true, server: updatedServer };
  }

  const initialCustomName = normalizeServerCustomName(normalized.customName);
  const newServer = {
    id: `srv_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    pattern: normalized.pattern,
    displayName: normalized.displayName,
    displayUrl: normalized.displayUrl,
    name: `Custom Server (${normalized.displayName})`,
    ...(initialCustomName ? { customName: initialCustomName } : {}),
    enabled: true,
    addedAt: Date.now()
  };

  servers.push(newServer);
  await chrome.storage.sync.set({ customServers: servers, customOrigins: origins });
  return { added: true, updated: false, server: newServer };
}

/**
 * Check runtime origin permissions once per unique pattern for a list of servers.
 * @param {Array<{ pattern?: string }>} servers
 * @returns {Promise<Map<string, boolean>>}
 */
export async function getPatternPermissionMap(servers) {
  const permissionByPattern = new Map();
  if (!Array.isArray(servers) || !chrome.permissions?.contains) {
    return permissionByPattern;
  }

  const uniquePatterns = new Set();
  for (const srv of servers) {
    if (srv?.pattern) uniquePatterns.add(srv.pattern);
  }

  await Promise.all(
    Array.from(uniquePatterns).map(async (pattern) => {
      try {
        const ok = await chrome.permissions.contains({ origins: [pattern] });
        permissionByPattern.set(pattern, Boolean(ok));
      } catch {
        permissionByPattern.set(pattern, false);
      }
    })
  );

  return permissionByPattern;
}

/**
 * Merge legacy customOrigins strings into customServers records if any lack a server entry.
 * @param {Array<object>} customServers
 * @param {Array<string>} customOrigins
 * @returns {Array<object>}
 */
export function backfillLegacyServers(customServers, customOrigins) {
  const servers = Array.isArray(customServers) ? [...customServers] : [];
  const origins = Array.isArray(customOrigins) ? customOrigins : [];
  const seenPatterns = new Set(servers.map((s) => s?.pattern).filter(Boolean));

  for (const origin of origins) {
    if (origin && !seenPatterns.has(origin)) {
      seenPatterns.add(origin);
      const displayName = formatHostDisplay(origin.replace(/\*$/, ''), origin);
      servers.push({
        id: `legacy_${origin}`,
        pattern: origin,
        displayName,
        displayUrl: origin.replace(/\*$/, ''),
        name: `Custom Server (${displayName})`,
        enabled: true
      });
    }
  }

  return servers;
}
