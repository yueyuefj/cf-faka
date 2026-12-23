import { absUrl, HttpError, isTransient, yuanToCents, type PurchaseResult, type UpstreamAdapter, type UpstreamItem, type UpstreamPlugin } from "../types";

/**
 * didipifa 余额取货 API v1（https://didipifa.net/api/v1）
 * 认证：Authorization: Bearer <API Token>；采购从账户余额扣款，同步自动发货返回卡密。
 * 幂等：request_id 永久唯一，同号重试返回原订单不重复扣款；系统传入的 orderNo
 * 已按（订单部分，货源）唯一，直接用作 request_id。
 */
// 上游详情里常见命名实体（&middot; &ldquo; &yen; 等）站内会字面显示，抓取时解码；
// 只解安全清单 + 数字实体（排除 <>&"'，防解出标签），&amp; 最后处理防二次解码
const NAMED_ENTITIES: Record<string, string> = {
  middot: "·", bull: "•", yen: "¥", ldquo: "“", rdquo: "”", lsquo: "‘", rsquo: "’",
  hellip: "…", mdash: "—", ndash: "–", nbsp: " ", rarr: "→", larr: "←",
  copy: "©", reg: "®", trade: "™", deg: "°", plusmn: "±", times: "×", divide: "÷",
};
function decodeEntities(s: string): string {
  return s
    .replace(/&([a-z]+);/gi, (m, name) => NAMED_ENTITIES[String(name).toLowerCase()] ?? m)
    .replace(/&#(\d+);/g, (m, n) => {
      const cp = Number(n);
      return cp > 31 && cp < 0x110000 && ![34, 38, 39, 60, 62].includes(cp) ? String.fromCodePoint(cp) : m;
    })
    .replace(/&amp;/g, "&");
}

export function didipifaAdapter(baseUrl: string, cred: Record<string, string>): UpstreamAdapter {
  const base = baseUrl.replace(/\/+$/, "").replace(/\/api\/v1$/, "");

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


  // API 不给封面图：按商品名里的国家/品牌自动配图（国旗用 flagcdn，品牌用 simpleicons）
  const COVER_MAP: [string, string][] = [
    ["苹果", "https://cdn.simpleicons.org/apple"], ["Apple", "https://cdn.simpleicons.org/apple"], ["ID】", "https://cdn.simpleicons.org/apple"],
    ["GPT", "https://upload.wikimedia.org/wikipedia/commons/0/04/ChatGPT_logo.svg"],
    ["谷歌", "https://upload.wikimedia.org/wikipedia/commons/c/c1/Google_%22G%22_logo.svg"],
    ["Google", "https://upload.wikimedia.org/wikipedia/commons/c/c1/Google_%22G%22_logo.svg"],
    ["美国", "https://flagcdn.com/w320/us.png"], ["韩国", "https://flagcdn.com/w320/kr.png"],
    ["英国", "https://flagcdn.com/w320/gb.png"], ["印度尼西亚", "https://flagcdn.com/w320/id.png"], ["印度", "https://flagcdn.com/w320/in.png"],
    ["日本", "https://flagcdn.com/w320/jp.png"], ["德国", "https://flagcdn.com/w320/de.png"],
    ["法国", "https://flagcdn.com/w320/fr.png"], ["加拿大", "https://flagcdn.com/w320/ca.png"],
    ["澳大利亚", "https://flagcdn.com/w320/au.png"], ["澳洲", "https://flagcdn.com/w320/au.png"],
    ["俄罗斯", "https://flagcdn.com/w320/ru.png"], ["巴西", "https://flagcdn.com/w320/br.png"],
    ["印尼", "https://flagcdn.com/w320/id.png"], ["印度尼西亚", "https://flagcdn.com/w320/id.png"],
    ["越南", "https://flagcdn.com/w320/vn.png"], ["泰国", "https://flagcdn.com/w320/th.png"],
    ["菲律宾", "https://flagcdn.com/w320/ph.png"], ["马来西亚", "https://flagcdn.com/w320/my.png"],
    ["新加坡", "https://flagcdn.com/w320/sg.png"], ["香港", "https://flagcdn.com/w320/hk.png"],
    ["台湾", "https://flagcdn.com/w320/tw.png"], ["中国", "https://flagcdn.com/w320/cn.png"],
    ["土耳其", "https://flagcdn.com/w320/tr.png"], ["荷兰", "https://flagcdn.com/w320/nl.png"],
    ["西班牙", "https://flagcdn.com/w320/es.png"], ["意大利", "https://flagcdn.com/w320/it.png"],
    ["墨西哥", "https://flagcdn.com/w320/mx.png"], ["阿根廷", "https://flagcdn.com/w320/ar.png"],
    ["乌克兰", "https://flagcdn.com/w320/ua.png"], ["波兰", "https://flagcdn.com/w320/pl.png"],
    ["瑞典", "https://flagcdn.com/w320/se.png"], ["瑞士", "https://flagcdn.com/w320/ch.png"],
    ["新西兰", "https://flagcdn.com/w320/nz.png"], ["南非", "https://flagcdn.com/w320/za.png"],
    ["埃及", "https://flagcdn.com/w320/eg.png"], ["尼日利亚", "https://flagcdn.com/w320/ng.png"],
    ["巴基斯坦", "https://flagcdn.com/w320/pk.png"], ["孟加拉", "https://flagcdn.com/w320/bd.png"],
    ["缅甸", "https://flagcdn.com/w320/mm.png"], ["柬埔寨", "https://flagcdn.com/w320/kh.png"],
    ["哈萨克", "https://flagcdn.com/w320/kz.png"], ["伊朗", "https://flagcdn.com/w320/ir.png"],
    ["沙特", "https://flagcdn.com/w320/sa.png"], ["以色列", "https://flagcdn.com/w320/il.png"],
    ["哥伦比亚", "https://flagcdn.com/w320/co.png"], ["智利", "https://flagcdn.com/w320/cl.png"],
    ["秘鲁", "https://flagcdn.com/w320/pe.png"],
    ["喀麦隆", "https://flagcdn.com/w320/cm.png"], ["格陵兰", "https://flagcdn.com/w320/gl.png"],
    ["爱沙尼亚", "https://flagcdn.com/w320/ee.png"], ["奥地利", "https://flagcdn.com/w320/at.png"],
    ["乌兹别克", "https://flagcdn.com/w320/uz.png"], ["葡萄牙", "https://flagcdn.com/w320/pt.png"],
    ["希腊", "https://flagcdn.com/w320/gr.png"], ["伯利兹", "https://flagcdn.com/w320/bz.png"],
    ["古巴", "https://flagcdn.com/w320/cu.png"], ["美区", "https://flagcdn.com/w320/us.png"],
    ["吉尔吉斯", "https://flagcdn.com/w320/kg.png"], ["塔吉克", "https://flagcdn.com/w320/tj.png"],
    ["土库曼", "https://flagcdn.com/w320/tm.png"], ["阿塞拜疆", "https://flagcdn.com/w320/az.png"],
    ["格鲁吉亚", "https://flagcdn.com/w320/ge.png"], ["亚美尼亚", "https://flagcdn.com/w320/am.png"],
    ["白俄罗斯", "https://flagcdn.com/w320/by.png"], ["摩尔多瓦", "https://flagcdn.com/w320/md.png"],
    ["罗马尼亚", "https://flagcdn.com/w320/ro.png"], ["保加利亚", "https://flagcdn.com/w320/bg.png"],
    ["塞尔维亚", "https://flagcdn.com/w320/rs.png"], ["克罗地亚", "https://flagcdn.com/w320/hr.png"],
    ["捷克", "https://flagcdn.com/w320/cz.png"], ["斯洛伐克", "https://flagcdn.com/w320/sk.png"],
    ["匈牙利", "https://flagcdn.com/w320/hu.png"], ["芬兰", "https://flagcdn.com/w320/fi.png"],
    ["挪威", "https://flagcdn.com/w320/no.png"], ["丹麦", "https://flagcdn.com/w320/dk.png"],
    ["爱尔兰", "https://flagcdn.com/w320/ie.png"], ["比利时", "https://flagcdn.com/w320/be.png"],
    ["捷克", "https://flagcdn.com/w320/cz.png"], ["立陶宛", "https://flagcdn.com/w320/lt.png"],
    ["拉脱维亚", "https://flagcdn.com/w320/lv.png"], ["冰岛", "https://flagcdn.com/w320/is.png"],
    ["委内瑞拉", "https://flagcdn.com/w320/ve.png"], ["厄瓜多尔", "https://flagcdn.com/w320/ec.png"],
    ["玻利维亚", "https://flagcdn.com/w320/bo.png"], ["巴拉圭", "https://flagcdn.com/w320/py.png"],
    ["乌拉圭", "https://flagcdn.com/w320/uy.png"], ["危地马拉", "https://flagcdn.com/w320/gt.png"],
    ["洪都拉斯", "https://flagcdn.com/w320/hn.png"], ["尼加拉瓜", "https://flagcdn.com/w320/ni.png"],
    ["巴拿马", "https://flagcdn.com/w320/pa.png"], ["多米尼加", "https://flagcdn.com/w320/do.png"],
    ["牙买加", "https://flagcdn.com/w320/jm.png"], ["肯尼亚", "https://flagcdn.com/w320/ke.png"],
    ["加纳", "https://flagcdn.com/w320/gh.png"], ["埃塞俄比亚", "https://flagcdn.com/w320/et.png"],
    ["摩洛哥", "https://flagcdn.com/w320/ma.png"], ["阿尔及利亚", "https://flagcdn.com/w320/dz.png"],
    ["突尼斯", "https://flagcdn.com/w320/tn.png"], ["伊拉克", "https://flagcdn.com/w320/iq.png"],
    ["阿富汗", "https://flagcdn.com/w320/af.png"], ["尼泊尔", "https://flagcdn.com/w320/np.png"],
    ["斯里兰卡", "https://flagcdn.com/w320/lk.png"], ["老挝", "https://flagcdn.com/w320/la.png"],
    ["文莱", "https://flagcdn.com/w320/bn.png"], ["蒙古", "https://flagcdn.com/w320/mn.png"],
    ["朝鲜", "https://flagcdn.com/w320/kp.png"], ["澳门", "https://flagcdn.com/w320/mo.png"],
    ["GPT", "https://cdn.simpleicons.org/openai"], ["推特", "https://cdn.simpleicons.org/x"],
    ["Twitter", "https://cdn.simpleicons.org/x"], ["苹果", "https://cdn.simpleicons.org/apple"],
    ["Apple", "https://cdn.simpleicons.org/apple"], ["iCloud", "https://cdn.simpleicons.org/icloud"],
    ["谷歌", "https://cdn.simpleicons.org/google"], ["Google", "https://cdn.simpleicons.org/google"],
    ["Gmail", "https://cdn.simpleicons.org/gmail"], ["hotmail", "https://thumb.wikimedia.org/wikipedia/commons/thumb/c/cc/Microsoft_Outlook_Icon_%282025%E2%80%93present%29.svg/250px-Microsoft_Outlook_Icon_%282025%E2%80%93present%29.svg.png"],
    ["Outlook", "https://thumb.wikimedia.org/wikipedia/commons/thumb/c/cc/Microsoft_Outlook_Icon_%282025%E2%80%93present%29.svg/250px-Microsoft_Outlook_Icon_%282025%E2%80%93present%29.svg.png"], ["电报", "https://cdn.simpleicons.org/telegram"],
    ["Telegram", "https://cdn.simpleicons.org/telegram"],
  ];
  const autoCover = (name: string) => {
    for (const [kw, url] of COVER_MAP) if (name.includes(kw)) return url;
    return "https://cdn.simpleicons.org/telegram";
  };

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
      return { name, balance: bal === undefined ? "?" : `¥${Number(bal).toFixed(2)}` };
    },
    async catalog(fast?: boolean) {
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
          cover: absUrl(base, String(pick(p, ["cover", "image", "img", "picture", "thumb"]) ?? "")) || autoCover(String(pick(p, ["name", "title", "goods_name"]) ?? "")),
          summary: desc.replace(/<[^>]*>/g, "").trim().slice(0, 200),
          description: desc,
          input_label: "",
          min_qty: 1,
          max_qty: 0,
          available: status === undefined ? true : ![0, "0", false, "off", "disabled"].includes(status as any),
          meta: { goods_id: Number(id) },
        });
      }
      // API 不提供简介（只有 id/name/price/stock），从公开商品页抓「商品详情」补上
      // Worker 单次请求子请求数有限：随机顺序+每轮最多抓 40 个，多同步几次补齐
      const missing = fast ? [] : items.filter((i) => !i.description).sort(() => Math.random() - 0.5).slice(0, 90);
      for (let s = 0; s < missing.length; s += 3) {
        await Promise.all(missing.slice(s, s + 3).map(async (it) => {
          try {
            let html = "";
            for (let attempt = 0; attempt < 3 && !html; attempt++) { if (attempt) await new Promise((r) => setTimeout(r, 800 * attempt));
              try {
                const res = await fetch(`${base}/buy/${encodeURIComponent(it.ref)}`, {
                  headers: { accept: "text/html", "user-agent": "Mozilla/5.0" },
                  signal: AbortSignal.timeout(20_000),
                });
                if (res.ok) html = await res.text();
              } catch {}
            }
            if (!html) return;
            let start = -1;
            for (const kw of ["商品详情", "商品介绍", "产品详情", "详情介绍"]) {
              start = html.indexOf(kw);
              if (start >= 0) break;
            }
            if (start < 0) return;
            let seg = html.slice(start + 4);
            const gt = seg.indexOf(">");
            if (gt >= 0 && gt < 200) seg = seg.slice(gt + 1);
            let end = seg.length;
            for (const marker of ["立即购买", "加入购物车", "购买数量", "联系方式", "订单查询", "提示 ×", "提示×", "客服休息时段", "客服休息中", "滴滴批发网", "</body>"]) {
              const idx = seg.indexOf(marker);
              // 「提示 ×」是人家页脚弹窗，详情再短也要切；其余标记防误切正文，保留 60 字门槛
              const minIdx = marker.startsWith("提示") || marker.startsWith("客服休息") ? 0 : 60;
              if (idx > minIdx && idx < end) end = idx;
            }
            seg = seg.slice(0, end)
              .replace(/<script[\s\S]*?<\/script>/gi, "")
              .replace(/<style[\s\S]*?<\/style>/gi, "")
              .replace(/<form[\s\S]*?<\/form>/gi, "")
              .trim();
            // 去掉尾部未闭合的标签残片
            const lastLt = seg.lastIndexOf("<");
            if (lastLt > seg.lastIndexOf(">")) seg = seg.slice(0, lastLt).trim();
            // 上游胶囊标题是内联样式，站内会剥离 style，转成 class 保留美化
            seg = seg.replace(/<(span|div|p|strong|b|font)([^>]*?)style="([^"]*)"([^>]*)>/gi, (m, tag, pre, style, post) =>
              /border-radius|background/i.test(style) ? `<${tag}${pre}class="dd-capsule"${post}>` : m);
            seg = decodeEntities(decodeEntities(seg));
            if (seg.replace(/<[^>]*>/g, "").trim().length > 5) {
              it.description = seg.slice(0, 20000);
              it.summary = seg.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ")
                .replace(/提示\s*×.*$/, "").replace(/\s*提示\s*$/, "").trim().slice(0, 200);
            }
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
