const PutianSynth = (() => {
  "use strict";
  const rate = 16000;
  const toneDigits = "¹²³⁴⁵˩˨˧˦˥";
  const replacements = "1234512345";
  const pauseMs = {
    "、": 110, ",": 145, "，": 145, ";": 190, "；": 190, ":": 190, "：": 190,
    ".": 280, "．": 280, "。": 280, "?": 280, "？": 280, "!": 280, "！": 280,
    "…": 300, "—": 190, "|": 180, "\n": 300,
  };
  // Word budgets based on uninterrupted city survey takes. The parts were
  // apportioned by the approximate syllable boundary, with room for attacks.
  const wordTimings = new Map([
    ["落雨", ["lo42 ɔu21", [196, 221]]],
    ["天时", ["tʰiŋ21 ni13", [250, 251]]],
    ["今旦", ["kiŋ55 nua42", [180, 202]]],
  ]);
  const pinyinFinals = new Map([["au", "ao"], ["ieu", "ieo"], ["yor", "yo"], ["yorng", "yong"], ["yorh", "yoh"]]);

  function officialSpelling(spelling) {
    return spelling.replace(/(ieu|au|yorng|yorh|yor)([1-7])$/u,
      (_, final, tone) => pinyinFinals.get(final) + tone);
  }

  function canonical(text) {
    return text.normalize("NFC")
      .replace(/[¹²³⁴⁵˩˨˧˦˥]/gu, char => replacements[toneDigits.indexOf(char)])
      .replace(/([tpks])[\u0361\u035c]/gu, "$1")
      .replace(/^(ts|[ptk])h/u, "$1ʰ")
      .replace(/^ʔ/u, "");
  }

  function chunks(text) {
    return text.trim().replace(/[\/\[\]⟨⟩“”‘’「」『』《》〈〉【】（）()]/gu, " ")
      .split(/([,，、;；:：.．。?？!！…—|\n])|[\t\r \u3000]+/u).filter(Boolean);
  }

  function pause(parts, token) {
    const last = parts.at(-1);
    if (last?.pause !== undefined) {
      last.pause = Math.max(last.pause, pauseMs[token]);
    } else if (last) {
      parts.push({ pause: pauseMs[token] });
    }
  }

  function read(text, entries, notation) {
    const pinyin = notation === "pinyin";
    const lookup = new Map(entries.filter(entry => !pinyin || entry.spelling).map(entry => [
      pinyin ? officialSpelling(entry.spelling) : canonical(entry.ipa), entry,
    ]));
    const parts = [];
    const missing = new Set();
    let group = 0;
    for (const token of chunks(text)) {
      if (Object.hasOwn(pauseMs, token)) {
        pause(parts, token);
        group += 1;
        continue;
      }
      const normalized = pinyin ? token.toLowerCase() : canonical(token);
      const units = normalized.match(/[^0-9]+[0-9]+/gu) || [];
      const names = units.join("") === normalized ? units : [normalized];
      for (const name of names) {
        const key = pinyin ? officialSpelling(name) : canonical(name);
        const entry = lookup.get(key);
        if (entry) {
          parts.push({ entry, word: group });
        } else {
          missing.add(name);
        }
      }
    }
    if (parts.at(-1)?.pause !== undefined) parts.pop();
    return { parts, missing: [...missing] };
  }

  function segment(text, lexicon, maximum) {
    const glyphs = Array.from(text);
    const best = new Array(glyphs.length + 1);
    best[glyphs.length] = { missing: 0, terms: 0 };
    for (let start = glyphs.length - 1; start >= 0; start -= 1) {
      const next = best[start + 1];
      best[start] = { text: glyphs[start], end: start + 1, missing: next.missing + 1,
        terms: next.terms + 1, choices: null };
      let term = "";
      for (let end = start + 1; end <= Math.min(start + maximum, glyphs.length); end += 1) {
        term += glyphs[end - 1];
        if (!Object.hasOwn(lexicon, term)) continue;
        const tail = best[end];
        const previous = best[start];
        const terms = tail.terms + 1;
        if (tail.missing < previous.missing ||
            (tail.missing === previous.missing &&
             (terms < previous.terms || (terms === previous.terms && end > previous.end)))) {
          best[start] = { text: term, end, missing: tail.missing, terms, choices: lexicon[term] };
        }
      }
    }
    const path = [];
    for (let start = 0; start < glyphs.length; start = best[start].end) {
      path.push(best[start]);
    }
    return path;
  }

  function readText(text, entries, lexicon, overrides = new Map(), wordAudio = {}) {
    const lookup = new Map(entries.map(entry => [canonical(entry.ipa), entry]));
    const maximum = Object.keys(lexicon).reduce((n, key) => Math.max(n, Array.from(key).length), 1);
    const parts = [];
    const citationParts = [];
    const terms = [];
    const ipa = [];
    const citationIpa = [];
    const missing = new Set();
    for (const token of chunks(text.normalize("NFC"))) {
      if (Object.hasOwn(pauseMs, token)) {
        pause(parts, token);
        pause(citationParts, token);
        ipa.push(token);
        citationIpa.push(token);
        continue;
      }
      for (const term of segment(token, lexicon, maximum)) {
        if (!term.choices) {
          missing.add(term.text);
          terms.push({ text: term.text, missing: true });
          continue;
        }
        const word = terms.length;
        const recorded = wordAudio[term.text];
        const sameReading = sounds => recorded?.sounds.length === sounds.length &&
          sounds.every((sound, pos) => sound === recorded.sounds[pos]);
        const first = term.choices[0];
        const choices = recorded?.source ? [[recorded.sounds, recorded.source, first[2] ?? first[0]],
          ...term.choices.filter(row => !sameReading(row[0]))] : term.choices;
        const index = overrides.get(word) ?? 0;
        const choice = choices[index] ? index : 0;
        const [sounds, source, citation = sounds] = choices[choice];
        const wordIsRecorded = sameReading(sounds);
        const wordTiming = wordTimings.get(term.text);
        const timing = wordTiming?.[0] === sounds.join(" ") ? wordTiming[1] : [];
        const startsPhrase = !parts.length || parts.at(-1).pause !== undefined;
        terms.push({ text: term.text, choices, choice, sounds, source });
        for (const [pos, sound] of sounds.entries()) {
          const single = lookup.get(canonical(sound));
          const entry = single ?? (wordIsRecorded ? { ipa: sound, file: recorded.file, origin: "真人词音" } : undefined);
          const isolated = lookup.get(canonical(citation[pos])) ?? single;
          if (entry && isolated) {
            parts.push({ entry, word, termText: term.text, connectedMs: timing[pos],
              topicEnd: startsPhrase && term.text === "今旦" && pos === sounds.length - 1 });
            citationParts.push({ entry: isolated });
          } else {
            missing.add(term.text + " " + sound);
          }
          ipa.push(sound);
          citationIpa.push(isolated?.ipa ?? citation[pos]);
        }
      }
    }
    if (parts.at(-1)?.pause !== undefined) {
      parts.pop();
      citationParts.pop();
    }
    return { parts, terms, ipa: ipa.join(" "), citationParts, citationIpa: citationIpa.join(" "), missing: [...missing] };
  }

  function join(parts, decoded) {
    const chunks = [];
    let precedingSyllable = false;
    for (const part of parts) {
      if (part.pause !== undefined) {
        chunks.push(new Float32Array(Math.round(part.pause * rate / 1000)));
        precedingSyllable = false;
      } else {
        if (precedingSyllable) chunks.push(new Float32Array(Math.round(0.016 * rate)));
        chunks.push(decoded.get(part.entry.file));
        precedingSyllable = true;
      }
    }
    const result = new Float32Array(chunks.reduce((count, chunk) => count + chunk.length, 0));
    let offset = 0;
    for (const chunk of chunks) {
      result.set(chunk, offset);
      offset += chunk.length;
    }
    return result;
  }

  const frames = ms => Math.round(ms * rate / 1000);
  const isChecked = part => /ʔ[1-5]+$/u.test(part.endingIpa ?? part.entry.ipa);
  const isSonorous = part => /^[mnŋlaeiouyɒɔɛøœ]/u.test(part.entry.ipa);

  function connectedUnits(parts, wordAudio) {
    if (!wordAudio) return parts;
    const units = [];
    for (let i = 0; i < parts.length; i += 1) {
      const first = parts[i];
      const recording = first.entry ? wordAudio[first.termText] : undefined;
      const word = recording ? parts.slice(i, i + recording.sounds.length) : [];
      const complete = recording && word.length === recording.sounds.length &&
        word.every((part, j) => part.word === first.word && part.entry?.ipa === recording.sounds[j]) &&
        parts[i + word.length]?.word !== first.word;
      if (!complete) {
        units.push(first);
        continue;
      }
      const last = word.at(-1);
      units.push({ ...first, entry: { ...first.entry, file: recording.file, origin: recording.origin ?? first.entry.origin },
        endingIpa: last.entry.ipa, topicEnd: last.topicEnd, wholeWord: true, soundCount: word.length });
      i += word.length - 1;
    }
    return units;
  }

  function trimWeakTail(wave, nasal) {
    const step = frames(6);
    const energy = [];
    for (let offset = 0; offset < wave.length; offset += step) {
      let sum = 0;
      for (let i = offset; i < Math.min(offset + step, wave.length); i += 1) sum += wave[i] ** 2;
      energy.push(sum / step);
    }
    const peak = Math.max(...energy);
    const end = energy.findLastIndex(e => e >= peak * (nasal ? 0.0036 : 0.009));
    // Keep the whole onset, with a more conservative tail for nasal codas.
    const cut = Math.max(frames(100), wave.length - frames(nasal ? 95 : 170),
      (end + 1) * step + frames(nasal ? 16 : 9));
    if (cut >= wave.length) return wave;
    const trimmed = wave.slice(0, cut);
    const fade = frames(5);
    for (let i = 0; i < fade; i += 1) trimmed[cut - fade + i] *= (fade - i - 1) / fade;
    return trimmed;
  }

  function nearPeriod(source, output, position, expected, overlap, width) {
    const radius = frames(5);
    let best = expected;
    let bestScore = -Infinity;
    for (let start = Math.max(0, expected - radius);
      start <= Math.min(source.length - width, expected + radius); start += 4) {
      let cross = 0;
      let left = 0;
      let right = 0;
      for (let j = 0; j < overlap; j += 3) {
        const a = output[position + j];
        const b = source[start + j];
        cross += a * b;
        left += a * a;
        right += b * b;
      }
      const score = cross / Math.sqrt(left * right + 1e-12) - 0.08 * Math.abs(start - expected) / radius;
      if (score > bestScore) {
        best = start;
        bestScore = score;
      }
    }
    return best;
  }

  function overlapInto(result, offset, wave, length) {
    for (let i = 0; i < length; i += 1) {
      const mix = (i + 1) / length;
      result[offset + i] = result[offset + i] * (1 - mix) + wave[i] * mix;
    }
    result.set(wave.subarray(length), offset + length);
  }

  function compressVoicedMiddle(wave, wanted, attack, release) {
    const width = frames(32);
    const hop = width / 2;
    const source = wave.subarray(attack, wave.length - release);
    const length = Math.max(wanted - attack - release, Math.ceil(source.length * 0.46), width + hop);
    if (source.length - length < frames(10)) return wave;

    // Pitch-preserving overlap-add across the whole vowel. The original
    // attack and release stay outside the time-scaled region.
    const middle = new Float32Array(length);
    middle.set(source.subarray(0, width));
    let written = width;
    const moves = Math.ceil((length - width) / hop);
    for (let i = 1; i <= moves; i += 1) {
      const pos = Math.round(i * (length - width) / moves);
      const expected = Math.round(i * (source.length - width) / moves);
      const blend = written - pos;
      const start = i === moves ? expected : nearPeriod(source, middle, pos, expected, blend, width);
      overlapInto(middle, pos, source.subarray(start, start + width), blend);
      written = pos + width;
    }
    const joined = new Float32Array(attack + length + release);
    joined.set(wave.subarray(0, attack));
    joined.set(middle, attack);
    joined.set(wave.subarray(wave.length - release), attack + length);
    return joined;
  }

  function connectedClip(part, wave, following) {
    if (part.wholeWord || isChecked(part)) return wave;
    if (!following?.entry && !part.connectedMs) return wave;
    const ipa = part.entry.ipa;
    const nasal = /ŋ[1-5]+$/u.test(ipa);
    const clip = trimWeakTail(wave, nasal);
    const insideWord = following?.word === part.word;
    const controlled = part.connectedMs ? frames(part.connectedMs) : Math.round(clip.length * (insideWord ? 0.79 : 0.90));
    const attack = frames(isSonorous(part) ? 49 : /[ʰɬ]|^h/u.test(ipa) ? 138 : 85);
    const release = frames(nasal ? 58 : 29);
    if (attack + release >= clip.length) return clip;
    return compressVoicedMiddle(clip, controlled, attack, release);
  }

  function joinConnected(parts, decoded, topicPause = 24) {
    const chunks = [];
    let size = 0;
    const add = (wave, blend = 0) => {
      size -= blend;
      chunks.push({ wave, blend, offset: size });
      size += wave.length;
    };
    const silence = ms => add(new Float32Array(frames(ms)));
    for (const [i, part] of parts.entries()) {
      if (!part.entry) {
        silence(part.pause * 0.9);
        continue;
      }
      const before = parts[i - 1];
      const after = parts[i + 1];
      const wave = connectedClip(part, decoded.get(part.entry.file), after);
      let blend = 0;
      if (before?.entry) {
        if (before.topicEnd) {
          silence(topicPause);
        } else if (isChecked(before)) {
          silence(5);
        } else if (isSonorous(part)) {
          blend = Math.min(frames(before.word === part.word ? 13 : 8), wave.length, chunks.at(-1).wave.length);
        }
      }
      add(wave, blend);
    }
    const result = new Float32Array(size);
    for (const { wave, blend, offset } of chunks) overlapInto(result, offset, wave, blend);
    return result;
  }

  function encode(samples, Encoder) {
    const encoder = new Encoder(1, rate, 64);
    const bytes = [];
    const pcm = Int16Array.from(samples, sample => Math.round(Math.max(-1, Math.min(1, sample)) * 32767));
    for (let offset = 0; offset < pcm.length; offset += 1152) {
      const block = encoder.encodeBuffer(pcm.subarray(offset, offset + 1152));
      if (block.length) bytes.push(new Uint8Array(block));
    }
    const end = encoder.flush();
    if (end.length) bytes.push(new Uint8Array(end));
    return bytes;
  }

  return { rate, canonical, officialSpelling, read, readText, connectedUnits, join, joinConnected, encode };
})();

if (typeof module !== "undefined") module.exports = PutianSynth;
