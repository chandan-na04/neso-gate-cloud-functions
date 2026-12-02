import { getApp, getApps, initializeApp } from "firebase-admin/app";
import { getDatabase, getDatabaseWithUrl } from "firebase-admin/database";
import * as logger from "firebase-functions/logger";
import { LEGACY_RTDB_URL } from "./config.js";
import type { OrderDoc } from "./types.js";

/**
 * Mirrors a paid GATE order into the default RTDB `Orders` node so the existing
 * user dashboard (which lists `Orders` by `user`) shows it without a second fetch.
 * Firestore stays the source of truth; this record is a read-only projection.
 */

export interface LegacyOrderInput {
  order: OrderDoc;
  paymentId: string;
  paidAt: Date;
  method: string | null;
}

/**
 * The dashboard derives createdAt from this key:
 *   Number(oid.substring(4, oid.length - 3))
 * so it must be: 4-char prefix + digits only + 3 trailing chars.
 *
 * It is built from the order's own createdAt (not Date.now()), so a webhook
 * retry always produces the same key and overwrites instead of duplicating.
 */
export function legacyOrderKey(order: OrderDoc): string {
  return `GATE${order.createdAt.toMillis()}${order.uid.slice(0, 3)}`;
}

export function buildLegacyOrder({
  order,
  paymentId,
  paidAt,
  method,
}: LegacyOrderInput) {
  const { contact, address, gstn } = order.registration;
  // RTDB rejects `undefined`, so every field gets a concrete value.
  return {
    address,
    amt: order.total, // smallest unit (paise / cents), as in existing records
    coupon: "",
    createdAt: Math.floor(paidAt.getTime() / 1000),
    currency: order.currency ?? "INR",
    discount: 0,
    email: contact.email,
    gstn,
    mobile: contact.phone,
    name: contact.name,
    paymentMethod: method ?? "",
    plan: "gate-reservation",
    trans_id: paymentId,
    user: order.uid,
    validity: 0,
  };
}

function legacyDb() {
  const app = getApps().length ? getApp() : initializeApp();
  const url = LEGACY_RTDB_URL.value();
  return url ? getDatabaseWithUrl(url, app) : getDatabase(app);
}

/**
 * Idempotent (set on a deterministic key). Throws on failure so the webhook
 * returns 5xx and Razorpay retries.
 */
export async function mirrorToLegacyOrders(
  input: LegacyOrderInput,
): Promise<string> {
  const key = legacyOrderKey(input.order);
  await legacyDb().ref(`Orders/${key}`).set(buildLegacyOrder(input));
  logger.info("mirrorToLegacyOrders: written", {
    key,
    paymentId: input.paymentId,
  });
  return key;
}
