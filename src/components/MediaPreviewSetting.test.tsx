import { EventEmitter } from "events";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { MatrixClient } from "matrix-js-sdk";
import { afterEach, expect, it, vi } from "vitest";
import { ClientContext } from "../matrix/hooks";
import { MediaPreviewSetting } from "./MediaPreviewSetting";

afterEach(cleanup);

function show(save: () => Promise<object>) {
  const client = Object.assign(new EventEmitter(), {
    getUserId: () => "@me:hs",
    getAccountData: () => undefined,
    http: { authedRequest: async () => ({}) },
    setAccountDataRaw: vi.fn(save),
  });
  render(
    <ClientContext.Provider value={client as unknown as MatrixClient}>
      <MediaPreviewSetting />
    </ClientContext.Provider>,
  );
  return client;
}
const choose = async (value: string) => {
  fireEvent.change(screen.getByRole("combobox"), { target: { value } });
  await act(async () => {});
};

it("saves what you choose, and shows it before sync brings it back", async () => {
  const client = show(async () => ({}));
  await choose("private");
  expect(client.setAccountDataRaw).toHaveBeenCalledWith("m.media_preview_config", expect.objectContaining({ media_previews: "private" }));
  expect((screen.getByRole("combobox") as HTMLSelectElement).value).toBe("private");
});

it("goes back to what's saved, and says so, when saving fails", async () => {
  show(async () => Promise.reject(new Error("offline")));
  await choose("off");
  expect((screen.getByRole("combobox") as HTMLSelectElement).value).toBe("on");
  expect(screen.getByRole("alert").textContent).toContain("offline");
});
