/**
 * Playkeys - Main World Bridge Script (Runs in page execution context)
 * Directly interfaces with Plex's window.navigator.mediaSession,
 * intercepts MediaSession action handlers, extracts rich metadata,
 * and communicates bidirectionally with the isolated content script via window.postMessage.
 */

(() => {
  const BRIDGE_VERSION = 20;
  const postTargetOrigin =
    window.location.origin && window.location.origin !== 'null' ? window.location.origin : '';
  let stopMetaTimer = null;
  let storeMissBackoffMs = 3000;

  function safePostFromBridge(payload) {
    if (!postTargetOrigin) return;
    window.postMessage(payload, postTargetOrigin);
  }

  function normalizeServerOrigin(rawUri) {
    if (!rawUri || typeof rawUri !== 'string') return '';
    try {
      const parsed = new URL(rawUri);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
      return parsed.origin;
    } catch {
      return '';
    }
  }

  function syncServerCredentials(rawServerUri, accessToken) {
    const prevOrigin = queueStore.serverOrigin;
    const normalizedOrigin = normalizeServerOrigin(rawServerUri);
    const hasReduxServer = Boolean(normalizedOrigin);
    const serverOrigin = hasReduxServer ? normalizedOrigin : prevOrigin;
    const token = hasReduxServer
      ? accessToken || (normalizedOrigin === prevOrigin ? queueStore.token : '')
      : queueStore.token;
    if (serverOrigin && prevOrigin && serverOrigin !== prevOrigin) {
      queueStore.lastQueueUrl = '';
    }
    if (serverOrigin) queueStore.serverOrigin = serverOrigin;
    if (hasReduxServer || token) queueStore.token = token;
    return { serverOrigin, token };
  }

  function isLikelyPlexContext() {
    try {
      if (/^https:\/\/app\.plex\.tv(\/|$)/i.test(window.location?.href || '')) return true;
      if (document.querySelector?.('#plex')) return true;
      if (document.querySelector?.('meta[name*="plex" i], link[href*="plex" i]')) return true;
    } catch {
      // Ignore in partial test sandboxes
    }
    return false;
  }

  if (window.__PLAYKEYS_MAIN_BRIDGE_VERSION__ === BRIDGE_VERSION && typeof window.__PLAYKEYS_MAIN_BRIDGE_CLEANUP__ === 'function') {
    window.__PLAYKEYS_BRIDGE_DISABLED__ = false;
    return;
  }

  if (typeof window.__PLAYKEYS_MAIN_BRIDGE_CLEANUP__ === 'function') {
    try {
      window.__PLAYKEYS_MAIN_BRIDGE_CLEANUP__();
    } catch {
      // Ignore cleanup errors from prior version
    }
  }

  window.__PLAYKEYS_BRIDGE_DISABLED__ = false;
  window.__PLAYKEYS_MAIN_BRIDGE_INITIALIZED__ = true;
  window.__PLAYKEYS_MAIN_BRIDGE_VERSION__ = BRIDGE_VERSION;

  // Preserve captured MediaSession handlers across extension reloads; keep queue/token state closure-scoped
  const plexHandlers = (window.__PLAYKEYS_MEDIA_HANDLERS__ =
    window.__PLAYKEYS_MEDIA_HANDLERS__ || new Map());
  const queueStore = {
    queue: null,
    lastQueueUrl: '',
    serverOrigin: '',
    token: ''
  };
  const bridgeState = (window.__PLAYKEYS_BRIDGE_STATE__ =
    window.__PLAYKEYS_BRIDGE_STATE__ || {
      trackActionEpoch: 0,
      queueFetchEpoch: 0,
      timelineDispatchSeq: 0,
      lastHandledTimelineSeq: 0
    });
  let lastReportedMeta = null;
  let queueRefreshTimer = null;
  let activeQueueFetchSeq = 0;
  let pendingTrackTransition = null;
  let recentSelectionTransition = null;
  let lastStoreMissAt = 0;
  let lastQualityNormCache = null;

  /**
   * Hook window.navigator.mediaSession.setActionHandler once
   * so we can directly trigger Plex's internal React/Redux player handlers
   */
  if (
    window.navigator &&
    window.navigator.mediaSession &&
    !window.__PLAYKEYS_MEDIA_SESSION_HOOKED__
  ) {
    window.__PLAYKEYS_MEDIA_SESSION_HOOKED__ = true;
    const originalSetActionHandler = window.navigator.mediaSession.setActionHandler.bind(
      window.navigator.mediaSession
    );
    window.__PLAYKEYS_ORIG_MEDIA_SETTER__ = window.navigator.mediaSession.setActionHandler;

    const wrappedMediaSetter = function (action, handler) {
      const res = originalSetActionHandler(action, handler);
      if (!window.__PLAYKEYS_BRIDGE_DISABLED__) {
        if (typeof handler === 'function') {
          plexHandlers.set(action, handler);
        } else {
          plexHandlers.delete(action);
        }
      }
      return res;
    };
    window.__PLAYKEYS_WRAPPED_MEDIA_SETTER__ = wrappedMediaSetter;
    window.navigator.mediaSession.setActionHandler = wrappedMediaSetter;
  }

  /**
   * Check if any media element on the page is actively playing
   */
  function hasPlayingMedia() {
    const list = document.querySelectorAll('video, audio');
    for (const m of list) {
      if (!m.paused && !m.ended && (m.readyState > 1 || m.currentTime > 0)) {
        return true;
      }
    }
    return false;
  }

  function extractReduxMediaParts(state, meta) {
    const mediaEntities = state?.entities?.media || {};
    const partEntities = state?.entities?.mediaParts || {};
    const streamEntities = state?.entities?.mediaStreams || {};
    const mediaRef = Array.isArray(meta?.media) ? mediaEntities[meta.media[0]] : null;
    const mediaRaw = Array.isArray(meta?.Media) ? meta.Media[0] : null;
    const partRef = Array.isArray(mediaRef?.parts) ? partEntities[mediaRef.parts[0]] : null;
    const partRaw = Array.isArray(mediaRaw?.Part) ? mediaRaw.Part[0] : null;
    const refStreams = Array.isArray(partRef?.streams)
      ? partRef.streams.map((id) => streamEntities[id]).filter(Boolean)
      : [];
    const streams = refStreams.length > 0
      ? refStreams
      : Array.isArray(partRaw?.Stream)
        ? partRaw.Stream
        : [];
    return {
      media: mediaRef || mediaRaw,
      part: partRef || partRaw,
      streams
    };
  }

  function findReduxQueueRecord(state, targetId) {
    const pqEntities = state?.entities?.playQueueItems || {};
    if (!targetId) return null;
    const directRec = pqEntities[`pqi--${targetId}`];
    if (directRec && Number(directRec.playQueueItemID) === Number(targetId)) {
      return directRec;
    }
    for (const rec of Object.values(pqEntities)) {
      if (rec && Number(rec.playQueueItemID) === Number(targetId)) {
        return rec;
      }
    }
    return null;
  }

  function getActiveReduxSnapshot() {
    try {
      const store = getPlexReduxStore();
      const state = store?.getState?.();
      if (!state) return null;
      const avp = state?.ui?.audioVideoPlayer;
      const pq = avp?.playQueue;
      const server = avp?.serverEntityID ? state?.entities?.servers?.[avp.serverEntityID] : null;
      const { serverOrigin, token } = syncServerCredentials(server?.uri, server?.accessToken);

      const hasPendingSelection =
        Boolean(pendingQueueSelection && Date.now() < pendingQueueSelection.expiresAt);
      const selectedId = hasPendingSelection
        ? pendingQueueSelection.itemId
        : pq?.playQueueSelectedItemID || queueStore.queue?.selectedItemID || null;
      const pqRec = findReduxQueueRecord(state, selectedId);
      const metaEntities = state?.entities?.metadataItems || {};
      const meta = pqRec?.metadataItem ? metaEntities[pqRec.metadataItem] || null : null;
      return {
        state,
        selectedId: selectedId ? Number(selectedId) : null,
        reduxSelectedId: pq?.playQueueSelectedItemID ? Number(pq.playQueueSelectedItemID) : null,
        meta,
        serverOrigin,
        token
      };
    } catch {
      // Ignore Redux lookup errors
    }
    return null;
  }

  function normalizeTitleForCompare(str) {
    return String(str || '')
      .trim()
      .toLowerCase()
      .replace(/[\s\u2018\u2019'".,!?()[\]{}:;\u2013\u2014-]+/g, ' ')
      .trim();
  }

  function titlesRoughlyMatch(a, b) {
    const cleanA = normalizeTitleForCompare(a);
    const cleanB = normalizeTitleForCompare(b);
    if (!cleanA || !cleanB || cleanA === 'unknown track' || cleanB === 'unknown track') return false;
    return cleanA === cleanB;
  }

  /**
   * Resolve audio/video metadata & quality for the currently playing item
   */
  function getCurrentMediaQuality(titleHint = '') {
    const reduxSnap = getActiveReduxSnapshot();
    const hasPendingSelection =
      Boolean(pendingQueueSelection && Date.now() < pendingQueueSelection.expiresAt);
    const effectiveSelectedId = hasPendingSelection
      ? pendingQueueSelection.itemId
      : reduxSnap?.reduxSelectedId || queueStore.queue?.selectedItemID;

    let match = null;
    try {
      const items = queueStore.queue?.items;
      if (Array.isArray(items) && items.length > 0) {
        match = effectiveSelectedId
          ? items.find((it) => Number(it.playQueueItemID) === Number(effectiveSelectedId))
          : null;
        if (titleHint && match && !titlesRoughlyMatch(match.title, titleHint)) {
          const lower = titleHint.trim().toLowerCase();
          const titleMatch = items.find((it) => (it.title || '').trim().toLowerCase() === lower);
          match = titleMatch || null;
        } else if (!match && titleHint) {
          const lower = titleHint.trim().toLowerCase();
          match = items.find((it) => (it.title || '').trim().toLowerCase() === lower) || null;
        }
      }
    } catch {
      // Ignore lookup errors
    }

    let reduxMeta = reduxSnap?.meta || null;
    if (titleHint && reduxMeta && !titlesRoughlyMatch(reduxMeta.title, titleHint)) {
      reduxMeta = null;
    }

    let reduxNormalized = null;
    if (reduxMeta && reduxSnap?.state) {
      const { media, part, streams } = extractReduxMediaParts(reduxSnap.state, reduxMeta);
      const audioStream = streams.find((s) => Number(s?.streamType) === 2 && s?.selected) || streams.find((s) => Number(s?.streamType) === 2);
      const videoStream = streams.find((s) => Number(s?.streamType) === 1);
      const normKey = JSON.stringify([
        reduxSnap.selectedId || '',
        reduxMeta.ratingKey || '',
        reduxMeta.title || '',
        reduxMeta.originalTitle || '',
        reduxMeta.parentTitle || '',
        reduxMeta.grandparentTitle || '',
        reduxMeta.type || '',
        reduxMeta.index || 0,
        reduxMeta.year || 0,
        reduxMeta.duration || 0,
        reduxMeta.thumb || reduxMeta.parentThumb || reduxMeta.grandparentThumb || '',
        media?.audioCodec || '',
        media?.videoCodec || '',
        media?.bitrate || '',
        media?.audioChannels || 0,
        media?.height || 0,
        part?.id || part?.key || '',
        part?.size || 0,
        streams.length,
        audioStream?.id || '',
        audioStream?.codec || '',
        audioStream?.bitrate || 0,
        audioStream?.bitDepth || 0,
        audioStream?.samplingRate || 0,
        audioStream?.channels || 0,
        videoStream?.codec || '',
        videoStream?.height || 0,
        match?.artworkUrl || '',
        reduxSnap.serverOrigin || '',
        reduxSnap.token || ''
      ]);
      if (lastQualityNormCache && lastQualityNormCache.key === normKey) {
        reduxNormalized = lastQualityNormCache.value;
      } else {
        reduxNormalized = normalizeQueueItem({
          meta: reduxMeta,
          playQueueItemID: reduxSnap.selectedId,
          media,
          part,
          streams,
          serverOrigin: reduxSnap.serverOrigin,
          token: reduxSnap.token,
          prevItem: match
        });
        lastQualityNormCache = { key: normKey, value: reduxNormalized };
      }
    }

    const source = match || reduxNormalized;
    const mediaType = match?.mediaType || reduxNormalized?.mediaType || reduxMeta?.type || '';
    const episodeIndex = Number(match?.episodeIndex || reduxNormalized?.episodeIndex || reduxMeta?.index) || 0;
    const matchTitle = match?.title && match.title !== 'Unknown Track' ? match.title : '';
    const reduxTitle =
      reduxNormalized?.title && reduxNormalized.title !== 'Unknown Track'
        ? reduxNormalized.title
        : reduxMeta?.title || '';
    const rawTitle = matchTitle || reduxTitle || match?.title || '';
    const rawAlbum = match?.album || reduxNormalized?.album || reduxMeta?.parentTitle || '';
    const rawSeriesOrArtist =
      mediaType === 'track'
        ? match?.artist || reduxNormalized?.artist || reduxMeta?.originalTitle || reduxMeta?.grandparentTitle || ''
        : match?.artist || reduxNormalized?.artist || reduxMeta?.grandparentTitle || '';
    const thumbPath = reduxMeta?.thumb || reduxMeta?.parentThumb || reduxMeta?.grandparentThumb || '';
    const fallbackArtworkUrl =
      match?.artworkUrl ||
      reduxNormalized?.artworkUrl ||
      (thumbPath ? buildQueueArtworkUrl(thumbPath, queueStore.serverOrigin, queueStore.token) : '');

    return {
      mediaType,
      episodeIndex,
      title: rawTitle,
      artist: rawSeriesOrArtist,
      album: rawAlbum,
      artworkUrl: fallbackArtworkUrl,
      year: Number(match?.year || reduxNormalized?.year || reduxMeta?.year) || 0,
      audioCodec: source?.audioCodec || reduxNormalized?.audioCodec || '',
      videoCodec: source?.videoCodec || reduxNormalized?.videoCodec || '',
      bitrate: Number(source?.bitrate || reduxNormalized?.bitrate) || 0,
      audioBitrate: Number(source?.audioBitrate || reduxNormalized?.audioBitrate) || 0,
      bitDepth: Number(source?.bitDepth || reduxNormalized?.bitDepth) || 0,
      samplingRate: Number(source?.samplingRate || reduxNormalized?.samplingRate) || 0,
      channels: Number(source?.channels || reduxNormalized?.channels) || 0,
      videoHeight: Number(source?.videoHeight || reduxNormalized?.videoHeight) || 0
    };
  }

  function buildMetadataPayload(info, fallback = {}) {
    const isEpisode =
      info.mediaType === 'episode' ||
      (Boolean(info.videoCodec) && Boolean(info.album || info.artist) && info.episodeIndex > 0);
    const isVideo = Boolean(info.videoCodec) || isEpisode || info.mediaType === 'movie';

    const infoTitle = info.title && info.title !== 'Unknown Track' ? info.title : '';
    const baseTitle = infoTitle || fallback.title || info.title || '';
    const formattedTitle =
      isEpisode && info.episodeIndex > 0 && baseTitle
        ? `E${info.episodeIndex} - ${baseTitle}`
        : baseTitle;
    const resolvedArtist = isVideo
      ? info.artist || (info.mediaType === 'movie' && info.year ? String(info.year) : '')
      : info.artist || fallback.artist || '';
    const resolvedAlbum = info.album || fallback.album || '';

    return {
      mediaType: info.mediaType || '',
      title: formattedTitle,
      artist: resolvedArtist,
      album: resolvedAlbum,
      artworkUrl: fallback.artworkUrl || info.artworkUrl || '',
      audioCodec: info.audioCodec,
      videoCodec: info.videoCodec,
      bitrate: info.bitrate,
      audioBitrate: info.audioBitrate,
      bitDepth: info.bitDepth,
      samplingRate: info.samplingRate,
      channels: info.channels,
      videoHeight: info.videoHeight
    };
  }

  /**
   * Extract high-fidelity metadata from page-context MediaSession & Plex queue/Redux
   */
  function inspectPageMetadata() {
    try {
      const msMeta = window.navigator?.mediaSession?.metadata || null;
      if (msMeta) {
        let artworkUrl = '';
        if (msMeta.artwork && msMeta.artwork.length > 0) {
          artworkUrl = msMeta.artwork[msMeta.artwork.length - 1].src || '';
        }
        const info = getCurrentMediaQuality(msMeta.title || '');
        return buildMetadataPayload(info, {
          title: msMeta.title || '',
          artist: msMeta.artist || '',
          album: msMeta.album || '',
          artworkUrl
        });
      }

      if (hasPlayingMedia()) {
        const info = getCurrentMediaQuality('');
        if (info.title || info.audioCodec || info.videoCodec) {
          return buildMetadataPayload(info);
        }
      }
    } catch (err) {
      console.warn('[Playkeys Bridge] Error reading mediaSession metadata:', err);
    }
    return null;
  }

  function broadcastMetadataPayload(meta) {
    safePostFromBridge({
      source: 'PLAYKEYS_PAGE_BRIDGE',
      type: 'METADATA_UPDATE',
      data: meta
    });
  }

  /**
   * Report metadata changes (including clearing to null) to the isolated content script
   */
  function checkAndBroadcastMetadata(force = false) {
    const meta = inspectPageMetadata();
    if (!meta) {
      if (force || lastReportedMeta !== null) {
        lastReportedMeta = null;
        broadcastMetadataPayload(null);
      }
      return;
    }

    if (
      force ||
      !lastReportedMeta ||
      lastReportedMeta.mediaType !== meta.mediaType ||
      lastReportedMeta.title !== meta.title ||
      lastReportedMeta.artist !== meta.artist ||
      lastReportedMeta.album !== meta.album ||
      lastReportedMeta.artworkUrl !== meta.artworkUrl ||
      lastReportedMeta.audioCodec !== meta.audioCodec ||
      lastReportedMeta.videoCodec !== meta.videoCodec ||
      lastReportedMeta.bitrate !== meta.bitrate ||
      lastReportedMeta.audioBitrate !== meta.audioBitrate ||
      lastReportedMeta.bitDepth !== meta.bitDepth ||
      lastReportedMeta.samplingRate !== meta.samplingRate ||
      lastReportedMeta.channels !== meta.channels ||
      lastReportedMeta.videoHeight !== meta.videoHeight
    ) {
      lastReportedMeta = meta;
      broadcastMetadataPayload(meta);
    }
  }

  // Periodic metadata check (skip polling when idle with no mediaSession/queue)
  const metaTimerId = setInterval(() => {
    const playing = hasPlayingMedia();
    if (document.hidden && !playing) return;
    if (!playing && !window.navigator?.mediaSession?.metadata && !queueStore.queue && !lastReportedMeta) return;
    checkAndBroadcastMetadata();
  }, 900);

  /**
   * Invoke a registered MediaSession action handler with standard details payload
   */
  function invokeHandler(actionName, extraDetails = {}) {
    const handler = plexHandlers.get(actionName);
    if (typeof handler !== 'function') return false;
    try {
      handler({ action: actionName, ...extraDetails });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Locate Plex Web's Radix star-rating widget elements in the player bar
   */
  function findRatingElements() {
    const container = document.querySelector('[class*="PlayerControlsMetadata-container"]');
    const ratingContainer = document.querySelector('[class*="PlayerControlsMetadata-ratingContainer"]');
    const sliderRoot = ratingContainer?.querySelector('[dir="ltr"][data-orientation="horizontal"]') || null;
    const sliderThumb = ratingContainer?.querySelector('[role="slider"]') || null;
    return { container, ratingContainer, sliderRoot, sliderThumb };
  }

  /**
   * Read the current 0..10 userRating from Plex Web's rating slider
   */
  function getCurrentRating() {
    const { sliderThumb } = findRatingElements();
    if (!sliderThumb) return null;
    const val = parseInt(sliderThumb.getAttribute('aria-valuenow'), 10);
    return Number.isFinite(val) ? val : 0;
  }

  let pointerCaptureSpoofDepth = 0;
  const spoofedCapturedPointers = new WeakMap();
  const spoofedTargetCounts = new Map();
  const nativeSetPointerCapture = Element.prototype.setPointerCapture;
  const nativeReleasePointerCapture = Element.prototype.releasePointerCapture;
  const nativeHasPointerCapture = Element.prototype.hasPointerCapture;

  function restorePointerCapturePrototypes() {
    spoofedTargetCounts.clear();
    pointerCaptureSpoofDepth = 0;
    Element.prototype.setPointerCapture = nativeSetPointerCapture;
    Element.prototype.releasePointerCapture = nativeReleasePointerCapture;
    Element.prototype.hasPointerCapture = nativeHasPointerCapture;
  }

  function isSpoofedPointerTarget(el) {
    if (!el) return false;
    for (const target of spoofedTargetCounts.keys()) {
      if (target === el || (typeof target?.contains === 'function' && target.contains(el))) {
        return true;
      }
    }
    return false;
  }

  /**
   * Temporarily spoof pointer-capture methods scoped to targetEl (and its descendants)
   * keyed per element so concurrent drags cannot collide.
   */
  async function withSpoofedPointerCapture(targetEl, fn) {
    if (targetEl) {
      spoofedTargetCounts.set(targetEl, (spoofedTargetCounts.get(targetEl) || 0) + 1);
    }
    if (pointerCaptureSpoofDepth === 0) {
      Element.prototype.setPointerCapture = function (id) {
        if (isSpoofedPointerTarget(this)) {
          let ids = spoofedCapturedPointers.get(this);
          if (!ids) {
            ids = new Set();
            spoofedCapturedPointers.set(this, ids);
          }
          ids.add(id);
          return;
        }
        return nativeSetPointerCapture.call(this, id);
      };
      Element.prototype.releasePointerCapture = function (id) {
        if (isSpoofedPointerTarget(this)) {
          spoofedCapturedPointers.get(this)?.delete(id);
          return;
        }
        return nativeReleasePointerCapture.call(this, id);
      };
      Element.prototype.hasPointerCapture = function (id) {
        if (isSpoofedPointerTarget(this)) {
          return Boolean(spoofedCapturedPointers.get(this)?.has(id)) || nativeHasPointerCapture.call(this, id);
        }
        return nativeHasPointerCapture.call(this, id);
      };
    }
    pointerCaptureSpoofDepth += 1;
    try {
      return await fn();
    } finally {
      if (targetEl) {
        const nextCount = (spoofedTargetCounts.get(targetEl) || 1) - 1;
        if (nextCount <= 0) {
          spoofedTargetCounts.delete(targetEl);
          spoofedCapturedPointers.delete(targetEl);
        } else {
          spoofedTargetCounts.set(targetEl, nextCount);
        }
      }
      pointerCaptureSpoofDepth = Math.max(0, pointerCaptureSpoofDepth - 1);
      if (pointerCaptureSpoofDepth === 0) {
        restorePointerCapturePrototypes();
      }
    }
  }

  function buildPointerInit(clientX, clientY, buttons = 1) {
    return {
      bubbles: true,
      cancelable: true,
      view: window,
      clientX,
      clientY,
      pointerId: 1,
      pointerType: 'mouse',
      isPrimary: true,
      button: 0,
      buttons
    };
  }

  function buildMouseInit(clientX, clientY, buttons = 1) {
    return {
      bubbles: true,
      cancelable: true,
      view: window,
      clientX,
      clientY,
      button: 0,
      buttons
    };
  }

  function dispatchPointerDragStart(el, clientX, clientY, { includeMouse = false } = {}) {
    const ptrDown = buildPointerInit(clientX, clientY, 1);
    el.dispatchEvent(new PointerEvent('pointerover', ptrDown));
    el.dispatchEvent(new PointerEvent('pointerenter', { ...ptrDown, bubbles: false }));
    if (includeMouse) {
      const mouseDown = buildMouseInit(clientX, clientY, 1);
      el.dispatchEvent(new MouseEvent('mouseover', mouseDown));
      el.dispatchEvent(new MouseEvent('mouseenter', { ...mouseDown, bubbles: false }));
      el.dispatchEvent(new PointerEvent('pointerdown', ptrDown));
      el.dispatchEvent(new MouseEvent('mousedown', mouseDown));
    } else {
      el.dispatchEvent(new PointerEvent('pointerdown', ptrDown));
    }
    return ptrDown;
  }

  function dispatchPointerDragEnd(el, clientX, clientY, { includeMouse = false, includeClick = false, sendMove = false } = {}) {
    const ptr = buildPointerInit(clientX, clientY, 1);
    const mouse = buildMouseInit(clientX, clientY, 1);
    if (sendMove) {
      el.dispatchEvent(new PointerEvent('pointermove', ptr));
      if (includeMouse) el.dispatchEvent(new MouseEvent('mousemove', mouse));
    }
    el.dispatchEvent(new PointerEvent('pointerup', { ...ptr, buttons: 0 }));
    if (includeMouse) el.dispatchEvent(new MouseEvent('mouseup', { ...mouse, buttons: 0 }));
    if (includeClick) el.dispatchEvent(new MouseEvent('click', buildMouseInit(clientX, clientY, 0)));
  }

  /**
   * Set Plex Web's 0..10 userRating via Radix Slider pointer coordinates or React fiber fallback
   */
  async function setRating(targetValue) {
    const clamped = Math.max(0, Math.min(10, Math.round(Number(targetValue) || 0)));
    const { container, sliderRoot, sliderThumb } = findRatingElements();
    if (!sliderRoot || !sliderThumb) return false;

    if (container) {
      container.dispatchEvent(new MouseEvent('mouseenter', { bubbles: false, cancelable: true }));
      container.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, cancelable: true }));
    }

    const rect = sliderRoot.getBoundingClientRect();
    if (rect.width > 0) {
      const clientX =
        clamped === 0 ? rect.left - 1 : rect.left + (clamped / 10) * rect.width;
      const clientY = rect.top + rect.height / 2;

      await withSpoofedPointerCapture(sliderRoot, async () => {
        dispatchPointerDragStart(sliderRoot, clientX, clientY);
        sliderRoot.dispatchEvent(new PointerEvent('pointermove', buildPointerInit(clientX, clientY, 1)));

        // Let React flush the updated value before pointerup triggers onValueCommit
        await new Promise((r) => setTimeout(r, 35));

        dispatchPointerDragEnd(sliderRoot, clientX, clientY, { includeClick: true });
      });

      await new Promise((r) => setTimeout(r, 25));
      if (getCurrentRating() === clamped) {
        return true;
      }
    }

    // Fallback: invoke Radix Slider React onValueChange / onValueCommit props directly
    const fiberKey = Object.keys(sliderRoot).find(
      (k) => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$')
    );
    let fiber = fiberKey ? sliderRoot[fiberKey] : null;
    let steps = 0;
    while (fiber && steps < 12) {
      const props = fiber.memoizedProps || fiber.pendingProps;
      if (props && typeof props.onValueChange === 'function') {
        props.onValueChange([clamped]);
        if (typeof props.onValueCommit === 'function') {
          props.onValueCommit([clamped]);
        }
        return true;
      }
      fiber = fiber.return;
      steps += 1;
    }

    return false;
  }

  let volumeChain = Promise.resolve(false);
  let queuedVolumeTarget = null;
  let volumeInFlight = false;

  /**
   * Execute a single serialized volume slider interaction on Plex Web
   */
  async function applyPlexVolumeStep(targetValue) {
    const parsedTarget = parseFloat(targetValue);
    if (!Number.isFinite(parsedTarget)) return false;
    const target = Math.max(0, Math.min(1, parsedTarget));
    const targetPercent = Math.round(target * 100);
    const slider = document.querySelector(
      '[class*="PlayerControls-volumeSlider-"], [class*="VolumeSlider-slider-"]'
    );
    if (!slider) return false;

    if (target > 0) {
      const volBtn = document.querySelector('button[class*="PlayerControls-volumeButton-"]');
      const sliderThumb = slider.querySelector('[role="slider"]');
      const mediaList = Array.from(document.querySelectorAll('video, audio'));
      const activeMedia =
        mediaList.find((m) => !m.paused) ||
        mediaList.find((m) => m.readyState > 0 || m.duration > 0) ||
        null;
      const isMuted =
        Boolean(activeMedia?.muted) ||
        /unmute/i.test(volBtn?.getAttribute('aria-label') || '') ||
        (!activeMedia && sliderThumb?.getAttribute('aria-valuenow') === '0');
      if (volBtn && isMuted) {
        volBtn.click();
      }
    }

    const thumb = slider.querySelector('[role="slider"]');
    const rect = slider.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      return false;
    }

    const isVertical =
      (typeof slider.className === 'string' && slider.className.includes('VerticalSlider')) ||
      rect.height > rect.width;
    const clientX = isVertical
      ? rect.left + rect.width / 2
      : rect.left + target * rect.width;
    let clientY = isVertical
      ? rect.bottom - target * rect.height
      : rect.top + rect.height / 2;

    if (isVertical && target > 0 && target < 1 && rect.height > 2) {
      clientY = Math.max(rect.top + 0.5, Math.min(rect.bottom - 0.5, clientY));
    }

    await withSpoofedPointerCapture(slider, async () => {
      dispatchPointerDragStart(slider, clientX, clientY, { includeMouse: true });
      await new Promise((r) => setTimeout(r, 20));
      dispatchPointerDragEnd(slider, clientX, clientY, { includeMouse: true, sendMove: true });
    });

    await new Promise((r) => setTimeout(r, 25));

    if (thumb) {
      const nowVal = parseInt(thumb.getAttribute('aria-valuenow'), 10);
      if (
        Number.isFinite(nowVal) &&
        !(targetPercent > 0 && nowVal === 0) &&
        Math.abs(nowVal - targetPercent) <= 5
      ) {
        return true;
      }
    } else {
      const mediaList = Array.from(document.querySelectorAll('video, audio'));
      const activeMedia =
        mediaList.find((m) => !m.paused) ||
        mediaList.find((m) => m.readyState > 0 || m.duration > 0) ||
        null;
      if (
        activeMedia &&
        !(target > 0 && activeMedia.muted) &&
        Math.abs(activeMedia.volume - target) <= 0.05
      ) {
        return true;
      }
    }

    return false;
  }

  /**
   * Coalesce rapid drag calls so mousedown/mouseup always pair cleanly without queuing stale steps
   */
  function setPlexVolume(targetValue) {
    queuedVolumeTarget = targetValue;
    if (volumeInFlight) {
      return volumeChain;
    }

    volumeInFlight = true;
    volumeChain = (async () => {
      let lastResult = false;
      try {
        while (queuedVolumeTarget !== null) {
          const next = queuedVolumeTarget;
          queuedVolumeTarget = null;
          lastResult = await applyPlexVolumeStep(next);
        }
      } finally {
        volumeInFlight = false;
      }
      return lastResult;
    })();

    return volumeChain;
  }

  /**
   * Build thumbnail URL for Play Queue items using captured Plex server origin & token
   */
  function buildQueueArtworkUrl(thumbPath, serverOrigin, token) {
    if (!thumbPath) return '';
    if (/^https?:\/\//i.test(thumbPath)) return thumbPath;
    if (!serverOrigin) return '';
    if (token) {
      return `${serverOrigin}/photo/:/transcode?width=96&height=96&minSize=1&upscale=1&url=${encodeURIComponent(thumbPath)}&X-Plex-Token=${encodeURIComponent(token)}`;
    }
    return `${serverOrigin}${thumbPath}`;
  }

  function matchesStoredQueueUrl(origin, pqId) {
    if (!queueStore.lastQueueUrl || !origin || !pqId) return false;
    try {
      const stored = new URL(queueStore.lastQueueUrl);
      return stored.origin === origin && stored.pathname === `/playQueues/${pqId}`;
    } catch {
      return false;
    }
  }

  function broadcastQueueUpdate() {
    safePostFromBridge({
      source: 'PLAYKEYS_PAGE_BRIDGE',
      type: 'QUEUE_UPDATE',
      data: queueStore.queue
    });
    checkAndBroadcastMetadata();
  }

  /**
   * Convert Plex millisecond duration to floored whole seconds to match HTML5 player and Plex Web formatting.
   */
  function durationMsToSeconds(durationMs) {
    const ms = Number(durationMs);
    return Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : 0;
  }

  /**
   * Shared item normalization for both Plex /playQueues JSON and Redux state entities
   */
  function normalizeQueueItem({
    meta,
    playQueueItemID,
    media,
    part,
    streams,
    serverOrigin,
    token,
    prevItem = null
  }) {
    const thumbPath = meta?.thumb || meta?.parentThumb || meta?.grandparentThumb || '';
    const streamList = Array.isArray(streams) ? streams : [];
    const audioStream =
      streamList.find((s) => Number(s.streamType) === 2 && s.selected) ||
      streamList.find((s) => Number(s.streamType) === 2) ||
      null;
    const videoStream =
      streamList.find((s) => Number(s.streamType) === 1 && s.selected) ||
      streamList.find((s) => Number(s.streamType) === 1) ||
      null;

    const durationMs = Number(meta?.duration) || Number(media?.duration) || 0;
    let bitrate = Number(media?.bitrate) || Number(audioStream?.bitrate) || 0;
    if (!bitrate && part?.size && durationMs > 0) {
      bitrate = Math.round((Number(part.size) * 8) / durationMs);
    }

    const audioCodecRaw =
      (audioStream?.selected && audioStream?.codec) ||
      media?.audioCodec ||
      audioStream?.codec ||
      '';
    const videoCodecRaw = media?.videoCodec || videoStream?.codec || '';
    const itemType = meta?.type || (videoCodecRaw ? 'video' : 'track');
    const isMusicTrack = itemType === 'track';

    return {
      playQueueItemID: Number(playQueueItemID) || null,
      ratingKey: meta?.ratingKey ? String(meta.ratingKey) : '',
      parentRatingKey: meta?.parentRatingKey ? String(meta.parentRatingKey) : '',
      mediaType: itemType,
      episodeIndex: Number(meta?.index) || 0,
      year: Number(meta?.year) || 0,
      title: meta?.title || 'Unknown Track',
      artist: isMusicTrack
        ? meta?.originalTitle || meta?.grandparentTitle || ''
        : meta?.grandparentTitle || '',
      album: meta?.parentTitle || '',
      duration: durationMsToSeconds(durationMs),
      artworkUrl: buildQueueArtworkUrl(thumbPath, serverOrigin, token),
      audioCodec: audioCodecRaw ? String(audioCodecRaw).toUpperCase() : prevItem?.audioCodec || '',
      videoCodec: videoCodecRaw ? String(videoCodecRaw).toUpperCase() : prevItem?.videoCodec || '',
      bitrate: bitrate || prevItem?.bitrate || 0,
      audioBitrate: Number(audioStream?.bitrate) || prevItem?.audioBitrate || 0,
      bitDepth: Number(audioStream?.bitDepth) || prevItem?.bitDepth || 0,
      samplingRate: Number(audioStream?.samplingRate) || prevItem?.samplingRate || 0,
      channels:
        Number(audioStream?.channels || media?.audioChannels) || prevItem?.channels || 0,
      videoHeight:
        Number(media?.height || videoStream?.height) || prevItem?.videoHeight || 0
    };
  }

  /**
   * Normalize Plex MediaContainer /playQueues JSON into Playkeys queue state
   */
  function normalizeMediaContainerQueue(mc, serverOrigin, token) {
    const metadataList = Array.isArray(mc.Metadata) ? mc.Metadata : [];
    const items = metadataList.map((item) => {
      const media0 = Array.isArray(item.Media) ? item.Media[0] : null;
      const part0 = Array.isArray(media0?.Part) ? media0.Part[0] : null;
      const streams = Array.isArray(part0?.Stream) ? part0.Stream : [];
      return normalizeQueueItem({
        meta: item,
        playQueueItemID: item.playQueueItemID,
        media: media0,
        part: part0,
        streams,
        serverOrigin,
        token
      });
    });

    return {
      playQueueID: Number(mc.playQueueID) || null,
      playQueueTitle: mc.playQueuePlaylistTitle || 'Play Queue',
      totalCount: Number(mc.playQueueTotalCount ?? mc.size ?? items.length) || items.length,
      selectedItemID: Number(mc.playQueueSelectedItemID) || null,
      selectedOffset: Number(mc.playQueueSelectedItemOffset) || 0,
      shuffled: Boolean(mc.playQueueShuffled),
      items
    };
  }

  let pendingQueueSelection = null;

  function applyPendingSelection(queue) {
    if (!queue || !pendingQueueSelection) return queue;
    if (Date.now() >= pendingQueueSelection.expiresAt) {
      pendingQueueSelection = null;
      return queue;
    }
    if (Number(queue.selectedItemID) === Number(pendingQueueSelection.itemId)) {
      pendingQueueSelection = null;
      return queue;
    }
    const idx = Array.isArray(queue.items)
      ? queue.items.findIndex((it) => Number(it.playQueueItemID) === Number(pendingQueueSelection.itemId))
      : -1;
    queue.selectedItemID = pendingQueueSelection.itemId;
    if (idx !== -1) queue.selectedOffset = idx;
    return queue;
  }

  function mergeEnrichedQueue(primaryQueue, metadataSourceQueue) {
    if (!primaryQueue) return metadataSourceQueue || null;
    if (!metadataSourceQueue || !Array.isArray(metadataSourceQueue.items)) return primaryQueue;

    const metaById = new Map();
    for (const item of metadataSourceQueue.items) {
      if (item?.playQueueItemID) {
        metaById.set(Number(item.playQueueItemID), item);
      }
    }

    const mergedItems = primaryQueue.items.map((item) => {
      const rich = item?.playQueueItemID ? metaById.get(Number(item.playQueueItemID)) : null;
      if (!rich) return item;
      return {
        ...item,
        ratingKey: item.ratingKey || rich.ratingKey,
        parentRatingKey: item.parentRatingKey || rich.parentRatingKey,
        mediaType: item.mediaType || rich.mediaType,
        episodeIndex: item.episodeIndex || rich.episodeIndex,
        year: item.year || rich.year,
        title: item.title && item.title !== 'Unknown Track' ? item.title : rich.title || item.title,
        artist: item.artist || rich.artist,
        album: item.album || rich.album,
        duration: item.duration || rich.duration,
        artworkUrl: item.artworkUrl || rich.artworkUrl,
        audioCodec: rich.audioCodec || item.audioCodec,
        videoCodec: rich.videoCodec || item.videoCodec,
        bitrate: rich.bitrate || item.bitrate,
        audioBitrate: rich.audioBitrate || item.audioBitrate,
        bitDepth: rich.bitDepth || item.bitDepth,
        samplingRate: rich.samplingRate || item.samplingRate,
        channels: rich.channels || item.channels,
        videoHeight: rich.videoHeight || item.videoHeight
      };
    });

    return {
      ...primaryQueue,
      playQueueTitle:
        metadataSourceQueue.playQueueTitle && metadataSourceQueue.playQueueTitle !== 'Play Queue'
          ? metadataSourceQueue.playQueueTitle
          : primaryQueue.playQueueTitle,
      totalCount: metadataSourceQueue.totalCount || primaryQueue.totalCount,
      shuffled: Boolean(metadataSourceQueue.shuffled ?? primaryQueue.shuffled),
      items: mergedItems
    };
  }

  function getQueueItemById(queue, itemId) {
    const idNum = Number(itemId);
    if (!queue || !Array.isArray(queue.items) || !Number.isFinite(idNum) || idNum <= 0) {
      return null;
    }
    return queue.items.find((it) => Number(it.playQueueItemID) === idNum) || null;
  }

  function recordSelectionTransition(nextId, prevId, source) {
    const nextNum = Number(nextId) || null;
    const prevNum = Number(prevId) || null;
    if (nextNum && prevNum && nextNum !== prevNum) {
      recentSelectionTransition = {
        itemId: nextNum,
        prevItemId: prevNum,
        source,
        at: Date.now()
      };
    }
    if (pendingTrackTransition && nextNum && nextNum !== pendingTrackTransition.prevSelectedId) {
      pendingTrackTransition = null;
    }
  }

  function beginTrackCommandTransition(prevSelectedId) {
    bridgeState.trackActionEpoch += 1;
    bridgeState.queueFetchEpoch += 1;
    clearTimeout(queueRefreshTimer);
    recentSelectionTransition = null;
    const prevIdNum = Number(prevSelectedId) || null;
    const prevItem = getQueueItemById(queueStore.queue, prevIdNum);
    pendingTrackTransition = {
      prevSelectedId: prevIdNum,
      prevTitle:
        (prevItem?.title && prevItem.title !== 'Unknown Track' ? prevItem.title : '') ||
        (window.navigator?.mediaSession?.metadata?.title || ''),
      actionEpoch: bridgeState.trackActionEpoch,
      expiresAt: Date.now() + 1500
    };
  }

  function resolveReconciledSelection(
    resolvedQueue,
    { reduxQueue = null, normalized = null, existingQueue = null, preserveExistingSelection = false } = {}
  ) {
    if (!resolvedQueue || !Array.isArray(resolvedQueue.items) || resolvedQueue.items.length === 0) {
      return resolvedQueue;
    }
    if (pendingQueueSelection && Date.now() < pendingQueueSelection.expiresAt) {
      return applyPendingSelection(resolvedQueue);
    }

    const qId = resolvedQueue.playQueueID || null;
    const sameExisting =
      existingQueue &&
      (!qId || !existingQueue.playQueueID || existingQueue.playQueueID === qId)
        ? existingQueue
        : null;
    const sameRedux =
      reduxQueue && (!qId || !reduxQueue.playQueueID || reduxQueue.playQueueID === qId)
        ? reduxQueue
        : null;

    const existingId = Number(sameExisting?.selectedItemID) || null;
    const reduxId = Number(sameRedux?.selectedItemID) || null;
    const serverId = Number(normalized?.selectedItemID) || null;
    const hasExisting = Boolean(existingId && getQueueItemById(resolvedQueue, existingId));
    const hasRedux = Boolean(reduxId && getQueueItemById(resolvedQueue, reduxId));
    const hasServer = Boolean(serverId && getQueueItemById(resolvedQueue, serverId));

    const msTitle = (window.navigator?.mediaSession?.metadata?.title || '').trim();
    const matchesMs = (id) => {
      if (!msTitle || !id) return false;
      const item = getQueueItemById(resolvedQueue, id);
      return Boolean(item && titlesRoughlyMatch(item.title, msTitle));
    };

    let chosenId = resolvedQueue.selectedItemID;

    if (preserveExistingSelection && hasExisting) {
      chosenId = existingId;
    } else if (
      hasExisting &&
      recentSelectionTransition &&
      Date.now() - recentSelectionTransition.at < 4000 &&
      Number(recentSelectionTransition.itemId) === existingId
    ) {
      const prevId = Number(recentSelectionTransition.prevItemId) || null;
      const reduxMovedToThird = hasRedux && reduxId !== existingId && reduxId !== prevId;
      const serverMovedToThird = hasServer && serverId !== existingId && serverId !== prevId;
      if (reduxMovedToThird && matchesMs(reduxId)) {
        chosenId = reduxId;
      } else if (serverMovedToThird && matchesMs(serverId)) {
        chosenId = serverId;
      } else if (reduxMovedToThird && !msTitle) {
        chosenId = reduxId;
      } else if (serverMovedToThird && !msTitle) {
        chosenId = serverId;
      } else {
        chosenId = existingId;
      }
    } else if (msTitle) {
      if (!matchesMs(chosenId)) {
        if (hasServer && matchesMs(serverId)) {
          chosenId = serverId;
        } else if (hasRedux && matchesMs(reduxId)) {
          chosenId = reduxId;
        } else if (hasExisting && matchesMs(existingId)) {
          chosenId = existingId;
        }
      }
    } else if (hasServer && hasRedux && serverId !== reduxId && existingId === reduxId) {
      chosenId = serverId;
    }

    if (chosenId && Number(chosenId) !== Number(resolvedQueue.selectedItemID)) {
      const idx = resolvedQueue.items.findIndex((it) => Number(it.playQueueItemID) === Number(chosenId));
      resolvedQueue.selectedItemID = Number(chosenId);
      if (idx !== -1) resolvedQueue.selectedOffset = idx;
    }

    return applyPendingSelection(resolvedQueue);
  }

  function reconcileQueueWithRedux(
    normalized,
    { requireMatchingQueueId = false, preserveExistingSelection = false } = {}
  ) {
    const existingQueue = queueStore.queue;
    const reduxQueue = buildQueueFromRedux();
    let resolvedQueue = normalized;
    const idsCompatible =
      reduxQueue &&
      Array.isArray(reduxQueue.items) &&
      reduxQueue.items.length > 0 &&
      (requireMatchingQueueId
        ? Boolean(normalized.playQueueID && reduxQueue.playQueueID === normalized.playQueueID)
        : !normalized.playQueueID || reduxQueue.playQueueID === normalized.playQueueID);

    if (idsCompatible) {
      const reduxHasSelected =
        !normalized.selectedItemID ||
        reduxQueue.items.some((it) => Number(it.playQueueItemID) === Number(normalized.selectedItemID));
      if (reduxHasSelected) {
        resolvedQueue = mergeEnrichedQueue(reduxQueue, normalized);
      } else if (
        reduxQueue.selectedItemID &&
        normalized.items.some((it) => Number(it.playQueueItemID) === Number(reduxQueue.selectedItemID))
      ) {
        normalized.selectedItemID = reduxQueue.selectedItemID;
        normalized.selectedOffset = reduxQueue.selectedOffset;
      }
    }

    return resolveReconciledSelection(resolvedQueue, {
      reduxQueue,
      normalized,
      existingQueue,
      preserveExistingSelection
    });
  }

  async function fetchPlayQueueFromStoredUrl() {
    if (!queueStore.lastQueueUrl) return null;
    const fetchSeq = ++activeQueueFetchSeq;
    const startFetchEpoch = bridgeState.queueFetchEpoch;
    const startActionEpoch = bridgeState.trackActionEpoch;
    try {
      const fetchFn = window.__PLAYKEYS_ORIG_FETCH__ || window.fetch;
      const parsedUrl = new URL(queueStore.lastQueueUrl);
      const token =
        parsedUrl.searchParams.get('X-Plex-Token') ||
        (parsedUrl.origin === queueStore.serverOrigin ? queueStore.token : '');
      parsedUrl.searchParams.delete('X-Plex-Token');
      const headers = { Accept: 'application/json' };
      if (token) headers['X-Plex-Token'] = token;
      const res = await fetchFn(parsedUrl.toString(), { headers });
      if (fetchSeq !== activeQueueFetchSeq || startActionEpoch !== bridgeState.trackActionEpoch) {
        return null;
      }
      if (!res.ok) {
        if (res.status === 401 || res.status === 403 || res.status === 404) {
          queueStore.lastQueueUrl = '';
        }
        return null;
      }
      const data = await res.json();
      if (fetchSeq !== activeQueueFetchSeq || startActionEpoch !== bridgeState.trackActionEpoch) {
        return null;
      }
      if (data?.MediaContainer) {
        const normalized = normalizeMediaContainerQueue(data.MediaContainer, parsedUrl.origin, token);
        queueStore.queue = reconcileQueueWithRedux(normalized, {
          preserveExistingSelection: startFetchEpoch !== bridgeState.queueFetchEpoch
        });
        broadcastQueueUpdate();
        return queueStore.queue;
      }
    } catch {
      // Ignore transient network errors
    }
    return null;
  }

  function scheduleQueueRefresh(delayMs = 350) {
    clearTimeout(queueRefreshTimer);
    queueRefreshTimer = setTimeout(async () => {
      const startActionEpoch = bridgeState.trackActionEpoch;
      const startFetchEpoch = bridgeState.queueFetchEpoch;
      const fetched = await fetchPlayQueueFromStoredUrl();
      if (!fetched && startActionEpoch === bridgeState.trackActionEpoch && startFetchEpoch === bridgeState.queueFetchEpoch) {
        const reduxQueue = buildQueueFromRedux();
        if (reduxQueue) {
          queueStore.queue = resolveReconciledSelection(
            queueStore.queue && queueStore.queue.playQueueID === reduxQueue.playQueueID
              ? mergeEnrichedQueue(reduxQueue, queueStore.queue)
              : reduxQueue,
            { reduxQueue, existingQueue: queueStore.queue }
          );
          broadcastQueueUpdate();
        }
      }
    }, delayMs);
  }

  let trackCommandQueueTimer = null;
  let trackCommandSyncSeq = 0;

  /**
   * Ensure next/previous media key commands promptly sync metadata and Play Queue
   * selection even if Plex delays emitting a /:/timeline request.
   */
  function scheduleTrackCommandQueueSync(prevSelectedId) {
    const syncSeq = ++trackCommandSyncSeq;
    clearTimeout(trackCommandQueueTimer);
    trackCommandQueueTimer = setTimeout(() => {
      checkAndBroadcastMetadata();
      if (syncSeq !== trackCommandSyncSeq || window.__PLAYKEYS_BRIDGE_DISABLED__) {
        return;
      }

      const currentSelectedId = queueStore.queue?.selectedItemID ?? null;
      if (queueStore.queue && currentSelectedId !== prevSelectedId) {
        return;
      }

      const reduxQueue = buildQueueFromRedux();
      if (reduxQueue && reduxQueue.selectedItemID && reduxQueue.selectedItemID !== prevSelectedId) {
        const merged =
          queueStore.queue && queueStore.queue.playQueueID === reduxQueue.playQueueID
            ? mergeEnrichedQueue(reduxQueue, queueStore.queue)
            : reduxQueue;
        queueStore.queue = applyPendingSelection(merged);
        recordSelectionTransition(queueStore.queue.selectedItemID, prevSelectedId, 'trackCommand');
        bridgeState.queueFetchEpoch += 1;
        broadcastQueueUpdate();
        if (queueStore.lastQueueUrl) {
          scheduleQueueRefresh(250);
        }
        return;
      }

      if (queueStore.lastQueueUrl) {
        scheduleQueueRefresh(150);
      }
    }, 200);
  }

  function handleCapturedNetworkPayload(urlStr, data, netMeta = null) {
    if (!urlStr) return;
    let parsed;
    try {
      parsed = new URL(urlStr, window.location.origin);
    } catch {
      return;
    }

    const tokenParam = parsed.searchParams.get('X-Plex-Token');
    const recordOriginToken = () => {
      if (tokenParam) {
        if (queueStore.serverOrigin && parsed.origin !== queueStore.serverOrigin) {
          queueStore.lastQueueUrl = '';
        }
        queueStore.serverOrigin = parsed.origin;
        queueStore.token = tokenParam;
      }
      return tokenParam || (parsed.origin === queueStore.serverOrigin ? queueStore.token : '');
    };

    if (/\/playQueues(\/|\?|$)/i.test(parsed.pathname) && data?.MediaContainer) {
      if (netMeta?.method === 'DELETE') {
        return;
      }
      const pqIdMatch = /\/playQueues\/(\d+)/i.exec(parsed.pathname);
      const pqId = pqIdMatch?.[1] || data.MediaContainer.playQueueID;
      const activeReduxPqId =
        getPlexReduxStore()?.getState?.()?.ui?.audioVideoPlayer?.playQueue?.playQueueID;
      if (
        activeReduxPqId &&
        pqId &&
        Number(pqId) !== Number(activeReduxPqId) &&
        netMeta?.method !== 'POST'
      ) {
        return;
      }
      const originToken = recordOriginToken();
      if (pqId) {
        queueStore.lastQueueUrl = `${parsed.origin}/playQueues/${pqId}?own=1`;
      }
      const normalized = normalizeMediaContainerQueue(
        data.MediaContainer,
        parsed.origin,
        originToken
      );
      const staleByAction =
        netMeta && netMeta.actionEpoch !== undefined && netMeta.actionEpoch !== bridgeState.trackActionEpoch;
      const staleByFetch =
        netMeta && netMeta.fetchEpoch !== undefined && netMeta.fetchEpoch !== bridgeState.queueFetchEpoch;
      queueStore.queue = reconcileQueueWithRedux(normalized, {
        requireMatchingQueueId: true,
        preserveExistingSelection: Boolean(staleByAction || staleByFetch)
      });
      broadcastQueueUpdate();
      return;
    }

    if (/\/:\/timeline/i.test(parsed.pathname)) {
      if (netMeta && netMeta.actionEpoch !== undefined && netMeta.actionEpoch !== bridgeState.trackActionEpoch) {
        return;
      }
      if (netMeta && netMeta.seq !== undefined) {
        if (netMeta.seq < bridgeState.lastHandledTimelineSeq) {
          return;
        }
        bridgeState.lastHandledTimelineSeq = netMeta.seq;
      }

      const originToken = recordOriginToken();
      const pqItemId = Number(parsed.searchParams.get('playQueueItemID'));
      const timelineState = (parsed.searchParams.get('state') || '').trim().toLowerCase();
      const containerKey = parsed.searchParams.get('containerKey') || '';
      const pqMatch = /\/playQueues\/(\d+)/i.exec(containerKey);
      if (pqMatch && originToken && !matchesStoredQueueUrl(parsed.origin, pqMatch[1])) {
        queueStore.lastQueueUrl = `${parsed.origin}/playQueues/${pqMatch[1]}?own=1`;
        scheduleQueueRefresh(100);
      }

      if (queueStore.queue && Number.isFinite(pqItemId) && pqItemId > 0) {
        if (pendingQueueSelection && Date.now() < pendingQueueSelection.expiresAt) {
          if (pqItemId === pendingQueueSelection.itemId) {
            pendingQueueSelection = null;
          } else {
            return;
          }
        }
        if (timelineState === 'stopped' && queueStore.queue.selectedItemID && queueStore.queue.selectedItemID !== pqItemId) {
          return;
        }
        if (
          pendingTrackTransition &&
          Date.now() < pendingTrackTransition.expiresAt &&
          pqItemId === pendingTrackTransition.prevSelectedId
        ) {
          const msTitle = (window.navigator?.mediaSession?.metadata?.title || '').trim();
          const mediaChangedAway =
            Boolean(msTitle && pendingTrackTransition.prevTitle) &&
            !titlesRoughlyMatch(pendingTrackTransition.prevTitle, msTitle);
          if (timelineState === 'stopped' || timelineState === 'paused' || mediaChangedAway) {
            return;
          }
        }
        if (
          recentSelectionTransition &&
          Date.now() - recentSelectionTransition.at < 2000 &&
          pqItemId === Number(recentSelectionTransition.prevItemId) &&
          queueStore.queue.selectedItemID === Number(recentSelectionTransition.itemId)
        ) {
          const msTitle = (window.navigator?.mediaSession?.metadata?.title || '').trim();
          const currentItem = getQueueItemById(queueStore.queue, queueStore.queue.selectedItemID);
          const incomingItem = getQueueItemById(queueStore.queue, pqItemId);
          const currentMatchesMs = Boolean(msTitle && currentItem && titlesRoughlyMatch(currentItem.title, msTitle));
          const incomingMatchesMs = Boolean(msTitle && incomingItem && titlesRoughlyMatch(incomingItem.title, msTitle));
          if (timelineState === 'paused' || (currentMatchesMs && !incomingMatchesMs)) {
            return;
          }
        }
        if (queueStore.queue.selectedItemID !== pqItemId) {
          const prevId = queueStore.queue.selectedItemID;
          queueStore.queue.selectedItemID = pqItemId;
          const idx = queueStore.queue.items.findIndex((it) => Number(it.playQueueItemID) === pqItemId);
          if (idx !== -1) {
            queueStore.queue.selectedOffset = idx;
          }
          recordSelectionTransition(pqItemId, prevId, 'timeline');
          bridgeState.queueFetchEpoch += 1;
          broadcastQueueUpdate();
          scheduleQueueRefresh(350);
        }
      }
    }
  }

  window.__PLAYKEYS_ON_NET_PAYLOAD__ = handleCapturedNetworkPayload;

  function installNetHooks() {
    if (window.__PLAYKEYS_NET_HOOKED__) return;
    window.__PLAYKEYS_NET_HOOKED__ = true;

    const origFetch = window.fetch;
    if (typeof origFetch === 'function') {
      window.__PLAYKEYS_ORIG_FETCH__ = origFetch;
      const wrappedFetch = async function (...args) {
        const reqUrl =
          typeof args[0] === 'string'
            ? args[0]
            : args[0]?.url || args[0]?.href || '';
        const reqMethod = String(
          args[1]?.method || (typeof args[0] === 'object' && args[0]?.method) || 'GET'
        ).toUpperCase();
        const isTimelineReq = /\/:\/timeline/i.test(reqUrl);
        const isPlayQueueReq = /\/playQueues(\/|\?|$)/i.test(reqUrl);
        const sharedState = window.__PLAYKEYS_BRIDGE_STATE__;
        const netMeta =
          !window.__PLAYKEYS_BRIDGE_DISABLED__ && sharedState && (isTimelineReq || isPlayQueueReq)
            ? {
                actionEpoch: sharedState.trackActionEpoch,
                fetchEpoch: sharedState.queueFetchEpoch,
                seq: isTimelineReq ? ++sharedState.timelineDispatchSeq : 0,
                method: reqMethod
              }
            : null;
        const res = await origFetch.apply(this, args);
        if (window.__PLAYKEYS_BRIDGE_DISABLED__) {
          return res;
        }
        try {
          const contentType = res.headers?.get?.('content-type') || '';
          const canParseJson =
            res.ok &&
            isPlayQueueReq &&
            res.status !== 204 &&
            reqMethod !== 'HEAD' &&
            reqMethod !== 'DELETE' &&
            (!contentType || /json/i.test(contentType));
          if (canParseJson) {
            res
              .clone()
              .json()
              .then((data) => window.__PLAYKEYS_ON_NET_PAYLOAD__?.(reqUrl, data, netMeta))
              .catch(() => {});
          } else if (isTimelineReq) {
            window.__PLAYKEYS_ON_NET_PAYLOAD__?.(reqUrl, null, netMeta);
          }
        } catch {
          // Never interfere with app fetch
        }
        return res;
      };
      window.__PLAYKEYS_WRAPPED_FETCH__ = wrappedFetch;
      window.fetch = wrappedFetch;
    }

    const origOpen = XMLHttpRequest.prototype.open;
    const origSend = XMLHttpRequest.prototype.send;
    window.__PLAYKEYS_ORIG_XHR_OPEN__ = origOpen;
    window.__PLAYKEYS_ORIG_XHR_SEND__ = origSend;

    const wrappedXhrOpen = function (method, url, ...rest) {
      if (!window.__PLAYKEYS_BRIDGE_DISABLED__) {
        this.__playkeysReqUrl = typeof url === 'string' ? url : String(url || '');
        this.__playkeysReqMethod = String(method || 'GET').toUpperCase();
      }
      return origOpen.call(this, method, url, ...rest);
    };
    window.__PLAYKEYS_WRAPPED_XHR_OPEN__ = wrappedXhrOpen;
    XMLHttpRequest.prototype.open = wrappedXhrOpen;

    const wrappedXhrSend = function (...args) {
      if (!window.__PLAYKEYS_BRIDGE_DISABLED__) {
        const reqUrl = this.__playkeysReqUrl || '';
        const isTimelineReq = /\/:\/timeline/i.test(reqUrl);
        const isPlayQueueReq = /\/playQueues(\/|\?|$)/i.test(reqUrl);
        const sharedState = window.__PLAYKEYS_BRIDGE_STATE__;
        this.__playkeysNetMeta =
          sharedState && (isTimelineReq || isPlayQueueReq)
            ? {
                actionEpoch: sharedState.trackActionEpoch,
                fetchEpoch: sharedState.queueFetchEpoch,
                seq: isTimelineReq ? ++sharedState.timelineDispatchSeq : 0,
                method: this.__playkeysReqMethod || 'GET'
              }
            : null;
      }
      if (!window.__PLAYKEYS_BRIDGE_DISABLED__ && !this.__playkeysHooked) {
        this.__playkeysHooked = true;
        this.addEventListener('load', function () {
          if (window.__PLAYKEYS_BRIDGE_DISABLED__) return;
          if (this.status < 200 || this.status >= 300) return;
          const reqUrl = this.__playkeysReqUrl || '';
          const netMeta = this.__playkeysNetMeta || null;
          if (netMeta?.method === 'DELETE' || netMeta?.method === 'HEAD') return;
          try {
            if (/\/playQueues(\/|\?|$)/i.test(reqUrl)) {
              let data = null;
              if (this.responseType === 'json' && this.response) {
                data = this.response;
              } else if (
                (this.responseType === '' || this.responseType === 'text') &&
                typeof this.responseText === 'string' &&
                this.responseText.trim().startsWith('{')
              ) {
                data = JSON.parse(this.responseText);
              }
              if (data) {
                window.__PLAYKEYS_ON_NET_PAYLOAD__?.(reqUrl, data, netMeta);
              }
            } else if (/\/:\/timeline/i.test(reqUrl)) {
              window.__PLAYKEYS_ON_NET_PAYLOAD__?.(reqUrl, null, netMeta);
            }
          } catch {
            // Ignore parse errors
          }
        });
      }
      return origSend.apply(this, args);
    };
    window.__PLAYKEYS_WRAPPED_XHR_SEND__ = wrappedXhrSend;
    XMLHttpRequest.prototype.send = wrappedXhrSend;
  }

  /**
   * Locate Play Queue DOM controls and rendered item rows
   */
  function findPlayQueueScroller() {
    return document.querySelector('[class*="AudioVideoPlayQueue-content-"]');
  }

  function findButtonByA11yLabel(pattern, scope = document) {
    const buttons = scope.querySelectorAll('button');
    for (const btn of buttons) {
      const label = (
        btn.getAttribute('aria-label') ||
        btn.getAttribute('title') ||
        btn.getAttribute('aria-description') ||
        btn.textContent ||
        ''
      ).trim();
      if (pattern.test(label)) {
        return btn;
      }
    }
    return null;
  }

  function isElementVisible(el) {
    return Boolean(el && (el.offsetWidth > 0 || el.offsetHeight > 0 || el.getClientRects().length > 0));
  }

  function findPlayQueueButton(explicitScope = null) {
    const playerRoots = explicitScope
      ? [explicitScope]
      : [
          ...Array.from(document.querySelectorAll('[class*="PlayerControls-"], [class*="PlayerContainer-"]')),
          document
        ];

    const explicitSelectors = [
      'button[aria-label="Play Queue"]',
      'button[title="Play Queue"]',
      'button[aria-description="Play Queue"]',
      'button[data-testid*="playQueue" i]',
      'button[class*="playQueue" i]'
    ];

    for (const root of playerRoots) {
      for (const sel of explicitSelectors) {
        try {
          const matches = Array.from(root.querySelectorAll(sel));
          const visible = matches.find(isElementVisible);
          if (visible) return visible;
        } catch {
          // Ignore unsupported selector
        }
      }
    }

    const volBtns = Array.from(
      (explicitScope || document).querySelectorAll('button[class*="PlayerControls-volumeButton-"]')
    );
    const volBtn = volBtns.find(isElementVisible) || volBtns[0] || null;
    if (volBtn) {
      const directPrev = volBtn.previousElementSibling;
      if (directPrev && directPrev.tagName === 'BUTTON' && isElementVisible(directPrev)) return directPrev;
      const wrapperPrev = volBtn.parentElement?.previousElementSibling;
      if (wrapperPrev) {
        if (wrapperPrev.tagName === 'BUTTON' && isElementVisible(wrapperPrev)) return wrapperPrev;
        const nestedBtn = wrapperPrev.querySelector('button');
        if (nestedBtn && isElementVisible(nestedBtn)) return nestedBtn;
      }
    }

    const playerScope =
      explicitScope ||
      document.querySelector('[class*="PlayerContainer-"], [class*="PlayerControls-"]') ||
      document;
    const byLabel = findButtonByA11yLabel(/^play queue$/i, playerScope);
    return isElementVisible(byLabel) ? byLabel : null;
  }

  function findMinimizePlayerButton() {
    const playerScope =
      document.querySelector('[class*="Player-fullPlayerContainer-"]') ||
      document.querySelector('[class*="PlayerContainer-"], [class*="PlayerControls-"]') ||
      document;
    const explicit = playerScope.querySelector(
      'button[aria-label="Minimize Player"], button[title="Minimize Player"], button[aria-description="Minimize Player"], button[data-testid*="minimize" i], button[class*="minimize" i]'
    );
    if (isElementVisible(explicit)) return explicit;

    return (
      findButtonByA11yLabel(/^minimize player$/i, playerScope) ||
      playerScope.querySelector(
        '[class*="Player-fullPlayerContainer-"] button[class*="close" i], [class*="Player-fullPlayerContainer-"] button[class*="chevron" i]'
      )
    );
  }

  function dispatchRealClick(targetEl) {
    if (!targetEl) return false;
    const rect = targetEl.getBoundingClientRect();
    const clientX = rect.width > 0 ? rect.left + rect.width / 2 : 0;
    const clientY = rect.height > 0 ? rect.top + rect.height / 2 : 0;

    dispatchPointerDragStart(targetEl, clientX, clientY, { includeMouse: true });
    dispatchPointerDragEnd(targetEl, clientX, clientY, { includeMouse: true });
    targetEl.click();
    return true;
  }

  function getRowPlayButton(row) {
    return row?.querySelector(
      'button[class*="MetadataPosterButtonCard-playButton-"], button[class*="PlayButton-playButton-"]'
    ) || null;
  }

  function getRenderedQueueRows() {
    const scroller = findPlayQueueScroller();
    if (!scroller) return [];

    const btns = Array.from(
      scroller.querySelectorAll(
        'button[class*="MetadataPosterButtonCard-playButton-"], button[class*="PlayButton-playButton-"]'
      )
    );

    const rows = [];
    const seen = new Set();
    for (const btn of btns) {
      let el = btn.parentElement;
      let steps = 0;
      while (el && el !== scroller && steps < 14) {
        if (el.querySelector('a')) {
          break;
        }
        el = el.parentElement;
        steps += 1;
      }
      const row = el && el !== scroller ? el : btn.parentElement;
      if (row && !seen.has(row)) {
        seen.add(row);
        rows.push(row);
      }
    }
    return rows;
  }

  function extractFiberItemFromElement(el, maxHops = 40) {
    if (!el) return null;
    const fiberKey = Object.keys(el).find(
      (k) => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$')
    );
    let fiber = fiberKey ? el[fiberKey] : null;
    let steps = 0;
    while (fiber && steps < maxHops) {
      const props = fiber.memoizedProps || fiber.pendingProps;
      const candidate =
        props?.item ||
        props?.playQueueItem ||
        props?.metadata ||
        props?.track ||
        props?.mediaItem ||
        props?.data ||
        (props && (props.playQueueItemID || props.ratingKey) ? props : null);
      if (candidate && (candidate.playQueueItemID || candidate.ratingKey || candidate.title)) {
        return candidate;
      }
      fiber = fiber.return;
      steps += 1;
    }
    return null;
  }

  function extractFiberItem(row) {
    return (
      extractFiberItemFromElement(row) ||
      extractFiberItemFromElement(getRowPlayButton(row))
    );
  }

  function scrapePlayQueueFromDom() {
    const scroller = findPlayQueueScroller();
    if (!scroller) return null;
    const rows = getRenderedQueueRows();
    if (rows.length === 0) return null;

    let selectedItemID = null;
    let selectedOffset = 0;

    const items = rows.map((row, idx) => {
      const fiberItem = extractFiberItem(row);
      const links = Array.from(row.querySelectorAll('a'));
      const playBtn = getRowPlayButton(row);
      const img = row.querySelector('img');
      const removeBtn = row.querySelector('[class*="AudioVideoPlayQueueItem-removeButton-"]');

      const titleFromLabel = (playBtn?.getAttribute('aria-label') || '')
        .replace(/^Play\s+(Play\s+)?/i, '')
        .trim();
      const title = fiberItem?.title || links[0]?.textContent?.trim() || titleFromLabel || 'Unknown Track';
      const artist =
        fiberItem?.originalTitle ||
        fiberItem?.grandparentTitle ||
        links[1]?.textContent?.trim() ||
        '';
      const album = fiberItem?.parentTitle || links[2]?.textContent?.trim() || '';
      const durationMatches = Array.from(
        (row.textContent || '').matchAll(/\b(?:(\d+):)?(\d+):(\d{2})\b/g)
      );
      const lastDurationMatch = durationMatches.length > 0 ? durationMatches[durationMatches.length - 1] : null;
      const durationFromText = lastDurationMatch
        ? (lastDurationMatch[1] ? parseInt(lastDurationMatch[1], 10) * 3600 : 0) +
          parseInt(lastDurationMatch[2], 10) * 60 +
          parseInt(lastDurationMatch[3], 10)
        : 0;
      const duration = durationMsToSeconds(fiberItem?.duration) || durationFromText;

      const pqItemId = Number(fiberItem?.playQueueItemID) || -(idx + 1);
      if (!removeBtn && selectedItemID === null) {
        selectedItemID = pqItemId;
        selectedOffset = idx;
      }

      return {
        playQueueItemID: pqItemId,
        ratingKey: fiberItem?.ratingKey ? String(fiberItem.ratingKey) : '',
        parentRatingKey: fiberItem?.parentRatingKey ? String(fiberItem.parentRatingKey) : '',
        title,
        artist,
        album,
        duration,
        artworkUrl: img?.src || ''
      };
    });

    const headerText = document.querySelector('[class*="AudioVideoPlayQueue-"]')?.textContent || '';
    const countMatch = /(\d[\d,]*)\s+items?/i.exec(headerText);
    const totalCount = countMatch
      ? parseInt(countMatch[1].replace(/,/g, ''), 10)
      : items.length;

    return {
      playQueueID: queueStore.queue?.playQueueID || null,
      playQueueTitle: queueStore.queue?.playQueueTitle || 'Play Queue',
      totalCount,
      selectedItemID,
      selectedOffset,
      shuffled: queueStore.queue?.shuffled || false,
      items
    };
  }

  async function waitForQueueRows(timeoutMs = 600) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const rows = getRenderedQueueRows();
      if (rows.length > 0) return rows;
      await new Promise((r) => setTimeout(r, 25));
    }
    return getRenderedQueueRows();
  }

  let hiddenOverlayDepth = 0;

  /**
   * Temporarily hide Plex's full-screen player / Play Queue overlay while
   * performing a background DOM peek or item selection so the UI never flashes.
   */
  async function withHiddenPlayQueueOverlay(fn) {
    const styleId = 'playkeys-hide-queue-overlay';
    hiddenOverlayDepth += 1;
    let styleEl = document.getElementById(styleId);
    if (!styleEl) {
      styleEl = document.createElement('style');
      styleEl.id = styleId;
      styleEl.textContent =
        '[class*="Player-fullPlayerContainer-"], [class*="AudioVideoPlayQueue-"] { opacity: 0 !important; pointer-events: none !important; transition: none !important; animation: none !important; }';
      (document.head || document.documentElement).appendChild(styleEl);
    }

    try {
      return await fn();
    } finally {
      // Allow Plex a brief moment to collapse the full-screen player before unhiding
      await new Promise((r) => setTimeout(r, 60));
      hiddenOverlayDepth = Math.max(0, hiddenOverlayDepth - 1);
      if (hiddenOverlayDepth === 0) {
        const el = document.getElementById(styleId);
        if (el) el.remove();
      }
    }
  }

  function buildQueueFromRedux() {
    try {
      const store = getPlexReduxStore();
      if (!store) return null;
      const state = store.getState();
      const avp = state?.ui?.audioVideoPlayer;
      const pq = avp?.playQueue;
      const pqItems = Array.isArray(pq?.playQueueItems) ? pq.playQueueItems : null;
      if (!pq || !pqItems || pqItems.length === 0) return null;

      const server = avp?.serverEntityID ? state?.entities?.servers?.[avp.serverEntityID] : null;
      const { serverOrigin, token } = syncServerCredentials(server?.uri, server?.accessToken);
      if (pq.playQueueID && serverOrigin && !matchesStoredQueueUrl(serverOrigin, pq.playQueueID)) {
        queueStore.lastQueueUrl = `${serverOrigin}/playQueues/${pq.playQueueID}?own=1`;
      }

      const pqEntities = state?.entities?.playQueueItems || {};
      const metaEntities = state?.entities?.metadataItems || {};
      const existingById = new Map();
      if (Array.isArray(queueStore.queue?.items)) {
        for (const prev of queueStore.queue.items) {
          if (prev?.playQueueItemID) existingById.set(Number(prev.playQueueItemID), prev);
        }
      }

      const items = pqItems
        .map((entityId) => {
          const pqRec = pqEntities[entityId];
          const meta = pqRec?.metadataItem ? metaEntities[pqRec.metadataItem] : null;
          if (!pqRec && !meta) return null;
          const pqItemId = Number(pqRec?.playQueueItemID) || null;
          const prev = pqItemId ? existingById.get(pqItemId) : null;
          const { media, part, streams } = extractReduxMediaParts(state, meta);
          return normalizeQueueItem({
            meta,
            playQueueItemID: pqItemId,
            media,
            part,
            streams,
            serverOrigin,
            token,
            prevItem: prev
          });
        })
        .filter(Boolean);

      if (items.length === 0) return null;

      return applyPendingSelection({
        playQueueID: Number(pq.playQueueID) || null,
        playQueueTitle: queueStore.queue?.playQueueTitle || 'Play Queue',
        totalCount: Number(pq.playQueueTotalCount ?? pq.length ?? items.length) || items.length,
        selectedItemID: Number(pq.playQueueSelectedItemID) || null,
        selectedOffset: Number(pq.playQueueSelectedItemOffset ?? pq.currentIndex) || 0,
        shuffled: Boolean(pq.playQueueShuffled),
        items
      });
    } catch {
      return null;
    }
  }

  async function refreshPlayQueue(allowDomPeek = false) {
    // Run first so queueStore.lastQueueUrl can be hydrated from Redux before fetching server metadata
    const reduxQueue = buildQueueFromRedux();

    if (queueStore.lastQueueUrl) {
      const fetched = await fetchPlayQueueFromStoredUrl();
      if (fetched) return fetched;
    }

    if (reduxQueue) {
      queueStore.queue = reduxQueue;
      broadcastQueueUpdate();
      return reduxQueue;
    }

    if (findPlayQueueScroller()) {
      const scraped = scrapePlayQueueFromDom();
      if (scraped) {
        queueStore.queue = scraped;
        broadcastQueueUpdate();
        return scraped;
      }
    }

    if (allowDomPeek) {
      const openBtn = findPlayQueueButton();
      if (openBtn) {
        const fullPlayerWasOpen = Boolean(
          document.querySelector('[class*="Player-fullPlayerContainer-"]')
        );
        const scraped = await withHiddenPlayQueueOverlay(async () => {
          let result = null;
          try {
            dispatchRealClick(openBtn);
            await waitForQueueRows(700);
            result = scrapePlayQueueFromDom();
          } finally {
            if (!fullPlayerWasOpen) {
              dispatchRealClick(findMinimizePlayerButton());
            }
          }
          return result;
        });
        if (scraped) {
          queueStore.queue = scraped;
          broadcastQueueUpdate();
          return scraped;
        }
      }
    }

    return queueStore.queue;
  }

  function matchRowInList(rows, payload, allowIndexFallback = true) {
    if (!rows || rows.length === 0) return null;

    // 1. Match by React fiber playQueueItemID
    if (payload.playQueueItemID && payload.playQueueItemID > 0) {
      for (const row of rows) {
        const fiberItem = extractFiberItem(row);
        if (fiberItem && Number(fiberItem.playQueueItemID) === Number(payload.playQueueItemID)) {
          return row;
        }
      }
    }

    // 2. Match by React fiber ratingKey (resilient across metadata refreshes)
    if (payload.ratingKey) {
      const targetRatingKey = String(payload.ratingKey);
      for (const row of rows) {
        const fiberItem = extractFiberItem(row);
        if (fiberItem && fiberItem.ratingKey && String(fiberItem.ratingKey) === targetRatingKey) {
          return row;
        }
      }
    }

    // 3. Match by title + artist (then title-only fallback)
    if (payload.title) {
      const targetTitle = payload.title.trim().toLowerCase();
      const targetArtist = (payload.artist || '').trim().toLowerCase();
      let titleOnlyMatch = null;
      for (const row of rows) {
        const playBtn = getRowPlayButton(row);
        const label = (playBtn?.getAttribute('aria-label') || '')
          .replace(/^Play\s+(Play\s+)?/i, '')
          .trim()
          .toLowerCase();
        const firstLink = row.querySelector('a')?.textContent?.trim().toLowerCase() || '';
        const titleMatches = label === targetTitle || firstLink === targetTitle;
        if (!titleMatches) continue;
        if (!titleOnlyMatch) titleOnlyMatch = row;
        if (!targetArtist || (row.textContent || '').toLowerCase().includes(targetArtist)) {
          return row;
        }
      }
      if (titleOnlyMatch) {
        return titleOnlyMatch;
      }
    }

    // 4. Fallback by index only when caller explicitly permits positional matching
    if (
      allowIndexFallback &&
      Number.isInteger(payload.index) &&
      payload.index >= 0 &&
      payload.index < rows.length
    ) {
      return rows[payload.index];
    }

    return null;
  }

  function scrollQueueTo(scroller, top) {
    scroller.scrollTop = top;
    scroller.dispatchEvent(new Event('scroll', { bubbles: false }));
  }

  async function findVirtualizedQueueRow(payload, { deadlineMs = 4500, maxSteps = 80 } = {}) {
    const deadline = Date.now() + deadlineMs;
    let rows = await waitForQueueRows(Math.min(1100, deadlineMs));
    if (!rows || rows.length === 0) return null;

    let matched = matchRowInList(rows, payload, false);
    if (matched) return matched;

    const scroller = findPlayQueueScroller();
    if (scroller && scroller.scrollHeight > scroller.clientHeight + 20) {
      const originalScrollTop = scroller.scrollTop;
      const maxScroll = scroller.scrollHeight - scroller.clientHeight;
      const totalItems = queueStore.queue?.items?.length || 0;

      // Try jumping near the proportional offset first when the window index is known
      if (totalItems > 0 && Number.isInteger(payload.index) && payload.index >= 0) {
        const approxRatio = payload.index / Math.max(1, totalItems - 1);
        scrollQueueTo(scroller, Math.round(maxScroll * approxRatio));
        await new Promise((r) => setTimeout(r, 70));
        rows = getRenderedQueueRows();
        matched = matchRowInList(rows, payload, false);
        if (matched) return matched;
      }

      // Sweep through the virtualized list with bounded step count & wall-clock deadline
      const step = Math.max(180, Math.floor(scroller.clientHeight * 0.7));
      let steps = 0;
      for (
        let pos = 0;
        pos <= maxScroll + step && pos <= maxScroll * 1.1 && steps < maxSteps && Date.now() < deadline;
        pos += step, steps += 1
      ) {
        scrollQueueTo(scroller, Math.min(maxScroll, pos));
        await new Promise((r) => setTimeout(r, 50));
        rows = getRenderedQueueRows();
        matched = matchRowInList(rows, payload, false);
        if (matched) return matched;
        if (pos >= maxScroll) break;
      }
      scrollQueueTo(scroller, originalScrollTop);
    }

    // Last resort: check positional index on the top-most slice only if ID/ratingKey/title unavailable
    if (!payload.playQueueItemID && !payload.ratingKey && !payload.title) {
      return matchRowInList(getRenderedQueueRows(), payload, true);
    }
    return null;
  }

  let cachedReduxStore = null;

  function findFiberByElement(el) {
    if (!el) return null;
    const key = Object.keys(el).find(
      (k) =>
        k.startsWith('__reactContainer') ||
        k.startsWith('__reactFiber') ||
        k.startsWith('__reactInternalInstance$')
    );
    return key ? el[key] : null;
  }

  function getFiberStore(fiber) {
    if (!fiber) return null;
    const candidates = [fiber.memoizedProps, fiber.pendingProps, fiber.stateNode];
    for (const cand of candidates) {
      const s = cand?.store || cand?.value?.store;
      if (s && typeof s.getState === 'function' && typeof s.dispatch === 'function') {
        return s;
      }
    }
    return null;
  }

  function getPlexReduxStore() {
    let store =
      cachedReduxStore &&
      typeof cachedReduxStore.getState === 'function' &&
      typeof cachedReduxStore.dispatch === 'function'
        ? cachedReduxStore
        : null;

    if (!store) {
      if (lastStoreMissAt && Date.now() - lastStoreMissAt < storeMissBackoffMs) {
        return null;
      }
      // 1. Walk upward from any mounted Plex component to hit <Provider store={store}> directly
      const mountedSeeds = [
        document.querySelector('[class*="PlayerContainer-"]'),
        document.querySelector('#plex > *'),
        document.querySelector('#plex')
      ];
      for (const seed of mountedSeeds) {
        let up = findFiberByElement(seed);
        let hops = 0;
        while (up && hops < 60) {
          const found = getFiberStore(up);
          if (found) {
            store = found;
            cachedReduxStore = store;
            lastStoreMissAt = 0;
            storeMissBackoffMs = 3000;
            break;
          }
          up = up.return;
          hops += 1;
        }
        if (store) break;
      }
    }

    if (!store) {
      // 2. Breadth-first search from #plex root fiber (avoids deep sibling-branch exhaustion)
      const plexRoot = document.querySelector('#plex');
      const rootFiber = findFiberByElement(plexRoot);
      if (rootFiber) {
        const bfsQueue = [rootFiber];
        let cursor = 0;
        while (cursor < bfsQueue.length && cursor < 2500) {
          const node = bfsQueue[cursor++];
          const found = getFiberStore(node);
          if (found) {
            store = found;
            cachedReduxStore = store;
            lastStoreMissAt = 0;
            storeMissBackoffMs = 3000;
            break;
          }
          if (node.child) bfsQueue.push(node.child);
          if (node.sibling) bfsQueue.push(node.sibling);
        }
      }
    }
    if (!store) {
      lastStoreMissAt = Date.now();
      storeMissBackoffMs = Math.min(15000, storeMissBackoffMs * 2);
    }
    return store || null;
  }

  function getPlexReduxContext() {
    const store = getPlexReduxStore();
    if (!store) return null;

    let playerType = 'audioVideo';
    const playerEl = document.querySelector('[class*="PlayerContainer-"]');
    const playerFiber = findFiberByElement(playerEl);
    if (playerFiber) {
      let up = playerFiber;
      let hops = 0;
      while (up && hops < 20) {
        const pt = up.memoizedProps?.playerType || up.pendingProps?.playerType;
        if (pt) {
          playerType = pt;
          break;
        }
        up = up.return;
        hops += 1;
      }
      if (playerType === 'audioVideo') {
        const pQueue = [playerFiber];
        let pCursor = 0;
        while (pCursor < pQueue.length && pCursor < 120) {
          const node = pQueue[pCursor++];
          const pt = node.memoizedProps?.playerType || node.pendingProps?.playerType;
          if (pt) {
            playerType = pt;
            break;
          }
          if (node.child) pQueue.push(node.child);
          if (node !== playerFiber && node.sibling) pQueue.push(node.sibling);
        }
      }
    }

    return { store, playerType };
  }

  function playQueueItemViaRedux(payload) {
    try {
      const ctx = getPlexReduxContext();
      if (!ctx) return false;
      const { store, playerType } = ctx;
      const state = store.getState();
      const pq = state?.ui?.audioVideoPlayer?.playQueue;
      const pqItems = Array.isArray(pq?.playQueueItems) ? pq.playQueueItems : null;
      if (!pqItems || pqItems.length === 0) return false;

      const targetId = Number(payload.playQueueItemID);
      const pqEntities = state?.entities?.playQueueItems || {};
      const metaEntities = state?.entities?.metadataItems || {};
      let targetIndex = -1;

      // 1. Match by playQueueItemID against entity ID suffix or entity record
      if (Number.isFinite(targetId) && targetId > 0) {
        const idStr = String(targetId);
        const suffix = `--${idStr}`;
        targetIndex = pqItems.findIndex((entityId) => {
          if (typeof entityId !== 'string') return false;
          if (entityId.endsWith(suffix)) return true;
          const rec = pqEntities[entityId];
          return rec && String(rec.playQueueItemID) === idStr;
        });
      }

      // 2. Match by ratingKey (resilient when metadata refreshed or item ID came from DOM fallback)
      if (targetIndex === -1 && payload.ratingKey) {
        const targetRatingKey = String(payload.ratingKey);
        targetIndex = pqItems.findIndex((entityId) => {
          const pqRec = pqEntities[entityId];
          const meta = pqRec?.metadataItem ? metaEntities[pqRec.metadataItem] : null;
          return meta && meta.ratingKey && String(meta.ratingKey) === targetRatingKey;
        });
      }

      // 3. Match by title + artist via Redux entities
      if (targetIndex === -1 && payload.title) {
        const targetTitle = payload.title.trim().toLowerCase();
        const targetArtist = (payload.artist || '').trim().toLowerCase();
        targetIndex = pqItems.findIndex((entityId) => {
          const pqRec = pqEntities[entityId];
          const meta = pqRec?.metadataItem ? metaEntities[pqRec.metadataItem] : null;
          if (!meta) return false;
          const title = (meta.title || '').trim().toLowerCase();
          if (title !== targetTitle) return false;
          if (!targetArtist) return true;
          const artist = (meta.originalTitle || meta.grandparentTitle || '').trim().toLowerCase();
          return artist === targetArtist || artist.includes(targetArtist);
        });
      }

      // 4. Positional fallback only when ID/ratingKey/title unavailable
      if (
        targetIndex === -1 &&
        (!Number.isFinite(targetId) || targetId <= 0) &&
        !payload.ratingKey &&
        !payload.title &&
        Number.isInteger(payload.index) &&
        payload.index >= 0 &&
        payload.index < pqItems.length
      ) {
        targetIndex = payload.index;
      }

      if (targetIndex < 0 || targetIndex >= pqItems.length) {
        return false;
      }

      const prevSelectedId = queueStore.queue?.selectedItemID ?? null;
      bridgeState.trackActionEpoch += 1;
      bridgeState.queueFetchEpoch += 1;
      clearTimeout(queueRefreshTimer);
      pendingTrackTransition = null;
      recentSelectionTransition = null;

      store.dispatch({
        type: 'ui/player/playQueue/playItemByIndex',
        payload: { playerType, index: targetIndex }
      });

      const resolvedEntityId = pqItems[targetIndex];
      const resolvedId =
        Number(pqEntities[resolvedEntityId]?.playQueueItemID) ||
        (Number.isFinite(targetId) && targetId > 0 ? targetId : null);

      if (resolvedId) {
        pendingQueueSelection = {
          itemId: resolvedId,
          expiresAt: Date.now() + 1500
        };
        recordSelectionTransition(resolvedId, prevSelectedId, 'playQueueItem');
      }

      if (queueStore.queue && resolvedId) {
        queueStore.queue.selectedItemID = resolvedId;
        queueStore.queue.selectedOffset = targetIndex;
        broadcastQueueUpdate();
      }
      scheduleQueueRefresh(250);
      return true;
    } catch (err) {
      console.warn('[Playkeys Bridge] Redux playQueueItem failed:', err);
      return false;
    }
  }

  let playQueueSelectionChain = Promise.resolve();

  function playQueueItem(payload) {
    const run = playQueueSelectionChain.then(
      () => executePlayQueueItem(payload),
      () => executePlayQueueItem(payload)
    );
    playQueueSelectionChain = run.catch(() => {});
    return run;
  }

  async function waitForQueueScroller(timeoutMs = 450) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const scroller = findPlayQueueScroller();
      if (scroller) return scroller;
      await new Promise((r) => setTimeout(r, 25));
    }
    return findPlayQueueScroller();
  }

  async function executePlayQueueItem(payload) {
    if (!payload) return false;

    if (playQueueItemViaRedux(payload)) {
      return true;
    }

    const wasClosed = !findPlayQueueScroller();
    const fullPlayerWasOpen = Boolean(document.querySelector('[class*="Player-fullPlayerContainer-"]'));

    const executeSelection = async () => {
      if (wasClosed) {
        const openBtn = findPlayQueueButton();
        if (!openBtn) {
          console.warn('[Playkeys Bridge] playQueueItem aborted: Play Queue button not found');
          return false;
        }
        dispatchRealClick(openBtn);

        const scroller = await waitForQueueScroller(400);
        if (!scroller) {
          const fullPlayerEl = document.querySelector('[class*="Player-fullPlayerContainer-"]');
          if (fullPlayerEl) {
            const innerQueueBtn = findPlayQueueButton(fullPlayerEl);
            if (innerQueueBtn && innerQueueBtn !== openBtn) {
              dispatchRealClick(innerQueueBtn);
            }
          }
        }
      }

      const matchedRow = await findVirtualizedQueueRow(payload);
      if (!matchedRow) {
        console.warn('[Playkeys Bridge] playQueueItem aborted: matching row not found', payload);
        if (wasClosed && !fullPlayerWasOpen) dispatchRealClick(findMinimizePlayerButton());
        return false;
      }

      const targetPlayBtn = getRowPlayButton(matchedRow);
      if (!targetPlayBtn) {
        console.warn('[Playkeys Bridge] playQueueItem aborted: row play button not found');
        if (wasClosed && !fullPlayerWasOpen) dispatchRealClick(findMinimizePlayerButton());
        return false;
      }

      const targetId = Number(payload.playQueueItemID) || null;
      const prevSelectedId = queueStore.queue?.selectedItemID || null;
      const prevTitle = window.navigator?.mediaSession?.metadata?.title || '';

      matchedRow.scrollIntoView({ block: 'center' });
      await new Promise((r) => setTimeout(r, 25));

      bridgeState.trackActionEpoch += 1;
      bridgeState.queueFetchEpoch += 1;
      clearTimeout(queueRefreshTimer);
      pendingTrackTransition = null;
      recentSelectionTransition = null;

      dispatchRealClick(targetPlayBtn);

      // Wait briefly for Plex's timeline/mediaSession/queue to register the switch before minimizing
      const confirmStart = Date.now();
      while (Date.now() - confirmStart < 450) {
        await new Promise((r) => setTimeout(r, 45));
        const curSelected = queueStore.queue?.selectedItemID || null;
        const curTitle = window.navigator?.mediaSession?.metadata?.title || '';
        if (
          (targetId && curSelected === targetId && curSelected !== prevSelectedId) ||
          (payload.title && curTitle && curTitle !== prevTitle && curTitle.toLowerCase() === payload.title.trim().toLowerCase())
        ) {
          break;
        }
      }

      if (wasClosed && !fullPlayerWasOpen) {
        dispatchRealClick(findMinimizePlayerButton());
      }

      if (queueStore.queue && targetId) {
        const prevId = queueStore.queue.selectedItemID;
        queueStore.queue.selectedItemID = targetId;
        recordSelectionTransition(targetId, prevId, 'playQueueItem');
        broadcastQueueUpdate();
      }
      scheduleQueueRefresh(350);
      return true;
    };

    return wasClosed ? withHiddenPlayQueueOverlay(executeSelection) : executeSelection();
  }

  function navigateToMediaEntity(kind, hintText) {
    const targetText = typeof hintText === 'string' ? hintText.trim().toLowerCase() : '';
    const specificSelectors =
      kind === 'artist'
        ? [
            'a[class*="ArtistLink"]',
            '[data-testid="metadataSubtitle"] a',
            '[data-testid="subtitle"] a',
            '[class*="Metadata-subtitle"] a',
            '[class*="ItemSubtitle"] a'
          ]
        : kind === 'movie'
          ? [
              '[data-testid="metadataTitle"] a',
              '[data-testid="title"] a',
              'a[data-testid="playerTitle"]',
              '[class*="Metadata-title"] a',
              '[class*="ItemTitle"] a'
            ]
          : [
              'a[class*="AlbumLink"]',
              '[data-testid="parentTitle"] a',
              '[class*="parentTitle"] a',
              '[data-testid="itemParentTitle"] a',
              '[data-testid="metadataTitle"] a',
              '[class*="Metadata-title"] a'
            ];

    const playerScopes = Array.from(
      document.querySelectorAll(
        '[class*="AudioVideoPlayerControls"], [class*="PlayerControls"], [class*="PlayerContainer"], [class*="ControlsContainer"], [class*="MiniPlayer"]'
      )
    );

    for (const scope of playerScopes) {
      for (const sel of specificSelectors) {
        const el = scope.querySelector(sel);
        if (el && el.textContent && el.textContent.trim() && (!targetText || el.textContent.trim().toLowerCase() === targetText)) {
          el.click();
          return true;
        }
      }
    }

    try {
      const snap = getActiveReduxSnapshot();
      const state = snap?.state;
      const activeMeta = snap?.meta;

      if (activeMeta) {
        const key =
          kind === 'artist'
            ? activeMeta.grandparentKey ||
              (activeMeta.grandparentRatingKey ? `/library/metadata/${activeMeta.grandparentRatingKey}` : '')
            : kind === 'movie'
              ? activeMeta.key || (activeMeta.ratingKey ? `/library/metadata/${activeMeta.ratingKey}` : '')
              : activeMeta.parentKey ||
                (activeMeta.parentRatingKey ? `/library/metadata/${activeMeta.parentRatingKey}` : '');
        const serverMatch = /#!\/server\/([^/]+)/.exec(window.location.hash || '');
        const avp = state?.ui?.audioVideoPlayer;
        const reduxServer = avp?.serverEntityID
          ? state?.entities?.servers?.[avp.serverEntityID]
          : null;
        const serverId =
          reduxServer?.machineIdentifier ||
          serverMatch?.[1] ||
          (typeof avp?.serverEntityID === 'string'
            ? avp.serverEntityID.replace(/^server--/, '')
            : '');
        if (key && serverId) {
          window.location.hash = `#!/server/${serverId}/details?key=${encodeURIComponent(key)}`;
          return true;
        }
      }
    } catch {
      // ignore Redux fallback errors
    }

    if (targetText) {
      const barLinks = document.querySelectorAll(
        '[class*="AudioVideoPlayerControls"] a, [class*="PlayerControls"] a, [class*="ControlsContainer"] a, [class*="MiniPlayer"] a'
      );
      for (const link of barLinks) {
        if (kind === 'album' && typeof link.className === 'string' && /ArtistLink/i.test(link.className)) continue;
        if ((link.textContent || '').trim().toLowerCase() === targetText) {
          link.click();
          return true;
        }
      }
    }

    return false;
  }

  /**
   * Listen for action dispatches from the isolated content script
   */
  const onMessage = async (event) => {
    if (
      event.source !== window ||
      !postTargetOrigin ||
      (event.origin && event.origin !== postTargetOrigin) ||
      !event.data ||
      event.data.source !== 'PLAYKEYS_CONTENT_SCRIPT'
    ) {
      return;
    }

    const { action, value, requestId } = event.data;
    let handled = false;
    let result = null;

    try {
      switch (action) {
        case 'playPause': {
          if (hasPlayingMedia()) {
            handled = invokeHandler('pause');
          } else {
            handled = invokeHandler('play');
          }
          break;
        }

        case 'play': {
          handled = invokeHandler('play');
          break;
        }

        case 'pause': {
          handled = invokeHandler('pause');
          break;
        }

        case 'next': {
          const prevSelectedId = queueStore.queue?.selectedItemID ?? null;
          pendingQueueSelection = null;
          beginTrackCommandTransition(prevSelectedId);
          handled = invokeHandler('nexttrack');
          if (handled) scheduleTrackCommandQueueSync(prevSelectedId);
          break;
        }

        case 'previous': {
          const prevSelectedId = queueStore.queue?.selectedItemID ?? null;
          pendingQueueSelection = null;
          beginTrackCommandTransition(prevSelectedId);
          handled = invokeHandler('previoustrack');
          if (handled) scheduleTrackCommandQueueSync(prevSelectedId);
          break;
        }

        case 'stop': {
          pendingQueueSelection = null;
          bridgeState.trackActionEpoch += 1;
          bridgeState.queueFetchEpoch += 1;
          clearTimeout(queueRefreshTimer);
          pendingTrackTransition = null;
          recentSelectionTransition = null;
          handled = invokeHandler('stop') || invokeHandler('pause');
          if (handled) {
            clearTimeout(stopMetaTimer);
            stopMetaTimer = setTimeout(checkAndBroadcastMetadata, 150);
          }
          break;
        }

        case 'seek': {
          handled = invokeHandler('seekto', { seekTime: parseFloat(value) || 0 });
          break;
        }

        case 'setVolume': {
          handled = await setPlexVolume(value);
          break;
        }

        case 'setRating': {
          handled = await setRating(value);
          result = getCurrentRating();
          break;
        }

        case 'getQueue': {
          result = queueStore.queue;
          handled = Boolean(result);
          break;
        }

        case 'refreshQueue': {
          result = await refreshPlayQueue(Boolean(value));
          handled = Boolean(result);
          break;
        }

        case 'playQueueItem': {
          handled = await playQueueItem(value);
          result = queueStore.queue;
          break;
        }

        case 'navigateArtist': {
          handled = navigateToMediaEntity('artist', value);
          break;
        }

        case 'navigateAlbum': {
          handled = navigateToMediaEntity('album', value);
          break;
        }

        case 'navigateMovie': {
          handled = navigateToMediaEntity('movie', value);
          break;
        }

        case 'syncBridge': {
          installNetHooks();
          lastStoreMissAt = 0;
          storeMissBackoffMs = 3000;
          if (!queueStore.queue) {
            const reduxQueue = buildQueueFromRedux();
            if (reduxQueue) {
              queueStore.queue = reduxQueue;
            }
          }
          checkAndBroadcastMetadata(true);
          if (queueStore.queue) {
            broadcastQueueUpdate();
          }
          handled = true;
          break;
        }

        case '__disableBridge__': {
          window.__PLAYKEYS_BRIDGE_DISABLED__ = true;
          if (window.__PLAYKEYS_MEDIA_HANDLERS__?.clear) {
            window.__PLAYKEYS_MEDIA_HANDLERS__.clear();
          }
          if (
            window.__PLAYKEYS_ORIG_MEDIA_SETTER__ &&
            window.navigator?.mediaSession &&
            window.navigator.mediaSession.setActionHandler === window.__PLAYKEYS_WRAPPED_MEDIA_SETTER__
          ) {
            window.navigator.mediaSession.setActionHandler = window.__PLAYKEYS_ORIG_MEDIA_SETTER__;
            window.__PLAYKEYS_MEDIA_SESSION_HOOKED__ = false;
          }
          if (window.__PLAYKEYS_ORIG_FETCH__ && window.fetch === window.__PLAYKEYS_WRAPPED_FETCH__) {
            window.fetch = window.__PLAYKEYS_ORIG_FETCH__;
          }
          if (
            window.__PLAYKEYS_ORIG_XHR_OPEN__ &&
            XMLHttpRequest.prototype.open === window.__PLAYKEYS_WRAPPED_XHR_OPEN__
          ) {
            XMLHttpRequest.prototype.open = window.__PLAYKEYS_ORIG_XHR_OPEN__;
          }
          if (
            window.__PLAYKEYS_ORIG_XHR_SEND__ &&
            XMLHttpRequest.prototype.send === window.__PLAYKEYS_WRAPPED_XHR_SEND__
          ) {
            XMLHttpRequest.prototype.send = window.__PLAYKEYS_ORIG_XHR_SEND__;
          }
          if (
            window.fetch === window.__PLAYKEYS_ORIG_FETCH__ &&
            XMLHttpRequest.prototype.open === window.__PLAYKEYS_ORIG_XHR_OPEN__ &&
            XMLHttpRequest.prototype.send === window.__PLAYKEYS_ORIG_XHR_SEND__
          ) {
            window.__PLAYKEYS_NET_HOOKED__ = false;
          }
          window.__PLAYKEYS_MAIN_BRIDGE_INITIALIZED__ = false;
          window.__PLAYKEYS_MAIN_BRIDGE_VERSION__ = null;
          window.__PLAYKEYS_MAIN_BRIDGE_CLEANUP__?.();
          return;
        }
      }
    } catch (err) {
      console.warn('[Playkeys Bridge] Action execution notice:', action, err);
    }

    safePostFromBridge({
      source: 'PLAYKEYS_PAGE_BRIDGE',
      type: 'ACTION_RESPONSE',
      bridgeVersion: BRIDGE_VERSION,
      requestId,
      handled,
      result
    });
  };

  window.addEventListener('message', onMessage);

  window.__PLAYKEYS_MAIN_BRIDGE_CLEANUP__ = () => {
    clearInterval(metaTimerId);
    clearTimeout(queueRefreshTimer);
    clearTimeout(trackCommandQueueTimer);
    clearTimeout(stopMetaTimer);
    stopMetaTimer = null;
    restorePointerCapturePrototypes();
    cachedReduxStore = null;
    lastQualityNormCache = null;
    lastReportedMeta = null;
    pendingQueueSelection = null;
    pendingTrackTransition = null;
    recentSelectionTransition = null;
    hiddenOverlayDepth = 0;
    const overlayStyle = document.getElementById('playkeys-hide-queue-overlay');
    if (overlayStyle) overlayStyle.remove();
    queueStore.queue = null;
    queueStore.lastQueueUrl = '';
    queueStore.serverOrigin = '';
    queueStore.token = '';
    window.__PLAYKEYS_ON_NET_PAYLOAD__ = null;
    window.removeEventListener('message', onMessage);
  };

  // Defer fetch/XHR hooks on non-Plex pages sharing a custom hostname until syncBridge confirms authorization
  if (isLikelyPlexContext()) {
    installNetHooks();
  }

  // Initial metadata check
  checkAndBroadcastMetadata();
  console.log('[Playkeys Bridge] Page-context MediaSession bridge initialized (v' + BRIDGE_VERSION + ').');
})();
