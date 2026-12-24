import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { AutomationsSettingsSection } from "@/components/automations-settings-section";
import {
  DEFAULT_TRIGGER_INTERVAL_MS,
  type Trigger,
  type TriggerRun,
  type WebhookReceiverView,
} from "../../shared/triggers";

function makeTrigger(overrides: Partial<Trigger> = {}): Trigger {
  return {
    id: "trig-1",
    conversationId: "scout",
    title: "Watch Linear issues",
    pluginId: "linear",
    triggerId: "linear_issue_updated",
    config: { assignee: "me" },
    configSummary: "Assigned to me",
    intervalMs: DEFAULT_TRIGGER_INTERVAL_MS,
    instructions: "Summarize newly assigned issues.",
    skills: [],
    tools: ["linear_get_issue"],
    bootstrapped: true,
    state: "",
    nextPollAt: "2026-12-07T12:05:00.000Z",
    lastPollAt: "2026-12-07T12:00:00.000Z",
    consecutivePollFailures: 0,
    consecutiveRunFailures: 0,
    runCount: 1,
    lastRun: {
      runId: "run-1",
      eventTitle: "ENG-42: Fix login",
      status: "delivered",
      endedAt: "2026-12-07T12:00:30.000Z",
    },
    createdAt: "2026-12-07T11:50:00.000Z",
    updatedAt: "2026-12-07T12:00:30.000Z",
    ...overrides,
  };
}

function installApi(triggers: Trigger[], runs: TriggerRun[] = [], webhookReceiver?: WebhookReceiverView) {
  const view = { triggers, ...(webhookReceiver ? { webhookReceiver } : {}) };
  const api = {
    getTriggers: vi.fn(async () => ({ ok: true as const, value: view })),
    setWebhookReceiver: vi.fn(async ({ enabled }: { enabled: boolean }) => ({
      ok: true as const,
      value: { triggers, webhookReceiver: { ...webhookReceiver!, enabled } },
    })),
    rotateWebhookSecret: vi.fn(async () => ({
      ok: true as const,
      value: { triggerId: "hook-1", secret: "synthetic-secret" },
    })),
    getTriggerRuns: vi.fn(async () => ({ ok: true as const, value: { triggerId: "trig-1", runs } })),
    pauseTrigger: vi.fn(async () => ({
      ok: true as const,
      value: {
        triggers: triggers.map((t) => ({
          ...t,
          paused: { reason: "person" as const, at: "2026-12-07T12:01:00.000Z" },
        })),
      },
    })),
    resumeTrigger: vi.fn(async () => ({
      ok: true as const,
      value: { triggers: triggers.map(({ paused: _p, ...t }) => t) },
    })),
    checkTriggerNow: vi.fn(async () => ({ ok: true as const, value: { triggers } })),
    deleteTrigger: vi.fn(async () => ({ ok: true as const, value: { triggers: [] } })),
    setTriggerMemory: vi.fn(async ({ useMemory }: { useMemory: boolean }) => ({
      ok: true as const,
      value: { triggers: triggers.map((t) => ({ ...t, useMemory })) },
    })),
    subscribeToTriggers: vi.fn(() => () => undefined),
  };
  Object.defineProperty(window, "wisp", { configurable: true, value: api });
  return api;
}

describe("AutomationsSettingsSection", () => {
  it("lists triggers grouped by Wisp, runs check now / pause / memory / runs / delete", async () => {
    const user = userEvent.setup();
    const api = installApi(
      [makeTrigger()],
      [
        {
          id: "run-1",
          triggerId: "trig-1",
          conversationId: "scout",
          eventTitle: "ENG-42: Fix login",
          startedAt: "2026-12-07T12:00:10.000Z",
          endedAt: "2026-12-07T12:00:30.000Z",
          status: "delivered",
          usage: {
            inputTokens: 1_000,
            outputTokens: 200,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            totalTokens: 1_200,
          },
        },
      ],
    );

    render(<AutomationsSettingsSection wisps={[{ id: "scout", name: "Scout", color: "#5b8def" }]} />);

    expect(await screen.findByText("Watch Linear issues")).toBeInTheDocument();
    expect(screen.getByText(/Linear · Issue updated \(Assigned to me\) · Every 5 minutes/)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Check now" }));
    expect(api.checkTriggerNow).toHaveBeenCalledWith({ triggerId: "trig-1" });

    await user.click(screen.getByRole("button", { name: "Runs" }));
    expect(await screen.findByText(/ENG-42: Fix login · 1,200 tokens/)).toBeInTheDocument();

    await user.click(screen.getByRole("switch", { name: "Use memory in Watch Linear issues" }));
    expect(api.setTriggerMemory).toHaveBeenCalledWith({ triggerId: "trig-1", useMemory: true });

    await user.click(screen.getByRole("button", { name: "Pause" }));
    expect(api.pauseTrigger).toHaveBeenCalledWith({ triggerId: "trig-1" });
    expect(await screen.findByRole("button", { name: "Resume" })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Delete Watch Linear issues" }));
    await user.click(screen.getByRole("button", { name: "Delete trigger" }));
    expect(api.deleteTrigger).toHaveBeenCalledWith({ triggerId: "trig-1" });
  });

  const RECEIVER: WebhookReceiverView = {
    enabled: false,
    managed: false,
    baseUrl: "http://127.0.0.1:8788/hooks/",
    port: 8788,
  };

  function makeWebhook(overrides: Partial<Trigger> = {}): Trigger {
    const { nextPollAt: _next, lastPollAt: _last, lastRun: _run, ...trigger } = makeTrigger();
    return { ...trigger, id: "hook-1", title: "Form replies", pluginId: "webhook", configSummary: "", ...overrides };
  }

  it("turns the receiver on, and shows a webhook's address and its new secret once", async () => {
    const user = userEvent.setup();
    const api = installApi([makeWebhook()], [], RECEIVER);
    render(<AutomationsSettingsSection wisps={[]} />);

    expect(await screen.findByText(/Turning this on opens port 8788/)).toBeInTheDocument();
    expect(screen.getByText(/The webhook receiver is off/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Check now" })).not.toBeInTheDocument();
    expect(screen.queryByText(/Every/)).not.toBeInTheDocument();
    await user.click(screen.getByRole("switch", { name: "Receive webhooks" }));
    expect(api.setWebhookReceiver).toHaveBeenCalledWith({ enabled: true });
    expect(await screen.findByText("Waiting for its secret")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Copy address" }));
    expect(await navigator.clipboard.readText()).toBe("http://127.0.0.1:8788/hooks/hook-1");

    await user.click(screen.getByRole("button", { name: "Create secret" }));
    expect(api.rotateWebhookSecret).toHaveBeenCalledWith({ triggerId: "hook-1" });
    expect(await screen.findByText(/You will not see this again/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Copy secret" }));
    expect(await navigator.clipboard.readText()).toBe("synthetic-secret");
    await user.click(screen.getByRole("button", { name: "Done" }));
    expect(screen.queryByText("synthetic-secret")).not.toBeInTheDocument();
  });

  it("asks before replacing a secret, and offers no switch when the server decides", async () => {
    const user = userEvent.setup();
    const api = installApi([makeWebhook({ webhookSecretAt: "2026-12-07T12:00:00.000Z" })], [], {
      ...RECEIVER,
      managed: true,
    });
    render(<AutomationsSettingsSection wisps={[]} />);

    await user.click(await screen.findByRole("button", { name: "Replace secret" }));
    expect(api.rotateWebhookSecret).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Replace secret" }));
    expect(api.rotateWebhookSecret).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("switch", { name: "Receive webhooks" })).not.toBeInTheDocument();
    expect(screen.getByText(/WISP_WEBHOOKS=1/)).toBeInTheDocument();
  });

  it("shows empty guidance when no triggers exist", async () => {
    installApi([]);
    render(<AutomationsSettingsSection wisps={[]} />);
    expect(await screen.findByText(/No triggers yet/)).toBeInTheDocument();
  });
});
