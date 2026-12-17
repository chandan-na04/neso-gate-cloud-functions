import { Timestamp } from "firebase-admin/firestore";
import * as logger from "firebase-functions/logger";
import { HttpsError, onCall } from "firebase-functions/v2/https";
import { z } from "zod";
import { RAZORPAY_KEY_ID, RESERVATION_ORDER_TTL_MS, db } from "./config.js";
import { isPhoneVerified, normalizePhone } from "./phone.js";
import { clientIp, lookupGeo } from "./geo.js";
import { errInfo, razorpayClient } from "./razorpay.js";
import type { BatchDoc, OrderDoc, PricingRegion } from "./types.js";

// India pays the "IN" price; every other country pays the "US" (USD) price.
const regionFor = (country: string): PricingRegion =>
  country === "IN" ? "IN" : "US";

// 15-char Indian GSTIN, e.g. 22AAAAA0000A1Z5
const GSTIN_RE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;

// Only identity/billing details come from the client. All pricing is read
// from the batch on the server; the client never sends an amount.
const input = z
  .object({
    batchId: z.string().min(1).max(100),
    // Coupons are not supported for GATE reservations yet: only null is accepted.
    coupon: z.null().optional(),
    user: z.object({
      // Billing country, ISO 3166-1 alpha-2 ("IN", "US", "NP", ...). Picks the price.
      country: z
        .string()
        .trim()
        .toUpperCase()
        .regex(/^[A-Z]{2}$/),
      state: z.string().trim().min(1).max(100),
      name: z.string().trim().min(1).max(100),
      address: z.string().trim().min(1).max(500),
      mobileNo: z.string().trim().min(8).max(16),
      mail: z.email(),
    }),
    gstn: z
      .string()
      .trim()
      .toUpperCase()
      .refine((v) => v === "" || GSTIN_RE.test(v), "invalid GSTIN")
      .default(""),
    platform: z.string().trim().min(1).max(20),
    domain: z.string().trim().min(1).max(100),
    termsVersion: z.string().min(1).max(50),
  })
  // A GSTIN only makes sense for an Indian billing address.
  .refine((d) => d.gstn === "" || d.user.country === "IN", {
    path: ["gstn"],
    message: "GSTIN requires an Indian billing address",
  });

type PhaseKind = OrderDoc["kind"];

/** The phase that is enabled and inside its window at `now`, or null. */
function activePhase(
  batch: BatchDoc,
  now: Timestamp,
  ctx: { uid: string; batchId: string },
): PhaseKind | null {
  for (const kind of ["registration", "preRegistration"] as const) {
    const phase = batch.phases?.[kind];
    if (!phase?.enabled) continue;
    // Dates typed in as strings are a setup mistake, not a closed window.
    if (
      !(phase.opensAt instanceof Timestamp) ||
      !(phase.closesAt instanceof Timestamp)
    ) {
      logger.error("createOrder: phase has invalid dates", { ...ctx, kind });
      continue;
    }
    if (
      now.toMillis() >= phase.opensAt.toMillis() &&
      now.toMillis() <= phase.closesAt.toMillis()
    ) {
      return kind;
    }
  }
  return null;
}

export const gateCreateOrder = onCall({ maxInstances: 20 }, async (request) => {
  const uid = request.auth?.uid;
  logger.info("createOrder: start", { uid: uid ?? null });
  if (!uid) {
    logger.warn("createOrder: rejected, no auth");
    throw new HttpsError("unauthenticated", "Sign in to continue.");
  }

  const parsed = input.safeParse(request.data);
  if (!parsed.success) {
    // Field paths and codes only; never log the values (email, phone).
    logger.warn("createOrder: invalid request", {
      uid,
      issues: parsed.error.issues.map((i) => ({
        path: i.path.join("."),
        code: i.code,
      })),
    });
    throw new HttpsError("invalid-argument", "Invalid request.");
  }
  const { batchId, user, gstn, platform, domain, termsVersion } = parsed.data;
  // Checked here, never taken from the client. Unverified users can still pay.
  const phone = normalizePhone(user.mobileNo, user.country);
  let phoneVerified = false;
  if (phone) {
    try {
      phoneVerified = await isPhoneVerified(uid, phone);
    } catch (err) {
      logger.warn("createOrder: phone verification lookup failed", {
        uid,
        err: errInfo(err),
      });
    }
  }
  // Email comes from the signed-in account, not the request body.
  const contact = {
    name: user.name,
    email: request.auth?.token.email ?? user.mail,
    phone: phone ?? user.mobileNo,
    phoneVerified,
  };
  const razorpay = razorpayClient();
  // The price region comes from the caller's IP, not from the billing country
  // the client typed. If the lookup fails we fall back to the client's value so
  // checkout still works; the fallback is flagged on the order.
  const geo = await lookupGeo(
    clientIp(request.rawRequest.headers, request.rawRequest.socket.remoteAddress),
  );
  const pricingCountry = geo?.countryCode ?? user.country;
  const region = regionFor(pricingCountry);
  const notesBase = {
    app: "gate",
    uid,
    batchId,
    country: user.country,
    ipCountry: geo?.countryCode ?? "unknown",
  };
  logger.info("createOrder: request validated", {
    uid,
    batchId,
    country: user.country,
    ipCountry: geo?.countryCode ?? null,
    region,
    hasGstn: gstn !== "",
    platform,
  });

  const firestore = db();
  logger.info("createOrder: loading batch", { uid, batchId });
  const [batchSnap, gstSnap] = await Promise.all([
    firestore.doc(`batches/${batchId}`).get(),
    firestore.doc("gstRate/India").get(),
  ]);
  if (!batchSnap.exists) {
    logger.warn("createOrder: batch not found", { uid, batchId });
    throw new HttpsError("not-found", "Batch not found.");
  }
  const batch = batchSnap.data() as BatchDoc;
  logger.info("createOrder: batch loaded", {
    uid,
    batchId,
    courseId: batch.courseId,
    salesPaused: batch.salesPaused,
  });

  const now = Timestamp.now();
  if (batch.salesPaused) {
    logger.warn("createOrder: sales paused", { uid, batchId });
    throw new HttpsError("failed-precondition", "Registrations are paused.");
  }
  if (batch.status !== "published") {
    logger.warn("createOrder: batch not published", {
      uid,
      batchId,
      status: batch.status ?? null,
    });
    throw new HttpsError(
      "failed-precondition",
      "Registration is not available for this batch yet.",
    );
  }

  // The order kind follows whichever phase is open right now. Registration is
  // checked first so it wins if the two windows ever overlap.
  const kind = activePhase(batch, now, { uid, batchId });
  if (!kind) {
    logger.warn("createOrder: no phase open", {
      uid,
      batchId,
      now: now.toDate().toISOString(),
    });
    throw new HttpsError(
      "failed-precondition",
      "Registration window is closed.",
    );
  }
  logger.info("createOrder: active phase", { uid, batchId, kind });
  if (kind === "registration") {
    // Full-price checkout (seats, credit, EMI) is not built yet.
    logger.warn("createOrder: registration phase has no checkout yet", {
      uid,
      batchId,
    });
    throw new HttpsError(
      "failed-precondition",
      "Registration is not open for purchase yet.",
    );
  }

  const { batchYear } = batch;
  if (!Number.isInteger(batchYear) || batchYear < 2000) {
    logger.error("createOrder: batch has no valid batchYear", {
      uid,
      batchId,
      batchYear,
    });
    throw new HttpsError(
      "failed-precondition",
      "Registration is not available for this batch yet.",
    );
  }

  // One registration per student per exam year.
  const registrationId = `${uid}_${batchYear}`;
  logger.info(
    "createOrder: batch checks passed, checking existing registration",
    {
      uid,
      batchId,
      batchYear,
      registrationId,
    },
  );
  const existing = await firestore
    .doc(`preRegistrations/${registrationId}`)
    .get();
  if (existing.exists) {
    logger.warn("createOrder: already registered", {
      uid,
      batchId,
      registrationId,
    });
    throw new HttpsError("already-exists", "You have already registered.");
  }

  const price = batch.pricing?.[region];
  if (
    !price ||
    typeof price.currency !== "string" ||
    !Number.isInteger(price.preRegistrationFee) ||
    price.preRegistrationFee <= 0
  ) {
    logger.error("createOrder: batch has no valid pricing for region", {
      uid,
      batchId,
      region,
    });
    throw new HttpsError(
      "failed-precondition",
      "Registration is not available in your country yet.",
    );
  }
  const { currency, symbol } = price;
  // Smallest unit (paise / cents), as Razorpay expects and as fulfil.ts compares
  // against payment.amount. Do not convert to rupees here.
  const amount = price.preRegistrationFee;

  // GST percentage from gstRate/India.rates (stored as "18" or 18).
  const gstRate = Number(gstSnap.get("rates"));
  if (
    !gstSnap.exists ||
    !Number.isFinite(gstRate) ||
    gstRate < 0 ||
    gstRate > 100
  ) {
    logger.error("createOrder: invalid GST rate at gstRate/India", {
      uid,
      batchId,
      exists: gstSnap.exists,
      rates: gstSnap.get("rates") ?? null,
    });
    throw new HttpsError("unavailable", "Could not start payment. Try again.");
  }
  // The fee is GST-inclusive: total = taxable + taxable * rate / 100.
  const taxableValue = Math.round(amount / (1 + gstRate / 100));
  const gstAmount = amount - taxableValue;
  const orderId = `NESO${now.toMillis()}${uid.slice(0, 3)}`;
  const orderRef = firestore.collection("orders").doc(orderId);
  const expiresAt = Timestamp.fromMillis(
    now.toMillis() + RESERVATION_ORDER_TTL_MS,
  );

  logger.info("createOrder: pricing resolved, creating razorpay order", {
    uid,
    batchId,
    orderId,
    region,
    amount,
    currency,
  });
  let razorpayOrderId: string;
  try {
    const order = await razorpay.orders.create({
      amount,
      currency,
      receipt: orderRef.id,
      notes: { ...notesBase, kind, orderId: orderRef.id, mode: "live" },
    });
    razorpayOrderId = order.id;
    logger.info("createOrder: razorpay order created", {
      uid,
      orderId,
      razorpayOrderId,
    });
  } catch (err) {
    logger.error("createOrder: razorpay orders.create failed", {
      uid,
      batchId,
      orderId,
      amount,
      currency,
      err: errInfo(err),
    });
    throw new HttpsError("unavailable", "Could not start payment. Try again.");
  }

  const orderDoc: OrderDoc = {
    kind,
    uid,
    batchId,
    courseId: batch.courseId,
    batchYear,
    registrationId,
    pricingRegion: region,
    currency,
    seats: 1,
    unitPrice: amount,
    grossAmount: amount,
    creditApplied: 0,
    total: amount,
    gstRate,
    taxableValue,
    gstAmount,
    razorpayOrderId,
    receipt: orderRef.id,
    status: "created",
    flags: [],
    registration: {
      contact,
      country: user.country,
      state: user.state,
      address: user.address,
      gstn,
      platform,
      domain,
      termsVersion,
    },
    payment: null,
    createdAt: now,
    expiresAt,
    updatedAt: now,
  };

  // One batch so the order and its Razorpay lookup are created together.
  const writes = firestore.batch();
  writes.create(orderRef, orderDoc); // fails on an ID collision instead of overwriting
  writes.set(firestore.doc(`orderIndex/${razorpayOrderId}`), {
    orderId: orderRef.id,
    uid,
    batchId,
    kind,
  });
  logger.info("createOrder: committing order + orderIndex to firestore", {
    uid,
    orderId,
    razorpayOrderId,
  });
  try {
    await writes.commit();
  } catch (err) {
    // The Razorpay order already exists but has no Firestore record, so it can
    // never be fulfilled. Log its ID so it can be traced and ignored.
    logger.error("createOrder: firestore commit failed after razorpay order", {
      uid,
      batchId,
      orderId,
      razorpayOrderId,
      err: errInfo(err),
    });
    throw new HttpsError("internal", "Could not start payment. Try again.");
  }

  logger.info("createOrder: order created", {
    uid,
    batchId,
    orderId,
    razorpayOrderId,
    amount,
    currency,
  });

  return {
    mode: "live",
    orderId: orderRef.id,
    razorpayOrderId,
    keyId: RAZORPAY_KEY_ID.value(),
    amount,
    currency,
    symbol,
  };
});
