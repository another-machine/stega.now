/* ==========================================================
   stegassette/library — the folder state.

   Where each device stopped, and how it likes to read, kept in
   the library folder so it travels with the folder.

   Each device writes one file, .stega/state/<device>.json, and
   only its own. Every reader reads them all and keeps, for each
   key, the entry with the newest `at`; a tie goes to the greater
   device id, and the id is the file's name. One writer per file
   means a sync service never sees two devices change one file.

   The stegassette app reads and merges the same files by the
   same rules (FolderState.swift); its Fixtures/state cases are
   the ones both must pass. Pure: no DOM, so node runs it too.

     places   book:<book id>   { at, chapter, sentence }
              album:<album id> { at, track, ms }
              file:<path>      { at, ms }
     settings reader           { at, font, size, leading, rate }

   `size` is in CSS pixels, the app's points. A voice and a
   theme stay on their device.
   ========================================================== */

export const FORMAT = "stega-state/1";
export const DIRECTORY = ".stega/state";

export const bookKey = (id) => `book:${id}`;
export const albumKey = (id) => `album:${id}`;
export const fileKey = (path) => `file:${path}`;

/** Milliseconds, UTC, with a Z. */
export const stamp = (date = new Date()) => date.toISOString();

/** Milliseconds since 1970, or null for a time that does not parse. */
export function time(s) {
  if (typeof s !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)$/.test(s)) return null;
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : null;
}

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

// Only the fields a place can have. A field of the wrong type drops the
// whole place, as the app's Codable does; null is the same as absent.
function place(v) {
  if (!isObject(v) || typeof v.at !== "string") return null;
  const p = { at: v.at };
  const given = (k) => v[k] !== undefined && v[k] !== null;
  if (given("chapter")) {
    if (typeof v.chapter !== "string") return null;
    p.chapter = v.chapter;
  }
  for (const k of ["sentence", "track", "ms"]) {
    if (!given(k)) continue;
    if (!Number.isInteger(v[k])) return null;
    p[k] = v[k];
  }
  return p;
}

function reader(v) {
  if (!isObject(v) || typeof v.at !== "string" || typeof v.font !== "string") return null;
  for (const k of ["size", "leading", "rate"]) if (typeof v[k] !== "number") return null;
  return { at: v.at, font: v.font, size: v.size, leading: v.leading, rate: v.rate };
}

/**
 * One device's file, from its name and text. null when the text is not
 * state at all, as a file a sync service is halfway through writing.
 */
export function parse(name, text) {
  if (!name.endsWith(".json") || name.startsWith(".")) return null;
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (_) {
    return null;
  }
  if (!isObject(raw)) return null;
  const places = {};
  if (isObject(raw.places)) {
    for (const [k, v] of Object.entries(raw.places)) {
      const p = place(v);
      if (p) places[k] = p;
    }
  }
  return {
    format: typeof raw.format === "string" ? raw.format : FORMAT,
    device: name.slice(0, -5), // the file name is the device, whatever the file says
    client: typeof raw.client === "string" ? raw.client : "",
    places,
    settings: { reader: reader(raw.settings?.reader) },
  };
}

export function empty(device, client = "web") {
  return { format: FORMAT, device, client, places: {}, settings: { reader: null } };
}

/** For each key, the newest entry of all the files. */
export function merge(states) {
  const out = { places: {}, reader: null };
  const wins = {};
  let readerWin = null;
  const beats = (t, dev, w) => !w || t > w.t || (t === w.t && dev > w.device);
  for (const s of states) {
    for (const [k, p] of Object.entries(s.places)) {
      const t = time(p.at);
      if (t === null || !beats(t, s.device, wins[k])) continue;
      wins[k] = { t, device: s.device };
      out.places[k] = p;
    }
    const r = s.settings?.reader;
    const t = r ? time(r.at) : null;
    if (t !== null && beats(t, s.device, readerWin)) {
      readerWin = { t, device: s.device };
      out.reader = r;
    }
  }
  return out;
}

/** This device's file, as the app writes it: sorted keys, no nulls. */
export function serialize(state) {
  const sort = (v) =>
    isObject(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .filter((k) => v[k] !== null && v[k] !== undefined)
            .map((k) => [k, sort(v[k])]),
        )
      : v;
  return JSON.stringify(sort(state), null, 2) + "\n";
}

export const samePlace = (a, b) =>
  !!a && !!b && a.chapter === b.chapter && a.sentence === b.sentence && a.track === b.track && a.ms === b.ms;

export const sameReader = (a, b) =>
  !!a && !!b && a.font === b.font && a.size === b.size && a.leading === b.leading && a.rate === b.rate;
