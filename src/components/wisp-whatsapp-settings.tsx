import { MessageCircleIcon, QrCodeIcon, SmartphoneIcon, Trash2Icon } from "lucide-react";
import { useEffect, useState } from "react";
import { encode } from "uqr";

import { ConfirmAction } from "@/components/settings/settings-primitives";
import { Button } from "@/components/ui/button";
import { Field, FieldContent, FieldDescription, FieldError, FieldGroup, FieldTitle } from "@/components/ui/field";
import { FormStatus } from "@/components/ui/form-status";
import { Input } from "@/components/ui/input";
import { useTransientMessage } from "@/hooks/use-transient-message";
import { useWispApi } from "@/lib/environment-api";
import {
  formatWhatsAppPhone,
  MAX_WHATSAPP_ALLOWED_USERS,
  normalizeWhatsAppPhone,
  type WhatsAppChannelPhase,
  type WhatsAppChannelView,
  type WhatsAppPairingMethod,
} from "../../shared/whatsapp";

/** Per-Wisp dedicated WhatsApp bot channel settings (ADR 053). */
export function WispWhatsAppSettings({ conversationId }: { conversationId: string }) {
  return <WhatsAppPanel key={conversationId} conversationId={conversationId} />;
}

type BusyAction = "pair_qr" | "pair_code" | "cancel" | "disconnect" | "allowlist" | null;

function phaseSummary(view: WhatsAppChannelView): string {
  switch (view.phase) {
    case "connected":
      return view.phoneNumber
        ? `Connected as ${formatWhatsAppPhone(view.phoneNumber)}${view.accountName ? ` (${view.accountName})` : ""}.`
        : "Connected to WhatsApp.";
    case "pairing":
      return view.pairing?.method === "pairing_code"
        ? "Waiting for phone-number pairing confirmation…"
        : "Waiting for QR code scan…";
    case "connecting":
      return "Connecting to WhatsApp…";
    case "reconnecting":
      return "Reconnecting to WhatsApp…";
    case "logged_out":
      return "Signed out from WhatsApp. Pair again to reconnect.";
    case "error":
      return "WhatsApp connection failed.";
    default:
      return "Not connected.";
  }
}

function statusTone(phase: WhatsAppChannelPhase): string {
  switch (phase) {
    case "connected":
      return "bg-emerald-500";
    case "pairing":
    case "connecting":
    case "reconnecting":
      return "bg-amber-500";
    case "logged_out":
    case "error":
      return "bg-destructive";
    default:
      return "bg-muted-foreground/40";
  }
}

function WhatsAppPanel({ conversationId }: { conversationId: string }) {
  const api = useWispApi();
  const [view, setView] = useState<WhatsAppChannelView | null>(null);
  const [loadError, setLoadError] = useState("");
  const [loadRequest, setLoadRequest] = useState({ conversationId });
  const [busy, setBusy] = useState<BusyAction>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useTransientMessage();
  const [showPhoneForm, setShowPhoneForm] = useState(false);
  const [botPhoneInput, setBotPhoneInput] = useState("");
  const [allowInput, setAllowInput] = useState("");
  const [allowError, setAllowError] = useState("");

  useEffect(() => {
    let active = true;
    setLoadError("");
    void api
      .getWispWhatsApp(loadRequest)
      .then((result) => {
        if (!active) return;
        if (!result.ok) {
          setLoadError(result.error.message);
          return;
        }
        setView(result.value);
      })
      .catch(() => {
        if (active) setLoadError("Could not load WhatsApp settings.");
      });
    const unsubscribe = api.subscribeToWhatsAppChannels((next) => {
      if (!active || next.conversationId !== loadRequest.conversationId) return;
      setView(next);
      if (next.phase === "connected") {
        setShowPhoneForm(false);
        setBotPhoneInput("");
      }
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [api, loadRequest]);

  async function startPairing(method: WhatsAppPairingMethod, phoneNumber?: string) {
    setBusy(method === "qr" ? "pair_qr" : "pair_code");
    setError("");
    setNotice("");
    try {
      const result = await api.startWispWhatsAppPairing({
        conversationId,
        method,
        ...(phoneNumber ? { phoneNumber } : {}),
      });
      if (!result.ok) {
        setError(result.error.message);
        return;
      }
      setView(result.value);
    } catch {
      setError("Could not start WhatsApp pairing.");
    } finally {
      setBusy(null);
    }
  }

  async function cancelPairing() {
    setBusy("cancel");
    setError("");
    setNotice("");
    try {
      const result = await api.cancelWispWhatsAppPairing({ conversationId });
      if (!result.ok) {
        setError(result.error.message);
        return;
      }
      setView(result.value);
      setNotice("Pairing canceled.");
    } catch {
      setError("Could not cancel pairing.");
    } finally {
      setBusy(null);
    }
  }

  async function disconnect() {
    setBusy("disconnect");
    setError("");
    setNotice("");
    try {
      const result = await api.disconnectWispWhatsApp({ conversationId });
      if (!result.ok) {
        setError(result.error.message);
        return;
      }
      setView(result.value);
      setNotice("WhatsApp disconnected and session cleared.");
    } catch {
      setError("Could not disconnect WhatsApp.");
    } finally {
      setBusy(null);
    }
  }

  async function saveAllowlist(nextAllowed: string[], successMessage: string) {
    setBusy("allowlist");
    setAllowError("");
    setError("");
    setNotice("");
    try {
      const result = await api.saveWispWhatsAppAllowlist({
        conversationId,
        allowedUsers: nextAllowed,
      });
      if (!result.ok) {
        setAllowError(result.error.message);
        return;
      }
      setView(result.value);
      setAllowInput("");
      setNotice(successMessage);
    } catch {
      setAllowError("Could not save allowed numbers.");
    } finally {
      setBusy(null);
    }
  }

  function handleAddAllowedNumber() {
    if (!view) return;
    const normalized = normalizeWhatsAppPhone(allowInput);
    if (!normalized) {
      setAllowError("Enter a phone number with country code (7 to 15 digits).");
      return;
    }
    if (view.allowedUsers.includes(normalized)) {
      setAllowError("That phone number is already in the allowlist.");
      return;
    }
    if (view.allowedUsers.length >= MAX_WHATSAPP_ALLOWED_USERS) {
      setAllowError(`At most ${MAX_WHATSAPP_ALLOWED_USERS} numbers can be allowed.`);
      return;
    }
    void saveAllowlist([...view.allowedUsers, normalized], `Added ${formatWhatsAppPhone(normalized)}.`);
  }

  function handleRemoveAllowedNumber(digits: string) {
    if (!view) return;
    void saveAllowlist(
      view.allowedUsers.filter((entry) => entry !== digits),
      `Removed ${formatWhatsAppPhone(digits)}.`,
    );
  }

  function handleRequestPairingCode() {
    const normalized = normalizeWhatsAppPhone(botPhoneInput);
    if (!normalized) {
      setError("Enter the bot's phone number with country code (7 to 15 digits).");
      return;
    }
    void startPairing("pairing_code", normalized);
  }

  if (!view) {
    return loadError ? (
      <div className="flex flex-col items-start gap-2">
        <FieldError>{loadError}</FieldError>
        <Button variant="outline" size="sm" onClick={() => setLoadRequest({ conversationId })}>
          Retry
        </Button>
      </div>
    ) : (
      <FormStatus pending="Loading WhatsApp settings…" />
    );
  }

  const isPairing = view.phase === "pairing";
  const isActive = view.phase === "connected" || view.phase === "connecting" || view.phase === "reconnecting";
  const canStartPairing = view.secureStorageAvailable && !isPairing && !isActive;

  return (
    <FieldGroup className="gap-4">
      <Field>
        <FieldContent>
          <FieldTitle className="flex items-center gap-2">
            <span className={`size-2 rounded-full ${statusTone(view.phase)}`} aria-hidden="true" />
            <span>Dedicated bot number</span>
          </FieldTitle>
          <FieldDescription>
            Pair a dedicated WhatsApp number for this Wisp only. Never link your personal WhatsApp account. Uses the
            unofficial WhatsApp Web protocol; session credentials stay encrypted on this server.
          </FieldDescription>
        </FieldContent>
      </Field>

      <div className="rounded-lg border border-border bg-muted/30 p-3 text-sm">
        <div className="flex items-center gap-2 font-medium text-foreground">
          <MessageCircleIcon className="size-4 flex-none text-dim" aria-hidden="true" />
          <span>{phaseSummary(view)}</span>
        </div>
        {view.message ? <p className="mt-1.5 text-xs text-muted-foreground">{view.message}</p> : null}

        {!view.secureStorageAvailable ? (
          <FieldError className="mt-2">
            Secure credential storage is unavailable on this server. WhatsApp sessions cannot be saved.
          </FieldError>
        ) : null}

        {isPairing ? (
          <div className="mt-3 flex flex-col gap-3">
            {view.pairing?.method === "qr" ? (
              view.pairing.qr ? (
                <div className="flex flex-col items-start gap-2">
                  <WhatsAppQrSvg value={view.pairing.qr} />
                  <p className="text-xs text-muted-foreground">
                    Open WhatsApp on the bot's phone → Settings → Linked Devices → Link a Device, and scan this QR code.
                  </p>
                </div>
              ) : (
                <p className="text-xs text-muted-foreground">Waiting for WhatsApp to issue a QR code…</p>
              )
            ) : view.pairing?.pairingCode ? (
              <div className="flex flex-col gap-1.5">
                <p className="text-xs text-muted-foreground">
                  Enter this code on the bot's phone in WhatsApp → Settings → Linked Devices → Link with phone number:
                </p>
                <div className="inline-flex w-fit rounded-md border border-border bg-background px-3 py-1.5 font-mono text-base font-semibold tracking-widest">
                  {view.pairing.pairingCode}
                </div>
              </div>
            ) : (
              <p className="text-xs text-muted-foreground">Requesting pairing code from WhatsApp…</p>
            )}
            <div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={busy !== null}
                onClick={() => void cancelPairing()}
              >
                {busy === "cancel" ? "Canceling…" : "Cancel pairing"}
              </Button>
            </div>
          </div>
        ) : null}

        {canStartPairing ? (
          <div className="mt-3 flex flex-col gap-2.5">
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                size="sm"
                disabled={busy !== null}
                onClick={() => {
                  setShowPhoneForm(false);
                  void startPairing("qr");
                }}
              >
                <QrCodeIcon className="mr-1.5 size-3.5" aria-hidden="true" />
                {busy === "pair_qr" ? "Starting…" : "Pair with QR code"}
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={busy !== null}
                onClick={() => {
                  setError("");
                  setShowPhoneForm((open) => !open);
                }}
              >
                <SmartphoneIcon className="mr-1.5 size-3.5" aria-hidden="true" />
                Pair with phone number
              </Button>
            </div>
            {showPhoneForm ? (
              <div className="flex flex-col gap-2 rounded-md border border-border bg-background p-2.5">
                <label className="text-xs font-medium" htmlFor={`whatsapp-bot-phone-${conversationId}`}>
                  Bot phone number (with country code)
                </label>
                <div className="flex gap-2">
                  <Input
                    id={`whatsapp-bot-phone-${conversationId}`}
                    type="tel"
                    placeholder="+55 11 99999-9999"
                    value={botPhoneInput}
                    disabled={busy !== null}
                    onChange={(event) => {
                      setBotPhoneInput(event.target.value);
                      if (error) setError("");
                    }}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") {
                        event.preventDefault();
                        handleRequestPairingCode();
                      }
                    }}
                  />
                  <Button type="button" size="sm" disabled={busy !== null} onClick={handleRequestPairingCode}>
                    {busy === "pair_code" ? "Requesting…" : "Get code"}
                  </Button>
                </div>
              </div>
            ) : null}
          </div>
        ) : null}

        {isActive ? (
          <div className="mt-3">
            <ConfirmAction
              label="Disconnect"
              confirmLabel="Disconnect WhatsApp"
              pendingLabel="Disconnecting…"
              pending={busy === "disconnect"}
              disabled={busy !== null}
              variant="outline"
              description="Signs this Wisp out of WhatsApp and removes its encrypted session. Your allowed senders list is kept."
              onConfirm={() => void disconnect()}
            />
          </div>
        ) : null}
      </div>

      <Field>
        <FieldContent>
          <FieldTitle>Allowed senders</FieldTitle>
          <FieldDescription>
            Only phone numbers listed here can talk to this Wisp on WhatsApp. Group chats are ignored, and an empty list
            blocks everyone.
          </FieldDescription>
        </FieldContent>
        <div className="mt-2 flex gap-2">
          <Input
            aria-label="Allowed phone number"
            type="tel"
            placeholder="+55 11 99999-9999"
            value={allowInput}
            disabled={busy !== null}
            onChange={(event) => {
              setAllowInput(event.target.value);
              if (allowError) setAllowError("");
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                handleAddAllowedNumber();
              }
            }}
          />
          <Button type="button" variant="outline" size="sm" disabled={busy !== null} onClick={handleAddAllowedNumber}>
            Add
          </Button>
        </div>
        {allowError ? <FieldError>{allowError}</FieldError> : null}
        {view.allowedUsers.length === 0 ? (
          <p className="mt-2 text-xs text-muted-foreground">
            No numbers allowed yet. Messages from everyone are ignored until you add at least one number.
          </p>
        ) : (
          <ul className="mt-2 flex flex-col gap-1.5" aria-label="Allowed WhatsApp numbers">
            {view.allowedUsers.map((digits) => (
              <li
                key={digits}
                className="flex items-center justify-between gap-2 rounded-md border border-border px-2.5 py-1.5 text-xs"
              >
                <span className="font-mono">{formatWhatsAppPhone(digits)}</span>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={`Remove ${formatWhatsAppPhone(digits)}`}
                  disabled={busy !== null}
                  onClick={() => handleRemoveAllowedNumber(digits)}
                >
                  <Trash2Icon className="size-3.5" aria-hidden="true" />
                </Button>
              </li>
            ))}
          </ul>
        )}
      </Field>

      <FormStatus error={error} notice={notice} />
    </FieldGroup>
  );
}

function WhatsAppQrSvg({ value }: { value: string }) {
  const { data, size } = encode(value, { ecc: "M", border: 2 });
  let path = "";
  data.forEach((row, y) =>
    row.forEach((dark, x) => {
      if (dark) path += `M${x} ${y}h1v1h-1z`;
    }),
  );
  return (
    <svg
      role="img"
      aria-label="WhatsApp pairing QR code"
      viewBox={`0 0 ${size} ${size}`}
      shapeRendering="crispEdges"
      className="size-44 flex-none rounded-md bg-white"
    >
      <path d={path} fill="#000" />
    </svg>
  );
}
