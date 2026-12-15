import { NativeModules } from "react-native";

interface DecisionAuth {
  verify(attemptId: string): Promise<boolean>;
  cancel(attemptId: string): void;
}

let nextAttempt = 0;

/** The attempt ID scopes cancellation only. No result is saved or shared between actions. */
export async function verifyDecision(signal: AbortSignal): Promise<boolean> {
  const bridge: DecisionAuth | undefined = NativeModules.DecisionAuth;
  if (signal.aborted || typeof bridge?.verify !== "function" || typeof bridge.cancel !== "function") return false;
  const attemptId = String(++nextAttempt);
  const cancel = () => bridge.cancel(attemptId);
  signal.addEventListener("abort", cancel);
  try {
    const verified = await bridge.verify(attemptId);
    return !signal.aborted && verified === true;
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}
