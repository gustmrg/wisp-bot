/** Fail-closed sender allowlist with multi-device LID resolution (ADR 053). */

/** Strips WhatsApp device suffixes, JID domains, whitespace, and leading `+`. */
export function normalizeWhatsAppIdentifier(value: string | undefined | null): string {
  return String(value ?? "")
    .trim()
    .replace(/:.*@/, "@")
    .replace(/@.*/, "")
    .replace(/^\+/, "");
}

/** Extracts normalized phone digits from a standard WhatsApp user JID, or undefined for opaque LIDs. */
export function extractWhatsAppPhoneFromJid(jid: string | undefined | null): string | undefined {
  const raw = String(jid ?? "").trim();
  if (!raw || raw.endsWith("@lid") || raw.endsWith("@g.us") || raw.endsWith("@broadcast")) {
    return undefined;
  }
  const normalized = normalizeWhatsAppIdentifier(raw);
  return /^\d{7,15}$/.test(normalized) ? normalized : undefined;
}

/** Returns true for group, broadcast, status, or newsletter JIDs (rejected in v1 bot mode). */
export function isGroupOrBroadcastJid(jid: string | undefined | null): boolean {
  const raw = String(jid ?? "")
    .trim()
    .toLowerCase();
  if (!raw) return true;
  return (
    raw.endsWith("@g.us") || raw.endsWith("@broadcast") || raw.endsWith("@newsletter") || raw === "status@broadcast"
  );
}

export type LidMappingLookup = (mappingKey: string) => Promise<string | null> | string | null;

/**
 * Transitively expands a WhatsApp identifier across `lid-mapping-<id>` and
 * `lid-mapping-<id>_reverse` entries so allowlists match whether WhatsApp
 * delivers a phone JID or an opaque `@lid`.
 */
export async function expandWhatsAppIdentifiers(
  identifier: string | undefined | null,
  lookupLidMapping?: LidMappingLookup,
): Promise<Set<string>> {
  const normalized = normalizeWhatsAppIdentifier(identifier);
  const resolved = new Set<string>();
  if (!normalized) return resolved;

  const queue = [normalized];
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (!current || resolved.has(current)) continue;
    resolved.add(current);
    if (!lookupLidMapping) continue;

    for (const suffix of ["", "_reverse"] as const) {
      const mapped = await lookupLidMapping(`${current}${suffix}`);
      const clean = normalizeWhatsAppIdentifier(mapped);
      if (clean && !resolved.has(clean)) {
        queue.push(clean);
      }
    }
  }
  return resolved;
}

export interface AllowedSenderCheck {
  senderId: string;
  /** Baileys `remoteJidAlt` or `participantAlt`, when WhatsApp supplies a phone alias beside a `@lid`. */
  senderAltId?: string;
  allowedUsers: ReadonlyArray<string>;
  lookupLidMapping?: LidMappingLookup;
}

/**
 * Checks whether an inbound sender is explicitly allowlisted for this Wisp.
 * Fail-closed: an empty allowlist always returns false.
 */
export async function isAllowedWhatsAppSender(check: AllowedSenderCheck): Promise<boolean> {
  if (check.allowedUsers.length === 0) return false;
  const allowed = new Set(check.allowedUsers.map((entry) => normalizeWhatsAppIdentifier(entry)).filter(Boolean));
  if (allowed.size === 0) return false;

  for (const candidate of [check.senderId, check.senderAltId]) {
    if (!candidate) continue;
    const aliases = await expandWhatsAppIdentifiers(candidate, check.lookupLidMapping);
    for (const alias of aliases) {
      if (allowed.has(alias)) return true;
    }
  }
  return false;
}
