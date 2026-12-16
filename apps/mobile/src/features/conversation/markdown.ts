/*
 * A bounded GFM-style Markdown reader for A-07 replies and thinking (§5.4).
 *
 * Blocks cover paragraphs, ATX/setext headings, fenced and indented code,
 * block quotes, ordered/unordered/task lists, tables and thematic breaks.
 * Inline syntax (emphasis, code spans, links, autolinks, images) lives in
 * markdown-inline.ts. HTML is never interpreted; only http(s)/mailto links
 * and bounded data:image images become interactive, and everything else stays
 * literal text.
 */

import {
  normalizeLinkLabel,
  parseInline,
  unescapeMarkdown,
  type InlineLinkDefinitions,
  type InlineNode,
} from "./markdown-inline";

export type { InlineNode } from "./markdown-inline";
export { inlinePlainText, parseInline } from "./markdown-inline";
export type MarkdownTableAlign = "left" | "center" | "right" | null;
export type MarkdownListItem = {
  /** `null` for a normal item, otherwise the task-list checkbox state. */
  readonly checked: boolean | null;
  readonly blocks: readonly MarkdownBlock[];
};

export type MarkdownBlock =
  | { readonly kind: "paragraph"; readonly inlines: readonly InlineNode[] }
  | { readonly kind: "heading"; readonly level: 1 | 2 | 3 | 4 | 5 | 6; readonly inlines: readonly InlineNode[] }
  | { readonly kind: "code"; readonly language: string | null; readonly text: string }
  | { readonly kind: "blockquote"; readonly blocks: readonly MarkdownBlock[] }
  | {
    readonly kind: "list";
    readonly ordered: boolean;
    readonly start: number | null;
    readonly items: readonly MarkdownListItem[];
  }
  | {
    readonly kind: "table";
    readonly align: readonly MarkdownTableAlign[];
    readonly header: readonly (readonly InlineNode[])[];
    readonly rows: readonly (readonly (readonly InlineNode[])[])[];
  }
  | { readonly kind: "rule" };

const MAX_BLOCK_DEPTH = 16;

type LeadingWhitespace = { readonly width: number; readonly length: number };

function leadingWhitespace(line: string): LeadingWhitespace {
  let width = 0;
  let length = 0;
  while (length < line.length) {
    const char = line[length];
    if (char === " ") {
      width += 1;
      length += 1;
      continue;
    }
    if (char === "\t") {
      width += 4 - (width % 4);
      length += 1;
      continue;
    }
    break;
  }
  return { width, length };
}

function stripColumns(line: string, columns: number): string {
  let width = 0;
  let index = 0;
  while (index < line.length && width < columns) {
    const char = line[index];
    if (char === " ") {
      width += 1;
      index += 1;
      continue;
    }
    if (char === "\t") {
      width += 4 - (width % 4);
      index += 1;
      continue;
    }
    break;
  }
  if (width > columns) return " ".repeat(width - columns) + line.slice(index);
  return line.slice(index);
}

function isBlank(line: string): boolean {
  return line.trim().length === 0;
}

type FenceOpen = { readonly char: string; readonly length: number; readonly language: string | null };

function matchFenceOpen(line: string): FenceOpen | null {
  const match = /^ {0,3}(`{3,}|~{3,})[ \t]*(.*)$/.exec(line);
  if (!match) return null;
  const marker = match[1] ?? "";
  const char = marker[0] ?? "`";
  const infoText = match[2] ?? "";
  if (char === "`" && infoText.includes("`")) return null;
  const info = infoText.trim().split(/[ \t]+/, 1)[0] ?? "";
  return { char, length: marker.length, language: info || null };
}

function isFenceClose(line: string, fence: { readonly char: string; readonly length: number }): boolean {
  const text = line.trim();
  let count = 0;
  while (count < text.length && text[count] === fence.char) count += 1;
  if (count < fence.length) return false;
  return /^[ \t]*$/.test(text.slice(count));
}

function isThematicBreak(line: string): boolean {
  const text = line.replace(/^ {0,3}/, "").trimEnd();
  const char = text[0];
  if (char !== "*" && char !== "-" && char !== "_") return false;
  let count = 0;
  for (const current of text) {
    if (current === char) {
      count += 1;
      continue;
    }
    if (current === " " || current === "\t") continue;
    return false;
  }
  return count >= 3;
}

function matchAtxHeading(line: string): { readonly level: 1 | 2 | 3 | 4 | 5 | 6; readonly content: string } | null {
  const match = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/.exec(line);
  if (!match) return null;
  const level = (match[1] ?? "#").length as 1 | 2 | 3 | 4 | 5 | 6;
  const content = (match[2] ?? "").replace(/[ \t]+#+[ \t]*$/, "").trimEnd();
  return { level, content };
}

function matchSetextUnderline(line: string): 1 | 2 | null {
  const match = /^ {0,3}(=+|-+)[ \t]*$/.exec(line);
  if (!match) return null;
  return (match[1] ?? "").startsWith("=") ? 1 : 2;
}

function matchBlockquoteLine(line: string): string | null {
  const match = /^ {0,3}> ?(.*)$/.exec(line);
  return match ? (match[1] ?? "") : null;
}

function matchDefinitionLine(line: string): { readonly label: string; readonly url: string } | null {
  const match = /^ {0,3}\[([^\]]+)\]:[ \t]*(?:<([^>\s]+)>|(\S+))(?:[ \t]+(?:"[^"]*"|'[^']*'|\([^)]*\)))?[ \t]*$/.exec(line);
  if (!match) return null;
  const rawLabel = match[1] ?? "";
  if (rawLabel.startsWith("^")) return null;
  return {
    label: normalizeLinkLabel(rawLabel),
    url: unescapeMarkdown(match[2] ?? match[3] ?? ""),
  };
}

function collectDefinitions(lines: readonly string[]): ReadonlyMap<string, string> {
  const definitions = new Map<string, string>();
  let fence: FenceOpen | null = null;
  for (const line of lines) {
    if (fence) {
      if (isFenceClose(line, fence)) fence = null;
      continue;
    }
    const open = matchFenceOpen(line);
    if (open) {
      fence = open;
      continue;
    }
    const definition = matchDefinitionLine(line);
    if (definition && !definitions.has(definition.label)) definitions.set(definition.label, definition.url);
  }
  return definitions;
}

type ListMarker = {
  readonly ordered: boolean;
  readonly bullet: string | null;
  readonly delimiter: string | null;
  readonly start: number;
  readonly indent: number;
  readonly contentIndent: number;
  readonly content: string;
};

function matchListMarker(line: string): ListMarker | null {
  const { width: indent, length } = leadingWhitespace(line);
  if (indent > 3) return null;
  const rest = line.slice(length);
  const bullet = /^([-+*])(?:([ \t]+)(.*))?$/.exec(rest);
  const ordered = bullet ? null : /^(\d{1,9})([.)])(?:([ \t]+)(.*))?$/.exec(rest);
  if (!bullet && !ordered) return null;
  const markerWidth = bullet ? 1 : ((ordered?.[1]?.length ?? 0) + 1);
  const spacingText = bullet ? (bullet[2] ?? "") : (ordered?.[3] ?? "");
  const spacing = spacingText ? leadingWhitespace(spacingText).width : 0;
  const content = bullet ? (bullet[3] ?? "") : (ordered?.[4] ?? "");
  const contentOffset = spacing <= 0 ? 1 : Math.min(spacing, 4);
  return {
    ordered: ordered !== null,
    bullet: bullet ? (bullet[1] ?? null) : null,
    delimiter: ordered ? (ordered[2] ?? null) : null,
    start: ordered ? Number.parseInt(ordered[1] ?? "1", 10) : 1,
    indent,
    contentIndent: indent + markerWidth + contentOffset,
    content,
  };
}

function isSameList(first: ListMarker, next: ListMarker): boolean {
  if (first.ordered !== next.ordered) return false;
  return first.ordered ? first.delimiter === next.delimiter : first.bullet === next.bullet;
}

type TableRowCells = { readonly cells: readonly string[]; readonly hasPipe: boolean };

function isEscapedAt(text: string, index: number): boolean {
  let backslashes = 0;
  for (let cursor = index - 1; cursor >= 0 && text[cursor] === "\\"; cursor -= 1) backslashes += 1;
  return backslashes % 2 === 1;
}

function splitTableRow(line: string): TableRowCells {
  const text = line.trim();
  let start = 0;
  let end = text.length;
  let hasPipe = false;
  if (text.startsWith("|")) {
    start = 1;
    hasPipe = true;
  }
  if (end > start && text.endsWith("|") && !isEscapedAt(text, end - 1)) {
    end -= 1;
    hasPipe = true;
  }

  const cells: string[] = [];
  let current = "";
  let index = start;
  while (index < end) {
    const char = text[index] ?? "";
    if (char === "\\") {
      const next = text[index + 1];
      if (next === "|") {
        current += "|";
        index += 2;
        continue;
      }
      if (next !== undefined) {
        current += char + next;
        index += 2;
        continue;
      }
      current += char;
      index += 1;
      continue;
    }
    if (char === "`") {
      let run = 0;
      while (index + run < end && text[index + run] === "`") run += 1;
      let close = -1;
      let cursor = index + run;
      while (cursor < end) {
        if (text[cursor] !== "`") {
          cursor += 1;
          continue;
        }
        let length = 0;
        while (cursor + length < end && text[cursor + length] === "`") length += 1;
        if (length === run) {
          close = cursor;
          break;
        }
        cursor += length;
      }
      if (close !== -1) {
        current += text.slice(index, close + run);
        index = close + run;
        continue;
      }
      current += text.slice(index, index + run);
      index += run;
      continue;
    }
    if (char === "|") {
      cells.push(current.trim());
      current = "";
      hasPipe = true;
      index += 1;
      continue;
    }
    current += char;
    index += 1;
  }
  cells.push(current.trim());
  return { cells, hasPipe };
}

function readTableHeader(
  lines: readonly string[],
  index: number,
): { readonly cells: readonly string[]; readonly align: readonly MarkdownTableAlign[] } | null {
  if (index + 1 >= lines.length) return null;
  const headerLine = lines[index] ?? "";
  const delimiterLine = lines[index + 1] ?? "";
  if (!headerLine.includes("|") || !delimiterLine.includes("|")) return null;
  const header = splitTableRow(headerLine);
  const delimiter = splitTableRow(delimiterLine);
  if (!header.hasPipe || !delimiter.hasPipe || header.cells.length === 0) return null;
  if (header.cells.length !== delimiter.cells.length) return null;
  const align: MarkdownTableAlign[] = [];
  for (const cell of delimiter.cells) {
    const match = /^(:?)-+(:?)$/.exec(cell);
    if (!match) return null;
    const left = match[1] === ":";
    const right = match[2] === ":";
    align.push(left && right ? "center" : left ? "left" : right ? "right" : null);
  }
  return { cells: header.cells, align };
}

function tableStartAt(lines: readonly string[], index: number): boolean {
  return readTableHeader(lines, index) !== null;
}

function startsNewBlock(lines: readonly string[], index: number): boolean {
  const line = lines[index] ?? "";
  if (isBlank(line)) return true;
  if (matchDefinitionLine(line)) return true;
  if (matchFenceOpen(line)) return true;
  if (matchAtxHeading(line)) return true;
  if (isThematicBreak(line)) return true;
  if (matchBlockquoteLine(line) !== null) return true;
  if (matchListMarker(line)) return true;
  return tableStartAt(lines, index);
}

function parseBlocks(
  lines: readonly string[],
  definitions: InlineLinkDefinitions,
  depth: number,
): MarkdownBlock[] {
  if (depth > MAX_BLOCK_DEPTH) {
    const text = lines.join("\n").trim();
    return text ? [{ kind: "paragraph", inlines: [{ kind: "text", text }] }] : [];
  }
  const blocks: MarkdownBlock[] = [];
  let index = 0;

  while (index < lines.length) {
    const line = lines[index] ?? "";
    if (isBlank(line)) {
      index += 1;
      continue;
    }
    if (matchDefinitionLine(line)) {
      index += 1;
      continue;
    }

    const fence = matchFenceOpen(line);
    if (fence) {
      const body: string[] = [];
      index += 1;
      while (index < lines.length) {
        const current = lines[index] ?? "";
        index += 1;
        if (isFenceClose(current, fence)) break;
        body.push(current);
      }
      blocks.push({ kind: "code", language: fence.language, text: body.join("\n") });
      continue;
    }

    if (leadingWhitespace(line).width >= 4) {
      const body: string[] = [];
      let pendingBlanks: string[] = [];
      while (index < lines.length) {
        const current = lines[index] ?? "";
        if (isBlank(current)) {
          pendingBlanks.push("");
          index += 1;
          continue;
        }
        if (leadingWhitespace(current).width < 4) break;
        if (pendingBlanks.length) {
          body.push(...pendingBlanks);
          pendingBlanks = [];
        }
        body.push(stripColumns(current, 4));
        index += 1;
      }
      while (body.length && body[body.length - 1] === "") body.pop();
      blocks.push({ kind: "code", language: null, text: body.join("\n") });
      continue;
    }

    const heading = matchAtxHeading(line);
    if (heading) {
      blocks.push({ kind: "heading", level: heading.level, inlines: parseInline(heading.content, definitions) });
      index += 1;
      continue;
    }

    if (isThematicBreak(line)) {
      blocks.push({ kind: "rule" });
      index += 1;
      continue;
    }

    if (matchBlockquoteLine(line) !== null) {
      const quoteLines: string[] = [];
      while (index < lines.length) {
        const quoted = matchBlockquoteLine(lines[index] ?? "");
        if (quoted === null) break;
        quoteLines.push(quoted);
        index += 1;
      }
      blocks.push({ kind: "blockquote", blocks: parseBlocks(quoteLines, definitions, depth + 1) });
      continue;
    }

    if (matchListMarker(line)) {
      const parsed = parseListBlock(lines, index, definitions, depth);
      blocks.push(parsed.block);
      index = parsed.next;
      continue;
    }

    const tableHead = readTableHeader(lines, index);
    if (tableHead) {
      const header = tableHead.cells.map((cell) => parseInline(cell, definitions));
      const rows: (readonly (readonly InlineNode[])[])[] = [];
      index += 2;
      while (index < lines.length) {
        const current = lines[index] ?? "";
        if (isBlank(current) || !current.includes("|")) break;
        if (
          matchFenceOpen(current) ||
          matchAtxHeading(current) ||
          isThematicBreak(current) ||
          matchBlockquoteLine(current) !== null
        ) break;
        const row = splitTableRow(current);
        if (!row.hasPipe) break;
        const cells: string[] = row.cells.slice(0, tableHead.align.length);
        while (cells.length < tableHead.align.length) cells.push("");
        rows.push(cells.map((cell) => parseInline(cell, definitions)));
        index += 1;
      }
      blocks.push({ kind: "table", align: tableHead.align, header, rows });
      continue;
    }

    const paraLines: string[] = [];
    let setextLevel: 1 | 2 | null = null;
    while (index < lines.length) {
      const current = lines[index] ?? "";
      if (isBlank(current)) break;
      if (paraLines.length > 0) {
        const underline = matchSetextUnderline(current);
        if (underline !== null) {
          setextLevel = underline;
          index += 1;
          break;
        }
        if (startsNewBlock(lines, index)) break;
      }
      paraLines.push(current);
      index += 1;
    }
    if (paraLines.length) {
      const inlines = parseInline(paraLines.join("\n"), definitions);
      if (setextLevel !== null) blocks.push({ kind: "heading", level: setextLevel, inlines });
      else blocks.push({ kind: "paragraph", inlines });
    }
  }

  return blocks;
}

function parseListBlock(
  lines: readonly string[],
  startIndex: number,
  definitions: InlineLinkDefinitions,
  depth: number,
): { readonly block: MarkdownBlock; readonly next: number } {
  const first = matchListMarker(lines[startIndex] ?? "");
  if (!first) return { block: { kind: "list", ordered: false, start: null, items: [] }, next: startIndex + 1 };
  const items: MarkdownListItem[] = [];
  let index = startIndex;

  while (index < lines.length) {
    const marker = matchListMarker(lines[index] ?? "");
    if (!marker || marker.indent !== first.indent || !isSameList(first, marker)) break;

    let firstContent = marker.content;
    let checked: boolean | null = null;
    const task = /^\[([ xX])\](?:[ \t]+(.*)|[ \t]*)$/.exec(firstContent);
    if (task) {
      checked = (task[1] ?? " ") !== " ";
      firstContent = task[2] ?? "";
    }
    const itemLines: string[] = [firstContent];
    index += 1;

    while (index < lines.length) {
      const current = lines[index] ?? "";
      if (isBlank(current)) {
        let nextIndex = index + 1;
        while (nextIndex < lines.length && isBlank(lines[nextIndex] ?? "")) nextIndex += 1;
        if (nextIndex >= lines.length) {
          index = nextIndex;
          break;
        }
        const nextLine = lines[nextIndex] ?? "";
        const nextMarker = matchListMarker(nextLine);
        if (nextMarker && nextMarker.indent === first.indent && isSameList(first, nextMarker)) {
          index = nextIndex;
          break;
        }
        if (leadingWhitespace(nextLine).width >= marker.contentIndent || leadingWhitespace(nextLine).width > first.indent) {
          itemLines.push("");
          index = nextIndex;
          continue;
        }
        index = nextIndex;
        break;
      }

      const nextMarker = matchListMarker(current);
      if (nextMarker && nextMarker.indent === first.indent) break;

      const indent = leadingWhitespace(current).width;
      if (indent >= marker.contentIndent) {
        itemLines.push(stripColumns(current, marker.contentIndent));
        index += 1;
        continue;
      }
      if (indent > first.indent) {
        itemLines.push(stripColumns(current, Math.min(indent, marker.contentIndent)));
        index += 1;
        continue;
      }
      const previous = itemLines[itemLines.length - 1] ?? "";
      if (!isBlank(previous) && !startsNewBlock(lines, index)) {
        itemLines.push(current);
        index += 1;
        continue;
      }
      break;
    }

    items.push({ checked, blocks: parseBlocks(itemLines, definitions, depth + 1) });
    if (index >= lines.length) break;
    const next = matchListMarker(lines[index] ?? "");
    if (!next || next.indent !== first.indent || !isSameList(first, next)) break;
  }

  return {
    block: {
      kind: "list",
      ordered: first.ordered,
      start: first.ordered ? first.start : null,
      items,
    },
    next: index,
  };
}

export function parseMarkdown(source: string): readonly MarkdownBlock[] {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  return parseBlocks(lines, collectDefinitions(lines), 0);
}
