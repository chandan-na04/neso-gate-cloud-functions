import { legacyDb } from "./config.js";

/** E.164 ("+918229029070"), or null if the input can't be read as one. */
export function normalizePhone(raw: string, country?: string): string | null {
  let phone = raw.replace(/[\s()-]/g, "");
  if (country === "IN" && /^[6-9]\d{9}$/.test(phone)) phone = `+91${phone}`;
  return /^\+[1-9]\d{7,14}$/.test(phone) ? phone : null;
}

// Default RTDB, shared with the existing dashboard.
const billAddressRef = (uid: string) =>
  legacyDb().ref(`Users/${uid}/billaddress`);

export async function isPhoneVerified(
  uid: string,
  phone: string,
): Promise<boolean> {
  const snap = await billAddressRef(uid).child("verifiedPhoneNumber").get();
  return snap.val() === phone;
}

/** `update`, so the rest of the billing address is left as it is. */
export async function saveVerifiedPhone(
  uid: string,
  phone: string,
): Promise<void> {
  await billAddressRef(uid).update({ verifiedPhoneNumber: phone });
}
