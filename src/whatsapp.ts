import * as logger from "firebase-functions/logger";
import { defineString } from "firebase-functions/params";

const WHATSAPP_SECRET_TOKEN = defineString("WHATSAPP_SECRET_TOKEN");
const META_OTP_PHONE_ID = defineString("META_OTP_PHONE_ID");

const GRAPH_URL = "https://graph.facebook.com/v23.0";
const TEMPLATE_NAME = "the1000_otp_template";
/** "English" in WhatsApp Manager. "English (US)" would be "en_US". */
const TEMPLATE_LANGUAGE = "en";

/** Must throw if the provider does not accept the message. */
export async function sendWhatsappOtp(
  phone: string,
  otp: string,
): Promise<void> {
  // Local testing: log the code instead, unless real sending is switched on.
  if (
    process.env.FUNCTIONS_EMULATOR === "true" &&
    process.env.WHATSAPP_LIVE_IN_EMULATOR !== "true"
  ) {
    logger.info("sendWhatsappOtp: emulator, not sent", { phone, otp });
    return;
  }

  const code = [{ type: "text", text: otp }];
  const res = await fetch(`${GRAPH_URL}/${META_OTP_PHONE_ID.value()}/messages`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${WHATSAPP_SECRET_TOKEN.value()}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      messaging_product: "whatsapp",
      to: phone.slice(1), // Meta takes the number without "+"
      type: "template",
      template: {
        name: TEMPLATE_NAME,
        language: { code: TEMPLATE_LANGUAGE },
        // Authentication templates take the code in the body and the button.
        components: [
          { type: "body", parameters: code },
          { type: "button", sub_type: "url", index: "0", parameters: code },
        ],
      },
    }),
    signal: AbortSignal.timeout(10_000),
  });

  const body = (await res.json().catch(() => null)) as {
    messages?: { id: string }[];
    error?: { code: number; message: string };
  } | null;
  if (!res.ok) {
    throw new Error(
      `Meta ${res.status}: ${body?.error?.code} ${body?.error?.message}`,
    );
  }
  logger.info("sendWhatsappOtp: accepted", {
    messageId: body?.messages?.[0]?.id,
  });
}
