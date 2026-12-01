/**
 * Browser agent contract and the deterministic policy around it: the action set
 * (§6.2), the result shape (§6.3), the budgets (§6.4), the error codes (§12), and
 * the security decisions that must not depend on who asks — action classes
 * (§9.2), the origin allowlist (§9.3), the secure-field guard (§9.5), the
 * verbatim-copy guard (§9.6.1), the consequence classifier (§9.6.2), and log
 * redaction (§7.3).
 *
 * Pure: strings and plain objects in and out, no Electron, Node, or DOM access,
 * so Electron main, host-core's policy check, and the unit tests reach the same
 * verdict. Design: `docs/superpowers/specs/2026-11-30-browser-control-design.md`.
 */

// --- Actions (§6.2) --------------------------------------------------------

/** Model-facing action names of the builtin `Browser` tool. */
export const BROWSER_ACTIONS = [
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
] as const;

export type BrowserActionName = (typeof BROWSER_ACTIONS)[number];

export function isBrowserActionName(value: unknown): value is BrowserActionName {
  return (
    typeof value === "string" &&
    (BROWSER_ACTIONS as readonly string[]).includes(value)
  );
}

/** `tabAction` values carried by `action: "tabs"` (§8.1). */
export const BROWSER_TAB_ACTIONS = ["list", "new", "select", "close"] as const;

export type BrowserTabAction = (typeof BROWSER_TAB_ACTIONS)[number];

/**
 * Read-only actions that stay available in Plan and Goal modes (§9.2 low class).
 * `tabs` is absent on purpose: the name alone does not say whether it lists or
 * closes a tab, so `browserActionClass` decides from `tabAction`.
 */
export const BROWSER_PLAN_SAFE_ACTIONS = [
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
] as const satisfies readonly BrowserActionName[];

// --- Action classes and approval (§9.2) ------------------------------------

export type BrowserActionClass = "low" | "medium" | "high";

/**
 * What the caller knows about an action beyond its name: `newOrigin` marks a
 * navigation target outside the session allowlist (§9.3), and `tabAction` is the
 * `tabs` sub-action, low for `list` and medium otherwise.
 */
export type BrowserActionContext = {
  newOrigin?: boolean;
  tabAction?: BrowserTabAction;
};

const LOW_ACTION_NAMES: ReadonlySet<string> = new Set(BROWSER_PLAN_SAFE_ACTIONS);
const HIGH_ACTION_NAMES: ReadonlySet<string> = new Set(["evaluate", "cdp"]);

/**
 * Risk class of one browser action (§9.2): low runs automatically and stays
 * allowed in Plan/Goal, medium needs a card or an `allow-session` grant, high
 * needs confirmation every time. Consequence classes (`submit`, `purchase`, …)
 * are a separate axis — see `classifyConsequence` and `requiresConfirmation`.
 *
 * A name outside `BROWSER_ACTIONS` is classified `high`: it cannot come from a
 * validated schema, so it fails closed rather than sliding in as medium.
 */
export function browserActionClass(
  action: string,
  context: BrowserActionContext = {},
): BrowserActionClass {
  if (HIGH_ACTION_NAMES.has(action)) return "high";
  if (action === "tabs") return context.tabAction === "list" ? "low" : "medium";
  if (action === "navigate") return context.newOrigin === true ? "medium" : "low";
  if (LOW_ACTION_NAMES.has(action)) return "low";
  if (isBrowserActionName(action)) return "medium";
  return "high";
}

// --- Consequence classes (§9.5, §9.6.2) ------------------------------------

/** Consequential classes the deterministic classifier detects (§9.6.2). */
export const BROWSER_CONSEQUENCE_CLASSES = [
  "submit",
  "purchase",
  "delete",
  "install",
  "auth",
  "external_send",
] as const;

export type BrowserConsequenceClass =
  (typeof BROWSER_CONSEQUENCE_CLASSES)[number];

/** The element or field an action is aimed at, plus the UI locale. */
export type BrowserConsequenceInput = {
  role?: string;
  subrole?: string;
  name?: string;
  type?: string;
  autocomplete?: string;
  /** One of the nine shipped catalogs; absent means "search all of them". */
  locale?: string;
};

/**
 * Whether a consequence class needs its own confirmation before it runs.
 *
 * Every class does today; the explicit set is the seam for a class that later
 * becomes user-only (a refusal) instead of confirmable, without moving callers.
 */
export function requiresConfirmation(
  klass: BrowserConsequenceClass | null | undefined,
): boolean {
  return klass != null && (BROWSER_CONSEQUENCE_CLASSES as readonly string[]).includes(klass);
}

// --- Label matching shared by the guards -----------------------------------

/** Fold case, diacritics, and whitespace so `Gönder` and `GONDER` compare equal. */
function fold(text: string): string {
  return text
    .normalize("NFD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/\s+/gu, " ")
    .trim();
}

/**
 * Whether a folded label contains a folded word as a whole token.
 *
 * Latin words need a boundary on both sides so `resend` does not match `send`;
 * CJK labels have no spaces, so a plain substring is the whole-token test there.
 */
function containsLabelWord(haystack: string, word: string): boolean {
  if (!word) return false;
  const startsAscii = /[a-z0-9]/.test(word[0]);
  const endsAscii = /[a-z0-9]/.test(word[word.length - 1]);
  for (let from = 0; ; from += 1) {
    const index = haystack.indexOf(word, from);
    if (index < 0) return false;
    const before = index === 0 ? "" : haystack[index - 1];
    const after = haystack.slice(index + word.length, index + word.length + 1);
    const gluedLeft = startsAscii && /[a-z0-9]/.test(before);
    const gluedRight = endsAscii && /[a-z0-9]/.test(after);
    if (!gluedLeft && !gluedRight) return true;
  }
}

function matchesAnyLabel(label: string, words: readonly string[]): boolean {
  const folded = fold(label);
  return folded.length > 0 && words.some((word) => containsLabelWord(folded, word));
}

/** Folded word table: entries are written as shipped, compared folded. */
function table(words: readonly string[]): readonly string[] {
  return words.map(fold);
}

// --- Submit vocabulary across the nine shipped locales (§9.6.2) ------------

const BROWSER_LOCALES = [
  "en",
  "zh-CN",
  "zh-TW",
  "de",
  "fr",
  "es",
  "ko",
  "pt-BR",
  "tr",
] as const;

export type BrowserLocale = (typeof BROWSER_LOCALES)[number];

/**
 * Flat submit vocabulary per locale — a heuristic, not a lexicon: a false
 * positive costs one confirmation card, a false negative costs an unconfirmed
 * submit, so it errs toward matching. English rides along with every locale
 * because shipped UIs mix the two.
 */
const SUBMIT_WORDS_BY_LOCALE: Record<BrowserLocale, readonly string[]> = {
  en: table(["submit", "send", "save", "save changes", "confirm", "place order"]),
  "zh-CN": table(["提交", "发送", "保存", "确认", "下单", "支付", "付款"]),
  "zh-TW": table(["送出", "傳送", "儲存", "確認", "下單", "付款"]),
  de: table(["absenden", "senden", "speichern", "bestätigen", "kaufen"]),
  fr: table(["envoyer", "enregistrer", "valider", "confirmer", "commander"]),
  es: table(["enviar", "guardar", "confirmar", "comprar"]),
  ko: table(["제출", "보내기", "저장", "확인"]),
  "pt-BR": table(["enviar", "salvar", "confirmar", "comprar"]),
  tr: table(["gönder", "kaydet", "onayla", "satın al"]),
};

/** Every shipped locale, one flat list — the default when no locale is given. */
const ALL_SUBMIT_WORDS: readonly string[] = BROWSER_LOCALES.flatMap(
  (locale) => SUBMIT_WORDS_BY_LOCALE[locale],
);

function submitWords(locale: string | undefined): readonly string[] {
  if (!locale) return ALL_SUBMIT_WORDS;
  const match = BROWSER_LOCALES.find(
    (key) => key.toLowerCase() === locale.trim().toLowerCase(),
  );
  // An unknown tag falls back to every list: the guard must not weaken just
  // because a caller passes a locale this build does not ship.
  if (!match) return ALL_SUBMIT_WORDS;
  // English labels appear in every locale's UI, so English stays in scope.
  return match === "en"
    ? SUBMIT_WORDS_BY_LOCALE.en
    : [...SUBMIT_WORDS_BY_LOCALE.en, ...SUBMIT_WORDS_BY_LOCALE[match]];
}

/**
 * Whether a click target reads as a submit-like control (§9.6.2): `type=submit`
 * by markup, otherwise its accessible name against the nine-locale vocabulary.
 * `locale` narrows the search to English plus that catalog; omitting it searches
 * all nine, the safe default for a model-reported target.
 */
export function isSubmitLike(
  button: { role?: string; name?: string; type?: string },
  locale?: string,
): boolean {
  if (typeof button?.type === "string" && fold(button.type) === "submit") {
    return true;
  }
  const name = typeof button?.name === "string" ? button.name : "";
  return name.length > 0 && matchesAnyLabel(name, submitWords(locale));
}

// --- Consequence vocabulary ------------------------------------------------

const PURCHASE_WORDS = table([
  "buy", "buy now", "purchase", "place order", "checkout", "pay", "pay now",
  "subscribe", "购买", "立即购买", "下单", "支付", "付款", "kaufen", "acheter",
  "commander", "comprar", "satın al",
]);

const DELETE_WORDS = table([
  "delete", "remove", "destroy", "discard", "删除", "移除", "刪除", "löschen",
  "supprimer", "eliminar", "excluir", "삭제", "sil", "kaldır",
]);

const INSTALL_WORDS = table([
  "install", "add extension", "add to chrome", "add to browser", "安装", "安裝",
  "installieren", "installer", "instalar", "설치", "yükle",
]);

const AUTH_WORDS = table([
  "sign in", "log in", "login", "sign up", "authorize", "allow access",
  "grant access", "verify", "登录", "登入", "注册", "授权", "授權", "anmelden",
  "connexion", "iniciar sesión", "entrar", "로그인", "giriş yap",
]);

const EXTERNAL_SEND_WORDS = table([
  "send", "send message", "send email", "reply", "post", "publish", "share",
  "tweet", "发送", "发送消息", "傳送", "发布", "分享", "senden", "envoyer",
  "enviar", "보내기", "gönder",
]);

/**
 * Classify the consequence of acting on one element, deterministically (§9.6.2).
 *
 * The order is a precedence, not a score: a secure field is `auth` even when its
 * button says "Submit"; purchase beats submit because checkout is the more
 * specific commitment; `external_send` beats `submit` because "Send" in a
 * composer leaves the machine instead of changing a form's state. `null` means
 * "no known consequence", not "safe".
 */
export function classifyConsequence(
  input: BrowserConsequenceInput,
): BrowserConsequenceClass | null {
  if (isSecureField(input)) return "auth";
  const name = typeof input?.name === "string" ? input.name : "";
  if (name) {
    if (matchesAnyLabel(name, PURCHASE_WORDS)) return "purchase";
    if (matchesAnyLabel(name, INSTALL_WORDS)) return "install";
    if (matchesAnyLabel(name, DELETE_WORDS)) return "delete";
    if (matchesAnyLabel(name, EXTERNAL_SEND_WORDS)) return "external_send";
    if (matchesAnyLabel(name, AUTH_WORDS)) return "auth";
  }
  if (typeof input?.type === "string" && fold(input.type) === "submit") {
    return "submit";
  }
  return isSubmitLike({ role: input?.role, name, type: input?.type }, input?.locale)
    ? "submit"
    : null;
}

// --- Secure fields and one-time codes (§9.5) -------------------------------

/**
 * Labels that mean "the user, and only the user, types here" (§9.5). Small and
 * explicitly a heuristic: password labels catch masked inputs a site renders as
 * a textbox, OTP labels catch the second factor. A miss falls back to the AX role.
 */
const SECURE_LABELS = table([
  "password", "passwort", "mot de passe", "contraseña", "senha", "şifre",
  "비밀번호", "密码", "密碼",
  "verification code", "one-time code", "one-time password", "one time code",
  "one time password", "otp", "2fa", "two-factor", "two factor",
  "authenticator code",
  "验证码", "动态码", "动态密码", "短信验证码", "驗證碼", "動態碼", "簡訊驗證碼",
  "bestätigungscode", "einmalcode", "code de vérification",
  "code à usage unique", "código de verificación", "código de un solo uso",
  "인증 코드", "인증번호", "일회용 비밀번호", "código de verificação",
  "código de uso único", "doğrulama kodu", "tek kullanımlık kod",
]);

/** `autocomplete` tokens that mark a field as credential- or OTP-bearing. */
const SECURE_AUTOCOMPLETE_TOKENS = [
  "current-password",
  "new-password",
  "one-time-code",
] as const;

/**
 * Whether typing into this field must be refused and handed to the user (§9.5):
 * `input[type=password]`, an AX secure text field, a credential or OTP
 * `autocomplete` token, or a label from the list above. The caller returns
 * `BROWSER_SECURE_FIELD`; the user signs in through the pane instead.
 */
export function isSecureField(field: {
  type?: string;
  role?: string;
  subrole?: string;
  name?: string;
  autocomplete?: string;
}): boolean {
  if (typeof field?.type === "string" && fold(field.type) === "password") {
    return true;
  }
  for (const role of [field?.role, field?.subrole]) {
    if (typeof role === "string" && fold(role).includes("axsecuretextfield")) {
      return true;
    }
  }
  const autocomplete =
    typeof field?.autocomplete === "string" ? fold(field.autocomplete) : "";
  if (
    autocomplete.length > 0 &&
    SECURE_AUTOCOMPLETE_TOKENS.some((token) => autocomplete.includes(token))
  ) {
    return true;
  }
  return matchesAnyLabel(typeof field?.name === "string" ? field.name : "", SECURE_LABELS);
}

// --- Verbatim-copy guard (§9.6.1) ------------------------------------------

/** Whitespace-collapsed, case-insensitive form of page text. */
export function normalizePageText(text: string): string {
  return typeof text === "string"
    ? text.replace(/\s+/gu, " ").trim().toLowerCase()
    : "";
}

/**
 * Whether typed text is a long verbatim copy of the page's own text (§9.6.1).
 * The page is data, so a model typing 120+ characters lifted out of it is
 * probably following the page rather than the user. Short input never matches:
 * real form values are short and a refusal per keystroke would be unusable.
 */
export function isVerbatimPageCopy(
  typed: string,
  pageText: string,
  minChars = 120,
): boolean {
  const needle = normalizePageText(typed);
  if (needle.length === 0 || needle.length < minChars) return false;
  const haystack = normalizePageText(pageText);
  return haystack.length >= needle.length && haystack.includes(needle);
}

// --- Redaction (§7.3, §9.5) -----------------------------------------------

/** Header names whose values never leave the page, whatever the log level. */
export const REDACTED_HEADER_NAMES = [
  "authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  "proxy-authorization",
] as const;

const REDACTED_VALUE = "[redacted]";

/** Copy headers with the credential-bearing values replaced, keys preserved. */
export function redactHeaders(
  headers: Record<string, string>,
): Record<string, string> {
  const redacted: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    const sensitive = (REDACTED_HEADER_NAMES as readonly string[]).includes(
      name.trim().toLowerCase(),
    );
    redacted[name] = sensitive ? REDACTED_VALUE : value;
  }
  return redacted;
}

/** Query parameters that carry a credential or a one-shot grant. */
const SENSITIVE_QUERY_PARAMS = [
  "token", "access_token", "code", "key", "password", "secret",
] as const;

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * Redact credential-bearing query parameters in place. The value is replaced
 * without re-encoding the URL, so the path, the other parameters, and their
 * original encoding stay readable in a log; a `URL.toString()` round trip would
 * normalize all of that away.
 */
export function redactUrl(url: string): string {
  if (typeof url !== "string" || url.length === 0) return "";
  const hashIndex = url.indexOf("#");
  const hash = hashIndex < 0 ? "" : url.slice(hashIndex);
  const withoutHash = hashIndex < 0 ? url : url.slice(0, hashIndex);
  const queryIndex = withoutHash.indexOf("?");
  if (queryIndex < 0) return url;
  const query = withoutHash.slice(queryIndex + 1);
  const redactedQuery = query
    .split("&")
    .map((pair) => {
      const equals = pair.indexOf("=");
      if (equals < 0) return pair;
      const rawName = pair.slice(0, equals);
      const sensitive = (SENSITIVE_QUERY_PARAMS as readonly string[]).includes(
        safeDecode(rawName).trim().toLowerCase(),
      );
      return sensitive ? `${rawName}=${REDACTED_VALUE}` : pair;
    })
    .join("&");
  return `${withoutHash.slice(0, queryIndex + 1)}${redactedQuery}${hash}`;
}

// --- Origin policy (§9.3) -------------------------------------------------

/**
 * Origins a session may navigate to before the user approves anything else:
 * loopback only, on the `http` scheme a dev server listens on. Anything else — a
 * public site, a `file:` preview, `chrome:` — is reached through the `path` form
 * or needs an approval that adds the origin to the session list.
 */
export const BROWSER_DEFAULT_ORIGIN_RULES = [
  "http://localhost:*",
  "http://127.0.0.1:*",
] as const;

type ParsedHttpUrl = {
  protocol: "http:" | "https:";
  hostname: string;
  /** The explicit port, or the scheme's default. */
  port: string;
  origin: string;
  /** No path, query, or fragment: the input is a bare origin. */
  bare: boolean;
};

/**
 * Parse an http(s) URL, refusing credentials in the authority:
 * `http://127.0.0.1@evil.com` resolves to host `evil.com`, and no loopback rule
 * may match it. Every parse failure is a refusal, never a default.
 */
function parseHttpUrl(value: string): ParsedHttpUrl | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.username !== "" || url.password !== "") return null;
  if (!url.hostname) return null;
  const protocol: "http:" | "https:" =
    url.protocol === "https:" ? "https:" : "http:";
  return {
    protocol,
    hostname: url.hostname,
    port: url.port || (protocol === "https:" ? "443" : "80"),
    origin: url.origin,
    bare: url.pathname === "/" && url.search === "" && url.hash === "",
  };
}

/** Canonical origin of a URL, or `null` when it is not a navigable http(s) URL. */
export function originOf(url: string): string | null {
  const parsed = parseHttpUrl(url);
  return parsed ? parsed.origin : null;
}

/** Split `host`, `host:port`, or `host:*` — the shape written in a rule. */
function splitRuleHost(body: string): { host: string; port?: string } {
  if (body.endsWith(":*")) return { host: body.slice(0, -2), port: "*" };
  const colon = body.lastIndexOf(":");
  if (colon > 0) {
    const tail = body.slice(colon + 1);
    if (/^\d{1,5}$/.test(tail)) {
      return { host: body.slice(0, colon), port: String(Number(tail)) };
    }
  }
  return { host: body };
}

function ruleHostMatches(pattern: string, hostname: string): boolean {
  if (!pattern) return false;
  if (pattern.toLowerCase() === hostname.toLowerCase()) return true;
  // A subdomain wildcard is written `*.example.com` and covers the apex too,
  // which is what a certificate and a browser treat as the same site.
  if (!pattern.startsWith("*.")) return false;
  const suffix = pattern.slice(2).toLowerCase();
  const host = hostname.toLowerCase();
  return host === suffix || host.endsWith(`.${suffix}`);
}

function ruleMatches(parsed: ParsedHttpUrl, rule: string): boolean {
  if (typeof rule !== "string") return false;
  const text = rule.trim();
  if (!text) return false;
  // The explicit global wildcard: the user allowed every origin.
  if (text === "*") return true;
  const schemeWildcard = text.startsWith("*://");
  let hostBody = schemeWildcard ? text.slice(4) : text;
  if (!schemeWildcard) {
    const separator = hostBody.indexOf("://");
    if (separator < 0) {
      // A rule without a scheme would silently widen both http and https, so it
      // is ignored. Write `https://host` or the explicit `*://host` instead.
      return false;
    }
    const scheme = hostBody.slice(0, separator).toLowerCase();
    if (scheme !== "http" && scheme !== "https") return false;
    if (scheme !== parsed.protocol.slice(0, -1)) return false;
    hostBody = hostBody.slice(separator + 3);
  }
  if (hostBody.includes("/")) return false;
  const { host, port } = splitRuleHost(hostBody);
  if (!ruleHostMatches(host, parsed.hostname)) return false;
  if (port === undefined) {
    return parsed.port === (parsed.protocol === "https:" ? "443" : "80");
  }
  return port === "*" || port === parsed.port;
}

/**
 * Whether `origin` matches one of `rules` (§9.3).
 *
 * Rule forms: an exact origin, a wildcard port (`http://localhost:*`), a
 * subdomain wildcard (`https://*.example.com`, apex included), an explicit scheme
 * wildcard (`*://localhost:3000`), or `*` for everything. Anything that is not a
 * bare http(s) origin — `javascript:`, `data:`, `blob:`, `file:`, a page URL with
 * a path, a URL with credentials — never matches, whatever the rules say.
 */
export function isOriginAllowed(
  origin: string,
  rules: readonly string[],
): boolean {
  const parsed = parseHttpUrl(origin);
  if (!parsed || !parsed.bare) return false;
  return Array.isArray(rules) && rules.some((rule) => ruleMatches(parsed, rule));
}

// --- Budgets (§6.4) -------------------------------------------------------

/**
 * Bounded work per browser call and per turn (§6.4). Contract numbers, not tuning
 * knobs: the tool schema, the result truncation, and the log rotation read them
 * from here so a change lands once.
 */
export const BROWSER_BUDGETS = {
  /** Snapshot text budget, in characters. */
  snapshotChars: 60_000,
  /** Snapshot node budget, in AX nodes. */
  snapshotNodes: 1_500,
  /** Diff snapshot budget: changed subtrees only. */
  diffChars: 8_000,
  screenshotViewportWidth: 1_280,
  screenshotViewportHeight: 800,
  screenshotFullPageMaxWidth: 1_280,
  screenshotFullPageMaxHeight: 2_048,
  screenshotJpegQuality: 70,
  /** `evaluate` result cap, in UTF-8 bytes. */
  evaluateResultBytes: 65_536,
  /** Console log size before rotating to `.1`. */
  consoleFileBytes: 2_097_152,
  /** Network log ring, in entries. */
  networkEntries: 2_000,
  /** Network log ring, in bytes. */
  networkFileBytes: 4_194_304,
  /** Browser actions per turn. */
  actionsPerTurn: 60,
  /** Tabs per session. */
  tabs: 8,
  /** `wait_for` timeout per call, in milliseconds. */
  waitMaxMs: 15_000,
  /** Accumulated `wait_for` time per turn, in milliseconds. */
  waitPerTurnMs: 60_000,
} as const;

// --- Result shape (§6.3) --------------------------------------------------

export type BrowserImage = {
  mimeType: string;
  /** Base64 payload; present only when the model accepts images. */
  data: string;
  /** Scratch path, always present, so a text-only model can still read it. */
  path: string;
};

export type BrowserElementBox = { x: number; y: number; width: number; height: number };

export type BrowserTreeStats = { nodes: number; lines: number; truncated: boolean };

/** One console-log result: a file path, a count, and preview lines. */
export type BrowserConsoleLog = {
  path: string;
  totalLines: number;
  preview: string[];
  since: number;
};

/** One request/response summary in a network-log preview. */
export type BrowserNetSummary = {
  method: string;
  url: string;
  status?: number;
  mimeType?: string;
  size?: number;
  durationMs?: number;
  failed?: string;
};

/** One network-log result: a file path, a count, and summary rows. */
export type BrowserNetworkLog = {
  path: string;
  totalLines: number;
  preview: BrowserNetSummary[];
  since: number;
};

export type BrowserDevServer = {
  url: string;
  port: number;
  source: "output" | "probe";
};

/** What the element picker returns when the user clicks an element (§10.3). */
export type PickedElement = {
  uid: string;
  selector: string;
  role: string;
  name: string;
  text?: string;
  box: BrowserElementBox;
  styles: Record<string, string>;
};

export type BrowserBlocked = {
  code: string;
  message: string;
  needsApproval?: boolean;
};

/**
 * One `Browser` tool result (§6.3). Every result carries `tabId` and the current
 * `url`: models lose track of which page they are on, and making that structural
 * removes a class of mistakes. A uid stays valid until the next snapshot in that
 * tab, which `uidMap` states. Console and network results never inline a whole
 * log — they carry a path, a count, and previews, and the model reads the file.
 */
export type BrowserActionResult = {
  ok: boolean;
  action: string;
  tabId: string;
  url: string;
  title: string;
  uidMap?: { validUntil: "next-snapshot" };
  tree?: string;
  treeStats?: BrowserTreeStats;
  images?: BrowserImage[];
  console?: BrowserConsoleLog;
  network?: BrowserNetworkLog;
  devServers?: BrowserDevServer[];
  picked?: PickedElement;
  evaluation?: unknown;
  hint?: string;
  blocked?: BrowserBlocked;
};

// --- Errors (§12) ---------------------------------------------------------

export const BROWSER_ERROR_CODES = {
  BROWSER_NO_PAGE: "No browser page is attached to this session; navigate first.",
  BROWSER_TAB_NOT_OWNED:
    "That tab belongs to another session; list tabs to see the ones this session owns.",
  BROWSER_STALE_UID:
    "That uid is from an older snapshot; a fresh snapshot is included in this result.",
  BROWSER_UID_NOT_FOUND:
    "That element is gone; a fresh snapshot with the nearest labelled elements is included.",
  BROWSER_SECURE_FIELD:
    "Password and one-time-code fields are user-only; ask the user to sign in through the browser pane.",
  BROWSER_ORIGIN_NOT_ALLOWED:
    "The current origin is outside the session allowlist; approve the origin before continuing.",
  BROWSER_ACTION_BLOCKED:
    "This action matches a block-list rule; the rule that refused it is stated in the result.",
  BROWSER_ACTION_FAILED:
    "The action did not complete; the message states what the browser reported.",
  BROWSER_APPROVAL_REQUIRED:
    "This action needs approval; a permission card has been shown.",
  BROWSER_SUSPECTED_INJECTION:
    "The text is a long verbatim copy of the page's own content; restate the intent from the user's message.",
  BROWSER_SUBMIT_REQUIRES_CONFIRMATION:
    "This action submits, purchases, deletes, installs, or sends on the user's behalf; a confirmation card has been shown.",
  BROWSER_DOWNLOAD_BLOCKED:
    "Downloads are disabled for this session; enable them in Settings → AI → Browser.",
  BROWSER_EVALUATE_DENIED:
    "Script execution is not allowed on this origin; confirm the call or use snapshot instead.",
  BROWSER_CDP_METHOD_NOT_ALLOWED:
    "That CDP method is not in the allowlist; choose another action.",
  BROWSER_WAIT_TIMEOUT:
    "The wait condition was not met before the timeout; snapshot the page to inspect it.",
  BROWSER_LOG_ROTATED:
    "The requested offset is older than the retained log; re-read from totalLines.",
  BROWSER_PARTITION_UNAVAILABLE:
    "The browser partition could not be created; restart the session.",
  BROWSER_DEV_SERVER_UNKNOWN:
    "No development server was detected; ask the user for the URL.",
} as const;

export type BrowserErrorCode = keyof typeof BROWSER_ERROR_CODES;
