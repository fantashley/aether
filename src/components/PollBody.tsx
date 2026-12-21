import { useState } from "react";
import type { MatrixEvent, Room } from "matrix-js-sdk";
import { useClient } from "../matrix/hooks";
import { canEnd, endPoll, pollOf, tally, usePollState, vote } from "../matrix/polls";

/** A poll in the timeline: its answers to vote on, and its results when they can be shown. */
export function PollBody({ room, event }: { room: Room; event: MatrixEvent }) {
  const poll = pollOf(event);
  if (!poll) return <p className="msg-muted">A poll that can't be shown</p>;
  return <LivePoll room={room} event={event} poll={poll} />;
}

function LivePoll({ room, event, poll }: { room: Room; event: MatrixEvent; poll: NonNullable<ReturnType<typeof pollOf>> }) {
  const client = useClient();
  const me = client.getUserId();
  const pollId = event.getId()!;
  const { responses, ended, load, slow, retry } = usePollState(room, event);
  const complete = load === "complete";
  const { counts, voters, mine: counted } = tally(poll, responses, me);
  // A vote we've sent, shown until it's among the poll's responses.
  const [pending, setPending] = useState<{ answers: string[]; eventId?: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [ending, setEnding] = useState(false);

  const arrived = pending?.eventId && responses.some((e) => e.getId() === pending.eventId);
  const mine = pending && !arrived ? pending.answers : counted;
  const sent = !!pending && !pending.eventId;
  const multiple = poll.maxSelections > 1;
  const showResults = ended || (poll.disclosed && mine.length > 0);
  const top = Math.max(0, ...counts.values());
  const pending_ = !!event.status;
  // Whether it has ended isn't known until its votes load.
  const failed = load === "failed";
  // Our vote, still on its way into the count.
  const voting = !!pending && !arrived;
  const endable = !ended && complete && !voting && canEnd(room, event, me) && !pending_;

  async function choose(id: string, on: boolean) {
    if (ended || failed || sent || pending_) return;
    let next = multiple ? (on ? [...mine, id] : mine.filter((a) => a !== id)) : [id];
    next = next.slice(0, poll.maxSelections);
    if (next.length === mine.length && next.every((a) => mine.includes(a))) return;
    setError(null);
    setPending({ answers: next });
    try {
      const eventId = await vote(client, room, pollId, next);
      setPending((p) => (p && p.answers === next ? { answers: next, eventId } : p));
    } catch (err) {
      setPending(null);
      setError(`Couldn't vote: ${(err as Error).message || "unknown error"}`);
    }
  }

  async function end() {
    if (ending || !endable) return;
    setEnding(true);
    setError(null);
    try {
      await endPoll(client, room, pollId, poll, counts);
      setConfirming(false);
    } catch (err) {
      setError(`Couldn't end the poll: ${(err as Error).message || "unknown error"}`);
    } finally {
      setEnding(false);
    }
  }

  const summary = failed
    ? "Couldn't load the votes."
    : !complete
      ? ended
        ? "Ended. Counting votes…"
        : "Loading votes…"
      : ended
        ? voters === 0
          ? "Ended. No votes were cast."
          : `Ended. Final result based on ${voters} ${voters === 1 ? "vote" : "votes"}.`
        : !poll.disclosed
        ? `${voters} ${voters === 1 ? "vote" : "votes"} cast. Results will show when the poll ends.`
        : mine.length
          ? `Based on ${voters} ${voters === 1 ? "vote" : "votes"}`
          : `${voters} ${voters === 1 ? "vote" : "votes"} cast. Vote to see the results.`;

  return (
    <div className="poll">
    <fieldset className="poll-choices" disabled={ended || failed || pending_}>
      <legend className="poll-question">{poll.question}</legend>
      {multiple && !ended && <p className="poll-hint">Choose up to {poll.maxSelections}.</p>}
      <div className="poll-answers">
        {poll.answers.map((a) => {
          const n = counts.get(a.id) ?? 0;
          const chosen = mine.includes(a.id);
          const winner = ended && top > 0 && n === top;
          const full = multiple && !chosen && mine.length >= poll.maxSelections;
          return (
            <label key={a.id} className={`poll-answer${chosen ? " chosen" : ""}${winner ? " winner" : ""}`}>
              <input
                type={multiple ? "checkbox" : "radio"}
                name={`poll-${pollId}`}
                checked={chosen}
                disabled={full || sent}
                onChange={(e) => void choose(a.id, e.target.checked)}
              />
              <span className="poll-answer-text">{a.text}</span>
              {showResults && complete && (
                <span className="poll-count">
                  {winner && <span className="visually-hidden">Top answer: </span>}
                  {n} {n === 1 ? "vote" : "votes"}
                </span>
              )}
              {showResults && complete && (
                <span className="poll-bar" aria-hidden="true">
                  <span style={{ width: `${voters ? Math.round((n / voters) * 100) : 0}%` }} />
                </span>
              )}
            </label>
          );
        })}
      </div>
    </fieldset>
      <p className="poll-summary">
        {summary}
        {(failed || (slow && !complete)) && (
          <>
            {" "}
            <button type="button" className="btn-link" onClick={retry}>
              Try again
            </button>
          </>
        )}
      </p>
      {endable && (
        <p className="poll-end">
          {confirming ? (
            <>
              End this poll? Nobody can vote after.{" "}
              <button type="button" className="btn btn-primary btn-sm" onClick={() => void end()} disabled={ending}>
                {ending ? "Ending…" : "End poll"}
              </button>{" "}
              <button type="button" className="btn btn-sm" onClick={() => setConfirming(false)} disabled={ending}>
                Cancel
              </button>
            </>
          ) : (
            <button type="button" className="btn-link" onClick={() => setConfirming(true)}>
              End poll
            </button>
          )}
        </p>
      )}
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
