"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const http = require("node:http");
const { spawn } = require("node:child_process");
const engine = require("./city_tts_engine.cjs");

const MAX_SYLLABLES = 64;
const MAX_CLIP_FRAMES = engine.rate * 3;

async function loadModel(directory, expectedVersion) {
  const manifest = fs.readFileSync(path.join(directory, "manifest.json"));
  const version = crypto.createHash("sha256").update(manifest).digest("hex");
  if (expectedVersion && version !== expectedVersion) throw Error("Wrong Putian model revision");
  const model = JSON.parse(manifest.toString("utf8"));
  if (model.schema !== 1 || model.rate !== engine.rate) throw Error("Unsupported Putian model format");
  const pcmPath = path.join(directory, "audio.f32le");
  const bytes = fs.statSync(pcmPath).size;
  const sha = crypto.createHash("sha256");
  for await (const chunk of fs.createReadStream(pcmPath)) sha.update(chunk);
  if (sha.digest("hex") !== model.audio_sha256) throw Error("Putian audio checksum mismatch");
  for (const clip of Object.values(model.clips)) {
    const [offset, frames] = clip;
    if (!Number.isSafeInteger(offset) || offset < 0 || offset % 4 ||
        !Number.isSafeInteger(frames) || frames < 1 || frames > MAX_CLIP_FRAMES || offset + frames * 4 > bytes) {
      throw Error("Invalid Putian audio clip range");
    }
  }
  for (const entry of [...model.entries, ...Object.values(model.wordAudio)]) {
    if (!Object.hasOwn(model.clips, entry.file)) throw Error("Missing Putian audio clip");
  }
  return { ...model, version, audio: fs.openSync(pcmPath, "r") };
}

function publicError(status, message, missing = []) {
  return Object.assign(new Error(message), { status, missing });
}

function plan(model, payload) {
  const { notation, style, text, version } = payload;
  if (version && model.version !== version) throw publicError(409, "音库版本已经更新，请重新合成。");
  if (!new Set(["ipa", "pinyin", "text"]).has(notation) || !new Set(["citation", "connected"]).has(style) ||
      typeof text !== "string" || !text.trim() || [...text].length > 256) {
    throw publicError(400, "请输入 256 字符以内的汉字、IPA 或带调号的拼音。");
  }
  const isText = notation === "text";
  const input = isText ? text : text.replace(/[-‐‑]+/gu, " ").replace(/Ǿ/giu, "");
  const result = isText
    ? engine.readText(input, model.entries, model.lexicon, new Map(), model.wordAudio)
    : engine.read(input, model.entries, notation);
  if (result.missing.length) throw publicError(422, "莆田城里音库缺少对应读音。", result.missing);
  const count = result.parts.filter(part => part.entry).length;
  if (!count || count > MAX_SYLLABLES) throw publicError(400, `一次可合成 1 到 ${MAX_SYLLABLES} 个音节。`);

  const connected = style === "connected";
  const parts = !isText ? result.parts : connected
    ? engine.connectedUnits(result.parts, model.wordAudio) : result.citationParts;
  const ipa = isText ? (connected ? result.ipa : result.citationIpa)
    : result.parts.flatMap(part => part.entry ? [part.entry.ipa] : []).join(" ");
  return { parts, connected, ipa, count, version: model.version };
}

function pcmFor(model, { parts, connected }) {
  const files = new Set(parts.filter(part => part.entry).map(part => part.entry.file));
  const decoded = new Map();
  for (const file of files) {
    const [offset, frames] = model.clips[file];
    const pcm = Buffer.alloc(frames * 4);
    if (fs.readSync(model.audio, pcm, 0, pcm.length, offset) !== pcm.length) throw Error("Truncated Putian clip");
    decoded.set(file, new Float32Array(pcm.buffer, pcm.byteOffset, frames));
  }
  const wave = connected ? engine.joinConnected(parts, decoded) : engine.join(parts, decoded);
  if (wave.length > 48 * engine.rate) throw publicError(400, "这段录音较长，请分段合成。");
  return wave;
}

function encodeMp3(wave) {
  return new Promise((resolve, reject) => {
    const ffmpeg = spawn("ffmpeg", ["-hide_banner", "-loglevel", "error", "-f", "f32le",
      "-ar", String(engine.rate), "-ac", "1", "-i", "pipe:0", "-threads", "1", "-b:a", "64k", "-f", "mp3", "pipe:1"],
    { stdio: ["pipe", "pipe", "ignore"] });
    const chunks = [];
    const timeout = setTimeout(() => ffmpeg.kill(), 8000);
    ffmpeg.stdout.on("data", chunk => chunks.push(chunk));
    ffmpeg.stdin.on("error", reject);
    ffmpeg.on("error", reject);
    ffmpeg.on("close", (code) => {
      clearTimeout(timeout);
      if (code || !chunks.length) reject(Error("MP3 encoding failed"));
      else resolve(Buffer.concat(chunks));
    });
    ffmpeg.stdin.end(Buffer.from(wave.buffer, wave.byteOffset, wave.byteLength));
  });
}

function send(response, status, body, headers = {}) {
  const audio = Buffer.isBuffer(body);
  const payload = audio ? body : Buffer.from(JSON.stringify(body));
  response.writeHead(status, { "Content-Type": audio ? "audio/mpeg" : "application/json; charset=utf-8",
    "Cache-Control": "no-store", "Content-Length": payload.length, ...headers });
  response.end(payload);
}

function createServer(model, secret) {
  const expected = Buffer.from(`Bearer ${secret}`);
  let encoders = 0;
  return http.createServer({ requestTimeout: 15000, headersTimeout: 5000 }, async (request, response) => {
    if (request.method === "GET" && request.url === "/healthz") return send(response, 200, { version: model.version });
    if (request.method !== "POST" || !["/plan", "/speak"].includes(request.url)) return send(response, 404, {});
    const auth = Buffer.from(request.headers.authorization || "");
    if (auth.length !== expected.length || !crypto.timingSafeEqual(auth, expected)) return send(response, 403, {});
    if (!request.headers["content-type"]?.startsWith("application/json")) return send(response, 415, {});
    try {
      const chunks = [];
      let length = 0;
      for await (const chunk of request) {
        length += chunk.length;
        if (length > 8192) throw publicError(413, "合成请求过长。");
        chunks.push(chunk);
      }
      const input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (!input || typeof input !== "object") throw publicError(400, "合成请求格式错误。");
      const reading = plan(model, input);
      if (request.url === "/plan") {
        return send(response, 200, { ipa: reading.ipa, count: reading.count, version: model.version });
      }
      if (encoders >= 4) throw publicError(503, "语音合成繁忙，请稍后再试。");
      encoders++;
      try {
        return send(response, 200, await encodeMp3(pcmFor(model, reading)), { "X-Hinghwa-TTS-Version": model.version });
      } finally {
        encoders--;
      }
    } catch (error) {
      if (error instanceof SyntaxError) send(response, 400, { message: "合成请求格式错误。" });
      else if (error.status) send(response, error.status, { message: error.message, missing: error.missing });
      else {
        console.error("Putian synthesis failed:", error.name);
        send(response, 502, { message: "语音合成暂不可用。" });
      }
    }
  });
}

if (require.main === module) {
  const { CITY_TTS_MODEL_DIR, CITY_TTS_EXPECTED_VERSION, CITY_TTS_SHARED_KEY, CITY_TTS_PORT } = process.env;
  if (!CITY_TTS_MODEL_DIR || !CITY_TTS_EXPECTED_VERSION || !CITY_TTS_SHARED_KEY) {
    throw Error("The Putian model directory, revision, and service key are required");
  }
  loadModel(CITY_TTS_MODEL_DIR, CITY_TTS_EXPECTED_VERSION)
    .then(model => createServer(model, CITY_TTS_SHARED_KEY).listen(Number(CITY_TTS_PORT || 8080), "0.0.0.0"))
    .catch(error => { console.error(error.message); process.exitCode = 1; });
}

module.exports = { loadModel, plan, pcmFor, createServer };
