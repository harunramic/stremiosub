const manifest = {
  id: "org.harun.bhsubs.osdirect",
  version: "3.2.4",
  name: "BHSubs Auto-Sync (Direct API)",
  description: "Zvanični OpenSubtitles REST API + lazy sync ranking + AI ENG->HR prijevod.",
  resources: ["subtitles"],
  types: ["movie", "series"],
  idPrefixes: ["tt"],
  catalogs: []
};

const memoryCache = new Map();
const aiJobsInProgress = new Set();
const syncJobsInProgress = new Set();
const recentRequests = new Set();

let currentKeyIndex = 0;

const SLOT_POLL_MS = 300;
const MAX_MEMORY_ITEMS = 300;
const DEFAULT_SESSION_TTL_MS = 30 * 60 * 1000;
const DEFAULT_SLOT_WAIT_TIMEOUT_MS = 12000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function getConfig(env = {}) {
  const osKeys = [
    env.OS_API_KEY_1,
    env.OS_API_KEY_2
  ].filter(Boolean);

  return {
    kv: env.KV || null,
    osApiKeys: osKeys,
    osUserAgent: env.OS_USER_AGENT || "BHSubs v3.2.2",
    geminiApiKey: env.GEMINI_API_KEY || "",
    geminiModel: env.GEMINI_MODEL || "gemini-3.1-flash-lite",
    enableAiTranslate: env.ENABLE_AI_TRANSLATE !== "false",
    slotWaitTimeoutMs: Number(env.SLOT_WAIT_TIMEOUT_MS || DEFAULT_SLOT_WAIT_TIMEOUT_MS),
    sessionTtlMs: Number(env.SESSION_TTL_MS || DEFAULT_SESSION_TTL_MS)
  };
}

function setMemoryCache(key, value) {
  memoryCache.set(key, value);
  while (memoryCache.size > MAX_MEMORY_ITEMS) {
    const firstKey = memoryCache.keys().next().value;
    memoryCache.delete(firstKey);
  }
}

async function getSubtitleCache(key, cfg) {
  if (memoryCache.has(key)) {
    return memoryCache.get(key);
  }
  if (cfg?.kv) {
    const raw = await cfg.kv.get(`sub:${key}`, { type: "text" });
    if (raw !== null) {
      try {
        const parsed = JSON.parse(raw);
        setMemoryCache(key, parsed);
        return parsed;
      } catch {
        setMemoryCache(key, raw);
        return raw;
      }
    }
  }
  return null;
}

async function setSubtitleCache(key, value, cfg, ttlMs = DEFAULT_SESSION_TTL_MS) {
  setMemoryCache(key, value);
  if (cfg?.kv) {
    const ttlSeconds = Math.max(60, Math.floor(ttlMs / 1000));
    const serialized = typeof value === "string" ? value : JSON.stringify(value);
    await cfg.kv.put(`sub:${key}`, serialized, { expirationTtl: ttlSeconds });
  }
}

async function getSessionState(sessionKey, cfg) {
  const memKey = `sess:${sessionKey}`;
  if (memoryCache.has(memKey)) {
    return memoryCache.get(memKey);
  }
  if (cfg?.kv) {
    const raw = await cfg.kv.get(memKey, { type: "json" });
    if (raw) {
      setMemoryCache(memKey, raw);
      return raw;
    }
  }
  return null;
}

async function setSessionState(sessionKey, patch, cfg, ttlMs = DEFAULT_SESSION_TTL_MS) {
  const memKey = `sess:${sessionKey}`;
  const previous = (await getSessionState(sessionKey, cfg)) || {};
  const merged = { ...previous, ...patch, updatedAt: Date.now() };
  setMemoryCache(memKey, merged);
  if (cfg?.kv) {
    const ttlSeconds = Math.max(60, Math.floor(ttlMs / 1000));
    await cfg.kv.put(memKey, JSON.stringify(merged), { expirationTtl: ttlSeconds });
  }
  return merged;
}

function corsHeaders(extra = {}) {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    ...extra
  };
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: corsHeaders({
      "Content-Type": "application/json; charset=utf-8"
    })
  });
}

function srtResponse(content, filename = "subtitle.srt", status = 200) {
  return new Response(content, {
    status,
    headers: corsHeaders({
      "Content-Type": "text/plain; charset=utf-8",
      "Content-Disposition": `inline; filename="${filename}"`
    })
  });
}

function textResponse(content, status = 200) {
  return new Response(content, {
    status,
    headers: corsHeaders({
      "Content-Type": "text/plain; charset=utf-8"
    })
  });
}

function buildPendingSrt(message = "TITL SE JOŠ OBRAĐUJE...") {
  return ["1", "00:00:00,000 --> 01:00:00,000", message, ""].join("\r\n");
}

async function setAiPendingCache(key, cfg, message = "TITL SE JOŠ PREVODI...") {
  await setSubtitleCache(key, {
    type: "ai_job",
    status: "pending",
    content: buildPendingSrt(message),
    updatedAt: Date.now()
  }, cfg, cfg.sessionTtlMs);
}

async function setAiDoneCache(key, srtText, cfg) {
  await setSubtitleCache(key, {
    type: "ai_job",
    status: "done",
    content: srtText,
    updatedAt: Date.now()
  }, cfg, cfg.sessionTtlMs);
}

async function setAiFailedCache(key, cfg, message = "AI prijevod nije uspio. Pokušaj ponovo za nekoliko sekundi.") {
  await setSubtitleCache(key, {
    type: "ai_job",
    status: "failed",
    content: buildPendingSrt(message),
    updatedAt: Date.now()
  }, cfg, cfg.sessionTtlMs);
}

async function fetchJson(url, options = {}) {
  const res = await fetch(url, options);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function fetchText(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

async function fetchFromOpenSubtitlesDirect(type, id, extra, cfg) {
  if (!cfg.osApiKeys.length) return [];

  const parts = id.split(":");
  const imdbId = parts[0].replace("tt", "");
  const isSeries = parts.length === 3;

  let url = `https://api.opensubtitles.com/api/v1/subtitles?imdb_id=${encodeURIComponent(imdbId)}&languages=en,bs,hr,sr`;
  if (extra?.videoHash) url += `&moviehash=${encodeURIComponent(extra.videoHash)}`;
  if (isSeries) url += `&season_number=${encodeURIComponent(parts[1])}&episode_number=${encodeURIComponent(parts[2])}`;

  const keyIdx = currentKeyIndex % cfg.osApiKeys.length;

  try {
    const data = await fetchJson(url, {
      headers: {
        "Api-Key": cfg.osApiKeys[keyIdx],
        "Content-Type": "application/json",
        "User-Agent": cfg.osUserAgent
      }
    });

    if (!data || !Array.isArray(data.data)) return [];

    return data.data
      .filter((sub) => sub?.attributes?.files?.length)
      .map((sub) => {
        const file = sub.attributes.files[0];
        return {
          id: String(file.file_id),
          file_id: parseInt(file.file_id, 10),
          lang: sub.attributes.language,
          title: sub.attributes.moviehash_match
            ? `[Hash Match] ${sub.attributes.release || "Subtitle"}`
            : (sub.attributes.release || "Subtitle"),
          fps: sub.attributes.fps,
          downloads: sub.attributes.download_count
        };
      });
  } catch (err) {
    console.error("OS API error:", err.message);
    return [];
  }
}

async function downloadSubtitleText(fileId, cfg, isRetry = false, forcedKeyIndex = null) {
  if (!cfg.osApiKeys.length) throw new Error("Nema dostupnog OpenSubtitles API ključa.");
  const keyIndexToUse = forcedKeyIndex !== null
    ? forcedKeyIndex % cfg.osApiKeys.length
    : currentKeyIndex % cfg.osApiKeys.length;

  const response = await fetch("https://api.opensubtitles.com/api/v1/download", {
    method: "POST",
    headers: {
      "Api-Key": cfg.osApiKeys[keyIndexToUse],
      "Content-Type": "application/json",
      "User-Agent": cfg.osUserAgent,
      "Accept": "application/json"
    },
    body: JSON.stringify({ file_id: Number(fileId) })
  });

  if (response.status === 429 || response.status === 403 || response.status === 401) {
    const errorText = await response.text();
    if (!isRetry && cfg.osApiKeys.length > 1) {
      const nextKeyIndex = (keyIndexToUse + 1) % cfg.osApiKeys.length;
      currentKeyIndex = nextKeyIndex;
      return await downloadSubtitleText(fileId, cfg, true, nextKeyIndex);
    }
    throw new Error(`Greška API limita/autentikacije: ${errorText}`);
  }

  if (!response.ok) {
    throw new Error(`Preuzimanje puklo na API-ju sa statusom: ${response.status}`);
  }

  const data = await response.json();
  if (!data?.link) throw new Error("Download link nije pronađen u API odgovoru.");

  const rawText = await fetchText(data.link);
  if (!rawText || rawText.length < 50) throw new Error("Sadržaj titla previše kratak ili prazan.");
  return rawText;
}

function cleanText(text) {
  return String(text || "")
    .replace(/<[^>]*>/g, "")
    .replace(/\{[^}]*\}/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function timeToMs(t) {
  const normalized = t.includes(".") ? t.replace(".", ",") : t;
  const [hms, msPart] = normalized.split(",");
  const [h, m, s] = hms.split(":").map(Number);
  const ms = Number((msPart || "0").padEnd(3, "0"));
  return (((h * 60 + m) * 60) + s) * 1000 + ms;
}

function msToTime(ms) {
  ms = Math.round(ms);
  if (ms < 0) ms = 0;
  const h = Math.floor(ms / 3600000);
  ms %= 3600000;
  const m = Math.floor(ms / 60000);
  ms %= 60000;
  const s = Math.floor(ms / 1000);
  const msRem = ms % 1000;
  const pad = (n, z = 2) => String(n).padStart(z, "0");
  return `${pad(h)}:${pad(m)}:${pad(s)},${pad(msRem, 3)}`;
}

function parseSrt(content) {
  const cues = [];
  const lines = String(content || "").replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  const timeRegex = /(\d{2}:\d{2}:\d{2}[.,]\d{2,3})\s*-->\s*(\d{2}:\d{2}:\d{2}[.,]\d{2,3})/;

  let i = 0;
  while (i < lines.length) {
    const line = (lines[i] || "").trim();
    let timeMatch = null;

    if (line.includes("-->")) {
      timeMatch = line.match(timeRegex);
    } else if (/^\d+$/.test(line) && i + 1 < lines.length) {
      const nextLine = (lines[i + 1] || "").trim();
      if (nextLine.includes("-->")) {
        timeMatch = nextLine.match(timeRegex);
        if (timeMatch) i++;
      }
    }

    if (!timeMatch) {
      i++;
      continue;
    }

    const startTimeMs = timeToMs(timeMatch[1].replace(".", ","));
    const endTimeMs = timeToMs(timeMatch[2].replace(".", ","));

    i++;
    const textLines = [];
    while (i < lines.length) {
      const currentRaw = lines[i] ?? "";
      const current = currentRaw.trim();

      if (current.includes("-->")) break;
      if (/^\d+$/.test(current) && i + 1 < lines.length && (lines[i + 1] || "").includes("-->")) break;

      if (current === "") {
        let j = i + 1;
        while (j < lines.length && (lines[j] || "").trim() === "") j++;
        if (j >= lines.length) break;

        const next = (lines[j] || "").trim();
        const next2 = j + 1 < lines.length ? (lines[j + 1] || "").trim() : "";
        if (next.includes("-->") || (/^\d+$/.test(next) && next2.includes("-->"))) break;

        if (textLines.length) textLines.push("");
        i++;
        continue;
      }

      textLines.push(currentRaw.trimEnd());
      i++;
    }

    const textRaw = textLines.join("\n").trim();
    const textLower = textRaw.toLowerCase();
    if (
      !textRaw ||
      textLower.includes("www.") ||
      textLower.includes("synced by") ||
      textLower.includes("opensubtitles") ||
      textLower.includes("http")
    ) {
      continue;
    }

    if (!cleanText(textRaw).length) continue;
    cues.push({ startTimeMs, endTimeMs, text: textRaw });
  }

  return cues;
}

function toSrt(cues) {
  cues.sort((a, b) => a.startTimeMs - b.startTimeMs);
  let srtText = "";
  let index = 1;

  for (const c of cues) {
    if (c.startTimeMs >= 0 && c.endTimeMs > c.startTimeMs) {
      const safeText = c.text
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l !== "")
        .join("\n");
      srtText += `${index}\r\n${msToTime(c.startTimeMs)} --> ${msToTime(c.endTimeMs)}\r\n${safeText}\r\n\r\n`;
      index++;
    }
  }

  return srtText;
}

function buildSignal(cues, binSize = 100) {
  if (!cues.length) return [];
  const durationMs = cues[cues.length - 1].endTimeMs;
  const numBins = Math.ceil(durationMs / binSize) + 1;
  const signal = new Float32Array(numBins);

  for (const cue of cues) {
    const startBin = Math.floor(cue.startTimeMs / binSize);
    const endBin = Math.floor(cue.endTimeMs / binSize);
    for (let i = startBin; i <= endBin && i < numBins; i++) signal[i] = 1.0;
  }
  return signal;
}

function findBestSignalOffset(refCues, tgtCues, searchWindowMs = 60000) {
  const BIN_SIZE = 100;
  const refSignal = buildSignal(refCues, BIN_SIZE);
  const tgtSignal = buildSignal(tgtCues, BIN_SIZE);
  if (!refSignal.length || !tgtSignal.length) return null;

  const maxShiftBins = Math.floor(searchWindowMs / BIN_SIZE);
  let bestShift = 0;
  let maxScore = -1;

  for (let shift = -maxShiftBins; shift <= maxShiftBins; shift++) {
    let score = 0;
    const startIdx = Math.max(0, -shift);
    const endIdx = Math.min(tgtSignal.length, refSignal.length - shift);
    for (let i = startIdx; i < endIdx; i++) score += tgtSignal[i] * refSignal[i + shift];
    if (score > maxScore) {
      maxScore = score;
      bestShift = shift;
    }
  }

  if (maxScore < 30) return null;
  return bestShift * BIN_SIZE;
}

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function mean(values) {
  if (!values.length) return null;
  return values.reduce((a, b) => a + b, 0) / values.length;
}

function stddev(values, avg = null) {
  if (values.length < 2) return 0;
  const m = avg ?? mean(values);
  const variance = values.reduce((sum, v) => sum + Math.pow(v - m, 2), 0) / values.length;
  return Math.sqrt(variance);
}

function linearRegression(points) {
  if (points.length < 2) return null;
  const n = points.length;
  let sumX = 0;
  let sumY = 0;
  let sumXY = 0;
  let sumXX = 0;

  for (const p of points) {
    sumX += p.x;
    sumY += p.y;
    sumXY += p.x * p.y;
    sumXX += p.x * p.x;
  }

  const denom = n * sumXX - sumX * sumX;
  if (Math.abs(denom) < 1e-9) return null;

  const a = (n * sumXY - sumX * sumY) / denom;
  const b = (sumY - a * sumX) / n;

  let ssTot = 0;
  let ssRes = 0;
  const yMean = sumY / n;

  for (const p of points) {
    const pred = a * p.x + b;
    ssTot += Math.pow(p.y - yMean, 2);
    ssRes += Math.pow(p.y - pred, 2);
  }

  const r2 = ssTot > 0 ? 1 - ssRes / ssTot : 1;
  return { a, b, r2 };
}

function pickSampleAnchors(cues, sampleCount = 7) {
  if (cues.length < sampleCount) return cues.map((c) => c.startTimeMs);
  const first = cues[0].startTimeMs;
  const last = cues[cues.length - 1].startTimeMs;
  const span = Math.max(1, last - first);
  const anchors = [];
  for (let i = 0; i < sampleCount; i++) anchors.push(first + span * (i / (sampleCount - 1)));
  return anchors;
}

function getCueWindowAroundTime(cues, centerMs, radiusMs = 90000) {
  const minT = centerMs - radiusMs;
  const maxT = centerMs + radiusMs;
  return cues.filter((c) => c.startTimeMs >= minT && c.startTimeMs <= maxT);
}

function computeAdvancedSync(referenceCues, targetCues) {
  const MIN_TIME_MS = 120000;
  const SAMPLE_COUNT = 7;
  const WINDOW_RADIUS_MS = 90000;
  const OUTLIER_TOLERANCE_MS = 1200;

  const refAll = referenceCues.filter((c) => c.startTimeMs >= MIN_TIME_MS);
  const tgtAll = targetCues.filter((c) => c.startTimeMs >= MIN_TIME_MS);

  if (refAll.length < 40 || tgtAll.length < 40) {
    const fallbackOffset = findBestSignalOffset(refAll, tgtAll, 120000);
    if (fallbackOffset === null) return null;
    return { type: "offset", shiftMs: fallbackOffset, confidence: 0.55 };
  }

  const anchors = pickSampleAnchors(tgtAll, SAMPLE_COUNT);
  let samples = [];

  for (const anchorMs of anchors) {
    const tgtWindow = getCueWindowAroundTime(tgtAll, anchorMs, WINDOW_RADIUS_MS);
    if (tgtWindow.length < 12) continue;
    const offset = findBestSignalOffset(refAll, tgtWindow, 120000);
    if (offset === null) continue;
    samples.push({ tgtAnchorMs: anchorMs, refAnchorMs: anchorMs + offset, offsetMs: offset });
  }

  if (samples.length < 4) {
    const fallbackOffset = findBestSignalOffset(refAll, tgtAll, 120000);
    if (fallbackOffset === null) return null;
    return { type: "offset", shiftMs: fallbackOffset, confidence: 0.45 };
  }

  const med = median(samples.map((s) => s.offsetMs));
  samples = samples.filter((s) => Math.abs(s.offsetMs - med) <= OUTLIER_TOLERANCE_MS);

  if (samples.length < 4) {
    const fallbackOffset = findBestSignalOffset(refAll, tgtAll, 120000);
    if (fallbackOffset === null) return null;
    return { type: "offset", shiftMs: fallbackOffset, confidence: 0.4 };
  }

  const fit = linearRegression(samples.map((s) => ({ x: s.tgtAnchorMs, y: s.refAnchorMs })));
  if (!fit) return { type: "offset", shiftMs: median(samples.map((s) => s.offsetMs)), confidence: 0.5 };

  const ratio = fit.a;
  const intercept = fit.b;
  const residualOffsets = samples.map((s) => s.refAnchorMs - (ratio * s.tgtAnchorMs + intercept));
  const residualStd = stddev(residualOffsets);
  const sampleCoverage = samples.length / SAMPLE_COUNT;
  const driftMs = Math.abs((ratio - 1) * (tgtAll[tgtAll.length - 1].startTimeMs - tgtAll[0].startTimeMs));

  let confidence = 1.0;
  confidence -= Math.min(0.35, residualStd / 2500);
  confidence -= Math.min(0.2, 1 - sampleCoverage);
  confidence -= fit.r2 < 0.9 ? 0.9 - fit.r2 : 0;
  confidence = Math.max(0, Math.min(1, confidence));

  if (confidence < 0.55) return null;

  if (Math.abs(ratio - 1) < 0.0015 || driftMs < 1200) {
    return { type: "offset", shiftMs: median(samples.map((s) => s.offsetMs)), confidence };
  }

  if (ratio > 0.95 && ratio < 1.05) {
    return {
      type: "stretch",
      ratio,
      baseTgtMs: tgtAll[0].startTimeMs,
      baseRefMs: ratio * tgtAll[0].startTimeMs + intercept,
      confidence
    };
  }

  return null;
}

function applySyncAndWatermark(cues, syncData) {
  let adjustedCues = cues.map((c) => {
    let newStart;
    let newEnd;

    if (syncData.type === "stretch") {
      newStart = (c.startTimeMs - syncData.baseTgtMs) * syncData.ratio + syncData.baseRefMs;
      newEnd = (c.endTimeMs - syncData.baseTgtMs) * syncData.ratio + syncData.baseRefMs;
    } else {
      newStart = c.startTimeMs + syncData.shiftMs;
      newEnd = c.endTimeMs + syncData.shiftMs;
    }

    return { startTimeMs: newStart, endTimeMs: newEnd, text: c.text };
  });

  adjustedCues = adjustedCues.filter((c) => c.startTimeMs >= 5500);

  let watermarkText = "";
  if (syncData.type === "stretch") {
    watermarkText = `[BHSubs: Titl sinhronizovan + Framerate popravljen (Conf: ${(syncData.confidence * 100).toFixed(0)}%)]`;
  } else {
    const shiftSecNum = syncData.shiftMs / 1000;
    const shiftSec = shiftSecNum.toFixed(1);
    watermarkText = `[BHSubs: Titl sinhronizovan (${shiftSecNum > 0 ? "+" : ""}${shiftSec}s, Conf: ${(syncData.confidence * 100).toFixed(0)}%)]`;
  }

  const firstRealCueStart = adjustedCues.length > 0 ? adjustedCues[0].startTimeMs : 10000;
  adjustedCues.unshift({
    startTimeMs: firstRealCueStart > 6000 ? firstRealCueStart - 5000 : 500,
    endTimeMs: firstRealCueStart > 6000 ? firstRealCueStart - 1000 : 4500,
    text: `<i><b>${watermarkText}</b></i>`
  });

  return adjustedCues;
}

function stripSrtForTranslation(cues) {
  return cues.map((cue, index) => ({
    index,
    text: cue.text
      .split("\n")
      .map((line) => cleanText(line))
      .filter(Boolean)
      .join("\n")
  }));
}

function sanitizeTranslatedText(text) {
  return String(text || "").replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();
}

function rebuildTranslatedSrt(originalCues, translatedItems) {
  const translatedMap = new Map(translatedItems.map((item) => [item.index, item.text]));
  const rebuilt = originalCues.map((cue, idx) => ({
    startTimeMs: cue.startTimeMs,
    endTimeMs: cue.endTimeMs,
    text: translatedMap.get(idx) || cue.text
  }));
  return toSrt(rebuilt);
}

function buildTranslationPayload(cues) {
  const cleaned = stripSrtForTranslation(cues).filter((x) => x.text && x.text.trim().length > 0);
  return {
    lines: cleaned.map((item, idx) => ({
      index: item.index,
      text: item.text,
      previous: idx > 0 ? cleaned[idx - 1].text : "",
      next: idx < cleaned.length - 1 ? cleaned[idx + 1].text : ""
    }))
  };
}

async function translateCuesWithGeminiToCroatian(cues, cfg) {
  if (!cfg.geminiApiKey) throw new Error("GEMINI_API_KEY nije postavljen.");
  const payload = buildTranslationPayload(cues);
  if (!payload.lines.length) throw new Error("Nema tekstualnih linija za AI prevođenje.");

  const responseSchema = {
    type: "object",
    properties: {
      lines: {
        type: "array",
        items: {
          type: "object",
          properties: {
            index: { type: "integer" },
            text: { type: "string" }
          },
          required: ["index", "text"]
        }
      }
    },
    required: ["lines"]
  };

  const prompt = `
You are a professional subtitle translator.

Translate the provided subtitle lines from English to Croatian.

Rules:
- Return ONLY valid JSON.
- Do not add markdown fences.
- Preserve the same array length and same indexes.
- Translate only the "text" field.
- Ignore "previous" and "next" as output fields; use them only as context.
- Keep subtitle phrasing natural, concise, and readable.
- Keep line breaks where appropriate for subtitles.
- Do not censor profanity.
- Do not explain anything.
- Adapt grammar naturally for Croatian.
- Preserve meaning over literal wording.
- Do not translate word-for-word if it sounds unnatural.
- Use the surrounding subtitle context to infer who is speaking, who they are speaking to, and the scene meaning.
- Choose masculine, feminine, or neutral forms based on context.
- If gender is unclear, prefer the most natural Croatian wording possible.
- Never force a masculine form just because the source language is English.
- Keep idioms, slang, and emotional tone natural in Croatian.
- For short subtitle lines, prefer natural spoken Croatian over formal written Croatian.
- If the line is vague, use previous and next subtitle lines before deciding the translation.
- If the line can be translated in multiple ways, choose the version that sounds most natural in spoken Croatian.

Expected JSON format:
{
  "lines": [
    { "index": 0, "text": "..." }
  ]
}

Input JSON:
${JSON.stringify(payload)}
  `.trim();

  const response = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${cfg.geminiModel}:generateContent?key=${cfg.geminiApiKey}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: {
          temperature: 0.2,
          topP: 0.9,
          maxOutputTokens: 65536,
          responseMimeType: "application/json",
          responseSchema
        }
      })
    }
  );

  if (!response.ok) {
    const err = await response.text();
    throw new Error(`Gemini API error ${response.status}: ${err}`);
  }

  const data = await response.json();
  const rawText = data?.candidates?.[0]?.content?.parts?.map((p) => p?.text || "").join("").trim();
  if (!rawText) throw new Error("Gemini nije vratio sadržaj.");

  const parsed = JSON.parse(rawText);
  if (!parsed || !Array.isArray(parsed.lines)) throw new Error("Gemini JSON nema polje lines.");

  const translatedItems = parsed.lines
    .filter((item) => item && Number.isInteger(item.index))
    .map((item) => ({ index: item.index, text: sanitizeTranslatedText(item.text) }));

  return rebuildTranslatedSrt(cues, translatedItems);
}

async function translateCuesWithGeminiRetry(cues, cfg, maxAttempts = 3) {
  let lastError = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await translateCuesWithGeminiToCroatian(cues, cfg);
    } catch (e) {
      lastError = e;
      const msg = String(e.message || "");
      const isRetriable =
        msg.includes("Gemini API error 503") ||
        msg.includes('"status": "UNAVAILABLE"') ||
        msg.includes("Gemini API error 429");

      if (!isRetriable || attempt === maxAttempts) break;
      await sleep(1500 * attempt);
    }
  }

  throw lastError;
}

function startAiTranslationJob(aiCacheKey, refCues, cfg) {
  if (!aiCacheKey || !refCues?.length) return;
  if (aiJobsInProgress.has(aiCacheKey)) return;

  aiJobsInProgress.add(aiCacheKey);

  return (async () => {
    try {
      const existing = await getSubtitleCache(aiCacheKey, cfg);
      if (existing && typeof existing === "object" && existing.status === "done") return;

      await setAiPendingCache(aiCacheKey, cfg, "TITL SE JOŠ PREVODI...");
      const translatedSrt = await translateCuesWithGeminiRetry(refCues, cfg, 3);
      await setAiDoneCache(aiCacheKey, translatedSrt, cfg);
    } catch {
      await setAiFailedCache(aiCacheKey, cfg, "AI prijevod nije uspio. Pokušaj ponovo za nekoliko sekundi.");
    } finally {
      aiJobsInProgress.delete(aiCacheKey);
    }
  })();
}

function getStandardLang(langStr) {
  const l = String(langStr || "").toLowerCase();
  if (l.includes("hr") || l.includes("cro")) return "hrv";
  if (l.includes("sr") || l.includes("ser")) return "srp";
  return "bos";
}

function buildMetaRank(sub, extra = {}) {
  const title = String(sub.title || "").toLowerCase();
  const streamFile = extra?.filename ? String(extra.filename).toLowerCase() : "";
  const streamIsWeb = streamFile.includes("web");
  const streamIsBluray = streamFile.includes("bluray") || streamFile.includes("brrip");
  const streamIsTv = streamFile.includes("hdtv") || streamFile.includes("tvrip");
  const hashBoost = title.includes("hash match") ? 1000000 : 0;

  let formatBoost = 0;
  if (streamFile) {
    const matchesFormat =
      (streamIsWeb && title.includes("web")) ||
      (streamIsBluray && (title.includes("bluray") || title.includes("brrip"))) ||
      (streamIsTv && (title.includes("hdtv") || title.includes("tvrip")));
    if (matchesFormat) formatBoost = 200000;
  }

  const downloads = parseInt(sub.downloads, 10) || 0;
  return hashBoost + formatBoost + downloads;
}

function buildSessionKey(type, id, extra = {}) {
  return `${type}:${id}:${extra?.videoHash || "nohash"}:${extra?.filename || "nofile"}`;
}

async function buildReferenceSubtitle(engSubs, cfg) {
  let refCues = [];
  let refSubtitleText = "";
  let refSubtitleMeta = null;
  const topEngSubs = engSubs.slice(0, 3);

  for (let i = 0; i < topEngSubs.length; i++) {
    try {
      const text = await downloadSubtitleText(topEngSubs[i].file_id, cfg, false, 0);
      const cues = parseSrt(text);

      if (cues.length > 50) {
        refCues = cues;
        refSubtitleText = text;
        refSubtitleMeta = topEngSubs[i];
        break;
      }
    } catch {
      // Probaj sljedeći ENG titl
    }

    if (i < topEngSubs.length - 1) await sleep(350);
  }

  return { refCues, refSubtitleText, refSubtitleMeta };
}

async function resolveSyncCandidatesForSession(sessionKey, cfg) {
  const state = await getSessionState(sessionKey, cfg);
  if (!state || state.syncReady) return;
  if (syncJobsInProgress.has(sessionKey)) return;

  syncJobsInProgress.add(sessionKey);

  try {
    const { bhsSubs = [], refCues = [], host, protocol } = state;
    const bhsResults = [];
    const chunkSize = 2;

    for (let i = 0; i < bhsSubs.length; i += chunkSize) {
      const chunk = bhsSubs.slice(i, i + chunkSize);
      const chunkIndex = Math.floor(i / chunkSize);
      const apiKeyIndex = chunkIndex % 2 === 0 ? 1 : 0;

      const chunkPromises = chunk.map(async (s) => {
        try {
          const text = await downloadSubtitleText(s.file_id, cfg, false, apiKeyIndex);
          return { subMeta: s, text };
        } catch {
          return null;
        }
      });

      const resolvedChunk = (await Promise.all(chunkPromises)).filter(Boolean);
      bhsResults.push(...resolvedChunk);
      if (i + chunkSize < bhsSubs.length) await sleep(200);
    }

    const syncCandidates = [];
    const originalMap = {};

    for (const sub of bhsSubs) {
      const originalKey = `origfile:${sub.file_id}`;
      originalMap[sub.file_id] = {
        cacheKey: originalKey,
        url: `${protocol}://${host}/download/${encodeURIComponent(originalKey)}.srt`,
        lang: getStandardLang(sub.lang),
        title: `[Original] ${sub.title || "Subtitle"}`,
        subMeta: sub
      };
    }

    for (const { subMeta, text } of bhsResults) {
      const originalKey = `origfile:${subMeta.file_id}`;
      await setSubtitleCache(originalKey, text, cfg, cfg.sessionTtlMs);

      const bhsCues = parseSrt(text);
      const syncData = refCues.length > 0 ? computeAdvancedSync(refCues, bhsCues) : null;
      if (syncData === null) continue;

      const adjustedCues = applySyncAndWatermark(bhsCues, syncData);
      const adjustedSrt = toSrt(adjustedCues);
      const syncedKey = `syncfile:${sessionKey}:${subMeta.file_id}`;
      await setSubtitleCache(syncedKey, adjustedSrt, cfg, cfg.sessionTtlMs);

      let fixTypeInfo = "";
      let sortScore = 0;
      if (syncData.type === "stretch") {
        fixTypeInfo = "FPS Stretch";
        sortScore = 2;
      } else {
        const shiftSecNum = syncData.shiftMs / 1000;
        const shiftSec = shiftSecNum.toFixed(1);
        fixTypeInfo = `Sync ${shiftSecNum > 0 ? "+" : ""}${shiftSec}s`;
        sortScore = Math.abs(syncData.shiftMs) < 500 ? 0 : 1;
      }

      syncCandidates.push({
        file_id: subMeta.file_id,
        lang: getStandardLang(subMeta.lang),
        title: `[Auto-Sync | ${fixTypeInfo}] ${subMeta.title || "Subtitle"}`,
        sortScore,
        url: `${protocol}://${host}/download/${encodeURIComponent(syncedKey)}.srt`,
        subMeta,
        syncData
      });
    }

    syncCandidates.sort((a, b) => {
      if (a.sortScore !== b.sortScore) return a.sortScore - b.sortScore;
      return (parseInt(b.subMeta?.downloads, 10) || 0) - (parseInt(a.subMeta?.downloads, 10) || 0);
    });

    const syncSlots = {};
    for (let i = 0; i < 6; i++) {
      syncSlots[String(i + 1)] = syncCandidates[i] || null;
    }

    await setSessionState(sessionKey, {
      originalMap,
      syncCandidates,
      syncSlots,
      syncReady: true,
      syncFinishedAt: Date.now()
    }, cfg, cfg.sessionTtlMs);

    const finalState = await getSessionState(sessionKey, cfg);
    if (
      cfg.enableAiTranslate &&
      cfg.geminiApiKey &&
      finalState?.refCues?.length > 0 &&
      finalState?.refSubtitleMeta
    ) {
      const aiCacheKey = `aihr:${sessionKey}:${finalState.refSubtitleMeta.file_id}`;
      if (!(await getSubtitleCache(aiCacheKey, cfg))) {
        await setAiPendingCache(aiCacheKey, cfg, "TITL SE JOŠ PREVODI...");
      }
      const aiPromise = startAiTranslationJob(aiCacheKey, finalState.refCues, cfg);
      await setSessionState(sessionKey, { aiCacheKey }, cfg, cfg.sessionTtlMs);
      if (aiPromise) await aiPromise;
    }
  } catch {
    await setSessionState(sessionKey, {
      syncReady: true,
      syncCandidates: [],
      syncSlots: {}
    }, cfg, cfg.sessionTtlMs);
  } finally {
    syncJobsInProgress.delete(sessionKey);
  }
}

async function getResolvedSlotCacheKey(sessionKey, slotNo, cfg) {
  const state = await getSessionState(sessionKey, cfg);
  const resolved = state?.syncSlots?.[String(slotNo)] || null;
  if (!resolved?.url) return null;

  const marker = "/download/";
  const idx = resolved.url.indexOf(marker);
  if (idx === -1) return null;

  return decodeURIComponent(resolved.url.slice(idx + marker.length).replace(/\.srt$/, ""));
}

async function getResolvedSlotContent(sessionKey, slotNo, cfg) {
  const cacheKey = await getResolvedSlotCacheKey(sessionKey, slotNo, cfg);
  if (!cacheKey) return null;

  const cachedEntry = await getSubtitleCache(cacheKey, cfg);
  if (!cachedEntry) return null;
  return typeof cachedEntry === "string" ? cachedEntry : cachedEntry.content;
}

async function waitForResolvedSlot(sessionKey, slotNo, timeoutMs, cfg) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const content = await getResolvedSlotContent(sessionKey, slotNo, cfg);
    if (content) return content;

    const state = await getSessionState(sessionKey, cfg);
    if (state?.syncReady) break;

    await sleep(SLOT_POLL_MS);
  }

  return getResolvedSlotContent(sessionKey, slotNo, cfg);
}

function parseExtraSegment(extraRaw = "") {
  const cleaned = decodeURIComponent(String(extraRaw || "").replace(/\.json$/i, ""));
  if (!cleaned) return {};
  const extra = {};
  for (const part of cleaned.split("&")) {
    const eqIdx = part.indexOf("=");
    if (eqIdx > 0) {
      const k = part.slice(0, eqIdx);
      const v = part.slice(eqIdx + 1);
      extra[k] = v;
    }
  }
  return extra;
}

async function handleSubtitlesRequest(type, id, extra, host, protocol, cfg, ctx) {
  const requestKey = `${type}:${id}:${extra?.videoHash || ""}:${extra?.filename || ""}`;
  if (recentRequests.has(requestKey)) {
    return { subtitles: [] };
  }
  recentRequests.add(requestKey);
  setTimeout(() => recentRequests.delete(requestKey), 5000);

  const sourceSubs = await fetchFromOpenSubtitlesDirect(type, id, extra || {}, cfg);
  if (!sourceSubs.length) return { subtitles: [] };

  const bhsLangs = ["bs", "hr", "sr"];
  const engLangs = ["en"];
  const bhsSubs = [];
  const engSubs = [];

  for (const s of sourceSubs) {
    const lang = String(s.lang || "").toLowerCase();
    if (bhsLangs.some((l) => lang.includes(l))) bhsSubs.push(s);
    if (engLangs.some((l) => lang.includes(l))) engSubs.push(s);
  }

  bhsSubs.sort((a, b) => buildMetaRank(b, extra || {}) - buildMetaRank(a, extra || {}));
  if (bhsSubs.length > 6) bhsSubs.length = 6;

  if (engSubs.length > 0) {
    const streamFile = extra?.filename ? String(extra.filename).toLowerCase() : "";
    const streamIsWeb = streamFile.includes("web");
    const streamIsBluray = streamFile.includes("bluray") || streamFile.includes("brrip");
    const streamIsTv = streamFile.includes("hdtv") || streamFile.includes("tvrip");

    engSubs.sort((a, b) => {
      const titleA = String(a.title || "").toLowerCase();
      const titleB = String(b.title || "").toLowerCase();
      const aIsHash = titleA.includes("hash match");
      const bIsHash = titleB.includes("hash match");

      if (aIsHash && !bIsHash) return -1;
      if (bIsHash && !aIsHash) return 1;

      if (streamFile) {
        const aMatchesFormat =
          (streamIsWeb && titleA.includes("web")) ||
          (streamIsBluray && (titleA.includes("bluray") || titleA.includes("brrip"))) ||
          (streamIsTv && (titleA.includes("hdtv") || titleA.includes("tvrip")));

        const bMatchesFormat =
          (streamIsWeb && titleB.includes("web")) ||
          (streamIsBluray && (titleB.includes("bluray") || titleB.includes("brrip"))) ||
          (streamIsTv && (titleB.includes("hdtv") || titleB.includes("tvrip")));

        if (aMatchesFormat && !bMatchesFormat) return -1;
        if (bMatchesFormat && !aMatchesFormat) return 1;
      }

      return (parseInt(b.downloads, 10) || 0) - (parseInt(a.downloads, 10) || 0);
    });
  }

  const { refCues, refSubtitleText, refSubtitleMeta } = await buildReferenceSubtitle(engSubs, cfg);
  const sessionKey = buildSessionKey(type, id, extra || {});

  await setSessionState(sessionKey, {
    sessionKey,
    type,
    id,
    extra: extra || {},
    bhsSubs,
    engSubs,
    refCues,
    refSubtitleText,
    refSubtitleMeta,
    syncReady: false,
    syncCandidates: [],
    syncSlots: {},
    host,
    protocol
  }, cfg, cfg.sessionTtlMs);

  const finalSubtitles = [];

  for (let idx = 0; idx < bhsSubs.length; idx++) {
    const subMeta = bhsSubs[idx];
    const slotNo = idx + 1;
    finalSubtitles.push({
      id: `lazy_sync_${sessionKey}_${slotNo}`,
      url: `${protocol}://${host}/lazy/${encodeURIComponent(sessionKey)}/sync/${slotNo}.srt`,
      lang: getStandardLang(subMeta.lang),
      title: `[Auto-Sync | Slot ${slotNo}] ${subMeta.title || "Subtitle"}`,
      sortScore: slotNo - 1
    });
  }

  for (const subMeta of bhsSubs) {
    finalSubtitles.push({
      id: `lazy_orig_${sessionKey}_${subMeta.file_id}`,
      url: `${protocol}://${host}/lazy/${encodeURIComponent(sessionKey)}/orig/${subMeta.file_id}.srt`,
      lang: getStandardLang(subMeta.lang),
      title: `[Original] ${subMeta.title || "Subtitle"}`,
      sortScore: 100
    });
  }

  if (cfg.enableAiTranslate && refCues.length > 0 && cfg.geminiApiKey && refSubtitleMeta) {
    const aiCacheKey = `aihr:${sessionKey}:${refSubtitleMeta.file_id}`;
    finalSubtitles.push({
      id: aiCacheKey,
      url: `${protocol}://${host}/lazy/${encodeURIComponent(sessionKey)}/ai/${encodeURIComponent(aiCacheKey)}.srt`,
      lang: "hrv",
      title: `[AI Translate | HR | Gemini] ${refSubtitleMeta.title || "English Reference Subtitle"}`,
      sortScore: 500
    });
  }

  if (!finalSubtitles.length && refSubtitleText) {
    const fallbackId = `fallback_ref_${Date.now()}`;
    await setSubtitleCache(fallbackId, refSubtitleText, cfg, cfg.sessionTtlMs);
    finalSubtitles.push({
      id: fallbackId,
      url: `${protocol}://${host}/download/${fallbackId}.srt`,
      lang: "eng",
      title: `[Fallback Reference] ${refSubtitleMeta?.title || "English Reference Subtitle"}`,
      sortScore: 999
    });
  }

  finalSubtitles.sort((a, b) => a.sortScore - b.sortScore);
  const subtitles = finalSubtitles.map((s) => {
    const { sortScore, ...rest } = s;
    return rest;
  });

  const bgPromise = resolveSyncCandidatesForSession(sessionKey, cfg);
  if (ctx?.waitUntil) ctx.waitUntil(bgPromise);

  return { subtitles };
}

function renderHomePage(host) {
  const stremioLink = `stremio://${host}/manifest.json`;
  return new Response(`
    <!DOCTYPE html>
    <html lang="hr">
      <body style="font-family: sans-serif; display: flex; flex-direction: column; align-items: center; justify-content: center; height: 100vh; margin: 0; background-color: #1a1a1a; color: white; text-align: center; padding: 16px;">
        <h1>BHSubs Auto-Sync (v3.2.4)</h1>
        <p>OpenSubtitles Auto-Sync + lazy wait + final batch ranking + Gemini ENG→HR prijevod</p>
        <a href="${stremioLink}" style="background-color: #e63946; color: white; padding: 15px 30px; text-decoration: none; border-radius: 5px; font-weight: bold; font-size: 18px; margin-top: 20px;">
          Install Addon
        </a>
      </body>
    </html>
  `, {
    status: 200,
    headers: corsHeaders({ "Content-Type": "text/html; charset=utf-8" })
  });
}

export default {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders() });
    }

    const url = new URL(request.url);
    const pathname = url.pathname;
    const host = url.host;
    const protocol = url.protocol.replace(":", "") || "https";
    const cfg = getConfig(env);

    try {
      if (pathname === "/" || pathname === "") {
        return renderHomePage(host);
      }

      if (pathname === "/manifest.json") {
        return jsonResponse(manifest);
      }

      const subMatch = pathname.match(/^\/subtitles\/([^/]+)\/([^/]+)(?:\/(.+?))?\.json$/);
      if (subMatch) {
        const [, type, rawId, extraRaw] = subMatch;
        const id = decodeURIComponent(rawId);
        const extra = parseExtraSegment(extraRaw || "");
        const result = await handleSubtitlesRequest(type, id, extra, host, protocol, cfg, ctx);
        return jsonResponse(result);
      }

      const dlMatch = pathname.match(/^\/download\/(.+)\.srt$/);
      if (dlMatch) {
        const subId = decodeURIComponent(dlMatch[1]);
        const cachedEntry = await getSubtitleCache(subId, cfg);
        if (!cachedEntry) return textResponse("Subtitle not found or expired.", 404);
        const content = typeof cachedEntry === "string" ? cachedEntry : cachedEntry.content;
        return srtResponse(content, `${subId}.srt`);
      }

      const syncMatch = pathname.match(/^\/lazy\/([^/]+)\/sync\/(\d+)\.srt$/);
      if (syncMatch) {
        const sessionKey = decodeURIComponent(syncMatch[1]);
        const slotNo = syncMatch[2];
        const state = await getSessionState(sessionKey, cfg);
        if (!state) return textResponse("Session not found.", 404);

        const resolvedContent = await waitForResolvedSlot(sessionKey, slotNo, cfg.slotWaitTimeoutMs, cfg);
        if (resolvedContent) {
          return srtResponse(resolvedContent, `sync_${slotNo}.srt`);
        }

        const fallbackMeta = state.bhsSubs?.[Number(slotNo) - 1];
        if (!fallbackMeta) return textResponse("Slot not found.", 404);

        const originalCacheKey = `origfile:${fallbackMeta.file_id}`;
        let original = await getSubtitleCache(originalCacheKey, cfg);
        if (!original) {
          original = await downloadSubtitleText(fallbackMeta.file_id, cfg);
          await setSubtitleCache(originalCacheKey, original, cfg, cfg.sessionTtlMs);
        }

        const originalContent = typeof original === "string" ? original : original.content;
        return srtResponse(originalContent, `orig_${fallbackMeta.file_id}.srt`);
      }

      const origMatch = pathname.match(/^\/lazy\/([^/]+)\/orig\/([^/]+)\.srt$/);
      if (origMatch) {
        const fileId = decodeURIComponent(origMatch[2]);
        const cacheKey = `origfile:${fileId}`;
        let cachedEntry = await getSubtitleCache(cacheKey, cfg);

        if (!cachedEntry) {
          const raw = await downloadSubtitleText(fileId, cfg);
          await setSubtitleCache(cacheKey, raw, cfg, cfg.sessionTtlMs);
          cachedEntry = raw;
        }

        const subContent = typeof cachedEntry === "string" ? cachedEntry : cachedEntry.content;
        return srtResponse(subContent, `orig_${fileId}.srt`);
      }

      const aiMatch = pathname.match(/^\/lazy\/([^/]+)\/ai\/(.+)\.srt$/);
      if (aiMatch) {
        const sessionKey = decodeURIComponent(aiMatch[1]);
        const aiCacheKey = decodeURIComponent(aiMatch[2]);
        const state = await getSessionState(sessionKey, cfg);
        if (!state) return textResponse("Session not found.", 404);

        const started = Date.now();
        while (Date.now() - started < cfg.slotWaitTimeoutMs) {
          const currentState = await getSessionState(sessionKey, cfg);
          if (currentState?.syncReady === true) break;
          await sleep(SLOT_POLL_MS);
        }

        if (!(await getSubtitleCache(aiCacheKey, cfg)) && state.refCues?.length) {
          await setAiPendingCache(aiCacheKey, cfg, "TITL SE JOŠ PREVODI...");
          const aiJob = startAiTranslationJob(aiCacheKey, state.refCues, cfg);
          if (aiJob && ctx?.waitUntil) ctx.waitUntil(aiJob);
        }

        const current = await getSubtitleCache(aiCacheKey, cfg);
        const subContent = typeof current === "string"
          ? current
          : current?.content || buildPendingSrt("TITL SE JOŠ PREVODI...");

        return srtResponse(subContent, `ai_hr.srt`);
      }

      return textResponse("Not found", 404);
    } catch (err) {
      return textResponse(`Greška u Workeru: ${err.message}`, 500);
    }
  }
};