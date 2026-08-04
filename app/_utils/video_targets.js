// Shared encoding targets for class background videos.
//
// These numbers are mirrored by scripts/recompress_storage_videos.mjs so that
// videos already in Storage end up looking like newly uploaded ones.
//
// Class videos are only ever rendered as muted, looping, object-fit: cover
// backgrounds (see home/hero.js and view_class.js), so we can be aggressive:
// no audio, capped resolution, capped frame rate.

// Longest edge of the output, in pixels. Anything larger is scaled down.
export const MAX_LONG_EDGE = 1280;

// Frame rate ceiling. iPad footage is routinely 60fps, which costs roughly
// twice the bits for no visible benefit on a looping background.
export const MAX_FPS = 30;

// What we aim for. The warning modal threshold is higher (10 MB) so that
// landing slightly over target isn't treated as a problem.
export const TARGET_BYTES = 8 * 1024 * 1024;

// Bitrate guard rails, in bits per second.
const MIN_BITRATE = 300_000;
const MAX_BITRATE = 2_000_000;

// Seconds between forced keyframes.
export const KEYFRAME_INTERVAL_SEC = 2;

/**
 * Pick a video bitrate that lands a clip of the given length near TARGET_BYTES.
 *
 * Short clips get the ceiling (no reason to over-compress a 3s loop) and very
 * long clips get the floor rather than degrading without limit.
 *
 * @param {number} durationSec
 * @returns {number} bitrate in bits per second
 */
export const bitrateForDuration = (durationSec) => {
  if (!durationSec || !Number.isFinite(durationSec) || durationSec <= 0) {
    return MAX_BITRATE;
  }
  const ideal = Math.floor((TARGET_BYTES * 8) / durationSec);
  return Math.min(MAX_BITRATE, Math.max(MIN_BITRATE, ideal));
};

/**
 * Scale a display size down so its long edge fits MAX_LONG_EDGE, keeping the
 * aspect ratio and forcing even dimensions (H.264 requires them).
 *
 * @param {number} width display width, after any rotation has been applied
 * @param {number} height display height, after any rotation has been applied
 * @returns {{ width: number, height: number }}
 */
export const scaleToFit = (width, height) => {
  const longEdge = Math.max(width, height);
  const scale = longEdge > MAX_LONG_EDGE ? MAX_LONG_EDGE / longEdge : 1;
  const even = (n) => Math.max(2, Math.round((n * scale) / 2) * 2);
  return { width: even(width), height: even(height) };
};
