// 所有请求都以当前页面为基，兼容预览子路径 + 明文 HTTP
function api(path) {
  return new URL(path, document.baseURI).toString();
}

const $ = (id) => document.getElementById(id);

const state = {
  token: null,
  cursor: 0,
  timer: null,
  raderAt: null,
};

// ---------- 初始化：加载地点列表 ----------
// 仅当服务器已通过外部代理（docker-easyconnect）出网时，才隐藏上网账号栏；
// 否则每个用户都需填自己的上网账号来建立校园网通道。
let externalProxy = false;
async function loadNetInfo() {
  try {
    const r = await fetch(api("api/netinfo"));
    const d = await r.json();
    externalProxy = !!(d.proxy && d.proxy.enabled);
    if (externalProxy) {
      const g = $("netGroup");
      if (g) g.style.display = "none";
      $("netUser").required = false;
      $("netPass").required = false;
    }
  } catch {}
}

async function loadLocations() {
  try {
    const r = await fetch(api("api/locations"));
    const data = await r.json();
    const sel = $("raderAt");
    sel.innerHTML = "";
    (data.locations || []).forEach((loc) => {
      const opt = document.createElement("option");
      opt.value = loc.key;
      opt.textContent = loc.label;
      sel.appendChild(opt);
    });
  } catch (e) {
    $("loginHint").textContent = "无法加载地点列表：" + e.message;
    $("loginHint").className = "hint error";
  }
}

// ---------- 启动 ----------
$("startForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const username = $("username").value.trim();
  const password = $("password").value;
  const netUser = $("netUser").value.trim();
  const netPass = $("netPass").value;
  const raderAt = $("raderAt").value;
  const hint = $("loginHint");
  const btn = $("startBtn");

  if (!username || !password) {
    hint.textContent = "请填写教务账号和密码";
    hint.className = "hint error";
    return;
  }
  if (!externalProxy && (!netUser || !netPass)) {
    hint.textContent = "请填写上网账号和密码（用于接入校园网）";
    hint.className = "hint error";
    return;
  }

  btn.disabled = true;
  btn.textContent = "正在启动…";
  hint.textContent = netUser
    ? "正在接入校园 VPN 并登录浙大，请稍候（VPN 握手 + 登录约需 10~20 秒）…"
    : "正在使用你的账号登录浙大，请稍候（首次登录可能需要几秒）…";
  hint.className = "hint";

  try {
    const r = await fetch(api("api/start"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, password, raderAt, netUser, netPass }),
    });
    const data = await r.json();
    if (!data.ok) {
      hint.textContent = data.error || "启动失败";
      hint.className = "hint error";
      btn.disabled = false;
      btn.textContent = "开始自动签到";
      return;
    }
    // 成功
    state.token = data.token;
    state.raderAt = data.raderAt;
    state.cursor = 0;
    $("password").value = "";
    enterRunView(username);
  } catch (err) {
    hint.textContent = "网络错误：" + err.message;
    hint.className = "hint error";
    btn.disabled = false;
    btn.textContent = "开始自动签到";
  }
});

function enterRunView(username) {
  $("loginCard").classList.add("hidden");
  $("runCard").classList.remove("hidden");
  const label = $("raderAt").selectedOptions[0]?.textContent || state.raderAt;
  $("runMeta").textContent = `账号 ${username} · 默认地点：${label}`;
  $("console").innerHTML = "";
  startPolling();
}

// ---------- 轮询日志 ----------
function classifyLine(line) {
  if (/✅|成功|通过/.test(line)) return "l-ok";
  if (/❌|失败|错误|\[-\]/.test(line)) return "l-err";
  if (/\[系统\]/.test(line)) return "l-sys";
  return "";
}

async function pollOnce() {
  if (!state.token) return;
  try {
    const r = await fetch(api(`api/logs?token=${state.token}&since=${state.cursor}`));
    if (r.status === 404) {
      stopPolling();
      setStatus(false, "会话已过期，请重新登录");
      return;
    }
    const data = await r.json();
    if (!data.ok) return;

    // 追加日志
    const box = $("console");
    const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
    (data.lines || []).forEach((line) => {
      const div = document.createElement("div");
      const cls = classifyLine(line);
      if (cls) div.className = cls;
      div.textContent = line;
      box.appendChild(div);
    });
    state.cursor = data.cursor;
    if (atBottom) box.scrollTop = box.scrollHeight;

    // 状态与统计
    setStatus(data.running, data.running ? "运行中" : "已停止");
    const s = data.stats || {};
    $("statReq").textContent = data.reqNum ?? 0;
    $("statRadar").textContent = s.radarSigned ?? 0;
    $("statNumber").textContent = s.numberSigned ?? 0;
    $("statErr").textContent = s.errors ?? 0;
  } catch (e) {
    // 网络抖动忽略
  }
}

function startPolling() {
  stopPolling();
  pollOnce();
  state.timer = setInterval(pollOnce, 1500);
}

function stopPolling() {
  if (state.timer) clearInterval(state.timer);
  state.timer = null;
}

function setStatus(on, text) {
  const dot = $("statusDot");
  dot.className = "dot " + (on ? "on" : "off");
  $("statusText").textContent = text;
}

// ---------- 停止 ----------
$("stopBtn").addEventListener("click", async () => {
  const btn = $("stopBtn");
  btn.disabled = true;
  try {
    await fetch(api("api/stop"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: state.token }),
    });
  } catch {}
  stopPolling();
  state.token = null;
  // 回到登录界面
  $("runCard").classList.add("hidden");
  $("loginCard").classList.remove("hidden");
  const sbtn = $("startBtn");
  sbtn.disabled = false;
  sbtn.textContent = "开始自动签到";
  $("loginHint").textContent = "已停止并退出登录。";
  $("loginHint").className = "hint ok";
  btn.disabled = false;
});

loadNetInfo();
loadLocations();
