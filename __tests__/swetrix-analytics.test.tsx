import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "@testing-library/react";
import SwetrixAnalytics from "@/components/SwetrixAnalytics";

vi.mock("next/script", () => ({
  default: (props: Record<string, unknown>) => {
    const { children, ...rest } = props;
    return <script {...rest}>{children}</script>;
  },
}));

describe("SwetrixAnalytics", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllEnvs();
  });

  it("renders the swetrix init script when project id is set", () => {
    vi.stubEnv("NEXT_PUBLIC_SWETRIX_PROJECT_ID", "proj-123");
    const { container } = render(<SwetrixAnalytics />);
    const script = container.querySelector("#swetrix-init");
    expect(script).not.toBeNull();
    expect(script?.innerHTML).toContain('swetrix.init("proj-123"');
    expect(script?.innerHTML).toContain("analytics.cloudless.gr");
  });

  it("embeds the nonce on the injected loader when provided", () => {
    vi.stubEnv("NEXT_PUBLIC_SWETRIX_PROJECT_ID", "proj-123");
    const { container } = render(<SwetrixAnalytics nonce="abc123" />);
    const script = container.querySelector("#swetrix-init");
    expect(script?.getAttribute("nonce")).toBe("abc123");
    expect(script?.innerHTML).toContain('s.nonce = "abc123"');
  });

  it("returns null when project id is unset", () => {
    vi.stubEnv("NEXT_PUBLIC_SWETRIX_PROJECT_ID", "");
    const { container } = render(<SwetrixAnalytics />);
    expect(container.innerHTML).toBe("");
  });
});
