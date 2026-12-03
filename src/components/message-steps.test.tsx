import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { MessageSteps, summarizeSteps, viewOfStep } from "@/components/message-steps";
import type { TurnItem, WispApi } from "../../shared/contracts";

function tool(toolName: string, status: TurnItem["status"], extra: Partial<TurnItem> = {}): TurnItem {
  return { id: "1", toolName, status, startedAt: "2026-10-22T10:00:00.000Z", type: "tool", ...extra } as TurnItem;
}

describe("how a step names its tool", () => {
  it("says what a running tool is doing in the header's words, and what it was once done", () => {
    expect(viewOfStep(tool("linear_create_issue", "running")).verb).toBe("Creating a Linear issue");
    expect(viewOfStep(tool("linear_create_issue", "completed")).verb).toBe("Create Linear issue");
  });

  it("uses the words the backend sends for an MCP tool", () => {
    const words = { toolLabel: "Get entry", label: "Calling Get entry…" };
    expect(viewOfStep(tool("mcp_ee86e536b696_getentry", "running", words)).verb).toBe("Calling Get entry");
    expect(viewOfStep(tool("mcp_ee86e536b696_getentry", "completed", { toolLabel: "Get entry" })).verb).toBe(
      "Get entry",
    );
    expect(summarizeSteps([tool("mcp_ee86e536b696_getentry", "completed", { toolLabel: "Get entry" })])).toBe(
      "Get entry",
    );
  });

  it("puts a tool it does not know in words, without showing the identifier", () => {
    expect(viewOfStep(tool("getEntry", "running")).verb).toBe("Get entry");
    expect(viewOfStep(tool("get_entry", "completed")).verb).toBe("Get entry");
  });
});

describe("browser screenshots", () => {
  afterEach(() => {
    Reflect.deleteProperty(window, "wisp");
  });

  const shot: TurnItem = {
    id: "call-2",
    toolName: "browser",
    status: "completed",
    startedAt: "2026-12-03T09:05:07.000Z",
    type: "browser",
    action: "screenshot",
    url: "https://staging.example.com/",
    pageTitle: "Staging",
    screenshot: "screenshots/2026-12-03_09-05-07_staging.example.com.jpg",
  };

  it("shows a screenshot with its steps folded, asked for by the step rather than its path", async () => {
    const getBrowserScreenshot = vi.fn<WispApi["getBrowserScreenshot"]>(async () => ({
      ok: true,
      value: { mimeType: "image/jpeg", data: "SlBFRw==" },
    }));
    Object.defineProperty(window, "wisp", { configurable: true, value: { getBrowserScreenshot } });

    render(<MessageSteps steps={[shot]} conversationId="atlas" messageId="request-1:work" />);

    const image = await screen.findByRole("img", { name: "Screenshot of Staging" });
    expect(image.getAttribute("src")).toBe("data:image/jpeg;base64,SlBFRw==");
    expect(getBrowserScreenshot).toHaveBeenCalledWith({
      conversationId: "atlas",
      messageId: "request-1:work",
      stepId: "call-2",
    });
    expect(screen.getByText("screenshots/2026-12-03_09-05-07_staging.example.com.jpg")).toBeTruthy();
    const frame = screen.getByRole("button", { name: "Show the whole screenshot" });
    await userEvent.click(frame);
    expect(frame.getAttribute("aria-expanded")).toBe("true");
  });

  it("says so when the screenshot is gone from the workspace", async () => {
    const getBrowserScreenshot = vi.fn<WispApi["getBrowserScreenshot"]>(async () => ({
      ok: false,
      error: { code: "not_found", message: "The screenshot is no longer in the workspace.", retryable: false },
    }));
    Object.defineProperty(window, "wisp", { configurable: true, value: { getBrowserScreenshot } });

    render(<MessageSteps steps={[shot]} conversationId="atlas" messageId="request-1:work" />);

    expect(await screen.findByText("The screenshot is no longer in the workspace.")).toBeTruthy();
  });
});
