// Polls (MSC3381, m.poll.*): reading a poll, counting its votes, voting
// and ending it. The SDK keeps a Poll model per poll it has seen in
// room.polls, gathering its responses and end event.
import {
  M_POLL_END,
  M_POLL_KIND_DISCLOSED,
  M_POLL_KIND_UNDISCLOSED,
  M_POLL_RESPONSE,
  M_POLL_START,
  EventStatus,
  MatrixEventEvent,
  PollEvent,
  type MatrixClient,
  type MatrixEvent,
  type Poll,
  type Room,
} from "matrix-js-sdk";
import { PollEndEvent } from "matrix-js-sdk/lib/extensible_events_v1/PollEndEvent";
import { PollResponseEvent } from "matrix-js-sdk/lib/extensible_events_v1/PollResponseEvent";
import { PollStartEvent } from "matrix-js-sdk/lib/extensible_events_v1/PollStartEvent";
import { useEffect, useState } from "react";

export interface PollInfo {
  question: string;
  answers: { id: string; text: string }[];
  /** Whether results show before it ends. */
  disclosed: boolean;
  maxSelections: number;
  start: PollStartEvent;
}

export const isPollStart = (event: MatrixEvent) => M_POLL_START.matches(event.getType());
export const isPollRelation = (event: MatrixEvent) => M_POLL_RESPONSE.matches(event.getType()) || M_POLL_END.matches(event.getType());

/** The poll a start event asks, or null if it's malformed. */
export function pollOf(event: MatrixEvent): PollInfo | null {
  if (!isPollStart(event)) return null;
  try {
    const start = new PollStartEvent({ type: event.getType(), content: event.getContent() as never });
    // The SDK takes text as it comes: it must really be text to be shown.
    if (typeof start.question.text !== "string") return null;
    const answers = start.answers.map((a) => ({ id: a.id as unknown, text: a.text as unknown }));
    if (answers.some((a) => typeof a.id !== "string" || !a.id || typeof a.text !== "string")) return null;
    // Answer IDs must be unique, or votes couldn't be told apart.
    if (!answers.length || new Set(answers.map((a) => a.id)).size !== answers.length) return null;
    return {
      question: start.question.text,
      answers: answers as { id: string; text: string }[],
      disclosed: M_POLL_KIND_DISCLOSED.matches(start.rawKind),
      maxSelections: Math.min(start.maxSelections, answers.length),
      start,
    };
  } catch {
    return null;
  }
}

export interface Tally {
  /** Votes for each answer, by its ID. */
  counts: Map<string, number>;
  /** How many people have a vote that counts. */
  voters: number;
  /** What `me` chose, if anything. */
  mine: string[];
}

/**
 * Counts a poll's votes: each person's latest response counts, and only if
 * it's valid for this poll (a vote for an unknown answer spoils it). Later
 * responses than the end don't reach here (the SDK filters them).
 */
export function tally(poll: PollInfo, responses: MatrixEvent[], me: string | null): Tally {
  const latest = new Map<string, MatrixEvent>();
  for (const e of responses) {
    const sender = e.getSender();
    if (!sender || e.isRedacted() || e.isDecryptionFailure()) continue;
    const prior = latest.get(sender);
    if (!prior || e.getTs() >= prior.getTs()) latest.set(sender, e);
  }
  const counts = new Map(poll.answers.map((a) => [a.id, 0]));
  let voters = 0;
  let mine: string[] = [];
  for (const [sender, e] of latest) {
    let answers: string[];
    try {
      const r = new PollResponseEvent({ type: e.getType(), content: e.getContent() as never });
      r.validateAgainst(poll.start);
      if (r.spoiled) continue;
      answers = [...new Set(r.answerIds)];
    } catch {
      continue;
    }
    voters += 1;
    for (const id of answers) counts.set(id, (counts.get(id) ?? 0) + 1);
    if (sender === me) mine = answers;
  }
  return { counts, voters, mine };
}

/** Votes (or changes a vote) in a poll; an empty choice withdraws it. */
export async function vote(client: MatrixClient, room: Room, pollId: string, answers: string[]): Promise<string> {
  const { type, content } = PollResponseEvent.from(answers, pollId).serialize();
  const { event_id } = await client.sendEvent(room.roomId, type as never, content as never);
  return event_id;
}

/** Ends a poll, with a closing line naming the winning answer(s). */
export async function endPoll(client: MatrixClient, room: Room, pollId: string, poll: PollInfo, counts: Map<string, number>): Promise<void> {
  const top = Math.max(0, ...counts.values());
  const winners = top > 0 ? poll.answers.filter((a) => counts.get(a.id) === top).map((a) => a.text) : [];
  const message = winners.length ? `The poll has ended. Top answer: ${winners.join(", ")}` : "The poll has ended. No votes were cast.";
  const { type, content } = PollEndEvent.from(pollId, message).serialize();
  await client.sendEvent(room.roomId, type as never, content as never);
}

/** Whether `userId` may end the poll: its author, or anyone who could delete it. */
export function canEnd(room: Room, start: MatrixEvent, userId: string | null): boolean {
  if (!userId) return false;
  return start.getSender() === userId || room.currentState.maySendRedactionForEvent(start, userId);
}

/** How far a poll's votes have loaded: only a complete count can end it or be called final. */
export type PollLoad = "loading" | "partial" | "complete" | "failed";

/** How long loading may take before a retry is offered. */
export const POLL_SLOW_MS = 15_000;

/**
 * A poll's live responses and whether it has ended, from the SDK's model.
 * If loading its votes fails, the SDK's model can't recover (it thinks it's
 * still fetching), so `retry` replaces it with a new one that loads afresh.
 */
export function usePollState(
  room: Room,
  start: MatrixEvent,
): { responses: MatrixEvent[]; ended: boolean; load: PollLoad; slow: boolean; retry(): void } {
  const id = start.getId();
  const [model, setModel] = useState<Poll | null>(() => (id ? room.polls.get(id) ?? null : null));
  const [, tick] = useState(0);
  const [responses, setResponses] = useState<MatrixEvent[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [slow, setSlow] = useState(false);
  const [attempt, setAttempt] = useState(0);

  // The SDK builds the model as poll events arrive; one it missed (from a page of history, say) is made here.
  useEffect(() => {
    if (!id) return;
    const found = () => room.polls.get(id) ?? null;
    if (attempt > 0) room.polls.delete(id);
    else if (found()) return setModel(found());
    setModel(null);
    const onNew = (poll: Poll) => {
      if (poll.pollId === id) setModel(poll);
    };
    room.on(PollEvent.New, onNew);
    void room.processPollEvents([start]).then(() => setModel(found()));
    return () => {
      room.off(PollEvent.New, onNew);
    };
  }, [room, start, id, attempt]);

  useEffect(() => {
    if (!model) return;
    let live = true;
    setResponses(null);
    setFailed(false);
    const read = (rel: { getRelations(): MatrixEvent[] } | null | undefined) => {
      if (!live) return;
      // No responses yet: another read's fetch is under way (it will report), or the model is stuck.
      if (!rel) return setFailed(!model.isFetchingResponses);
      setFailed(false);
      setResponses([...rel.getRelations()]);
    };
    const onEnd = () => live && tick((n) => n + 1);
    model.on(PollEvent.Responses, read);
    model.on(PollEvent.End, onEnd);
    model.getResponses().then(read, () => live && setFailed(true));
    return () => {
      live = false;
      model.off(PollEvent.Responses, read);
      model.off(PollEvent.End, onEnd);
    };
  }, [model]);

  const fetching = !model || responses === null || model.isFetchingResponses;
  // Later pages load in the background, and a failure there is never reported: offer a retry after a while.
  useEffect(() => {
    setSlow(false);
    if (!fetching || failed) return;
    const timer = setTimeout(() => setSlow(true), POLL_SLOW_MS);
    return () => clearTimeout(timer);
  }, [fetching, failed, model]);

  // A response being decrypted or redacted changes the count.
  useEffect(() => {
    if (!responses) return;
    const again = () => tick((n) => n + 1);
    for (const e of responses) {
      e.on(MatrixEventEvent.Decrypted, again);
      e.on(MatrixEventEvent.BeforeRedaction, again);
    }
    return () => {
      for (const e of responses) {
        e.off(MatrixEventEvent.Decrypted, again);
        e.off(MatrixEventEvent.BeforeRedaction, again);
      }
    };
  }, [responses]);

  const load: PollLoad = failed ? "failed" : responses === null || !model ? "loading" : model.isFetchingResponses ? "partial" : "complete";
  return { responses: responses ?? [], ended: !!model?.isEnded, load, slow, retry: () => setAttempt((n) => n + 1) };
}

/** The most answers a poll can have, as in Element. */
export const MAX_ANSWERS = 20;
export const MAX_QUESTION_LENGTH = 340;
export const MAX_ANSWER_LENGTH = 340;

/** A poll that can't be created as it stands, with why. */
export class PollError extends Error {}

/** What's wrong with a poll before it's sent, or null if nothing. Blank answers are left out. */
export function pollProblem(question: string, answers: string[]): string | null {
  if (!question.trim()) return "Enter a question.";
  const given = answers.map((a) => a.trim()).filter(Boolean);
  if (given.length < 2) return "Give at least two answers.";
  if (given.length > MAX_ANSWERS) return `Give at most ${MAX_ANSWERS} answers.`;
  if (new Set(given.map((a) => a.toLocaleLowerCase())).size !== given.length) return "Each answer must be different.";
  return null;
}

/**
 * Sends a poll (m.poll.start) to the room, or a thread in it. Blank answers
 * are left out. If sending fails, its local echo is taken back, so creating
 * it again leaves one poll, not a failed one beside it.
 */
export async function createPoll(client: MatrixClient, room: Room, question: string, answers: string[], disclosed: boolean, threadId?: string): Promise<string> {
  const problem = pollProblem(question, answers);
  if (problem) throw new PollError(problem);
  const given = answers.map((a) => a.trim()).filter(Boolean);
  const { type, content } = PollStartEvent.from(question.trim(), given, disclosed ? M_POLL_KIND_DISCLOSED : M_POLL_KIND_UNDISCLOSED, 1).serialize();
  const txnId = client.makeTxnId();
  try {
    const { event_id } = await client.sendEvent(room.roomId, threadId ?? null, type as never, content as never, txnId);
    return event_id;
  } catch (err) {
    const echo = (err as { event?: MatrixEvent }).event ?? room.getEventForTxnId(txnId);
    if (echo?.status === EventStatus.NOT_SENT) {
      try {
        client.cancelPendingEvent(echo);
      } catch {
        // Already gone.
      }
    }
    throw err;
  }
}
