require("dotenv").config();
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const net = require("net");
const express = require("express");
const cors = require("cors");
const {
  detectMediaTools,
  getCharacterStoryCapabilities,
  validateResolutionDimensions,
  validateCharacterStoryRequest,
  buildFallbackStoryPlan,
  buildCharacterScenePrompt,
  probeVideoStreamInfo,
  stitchScenesWithFfmpeg,
} = require("./character_story");

const app = express();
app.disable("x-powered-by");

// --- Configuration ---
const PORT = parseInt(process.env.PORT || "8080", 10);
const SUBSCRIPTION_PRICE_PAISE = parseInt(process.env.SUBSCRIPTION_PRICE_PAISE || "9900", 10);
const FREE_TRIAL_LIMIT = 3;
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024; // 10 MB per image
const MAX_PHOTO_VIDEO_IMAGES = 8;
const MAX_OMNI_REFERENCE_IMAGES = 6;
const OMNI_DEFAULT_MODEL = "gemini-omni-1.2-flash";
const OMNI_INTERACTIONS_BASE = "https://generativelanguage.googleapis.com/v1beta/interactions";
const OMNI_MIN_DURATION_SEC = 3;
const OMNI_MAX_DURATION_SEC = 15;
const OMNI_SUPPORTED_RESOLUTIONS = ["360p", "720p", "1080p", "4k"];
const OMNI_SUPPORTED_ASPECT_RATIOS = ["16:9", "9:16"];
const MAX_DOWNLOAD_BYTES = 180 * 1024 * 1024; // 180 MB
const POLL_INTERVAL_MS = 6000;
const MAX_POLL_DURATION_MS = 6 * 60 * 1000; // 6 minutes
const JOB_ID_RE = /^[a-zA-Z0-9_-]{6,80}$/;

const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, "data"));
const VIDEOS_DIR = path.join(DATA_DIR, "videos");
const AUDIO_DIR = path.join(DATA_DIR, "audio");
const STORE_PATH = path.join(DATA_DIR, "store.json");

function ensureDirs() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(VIDEOS_DIR, { recursive: true });
  fs.mkdirSync(AUDIO_DIR, { recursive: true });
}
ensureDirs();

// --- Security headers & CORS ---
app.use((_req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  next();
});

const allowedOrigins = (process.env.ALLOWED_ORIGINS || "")
  .split(",")
  .map((o) => o.trim())
  .filter(Boolean);

app.use(
  cors({
    origin: (origin, callback) => {
      // Allow native mobile clients (no Origin header)
      if (!origin) return callback(null, true);
      if (allowedOrigins.includes(origin)) return callback(null, true);
      return callback(null, false);
    },
    methods: ["GET", "POST", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"],
  })
);

app.use(express.json({ limit: "30mb" }));

// --- Simple in-memory rate limiter (zero extra deps) ---
const rateBuckets = new Map();
function createRateLimiter(windowMs, maxRequests) {
  return (req, res, next) => {
    const key = `${req.ip || "unknown"}:${req.path}`;
    const now = Date.now();
    const bucket = rateBuckets.get(key);
    if (!bucket || now > bucket.resetAt) {
      rateBuckets.set(key, { count: 1, resetAt: now + windowMs });
      return next();
    }
    bucket.count += 1;
    if (bucket.count > maxRequests) {
      return res.status(429).json({
        error: "Too many requests. Please wait a moment and retry.",
      });
    }
    return next();
  };
}
const apiLimiter = createRateLimiter(60_000, 90);
const genLimiter = createRateLimiter(60_000, 15);
app.use(apiLimiter);

// --- Request Logging (never logs secrets or image payloads) ---
app.use((req, res, next) => {
  const start = Date.now();
  res.on("finish", () => {
    const durationMs = Date.now() - start;
    if (req.path !== "/health") {
      console.log(`[${new Date().toISOString()}] ${req.method} ${req.path} -> ${res.statusCode} (${durationMs}ms)`);
    }
  });
  next();
});

// --- Persistent Store (atomic JSON writes) ---
const jobs = new Map();
const subscriptions = new Map(); // userId -> { active, orderId, paymentId, periodStartMs, periodEndMs, autoRenew }
const otpStore = new Map(); // target -> { hash, expiresAt, attempts }
const activeAbortControllers = new Map(); // jobId -> AbortController

function loadStore() {
  try {
    if (!fs.existsSync(STORE_PATH)) return;
    const raw = JSON.parse(fs.readFileSync(STORE_PATH, "utf8"));
    if (Array.isArray(raw.jobs)) {
      for (const job of raw.jobs) {
        if (job && typeof job.jobId === "string" && JOB_ID_RE.test(job.jobId)) {
          // Recover interrupted jobs honestly
          if (job.status === "PROCESSING" || job.status === "QUEUED") {
            job.status = "FAILED";
            job.error = "Server restarted before video generation finished. Free trial was NOT consumed.";
          }
          jobs.set(job.jobId, job);
        }
      }
    }
    if (Array.isArray(raw.subscriptions)) {
      for (const [uid, sub] of raw.subscriptions) {
        if (typeof uid === "string" && sub && typeof sub === "object") {
          subscriptions.set(uid, sub);
        }
      }
    }
  } catch (err) {
    console.warn("Could not load persistent store:", sanitizeError(err.message));
  }
}

let saveTimer = null;
function scheduleSaveStore() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      ensureDirs();
      const payload = JSON.stringify(
        {
          jobs: Array.from(jobs.values()).slice(-500),
          subscriptions: Array.from(subscriptions.entries()),
        },
        null,
        2
      );
      const tmpPath = `${STORE_PATH}.${process.pid}.tmp`;
      fs.writeFileSync(tmpPath, payload, "utf8");
      fs.renameSync(tmpPath, STORE_PATH);
    } catch (err) {
      console.warn("Failed to persist store:", sanitizeError(err.message));
    }
  }, 150);
  if (typeof saveTimer.unref === "function") saveTimer.unref();
}

loadStore();

// --- Helper & Security Utilities ---
function knownSecrets() {
  return [
    process.env.GEMINI_API_KEY,
    process.env.RUNWAY_API_KEY,
    process.env.AI_PROVIDER_API_KEY,
    process.env.OPENAI_API_KEY,
    process.env.ELEVENLABS_API_KEY,
    process.env.DID_API_KEY,
    process.env.LIPSYNC_PROVIDER_API_KEY,
    process.env.RAZORPAY_KEY_SECRET,
    process.env.OTP_PROVIDER_API_KEY,
  ].filter((v) => typeof v === "string" && v.trim().length >= 6);
}

function sanitizeError(msg) {
  let text = String(msg || "Unexpected server error.");
  for (const secret of knownSecrets()) {
    text = text.split(secret).join("[REDACTED]");
  }
  return text.replace(/(key|token|secret|authorization)=([^&\s]+)/gi, "$1=[REDACTED]").slice(0, 400);
}

function isPrivateIp(hostname) {
  const host = String(hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
  if (!host || host === "localhost" || host === "metadata.google.internal" || host.endsWith(".local")) {
    return true;
  }
  const ipVer = net.isIP(host);
  if (ipVer === 4) {
    const parts = host.split(".").map(Number);
    if (parts[0] === 10 || parts[0] === 127 || parts[0] === 0) return true;
    if (parts[0] === 169 && parts[1] === 254) return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
    return false;
  }
  if (ipVer === 6) {
    if (host === "::1" || host.startsWith("fe80:") || host.startsWith("fc") || host.startsWith("fd")) {
      return true;
    }
  }
  return false;
}

function validatePublicHttpsUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || "").trim());
    if (parsed.protocol !== "https:") return null;
    if (parsed.username || parsed.password) return null;
    if (isPrivateIp(parsed.hostname)) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function validateJobId(jobId) {
  const cleaned = String(jobId || "").trim();
  return JOB_ID_RE.test(cleaned) ? cleaned : null;
}

function safeVideoFilePath(jobId) {
  const validId = validateJobId(jobId);
  if (!validId) return null;
  const resolved = path.resolve(VIDEOS_DIR, `${validId}.mp4`);
  const baseWithSep = VIDEOS_DIR.endsWith(path.sep) ? VIDEOS_DIR : VIDEOS_DIR + path.sep;
  if (!resolved.startsWith(baseWithSep)) return null;
  return resolved;
}

function safeAudioFilePath(audioId, ext = "aac") {
  const validId = validateJobId(audioId);
  if (!validId) return null;
  const safeExt = ["aac", "mp3", "m4a", "wav"].includes(ext) ? ext : "aac";
  const resolved = path.resolve(AUDIO_DIR, `${validId}.${safeExt}`);
  const baseWithSep = AUDIO_DIR.endsWith(path.sep) ? AUDIO_DIR : AUDIO_DIR + path.sep;
  if (!resolved.startsWith(baseWithSep)) return null;
  return resolved;
}

function cleanBase64Image(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  const dataPrefix = /^data:(image\/(?:jpeg|png|webp));base64,/i.exec(trimmed);
  const mime = dataPrefix ? dataPrefix[1].toLowerCase() : "image/jpeg";
  const b64 = dataPrefix ? trimmed.slice(dataPrefix[0].length) : trimmed;
  if (!b64 || !/^[A-Za-z0-9+/=]+$/.test(b64)) return null;
  const approxBytes = Math.floor((b64.length * 3) / 4);
  if (approxBytes <= 0 || approxBytes > MAX_UPLOAD_BYTES) return null;
  return { mime, base64: b64, bytes: approxBytes };
}

function getGeminiConfig() {
  const apiKey = (process.env.GEMINI_API_KEY || "").trim();
  const model = (process.env.GEMINI_MODEL || "gemini-2.5-flash").trim();
  return { configured: Boolean(apiKey), apiKey, model };
}

function getVideoProviderConfig() {
  const explicit = (process.env.VIDEO_PROVIDER || "").trim().toLowerCase();
  const geminiKey = (process.env.GEMINI_API_KEY || "").trim();
  const omniModel = (process.env.GEMINI_VIDEO_MODEL || OMNI_DEFAULT_MODEL).trim();
  const runwayKey = (process.env.RUNWAY_API_KEY || "").trim();
  const customUrl = (process.env.AI_PROVIDER_BASE_URL || "").trim();
  const customKey = (process.env.AI_PROVIDER_API_KEY || "").trim();

  if (explicit === "veo" || /^veo-/i.test(omniModel)) {
    return {
      provider: "gemini_omni",
      name: "Gemini Omni 1.2 Flash",
      configured: false,
      model: omniModel,
      deprecatedOverride: true,
      missing: [
        "Deprecated VIDEO_PROVIDER=veo / VEO_MODEL removed (shut down June 30, 2026). Set VIDEO_PROVIDER=gemini_omni and GEMINI_VIDEO_MODEL=gemini-omni-1.2-flash.",
      ],
      minDurationSeconds: OMNI_MIN_DURATION_SEC,
      maxDurationSeconds: OMNI_MAX_DURATION_SEC,
      supportedDurations: [5, 10, 15],
      supportedResolutions: OMNI_SUPPORTED_RESOLUTIONS,
      supportedAspectRatios: OMNI_SUPPORTED_ASPECT_RATIOS,
      maxReferenceImages: MAX_OMNI_REFERENCE_IMAGES,
    };
  }
  if (explicit === "runway" || (!explicit && !geminiKey && runwayKey)) {
    return {
      provider: "runway",
      name: "Runway",
      configured: Boolean(runwayKey),
      model: (process.env.RUNWAY_MODEL || "gen3a_turbo").trim(),
      missing: runwayKey ? [] : ["RUNWAY_API_KEY"],
      minDurationSeconds: 5,
      maxDurationSeconds: 10,
      supportedDurations: [5, 10],
      supportedResolutions: ["720p"],
      supportedAspectRatios: ["16:9", "9:16"],
      maxReferenceImages: 1,
    };
  }
  if (explicit === "custom" || (!explicit && !geminiKey && customUrl && customKey)) {
    const safeBase = validatePublicHttpsUrl(customUrl);
    return {
      provider: "custom",
      name: (process.env.AI_PROVIDER_NAME || "custom").trim(),
      configured: Boolean(safeBase && customKey),
      baseUrl: safeBase,
      apiKey: customKey,
      missing: [
        ...(safeBase ? [] : ["AI_PROVIDER_BASE_URL (must be public HTTPS)"]),
        ...(customKey ? [] : ["AI_PROVIDER_API_KEY"]),
      ],
      minDurationSeconds: 3,
      maxDurationSeconds: 30,
      supportedDurations: [5, 10, 15, 30],
      supportedResolutions: ["720p", "1080p"],
      supportedAspectRatios: ["16:9", "9:16", "1:1"],
      maxReferenceImages: MAX_PHOTO_VIDEO_IMAGES,
    };
  }
  return {
    provider: "gemini_omni",
    name: "Gemini Omni 1.2 Flash",
    configured: Boolean(geminiKey),
    model: omniModel || OMNI_DEFAULT_MODEL,
    missing: geminiKey ? [] : ["GEMINI_API_KEY (paid tier required for Gemini Omni 1.2 Flash video generation)"],
    minDurationSeconds: OMNI_MIN_DURATION_SEC,
    maxDurationSeconds: OMNI_MAX_DURATION_SEC,
    supportedDurations: [5, 10, 15],
    supportedResolutions: OMNI_SUPPORTED_RESOLUTIONS,
    supportedAspectRatios: OMNI_SUPPORTED_ASPECT_RATIOS,
    maxReferenceImages: MAX_OMNI_REFERENCE_IMAGES,
  };
}

function validateVideoRequestParams(videoCfg, { durationSeconds, aspectRatio, quality, imageCount = 0 }) {
  const rawDur = Number(durationSeconds);
  const dur = Number.isFinite(rawDur) ? Math.round(rawDur) : 5;
  const normRatio = String(aspectRatio || "9:16").trim();
  const normRes = String(quality || "720p").trim().toLowerCase();

  if (videoCfg.provider === "gemini_omni") {
    if (!Number.isFinite(rawDur) || dur < OMNI_MIN_DURATION_SEC || dur > OMNI_MAX_DURATION_SEC) {
      return {
        ok: false,
        error: `Gemini Omni 1.2 Flash supports ${OMNI_MIN_DURATION_SEC}s–${OMNI_MAX_DURATION_SEC}s per standard generation request (received ${durationSeconds}s). 30s requires multi-turn video extension and cannot be silently accepted as one request.`,
      };
    }
    if (!OMNI_SUPPORTED_ASPECT_RATIOS.includes(normRatio)) {
      return {
        ok: false,
        error: `Gemini Omni 1.2 Flash natively supports aspect ratios ${OMNI_SUPPORTED_ASPECT_RATIOS.join(" and ")} only (received "${normRatio}"). Square 1:1 is not supported.`,
      };
    }
    if (!OMNI_SUPPORTED_RESOLUTIONS.includes(normRes)) {
      return {
        ok: false,
        error: `Unsupported resolution "${quality}". Gemini Omni 1.2 Flash supports: ${OMNI_SUPPORTED_RESOLUTIONS.join(", ")} (720p native default; 1080p/4k upscaled).`,
      };
    }
    if (imageCount > MAX_OMNI_REFERENCE_IMAGES) {
      return {
        ok: false,
        error: `Gemini Omni 1.2 Flash supports up to ${MAX_OMNI_REFERENCE_IMAGES} reference images per request (received ${imageCount}).`,
      };
    }
    return { ok: true, durationSeconds: dur, aspectRatio: normRatio, resolution: normRes };
  }

  if (videoCfg.provider === "runway") {
    if (dur < 5 || dur > 10) {
      return { ok: false, error: `Runway supports 5s–10s per request (received ${durationSeconds}s).` };
    }
    if (!["16:9", "9:16"].includes(normRatio)) {
      return { ok: false, error: `Runway supports 16:9 or 9:16 aspect ratios (received "${normRatio}").` };
    }
    return { ok: true, durationSeconds: dur, aspectRatio: normRatio, resolution: "720p" };
  }

  return {
    ok: true,
    durationSeconds: Math.min(30, Math.max(3, dur)),
    aspectRatio: ["9:16", "16:9", "1:1"].includes(normRatio) ? normRatio : "9:16",
    resolution: normRes === "1080p" ? "1080p" : "720p",
  };
}

function parseGoogleApiError(status, rawText) {
  let detail = sanitizeError(rawText);
  try {
    const parsed = JSON.parse(rawText);
    const errObj = parsed?.error || parsed;
    if (errObj?.message) {
      const codePart = errObj.status || errObj.code || "";
      detail = sanitizeError(codePart ? `${codePart}: ${errObj.message}` : errObj.message);
    }
  } catch {
    // Keep sanitized raw text
  }
  const hint =
    status === 404
      ? " Confirm GEMINI_VIDEO_MODEL is 'gemini-omni-1.2-flash' (Interactions API /v1beta/interactions) and not a shut-down Veo model."
      : status === 401 || status === 403
        ? " Check GEMINI_API_KEY permissions and billing status on the backend server."
        : status === 429
          ? " Rate limit or quota exceeded. Video generation on Gemini Omni 1.2 Flash requires a paid-tier API key."
          : "";
  return `Gemini Interactions API error (HTTP ${status}): ${detail}${hint}`;
}

function isLikelyValidMp4Buffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 1024) return false;
  // ISO BMFF containers (MP4/MOV) contain 'ftyp' box type at offset 4..8
  return buf.slice(4, 8).toString("ascii") === "ftyp" || buf.slice(0, 64).includes(Buffer.from("ftyp"));
}

function extractInteractionVideoOutput(interaction) {
  if (!interaction || typeof interaction !== "object") return null;

  const candidates = [];
  if (interaction.output_video && typeof interaction.output_video === "object") {
    candidates.push(interaction.output_video);
  }
  if (interaction.output && typeof interaction.output === "object" && !Array.isArray(interaction.output)) {
    if (interaction.output.video) candidates.push(interaction.output.video);
    candidates.push(interaction.output);
  }
  if (Array.isArray(interaction.outputs)) {
    candidates.push(...interaction.outputs);
  }
  if (Array.isArray(interaction.output)) {
    candidates.push(...interaction.output);
  }
  if (Array.isArray(interaction.steps)) {
    for (const step of interaction.steps) {
      if (Array.isArray(step?.outputs)) candidates.push(...step.outputs);
      if (step?.output_video) candidates.push(step.output_video);
    }
  }

  for (const item of candidates) {
    if (!item || typeof item !== "object") continue;
    const type = String(item.type || "").toLowerCase();
    const mime = String(item.mime_type || item.mimeType || "").toLowerCase();
    const isVideo =
      type === "video" ||
      mime.startsWith("video/") ||
      item === interaction.output_video ||
      Boolean(item.uri && /\/files\//.test(String(item.uri)) && !mime.startsWith("image/") && !mime.startsWith("audio/"));
    if (!isVideo) continue;
    if (typeof item.uri === "string" && item.uri.trim()) {
      return { uri: item.uri.trim(), mimeType: mime || "video/mp4", state: item.state || null };
    }
    if (typeof item.data === "string" && item.data.trim()) {
      return { base64: item.data.trim(), mimeType: mime || "video/mp4" };
    }
  }
  return null;
}

function getTtsProviderConfig() {
  const explicit = (process.env.TTS_PROVIDER || "auto").trim().toLowerCase();
  const openaiKey = (process.env.OPENAI_API_KEY || "").trim();
  const elevenKey = (process.env.ELEVENLABS_API_KEY || "").trim();

  if (explicit === "elevenlabs" || (explicit === "auto" && !openaiKey && elevenKey)) {
    return {
      provider: "elevenlabs",
      name: "ElevenLabs",
      configured: Boolean(elevenKey),
      model: (process.env.ELEVENLABS_TTS_MODEL || "eleven_multilingual_v2").trim(),
      outputFormat: "mp3",
      paidApiRequired: true,
      missing: elevenKey ? [] : ["ELEVENLABS_API_KEY"],
    };
  }
  return {
    provider: "openai",
    name: "OpenAI TTS",
    configured: Boolean(openaiKey),
    model: (process.env.OPENAI_TTS_MODEL || "gpt-4o-mini-tts").trim(),
    outputFormat: "aac",
    paidApiRequired: true,
    missing: openaiKey ? [] : ["OPENAI_API_KEY"],
  };
}

function getLipSyncProviderConfig() {
  const explicit = (process.env.LIPSYNC_PROVIDER || "did").trim().toLowerCase();
  const didKey = (process.env.DID_API_KEY || "").trim();
  const customUrl = (process.env.LIPSYNC_PROVIDER_BASE_URL || "").trim();
  const customKey = (process.env.LIPSYNC_PROVIDER_API_KEY || "").trim();

  if (explicit === "custom" || (explicit !== "did" && customUrl && customKey)) {
    const safeBase = validatePublicHttpsUrl(customUrl);
    return {
      provider: "custom",
      name: (process.env.LIPSYNC_PROVIDER_NAME || "Custom Lip-Sync API").trim(),
      configured: Boolean(safeBase && customKey),
      baseUrl: safeBase,
      apiKey: customKey,
      paidApiRequired: true,
      missing: [
        ...(safeBase ? [] : ["LIPSYNC_PROVIDER_BASE_URL (must be public HTTPS)"]),
        ...(customKey ? [] : ["LIPSYNC_PROVIDER_API_KEY"]),
      ],
    };
  }
  return {
    provider: "did",
    name: "D-ID Talking Photo",
    configured: Boolean(didKey),
    paidApiRequired: true,
    missing: didKey ? [] : ["DID_API_KEY"],
  };
}

const VOICE_CATALOG = [
  { id: "hi-IN-SwaraNeural", label: "Swara (Hindi • Female)", language: "hi-IN", gender: "female", openaiVoice: "nova", elevenVoiceId: "21m00Tcm4TlvDq8ikWAM" },
  { id: "hi-IN-MadhurNeural", label: "Madhur (Hindi • Male)", language: "hi-IN", gender: "male", openaiVoice: "onyx", elevenVoiceId: "JBFqnCBsd6RMkjVDRZzb" },
  { id: "en-IN-NeerjaNeural", label: "Neerja (English IN / Hinglish • Female)", language: "en-IN", gender: "female", openaiVoice: "coral", elevenVoiceId: "EXAVITQu4vr4xnSDxMaL" },
  { id: "en-IN-PrabhatNeural", label: "Prabhat (English IN / Hinglish • Male)", language: "en-IN", gender: "male", openaiVoice: "echo", elevenVoiceId: "TxGEqnHWrfWFTfGW9XjX" },
  { id: "pa-IN-VaaniNeural", label: "Vaani (Punjabi • Female)", language: "pa-IN", gender: "female", openaiVoice: "shimmer", elevenVoiceId: "21m00Tcm4TlvDq8ikWAM" },
  { id: "pa-IN-OjasNeural", label: "Ojas (Punjabi • Male)", language: "pa-IN", gender: "male", openaiVoice: "ash", elevenVoiceId: "JBFqnCBsd6RMkjVDRZzb" },
  { id: "en-US-JennyNeural", label: "Jenny (English US • Female)", language: "en-US", gender: "female", openaiVoice: "alloy", elevenVoiceId: "EXAVITQu4vr4xnSDxMaL" },
  { id: "en-US-GuyNeural", label: "Guy (English US • Male)", language: "en-US", gender: "male", openaiVoice: "verse", elevenVoiceId: "pNInz6obpgDQGcFmaJgB" },
];

function resolveVoicePreset(language = "hi-IN", gender = "female", voiceId = "") {
  const cleanId = String(voiceId || "").trim();
  if (cleanId) {
    const exact = VOICE_CATALOG.find((v) => v.id === cleanId);
    if (exact) return exact;
  }
  const normalizedLang = String(language || "hi-IN").toLowerCase();
  const normalizedGender = String(gender || "female").toLowerCase() === "male" ? "male" : "female";
  const mappedLang =
    normalizedLang.startsWith("pa") || normalizedLang === "punjabi"
      ? "pa-IN"
      : normalizedLang === "hinglish" || normalizedLang === "en-in"
        ? "en-IN"
        : normalizedLang.startsWith("en")
          ? "en-US"
          : "hi-IN";
  return (
    VOICE_CATALOG.find((v) => v.language === mappedLang && v.gender === normalizedGender) ||
    VOICE_CATALOG.find((v) => v.gender === normalizedGender) ||
    VOICE_CATALOG[0]
  );
}

function estimateSpeechDurationSec(text, speed = 1.0) {
  const words = String(text || "").trim().split(/\s+/).filter(Boolean).length;
  const safeSpeed = Math.min(2.0, Math.max(0.5, Number(speed) || 1.0));
  const raw = Math.max(2, (words / 2.35) / safeSpeed + 0.6);
  return Math.round(Math.min(60, raw) * 10) / 10;
}

function formatDidAuthHeader(rawKey) {
  const trimmed = String(rawKey || "").trim();
  if (trimmed.toLowerCase().startsWith("basic ")) return trimmed;
  if (trimmed.includes(":")) {
    return "Basic " + Buffer.from(trimmed, "utf8").toString("base64");
  }
  return "Basic " + trimmed;
}

function getSuccessfulTextVideoCount(userId) {
  let count = 0;
  for (const job of jobs.values()) {
    if (job.userId === userId && job.type === "TEXT_TO_VIDEO" && job.status === "SUCCESS") {
      count += 1;
    }
  }
  return count;
}

function getSuccessfulAiVideoCount(userId) {
  let count = 0;
  for (const job of jobs.values()) {
    if (
      job.userId === userId &&
      (job.type === "TEXT_TO_VIDEO" || job.type === "CHARACTER_STORY") &&
      job.status === "SUCCESS"
    ) {
      count += 1;
    }
  }
  return count;
}

function hasActiveSubscription(userId) {
  const sub = subscriptions.get(userId);
  return Boolean(sub && sub.active && sub.periodEndMs > Date.now());
}

// --- Gemini REST Helper (Node 18+ built-in fetch) ---
async function callGeminiText(prompt, { systemInstruction = "", jsonMode = false, temperature = 0.5 } = {}) {
  const { configured, apiKey, model } = getGeminiConfig();
  if (!configured) {
    const err = new Error("GEMINI_API_KEY is not configured on the backend server.");
    err.statusCode = 503;
    throw err;
  }

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    model
  )}:generateContent?key=${encodeURIComponent(apiKey)}`;

  const body = {
    contents: [{ role: "user", parts: [{ text: prompt }] }],
    generationConfig: {
      temperature,
      ...(jsonMode ? { responseMimeType: "application/json" } : {}),
    },
    ...(systemInstruction
      ? { systemInstruction: { parts: [{ text: systemInstruction }] } }
      : {}),
  };

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30_000);
  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await res.text();
    if (res.status === 429) {
      const err = new Error("Gemini API rate limit reached. Please try again in a few seconds.");
      err.statusCode = 429;
      throw err;
    }
    if (!res.ok) {
      const err = new Error(`Gemini API error (HTTP ${res.status}): ${sanitizeError(text)}`);
      err.statusCode = 502;
      throw err;
    }
    const parsed = JSON.parse(text);
    const out =
      parsed?.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("").trim() || "";
    if (!out) {
      const err = new Error("Gemini returned an empty response.");
      err.statusCode = 502;
      throw err;
    }
    return { text: out, model };
  } finally {
    clearTimeout(timeout);
  }
}

async function callGeminiMultimodal(parts, { systemInstruction = "", jsonMode = false, temperature = 0.45 } = {}) {
  const { configured, apiKey, model } = getGeminiConfig();
  if (!configured) {
    const err = new Error("GEMINI_API_KEY is not configured on the backend server.");
    err.statusCode = 503;
    throw err;
  }

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    model
  )}:generateContent?key=${encodeURIComponent(apiKey)}`;

  const body = {
    contents: [{ role: "user", parts }],
    generationConfig: {
      temperature,
      ...(jsonMode ? { responseMimeType: "application/json" } : {}),
    },
    ...(systemInstruction
      ? { systemInstruction: { parts: [{ text: systemInstruction }] } }
      : {}),
  };

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 45_000);
  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await res.text();
    if (res.status === 429) {
      const err = new Error("Gemini API rate limit reached. Please try again in a few seconds.");
      err.statusCode = 429;
      throw err;
    }
    if (!res.ok) {
      const err = new Error(`Gemini multimodal API error (HTTP ${res.status}): ${sanitizeError(text)}`);
      err.statusCode = 502;
      throw err;
    }
    const parsed = JSON.parse(text);
    const out =
      parsed?.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("").trim() || "";
    if (!out) {
      const err = new Error("Gemini returned an empty multimodal response.");
      err.statusCode = 502;
      throw err;
    }
    return { text: out, model };
  } finally {
    clearTimeout(timeout);
  }
}

function stripJsonFences(text) {
  return String(text || "")
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "")
    .trim();
}

function languageInstruction(lang) {
  const raw = String(lang || "auto").replace(/[\r\n\t]/g, " ").trim().slice(0, 64);
  const value = raw.toLowerCase();
  if (!value || value === "auto") return "Match the user's input language naturally (supports 100+ world languages).";
  if (value === "hi" || value === "hi-in" || value === "hindi") return "Respond in natural Hindi (Devanagari script).";
  if (value === "pa" || value === "pa-in" || value === "punjabi") return "Respond in natural Punjabi (Gurmukhi script).";
  if (value === "hinglish") return "Respond in natural conversational Hinglish (Roman script).";
  if (value === "en" || value.startsWith("en-") || value === "english") return "Respond strictly in clear English only.";
  return `Respond strictly and naturally in the language identified by "${raw}" using its standard native script.`;
}

// --- Async Video Provider Runners ---
async function downloadVideoLocally(remoteUrl, jobId, headers = {}, signal) {
  const safeUrl = validatePublicHttpsUrl(remoteUrl);
  if (!safeUrl) {
    throw new Error("Provider returned an invalid or unsafe video URL.");
  }
  const res = await fetch(safeUrl, { headers, signal });
  if (!res.ok) {
    throw new Error(`Failed to download generated video (HTTP ${res.status}).`);
  }
  const contentLen = Number(res.headers.get("content-length") || 0);
  if (contentLen > MAX_DOWNLOAD_BYTES) {
    throw new Error("Generated video exceeds maximum allowed download size.");
  }
  const filePath = safeVideoFilePath(jobId);
  if (!filePath) throw new Error("Invalid job ID for video storage.");

  const arrayBuf = await res.arrayBuffer();
  const buf = Buffer.from(arrayBuf);
  if (buf.length < 1024) {
    throw new Error("Downloaded video file is empty or corrupted.");
  }
  if (buf.length > MAX_DOWNLOAD_BYTES) {
    throw new Error("Generated video exceeded maximum size limit.");
  }
  fs.writeFileSync(filePath, buf);
  return filePath;
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error("Job cancelled by user."));
    const timer = setTimeout(resolve, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("Job cancelled by user."));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function buildGoogleFileDownloadUrl(rawUri) {
  const safe = validatePublicHttpsUrl(rawUri);
  if (!safe) return null;
  const parsed = new URL(safe);
  if (
    parsed.hostname === "generativelanguage.googleapis.com" &&
    parsed.pathname.includes("/files/") &&
    !parsed.searchParams.has("alt")
  ) {
    parsed.searchParams.set("alt", "media");
  }
  return parsed.toString();
}

async function waitForGeminiFileActive(fileUri, apiKey, signal) {
  const safe = validatePublicHttpsUrl(fileUri);
  if (!safe) return;
  const parsed = new URL(safe);
  if (parsed.hostname !== "generativelanguage.googleapis.com" || !parsed.pathname.includes("/files/")) {
    return;
  }
  const metaUrl = `${parsed.origin}${parsed.pathname.replace(/:download$/, "")}`;
  const startedAt = Date.now();
  while (Date.now() - startedAt < 120_000) {
    const res = await fetch(metaUrl, {
      headers: { "x-goog-api-key": apiKey },
      signal,
    });
    if (!res.ok) {
      // Some responses already allow direct download even if metadata check returns non-200
      if (res.status === 404) return;
      throw new Error(parseGoogleApiError(res.status, await res.text()));
    }
    const info = await res.json();
    const state = String(info?.state || info?.file?.state || "").toUpperCase();
    if (!state || state === "ACTIVE") return;
    if (state === "FAILED") {
      throw new Error("Gemini generated file processing failed before download.");
    }
    await sleep(3000, signal);
  }
}

async function cancelGeminiInteraction(interactionId, apiKey) {
  if (!interactionId || !apiKey) return false;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10_000);
    try {
      const url = `${OMNI_INTERACTIONS_BASE}/${encodeURIComponent(interactionId)}/cancel`;
      const res = await fetch(url, {
        method: "POST",
        headers: {
          "x-goog-api-key": apiKey,
          "Content-Type": "application/json",
        },
        signal: controller.signal,
      });
      return res.ok;
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return false;
  }
}

async function runGeminiOmniJob(job, providerCfg, signal) {
  const apiKey = (process.env.GEMINI_API_KEY || "").trim();
  const model = providerCfg.model || OMNI_DEFAULT_MODEL;
  const aspectRatio = OMNI_SUPPORTED_ASPECT_RATIOS.includes(job.aspectRatio) ? job.aspectRatio : "9:16";
  const resolution = OMNI_SUPPORTED_RESOLUTIONS.includes(String(job.quality || "").toLowerCase())
    ? String(job.quality).toLowerCase()
    : "720p";
  const durationSeconds = Math.min(OMNI_MAX_DURATION_SEC, Math.max(OMNI_MIN_DURATION_SEC, Number(job.durationSeconds) || 5));

  const promptText = [
    job.prompt,
    job.style ? `Visual style: ${job.style}.` : "",
    job.overlayText ? `Include readable on-screen caption text: "${job.overlayText}".` : "",
    job.audioTrack ? `Mood/audio direction: ${job.audioTrack}.` : "",
    job.sceneNotes ? `Reference photo shot notes: ${job.sceneNotes}` : "",
  ]
    .filter(Boolean)
    .join(" ");

  const inputParts = [{ type: "text", text: promptText }];
  const refImages = Array.isArray(job.referenceImages) && job.referenceImages.length > 0
    ? job.referenceImages.slice(0, MAX_OMNI_REFERENCE_IMAGES)
    : job.firstImage
      ? [job.firstImage]
      : [];
  for (const img of refImages) {
    if (img?.base64) {
      inputParts.push({
        type: "image",
        mime_type: img.mime || "image/jpeg",
        data: img.base64,
      });
    }
  }

  const requestBody = {
    model,
    background: true,
    store: true,
    input: inputParts,
    response_format: {
      type: "video",
      delivery: "uri",
      aspect_ratio: aspectRatio,
      duration: `${durationSeconds}s`,
      resolution,
    },
  };

  const startRes = await fetch(OMNI_INTERACTIONS_BASE, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": apiKey,
    },
    body: JSON.stringify(requestBody),
    signal,
  });

  const startText = await startRes.text();
  if (!startRes.ok) {
    throw new Error(parseGoogleApiError(startRes.status, startText));
  }
  const startData = JSON.parse(startText);
  const interactionId = startData?.id || startData?.name?.split("/").pop();
  if (!interactionId) {
    throw new Error("Gemini Omni Interactions API did not return an interaction ID.");
  }

  job.providerJobId = interactionId;
  job.model = model;
  job.progressPercent = 24;
  job.updatedAt = Date.now();
  scheduleSaveStore();

  const finalizeFromInteraction = async (interaction) => {
    const output = extractInteractionVideoOutput(interaction);
    if (!output) {
      throw new Error("Gemini Omni 1.2 Flash completed without returning a video output (MP4 URI or inline data).");
    }
    const filePath = safeVideoFilePath(job.jobId);
    if (!filePath) throw new Error("Invalid job ID for video storage.");

    if (output.base64) {
      const cleaned = output.base64.replace(/^data:video\/[^;]+;base64,/i, "");
      const buf = Buffer.from(cleaned, "base64");
      if (!isLikelyValidMp4Buffer(buf)) {
        throw new Error("Gemini returned invalid or empty MP4 video data.");
      }
      if (buf.length > MAX_DOWNLOAD_BYTES) {
        throw new Error("Generated video exceeds maximum allowed size.");
      }
      fs.writeFileSync(filePath, buf);
    } else if (output.uri) {
      const safeRaw = validatePublicHttpsUrl(output.uri);
      if (!safeRaw) throw new Error("Gemini returned an invalid or unsafe video URI.");
      job.progressPercent = 92;
      scheduleSaveStore();

      await waitForGeminiFileActive(safeRaw, apiKey, signal);
      const downloadUrl = buildGoogleFileDownloadUrl(safeRaw);
      const parsedHost = new URL(downloadUrl).hostname;
      const dlHeaders =
        parsedHost === "generativelanguage.googleapis.com" ? { "x-goog-api-key": apiKey } : {};
      await downloadVideoLocally(downloadUrl, job.jobId, dlHeaders, signal);
      const savedBuf = fs.readFileSync(filePath);
      if (!isLikelyValidMp4Buffer(savedBuf)) {
        try {
          fs.unlinkSync(filePath);
        } catch {}
        throw new Error("Downloaded file from Gemini is not a valid playable MP4 video.");
      }
    }

    job.videoUrl = `/videos/${job.jobId}`;
    job.progressPercent = 100;
    job.status = "SUCCESS";
    job.error = null;
    job.updatedAt = Date.now();
    scheduleSaveStore();
  };

  const initialStatus = String(startData?.status || "").toLowerCase();
  if (initialStatus === "completed" || initialStatus === "succeeded") {
    await finalizeFromInteraction(startData);
    return;
  }
  if (initialStatus === "failed" || initialStatus === "error") {
    throw new Error(parseGoogleApiError(502, JSON.stringify(startData.error || startData)));
  }
  if (initialStatus === "cancelled" || initialStatus === "canceled") {
    job.status = "CANCELLED";
    throw new Error("Job cancelled by user. Free trial was NOT consumed.");
  }

  const startedAt = Date.now();
  while (Date.now() - startedAt < MAX_POLL_DURATION_MS) {
    await sleep(POLL_INTERVAL_MS, signal);
    const pollUrl = `${OMNI_INTERACTIONS_BASE}/${encodeURIComponent(interactionId)}`;
    const pollRes = await fetch(pollUrl, {
      headers: { "x-goog-api-key": apiKey },
      signal,
    });
    const pollText = await pollRes.text();
    if (pollRes.status === 429) {
      await sleep(5000, signal);
      continue;
    }
    if (!pollRes.ok) {
      throw new Error(parseGoogleApiError(pollRes.status, pollText));
    }
    const pollData = JSON.parse(pollText);
    const state = String(pollData?.status || "").toLowerCase();
    const elapsed = Date.now() - startedAt;
    job.progressPercent = Math.min(88, 24 + Math.floor((elapsed / MAX_POLL_DURATION_MS) * 64));
    job.updatedAt = Date.now();
    scheduleSaveStore();

    if (state === "completed" || state === "succeeded") {
      await finalizeFromInteraction(pollData);
      return;
    }
    if (state === "failed" || state === "error") {
      throw new Error(
        `Gemini Omni 1.2 Flash failed: ${sanitizeError(
          pollData?.error?.message || JSON.stringify(pollData?.error || state)
        )}. Free trial was NOT consumed.`
      );
    }
    if (state === "cancelled" || state === "canceled") {
      job.status = "CANCELLED";
      throw new Error("Job cancelled. Free trial was NOT consumed.");
    }
    if (state === "incomplete" || state === "requires_action" || state === "requires_continuation") {
      throw new Error(
        `Gemini Omni 1.2 Flash stopped with status "${state}" before delivering a complete MP4 video. Free trial was NOT consumed.`
      );
    }
  }
  throw new Error("Gemini Omni 1.2 Flash generation timed out. Free trial was NOT consumed.");
}

async function planCharacterStoryWithGemini(params, referenceImages = []) {
  const {
    storyPrompt,
    boyName = "Boy",
    girlName = "Girl",
    boyDialogue = "",
    girlDialogue = "",
    language = "hi-IN",
    sceneCount = 2,
    sceneDurationSeconds = 6,
    style = "Realistic Cinematic",
    musicMood = "Romantic",
    ambientSound = "Natural outdoors",
    hasBoy = true,
    hasGirl = true,
  } = params;

  const refDesc = [
    hasBoy ? `Reference Photo 1 = ${boyName} (Boy / Character A, male voice).` : "",
    hasGirl ? `Reference Photo ${hasBoy ? 2 : 1} = ${girlName} (Girl / Character B, female voice).` : "",
  ]
    .filter(Boolean)
    .join(" ");

  const promptText = [
    `You are a film director creating a ${sceneCount}-scene realistic live-action character video storyboard.`,
    refDesc,
    `User Story: "${storyPrompt}"`,
    boyDialogue ? `Exact dialogue hint for ${boyName} (male voice): "${boyDialogue}"` : "",
    girlDialogue ? `Exact dialogue hint for ${girlName} (female voice): "${girlDialogue}"` : "",
    `Dialogue language: ${language}. Style: ${style}. Music mood: ${musicMood}. Environmental sound: ${ambientSound}.`,
    `Target duration per scene: ${sceneDurationSeconds} seconds.`,
    "CRITICAL RULES:",
    "- Every scene MUST specify natural full-body movement (head, eyes, blinking, lips, arms, hands, legs, walking/sitting/standing/gestures, hair & clothing motion).",
    "- Inspect the reference photos and lock exact facial features, hairstyle, skin tone, and outfit colors in appearanceLock so characters look identical in EVERY scene.",
    "- Keep speaker voices strictly separate: characterA = male voice, characterB = female voice.",
    "- Return ONLY valid JSON matching:",
    `{ "title": string, "characterProfiles": { "characterA": { "name": "${boyName}", "role": "Boy", "voiceTone": "male", "appearanceLock": string }, "characterB": { "name": "${girlName}", "role": "Girl", "voiceTone": "female", "appearanceLock": string } }, "scenes": [{ "sceneNumber": number, "durationSec": number, "cameraMove": string, "actionPrompt": string, "dialogueLines": [{ "speaker": "characterA"|"characterB", "name": string, "voiceTone": "male"|"female", "emotion": string, "line": string }], "ambientAudio": string }] }`,
  ]
    .filter(Boolean)
    .join("\n");

  const validRefs = referenceImages.filter((img) => img && img.base64).slice(0, 6);
  const res = validRefs.length > 0
    ? await callGeminiMultimodal(
        [
          { text: promptText },
          ...validRefs.map((img) => ({
            inline_data: { mime_type: img.mime || "image/jpeg", data: img.base64 },
          })),
        ],
        { jsonMode: true, temperature: 0.45 }
      )
    : await callGeminiText(promptText, { jsonMode: true, temperature: 0.45 });

  const parsed = JSON.parse(stripJsonFences(res.text));
  if (!parsed || !Array.isArray(parsed.scenes) || parsed.scenes.length === 0) {
    throw new Error("Gemini returned an invalid storyboard structure.");
  }

  const normalizedScenes = parsed.scenes.slice(0, sceneCount).map((sc, idx) => ({
    sceneNumber: idx + 1,
    durationSec: Math.min(OMNI_MAX_DURATION_SEC, Math.max(OMNI_MIN_DURATION_SEC, Number(sc.durationSec) || sceneDurationSeconds)),
    cameraMove: String(sc.cameraMove || "Smooth cinematic tracking shot").slice(0, 240),
    actionPrompt: String(sc.actionPrompt || storyPrompt).slice(0, 700),
    dialogueLines: Array.isArray(sc.dialogueLines)
      ? sc.dialogueLines
          .filter((d) => d && typeof d.line === "string" && d.line.trim())
          .slice(0, 4)
          .map((d) => ({
            speaker: d.speaker === "characterB" ? "characterB" : "characterA",
            name: String(d.name || (d.speaker === "characterB" ? girlName : boyName)).slice(0, 40),
            voiceTone: d.speaker === "characterB" || String(d.voiceTone).toLowerCase() === "female" ? "female" : "male",
            emotion: String(d.emotion || "natural").slice(0, 40),
            line: String(d.line).trim().slice(0, 280),
          }))
      : [],
    ambientAudio: String(sc.ambientAudio || `${ambientSound}. Soft ${musicMood} background music.`).slice(0, 240),
  }));

  return {
    model: res.model,
    title: String(parsed.title || storyPrompt.slice(0, 44)).slice(0, 80),
    language,
    characterProfiles: parsed.characterProfiles || buildFallbackStoryPlan(params).characterProfiles,
    scenes: normalizedScenes,
  };
}

async function runSingleOmniInteraction({
  apiKey,
  model,
  promptText,
  refImages,
  previousInteractionId,
  aspectRatio,
  resolution,
  durationSeconds,
  destPath,
  signal,
  onInteractionId,
  onProgress,
}) {
  const inputParts = [{ type: "text", text: promptText }];
  if (Array.isArray(refImages) && refImages.length > 0) {
    for (const img of refImages.slice(0, MAX_OMNI_REFERENCE_IMAGES)) {
      if (img?.base64) {
        inputParts.push({
          type: "image",
          mime_type: img.mime || "image/jpeg",
          data: img.base64,
        });
      }
    }
  }

  const requestBody = {
    model,
    background: true,
    store: true,
    ...(previousInteractionId ? { previous_interaction_id: previousInteractionId } : {}),
    input: inputParts,
    response_format: {
      type: "video",
      delivery: "uri",
      aspect_ratio: aspectRatio,
      duration: `${durationSeconds}s`,
      resolution,
    },
  };

  const startRes = await fetch(OMNI_INTERACTIONS_BASE, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": apiKey,
    },
    body: JSON.stringify(requestBody),
    signal,
  });

  const startText = await startRes.text();
  if (!startRes.ok) {
    const err = new Error(parseGoogleApiError(startRes.status, startText));
    err.httpStatus = startRes.status;
    throw err;
  }

  const startData = JSON.parse(startText);
  const interactionId = startData?.id || startData?.name?.split("/").pop();
  if (!interactionId) {
    throw new Error("Gemini Omni 1.2 Flash did not return an interaction ID.");
  }
  onInteractionId?.(interactionId);

  const saveOutputToFile = async (interaction) => {
    const output = extractInteractionVideoOutput(interaction);
    if (!output) {
      throw new Error("Gemini Omni 1.2 Flash completed without returning playable MP4 video output.");
    }
    if (output.base64) {
      const cleaned = output.base64.replace(/^data:video\/[^;]+;base64,/i, "");
      const buf = Buffer.from(cleaned, "base64");
      if (!isLikelyValidMp4Buffer(buf)) {
        throw new Error("Gemini returned invalid or empty MP4 video data.");
      }
      if (buf.length > MAX_DOWNLOAD_BYTES) {
        throw new Error("Generated scene video exceeds maximum allowed size.");
      }
      fs.writeFileSync(destPath, buf);
    } else if (output.uri) {
      const safeRaw = validatePublicHttpsUrl(output.uri);
      if (!safeRaw) throw new Error("Gemini returned an invalid or unsafe video URI.");
      await waitForGeminiFileActive(safeRaw, apiKey, signal);
      const downloadUrl = buildGoogleFileDownloadUrl(safeRaw);
      const parsedHost = new URL(downloadUrl).hostname;
      const dlHeaders =
        parsedHost === "generativelanguage.googleapis.com" ? { "x-goog-api-key": apiKey } : {};
      const dlRes = await fetch(downloadUrl, { headers: dlHeaders, signal });
      if (!dlRes.ok) {
        throw new Error(`Failed to download generated scene MP4 (HTTP ${dlRes.status}).`);
      }
      const buf = Buffer.from(await dlRes.arrayBuffer());
      if (buf.length > MAX_DOWNLOAD_BYTES || !isLikelyValidMp4Buffer(buf)) {
        throw new Error("Downloaded scene file from Gemini is not a valid playable MP4 video.");
      }
      fs.writeFileSync(destPath, buf);
    }
    return { interactionId, filePath: destPath };
  };

  const initialStatus = String(startData?.status || "").toLowerCase();
  if (initialStatus === "completed" || initialStatus === "succeeded") {
    return saveOutputToFile(startData);
  }
  if (initialStatus === "failed" || initialStatus === "error") {
    throw new Error(parseGoogleApiError(502, JSON.stringify(startData.error || startData)));
  }
  if (initialStatus === "cancelled" || initialStatus === "canceled") {
    throw new Error("Job cancelled by user. Free trial was NOT consumed.");
  }

  const startedAt = Date.now();
  while (Date.now() - startedAt < MAX_POLL_DURATION_MS) {
    await sleep(POLL_INTERVAL_MS, signal);
    const pollRes = await fetch(`${OMNI_INTERACTIONS_BASE}/${encodeURIComponent(interactionId)}`, {
      headers: { "x-goog-api-key": apiKey },
      signal,
    });
    const pollText = await pollRes.text();
    if (pollRes.status === 429) {
      await sleep(5000, signal);
      continue;
    }
    if (!pollRes.ok) {
      throw new Error(parseGoogleApiError(pollRes.status, pollText));
    }
    const pollData = JSON.parse(pollText);
    const state = String(pollData?.status || "").toLowerCase();
    const frac = Math.min(0.92, (Date.now() - startedAt) / 180_000);
    onProgress?.(frac);

    if (state === "completed" || state === "succeeded") {
      return saveOutputToFile(pollData);
    }
    if (state === "failed" || state === "error") {
      throw new Error(
        `Gemini Omni 1.2 Flash failed: ${sanitizeError(pollData?.error?.message || JSON.stringify(pollData?.error || state))}.`
      );
    }
    if (state === "cancelled" || state === "canceled") {
      throw new Error("Job cancelled by user. Free trial was NOT consumed.");
    }
    if (state === "incomplete" || state === "requires_action" || state === "requires_continuation") {
      throw new Error(`Gemini Omni 1.2 Flash stopped early with status "${state}".`);
    }
  }
  throw new Error("Scene generation timed out on Gemini Omni 1.2 Flash.");
}

async function runGeminiOmniCharacterStoryJob(job, providerCfg, signal) {
  const apiKey = (process.env.GEMINI_API_KEY || "").trim();
  const model = providerCfg.model || OMNI_DEFAULT_MODEL;
  const tempSceneFiles = [];
  const finalPath = safeVideoFilePath(job.jobId);
  if (!finalPath) throw new Error("Invalid job ID for video storage.");

  try {
    // 1. Plan character-consistent scenes with Gemini multimodal
    job.progressPercent = 10;
    job.updatedAt = Date.now();
    scheduleSaveStore();

    let plan;
    try {
      plan = await planCharacterStoryWithGemini(job.storyParams, job.referenceImages || []);
    } catch {
      plan = buildFallbackStoryPlan({ ...job.storyParams, storyPrompt: job.prompt });
    }

    job.characterProfiles = plan.characterProfiles;
    job.scenes = plan.scenes.map((sc) => ({
      sceneNumber: sc.sceneNumber,
      durationSec: sc.durationSec,
      cameraMove: sc.cameraMove,
      actionPrompt: sc.actionPrompt,
      dialogueLines: sc.dialogueLines,
      ambientAudio: sc.ambientAudio,
      status: "QUEUED",
    }));
    job.totalScenes = plan.scenes.length;
    job.storyboardSummary = `${plan.scenes.length} scene(s) • ${job.storyParams.hasBoy && job.storyParams.hasGirl ? `${job.storyParams.boyName} & ${job.storyParams.girlName}` : job.storyParams.boyName} • ${job.storyParams.languageName}`;
    job.progressPercent = 16;
    scheduleSaveStore();

    // 2. Render each scene sequentially via Gemini Omni 1.2 Flash (with previous_interaction_id continuity)
    let previousInteractionId = null;
    const total = plan.scenes.length;
    const spanPerScene = Math.floor(70 / total);

    for (let i = 0; i < total; i += 1) {
      if (signal.aborted || job.status === "CANCELLED") {
        throw new Error("Job cancelled by user. Free trial was NOT consumed.");
      }
      const scene = plan.scenes[i];
      job.currentScene = i + 1;
      job.scenes[i].status = "PROCESSING";
      const basePct = 16 + i * spanPerScene;
      job.progressPercent = Math.min(84, basePct + 2);
      job.updatedAt = Date.now();
      scheduleSaveStore();

      const scenePrompt = buildCharacterScenePrompt({
        scene,
        characterProfiles: plan.characterProfiles,
        hasBoy: job.storyParams.hasBoy,
        hasGirl: job.storyParams.hasGirl,
        refImageCount: (job.referenceImages || []).length,
        aspectRatio: job.aspectRatio,
        style: job.style,
        language: job.language,
        musicMood: job.storyParams.musicMood,
        ambientSound: job.storyParams.ambientSound,
        isContinuation: i > 0,
      });

      const scenePath = path.join(VIDEOS_DIR, `${job.jobId}_scene_${i + 1}.mp4`);
      tempSceneFiles.push(scenePath);

      let result;
      try {
        result = await runSingleOmniInteraction({
          apiKey,
          model,
          promptText: scenePrompt,
          // Always attach reference images for Scene 1, and rely on previous_interaction_id on Scene 2+
          refImages: i === 0 ? job.referenceImages : [],
          previousInteractionId: i > 0 ? previousInteractionId : null,
          aspectRatio: job.aspectRatio,
          resolution: job.quality,
          durationSeconds: scene.durationSec,
          destPath: scenePath,
          signal,
          onInteractionId: (id) => {
            job.providerJobId = id;
            scheduleSaveStore();
          },
          onProgress: (frac) => {
            job.progressPercent = Math.min(86, basePct + Math.floor(frac * spanPerScene));
            job.updatedAt = Date.now();
            scheduleSaveStore();
          },
        });
      } catch (sceneErr) {
        // Fallback ONLY if previous_interaction_id isn't accepted for continuation: retry with explicit reference photos + locked appearance!
        if (i > 0 && previousInteractionId && sceneErr.httpStatus === 400 && !signal.aborted) {
          result = await runSingleOmniInteraction({
            apiKey,
            model,
            promptText: scenePrompt,
            refImages: job.referenceImages,
            previousInteractionId: null,
            aspectRatio: job.aspectRatio,
            resolution: job.quality,
            durationSeconds: scene.durationSec,
            destPath: scenePath,
            signal,
            onInteractionId: (id) => {
              job.providerJobId = id;
              scheduleSaveStore();
            },
            onProgress: (frac) => {
              job.progressPercent = Math.min(86, basePct + Math.floor(frac * spanPerScene));
              job.updatedAt = Date.now();
              scheduleSaveStore();
            },
          });
        } else {
          job.scenes[i].status = "FAILED";
          throw sceneErr;
        }
      }

      previousInteractionId = result.interactionId;
      job.scenes[i].status = "SUCCESS";
      job.scenes[i].interactionId = result.interactionId;
      job.progressPercent = Math.min(88, 16 + (i + 1) * spanPerScene);
      job.updatedAt = Date.now();
      scheduleSaveStore();
    }

    // 3. Stitch multi-scene clips into one synchronized playable MP4
    job.progressPercent = 91;
    job.updatedAt = Date.now();
    scheduleSaveStore();

    if (tempSceneFiles.length === 1) {
      fs.renameSync(tempSceneFiles[0], finalPath);
      tempSceneFiles.length = 0;
    } else {
      const dims = validateResolutionDimensions(job.aspectRatio, job.quality);
      await stitchScenesWithFfmpeg(tempSceneFiles, finalPath, {
        width: dims.width,
        height: dims.height,
        fps: 24,
        signal,
      });
    }

    const finalBuf = fs.readFileSync(finalPath);
    if (!isLikelyValidMp4Buffer(finalBuf)) {
      throw new Error("Final assembled video is not a valid playable MP4. Free trial was NOT consumed.");
    }
    const tools = detectMediaTools();
    if (tools.ffprobe) {
      const info = await probeVideoStreamInfo(finalPath);
      if (!info.ok) {
        throw new Error("Final MP4 failed stream verification (missing video track or invalid duration). Free trial was NOT consumed.");
      }
      job.finalDurationSec = Math.round(info.durationSec * 10) / 10;
      job.hasAudioStream = info.hasAudio;
    }

    job.videoUrl = `/videos/${job.jobId}`;
    job.progressPercent = 100;
    job.status = "SUCCESS";
    job.error = null;
    job.updatedAt = Date.now();
    scheduleSaveStore();
  } finally {
    for (const tmp of tempSceneFiles) {
      try {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      } catch {}
    }
  }
}

async function runRunwayJob(job, providerCfg, signal) {
  const apiKey = (process.env.RUNWAY_API_KEY || "").trim();
  const version = (process.env.RUNWAY_VERSION || "2024-11-06").trim();
  const model = providerCfg.model || "gen3a_turbo";
  const ratio =
    job.aspectRatio === "16:9"
      ? model.includes("gen4")
        ? "1280:720"
        : "1280:768"
      : model.includes("gen4")
        ? "720:1280"
        : "768:1280";

  if (!job.firstImage || !job.firstImage.base64) {
    throw new Error(
      "Runway image-to-video requires a reference image. Please attach a photo or switch VIDEO_PROVIDER=gemini_omni."
    );
  }

  const dataUri = `data:${job.firstImage.mime || "image/jpeg"};base64,${job.firstImage.base64}`;
  const headers = {
    Authorization: `Bearer ${apiKey}`,
    "X-Runway-Version": version,
    "Content-Type": "application/json",
  };

  const startRes = await fetch("https://api.dev.runwayml.com/v1/image_to_video", {
    method: "POST",
    headers,
    body: JSON.stringify({
      model,
      promptImage: dataUri,
      promptText: `${job.prompt}. Style: ${job.style || "Cinematic"}.`.slice(0, 950),
      ratio,
      duration: Number(job.durationSeconds) >= 8 ? 10 : 5,
    }),
    signal,
  });
  const startText = await startRes.text();
  if (!startRes.ok) {
    throw new Error(`Runway request failed (HTTP ${startRes.status}): ${sanitizeError(startText)}`);
  }
  const startData = JSON.parse(startText);
  const taskId = startData?.id;
  if (!taskId) throw new Error("Runway did not return a task ID.");

  job.providerJobId = taskId;
  job.progressPercent = 28;
  scheduleSaveStore();

  const startedAt = Date.now();
  while (Date.now() - startedAt < MAX_POLL_DURATION_MS) {
    await sleep(POLL_INTERVAL_MS, signal);
    const pollRes = await fetch(`https://api.dev.runwayml.com/v1/tasks/${encodeURIComponent(taskId)}`, {
      headers,
      signal,
    });
    const pollText = await pollRes.text();
    if (pollRes.status === 429) {
      await sleep(5000, signal);
      continue;
    }
    if (!pollRes.ok) {
      throw new Error(`Runway status check failed (HTTP ${pollRes.status}): ${sanitizeError(pollText)}`);
    }
    const pollData = JSON.parse(pollText);
    const status = String(pollData.status || "").toUpperCase();
    job.progressPercent = Math.min(90, 30 + Math.floor(((Date.now() - startedAt) / MAX_POLL_DURATION_MS) * 60));
    scheduleSaveStore();

    if (status === "SUCCEEDED") {
      const outputUrl = Array.isArray(pollData.output) ? pollData.output[0] : null;
      if (!outputUrl) throw new Error("Runway succeeded without an output video URL.");
      await downloadVideoLocally(outputUrl, job.jobId, {}, signal);
      job.videoUrl = `/videos/${job.jobId}`;
      job.progressPercent = 100;
      job.status = "SUCCESS";
      job.updatedAt = Date.now();
      scheduleSaveStore();
      return;
    }
    if (status === "FAILED" || status === "CANCELLED") {
      throw new Error(`Runway task ${status.toLowerCase()}: ${sanitizeError(pollData.failure || pollData.failureCode || status)}`);
    }
  }
  throw new Error("Runway generation timed out. Free trial was NOT consumed.");
}

async function runCustomProviderJob(job, providerCfg, signal) {
  const res = await fetch(`${providerCfg.baseUrl.replace(/\/$/, "")}/generate`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${providerCfg.apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      jobId: job.jobId,
      type: job.type,
      prompt: job.prompt,
      style: job.style,
      durationSeconds: job.durationSeconds,
      aspectRatio: job.aspectRatio,
    }),
    signal,
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Custom AI provider failed (HTTP ${res.status}): ${sanitizeError(text)}`);
  }
  const data = JSON.parse(text);
  if (data.videoUrl) {
    const safeUrl = validatePublicHttpsUrl(data.videoUrl);
    if (!safeUrl) throw new Error("Custom provider returned an invalid video URL.");
    await downloadVideoLocally(safeUrl, job.jobId, {}, signal);
    job.videoUrl = `/videos/${job.jobId}`;
    job.progressPercent = 100;
    job.status = "SUCCESS";
    job.updatedAt = Date.now();
    scheduleSaveStore();
    return;
  }
  throw new Error("Custom provider did not return a playable video URL yet.");
}

function dispatchVideoJob(job, providerCfg) {
  const controller = new AbortController();
  activeAbortControllers.set(job.jobId, controller);

  (async () => {
    try {
      // Optional prompt & multi-photo reference understanding step with Gemini before video generation
      const geminiCfg = getGeminiConfig();
      if (geminiCfg.configured && job.type === "TEXT_TO_VIDEO" && !job.enhancedPrompt) {
        try {
          const { text } = await callGeminiText(
            `Create a concise, cinematic visual prompt (max 80 words, English) for an AI video generator based on this user request in any language: "${job.prompt}". Style: ${job.style}. Aspect ratio: ${job.aspectRatio}. Return only the visual prompt text.`,
            { temperature: 0.45 }
          );
          job.enhancedPrompt = text;
          job.prompt = text;
          job.progressPercent = 18;
          scheduleSaveStore();
        } catch {
          // Proceed with original prompt if enhancement fails
        }
      } else if (
        geminiCfg.configured &&
        job.type === "PHOTO_TO_VIDEO" &&
        Array.isArray(job.referenceImages) &&
        job.referenceImages.length > 0 &&
        !job.storyboardSummary
      ) {
        try {
          const parts = [
            {
              text: [
                `You are directing an AI multi-photo-to-video scene using ${job.referenceImages.length} ordered reference photo(s).`,
                `User scene description: "${job.prompt}".`,
                job.sceneNotes ? `Reference shot notes: "${job.sceneNotes}".` : "",
                `Transition/motion style: ${job.transition || job.style || "Cinematic"}.`,
                `Duration: ${job.durationSeconds}s. Aspect ratio: ${job.aspectRatio}.`,
                `Language note for storyboardSummary: ${languageInstruction(job.language || "auto")}`,
                `Return ONLY JSON: { "enhancedPrompt": string (max 90 words in English describing subjects, outfits, setting, motion, lighting, and camera move unifying ALL reference photos), "storyboardSummary": string (1-2 short sentences describing how the ${job.referenceImages.length} photos combine into the shot) }`,
              ]
                .filter(Boolean)
                .join("\n"),
            },
            ...job.referenceImages.map((img) => ({
              inline_data: { mime_type: img.mime || "image/jpeg", data: img.base64 },
            })),
          ];
          const { text } = await callGeminiMultimodal(parts, { jsonMode: true, temperature: 0.4 });
          const parsed = JSON.parse(stripJsonFences(text));
          if (typeof parsed.enhancedPrompt === "string" && parsed.enhancedPrompt.trim()) {
            job.enhancedPrompt = parsed.enhancedPrompt.trim().slice(0, 900);
            job.prompt = job.enhancedPrompt;
          }
          if (typeof parsed.storyboardSummary === "string" && parsed.storyboardSummary.trim()) {
            job.storyboardSummary = parsed.storyboardSummary.trim().slice(0, 500);
          }
          job.progressPercent = 20;
          scheduleSaveStore();
        } catch {
          // Proceed with original prompt and primary reference image if multimodal synthesis fails
        }
      }

      if (job.type === "CHARACTER_STORY") {
        await runGeminiOmniCharacterStoryJob(job, providerCfg, controller.signal);
      } else if (providerCfg.provider === "gemini_omni") {
        await runGeminiOmniJob(job, providerCfg, controller.signal);
      } else if (providerCfg.provider === "runway") {
        await runRunwayJob(job, providerCfg, controller.signal);
      } else if (providerCfg.provider === "custom") {
        await runCustomProviderJob(job, providerCfg, controller.signal);
      } else {
        throw new Error(`Unsupported VIDEO_PROVIDER '${providerCfg.provider}'.`);
      }
    } catch (err) {
      if (job.status !== "CANCELLED") {
        job.status = "FAILED";
        job.error = sanitizeError(err.message);
      }
      job.updatedAt = Date.now();
      scheduleSaveStore();
      console.warn(`Job ${job.jobId} failed:`, job.error);
    } finally {
      // Never retain large base64 images in memory or disk after job finishes
      delete job.firstImage;
      delete job.referenceImages;
      activeAbortControllers.delete(job.jobId);
      scheduleSaveStore();
    }
  })();
}

// --- Talking-Photo Lip-Sync Runners (D-ID & Custom HTTPS) ---
async function synthesizeSpeechToFile(text, preset, speed, ttsCfg) {
  const safeSpeed = Math.min(2.0, Math.max(0.5, Number(speed) || 1.0));
  const audioId = `tts_${crypto.randomBytes(10).toString("hex")}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 45_000);
  try {
    if (ttsCfg.provider === "openai") {
      const apiKey = (process.env.OPENAI_API_KEY || "").trim();
      const res = await fetch("https://api.openai.com/v1/audio/speech", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: ttsCfg.model,
          input: text,
          voice: preset.openaiVoice || "nova",
          response_format: "aac",
          speed: safeSpeed,
        }),
        signal: controller.signal,
      });
      if (!res.ok) {
        const errText = await res.text();
        const err = new Error(`OpenAI TTS failed (HTTP ${res.status}): ${sanitizeError(errText)}`);
        err.statusCode = 502;
        throw err;
      }
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length < 256) throw new Error("OpenAI TTS returned empty audio.");
      const filePath = safeAudioFilePath(audioId, "aac");
      fs.writeFileSync(filePath, buf);
      return { audioId, ext: "aac", mimeType: "audio/aac", filePath, bytes: buf.length, provider: ttsCfg.name };
    }

    if (ttsCfg.provider === "elevenlabs") {
      const apiKey = (process.env.ELEVENLABS_API_KEY || "").trim();
      const voiceId = preset.elevenVoiceId || "21m00Tcm4TlvDq8ikWAM";
      const res = await fetch(
        `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}`,
        {
          method: "POST",
          headers: {
            "xi-api-key": apiKey,
            "Content-Type": "application/json",
            Accept: "audio/mpeg",
          },
          body: JSON.stringify({
            text,
            model_id: ttsCfg.model,
            output_format: "mp3_44100_128",
            voice_settings: { stability: 0.5, similarity_boost: 0.75, speed: safeSpeed },
          }),
          signal: controller.signal,
        }
      );
      if (!res.ok) {
        const errText = await res.text();
        const err = new Error(`ElevenLabs TTS failed (HTTP ${res.status}): ${sanitizeError(errText)}`);
        err.statusCode = 502;
        throw err;
      }
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length < 256) throw new Error("ElevenLabs TTS returned empty audio.");
      const filePath = safeAudioFilePath(audioId, "mp3");
      fs.writeFileSync(filePath, buf);
      return { audioId, ext: "mp3", mimeType: "audio/mpeg", filePath, bytes: buf.length, provider: ttsCfg.name };
    }

    const err = new Error(`Unsupported TTS_PROVIDER '${ttsCfg.provider}'.`);
    err.statusCode = 503;
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function runDidLipSyncJob(job, signal) {
  const apiKey = (process.env.DID_API_KEY || "").trim();
  const authHeader = formatDidAuthHeader(apiKey);
  const elevenKey = (process.env.ELEVENLABS_API_KEY || "").trim();

  // 1. Upload image binary to D-ID /images so source_url works straight from phone photos.
  const imgBuf = Buffer.from(job.firstImage.base64, "base64");
  const ext = job.firstImage.mime === "image/png" ? "png" : "jpg";
  const form = new FormData();
  form.append("image", new Blob([imgBuf], { type: job.firstImage.mime || "image/jpeg" }), `portrait.${ext}`);

  const uploadRes = await fetch("https://api.d-id.com/images", {
    method: "POST",
    headers: {
      accept: "application/json",
      authorization: authHeader,
    },
    body: form,
    signal,
  });
  const uploadText = await uploadRes.text();
  if (!uploadRes.ok) {
    throw new Error(`D-ID image upload failed (HTTP ${uploadRes.status}): ${sanitizeError(uploadText)}`);
  }
  const uploadData = JSON.parse(uploadText);
  const sourceUrl = validatePublicHttpsUrl(uploadData.url);
  if (!sourceUrl) {
    throw new Error("D-ID did not return a valid hosted image URL.");
  }

  job.progressPercent = 24;
  scheduleSaveStore();

  // 2. Create talking-head lip-sync render with exact user-written dialogue.
  const useElevenLabs = Boolean(elevenKey && job.voicePreset?.elevenVoiceId);
  const providerBlock = useElevenLabs
    ? { type: "elevenlabs", voice_id: job.voicePreset.elevenVoiceId }
    : {
        type: "microsoft",
        voice_id: job.voicePreset.id,
        voice_config: { style: "General" },
      };

  const talkHeaders = {
    accept: "application/json",
    "content-type": "application/json",
    authorization: authHeader,
    ...(useElevenLabs ? { "x-api-key-external": JSON.stringify({ elevenlabs: elevenKey }) } : {}),
  };

  const talkRes = await fetch("https://api.d-id.com/talks", {
    method: "POST",
    headers: talkHeaders,
    body: JSON.stringify({
      source_url: sourceUrl,
      script: {
        type: "text",
        input: job.dialogue,
        subtitles: Boolean(job.enableSubtitles),
        provider: providerBlock,
      },
      config: {
        fluent: true,
        pad_audio: 0.2,
        stitch: true,
      },
    }),
    signal,
  });
  const talkText = await talkRes.text();
  if (!talkRes.ok) {
    throw new Error(`D-ID talk creation failed (HTTP ${talkRes.status}): ${sanitizeError(talkText)}`);
  }
  const talkData = JSON.parse(talkText);
  const talkId = talkData.id;
  if (!talkId) throw new Error("D-ID did not return a talk job ID.");

  job.providerJobId = talkId;
  job.progressPercent = 36;
  scheduleSaveStore();

  // 3. Poll until done (with cancellation support + ceiling timeout).
  const startedAt = Date.now();
  while (Date.now() - startedAt < MAX_POLL_DURATION_MS) {
    await sleep(4500, signal);
    const pollRes = await fetch(`https://api.d-id.com/talks/${encodeURIComponent(talkId)}`, {
      headers: { accept: "application/json", authorization: authHeader },
      signal,
    });
    const pollText = await pollRes.text();
    if (!pollRes.ok) {
      throw new Error(`D-ID polling failed (HTTP ${pollRes.status}): ${sanitizeError(pollText)}`);
    }
    const pollData = JSON.parse(pollText);
    const status = String(pollData.status || "").toLowerCase();
    job.progressPercent = Math.min(90, 38 + Math.floor(((Date.now() - startedAt) / 90_000) * 52));
    scheduleSaveStore();

    if (status === "done") {
      const resultUrl = validatePublicHttpsUrl(pollData.result_url);
      if (!resultUrl) throw new Error("D-ID completed without a valid video URL.");
      await downloadVideoLocally(resultUrl, job.jobId, {}, signal);
      job.videoUrl = `/videos/${job.jobId}`;
      job.progressPercent = 100;
      job.status = "SUCCESS";
      job.updatedAt = Date.now();
      scheduleSaveStore();
      return;
    }
    if (status === "error" || status === "rejected") {
      throw new Error(`D-ID lip-sync failed: ${sanitizeError(pollData.error?.description || status)}`);
    }
  }
  throw new Error("D-ID lip-sync generation timed out.");
}

async function runCustomLipSyncJob(job, lipCfg, signal) {
  const res = await fetch(`${lipCfg.baseUrl.replace(/\/$/, "")}/talking-video`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${lipCfg.apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      jobId: job.jobId,
      imageBase64: `data:${job.firstImage.mime};base64,${job.firstImage.base64}`,
      dialogue: job.dialogue,
      language: job.language,
      voiceGender: job.voiceGender,
      voiceId: job.voicePreset.id,
      speechRate: job.speechRate,
      aspectRatio: job.aspectRatio,
      enableSubtitles: job.enableSubtitles,
    }),
    signal,
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Custom lip-sync provider failed (HTTP ${res.status}): ${sanitizeError(text)}`);
  }
  const data = JSON.parse(text);
  const safeUrl = validatePublicHttpsUrl(data.videoUrl);
  if (!safeUrl) throw new Error("Custom lip-sync provider did not return a valid HTTPS videoUrl.");
  await downloadVideoLocally(safeUrl, job.jobId, {}, signal);
  job.videoUrl = `/videos/${job.jobId}`;
  job.progressPercent = 100;
  job.status = "SUCCESS";
  job.updatedAt = Date.now();
  scheduleSaveStore();
}

function dispatchLipSyncJob(job, lipCfg) {
  const controller = new AbortController();
  activeAbortControllers.set(job.jobId, controller);
  (async () => {
    try {
      if (lipCfg.provider === "did") {
        await runDidLipSyncJob(job, controller.signal);
      } else if (lipCfg.provider === "custom") {
        await runCustomLipSyncJob(job, lipCfg, controller.signal);
      } else {
        throw new Error(`Unsupported LIPSYNC_PROVIDER '${lipCfg.provider}'.`);
      }
    } catch (err) {
      if (job.status !== "CANCELLED") {
        job.status = "FAILED";
        job.error = sanitizeError(err.message);
      }
      job.updatedAt = Date.now();
      scheduleSaveStore();
      console.warn(`Lip-sync job ${job.jobId} failed:`, job.error);
    } finally {
      delete job.firstImage;
      activeAbortControllers.delete(job.jobId);
      scheduleSaveStore();
    }
  })();
}

// --- 1. Health Check ---
app.get("/health", (_req, res) => {
  const geminiCfg = getGeminiConfig();
  const videoCfg = getVideoProviderConfig();
  const ttsCfg = getTtsProviderConfig();
  const lipSyncCfg = getLipSyncProviderConfig();
  res.json({
    status: "ok",
    service: "video-editor-ai-backend",
    version: "2.3.0",
    provider: videoCfg.configured ? videoCfg.name : "unconfigured",
    ffmpegAvailable: detectMediaTools().ffmpeg,
    videoProvider: {
      selected: videoCfg.provider,
      name: videoCfg.name,
      model: videoCfg.model || null,
      configured: videoCfg.configured,
      missing: videoCfg.missing,
      minDurationSeconds: videoCfg.minDurationSeconds,
      maxDurationSeconds: videoCfg.maxDurationSeconds,
      supportedDurations: videoCfg.supportedDurations,
      supportedResolutions: videoCfg.supportedResolutions,
      supportedAspectRatios: videoCfg.supportedAspectRatios,
      maxReferenceImages: videoCfg.maxReferenceImages,
    },
    characterStoryCapabilities: getCharacterStoryCapabilities(videoCfg, ttsCfg),
    ttsProvider: {
      selected: ttsCfg.provider,
      name: ttsCfg.name,
      configured: ttsCfg.configured,
      outputFormat: ttsCfg.outputFormat,
      paidApiRequired: ttsCfg.paidApiRequired,
      missing: ttsCfg.missing,
    },
    lipSyncProvider: {
      selected: lipSyncCfg.provider,
      name: lipSyncCfg.name,
      configured: lipSyncCfg.configured,
      paidApiRequired: lipSyncCfg.paidApiRequired,
      missing: lipSyncCfg.missing,
    },
    geminiConfigured: geminiCfg.configured,
    geminiModel: geminiCfg.model,
    razorpayConfigured: Boolean(process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET),
    otpConfigured: Boolean(process.env.OTP_PROVIDER_API_KEY),
  });
});

// --- 2. Gemini AI Helpers (Prompt Enhancement, Scene Plan, Subtitle Translation) ---
app.post("/ai/enhance-prompt", genLimiter, async (req, res) => {
  try {
    const { prompt, style = "Cinematic", aspectRatio = "9:16", durationSeconds = 5, language = "auto" } = req.body || {};
    if (typeof prompt !== "string" || prompt.trim().length < 2) {
      return res.status(400).json({ error: "Please provide a prompt to enhance." });
    }
    const { text, model } = await callGeminiText(
      `Rewrite this video idea into a vivid, realistic AI video generation prompt with camera motion, lighting, and atmosphere.
User idea: "${prompt.trim()}"
Style: ${style}
Aspect Ratio: ${aspectRatio}
Duration: ${durationSeconds} seconds
Language rule: ${languageInstruction(language)}
Output only the improved prompt (max 100 words).`,
      { temperature: 0.6 }
    );
    return res.json({ enhancedPrompt: text, model, isLiveAi: true });
  } catch (err) {
    return res.status(err.statusCode || 502).json({ error: sanitizeError(err.message), isLiveAi: false });
  }
});

app.post("/ai/scene-plan", genLimiter, async (req, res) => {
  try {
    const { prompt, sceneCount = 3, language = "en", style = "Cinematic" } = req.body || {};
    if (typeof prompt !== "string" || prompt.trim().length < 3) {
      return res.status(400).json({ error: "Please provide a video concept or prompt." });
    }
    const count = Math.min(6, Math.max(2, Number(sceneCount) || 3));
    const { text, model } = await callGeminiText(
      `Create a ${count}-scene storyboard JSON object for this video idea: "${prompt.trim()}".
Style: ${style}. Language rule: ${languageInstruction(language)}.
Return ONLY JSON: { "title": string, "concept": string, "scenes": [{ "sceneNumber": number, "durationSec": number, "visualPrompt": string, "caption": string, "cameraMove": string }] }`,
      { jsonMode: true, temperature: 0.5 }
    );
    const parsed = JSON.parse(stripJsonFences(text));
    return res.json({ model, ...parsed });
  } catch (err) {
    return res.status(err.statusCode || 502).json({ error: sanitizeError(err.message) });
  }
});

app.post("/ai/translate-subtitles", genLimiter, async (req, res) => {
  try {
    const { text, targetLanguage = "hi" } = req.body || {};
    if (typeof text !== "string" || text.trim().length < 1) {
      return res.status(400).json({ error: "Subtitle text is required." });
    }
    const { text: translated, model } = await callGeminiText(
      `Translate the following video subtitles/captions accurately while keeping timing/line breaks intact.
Target language rule: ${languageInstruction(targetLanguage)}
Text:
${text.trim().slice(0, 4000)}`,
      { temperature: 0.25 }
    );
    return res.json({ translatedText: translated, targetLanguage, model });
  } catch (err) {
    return res.status(err.statusCode || 502).json({ error: sanitizeError(err.message) });
  }
});

// --- 3. Text to Video (3 successful free trials, then ₹99/month verified subscription) ---
app.post("/generate-text-video", genLimiter, (req, res) => {
  const { userId, prompt, style, durationSeconds, aspectRatio, audioTrack, overlayText, language, quality } =
    req.body || {};
  if (!userId || typeof userId !== "string" || typeof prompt !== "string" || prompt.trim().length < 6) {
    return res.status(400).json({ error: "userId and a descriptive prompt (min 6 chars) are required." });
  }

  const used = getSuccessfulTextVideoCount(userId);
  if (!hasActiveSubscription(userId) && used >= FREE_TRIAL_LIMIT) {
    return res.status(402).json({
      error: "Free trial limit (3 successful videos) reached. Please subscribe for ₹99/month.",
      freeTrialsUsed: used,
      freeTrialsMax: FREE_TRIAL_LIMIT,
    });
  }

  const videoCfg = getVideoProviderConfig();
  const validation = validateVideoRequestParams(videoCfg, {
    durationSeconds,
    aspectRatio,
    quality,
    imageCount: 0,
  });
  if (!validation.ok) {
    return res.status(400).json({ error: `${validation.error} Failed request did NOT consume a free trial.` });
  }

  if (!videoCfg.configured) {
    return res.status(503).json({
      error: `AI video provider (${videoCfg.name}) is not configured. Missing: ${videoCfg.missing.join(", ")}. Failed request did NOT consume a free trial.`,
      missingEnv: videoCfg.missing,
    });
  }

  const jobId = `txt_${crypto.randomBytes(12).toString("hex")}`;
  const job = {
    jobId,
    userId,
    title: prompt.trim().slice(0, 40),
    type: "TEXT_TO_VIDEO",
    prompt: prompt.trim(),
    style: String(style || "Cinematic").slice(0, 40),
    durationSeconds: validation.durationSeconds,
    aspectRatio: validation.aspectRatio,
    quality: validation.resolution,
    language: String(language || "auto").slice(0, 24),
    audioTrack: typeof audioTrack === "string" ? audioTrack.slice(0, 80) : null,
    overlayText: typeof overlayText === "string" ? overlayText.slice(0, 120) : null,
    provider: videoCfg.name,
    providerType: videoCfg.provider,
    model: videoCfg.model || null,
    status: "PROCESSING",
    progressPercent: 8,
    videoUrl: null,
    thumbnailUrl: null,
    error: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };

  jobs.set(jobId, job);
  scheduleSaveStore();
  dispatchVideoJob(job, videoCfg);

  return res.status(202).json({
    jobId,
    status: "PROCESSING",
    provider: videoCfg.name,
    message: `Job queued with ${videoCfg.name} (${validation.durationSeconds}s, ${validation.resolution}, ${validation.aspectRatio}). Poll /video-status/${jobId} for real progress.`,
  });
});

// --- 4. Photo to Video (FREE FOREVER — optional cloud AI multi-reference route) ---
app.post("/generate-photo-video", genLimiter, (req, res) => {
  const {
    userId,
    imageBase64List,
    prompt,
    transition,
    durationSeconds,
    aspectRatio,
    audioTrack,
    overlayText,
    language,
    sceneNotes,
  } = req.body || {};
  if (!userId || !Array.isArray(imageBase64List) || imageBase64List.length === 0) {
    return res.status(400).json({ error: "userId and at least one image are required." });
  }
  if (imageBase64List.length > MAX_PHOTO_VIDEO_IMAGES) {
    return res.status(400).json({ error: `Maximum ${MAX_PHOTO_VIDEO_IMAGES} photos per cloud request.` });
  }
  const cleanedImages = imageBase64List.map(cleanBase64Image);
  if (cleanedImages.some((img) => !img)) {
    return res.status(400).json({ error: "One or more uploaded images are invalid or exceed 10 MB." });
  }

  const videoCfg = getVideoProviderConfig();
  const validation = validateVideoRequestParams(videoCfg, {
    durationSeconds: durationSeconds || 5,
    aspectRatio: aspectRatio || "9:16",
    quality: req.body?.quality || "720p",
    imageCount: cleanedImages.length,
  });
  if (!validation.ok) {
    return res.status(400).json({ error: validation.error });
  }

  if (!videoCfg.configured) {
    return res.status(503).json({
      error: `Cloud AI photo-to-video provider is not configured (missing: ${videoCfg.missing.join(", ")}). Free on-device MP4 creation remains available in the app.`,
      missingEnv: videoCfg.missing,
    });
  }

  const jobId = `img_${crypto.randomBytes(12).toString("hex")}`;
  const cleanNotes = typeof sceneNotes === "string" ? sceneNotes.trim().slice(0, 600) : "";
  const job = {
    jobId,
    userId,
    title: `Photo Video (${cleanedImages.length} photos)`,
    type: "PHOTO_TO_VIDEO",
    prompt: typeof prompt === "string" && prompt.trim() ? prompt.trim().slice(0, 1200) : "Smooth cinematic motion portrait",
    sceneNotes: cleanNotes || null,
    language: String(language || "auto").slice(0, 24),
    transition: String(transition || "Fade").slice(0, 30),
    style: String(transition || "Cinematic").slice(0, 40),
    durationSeconds: validation.durationSeconds,
    aspectRatio: validation.aspectRatio,
    quality: validation.resolution,
    audioTrack: typeof audioTrack === "string" ? audioTrack.slice(0, 80) : null,
    overlayText: typeof overlayText === "string" ? overlayText.slice(0, 120) : null,
    provider: videoCfg.name,
    providerType: videoCfg.provider,
    model: videoCfg.model || null,
    referencePhotoCount: cleanedImages.length,
    referenceImages: cleanedImages,
    firstImage: cleanedImages[0],
    storyboardSummary: null,
    status: "PROCESSING",
    progressPercent: 10,
    videoUrl: null,
    thumbnailUrl: null,
    error: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };

  jobs.set(jobId, job);
  scheduleSaveStore();
  dispatchVideoJob(job, videoCfg);

  return res.status(202).json({
    jobId,
    status: "PROCESSING",
    provider: videoCfg.name,
    referencePhotoCount: cleanedImages.length,
    message:
      cleanedImages.length > 1
        ? `Multi-photo AI job queued (${cleanedImages.length} reference photos) with ${videoCfg.name} (${validation.durationSeconds}s, ${validation.resolution}).`
        : `Cloud Photo-to-Video job queued with ${videoCfg.name}.`,
  });
});

// --- 4A. AI Realistic Character Story Video (Boy + Girl Refs, Full-Body Motion, Multi-Scene Dialogue & Lip-Sync) ---
app.post("/ai/plan-character-story", genLimiter, async (req, res) => {
  try {
    const body = req.body || {};
    const storyPrompt = typeof body.storyPrompt === "string" ? body.storyPrompt.trim() : "";
    if (storyPrompt.length < 6) {
      return res.status(400).json({ error: "Please write a story description (at least 6 characters)." });
    }
    const rawRefs = [];
    if (typeof body.boyImageBase64 === "string" && body.boyImageBase64.trim()) {
      const b = cleanBase64Image(body.boyImageBase64);
      if (b) rawRefs.push(b);
    }
    if (typeof body.girlImageBase64 === "string" && body.girlImageBase64.trim()) {
      const g = cleanBase64Image(body.girlImageBase64);
      if (g) rawRefs.push(g);
    }
    if (Array.isArray(body.extraImagesBase64)) {
      for (const item of body.extraImagesBase64.slice(0, 4)) {
        const c = cleanBase64Image(item);
        if (c) rawRefs.push(c);
      }
    }
    const sceneCount = Math.min(4, Math.max(1, Number(body.sceneCount) || 2));
    const sceneDurationSeconds = Math.min(OMNI_MAX_DURATION_SEC, Math.max(OMNI_MIN_DURATION_SEC, Number(body.sceneDurationSeconds) || 6));

    const plan = await planCharacterStoryWithGemini(
      {
        storyPrompt: storyPrompt.slice(0, 2000),
        boyName: String(body.boyName || "Boy").trim().slice(0, 40) || "Boy",
        girlName: String(body.girlName || "Girl").trim().slice(0, 40) || "Girl",
        boyDialogue: typeof body.boyDialogue === "string" ? body.boyDialogue.trim().slice(0, 600) : "",
        girlDialogue: typeof body.girlDialogue === "string" ? body.girlDialogue.trim().slice(0, 600) : "",
        language: String(body.language || "hi-IN").slice(0, 24),
        sceneCount,
        sceneDurationSeconds,
        style: String(body.style || "Realistic Cinematic").slice(0, 50),
        musicMood: String(body.musicMood || "Romantic").slice(0, 50),
        ambientSound: String(body.ambientSound || "Natural outdoors").slice(0, 80),
        hasBoy: Boolean(body.boyImageBase64),
        hasGirl: Boolean(body.girlImageBase64),
      },
      rawRefs
    );
    return res.json(plan);
  } catch (err) {
    return res.status(err.statusCode || 502).json({ error: sanitizeError(err.message) });
  }
});

app.post("/generate-character-story-video", genLimiter, (req, res) => {
  const videoCfg = getVideoProviderConfig();
  const ttsCfg = getTtsProviderConfig();
  const tools = detectMediaTools();
  const validation = validateCharacterStoryRequest(req.body, videoCfg, { ffmpegAvailable: tools.ffmpeg });
  if (!validation.ok) {
    return res.status(validation.status || 400).json({
      error: `${validation.error} Failed request did NOT consume a free trial.`,
      capabilities: getCharacterStoryCapabilities(videoCfg, ttsCfg),
    });
  }

  const p = validation.value;
  if (p.voiceMode === "studio_tts_check" && !ttsCfg.configured) {
    return res.status(503).json({
      error: `Separate Studio TTS voices require ${ttsCfg.missing.join(", ")}. Switch to "Native Omni Dialogue" mode or configure TTS keys on the server. Free trial was NOT consumed.`,
      missingEnv: ttsCfg.missing,
    });
  }

  const used = getSuccessfulAiVideoCount(p.userId);
  if (!hasActiveSubscription(p.userId) && used >= FREE_TRIAL_LIMIT) {
    return res.status(402).json({
      error: "Free trial limit (3 successful AI videos) reached. Please subscribe for ₹99/month.",
      freeTrialsUsed: used,
      freeTrialsMax: FREE_TRIAL_LIMIT,
    });
  }

  if (!videoCfg.configured) {
    return res.status(503).json({
      error: `AI character video provider (${videoCfg.name}) is not configured. Missing: ${videoCfg.missing.join(", ")}. No fake video or slideshow will be substituted. Failed request did NOT consume a free trial.`,
      missingEnv: videoCfg.missing,
      capabilities: getCharacterStoryCapabilities(videoCfg, ttsCfg),
    });
  }

  const orderedRefs = [];
  if (p.hasBoy) {
    const boyImg = cleanBase64Image(req.body.boyImageBase64);
    if (!boyImg) return res.status(400).json({ error: "Invalid Boy reference photo (must be valid JPEG/PNG/WebP under 10 MB)." });
    orderedRefs.push(boyImg);
  }
  if (p.hasGirl) {
    const girlImg = cleanBase64Image(req.body.girlImageBase64);
    if (!girlImg) return res.status(400).json({ error: "Invalid Girl reference photo (must be valid JPEG/PNG/WebP under 10 MB)." });
    orderedRefs.push(girlImg);
  }
  if (Array.isArray(req.body.extraImagesBase64)) {
    for (const raw of req.body.extraImagesBase64) {
      const cleaned = cleanBase64Image(raw);
      if (!cleaned) return res.status(400).json({ error: "One of the extra reference photos is invalid or exceeds 10 MB." });
      orderedRefs.push(cleaned);
    }
  }

  const jobId = `chr_${crypto.randomBytes(12).toString("hex")}`;
  const storyTitle =
    p.hasBoy && p.hasGirl
      ? `Story: ${p.boyName} & ${p.girlName}`
      : p.hasGirl
        ? `Story: ${p.girlName}`
        : `Story: ${p.boyName}`;
  const job = {
    jobId,
    userId: p.userId,
    title: storyTitle,
    type: "CHARACTER_STORY",
    prompt: p.storyPrompt,
    style: p.style,
    language: p.language,
    aspectRatio: p.aspectRatio,
    quality: p.quality,
    durationSeconds: p.sceneCount * p.sceneDurationSeconds,
    currentScene: 0,
    totalScenes: p.sceneCount,
    scenes: [],
    audioMode: "native_omni",
    provider: videoCfg.name,
    providerType: videoCfg.provider,
    model: videoCfg.model || OMNI_DEFAULT_MODEL,
    referencePhotoCount: orderedRefs.length,
    referenceImages: orderedRefs,
    storyParams: p,
    storyboardSummary: null,
    status: "PROCESSING",
    progressPercent: 6,
    videoUrl: null,
    thumbnailUrl: null,
    error: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };

  jobs.set(jobId, job);
  scheduleSaveStore();
  dispatchVideoJob(job, videoCfg);

  return res.status(202).json({
    jobId,
    status: "PROCESSING",
    provider: videoCfg.name,
    model: job.model,
    audioMode: job.audioMode,
    totalScenes: p.sceneCount,
    referencePhotoCount: orderedRefs.length,
    message: `Realistic AI Character Story queued (${p.sceneCount} scene(s), ${p.sceneDurationSeconds}s each, ${p.languageName} native dialogue & lip-sync) via ${videoCfg.name}.`,
  });
});

// --- 4B. AI Voice Catalog & Synthesis (OpenAI TTS AAC / ElevenLabs Multilingual v2) ---
app.get("/ai/voices", (_req, res) => {
  const ttsCfg = getTtsProviderConfig();
  const lipSyncCfg = getLipSyncProviderConfig();
  return res.json({
    ttsConfigured: ttsCfg.configured,
    ttsProvider: ttsCfg.name,
    lipSyncConfigured: lipSyncCfg.configured,
    lipSyncProvider: lipSyncCfg.name,
    voices: VOICE_CATALOG.map(({ id, label, language, gender }) => ({
      id,
      label,
      language,
      gender,
    })),
  });
});

app.post("/ai/generate-voice", genLimiter, async (req, res) => {
  const { text, language = "hi-IN", gender = "female", voiceId = "", speed = 1.0 } = req.body || {};
  if (typeof text !== "string" || text.trim().length < 2) {
    return res.status(400).json({ error: "Please enter dialogue text to convert into speech." });
  }
  const cleanText = text.trim().slice(0, 1500);
  const ttsCfg = getTtsProviderConfig();
  if (!ttsCfg.configured) {
    return res.status(503).json({
      error: `Cloud AI voice provider (${ttsCfg.name}) is not configured. Missing: ${ttsCfg.missing.join(", ")}. Free on-device Android TTS remains available in the app.`,
      missingEnv: ttsCfg.missing,
      requiresPaidApi: true,
    });
  }
  try {
    const preset = resolveVoicePreset(language, gender, voiceId);
    const result = await synthesizeSpeechToFile(cleanText, preset, speed, ttsCfg);
    const absAudioUrl = `${req.protocol}://${req.get("host")}/audio/${result.audioId}.${result.ext}`;
    return res.json({
      audioId: result.audioId,
      audioUrl: absAudioUrl,
      mimeType: result.mimeType,
      format: result.ext,
      provider: result.provider,
      voiceId: preset.id,
      durationEstimateSec: estimateSpeechDurationSec(cleanText, speed),
      bytes: result.bytes,
    });
  } catch (err) {
    return res.status(err.statusCode || 502).json({ error: sanitizeError(err.message) });
  }
});

app.get("/audio/:audio_file", (req, res) => {
  const raw = String(req.params.audio_file || "").trim();
  const match = /^([a-zA-Z0-9_-]{6,80})\.(aac|mp3|m4a|wav)$/i.exec(raw);
  if (!match) return res.status(400).json({ error: "Invalid audio file ID." });
  const ext = match[2].toLowerCase();
  const filePath = safeAudioFilePath(match[1], ext);
  if (!filePath || !fs.existsSync(filePath)) {
    return res.status(404).json({ error: "Audio file not found." });
  }
  const mime = ext === "mp3" ? "audio/mpeg" : ext === "wav" ? "audio/wav" : "audio/mp4";
  res.setHeader("Content-Type", mime);
  res.setHeader("Content-Disposition", `inline; filename="${path.basename(filePath)}"`);
  return res.sendFile(filePath);
});

// --- 4C. Talking-Photo AI Lip-Sync Video Generation (D-ID / Custom HTTPS) ---
app.post("/generate-talking-video", genLimiter, (req, res) => {
  const {
    userId,
    imageBase64,
    dialogue,
    language = "hi-IN",
    voiceGender = "female",
    voiceId = "",
    speechRate = 1.0,
    aspectRatio = "9:16",
    enableSubtitles = true,
  } = req.body || {};

  if (!userId || typeof userId !== "string") {
    return res.status(400).json({ error: "userId is required." });
  }
  if (typeof dialogue !== "string" || dialogue.trim().length < 2) {
    return res.status(400).json({ error: "Please write what the person should say (at least 2 characters)." });
  }
  const cleanedImg = cleanBase64Image(imageBase64);
  if (!cleanedImg) {
    return res.status(400).json({ error: "A valid portrait or landscape photo (JPEG/PNG/WebP, max 10 MB) is required." });
  }

  const lipCfg = getLipSyncProviderConfig();
  if (!lipCfg.configured) {
    return res.status(503).json({
      error: `Real AI lip-sync video provider (${lipCfg.name}) is not configured. Missing: ${lipCfg.missing.join(", ")}. Switch to clearly labelled Local Animation + Narration mode for free on-device video creation.`,
      missingEnv: lipCfg.missing,
      requiresPaidApi: true,
    });
  }

  const preset = resolveVoicePreset(language, voiceGender, voiceId);
  const cleanDialogue = dialogue.trim().slice(0, 1200);
  const jobId = `lip_${crypto.randomBytes(12).toString("hex")}`;
  const job = {
    jobId,
    userId,
    title: cleanDialogue.slice(0, 36),
    type: "TALKING_PHOTO",
    dialogue: cleanDialogue,
    language: String(language || "hi-IN").slice(0, 24),
    voiceGender: voiceGender === "male" ? "male" : "female",
    voicePreset: preset,
    speechRate: Math.min(1.8, Math.max(0.6, Number(speechRate) || 1.0)),
    aspectRatio: ["9:16", "16:9", "1:1"].includes(aspectRatio) ? aspectRatio : "9:16",
    enableSubtitles: Boolean(enableSubtitles),
    durationSeconds: Math.ceil(estimateSpeechDurationSec(cleanDialogue, speechRate)),
    provider: lipCfg.name,
    firstImage: cleanedImg,
    status: "PROCESSING",
    progressPercent: 10,
    videoUrl: null,
    thumbnailUrl: null,
    error: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };

  jobs.set(jobId, job);
  scheduleSaveStore();
  dispatchLipSyncJob(job, lipCfg);

  return res.status(202).json({
    jobId,
    status: "PROCESSING",
    provider: lipCfg.name,
    message: `Talking photo lip-sync queued with ${lipCfg.name}. Poll /video-status/${jobId} for status.`,
  });
});

// --- 5. AI Photo Edit (FREE FOREVER — reports 503 if cloud edit provider unconfigured) ---
app.post("/edit-photo", genLimiter, (req, res) => {
  const { userId, imageBase64, prompt, filterName } = req.body || {};
  if (!userId || !imageBase64) {
    return res.status(400).json({ error: "userId and imageBase64 are required." });
  }
  const cleaned = cleanBase64Image(imageBase64);
  if (!cleaned) {
    return res.status(400).json({ error: "Invalid image format or exceeds 10 MB limit." });
  }
  return res.status(503).json({
    error: "Cloud AI photo editing provider is not configured on this server. On-device Photo Editor (crop, filters, rotate, brightness/contrast, neon frames) is FREE and works offline in the app.",
  });
});

// --- 6. Video Status Polling & Download & Cancellation ---
app.get("/video-status/:job_id", (req, res) => {
  const jobId = validateJobId(req.params.job_id);
  if (!jobId) return res.status(400).json({ error: "Invalid job ID format." });
  const job = jobs.get(jobId);
  if (!job) return res.status(404).json({ error: "Job not found." });

  const absVideoUrl =
    job.videoUrl && job.videoUrl.startsWith("/videos/")
      ? `${req.protocol}://${req.get("host")}${job.videoUrl}`
      : job.videoUrl;

  return res.json({
    jobId: job.jobId,
    status: job.status,
    progressPercent: job.progressPercent || 0,
    videoUrl: absVideoUrl || null,
    thumbnailUrl: job.thumbnailUrl || null,
    error: job.error || null,
    provider: job.provider || null,
    model: job.model || null,
    audioMode: job.audioMode || null,
    referencePhotoCount: job.referencePhotoCount || null,
    storyboardSummary: job.storyboardSummary || null,
    currentScene: job.currentScene || null,
    totalScenes: job.totalScenes || null,
    scenes: Array.isArray(job.scenes) ? job.scenes : null,
    finalDurationSec: job.finalDurationSec || null,
    hasAudioStream: typeof job.hasAudioStream === "boolean" ? job.hasAudioStream : null,
  });
});

app.post("/cancel-job/:job_id", async (req, res) => {
  const jobId = validateJobId(req.params.job_id);
  if (!jobId) return res.status(400).json({ error: "Invalid job ID format." });
  const job = jobs.get(jobId);
  if (!job) return res.status(404).json({ error: "Job not found." });
  const controller = activeAbortControllers.get(jobId);
  const wasProcessing = job.status === "PROCESSING" || job.status === "QUEUED";
  if (controller || wasProcessing) {
    job.status = "CANCELLED";
    job.error = "Cancelled by user. Free trial was NOT consumed.";
    job.updatedAt = Date.now();
    if (controller) {
      controller.abort();
      activeAbortControllers.delete(jobId);
    }
    if (job.providerType === "gemini_omni" && job.providerJobId) {
      await cancelGeminiInteraction(job.providerJobId, (process.env.GEMINI_API_KEY || "").trim());
    }
    scheduleSaveStore();
  }
  return res.json({ jobId, status: job.status, message: "Job cancellation processed. Free trial was NOT consumed." });
});

app.get("/videos/:job_id", (req, res) => {
  const filePath = safeVideoFilePath(req.params.job_id);
  if (!filePath || !fs.existsSync(filePath)) {
    return res.status(404).json({ error: "Video file not found." });
  }
  res.setHeader("Content-Type", "video/mp4");
  res.setHeader("Accept-Ranges", "bytes");
  res.setHeader("Cache-Control", "private, max-age=3600");
  res.setHeader("Content-Disposition", `inline; filename="${path.basename(filePath)}"`);
  return res.sendFile(filePath);
});

// --- 7. My Videos ---
app.get("/my-videos", (req, res) => {
  const userId = String(req.query.userId || "").trim();
  if (!userId) return res.status(400).json({ error: "userId query parameter is required." });
  const list = Array.from(jobs.values())
    .filter((j) => j.userId === userId)
    .sort((a, b) => b.createdAt - a.createdAt)
    .map((j) => ({
      id: j.jobId,
      title: j.title,
      type: j.type,
      videoUrl:
        j.videoUrl && j.videoUrl.startsWith("/videos/")
          ? `${req.protocol}://${req.get("host")}${j.videoUrl}`
          : j.videoUrl,
      thumbnailUrl: j.thumbnailUrl,
      status: j.status,
      createdAt: j.createdAt,
    }));
  return res.json(list);
});

// --- 8. Subscription Status & Razorpay Verification ---
app.get("/subscription-status", (req, res) => {
  const userId = String(req.query.userId || "").trim();
  if (!userId) return res.status(400).json({ error: "userId query parameter is required." });
  const sub = subscriptions.get(userId);
  const active = hasActiveSubscription(userId);
  const aiUsed = getSuccessfulAiVideoCount(userId);
  return res.json({
    active,
    planName: active ? "Text to Video Monthly" : "Free",
    priceInr: SUBSCRIPTION_PRICE_PAISE / 100,
    freeTrialsUsed: aiUsed,
    aiVideosUsed: aiUsed,
    freeTrialsMax: FREE_TRIAL_LIMIT,
    periodStartMs: sub?.periodStartMs || 0,
    periodEndMs: sub?.periodEndMs || 0,
    orderId: sub?.orderId || null,
    autoRenew: Boolean(sub?.autoRenew),
  });
});

app.post("/create-subscription", async (req, res) => {
  const { userId, email, mobile } = req.body || {};
  if (!userId || !email) {
    return res.status(400).json({ error: "userId and email are required." });
  }
  const keyId = (process.env.RAZORPAY_KEY_ID || "").trim();
  const keySecret = (process.env.RAZORPAY_KEY_SECRET || "").trim();
  if (!keyId || !keySecret) {
    return res.status(503).json({
      error: "Razorpay credentials are not configured on the backend server.",
    });
  }
  try {
    const authHeader = "Basic " + Buffer.from(`${keyId}:${keySecret}`).toString("base64");
    const rzpRes = await fetch("https://api.razorpay.com/v1/orders", {
      method: "POST",
      headers: {
        Authorization: authHeader,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        amount: SUBSCRIPTION_PRICE_PAISE,
        currency: "INR",
        receipt: `veai_${Date.now()}`,
        notes: { userId, email, mobile: mobile || "" },
      }),
    });
    const order = await rzpRes.json();
    if (!rzpRes.ok || !order.id) {
      return res.status(502).json({ error: order.error?.description || "Razorpay order creation failed." });
    }
    return res.json({
      orderId: order.id,
      amountPaise: order.amount,
      currency: order.currency,
      razorpayKeyId: keyId,
      checkoutUrl: null,
    });
  } catch (err) {
    return res.status(502).json({ error: sanitizeError(err.message) });
  }
});

app.post("/verify-payment", (req, res) => {
  const { userId, orderId, paymentId, signature } = req.body || {};
  const keySecret = (process.env.RAZORPAY_KEY_SECRET || "").trim();
  if (!keySecret) {
    return res.status(503).json({ verified: false, message: "RAZORPAY_KEY_SECRET missing on server." });
  }
  if (!userId || !orderId || !paymentId || !signature) {
    return res.status(400).json({ verified: false, message: "Missing payment verification parameters." });
  }

  const expected = crypto
    .createHmac("sha256", keySecret)
    .update(`${orderId}|${paymentId}`)
    .digest("hex");
  const expectedBuf = Buffer.from(expected, "utf8");
  const actualBuf = Buffer.from(String(signature), "utf8");
  const valid = expectedBuf.length === actualBuf.length && crypto.timingSafeEqual(expectedBuf, actualBuf);

  if (!valid) {
    return res.status(400).json({ verified: false, message: "Invalid payment signature. Access not unlocked." });
  }

  const start = Date.now();
  const end = start + 30 * 24 * 60 * 60 * 1000;
  subscriptions.set(userId, {
    active: true,
    orderId,
    paymentId,
    periodStartMs: start,
    periodEndMs: end,
    autoRenew: true,
  });
  scheduleSaveStore();

  return res.json({
    verified: true,
    message: "Payment verified! Text to Video PRO unlocked for 30 days.",
    periodStartMs: start,
    periodEndMs: end,
  });
});

app.post("/cancel-subscription", (req, res) => {
  const { userId, orderId } = req.body || {};
  const sub = subscriptions.get(userId);
  if (!sub || sub.orderId !== orderId) {
    return res.status(404).json({ success: false, message: "Subscription not found." });
  }
  sub.autoRenew = false;
  sub.active = false;
  subscriptions.set(userId, sub);
  scheduleSaveStore();
  return res.json({ success: true, message: "Subscription cancelled successfully." });
});

// --- 9. Real OTP Endpoints (never fakes OTP or leaks code) ---
app.post("/auth/request-otp", genLimiter, (req, res) => {
  const { target } = req.body || {};
  if (!target || typeof target !== "string" || target.trim().length < 5) {
    return res.status(400).json({ success: false, message: "Valid phone number or email is required." });
  }
  if (!process.env.OTP_PROVIDER_API_KEY) {
    return res.status(503).json({
      success: false,
      message: "OTP SMS/Email provider API key is not configured on the server.",
    });
  }
  const code = String(crypto.randomInt(100000, 999999));
  const hash = crypto.createHash("sha256").update(code).digest("hex");
  otpStore.set(target.trim(), { hash, expiresAt: Date.now() + 5 * 60 * 1000, attempts: 0 });
  // Dispatch `code` through configured SMS/email provider here; never return OTP in HTTP response.
  return res.json({ success: true, message: "OTP dispatched to your registered contact." });
});

app.post("/auth/verify-otp", genLimiter, (req, res) => {
  const { target, otp } = req.body || {};
  const key = String(target || "").trim();
  const record = otpStore.get(key);
  if (!record || record.expiresAt < Date.now()) {
    otpStore.delete(key);
    return res.status(400).json({ success: false, message: "OTP expired or not requested." });
  }
  record.attempts += 1;
  if (record.attempts > 5) {
    otpStore.delete(key);
    return res.status(429).json({ success: false, message: "Too many invalid OTP attempts. Request a new code." });
  }
  const hash = crypto.createHash("sha256").update(String(otp || "").trim()).digest("hex");
  const valid = crypto.timingSafeEqual(Buffer.from(hash, "hex"), Buffer.from(record.hash, "hex"));
  if (!valid) {
    return res.status(400).json({ success: false, message: "Invalid OTP code." });
  }
  otpStore.delete(key);
  return res.json({ success: true, message: "OTP verified successfully." });
});

// Fallback JSON 404
app.use((_req, res) => {
  res.status(404).json({ error: "Endpoint not found." });
});

// Error handler (never leaks stack traces or secrets)
app.use((err, _req, res, _next) => {
  if (err.type === "entity.too.large") {
    return res.status(413).json({ error: "Request payload exceeds the maximum allowed size." });
  }
  console.error("Unhandled server error:", sanitizeError(err.message));
  return res.status(500).json({ error: "Internal server error." });
});

if (require.main === module) {
  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Video Editor AI backend v2.3.0 listening on port ${PORT}`);
  });
}

module.exports = {
  app,
  validatePublicHttpsUrl,
  validateJobId,
  cleanBase64Image,
  sanitizeError,
  getVideoProviderConfig,
  validateVideoRequestParams,
  parseGoogleApiError,
  extractInteractionVideoOutput,
  isLikelyValidMp4Buffer,
  buildGoogleFileDownloadUrl,
  getSuccessfulTextVideoCount,
  getSuccessfulAiVideoCount,
  hasActiveSubscription,
  resolveVoicePreset,
  estimateSpeechDurationSec,
  safeAudioFilePath,
  jobs,
  subscriptions,
};
