# 接收端无画面：TURN 配置与验证

同一 Wi-Fi 也可能启用了设备隔离；不同网络还可能有 NAT 或防火墙限制。STUN 负责帮助发现可达地址，TURN 在无法直连时中继媒体。Cloudflare Worker 负责交换连接信息，配置 TURN 后才会向浏览器提供中继地址。

## 使用 Cloudflare Realtime 的免费流量额度

截至 2026-12-02，[官方计费页](https://developers.cloudflare.com/realtime/sfu/platform/pricing/)列明：TURN 与 SFU 每月共享 1,000 GB 免费出站流量，超出后为 $0.05/GB。Workers 和 Durable Objects 的用量单独计算。该方案是免费额度，并非无限量免费服务。

1. 在 Cloudflare 控制台进入 **Realtime → TURN Server**，选择创建 TURN key。
2. 保存新建密钥的 ID 与 secret；secret 仅创建时显示一次。详见[官方创建步骤](https://developers.cloudflare.com/realtime/turn/generate-credentials/)。
3. 回到 **Workers & Pages → rtc-gpu-studio-signal → Settings → Variables and Secrets**，新增以下两项。ID 可使用普通变量；API Token 必须选择 **Secret**：

   | 名称 | 填入内容 |
   | --- | --- |
   | `TURN_KEY_ID` | TURN key 的 ID（API 返回字段为 `uid`） |
   | `TURN_KEY_API_TOKEN` | TURN key 的 secret |

4. 保存并部署变量。此模式下 `TURN_URLS` 可以保持为空，也不需要 `TURN_SHARED_SECRET`。不要把 key secret 写入 `dist/config.js`、仓库或聊天。仅修改控制台变量时，点击控制台的 Deploy 即可，无需再运行 GitHub Actions。
5. 合并本次修复代码，然后在 GitHub 仓库 **Actions → Deploy signaling Worker → Run workflow** 部署新版 Worker。GitHub Pages 会发布合并后的前端。两个部分都部署完成后，重新打开发送端并生成新链接。

Worker 会在服务端调用 Cloudflare 的 `generate-ice-servers` 接口，向浏览器返回有效期一小时的临时用户名和密码，不会向浏览器返回 TURN key secret。已有 coturn 配置也可继续使用；同时配置两种方式时优先使用 Cloudflare Realtime。仓库已设置 `keep_vars = true`，后续 GitHub Actions 发布会保留控制台中设置的变量，避免 TURN key ID 被旧部署配置清除。

## 已有 coturn 服务

在 `cloudflare/wrangler.toml` 的 `TURN_URLS` 中填写你的实际地址，例如：

```toml
TURN_URLS = "turn:turn.example.com:3478?transport=udp,turn:turn.example.com:3478?transport=tcp,turns:turn.example.com:5349?transport=tcp"
```

coturn 需要启用 `use-auth-secret`，并设置 `static-auth-secret`。在 Worker 中把相同的值保存为 `TURN_SHARED_SECRET` 类型的 Secret。域名、证书和防火墙端口必须与实际服务器配置一致。示例域名不能直接使用。

## 验证是否真正接入

在网站打开开发者工具，查看 Network 中的 `/api/ice-config` 响应：`iceServers` 内应有 `turn:` 或 `turns:` 地址。只看到 `stun:` 表示还没有向浏览器提供中继配置。不要公开响应中的临时用户名或密码。

然后用电脑 Wi-Fi 和手机流量测试一遍，确认接收端显示持续变化的画面。要确认实际是否走中继，可在 Chromium 的 `chrome://webrtc-internals` 或 Edge 的 `edge://webrtc-internals` 中查看选中的 ICE candidate pair，包含 `relay` 类型说明使用了 TURN。

如果信令已连接但仍无视频，修复版会在等待连接超时后给出网络与 TURN 提示；浏览器限制自动播放时会出现“点击播放接收画面”按钮；GPU 渲染失败时会回退到原生视频。
