/**
 * Playkeys - Shared Audio & Video Quality Pill Formatter
 * Formats raw Plex codec, resolution, channel, bit depth, sampling rate,
 * and bitrate values into canonical media specifications.
 */

const VIDEO_CODEC_MAP = Object.assign(Object.create(null), {
  h264: 'H.264',
  avc: 'H.264',
  avc1: 'H.264',
  x264: 'H.264',
  hevc: 'HEVC',
  h265: 'HEVC',
  'h.265': 'HEVC',
  x265: 'HEVC',
  hev1: 'HEVC',
  hvc1: 'HEVC',
  av1: 'AV1',
  av01: 'AV1',
  vp9: 'VP9',
  vp8: 'VP8',
  mpeg4: 'MPEG-4',
  mp4v: 'MPEG-4',
  xvid: 'Xvid',
  divx: 'DivX',
  mpeg2video: 'MPEG-2',
  mpeg2: 'MPEG-2',
  mpeg1video: 'MPEG-1',
  mpeg1: 'MPEG-1',
  vc1: 'VC-1',
  wvc1: 'VC-1',
  wmv3: 'WMV',
  wmv2: 'WMV',
  wmv1: 'WMV',
  wmv: 'WMV',
  mjpeg: 'MJPEG',
  prores: 'ProRes',
  theora: 'Theora'
});

const AUDIO_CODEC_MAP = Object.assign(Object.create(null), {
  mp3: 'MP3',
  mp2: 'MP2',
  aac: 'AAC',
  mp4a: 'AAC',
  flac: 'FLAC',
  alac: 'ALAC',
  opus: 'Opus',
  vorbis: 'Vorbis',
  ogg: 'Ogg',
  ac3: 'AC-3',
  eac3: 'E-AC-3',
  'ec-3': 'E-AC-3',
  truehd: 'TrueHD',
  mlp: 'MLP',
  dts: 'DTS',
  dca: 'DTS',
  'dts-hd': 'DTS-HD',
  dtshd: 'DTS-HD',
  'dca-ma': 'DTS-HD MA',
  'dts-hd ma': 'DTS-HD MA',
  dtsma: 'DTS-HD MA',
  'dts-hd hra': 'DTS-HD HRA',
  dtshd_hra: 'DTS-HD HRA',
  pcm: 'PCM',
  wav: 'WAV',
  aiff: 'AIFF',
  ape: 'APE',
  wv: 'WavPack',
  wavpack: 'WavPack',
  dsd: 'DSD',
  dsd_lsbf: 'DSD',
  dsd_msbf: 'DSD',
  dsf: 'DSD',
  dff: 'DSD',
  wma: 'WMA',
  wmav2: 'WMA',
  wmapro: 'WMA Pro'
});

const LOSSLESS_AUDIO_CODECS = new Set([
  'flac',
  'alac',
  'wav',
  'pcm',
  'aiff',
  'ape',
  'wv',
  'wavpack',
  'dsd',
  'dsd_lsbf',
  'dsd_msbf',
  'dsf',
  'dff',
  'mlp',
  'truehd',
  'dca-ma',
  'dts-hd ma',
  'dtsma'
]);

const CHANNEL_LAYOUT_MAP = Object.assign(Object.create(null), {
  1: 'Mono',
  2: '2.0 ch',
  3: '2.1',
  4: '4.0',
  5: '5.0',
  6: '5.1',
  7: '6.1',
  8: '7.1'
});

export function isLosslessAudioCodec(rawCodec) {
  if (typeof rawCodec !== 'string') return false;
  const key = rawCodec.trim().toLowerCase();
  if (!key) return false;
  return LOSSLESS_AUDIO_CODECS.has(key) || key.startsWith('pcm_') || key.startsWith('dsd_');
}

export function formatVideoCodec(rawCodec) {
  if (typeof rawCodec !== 'string') return '';
  const trimmed = rawCodec.trim();
  if (!trimmed) return '';
  const key = trimmed.toLowerCase();
  return VIDEO_CODEC_MAP[key] || trimmed.toUpperCase();
}

export function formatAudioCodec(rawCodec) {
  if (typeof rawCodec !== 'string') return '';
  const trimmed = rawCodec.trim();
  if (!trimmed) return '';
  const key = trimmed.toLowerCase();
  if (AUDIO_CODEC_MAP[key]) return AUDIO_CODEC_MAP[key];
  if (key.startsWith('pcm_')) return 'PCM';
  if (key.startsWith('dsd_')) return 'DSD';
  return trimmed.toUpperCase();
}

export function formatResolution(videoHeight) {
  const h = Number(videoHeight);
  if (!Number.isFinite(h) || h <= 0) return '';
  if (h >= 4320) return '8K';
  if (h >= 2160) return '4K';
  return `${Math.round(h)}p`;
}

export function formatChannels(channels) {
  const raw = Number(channels);
  if (!Number.isFinite(raw)) return '';
  const ch = Math.round(raw);
  if (ch <= 0) return '';
  return CHANNEL_LAYOUT_MAP[ch] || `${ch} ch`;
}

export function formatBitDepth(bitDepth) {
  const depth = Number(bitDepth);
  if (!Number.isFinite(depth) || depth <= 0) return '';
  return `${Math.round(depth)}-bit`;
}

export function formatSamplingRate(samplingRateHz) {
  const hz = Number(samplingRateHz);
  if (!Number.isFinite(hz) || hz <= 0) return '';
  if (hz >= 1000000) {
    return `${Number((hz / 1000000).toFixed(2))} MHz`;
  }
  if (hz >= 1000) {
    return `${Number((hz / 1000).toFixed(1))} kHz`;
  }
  return `${Math.round(hz)} Hz`;
}

export function formatBitrate(bitrateKbps) {
  const raw = Number(bitrateKbps);
  if (!Number.isFinite(raw)) return '';
  const kbps = Math.round(raw);
  if (kbps <= 0) return '';
  if (kbps >= 10000) {
    return `${Number((kbps / 1000).toFixed(1))} Mbps`;
  }
  return `${kbps} kbps`;
}

/**
 * Build left & right quality pill field arrays for the popup UI.
 * @param {object} state
 * @returns {{ leftParts: string[], rightParts: string[] }}
 */
export function buildQualityPillParts(state) {
  const leftParts = [];
  const rightParts = [];
  if (!state || !state.hasMedia) {
    return { leftParts, rightParts };
  }

  const vCodec = formatVideoCodec(state.videoCodec);
  if (vCodec) {
    const vRes = formatResolution(state.videoHeight);
    leftParts.push(vCodec);
    if (vRes) leftParts.push(vRes);

    const aCodec = formatAudioCodec(state.audioCodec);
    const aChannels = formatChannels(state.channels);
    const aBitrate = formatBitrate(state.audioBitrate);
    if (aCodec) rightParts.push(aCodec);
    if (aChannels) rightParts.push(aChannels);
    if (aBitrate) rightParts.push(aBitrate);
    return { leftParts, rightParts };
  }

  const aCodec = formatAudioCodec(state.audioCodec);
  const rawBitrate = Number(state.bitrate) > 0 ? state.bitrate : state.audioBitrate;
  const aBitrate = formatBitrate(rawBitrate);
  if (isLosslessAudioCodec(state.audioCodec)) {
    const depth = formatBitDepth(state.bitDepth);
    const rate = formatSamplingRate(state.samplingRate);
    if (depth) leftParts.push(depth);
    if (rate) leftParts.push(rate);
  }
  if (aCodec) rightParts.push(aCodec);
  if (aBitrate) rightParts.push(aBitrate);

  return { leftParts, rightParts };
}
