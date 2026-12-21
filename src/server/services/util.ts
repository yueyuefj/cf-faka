export const now = () => Date.now();

/** 元 -> 分 */
export function toCents(v: unknown): number {
  const n = typeof v === "number" ? v : parseFloat(String(v ?? "0"));
  if (!isFinite(n)) return 0;
  return Math.round(n * 100);
}

/** 分 -> 元字符串 */
export function fromCents(c: number): string {
  return (c / 100).toFixed(2);
}

export function genOrderNo() {
  const d = new Date(Date.now() + 8 * 3600_000); // 北京时间
  const p = (n: number, l = 2) => String(n).padStart(l, "0");
  const ts = `${String(d.getUTCFullYear()).slice(2)}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`;
  const rand = crypto.getRandomValues(new Uint32Array(2));
  return `${ts}${String(rand[0] % 1e6).padStart(6, "0")}${String(rand[1] % 1e4).padStart(4, "0")}`;
}

export const isEmail = (s: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s);

/** 批发价配置：每行 “数量=单价”，如 10=9.5 */
export function parseWholesale(text: string): { qty: number; price: number }[] {
  return (text || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const [q, p] = l.split(/[=:：]/);
      return { qty: parseInt(q, 10), price: toCents(p) };
    })
    .filter((x) => x.qty > 0 && x.price > 0)
    .sort((a, b) => a.qty - b.qty);
}

export function unitPriceFor(price: number, wholesale: string, qty: number) {
  let unit = price;
  for (const w of parseWholesale(wholesale)) if (qty >= w.qty) unit = w.price;
  return unit;
}

export function escapeHtml(s: string) {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

export function toInt(v: unknown, def = 0) {
  const n = parseInt(String(v ?? ""), 10);
  return isFinite(n) ? n : def;
}

/**
 * 按文件头魔数识别图片类型（不信任客户端声明的 MIME 与扩展名）。
 * 不识别 SVG：SVG 可内嵌脚本，同源直出即存储型 XSS。
 */
export function sniffImage(bytes: Uint8Array): { ext: string; contentType: string } | null {
  const b = bytes;
  const ascii = (from: number, len: number) => String.fromCharCode(...b.slice(from, from + len));
  if (b.length >= 8 && b[0] === 0x89 && ascii(1, 3) === "PNG") return { ext: "png", contentType: "image/png" };
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { ext: "jpg", contentType: "image/jpeg" };
  if (b.length >= 6 && (ascii(0, 6) === "GIF87a" || ascii(0, 6) === "GIF89a")) return { ext: "gif", contentType: "image/gif" };
  if (b.length >= 12 && ascii(0, 4) === "RIFF" && ascii(8, 4) === "WEBP") return { ext: "webp", contentType: "image/webp" };
  if (b.length >= 12 && ascii(4, 4) === "ftyp" && ["avif", "avis"].includes(ascii(8, 4))) return { ext: "avif", contentType: "image/avif" };
  if (b.length >= 4 && b[0] === 0 && b[1] === 0 && b[2] === 1 && b[3] === 0) return { ext: "ico", contentType: "image/x-icon" };
  if (b.length >= 2 && ascii(0, 2) === "BM") return { ext: "bmp", contentType: "image/bmp" };
  return null;
}
