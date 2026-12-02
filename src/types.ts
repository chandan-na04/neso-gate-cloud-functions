import type { Timestamp } from "firebase-admin/firestore";

export interface BatchDoc {
  title: string;
  courseId: string;
  reservationOpensAt: Timestamp;
  reservationClosesAt: Timestamp;
  balanceDueBy: Timestamp;
  salesPaused: boolean;
  pricing: Record<PricingRegion, RegionPricing>;
}

export type PricingRegion = "indian" | "us";

export interface RegionPricing {
  currency: string;
  symbol: string;
  reservationFee: number;
  fullPrice: number;
  groupTier: { minSeats: number; perSeat: number }[];
}

export interface RegistrationData {
  contact: { name: string; email: string; phone: string };
  country?: string;
  state: string;
  address: string;
  gstn: string;
  platform: string;
  domain: string;
  termsVersion: string;
}

export interface OrderDoc {
  kind: "reservation";
  uid: string;
  batchId: string;
  courseId: string;
  registrationId: string;
  pricingRegion?: PricingRegion;
  /** Currency of every amount on this order. Missing on older orders = "INR". */
  currency?: string;
  seats: number;
  unitPrice: number;
  grossAmount: number;
  creditApplied: number;
  total: number;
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
