import * as logger from "firebase-functions/logger";
import { defineString } from "firebase-functions/params";
import { onDocumentCreated } from "firebase-functions/v2/firestore";
import { Resend } from "resend";
import { DATABASE_ID } from "./config.js";

const RESEND_API_KEY = defineString("RESEND_API_KEY");

export interface PreRegistrationMail {
  to: string;
  name: string;
  amount: number;
  currency: string;
  paymentId: string;
  paymentDate: string;
}

export async function sendPreRegistrationEmail(
  mail: PreRegistrationMail,
  idempotencyKey: string,
): Promise<void> {
  const resend = new Resend(RESEND_API_KEY.value());
  const { data, error } = await resend.emails.send(
    {
      from: "THE1000 by Neso Academy<notification@the1000.nesoacademy.org>",
      to: mail.to,
      replyTo: "the1000@nesoacademy.org",
      subject: "Your pre-registration is confirmed",
      template: {
        id: "pre-registration-confirmation",
        variables: {
          invoiceUrl: "www.nesoacademy.org/dashboard/purchase-history",
          amountPaid: `${mail.currency} ${mail.amount.toFixed(2)}`,
          paymentDate: mail.paymentDate,
          studentName: mail.name,
        },
      },
    },
    { idempotencyKey },
  );
  // Resend returns errors instead of throwing.
  if (error) throw new Error(`Resend: ${error.name} ${error.message}`);
  logger.info("preRegistrationMail: sent", { emailId: data?.id });
}

export const gatePreRegistrationMail = onDocumentCreated(
  {
    document: "preRegistrations/{registrationId}",
    database: DATABASE_ID,
    retry: true,
  },
  async (event) => {
    const reg = event.data?.data();
    if (!reg) return;

    // A throw makes the trigger retry.
    await sendPreRegistrationEmail(
      {
        to: reg.contact.email,
        name: reg.contact.name,
        amount: Math.floor(reg.reservation.amount / 100),
        currency: reg.reservation.currency,
        paymentId: reg.reservation.paymentId,
        paymentDate: reg.reservation.paidAt.toDate().toLocaleString("en-IN", {
          day: "2-digit",
          month: "short",
          year: "numeric",
          timeZone: "Asia/Kolkata",
        }),
      },
      `prereg/${reg.reservation.paymentId}`,
    );
  },
);
