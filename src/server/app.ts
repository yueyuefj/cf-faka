import { Hono } from "hono";
import { ensureSchema } from "./db";
import type { AppEnv, Platform } from "./platform";
import { admin } from "./routes/admin";
import { shop } from "./routes/shop";
import { supplyApi } from "./routes/supply-api";
import { storefront } from "./theme/storefront";

/**
 * HTML 页面 CSP：限制数据外发通道（connect-src 只许同源，防 XSS/恶意主题把 token 发到外部服务器）。
 * script-src 保留 'unsafe-inline' 与 https:，因为主题的 {% javascript %}、内联脚本与 CDN 脚本是设计内功能；
 * 因此 CSP 不阻止可信主题自身的 JS，也不替代描述净化——主题仍须只装可信来源。
 * img/media/font/style 放宽到 https:，兼容外部商品图、主题字体与样式。
 */
const PAGE_CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' https:",
  "style-src 'self' 'unsafe-inline' https:",
  "img-src 'self' data: blob: https: http:",
  "media-src 'self' data: blob: https: http:",
  "font-src 'self' data: https:",
  "connect-src 'self' https://challenges.cloudflare.com",
  "frame-src https://challenges.cloudflare.com https:",
  "worker-src 'self' blob:",
  "manifest-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self' https:",
  "frame-ancestors 'self'",
].join("; ");

export function createApp(getPlatform: (c: any) => Platform, schemaKey: (c: any) => object) {
  const app = new Hono<AppEnv>();

  app.use("*", async (c, next) => {
    const platform = getPlatform(c);
    await ensureSchema(platform.db, schemaKey(c));
    c.set("platform", platform);
    await next();
    // 全站安全响应头（已由路由显式设置的同名头不覆盖，如主题预览的 Referrer-Policy）
    const setHeaders = (h: Headers) => {
      if (!h.has("x-content-type-options")) h.set("x-content-type-options", "nosniff");
      if (!h.has("referrer-policy")) h.set("referrer-policy", "strict-origin-when-cross-origin");
      if (!h.has("x-frame-options")) h.set("x-frame-options", "SAMEORIGIN");
      if (new URL(c.req.url).protocol === "https:" && !h.has("strict-transport-security"))
        h.set("strict-transport-security", "max-age=31536000");
      if ((h.get("content-type") || "").includes("text/html") && !h.has("content-security-policy"))
        h.set("content-security-policy", PAGE_CSP);
    };
    try {
      setHeaders(c.res.headers);
    } catch {
      // 静态资源等 fetch 透传的响应头不可变，克隆一份再设置
      const cloned = new Response(c.res.body, c.res);
      setHeaders(cloned.headers);
      c.res = cloned;
    }
  });

  app.onError((err, c) => {
    // 详情只记日志，对外返回通用错误，避免泄露表结构/连接细节
    console.error(err);
    return c.json({ error: "服务器错误，请稍后再试" }, 500);
  });

  app.route("/api/admin", admin);
  app.route("/api/supply/v1", supplyApi);
  app.route("/api", shop);
  app.all("/api/*", (c) => c.json({ error: "Not Found" }, 404));

  app.get("/uploads/*", async (c) => {
    const key = decodeURIComponent(c.req.path.replace(/^\/uploads\//, ""));
    if (!key || key.includes("..")) return c.notFound();
    const obj = await c.get("platform").storage.get(key);
    if (!obj) return c.notFound();
    return new Response(obj.body as BodyInit, {
      headers: {
        "content-type": obj.contentType,
        "cache-control": "public, max-age=31536000, immutable",
        // 上传文件（含历史 SVG、主题资源）直达时禁止脚本执行与 MIME 嗅探，防存储型 XSS
        "x-content-type-options": "nosniff",
        "content-security-policy": "default-src 'none'; sandbox",
      },
    });
  });

  // 自定义主题的前台页面（未启用主题或主题缺少对应模板时，交给后面的内置前台）
  app.route("/", storefront);

  return app;
}
