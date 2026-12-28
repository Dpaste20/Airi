import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ImageAttachment, ImageContentBlock } from "./events.ts";

export const SUPPORTED_IMAGE_MIME_TYPES = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
] as const;

export type SupportedImageMimeType = (typeof SUPPORTED_IMAGE_MIME_TYPES)[number];

/** Maximum raw image file size accepted before SDK-side resizing (20 MiB). */
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

let nextAttachmentCounter = 0;

function makeAttachmentId(): string {
  nextAttachmentCounter += 1;
  return `img_${Date.now()}_${nextAttachmentCounter}`;
}

function extensionForMimeType(mimeType: SupportedImageMimeType): string {
  switch (mimeType) {
    case "image/png":
      return "png";
    case "image/jpeg":
      return "jpg";
    case "image/webp":
      return "webp";
    case "image/gif":
      return "gif";
  }
}

/** Detects a supported image MIME type from file header magic bytes. */
export function detectImageMimeType(bytes: Uint8Array): SupportedImageMimeType | null {
  if (bytes.length >= 8) {
    // PNG: 89 50 4E 47 0D 0A 1A 0A
    if (
      bytes[0] === 0x89 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x4e &&
      bytes[3] === 0x47 &&
      bytes[4] === 0x0d &&
      bytes[5] === 0x0a &&
      bytes[6] === 0x1a &&
      bytes[7] === 0x0a
    ) {
      return "image/png";
    }
  }

  if (bytes.length >= 3) {
    // JPEG: FF D8 FF
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
      return "image/jpeg";
    }
  }

  if (bytes.length >= 6) {
    // GIF87a / GIF89a
    if (
      bytes[0] === 0x47 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x46 &&
      bytes[3] === 0x38 &&
      (bytes[4] === 0x37 || bytes[4] === 0x39) &&
      bytes[5] === 0x61
    ) {
      return "image/gif";
    }
  }

  if (bytes.length >= 12) {
    // WebP: RIFF....WEBP
    if (
      bytes[0] === 0x52 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x46 &&
      bytes[3] === 0x46 &&
      bytes[8] === 0x57 &&
      bytes[9] === 0x45 &&
      bytes[10] === 0x42 &&
      bytes[11] === 0x50
    ) {
      return "image/webp";
    }
  }

  return null;
}

/** Formats a byte count compactly for attachment chips (e.g. "142 KB"). */
export function formatImageSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${Math.round(kb)} KB`;
  return `${(kb / 1024).toFixed(1)} MB`;
}

/** Formats a compact transcript marker for attached images. */
export function formatImageBadge(count: number): string {
  return count === 1 ? "[1 image]" : `[${count} images]`;
}

export function toImageContentBlock(attachment: ImageAttachment): ImageContentBlock {
  return {
    type: "image",
    data: attachment.data,
    mimeType: attachment.mimeType,
  };
}

/**
 * Normalizes a user-supplied image path: trims whitespace, removes matching quotes,
 * handles `file://` URLs, unescapes shell-escaped spaces, expands `~`, and resolves
 * relative paths against `cwd`.
 */
export function resolveImagePath(rawPath: string, cwd = process.cwd()): string {
  let value = rawPath.trim();
  if (
    (value.startsWith("'") && value.endsWith("'")) ||
    (value.startsWith('"') && value.endsWith('"'))
  ) {
    value = value.slice(1, -1).trim();
  }

  if (value.startsWith("file://")) {
    try {
      value = fileURLToPath(value);
    } catch {
      // Fall through so validation reports the bad path cleanly.
    }
  } else {
    value = value.replace(/\\ /g, " ");
  }

  if (value === "~") {
    value = homedir();
  } else if (value.startsWith("~/") || value.startsWith("~\\")) {
    value = join(homedir(), value.slice(2));
  }

  return resolve(cwd, value);
}

export function createImageAttachment(
  bytes: Uint8Array,
  name?: string,
  expectedMimeType?: string,
): ImageAttachment {
  if (bytes.byteLength === 0) {
    throw new Error("Image data is empty.");
  }
  if (bytes.byteLength > MAX_IMAGE_BYTES) {
    throw new Error(
      `Image is too large (${formatImageSize(bytes.byteLength)}). Maximum supported size is ${formatImageSize(MAX_IMAGE_BYTES)}.`,
    );
  }

  const detected = detectImageMimeType(bytes);
  if (!detected) {
    const hint = expectedMimeType ? ` (reported type: ${expectedMimeType})` : "";
    throw new Error(
      `Unsupported image format${hint}. Supported formats: PNG, JPEG, WebP, GIF.`,
    );
  }

  const fallbackName = `clipboard.${extensionForMimeType(detected)}`;
  return {
    id: makeAttachmentId(),
    name: name?.trim() || fallbackName,
    mimeType: detected,
    data: Buffer.from(bytes).toString("base64"),
    sizeBytes: bytes.byteLength,
  };
}

/** Loads and validates a local image file as a base64 attachment. */
export async function loadImageFromFile(
  rawPath: string,
  cwd = process.cwd(),
): Promise<ImageAttachment> {
  const trimmed = rawPath.trim();
  if (!trimmed) {
    throw new Error("Please provide an image file path.");
  }

  const fullPath = resolveImagePath(trimmed, cwd);
  let info;
  try {
    info = await stat(fullPath);
  } catch {
    throw new Error(`Image file not found: ${fullPath}`);
  }
  if (!info.isFile()) {
    throw new Error(`Path is not a file: ${fullPath}`);
  }
  if (info.size === 0) {
    throw new Error(`Image file is empty: ${fullPath}`);
  }
  if (info.size > MAX_IMAGE_BYTES) {
    throw new Error(
      `Image is too large (${formatImageSize(info.size)}). Maximum supported size is ${formatImageSize(MAX_IMAGE_BYTES)}.`,
    );
  }

  const bytes = await readFile(fullPath);
  return createImageAttachment(bytes, basename(fullPath));
}

function runCommandBytes(
  cmd: string,
  args: string[],
  timeoutMs = 5000,
): Promise<Buffer | null> {
  return new Promise((resolvePromise) => {
    let settled = false;
    const finish = (value: Buffer | null) => {
      if (settled) return;
      settled = true;
      resolvePromise(value);
    };

    try {
      const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "ignore"] });
      const chunks: Buffer[] = [];
      let total = 0;

      const timer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Ignore.
        }
        finish(null);
      }, timeoutMs);
      timer.unref?.();

      child.stdout.on("data", (chunk: Buffer) => {
        total += chunk.byteLength;
        if (total > MAX_IMAGE_BYTES + 1024) {
          clearTimeout(timer);
          try {
            child.kill("SIGKILL");
          } catch {
            // Ignore.
          }
          finish(null);
          return;
        }
        chunks.push(chunk);
      });

      child.on("error", () => {
        clearTimeout(timer);
        finish(null);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (code !== 0) {
          finish(null);
          return;
        }
        finish(Buffer.concat(chunks));
      });
    } catch {
      finish(null);
    }
  });
}

function pickImageMimeFromList(rawList: string): SupportedImageMimeType | null {
  const available = rawList
    .split(/\r?\n/)
    .map((line) => line.split(";")[0]?.trim().toLowerCase() ?? "")
    .filter(Boolean);

  for (const preferred of SUPPORTED_IMAGE_MIME_TYPES) {
    if (available.includes(preferred)) {
      return preferred;
    }
  }
  return null;
}

async function readLinuxWaylandImage(): Promise<ImageAttachment | null> {
  const listBuf = await runCommandBytes("wl-paste", ["--list-types"]);
  if (!listBuf) return null;
  const mime = pickImageMimeFromList(listBuf.toString("utf8"));
  if (!mime) return null;
  const data = await runCommandBytes("wl-paste", ["--no-newline", "--type", mime]);
  if (!data || data.byteLength === 0) return null;
  return createImageAttachment(data, `clipboard.${extensionForMimeType(mime)}`, mime);
}

async function readLinuxX11Image(): Promise<ImageAttachment | null> {
  const listBuf = await runCommandBytes("xclip", ["-selection", "clipboard", "-t", "TARGETS", "-o"]);
  if (!listBuf) return null;
  const mime = pickImageMimeFromList(listBuf.toString("utf8"));
  if (!mime) return null;
  const data = await runCommandBytes("xclip", ["-selection", "clipboard", "-t", mime, "-o"]);
  if (!data || data.byteLength === 0) return null;
  return createImageAttachment(data, `clipboard.${extensionForMimeType(mime)}`, mime);
}

async function readMacOsImage(): Promise<ImageAttachment | null> {
  const dir = await mkdtemp(join(tmpdir(), "airi-clip-"));
  const filePath = join(dir, "clipboard.png");
  try {
    const script = `try\nset imgData to the clipboard as «class PNGf»\nset outFile to open for access POSIX file "${filePath}" with write permission\nwrite imgData to outFile\nclose access outFile\nreturn "ok"\non error\nreturn "none"\nend try`;
    const result = await runCommandBytes("osascript", ["-e", script]);
    if (!result || !result.toString("utf8").includes("ok")) return null;
    const data = await readFile(filePath);
    if (data.byteLength === 0) return null;
    return createImageAttachment(data, "clipboard.png", "image/png");
  } catch {
    return null;
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

async function readClipboardText(env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  const candidates: Array<[string, string[]]> =
    process.platform === "darwin"
      ? [["pbpaste", []]]
      : [
          ...(env.WAYLAND_DISPLAY ? [["wl-paste", ["--no-newline"]] as [string, string[]]] : []),
          ["xclip", ["-selection", "clipboard", "-o"]],
          ["xsel", ["--clipboard", "--output"]],
        ];

  for (const [cmd, args] of candidates) {
    const buf = await runCommandBytes(cmd, args, 2500);
    if (buf && buf.byteLength > 0) {
      return buf.toString("utf8").trim();
    }
  }
  return null;
}

/**
 * Reads an image from the OS clipboard (supports Wayland wl-paste, X11 xclip,
 * macOS osascript). If the clipboard contains a path or file:// URL pointing to
 * a supported local image file, that file is loaded as well.
 */
export async function readClipboardImage(
  cwd = process.cwd(),
  env: NodeJS.ProcessEnv = process.env,
): Promise<ImageAttachment | null> {
  let image: ImageAttachment | null = null;

  if (process.platform === "darwin") {
    image = await readMacOsImage();
  } else if (process.platform === "linux") {
    if (env.WAYLAND_DISPLAY) {
      image = await readLinuxWaylandImage();
    }
    if (!image) {
      image = await readLinuxX11Image();
    }
  }

  if (image) return image;

  // Fallback: handle copied image file paths or file:// URIs (e.g. from a file manager).
  const text = await readClipboardText(env);
  if (!text) return null;
  const firstLine = text.split(/\r?\n/)[0]?.trim() ?? "";
  if (!firstLine) return null;
  if (
    firstLine.startsWith("file://") ||
    firstLine.startsWith("/") ||
    firstLine.startsWith("~/") ||
    firstLine.startsWith('"') ||
    firstLine.startsWith("'")
  ) {
    try {
      return await loadImageFromFile(firstLine, cwd);
    } catch {
      return null;
    }
  }

  return null;
}
