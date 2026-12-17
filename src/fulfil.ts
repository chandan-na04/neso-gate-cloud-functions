import { FieldValue, Timestamp } from "firebase-admin/firestore";
import * as logger from "firebase-functions/logger";
import { db } from "./config.js";
import { mirrorToLegacyOrders, type LegacyOrderInput } from "./legacyOrders.js";
import type { RazorpayPaymentEntity } from "./razorpay.js";
import type { BatchDoc, OrderDoc } from "./types.js";

export type FulfilResult =
  | "fulfilled"
  | "already_paid"
  | "ignored"
  | "amount_mismatch";

/**
 * Live mode only. Idempotent: a retried webhook or the verify fallback arriving
 * second finds the order already paid and changes nothing.
 */
export async function fulfilPayment(
  payment: RazorpayPaymentEntity,
): Promise<FulfilResult> {
  const firestore = db();

  // Filled inside the transaction, used after it commits. Reset on every
  // attempt because Firestore may re-run the callback.
  // (`as` stops TS narrowing it to `null`, since it's assigned in a closure.)
  let mirror = null as LegacyOrderInput | null;

  const result = await firestore.runTransaction(async (tx) => {
    mirror = null;
    const indexRef = firestore.doc(`orderIndex/${payment.order_id}`);
    const indexSnap = await tx.get(indexRef);
    if (!indexSnap.exists) {
      logger.warn("fulfilPayment: no orderIndex entry", {
        razorpayOrderId: payment.order_id,
        paymentId: payment.id,
      });
      return "ignored";
    }

    const orderRef = firestore.doc(`orders/${indexSnap.get("orderId")}`);
    const orderSnap = await tx.get(orderRef);
    if (!orderSnap.exists) {
      logger.error("fulfilPayment: orderIndex points to a missing order", {
        razorpayOrderId: payment.order_id,
        paymentId: payment.id,
        orderId: indexSnap.get("orderId"),
      });
      return "ignored";
    }
    const order = orderSnap.data() as OrderDoc;
    if (order.status === "paid") {
      logger.info("fulfilPayment: already paid", {
        orderId: orderSnap.id,
        paymentId: payment.id,
      });
      // Re-mirror: an earlier attempt may have committed Firestore but failed
      // the RTDB write. The write is idempotent, so repeating it is safe.
      if (order.payment) {
        mirror = {
          order,
          paymentId: order.payment.paymentId,
          paidAt: order.payment.paidAt.toDate(),
          method: order.payment.method,
        };
      }
      return "already_paid";
    }

    // Same key createOrder checked for duplicates: `${uid}_${batchYear}`.
    const regRef = firestore.doc(`preRegistrations/${order.registrationId}`);
    const regSnap = await tx.get(regRef);
    const batchSnap = await tx.get(firestore.doc(`batches/${order.batchId}`));
    const batch = batchSnap.data() as BatchDoc | undefined;

    const now = Timestamp.now();

    const expectedCurrency = order.currency ?? "INR";
    if (
      payment.amount !== order.total ||
      payment.currency !== expectedCurrency
    ) {
      logger.error("fulfilPayment: amount mismatch", {
        orderId: orderSnap.id,
        paymentId: payment.id,
        expectedAmount: order.total,
        expectedCurrency,
        paidAmount: payment.amount,
        currency: payment.currency,
      });
      tx.update(orderRef, {
        flags: FieldValue.arrayUnion("amount_mismatch"),
        updatedAt: now,
      });
      return "amount_mismatch";
    }

    const flags: string[] = [];
    if (order.expiresAt.toMillis() < now.toMillis())
      flags.push("paid_after_expiry");
    if (regSnap.exists) flags.push("duplicate");

    const paidAt = payment.created_at
      ? Timestamp.fromMillis(payment.created_at * 1000)
      : now;
    const method = payment.method ?? null;

    if (flags.length) {
      logger.warn("fulfilPayment: fulfilling with flags", {
        orderId: orderSnap.id,
        paymentId: payment.id,
        flags,
      });
    }
    if (!batch) {
      logger.warn("fulfilPayment: batch missing, balanceDueBy will be null", {
        orderId: orderSnap.id,
        batchId: order.batchId,
      });
    }

    tx.update(orderRef, {
      status: "paid",
      payment: { paymentId: payment.id, paidAt, method },
      ...(flags.length ? { flags: FieldValue.arrayUnion(...flags) } : {}),
      updatedAt: now,
    });

    tx.set(firestore.doc(`payments/${payment.id}`), {
      orderId: orderSnap.id,
      uid: order.uid,
      razorpayOrderId: payment.order_id,
      amount: payment.amount,
      currency: payment.currency,
      method,
      emi: null,
      fee: payment.fee ?? 0,
      tax: payment.tax ?? 0,
      status: "captured",
      capturedAt: paidAt,
    });

    // A second payment for an already-registered student stays on the order
    // (flag: duplicate) for manual refund; it must not overwrite the journey doc.
    if (!regSnap.exists) {
      const {
        contact,
        country = "IN",
        state,
        address,
        gstn,
        platform,
        domain,
        termsVersion,
      } = order.registration;
      tx.set(regRef, {
        uid: order.uid,
        batchId: order.batchId,
        batchYear: order.batchYear ?? batch?.batchYear ?? null,
        courseId: order.courseId,
        status: "reserved",
        entry: "reservation",
        convertedVia: null,
        contact,
        billing: { country, state, address, gstn },
        source: { platform, domain },
        terms: { version: termsVersion, acceptedAt: order.createdAt },
        reservation: {
          orderId: orderSnap.id,
          paymentId: payment.id,
          amount: order.total,
          currency: expectedCurrency,
          gstRate: order.gstRate ?? null,
          taxableValue: order.taxableValue,
          gstAmount: order.gstAmount,
          taxDocNo: null,
          paidAt,
        },
        creditAvailable: order.total,
        creditUsedInOrderId: null,
        // The balance is paid during the registration phase.
        balanceDueBy: batch?.phases?.registration?.closesAt ?? null,
        balance: null,
        passId: null,
        enrollmentId: null,
        rollNo: null,
        createdAt: paidAt,
        updatedAt: now,
        convertedAt: null,
        expiredAt: null,
        cancelledAt: null,
      });
    }

    mirror = { order, paymentId: payment.id, paidAt: paidAt.toDate(), method };
    return "fulfilled";
  });

  // After the commit: a Firestore transaction can't include an RTDB write.
  // If this throws, the webhook returns 5xx, Razorpay retries, and the retry
  // takes the already_paid path above and mirrors again.
  if (mirror) await mirrorToLegacyOrders(mirror);

  return result;
}
