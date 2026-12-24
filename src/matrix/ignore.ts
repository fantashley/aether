import { ClientEvent, EventType, type MatrixClient } from "matrix-js-sdk";
import { useMemo } from "react";
import { accountDataOnServer } from "./accountData";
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

// Changes to the list, one after another.
const queues = new WeakMap<MatrixClient, Promise<void>>();
/** How long to wait for a change before saying it failed, or isn't confirmed. */
export const IGNORE_WAIT_MS = 10_000;

/** The change was sent, but the server hasn't answered: it may still go through. */
export class Unconfirmed extends Error {
  constructor() {
    super("The server hasn't confirmed it yet.");
  }
}

/**
 * Ignore or stop ignoring a person. Each change starts from the server's list
 * as it is then, and they go one at a time, so quick changes to several
 * people, and those from other devices, all stay. Done once the server has
 * it, without waiting for a sync to bring it back.
 *
 * It fails if that takes too long. A change not sent by then never is; one
 * that was is Unconfirmed, and still holds up the next until it's answered,
 * as a server may finish it late, and it replaces the whole list.
 */
export function setIgnored(client: MatrixClient, userId: string, ignored: boolean): Promise<void> {
  let late = false;
  let sent = false;
  const run = async () => {
    if (late) return;
    const data = await accountDataOnServer(client, EventType.IgnoredUserList, IGNORE_WAIT_MS);
    const users = { ...(data.ignored_users as Record<string, Record<string, never>> | undefined) };
    if (late || userId in users === ignored) return;
    if (ignored) users[userId] = {};
    else delete users[userId];
    sent = true;
    await client.setAccountDataRaw(EventType.IgnoredUserList, { ...data, ignored_users: users });
  };
  const done = (queues.get(client) ?? Promise.resolve()).then(run);
  queues.set(client, done.catch(() => {}));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      late = true;
      reject(sent ? new Unconfirmed() : new Error("The server took too long."));
    }, IGNORE_WAIT_MS);
    done.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}
