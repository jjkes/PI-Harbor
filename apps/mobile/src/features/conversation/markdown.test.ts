import { describe, expect, it } from "vitest";

import { parseInline, parseMarkdown } from "./markdown";

describe("bounded Markdown reader", () => {
  it("parses fenced code, headings, bullets and quotes without interpreting HTML", () => {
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
      { kind: "heading", level: 1, inlines: [{ kind: "text", text: "Title" }] },
      { kind: "code", language: "ts", text: "const a = 1;" },
      { kind: "bullets", items: [[{ kind: "text", text: "one" }], [{ kind: "text", text: "two" }]] },
      { kind: "quote", inlines: [{ kind: "text", text: "quoted" }] },
      { kind: "paragraph", inlines: [{ kind: "text", text: "plain <script>alert(1)</script>" }] },
    ]);
  });

  it("keeps an unterminated fence as a code block and preserves line breaks", () => {
    expect(parseMarkdown("```\nline 1\nline 2")).toEqual([{ kind: "code", language: null, text: "line 1\nline 2" }]);
    expect(parseMarkdown("line 1\nline 2")).toEqual([
      { kind: "paragraph", inlines: [{ kind: "text", text: "line 1\nline 2" }] },
    ]);
  });

  it("parses inline spans and refuses unsafe links", () => {
    expect(parseInline("a **b** `c` *d* [ok](https://example.com) [bad](javascript:alert(1))"))
      .toEqual([
        { kind: "text", text: "a " },
        { kind: "strong", text: "b" },
        { kind: "text", text: " " },
        { kind: "code", text: "c" },
        { kind: "text", text: " " },
        { kind: "em", text: "d" },
        { kind: "text", text: " " },
        { kind: "link", text: "ok", url: "https://example.com" },
        { kind: "text", text: " " },
        { kind: "text", text: "[bad](javascript:alert(1))" },
      ]);
    expect(parseInline("![pic](data:image/png;base64,AAAA)")).toEqual([
      { kind: "image", alt: "pic", url: "data:image/png;base64,AAAA" },
    ]);
    expect(parseInline("![pic](https://example.com/a.png)")).toEqual([
      { kind: "link", text: "pic", url: "https://example.com/a.png" },
    ]);
  });
});
