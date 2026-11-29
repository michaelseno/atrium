/**
 * Upload validation (pure): file-name sanitising and content-based classification. The extension picks
 * the family; the bytes must prove it (magic numbers for image/PDF, strict UTF-8 without NUL for text).
 * The client's Content-Type is never consulted.
 */
import type { AttachmentKind } from "../domain/types";

export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export const MAX_ATTACHMENTS_PER_MESSAGE = 5;
export const MAX_STAGED_PER_TASK = 10;

const TEXT_EXTS = [
  "md", "txt", "log", "json", "csv", "yaml", "yml", "xml",
  "ts", "tsx", "js", "jsx", "mjs", "cjs", "py", "rb", "go", "rs", "java", "kt", "swift", "c", "h", "cpp", "hpp", "cs",
  "php", "sh", "sql", "html", "css", "scss", "toml", "ini",
];
const IMAGE_EXTS: Record<string, "png" | "jpeg" | "gif" | "webp"> = { png: "png", jpg: "jpeg", jpeg: "jpeg", webp: "webp", gif: "gif" };
const IMAGE_MIME = { png: "image/png", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" } as const;
const IMAGE_LABEL = { png: "PNG", jpeg: "JPEG", gif: "GIF", webp: "WebP" } as const;

export const ALLOWED_EXTENSIONS: readonly string[] = [...TEXT_EXTS, ...Object.keys(IMAGE_EXTS), "pdf"];
export const TEXT_MIME = "text/plain; charset=utf-8";

export interface Classified { kind: AttachmentKind; mime: string; ext: string }
export interface Rejected { error: string }

/** Display name only (never a path): last path segment, no controls / bidi overrides, NFC, <= 200 chars keeping the extension. null = unusable. */
export function sanitizeName(raw: string): string | null {
  let s = raw.normalize("NFC");
  s = s.slice(Math.max(s.lastIndexOf("/"), s.lastIndexOf("\\")) + 1);
  s = s.replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩؜﻿]/g, "").trim();
  if (s === "" || s === "." || s === "..") return null;
  if (s.length > 200) {
    const dot = s.lastIndexOf(".");
    const ext = dot > 0 && s.length - dot <= 20 ? s.slice(dot) : "";
    s = s.slice(0, 200 - ext.length) + ext;
  }
  return s;
}

export function extOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot < 0 ? "" : name.slice(dot + 1).toLowerCase();
}

const startsWith = (b: Buffer, sig: number[], at = 0) => b.length >= at + sig.length && sig.every((v, i) => b[at + i] === v);
const ascii = (s: string) => [...s].map((c) => c.charCodeAt(0));

function detectImage(b: Buffer): keyof typeof IMAGE_MIME | null {
  if (startsWith(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "png";
  if (startsWith(b, [0xff, 0xd8, 0xff])) return "jpeg";
  if (startsWith(b, ascii("GIF87a")) || startsWith(b, ascii("GIF89a"))) return "gif";
  if (startsWith(b, ascii("RIFF")) && startsWith(b, ascii("WEBP"), 8)) return "webp";
  return null;
}

/** Classify an upload by extension + content. `name` is the sanitised display name. */
export function classify(name: string, bytes: Buffer): Classified | Rejected {
  const ext = extOf(name);
  if (!ext || !ALLOWED_EXTENSIONS.includes(ext)) {
    return { error: `${ext ? `.${ext}` : "files without an extension"} ${ext ? "files are" : "are"} not supported. Allowed: ${ALLOWED_EXTENSIONS.map((e) => `.${e}`).join(" ")}` };
  }
  if (ext === "pdf") {
    return startsWith(bytes, ascii("%PDF-")) ? { kind: "pdf", mime: "application/pdf", ext } : { error: `${name} is not a valid PDF` };
  }
  const family = IMAGE_EXTS[ext];
  if (family) {
    return detectImage(bytes) === family ? { kind: "image", mime: IMAGE_MIME[family], ext } : { error: `${name} is not a valid ${IMAGE_LABEL[family]} image` };
  }
  if (bytes.includes(0)) return { error: `${name} is not UTF-8 text` };
  try { new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { return { error: `${name} is not UTF-8 text` }; }
  return { kind: "text", mime: TEXT_MIME, ext };
}
