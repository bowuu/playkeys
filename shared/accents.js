/**
 * Playkeys - Shared Accent Color Presets & Theme Token Resolver
 * Manages customizable UI accent palettes independently of third-party branding.
 */

export const DEFAULT_ACCENT_ID = 'ember';
export const DEFAULT_CUSTOM_HEX = '#f43f5e';

export const ACCENT_PRESETS = [
  {
    id: 'ember',
    label: 'Ember',
    description: 'Rich burnt orange-red default with high contrast.',
    dark: { accent: '#e04f26', hover: '#f2643d', contrast: '#121316' },
    light: { accent: '#c83e18', hover: '#b43614', contrast: '#ffffff' }
  },
  {
    id: 'amber',
    label: 'Amber',
    description: 'Warm golden amber accent inspired by classic media players.',
    dark: { accent: '#f59e0b', hover: '#fbbf24', contrast: '#121316' },
    light: { accent: '#b45309', hover: '#92400e', contrast: '#ffffff' }
  },
  {
    id: 'emerald',
    label: 'Emerald',
    description: 'Crisp vibrant green accent for dark or light setups.',
    dark: { accent: '#10b981', hover: '#34d399', contrast: '#121316' },
    light: { accent: '#047857', hover: '#065f46', contrast: '#ffffff' }
  },
  {
    id: 'cyan',
    label: 'Cyan',
    description: 'Bright aqua cyan accent with clean dark and light contrast.',
    dark: { accent: '#06b6d4', hover: '#22d3ee', contrast: '#121316' },
    light: { accent: '#0e7490', hover: '#155e75', contrast: '#ffffff' }
  },
  {
    id: 'cobalt',
    label: 'Cobalt',
    description: 'Crisp electric blue accent for dark or light setups.',
    dark: { accent: '#3b82f6', hover: '#60a5fa', contrast: '#121316' },
    light: { accent: '#2563eb', hover: '#1d4ed8', contrast: '#ffffff' }
  },
  {
    id: 'violet',
    label: 'Violet',
    description: 'Deep studio violet accent with soft ambient glow.',
    dark: { accent: '#9061f9', hover: '#a78bfa', contrast: '#121316' },
    light: { accent: '#7c3aed', hover: '#6d28d9', contrast: '#ffffff' }
  },
  {
    id: 'rose',
    label: 'Rose',
    description: 'Vibrant rose pink accent for modern dark and light themes.',
    dark: { accent: '#ec4899', hover: '#f472b6', contrast: '#121316' },
    light: { accent: '#db2777', hover: '#be185d', contrast: '#ffffff' }
  }
];

export const VALID_THEME_IDS = new Set(['auto', 'dark', 'light', 'black']);
export const DEFAULT_BACKGROUND_ID = 'blur';

export const VALID_BACKGROUND_IDS = new Set([
  'blur',
  'spotlight',
  'gradient',
  'solid'
]);

/**
 * Normalize a popup background style, migrating legacy 'aura' to 'blur'.
 * @param {string} rawBackground
 * @returns {'blur'|'spotlight'|'gradient'|'solid'}
 */
export function normalizeBackgroundStyle(rawBackground) {
  const mapped = rawBackground === 'aura' ? 'blur' : rawBackground;
  return VALID_BACKGROUND_IDS.has(mapped) ? mapped : DEFAULT_BACKGROUND_ID;
}

export const VALID_ACCENT_IDS = new Set([
  ...ACCENT_PRESETS.map((p) => p.id),
  'custom'
]);

/**
 * Normalize a hex color string to #rrggbb, or return fallback if invalid.
 * @param {string} rawHex
 * @param {string} fallback
 * @returns {string}
 */
export function normalizeHex(rawHex, fallback = DEFAULT_CUSTOM_HEX) {
  if (typeof rawHex !== 'string') return fallback;
  const trimmed = rawHex.trim();
  if (/^#[0-9a-fA-F]{6}$/.test(trimmed)) {
    return trimmed.toLowerCase();
  }
  const shortMatch = /^#([0-9a-fA-F]{3})$/.exec(trimmed);
  if (shortMatch) {
    const [r, g, b] = shortMatch[1].split('');
    return `#${r}${r}${g}${g}${b}${b}`.toLowerCase();
  }
  return fallback;
}

function hexToRgb(hex) {
  const clean = normalizeHex(hex).slice(1);
  return {
    r: parseInt(clean.slice(0, 2), 16),
    g: parseInt(clean.slice(2, 4), 16),
    b: parseInt(clean.slice(4, 6), 16)
  };
}

function rgbToHex({ r, g, b }) {
  const clamp = (n) => Math.max(0, Math.min(255, Math.round(n)));
  return (
    '#' +
    [clamp(r), clamp(g), clamp(b)]
      .map((c) => c.toString(16).padStart(2, '0'))
      .join('')
  );
}

function shiftColor(hex, targetRgb, amount) {
  const { r, g, b } = hexToRgb(hex);
  return rgbToHex({
    r: r + (targetRgb.r - r) * amount,
    g: g + (targetRgb.g - g) * amount,
    b: b + (targetRgb.b - b) * amount
  });
}

function relativeLuminance(hex) {
  const { r, g, b } = hexToRgb(hex);
  const toLinear = (v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
}

function contrastRatio(hexA, hexB) {
  const l1 = relativeLuminance(hexA);
  const l2 = relativeLuminance(hexB);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

/**
 * Resolve concrete CSS color tokens for a given accent ID, custom hex, and theme.
 * @param {string} accentId
 * @param {string} customHex
 * @param {'dark'|'black'|'light'} resolvedTheme
 * @returns {{ accent: string, hover: string, contrast: string, subtle: string, glow: string, borderActive: string }}
 */
export function resolveAccentTokens(accentId, customHex = DEFAULT_CUSTOM_HEX, resolvedTheme = 'dark') {
  const isLight = resolvedTheme === 'light';
  const preset = ACCENT_PRESETS.find((p) => p.id === accentId);

  let accent;
  let hover;
  let contrast;

  if (preset) {
    const palette = isLight ? preset.light : preset.dark;
    accent = palette.accent;
    hover = palette.hover;
    contrast = palette.contrast;
  } else {
    const validHex = normalizeHex(customHex, DEFAULT_CUSTOM_HEX);
    if (isLight) {
      // Darken light custom accents iteratively until AA contrast (>= 4.5:1) against light card surface
      let shifted = validHex;
      let step = 0;
      while (contrastRatio(shifted, '#f4f5f7') < 4.5 && step < 0.9) {
        step += 0.08;
        shifted = shiftColor(validHex, { r: 0, g: 0, b: 0 }, Math.min(0.9, step));
      }
      accent = shifted;
    } else {
      // Lift dark custom accents iteratively until AA contrast (>= 4.5:1) against dark card surface
      let shifted = validHex;
      let step = 0;
      while (contrastRatio(shifted, '#1b1d22') < 4.5 && step < 0.9) {
        step += 0.08;
        shifted = shiftColor(validHex, { r: 255, g: 255, b: 255 }, Math.min(0.9, step));
      }
      accent = shifted;
    }
    hover = isLight
      ? shiftColor(accent, { r: 0, g: 0, b: 0 }, 0.14)
      : shiftColor(accent, { r: 255, g: 255, b: 255 }, 0.18);
    contrast = contrastRatio(accent, '#121316') >= contrastRatio(accent, '#ffffff') ? '#121316' : '#ffffff';
  }

  const { r, g, b } = hexToRgb(accent);
  return {
    accent,
    hover,
    contrast,
    subtle: `rgba(${r}, ${g}, ${b}, 0.14)`,
    glow: `rgba(${r}, ${g}, ${b}, ${isLight ? 0.28 : 0.3})`,
    borderActive: `rgba(${r}, ${g}, ${b}, ${isLight ? 0.45 : 0.42})`
  };
}

/**
 * Apply resolved accent tokens as CSS custom properties on :root.
 * @param {string} accentId
 * @param {string} customHex
 * @param {'dark'|'black'|'light'} resolvedTheme
 */
export function applyAccentToRoot(accentId, customHex = DEFAULT_CUSTOM_HEX, resolvedTheme = 'dark') {
  const tokens = resolveAccentTokens(accentId, customHex, resolvedTheme);
  const rootStyle = document.documentElement.style;
  rootStyle.setProperty('--accent', tokens.accent);
  rootStyle.setProperty('--accent-hover', tokens.hover);
  rootStyle.setProperty('--accent-contrast', tokens.contrast);
  rootStyle.setProperty('--accent-subtle', tokens.subtle);
  rootStyle.setProperty('--accent-glow', tokens.glow);
  rootStyle.setProperty('--border-active', tokens.borderActive);
}

/**
 * Resolve 'auto'|'dark'|'light'|'black' against system color scheme.
 * @param {string} themePref
 * @param {boolean} prefersDark
 * @returns {'dark'|'light'|'black'}
 */
export function resolveThemeName(themePref, prefersDark = true) {
  if (themePref === 'auto') return prefersDark ? 'dark' : 'light';
  return themePref !== 'auto' && VALID_THEME_IDS.has(themePref) ? themePref : 'dark';
}

/**
 * Cache resolved theme, background, and accent tokens in localStorage for pre-paint theme-init.js.
 * @param {{ popupTheme: string, popupBackground: string, accentColor: string, customAccentHex: string }} prefs
 * @param {boolean} prefersDark
 */
export function persistThemeCache({ popupTheme, popupBackground, accentColor, customAccentHex }, prefersDark = true) {
  try {
    if (typeof localStorage === 'undefined') return;
    const resolvedTheme = resolveThemeName(popupTheme, prefersDark);
    const tokens = resolveAccentTokens(accentColor, customAccentHex, resolvedTheme);
    localStorage.setItem(
      'playkeys_theme_cache',
      JSON.stringify({
        popupTheme: VALID_THEME_IDS.has(popupTheme) ? popupTheme : 'dark',
        popupBackground: normalizeBackgroundStyle(popupBackground),
        tokens
      })
    );
  } catch {
    // Ignore storage quota errors
  }
}
