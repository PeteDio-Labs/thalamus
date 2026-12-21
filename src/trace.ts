// Trace ids (PET-1081). A caller sends `x-trace-id`: the alert ref, or the id of the request that
// caused the call. The gateway writes it to the audit record, so one id finds every hop in Loki.
// The id is logged and echoed, never used for auth, and a malformed one is dropped, not refused.
const TRACE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

export function traceFrom(req: Request): string | undefined {
  const v = req.headers.get("x-trace-id")?.trim();
  return v && TRACE.test(v) ? v : undefined;
}

/** Headers for a reply: the trace id the call was recorded under, when it has one. */
export function traceHeaders(traceId: string | undefined): HeadersInit {
  return traceId ? { "x-trace-id": traceId } : {};
}
