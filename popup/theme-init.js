/**
 * Playkeys - Pre-Paint Theme Initializer
 * Synchronously restores cached theme & accent tokens before first paint to prevent theme flash.
 */
(() => {
  document.documentElement.classList.add('is-hydrating');
  setTimeout(() => {
    document.documentElement.classList.remove('is-hydrating');
  }, 350);
  const defaultTheme = 'dark';
  const defaultBackground = 'blur';
  try {
    const raw = localStorage.getItem('playkeys_theme_cache');
    if (!raw) {
      document.documentElement.dataset.theme = defaultTheme;
      document.documentElement.dataset.background = defaultBackground;
      return;
    }
    const cached = JSON.parse(raw);
    if (!cached || typeof cached !== 'object') {
      document.documentElement.dataset.theme = defaultTheme;
      document.documentElement.dataset.background = defaultBackground;
      return;
    }

    const themePref = cached.popupTheme || defaultTheme;
    const resolved =
      themePref === 'auto'
        ? window.matchMedia('(prefers-color-scheme: dark)').matches
          ? 'dark'
          : 'light'
        : ['dark', 'light', 'black'].includes(themePref)
          ? themePref
          : defaultTheme;
    document.documentElement.dataset.theme = resolved;
    const cachedBg = cached.popupBackground === 'aura' ? 'blur' : cached.popupBackground;
    document.documentElement.dataset.background = ['blur', 'gradient', 'solid', 'spotlight'].includes(cachedBg)
      ? cachedBg
      : defaultBackground;

    if (cached.tokens && typeof cached.tokens === 'object') {
      const s = document.documentElement.style;
      const isValidColor = (val) =>
        typeof val === 'string' &&
        (/^(#[0-9a-fA-F]{3,8})$/.test(val.trim()) || /^rgba?\([\d.,\s%]+\)$/.test(val.trim()));
      if (isValidColor(cached.tokens.accent)) s.setProperty('--accent', cached.tokens.accent);
      if (isValidColor(cached.tokens.hover)) s.setProperty('--accent-hover', cached.tokens.hover);
      if (isValidColor(cached.tokens.contrast)) s.setProperty('--accent-contrast', cached.tokens.contrast);
      if (isValidColor(cached.tokens.subtle)) s.setProperty('--accent-subtle', cached.tokens.subtle);
      if (isValidColor(cached.tokens.glow)) s.setProperty('--accent-glow', cached.tokens.glow);
      if (isValidColor(cached.tokens.borderActive)) s.setProperty('--border-active', cached.tokens.borderActive);
    }
  } catch {
    document.documentElement.dataset.theme = defaultTheme;
    document.documentElement.dataset.background = defaultBackground;
  }
})();
