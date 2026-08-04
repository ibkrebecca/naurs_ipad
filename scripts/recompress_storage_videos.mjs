/**
 * Recompress the class videos already in Firebase Storage.
 *
 * The videos uploaded before the compressor was fixed went up untouched —
 * 20-60 MB .mov files that are slow to load and expensive to serve. This walks
 * the `classes` collection, transcodes each oversized video with the same
 * targets the browser now uses (see app/_utils/video_targets.js), uploads the
 * result as a new object, and repoints the Firestore `video` field at it.
 *
 * The ORIGINAL objects are left in the bucket. They become orphaned once
 * Firestore points elsewhere; the generated report lists them so you can
 * delete them from the Firebase Console once you're happy with the new ones.
 *
 * Everything goes through Firebase REST APIs — the JS SDK fails under Node.
 * Run with Storage App Check enforcement OFF (Node has no App Check token).
 *
 * Dry run (default, writes nothing):
 *   node --env-file=.env scripts/recompress_storage_videos.mjs
 *
 * For real:
 *   node --env-file=.env scripts/recompress_storage_videos.mjs --apply
 *
 * Re-running is safe: anything already a small .mp4 is skipped.
 */

import readline from "node:readline";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import ffmpegPath from "ffmpeg-static";

const execFileAsync = promisify(execFile);

const FIREBASE_STORAGE_HOST = "firebasestorage.googleapis.com";

const API_KEY = process.env.NEXT_PUBLIC_FIREBASE_API_KEY;
const PROJECT_ID = process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID;
const BUCKET = process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET;

const FIRESTORE_BASE = `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents`;

const APPLY = process.argv.includes("--apply");

// Mirrors app/_utils/video_targets.js.
const MAX_LONG_EDGE = 1280;
const MAX_FPS = 30;
const TARGET_BYTES = 8 * 1024 * 1024;
const MIN_BITRATE = 300_000;
const MAX_BITRATE = 2_000_000;

// Videos already below this and already .mp4 are left alone.
const SKIP_BELOW_BYTES = 10 * 1024 * 1024;

const ask = (question, { hidden = false } = {}) =>
  new Promise((resolve) => {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
    });
    if (hidden) {
      const onData = () => rl.output.write(`\r${question}`);
      rl.input.on("data", onData);
      rl.question(question, (answer) => {
        rl.input.off("data", onData);
        rl.output.write("\n");
        rl.close();
        resolve(answer.trim());
      });
    } else {
      rl.question(question, (answer) => {
        rl.close();
        resolve(answer.trim());
      });
    }
  });

const mb = (bytes) => `${(bytes / (1024 * 1024)).toFixed(2)} MB`;

async function signIn(email, password) {
  const res = await fetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${API_KEY}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password, returnSecureToken: true }),
    },
  );
  const data = await res.json();
  if (!res.ok) {
    throw new Error(`Sign-in failed: ${data.error?.message || res.statusText}`);
  }
  return data.idToken;
}

async function listClasses(idToken) {
  const docs = [];
  let pageToken = "";
  do {
    const url = new URL(`${FIRESTORE_BASE}/classes`);
    url.searchParams.set("pageSize", "300");
    if (pageToken) url.searchParams.set("pageToken", pageToken);

    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${idToken}` },
    });
    const data = await res.json();
    if (!res.ok) {
      throw new Error(
        `List classes failed: ${data.error?.message || res.statusText}`,
      );
    }
    for (const doc of data.documents || []) docs.push(doc);
    pageToken = data.nextPageToken || "";
  } while (pageToken);
  return docs;
}

const strField = (doc, key) => doc.fields?.[key]?.stringValue ?? null;
const docId = (doc) => doc.name.split("/").pop();

async function patchFields(idToken, id, fields) {
  const url = new URL(`${FIRESTORE_BASE}/classes/${id}`);
  for (const key of Object.keys(fields)) {
    url.searchParams.append("updateMask.fieldPaths", key);
  }
  const body = {
    fields: Object.fromEntries(
      Object.entries(fields).map(([k, v]) => [k, { stringValue: v }]),
    ),
  };
  const res = await fetch(url, {
    method: "PATCH",
    headers: {
      Authorization: `Bearer ${idToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(`Update failed: ${data.error?.message || res.statusText}`);
  }
}

async function uploadBytesToStorage(idToken, bytes, objectPath, contentType) {
  const uploadUrl = `https://${FIREBASE_STORAGE_HOST}/v0/b/${BUCKET}/o?uploadType=media&name=${encodeURIComponent(
    objectPath,
  )}`;
  const res = await fetch(uploadUrl, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${idToken}`,
      "Content-Type": contentType,
    },
    body: bytes,
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(`upload failed: ${data.error?.message || res.statusText}`);
  }
  const token = data.downloadTokens?.split(",")[0];
  return `https://${FIREBASE_STORAGE_HOST}/v0/b/${BUCKET}/o/${encodeURIComponent(
    objectPath,
  )}?alt=media${token ? `&token=${token}` : ""}`;
}

const isFirebaseUrl = (v) =>
  typeof v === "string" && v.includes(FIREBASE_STORAGE_HOST);

/** Pull the object path out of a Storage download URL. */
function objectPathOf(url) {
  const match = url.match(/\/o\/([^?]+)/);
  return match ? decodeURIComponent(match[1]) : null;
}

/** Probe duration by parsing ffmpeg's own stderr — ffprobe isn't bundled. */
async function durationOf(path) {
  try {
    await execFileAsync(ffmpegPath, ["-i", path, "-f", "null", "-"]);
  } catch (err) {
    const match = /Duration: (\d+):(\d+):(\d+\.\d+)/.exec(err.stderr || "");
    if (match) {
      return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
    }
  }
  return 0;
}

const bitrateForDuration = (durationSec) => {
  if (!durationSec || !Number.isFinite(durationSec) || durationSec <= 0) {
    return MAX_BITRATE;
  }
  const ideal = Math.floor((TARGET_BYTES * 8) / durationSec);
  return Math.min(MAX_BITRATE, Math.max(MIN_BITRATE, ideal));
};

async function transcode(inputPath, outputPath) {
  const bitrate = bitrateForDuration(await durationOf(inputPath));

  await execFileAsync(ffmpegPath, [
    "-y",
    "-i",
    inputPath,
    // Cap the long edge whichever way round the video is.
    "-vf",
    `scale='if(gt(iw,ih),min(${MAX_LONG_EDGE},iw),-2)':'if(gt(iw,ih),-2,min(${MAX_LONG_EDGE},ih))'`,
    "-r",
    String(MAX_FPS),
    "-c:v",
    "libx264",
    "-preset",
    "slow",
    "-crf",
    "30",
    "-maxrate",
    String(bitrate),
    "-bufsize",
    String(bitrate * 2),
    "-pix_fmt",
    "yuv420p",
    // Class videos always play muted.
    "-an",
    "-movflags",
    "+faststart",
    outputPath,
  ]);

  return statSync(outputPath).size;
}

function renderReport({ processed, skipped, failures, totalBefore, totalAfter }) {
  const lines = [];
  lines.push("# Video Recompression");
  lines.push("");
  lines.push(`Run: ${new Date().toISOString()}`);
  lines.push(`Mode: ${APPLY ? "applied" : "DRY RUN (nothing was written)"}`);
  lines.push("");
  lines.push(
    `Recompressed **${processed.length}**, skipped **${skipped.length}**, failed **${failures.length}**.`,
  );
  if (totalBefore > 0) {
    const saved = totalBefore - totalAfter;
    lines.push("");
    lines.push(
      `Total: ${mb(totalBefore)} → ${mb(totalAfter)} — **${mb(saved)} saved** ` +
        `(${((saved / totalBefore) * 100).toFixed(0)}%).`,
    );
  }

  if (processed.length > 0) {
    lines.push("");
    lines.push("## Recompressed");
    lines.push("");
    lines.push("| Class | Before | After | Saved |");
    lines.push("| --- | --- | --- | --- |");
    for (const p of processed) {
      lines.push(
        `| ${p.name || p.id} | ${mb(p.before)} | ${mb(p.after)} | ${(
          (1 - p.after / p.before) *
          100
        ).toFixed(0)}% |`,
      );
    }

    lines.push("");
    lines.push("## Orphaned originals — safe to delete in the Console");
    lines.push("");
    lines.push(
      "These are no longer referenced by any class. Delete them under " +
        "Storage → Files to stop paying for them:",
    );
    lines.push("");
    for (const p of processed) {
      if (p.oldObjectPath) lines.push(`- \`${p.oldObjectPath}\` (${mb(p.before)})`);
    }
  }

  if (skipped.length > 0) {
    lines.push("");
    lines.push("## Skipped");
    lines.push("");
    for (const s of skipped) lines.push(`- ${s.name || s.id} — ${s.reason}`);
  }

  if (failures.length > 0) {
    lines.push("");
    lines.push("## Failed");
    lines.push("");
    for (const f of failures) lines.push(`- ${f.id} — ${f.message}`);
  }

  lines.push("");
  return lines.join("\n");
}

async function main() {
  if (!API_KEY || !PROJECT_ID || !BUCKET) {
    throw new Error(
      "Missing env vars (NEXT_PUBLIC_FIREBASE_API_KEY / _PROJECT_ID / _STORAGE_BUCKET). " +
        "Run with: node --env-file=.env scripts/recompress_storage_videos.mjs",
    );
  }
  if (!ffmpegPath) {
    throw new Error("ffmpeg-static did not provide a binary. Run npm install.");
  }

  console.log(
    APPLY
      ? "Mode: APPLY — Storage and Firestore will be written to.\n"
      : "Mode: DRY RUN — transcoding locally to measure savings, writing nothing.\n" +
          "      Re-run with --apply to keep the results.\n",
  );

  const email = process.env.ADMIN_EMAIL || (await ask("Admin email: "));
  const password =
    process.env.ADMIN_PASSWORD ||
    (await ask("Admin password: ", { hidden: true }));
  const idToken = await signIn(email, password);

  const docs = await listClasses(idToken);
  console.log(`\nFound ${docs.length} classes.\n`);

  const workDir = mkdtempSync(join(tmpdir(), "naurs-recompress-"));
  const processed = [];
  const skipped = [];
  const failures = [];
  let totalBefore = 0;
  let totalAfter = 0;

  for (const doc of docs) {
    const id = docId(doc);
    const name = strField(doc, "name");
    const video = strField(doc, "video");
    const label = name || id;

    if (!video) {
      skipped.push({ id, name, reason: "no video" });
      continue;
    }
    if (!isFirebaseUrl(video)) {
      skipped.push({ id, name, reason: "video is not on Firebase Storage" });
      console.log(`· ${label} → skipped (not on Storage)`);
      continue;
    }

    const inputPath = join(workDir, `${id}-in`);
    const outputPath = join(workDir, `${id}-out.mp4`);

    try {
      const res = await fetch(video);
      if (!res.ok) {
        throw new Error(`download failed: ${res.status} ${res.statusText}`);
      }
      const bytes = Buffer.from(await res.arrayBuffer());
      const oldObjectPath = objectPathOf(video);
      const isMp4 = (oldObjectPath || "").toLowerCase().endsWith(".mp4");

      if (isMp4 && bytes.length < SKIP_BELOW_BYTES) {
        skipped.push({
          id,
          name,
          reason: `already a ${mb(bytes.length)} .mp4`,
        });
        console.log(`· ${label} → skipped (already ${mb(bytes.length)} .mp4)`);
        continue;
      }

      writeFileSync(inputPath, bytes);
      process.stdout.write(`  ${label} → transcoding ${mb(bytes.length)}… `);
      const afterSize = await transcode(inputPath, outputPath);

      if (afterSize >= bytes.length) {
        skipped.push({
          id,
          name,
          reason: "recompressing made it bigger, left as-is",
        });
        console.log("no gain, skipped");
        continue;
      }

      totalBefore += bytes.length;
      totalAfter += afterSize;

      if (!APPLY) {
        console.log(`${mb(afterSize)} (dry run)`);
        processed.push({
          id,
          name,
          before: bytes.length,
          after: afterSize,
          oldObjectPath,
        });
        continue;
      }

      const baseName = (oldObjectPath || `${id}.mp4`)
        .split("/")
        .pop()
        .replace(/^\d+-/, "")
        .replace(/\.[^.]+$/, "");
      const newObjectPath = `classes/videos/${Date.now()}-${baseName}.mp4`;

      const newUrl = await uploadBytesToStorage(
        idToken,
        readFileSync(outputPath),
        newObjectPath,
        "video/mp4",
      );

      // Confirm the new object is actually readable before repointing.
      const verify = await fetch(newUrl, { method: "HEAD" });
      if (!verify.ok) {
        throw new Error(`uploaded file is not readable (${verify.status})`);
      }

      await patchFields(idToken, id, { video: newUrl });

      processed.push({
        id,
        name,
        before: bytes.length,
        after: afterSize,
        oldObjectPath,
      });
      console.log(`${mb(afterSize)} ✓`);
    } catch (err) {
      failures.push({ id, message: err.message || String(err) });
      console.log(`FAILED: ${err.message || err}`);
    } finally {
      rmSync(inputPath, { force: true });
      rmSync(outputPath, { force: true });
    }
  }

  rmSync(workDir, { recursive: true, force: true });

  const report = renderReport({
    processed,
    skipped,
    failures,
    totalBefore,
    totalAfter,
  });
  writeFileSync("VIDEO_RECOMPRESSION.md", report);

  console.log(
    `\nDone. ${processed.length} recompressed, ${skipped.length} skipped, ` +
      `${failures.length} failed.`,
  );
  if (totalBefore > 0) {
    console.log(
      `${mb(totalBefore)} → ${mb(totalAfter)} (${mb(
        totalBefore - totalAfter,
      )} saved)`,
    );
  }
  console.log("Report written to VIDEO_RECOMPRESSION.md");
  if (!APPLY) console.log("\nThis was a dry run. Re-run with --apply to keep it.");

  if (failures.length > 0) process.exitCode = 1;
}

main().catch((err) => {
  console.error(`\nRecompression aborted: ${err.message || err}`);
  process.exit(1);
});
