import { HttpError, isTransient, type PurchaseResult, type UpstreamAdapter, type UpstreamItem, type UpstreamPlugin } from "../types";

/**
 * api.cc API 接码平台（https://api.cc/api/v1）
 * 鉴权：Authorization 头带账户 API Token。计价 USDT，进价按汇率换算人民币。
 * 下单 buy/create 同步返回号码+接码链接；无幂等键，网络失败时先查订单列表防重复扣款。
 */
export function apiccAdapter(baseUrl: string, cred: Record<string, string>): UpstreamAdapter {
  const base = baseUrl.replace(/\/+$/, "");
  const rate = Number(cred.rate) > 0 ? Number(cred.rate) : 1;
  const toCents = (v: unknown) => {
    const n = parseFloat(String(v ?? "0"));
    return isFinite(n) ? Math.round(n * rate * 100) : 0;
  };

  async function req(path: string, method: "GET" | "POST" = "GET", body?: Record<string, unknown>) {
    let res: Response;
    try {
      res = await fetch(`${base}${path}`, {
        method,
        headers: { authorization: cred.token, "content-type": "application/json" },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(20_000),
      });
    } catch (e: any) {
      throw new HttpError(0, "network_error", `无法连接上游：${e?.message || e}`);
    }
    const j = (await res.json().catch(() => null)) as any;
    if (!j) throw new HttpError(res.status >= 500 ? res.status : 0, "bad_response", `上游返回了非 JSON 响应（HTTP ${res.status}）`);
    if (j.code !== 1) {
      const status = j.code === 429 ? 429 : j.code >= 500 ? 500 : 400;
      throw new HttpError(status, String(j.code), j.msg || `错误码 ${j.code}`);
    }
    return j.data ?? {};
  }

  const lines = (list: any[]) =>
    list.map((x) => `${x.tel}----${x.api}${x.end_time ? `（到期 ${x.end_time}）` : ""}`).join("\n");

  return {
    async test() {
      const d = await req("/api/v1/profile/info");
      return { name: d.username || d.nickname || "api.cc", balance: `$${d.money ?? 0}` };
    },

    async catalog(): Promise<UpstreamItem[]> {
      const cate = await req("/api/v1/app/cate").catch(() => ({ list: [] }));
      const cateName = new Map((cate.list || []).map((c: any) => [c.id, c.name]));
      const ids = (cate.list || []).map((c: any) => c.id).filter(Boolean);
      const lists = await Promise.all(
        (ids.length ? ids : [undefined]).map((id) =>
          req("/api/v1/app/list", "POST", id ? { cate_id: id } : {}).catch(() => ({ list: [] })),
        ),
      );
      return lists.flatMap((l: any) => l.list || []).map((i: any) => ({
        ref: String(i.id),
        name: i.name,
        category: cateName.get(i.cate_id) || "接码",
        cost: toCents(i.price),
        stock: Number(i.num ?? 0),
        delivery: "auto" as const,
        cover: "",
        summary: "",
        description: "",
        input_label: "",
        min_qty: 1,
        max_qty: 0,
        available: true,
        meta: { app_id: i.id },
      }));
    },

    async purchase(input): Promise<PurchaseResult> {
      try {
        const d = await req("/api/v1/buy/create", "POST", {
          app_id: input.item.meta.app_id ?? input.item.ref,
          num: input.quantity,
        });
        const list = d.list || [];
        if (!list.length) return { state: "pending", remote: String(d.ordernum || "") };
        return { state: "delivered", content: lines(list), remote: String(d.ordernum || "") };
      } catch (e: any) {
        if (isTransient(e)) return { state: "retry", error: e.message };
        return { state: "failed", error: e.message };
      }
    },

    async query(input): Promise<PurchaseResult> {
      try {
        const d = await req("/api/v1/order/api", "POST", { ordernum: input.remote });
        const list = d.list || [];
        if (!list.length) return { state: "pending", remote: input.remote };
        return { state: "delivered", content: lines(list), remote: input.remote };
      } catch (e: any) {
        if (isTransient(e)) return { state: "retry", error: e.message, remote: input.remote };
        return { state: "failed", error: e.message, remote: input.remote };
      }
    },
  };
}

export const apiccPlugin: UpstreamPlugin = {
  id: "apicc",
  name: "api.cc 接码",
  version: "1.0.0",
  description: "对接 api.cc API 接码平台（美国/英国实卡接码），下单即得号码+接码链接",
  help: "在 api.cc 个人中心→API设置 获取账户 API Token。计价为 USDT，汇率填实际汇率（如 7）；采购从账户余额扣款。",
  baseUrlPlaceholder: "https://api.cc",
  currency: "$",
  fields: [
    { key: "token", label: "API Token", type: "password", required: true },
    { key: "rate", label: "汇率（1 USDT =? 元）", type: "number", default: "7", help: "进价和成本按此换算人民币" },
  ],
  create: ({ baseUrl, config }) => apiccAdapter(baseUrl, config),
};
