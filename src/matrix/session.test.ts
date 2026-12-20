import { describe, expect, it, vi } from "vitest";
import { AutoDiscovery } from "matrix-js-sdk";
import { resolveHomeserver, secureBaseUrl } from "./session";

describe("secureBaseUrl", () => {
  it("accepts HTTPS and normalises the trailing slash", () => {
    expect(secureBaseUrl("https://matrix.org/")).toBe("https://matrix.org");
    expect(secureBaseUrl("https://hs.example.org/prefix/")).toBe("https://hs.example.org/prefix");
  });

  it("allows plain HTTP only on this machine", () => {
    expect(secureBaseUrl("http://localhost:8008")).toBe("http://localhost:8008");
    expect(secureBaseUrl("http://127.0.0.1:8008")).toBe("http://127.0.0.1:8008");
    expect(secureBaseUrl("http://[::1]:8008")).toBe("http://[::1]:8008");
    expect(() => secureBaseUrl("http://example.org")).toThrow(/HTTPS/);
  });

  it("rejects other schemes, credentials, queries and fragments", () => {
    for (const bad of ["ftp://x.org", "javascript:alert(1)", "https://u:p@x.org", "https://x.org/?a=1", "https://x.org/#f", "nope"]) {
      expect(() => secureBaseUrl(bad), bad).toThrow();
    }
  });
});

describe("resolveHomeserver", () => {
  type Config = Awaited<ReturnType<typeof AutoDiscovery.findClientConfig>>;
  const discovery = (state: string, base_url: string | null = null) =>
    vi.spyOn(AutoDiscovery, "findClientConfig").mockResolvedValue({
      "m.homeserver": { state, error: null, base_url },
      "m.identity_server": { state: AutoDiscovery.PROMPT, error: null, base_url: null },
    } as unknown as Config);

  it("uses a full URL as typed, without discovery", async () => {
    const spy = discovery(AutoDiscovery.SUCCESS, "https://elsewhere.org");
    await expect(resolveHomeserver("https://hs.example.org/")).resolves.toBe("https://hs.example.org");
    expect(spy).not.toHaveBeenCalled();
  });

  it("follows a valid .well-known", async () => {
    discovery(AutoDiscovery.SUCCESS, "https://matrix-client.example.org");
    await expect(resolveHomeserver("example.org")).resolves.toBe("https://matrix-client.example.org");
  });

  it("takes the domain from a user ID", async () => {
    const spy = discovery(AutoDiscovery.SUCCESS, "https://hs.example.org");
    await resolveHomeserver("", "@alice:example.org");
    expect(spy).toHaveBeenCalledWith("example.org");
  });

  it("falls back to the bare domain only when there is no .well-known", async () => {
    discovery(AutoDiscovery.PROMPT);
    await expect(resolveHomeserver("example.org")).resolves.toBe("https://example.org");
  });

  it("refuses to guess when discovery fails", async () => {
    discovery(AutoDiscovery.FAIL_PROMPT);
    await expect(resolveHomeserver("example.org")).rejects.toThrow(/full address/);
    discovery(AutoDiscovery.FAIL_ERROR);
    await expect(resolveHomeserver("example.org")).rejects.toThrow(/full address/);
  });

  it("refuses a discovered homeserver that isn't HTTPS", async () => {
    discovery(AutoDiscovery.SUCCESS, "http://hs.example.org");
    await expect(resolveHomeserver("example.org")).rejects.toThrow(/HTTPS/);
  });
});
