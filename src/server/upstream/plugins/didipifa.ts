import { absUrl, HttpError, isTransient, yuanToCents, type PurchaseResult, type UpstreamAdapter, type UpstreamItem, type UpstreamPlugin } from "../types";

/**
 * didipifa 余额取货 API v1（https://didipifa.net/api/v1）
 * 认证：Authorization: Bearer <API Token>；采购从账户余额扣款，同步自动发货返回卡密。
 * 幂等：request_id 永久唯一，同号重试返回原订单不重复扣款；系统传入的 orderNo
 * 已按（订单部分，货源）唯一，直接用作 request_id。
 */
export function didipifaAdapter(baseUrl: string, cred: Record<string, string>): UpstreamAdapter {
  const base = baseUrl.replace(/\/+$/, "");

  async function req(method: string, path: string, body?: unknown) {
    let res: Response;
    try {
      res = await fetch(`${base}/api/v1${path}`, {
        method,
        headers: {
          authorization: `Bearer ${cred.api_token}`,
          accept: "application/json",
          ...(body ? { "content-type": "application/json" } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(20_000),
      });
    } catch (e: any) {
      throw new HttpError(0, "network_error", `无法连接上游：${e?.message || e}`);
    }
    const j = (await res.json().catch(() => null)) as any;
    if (!j) throw new HttpError(res.status >= 500 ? res.status : 0, "bad_response", `上游返回了非 JSON 响应（HTTP ${res.status}）`);
    if (!res.ok || (j.code !== undefined && j.code !== 0)) {
      throw new HttpError(res.status, String(j.code ?? "error"), j.message || j.msg || `HTTP ${res.status}`);
    }
    return j.data ?? j;
  }

  const pick = (o: any, keys: string[]) => {
    for (const k of keys) if (o?.[k] !== undefined && o?.[k] !== null && o?.[k] !== "") return o[k];
    return undefined;
  };

  const fromOrder = (o: any): PurchaseResult => {
    const remote = String(o?.order_sn ?? "");
    const cards = Array.isArray(o?.cards) ? o.cards.map(String) : [];
    if (o?.status === "completed" && cards.length) {
      return { state: "delivered", content: cards.join("\n"), remote, cost: yuanToCents(o.amount) };
    }
    if (["failed", "cancelled", "canceled", "refunded", "expired"].includes(String(o?.status))) {
      return { state: "failed", error: `上游订单状态：${o.status}`, remote };
    }
    return { state: "pending", remote, cost: yuanToCents(o?.amount) };
  };

  // request_id 须 8–100 字符，仅字母、数字、. _ : -
  const requestId = (orderNo: string) => `cffaka-${orderNo.replace(/[^A-Za-z0-9._:-]/g, "-")}`.slice(0, 100);

  const purchase: UpstreamAdapter["purchase"] = async ({ orderNo, item, quantity }) => {
    try {
      const d = await req("POST", "/orders", {
        goods_id: Number(item.meta.goods_id || item.ref),
        quantity,
        request_id: requestId(orderNo),
      });
      return fromOrder(d);
    } catch (e: any) {
      return isTransient(e) ? { state: "retry", error: e.message } : { state: "failed", error: `${e.message}（${e.code}）` };
    }
  };

  return {
    async test() {
      const d = await req("GET", "/account");
      const name = String(pick(d, ["username", "name", "nickname", "account", "email"]) ?? "");
      const bal = pick(d, ["balance", "money", "amount", "wallet_balance"]);
      // 临时诊断：看详情接口到底返回哪些字段
      let diag = "";
      try {
        const g = await req("GET", "/goods");
        const list: any[] = Array.isArray(g) ? g : g?.list || g?.items || g?.goods || [];
        const first = list[0] || {};
        diag = ` listKeys=${Object.keys(first).join(",")} first3=${list.slice(0, 3).map((x: any) => `${pick(x, ["id", "goods_id"])}:${pick(x, ["name", "title"])}`).join(" | ")}`;
        const id = pick(first, ["id", "goods_id"]);
        if (id !== undefined) {
          const det = await req("GET", `/goods/${encodeURIComponent(String(id))}`);
          const dd = det?.goods || det?.item || det;
          diag += ` detailKeys=${dd && typeof dd === "object" ? Object.keys(dd).join(",") : typeof det}`;
        }
      } catch (e: any) {
        diag = ` diagErr=${e?.message || e}`;
      }
      return { name: name + diag, balance: bal === undefined ? "?" : `¥${Number(bal).toFixed(2)}` };
    },
    async catalog() {
      const d = await req("GET", "/goods");
      const list: any[] = Array.isArray(d) ? d : d?.list || d?.items || d?.goods || d?.data || [];
      const items: UpstreamItem[] = [];
      for (const p of list) {
        const id = pick(p, ["id", "goods_id"]);
        if (id === undefined) continue;
        const desc = String(pick(p, ["description", "content", "detail", "intro", "desc"]) ?? "");
        const stockRaw = pick(p, ["stock", "inventory", "quantity", "count", "stock_quantity"]);
        const stock = stockRaw === undefined ? -1 : Number(stockRaw) < 0 ? -1 : Math.max(0, parseInt(String(stockRaw), 10) || 0);
        const status = pick(p, ["status", "is_on_sale", "on_sale", "enabled"]);
        items.push({
          ref: String(id),
          name: String(pick(p, ["name", "title", "goods_name"]) ?? id),
          category: String(pick(p, ["category_name", "category", "type_name", "type"]) ?? ""),
          cost: yuanToCents(pick(p, ["wholesale_price", "agent_price", "cost_price", "price", "sale_price", "amount"])),
          stock,
          delivery: "auto",
          cover: absUrl(base, String(pick(p, ["cover", "image", "img", "picture", "thumb"]) ?? "")),
          summary: desc.replace(/<[^>]*>/g, "").trim().slice(0, 200),
          description: desc,
          input_label: "",
          min_qty: 1,
          max_qty: 0,
          available: status === undefined ? true : ![0, "0", false, "off", "disabled"].includes(status as any),
          meta: { goods_id: Number(id) },
        });
      }
      // 列表接口通常不带商品详情，逐个拉详情补描述（并发 8 个，失败跳过不影响同步）
      const missing = items.filter((i) => !i.description);
      for (let s = 0; s < missing.length; s += 8) {
        await Promise.all(missing.slice(s, s + 8).map(async (it) => {
          try {
            const raw = await req("GET", `/goods/${encodeURIComponent(it.ref)}`);
            const d = raw?.goods || raw?.item || raw?.detail || raw;
            let desc = String(pick(d, ["description", "content", "detail", "intro", "desc", "goods_desc", "goods_detail", "detail_html", "content_html", "description_html", "desc_html", "html", "info", "remark", "note", "instructions"]) ?? "");
            if (!desc && d && typeof d === "object") {
              // 字段名未知时兜底：取详情里最长的字符串（简介通常最长），排除名称和链接
              for (const v of Object.values(d)) {
                if (typeof v === "string" && v.length > 50 && v.length > desc.length && !/^https?:\/\/\S+$/.test(v.trim())) desc = v;
              }
            }
            if (desc) {
              it.description = desc;
              it.summary = desc.replace(/<[^>]*>/g, "").trim().slice(0, 200);
            }
            if (!it.cover) it.cover = absUrl(base, String(pick(d, ["cover", "image", "img", "picture", "thumb"]) ?? ""));
          } catch {}
        }));
      }
      return items;
    },
    purchase,
    async query(input) {
      if (!input.remote) return purchase(input);
      try {
        return fromOrder(await req("GET", `/orders/${encodeURIComponent(input.remote)}`));
      } catch (e: any) {
        // 上游查不到该订单：用原 request_id 重新下单，幂等保证不重复扣款
        if (e instanceof HttpError && (e.status === 404 || e.code === "ORDER_NOT_FOUND")) return purchase(input);
        return isTransient(e) ? { state: "retry", error: e.message, remote: input.remote } : { state: "failed", error: e.message, remote: input.remote };
      }
    },
  };
}

export const didipifaPlugin: UpstreamPlugin = {
  id: "didipifa",
  name: "didipifa",
  version: "1.0.0",
  description: "对接 didipifa 余额取货 API v1，同步自动发货，幂等下单不重复扣款",
  help: "在 didipifa 用户中心获取 API Token 后填入（Token 等同支付密码，不要外泄）。采购从你的 didipifa 账户余额扣款并即时返回卡密；只支持自动发货商品。",
  baseUrlPlaceholder: "https://didipifa.net",
  fields: [{ key: "api_token", label: "API Token", type: "password", required: true }],
  create: ({ baseUrl, config }) => didipifaAdapter(baseUrl, config),
};
