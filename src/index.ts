import { setGlobalOptions } from "firebase-functions/v2";
import { REGION } from "./config.js";

setGlobalOptions({ region: REGION });

export { gateOrderSuccess } from "./gateOrderSuccess.js";
export { verifyGatePayment } from "./verifyPayment.js";
export { gateCreateOrder } from "./gateCreateOrder.js";
