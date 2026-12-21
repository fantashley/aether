import { ClientEvent, EventType, type MatrixClient } from "matrix-js-sdk";
import { useMemo } from "react";
import { useClientTick } from "./hooks";

const isIgnoreList = (event: unknown) => (event as { getType?(): string })?.getType?.() === EventType.IgnoredUserList;

/** The people you've ignored, kept current as your account data changes. */
export function useIgnoredUsers(client: MatrixClient): Set<string> {
  const tick = useClientTick(client, [ClientEvent.AccountData], isIgnoreList);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => new Set(client.getIgnoredUsers()), [client, tick]);
}

/** Whether you've ignored this person, kept current as your account data changes. */
export function useIgnored(client: MatrixClient, userId: string): boolean {
  useClientTick(client, [ClientEvent.AccountData], isIgnoreList);
  return client.isUserIgnored(userId);
}

/**
 * Ignore or stop ignoring a person, starting from your latest synced list,
 * so others on it stay as they are.
 */
export async function setIgnored(client: MatrixClient, userId: string, ignored: boolean): Promise<void> {
  const now = client.getIgnoredUsers();
  const next = ignored ? [...new Set([...now, userId])] : now.filter((u) => u !== userId);
  if (next.length === now.length && next.every((u, i) => u === now[i])) return;
  await client.setIgnoredUsers(next);
}
