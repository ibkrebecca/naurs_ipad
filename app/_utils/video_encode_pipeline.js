"use client";

// Shared H.264 encode + mux setup, used by both compression engines
// (webcodecs_transcode.js and video_element_transcode.js).
//
// The two engines differ only in how they get pixels — one demuxes and decodes
// with VideoDecoder, the other plays the file in a <video> element. Everything
// downstream of "here is a frame" is identical, so it lives here.

import {
  KEYFRAME_INTERVAL_SEC,
  MAX_FPS,
  bitrateForDuration,
  scaleToFit,
} from "@/app/_utils/video_targets";

// Encoder profiles to try, best first: H.264 Main then Baseline, level 3.1.
// Level 3.1 covers 1280x720@30, which is our ceiling.
export const CODEC_CANDIDATES = ["avc1.4d401f", "avc1.42001f"];

/** First H.264 profile this device will actually encode at the given size. */
export const pickEncoderCodec = async (width, height, bitrate) => {
  for (const codec of CODEC_CANDIDATES) {
    const support = await window.VideoEncoder.isConfigSupported({
      codec,
      width,
      height,
      bitrate,
      framerate: MAX_FPS,
    }).catch(() => null);
    if (support?.supported) return codec;
  }
  return null;
};

/**
 * Build the canvas / encoder / muxer chain for a given display size.
 *
 * @param {{ displayWidth: number, displayHeight: number, durationSec: number }} opts
 * @returns {Promise<object>} the pipeline, including addFrame/finish helpers
 */
export const createEncodePipeline = async ({
  displayWidth,
  displayHeight,
  durationSec,
}) => {
  const { Muxer, ArrayBufferTarget } = await import("mp4-muxer");

  const { width, height } = scaleToFit(displayWidth, displayHeight);
  const bitrate = bitrateForDuration(durationSec);

  const codec = await pickEncoderCodec(width, height, bitrate);
  if (!codec) {
    throw new Error("This browser cannot encode H.264 video (no VideoEncoder).");
  }

  const canvas =
    typeof OffscreenCanvas === "function"
      ? new OffscreenCanvas(width, height)
      : Object.assign(document.createElement("canvas"), { width, height });
  const ctx = canvas.getContext("2d", { alpha: false });

  const muxer = new Muxer({
    target: new ArrayBufferTarget(),
    video: { codec: "avc", width, height, frameRate: MAX_FPS },
    // Put the moov atom at the front so playback can start before the whole
    // file has downloaded — the equivalent of ffmpeg's +faststart.
    fastStart: "in-memory",
    // Source timestamps rarely start at exactly 0.
    firstTimestampBehavior: "offset",
  });

  let encoderError = null;
  const encoder = new window.VideoEncoder({
    output: (chunk, meta) => muxer.addVideoChunk(chunk, meta),
    error: (err) => {
      encoderError = err;
    },
  });
  encoder.configure({
    codec,
    width,
    height,
    bitrate,
    framerate: MAX_FPS,
    latencyMode: "quality",
    hardwareAcceleration: "prefer-hardware",
    avc: { format: "avc" },
  });

  const minFrameGap = 1e6 / MAX_FPS;
  const keyframeGap = KEYFRAME_INTERVAL_SEC * 1e6;
  let lastKeptTimestamp = null;
  let lastKeyframeTimestamp = null;

  return {
    width,
    height,
    ctx,
    encoder,

    /** Throw whatever the encoder reported asynchronously, if anything. */
    throwIfFailed() {
      if (encoderError) throw encoderError;
    },

    /** True when this timestamp would exceed MAX_FPS and should be skipped. */
    shouldSkip(timestamp) {
      return (
        lastKeptTimestamp !== null &&
        timestamp - lastKeptTimestamp < minFrameGap - 1000
      );
    },

    /**
     * Encode whatever has been drawn onto the canvas at this timestamp.
     * Callers draw first, then call this.
     */
    encodeCanvas(timestamp, duration) {
      lastKeptTimestamp = timestamp;

      const keyFrame =
        lastKeyframeTimestamp === null ||
        timestamp - lastKeyframeTimestamp >= keyframeGap;
      if (keyFrame) lastKeyframeTimestamp = timestamp;

      const frame = new window.VideoFrame(canvas, {
        timestamp,
        duration: duration ?? minFrameGap,
      });
      encoder.encode(frame, { keyFrame });
      frame.close();
    },

    /** Flush, mux and hand back the finished .mp4. */
    async finish(sourceName) {
      await encoder.flush();
      if (encoderError) throw encoderError;

      muxer.finalize();

      const blob = new Blob([muxer.target.buffer], { type: "video/mp4" });
      if (blob.size === 0) {
        throw new Error("Compression produced an empty file.");
      }

      const baseName = (sourceName || "video").replace(/\.[^.]+$/, "");
      return new File([blob], `${baseName}.mp4`, { type: "video/mp4" });
    },

    close() {
      if (encoder.state !== "closed") encoder.close();
    },
  };
};
