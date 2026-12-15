import { RACP_DEFAULT_POLICY, RacpPolicySchema, type RacpPolicy } from "@pi-harbor/shared";
import * as Value from "typebox/value";

type PolicyListener = (next: Readonly<RacpPolicy>, prev: Readonly<RacpPolicy>) => void;

export interface RacpPolicyStore {
  get(): Readonly<RacpPolicy>;
  update(patch: Partial<RacpPolicy>): void;
  subscribe(listener: PolicyListener): () => void;
}

function snapshot(policy: RacpPolicy): Readonly<RacpPolicy> {
  if (!Value.Check(RacpPolicySchema, policy)) throw new TypeError("Invalid RACP policy");
  return Object.freeze(policy);
}

export function createPolicyStore(initial?: Partial<RacpPolicy>): RacpPolicyStore {
  let current = snapshot({ ...RACP_DEFAULT_POLICY, ...initial });
  const listeners = new Set<PolicyListener>();
  return {
    get: () => current,
    update(patch) {
      const prev = current;
      const next = snapshot({ ...prev, ...patch });
      if (Value.Equal(prev, next)) return;
      current = next;
      for (const listener of [...listeners]) listener(next, prev);
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}
