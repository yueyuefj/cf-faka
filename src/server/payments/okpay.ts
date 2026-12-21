import { createHmac, randomBytes } from "node:crypto";
import type { PaymentDriver } from "./types";
import { timingSafeEqual } from "../services/auth";

/**
 * OKPay 商户收款（https://api.okaypay.me/shop，HMAC-SHA256 新协议）
 * 签名：去掉 sign 与空值，嵌套对象点号展开，按键名 ASCII 升序 k=v 用 & 拼接（值不编码），
 * 以 token 为密钥 HMAC-SHA256，输出大写十六进制。
 * 买家打开 pay_url 后在 Telegram @okpay 机器人内确认支付，平台 POST JSON 回调。
 */
function flatten(params: Record<string, unknown>, prefix = "", out: Record<string, string> = {}): Record<string, string> {
  for (const [k, v] of Object.entries(params)) {
    if (v === null || v === undefined || v === "") continue;
    const key = prefix ? `${prefix}.${k}` : k;
    if (typeof v === "object") flatten(v as Record<string, unknown>, key, out);
    else out[key] = typeof v === "boolean" ? String(v) : String(v);
  }
  return out;
}

function sign(params: Record<string, unknown>, token: string): string {
  const flat = flatten(params);
  delete flat.sign;
  const base = Object.keys(flat).sort().map((k) => `${k}=${flat[k]}`).join("&");
  return createHmac("sha256", token).update(base).digest("hex").toUpperCase();
}

async function call(cfg: Record<string, string>, path: string, params: Record<string, unknown>) {
  const body: Record<string, unknown> = {
    ...params,
    id: cfg.app_id,
    timestamp: Math.floor(Date.now() / 1000),
    nonce: randomBytes(8).toString("hex"),
  };
  body.sign = sign(body, cfg.token);
  const res = await fetch(`https://api.okaypay.me/shop/${path}`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(Object.entries(body).map(([k, v]) => [k, String(v)])),
    signal: AbortSignal.timeout(20_000),
  });
  const data = (await res.json().catch(() => null)) as any;
  if (!data) throw new Error(`OKPay 返回了非 JSON 响应（HTTP ${res.status}）`);
  if (data.status !== "success") throw new Error(`OKPay：${data.msg || data.status || res.status}`);
  if (data.sign && !timingSafeEqual(sign(data, cfg.token), String(data.sign))) throw new Error("OKPay 响应验签失败");
  return data.data;
}

export const okpay: PaymentDriver = {
  id: "okpay",
  name: "OKPay",
  fields: [
    { key: "app_id", label: "商户 ID（App ID）", required: true, help: "通过 Telegram 机器人 @okpay 开通商户后获取" },
    { key: "token", label: "签名密钥（Token）", type: "password", required: true },
    {
      key: "coin", label: "收款币种", type: "select", required: true,
      options: [
        { value: "USDT", label: "USDT" },
        { value: "CNY", label: "CNY（人民币）" },
        { value: "TRX", label: "TRX" },
      ],
    },
    { key: "rate", label: "汇率（1 币 = ? 元）", placeholder: "7.2", help: "订单人民币金额按此汇率换算成收款币种；CNY 填 1，USDT/TRX 填实际汇率" },
  ],
  validate(cfg) {
    if (!cfg.app_id?.trim()) throw new Error("请填写商户 ID");
    if (!cfg.token?.trim()) throw new Error("请填写签名密钥");
    if (cfg.coin && cfg.coin !== "CNY" && !(Number(cfg.rate) > 0)) throw new Error("请填写汇率（1 币 = ? 元）");
  },
  async create(cfg, ctx) {
    const coin = cfg.coin || "USDT";
    const rate = coin === "CNY" ? 1 : Number(cfg.rate) > 0 ? Number(cfg.rate) : 7.2;
    // 向上取整到 4 位小数，保证回调金额换算回人民币不低于订单总额
    const amount = (Math.ceil((ctx.amount / 100 / rate) * 10000) / 10000).toFixed(4).replace(/\.?0+$/, "");
    try {
      const d = await call(cfg, "payLink", {
        amount,
        coin,
        unique_id: ctx.orderNo,
        name: ctx.subject,
        return_url: ctx.returnUrl,
        callback_url: ctx.notifyUrl,
      });
      if (!d?.pay_url) throw new Error("OKPay 未返回支付链接");
      return { type: "redirect", url: d.pay_url };
    } catch (e: any) {
      // 同一订单重复创建会被拒：查单确认是否已支付
      if (/unique_id/.test(e.message)) {
        const d = await call(cfg, "checkDeposit", { unique_id: ctx.orderNo }).catch(() => null);
        if (d && String(d.status) === "1") return { type: "paid" };
        throw new Error("支付链接已创建，请在 Telegram @okpay 机器人内完成支付");
      }
      throw e;
    }
  },
  async notify(cfg, req) {
    if (!cfg.token?.trim()) return { ok: false, reply: "fail" };
    const body = (await req.json().catch(() => null)) as any;
    if (!body?.sign || !timingSafeEqual(sign(body, cfg.token), String(body.sign))) return { ok: false, reply: "fail" };
    const d = body.data || {};
    if (d.type !== "deposit" || String(d.status) !== "1") return { ok: false, reply: "ok" };
    const coin = cfg.coin || "USDT";
    const rate = coin === "CNY" ? 1 : Number(cfg.rate) > 0 ? Number(cfg.rate) : 7.2;
    return {
      ok: true,
      orderNo: d.unique_id,
      tradeNo: d.order_id,
      amount: Math.round(parseFloat(String(d.amount)) * rate * 100),
      reply: "ok",
    };
  },
};
