import type Type from "typebox";
import * as Value from "typebox/value";
import { badRequest } from "./errors.js";

/** How many schema problems one message names before the rest are dropped. */
const MAX_REPORTED_ISSUES = 3;

/**
 * The relay accepts only what a shared schema declares (detailed design §2.4).
 * Extra fields, wrong types and out-of-range values are all one failure:
 * `RELAY_BAD_REQUEST`, whose message names the first few offending paths so a
 * client author can act on it without a second round trip.
 */
export function validate<T extends Type.TSchema>(schema: T, value: unknown, what: string): Type.Static<T> {
  if (Value.Check(schema, value)) return value;
  throw badRequest(describeFailure(schema, value, what));
}

function describeFailure(schema: Type.TSchema, value: unknown, what: string): string {
  const issues = Value.Errors(schema, value)
    .slice(0, MAX_REPORTED_ISSUES)
    .map((issue) => `${issue.instancePath === "" ? "the value" : issue.instancePath} ${issue.message}`);
  return issues.length === 0 ? `${what} does not match the schema` : `${what} does not match the schema: ${issues.join("; ")}`;
}
