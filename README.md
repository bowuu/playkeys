# Playkeys for Plex Web

<p align="center">
  <img src="docs/images/playkeys-banner-1000x440.png" alt="Playkeys — Global Media Keys for Plex Web" width="680" />
</p>

<p align="center">
  <a href="https://chromewebstore.google.com/detail/playkeys-for-plex-web/pmkoebhamaccefjlpmjgnfckibhmfdpa">
    <img src="docs/images/chrome-web-store-badge.png" alt="Available in the Chrome Web Store" width="260" />
  </a>
</p>

A Chrome extension that adds global media keys, dynamic playback status icons, and a customizable popup controller for Plex Web (`app.plex.tv`) and self-hosted Plex servers.

## Features

- **Global media shortcuts:** Control playback with hardware media keys (`Play/Pause`, `Next`, `Previous`, `Stop`) or assign optional volume, mute, and configurable seek shortcuts from anywhere in your OS.
- **Dynamic toolbar state icon:** Extension keycap icon switches cleanly between idle, playing (centered ember play keycap), and paused (slate-bordered pause keycap) states—with options in Settings to use the classic corner badge or a static icon.
- **Popup & popout player:** Track info with clickable title/artist/album navigation, album art, codec/quality pill, progress bar (wave bar, flat, dot, or minimal) with scrubbing and remaining-time toggle, volume control, track ratings (5-star half/whole or thumbs up/down), virtualized Play Queue view with live filter, duration summary, jump-to-current, and desktop split view in wide popouts, and split-pill tab focusing/switching.
- **Customizable appearance, backup & diagnostics:** Dark, Light, Black (OLED), and Auto themes; Ambient Blur, Spotlight, Soft Gradient, and Solid backgrounds; preset or custom hex accent colors (WCAG AA-checked contrast); rebindable WASD-centered popup hotkeys; JSON export/import with preview confirmation; and an optional diagnostics drawer to highlight untagged "Unknown Track" entries.
- **Custom server support:** Connect local or self-hosted Plex Media Server instances on demand with port-aware matching, custom server nicknames, enable/disable toggles, and default launch server selection.
- **Lightweight & private:** Manifest V3, no external dependencies or build steps, and zero telemetry.

## Screenshots

![Playkeys Player and Play Queue](docs/images/cws-player-and-queue-1280x800.png)

## Keyboard Shortcuts

### Global / Browser Shortcuts

| Action | Default Shortcut | Scope | Description |
| :--- | :--- | :--- | :--- |
| **Play / Pause** | `MediaPlayPause` | Global | Toggle playback in active Plex tab |
| **Next Track** | `MediaNextTrack` | Global | Skip to next track or episode |
| **Previous Track** | `MediaPrevTrack` | Global | Return to previous track or restart current |
| **Stop** | `MediaStop` | Global | Stop playback and reset toolbar icon |
| **Volume Up** | *Unassigned* | In Chrome / Global | Increase volume (default 5%, configurable) |
| **Volume Down** | *Unassigned* | In Chrome / Global | Decrease volume (default 5%, configurable) |
| **Toggle Mute** | *Unassigned* | In Chrome / Global | Mute / unmute audio |
| **Seek Forward** | *Unassigned* | In Chrome / Global | Jump forward (default 15s, configurable) |
| **Seek Back** | *Unassigned* | In Chrome / Global | Jump back (default 15s, configurable) |
| **Toggle Flyout** | *Unassigned* | In Chrome / Global | Show or hide the toolbar flyout when Chrome is visible |
| **Toggle Popout** | *Unassigned* | In Chrome / Global | Open or close the standalone Playkeys popout window |

Global shortcuts (including optional keys, due to Chrome's 4-default-shortcut limit) can be customized at `chrome://extensions/shortcuts`.

### Popup Shortcuts (When Focused)

When the popup or popout mini-player is open and focused, you can control playback with WASD-centered keys (customizable in **Settings → Shortcuts**):

| Action | Default Key | Description |
| :--- | :--- | :--- |
| **Play / Pause** | `Space` | Toggle playback |
| **Volume Up / Down** | `W` / `S` | Adjust volume by configured step (default ±5%) |
| **Previous / Next Track** | `A` / `D` | Skip to previous or next item |
| **Seek Back / Forward** | `Q` / `E` | Jump backward or forward by configured step (default 15s) |
| **Toggle Repeat / Shuffle** | `R` / `F` | Cycle repeat mode or toggle shuffle |
| **Toggle Mute** | `M` | Mute / unmute audio |
| **Quick Star Rating** | `1` – `5` | Rate active track 1–5 stars (press again to clear) |

## Installation

### Chrome Web Store (Recommended)

Install directly from the [Chrome Web Store](https://chromewebstore.google.com/detail/playkeys-for-plex-web/pmkoebhamaccefjlpmjgnfckibhmfdpa).

### Manual Installation

1. Clone or download this repository:
   ```bash
   git clone https://github.com/bowuu/playkeys.git
   ```
2. Open Google Chrome and navigate to `chrome://extensions`.
3. Enable **Developer mode** in the top-right corner.
4. Click **Load unpacked** and select the `playkeys` directory.
5. Pin Playkeys to your toolbar for easy access.

## Custom Servers

By default, Playkeys requests permissions only for `https://app.plex.tv/*`.

To connect a local or self-hosted server:
1. Open the Playkeys popup and click the settings icon (or right-click the extension icon and select **Options**).
2. Enter your server address including port if applicable (e.g. `http://localhost:32400` or `http://192.168.1.100:32400/web`).
3. Click **Request Permission & Add** and approve Chrome's origin prompt (Playkeys matches against the configured port so other web apps on the same IP remain unaffected).
4. Optionally click **Set Default** on any authorized server to make it the primary target of the popup's launch button (and use the split dropdown arrow to open any enabled server directly), or uncheck a server's checkbox to temporarily disable it without revoking permissions (`app.plex.tv` can also be disabled once a custom server is set as default).

## Privacy

Playkeys does not collect, track, or transmit any user data, credentials, listening history, or analytics. All operations occur locally in the browser. See [PRIVACY_POLICY.md](PRIVACY_POLICY.md) for details.

## Development

Developer guidelines and internal documentation are maintained in [`bowuu/agent-rules`](https://github.com/bowuu/agent-rules) (`repos/playkeys/AGENTS.md`).

## Disclaimer

Plex is a registered trademark of Plex, Inc. Playkeys is an independent open-source project and is not affiliated with or endorsed by Plex, Inc.

## License

[MIT](LICENSE)

[![Manifest V3](https://img.shields.io/badge/Manifest-V3-orange?style=flat-square)](https://developer.chrome.com/docs/extensions/mv3/intro/)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg?style=flat-square)](LICENSE)
