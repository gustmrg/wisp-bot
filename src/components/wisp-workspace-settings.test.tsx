import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";

import { WispWorkspaceSettings } from "./wisp-workspace-settings";

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;

it("shows disk space and opens the workspace folder", async () => {
  const user = userEvent.setup();
  const getWorkspace = vi.fn(async () => ({
    ok: true as const,
    value: {
      usedBytes: 0,
      quotaBytes: 19 * GIB,
      maxQuotaBytes: 10 * GIB,
      unlimited: true,
      freeDiskBytes: 20 * GIB,
      projectDirectory: null,
    },
  }));
  const openWorkspaceFolder = vi.fn(async () => ({
    ok: false as const,
    error: { code: "internal_error" as const, message: "The folder could not be opened.", retryable: true },
  }));
  Object.defineProperty(window, "wisp", {
    configurable: true,
    value: { getWorkspace, openWorkspaceFolder },
  });
  render(<WispWorkspaceSettings conversationId="one" />);

  expect(await screen.findByText("20.0 GiB free on disk")).toBeInTheDocument();
  expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Open workspace folder" }));
  expect(openWorkspaceFolder).toHaveBeenCalledWith({ conversationId: "one" });
  expect(await screen.findByRole("alert")).toHaveTextContent("The folder could not be opened.");
});

it("binds, picks, and clears a project folder", async () => {
  const user = userEvent.setup();
  const setWorkspaceProjectDirectory = vi.fn(async ({ projectDirectory }: { projectDirectory: string | null }) => ({
    ok: true as const,
    value: {
      usedBytes: 0,
      quotaBytes: 19 * GIB,
      maxQuotaBytes: 10 * GIB,
      unlimited: true,
      freeDiskBytes: 20 * GIB,
      projectDirectory,
    },
  }));
  const pickWorkspaceProjectDirectory = vi.fn(async () => ({
    ok: true as const,
    value: {
      usedBytes: 0,
      quotaBytes: 19 * GIB,
      maxQuotaBytes: 10 * GIB,
      unlimited: true,
      freeDiskBytes: 20 * GIB,
      projectDirectory: "/srv/picked",
    },
  }));
  Object.defineProperty(window, "wisp", {
    configurable: true,
    value: {
      getWorkspace: vi.fn(async () => ({
        ok: true as const,
        value: {
          usedBytes: 0,
          quotaBytes: 19 * GIB,
          maxQuotaBytes: 10 * GIB,
          unlimited: true,
          freeDiskBytes: 20 * GIB,
          projectDirectory: null,
        },
      })),
      setWorkspaceProjectDirectory,
      pickWorkspaceProjectDirectory,
      openWorkspaceFolder: vi.fn(),
    },
  });
  render(<WispWorkspaceSettings conversationId="one" onOpenSettings={vi.fn()} />);

  const input = await screen.findByLabelText("Project folder");
  expect(screen.getByRole("button", { name: "Inspect and clean up" })).toBeInTheDocument();

  await user.type(input, "/srv/my-app");
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(setWorkspaceProjectDirectory).toHaveBeenCalledWith({
    conversationId: "one",
    projectDirectory: "/srv/my-app",
  });
  expect(await screen.findByRole("button", { name: "Open project folder" })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Inspect and clean up" })).not.toBeInTheDocument();

  await user.click(screen.getByRole("button", { name: "Choose…" }));
  expect(pickWorkspaceProjectDirectory).toHaveBeenCalledWith({ conversationId: "one" });
  expect(input).toHaveValue("/srv/picked");

  await user.click(screen.getByRole("button", { name: "Use managed" }));
  expect(setWorkspaceProjectDirectory).toHaveBeenLastCalledWith({
    conversationId: "one",
    projectDirectory: null,
  });
  expect(await screen.findByRole("button", { name: "Inspect and clean up" })).toBeInTheDocument();
});

it("asks to free space on the disk once free space drops to the reserve", async () => {
  const user = userEvent.setup();
  const onOpenSettings = vi.fn();
  Object.defineProperty(window, "wisp", {
    configurable: true,
    value: {
      getWorkspace: vi.fn(async () => ({
        ok: true as const,
        value: {
          usedBytes: 0,
          quotaBytes: 0,
          maxQuotaBytes: 50 * GIB,
          unlimited: true,
          freeDiskBytes: 512 * MIB,
          projectDirectory: null,
        },
      })),
      openWorkspaceFolder: vi.fn(),
    },
  });
  render(<WispWorkspaceSettings conversationId="one" onOpenSettings={onOpenSettings} />);
  expect(await screen.findByText(/Its disk is almost full/)).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Free up space" }));
  expect(onOpenSettings).toHaveBeenCalledWith({ section: "storage", conversationId: "one" });
});
