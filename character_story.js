const { execFile, execFileSync } = require("child_process");
const fs = require("fs");
const path = require("path");

const SUPPORTED_STORY_LANGUAGES = ["hi-IN", "en-IN", "en-US", "pa-IN"];
const MAX_STORY_SCENES = 4;
const MIN_STORY_SCENES = 1;
const MIN_SCENE_SEC = 3;
const MAX_SCENE_SEC = 15;
const MAX_OMNI_REFS = 6;

let cachedTools = null;

function detectMediaTools(forceRefresh = false) {
  if (cachedTools && !forceRefresh) return cachedTools;
  let ffmpeg = false;
  let ffprobe = false;
  try {
    execFileSync("ffmpeg", ["-version"], { stdio: "ignore", timeout: 5000 });
    ffmpeg = true;
  } catch {
    ffmpeg = false;
  }
  try {
    execFileSync("ffprobe", ["-version"], { stdio: "ignore", timeout: 5000 });
    ffprobe = true;
  } catch {
    ffprobe = false;
  }
  cachedTools = { ffmpeg, ffprobe };
  return cachedTools;
}

function getCharacterStoryCapabilities(videoCfg, ttsCfg) {
  const tools = detectMediaTools();
  const isOmni = videoCfg && videoCfg.provider === "gemini_omni";
  const missing = [];
  if (!isOmni) {
    missing.push("Set VIDEO_PROVIDER=gemini_omni and GEMINI_VIDEO_MODEL=gemini-omni-1.2-flash");
  }
  if (videoCfg && !videoCfg.configured && Array.isArray(videoCfg.missing)) {
    missing.push(...videoCfg.missing);
  }
  return {
    available: Boolean(isOmni && videoCfg.configured),
    provider: videoCfg?.provider || "gemini_omni",
    model: videoCfg?.model || "gemini-omni-1.2-flash",
    maxReferenceImages: isOmni ? MAX_OMNI_REFS : (videoCfg?.maxReferenceImages || 1),
    supportsBoyGirlPair: Boolean(isOmni),
    supportsFullBodyMovement: Boolean(isOmni),
    supportsNativeDialogueAndLipSync: Boolean(isOmni),
    supportsMultiSceneStitching: Boolean(tools.ffmpeg),
    supportsFfprobeVerification: Boolean(tools.ffprobe),
    supportsPreviousInteractionContinuity: Boolean(isOmni),
    separateStudioTtsConfigured: Boolean(ttsCfg?.configured),
    separateStudioTtsMissing: ttsCfg?.configured ? [] : (ttsCfg?.missing || ["OPENAI_API_KEY or ELEVENLABS_API_KEY"]),
    supportedLanguages: SUPPORTED_STORY_LANGUAGES,
    supportedAspectRatios: isOmni ? ["9:16", "16:9"] : (videoCfg?.supportedAspectRatios || ["9:16", "16:9"]),
    supportedResolutions: isOmni ? ["720p", "1080p"] : (videoCfg?.supportedResolutions || ["720p"]),
    sceneDurationRangeSec: [MIN_SCENE_SEC, MAX_SCENE_SEC],
    maxScenesPerStory: tools.ffmpeg ? MAX_STORY_SCENES : 1,
    requiresPaidGeminiApiKey: true,
    missing,
  };
}

function normalizeLanguageInfo(code) {
  const raw = String(code || "hi-IN").trim().toLowerCase();
  if (raw.startsWith("pa") || raw.includes("punjabi")) {
    return { code: "pa-IN", name: "Punjabi", scriptHint: "natural spoken Punjabi (Gurmukhi/Roman pronunciation)" };
  }
  if (raw.startsWith("en-us")) {
    return { code: "en-US", name: "English (US)", scriptHint: "natural spoken American English" };
  }
  if (raw.startsWith("en")) {
    return { code: "en-IN", name: "English (India)", scriptHint: "natural spoken Indian English" };
  }
  if (raw.includes("hinglish")) {
    return { code: "hi-IN", name: "Hinglish (Hindi-English)", scriptHint: "natural conversational Hinglish" };
  }
  return { code: "hi-IN", name: "Hindi", scriptHint: "natural spoken Hindi" };
}

function validateResolutionDimensions(aspectRatio, quality) {
  const is1080 = String(quality || "720p").toLowerCase() === "1080p";
  if (aspectRatio === "16:9") {
    return is1080 ? { width: 1920, height: 1080 } : { width: 1280, height: 720 };
  }
  return is1080 ? { width: 1080, height: 1920 } : { width: 720, height: 1280 };
}

function validateCharacterStoryRequest(input, videoCfg, { ffmpegAvailable = detectMediaTools().ffmpeg } = {}) {
  const body = input || {};
  const userId = typeof body.userId === "string" ? body.userId.trim() : "";
  if (!userId) {
    return { ok: false, status: 400, error: "userId is required." };
  }

  const storyPrompt = typeof body.storyPrompt === "string" ? body.storyPrompt.trim() : "";
  if (storyPrompt.length < 8) {
    return { ok: false, status: 400, error: "Please write a story description (minimum 8 characters) in the Animation Prompt box." };
  }

  const hasBoy = typeof body.boyImageBase64 === "string" && body.boyImageBase64.trim().length > 0;
  const hasGirl = typeof body.girlImageBase64 === "string" && body.girlImageBase64.trim().length > 0;
  const extraRaw = Array.isArray(body.extraImagesBase64) ? body.extraImagesBase64 : [];
  const totalRefs = (hasBoy ? 1 : 0) + (hasGirl ? 1 : 0) + extraRaw.length;
  if (totalRefs === 0) {
    return { ok: false, status: 400, error: "Please select at least one character reference photo (Boy and/or Girl)." };
  }
  if (totalRefs > MAX_OMNI_REFS) {
    return {
      ok: false,
      status: 400,
      error: `Gemini Omni 1.2 Flash supports a maximum of ${MAX_OMNI_REFS} reference photos per story (received ${totalRefs}).`,
    };
  }

  if (videoCfg && videoCfg.provider !== "gemini_omni") {
    return {
      ok: false,
      status: 503,
      error: `Character Story Video with multi-photo consistency, full-body movement, and native dialogue requires VIDEO_PROVIDER=gemini_omni (currently ${videoCfg.provider}).`,
    };
  }

  const rawSceneCount = Number(body.sceneCount || 2);
  const sceneCount = Number.isFinite(rawSceneCount) ? Math.round(rawSceneCount) : 2;
  if (sceneCount < MIN_STORY_SCENES || sceneCount > MAX_STORY_SCENES) {
    return {
      ok: false,
      status: 400,
      error: `Scene count must be between ${MIN_STORY_SCENES} and ${MAX_STORY_SCENES} (received ${body.sceneCount}).`,
    };
  }
  if (sceneCount > 1 && !ffmpegAvailable) {
    return {
      ok: false,
      status: 503,
      error: "Multi-scene MP4 stitching requires ffmpeg on the backend server. Select 1 scene (up to 15s) or install ffmpeg on the server.",
    };
  }

  const rawDur = Number(body.sceneDurationSeconds || 6);
  const sceneDurationSeconds = Number.isFinite(rawDur) ? Math.round(rawDur) : 6;
  if (sceneDurationSeconds < MIN_SCENE_SEC || sceneDurationSeconds > MAX_SCENE_SEC) {
    return {
      ok: false,
      status: 400,
      error: `Each scene must be between ${MIN_SCENE_SEC}s and ${MAX_SCENE_SEC}s for Gemini Omni 1.2 Flash (received ${body.sceneDurationSeconds}s).`,
    };
  }

  const aspectRatio = String(body.aspectRatio || "9:16").trim();
  if (!["9:16", "16:9"].includes(aspectRatio)) {
    return {
      ok: false,
      status: 400,
      error: `Aspect ratio "${aspectRatio}" is not natively supported by Gemini Omni 1.2 Flash. Use "9:16" or "16:9".`,
    };
  }

  const quality = String(body.quality || "720p").trim().toLowerCase();
  if (!["720p", "1080p"].includes(quality)) {
    return {
      ok: false,
      status: 400,
      error: `Resolution "${quality}" is not supported for Character Story Video. Choose "720p" or "1080p".`,
    };
  }

  const voiceMode = String(body.voiceMode || "native_omni").trim().toLowerCase();
  if (!["native_omni", "studio_tts_check"].includes(voiceMode)) {
    return {
      ok: false,
      status: 400,
      error: `Unsupported voiceMode "${voiceMode}". Use "native_omni".`,
    };
  }

  const lang = normalizeLanguageInfo(body.language || "hi-IN");
  return {
    ok: true,
    value: {
      userId,
      storyPrompt: storyPrompt.slice(0, 2000),
      boyName: String(body.boyName || "Boy").trim().slice(0, 40) || "Boy",
      girlName: String(body.girlName || "Girl").trim().slice(0, 40) || "Girl",
      boyDialogue: typeof body.boyDialogue === "string" ? body.boyDialogue.trim().slice(0, 600) : "",
      girlDialogue: typeof body.girlDialogue === "string" ? body.girlDialogue.trim().slice(0, 600) : "",
      language: lang.code,
      languageName: lang.name,
      style: String(body.style || "Realistic Cinematic").trim().slice(0, 50) || "Realistic Cinematic",
      musicMood: String(body.musicMood || "Romantic").trim().slice(0, 50),
      ambientSound: String(body.ambientSound || "Natural outdoors").trim().slice(0, 80),
      sceneCount,
      sceneDurationSeconds,
      aspectRatio,
      quality,
      voiceMode,
      hasBoy,
      hasGirl,
      totalRefs,
    },
  };
}

function buildFallbackStoryPlan({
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
}) {
  const lang = normalizeLanguageInfo(language);
  const count = Math.min(MAX_STORY_SCENES, Math.max(MIN_STORY_SCENES, Number(sceneCount) || 1));
  const dur = Math.min(MAX_SCENE_SEC, Math.max(MIN_SCENE_SEC, Number(sceneDurationSeconds) || 6));

  const sentences = storyPrompt
    .split(/(?<=[.!?\u0964\n])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);

  const scenes = [];
  for (let i = 0; i < count; i += 1) {
    const startIdx = Math.floor((i * sentences.length) / count);
    const endIdx = Math.max(startIdx + 1, Math.floor(((i + 1) * sentences.length) / count));
    const beat = sentences.length > 0 ? sentences.slice(startIdx, endIdx).join(" ") : storyPrompt;
    const cameraMoves = [
      "Medium-wide steady tracking shot showing full bodies walking naturally",
      "Two-shot eye-level dolly-in framing both characters' expressions and hand gestures",
      "Gentle cinematic side-angle full-body shot with natural background depth",
      "Warm closing medium-wide pull-back capturing both characters together",
    ];

    const lines = [];
    if (hasBoy && boyDialogue && (i === 0 || count === 1 || i % 2 === 0)) {
      lines.push({ speaker: "characterA", name: boyName, voiceTone: "male", emotion: "warm and expressive", line: boyDialogue });
    }
    if (hasGirl && girlDialogue && (count === 1 || i === count - 1 || i % 2 === 1)) {
      lines.push({ speaker: "characterB", name: girlName, voiceTone: "female", emotion: "natural and expressive", line: girlDialogue });
    }

    scenes.push({
      sceneNumber: i + 1,
      durationSec: dur,
      cameraMove: cameraMoves[i % cameraMoves.length],
      actionPrompt: `Realistic live-action scene (${style}): ${beat}. Keep full bodies naturally animated with head turns, blinking eyes, realistic hand gestures, walking/posture shifts, and natural hair and clothing motion.`,
      dialogueLines: lines,
      ambientAudio: `${ambientSound}. Subtle ${musicMood} background music balanced below dialogue.`,
    });
  }

  return {
    title: storyPrompt.slice(0, 44),
    language: lang.code,
    characterProfiles: {
      characterA: {
        name: boyName,
        role: "Boy (Reference Photo 1)",
        voiceTone: "distinct natural male voice",
        appearanceLock: "Strictly preserve the exact face, hairstyle, skin tone, build, and outfit from Reference Photo 1 across every scene.",
      },
      characterB: {
        name: girlName,
        role: "Girl (Reference Photo 2)",
        voiceTone: "distinct natural female voice",
        appearanceLock: "Strictly preserve the exact face, hairstyle, skin tone, build, and outfit from Reference Photo 2 across every scene.",
      },
    },
    scenes,
  };
}

function buildCharacterScenePrompt({
  scene,
  characterProfiles,
  hasBoy = true,
  hasGirl = true,
  refImageCount = 2,
  aspectRatio = "9:16",
  style = "Realistic Cinematic",
  language = "hi-IN",
  musicMood = "Romantic",
  ambientSound = "Natural outdoors",
  isContinuation = false,
}) {
  const lang = normalizeLanguageInfo(language);
  const charA = characterProfiles?.characterA || {};
  const charB = characterProfiles?.characterB || {};

  const identityLines = [];
  if (hasBoy) {
    identityLines.push(
      `Character A (${charA.name || "Boy"}) MUST strictly match Reference Photo 1: ${charA.appearanceLock || "keep exact face, eyes, hair, skin tone, body proportions, and clothing unchanged."}`
    );
  }
  if (hasGirl) {
    const girlRefNum = hasBoy ? 2 : 1;
    identityLines.push(
      `Character B (${charB.name || "Girl"}) MUST strictly match Reference Photo ${girlRefNum}: ${charB.appearanceLock || "keep exact face, eyes, hair, skin tone, body proportions, and clothing unchanged."}`
    );
  }
  if (refImageCount > (hasBoy ? 1 : 0) + (hasGirl ? 1 : 0)) {
    identityLines.push("Use any additional reference photos purely for supporting visual consistency without replacing the main characters.");
  }

  const dialogueParts = Array.isArray(scene?.dialogueLines)
    ? scene.dialogueLines
        .filter((d) => d && typeof d.line === "string" && d.line.trim())
        .map((d) => {
          const isMale = String(d.voiceTone || "").toLowerCase() === "male" || d.speaker === "characterA";
          const speakerLabel = isMale ? (charA.name || "Boy") : (charB.name || "Girl");
          const voiceDesc = isMale
            ? "distinct natural adult male voice"
            : "distinct natural adult female voice";
          return `${speakerLabel} (${voiceDesc}, emotion: ${d.emotion || "natural"}) speaks clearly in ${lang.name} with perfectly synchronized lip movements: "${d.line.trim()}"`;
        })
    : [];

  return [
    isContinuation
      ? `Continue the story seamlessly into Scene ${scene.sceneNumber} keeping the exact same characters, faces, clothing, hairstyle, lighting continuity, and voices.`
      : `Generate a photorealistic live-action moving character video for Scene ${scene.sceneNumber} (${aspectRatio}, ${style}).`,
    "CRITICAL: Real full-body moving video only — NO static slideshow, NO frozen image, NO zoom-only photo animation.",
    identityLines.join(" "),
    `Action & Full-Body Movement: ${scene.actionPrompt}`,
    `Camera Movement: ${scene.cameraMove || "Smooth cinematic tracking shot"}.`,
    "Realism Physics: Natural head turns, eye blinks and gaze tracking, expressive eyebrows and lips, anatomically correct hands and legs during walking, sitting, standing, and hand gestures, with realistic cloth folds and hair swaying with movement.",
    dialogueParts.length > 0
      ? `Synchronized Multi-Speaker Dialogue (${lang.scriptHint}): ${dialogueParts.join(" THEN ")} Keep each speaker's voice completely separate and lip-synced strictly to their own face.`
      : `Voice/Audio Direction: ${lang.name}. Keep natural breathing, footsteps, and subtle character reactions synchronized with movement.`,
    `Audio Mix: ${scene.ambientAudio || `${ambientSound}.`} Background music mood: ${musicMood || "soft cinematic underscore"} mixed clearly below spoken dialogue.`,
  ]
    .filter(Boolean)
    .join("\n");
}

function probeVideoStreamInfo(filePath) {
  return new Promise((resolve) => {
    execFile(
      "ffprobe",
      [
        "-v",
        "error",
        "-print_format",
        "json",
        "-show_format",
        "-show_streams",
        filePath,
      ],
      { timeout: 15_000 },
      (err, stdout) => {
        if (err || !stdout) {
          return resolve({ ok: false, hasVideo: false, hasAudio: false, durationSec: 0 });
        }
        try {
          const parsed = JSON.parse(stdout);
          const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
          const hasVideo = streams.some((s) => s.codec_type === "video");
          const hasAudio = streams.some((s) => s.codec_type === "audio");
          const durationSec = Number(parsed.format?.duration || 0);
          return resolve({
            ok: hasVideo && durationSec > 0.2,
            hasVideo,
            hasAudio,
            durationSec: Number.isFinite(durationSec) ? durationSec : 0,
          });
        } catch {
          return resolve({ ok: false, hasVideo: false, hasAudio: false, durationSec: 0 });
        }
      }
    );
  });
}

function stitchScenesWithFfmpeg(scenePaths, outputPath, { width = 720, height = 1280, fps = 24, signal } = {}) {
  return new Promise(async (resolve, reject) => {
    if (!Array.isArray(scenePaths) || scenePaths.length === 0) {
      return reject(new Error("No generated scene clips available to stitch."));
    }
    if (signal?.aborted) {
      return reject(new Error("Job cancelled by user."));
    }
    const tools = detectMediaTools();
    if (!tools.ffmpeg) {
      return reject(new Error("ffmpeg is not available on the backend server for multi-scene MP4 stitching."));
    }

    const args = ["-y"];
    const probes = [];
    for (const scenePath of scenePaths) {
      if (!fs.existsSync(scenePath)) {
        return reject(new Error(`Missing rendered scene file: ${path.basename(scenePath)}`));
      }
      args.push("-i", scenePath);
      probes.push(tools.ffprobe ? await probeVideoStreamInfo(scenePath) : { hasVideo: true, hasAudio: true, durationSec: 5 });
    }

    const filterParts = [];
    const concatInputs = [];
    for (let i = 0; i < scenePaths.length; i += 1) {
      const p = probes[i];
      const dur = Math.max(0.5, p.durationSec || 5).toFixed(3);
      filterParts.push(
        `[${i}:v]scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:black,fps=${fps},format=yuv420p,setsar=1[v${i}]`
      );
      if (p.hasAudio) {
        filterParts.push(
          `[${i}:a]aformat=sample_rates=48000:channel_layouts=stereo,aresample=async=1[a${i}]`
        );
      } else {
        filterParts.push(
          `anullsrc=channel_layout=stereo:sample_rate=48000,atrim=0:${dur},asetpts=PTS-STARTPTS[a${i}]`
        );
      }
      concatInputs.push(`[v${i}][a${i}]`);
    }

    filterParts.push(`${concatInputs.join("")}concat=n=${scenePaths.length}:v=1:a=1[outv][outa]`);

    args.push(
      "-filter_complex",
      filterParts.join(";"),
      "-map",
      "[outv]",
      "-map",
      "[outa]",
      "-c:v",
      "libx264",
      "-preset",
      "veryfast",
      "-crf",
      "21",
      "-c:a",
      "aac",
      "-b:a",
      "128k",
      "-ar",
      "48000",
      "-movflags",
      "+faststart",
      outputPath
    );

    const child = execFile("ffmpeg", args, { timeout: 180_000, maxBuffer: 8 * 1024 * 1024 }, (err, _stdout, stderr) => {
      if (signal) signal.removeEventListener("abort", onAbort);
      if (err) {
        const tail = String(stderr || err.message || "").slice(-300);
        return reject(new Error(`FFmpeg stitching failed: ${tail}`));
      }
      if (!fs.existsSync(outputPath) || fs.statSync(outputPath).size < 1024) {
        return reject(new Error("FFmpeg produced an empty or corrupted final MP4 file."));
      }
      return resolve(outputPath);
    });

    const onAbort = () => {
      try {
        child.kill("SIGKILL");
      } catch {}
    };
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
  });
}

module.exports = {
  SUPPORTED_STORY_LANGUAGES,
  MAX_STORY_SCENES,
  MIN_STORY_SCENES,
  MIN_SCENE_SEC,
  MAX_SCENE_SEC,
  MAX_OMNI_REFS,
  detectMediaTools,
  getCharacterStoryCapabilities,
  normalizeLanguageInfo,
  validateResolutionDimensions,
  validateCharacterStoryRequest,
  buildFallbackStoryPlan,
  buildCharacterScenePrompt,
  probeVideoStreamInfo,
  stitchScenesWithFfmpeg,
};
