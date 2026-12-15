import { ControlCodeCreateRequestSchema, ControlCodeRedeemRequestSchema } from "@pi-harbor/shared/relay";
import { type RelayHandler, requireDevice } from "./context.js";
import type { RouteDefinition } from "./router.js";
import { validate } from "./validate.js";

export const CONTROL_CODE_ROUTES: readonly RouteDefinition<RelayHandler>[] = [
  {
    method: "POST",
    path: "/v1/control-codes",
    value(request, services) {
      const auth = requireDevice(services, request);
      const body = validate(ControlCodeCreateRequestSchema, request.body, "the control code request");
      return { status: 201, body: services.controlCodes.create(auth, body) };
    },
  },
  {
    method: "POST",
    path: "/v1/control-codes/redeem",
    value(request, services) {
      const auth = requireDevice(services, request, "active");
      const body = validate(ControlCodeRedeemRequestSchema, request.body, "the control code redemption");
      return { status: 200, body: services.controlCodes.redeem(auth, body.code) };
    },
  },
];
