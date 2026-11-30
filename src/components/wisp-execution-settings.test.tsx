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
  browserPersistentProfile: false,
  defaultImage: "",
  gitHubPlugin: false,
  gitLabInstance: null,
  runtime: { available: true, name: "host", version: "1.65.1" },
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
      browserPersistentProfile?: boolean;
    }) => {
      current = {
        ...current,
        mode: request.mode,
        image: request.image,
        localNetwork: request.localNetwork,
        browser: request.browser ?? current.browser,
        browserPersistentProfile: request.browserPersistentProfile ?? current.browserPersistentProfile,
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

it("turns commands on directly on the host without requiring a browser runtime or container image settings", async () => {
  const user = userEvent.setup();
  const save = install({ ...VIEW, runtime: { available: false, message: "Install Playwright and Chromium." } });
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
    browserPersistentProfile: false,
  });
  expect(await screen.findByRole("switch", { name: "Run commands" })).toHaveAttribute("aria-checked", "true");
});

it("gives a Wisp a browser without commands, with the optional persistent browser profile toggle", async () => {
  const user = userEvent.setup();
  const save = install(VIEW);
  render(<WispExecutionSettings conversationId="one" />);

  const browser = await screen.findByRole("switch", { name: "Use a browser" });
  expect(screen.queryByRole("switch", { name: "Keep browser profile" })).not.toBeInTheDocument();
  await user.click(browser);
  expect(save).toHaveBeenLastCalledWith({
    conversationId: "one",
    mode: "off",
    image: null,
    localNetwork: false,
    browser: true,
    browserPersistentProfile: false,
  });
  expect(await screen.findByRole("switch", { name: "Use a browser" })).toHaveAttribute("aria-checked", "true");
  const profile = screen.getByRole("switch", { name: "Keep browser profile" });
  expect(profile).toHaveAttribute("aria-checked", "false");

  await user.click(profile);
  expect(save).toHaveBeenLastCalledWith({
    conversationId: "one",
    mode: "off",
    image: null,
    localNetwork: false,
    browser: true,
    browserPersistentProfile: true,
  });
});

it("disables only the browser switch when Playwright or Chromium is unavailable", async () => {
  install({ ...VIEW, runtime: { available: false, message: "Install Playwright and Chromium on the server." } });
  render(<WispExecutionSettings conversationId="one" />);

  expect(await screen.findByRole("switch", { name: "Run commands" })).toBeEnabled();
  expect(screen.getByRole("switch", { name: "Use a browser" })).toBeDisabled();
  expect(screen.getByText("Install Playwright and Chromium on the server.")).toBeInTheDocument();
});
