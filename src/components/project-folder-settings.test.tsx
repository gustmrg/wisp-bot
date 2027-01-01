import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";

import { ProjectFolderSettings } from "./project-folder-settings";

const GIB = 1024 ** 3;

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
    },
  });
  render(<ProjectFolderSettings conversationId="one" />);

  const input = await screen.findByLabelText("Authorized folders");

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
