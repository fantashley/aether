import { useContext } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MatrixEvent, type MatrixClient, type Room } from "matrix-js-sdk";
import { ClientContext } from "../matrix/hooks";
import { ReportContext, ReportHost } from "./ReportDialog";

const reportEvent = vi.fn();
const ignoreList = vi.fn();
const fetchRoomEvent = vi.fn();
let membership = "join";
const client = {
  reportEvent,
  fetchRoomEvent,
  http: { authedRequest: async () => ({ ignored_users: { "@other:hs": {} } }) },
  setAccountDataRaw: (_type: string, c: { ignored_users: object }) => ignoreList(Object.keys(c.ignored_users)),
  getUserId: () => "@me:hs",
  getDomain: () => "hs.example",
} as unknown as MatrixClient;
const room = { roomId: "!r", getMyMembership: () => membership } as unknown as Room;
const make = (id: string, type = "m.room.message") => new MatrixEvent({ type, content: { body: "x" }, sender: "@bob:hs", event_id: id, room_id: "!r" });
const redact = (e: MatrixEvent) => e.makeRedacted(new MatrixEvent({ type: "m.room.redaction", redacts: e.getId(), event_id: "$x" }), { getMember: () => null } as unknown as Room);

function Row({ event, shown }: { event: MatrixEvent; shown: MatrixEvent }) {
  const report = useContext(ReportContext)!;
  return <button onClick={(e) => report({ room, event, shown, shownId: shown.getId()!, name: "Bob", returnFocus: e.currentTarget })}>open</button>;
}
/** The dialog, opened from a row that can then go. */
function show(shown = make("$e"), event = shown) {
  const ui = (row: boolean) => (
    <ClientContext.Provider value={client}>
      <ReportHost>
        <button>elsewhere</button>
        {row && <Row event={event} shown={shown} />}
      </ReportHost>
    </ClientContext.Provider>
  );
  const { rerender } = render(ui(true));
  press("open");
  return { removeRow: () => rerender(ui(false)) };
}
const press = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
const text = () => screen.getByRole("dialog").textContent;

beforeEach(() => {
  membership = "join";
  reportEvent.mockReset().mockResolvedValue({});
  ignoreList.mockReset().mockResolvedValue({});
  fetchRoomEvent.mockReset().mockResolvedValue({});
});
afterEach(cleanup);

describe("reporting a message (#247)", () => {
  it("sends the report with the reason, once, and says so", async () => {
    show();
    expect(text()).toContain("This tells your homeserver, hs.example");
    fireEvent.change(screen.getByRole("textbox"), { target: { value: " spam " } });
    press("Report");
    press("Sending…");
    await screen.findByRole("heading", { name: "Reported" });
    expect(reportEvent).toHaveBeenCalledExactlyOnceWith("!r", "$e", -100, "spam");
    expect(ignoreList).not.toHaveBeenCalled();
  });

  it("reports the edit that was shown, not the message as first sent", async () => {
    show(make("$edit"), make("$e"));
    press("Report");
    await screen.findByRole("heading", { name: "Reported" });
    expect(reportEvent).toHaveBeenCalledWith("!r", "$edit", -100, "");
  });

  it("says that the server can't read it only if it's encrypted itself", () => {
    show();
    expect(text()).not.toContain("encrypted");
    cleanup();
    show(make("$e", "m.room.encrypted"));
    expect(text()).toContain("the server can't read it");
  });

  it("stays open with the reason if it couldn't be sent", async () => {
    reportEvent.mockRejectedValueOnce(new Error("offline"));
    show();
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "spam" } });
    press("Report");
    expect((await screen.findByRole("alert")).textContent).toContain("Couldn't send the report");
    expect((screen.getByRole("textbox") as HTMLInputElement).value).toBe("spam");
  });

  it("isn't sent once the message, or the edit shown, is deleted, or you're out of the room", async () => {
    const [event, edit] = [make("$e"), make("$edit")];
    show(edit, event);
    redact(edit);
    press("Report");
    expect((await screen.findByRole("alert")).textContent).toContain("deleted");
    cleanup();
    // Only the server may know of it, for an edit that came with its message.
    fetchRoomEvent.mockResolvedValueOnce({ unsigned: { redacted_because: {} } });
    show();
    press("Report");
    expect((await screen.findByRole("alert")).textContent).toContain("deleted");
    expect(fetchRoomEvent).toHaveBeenCalledExactlyOnceWith("!r", "$e");
    cleanup();
    show();
    fetchRoomEvent.mockRejectedValueOnce(Object.assign(new Error("none"), { errcode: "M_NOT_FOUND" }));
    press("Report");
    expect((await screen.findByRole("alert")).textContent).toContain("doesn't have this message");
    cleanup();
    show();
    // Out of it while the server was being asked.
    fetchRoomEvent.mockImplementationOnce(async () => ((membership = "leave"), {}));
    press("Report");
    expect((await screen.findByRole("alert")).textContent).toContain("no longer in this room");
    expect(reportEvent).not.toHaveBeenCalled();
  });

  it("offers to ignore the sender once it's sent, and stays though their message goes", async () => {
    const { removeRow } = show();
    press("Report");
    await screen.findByRole("heading", { name: "Reported" });
    ignoreList.mockRejectedValueOnce(new Error("offline"));
    press("Ignore Bob");
    expect((await screen.findByRole("alert")).textContent).toContain("Couldn't ignore Bob");
    press("Ignore Bob");
    removeRow();
    await screen.findByText("You won't see messages from Bob any more.");
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Close" }));
    expect(ignoreList).toHaveBeenLastCalledWith(["@other:hs", "@bob:hs"]);
    expect(reportEvent).toHaveBeenCalledTimes(1);
  });

  it("can be closed while waiting", async () => {
    reportEvent.mockReturnValue(new Promise(() => {}));
    show();
    press("Report");
    press("Close");
    expect(screen.queryByRole("dialog")).toBeNull();
    cleanup();
    reportEvent.mockResolvedValue({});
    ignoreList.mockReturnValue(new Promise(() => {}));
    show();
    press("Report");
    await screen.findByRole("heading", { name: "Reported" });
    press("Ignore Bob");
    press("Close");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("keeps focus while it's open, then gives it back; Escape closes nothing under it", () => {
    const under = vi.fn();
    document.addEventListener("keydown", under);
    show();
    const box = screen.getByRole("textbox");
    expect(document.activeElement).toBe(box);
    screen.getByRole("button", { name: "elsewhere" }).focus();
    expect(document.activeElement).toBe(box);
    fireEvent.keyDown(box, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Report" }));
    fireEvent.keyDown(document.activeElement!, { key: "Tab" });
    expect(document.activeElement).toBe(box);
    fireEvent.keyDown(box, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "open" }));
    expect(under.mock.calls.filter(([e]) => (e as KeyboardEvent).key === "Escape")).toEqual([]);
    document.removeEventListener("keydown", under);
  });
});
