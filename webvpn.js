// WebVPN 传输层：让 login-zju（及一切 fetch 到 *.zju.edu.cn 的请求）透明地
// 经 webvpn.zju.edu.cn 反向代理进入校园网。纯 HTTP，无需 root/tun/docker。
//
// 机制：
//   - 出站：把 *.zju.edu.cn 请求改写为 webvpn 加密 URL（主机名 AES-128-CFB，key=iv="wrdvpnisthebest!"），
//           并注入当前会话的 webvpn cookie。
//   - 入站：把 302 的 Location 从 webvpn URL 解密回真实域名，让 login-zju 的主机名判断逻辑照常工作。
//   - 每个用户会话用独立 cookie jar（AsyncLocalStorage 隔离），但共享同一条 webvpn 隧道会话。
import crypto from "crypto";
import { AsyncLocalStorage } from "async_hooks";

const BASE = "https://webvpn.zju.edu.cn";
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36";
const PWKEY = Buffer.from("wrdvpnisawesome!"); // 登录密码加密
const URLKEY = Buffer.from("wrdvpnisthebest!"); // URL 主机加密

const realFetch = globalThis.fetch;
const als = new AsyncLocalStorage();

function aesEnc(text, key) {
  const c = crypto.createCipheriv("aes-128-cfb", key, key);
  return key.toString("hex") + Buffer.concat([c.update(Buffer.from(text, "utf8")), c.final()]).toString("hex");
}
function encHost(host) {
  const c = crypto.createCipheriv("aes-128-cfb", URLKEY, URLKEY);
  return URLKEY.toString("hex") + Buffer.concat([c.update(Buffer.from(host, "utf8")), c.final()]).toString("hex");
}
function decHost(hexhost) {
  const d = crypto.createDecipheriv("aes-128-cfb", URLKEY, URLKEY);
  return Buffer.concat([d.update(Buffer.from(hexhost.slice(32), "hex")), d.final()]).toString("utf8");
}
function toWebvpn(real) {
  const u = new URL(real);
  const proto = u.protocol === "https:" ? "https" : "http";
  const pp = u.port && !["443", "80", ""].includes(u.port) ? "-" + u.port : "";
  return `${BASE}/${proto}${pp}/${encHost(u.hostname)}${u.pathname}${u.search}`;
}
function fromWebvpn(wv) {
  const u = new URL(wv);
  const m = u.pathname.match(/^\/(https?)(?:-(\d+))?\/([0-9a-f]{32,})(\/.*)?$/i);
  if (!m) return null;
  const [, proto, port, hexhost, rest] = m;
  const host = decHost(hexhost);
  return `${proto}://${host}${port ? ":" + port : ""}${rest || ""}${u.search}`;
}

const isZju = (h) => /\.zju\.edu\.cn$/i.test(h) && h !== "webvpn.zju.edu.cn";

function parseSetCookie(resp, jar) {
  const list = resp.headers.getSetCookie ? resp.headers.getSetCookie() : [];
  for (const sc of list) {
    const kv = sc.split(";")[0].trim();
    const i = kv.indexOf("=");
    if (i > 0) jar.set(kv.slice(0, i), kv.slice(i + 1));
  }
}
function cookieHeader(jar) {
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}

// 用「上网账号」建立一条 webvpn 会话，返回该会话独立的 cookie jar。
// 每个用户各自调用、各自持有自己的 jar，互不干扰。
export async function loginWebvpn(netUser, netPass) {
  const jar = new Map();
  const wget = async (url, opts = {}) => {
    const r = await realFetch(url, {
      redirect: "manual",
      ...opts,
      headers: { "User-Agent": UA, Cookie: cookieHeader(jar), ...(opts.headers || {}) },
    });
    parseSetCookie(r, jar);
    return r;
  };

  let r = await wget(BASE + "/login");
  const html = await r.text();
  const csrf = (html.match(/name="_csrf"\s+value="([^"]+)"/) || [])[1];
  const cid = (html.match(/name="captcha_id"\s+value="([^"]*)"/) || [])[1] || "";
  if (!csrf) throw new Error("无法获取 webvpn 登录令牌（_csrf）");

  const form = new URLSearchParams({
    auth_type: "local", username: netUser, sms_code: "", password: aesEnc(netPass, PWKEY),
    captcha: "", needCaptcha: "false", captcha_id: cid, _csrf: csrf,
  });
  const postOpts = {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Referer: BASE + "/login", "X-Requested-With": "XMLHttpRequest" },
  };
  r = await wget(BASE + "/do-login", { ...postOpts, body: form.toString() });
  let j;
  try { j = JSON.parse(await r.text()); } catch { throw new Error("webvpn 登录响应异常"); }

  if (!j.success && j.error === "NEED_CONFIRM") {
    // 账号已在别处登录，确认强制登录（踢掉旧会话）
    r = await wget(BASE + "/do-confirm-login", { ...postOpts, body: "_csrf=" + encodeURIComponent(csrf) });
    try { j = JSON.parse(await r.text()); } catch { throw new Error("webvpn 确认登录响应异常"); }
  }
  if (!j.success) {
    throw new Error(j.message || "webvpn 登录失败（上网账号或密码错误）");
  }
  return jar;
}

// 在指定 jar 的上下文内执行：
//  - jar 为一个 Map（webvpn 会话）时，该上下文内所有 zju fetch 都经此 webvpn jar 转发；
//  - jar 为 null（校内直连）时，直接放行，不经 webvpn。
export function runInJar(jar, fn) {
  if (!jar) return fn();
  return als.run(jar, fn);
}

// 安装全局 fetch 补丁
export function installWebvpnFetch() {
  if (globalThis.__webvpnPatched) return;
  globalThis.__webvpnPatched = true;

  globalThis.fetch = async (input, init = {}) => {
    // 仅当处于某个 webvpn 会话上下文（jar 存在）时才改写；否则直连
    const jar = als.getStore();
    if (!jar) return realFetch(input, init);

    let url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    let host;
    try { host = new URL(url).hostname; } catch { return realFetch(input, init); }
    if (!isZju(host) && host !== "webvpn.zju.edu.cn") return realFetch(input, init);

    const wantRedirect = init.redirect || "follow";
    let curReal = host === "webvpn.zju.edu.cn" ? fromWebvpn(url) || url : url;
    let method = init.method || "GET";
    let body = init.body;
    let hops = 0;

    while (true) {
      const wv = toWebvpn(curReal);
      const headers = new Headers(init.headers || {});
      headers.set("Cookie", cookieHeader(jar));
      headers.set("User-Agent", UA);
      const resp = await realFetch(wv, { ...init, method, body, headers, redirect: "manual" });
      parseSetCookie(resp, jar);
      const loc = resp.headers.get("location");
      const isRedir = resp.status >= 300 && resp.status < 400 && loc;

      if (isRedir && wantRedirect === "follow" && hops < 15) {
        hops++;
        const abs = new URL(loc, wv).href;
        curReal = fromWebvpn(abs) || abs;
        if (resp.status === 303 || ((resp.status === 301 || resp.status === 302) && method === "POST")) {
          method = "GET";
          body = undefined;
        }
        continue;
      }
      if (loc) {
        const abs = new URL(loc, wv).href;
        const realLoc = fromWebvpn(abs) || abs;
        const nh = new Headers(resp.headers);
        nh.set("location", realLoc);
        return new Response(resp.body, { status: resp.status, statusText: resp.statusText, headers: nh });
      }
      return resp;
    }
  };
}
