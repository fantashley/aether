import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent as ReactKeyboardEvent } from "react";
import type { Room } from "matrix-js-sdk";
import { useClient } from "../matrix/hooks";
import { MAX_ANSWERS, MAX_ANSWER_LENGTH, MAX_QUESTION_LENGTH, PollError, createPoll, pollProblem } from "../matrix/polls";

/** Ask a question with answers to choose from, as Element's "Create poll". */
export function CreatePollDialog({ room, threadId, onClose }: { room: Room; threadId?: string; onClose(): void }) {
  const client = useClient();
  const [question, setQuestion] = useState("");
  const [answers, setAnswers] = useState(["", ""]);
  const [disclosed, setDisclosed] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Whether to point out what's missing: only once they've tried to create it.
  const [tried, setTried] = useState(false);
  const focusAnswer = useRef<number | null>(null);
  const list = useRef<HTMLOListElement>(null);
  const kindName = useId();

  // Escape closes the dialog and nothing under it (a thread, say): handled
  // here first when focus is inside, and on the page otherwise.
  function onDialogKey(e: ReactKeyboardEvent) {
    if (e.key !== "Escape") return;
    e.preventDefault();
    e.stopPropagation();
    if (!busy) onClose();
  }
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      e.preventDefault();
      if (!busy) onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose, busy]);

  // After adding or removing an answer, put the cursor where it makes sense.
  useEffect(() => {
    if (focusAnswer.current === null) return;
    list.current?.querySelectorAll<HTMLInputElement>("input")[focusAnswer.current]?.focus();
    focusAnswer.current = null;
  });

  const problem = pollProblem(question, answers);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setTried(true);
    if (problem || busy) return;
    setBusy(true);
    setError(null);
    try {
      await createPoll(client, room, question, answers, disclosed, threadId);
      onClose();
    } catch (err) {
      setError(err instanceof PollError ? err.message : `Couldn't create the poll: ${(err as Error).message || "unknown error"}`);
      setBusy(false);
    }
  }

  return (
    <div className="dialog-backdrop" role="dialog" aria-modal="true" aria-labelledby={`${kindName}-title`} onKeyDown={onDialogKey}>
      <form className="dialog dialog-form poll-create" onSubmit={(e) => void submit(e)}>
        <h2 id={`${kindName}-title`}>Create a poll</h2>
        <label>
          Question
          <input value={question} onChange={(e) => setQuestion(e.target.value)} maxLength={MAX_QUESTION_LENGTH} autoFocus disabled={busy} />
        </label>
        <fieldset className="poll-create-answers">
          <legend>Answers</legend>
          <ol ref={list}>
            {answers.map((a, i) => (
              <li key={i}>
                <input
                  value={a}
                  aria-label={`Answer ${i + 1}`}
                  maxLength={MAX_ANSWER_LENGTH}
                  disabled={busy}
                  onChange={(e) => setAnswers(answers.map((x, j) => (j === i ? e.target.value : x)))}
                  onKeyDown={(e) => {
                    // Enter in the last answer adds another, as a list would.
                    if (e.key === "Enter" && i === answers.length - 1 && answers.length < MAX_ANSWERS && a.trim()) {
                      e.preventDefault();
                      focusAnswer.current = answers.length;
                      setAnswers([...answers, ""]);
                    }
                  }}
                />
                {answers.length > 2 && (
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label={`Remove answer ${i + 1}`}
                    disabled={busy}
                    onClick={() => {
                      focusAnswer.current = Math.min(i, answers.length - 2);
                      setAnswers(answers.filter((_, j) => j !== i));
                    }}
                  >
                    <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden><path d="M6 6l12 12M18 6L6 18" stroke="currentColor" strokeWidth="2" strokeLinecap="round"/></svg>
                  </button>
                )}
              </li>
            ))}
          </ol>
          {answers.length < MAX_ANSWERS && (
            <button
              type="button"
              className="btn-link"
              disabled={busy}
              onClick={() => {
                focusAnswer.current = answers.length;
                setAnswers([...answers, ""]);
              }}
            >
              Add an answer
            </button>
          )}
        </fieldset>
        <fieldset className="poll-create-kind">
          <legend>Results</legend>
          <label className="dialog-check">
            <input type="radio" name={kindName} checked={disclosed} onChange={() => setDisclosed(true)} disabled={busy} />
            <span>Open: everyone sees results as people vote</span>
          </label>
          <label className="dialog-check">
            <input type="radio" name={kindName} checked={!disclosed} onChange={() => setDisclosed(false)} disabled={busy} />
            <span>Closed: results show once the poll ends</span>
          </label>
        </fieldset>
        {((tried && problem) || error) && (
          <p className="form-error" role="alert">
            {error ?? problem}
          </p>
        )}
        <div className="dialog-actions">
          <button type="button" className="btn" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button type="submit" className="btn btn-primary" disabled={busy}>
            {busy ? "Creating…" : "Create poll"}
          </button>
        </div>
      </form>
    </div>
  );
}
