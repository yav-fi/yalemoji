export function logLookupFailure(operation: string, error: unknown) {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  let reason = "failed";
  switch (code) {
    case 10:
    case "ABORTED":
    case "aborted":
      reason = "Firestore contention";
      break;
    case 4:
    case "DEADLINE_EXCEEDED":
    case "deadline-exceeded":
    case "ETIMEDOUT":
      reason = "Firestore timeout";
      break;
  }
  console.error(`${operation}: ${reason}`);
}
