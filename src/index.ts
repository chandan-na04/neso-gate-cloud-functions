import { setGlobalOptions } from "firebase-functions/v2";
import { REGION } from "./config.js";

setGlobalOptions({ region: REGION });

export { gateOrderSuccess } from "./gateOrderSuccess.js";
export { gateVerifyPayment } from "./verifyPayment.js";
export { gateCreateOrder } from "./gateCreateOrder.js";
export { gateSendOtp, gateVerifyOtp } from "./phoneOtp.js";
export { gatePreRegistrationMail } from "./sendPreRegistrationMail.js";
