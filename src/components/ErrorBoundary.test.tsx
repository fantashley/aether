import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { ErrorBoundary } from "./ErrorBoundary";

function Boom(): never {
  throw new Error("malformed event");
}

describe("ErrorBoundary", () => {
  it("contains a render error to its own subtree", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    render(
      <div>
        <ErrorBoundary fallback={<p>couldn't be shown</p>}>
          <Boom />
        </ErrorBoundary>
        <p>sibling still renders</p>
      </div>,
    );
    expect(screen.getByText("couldn't be shown")).toBeTruthy();
    expect(screen.getByText("sibling still renders")).toBeTruthy();
  });

  it("renders its children when nothing throws", () => {
    render(
      <ErrorBoundary fallback={<p>fallback</p>}>
        <p>fine</p>
      </ErrorBoundary>,
    );
    expect(screen.getByText("fine")).toBeTruthy();
  });
});
