import { getApp, getApps, initializeApp } from "firebase-admin/app";
import { getDatabase, getDatabaseWithUrl } from "firebase-admin/database";
import { getFirestore } from "firebase-admin/firestore";
import { defineString } from "firebase-functions/params";

export const REGION = "asia-east2";
export const DATABASE_ID = "neso-gate";
export const RESERVATION_ORDER_TTL_MS = 20 * 60 * 1000;

export const RAZORPAY_KEY_ID = defineString("RAZORPAY_KEY_ID");
export const RAZORPAY_KEY_SECRET = defineString("RAZORPAY_KEY_SECRET");
export const RAZORPAY_WEBHOOK_SECRET = defineString("RAZORPAY_WEBHOOK_SECRET");

export const LEGACY_RTDB_URL = defineString("LEGACY_RTDB_URL", { default: "" });

export const adminApp = () =>
  getApps().some((a) => a.name === "[DEFAULT]") ? getApp() : initializeApp();

export const db = () => getFirestore(adminApp(), DATABASE_ID);

/** The default RTDB used by the existing website. */
export function legacyDb() {
  const app = adminApp();
  const url = LEGACY_RTDB_URL.value();
  return url ? getDatabaseWithUrl(url, app) : getDatabase(app);
}
