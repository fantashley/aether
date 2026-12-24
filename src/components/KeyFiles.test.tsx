import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { MatrixClient } from "matrix-js-sdk";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ClientContext } from "../matrix/hooks";
import * as keyFile from "../matrix/keyFile";
import { KeyFiles } from "./KeyFiles";

const saved: string[] = [];
beforeEach(() => {
  saved.length = 0;
  vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: () => "blob:x", revokeObjectURL: () => {} }));
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
    saved.push(this.download);
  });
  render(
    <ClientContext.Provider value={{} as MatrixClient}>
      <KeyFiles />
    </ClientContext.Provider>,
  );
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});
const button = (name: string) => screen.getByRole<HTMLButtonElement>("button", { name });
const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

it("exports under a passphrase typed twice, and gives focus back", async () => {
  const make = vi.spyOn(keyFile, "exportKeys").mockResolvedValue({ file: "locked", count: 1234 });
  button("Export keys").focus();
  fireEvent.click(button("Export keys"));
  expect(document.activeElement).toBe(screen.getByLabelText("Passphrase"));
  type("Passphrase", "too short");
  type("Passphrase again", "too short");
  fireEvent.click(button("Export"));
  expect(screen.getByRole("alert").textContent).toContain("at least 12");
  type("Passphrase", "correct horse battery");
  fireEvent.click(button("Export"));
  expect(screen.getByRole("alert").textContent).toContain("aren't the same");
  expect(make).not.toHaveBeenCalled();
  type("Passphrase again", "correct horse battery");
  fireEvent.click(button("Export"));
  expect((await screen.findByRole("status")).textContent).toContain("1,234 keys");
  expect(make).toHaveBeenCalledExactlyOnceWith(expect.anything(), "correct horse battery");
  expect(saved).toEqual([expect.stringMatching(/^aether-keys-\d{4}-\d\d-\d\d\.txt$/)]);
  expect(screen.queryByLabelText("Passphrase")).toBeNull();
  expect(document.activeElement).toBe(button("Done"));
  // In case the browser blocked the first: the same file, not locked anew.
  fireEvent.click(button("Save again"));
  expect(saved).toEqual([saved[0], saved[0]]);
  expect(make).toHaveBeenCalledOnce();
  fireEvent.click(button("Done"));
  expect(document.activeElement).toBe(button("Export keys"));
});

it("saves nothing once it's cancelled, and says why it couldn't", async () => {
  let finish!: (r: { file: string; count: number }) => void;
  const make = vi.spyOn(keyFile, "exportKeys").mockReturnValueOnce(new Promise((ok) => (finish = ok)));
  const ask = () => {
    fireEvent.click(button("Export keys"));
    type("Passphrase", "correct horse battery");
    type("Passphrase again", "correct horse battery");
    fireEvent.click(button("Export"));
  };
  ask();
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
  finish({ file: "locked", count: 1 });
  await new Promise((ok) => setTimeout(ok, 5));
  expect(saved).toEqual([]);
  make.mockRejectedValueOnce(new keyFile.KeyFileError("This device has no encryption keys to export yet."));
  ask();
  expect((await screen.findByRole("alert")).textContent).toBe("This device has no encryption keys to export yet.");
});

it("imports the file you choose, and stays until that's done", async () => {
  const file = new File(["x"], "element-keys.txt");
  const choose = () => fireEvent.change(document.querySelector("input[type=file]")!, { target: { files: [file] } });
  const read = vi.spyOn(keyFile, "importKeys").mockRejectedValueOnce(new keyFile.KeyFileError("That's not the passphrase of this file, or the file is damaged."));
  choose();
  expect(screen.getByRole("dialog").textContent).toContain("element-keys.txt");
  type("Passphrase", "wrong");
  fireEvent.click(button("Import"));
  expect((await screen.findByRole("alert")).textContent).toContain("not the passphrase");
  let finish!: (r: { count: number; added: number; skipped: number }) => void;
  read.mockReturnValueOnce(new Promise((ok) => (finish = ok)));
  type("Passphrase", "right");
  fireEvent.click(button("Import"));
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  expect(screen.getByRole("dialog")).toBeTruthy();
  expect(button("Cancel").disabled).toBe(true);
  finish({ count: 12, added: 3, skipped: 0 });
  expect((await screen.findByRole("status")).textContent).toBe("Imported 3 keys. Messages that needed them can now be read here. This device already had 9 keys from this file.");
  expect(read).toHaveBeenLastCalledWith(expect.anything(), file, "right");
  fireEvent.click(button("Done"));
  expect(document.activeElement).toBe(button("Import keys"));
  for (const [result, says] of [
    [{ count: 0, added: 0, skipped: 0 }, "There are no keys in this file."],
    [{ count: 5, added: 0, skipped: 0 }, "This device already had 5 keys, all that's in this file."],
    [{ count: 5, added: 1, skipped: 4 }, "Imported 1 key. Messages that needed it can now be read here. 4 keys couldn't be imported. They may be damaged, or not match what this device has."],
    [{ count: 1, added: 0, skipped: 1 }, "1 key couldn't be imported. It may be damaged, or not match what this device has."],
  ] as const) {
    read.mockResolvedValueOnce(result);
    choose();
    type("Passphrase", "right");
    fireEvent.click(button("Import"));
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe(says));
    fireEvent.click(button("Done"));
  }
});
