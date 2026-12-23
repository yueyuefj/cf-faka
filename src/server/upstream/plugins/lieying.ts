import { createHmac, randomBytes} from "node:crypto";
import { strFromU8, unzipSync} from "fflate";
import { HttpError, type PurchaseResult, type UpstreamAdapter, type UpstreamItem, type UpstreamPlugin} from "../types";

/**
* 猎鹰卖号系统 API v1（https://lieyingtg.com/openapi/v1）
* 鉴权：App Key + App Secret，HMAC-SHA256 签名（Body 参数按 key 升序 URL 编码后尾接 timestamp/nonce）。
* 全部接口 POST JSON，HTTP 恒 200，以 body code 判断结果。
* 采购从账户余额扣款，死号差额自动退款；交付为文件（txt/zip），完成时下载解包交付，文件仅保留 24 小时。
* 幂等：idempotency_key 同账户内唯一，系统传入的 orderNo 已按（订单部分，货源）唯一。
*/
export function lieyingAdapter(baseUrl: string, cred: Record<string, string>): UpstreamAdapter {
const base = baseUrl.replace(/\/+$/, "").replace(/\/openapi\/v1$/, "") + "/openapi/v1";
const rate = Number(cred.rate) > 0? Number(cred.rate): 1;
const toCents = (v: unknown) => {
const n = parseFloat(String(v?? "0"));
return isFinite(n)? Math.round(n * rate * 100): 0;
};

function signedHeaders(params: Record<string, unknown>) {
const timestamp = String(Math.floor(Date.now() / 1000));
const nonce = randomBytes(8).toString("hex");
const qs = new URLSearchParams();
for (const k of Object.keys(params).sort()) {
if (params[k] === null || params[k] === undefined) continue;
qs.set(k, String(params[k]));
}
const signString = `${qs.toString()}&timestamp=${timestamp}&nonce=${nonce}`;
const sign = createHmac("sha256", cred.app_secret).update(signString).digest("hex");
return {
"content-type": "application/json",
"x-api-key": cred.app_key,
"x-api-timestamp": timestamp,
"x-api-nonce": nonce,
"x-api-sign": sign,
};
}

// 业务错误码 → HTTP 语义状态，供重试判定
const statusOf = (code: number) => (code === 1006? 429: code === 5000? 500: 400);

async function req(path: string, params: Record<string, unknown> = {}, timeoutMs = 20_000) {
let res: Response;
try {
res = await fetch(`${base}${path}`, {
method: "POST",
headers: signedHeaders(params),
body: JSON.stringify(params),
signal: AbortSignal.timeout(timeoutMs),
});
} catch (e: any) {
throw new HttpError(0, "network_error", `无法连接上游：${e?.message || e}`);
}
const j = (await res.json().catch(() => null)) as any;
if (!j) throw new HttpError(res.status >= 500? res.status: 0, "bad_response", `上游返回了非 JSON 响应（HTTP ${res.status}）`);
if (j.code!== 0) {
const err = new HttpError(statusOf(Number(j.code)), String(j.code), j.message || `错误码 ${j.code}`);
(err as any).data = j.data;
throw err;
}
return j.data?? j;
}

/** 下载发货文件并提取文本（txt 直接读，zip 解包拼接） */
async function downloadContent(orderNo: string): Promise<string> {
const params = { order_no: orderNo};
let res: Response;
try {
res = await fetch(`${base}/order/download`, {
method: "POST",
headers: signedHeaders(params),
body: JSON.stringify(params),
signal: AbortSignal.timeout(30_000),
});
} catch (e: any) {
throw new HttpError(0, "network_error", `发货文件下载失败：${e?.message || e}`);
}
const buf = new Uint8Array(await res.arrayBuffer());
if (buf.length > 20 * 1024 * 1024) throw new HttpError(0, "file_too_large", "发货文件过大");
// 错误时返回 JSON
if (buf.length && buf[0] === 0x7b) {
const j = JSON.parse(strFromU8(buf) || "{}") as any;
if (j.code!== 0) throw new HttpError(statusOf(Number(j.code)), String(j.code), j.message || "下载失败");
}
const isZip = buf.length > 4 && buf[0] === 0x50 && buf[1] === 0x4b;
if (!isZip) return strFromU8(buf).trim();
const entries = unzipSync(buf);
const parts: string[] = [];
for (const name of Object.keys(entries).sort()) {
if (name.endsWith("/")) continue;
const text = strFromU8(entries[name]).trim();
if (text) parts.push(Object.keys(entries).length > 1? `\n${text}`: text);
}
return parts.join("\n\n");
}

const fromOrder = async (o: any): Promise<PurchaseResult> => {
const remote = String(o?.order_no?? "");
const status = String(o?.status || "");
const cost = toCents(o?.total_amount);
if (status === "completed") {
try {
const content = await downloadContent(remote);
if (content) return { state: "delivered", content, remote, cost};
return { state: "retry", error: "发货文件内容为空，稍后重试下载", remote};
} catch (e: any) {
// 文件过期（24 小时）无法恢复，明确失败转人工
if (e instanceof HttpError && e.code === "2006") return { state: "failed", error: "上游发货文件已过期（仅保留 24 小时），需人工处理", remote};
return { state: "retry", error: e.message, remote};
}
}
if (status === "failed") return { state: "failed", error: "上游发货失败（已全额退款）", remote};
return { state: "pending", remote, cost};
};

const idempotencyKey = (orderNo: string) => `cffaka-${orderNo.replace(/[^A-Za-z0-9_-]/g, "-")}`.slice(0, 64);

const purchase: UpstreamAdapter["purchase"] = async ({ orderNo, item, quantity}) => {
const sync = quantity <= 20;
try {
const d = await req("/order/create", {
product_id: Number(item.meta.product_id || item.ref),
quantity,
mode: sync? "sync": "async",
idempotency_key: idempotencyKey(orderNo),
}, sync? 60_000: 20_000);
return await fromOrder(d);
} catch (e: any) {
// 幂等命中已失败订单：2003 且带原订单号
if (e instanceof HttpError && e.code === "2003" && e.data?.order_no) {
return { state: "failed", error: "上游发货失败（已全额退款）", remote: String(e.data.order_no)};
}
if (e instanceof HttpError && e.code === "2003") return { state: "failed", error: "上游库存不足"};
if (e instanceof HttpError && e.code === "2004") return { state: "failed", error: "上游余额不足"};
const transient = e instanceof HttpError && (e.status >= 500 || e.status === 429 || e.status === 0);
return transient? { state: "retry", error: e.message}: { state: "failed", error: `${e.message}（${e.code}）`};
}
};

return {
async test() {
const d = await req("/balance");
return { name: String(d?.account?? ""), balance: d?.balance === undefined? "?": String(d.balance)};
},
async catalog() {
const catNames = new Map<number, string>();
const cats = await req("/categories").catch(() => []);
for (const c of Array.isArray(cats)? cats: []) catNames.set(Number(c.category_id), String(c.name || ""));
const items: UpstreamItem[] = [];
for (let page = 1; page <= 100; page++) {
const d = await req("/products", { page, page_size: 50});
const list: any[] = d?.list || [];
for (const p of list) {
items.push({
ref: String(p.product_id),
name: String(p.name || p.product_id),
category: catNames.get(Number(p.category_id)) || "",
cost: toCents(p.price),
stock: p.stock === undefined? -1: Math.max(0, parseInt(String(p.stock), 10) || 0),
delivery: "auto",
cover: "",
summary: "",
description: "",
input_label: "",
min_qty: 1,
max_qty: 0,
available: true,
meta: { product_id: Number(p.product_id)},
});
}
if (!list.length || page * 50 >= Number(d?.total || 0)) break;
}
return items;
},
purchase,
async query(input) {
if (!input.remote) return purchase(input);
try {
return await fromOrder(await req("/order/query", { order_no: input.remote}));
} catch (e: any) {
// 订单不存在：用原幂等键重新下单，命中原订单或真正新建
if (e instanceof HttpError && e.code === "2005") return purchase(input);
const transient = e instanceof HttpError && (e.status >= 500 || e.status === 429 || e.status === 0);
return transient? { state: "retry", error: e.message, remote: input.remote}: { state: "failed", error: e.message, remote: input.remote};
}
},
};
}

export const lieyingPlugin: UpstreamPlugin = {
id: "lieying",
name: "猎鹰卖号",
version: "1.0.0",
description: "对接猎鹰卖号系统 API（HMAC 签名），死号自动退款，账号文件自动下载交付",
help: "联系猎鹰管理员或在主站 Telegram 机器人「申请 API Key」获取 App Key 和 App Secret。采购从账户余额扣款，死号差额自动退回；发货为 txt/zip 文件，系统自动下载后交付（文件仅保留 24 小时，系统会及时抓取）。文档未注明币种：若余额为人民币汇率填 1，若为 USDT 填实际汇率。",
baseUrlPlaceholder: "https://lieyingtg.com",
currency: "$",
fields: [
{ key: "app_key", label: "App Key", required: true},
{ key: "app_secret", label: "App Secret", type: "password", required: true},
{ key: "rate", label: "汇率（1 单位 =? 元）", type: "number", default: "1", help: "人民币填 1，USDT 填实际汇率；进价和成本按此换算"},
],
features: { callback: true, asyncDelivery: true},
create: ({ baseUrl, config}) => lieyingAdapter(baseUrl, config),
async callback({ config}, req) {
let body: Record<string, unknown> = {};
try {
body = JSON.parse(req.body || "{}");
} catch {
for (const [k, v] of new URLSearchParams(req.body || "")) body[k] = v;
}
const sign = String(body.sign || "");
if (!sign ||!body.order_no) return null;
const qs = new URLSearchParams();
for (const k of Object.keys(body).sort()) {
if (k === "sign" || body[k] === null || body[k] === undefined) continue;
qs.set(k, String(body[k]));
}
const expected = createHmac("sha256", config.app_secret).update(qs.toString()).digest("hex");
if (expected!== sign) return null;
return { remote: String(body.order_no), reply: { code: 0}};
},
};
