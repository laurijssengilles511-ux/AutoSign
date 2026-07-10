// 让 Node 的全局 fetch（包括 login-zju 内部调用）通过代理出网。
// 通过设置全局 undici dispatcher 实现，无需改动 login-zju。
//
// 用法：设置环境变量 ZJU_PROXY，例如：
//   ZJU_PROXY=socks5://127.0.0.1:1080     （EasyConnect / EasierConnect 提供的 SOCKS5）
//   ZJU_PROXY=http://127.0.0.1:8888        （HTTP 代理）
//
// 目的：当服务器本身在校外、无法直连 zjuam.zju.edu.cn 时，
//       让所有浙大请求经由已接入校园网的代理隧道转发。
import { setGlobalDispatcher, ProxyAgent } from "undici";
import { socksDispatcher } from "fetch-socks";

export function setupProxy(log = console.log) {
  const url = process.env.ZJU_PROXY && process.env.ZJU_PROXY.trim();
  if (!url) {
    log("[proxy] 未配置 ZJU_PROXY，直连出网（校外通常无法访问 zjuam）");
    return { enabled: false };
  }

  let u;
  try {
    u = new URL(url);
  } catch {
    log("[proxy] ZJU_PROXY 格式无效：" + url);
    return { enabled: false, error: "invalid" };
  }

  const scheme = u.protocol.replace(":", "").toLowerCase();

  if (scheme === "socks5" || scheme === "socks5h" || scheme === "socks" || scheme === "socks4") {
    const dispatcher = socksDispatcher({
      type: scheme === "socks4" ? 4 : 5,
      host: u.hostname,
      port: Number(u.port) || 1080,
      userId: u.username ? decodeURIComponent(u.username) : undefined,
      password: u.password ? decodeURIComponent(u.password) : undefined,
    });
    setGlobalDispatcher(dispatcher);
    log(`[proxy] 已启用 SOCKS 代理：${u.hostname}:${u.port || 1080}（全部请求经此出网）`);
    return { enabled: true, kind: "socks", target: `${u.hostname}:${u.port}` };
  }

  if (scheme === "http" || scheme === "https") {
    setGlobalDispatcher(new ProxyAgent(url));
    log(`[proxy] 已启用 HTTP 代理：${url}`);
    return { enabled: true, kind: "http", target: url };
  }

  log("[proxy] 不支持的代理协议：" + scheme);
  return { enabled: false, error: "unsupported" };
}
