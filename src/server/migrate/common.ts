import type { Platform } from "../platform";
import { buildInserts } from "../db";
import { randomString } from "../services/settings";
import { sniffImage } from "../services/util";

export interface MigrateConn {
  host: string;
  port?: number;
  user: string;
  password: string;
  database: string;
  prefix?: string;
  ssl?: boolean;
  /** MySQL 8 caching_sha2_password 在非 SSL 连接下需要获取服务器公钥 */
  allowPublicKeyRetrieval?: boolean;
}

export interface MigrateOptions {
  orders?: boolean;
  payments?: boolean;
  soldCards?: boolean;
  /** 旧站点地址，用于补全图片相对路径，如 https://old.example.com */
  imageBase?: string;
  /** 下载图片到本系统存储 */
  downloadImages?: boolean;
}

export interface MigrateRequest {
  source: "dujiaoka" | "acgfaka" | "dujiaonext";
  conn: MigrateConn;
  options?: MigrateOptions;
  step?: string;
  cursor?: number;
}

export interface MysqlLike {
  query(sql: string, params?: unknown[]): Promise<[any, any]>;
  end(): Promise<void>;
}

export interface Ctx {
  platform: Platform;
  mysql: MysqlLike;
  prefix: string;
  options: MigrateOptions;
  columns: Map<string, Set<string>>;
}

export interface StepDef {
  key: string;
  label: string;
  /** 每批读取行数 */
  batch: (ctx: Ctx) => number;
  /** 处理一批，返回 读取的行数 / 最后一个 id / 写入数 */
  run: (ctx: Ctx, cursor: number, limit: number) => Promise<{ read: number; lastId: number; written: number }>;
  enabled?: (ctx: Ctx) => boolean;
}

const isWorkers = typeof navigator !== "undefined" && navigator.userAgent === "Cloudflare-Workers";

export async function connectMysql(conn: MigrateConn): Promise<MysqlLike> {
  const mysql = await import("mysql2/promise");
  const c = await mysql.createConnection({
    host: conn.host,
    port: Number(conn.port) || 3306,
    user: conn.user,
    password: conn.password,
    database: conn.database,
    charset: "utf8mb4",
    dateStrings: true,
    connectTimeout: 15000,
    // Workers 不允许 eval，mysql2 需要关闭
    disableEval: true,
    // Workers 的 TLS 不支持跳过证书校验；Node 下允许自签证书
    ssl: conn.ssl ? (isWorkers ? {} : { rejectUnauthorized: false }) : undefined,
    allowPublicKeyRetrieval: !!conn.allowPublicKeyRetrieval,
  } as any);
  return c as unknown as MysqlLike;
}

export function table(ctx: { prefix: string }, name: string) {
  return "`" + ctx.prefix + name + "`";
}

export function safePrefix(p: string | undefined, def: string) {
  const v = p === undefined || p === null ? def : String(p);
  if (!/^[A-Za-z0-9_]*$/.test(v)) throw new Error("表前缀不合法");
  return v;
}

export async function hasTable(ctx: Ctx, name: string) {
  const [rows] = await ctx.mysql.query(`SHOW TABLES LIKE ?`, [ctx.prefix + name]);
  return (rows as any[]).length > 0;
}

export async function columns(ctx: Ctx, name: string) {
  const key = ctx.prefix + name;
  if (!ctx.columns.has(key)) {
    const [rows] = await ctx.mysql.query(`SHOW COLUMNS FROM ${table(ctx, name)}`);
    ctx.columns.set(key, new Set((rows as any[]).map((r) => r.Field)));
  }
  return ctx.columns.get(key)!;
}

export async function countRows(ctx: Ctx, name: string, where = "") {
  if (!(await hasTable(ctx, name))) return null;
  const [rows] = await ctx.mysql.query(`SELECT COUNT(*) AS n FROM ${table(ctx, name)} ${where}`);
  return Number((rows as any[])[0].n);
}

/** 按 id 递增分页读取 */
export async function fetchPage(ctx: Ctx, name: string, cursor: number, limit: number) {
  const [rows] = await ctx.mysql.query(`SELECT * FROM ${table(ctx, name)} WHERE id > ? ORDER BY id ASC LIMIT ?`, [cursor, limit]);
  return rows as any[];
}

export function parseDate(v: unknown): number {
  if (v === null || v === undefined || v === "" || v === "0000-00-00 00:00:00") return Date.now();
  if (v instanceof Date) return v.getTime();
  if (typeof v === "number") return v < 1e12 ? v * 1000 : v;
  const s = String(v);
  if (/^\d+$/.test(s)) return Number(s) < 1e12 ? Number(s) * 1000 : Number(s);
  const t = Date.parse(s.replace(" ", "T") + (/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? "" : "+08:00"));
  return isNaN(t) ? Date.now() : t;
}

export function yuan(v: unknown) {
  const n = parseFloat(String(v ?? "0"));
  return isFinite(n) ? Math.round(n * 100) : 0;
}

export const int = (v: unknown, d = 0) => {
  const n = parseInt(String(v ?? ""), 10);
  return isFinite(n) ? n : d;
};

export const str = (v: unknown) => (v === null || v === undefined ? "" : String(v));

export function absUrl(base: string | undefined, path: string) {
  if (!path) return "";
  if (/^(https?:)?\/\//i.test(path) || path.startsWith("data:")) return path;
  const b = (base || "").replace(/\/+$/, "");
  if (!b) return path;
  return `${b}${path.startsWith("/") ? "" : "/"}${path}`;
}

/** 图片地址是否指向私网/本机（防迁移时 SSRF 打内网与云元数据地址） */
function isPrivateHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "localhost" || h.endsWith(".local") || h.endsWith(".internal")) return true;
  if (h === "::1" || h.startsWith("fe80:") || h.startsWith("fc") || h.startsWith("fd")) return true;
  const m = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 0 || a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || a >= 224;
}

/** 下载远程图片到本系统存储，失败时返回原地址 */
export async function localizeImage(ctx: Pick<Ctx, "platform" | "options">, url: string) {
  if (!ctx.options.downloadImages || !/^https?:\/\//i.test(url)) return url;
  try {
    const target = new URL(url);
    if (isPrivateHost(target.hostname)) return url;
    // 不跟随重定向，防止公网地址跳转到内网；限大小流式读取，防超大文件打爆内存
    const res = await fetch(url, { signal: AbortSignal.timeout(8000), redirect: "error" });
    if (!res.ok || !res.body) return url;
    const MAX = 5 * 1024 * 1024;
    if (Number(res.headers.get("content-length") || 0) > MAX) return url;
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > MAX) {
        await reader.cancel().catch(() => {});
        return url;
      }
      chunks.push(value);
    }
    const data = new Uint8Array(size);
    let off = 0;
    for (const ch of chunks) {
      data.set(ch, off);
      off += ch.length;
    }
    // 按魔数识别真实类型；SVG 可内嵌脚本，一律不落地
    const sniffed = sniffImage(data);
    if (!sniffed) return url;
    const key = `migrated/${randomString(16)}.${sniffed.ext}`;
    await ctx.platform.storage.put(key, data.buffer as ArrayBuffer, sniffed.contentType);
    return `/uploads/${key}`;
  } catch {
    return url;
  }
}

export async function insertRows(ctx: Pick<Ctx, "platform">, tableName: string, cols: string[], rows: unknown[][], verb = "INSERT OR REPLACE") {
  if (!rows.length) return 0;
  const stmts = buildInserts(tableName, cols, rows, verb);
  for (let i = 0; i < stmts.length; i += 40) await ctx.platform.db.batch(stmts.slice(i, i + 40));
  return rows.length;
}

export const PRODUCT_COLS = [
  "id", "category_id", "name", "summary", "description", "cover", "price", "original_price", "delivery_type",
  "manual_stock", "min_qty", "max_qty", "buy_prompt", "wholesale", "input_label", "sales", "sort", "enabled",
  "created_at", "updated_at",
];

export const ORDER_COLS = [
  "order_no", "product_id", "product_name", "quantity", "unit_price", "discount", "total", "coupon_code",
  "contact", "query_password", "buyer_input", "channel_name", "trade_no", "status", "delivery", "ip",
  "created_at", "paid_at", "expires_at",
];
