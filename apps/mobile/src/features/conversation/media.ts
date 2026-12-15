/*
 * Bounded attachments and tool-result media for the conversation reducer.
 *
 * The phone never fetches workspace files. It only renders image data that the
 * Host actually included in a message or tool result (`data:image/...`), and
 * strips raw base64 from the text output so a code cell stays readable.
 */

/** Card output cap (§5.4): beyond this the row shows the head and a "show all". */
export const TOOL_OUTPUT_LIMIT = 4096;

/** Bounded inline tool result images; one RACP frame is at most 1 MiB. */
export const TOOL_IMAGE_LIMIT = 4;
const TOOL_IMAGE_CHARS = 512 * 1024;
const TOOL_IMAGE_TOTAL_CHARS = 900 * 1024;

/** One bounded inline image carried by a tool result. */
export type ToolImage = {
  readonly dataUrl: string;
  readonly mimeType: string | null;
  readonly name: string | null;
};

/** One attachment rendered beside a message. */
export type MessageAttachmentView = {
  readonly kind: "image" | "file" | "session";
  readonly name: string;
  readonly ref: string;
  readonly mimeType: string | null;
  readonly size: number | null;
  /** Present only when the Host supplied bounded image data with the message. */
  readonly dataUrl: string | null;
};

export function textField(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

export function recordField(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function outputOf(text: string): { output: string; truncated: boolean } {
  if (text.length <= TOOL_OUTPUT_LIMIT) return { output: text, truncated: false };
  return { output: text.slice(0, TOOL_OUTPUT_LIMIT), truncated: true };
}

function imageDataUrl(data: unknown, mimeType: unknown): string | null {
  if (typeof data !== "string" || typeof mimeType !== "string") return null;
  if (!/^image\/[a-z0-9.+-]+$/i.test(mimeType)) return null;
  const body = data.replace(/\s+/g, "");
  if (body.length === 0 || body.length > TOOL_IMAGE_CHARS) return null;
  if (!/^[A-Za-z0-9+/=]+$/.test(body)) return null;
  return `data:${mimeType};base64,${body}`;
}

function dataUrlOf(value: unknown): string | null {
  if (typeof value !== "string") return null;
  if (value.length > TOOL_IMAGE_CHARS) return null;
  return /^data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+$/i.test(value) ? value : null;
}

function mimeTypeOfDataUrl(dataUrl: string): string | null {
  return /^data:(image\/[a-z0-9.+-]+);base64,/i.exec(dataUrl)?.[1]?.toLowerCase() ?? null;
}

export function attachmentsOf(message: unknown): readonly MessageAttachmentView[] {
  const list = recordField(message)?.attachments;
  if (!Array.isArray(list)) return [];
  const attachments: MessageAttachmentView[] = [];
  for (const raw of list.slice(0, 12)) {
    const value = recordField(raw);
    if (!value) continue;
    const kind = value.kind;
    if (kind !== "image" && kind !== "file" && kind !== "session") continue;
    const ref = textField(value.ref) ?? "";
    const name = textField(value.name) ?? ref.split("/").pop() ?? "";
    if (!ref || !name) continue;
    const mimeType = textField(value.mimeType);
    const data = textField(value.data);
    const dataUrl = kind === "image"
      ? dataUrlOf(data) ?? imageDataUrl(data, mimeType)
      : null;
    attachments.push({
      kind,
      name: name.slice(0, 256),
      ref: ref.slice(0, 1024),
      mimeType: mimeType !== null && mimeType.length > 0 ? mimeType.slice(0, 128) : null,
      size: typeof value.size === "number" && Number.isFinite(value.size) ? value.size : null,
      dataUrl,
    });
  }
  return attachments;
}

type ImageCollector = { images: ToolImage[]; chars: number };

function addImage(collector: ImageCollector, dataUrl: string, name: string | null): boolean {
  if (collector.images.length >= TOOL_IMAGE_LIMIT) return false;
  if (collector.images.some((image) => image.dataUrl === dataUrl)) return true;
  if (collector.chars + dataUrl.length > TOOL_IMAGE_TOTAL_CHARS) return false;
  collector.chars += dataUrl.length;
  collector.images.push({ dataUrl, mimeType: mimeTypeOfDataUrl(dataUrl), name });
  return true;
}

function imageFromBlock(value: Record<string, unknown>, collector: ImageCollector): boolean {
  const name = textField(value.name) ?? null;
  const direct = dataUrlOf(value.dataUrl) ?? dataUrlOf(value.url);
  if (direct !== null) return addImage(collector, direct, name);
  if (value.type === "image" || "mimeType" in value || "media_type" in value) {
    const mimeType = value.mimeType ?? value.media_type;
    const dataUrl = imageDataUrl(value.data, mimeType);
    if (dataUrl !== null) return addImage(collector, dataUrl, name);
  }
  const source = recordField(value.source);
  if (source !== null) {
    const dataUrl = imageDataUrl(source.data, source.media_type ?? source.mimeType);
    if (dataUrl !== null) return addImage(collector, dataUrl, name);
  }
  const nested = recordField(value.image);
  if (nested !== null) {
    const dataUrl = imageDataUrl(nested.data, nested.mimeType ?? nested.media_type);
    if (dataUrl !== null) return addImage(collector, dataUrl, name);
  }
  const imageUrl = recordField(value.image_url);
  const url = imageUrl !== null ? dataUrlOf(imageUrl.url) : dataUrlOf(value.image_url);
  if (url !== null) return addImage(collector, url, name);
  return false;
}

/** Remove raw base64 image blocks while collecting bounded previews. */
function sanitizeResult(value: unknown, collector: ImageCollector, depth = 0): unknown {
  if (depth > 6) return "[…]";
  const direct = dataUrlOf(value);
  if (direct !== null) {
    addImage(collector, direct, null);
    return "[image]";
  }
  if (Array.isArray(value)) return value.map((entry) => sanitizeResult(entry, collector, depth + 1));
  const record = recordField(value);
  if (record === null) return value;
  if (imageFromBlock(record, collector)) {
    return { type: "image", ...(textField(record.mimeType) ? { mimeType: record.mimeType } : {}) };
  }
  const sanitized: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(record)) {
    sanitized[key] = sanitizeResult(entry, collector, depth + 1);
  }
  return sanitized;
}

/** Text blocks from a `{ content: [...] }` tool result, without image JSON noise. */
function contentTextOf(result: unknown): string | null {
  const record = recordField(result);
  const content = record?.content;
  if (!Array.isArray(content)) return null;
  const parts: string[] = [];
  let recognized = false;
  for (const part of content) {
    const block = recordField(part);
    if (!block) continue;
    if (block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
      recognized = true;
    } else if (block.type === "image" || block.type === "image_url") {
      recognized = true;
    } else if (typeof block.text === "string") {
      parts.push(block.text);
      recognized = true;
    }
  }
  return recognized ? parts.join("\n") : null;
}

const TOOL_RESULT_ENVELOPE_LIMIT = 1024 * 1024;

/**
 * A Host may deliver a tool-result envelope as its JSON text. Recognize only
 * the `{ content: [blocks] }` shape so an ordinary string that happens to be
 * JSON (a file read, a CLI answer) stays exactly as printed.
 */
function resultEnvelopeOf(value: string): Record<string, unknown> | null {
  if (value.length > TOOL_RESULT_ENVELOPE_LIMIT) return null;
  const trimmed = value.trim();
  if (!trimmed.startsWith("{")) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  const record = recordField(parsed);
  const content = record?.content;
  if (!record || !Array.isArray(content) || content.length === 0) return null;
  const hasBlock = content.some((part) => {
    const block = recordField(part);
    return block !== null && typeof block.type === "string";
  });
  return hasBlock ? record : null;
}

export function resultContentOf(result: unknown): { output: string; truncated: boolean; images: readonly ToolImage[] } {
  if (typeof result === "string") {
    if (dataUrlOf(result) !== null) {
      const collector: ImageCollector = { images: [], chars: 0 };
      addImage(collector, result, null);
      return { output: "", truncated: false, images: collector.images };
    }
    const envelope = resultEnvelopeOf(result);
    if (envelope !== null) return resultContentOf(envelope);
    return { ...outputOf(result), images: [] };
  }
  const collector: ImageCollector = { images: [], chars: 0 };
  let text: string;
  try {
    const contentText = contentTextOf(result);
    const sanitized = sanitizeResult(result, collector);
    if (contentText !== null) text = contentText;
    else text = typeof sanitized === "string" ? sanitized : JSON.stringify(sanitized ?? null) ?? "";
  } catch {
    text = "";
  }
  return { ...outputOf(text), images: collector.images };
}
