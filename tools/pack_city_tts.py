"""Freeze a private Putian workbench revision into the runtime synthesis format."""

import argparse
import base64
import hashlib
import io
import json
import os
import re
import sqlite3
from pathlib import Path
from tempfile import TemporaryDirectory

import numpy as np
import soundfile as sf


RATE = 16000


def bundle(filename, constant):
    source = filename.read_text(encoding="utf-8").strip()
    prefix = f"const {constant} = "
    if not source.startswith(prefix) or not source.endswith(";"):
        raise ValueError(f"Invalid workbench bundle: {filename.name}")
    return json.loads(source[len(prefix) : -1])


def adopted(db_path):
    if db_path is None:
        return {}
    uri = db_path.resolve().as_uri() + "?mode=ro"
    database = sqlite3.connect(uri, uri=True)
    try:
        rows = database.execute(
            """SELECT a.ipa, a.asset FROM activation a
               JOIN (SELECT MAX(seq) AS seq FROM activation GROUP BY ipa) USING(seq)
               WHERE a.asset IS NOT NULL"""
        )
        return {ipa: json.loads(asset) for ipa, asset in rows}
    finally:
        database.close()


def encode_clip(file, audio, db_path):
    asset = audio.get(file)
    if asset is not None:
        return base64.b64decode(asset, validate=True)
    if db_path is not None and re.fullmatch(r"live-audio/[0-9a-f]{64}\.mp3", file):
        return (db_path.parent / "audio" / Path(file).name).read_bytes()
    raise ValueError(f"An active voice references an unavailable clip: {file}")


def pack(workbench, output, feedback_db):
    bank = bundle(workbench / "bank.js", "PUTIAN_BANK")
    lexicon = bundle(workbench / "lexicon.js", "PUTIAN_LEXICON")
    entries = bank["entries"]
    word_audio = bank.get("wordAudio", {})
    selections = adopted(feedback_db)
    for entry in entries:
        preferred = selections.get(entry["ipa"])
        if preferred:
            file = preferred["file"]
            clip = encode_clip(file, bank["audio"], feedback_db)
            if hashlib.sha256(clip).hexdigest() != preferred["sha256"]:
                raise ValueError("An adopted variant checksum has changed")
            entry.update(file=file, origin="听评采用")
    offsets, digest, refs = {}, hashlib.sha256(), {}
    rows = [*entries, *word_audio.values()]
    output = output.resolve()
    if output.exists():
        raise FileExistsError(output)
    with TemporaryDirectory(prefix=".city-tts-pack-", dir=output.parent) as staging:
        root = Path(staging)
        with (root / "audio.f32le").open("wb") as pcm:
            for file in dict.fromkeys(row["file"] for row in rows):
                data = encode_clip(file, bank["audio"], feedback_db)
                wave, rate = sf.read(io.BytesIO(data), dtype="float32")
                if (
                    rate != RATE
                    or wave.ndim != 1
                    or not 0 < len(wave) <= RATE * 3
                    or not np.isfinite(wave).all()
                ):
                    raise ValueError(f"Expected mono 16 kHz workbench audio: {file}")
                samples = wave.astype("<f4", copy=False).tobytes()
                key = hashlib.sha256(samples).hexdigest()
                refs[file] = key
                if key not in offsets:
                    offsets[key] = [pcm.tell(), len(wave)]
                    pcm.write(samples)
                    digest.update(samples)
            pcm.flush()
            os.fsync(pcm.fileno())

        for row in rows:
            row["file"] = refs[row["file"]]
        manifest = {
            "schema": 1,
            "rate": RATE,
            "audio_sha256": digest.hexdigest(),
            "entries": entries,
            "lexicon": lexicon,
            "wordAudio": word_audio,
            "clips": offsets,
        }
        serialized = json.dumps(
            manifest, ensure_ascii=False, sort_keys=True, separators=(",", ":")
        ).encode()
        (root / "manifest.json").write_bytes(serialized)
        root.rename(output)
    return {
        "version": hashlib.sha256(serialized).hexdigest(),
        "entries": len(entries),
        "word_audio": len(word_audio),
        "clips": len(offsets),
        "adopted": len(selections),
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("workbench", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument(
        "--listening-db",
        type=Path,
        help="Apply the explicitly adopted variants in this local journal",
    )
    args = parser.parse_args()
    print(json.dumps(pack(args.workbench, args.output, args.listening_db)))
