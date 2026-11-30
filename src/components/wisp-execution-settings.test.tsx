import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";

import type { WispExecutionView } from "../../shared/execution";
import { WispExecutionSettings } from "./wisp-execution-settings";

const VIEW: WispExecutionView = {
  mode: "off",
  image: null,
  localNetwork: false,
  browser: false,
  defaultImage: "",
  gitHubPlugin: false,
  gitLabInstance: null,
  runtime: { available: true, name: "docker", version: "29.8.1" },
  container: "absent",
};

function install(view: WispExecutionView) {
  let current = view;
  const saveWispExecution = vi.fn(
    async (request: {
      mode: WispExecutionView["mode"];
      image: string | null;
      localNetwork: boolean;
      browser?: boolean;
    }) => {
      current = {
        ...current,
        mode: request.mode,
        image: request.image,
        localNetwork: request.localNetwork,
        browser: request.browser ?? current.browser,
      };
      return { ok: true as const, value: current };
    },
  );
  Object.defineProperty(window, "wisp", {
    configurable: true,
    value: { getWispExecution: vi.fn(async () => ({ ok: true as const, value: current })), saveWispExecution },
  });
  return saveWispExecution;
}

it("turns commands on directly on the host without requiring Docker or container image settings", async () => {
  const user = userEvent.setup();
  const save = install({ ...VIEW, runtime: { available: false, message: "Install Docker or Podman for browser." } });
  render(<WispExecutionSettings conversationId="one" />);

  const toggle = await screen.findByRole("switch", { name: "Run commands" });
  expect(toggle).toBeEnabled();
  expect(toggle).toHaveAttribute("aria-checked", "false");
  expect(screen.queryByLabelText("Image")).not.toBeInTheDocument();

  await user.click(toggle);
  expect(save).toHaveBeenLastCalledWith({
    conversationId: "one",
    mode: "host",
    image: null,
    localNetwork: false,
    browser: false,
  });
  expect(await screen.findByRole("switch", { name: "Run commands" })).toHaveAttribute("aria-checked", "true");
});

it("gives a Wisp a browser without commands, with the browser local network setting", async () => {
  const user = userEvent.setup();
  const save = install(VIEW);
  render(<WispExecutionSettings conversationId="one" />);

  const browser = await screen.findByRole("switch", { name: "Use a browser" });
  expect(screen.queryByRole("switch", { name: "Allow local network" })).not.toBeInTheDocument();
  await user.click(browser);
  expect(save).toHaveBeenLastCalledWith({
    conversationId: "one",
    mode: "off",
    image: null,
    localNetwork: false,
    browser: true,
  });
  expect(await screen.findByRole("switch", { name: "Use a browser" })).toHaveAttribute("aria-checked", "true");
  const local = screen.getByRole("switch", { name: "Allow local network" });
  expect(local).toHaveAttribute("aria-checked", "false");

  await user.click(local);
  expect(save).toHaveBeenLastCalledWith({
    conversationId: "one",
    mode: "off",
    image: null,
    localNetwork: true,
    browser: true,
  });
});

it("disables only the browser switch when Docker or Podman is unavailable", async () => {
  install({ ...VIEW, runtime: { available: false, message: "Install Docker or Podman on the server." } });
  render(<WispExecutionSettings conversationId="one" />);

  expect(await screen.findByRole("switch", { name: "Run commands" })).toBeEnabled();
  expect(screen.getByRole("switch", { name: "Use a browser" })).toBeDisabled();
  expect(screen.getByText("Install Docker or Podman on the server.")).toBeInTheDocument();
});
