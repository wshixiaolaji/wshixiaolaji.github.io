# RTC GPU Studio

Browser demo for camera capture, WebRTC audio/video, MediaPipe face stickers, and side-by-side WebGPU/WebGL rendering.

## Production architecture

- GitHub Pages hosts the HTTPS frontend from this repository; the root page redirects to `dist/`.
- A Cloudflare Worker with a Durable Object exchanges WebRTC offers, answers, and ICE candidates. It carries signaling only; media stays peer-to-peer when the network permits.
- A TURN service relays media when direct connectivity is blocked. The Worker can obtain short-lived credentials from Cloudflare Realtime TURN or issue them using coturn's shared-secret REST authentication.
- Share links include an automatically generated, unguessable session identifier. Users do not type or manage room codes.

GitHub Pages only serves static files and cannot run the Node signaling server. The LAN server remains available as an optional local mode.

## Deploy

1. The user site repository must be named `<username>.github.io`; this project is configured for `wshixiaolaji.github.io`. GitHub Pages publishes from the `main` branch root, and the root page redirects to the app in `dist/`.
2. Create a Cloudflare Worker with Durable Objects enabled. Add repository secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`; then run the `Deploy signaling Worker` workflow manually to publish `cloudflare/worker.js`.
3. Set `signalBase` in `dist/config.js` to the deployed Worker origin, for example `https://rtc-gpu-studio-signal.<your-subdomain>.workers.dev`. `ALLOWED_ORIGIN` in `cloudflare/wrangler.toml` is set to `https://wshixiaolaji.github.io`.
4. Configure a TURN provider. For Cloudflare Realtime, create a TURN key and add Worker secrets `TURN_KEY_ID` and `TURN_KEY_API_TOKEN`; `TURN_URLS` can stay empty. Alternatively, configure coturn with `use-auth-secret` and a private `static-auth-secret`, set `TURN_URLS` in `cloudflare/wrangler.toml`, and add `TURN_SHARED_SECRET` as a Worker secret. See the [Chinese setup guide](docs/TURN.zh-CN.md).
5. Push the configuration to `main`; GitHub Pages republishes automatically. Open the Pages URL on both devices; the sender starts sharing and copies the generated receiver link.

The frontend can be published before the signaling service is configured, but sending and receiving will not work until `signalBase` points to the deployed Worker. The generated receiver link contains a random session identifier; anyone holding that link can join the live stream. Do not commit the TURN shared secret or Cloudflare API token. Without TURN configured, the demo falls back to STUN and can still fail on Wi-Fi networks that block peer-to-peer traffic.

Deploy both the frontend and the updated signaling Worker when applying this fix. The Worker and optional LAN server now retain signaling messages until clients acknowledge processing them, and deduplicate retried POSTs. This prevents a lost HTTP response from permanently losing an offer or delivering the same description twice. Legacy clients without acknowledgment cursors or message IDs remain supported.

## Verify

Use Node.js 20 or newer:

```bash
npm ci
npx playwright install chromium
npm test
```

The tests use a local signaling server and simulated camera/microphone tracks. They cover moving video, multiple viewers, transient network errors, lost GET and POST responses, share-link redirects, streamless audio/video tracks, browser playback restrictions, GPU fallback, Durable Object persistence, and the Cloudflare TURN credential exchange. TURN allocation across real networks still needs verification with your own configured provider.

For an installed Microsoft Edge browser on Windows, you can set `RTC_BROWSER_CHANNEL=msedge` instead of downloading Chromium.

## Optional LAN mode

Install Node.js 18+ and Caddy 2, then run `server/serve_lan_https.sh` (Windows: `server/serve_lan_https.ps1`). The server serves `dist/` and provides the same session-signaling API on the LAN. Use the generated HTTPS private-IP link; both devices must trust the local certificate and be allowed to communicate over the local network.
