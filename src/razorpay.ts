import { createHmac, timingSafeEqual } from "node:crypto";
import Razorpay from "razorpay";
import { RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET } from "./config.js";

export const razorpayClient = () =>
  new Razorpay({
    key_id: RAZORPAY_KEY_ID.value(),
    key_secret: RAZORPAY_KEY_SECRET.value(),
  });

export const hmacHex = (secret: string, data: string | Buffer) =>
  createHmac("sha256", secret).update(data).digest("hex");

export const safeEqualHex = (a: string, b: string) => {
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  return ba.length === bb.length && timingSafeEqual(ba, bb);
};

export interface RazorpayPaymentEntity {
  id: string;
  order_id: string;
  amount: number;
  currency: string;
  status: string;
  method?: string;
  fee?: number;
  tax?: number;
  created_at?: number;
  notes?: Record<string, string> | unknown[];
  acquirer_data?: Record<string, unknown>;
  error_description?: string;
}

// Razorpay returns [] instead of {} when there are no notes.
export const noteOf = (notes: RazorpayPaymentEntity["notes"], key: string) =>
  notes && !Array.isArray(notes) ? notes[key] : undefined;

/**
 * Error objects serialize to `{}` in Cloud Logging (their fields are not
 * enumerable). Razorpay SDK errors are plain objects with statusCode/error.
 * Flatten both into something readable.
 */
export const errInfo = (err: unknown) => {
  if (err instanceof Error) {
    const e = err as Error & { code?: unknown; details?: unknown };
    return {
      name: e.name,
      message: e.message,
      code: e.code ?? null,
      details: e.details ?? null,
      stack: e.stack ?? null,
    };
  }
  try {
    return JSON.parse(JSON.stringify(err));
  } catch {
    return String(err);
  }
};
