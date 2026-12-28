import type { ZodError } from "zod";

/**
 * Human-readable description of the first zod issue, prefixed with its field
 * path ("a.b.0: message"). `pathPrefix` is prepended when the schema validated
 * a sub-value of the request body.
 */
export function describeFirstIssue(error: ZodError, pathPrefix: string[] = []): string {
  const issue = error.issues[0];
  const msg = issue?.message ?? "Invalid request";
  const path = [...pathPrefix, ...(issue?.path ?? [])].join(".");
  return path ? `${path}: ${msg}` : msg;
}
