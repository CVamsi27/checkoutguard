import crypto from "node:crypto";
import type { AlertChannelKind } from "../shared/types.ts";

const DEV_MASTER_KEY_FALLBACK = crypto
  .createHash("sha256")
  .update("checkoutguard-dev-master-key-v1-local-only", "utf8")
  .digest();

const ENVELOPE_VERSION = 1;
const ENVELOPE_ALG = "aes-256-gcm-envelope";

interface EncryptedEnvelope {
  v: number;
  alg: string;
  dekIv: string;
  dekTag: string;
  wrappedDek: string;
  dataIv: string;
  dataTag: string;
  ciphertext: string;
}

export interface WebhookSignature {
  timestamp: string;
  signatureHeader: string;
  v1: string;
  headers: {
    "X-CheckoutGuard-Timestamp": string;
    "X-CheckoutGuard-Signature": string;
  };
}

export interface WebhookVerificationResult {
  valid: boolean;
  reason?: string;
  timestamp?: number;
}

export function resolveMasterKey(masterKeyOverride?: string | Buffer): Buffer {
  if (Buffer.isBuffer(masterKeyOverride)) {
    if (masterKeyOverride.length !== 32) {
      throw new Error("Master key Buffer must be exactly 32 bytes");
    }
    return masterKeyOverride;
  }

  const raw =
    typeof masterKeyOverride === "string"
      ? masterKeyOverride.trim()
      : (process.env.CHECKOUTGUARD_MASTER_KEY_V1 ?? "").trim();

  if (!raw) {
    if (process.env.NODE_ENV === "production") {
      throw new Error(
        "CHECKOUTGUARD_MASTER_KEY_V1 is required when NODE_ENV=production",
      );
    }
    return DEV_MASTER_KEY_FALLBACK;
  }

  if (/^[0-9a-fA-F]{64}$/.test(raw)) {
    return Buffer.from(raw, "hex");
  }

  if (/^[A-Za-z0-9+/]+={0,2}$/.test(raw)) {
    const decoded = Buffer.from(raw, "base64");
    if (decoded.length === 32) {
      return decoded;
    }
  }

  if (Buffer.byteLength(raw, "utf8") === 32) {
    return Buffer.from(raw, "utf8");
  }

  throw new Error(
    "CHECKOUTGUARD_MASTER_KEY_V1 must be 32 bytes (64 hex chars, base64-encoded 32 bytes, or 32-byte UTF-8 string)",
  );
}

export function encryptChannelConfig(
  config: Record<string, unknown>,
  workspaceId: string,
  channelId: string,
  masterKeyOverride?: string | Buffer,
): string {
  if (!workspaceId || !channelId) {
    throw new Error("workspaceId and channelId are required for AAD binding");
  }

  const kek = resolveMasterKey(masterKeyOverride);
  const dek = crypto.randomBytes(32);
  const aad = Buffer.from(`${workspaceId}:${channelId}`, "utf8");

  const dataIv = crypto.randomBytes(12);
  const dataCipher = crypto.createCipheriv("aes-256-gcm", dek, dataIv);
  dataCipher.setAAD(aad);
  const plaintext = Buffer.from(JSON.stringify(config), "utf8");
  const ciphertext = Buffer.concat([
    dataCipher.update(plaintext),
    dataCipher.final(),
  ]);
  const dataTag = dataCipher.getAuthTag();

  const dekIv = crypto.randomBytes(12);
  const dekCipher = crypto.createCipheriv("aes-256-gcm", kek, dekIv);
  dekCipher.setAAD(aad);
  const wrappedDek = Buffer.concat([dekCipher.update(dek), dekCipher.final()]);
  const dekTag = dekCipher.getAuthTag();

  const envelope: EncryptedEnvelope = {
    v: ENVELOPE_VERSION,
    alg: ENVELOPE_ALG,
    dekIv: dekIv.toString("base64url"),
    dekTag: dekTag.toString("base64url"),
    wrappedDek: wrappedDek.toString("base64url"),
    dataIv: dataIv.toString("base64url"),
    dataTag: dataTag.toString("base64url"),
    ciphertext: ciphertext.toString("base64url"),
  };

  return JSON.stringify(envelope);
}

export function decryptChannelConfig<T = Record<string, unknown>>(
  encryptedPayload: string | Uint8Array,
  workspaceId: string,
  channelId: string,
  masterKeyOverride?: string | Buffer,
): T {
  if (!workspaceId || !channelId) {
    throw new Error("workspaceId and channelId are required for AAD binding");
  }

  const rawJson =
    typeof encryptedPayload === "string"
      ? encryptedPayload
      : Buffer.from(encryptedPayload).toString("utf8");

  let envelope: EncryptedEnvelope;
  try {
    envelope = JSON.parse(rawJson) as EncryptedEnvelope;
  } catch {
    throw new Error("Invalid encrypted channel config envelope");
  }

  if (
    !envelope ||
    envelope.v !== ENVELOPE_VERSION ||
    envelope.alg !== ENVELOPE_ALG
  ) {
    throw new Error("Unsupported encrypted channel config envelope version");
  }

  const kek = resolveMasterKey(masterKeyOverride);
  const aad = Buffer.from(`${workspaceId}:${channelId}`, "utf8");

  const dekDecipher = crypto.createDecipheriv(
    "aes-256-gcm",
    kek,
    Buffer.from(envelope.dekIv, "base64url"),
  );
  dekDecipher.setAAD(aad);
  dekDecipher.setAuthTag(Buffer.from(envelope.dekTag, "base64url"));
  const dek = Buffer.concat([
    dekDecipher.update(Buffer.from(envelope.wrappedDek, "base64url")),
    dekDecipher.final(),
  ]);

  const dataDecipher = crypto.createDecipheriv(
    "aes-256-gcm",
    dek,
    Buffer.from(envelope.dataIv, "base64url"),
  );
  dataDecipher.setAAD(aad);
  dataDecipher.setAuthTag(Buffer.from(envelope.dataTag, "base64url"));
  const plaintext = Buffer.concat([
    dataDecipher.update(Buffer.from(envelope.ciphertext, "base64url")),
    dataDecipher.final(),
  ]);

  return JSON.parse(plaintext.toString("utf8")) as T;
}

function maskTail(value: string, tailLength = 4): string {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length <= tailLength) {
    return "••••";
  }
  return `••••${trimmed.slice(-tailLength)}`;
}

function maskUrlValue(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return "••••";

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return maskTail(trimmed, 4);
  }

  const segments = parsed.pathname.split("/").filter(Boolean);
  if (
    parsed.hostname.toLowerCase() === "hooks.slack.com" &&
    segments[0] === "services" &&
    segments.length >= 2
  ) {
    return `${parsed.origin}/services/${maskTail(segments[segments.length - 1], 4)}`;
  }

  if (
    (parsed.hostname.toLowerCase().includes("discord.com") ||
      parsed.hostname.toLowerCase().includes("discordapp.com")) &&
    segments[0] === "api" &&
    segments[1] === "webhooks" &&
    segments.length >= 3
  ) {
    return `${parsed.origin}/api/webhooks/${maskTail(segments[segments.length - 1], 4)}`;
  }

  if (segments.length >= 2) {
    return `${parsed.origin}/${segments[0]}/${maskTail(segments[segments.length - 1], 4)}`;
  }

  if (segments.length === 1) {
    return `${parsed.origin}/${maskTail(segments[0], 4)}`;
  }

  return `${parsed.origin}/••••`;
}

export function maskChannelConfig(
  kind: AlertChannelKind,
  config: Record<string, unknown>,
): string {
  switch (kind) {
    case "slack":
    case "discord": {
      const url = String(config.webhookUrl ?? config.url ?? "");
      return maskUrlValue(url);
    }
    case "telegram": {
      const botToken = String(config.botToken ?? "").trim();
      const tail = botToken.length >= 4 ? botToken.slice(-4) : "";
      const maskedBot = tail ? `bot••••${tail}` : "bot••••";
      const chatId =
        config.chatId !== undefined && config.chatId !== null
          ? String(config.chatId).trim()
          : "";
      return chatId ? `${maskedBot} (chat ${maskTail(chatId, 4)})` : maskedBot;
    }
    case "email": {
      const rawEmail = String(config.to ?? config.email ?? "").trim();
      const atIdx = rawEmail.lastIndexOf("@");
      if (atIdx <= 0) {
        return maskTail(rawEmail, 4);
      }
      const local = rawEmail.slice(0, atIdx);
      const domain = rawEmail.slice(atIdx + 1);
      const dotIdx = domain.lastIndexOf(".");
      const maskedDomain = dotIdx > 0 ? `••••${domain.slice(dotIdx)}` : "••••";
      return `${local}@${maskedDomain}`;
    }
    case "webhook": {
      const url = String(config.url ?? config.webhookUrl ?? "");
      const maskedUrl = maskUrlValue(url);
      const hasSecret =
        typeof config.secret === "string" && config.secret.trim().length > 0;
      return hasSecret ? `${maskedUrl} (HMAC signed)` : maskedUrl;
    }
  }
}

export function signAlertWebhook(
  rawBody: string,
  secret: string,
  timestampSeconds?: number,
): WebhookSignature {
  const ts = Math.floor(timestampSeconds ?? Date.now() / 1000);
  const timestamp = String(ts);
  const v1 = crypto
    .createHmac("sha256", secret)
    .update(`${timestamp}.${rawBody}`, "utf8")
    .digest("hex");
  const signatureHeader = `t=${timestamp},v1=${v1}`;

  return {
    timestamp,
    signatureHeader,
    v1,
    headers: {
      "X-CheckoutGuard-Timestamp": timestamp,
      "X-CheckoutGuard-Signature": signatureHeader,
    },
  };
}

export function verifyAlertWebhookSignature(
  rawBody: string,
  timestampHeader: string | null | undefined,
  signatureHeader: string | null | undefined,
  secret: string,
  toleranceSeconds = 300,
  nowSeconds?: number,
): WebhookVerificationResult {
  if (!secret) {
    return { valid: false, reason: "Webhook secret is required" };
  }
  if (!signatureHeader || !signatureHeader.trim()) {
    return { valid: false, reason: "Missing X-CheckoutGuard-Signature header" };
  }

  let parsedTimestamp: string | null = null;
  const v1Signatures: string[] = [];

  for (const part of signatureHeader.split(",")) {
    const eqIndex = part.indexOf("=");
    if (eqIndex <= 0) continue;
    const key = part.slice(0, eqIndex).trim();
    const val = part.slice(eqIndex + 1).trim();
    if (key === "t" && !parsedTimestamp) {
      parsedTimestamp = val;
    } else if (key === "v1" && val) {
      v1Signatures.push(val);
    }
  }

  if (!parsedTimestamp || !/^\d+$/.test(parsedTimestamp)) {
    return { valid: false, reason: "Invalid timestamp in signature header" };
  }

  if (
    timestampHeader !== undefined &&
    timestampHeader !== null &&
    timestampHeader.trim() !== parsedTimestamp
  ) {
    return {
      valid: false,
      reason: "X-CheckoutGuard-Timestamp does not match signature timestamp",
    };
  }

  if (v1Signatures.length === 0) {
    return { valid: false, reason: "Missing v1 signature" };
  }

  const ts = Number.parseInt(parsedTimestamp, 10);
  const now = Math.floor(nowSeconds ?? Date.now() / 1000);
  if (Math.abs(now - ts) > Math.max(0, toleranceSeconds)) {
    return { valid: false, reason: "Webhook signature timestamp expired" };
  }

  const expectedHex = crypto
    .createHmac("sha256", secret)
    .update(`${parsedTimestamp}.${rawBody}`, "utf8")
    .digest("hex");
  const expectedBuf = Buffer.from(expectedHex, "utf8");

  for (const candidate of v1Signatures) {
    const candidateBuf = Buffer.from(candidate.toLowerCase(), "utf8");
    if (
      candidateBuf.length === expectedBuf.length &&
      crypto.timingSafeEqual(candidateBuf, expectedBuf)
    ) {
      return { valid: true, timestamp: ts };
    }
  }

  return { valid: false, reason: "Webhook signature mismatch" };
}
