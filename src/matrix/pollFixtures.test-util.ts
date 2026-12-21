// Poll events for tests.
import { MatrixEvent } from "matrix-js-sdk";

export function pollStart(opts: { id?: string; kind?: string; max?: number; answers?: unknown; question?: unknown; type?: string; sender?: string } = {}) {
  const ns = opts.type === "org.matrix.msc3381.poll.start" ? "org.matrix.msc3381.poll.start" : "m.poll.start";
  return new MatrixEvent({
    type: opts.type ?? "m.poll.start",
    event_id: opts.id ?? "$poll",
    room_id: "!r",
    sender: opts.sender ?? "@author:hs",
    origin_server_ts: 1,
    content: {
      "org.matrix.msc1767.text": "Lunch?\n1. Tacos\n2. Pho",
      [ns]: {
        question: opts.question ?? { "org.matrix.msc1767.text": "Lunch?" },
        kind: opts.kind ?? "org.matrix.msc3381.poll.disclosed",
        max_selections: opts.max ?? 1,
        answers: opts.answers ?? [
          { id: "a", "org.matrix.msc1767.text": "Tacos" },
          { id: "b", "org.matrix.msc1767.text": "Pho" },
          { id: "c", "org.matrix.msc1767.text": "Salad" },
        ],
      },
    },
  });
}

let n = 0;
export function response(sender: string, answers: unknown, ts: number, pollId = "$poll") {
  return new MatrixEvent({
    type: "org.matrix.msc3381.poll.response",
    event_id: `$r${++n}`,
    room_id: "!r",
    sender,
    origin_server_ts: ts,
    content: { "m.relates_to": { rel_type: "m.reference", event_id: pollId }, "org.matrix.msc3381.poll.response": { answers } },
  });
}
