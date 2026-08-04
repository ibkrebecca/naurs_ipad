"use client";

// One place that answers "what can this device actually do?".
//
// Used both to choose a compression engine and to record what drove that
// choice in the upload log — so when an admin on an iPad in another country
// reports a problem, the answer is already in Firestore rather than needing a
// device you cannot reach.

/** Synchronous feature flags. Safe to call during render or on the server. */
export const describeCapabilities = () => {
  if (typeof window === "undefined") {
    return {
      videoEncoder: false,
      videoDecoder: false,
      videoFrame: false,
      rvfc: false,
      offscreenCanvas: false,
      userAgent: null,
    };
  }

  return {
    videoEncoder: typeof window.VideoEncoder !== "undefined",
    videoDecoder: typeof window.VideoDecoder !== "undefined",
    videoFrame: typeof window.VideoFrame !== "undefined",
    rvfc:
      typeof window.HTMLVideoElement !== "undefined" &&
      typeof window.HTMLVideoElement.prototype.requestVideoFrameCallback ===
        "function",
    offscreenCanvas: typeof window.OffscreenCanvas === "function",
    userAgent: window.navigator?.userAgent ?? null,
  };
};

/**
 * Plain-English summary of what is missing, for the error an admin actually
 * reads. "Compression failed" is useless from another country; "this browser
 * has no VideoEncoder" is something they can relay.
 */
export const describeMissing = () => {
  const caps = describeCapabilities();
  const missing = [];

  if (!caps.videoEncoder) missing.push("no VideoEncoder (WebCodecs encoding)");
  if (!caps.videoDecoder) missing.push("no VideoDecoder (WebCodecs decoding)");
  if (!caps.rvfc) missing.push("no requestVideoFrameCallback");

  return missing.length > 0
    ? `This browser is missing: ${missing.join(", ")}.`
    : "This browser reports the required video APIs, so the failure was codec- or memory-related.";
};

export default describeCapabilities;
