import { QrCodeIcon, SmartphoneIcon, XIcon } from "@/components/icons";
import { useEffect, useState } from "react";
import { encode } from "uqr";

import { ConfirmAction } from "@/components/settings/settings-primitives";
import { Button } from "@/components/ui/button";
import { InfoTip } from "@/components/info-tip";
import { Field, FieldError, FieldGroup, FieldTitle } from "@/components/ui/field";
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

/** Per-Wisp dedicated WhatsApp bot channel settings. */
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

  function handleAddAllowedNumbers() {
    if (!view) return;
    const entries = splitPhoneList(allowInput);
    const invalid = entries.filter((entry) => !normalizeWhatsAppPhone(entry));
    if (!entries.length || invalid.length) {
      setAllowError(
        `${invalid.length ? `Check ${invalid.join(", ")}: enter` : "Enter"} each number with its country code (7 to 15 digits).`,
      );
      return;
    }
    const added = [...new Set(entries.map((entry) => normalizeWhatsAppPhone(entry)!))].filter(
      (digits) => !view.allowedUsers.includes(digits),
    );
    if (!added.length) {
      setAllowError(entries.length === 1 ? "That number is already allowed." : "Those numbers are already allowed.");
      return;
    }
    if (view.allowedUsers.length + added.length > MAX_WHATSAPP_ALLOWED_USERS) {
      setAllowError(`At most ${MAX_WHATSAPP_ALLOWED_USERS} numbers can be allowed.`);
      return;
    }
    void saveAllowlist(
      [...view.allowedUsers, ...added],
      added.length === 1 ? `Added ${formatWhatsAppPhone(added[0]!)}.` : `Added ${added.length} numbers.`,
    );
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
    <FieldGroup className="gap-5">
      <section aria-label="WhatsApp connection" className="flex flex-col gap-3">
        <div className="flex items-center gap-2" role="status">
          <span className={`size-2 flex-none rounded-full ${statusTone(view.phase)}`} aria-hidden="true" />
          <span className="min-w-0 font-medium text-foreground">{phaseSummary(view)}</span>
          <InfoTip label="About the WhatsApp bot number">
            Pair a dedicated WhatsApp number for this Wisp only. Never link your personal WhatsApp account. Uses the
            unofficial WhatsApp Web protocol; session credentials stay encrypted on this server.
          </InfoTip>
        </div>
        {view.message ? <p className="-mt-1.5 text-xs text-muted-foreground">{view.message}</p> : null}

        {!view.secureStorageAvailable ? (
          <FieldError>
            Secure credential storage is unavailable on this server. WhatsApp sessions cannot be saved.
          </FieldError>
        ) : null}

        {isPairing ? (
          <div className="flex flex-col items-start gap-3">
            {view.pairing?.method === "qr" ? (
              view.pairing.qr ? (
                <>
                  <WhatsAppQrSvg value={view.pairing.qr} />
                  <p className="text-xs text-muted-foreground">
                    On the bot's phone: WhatsApp → Settings → Linked Devices → Link a Device.
                  </p>
                </>
              ) : (
                <p className="text-xs text-muted-foreground">Waiting for WhatsApp to issue a QR code…</p>
              )
            ) : view.pairing?.pairingCode ? (
              <>
                <div className="inline-flex w-fit rounded-md border border-border bg-background px-3 py-1.5 font-mono text-base font-semibold tracking-widest">
                  {view.pairing.pairingCode}
                </div>
                <p className="text-xs text-muted-foreground">
                  On the bot's phone: WhatsApp → Settings → Linked Devices → Link with phone number.
                </p>
              </>
            ) : (
              <p className="text-xs text-muted-foreground">Requesting pairing code from WhatsApp…</p>
            )}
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
        ) : null}

        {canStartPairing ? (
          <div className="flex flex-col gap-2.5">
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
              <div className="flex gap-2">
                <Input
                  id={`whatsapp-bot-phone-${conversationId}`}
                  aria-label="Bot phone number"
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
            ) : null}
          </div>
        ) : null}

        {isActive ? (
          <div>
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
      </section>

      <Field className="border-t border-border pt-4">
        <FieldTitle className="flex items-center gap-1">
          <span>Allowed senders</span>
          <InfoTip label="About allowed senders">
            Only these numbers can talk to this Wisp on WhatsApp. Group chats are ignored, and an empty list blocks
            everyone. Paste several numbers separated by commas or new lines to add them at once.
          </InfoTip>
        </FieldTitle>
        <div className="flex gap-2">
          <Input
            aria-label="Allowed phone numbers"
            type="tel"
            placeholder="+55 11 99999-9999, …"
            value={allowInput}
            disabled={busy !== null}
            onChange={(event) => {
              setAllowInput(event.target.value);
              if (allowError) setAllowError("");
            }}
            onPaste={(event) => {
              const pasted = event.clipboardData.getData("text");
              if (!/[\r\n]/.test(pasted)) return;
              const input = event.currentTarget;
              const { selectionStart, selectionEnd } = input;
              if (selectionStart === null || selectionEnd === null) return;
              event.preventDefault();
              input.setRangeText(pasted.replace(/[\r\n]+/g, ", "), selectionStart, selectionEnd, "end");
              setAllowInput(input.value);
              if (allowError) setAllowError("");
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                handleAddAllowedNumbers();
              }
            }}
          />
          <Button type="button" variant="outline" size="sm" disabled={busy !== null} onClick={handleAddAllowedNumbers}>
            Add
          </Button>
        </div>
        {allowError ? <FieldError>{allowError}</FieldError> : null}
        {view.allowedUsers.length === 0 ? (
          <p className="text-xs text-muted-foreground">No numbers yet, so everyone is ignored.</p>
        ) : (
          <ul className="flex flex-wrap gap-1.5" aria-label="Allowed WhatsApp numbers">
            {view.allowedUsers.map((digits) => (
              <li
                key={digits}
                className="inline-flex items-center gap-0.5 rounded-full border border-border py-0.5 pr-0.5 pl-2.5 font-mono text-xs"
              >
                {formatWhatsAppPhone(digits)}
                <button
                  type="button"
                  aria-label={`Remove ${formatWhatsAppPhone(digits)}`}
                  disabled={busy !== null}
                  onClick={() => handleRemoveAllowedNumber(digits)}
                  className="inline-flex size-5 items-center justify-center rounded-full text-dim outline-none hover:bg-muted hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 disabled:opacity-50"
                >
                  <XIcon className="size-3" aria-hidden="true" />
                </button>
              </li>
            ))}
          </ul>
        )}
      </Field>

      <FormStatus error={error} notice={notice} />
    </FieldGroup>
  );
}

/** The entries of a pasted or typed list of numbers, apart at commas, semicolons and line breaks. */
function splitPhoneList(text: string): string[] {
  return text
    .split(/[,;\r\n]+/)
    .map((entry) => entry.trim())
    .filter(Boolean);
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
