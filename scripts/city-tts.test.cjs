"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { loadModel, plan, pcmFor } = require("../hinghwa-dict-backend/word/pronunciation/city_tts_server.cjs");

const digest = bytes => crypto.createHash("sha256").update(bytes).digest("hex");

test("Putian release verifies the pack and plans IPA, pinyin, and spoken text", async (context) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "putian-ci-"));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const wave = new Float32Array(2400);
  for (let i = 0; i < wave.length; i++) wave[i] = 0.1 * Math.sin(i / 16);
  const pcm = Buffer.from(wave.buffer);
  fs.writeFileSync(path.join(directory, "audio.f32le"), pcm);
  const syllables = [["cai2", "tsʰai13"], ["dau5", "tau11"], ["ging1", "kiŋ533"], ["dua4", "tua42"]];
  const manifest = Buffer.from(JSON.stringify({
    schema: 1, rate: 16000, audio_sha256: digest(pcm), clips: { fixture: [0, wave.length] },
    entries: syllables.map(([spelling, ipa]) => ({ spelling, ipa, file: "fixture" })),
    lexicon: { 今旦: [[["kiŋ533", "tua42"], "词表"]] },
    wordAudio: { 今旦: { sounds: ["kin13", "nua42"], file: "fixture", source: "词音", origin: "真人词音" } },
  }));
  fs.writeFileSync(path.join(directory, "manifest.json"), manifest);
  const version = digest(manifest);
  const model = await loadModel(directory, version);
  context.after(() => fs.closeSync(model.audio));

  assert.equal(plan(model, { notation: "ipa", style: "citation", text: "t͡sʰai¹³" }).ipa, "tsʰai13");
  assert.equal(plan(model, { notation: "pinyin", style: "citation", text: "dao5" }).ipa, "tau11");
  assert.equal(plan(model, { notation: "pinyin", style: "citation", text: "dau5" }).ipa, "tau11");
  const spoken = plan(model, { notation: "text", style: "connected", text: "今旦。" });
  assert.equal(spoken.ipa, "kin13 nua42 。");
  assert.equal(spoken.parts[0].wholeWord, true);
  assert.equal(spoken.count, 2);
  assert.ok(pcmFor(model, spoken).some(sample => sample !== 0));
  assert.equal(plan(model, { notation: "text", style: "citation", text: "今旦。" }).ipa, "kiŋ533 tua42 。");
  assert.throws(() => plan(model, { notation: "pinyin", style: "citation", text: "cai3" }), { status: 422 });
  assert.throws(() => plan(model, { notation: "pinyin", style: "citation", text: "cai2", version: "old" }), { status: 409 });
  await assert.rejects(loadModel(directory, "changed"), /revision/);
  fs.writeFileSync(path.join(directory, "audio.f32le"), Buffer.alloc(pcm.length));
  await assert.rejects(loadModel(directory, version), /checksum/);
});
