/*
 * A small, bounded Markdown reader for A-07 replies and thinking (§5.4).
 *
 * It covers what model answers actually use on a phone: fenced code, inline
 * code, bold/italic, links, images (data URLs only), headings, bullets and
 * quotes. HTML is never interpreted; links are validated before the renderer
 * offers to open them.
 */

export type InlineNode =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "strong"; readonly text: string }
  | { readonly kind: "em"; readonly text: string }
  | { readonly kind: "code"; readonly text: string }
  | { readonly kind: "link"; readonly text: string; readonly url: string }
  | { readonly kind: "image"; readonly alt: string; readonly url: string };

export type MarkdownBlock =
  | { readonly kind: "paragraph"; readonly inlines: readonly InlineNode[] }
  | { readonly kind: "heading"; readonly level: 1 | 2 | 3; readonly inlines: readonly InlineNode[] }
  | { readonly kind: "code"; readonly language: string | null; readonly text: string }
  | { readonly kind: "bullets"; readonly items: readonly (readonly InlineNode[])[] }
  | { readonly kind: "quote"; readonly inlines: readonly InlineNode[] };

const SAFE_LINK = /^(?:https?:\/\/|mailto:)/i;
const DATA_IMAGE = /^data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+$/i;

function isSafeUrl(url: string): boolean {
  return SAFE_LINK.test(url);
}

/** Inline spans for one paragraph line; unmatched markers stay literal text. */
export function parseInline(source: string): readonly InlineNode[] {
  const nodes: InlineNode[] = [];
  const url = "((?:[^()\\s]|\\([^()\\s]*\\))+)";
  const pattern = new RegExp(
    `(!\\[([^\\]]*)\\]\\(${url}\\))|(\\[([^\\]]+)\\]\\(${url}\\))|(\\*\\*([^*]+)\\*\\*)|(\`([^\`]+)\`)|(\\*([^*\\n]+)\\*)`,
    "g",
  );
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(source)) !== null) {
    if (match.index > cursor) nodes.push({ kind: "text", text: source.slice(cursor, match.index) });
    cursor = pattern.lastIndex;
    if (match[1] !== undefined) {
      const alt = match[2] ?? "";
      const url = match[3] ?? "";
      if (DATA_IMAGE.test(url) && url.length <= 512 * 1024) nodes.push({ kind: "image", alt, url });
      else if (isSafeUrl(url)) nodes.push({ kind: "link", text: alt || url, url });
      else nodes.push({ kind: "text", text: match[1] });
    } else if (match[4] !== undefined) {
      const text = match[5] ?? "";
      const url = match[6] ?? "";
      if (isSafeUrl(url)) nodes.push({ kind: "link", text, url });
      else nodes.push({ kind: "text", text: match[4] });
    } else if (match[7] !== undefined) {
      nodes.push({ kind: "strong", text: match[8] ?? "" });
    } else if (match[9] !== undefined) {
      nodes.push({ kind: "code", text: match[10] ?? "" });
    } else if (match[11] !== undefined) {
      nodes.push({ kind: "em", text: match[12] ?? "" });
    }
  }
  if (cursor < source.length) nodes.push({ kind: "text", text: source.slice(cursor) });
  return nodes;
}

export function parseMarkdown(source: string): readonly MarkdownBlock[] {
  const lines = source.replace(/\r\n/g, "\n").split("\n");
  const blocks: MarkdownBlock[] = [];
  let paragraph: string[] = [];
  let bullets: string[] = [];
  let quote: string[] = [];

  const flushParagraph = () => {
    if (!paragraph.length) return;
    blocks.push({ kind: "paragraph", inlines: parseInline(paragraph.join("\n")) });
    paragraph = [];
  };
  const flushBullets = () => {
    if (!bullets.length) return;
    blocks.push({ kind: "bullets", items: bullets.map((item) => parseInline(item)) });
    bullets = [];
  };
  const flushQuote = () => {
    if (!quote.length) return;
    blocks.push({ kind: "quote", inlines: parseInline(quote.join("\n")) });
    quote = [];
  };
  const flush = () => {
    flushParagraph();
    flushBullets();
    flushQuote();
  };

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    const fence = /^(`{3,}|~{3,})\s*([A-Za-z0-9_+-]*)\s*$/.exec(line);
    if (fence) {
      flush();
      const marker = fence[1] ?? "```";
      const language = fence[2]?.trim() || null;
      const body: string[] = [];
      for (index += 1; index < lines.length; index += 1) {
        const current = lines[index] ?? "";
        if (current.trim().startsWith(marker)) break;
        body.push(current);
      }
      blocks.push({ kind: "code", language, text: body.join("\n") });
      continue;
    }
    if (!line.trim()) {
      flush();
      continue;
    }
    const heading = /^(#{1,3})\s+(.*)$/.exec(line);
    if (heading) {
      flush();
      const level = Math.min(3, heading[1]?.length ?? 1) as 1 | 2 | 3;
      blocks.push({ kind: "heading", level, inlines: parseInline(heading[2] ?? "") });
      continue;
    }
    const bullet = /^\s*[-*+]\s+(.*)$/.exec(line);
    if (bullet) {
      flushParagraph();
      flushQuote();
      bullets.push(bullet[1] ?? "");
      continue;
    }
    const quoted = /^\s*>\s?(.*)$/.exec(line);
    if (quoted) {
      flushParagraph();
      flushBullets();
      quote.push(quoted[1] ?? "");
      continue;
    }
    flushBullets();
    flushQuote();
    paragraph.push(line);
  }
  flush();
  return blocks;
}
