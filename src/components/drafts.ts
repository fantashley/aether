import type { MatrixClient } from "matrix-js-sdk";
import type { Mention } from "../matrix/mentions";

// What was typed and not sent, kept (in memory only) while its message box
// isn't there: another room is open, or the app is starting its client again.

interface Draft {
  text: string;
  mentions: Mention[];
}
const drafts = new Map<string, Draft>();
const key = (client: MatrixClient, roomId: string, threadId?: string) => [client.getUserId(), client.getDeviceId?.(), roomId, threadId ?? ""].join("|");

export function keepDraft(client: MatrixClient, roomId: string, threadId: string | undefined, draft: Draft) {
  if (draft.text.trim()) drafts.set(key(client, roomId, threadId), draft);
}

/** The draft kept for a room (or thread), once. */
export function takeDraft(client: MatrixClient, roomId: string, threadId?: string): Draft | null {
  const k = key(client, roomId, threadId);
  const draft = drafts.get(k) ?? null;
  drafts.delete(k);
  return draft;
}

/** An edit under way, by the message edited. */
export const keepEdit = (client: MatrixClient, roomId: string, eventId: string, edit: Draft) => keepDraft(client, roomId, `edit ${eventId}`, edit);
export const takeEdit = (client: MatrixClient, roomId: string, eventId: string) => takeDraft(client, roomId, `edit ${eventId}`);

export const forgetDrafts = () => drafts.clear();
