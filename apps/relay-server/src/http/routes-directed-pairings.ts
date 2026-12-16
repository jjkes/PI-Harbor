import {
  DirectedPairingAuthorizeRequestSchema,
  DirectedPairingCreateRequestSchema,
  DirectedPairingRespondRequestSchema,
  DirectedPairingResultRequestSchema,
} from "@pi-harbor/shared/relay";
import { type RelayHandler, type RelayRequest, type RelayResponse, type RelayServices, requireDevice } from "./context.js";
import type { RouteDefinition } from "./router.js";
import { validate } from "./validate.js";

/**
 * Directed pairing and the capability probe (account and devices design
 * 2026-12-15 §§5-6). The account, the caller and both identities come from the
 * access token and the relay's own rows; a body names a peer and nothing else.
 * `GET /v1/devices` is untouched: a pending device still sees only itself.
 */
export const DIRECTED_PAIRING_ROUTES: readonly RouteDefinition<RelayHandler>[] = [
  { method: "GET", path: "/v1/account/capabilities", value: capabilities },
  { method: "POST", path: "/v1/directed-pairings", value: create },
  { method: "GET", path: "/v1/directed-pairings", value: list },
  { method: "POST", path: "/v1/directed-pairings/{id}/respond", value: respond },
  { method: "POST", path: "/v1/directed-pairings/{id}/authorize", value: authorize },
  { method: "POST", path: "/v1/directed-pairings/{id}/result", value: result },
];

/** Unauthenticated on purpose: a client probes before anyone signs in. */
function capabilities(request: RelayRequest, services: RelayServices): RelayResponse {
  services.limiter.checkUnauthenticated(request.clientIp);
  return { status: 200, body: { directedPairing: true, passwordReset: true } };
}

async function create(request: RelayRequest, services: RelayServices): Promise<RelayResponse> {
  const auth = await requireDevice(services, request);
  const body = validate(DirectedPairingCreateRequestSchema, request.body, "the directed pairing request");
  return { status: 201, body: await services.directedPairings.create(auth, body) };
}

async function list(request: RelayRequest, services: RelayServices): Promise<RelayResponse> {
  const auth = await requireDevice(services, request);
  return { status: 200, body: { requests: services.directedPairings.list(auth) } };
}

async function respond(request: RelayRequest, services: RelayServices): Promise<RelayResponse> {
  const auth = await requireDevice(services, request);
  const body = validate(DirectedPairingRespondRequestSchema, request.body, "the directed pairing response");
  return { status: 200, body: await services.directedPairings.respond(auth, request.params.id ?? "", body.action) };
}

/** Only a device the chain has admitted may consume a code. */
async function authorize(request: RelayRequest, services: RelayServices): Promise<RelayResponse> {
  const auth = await requireDevice(services, request, "active");
  const body = validate(DirectedPairingAuthorizeRequestSchema, request.body, "the directed pairing authorization");
  return {
    status: 200,
    body: await services.directedPairings.authorize(auth, request.params.id ?? "", body.code),
  };
}

async function result(request: RelayRequest, services: RelayServices): Promise<RelayResponse> {
  const auth = await requireDevice(services, request, "active");
  const body = validate(DirectedPairingResultRequestSchema, request.body, "the directed pairing result");
  return { status: 200, body: services.directedPairings.report(auth, request.params.id ?? "", body.outcome) };
}
