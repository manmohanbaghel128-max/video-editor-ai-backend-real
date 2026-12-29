# Video Editor AI — Backend Server (`v2.1.0`)

Node.js/Express HTTPS backend for the **VIDEO EDITOR AI** Android app (`com.aistudio.videoeditorai.vxkmpq`).
Repository: `manmohanbaghel128-max/video-editor-ai-backend`

## Endpoints
- `GET /health` — Readiness status for Gemini, Video Provider, Cloud TTS, AI Lip-Sync, Razorpay, and OTP.
- `GET /ai/voices` — Lists supported voice presets and live TTS / lip-sync configuration readiness.
- `POST /ai/generate-voice` — Cloud AI TTS narration (requires `OPENAI_API_KEY` or `ELEVENLABS_API_KEY`; returns HTTP `503` honestly if absent).
- `GET /audio/:audio_file` — Streams securely stored generated voice audio files.
- `POST /generate-talking-video` — Cloud AI lip-sync talking photo job (requires `DID_API_KEY` or custom HTTPS lip-sync provider; returns HTTP `503` honestly if absent).
- `POST /ai/enhance-prompt` — Gemini prompt understanding & enhancement (100+ languages including English, Hindi, Hinglish, Punjabi).
- `POST /ai/scene-plan` — Gemini storyboard scene planner.
- `POST /ai/translate-subtitles` — Gemini subtitle/caption translation across 100+ languages.
- `POST /generate-text-video` — Async Text-to-Video job (3 successful free trials, then verified ₹99/month subscription).
- `POST /generate-photo-video` — Free async cloud Photo-to-Video route (when video provider configured).
- `POST /edit-photo` — Reports `503` if no cloud edit provider is configured (free on-device editor always works).
- `GET /video-status/:job_id` — Real job progress & playback URL.
- `POST /cancel-job/:job_id` — Cancels an in-flight job safely without consuming a trial.
- `GET /videos/:job_id` — Serves downloaded MP4 securely.
- `GET /my-videos?userId=...` — Lists user's backend video jobs.
- `GET /subscription-status?userId=...` — Returns active subscription & trial usage.
- `POST /create-subscription` — Creates a real Razorpay order (₹99 / 9900 paise).
- `POST /verify-payment` — Verifies Razorpay HMAC-SHA256 signature (`timingSafeEqual`).
- `POST /cancel-subscription` — Cancels monthly subscription renewal.
- `POST /auth/request-otp` & `POST /auth/verify-otp` — Requires `OTP_PROVIDER_API_KEY` (never returns OTP in response).

## Local Run & Test
```bash
cd backend
cp .env.example .env
npm install
npm test
npm start
```

## Render Deployment
Deploy the `backend/` folder (`render.yaml` included) to Render, and set only the paid API keys you use in Render Environment:
- **Gemini AI (prompt enhance, scene plan, subtitle translation):** `GEMINI_API_KEY`
- **Cloud Text/Photo-to-Video:** `RUNWAY_API_KEY` (or `AI_PROVIDER_NAME` + `AI_PROVIDER_BASE_URL` + `AI_PROVIDER_API_KEY`)
- **Cloud AI Voices (TTS):** `OPENAI_API_KEY` (`TTS_PROVIDER=openai`) or `ELEVENLABS_API_KEY` (`TTS_PROVIDER=elevenlabs`)
- **Cloud AI Lip-Sync (Talking Photo):** `DID_API_KEY` (`LIPSYNC_PROVIDER=did`) or `LIPSYNC_PROVIDER_NAME` + `LIPSYNC_PROVIDER_BASE_URL` + `LIPSYNC_PROVIDER_API_KEY`
- **₹99/mo Subscription Checkout:** `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`
- **SMS/Email OTP:** `OTP_PROVIDER_URL`, `OTP_PROVIDER_API_KEY`

Attach a Persistent Disk at `DATA_DIR` if you want jobs/subscriptions to survive redeploys.
Then enter your HTTPS Render URL inside the Android app under **Profile → Settings → AI Backend Server Configuration** and tap **Test /health**.

> Note: Offline features — Photo to Video MP4 export, On-Device TTS narration, Microphone voice recording, Multi-track Audio Timeline mixing, SFX synthesis, Trim/Split/Move/Fade editing, and Photo Editor — all work locally on the Android phone without a backend or paid API key.
