"use client";

// Compression via a <video> element instead of WebCodecs' VideoDecoder.
//
// Why this exists: Safari plays HEVC natively (hardware, since iPadOS 13) but
// exposing HEVC through VideoDecoder is unreliable. Modern iPads record HEVC
// by default, so without this path an admin's own camera roll footage would
// fail WebCodecs decode and fall through to ffmpeg.wasm — the engine that
// already runs iPad Safari out of memory.
//
// <video> playback support is far broader than WebCodecs decode support, so
// decoding this way handles anything the device can play, while still encoding
// on the hardware encoder.
//
// Pipeline: <video> playback -> requestVideoFrameCallback -> canvas ->
// VideoEncoder -> mp4-muxer. Runs at roughly playback speed.

import { createEncodePipeline } from "@/app/_utils/video_encode_pipeline";
import { describeCapabilities } from "@/app/_utils/media_capabilities";

// If mediaTime hasn't advanced in this long, assume playback is wedged and
// give up so the next engine gets a turn instead of hanging the admin.
const STALL_TIMEOUT_MS = 15_000;

/** This path needs an encoder and per-frame callbacks, but no decoder. */
export const isBridgeSupported = () => {
  const caps = describeCapabilities();
  return caps.videoEncoder && caps.videoFrame && caps.rvfc;
};

/** Load a File into an offscreen <video> and wait for its metadata. */
const openVideo = (file) =>
  new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const video = document.createElement("video");

    video.muted = true;
    video.defaultMuted = true;
    video.playsInline = true;
    video.preload = "auto";
    // Must be in the document and rendered for requestVideoFrameCallback to
    // fire — display:none stops rendering entirely, so hide it this way.
    video.style.cssText =
      "position:fixed;left:0;top:0;width:1px;height:1px;opacity:0;pointer-events:none;z-index:-1";

    const cleanup = () => {
      video.onloadedmetadata = null;
      video.onerror = null;
    };

    video.onloadedmetadata = () => {
      cleanup();
      if (!video.videoWidth || !video.videoHeight) {
        reject(new Error("This file has no playable video track."));
        return;
      }
      resolve({ video, url });
    };

    video.onerror = () => {
      cleanup();
      URL.revokeObjectURL(url);
      video.remove();
      reject(new Error("This browser cannot play this video file."));
    };

    document.body.appendChild(video);
    video.src = url;
  });

/**
 * Transcode by playing the file and capturing frames.
 *
 * @param {File} file
 * @param {{ onProgress?: (pct: number) => void }} [opts]
 * @returns {Promise<File>} the transcoded .mp4
 */
export const transcodeWithVideoElement = async (file, { onProgress } = {}) => {
  const { video, url } = await openVideo(file);

  let pipeline = null;

  try {
    // videoWidth/videoHeight are DISPLAY dimensions — the browser has already
    // applied the container's rotation matrix. That is why this path needs
    // none of the rotation handling the WebCodecs path does.
    pipeline = await createEncodePipeline({
      displayWidth: video.videoWidth,
      displayHeight: video.videoHeight,
      durationSec: video.duration,
    });
    const { width, height, ctx, encoder } = pipeline;

    const durationSec = Number.isFinite(video.duration) ? video.duration : 0;

    await new Promise((resolve, reject) => {
      let lastAdvance = Date.now();
      let lastMediaTime = -1;
      let finished = false;
      // While we have deliberately paused to let the encoder catch up,
      // mediaTime legitimately stops advancing — that is not a stall.
      let throttled = false;

      const stallTimer = setInterval(() => {
        if (finished || throttled) return;
        if (Date.now() - lastAdvance > STALL_TIMEOUT_MS) {
          finished = true;
          clearInterval(stallTimer);
          reject(new Error("Video playback stalled during compression."));
        }
      }, 1000);

      const done = (err) => {
        if (finished) return;
        finished = true;
        clearInterval(stallTimer);
        if (err) reject(err);
        else resolve();
      };

      const onFrame = (_now, meta) => {
        if (finished) return;

        try {
          const mediaTime = meta?.mediaTime ?? video.currentTime;
          if (mediaTime > lastMediaTime) {
            lastMediaTime = mediaTime;
            lastAdvance = Date.now();
          }

          const timestamp = Math.max(0, Math.round(mediaTime * 1e6));

          if (!pipeline.shouldSkip(timestamp)) {
            ctx.drawImage(video, 0, 0, width, height);
            pipeline.encodeCanvas(timestamp);
          }
          pipeline.throwIfFailed();

          if (onProgress && durationSec > 0) {
            onProgress(
              Math.min(99, Math.round((mediaTime / durationSec) * 100))
            );
          }

          // Backpressure: pause playback rather than letting the encode queue
          // grow unbounded on a slower device.
          if (encoder.encodeQueueSize > 12 && !video.paused) {
            throttled = true;
            video.pause();
            const resume = setInterval(() => {
              if (finished) {
                clearInterval(resume);
                return;
              }
              if (encoder.encodeQueueSize <= 4) {
                clearInterval(resume);
                throttled = false;
                lastAdvance = Date.now();
                video.play().catch(() => {});
              }
            }, 50);
          }

          video.requestVideoFrameCallback(onFrame);
        } catch (err) {
          done(err);
        }
      };

      video.onended = () => done();
      video.onerror = () => done(new Error("Playback failed during compression."));

      video.requestVideoFrameCallback(onFrame);
      video.play().catch((err) =>
        done(new Error(`Could not play the video to compress it (${err.message}).`))
      );
    });

    const output = await pipeline.finish(file.name);
    onProgress?.(100);
    return output;
  } finally {
    video.onended = null;
    video.onerror = null;
    video.pause();
    video.removeAttribute("src");
    video.load();
    video.remove();
    URL.revokeObjectURL(url);
    pipeline?.close();
  }
};

export default transcodeWithVideoElement;
