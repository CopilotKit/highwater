import { ApiError, unexpectedShape } from "../http.ts";
import type { VendorClient } from "./client.ts";

/**
 * GraphQL over the shared vendor client (retries, auth headers, safe errors): one POST per query. A response with
 * `errors` is a failed read, never "no rows": the first error's message (the vendor's text, e.g. "Not Authorized",
 * cut to 120 characters, never the query or a variable) goes into the ApiError, with the operation name as its path.
 * A 200 without `data` is a changed API.
 */
export async function graphql<T>(client: VendorClient, path: string, operation: string, query: string, variables: Record<string, unknown> = {}): Promise<T> {
  const body = await client.post(path, JSON.stringify({ query, variables }), { headers: { "Content-Type": "application/json" }, path: `${path} ${operation}` });
  if (body == null || typeof body !== "object") throw unexpectedShape(client.source, `${path} ${operation}`);
  const { data, errors } = body as { data?: unknown; errors?: { message?: unknown }[] };
  if (Array.isArray(errors) && errors.length > 0) {
    const msg = typeof errors[0]?.message === "string" ? errors[0].message.slice(0, 120) : "GraphQL error";
    throw new ApiError(client.source, `${path} ${operation}`, 200, msg);
  }
  if (data == null || typeof data !== "object") throw unexpectedShape(client.source, `${path} ${operation}`);
  return data as T;
}
