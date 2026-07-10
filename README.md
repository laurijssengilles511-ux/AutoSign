# 浙大自动签到 · 网页版

把原本需要「本地下载 + 配置 .env」的脚本，改造成开箱即用的网页应用：
用户在网页填入学号和密码，点击「开始自动签到」，服务器即自动登录并托管
雷达点名 / 数字点名的自动签到。

## 功能

- 🌐 纯网页操作，无需本地安装、无需改 `.env`
- 📡 雷达点名：优先用所选地点尝试，失败后遍历全部基准点位，再自动三点定位
- 🔢 数字点名：并发暴力破解 4 位验证码
- 📊 实时日志控制台 + 签到统计
- 🔒 账号密码仅存服务器内存，不落盘、空闲自动清除

## 运行

```bash
npm install
node server.js          # 监听 $PORT（默认 3000），$HOST（默认 0.0.0.0）
```

打开浏览器访问该地址即可。

## ⚠️ 关键：网络要求

本应用在**服务器端**用账号登录浙大，登录流程必须访问 `zjuam.zju.edu.cn`
（统一身份认证）。**该认证服务器通常只能在校园网 / CERNET 内访问**，校外公网直连会超时。

为此本项目内置了 **WebVPN 透明接入**，让应用即使部署在校外公网（甚至受限容器平台）也能工作。

## 两套不同的账号

| 账号 | 用途 | 位置 |
| --- | --- | --- |
| **教务 / 统一身份认证账号** | 登录学在浙大做**签到**（每个用户各自的） | 表单「① 教务账号」 |
| **上网账号（网络中心账号）** | 经 **WebVPN** 接入校园网（运营方一个即可） | `WEBVPN_USER/PASS` 或表单「② 上网账号」 |

两者**密码通常不同**。

## 校外部署（推荐）：内置 WebVPN，零依赖

原理：应用通过 `webvpn.zju.edu.cn`（深信服 wengine WebVPN，纯 HTTP 反向代理）接入校园网，
把 login-zju 的登录流量透明改写经 WebVPN 转发。**无需 root / tun / docker 特权**，
任意能跑 Node 的机器（包括受限容器平台）都可用。

运营方只需配置**一个**上网账号，终端用户打开网页只填自己的**教务账号**即可：

```bash
export WEBVPN_USER=上网账号 WEBVPN_PASS=上网密码
node server.js
# 浏览器打开 http://<服务器IP>:$PORT
```

配置了 `WEBVPN_USER/PASS` 后，应用启动即建立共享 WebVPN 隧道，前端会自动隐藏「② 上网账号」栏。
若不配置，则由第一个填了「② 上网账号」的用户来引导建立隧道。

> WebVPN 会话由一个上网账号维持、被所有用户会话共享；各用户的 courses/zjuam 会话用
> 独立 cookie jar（`AsyncLocalStorage`）隔离，互不串号。

## 校内部署：最简单

若服务器本身就在校园网内（校内机器 / 校内 VM / 校园 WiFi 下的电脑），
`zjuam` 可直连，**完全不需要任何 VPN**，直接 `node server.js`，「② 上网账号」留空即可。

## 备选：docker-easyconnect（L3 VPN）

若你更偏好官方深信服客户端的 L3 隧道（需宿主机支持 `/dev/net/tun` + `NET_ADMIN`）：

```bash
cp .env.example .env      # 填 VPN_USER / VPN_PASS（上网账号密码）
docker compose up -d --build
```

应用经 `ZJU_PROXY=socks5://127.0.0.1:1080` 出网。普通 VPS/物理机可用，受限容器平台通常不行。

## 目录结构

```
server.js          Express 单进程服务：静态页面 + REST API
autosign-core.js   签到核心逻辑（每用户一个会话实例，移植自原 autosign.js）
public/            前端页面（原生 HTML/CSS/JS）
```

## API

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/locations` | 返回可选签到地点 |
| POST | `/api/start` | `{username,password,raderAt}`，校验登录并启动，返回 `token` |
| GET | `/api/logs?token=&since=` | 增量拉取日志 + 运行状态 + 统计 |
| POST | `/api/stop` | `{token}`，停止并清除会话 |

## 免责声明

本项目仅供学习交流，请勿用于任何非法或违规用途。使用前请遵守浙江大学相关规定，
作者不对使用本项目造成的任何后果负责。
