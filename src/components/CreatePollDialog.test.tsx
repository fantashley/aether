import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { MatrixClient, Room } from "matrix-js-sdk";
import { ClientContext } from "../matrix/hooks";
import { CreatePollDialog } from "./CreatePollDialog";

afterEach(cleanup);

function show(sendEvent = vi.fn(async (..._a: unknown[]) => ({ event_id: "$p" })), threadId?: string) {
  const client = { sendEvent, makeTxnId: () => "txn", cancelPendingEvent: vi.fn() } as unknown as MatrixClient;
  const onClose = vi.fn();
  // Inside something that also closes on Escape, as a thread panel does.
  const parentKey = vi.fn();
  render(
    <ClientContext.Provider value={client}>
      <div onKeyDown={(e) => e.key === "Escape" && !e.defaultPrevented && parentKey()}>
        <CreatePollDialog room={{ roomId: "!r", getEventForTxnId: () => undefined } as unknown as Room} threadId={threadId} onClose={onClose} />
      </div>
    </ClientContext.Provider>,
  );
  return { sendEvent, onClose, parentKey };
}

const q = () => screen.getByRole("textbox", { name: "Question" });
const answer = (n: number) => screen.getByRole("textbox", { name: `Answer ${n}` });
const type = (el: HTMLElement, value: string) => fireEvent.change(el, { target: { value } });
const settle = () => act(async () => {});

describe("creating a poll", () => {
  it("starts with a question and two answers, focused on the question", () => {
    show();
    expect(document.activeElement).toBe(q());
    expect(screen.getAllByRole("textbox", { name: /^Answer/ })).toHaveLength(2);
    expect(screen.queryByRole("button", { name: /Remove answer/ })).toBeNull();
  });

  it("adds answers by button or Enter in the last one, focusing the new one, and removes them", () => {
    show();
    fireEvent.click(screen.getByRole("button", { name: "Add an answer" }));
    expect(document.activeElement).toBe(answer(3));
    type(answer(3), "Ramen");
    fireEvent.keyDown(answer(3), { key: "Enter" });
    expect(document.activeElement).toBe(answer(4));
    // Enter in an empty last answer doesn't add another.
    fireEvent.keyDown(answer(4), { key: "Enter" });
    expect(screen.getAllByRole("textbox", { name: /^Answer/ })).toHaveLength(4);
    fireEvent.click(screen.getByRole("button", { name: "Remove answer 4" }));
    expect(screen.getAllByRole("textbox", { name: /^Answer/ })).toHaveLength(3);
    expect((answer(3) as HTMLInputElement).value).toBe("Ramen");
  });

  it("stops offering more at twenty answers", () => {
    show();
    for (let i = 0; i < 18; i++) fireEvent.click(screen.getByRole("button", { name: "Add an answer" }));
    expect(screen.getAllByRole("textbox", { name: /^Answer/ })).toHaveLength(20);
    expect(screen.queryByRole("button", { name: "Add an answer" })).toBeNull();
  });

  it("says what's missing only once you try, and sends nothing", async () => {
    const { sendEvent } = show();
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Create poll" }));
    await settle();
    expect(screen.getByRole("alert").textContent).toBe("Enter a question.");
    expect(sendEvent).not.toHaveBeenCalled();
  });

  it("sends a closed poll when chosen, in the thread it's in, then closes", async () => {
    const { sendEvent, onClose } = show(undefined, "$root");
    type(q(), "Lunch?");
    type(answer(1), "Tacos");
    type(answer(2), "Ramen");
    fireEvent.click(screen.getByRole("radio", { name: /Closed/ }));
    fireEvent.click(screen.getByRole("button", { name: "Create poll" }));
    await settle();
    expect(sendEvent).toHaveBeenCalledTimes(1);
    const [, threadId, , content] = sendEvent.mock.calls[0] as [string, string, string, Record<string, { kind: string }>];
    expect(threadId).toBe("$root");
    expect(JSON.stringify(content)).toContain("undisclosed");
    expect(onClose).toHaveBeenCalled();
  });

  it("keeps everything when sending fails, and says why", async () => {
    const { onClose } = show(vi.fn(async () => Promise.reject(new Error("Server busy"))));
    type(q(), "Lunch?");
    type(answer(1), "Tacos");
    type(answer(2), "Ramen");
    fireEvent.click(screen.getByRole("button", { name: "Create poll" }));
    await settle();
    expect(screen.getByRole("alert").textContent).toContain("Server busy");
    expect((q() as HTMLInputElement).value).toBe("Lunch?");
    expect(onClose).not.toHaveBeenCalled();
  });

  it("closes on Escape or Cancel", () => {
    const { onClose } = show();
    fireEvent.keyDown(document, { key: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("keeps Escape from inside it to itself: what's under it (a thread) stays open, and it closes once", () => {
    const { onClose, parentKey } = show();
    fireEvent.keyDown(q(), { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(parentKey).not.toHaveBeenCalled();
  });
});
