"use strict";
/* ==========================================================
   stegassette/library — the decode worker.

   Pixels are read here so a folder of large images does not
   freeze the page. Two jobs:

   index  one file → what it is (the same kinds and summaries
          as the app's LibraryScanner) and a small thumbnail.
   audio  one album part or recording → its PCM, decrypted.

   The page sends File objects; nothing here touches the disk.
   ========================================================== */

importScripts("../lib/stegassette.js");

const dec = new TextDecoder();
const THUMB = 480;

const text = (e) => dec.decode(e.data);
const json = (e) => JSON.parse(text(e));
const isAudio = (m) => /^audio\//i.test(m || "");

// The raw samples, untouched by any color profile: the app tags its PNGs
// Display P3 and node's are untagged, and both must read the same.
async function pixels(blob) {
  let bmp;
  try {
    bmp = await createImageBitmap(blob, { colorSpaceConversion: "none", premultiplyAlpha: "none" });
  } catch (_) {
    bmp = await createImageBitmap(blob);
  }
  const W = bmp.width,
    H = bmp.height;
  const c = new OffscreenCanvas(W, H);
  const ctx = c.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(bmp, 0, 0);
  bmp.close();
  return new Stegassette.Img(W, H, new Uint8Array(ctx.getImageData(0, 0, W, H).data.buffer));
}

// The PNG's own header: a stegassette is always 8-bit RGBA, so anything
// else is an ordinary picture and is not decoded at all.
async function pngHeader(file) {
  const b = new Uint8Array(await file.slice(0, 33).arrayBuffer());
  const sig = [137, 80, 78, 71, 13, 10, 26, 10];
  if (b.length < 33 || sig.some((v, i) => b[i] !== v)) return null;
  const dv = new DataView(b.buffer);
  return { width: dv.getUint32(16), height: dv.getUint32(20), bitDepth: b[24], colorType: b[25] };
}

async function thumbFrom(source) {
  // source: an ImageBitmap-able Blob, or an Img
  let bmp;
  if (source instanceof Blob) {
    bmp = await createImageBitmap(source, { colorSpaceConversion: "none" });
  } else {
    const c = new OffscreenCanvas(source.width, source.height);
    c.getContext("2d").putImageData(
      new ImageData(new Uint8ClampedArray(source.data.buffer, source.data.byteOffset, source.data.byteLength), source.width, source.height),
      0,
      0,
    );
    bmp = c.transferToImageBitmap();
  }
  const k = Math.min(1, THUMB / Math.max(bmp.width, bmp.height));
  const w = Math.max(1, Math.round(bmp.width * k)),
    h = Math.max(1, Math.round(bmp.height * k));
  const c = new OffscreenCanvas(w, h);
  const ctx = c.getContext("2d");
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(bmp, 0, 0, w, h);
  bmp.close();
  return c.convertToBlob({ type: "image/jpeg", quality: 0.82 });
}

function frames(entry) {
  const m = Stegassette.parseAudioMime(entry.mimetype);
  return { frames: Math.floor(entry.data.length / (m.bits >> 3) / m.channels), rate: m.rate, channels: m.channels };
}

const entrySummary = (es) => es.map((e) => ({ name: e.name, mimetype: e.mimetype, bytes: e.data.length }));

// ---- the kinds: Stegassette(entries:) and ItemKind(_:) in StegaKit --------

function classify(entries) {
  const byName = new Map();
  for (const e of entries) byName.set(e.name, e); // the last of a name wins, as in BookContents
  const names = new Set(entries.map((e) => e.name));

  if (names.has("album.json")) {
    const r = json(entries.find((e) => e.name === "album.json"));
    const a = r.album || {};
    return {
      kind: "albumCover",
      summary: {
        id: r.id || "",
        title: a.title || "",
        artist: a.artist || "",
        year: a.year || "",
        encrypted: !!r.encrypted,
        tracks: (r.tracks || []).map((t) => ({
          n: t.n,
          title: t.title || "",
          parts: t.parts || 1,
          durationMs: t.durationMs || 0,
          hasLyrics: Array.isArray(t.lyrics) && t.lyrics.length > 0,
        })),
      },
      artwork: entries.find((e) => e.name === "cover"),
    };
  }
  if (names.has("part.json")) {
    const r = json(entries.find((e) => e.name === "part.json"));
    const title = entries.find((e) => e.name === "Title");
    return {
      kind: "albumPart",
      summary: {
        albumID: r.id || "",
        track: r.track || 0,
        part: r.part || 1,
        of: r.of || 1,
        frames: r.frames || 0,
        rate: r.rate || 44100, // part.json keeps the format at its top level
        encrypted: !!r.encrypted,
        title: title ? text(title) : null,
      },
    };
  }
  if (names.has("book.json")) {
    const r = json(byName.get("book.json"));
    const b = r.book || {};
    const chapters = (r.chapters || []).map((c) => ({
      id: c.id,
      title: c.title || c.id,
      kind: c.kind || "body",
      words: c.words || 0,
      speakingMs: c.speakingMs || 0,
    }));
    return {
      kind: "book",
      summary: {
        id: r.id || "",
        title: b.title || "",
        subtitle: b.subtitle || "",
        author: b.author || "",
        year: b.year || "",
        chapters,
        plates: (r.plates || []).length,
        words: chapters.reduce((n, c) => n + c.words, 0),
      },
      artwork: r.cover?.entry ? byName.get(r.cover.entry) : null,
    };
  }
  // stega-mix: a loop.json describes the audio entry right before it
  const loops = [];
  for (let i = 1; i < entries.length; i++) {
    if (entries[i].name !== "loop.json" || !isAudio(entries[i - 1].mimetype)) continue;
    const f = frames(entries[i - 1]);
    loops.push({ raw: json(entries[i]), frames: f.frames, sampleRate: f.rate, index: i - 1 });
  }
  if (loops.length) return { kind: "loops", summary: loops };

  const audio = entries.find((e) => isAudio(e.mimetype));
  if (audio) {
    const f = frames(audio);
    const hasSheet = entries.some((e) => e.name === "frames" && /^image\//i.test(e.mimetype));
    const grid = hasSheet && byName.get("frames.json");
    let video = null;
    try {
      video = grid ? json(grid) : null;
    } catch (_) {}
    return {
      kind: "recording",
      summary: { title: audio.name, frames: f.frames, rate: f.rate, channels: f.channels, video, entries: entrySummary(entries) },
    };
  }
  return { kind: "plain", summary: entrySummary(entries) };
}

async function index({ file }) {
  const h = await pngHeader(file);
  if (!h) return { result: { width: 0, height: 0, kind: "failed", summary: "This is not a PNG file." } };
  if (h.bitDepth !== 8 || h.colorType !== 6) {
    return { result: { width: h.width, height: h.height, kind: "notStegassette", thumb: await thumbFrom(file) } };
  }
  const img = await pixels(file);
  try {
    Stegassette.unpackStgcHeaderAlpha(img);
  } catch (_) {
    return { result: { width: h.width, height: h.height, kind: "notStegassette", thumb: await thumbFrom(file) } };
  }
  let decoded;
  try {
    decoded = Stegassette.decodeContainer(img, img);
  } catch (e) {
    return { result: { width: h.width, height: h.height, kind: "failed", summary: plain(e), thumb: await thumbFrom(file) } };
  }
  let c;
  try {
    c = classify(decoded.entries);
  } catch (e) {
    return { result: { width: h.width, height: h.height, kind: "failed", summary: plain(e), thumb: await thumbFrom(file) } };
  }
  // embedded artwork first, then the cover as the decode restores it
  let thumb = null;
  if (c.artwork) {
    try {
      thumb = await thumbFrom(new Blob([c.artwork.data], { type: c.artwork.mimetype }));
    } catch (_) {}
  }
  if (!thumb) {
    try {
      thumb = await thumbFrom(Stegassette.reconstructCover(img, decoded.opts));
    } catch (_) {}
  }
  if (!thumb) thumb = await thumbFrom(file);
  return { result: { width: h.width, height: h.height, kind: c.kind, summary: c.summary, thumb } };
}

function plain(e) {
  const m = e && e.message ? e.message : String(e);
  return m.charAt(0).toUpperCase() + m.slice(1);
}

// ---- playback -------------------------------------------------------------

const keys = new Map(); // base64 → CryptoKey

async function decodeAll({ file }) {
  const img = await pixels(file);
  return Stegassette.decodeContainer(img, img).entries;
}

// The album cover: its record, its extras, its artwork. Small; sent whole.
async function cover({ file }) {
  const entries = await decodeAll({ file });
  const rec = entries.find((e) => e.name === "album.json");
  if (!rec) throw new Error("This file is not an album cover.");
  const art = entries.find((e) => e.name === "cover");
  return {
    result: {
      record: json(rec),
      artwork: art ? new Blob([art.data], { type: art.mimetype }) : null,
      extras: entries
        .filter((e) => e.name !== "album.json" && e.name !== "cover" && /^text\//i.test(e.mimetype))
        .map((e) => ({ name: e.name, text: text(e) })),
    },
  };
}

// One album part, or the first audio entry of a recording, as PCM.
async function audio({ file, key, index: at }) {
  const entries = await decodeAll({ file });
  const partEntry = entries.find((e) => e.name === "part.json");
  let entry, data;
  if (partEntry) {
    const part = json(partEntry);
    entry = entries.find((e) => e.name !== "part.json"); // the payload follows part.json
    data = entry.data;
    if (part.encrypted) {
      if (!key) throw new Error("This track is locked. Its album's cover holds the key, and the cover is not in the folder.");
      let k = keys.get(key);
      if (!k) keys.set(key, (k = await Stegassette.importKey(key)));
      try {
        data = await Stegassette.decryptBytes(k, part.iv, data);
      } catch (_) {
        throw new Error("This part does not open with its cover's key. The two come from different encodes.");
      }
    }
  } else {
    entry = at != null ? entries[at] : entries.find((e) => isAudio(e.mimetype));
    if (!entry) throw new Error("There is no sound in this file.");
    data = entry.data;
  }
  const out = data.byteOffset === 0 && data.byteLength === data.buffer.byteLength ? data.buffer : data.slice().buffer;
  return { result: { mimetype: entry.mimetype, pcm: out }, transfer: [out] };
}

// Every entry, for a stegassette the page shows as a list.
async function entries({ file }) {
  const es = await decodeAll({ file });
  return { result: { entries: es.map((e) => ({ name: e.name, mimetype: e.mimetype, blob: new Blob([e.data], { type: e.mimetype }) })) } };
}

const ops = { index, cover, audio, entries };

self.onmessage = async ({ data: msg }) => {
  try {
    const { result, transfer } = await ops[msg.op](msg);
    self.postMessage({ id: msg.id, ok: true, result }, transfer || []);
  } catch (e) {
    self.postMessage({ id: msg.id, ok: false, error: plain(e) });
  }
};
