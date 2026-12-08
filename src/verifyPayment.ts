import * as logger from "firebase-functions/logger";
import { HttpsError, onCall } from "firebase-functions/v2/https";
import { z } from "zod";
import { RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET, db, isLive } from "./config.js";
import { fulfilPayment } from "./fulfil.js";
import {
  errInfo,
  hmacHex,
  razorpayClient,
  safeEqualHex,
  type RazorpayPaymentEntity,
} from "./razorpay.js";

const input = z.object({
  razorpayOrderId: z.string().min(1),
  razorpayPaymentId: z.string().min(1),
  razorpaySignature: z.string().min(1),
});

/**
 * Fallback for when the webhook is slow: the client sends what Checkout returned.
 * Runs the same idempotent fulfilment as the webhook.
 */
export const gateVerifyPayment = onCall(
  { maxInstances: 20 },
  async (request) => {
    const uid = request.auth?.uid;
    logger.info("verifyPayment: start", { uid: uid ?? null, live: isLive() });
    if (!uid) {
      logger.warn("verifyPayment: rejected, no auth");
      throw new HttpsError("unauthenticated", "Sign in to continue.");
    }

    const parsed = input.safeParse(request.data);
    if (!parsed.success) {
      logger.warn("verifyPayment: invalid request", {
        uid,
        issues: parsed.error.issues.map((i) => ({
          path: i.path.join("."),
          code: i.code,
        })),
      });
      throw new HttpsError("invalid-argument", "Invalid request.");
    }
    const { razorpayOrderId, razorpayPaymentId, razorpaySignature } =
      parsed.data;

    const expected = hmacHex(
      RAZORPAY_KEY_SECRET.value(),
      `${razorpayOrderId}|${razorpayPaymentId}`,
    );
    if (!safeEqualHex(razorpaySignature, expected)) {
      logger.warn("verifyPayment: signature mismatch", {
        uid,
        razorpayOrderId,
        razorpayPaymentId,
      });
      throw new HttpsError(
        "permission-denied",
        "Payment signature is invalid.",
      );
    }

    // Test mode: signature check only, no database access.
    if (!isLive()) {
      return { mode: "test", verified: true, keyId: RAZORPAY_KEY_ID.value() };
    }

    const idx = await db().doc(`orderIndex/${razorpayOrderId}`).get();
    if (!idx.exists || idx.get("uid") !== uid) {
      logger.warn("verifyPayment: order not found or not owned by caller", {
        uid,
        razorpayOrderId,
        indexExists: idx.exists,
      });
      throw new HttpsError("not-found", "Order not found.");
    }

    // Take amount and status from Razorpay, not from the client.
    let payment: RazorpayPaymentEntity;
    try {
      payment = (await razorpayClient().payments.fetch(
        razorpayPaymentId,
      )) as unknown as RazorpayPaymentEntity;
    } catch (err) {
      logger.error("verifyPayment: razorpay payments.fetch failed", {
        uid,
        razorpayOrderId,
        razorpayPaymentId,
        err: errInfo(err),
      });
      throw new HttpsError(
        "unavailable",
        "Could not verify payment. Try again.",
      );
    }
    if (payment.order_id !== razorpayOrderId) {
      logger.warn("verifyPayment: payment belongs to a different order", {
        uid,
        razorpayOrderId,
        razorpayPaymentId,
        paymentOrderId: payment.order_id,
      });
      throw new HttpsError("invalid-argument", "Payment does not match order.");
    }
    if (payment.status !== "captured") {
      logger.info("verifyPayment: payment not captured yet", {
        uid,
        razorpayOrderId,
        razorpayPaymentId,
        status: payment.status,
      });
      return { mode: "live", status: "pending" };
    }

    let result;
    try {
      result = await fulfilPayment(payment);
    } catch (err) {
      logger.error("verifyPayment: fulfilPayment threw", {
        uid,
        razorpayOrderId,
        razorpayPaymentId,
        err: errInfo(err),
      });
      throw new HttpsError(
        "internal",
        "Could not confirm payment. Contact support.",
      );
    }
    if (result === "amount_mismatch") {
      logger.error("verifyPayment: amount mismatch", {
        uid,
        razorpayOrderId,
        razorpayPaymentId,
      });
      throw new HttpsError(
        "failed-precondition",
        "Amount mismatch. Contact support.",
      );
    }
    logger.info("verifyPayment: done", {
      uid,
      razorpayOrderId,
      razorpayPaymentId,
      result,
    });
    return { mode: "live", status: "paid", result };
  },
);
