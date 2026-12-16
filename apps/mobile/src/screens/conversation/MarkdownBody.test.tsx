import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { createTranslator } from "../../app/i18n";
import { themeFor } from "../../app/theme";
import { MarkdownBody } from "./MarkdownBody";

vi.mock("../../app/icons", () => ({
  Check: () => null,
  Maximize2: () => null,
  X: () => null,
}));

vi.mock("react-native", () => ({
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
  View: ({ children, accessibilityRole, accessibilityState }: {
    children?: ReactNode;
    accessibilityRole?: string;
    accessibilityState?: { checked?: boolean };
  }) => (
    <div
      data-role={accessibilityRole}
      data-checked={accessibilityState?.checked === undefined ? undefined : String(accessibilityState.checked)}
    >
      {children}
    </div>
  ),
  ScrollView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Text: ({ children, accessibilityRole }: { children?: ReactNode; accessibilityRole?: string }) => (
    <span data-role={accessibilityRole}>{children}</span>
  ),
  Image: () => null,
  Modal: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Pressable: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Alert: { alert: vi.fn() },
  Linking: { openURL: vi.fn(async () => {}) },
}));

const t = createTranslator("en");
const theme = themeFor("light");

describe("MarkdownBody", () => {
  it("renders GFM tables, nested inline formatting and clickable links", () => {
    const html = renderToStaticMarkup(
      <MarkdownBody
        theme={theme}
        t={t}
        text={[
          "## Report",
          "",
          "| Name | Value |",
          "| :--- | ---: |",
          "| **alpha** | `a|b` |",
          "| [site](https://example.com) | see https://example.com/bare now |",
          "",
          "Unsafe [bad](javascript:alert(1)) stays text.",
        ].join("\n")}
      />,
    );
    expect(html).toContain("Report");
    expect(html).toContain("alpha");
    expect(html).toContain("a|b");
    expect(html).toContain("site");
    expect(html).toContain("https://example.com/bare");
    expect(html).not.toContain("| ---");
    expect(html).not.toContain("**alpha**");
    expect(html).not.toContain("data-role=\"link\"><span>[bad]");
    expect(html).toContain("[bad](javascript:alert(1))");
    expect(html.match(/data-role="link"/g)).toHaveLength(2);
  });

  it("renders ordered, nested and task lists with their markers", () => {
    const html = renderToStaticMarkup(
      <MarkdownBody
        theme={theme}
        t={t}
        text={[
          "1. first",
          "2. second",
          "",
          "- bullet",
          "  - nested",
          "",
          "- [x] done",
          "- [ ] todo",
        ].join("\n")}
      />,
    );
    expect(html).toContain("1.");
    expect(html).toContain("2.");
    expect(html).toContain("first");
    expect(html).toContain("•");
    expect(html).toContain("nested");
    expect(html).toContain("done");
    expect(html).toContain("todo");
    expect(html.match(/data-role="checkbox"/g)).toHaveLength(2);
    expect(html).toContain('data-checked="true"');
    expect(html).toContain('data-checked="false"');
  });
});
