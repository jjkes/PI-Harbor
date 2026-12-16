/*
 * Inline Markdown scanner for the phone transcript (§5.4).
 *
 * It covers the inline syntax model answers use: emphasis, strong,
 * strikethrough, code spans, inline/reference/autolinks and images. HTML is
 * never interpreted; only http(s)/mailto links and bounded data:image images
 * become clickable, and unsafe constructs stay literal text.
 */

export type InlineNode =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "strong"; readonly children: readonly InlineNode[] }
  | { readonly kind: "em"; readonly children: readonly InlineNode[] }
  | { readonly kind: "del"; readonly children: readonly InlineNode[] }
  | { readonly kind: "code"; readonly text: string }
  | { readonly kind: "link"; readonly children: readonly InlineNode[]; readonly url: string }
  | { readonly kind: "image"; readonly alt: string; readonly url: string };

export type InlineLinkDefinitions = ReadonlyMap<string, string>;

const SAFE_LINK = /^(?:https?:\/\/|mailto:)/i;
const DATA_IMAGE = /^data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+$/i;
const MAX_DATA_IMAGE_LENGTH = 512 * 1024;
const MAX_INLINE_DEPTH = 10;
const ESCAPABLE = /[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/;
const ANGLE_AUTOLINK = /^<([A-Za-z][A-Za-z0-9+.-]{1,31}:[^<>\s]+)>/;
const ANGLE_EMAIL =
  /^<([A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+)>/;
const EMAIL_AUTOLINK =
  /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+/;
const WORD_BOUNDARY = /[A-Za-z0-9_/@]/;
const EMAIL_PREVIOUS = /[A-Za-z0-9._%+:@/-]/;
const URL_STOP = /[\s<>，。；：！？、）】》」』”’…]/;
const URL_TRAILING_PUNCTUATION = /[?!.,:;*_~'"]/;
const EMPTY_DEFINITIONS: InlineLinkDefinitions = new Map();

type InlineContext = {
  readonly definitions: InlineLinkDefinitions;
  readonly depth: number;
  readonly inLink: boolean;
};

function isSafeUrl(url: string): boolean {
  return url.length > 0 && SAFE_LINK.test(url);
}

export function normalizeLinkLabel(label: string): string {
  return label.trim().replace(/\s+/g, " ").toLowerCase();
}

export function unescapeMarkdown(text: string): string {
  return text.replace(/\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/g, "$1");
}

function pushText(nodes: InlineNode[], text: string): void {
  if (!text) return;
  const last = nodes[nodes.length - 1];
  if (last?.kind === "text") {
    nodes[nodes.length - 1] = { kind: "text", text: `${last.text}${text}` };
    return;
  }
  nodes.push({ kind: "text", text });
}

function isAsciiAlphanumeric(char: string | undefined): boolean {
  return char !== undefined && /[A-Za-z0-9]/.test(char);
}

function runLength(source: string, start: number, char: string, end = source.length): number {
  let index = start;
  while (index < end && source[index] === char) index += 1;
  return index - start;
}

function findCodeSpanClose(source: string, start: number, run: number, end = source.length): number {
  let index = start;
  while (index < end) {
    if (source[index] !== "`") {
      index += 1;
      continue;
    }
    const current = runLength(source, index, "`", end);
    if (current === run) return index;
    index += current;
  }
  return -1;
}

function parseInlineInternal(source: string, context: InlineContext): readonly InlineNode[] {
  if (context.depth > MAX_INLINE_DEPTH) return source ? [{ kind: "text", text: source }] : [];
  const { definitions, depth, inLink } = context;
  const childContext: InlineContext = { definitions, depth: depth + 1, inLink };
  const nodes: InlineNode[] = [];
  let buffer = "";
  const flush = () => {
    if (!buffer) return;
    pushText(nodes, buffer);
    buffer = "";
  };

  let index = 0;
  while (index < source.length) {
    const char = source[index] ?? "";

    if (char === "\\") {
      const next = source[index + 1];
      if (next !== undefined && ESCAPABLE.test(next)) {
        buffer += next;
        index += 2;
        continue;
      }
      if (next === "\n") {
        buffer += "\n";
        index += 2;
        continue;
      }
      buffer += char;
      index += 1;
      continue;
    }

    if (char === "`") {
      const run = runLength(source, index, "`");
      const close = findCodeSpanClose(source, index + run, run);
      if (close === -1) {
        buffer += source.slice(index, index + run);
        index += run;
        continue;
      }
      flush();
      let text = source.slice(index + run, close).replace(/\n/g, " ");
      if (text.length >= 2 && text.startsWith(" ") && text.endsWith(" ") && /[^ ]/.test(text)) {
        text = text.slice(1, -1);
      }
      nodes.push({ kind: "code", text });
      index = close + run;
      continue;
    }

    if (char === "!" || char === "[") {
      const isImage = char === "!";
      if (!isImage || source[index + 1] === "[") {
        if (!inLink || isImage) {
          const attempt = parseLinkAt(source, index, isImage, { definitions, depth, inLink });
          if (attempt) {
            flush();
            if ("node" in attempt) nodes.push(attempt.node);
            else pushText(nodes, attempt.text);
            index = attempt.next;
            continue;
          }
        }
      }
    }

    if (char === "<") {
      const rest = source.slice(index);
      const urlMatch = ANGLE_AUTOLINK.exec(rest);
      if (urlMatch && isSafeUrl(urlMatch[1] ?? "")) {
        const url = urlMatch[1] ?? "";
        flush();
        nodes.push({ kind: "link", children: [{ kind: "text", text: url }], url });
        index += urlMatch[0].length;
        continue;
      }
      const emailMatch = ANGLE_EMAIL.exec(rest);
      if (emailMatch) {
        const address = emailMatch[1] ?? "";
        flush();
        nodes.push({ kind: "link", children: [{ kind: "text", text: address }], url: `mailto:${address}` });
        index += emailMatch[0].length;
        continue;
      }
      const tag = /^<\/?[A-Za-z][^>]*>/.exec(rest);
      if (tag) {
        buffer += tag[0];
        index += tag[0].length;
        continue;
      }
    }

    if (!inLink && (char === "h" || char === "H" || char === "w" || char === "W")) {
      const bare = parseBareUrl(source, index);
      if (bare) {
        flush();
        nodes.push(bare.node);
        index = bare.next;
        continue;
      }
    }

    if (!inLink && /[A-Za-z0-9._%+-]/.test(char) && !EMAIL_PREVIOUS.test(source[index - 1] ?? "")) {
      const email = EMAIL_AUTOLINK.exec(source.slice(index));
      if (email) {
        const address = email[0];
        flush();
        nodes.push({ kind: "link", children: [{ kind: "text", text: address }], url: `mailto:${address}` });
        index += address.length;
        continue;
      }
    }

    if (char === "*" || char === "_") {
      const emphasis = parseEmphasis(source, index, char, context);
      if (emphasis) {
        flush();
        for (const node of emphasis.nodes) nodes.push(node);
        index = emphasis.next;
        continue;
      }
      buffer += char;
      index += 1;
      continue;
    }

    if (char === "~" && source[index + 1] === "~") {
      const strike = parseStrikethrough(source, index, childContext);
      if (strike) {
        flush();
        nodes.push(strike.node);
        index = strike.next;
        continue;
      }
    }

    buffer += char;
    index += 1;
  }

  flush();
  return nodes;
}

export function parseInline(
  source: string,
  definitions: InlineLinkDefinitions = EMPTY_DEFINITIONS,
): readonly InlineNode[] {
  return parseInlineInternal(source, { definitions, depth: 0, inLink: false });
}

/** Plain text of an inline tree, used for image alt text and table sizing. */
export function inlinePlainText(nodes: readonly InlineNode[]): string {
  let text = "";
  for (const node of nodes) {
    if (node.kind === "text" || node.kind === "code") text += node.text;
    else if (node.kind === "image") text += node.alt;
    else text += inlinePlainText(node.children);
  }
  return text;
}

type LinkAttempt =
  | { readonly node: InlineNode; readonly next: number }
  | { readonly text: string; readonly next: number };

function normalizeLabelSource(source: string): string {
  return source.trim().replace(/\s+/g, " ").toLowerCase();
}

function skipWhitespace(source: string, start: number): number {
  let index = start;
  while (index < source.length) {
    const char = source[index];
    if (char !== " " && char !== "\t" && char !== "\n") break;
    index += 1;
  }
  return index;
}

function parseInlineDestination(source: string, start: number): { readonly url: string; readonly end: number } | null {
  let index = skipWhitespace(source, start);
  let url = "";
  if (source[index] === "<") {
    index += 1;
    let closed = false;
    while (index < source.length) {
      const char = source[index] ?? "";
      if (char === "\\" && index + 1 < source.length) {
        url += source[index + 1] ?? "";
        index += 2;
        continue;
      }
      if (char === ">") {
        index += 1;
        closed = true;
        break;
      }
      if (char === "<" || char === "\n") return null;
      url += char;
      index += 1;
    }
    if (!closed) return null;
  } else {
    let parens = 0;
    while (index < source.length) {
      const char = source[index] ?? "";
      if (char === "\\" && index + 1 < source.length) {
        url += source[index + 1] ?? "";
        index += 2;
        continue;
      }
      if (char === "(") {
        parens += 1;
        url += char;
        index += 1;
        continue;
      }
      if (char === ")") {
        if (parens === 0) break;
        parens -= 1;
        url += char;
        index += 1;
        continue;
      }
      if (char === " " || char === "\t" || char === "\n") break;
      url += char;
      index += 1;
    }
    if (parens !== 0) return null;
  }

  const afterDestination = index;
  let cursor = skipWhitespace(source, index);
  const quote = source[cursor];
  if (cursor > afterDestination && (quote === '"' || quote === "'" || quote === "(")) {
    const closer = quote === "(" ? ")" : quote;
    let titleIndex = cursor + 1;
    let titleClosed = false;
    while (titleIndex < source.length) {
      const char = source[titleIndex] ?? "";
      if (char === "\\" && titleIndex + 1 < source.length) {
        titleIndex += 2;
        continue;
      }
      if (char === closer) {
        titleIndex += 1;
        titleClosed = true;
        break;
      }
      if (quote === "(" && char === "(") return null;
      titleIndex += 1;
    }
    if (!titleClosed) return null;
    cursor = skipWhitespace(source, titleIndex);
  }
  if (source[cursor] !== ")") return null;
  return { url, end: cursor + 1 };
}

function findClosingBracket(source: string, open: number): number {
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    const char = source[index];
    if (char === "\\" && index + 1 < source.length) {
      index += 1;
      continue;
    }
    if (char === "`") {
      const run = runLength(source, index, "`");
      const close = findCodeSpanClose(source, index + run, run);
      if (close !== -1) {
        index = close + run - 1;
        continue;
      }
      index += run - 1;
      continue;
    }
    if (char === "[") depth += 1;
    else if (char === "]") {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

function findSimpleClosingBracket(source: string, start: number): number {
  for (let index = start; index < source.length; index += 1) {
    const char = source[index];
    if (char === "\\" && index + 1 < source.length) {
      index += 1;
      continue;
    }
    if (char === "]") return index;
  }
  return -1;
}

function parseLinkAt(source: string, start: number, isImage: boolean, context: InlineContext): LinkAttempt | null {
  const open = isImage ? start + 1 : start;
  if (source[open] !== "[") return null;
  const close = findClosingBracket(source, open);
  if (close === -1) return null;
  const labelSource = source.slice(open + 1, close);
  let url: string | null = null;
  let end = close + 1;
  const after = source[close + 1];

  if (after === "(") {
    const destination = parseInlineDestination(source, close + 2);
    if (!destination) return null;
    url = destination.url;
    end = destination.end;
  } else if (after === "[") {
    const referenceClose = findSimpleClosingBracket(source, close + 2);
    if (referenceClose === -1) return null;
    const referenceLabel = source.slice(close + 2, referenceClose);
    const definition = context.definitions.get(normalizeLabelSource(referenceLabel.trim() ? referenceLabel : labelSource));
    if (definition === undefined) return null;
    url = definition;
    end = referenceClose + 1;
  } else {
    const definition = context.definitions.get(normalizeLabelSource(labelSource));
    if (definition === undefined) return null;
    url = definition;
    end = close + 1;
  }

  const finalUrl = (url ?? "").trim();
  const literal = (): LinkAttempt => ({ text: source.slice(start, end), next: end });

  if (isImage) {
    const alt = inlinePlainText(
      parseInlineInternal(labelSource, { definitions: context.definitions, depth: context.depth + 1, inLink: true }),
    );
    if (finalUrl.length <= MAX_DATA_IMAGE_LENGTH && DATA_IMAGE.test(finalUrl)) {
      return { node: { kind: "image", alt, url: finalUrl }, next: end };
    }
    if (!isSafeUrl(finalUrl)) return literal();
    return {
      node: { kind: "link", children: [{ kind: "text", text: alt || finalUrl }], url: finalUrl },
      next: end,
    };
  }

  if (!isSafeUrl(finalUrl)) return literal();
  const children = parseInlineInternal(labelSource, {
    definitions: context.definitions,
    depth: context.depth + 1,
    inLink: true,
  });
  const labelNodes: readonly InlineNode[] = children.length ? children : [{ kind: "text", text: finalUrl }];
  return { node: { kind: "link", children: labelNodes, url: finalUrl }, next: end };
}

function trimUrlTrailing(token: string): string {
  let end = token.length;
  let changed = true;
  while (changed && end > 0) {
    changed = false;
    while (end > 0 && URL_TRAILING_PUNCTUATION.test(token[end - 1] ?? "")) {
      end -= 1;
      changed = true;
    }
    while (end > 0) {
      const last = token[end - 1];
      if (last !== ")" && last !== "]" && last !== "}") break;
      const open = last === ")" ? "(" : last === "]" ? "[" : "{";
      const candidate = token.slice(0, end);
      const opens = candidate.split(open).length - 1;
      const closes = candidate.split(last).length - 1;
      if (closes <= opens) break;
      end -= 1;
      changed = true;
    }
  }
  return token.slice(0, end);
}

function parseBareUrl(source: string, start: number): { readonly node: InlineNode; readonly next: number } | null {
  const previous = source[start - 1];
  if (previous !== undefined && WORD_BOUNDARY.test(previous)) return null;
  const rest = source.slice(start);
  const prefix = /^(?:https?:\/\/|www\.)/i.exec(rest)?.[0];
  if (!prefix) return null;
  let end = start;
  while (end < source.length) {
    const char = source[end] ?? "";
    if (URL_STOP.test(char)) break;
    end += 1;
  }
  const token = trimUrlTrailing(source.slice(start, end));
  if (!token) return null;
  let url = token;
  if (/^www\./i.test(token)) {
    if (!/^www\.[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+(?:[:/?#].*)?$/i.test(token)) return null;
    url = `http://${token}`;
  } else {
    const schemeEnd = token.indexOf("//");
    if (schemeEnd === -1 || token.length <= schemeEnd + 2) return null;
  }
  if (!isSafeUrl(url)) return null;
  return { node: { kind: "link", children: [{ kind: "text", text: token }], url }, next: start + token.length };
}

type EmphasisAttempt = { readonly nodes: readonly InlineNode[]; readonly next: number };

function findClosingDelimiter(source: string, from: number, marker: string, char: string): number {
  const length = marker.length;
  let index = from;
  while (index < source.length) {
    const current = source[index] ?? "";
    if (current === "\\" && index + 1 < source.length) {
      index += 2;
      continue;
    }
    if (current === "`") {
      const run = runLength(source, index, "`");
      const close = findCodeSpanClose(source, index + run, run);
      index = close === -1 ? index + run : close + run;
      continue;
    }
    if (current === char) {
      const run = runLength(source, index, char);
      let candidate = -1;
      if (run === length) candidate = index;
      else if (run > length) candidate = index + (run - length);
      if (candidate !== -1) {
        const previous = source[candidate - 1];
        const next = source[candidate + length];
        if (candidate > from && previous !== undefined && !/\s/.test(previous)) {
          if (char !== "_" || !isAsciiAlphanumeric(next)) return candidate;
        }
      }
      index += run;
      continue;
    }
    index += 1;
  }
  return -1;
}

function parseEmphasis(
  source: string,
  start: number,
  char: string,
  context: InlineContext,
): EmphasisAttempt | null {
  const run = runLength(source, start, char);
  const after = source[start + run];
  if (after === undefined || /\s/.test(after)) return null;
  if (char === "_" && isAsciiAlphanumeric(source[start - 1])) return null;

  const build = (markerLength: number, kind: "strong" | "em" | "strongEm"): EmphasisAttempt | null => {
    const marker = char.repeat(markerLength);
    const close = findClosingDelimiter(source, start + markerLength, marker, char);
    if (close === -1) return null;
    const innerSource = source.slice(start + markerLength, close);
    if (!innerSource) return null;
    const children = parseInlineInternal(innerSource, {
      definitions: context.definitions,
      depth: context.depth + 1,
      inLink: context.inLink,
    });
    if (!children.length) return null;
    let node: InlineNode;
    if (kind === "strong") node = { kind: "strong", children };
    else if (kind === "em") node = { kind: "em", children };
    else node = { kind: "strong", children: [{ kind: "em", children }] };
    return { nodes: [node], next: close + markerLength };
  };

  if (run >= 3) {
    const triple = build(3, "strongEm");
    if (triple) return triple;
  }
  if (run >= 2) {
    const strong = build(2, "strong");
    if (strong) return strong;
  }
  return build(1, "em");
}

function parseStrikethrough(
  source: string,
  start: number,
  context: InlineContext,
): { readonly node: InlineNode; readonly next: number } | null {
  if (source[start] !== "~" || source[start + 1] !== "~" || source[start + 2] === "~") return null;
  const after = source[start + 2];
  if (after === undefined || /\s/.test(after)) return null;
  let index = start + 2;
  while (index < source.length) {
    const current = source[index] ?? "";
    if (current === "\\" && index + 1 < source.length) {
      index += 2;
      continue;
    }
    if (current === "`") {
      const run = runLength(source, index, "`");
      const close = findCodeSpanClose(source, index + run, run);
      index = close === -1 ? index + run : close + run;
      continue;
    }
    if (current === "~" && source[index + 1] === "~" && source[index + 2] !== "~") {
      const previous = source[index - 1];
      if (index > start + 2 && previous !== undefined && !/\s/.test(previous)) {
        const innerSource = source.slice(start + 2, index);
        const children = parseInlineInternal(innerSource, {
          definitions: context.definitions,
          depth: context.depth + 1,
          inLink: context.inLink,
        });
        if (children.length) {
          return { node: { kind: "del", children }, next: index + 2 };
        }
      }
    }
    index += 1;
  }
  return null;
}
