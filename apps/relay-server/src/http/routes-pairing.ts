/*
 * The pairing endpoints of detailed design §2.7.
 *
 * The relay carries three messages and enforces the rules it can see; every
 * cryptographic check (`mac1`, `mac2`, the fingerprint) belongs to the clients
 * (§3.8). A device that is still `pending` may join, because joining is what
 * turns it into a trusted device; creating and accepting require an active one.
 */
import {
  PairingAcceptRequestSchema,
  PairingCreateRequestSchema,
  PairingIdSchema,
  PairingJoinRequestSchema,
} from "@pi-harbor/shared/relay";
import type { RelayHandler, RelayRequest, RelayResponse, RelayServices } from "./context.js";
import { requireDevice } from "./context.js";
import type { RouteDefinition } from "./router.js";
import { validate } from "./validate.js";

export const PAIRING_ROUTES: readonly RouteDefinition<RelayHandler>[] = [
  { method: "POST", path: "/v1/pairings", value: createMailbox },
  { method: "POST", path: "/v1/pairings/{pairingId}/join", value: joinMailbox },
  { method: "POST", path: "/v1/pairings/{pairingId}/accept", value: acceptMailbox },
  { method: "GET", path: "/v1/pairings/{pairingId}", value: readMailbox },
  { method: "DELETE", path: "/v1/pairings/{pairingId}", value: deleteMailbox },
];

/** A path id is a fixed-width token; anything else cannot be a mailbox. */
function pairingIdOf(request: RelayRequest): string {
  return validate(PairingIdSchema, request.params.pairingId, "the pairing id");
}

/**
 * `201` on creation, so a client can tell "opened now" from "already open" —
 * the latter is a `409 PAIRING_EXPIRED` from the mailbox.
 */
async function createMailbox(request: RelayRequest, services: RelayServices): Promise<RelayResponse> {
  const auth = await requireDevice(services, request, "active");
  const body = validate(PairingCreateRequestSchema, request.body, "the pairing request");
  return { status: 201, body: await services.pairings.create(auth, body.pairingId) };
}

/**
 * The joining device is `pending` by definition; `requireDevice(..., "any")`
 * accepts it as long as its token is valid, and the mailbox answers 404 for
 * every state that is not `created`.
 */
async function joinMailbox(request: RelayRequest, services: RelayServices): Promise<RelayResponse> {
  const auth = await requireDevice(services, request, "any");
  const body = validate(PairingJoinRequestSchema, request.body, "the pairing join");
  return { status: 200, body: await services.pairings.join(auth, pairingIdOf(request), body) };
}

async function acceptMailbox(request: RelayRequest, services: RelayServices): Promise<RelayResponse> {
  const auth = await requireDevice(services, request, "active");
  const body = validate(PairingAcceptRequestSchema, request.body, "the pairing accept");
  return { status: 200, body: await services.pairings.accept(auth, pairingIdOf(request), body) };
}

async function readMailbox(request: RelayRequest, services: RelayServices): Promise<RelayResponse> {
  const auth = await requireDevice(services, request, "any");
  return { status: 200, body: await services.pairings.read(auth, pairingIdOf(request)) };
}

async function deleteMailbox(request: RelayRequest, services: RelayServices): Promise<RelayResponse> {
  const auth = await requireDevice(services, request, "active");
  return { status: 200, body: await services.pairings.close(auth, pairingIdOf(request)) };
}
