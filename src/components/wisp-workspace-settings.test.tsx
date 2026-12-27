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
      projects: [],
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

it("adds, picks, opens, and removes authorized project folders", async () => {
  const user = userEvent.setup();
  const projects = [{ id: "p1", name: "my-app", directory: "/srv/my-app", addedAt: "2026-12-01T00:00:00.000Z" }];
  const addWorkspaceProject = vi.fn(async () => ({
    ok: true as const,
    value: {
      usedBytes: 0,
      quotaBytes: 19 * GIB,
      maxQuotaBytes: 10 * GIB,
      unlimited: true,
      freeDiskBytes: 20 * GIB,
      projects,
    },
  }));
  const pickWorkspaceProject = vi.fn(async () => ({
    ok: true as const,
    value: {
      usedBytes: 0,
      quotaBytes: 19 * GIB,
      maxQuotaBytes: 10 * GIB,
      unlimited: true,
      freeDiskBytes: 20 * GIB,
      projects: [
        ...projects,
        { id: "p2", name: "picked", directory: "/srv/picked", addedAt: "2026-12-01T00:00:01.000Z" },
      ],
    },
  }));
  const removeWorkspaceProject = vi.fn(async () => ({
    ok: true as const,
    value: {
      usedBytes: 0,
      quotaBytes: 19 * GIB,
      maxQuotaBytes: 10 * GIB,
      unlimited: true,
      freeDiskBytes: 20 * GIB,
      projects: [projects[0]!],
    },
  }));
  const openWorkspaceProjectFolder = vi.fn(async () => ({ ok: true as const, value: {} }));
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
          projects: [],
        },
      })),
      addWorkspaceProject,
      pickWorkspaceProject,
      removeWorkspaceProject,
      openWorkspaceProjectFolder,
      openWorkspaceFolder: vi.fn(),
    },
  });
  render(<WispWorkspaceSettings conversationId="one" onOpenSettings={vi.fn()} />);

  const input = await screen.findByLabelText("Authorized project folders");
  expect(screen.getByRole("button", { name: "Inspect and clean up" })).toBeInTheDocument();

  await user.type(input, "/srv/my-app");
  await user.click(screen.getByRole("button", { name: "Add" }));
  expect(addWorkspaceProject).toHaveBeenCalledWith({
    conversationId: "one",
    directory: "/srv/my-app",
  });
  expect(await screen.findByText("my-app")).toBeInTheDocument();

  await user.click(screen.getByRole("button", { name: "Choose…" }));
  expect(pickWorkspaceProject).toHaveBeenCalledWith({ conversationId: "one" });
  expect(await screen.findByText("picked")).toBeInTheDocument();

  await user.click(screen.getByRole("button", { name: "Open my-app" }));
  expect(openWorkspaceProjectFolder).toHaveBeenCalledWith({ conversationId: "one", projectId: "p1" });

  await user.click(screen.getByRole("button", { name: "Remove access to picked" }));
  expect(removeWorkspaceProject).toHaveBeenCalledWith({ conversationId: "one", projectId: "p2" });
  expect(screen.queryByText("picked")).not.toBeInTheDocument();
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
          projects: [],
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
