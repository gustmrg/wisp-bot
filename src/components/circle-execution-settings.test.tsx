import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";

import type { CircleExecutionView } from "../../shared/execution";
import type { Wisp } from "@/chat-data";
import { CircleExecutionSettings } from "./circle-execution-settings";

const MEMBERS = [
  { id: "atlas", name: "Atlas" },
  { id: "nova", name: "Nova" },
] as unknown as ReadonlyArray<Wisp>;

const VIEW: CircleExecutionView = {
  commands: false,
  memberIdsWithCommands: ["nova"],
  runtime: { available: true, name: "docker", version: "29.8.1" },
};

function install(view: CircleExecutionView) {
  let current = view;
  const saveCircleExecution = vi.fn(async (request: { commands: boolean }) => {
    current = { ...current, commands: request.commands };
    return { ok: true as const, value: current };
  });
  Object.defineProperty(window, "wisp", {
    configurable: true,
    value: { getCircleExecution: vi.fn(async () => ({ ok: true as const, value: current })), saveCircleExecution },
  });
  return saveCircleExecution;
}

it("starts off, asks before turning on, and names who can run commands once on", async () => {
  const user = userEvent.setup();
  const save = install(VIEW);
  render(<CircleExecutionSettings conversationId="crew" members={MEMBERS} />);

  const toggle = await screen.findByRole("switch", { name: "Run commands in this circle" });
  expect(toggle).toHaveAttribute("aria-checked", "false");
  expect(screen.queryByText(/Can run commands here/)).not.toBeInTheDocument();

  await user.click(toggle);
  await user.click(await screen.findByRole("button", { name: "Cancel" }));
  expect(save).not.toHaveBeenCalled();

  await user.click(toggle);
  expect(await screen.findByRole("dialog", { name: "Turn on commands in this circle?" })).toHaveTextContent(
    /directly on the server as its user/,
  );
  await user.click(screen.getByRole("button", { name: "Turn on commands" }));

  expect(save).toHaveBeenCalledWith({ conversationId: "crew", commands: true });
  expect(await screen.findByText("Can run commands here: Nova.")).toBeInTheDocument();
});

it("turns off without asking", async () => {
  const user = userEvent.setup();
  const save = install({ ...VIEW, commands: true });
  render(<CircleExecutionSettings conversationId="crew" members={MEMBERS} />);

  await user.click(await screen.findByRole("switch", { name: "Run commands in this circle" }));

  expect(save).toHaveBeenCalledWith({ conversationId: "crew", commands: false });
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
});

it("says so when no member has its own setting on", async () => {
  install({ ...VIEW, commands: true, memberIdsWithCommands: [] });
  render(<CircleExecutionSettings conversationId="crew" members={MEMBERS} />);

  expect(await screen.findByText(/No member can run commands yet/)).toBeInTheDocument();
});

it("can be turned on without Docker or Podman", async () => {
  const runtime = { available: false as const, message: "Docker or Podman is not available." };
  install({ ...VIEW, runtime });
  render(<CircleExecutionSettings conversationId="crew" members={MEMBERS} />);
  expect(await screen.findByRole("switch", { name: "Run commands in this circle" })).toBeEnabled();
  expect(screen.queryByText("Docker or Podman is not available.")).not.toBeInTheDocument();
});
