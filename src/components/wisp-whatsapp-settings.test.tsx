import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { WispApi } from "../../shared/contracts";
import type { WhatsAppChannelView } from "../../shared/whatsapp";
import { WispWhatsAppSettings } from "./wisp-whatsapp-settings";

function baseView(overrides: Partial<WhatsAppChannelView> = {}): WhatsAppChannelView {
  return {
    conversationId: "wisp-1",
    phase: "disconnected",
    allowedUsers: [],
    secureStorageAvailable: true,
    ...overrides,
  };
}

describe("WispWhatsAppSettings", () => {
  let listener: ((view: WhatsAppChannelView) => void) | null = null;
  let getWispWhatsApp: ReturnType<typeof vi.fn>;
  let startWispWhatsAppPairing: ReturnType<typeof vi.fn>;
  let cancelWispWhatsAppPairing: ReturnType<typeof vi.fn>;
  let disconnectWispWhatsApp: ReturnType<typeof vi.fn>;
  let saveWispWhatsAppAllowlist: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    listener = null;
    getWispWhatsApp = vi.fn(async () => ({ ok: true as const, value: baseView() }));
    startWispWhatsAppPairing = vi.fn(async ({ method, phoneNumber }) => ({
      ok: true as const,
      value: baseView({
        phase: "pairing",
        pairing:
          method === "pairing_code"
            ? { method: "pairing_code", pairingCode: "WISP-9999", phoneNumber }
            : { method: "qr" },
      }),
    }));
    cancelWispWhatsAppPairing = vi.fn(async () => ({ ok: true as const, value: baseView() }));
    disconnectWispWhatsApp = vi.fn(async () => ({ ok: true as const, value: baseView() }));
    saveWispWhatsAppAllowlist = vi.fn(async ({ allowedUsers }) => ({
      ok: true as const,
      value: baseView({ allowedUsers: [...allowedUsers] }),
    }));

    Object.defineProperty(window, "wisp", {
      configurable: true,
      value: {
        getWispWhatsApp,
        startWispWhatsAppPairing,
        cancelWispWhatsAppPairing,
        disconnectWispWhatsApp,
        saveWispWhatsAppAllowlist,
        subscribeToWhatsAppChannels: vi.fn((cb: (view: WhatsAppChannelView) => void) => {
          listener = cb;
          return () => {
            if (listener === cb) listener = null;
          };
        }),
      } as unknown as WispApi,
    });
  });

  it("pairs with QR code and reacts to live connection updates", async () => {
    const user = userEvent.setup();
    render(<WispWhatsAppSettings conversationId="wisp-1" />);

    expect(await screen.findByText("Not connected.")).toBeVisible();
    expect(screen.queryByText(/Dedicated bot number/i)).toBeNull();
    // The explanations live behind the (i) beside each title.
    await user.hover(screen.getByRole("button", { name: "About the WhatsApp bot number" }));
    expect(await screen.findByText(/Never link your personal WhatsApp account/i)).toBeVisible();
    expect(screen.getByText(/No numbers yet/i)).toBeVisible();

    await user.click(screen.getByRole("button", { name: "Pair with QR code" }));
    expect(startWispWhatsAppPairing).toHaveBeenCalledWith({ conversationId: "wisp-1", method: "qr" });

    act(() => {
      listener?.(baseView({ phase: "pairing", pairing: { method: "qr", qr: "wisp-qr-123" } }));
    });
    expect(screen.getByRole("img", { name: "WhatsApp pairing QR code" })).toBeVisible();

    act(() => {
      listener?.(baseView({ phase: "connected", phoneNumber: "5511999990001", accountName: "Atlas Bot" }));
    });
    // One indicator of the connection: no second status in the actions.
    expect(screen.getAllByText(/Connected as \+5511999990001 \(Atlas Bot\)/)).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Disconnect" })).toBeVisible();
  });

  it("pairs with an 8-digit phone number code and supports canceling", async () => {
    const user = userEvent.setup();
    render(<WispWhatsAppSettings conversationId="wisp-1" />);

    await screen.findByRole("button", { name: "Pair with phone number" });
    await user.click(screen.getByRole("button", { name: "Pair with phone number" }));
    await user.type(screen.getByLabelText(/Bot phone number/i), "+55 11 98888-7777");
    await user.click(screen.getByRole("button", { name: "Get code" }));

    expect(startWispWhatsAppPairing).toHaveBeenCalledWith({
      conversationId: "wisp-1",
      method: "pairing_code",
      phoneNumber: "5511988887777",
    });
    expect(await screen.findByText("WISP-9999")).toBeVisible();

    await user.click(screen.getByRole("button", { name: "Cancel pairing" }));
    expect(cancelWispWhatsAppPairing).toHaveBeenCalledWith({ conversationId: "wisp-1" });
    expect(await screen.findByText("Not connected.")).toBeVisible();
  });

  it("validates, adds, and removes allowed sender phone numbers", async () => {
    const user = userEvent.setup();
    render(<WispWhatsAppSettings conversationId="wisp-1" />);

    const input = await screen.findByLabelText("Allowed phone numbers");
    await user.type(input, "123");
    await user.click(screen.getByRole("button", { name: "Add" }));
    expect(screen.getByText(/7 to 15 digits/i)).toBeVisible();
    expect(saveWispWhatsAppAllowlist).not.toHaveBeenCalled();

    await user.clear(input);
    await user.type(input, "+55 11 97777-2222");
    await user.click(screen.getByRole("button", { name: "Add" }));
    expect(saveWispWhatsAppAllowlist).toHaveBeenCalledWith({
      conversationId: "wisp-1",
      allowedUsers: ["5511977772222"],
    });
    expect(await screen.findByText("+5511977772222")).toBeVisible();

    await user.click(screen.getByRole("button", { name: "Remove +5511977772222" }));
    expect(saveWispWhatsAppAllowlist).toHaveBeenLastCalledWith({
      conversationId: "wisp-1",
      allowedUsers: [],
    });
  });

  it("pastes lists at the selection or caret and skips numbers already allowed", async () => {
    getWispWhatsApp.mockResolvedValueOnce({ ok: true, value: baseView({ allowedUsers: ["5511977772222"] }) });
    const user = userEvent.setup();
    render(<WispWhatsAppSettings conversationId="wisp-1" />);

    const input = await screen.findByLabelText<HTMLInputElement>("Allowed phone numbers");
    const prefix = "+55 11 97777-2222; ";
    const suffix = ", +44 20 7946 0958";
    await user.click(input);
    await user.paste(`${prefix}123${suffix}`);
    expect(input).toHaveValue(`${prefix}123${suffix}`);

    input.setSelectionRange(prefix.length, prefix.length + 3);
    await user.paste("+1 415 555 0100; +55 11 97777-2222\r\n+33 1 23 45 67 89");
    const inserted = "+1 415 555 0100; +55 11 97777-2222, +33 1 23 45 67 89";
    expect(input).toHaveValue(`${prefix}${inserted}${suffix}`);
    expect(input.selectionStart).toBe(prefix.length + inserted.length);
    expect(input.selectionEnd).toBe(input.selectionStart);

    input.setSelectionRange(0, 0);
    await user.paste("+55 11 97777-2222\n");
    expect(input).toHaveValue(`+55 11 97777-2222, ${prefix}${inserted}${suffix}`);
    await user.keyboard("{Enter}");

    expect(saveWispWhatsAppAllowlist).toHaveBeenCalledWith({
      conversationId: "wisp-1",
      allowedUsers: ["5511977772222", "14155550100", "33123456789", "442079460958"],
    });
    expect(await screen.findByText("Added 3 numbers.")).toBeVisible();

    await user.type(input, "+1 415 555 0100, 12");
    await user.keyboard("{Enter}");
    expect(screen.getByText(/Check 12: enter each number/)).toBeVisible();
    expect(saveWispWhatsAppAllowlist).toHaveBeenCalledTimes(1);
  });

  it("hides pairing actions and shows an error when secure storage is unavailable", async () => {
    getWispWhatsApp.mockResolvedValueOnce({
      ok: true,
      value: baseView({ secureStorageAvailable: false }),
    });
    render(<WispWhatsAppSettings conversationId="wisp-1" />);

    expect(await screen.findByText(/Secure credential storage is unavailable/i)).toBeVisible();
    expect(screen.queryByRole("button", { name: "Pair with QR code" })).toBeNull();
  });
});
