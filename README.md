# Video Compressor — converter.vineai.tech

Self-hosted video compressor. Pick a target file size; the server does a two-pass
H.264 encode so the output lands at or just under that size. Built primarily for
shrinking phone-recorded MP4s under upload limits like Outschool's 50 MB cap.

## Stack
- Node 22 + Express
- ffmpeg (from `alpine` package, in the Docker image)
- Vanilla HTML/CSS/JS frontend served from the same Express process
- Cloudflare tunnel for the public hostname
- In-memory job queue (no DB) — files auto-delete after 1 hour

## Ports
- App: `21000`

## Setup

```bash
cd /apps/converter
cp .env.example .env
```

Create a Cloudflare tunnel called `converter` in the Zero Trust dashboard,
add a public hostname `converter.vineai.tech` pointing to `http://app:21000`,
then paste the tunnel token into `.env` as `CLOUDFLARE_TUNNEL_TOKEN=...`.

Bring it up:

```bash
docker compose up -d --build
docker compose logs -f app
```

Smoke test locally without the tunnel:

```bash
curl http://localhost:21000/healthz
```

## Abuse prevention
All defaults are configurable in `.env`:

| Control | Default | Why |
|---|---|---|
| Per-IP uploads / hour | 10 | Stops a single client hammering the encoder |
| Per-IP uploads / day | 30 | Caps sustained abuse |
| Per-IP API calls / min | 240 | Bounds polling cost on `/api/jobs/:id` |
| Concurrent encodes | 2 | Bounds CPU usage; rest queue up |
| Max upload size | 2 GB | Multer hard-fails larger uploads |
| Total disk usage | 20 GB | New uploads rejected past this |
| Job TTL | 1 hour | Background reaper deletes finished files |

`X-Forwarded-For` / `CF-Connecting-IP` are honored (cloudflared sets them), so
rate limits work per real client IP, not per tunnel.

## How target-size compression works
1. `ffprobe` extracts duration, resolution, fps, and presence of audio.
2. We compute the bitrate that fits the target: `(target * 8 * 0.92) / duration - audio_kbps`.
   The 0.92 safety margin absorbs the 2-pass overshoot — a 50 MB target lands
   around 46 MB.
3. If the resulting bitrate is too low for the source resolution, we scale down
   (1080p → 720p → 480p etc.) and cap fps so the available bitrate looks
   reasonable instead of muddy.
4. Two-pass encode — pass 1 builds a complexity map, pass 2 spends bits where
   the video needs them.
5. Output is muxed with `+faststart` (moov atom up front) so it plays
   instantly in browsers without re-downloading.

## Codecs
- **H.264** (default, `libx264`) — universal compatibility. Plays everywhere
  Outschool, Discord, Slack, email, and every browser since 2010 support it.
  Encoding ~10s for a 30s 1080p clip on this box.
- **H.265 / HEVC** (`libx265`) — opt-in. ~25–40% better quality at the same
  size (or smaller files at the same quality), at the cost of ~3× encode time
  and slightly narrower playback support. Output is tagged `hvc1` so it plays
  in Safari/QuickTime; Chrome, Edge, Firefox all support it as well via system
  decoders.

The codec is a per-job choice on the frontend.

## File layout
```
backend/
  server.js                  # Express bootstrap
  routes/
    upload.js                # POST /api/upload
    jobs.js                  # GET / DELETE /api/jobs/:id
    download.js              # GET /api/download/:id
  services/
    converter.js             # ffmpeg pipeline
    jobs.js                  # in-memory queue + reaper
  middleware/rateLimit.js    # express-rate-limit instances
  public/                    # static frontend (index.html, app.js, styles.css)
  Dockerfile                 # node:22-alpine + ffmpeg
docker-compose.yml           # app + cloudflared
.env.example
```
