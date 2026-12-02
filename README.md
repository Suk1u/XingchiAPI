# 星驰API 自动签到（Surge 模块）

为 [xingchiapi.com](https://xingchiapi.com) 每日自动签到的 Surge 定时任务模块。

## 重要：为什么不用账号密码

该站启用了 **Cloudflare Turnstile**。直接调用 `POST /api/v1/auth/login` 提交邮箱密码时，服务端会返回：

```json
{"code":400,"message":"turnstile verification failed"}
```

Turnstile 需要真实浏览器完成挑战，Surge 的 `$httpClient` 无法通过，因此本模块不使用账号密码，而是使用浏览器登录后的 **refresh_token**。

## 获取 refresh_token（一次性）

1. 在电脑浏览器打开 https://xingchiapi.com 并登录。
2. 按 `F12` 打开开发者工具，切到 **Console**。
3. 执行：

   ```js
   copy(localStorage.getItem('refresh_token'))
   ```

4. 剪贴板里就是 refresh_token，粘贴到模块参数 `REFRESH_TOKEN`。

> 也可以在 DevTools → Application → Local Storage → `https://xingchiapi.com` 里找到 `refresh_token`。

## 安装

模块地址：

```
https://raw.githubusercontent.com/Suk1u/XingchiAPI/main/XingchiAPI.sgmodule
```

在 Surge 中：首页 → 模块 → 右上角 `+` → 填入上面的地址 → 安装 → 点模块右侧「编辑参数」，把 `REFRESH_TOKEN` 的「未配置」替换成你的 refresh_token。

## 参数

| 参数 | 说明 |
|---|---|
| `TIME` | cron 表达式，默认 `0 9 * * *`（每天 09:00） |
| `TASK_NAME` | 定时任务名，一般不用改 |
| `REFRESH_TOKEN` | **必填**，浏览器登录后的 refresh_token |
| `ACCESS_TOKEN` | 可选，短效 access_token，仅在刷新失败时兜底 |
| `TIMEZONE` | 签到查询时区，默认 `Asia/Shanghai` |
| `POLICY` | 出站策略/策略组，默认按分流规则 |
| `TIMEOUT` | 单次请求超时秒数，默认 20 |
| `BASE_URL` | 站点域名，默认 `xingchiapi.com` |
| `NOTIFY` | 是否发送通知，默认 `true` |

## 工作流程

1. `POST /api/v1/auth/refresh`：用 refresh_token 换取 access_token。
   - sub2api 会**轮换 refresh_token**，脚本会把新的 refresh_token 写入 Surge 持久化存储（`XINGCHI_REFRESH_TOKEN`），下次优先使用它。
2. `GET /api/v1/user/checkin?timezone=...`：查询 `enabled` 与 `claimed_today`。
3. 若未签到：`POST /api/v1/user/checkin`，读取 `data.amount` 奖励。
4. `GET /api/v1/auth/me`：读取 `balance`（单位是「额度」，不是美元）。
5. 发送结果通知。

## 安全提示

- `refresh_token` 等同于账号登录态，**不要提交到公开仓库**，只填在 Surge 模块参数或 BoxJS 持久化存储里。
- 本仓库不包含任何账号、密码或 token。
- 如果 token 泄露，请在网站上退出登录（会撤销该会话），然后重新获取。

## 常见问题

**提示「刷新 Token 失败 / 401」**
refresh_token 已失效或被轮换。重新按上面的步骤获取一次。

**提示 `SESSION_BINDING_MISMATCH`**
站点开启了会话 IP/UA 绑定（默认关闭）。此时从 Surge 所在网络刷新会被拒绝，需要在同一网络下重新登录并获取 token，或改用 `ACCESS_TOKEN` 并在其有效期内运行。

**提示 Cloudflare / 返回 HTML**
请求被 Cloudflare 挑战。脚本会自动重试；若持续失败，可在模块参数 `POLICY` 指定一个稳定节点。

**签到成功但没收到通知**
检查 `NOTIFY` 是否为 `true`，以及 Surge 的通知权限。
