import type { Timestamp } from "firebase-admin/firestore";

export interface BatchDoc {
  title: string;
  courseId: string;
  /** Exam year this batch prepares for, e.g. 2027. Part of the registration key. */
  batchYear: number;
  rollPrefix: string;
  /** Only "published" batches can be bought. */
  status: string;
  salesPaused: boolean;
  classStartAt: Timestamp;
  passRedeemBy: Timestamp;
  phases: {
    preRegistration: BatchPhase;
    registration: BatchPhase & { requires: string | null };
  };
  pricing: Record<PricingRegion, RegionPricing>;
}

export interface BatchPhase {
  enabled: boolean;
  opensAt: Timestamp;
  closesAt: Timestamp;
}

export type PricingRegion = "IN" | "US";

/** Amounts are in the currency's smallest unit (paise / cents). */
export interface RegionPricing {
  currency: string;
  symbol: string;
  preRegistrationFee: number;
  price: number;
  groupTiers: { minSeats: number; perSeat: number }[];
  minGroupSeats: number;
  maxGroupSeats: number;
  emiEnabled: boolean;
}

export interface RegistrationData {
  contact: {
    name: string;
    email: string;
    phone: string;
    /** Missing on orders created before OTP verification. */
    phoneVerified?: boolean;
  };
  country?: string;
  state: string;
  address: string;
  gstn: string;
  platform: string;
  domain: string;
  termsVersion: string;
}

type Reservation = "preRegistration" | "registration";

export interface OrderDoc {
  kind: Reservation;
  uid: string;
  batchId: string;
  courseId: string;
  /** Missing on orders created before the key moved to `${uid}_${batchYear}`. */
  batchYear?: number;
  /** preRegistrations doc ID: `${uid}_${batchYear}`. */
  registrationId: string;
  pricingRegion?: PricingRegion;
  /** Currency of every amount on this order. Missing on older orders = "INR". */
  currency?: string;
  seats: number;
  unitPrice: number;
  grossAmount: number;
  creditApplied: number;
  total: number;
  /** GST percentage applied (e.g. 18), from gstRate/India. Missing on older orders. */
  gstRate?: number;
  taxableValue: number;
  gstAmount: number;
  razorpayOrderId: string;
  receipt: string;
  status: "created" | "paid" | "failed" | "expired";
  flags: string[];
  registration: RegistrationData;
  payment: {
    paymentId: string;
    paidAt: Timestamp;
    method: string | null;
  } | null;
  lastFailure?: string;
  createdAt: Timestamp;
  expiresAt: Timestamp;
  updatedAt: Timestamp;
}
