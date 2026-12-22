import { Method, type MatrixClient } from "matrix-js-sdk";

/**
 * Your account data of a type as the server has it now ({} if there's none),
 * to change from: what sync has brought may be behind, and each write
 * replaces the whole of it. (The SDK's own getter answers from sync.)
 */
export async function accountDataOnServer(client: MatrixClient, type: string, timeoutMs?: number): Promise<Record<string, unknown>> {
  try {
    const path = `/user/${encodeURIComponent(client.getUserId()!)}/account_data/${encodeURIComponent(type)}`;
    const data = await client.http.authedRequest<unknown>(Method.Get, path, undefined, undefined, { localTimeoutMs: timeoutMs });
    return data && typeof data === "object" && !Array.isArray(data) ? (data as Record<string, unknown>) : {};
  } catch (err) {
    if ((err as { errcode?: string }).errcode === "M_NOT_FOUND") return {};
    throw err;
  }
}
