/**
 * A segment-exact router (detailed design §2.4). Paths are compared segment by
 * segment, so `/v1/info/` and `/v1/info` are different paths and a route is
 * never reached by a prefix. A `{name}` segment captures one non-empty segment;
 * a trailing `{name*}` captures one or more, joined with `/` — the vault object
 * API is the only user of that, because §2.9 lets an object path hold slashes.
 * No dependencies, no regexp compilation at request time, no middleware chain.
 */

export type HttpMethod = "GET" | "POST" | "PATCH" | "PUT" | "DELETE";

export interface RouteParams {
  readonly [name: string]: string;
}

export interface RouteMatch<T> {
  readonly value: T;
  readonly params: RouteParams;
}

export interface RouteDefinition<T> {
  readonly method: HttpMethod;
  /** `/v1/ledger`, `/v1/devices/{deviceId}`; a leading `/` is required. */
  readonly path: string;
  readonly value: T;
}

export interface Router<T> {
  /** The route for this method and path, or `null` when nothing matches. */
  match(method: string, pathname: string): RouteMatch<T> | null;
}

interface CompiledRoute<T> {
  readonly method: string;
  /** The fixed segments; with a wildcard this excludes the trailing `{name*}`. */
  readonly segments: readonly string[];
  /** The name of a trailing `{name*}`, or `null`. */
  readonly wildcard: string | null;
  readonly value: T;
}

export function createRouter<T>(routes: readonly RouteDefinition<T>[]): Router<T> {
  const compiled: CompiledRoute<T>[] = routes.map((route) => {
    if (!route.path.startsWith("/")) throw new TypeError(`a route path starts with "/": ${route.path}`);
    const segments = splitPath(route.path) ?? [];
    const last = segments.at(-1) ?? "";
    const wildcard = last.startsWith("{") && last.endsWith("*}") ? last.slice(1, -2) : null;
    return {
      method: route.method,
      segments: wildcard === null ? segments : segments.slice(0, -1),
      wildcard,
      value: route.value,
    };
  });
  return {
    match(method, pathname) {
      const requested = splitPath(pathname);
      if (requested === null) return null;
      for (const route of compiled) {
        if (route.method !== method) continue;
        if (route.wildcard === null) {
          if (route.segments.length !== requested.length) continue;
          const params = matchSegments(route.segments, requested);
          if (params !== null) return { value: route.value, params };
          continue;
        }
        if (requested.length <= route.segments.length) continue;
        const params = matchSegments(route.segments, requested.slice(0, route.segments.length));
        if (params === null) continue;
        return {
          value: route.value,
          params: { ...params, [route.wildcard]: requested.slice(route.segments.length).join("/") },
        };
      }
      return null;
    },
  };
}

/** `null` for a path that is not absolute or holds an undecodable escape. */
function splitPath(pathname: string): string[] | null {
  if (!pathname.startsWith("/")) return null;
  if (pathname === "/") return [];
  const segments: string[] = [];
  for (const raw of pathname.slice(1).split("/")) {
    try {
      segments.push(decodeURIComponent(raw));
    } catch {
      return null;
    }
  }
  return segments;
}

function matchSegments(pattern: readonly string[], requested: readonly string[]): RouteParams | null {
  const params: Record<string, string> = {};
  for (let index = 0; index < pattern.length; index += 1) {
    const expected = pattern[index]!;
    const actual = requested[index]!;
    if (expected.startsWith("{") && expected.endsWith("}")) {
      if (actual === "") return null;
      params[expected.slice(1, -1)] = actual;
      continue;
    }
    if (expected !== actual) return null;
  }
  return params;
}
