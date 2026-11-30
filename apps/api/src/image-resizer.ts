// Image-resizer Lambda: triggered by S3 ObjectCreated under uploads/ in the
// images bucket. Generates a 256px thumbnail and a 1024px medium variant under
// img/thumb/<key> and img/medium/<key>. Skips inputs whose key already lives
// under a variant prefix so the function is idempotent (writing the resize
// result back into the same bucket would otherwise re-trigger us in an
// infinite loop; the notification is also filtered to uploads/).
//
// Privacy (GB-R1-2): the original is the member's file as uploaded, with any
// EXIF block (GPS position, camera serial, capture time). Only the variants
// are ever served: CloudFront maps /img/* to the img/ prefix and the bucket
// policy lets it read nothing else. sharp drops all metadata on output unless
// asked to keep it, so this code must never call withMetadata/keepExif/
// keepMetadata. rotate() first bakes the EXIF orientation into the pixels,
// since the tag that told browsers how to turn the photo is dropped too.
//
// `sharp` is intentionally listed as an external in esbuild — at deploy
// time it comes from SharpLayer (infra/template.yaml), built from the lockfile,
// rather than bundling the platform-specific binary into the function zip.

import { GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import type { Readable } from "node:stream";

import { env } from "./lib/env.js";
import { logger } from "./lib/logger.js";
import { captureError, initSentry } from "./lib/sentry.js";

initSentry();

// Largest decoded image accepted: 40 megapixels covers any phone camera
// (a 48 MP sensor bins to 12 MP by default). sharp's default (~268 MP) let a
// 15 MB PNG that decodes to 16k x 16k exhaust the Lambda's memory, fail, retry
// and land in the DLQ (2026-11-07 review F11). Over the limit is permanent.
export const MAX_INPUT_PIXELS = 40_000_000;

export const THUMB_PREFIX = "img/thumb/";
export const MEDIUM_PREFIX = "img/medium/";
// Variant prefixes used before GB-R1-2 (scripts/migrate-photo-keys.ts still
// knows them). An object there is never resized again.
const LEGACY_VARIANT_PREFIXES = ["thumb/", "medium/"];

let cached: S3Client | undefined;

function s3(): S3Client {
  if (!cached) cached = new S3Client({ region: env.region() });
  return cached;
}

export function setS3Client(c: S3Client | undefined): void {
  cached = c;
}

// Minimal subset of the sharp surface we use; the package is loaded
// dynamically inside resizeBuffer so test bundles don't need it.
type SharpFn = (
  input: Buffer,
  opts?: { limitInputPixels?: number; failOn?: "none" | "truncated" | "error" | "warning" },
) => SharpInstance;
interface SharpInstance {
  clone(): SharpInstance;
  rotate(): SharpInstance;
  resize(opts: { width: number; height?: number; fit?: string }): SharpInstance;
  toBuffer(): Promise<Buffer>;
}

let cachedSharp: SharpFn | undefined;
async function loadSharp(): Promise<SharpFn> {
  if (cachedSharp) return cachedSharp;
  const mod = (await import("sharp")) as { default: SharpFn } | SharpFn;
  cachedSharp = typeof mod === "function" ? mod : (mod as { default: SharpFn }).default;
  return cachedSharp;
}

export function setSharpForTest(fn: SharpFn | undefined): void {
  cachedSharp = fn;
}

export interface S3EventRecord {
  s3: {
    bucket: { name: string };
    object: { key: string };
  };
}

export interface S3Event {
  Records: S3EventRecord[];
}

export function isResizedKey(key: string): boolean {
  // URL-decode the key first — S3 ObjectCreated events arrive URL-encoded
  // (spaces → "+", "/" stays "/"). Comparing the raw key would miss the
  // recursion guard for keys containing decoded characters.
  const decoded = safeDecode(key);
  return decoded.startsWith("img/") || LEGACY_VARIANT_PREFIXES.some((p) => decoded.startsWith(p));
}

function safeDecode(key: string): string {
  try {
    return decodeURIComponent(key.replace(/\+/g, " "));
  } catch {
    return key;
  }
}

interface ResizeResult {
  thumb_key: string;
  medium_key: string;
}

export async function resizeOne(bucket: string, key: string): Promise<ResizeResult | null> {
  if (isResizedKey(key)) {
    logger.debug({ key }, "resizer_skip_already_resized");
    return null;
  }
  const decoded = safeDecode(key);
  // Only member uploads are resized (the bucket notification is filtered to
  // this prefix too); anything else would land a copy under the served img/.
  if (!decoded.startsWith("uploads/")) {
    logger.warn({ key: decoded }, "resizer_skip_not_upload");
    return null;
  }
  const obj = await s3().send(new GetObjectCommand({ Bucket: bucket, Key: decoded }));
  const body = await streamToBuffer(obj.Body as Readable | undefined);
  if (!body) {
    logger.warn({ key: decoded }, "resizer_empty_body");
    return null;
  }
  const sharp = await loadSharp();
  // One input pipeline with a decode limit; both variants are clones of it.
  const source = sharp(body, { limitInputPixels: MAX_INPUT_PIXELS, failOn: "error" }).rotate();
  const [thumb, medium] = await Promise.all([
    source.clone().resize({ width: 256, fit: "inside" }).toBuffer(),
    source.clone().resize({ width: 1024, fit: "inside" }).toBuffer(),
  ]);
  const thumbKey = `${THUMB_PREFIX}${decoded}`;
  const mediumKey = `${MEDIUM_PREFIX}${decoded}`;
  const contentType = obj.ContentType ?? "application/octet-stream";
  await Promise.all([
    s3().send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: thumbKey,
        Body: thumb,
        ContentType: contentType,
      }),
    ),
    s3().send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: mediumKey,
        Body: medium,
        ContentType: contentType,
      }),
    ),
  ]);
  logger.info({ key: decoded, thumb: thumbKey, medium: mediumKey }, "resizer_ok");
  return { thumb_key: thumbKey, medium_key: mediumKey };
}

async function streamToBuffer(stream: Readable | undefined): Promise<Buffer | undefined> {
  if (!stream) return undefined;
  const chunks: Buffer[] = [];
  // The S3 stream is an AsyncIterable<Buffer | Uint8Array>; iterate to
  // accumulate. Avoid stream events to keep this dependency-free.
  for await (const chunk of stream) {
    chunks.push(chunk instanceof Buffer ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

// Errors that a retry cannot fix: the object is gone, or it is not an image
// sharp can read. Everything else (S3 throttling or timeouts, memory) is
// transient and is rethrown so Lambda's async retry runs the event again.
export function isPermanentResizeError(err: unknown): boolean {
  const e = err as { name?: string; Code?: string; message?: string } | undefined;
  if (e?.name === "NoSuchKey" || e?.Code === "NoSuchKey") return true;
  const msg = e?.message ?? "";
  return /unsupported image format|corrupt|Input buffer|Input file|Input image exceeds pixel limit|bad seek|VipsJpeg|pngload|webpload|heifload/i.test(
    msg,
  );
}

export async function handler(event: S3Event): Promise<{ processed: number }> {
  let processed = 0;
  let transient: unknown;
  for (const rec of event.Records ?? []) {
    const bucket = rec.s3?.bucket?.name;
    const key = rec.s3?.object?.key;
    if (!bucket || !key) continue;
    try {
      const result = await resizeOne(bucket, key);
      if (result) processed++;
    } catch (err) {
      captureError(err, { bucket, key });
      if (isPermanentResizeError(err)) {
        logger.warn({ err, key }, "resizer_failed_permanent");
      } else {
        logger.error({ err, key }, "resizer_failed_will_retry");
        transient ??= err;
      }
    }
  }
  // Finish the other records first, then fail the invocation so the async
  // retry (and its failure destination) handles the transient one. Re-running
  // a record that already succeeded only rewrites the same variants.
  if (transient) throw transient;
  return { processed };
}
