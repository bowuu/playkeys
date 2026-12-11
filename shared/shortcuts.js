/**
 * Playkeys - Shared Popup In-Focus Keyboard Shortcuts
 * Provides WASD-centered defaults, key serialization, and formatting shared
 * between the popup controller and the options page.
 */

export const SEEK_STEP_OPTIONS = [5, 10, 15, 30, 60, 120, 180];
export const DEFAULT_SEEK_STEP = 15;
export const VOLUME_STEP_OPTIONS = [1, 2, 5, 10, 15, 20, 25];
export const DEFAULT_VOLUME_STEP = 5;

export function resolveStepOption(value, validOptions, fallback) {
  const num = Number(value);
  return validOptions.includes(num) ? num : fallback;
}

export function formatSeekStepLabel(seconds) {
  const num = Number(seconds);
  if (num >= 60 && num % 60 === 0) {
    return `${num / 60}m`;
  }
  return `${num}s`;
}

export function formatSeekStepPhrase(seconds) {
  const num = Number(seconds);
  if (num >= 60 && num % 60 === 0) {
    const mins = num / 60;
    return `${mins} ${mins === 1 ? 'minute' : 'minutes'}`;
  }
  return `${num} ${num === 1 ? 'second' : 'seconds'}`;
}

export const POPUP_SHORTCUT_ACTIONS = [
  { id: 'playPause', label: 'Play / Pause', description: 'Toggle playback', defaultKey: 'Space' },
  { id: 'volumeUp', label: 'Volume Up', description: 'Increase volume', defaultKey: 'KeyW' },
  { id: 'volumeDown', label: 'Volume Down', description: 'Decrease volume', defaultKey: 'KeyS' },
  { id: 'previous', label: 'Previous Track', description: 'Skip to previous item or restart', defaultKey: 'KeyA' },
  { id: 'next', label: 'Next Track', description: 'Skip to next item', defaultKey: 'KeyD' },
  { id: 'seekBack', label: 'Seek Back', description: 'Rewind playback', defaultKey: 'KeyQ' },
  { id: 'seekForward', label: 'Seek Forward', description: 'Advance playback', defaultKey: 'KeyE' },
  { id: 'toggleRepeat', label: 'Toggle Repeat', description: 'Cycle repeat mode', defaultKey: 'KeyR' },
  { id: 'toggleShuffle', label: 'Toggle Shuffle', description: 'Toggle shuffle mode', defaultKey: 'KeyF' },
  { id: 'toggleMute', label: 'Toggle Mute', description: 'Mute or unmute audio', defaultKey: 'KeyM' }
];

export const DEFAULT_POPUP_SHORTCUTS = Object.fromEntries(
  POPUP_SHORTCUT_ACTIONS.map((item) => [item.id, item.defaultKey])
);

const MODIFIER_CODES = new Set([
  'ShiftLeft',
  'ShiftRight',
  'ControlLeft',
  'ControlRight',
  'AltLeft',
  'AltRight',
  'MetaLeft',
  'MetaRight'
]);

const CODE_DISPLAY_MAP = {
  Space: 'Space',
  ArrowUp: '↑',
  ArrowDown: '↓',
  ArrowLeft: '←',
  ArrowRight: '→',
  Enter: 'Enter',
  Backspace: 'Backspace',
  Tab: 'Tab',
  Minus: '-',
  Equal: '=',
  BracketLeft: '[',
  BracketRight: ']',
  Backslash: '\\',
  Semicolon: ';',
  Quote: "'",
  Comma: ',',
  Period: '.',
  Slash: '/',
  Backquote: '`'
};

/**
 * Normalize stored shortcut map against valid action IDs.
 * Allows empty string '' to represent an explicitly unassigned shortcut.
 * @param {object} rawMap
 * @returns {Record<string, string>}
 */
export function resolvePopupShortcuts(rawMap) {
  const resolved = { ...DEFAULT_POPUP_SHORTCUTS };
  if (!rawMap || typeof rawMap !== 'object') return resolved;

  for (const action of POPUP_SHORTCUT_ACTIONS) {
    if (Object.prototype.hasOwnProperty.call(rawMap, action.id)) {
      const val = rawMap[action.id];
      resolved[action.id] = typeof val === 'string' ? val.trim() : '';
    }
  }
  return resolved;
}

/**
 * Serialize a KeyboardEvent into a canonical binding string (e.g. "KeyW", "Space", "Shift+ArrowLeft").
 * Returns null for standalone modifier keys.
 * @param {KeyboardEvent} event
 * @returns {string|null}
 */
export function serializeKeyEvent(event) {
  if (!event || !event.code || MODIFIER_CODES.has(event.code)) {
    return null;
  }
  const parts = [];
  if (event.ctrlKey) parts.push('Ctrl');
  if (event.altKey) parts.push('Alt');
  if (event.shiftKey) parts.push('Shift');
  if (event.metaKey) parts.push('Meta');
  parts.push(event.code);
  return parts.join('+');
}

/**
 * Format a canonical binding string into a human-friendly keycap label.
 * @param {string} binding
 * @returns {string}
 */
export function formatShortcutLabel(binding) {
  if (!binding) return '';
  const parts = binding.split('+');
  const code = parts.pop();
  let keyLabel = CODE_DISPLAY_MAP[code] || code;
  if (/^Key([A-Z])$/.test(code)) {
    keyLabel = code.slice(3);
  } else if (/^Digit(\d)$/.test(code)) {
    keyLabel = code.slice(5);
  } else if (/^Numpad(\d)$/.test(code)) {
    keyLabel = `Num ${code.slice(6)}`;
  }
  return [...parts, keyLabel].join(' + ');
}
