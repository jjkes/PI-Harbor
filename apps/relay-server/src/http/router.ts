/**
 * An exact-match router (detailed design §2.4). Paths are compared segment by
 * segment, so `/v1/info/` and `/v1/info` are different paths and a route is
 * never reached by a prefix. A `{name}` segment captures one non-empty
 * segment; nothing else is dynamic. No dependencies, no regexp compilation at
 * request time, no middleware chain.
 */

export type HttpMethod = "GET" | "POST" | "PATCH" | "DELETE";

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
  readonly segments: readonly string[];
  readonly value: T;
}

export function createRouter<T>(routes: readonly RouteDefinition<T>[]): Router<T> {
  const compiled: CompiledRoute<T>[] = routes.map((route) => {
    if (!route.path.startsWith("/")) throw new TypeError(`a route path starts with "/": ${route.path}`);
    return { method: route.method, segments: splitPath(route.path) ?? [], value: route.value };
  });
  return {
    match(method, pathname) {
      const requested = splitPath(pathname);
      if (requested === null) return null;
      for (const route of compiled) {
        if (route.method !== method || route.segments.length !== requested.length) continue;
        const params = matchSegments(route.segments, requested);
        if (params !== null) return { value: route.value, params };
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
