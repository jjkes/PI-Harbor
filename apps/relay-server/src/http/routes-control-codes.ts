import { ControlCodeCreateRequestSchema, ControlCodeRedeemRequestSchema } from "@pi-harbor/shared/relay";
import { type RelayHandler, requireDevice } from "./context.js";
import type { RouteDefinition } from "./router.js";
import { validate } from "./validate.js";

export const CONTROL_CODE_ROUTES: readonly RouteDefinition<RelayHandler>[] = [
  {
    method: "POST",
    path: "/v1/control-codes",
    async value(request, services) {
      const auth = await requireDevice(services, request);
      const body = validate(ControlCodeCreateRequestSchema, request.body, "the control code request");
      return { status: 201, body: await services.controlCodes.create(auth, body) };
    },
  },
  {
    method: "POST",
    path: "/v1/control-codes/redeem",
    async value(request, services) {
      const auth = await requireDevice(services, request, "active");
      const body = validate(ControlCodeRedeemRequestSchema, request.body, "the control code redemption");
      return { status: 200, body: await services.controlCodes.redeem(auth, body.code) };
    },
  },
];
