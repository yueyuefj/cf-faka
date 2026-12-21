import { createHmac, randomBytes } from "node:crypto";
import type { PaymentDriver } from "./types";
import { timingSafeEqual } from "../services/auth";

/**
 * KKPay 商户收款（https://api.kkpaywallet.com）
 * 请求体 = base64(JSON)，签名 = base64(HMAC-SHA256(secret, "{timestamp}\n{nonce}\n{method}\n{path}\n{body}"))。
 * 响应/回调带 kkpay-sign 头 = base64(HMAC-SHA256(secret, data/body 原文))，验签后 base64 解码取业务数据。
 * 买家打开 pay_url 在 Telegram 钱包内支付，平台 POST base64 回调，商户返回纯文本 SUCCESS。
 */
const hmacB64 = (secret: string, message: string) => createHmac("sha256", secret).update(message).digest("base64");

async function call(cfg: Record<string, string>, path: string, payload: Record<string, unknown>) {
  const body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64");
  const timestamp = String(Math.floor(Date.now() / 1000));
  const nonce = randomBytes(16).toString("hex");
  const sign = hmacB64(cfg.secret, `${timestamp}\n${nonce}\nPOST\n${path}\n${body}`);
  const res = await fetch(`https://api.kkpaywallet.com${path}`, {
    method: "POST",
    headers: {
      "content-type": "text/plain",
      "kkpay-id": cfg.merchant_id,
      "kkpay-timestamp": timestamp,
      "kkpay-nonce": nonce,
      "kkpay-sign": sign,
    },
    body,
    signal: AbortSignal.timeout(20_000),
  });
  const j = (await res.json().catch(() => null)) as any;
  if (!j) throw new Error(`KKPay 返回了非 JSON 响应（HTTP ${res.status}）`);
  if (j.code !== 10000) throw new Error(`KKPay：${j.message || j.code || res.status}`);
  const dataB64 = String(j.data || "");
  const respSign = res.headers.get("kkpay-sign") || "";
  if (respSign && !timingSafeEqual(hmacB64(cfg.secret, dataB64), respSign)) throw new Error("KKPay 响应验签失败");
  return JSON.parse(Buffer.from(dataB64, "base64").toString("utf8") || "{}");
}

export const kkpay: PaymentDriver = {
  id: "kkpay",
  name: "KKPay",
  fields: [
    { key: "merchant_id", label: "商户 ID", required: true, help: "由 KKPay 平台分配" },
    { key: "secret", label: "商户密钥（Secret）", type: "password", required: true },
    {
      key: "coin", label: "收款币种", type: "select", required: true,
      options: [
        { value: "usdt", label: "USDT" },
        { value: "cny", label: "CNY（人民币）" },
        { value: "trx", label: "TRX" },
        { value: "eth", label: "ETH" },
        { value: "kkcoin", label: "KKCoin" },
      ],
    },
    { key: "rate", label: "汇率（1 币 = ? 元）", placeholder: "7.2", help: "订单人民币金额按此汇率换算成收款币种；CNY 填 1。注意 usdt/trx/cny 单笔最低 1" },
  ],
  validate(cfg) {
    if (!cfg.merchant_id?.trim()) throw new Error("请填写商户 ID");
    if (!cfg.secret?.trim()) throw new Error("请填写商户密钥");
    if (cfg.coin && cfg.coin !== "cny" && !(Number(cfg.rate) > 0)) throw new Error("请填写汇率（1 币 = ? 元）");
  },
  async create(cfg, ctx) {
    const coin = cfg.coin || "usdt";
    const rate = coin === "cny" ? 1 : Number(cfg.rate) > 0 ? Number(cfg.rate) : 7.2;
    const amount = (Math.ceil((ctx.amount / 100 / rate) * 10000) / 10000).toFixed(4).replace(/\.?0+$/, "");
    const d = await call(cfg, "/merchant/payLink", {
      amount,
      coin,
      userOrder: ctx.orderNo,
      name: ctx.subject,
      return_url: ctx.returnUrl,
      callbackUrl: ctx.notifyUrl,
    });
    if (d?.pay_url) return { type: "redirect", url: d.pay_url };
    // userOrder 重复时返回已存在订单：查单确认是否已支付
    const q = await call(cfg, "/merchant/checkDeposit", { userOrder: ctx.orderNo }).catch(() => null);
    if (q && (q.statusText === "paid" || String(q.status) === "1")) return { type: "paid" };
    throw new Error("支付链接已创建，请在 Telegram 钱包内完成支付");
  },
  async notify(cfg, req) {
    if (!cfg.secret?.trim()) return { ok: false, reply: "FAIL" };
    const body = (await req.text()).trim();
    const sign = req.headers.get("kkpay-sign") || "";
    if (!body || !sign || !timingSafeEqual(hmacB64(cfg.secret, body), sign)) return { ok: false, reply: "FAIL" };
    let d: any;
    try {
      d = JSON.parse(Buffer.from(body, "base64").toString("utf8"));
    } catch {
      return { ok: false, reply: "FAIL" };
    }
    if (d.businessType !== "deposit" || String(d.status) !== "1") return { ok: false, reply: "SUCCESS" };
    const coin = cfg.coin || "usdt";
    const rate = coin === "cny" ? 1 : Number(cfg.rate) > 0 ? Number(cfg.rate) : 7.2;
    return {
      ok: true,
      orderNo: d.userOrder,
      tradeNo: d.txid,
      amount: Math.round(parseFloat(String(d.amount)) * rate * 100),
      reply: "SUCCESS",
    };
  },
};
