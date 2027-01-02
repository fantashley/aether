import { act, cleanup, render, screen } from "@testing-library/react";
import type { MatrixClient } from "matrix-js-sdk";
import { afterEach, expect, it } from "vitest";
import { holdSyncs } from "../matrix/syncHold";
import { HeldNotice } from "./HeldNotice";

afterEach(cleanup);

it("says why messages aren't being fetched, as soon as they aren't", () => {
  const client = {} as MatrixClient;
  render(<HeldNotice client={client} />);
  expect(screen.queryByRole("status")).toBeNull();
  act(() => holdSyncs(client, "The disk is full."));
  expect(screen.getByRole("status").textContent).toContain("The disk is full.");
  expect(screen.getByRole("button", { name: "Try now" })).toBeTruthy();
});
