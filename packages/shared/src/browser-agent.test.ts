import { describe, expect, it } from "vitest";
import {
  BROWSER_ACTIONS,
  BROWSER_BUDGETS,
  BROWSER_CONSEQUENCE_CLASSES,
  BROWSER_DEFAULT_ORIGIN_RULES,
  BROWSER_ERROR_CODES,
  BROWSER_PLAN_SAFE_ACTIONS,
  BROWSER_TAB_ACTIONS,
  browserActionClass,
  classifyConsequence,
  isBrowserActionName,
  isOriginAllowed,
  isSecureField,
  isSubmitLike,
  isVerbatimPageCopy,
  normalizePageText,
  originOf,
  redactHeaders,
  redactUrl,
  REDACTED_HEADER_NAMES,
  requiresConfirmation,
  type BrowserActionResult,
  type BrowserErrorCode,
  type PickedElement,
} from "./browser-agent.js";

describe("browser action set", () => {
  it("carries the full §6.2 action set exactly once", () => {
    expect(new Set(BROWSER_ACTIONS).size).toBe(BROWSER_ACTIONS.length);
    for (const action of [
      "navigate",
      "back",
      "forward",
      "reload",
      "snapshot",
      "screenshot",
      "click",
      "hover",
      "scroll",
      "type",
      "fill",
      "press_key",
      "select_option",
      "set_checked",
      "wait_for",
      "console",
      "network",
      "evaluate",
      "cdp",
      "styles",
      "tabs",
      "dev_servers",
      "pick",
    ]) {
      expect(BROWSER_ACTIONS).toContain(action);
    }
    expect(BROWSER_ACTIONS).toHaveLength(23);
  });

  it("narrows unknown names with the guard", () => {
    expect(isBrowserActionName("press_key")).toBe(true);
    expect(isBrowserActionName("Press_Key")).toBe(false);
    expect(isBrowserActionName(42)).toBe(false);
  });

  it("keeps the plan-safe set read-only", () => {
    expect([...BROWSER_PLAN_SAFE_ACTIONS]).toEqual([
      "navigate",
      "back",
      "forward",
      "reload",
      "snapshot",
      "screenshot",
      "console",
      "network",
      "wait_for",
      "dev_servers",
      "pick",
    ]);
    expect(BROWSER_PLAN_SAFE_ACTIONS).not.toContain("tabs");
    expect(BROWSER_PLAN_SAFE_ACTIONS).not.toContain("click");
    expect(BROWSER_PLAN_SAFE_ACTIONS).not.toContain("evaluate");
  });
});

describe("browser action classes", () => {
  const EXPECTED: [string, "low" | "medium" | "high"][] = [
    ["navigate", "low"],
    ["back", "low"],
    ["forward", "low"],
    ["reload", "low"],
    ["snapshot", "low"],
    ["screenshot", "low"],
    ["click", "medium"],
    ["hover", "medium"],
    ["scroll", "medium"],
    ["type", "medium"],
    ["fill", "medium"],
    ["press_key", "medium"],
    ["select_option", "medium"],
    ["set_checked", "medium"],
    ["wait_for", "low"],
    ["console", "low"],
    ["network", "low"],
    ["evaluate", "high"],
    ["cdp", "high"],
    ["styles", "medium"],
    ["tabs", "medium"],
    ["dev_servers", "low"],
    ["pick", "low"],
  ];

  it("classifies every action in the agent context", () => {
    for (const [action, expected] of EXPECTED) {
      expect(browserActionClass(action), action).toBe(expected);
    }
  });

  it("keeps low actions low in the plan context", () => {
    for (const action of BROWSER_PLAN_SAFE_ACTIONS) {
      expect(browserActionClass(action), action).toBe("low");
    }
  });

  it("classifies tabs list as low and every other tab action as medium", () => {
    expect(BROWSER_TAB_ACTIONS).toEqual(["list", "new", "select", "close"]);
    expect(browserActionClass("tabs", { tabAction: "list" })).toBe("low");
    expect(browserActionClass("tabs", { tabAction: "new" })).toBe("medium");
    expect(browserActionClass("tabs", { tabAction: "select" })).toBe("medium");
    expect(browserActionClass("tabs", { tabAction: "close" })).toBe("medium");
    expect(browserActionClass("tabs", {})).toBe("medium");
  });

  it("moves navigate to medium only for a new origin", () => {
    expect(browserActionClass("navigate")).toBe("low");
    expect(browserActionClass("navigate", { newOrigin: false })).toBe("low");
    expect(browserActionClass("navigate", { newOrigin: true })).toBe("medium");
  });

  it("keeps high actions high in the plan context", () => {
    expect(browserActionClass("evaluate", { newOrigin: true })).toBe("high");
    expect(browserActionClass("cdp", { tabAction: "list" })).toBe("high");
  });

  it("fails closed for a name outside the action set", () => {
    expect(browserActionClass("submit")).toBe("high");
    expect(browserActionClass("bogus_action")).toBe("high");
  });
});

describe("submit vocabulary", () => {
  const LOCALE_SAMPLES: [string, string][] = [
    ["en", "Submit"],
    ["zh-CN", "提交"],
    ["zh-TW", "送出"],
    ["de", "Absenden"],
    ["fr", "Envoyer"],
    ["es", "Enviar"],
    ["ko", "제출"],
    ["pt-BR", "Salvar"],
    ["tr", "Gönder"],
  ];

  it("recognises a submit label in all nine shipped locales", () => {
    for (const [locale, name] of LOCALE_SAMPLES) {
      expect(isSubmitLike({ role: "button", name }, locale), locale).toBe(true);
    }
  });

  it("recognises the same labels without a locale hint", () => {
    for (const [, name] of LOCALE_SAMPLES) {
      expect(isSubmitLike({ name })).toBe(true);
    }
  });

  it("treats a type=submit control as submit-like whatever its label", () => {
    expect(isSubmitLike({ role: "button", type: "submit", name: "Continue" })).toBe(
      true,
    );
    expect(isSubmitLike({ type: "SUBMIT" })).toBe(true);
  });

  it("does not match a word glued inside another token", () => {
    expect(isSubmitLike({ name: "Resend" })).toBe(false);
    expect(isSubmitLike({ name: "Cancel" })).toBe(false);
    expect(isSubmitLike({ name: "" })).toBe(false);
    expect(isSubmitLike({})).toBe(false);
  });

  it("narrows the vocabulary to the requested locale", () => {
    expect(isSubmitLike({ name: "提交" }, "de")).toBe(false);
    expect(isSubmitLike({ name: "Submit" }, "ja")).toBe(true);
  });
});

describe("consequence classification", () => {
  it("detects purchase intent", () => {
    expect(classifyConsequence({ name: "Place order" })).toBe("purchase");
    expect(classifyConsequence({ name: "立即购买" })).toBe("purchase");
  });

  it("detects a delete", () => {
    expect(classifyConsequence({ role: "button", name: "Delete project" })).toBe(
      "delete",
    );
  });

  it("detects an install", () => {
    expect(classifyConsequence({ name: "Install extension" })).toBe("install");
  });

  it("detects auth from a secure field or sign-in label", () => {
    expect(classifyConsequence({ type: "password", name: "Submit" })).toBe("auth");
    expect(classifyConsequence({ name: "Sign in" })).toBe("auth");
  });

  it("detects an external send", () => {
    expect(classifyConsequence({ name: "Send message" })).toBe("external_send");
  });

  it("detects submit by markup and by vocabulary", () => {
    expect(classifyConsequence({ type: "submit", name: "Continue" })).toBe("submit");
    expect(classifyConsequence({ name: "Save changes" })).toBe("submit");
  });

  it("returns null when the target carries no known consequence", () => {
    expect(classifyConsequence({ name: "Next" })).toBeNull();
    expect(classifyConsequence({})).toBeNull();
  });

  it("requires confirmation for every consequence class", () => {
    for (const klass of BROWSER_CONSEQUENCE_CLASSES) {
      expect(requiresConfirmation(klass), klass).toBe(true);
    }
    expect(requiresConfirmation(null)).toBe(false);
    expect(requiresConfirmation(undefined)).toBe(false);
  });
});

describe("secure fields", () => {
  it("recognises password markup", () => {
    expect(isSecureField({ type: "password" })).toBe(true);
    expect(isSecureField({ type: "PASSWORD" })).toBe(true);
    expect(isSecureField({ role: "AXSecureTextField" })).toBe(true);
    expect(isSecureField({ subrole: "AXSecureTextField" })).toBe(true);
  });

  it("recognises credential and OTP autocomplete tokens", () => {
    expect(isSecureField({ autocomplete: "current-password" })).toBe(true);
    expect(isSecureField({ autocomplete: "new-password" })).toBe(true);
    expect(isSecureField({ autocomplete: "one-time-code" })).toBe(true);
    expect(isSecureField({ autocomplete: "username" })).toBe(false);
  });

  it("recognises OTP labels across locales", () => {
    for (const name of [
      "Verification code",
      "One-time code",
      "2FA",
      "验证码",
      "驗證碼",
      "Bestätigungscode",
      "Code de vérification",
      "Código de verificación",
      "인증 코드",
      "Código de verificação",
      "Doğrulama kodu",
    ]) {
      expect(isSecureField({ type: "text", name }), name).toBe(true);
    }
  });

  it("leaves ordinary fields alone", () => {
    expect(isSecureField({ type: "text", name: "Email" })).toBe(false);
    expect(isSecureField({ type: "search", name: "Search" })).toBe(false);
    expect(isSecureField({})).toBe(false);
  });
});

describe("verbatim copy guard", () => {
  it("collapses and case-folds page text", () => {
    expect(normalizePageText("  Sign   IN\n\tnow ")).toBe("sign in now");
    expect(normalizePageText("")).toBe("");
  });

  it("matches at exactly the 120 character boundary", () => {
    const text = "a".repeat(120);
    expect(isVerbatimPageCopy(text, `Intro ${text} outro`)).toBe(true);
    expect(isVerbatimPageCopy("a".repeat(119), `Intro ${"a".repeat(119)} outro`)).toBe(
      false,
    );
  });

  it("ignores case and whitespace differences", () => {
    const typed = `${"a".repeat(60)} ${"B".repeat(60)}`;
    const page = `header\n\n   ${"A".repeat(60)}\n  ${"b".repeat(60)}   footer`;
    expect(isVerbatimPageCopy(typed, page)).toBe(true);
  });

  it("never matches short input", () => {
    expect(isVerbatimPageCopy("verification code", "verification code")).toBe(false);
    expect(isVerbatimPageCopy("", "anything at all")).toBe(false);
  });

  it("does not match text that is not on the page", () => {
    expect(isVerbatimPageCopy("z".repeat(200), "a".repeat(200))).toBe(false);
  });
});

describe("redaction", () => {
  it("redacts credential-bearing headers and keeps the rest", () => {
    const redacted = redactHeaders({
      Authorization: "Bearer abc",
      "content-type": "application/json",
      Cookie: "sid=1",
      "Set-Cookie": "sid=1; Path=/",
      "X-API-Key": "k-123",
      "Proxy-Authorization": "Basic Zm9v",
    });
    expect(redacted.Authorization).toBe("[redacted]");
    expect(redacted.Cookie).toBe("[redacted]");
    expect(redacted["Set-Cookie"]).toBe("[redacted]");
    expect(redacted["X-API-Key"]).toBe("[redacted]");
    expect(redacted["Proxy-Authorization"]).toBe("[redacted]");
    expect(redacted["content-type"]).toBe("application/json");
    expect(REDACTED_HEADER_NAMES).toHaveLength(5);
  });

  it("does not mutate its input", () => {
    const headers = { authorization: "Bearer abc" };
    redactHeaders(headers);
    expect(headers.authorization).toBe("Bearer abc");
  });

  it("drops credential query parameters in place", () => {
    expect(redactUrl("https://app.test/cb?token=abc&page=2#top")).toBe(
      "https://app.test/cb?token=[redacted]&page=2#top",
    );
    expect(
      redactUrl(
        "https://app.test/x?code=1&key=2&password=3&secret=4&access_token=5",
      ),
    ).toBe(
      "https://app.test/x?code=[redacted]&key=[redacted]&password=[redacted]&secret=[redacted]&access_token=[redacted]",
    );
  });

  it("leaves URLs without sensitive parameters alone", () => {
    expect(redactUrl("https://app.test/x?a=1&b=2")).toBe("https://app.test/x?a=1&b=2");
    expect(redactUrl("https://app.test/x")).toBe("https://app.test/x");
    expect(redactUrl("")).toBe("");
  });
});

describe("origin policy", () => {
  it("allows loopback origins on any port by default", () => {
    expect(BROWSER_DEFAULT_ORIGIN_RULES).toEqual([
      "http://localhost:*",
      "http://127.0.0.1:*",
    ]);
    expect(isOriginAllowed("http://localhost:5173", BROWSER_DEFAULT_ORIGIN_RULES)).toBe(
      true,
    );
    expect(isOriginAllowed("http://127.0.0.1:3000", BROWSER_DEFAULT_ORIGIN_RULES)).toBe(
      true,
    );
    expect(isOriginAllowed("http://localhost:1", BROWSER_DEFAULT_ORIGIN_RULES)).toBe(
      true,
    );
  });

  it("refuses a lookalike host", () => {
    expect(
      isOriginAllowed("http://localhost.evil.com:5173", BROWSER_DEFAULT_ORIGIN_RULES),
    ).toBe(false);
    expect(isOriginAllowed("http://127.0.0.1.evil.com", BROWSER_DEFAULT_ORIGIN_RULES)).toBe(
      false,
    );
  });

  it("refuses userinfo tricks and non-http schemes", () => {
    expect(isOriginAllowed("http://127.0.0.1@evil.com", BROWSER_DEFAULT_ORIGIN_RULES)).toBe(
      false,
    );
    expect(
      isOriginAllowed("http://user:pass@localhost:5173", BROWSER_DEFAULT_ORIGIN_RULES),
    ).toBe(false);
    expect(isOriginAllowed("javascript:alert(1)", BROWSER_DEFAULT_ORIGIN_RULES)).toBe(
      false,
    );
    expect(isOriginAllowed("file:///tmp/index.html", BROWSER_DEFAULT_ORIGIN_RULES)).toBe(
      false,
    );
  });

  it("allows an explicitly listed https origin and refuses a scheme mismatch", () => {
    expect(isOriginAllowed("https://app.example.com", ["https://app.example.com"])).toBe(
      true,
    );
    expect(isOriginAllowed("https://localhost:5173", BROWSER_DEFAULT_ORIGIN_RULES)).toBe(
      false,
    );
    expect(isOriginAllowed("https://app.example.com:8443", ["https://app.example.com"])).toBe(
      false,
    );
  });

  it("supports subdomain and scheme wildcards only when written out", () => {
    expect(isOriginAllowed("https://a.example.com", ["https://*.example.com"])).toBe(true);
    expect(isOriginAllowed("https://example.com", ["https://*.example.com"])).toBe(true);
    expect(isOriginAllowed("https://notexample.com", ["https://*.example.com"])).toBe(false);
    expect(isOriginAllowed("https://localhost:8443", ["*://localhost:*"])).toBe(true);
    expect(isOriginAllowed("http://example.com", ["example.com"])).toBe(false);
  });

  it("refuses a page URL where an origin is expected", () => {
    expect(
      isOriginAllowed("http://localhost:5173/app?x=1", BROWSER_DEFAULT_ORIGIN_RULES),
    ).toBe(false);
    expect(isOriginAllowed("not a url", BROWSER_DEFAULT_ORIGIN_RULES)).toBe(false);
  });

  it("derives the origin of a URL", () => {
    expect(originOf("http://localhost:5173/app?x=1#top")).toBe("http://localhost:5173");
    expect(originOf("https://example.com")).toBe("https://example.com");
    expect(originOf("http://127.0.0.1@evil.com")).toBeNull();
    expect(originOf("file:///tmp/a.html")).toBeNull();
    expect(originOf("javascript:alert(1)")).toBeNull();
    expect(originOf("nonsense")).toBeNull();
  });
});

describe("budgets and errors", () => {
  it("carries the §6.4 numbers", () => {
    expect(BROWSER_BUDGETS).toMatchObject({
      snapshotChars: 60_000,
      snapshotNodes: 1_500,
      diffChars: 8_000,
      screenshotViewportWidth: 1_280,
      screenshotViewportHeight: 800,
      screenshotFullPageMaxWidth: 1_280,
      screenshotFullPageMaxHeight: 2_048,
      screenshotJpegQuality: 70,
      evaluateResultBytes: 65_536,
      consoleFileBytes: 2 * 1024 * 1024,
      networkEntries: 2_000,
      networkFileBytes: 4 * 1024 * 1024,
      actionsPerTurn: 60,
      tabs: 8,
      waitMaxMs: 15_000,
      waitPerTurnMs: 60_000,
    });
  });

  it("gives every §12 error code a stable message", () => {
    const expected = [
      "BROWSER_NO_PAGE",
      "BROWSER_TAB_NOT_OWNED",
      "BROWSER_STALE_UID",
      "BROWSER_UID_NOT_FOUND",
      "BROWSER_SECURE_FIELD",
      "BROWSER_ORIGIN_NOT_ALLOWED",
      "BROWSER_ACTION_BLOCKED",
      "BROWSER_ACTION_FAILED",
      "BROWSER_APPROVAL_REQUIRED",
      "BROWSER_SUSPECTED_INJECTION",
      "BROWSER_SUBMIT_REQUIRES_CONFIRMATION",
      "BROWSER_DOWNLOAD_BLOCKED",
      "BROWSER_EVALUATE_DENIED",
      "BROWSER_CDP_METHOD_NOT_ALLOWED",
      "BROWSER_WAIT_TIMEOUT",
      "BROWSER_LOG_ROTATED",
      "BROWSER_PARTITION_UNAVAILABLE",
      "BROWSER_DEV_SERVER_UNKNOWN",
    ] as const satisfies readonly BrowserErrorCode[];

    expect(Object.keys(BROWSER_ERROR_CODES)).toHaveLength(expected.length);
    for (const code of expected) {
      expect(BROWSER_ERROR_CODES[code], code).toBeTypeOf("string");
      expect(BROWSER_ERROR_CODES[code].length, code).toBeGreaterThan(0);
    }
    const messages = Object.values(BROWSER_ERROR_CODES);
    expect(new Set(messages).size).toBe(messages.length);
    expect(Object.keys(BROWSER_ERROR_CODES).every((code) => code.startsWith("BROWSER_"))).toBe(
      true,
    );
  });
});

describe("result shape", () => {
  it("accepts every §6.3 field", () => {
    const picked: PickedElement = {
      uid: "e12",
      selector: "form > button.primary",
      role: "button",
      name: "Pay",
      text: "Pay",
      box: { x: 10, y: 20, width: 80, height: 32 },
      styles: { color: "rgb(0, 0, 0)" },
    };
    const result: BrowserActionResult = {
      ok: true,
      action: "snapshot",
      tabId: "tab-1",
      url: "http://localhost:5173/",
      title: "Fixture",
      uidMap: { validUntil: "next-snapshot" },
      tree: "- e1 button \"Pay\"",
      treeStats: { nodes: 1, lines: 1, truncated: false },
      images: [{ mimeType: "image/jpeg", data: "/9j/", path: "/tmp/shot.jpg" }],
      console: { path: "/tmp/console.log", totalLines: 3, preview: [], since: 0 },
      network: {
        path: "/tmp/network.jsonl",
        totalLines: 1,
        preview: [{ method: "GET", url: "http://localhost:5173/", status: 200 }],
        since: 0,
      },
      devServers: [{ url: "http://localhost:5173", port: 5173, source: "probe" }],
      picked,
      evaluation: 1,
      hint: "dev server detected at http://localhost:5173",
      blocked: {
        code: "BROWSER_SUBMIT_REQUIRES_CONFIRMATION",
        message: BROWSER_ERROR_CODES.BROWSER_SUBMIT_REQUIRES_CONFIRMATION,
        needsApproval: true,
      },
    };

    expect(result.tabId).toBe("tab-1");
    expect(result.images?.[0]?.mimeType).toBe("image/jpeg");
    expect(result.network?.preview[0]?.status).toBe(200);
    expect(result.picked?.box.width).toBe(80);
    expect(result.blocked?.needsApproval).toBe(true);
  });
});
