import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MatrixEvent, type MatrixClient, type Room } from "matrix-js-sdk";
import { ClientContext } from "../matrix/hooks";
import { PlayableBody } from "./Message";

vi.mock("./PdfViewer", () => ({ PdfViewer: ({ name, source, onClose }: { name: string; source: string; onClose(): void }) => <button onClick={onClose}>{`reading ${name} from ${source}`}</button> }));
afterEach(cleanup);

function show(content: object) {
  const client = Object.assign(new EventEmitter(), { getUserId: () => "@me:hs", getAccountData: () => undefined }) as unknown as MatrixClient;
  const room = { roomId: "!r", getAccountData: () => undefined, currentState: { getStateEvents: () => null } } as unknown as Room;
  const event = new MatrixEvent({ type: "m.room.message", content: { msgtype: "m.file", url: "mxc://hs/f", ...content }, sender: "@a:hs", event_id: "$1", room_id: "!r", origin_server_ts: 1 });
  render(
    <ClientContext.Provider value={client}>
      <PlayableBody room={room} event={event} content={event.getContent()} />
    </ClientContext.Provider>,
  );
}
const opens = () => screen.queryByText(/^Open PDF/);

describe("a PDF in a message", () => {
  it("opens here, and can still be downloaded", async () => {
    show({ body: "report.pdf", info: { mimetype: "application/pdf", size: 2_097_152 } });
    expect(opens()?.textContent).toBe("Open PDF (2.0 MB)");
    expect(screen.getByRole("button", { name: "Download" })).toBeTruthy();
    fireEvent.click(opens()!);
    fireEvent.click(await screen.findByText("reading report.pdf from mxc://hs/f"));
    expect(screen.queryByText(/^reading/)).toBeNull();
  });

  it("goes by the name only when the type isn't known", () => {
    show({ body: "Report.PDF", info: { mimetype: "application/octet-stream" } });
    expect(opens()).toBeTruthy();
    cleanup();
    show({ body: "report.pdf", info: { mimetype: "text/html" } });
    expect(opens()).toBeNull();
  });

  it("is only offered for a file with an address", () => {
    show({ body: "report.pdf", url: undefined, info: { mimetype: "application/pdf" } });
    expect(opens()).toBeNull();
  });
});
