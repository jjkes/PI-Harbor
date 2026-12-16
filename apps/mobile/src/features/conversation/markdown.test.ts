import { describe, expect, it } from "vitest";

import { parseInline, parseMarkdown } from "./markdown";

const text = (value: string) => ({ kind: "text" as const, text: value });
const paragraph = (value: string) => ({ kind: "paragraph" as const, inlines: [text(value)] });

describe("bounded Markdown reader", () => {
  it("parses headings, fenced code, lists, quotes and keeps HTML literal", () => {
    const blocks = parseMarkdown([
      "# Title",
      "",
      "```ts",
      "const a = 1;",
      "```",
      "",
      "- one",
      "- two",
      "",
      "> quoted",
      "",
      "plain <script>alert(1)</script>",
    ].join("\n"));
    expect(blocks).toEqual([
      { kind: "heading", level: 1, inlines: [text("Title")] },
      { kind: "code", language: "ts", text: "const a = 1;" },
      {
        kind: "list",
        ordered: false,
        start: null,
        items: [
          { checked: null, blocks: [paragraph("one")] },
          { checked: null, blocks: [paragraph("two")] },
        ],
      },
      { kind: "blockquote", blocks: [paragraph("quoted")] },
      { kind: "paragraph", inlines: [text("plain <script>alert(1)</script>")] },
    ]);
  });

  it("keeps an unterminated fence as a code block and preserves line breaks", () => {
    expect(parseMarkdown("```\nline 1\nline 2")).toEqual([{ kind: "code", language: null, text: "line 1\nline 2" }]);
    expect(parseMarkdown("line 1\nline 2")).toEqual([
      { kind: "paragraph", inlines: [text("line 1\nline 2")] },
    ]);
  });

  it("parses nested inline spans and refuses unsafe links", () => {
    expect(parseInline("a **b** `c` *d* [ok](https://example.com) [bad](javascript:alert(1))"))
      .toEqual([
        text("a "),
        { kind: "strong", children: [text("b")] },
        text(" "),
        { kind: "code", text: "c" },
        text(" "),
        { kind: "em", children: [text("d")] },
        text(" "),
        { kind: "link", children: [text("ok")], url: "https://example.com" },
        text(" [bad](javascript:alert(1))"),
      ]);
    expect(parseInline("![pic](data:image/png;base64,AAAA)")).toEqual([
      { kind: "image", alt: "pic", url: "data:image/png;base64,AAAA" },
    ]);
    expect(parseInline("![pic](https://example.com/a.png)")).toEqual([
      { kind: "link", children: [text("pic")], url: "https://example.com/a.png" },
    ]);
  });

  it("nests emphasis, parses strikethrough and ignores intraword underscores", () => {
    expect(parseInline("**bold *italic* bold**")).toEqual([
      { kind: "strong", children: [text("bold "), { kind: "em", children: [text("italic")] }, text(" bold")] },
    ]);
    expect(parseInline("***both***")).toEqual([
      { kind: "strong", children: [{ kind: "em", children: [text("both")] }] },
    ]);
    expect(parseInline("~~gone~~")).toEqual([{ kind: "del", children: [text("gone")] }]);
    expect(parseInline("snake_case_name")).toEqual([text("snake_case_name")]);
    expect(parseInline("**see [link](https://x.test) and `code`**")).toEqual([
      {
        kind: "strong",
        children: [
          text("see "),
          { kind: "link", children: [text("link")], url: "https://x.test" },
          text(" and "),
          { kind: "code", text: "code" },
        ],
      },
    ]);
  });

  it("linkifies bare URLs, www domains, angle autolinks and emails", () => {
    expect(parseInline("visit https://example.com/a_b?x=1 now")).toEqual([
      text("visit "),
      { kind: "link", children: [text("https://example.com/a_b?x=1")], url: "https://example.com/a_b?x=1" },
      text(" now"),
    ]);
    expect(parseInline("(see https://example.com/path).")).toEqual([
      text("(see "),
      { kind: "link", children: [text("https://example.com/path")], url: "https://example.com/path" },
      text(")."),
    ]);
    expect(parseInline("www.example.com/docs")).toEqual([
      { kind: "link", children: [text("www.example.com/docs")], url: "http://www.example.com/docs" },
    ]);
    expect(parseInline("<https://example.com>")).toEqual([
      { kind: "link", children: [text("https://example.com")], url: "https://example.com" },
    ]);
    expect(parseInline("hi foo@example.com")).toEqual([
      text("hi "),
      { kind: "link", children: [text("foo@example.com")], url: "mailto:foo@example.com" },
    ]);
    expect(parseInline("<javascript:alert(1)>")).toEqual([text("<javascript:alert(1)>")]);
    expect(parseInline('<a href="https://example.com">link</a>')).toEqual([
      text('<a href="https://example.com">link</a>'),
    ]);
  });

  it("stops bare URLs at CJK punctuation and keeps formatting inside links", () => {
    expect(parseInline("请看 https://example.com/a，然后继续")).toEqual([
      text("请看 "),
      { kind: "link", children: [text("https://example.com/a")], url: "https://example.com/a" },
      text("，然后继续"),
    ]);
    expect(parseInline("[**bold** link](https://example.com \"Title\")")).toEqual([
      {
        kind: "link",
        children: [{ kind: "strong", children: [text("bold")] }, text(" link")],
        url: "https://example.com",
      },
    ]);
  });

  it("resolves reference links and hides their definitions", () => {
    expect(parseMarkdown("See [the docs][docs].\n\n[docs]: https://example.com/docs \"Docs\"")).toEqual([
      {
        kind: "paragraph",
        inlines: [
          text("See "),
          { kind: "link", children: [text("the docs")], url: "https://example.com/docs" },
          text("."),
        ],
      },
    ]);
    expect(parseMarkdown("[shortcut]\n\n[shortcut]: <https://example.com/a(b)>")).toEqual([
      { kind: "paragraph", inlines: [{ kind: "link", children: [text("shortcut")], url: "https://example.com/a(b)" }] },
    ]);
  });

  it("parses GFM tables with alignment, inline spans, escaped pipes and code pipes", () => {
    const blocks = parseMarkdown([
      "| Name | Value | Note |",
      "| :--- | :---: | ---: |",
      "| **alpha** | `a|b` | [site](https://example.com) |",
      "| escaped \\| pipe | 2 | |",
    ].join("\n"));
    expect(blocks).toEqual([
      {
        kind: "table",
        align: ["left", "center", "right"],
        header: [[text("Name")], [text("Value")], [text("Note")]],
        rows: [
          [
            [{ kind: "strong", children: [text("alpha")] }],
            [{ kind: "code", text: "a|b" }],
            [{ kind: "link", children: [text("site")], url: "https://example.com" }],
          ],
          [[text("escaped | pipe")], [text("2")], []],
        ],
      },
    ]);
    expect(parseMarkdown("| Only |\n| :---: |\n| cell |")).toEqual([
      {
        kind: "table",
        align: ["center"],
        header: [[text("Only")]],
        rows: [[[text("cell")]]],
      },
    ]);
  });

  it("parses nested, ordered and task lists", () => {
    expect(parseMarkdown([
      "- one",
      "  - nested",
      "- two",
      "",
      "3. third",
      "4. fourth",
      "",
      "- [x] done",
      "- [ ] todo",
    ].join("\n"))).toEqual([
      {
        kind: "list",
        ordered: false,
        start: null,
        items: [
          {
            checked: null,
            blocks: [
              paragraph("one"),
              {
                kind: "list",
                ordered: false,
                start: null,
                items: [{ checked: null, blocks: [paragraph("nested")] }],
              },
            ],
          },
          { checked: null, blocks: [paragraph("two")] },
        ],
      },
      {
        kind: "list",
        ordered: true,
        start: 3,
        items: [
          { checked: null, blocks: [paragraph("third")] },
          { checked: null, blocks: [paragraph("fourth")] },
        ],
      },
      {
        kind: "list",
        ordered: false,
        start: null,
        items: [
          { checked: true, blocks: [paragraph("done")] },
          { checked: false, blocks: [paragraph("todo")] },
        ],
      },
    ]);
  });

  it("parses setext headings, all heading levels, rules and indented code", () => {
    expect(parseMarkdown([
      "# One",
      "###### Six",
      "",
      "Title",
      "=====",
      "",
      "Sub",
      "---",
      "",
      "***",
      "",
      "    const a = 1;",
      "    const b = 2;",
    ].join("\n"))).toEqual([
      { kind: "heading", level: 1, inlines: [text("One")] },
      { kind: "heading", level: 6, inlines: [text("Six")] },
      { kind: "heading", level: 1, inlines: [text("Title")] },
      { kind: "heading", level: 2, inlines: [text("Sub")] },
      { kind: "rule" },
      { kind: "code", language: null, text: "const a = 1;\nconst b = 2;" },
    ]);
  });

  it("parses blockquotes with nested blocks and tilde fences", () => {
    expect(parseMarkdown([
      "> **quote**",
      ">",
      "> - item",
      "",
      "~~~py",
      "print(1)",
      "~~~",
    ].join("\n"))).toEqual([
      {
        kind: "blockquote",
        blocks: [
          { kind: "paragraph", inlines: [{ kind: "strong", children: [text("quote")] }] },
          { kind: "list", ordered: false, start: null, items: [{ checked: null, blocks: [paragraph("item")] }] },
        ],
      },
      { kind: "code", language: "py", text: "print(1)" },
    ]);
  });
});
