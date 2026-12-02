/** Per-Wisp WhatsApp channel contracts and pure phone normalization helpers (ADR 053). */

export const MAX_WHATSAPP_ALLOWED_USERS = 100;
export const MIN_WHATSAPP_PHONE_DIGITS = 7;
export const MAX_WHATSAPP_PHONE_DIGITS = 15;

export type WhatsAppChannelPhase =
  | "disconnected"
  | "pairing"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "logged_out"
  | "error";

export type WhatsAppPairingMethod = "qr" | "pairing_code";

export interface WhatsAppPairingView {
  method: WhatsAppPairingMethod;
  /** Raw QR payload for rendering with `uqr` while `method === "qr"`. */
  qr?: string;
  /** 8-character WhatsApp pairing code while `method === "pairing_code"`. */
  pairingCode?: string;
  /** Normalized bot phone number requested for `pairing_code`. */
  phoneNumber?: string;
}

export interface WhatsAppChannelView {
  conversationId: string;
  phase: WhatsAppChannelPhase;
  /** Linked dedicated bot phone number (normalized digits) when known. */
  phoneNumber?: string;
  /** Linked WhatsApp account display name when known. */
  accountName?: string;
  /** Explicitly allowed sender phone numbers (digits only, without `+`). Empty denies all senders. */
  allowedUsers: string[];
  /** Active pairing challenge while `phase === "pairing"`. */
  pairing?: WhatsAppPairingView;
  /** Sanitized status or failure message for the UI. */
  message?: string;
  /** Whether encrypted session storage is available on the server. */
  secureStorageAvailable: boolean;
  /** ISO timestamp of the last successful connection. */
  lastConnectedAt?: string;
}

export interface GetWispWhatsAppRequest {
  conversationId: string;
}

export interface StartWispWhatsAppPairingRequest {
  conversationId: string;
  method: WhatsAppPairingMethod;
  /** Required when `method === "pairing_code"`: the dedicated bot phone number with country code. */
  phoneNumber?: string;
}

export interface CancelWispWhatsAppPairingRequest {
  conversationId: string;
}

export interface DisconnectWispWhatsAppRequest {
  conversationId: string;
}

export interface SaveWispWhatsAppAllowlistRequest {
  conversationId: string;
  allowedUsers: ReadonlyArray<string>;
}

/**
 * Normalizes a phone number into international digits without `+` (7–15 digits).
 * Rejects JIDs with non-numeric prefixes or malformed inputs.
 */
export function normalizeWhatsAppPhone(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const withoutDomain = trimmed.replace(/:.*@/, "@").replace(/@.*/, "");
  if (!/^\+?[\d\s().-]+$/.test(withoutDomain)) return null;
  const digits = withoutDomain.replace(/\D/g, "");
  if (digits.length < MIN_WHATSAPP_PHONE_DIGITS || digits.length > MAX_WHATSAPP_PHONE_DIGITS) {
    return null;
  }
  return digits;
}

/** Formats normalized international digits for display. */
export function formatWhatsAppPhone(digits: string): string {
  const cleaned = digits.replace(/\D/g, "");
  return cleaned ? `+${cleaned}` : digits;
}
