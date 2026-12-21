import { alipayF2F } from "./alipay";
import { epay } from "./epay";
import { epusdt } from "./epusdt";
import { kkpay } from "./kkpay";
import { okpay } from "./okpay";
import { tron } from "./tron";
import type { PaymentDriver } from "./types";

export const DRIVERS: Record<string, PaymentDriver> = {
  [epay.id]: epay,
  [alipayF2F.id]: alipayF2F,
  [epusdt.id]: epusdt,
  [tron.id]: tron,
  [okpay.id]: okpay,
  [kkpay.id]: kkpay,
};

export function driverMeta() {
  return Object.values(DRIVERS).map((d) => ({ id: d.id, name: d.name, fields: d.fields, watch: !!d.watch }));
}
