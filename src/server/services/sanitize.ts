/**
 * 白名单 HTML 净化：商品描述 / 购买提示 / 公告 / 页脚等富文本在输出前统一过一遍，
 * 防止上游同步、数据迁移带入的脚本在买家与管理员浏览器执行。
 * 无第三方依赖（Workers 无 DOM，DOMPurify 类库不可用），只保留排版类标签与安全属性。
 */

const ALLOWED_TAGS = new Set([
  "p", "br", "hr", "h1", "h2", "h3", "h4", "h5", "h6",
  "ul", "ol", "li", "blockquote", "pre", "code", "strong", "b", "em", "i", "u", "s", "del", "ins",
  "a", "img", "table", "thead", "tbody", "tfoot", "tr", "th", "td", "caption",
  "div", "span", "section", "article", "figure", "figcaption", "small", "sub", "sup", "mark",
  "details", "summary", "video", "audio", "source",
]);

/** 连同内容一起删除的标签（脚本、样式、嵌入、表单、SVG/MathML 等） */
const DROP_CONTENT = new Set([
  "script", "style", "iframe", "object", "embed", "form", "svg", "math", "template", "noscript",
  "title", "textarea", "button", "input", "select", "option", "link", "meta", "base",
  "frame", "frameset", "applet", "xmp", "noembed", "noframes", "listing", "plaintext", "track",
]);

const VOID_TAGS = new Set(["br", "hr", "img", "source"]);

/** 各标签允许的属性（class/title 全局允许；style/id 一律剥离，防 UI 覆盖与样式注入） */
const TAG_ATTRS: Record<string, string[]> = {
  a: ["href", "target"],
  img: ["src", "alt", "width", "height", "loading"],
  td: ["colspan", "rowspan"],
  th: ["colspan", "rowspan"],
  ol: ["start"],
  li: ["value"],
  blockquote: ["cite"],
  video: ["src", "poster", "controls", "width", "height", "preload", "loop", "muted", "playsinline"],
  audio: ["src", "controls", "preload", "loop"],
  source: ["src", "type"],
  details: ["open"],
};

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0",
  Tab: "\t", NewLine: "\n", colon: ":", sol: "/", bsol: "\\",
};

function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]+);?/g, (m, body: string) => {
    if (body[0] === "#") {
      const n = body[1] === "x" || body[1] === "X" ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m;
    }
    return NAMED_ENTITIES[body] ?? m;
  });
}

const escapeText = (s: string) =>
  s
    .replace(/&(?!(?:amp|lt|gt|quot|apos|nbsp|#\d+|#x[0-9a-fA-F]+);)/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");

const escapeAttr = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** URL 是否安全：只允许 http/https/mailto/tel、相对地址，图片额外允许 data:image */
function safeUrl(raw: string, isImage: boolean): string | null {
  const v = decodeEntities(raw).trim();
  if (!v) return null;
  // 浏览器会忽略 URL 中的空白与控制字符，校验前先全部去掉，防 java\tscript: 之类绕过
  const compact = v.replace(/[\s\u0000-\u001f\u007f]+/g, "");
  const scheme = compact.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):/)?.[1]?.toLowerCase();
  if (!scheme) return v; // 相对地址（含 //host 协议相对）
  if (scheme === "http" || scheme === "https" || scheme === "mailto" || scheme === "tel") return v;
  if (isImage && scheme === "data" && /^data:image\/(png|jpeg|gif|webp|avif);base64,/i.test(compact)) return v;
  return null;
}

function renderAttrs(tag: string, attrSrc: string): string {
  const allowed = new Set(["class", "title", ...(TAG_ATTRS[tag] || [])]);
  const seen = new Set<string>();
  let out = "";
  let blankTarget = false;
  const re = /([a-zA-Z_:][a-zA-Z0-9_:.-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(attrSrc))) {
    const name = m[1].toLowerCase();
    if (!allowed.has(name) || seen.has(name)) continue;
    seen.add(name);
    const raw = m[2] ?? m[3] ?? m[4] ?? "";
    if (name === "href" || name === "cite") {
      const u = safeUrl(raw, false);
      if (u) out += ` ${name}="${escapeAttr(u)}"`;
    } else if (name === "src" || name === "poster") {
      const u = safeUrl(raw, tag === "img" || name === "poster");
      if (u) out += ` ${name}="${escapeAttr(u)}"`;
    } else if (name === "target") {
      const v = decodeEntities(raw).trim().toLowerCase();
      if (v === "_blank" || v === "_self") {
        out += ` target="${v}"`;
        blankTarget = v === "_blank";
      }
    } else if (["width", "height", "colspan", "rowspan", "start", "value"].includes(name)) {
      const v = decodeEntities(raw).trim();
      if (/^\d{1,5}%?$/.test(v)) out += ` ${name}="${v}"`;
    } else if (name === "loading") {
      const v = decodeEntities(raw).trim().toLowerCase();
      if (v === "lazy" || v === "eager") out += ` loading="${v}"`;
    } else if (name === "preload") {
      const v = decodeEntities(raw).trim().toLowerCase();
      if (["none", "metadata", "auto"].includes(v)) out += ` preload="${v}"`;
    } else if (["controls", "loop", "muted", "playsinline", "open"].includes(name)) {
      out += ` ${name}`;
    } else {
      out += ` ${name}="${escapeAttr(decodeEntities(raw))}"`;
    }
  }
  if (tag === "a" && blankTarget) out += ` rel="noopener noreferrer"`;
  return out;
}

const ENTITIES: Record<string, string> = { middot: "·", bull: "•", yen: "¥", ldquo: "“", rdquo: "”", lsquo: "‘", rsquo: "’", hellip: "…", mdash: "—", ndash: "–", rarr: "→", larr: "←" };
export function cleanSummary(input: unknown): string {
  let s = String(input ?? "");
  for (let i = 0; i < 2; i++) s = s.replace(/&(?:amp;)?([a-z]+);/gi, (m, name) => ENTITIES[String(name).toLowerCase()] ?? m);
  return s.replace(/\s*提示\s*×\s*$/, "").trim();
}

export function sanitizeHtml(input: unknown): string {
  let html = String(input ?? "");
  // 已存详情里的字面实体（&ldquo; 等）渲染时解码（双重编码也处理）
  const ENT: Record<string, string> = { middot: "·", bull: "•", yen: "¥", ldquo: "“", rdquo: "”", lsquo: "‘", rsquo: "’", hellip: "…", mdash: "—", ndash: "–", rarr: "→", larr: "←" };
  for (let i = 0; i < 2; i++) {
    html = html.replace(/&(?:amp;)?([a-z]+);/gi, (m, name) => ENT[String(name).toLowerCase()] ?? m);
  }
  // 切掉抓取时混入的上游页脚弹窗（提示/客服休息时段…）
  let junk = html.indexOf("客服休息时段");
  const modal = html.indexOf("buy_prompt");
  if (modal >= 0 && (junk < 0 || modal < junk)) junk = modal;
  if (junk >= 0) {
    const cut = html.lastIndexOf("提示", junk);
    let end = cut >= 0 && junk - cut < 600 ? cut : junk;
    const tagStart = html.lastIndexOf("<", end);
    if (tagStart >= 0 && end - tagStart < 200) end = tagStart;
    html = html.slice(0, end);
  }
  if (!html) return "";
  let out = "";
  const stack: string[] = [];
  let dropTag = "";
  let dropDepth = 0;
  const tokenRe = /<!--[\s\S]*?-->|<![^>]*>|<\?[\s\S]*?\?>|<(\/?)([a-zA-Z][a-zA-Z0-9-]*)((?:\s+(?:[^<>"']|"[^"]*"|'[^']*')*)?)(\/?)>/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(html))) {
    const text = html.slice(last, m.index);
    last = tokenRe.lastIndex;
    if (!dropTag && text) out += escapeText(text);
    if (m[2] === undefined) continue; // 注释 / <!DOCTYPE> / <?...?>
    const closing = m[1] === "/";
    const tag = m[2].toLowerCase();
    const selfClosing = m[4] === "/";

    if (dropTag) {
      if (tag === dropTag) {
        if (closing) {
          if (--dropDepth === 0) dropTag = "";
        } else if (!selfClosing) dropDepth++;
      }
      continue;
    }
    if (DROP_CONTENT.has(tag)) {
      if (!closing && !selfClosing) {
        dropTag = tag;
        dropDepth = 1;
      }
      continue;
    }
    if (!ALLOWED_TAGS.has(tag)) continue; // 未知标签只剥标签、保留文本内容
    if (closing) {
      const i = stack.lastIndexOf(tag);
      if (i < 0) continue;
      while (stack.length > i) out += `</${stack.pop()}>`;
      continue;
    }
    out += `<${tag}${renderAttrs(tag, m[3] || "")}>`;
    if (VOID_TAGS.has(tag)) continue;
    if (selfClosing) out += `</${tag}>`;
    else stack.push(tag);
  }
  if (!dropTag && last < html.length) out += escapeText(html.slice(last));
  while (stack.length) out += `</${stack.pop()}>`;
  return out;
}
