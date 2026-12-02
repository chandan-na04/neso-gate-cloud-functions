import { getApp, getApps, initializeApp } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { defineString } from "firebase-functions/params";

export const REGION = "asia-east2";
export const DATABASE_ID = "neso-gate";
export const RESERVATION_ORDER_TTL_MS = 20 * 60 * 1000;
export const GST_RATE = 0.18;

// test = show Razorpay checkout only, never touch Firestore. live = full flow.
export const RAZORPAY_MODE = defineString("RAZORPAY_MODE", { default: "test" });
export const RAZORPAY_KEY_ID = defineString("RAZORPAY_KEY_ID");
// Read from .env at deploy time (not Secret Manager, which is billed per secret).
export const RAZORPAY_KEY_SECRET = defineString("RAZORPAY_KEY_SECRET");
export const RAZORPAY_WEBHOOK_SECRET = defineString("RAZORPAY_WEBHOOK_SECRET");

// Optional. Only needed if the default RTDB URL isn't picked up automatically
// from the project config, e.g. https://neso-c53c4-default-rtdb.firebaseio.com
export const LEGACY_RTDB_URL = defineString("LEGACY_RTDB_URL", { default: "" });

export const isLive = () => RAZORPAY_MODE.value() === "live";

export const db = () => {
  const app = getApps().length ? getApp() : initializeApp();
  return getFirestore(app, DATABASE_ID);
};
