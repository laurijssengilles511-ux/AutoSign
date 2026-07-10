// 签到核心逻辑：从原 autosign.js 移植而来，改造为「每个用户会话一个实例」。
// 去除了 dotenv / 钉钉依赖，日志通过回调 log() 输出到对应会话。
import { COURSES, ZJUAM } from "login-zju";
import { v4 as uuidv4 } from "uuid";
import Decimal from "decimal.js";
import { runInJar } from "./webvpn.js";

Decimal.set({ precision: 100 });

// 雷达基准点位（经度, 纬度）。前端下拉与此保持一致。
export const RaderInfo = {
  ZJGD1: [120.089136, 30.302331], // 紫金港东一教学楼
  ZJGX1: [120.085042, 30.30173], // 紫金港西教学楼
  ZJGB1: [120.077135, 30.305142], // 紫金港段永平教学楼
  ZJG4: [120.073427, 30.299757], // 紫金港大西区
  YQ4: [120.122176, 30.261555], // 玉泉教四
  YQ1: [120.123853, 30.262544], // 玉泉教一
  YQ7: [120.120344, 30.263907], // 玉泉教七
  YQSS: [120.124001, 30.265735], // 玉泉宿舍区
  ZJ1: [120.126008, 30.192908], // 之江校区1
  ZJ2: [120.124267, 30.19139], // 之江校区2
  HJC1: [120.195939, 30.272068], // 华家池校区1
  HJC2: [120.198193, 30.270419], // 华家池校区2
};

export const RaderInfoLabels = {
  ZJGD1: "紫金港·东一教学楼",
  ZJGX1: "紫金港·西教学楼",
  ZJGB1: "紫金港·段永平教学楼",
  ZJG4: "紫金港·大西区",
  YQ4: "玉泉·教四",
  YQ1: "玉泉·教一",
  YQ7: "玉泉·教七",
  YQSS: "玉泉·宿舍区",
  ZJ1: "之江校区1",
  ZJ2: "之江校区2",
  HJC1: "华家池校区1",
  HJC2: "华家池校区2",
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------- 球面三点定位（Gauss-Newton 最小二乘），移植自原实现 ----------
function decimalHaversineDist(lon, lat, lon_i, lat_i, R) {
  const DEG = Decimal.acos(-1).div(180);
  const λ = new Decimal(lon).mul(DEG);
  const φ = new Decimal(lat).mul(DEG);
  const λi = new Decimal(lon_i).mul(DEG);
  const φi = new Decimal(lat_i).mul(DEG);
  const dφ = φ.minus(φi);
  const dλ = λ.minus(λi);
  const sin_dφ_2 = dφ.div(2).sin().pow(2);
  const sin_dλ_2 = dλ.div(2).sin().pow(2);
  const h = sin_dφ_2.plus(φ.cos().mul(φi.cos()).mul(sin_dλ_2));
  const deltaSigma = Decimal.asin(h.sqrt()).mul(2);
  return R.mul(deltaSigma);
}

function residualsDecimal(lon, lat, pts, R) {
  const res = [];
  for (const p of pts) {
    const dist = decimalHaversineDist(lon, lat, p.lon, p.lat, R);
    res.push(new Decimal(p.d).minus(dist));
  }
  return res;
}

function jacobianDecimal(lon, lat, pts, R) {
  const eps = new Decimal("1e-12");
  const base = residualsDecimal(lon, lat, pts, R);
  const resLon = residualsDecimal(new Decimal(lon).plus(eps), lat, pts, R);
  const resLat = residualsDecimal(lon, new Decimal(lat).plus(eps), pts, R);
  const J = [];
  for (let i = 0; i < pts.length; i++) {
    const dLon = resLon[i].minus(base[i]).div(eps).neg();
    const dLat = resLat[i].minus(base[i]).div(eps).neg();
    J.push([dLon, dLat]);
  }
  return J;
}

function gaussNewtonDecimal(pts, lon0, lat0, R, log) {
  let lon = new Decimal(lon0);
  let lat = new Decimal(lat0);
  for (let iter = 0; iter < 30; iter++) {
    const r = residualsDecimal(lon, lat, pts, R);
    const J = jacobianDecimal(lon, lat, pts, R);
    let JTJ = [
      [new Decimal(0), new Decimal(0)],
      [new Decimal(0), new Decimal(0)],
    ];
    let JTr = [new Decimal(0), new Decimal(0)];
    for (let i = 0; i < pts.length; i++) {
      const j = J[i];
      const ri = r[i];
      JTJ[0][0] = JTJ[0][0].plus(j[0].mul(j[0]));
      JTJ[0][1] = JTJ[0][1].plus(j[0].mul(j[1]));
      JTJ[1][0] = JTJ[1][0].plus(j[1].mul(j[0]));
      JTJ[1][1] = JTJ[1][1].plus(j[1].mul(j[1]));
      JTr[0] = JTr[0].plus(j[0].mul(ri));
      JTr[1] = JTr[1].plus(j[1].mul(ri));
    }
    const det = JTJ[0][0].mul(JTJ[1][1]).minus(JTJ[0][1].mul(JTJ[1][0]));
    const inv = [
      [JTJ[1][1].div(det), JTJ[0][1].neg().div(det)],
      [JTJ[1][0].neg().div(det), JTJ[0][0].div(det)],
    ];
    const dLon = inv[0][0].mul(JTr[0]).plus(inv[0][1].mul(JTr[1]));
    const dLat = inv[1][0].mul(JTr[0]).plus(inv[1][1].mul(JTr[1]));
    lon = lon.plus(dLon);
    lat = lat.plus(dLat);
    if (dLon.abs().lt("1e-14") && dLat.abs().lt("1e-14")) break;
  }
  return { lon, lat };
}

function rmsDecimal(lon, lat, pts, R) {
  let sum = new Decimal(0);
  for (const p of pts) {
    const dModel = decimalHaversineDist(lon, lat, p.lon, p.lat, R);
    const diff = new Decimal(p.d).minus(dModel);
    sum = sum.plus(diff.mul(diff));
  }
  return sum.div(pts.length).sqrt();
}

function solveSphereLeastSquaresDecimal(rawPoints, log) {
  const lon0 = rawPoints.reduce((s, p) => s + p.lon, 0) / rawPoints.length;
  const lat0 = rawPoints.reduce((s, p) => s + p.lat, 0) / rawPoints.length;
  const R = new Decimal("6372999.26");
  const res = gaussNewtonDecimal(rawPoints, lon0, lat0, R, log);
  const rms = rmsDecimal(res.lon, res.lat, rawPoints, R);
  return { lon: Number(res.lon), lat: Number(res.lat), rms: Number(rms) };
}

/**
 * 单个用户的签到会话。
 * 使用自己的账号密码登录，独立轮询点名并自动应答。
 */
export class AutoSignSession {
  constructor(username, password, { raderAt = "ZJGD1", coldDownTime = 4000, log, jar = null } = {}) {
    this.username = username;
    this.password = password;
    this.config = { raderAt, coldDownTime };
    this.log = log || (() => {});
    this.running = false;
    this.reqNum = 0;
    this.stats = { rollcallsSeen: 0, radarSigned: 0, numberSigned: 0, errors: 0 };
    this._bruteforcing = [];
    this._batching = [];
    this._am = null;
    this._courses = null;
    // 本会话专属的 webvpn 隧道 jar（由用户自填的上网账号建立）；null 表示校内直连
    this.jar = jar;
  }

  // 校验登录凭证；成功返回 true，失败抛出带 message 的错误。
  // 走 COURSES 的完整登录链路（loginSvc，带 service 参数），兼容 WebVPN 转发；
  // 校验成功的同时也预热了 courses 会话，供后续轮询直接复用。
  async verifyLogin() {
    return runInJar(this.jar, async () => {
      this._am = new ZJUAM(this.username, this.password);
      this._courses = new COURSES(this._am);
      let r;
      try {
        r = await this._courses.fetch("https://courses.zju.edu.cn/api/radar/rollcalls");
      } catch (e) {
        // login-zju 在密码错误时以 {message} 拒绝
        throw new Error((e && e.message) || String(e));
      }
      const text = await r.text();
      let j;
      try {
        j = JSON.parse(text);
      } catch {
        throw new Error("登录校验失败（返回非预期内容）：" + text.slice(0, 120));
      }
      if (!j || typeof j.rollcalls === "undefined") {
        throw new Error(j && j.message ? j.message : "登录校验失败");
      }
      return true;
    });
  }

  start() {
    if (this.running) return;
    this.running = true;
    if (!this._am) {
      this._am = new ZJUAM(this.username, this.password);
      this._courses = new COURSES(this._am);
    }
    this.log(`[签到] 已作为 ${this.username} 启动自动签到`);
    // 整个轮询循环都在本会话 jar 上下文内运行，其内发起的所有 fetch 都用该 jar
    runInJar(this.jar, () => this._loop());
  }

  stop() {
    this.running = false;
    this.log("[签到] 已停止自动签到");
  }

  async _loop() {
    while (this.running) {
      try {
        const raw = await this._courses
          .fetch("https://courses.zju.edu.cn/api/radar/rollcalls")
          .then((v) => v.text());
        let v;
        try {
          v = JSON.parse(raw);
        } catch (e) {
          this.stats.errors++;
          this.log("[-][签到] 返回内容解析失败（可能是登录态失效）：" + raw.slice(0, 200));
          await sleep(this.config.coldDownTime);
          continue;
        }

        if (!v.rollcalls || v.rollcalls.length === 0) {
          this.log(`[签到](第 ${++this.reqNum} 次轮询) 暂无点名`);
        } else {
          this.stats.rollcallsSeen = v.rollcalls.length;
          this.log(
            `[签到](第 ${++this.reqNum} 次轮询) 发现 ${v.rollcalls.length} 个点名：` +
              v.rollcalls
                .map((rc) => `\n  - ${rc.title} @ ${rc.course_title} (${rc.created_by_name})`)
                .join("")
          );

          for (const rollcall of v.rollcalls) {
            const rollcallId = rollcall.rollcall_id;
            if (
              rollcall.status === "on_call_fine" ||
              rollcall.status === "on_call" ||
              rollcall.status_name === "on_call_fine" ||
              rollcall.status_name === "on_call"
            ) {
              this.log(`[签到] #${rollcallId} 已经签到过，跳过`);
              continue;
            }
            if (rollcall.is_radar) {
              this.log(
                `[签到] 处理雷达点名 #${rollcallId}：${rollcall.title} @ ${rollcall.course_title}`
              );
              this._answerRadar(RaderInfo[this.config.raderAt], rollcallId);
              continue;
            }
            if (rollcall.is_number) {
              if (this._bruteforcing.includes(rollcallId)) continue;
              this._bruteforcing.push(rollcallId);
              this.log(
                `[签到] 处理数字点名 #${rollcallId}（暴力破解中）：${rollcall.title} @ ${rollcall.course_title}`
              );
              this._batchNumber(rollcallId);
              continue;
            }
            this.log(`[签到] #${rollcallId} 类型未知，暂不支持`);
          }
        }
      } catch (e) {
        this.stats.errors++;
        this.log(`[签到](第 ${++this.reqNum} 次轮询) 请求点名失败：${e && e.message ? e.message : e}`);
      }
      await sleep(this.config.coldDownTime);
    }
  }

  async _answerRadar(raderXY, rid) {
    const _req = async (lon, lat) => {
      return await this._courses
        .fetch(
          "https://courses.zju.edu.cn/api/rollcall/" + rid + "/answer?api_version=1.1.2",
          {
            body: JSON.stringify({
              deviceId: uuidv4(),
              latitude: lat,
              longitude: lon,
              speed: null,
              accuracy: 68,
              altitude: null,
              altitudeAccuracy: null,
              heading: null,
            }),
            method: "PUT",
            headers: { "Content-Type": "application/json" },
          }
        )
        .then(async (v) => {
          try {
            return await v.json();
          } catch (e) {
            return null;
          }
        });
    };

    const rader_outcome = [];

    // 1. 优先尝试用户配置的地点
    if (raderXY) {
      const outcome = await _req(raderXY[0], raderXY[1]);
      if (outcome?.status_name === "on_call_fine") {
        this.stats.radarSigned++;
        this.log(`[签到] ✅ 雷达点名 #${rid} 用配置地点签到成功`);
        return true;
      }
      rader_outcome.push([raderXY, outcome]);
    }

    // 2. 遍历所有基准点位
    for (const [key, value] of Object.entries(RaderInfo)) {
      const outcome = await _req(value[0], value[1]);
      if (outcome?.status_name === "on_call_fine") {
        this.stats.radarSigned++;
        this.log(`[签到] ✅ 雷达点名 #${rid} 用基准点 ${key} 签到成功`);
        return true;
      }
      rader_outcome.push([value, outcome]);
    }

    // 3. 三点定位法
    const rawPoints = [];
    for (const [coord, outcome] of rader_outcome) {
      const d = Number(outcome?.distance ?? outcome?.data?.distance ?? outcome?.result?.distance);
      if (Number.isFinite(d) && d > 0) {
        rawPoints.push({ lon: coord[0], lat: coord[1], d });
      }
    }
    if (rawPoints.length < 3) {
      this.log(`[签到] ❌ 雷达点名 #${rid} 定位失败：可用测距点不足`);
      return false;
    }
    const est = solveSphereLeastSquaresDecimal(rawPoints, this.log);
    const finalOutcome = await _req(est.lon, est.lat);
    if (finalOutcome?.status_name === "on_call_fine") {
      this.stats.radarSigned++;
      this.log(`[签到] ✅ 雷达点名 #${rid} 三点定位签到成功：${est.lon}, ${est.lat}`);
      return true;
    }
    this.log(`[签到] ❌ 雷达点名 #${rid} 全部尝试失败`);
    return false;
  }

  async _answerNumber(numberCode, rid) {
    return await this._courses
      .fetch("https://courses.zju.edu.cn/api/rollcall/" + rid + "/answer_number_rollcall", {
        body: JSON.stringify({ deviceId: uuidv4(), numberCode }),
        method: "PUT",
        headers: { "Content-Type": "application/json" },
      })
      .then(async (vd) => {
        if (vd.status !== 200 || vd.error_code?.includes("wrong")) return false;
        return true;
      })
      .catch(() => false);
  }

  async _batchNumber(rid) {
    if (this._batching.includes(rid)) return;
    this._batching.push(rid);

    const state = new Map();
    state.set("found", false);
    const batchSize = 200;
    let foundCode = null;

    for (let start = 0; start <= 9999; start += batchSize) {
      if (!this.running) return;
      if (state.get("found")) break;
      const end = Math.min(start + batchSize - 1, 9999);
      const tasks = [];
      for (let ckn = start; ckn <= end; ckn++) {
        const code = ckn.toString().padStart(4, "0");
        tasks.push(
          this._answerNumber(code, rid).then((success) => {
            if (state.get("found")) return;
            if (success) {
              foundCode = code;
              state.set("found", true);
            }
          })
        );
      }
      await Promise.race([
        Promise.all(tasks),
        new Promise((resolve) => {
          const timer = setInterval(() => {
            if (state.get("found")) {
              clearInterval(timer);
              resolve();
            }
          }, 20);
        }),
      ]);
      if (state.get("found")) break;
    }

    if (foundCode) {
      this.stats.numberSigned++;
      this.log(`[签到] ✅ 数字点名 #${rid} 破解成功，验证码 ${foundCode}`);
    } else {
      this.log(`[签到] ❌ 数字点名 #${rid} 未找到有效验证码`);
    }
  }
}
