import { createHmac, randomBytes} from "node:crypto";
import { strFromU8, unzipSync} from "fflate";
import { HttpError, isTransient, type PurchaseResult, type UpstreamAdapter, type UpstreamItem, type UpstreamPlugin} from "../types";

/**
* 大喜号铺分销 API（https://fenxiao.amao.pro/api/v1）
* 鉴权：App Key + App Secret，HMAC-SHA256 签名（业务参数按 key 升序 + timestamp + nonce，URL 编码后签名）。
* 采购从 API 客户余额扣款（币种 USDT，进价按配置汇率换算为人民币分）。
* 异步发货：订单完成后 files 数组给出下载地址，账号包为文件（zip/txt），下载解包后作为发货内容。
* 幂等：outOrderId 在同一 API 客户内唯一，系统传入的 orderNo 已按（订单部分，货源）唯一。
*/
export function daxiAdapter(baseUrl: string, cred: Record<string, string>): UpstreamAdapter {
const base = baseUrl.replace(/\/+$/, "").replace(/\/api\/v1$/, "") + "/api/v1";
const rate = Number(cred.usdt_rate) > 0? Number(cred.usdt_rate): 7.2;
const toCents = (v: unknown) => {
const n = parseFloat(String(v?? "0"));
return isFinite(n)? Math.round(n * rate * 100): 0;
};

const normalize = (v: unknown): string => {
if (v!== null && typeof v === "object") return stableJson(v);
if (typeof v === "boolean") return v? "true": "false";
return String(v);
};
const stableJson = (v: any): string => {
if (Array.isArray(v)) return `[${v.map(stableJson).join(",")}]`;
if (v!== null && typeof v === "object") {
return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stableJson(v[k])}`).join(",")}}`;
}
return JSON.stringify(v);
};

function signedHeaders(params: Record<string, unknown>) {
const timestamp = String(Math.floor(Date.now() / 1000));
const nonce = randomBytes(12).toString("base64url").replace(/[^A-Za-z0-9]/g, "").slice(0, 16).padEnd(16, "0");
const values = new URLSearchParams();
for (const k of Object.keys(params).sort()) {
if (params[k] === null || params[k] === undefined) continue;
values.set(k, normalize(params[k]));
}
values.set("timestamp", timestamp);
values.set("nonce", nonce);
const sign = createHmac("sha256", cred.app_secret).update(values.toString()).digest("hex");
return {
"x-api-key": cred.app_key,
"x-api-timestamp": timestamp,
"x-api-nonce": nonce,
"x-api-sign": sign,
};
}

async function req(method: string, path: string, params: Record<string, unknown> = {}, timeoutMs = 20_000) {
const isGet = method === "GET";
const qs = isGet && Object.keys(params).length? `?${new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)]))}`: "";
let res: Response;
try {
res = await fetch(`${base}${path}${qs}`, {
method,
headers: {...signedHeaders(params),...(isGet? {}: { "content-type": "application/json"})},
body: isGet? undefined: JSON.stringify(params),
signal: AbortSignal.timeout(timeoutMs),
});
} catch (e: any) {
throw new HttpError(0, "network_error", `无法连接上游：${e?.message || e}`);
}
const j = (await res.json().catch(() => null)) as any;
if (!j) throw new HttpError(res.status >= 500? res.status: 0, "bad_response", `上游返回了非 JSON 响应（HTTP ${res.status}）`);
if (!res.ok || j.success === false) {
throw new HttpError(res.status, String(j.error || "error"), j.message || j.error || `HTTP ${res.status}`);
}
return j.data?? j;
}

/** 下载发货文件并提取文本内容（zip 解包拼接文本文件，纯文本直接读） */
async function downloadContent(orderId: string, files: any[]): Promise<string> {
const parts: string[] = [];
for (let i = 0; i < files.length; i++) {
const f = files[i] || {};
const fileId = String(f.fileId?? f.id?? i);
const url = typeof f.downloadUrl === "string" && /^https?:\/\//.test(f.downloadUrl)
? f.downloadUrl
: `${base}/orders/${encodeURIComponent(orderId)}/files/${encodeURIComponent(fileId)}`;
let res: Response;
try {
res = await fetch(url, { headers: signedHeaders({}), signal: AbortSignal.timeout(30_000)});
} catch (e: any) {
throw new HttpError(0, "network_error", `发货文件下载失败：${e?.message || e}`);
}
if (!res.ok) throw new HttpError(res.status, "download_failed", `发货文件下载失败（HTTP ${res.status}）`);
const buf = new Uint8Array(await res.arrayBuffer());
if (buf.length > 20 * 1024 * 1024) throw new HttpError(0, "file_too_large", "发货文件过大");
const isZip = buf.length > 4 && buf[0] === 0x50 && buf[1] === 0x4b;
if (isZip) {
const entries = unzipSync(buf);
for (const name of Object.keys(entries).sort()) {
if (name.endsWith("/")) continue;
const text = strFromU8(entries[name]).trim();
if (text) parts.push(Object.keys(entries).length > 1? `\n${text}`: text);
}
} else {
const text = strFromU8(buf).trim();
if (text) parts.push(text);
}
}
return parts.join("\n\n");
}

const fromOrder = async (o: any): Promise<PurchaseResult> => {
const remote = String(o?.orderId?? "");
const status = String(o?.status || "");
const cost = toCents(o?.amountCharged);
if ((status === "completed" || status === "partial") && Array.isArray(o?.files) && o.files.length) {
try {
const content = await downloadContent(remote, o.files);
if (content) return { state: "delivered", content, remote, cost};
return { state: "retry", error: "发货文件内容为空，稍后重试下载", remote};
} catch (e: any) {
return { state: "retry", error: e.message, remote};
}
}
if (status === "failed") return { state: "failed", error: "上游订单失败（已全额退款）", remote};
if (status === "review_required") return { state: "pending", remote, cost};
return { state: "pending", remote, cost};
};

const outOrderId = (orderNo: string) => `cffaka-${orderNo}`.slice(0, 64);

const purchase: UpstreamAdapter["purchase"] = async ({ orderNo, item, quantity}) => {
try {
const sync = quantity <= 5;
const d = await req("POST", "/orders", {
productId: String(item.meta.productId || item.ref),
quantityPurchased: quantity,
outOrderId: outOrderId(orderNo),
mode: sync? "sync": "async",
}, sync? 75_000: 20_000);
return await fromOrder(d);
} catch (e: any) {
if (e instanceof HttpError && e.code === "insufficient_stock") return { state: "failed", error: "上游库存不足"};
if (e instanceof HttpError && e.code === "insufficient_balance") return { state: "failed", error: "上游余额不足"};
return isTransient(e)? { state: "retry", error: e.message}: { state: "failed", error: `${e.message}（${e.code}）`};
}
};

return {
async test() {
const d = await req("GET", "/balance");
const name = String(d?.name?? d?.username?? d?.clientName?? d?.appKey?? "");
const bal = d?.balance?? d?.availableBalance?? d?.amount;
const cur = String(d?.currency || "USDT");
return { name, balance: bal === undefined? "?": `${Number(bal).toFixed(2)} ${cur}`};
},
async catalog() {
const d = await req("GET", "/products");
const list: any[] = Array.isArray(d)? d: d?.products || d?.items || d?.list || [];
const items: UpstreamItem[] = [];
for (const p of list) {
if (!p?.productId) continue;
const descLines = [
p.categoryName || p.kind? `分类：${p.categoryName || p.kind}`: "",
p.memberCategory? `会员类型：${p.memberCategory}`: "",
p.supplierTitle? `供应商标题：${p.supplierTitle}`: "",
].filter(Boolean);
items.push({
ref: String(p.productId),
name: String(p.productName || p.displayKind || p.detailKind || p.productId),
category: String(p.categoryName || p.kind || p.groupKind || ""),
cost: toCents(p.price),
stock: p.stock === undefined? -1: Math.max(0, parseInt(String(p.stock), 10) || 0),
delivery: "auto",
cover: "",
summary: String(p.supplierTitle || p.memberType || "").slice(0, 200),
description: descLines.join("\n"),
input_label: "",
min_qty: 1,
max_qty: 0,
available: true,
meta: { productId: String(p.productId), currency: String(p.currency || "USDT")},
});
}
return items;
},
purchase,
async query(input) {
try {
const d = input.remote
? await req("GET", `/orders/${encodeURIComponent(input.remote)}`)
: await req("GET", `/orders/by-out-order/${encodeURIComponent(outOrderId(input.orderNo))}`);
return await fromOrder(d);
} catch (e: any) {
// 上游查不到该订单：用原 outOrderId 重新下单，幂等保证不重复扣款
if (e instanceof HttpError && (e.status === 404 || e.code === "order_not_found")) return purchase(input);
return isTransient(e)? { state: "retry", error: e.message, remote: input.remote}: { state: "failed", error: e.message, remote: input.remote};
}
},
};
}

export const daxiPlugin: UpstreamPlugin = {
id: "daxi",
name: "大喜号铺",
version: "1.0.0",
description: "对接大喜号铺分销 API（HMAC 签名），异步发货，账号包文件自动下载解包交付",
help: "API 客户需由大喜号铺运营在总后台人工开通（咨询 @daxi），开通后拿到 App Key 和 App Secret（Secret 只显示一次）。采购从 API 客户余额扣款，币种 USDT；进价按下方汇率换算成人民币。发货为账号包文件，系统会自动下载解包后交付给买家。",
baseUrlPlaceholder: "https://fenxiao.amao.pro",
fields: [
{ key: "app_key", label: "App Key", required: true},
{ key: "app_secret", label: "App Secret", type: "password", required: true},
{ key: "usdt_rate", label: "USDT 汇率（1 USDT =? 元）", type: "number", default: "7.2", help: "上游价格为 USDT，进价和成本按此汇率换算成人民币"},
],
features: { callback: true, asyncDelivery: true},
create: ({ baseUrl, config}) => daxiAdapter(baseUrl, config),
async callback({ config}, req) {
let body: any;
try {
body = JSON.parse(req.body || "{}");
} catch {
return null;
}
const sign = String(body.sign || "");
if (!sign ||!body.orderId) return null;
const values = new URLSearchParams();
for (const k of Object.keys(body).sort()) {
if (k === "sign" || body[k] === null || body[k] === undefined) continue;
values.set(k, typeof body[k] === "boolean"? String(body[k]): String(body[k]));
}
const expected = createHmac("sha256", config.app_secret).update(values.toString()).digest("hex");
if (expected!== sign) return null;
return { remote: String(body.orderId), reply: { success: true}};
},
};
