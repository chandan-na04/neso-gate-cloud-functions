import { createHmac, randomInt, timingSafeEqual } from "node:crypto";
import { FieldValue, Timestamp } from "firebase-admin/firestore";
import * as logger from "firebase-functions/logger";
import { defineString } from "firebase-functions/params";
import { HttpsError, onCall } from "firebase-functions/v2/https";
import { z } from "zod";
import { db } from "./config.js";
import { isPhoneVerified, normalizePhone, saveVerifiedPhone } from "./phone.js";
import { sendWhatsappOtp } from "./whatsapp.js";

const OTP_HASH_SECRET = defineString("OTP_HASH_SECRET");

const MAX_ATTEMPTS = 3;
const MAX_SENDS = 10;
const RESEND_COOLDOWN_MS = 30 * 1000;
const CODE_TTL_MS = 10 * 60 * 1000;
/** Limits reset after this long. */
const LIMIT_WINDOW_MS = 24 * 60 * 60 * 1000;

interface PhoneOtpDoc {
  phone: string;
  otpHash?: string;
  attempts: number;
  sendCount: number;
  expiresAt: Timestamp;
  lastSentAt: Timestamp;
  purgeAt: Timestamp;
}

const sendInput = z.object({ phone: z.string().max(20) });
const verifyInput = sendInput.extend({ otp: z.string().regex(/^\d{6}$/) });

const hashOtp = (uid: string, phone: string, otp: string) =>
  createHmac("sha256", OTP_HASH_SECRET.value())
    .update(`${uid}:${phone}:${otp}`)
    .digest("hex");

function formatWait(sec: number): string {
  if (sec >= 3600) {
    const h = Math.ceil(sec / 3600);
    return `${h} hour${h > 1 ? "s" : ""}`;
  }
  const m = Math.max(Math.ceil(sec / 60), 1);
  return `${m} minute${m > 1 ? "s" : ""}`;
}

const otpRef = (uid: string) => db().doc(`phoneOtps/${uid}`);

/** TTL deletion can lag, so an outdated doc is treated as absent. */
function liveDoc(data: unknown, now: number): PhoneOtpDoc | undefined {
  const doc = data as PhoneOtpDoc | undefined;
  return doc && doc.purgeAt.toMillis() > now ? doc : undefined;
}

function parseRequest<T extends { phone: string }>(
  schema: z.ZodType<T>,
  data: unknown,
): T {
  const parsed = schema.safeParse(data);
  const phone = parsed.success ? normalizePhone(parsed.data.phone) : null;
  if (!parsed.success || !phone) {
    throw new HttpsError("invalid-argument", "Invalid request.");
  }
  return { ...parsed.data, phone };
}

export const gateSendOtp = onCall({ maxInstances: 20 }, async (request) => {
  const uid = request.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Sign in to continue.");
  const { phone } = parseRequest(sendInput, request.data);

  if (await isPhoneVerified(uid, phone)) {
    return { status: "already_verified" as const };
  }

  const otp = String(randomInt(0, 1_000_000)).padStart(6, "0");
  const ref = otpRef(uid);

  // The send is counted before the message goes out, so parallel calls
  // cannot get past the cooldown or the limit.
  const blocked = await db().runTransaction(async (tx) => {
    const now = Date.now();
    const doc = liveDoc((await tx.get(ref)).data(), now);
    const attempts = doc?.attempts ?? 0;
    const sendCount = doc?.sendCount ?? 0;
    const attemptsLeft = Math.max(MAX_ATTEMPTS - attempts, 0);

    if (attemptsLeft === 0 || sendCount >= MAX_SENDS) {
      const retryAfterSec = doc
        ? Math.max(Math.ceil((doc.purgeAt.toMillis() - now) / 1000), 1)
        : 0;
      const sendLimitHit = sendCount >= MAX_SENDS;
      return {
        status: "exhausted" as const,
        reason: sendLimitHit ? ("send_limit" as const) : ("attempts" as const),
        message: sendLimitHit
          ? `You have requested the maximum of ${MAX_SENDS} OTPs. Please try again in ${formatWait(retryAfterSec)}.`
          : `Too many incorrect attempts. Please try again in ${formatWait(retryAfterSec)}.`,
        retryAfterSec,
        attemptsLeft,
        canContinue: true,
      };
    }
    const wait = doc ? doc.lastSentAt.toMillis() + RESEND_COOLDOWN_MS - now : 0;
    if (wait > 0) {
      return {
        status: "wait" as const,
        resendAfterSec: Math.ceil(wait / 1000),
        attemptsLeft,
        canContinue: false,
      };
    }

    const next: PhoneOtpDoc = {
      phone,
      otpHash: hashOtp(uid, phone, otp),
      attempts,
      sendCount: sendCount + 1,
      expiresAt: Timestamp.fromMillis(now + CODE_TTL_MS),
      lastSentAt: Timestamp.fromMillis(now),
      purgeAt: doc?.purgeAt ?? Timestamp.fromMillis(now + LIMIT_WINDOW_MS),
    };
    tx.set(ref, next);
    return null;
  });
  if (blocked) return blocked;

  try {
    await sendWhatsappOtp(phone, otp);
  } catch (err) {
    logger.error("gateSendOtp: WhatsApp send failed", {
      uid,
      err: err instanceof Error ? err.message : String(err),
    });
    return { status: "send_failed" as const, canContinue: true };
  }

  return {
    status: "sent" as const,
    resendAfterSec: RESEND_COOLDOWN_MS / 1000,
    expiresInSec: CODE_TTL_MS / 1000,
    canContinue: false,
  };
});

export const gateVerifyOtp = onCall({ maxInstances: 20 }, async (request) => {
  const uid = request.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Sign in to continue.");
  const { phone, otp } = parseRequest(verifyInput, request.data);
  const ref = otpRef(uid);

  // Failures are returned, not thrown: a throw would roll back the count.
  const result = await db().runTransaction(async (tx) => {
    const now = Date.now();
    const doc = liveDoc((await tx.get(ref)).data(), now);
    const attemptsLeft = Math.max(MAX_ATTEMPTS - (doc?.attempts ?? 0), 0);

    if (attemptsLeft === 0) {
      return {
        verified: false as const,
        reason: "exhausted" as const,
        attemptsLeft,
        canContinue: true,
      };
    }
    if (
      !doc?.otpHash ||
      doc.phone !== phone ||
      doc.expiresAt.toMillis() < now
    ) {
      return {
        verified: false as const,
        reason: "expired" as const,
        attemptsLeft,
        canContinue: (doc?.sendCount ?? 0) >= MAX_SENDS,
      };
    }
    const matches = timingSafeEqual(
      Buffer.from(doc.otpHash, "hex"),
      Buffer.from(hashOtp(uid, phone, otp), "hex"),
    );
    if (!matches) {
      tx.update(ref, { attempts: FieldValue.increment(1) });
      return {
        verified: false as const,
        reason: "wrong_code" as const,
        attemptsLeft: attemptsLeft - 1,
        canContinue: attemptsLeft === 1,
      };
    }
    return { verified: true as const };
  });

  if (result.verified) {
    // Saved before the code is used up, so a failed write can be retried.
    await saveVerifiedPhone(uid, phone);
    await ref.update({ otpHash: FieldValue.delete() });
    logger.info("gateVerifyOtp: phone verified", { uid });
  }
  return result;
});
