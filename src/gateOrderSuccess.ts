import { Timestamp } from "firebase-admin/firestore";
import * as logger from "firebase-functions/logger";
import { onRequest } from "firebase-functions/v2/https";
import {
  RAZORPAY_MODE,
  RAZORPAY_WEBHOOK_SECRET,
  db,
  isLive,
} from "./config.js";
import { fulfilPayment } from "./fulfil.js";
import {
  errInfo,
  hmacHex,
  noteOf,
  safeEqualHex,
  type RazorpayPaymentEntity,
} from "./razorpay.js";

interface WebhookBody {
  event: string;
  payload?: {
    payment?: { entity: RazorpayPaymentEntity };
    order?: { entity: { id: string; notes?: RazorpayPaymentEntity["notes"] } };
  };
}

export const gateOrderSuccess = onRequest(
  { maxInstances: 20, cors: true, invoker: "public" },
  async (req, res) => {
    logger.info("razorpayWebhook: start", {
      method: req.method,
      eventId: req.get("x-razorpay-event-id") ?? null,
    });
    if (req.method !== "POST") {
      logger.warn("razorpayWebhook: wrong method", { method: req.method });
      res.status(405).send("Method not allowed");
      return;
    }

    // The signature covers the exact bytes Razorpay sent, so use the raw body.
    const signature = req.get("x-razorpay-signature") ?? "";
    const expected = hmacHex(RAZORPAY_WEBHOOK_SECRET.value(), req.rawBody);
    if (!signature || !safeEqualHex(signature, expected)) {
      logger.warn("razorpayWebhook: bad or missing signature", {
        hasSignature: !!signature,
        eventId: req.get("x-razorpay-event-id") ?? null,
      });
      res.status(400).send("Invalid signature");
      return;
    }
    logger.info("razorpayWebhook: signature verified");

    const body = req.body as WebhookBody;
    const eventId = req.get("x-razorpay-event-id") ?? "";
    const payment = body.payload?.payment?.entity;
    const notes = payment?.notes ?? body.payload?.order?.entity.notes;
    logger.info("razorpayWebhook: received", {
      event: body.event,
      eventId,
      paymentId: payment?.id ?? null,
      razorpayOrderId: payment?.order_id ?? null,
    });

    if (noteOf(notes, "app") !== "gate") {
      logger.debug("razorpayWebhook: not a GATE event, ignored", {
        event: body.event,
        eventId,
      });
      res.status(200).send("ignored");
      return;
    }

    if (!isLive()) {
      logger.info(`razorpayWebhook [${RAZORPAY_MODE.value()}]`, {
        event: body.event,
        eventId,
        paymentId: payment?.id,
        orderId: payment?.order_id,
        amount: payment?.amount,
      });
      res.status(200).send("test mode: logged only");
      return;
    }

    logger.info("razorpayWebhook: live mode, processing", {
      event: body.event,
      eventId,
    });
    const firestore = db();
    const eventRef = firestore.doc(`webhookEvents/razorpay_${eventId}`);

    try {
      if (eventId) {
        logger.info("razorpayWebhook: checking for duplicate event", { eventId });
        const seen = await eventRef.get();
        if (seen.exists && seen.get("processedAt")) {
          logger.info("razorpayWebhook: duplicate event", {
            eventId,
            event: body.event,
          });
          res.status(200).send("duplicate");
          return;
        }
      }

      let result = "ignored";
      if (
        (body.event === "payment.captured" || body.event === "order.paid") &&
        payment
      ) {
        logger.info("razorpayWebhook: calling fulfilPayment", {
          eventId,
          paymentId: payment.id,
          razorpayOrderId: payment.order_id,
        });
        result = await fulfilPayment(payment);
        logger.info("razorpayWebhook: fulfilPayment returned", {
          eventId,
          paymentId: payment.id,
          result,
        });
      } else if (body.event === "payment.failed" && payment) {
        // A student can retry on the same Razorpay order, so only record the failure.
        logger.warn("razorpayWebhook: payment failed", {
          eventId,
          paymentId: payment.id,
          razorpayOrderId: payment.order_id,
          reason: payment.error_description ?? "payment_failed",
        });
        const idx = await firestore.doc(`orderIndex/${payment.order_id}`).get();
        if (idx.exists) {
          await firestore.doc(`orders/${idx.get("orderId")}`).update({
            lastFailure: payment.error_description ?? "payment_failed",
            updatedAt: Timestamp.now(),
          });
          result = "failure_recorded";
          logger.info("razorpayWebhook: failure recorded on order", {
            eventId,
            orderId: idx.get("orderId"),
          });
        } else {
          logger.info("razorpayWebhook: payment.failed for unknown order", {
            eventId,
            razorpayOrderId: payment.order_id,
          });
        }
      } else {
        logger.info("razorpayWebhook: event type not handled", {
          eventId,
          event: body.event,
          hasPayment: !!payment,
        });
      }

      if (eventId) {
        logger.info("razorpayWebhook: saving webhookEvents record", {
          eventId,
          result,
        });
        await eventRef.set({
          event: body.event,
          razorpayOrderId: payment?.order_id ?? null,
          paymentId: payment?.id ?? null,
          processedAt: Timestamp.now(),
          result:
            result === "amount_mismatch"
              ? "error"
              : result === "ignored"
                ? "ignored"
                : "ok",
        });
      }
      logger.info("razorpayWebhook: handled", {
        eventId,
        event: body.event,
        paymentId: payment?.id ?? null,
        razorpayOrderId: payment?.order_id ?? null,
        result,
      });
      res.status(200).send(result);
    } catch (err) {
      // 5xx makes Razorpay retry; the handler is idempotent so that is safe.
      logger.error("razorpayWebhook: failed", {
        eventId,
        event: body.event,
        paymentId: payment?.id ?? null,
        razorpayOrderId: payment?.order_id ?? null,
        err: errInfo(err),
      });
      res.status(500).send("error");
    }
  },
);
