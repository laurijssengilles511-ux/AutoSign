import express from "express";
import path from "path";
import { fileURLToPath } from "url";
import crypto from "crypto";
import { setupProxy } from "./proxy.js";
import { loginWebvpn, installWebvpnFetch } from "./webvpn.js";
import { AutoSignSession, RaderInfo, RaderInfoLabels } from "./autosign-core.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// 若通过 ZJU_PROXY 指定了外部代理（如 docker-easyconnect），设置全局代理
const PROXY = setupProxy();

// 安装 WebVPN 传输补丁：仅在会话持有 webvpn jar 时才改写，不影响其它请求
installWebvpnFetch();

const app = express();
app.use(express.json());

const PORT = process.env.PORT || process.env.ZAOCODE_PREVIEW_PORT || 3000;
const HOST = process.env.HOST || "0.0.0.0";

// ---------- 会话管理（仅内存，凭证不落盘）----------
// token -> { session: AutoSignSession, logs: string[], createdAt }
const SESSIONS = new Map();
const MAX_LOGS = 500; // 每会话最多保留的日志行数

// 空闲会话清理：超过 6 小时无活动则回收
const IDLE_MS = 6 * 60 * 60 * 1000;
setInterval(() => {
  const now = Date.now();
  for (const [token, s] of SESSIONS) {
    if (now - s.lastActive > IDLE_MS) {
      try {
        s.session.stop();
      } catch {}
      SESSIONS.delete(token);
    }
  }
}, 10 * 60 * 1000);

function pushLog(entry, msg) {
  const line = `[${new Date().toISOString().replace("T", " ").slice(0, 19)}] ${msg}`;
  entry.logs.push(line);
  if (entry.logs.length > MAX_LOGS) entry.logs.splice(0, entry.logs.length - MAX_LOGS);
}

// ---------- API ----------

// 健康检查（部署平台用）
app.get("/health", (req, res) => res.json({ ok: true }));

// 网络状态：proxy.enabled 表示由外部代理（docker-easyconnect）出网，此时无需填上网账号
app.get("/api/netinfo", (req, res) => {
  res.json({ proxy: { enabled: !!PROXY.enabled, kind: PROXY.kind || null } });
});

// 地点列表，供前端下拉
app.get("/api/locations", (req, res) => {
  const list = Object.keys(RaderInfo).map((key) => ({
    key,
    label: RaderInfoLabels[key] || key,
  }));
  res.json({ locations: list });
});

// 启动：（可选）用上网账号建立 webvpn 隧道 -> 校验教务登录 -> 创建会话 -> 开始轮询
app.post("/api/start", async (req, res) => {
  const { username, password, raderAt, netUser, netPass } = req.body || {};
  if (!username || !password) {
    return res.status(400).json({ ok: false, error: "请填写教务账号和密码" });
  }
  if (raderAt && !RaderInfo[raderAt]) {
    return res.status(400).json({ ok: false, error: "无效的签到地点" });
  }

  // 校园网接入：用「本次用户自填的上网账号」建立本会话专属的 webvpn 隧道。
  // 使用外部代理（docker-easyconnect）时无需上网账号；否则必须提供。
  let jar = null;
  if (!PROXY.enabled) {
    if (!netUser || !netPass) {
      return res
        .status(400)
        .json({ ok: false, error: "请填写上网账号和密码（用于经 WebVPN 接入校园网）" });
    }
    try {
      jar = await loginWebvpn(String(netUser).trim(), String(netPass));
    } catch (e) {
      return res
        .status(502)
        .json({ ok: false, error: "校园网接入失败：" + (e.message || "未知错误") });
    }
  }

  const token = crypto.randomBytes(16).toString("hex");
  const entry = { logs: [], lastActive: Date.now(), session: null };

  const session = new AutoSignSession(String(username).trim(), String(password), {
    raderAt: raderAt || "ZJGD1",
    jar,
    log: (msg) => pushLog(entry, msg),
  });
  entry.session = session;

  try {
    await session.verifyLogin();
  } catch (e) {
    const msg = (e && e.message) || String(e);
    return res.status(401).json({ ok: false, error: "登录失败：" + msg });
  }

  SESSIONS.set(token, entry);
  pushLog(entry, "[系统] 登录校验通过，开始监控点名");
  session.start();

  res.json({ ok: true, token, raderAt: session.config.raderAt });
});

// 停止
app.post("/api/stop", (req, res) => {
  const { token } = req.body || {};
  const entry = SESSIONS.get(token);
  if (!entry) return res.status(404).json({ ok: false, error: "会话不存在或已过期" });
  entry.lastActive = Date.now();
  entry.session.stop();
  res.json({ ok: true });
});

// 拉取日志（增量）+ 状态
app.get("/api/logs", (req, res) => {
  const token = req.query.token;
  const since = parseInt(req.query.since || "0", 10) || 0;
  const entry = SESSIONS.get(token);
  if (!entry) return res.status(404).json({ ok: false, error: "会话不存在或已过期" });
  entry.lastActive = Date.now();
  const total = entry.logs.length;
  const start = Math.max(0, since);
  const lines = entry.logs.slice(start);
  res.json({
    ok: true,
    running: entry.session.running,
    stats: entry.session.stats,
    reqNum: entry.session.reqNum,
    cursor: total,
    lines,
  });
});

// 兜底：SPA/静态返回首页（放在静态之后）
app.use(express.static(path.join(__dirname, "public")));
app.get("*", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

app.listen(PORT, HOST, () => {
  console.log(`[server] listening on http://${HOST}:${PORT}`);
});
