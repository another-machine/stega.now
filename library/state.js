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
     crates   <crate id>       { at, name, items: [key, …] }
              <crate id>       { at, deleted: true }

   `size` is in CSS pixels, the app's points. A voice and a
   theme stay on their device.

   A crate is a list someone made of things in the library, in
   their order; its items are keys of the same form as places.
   It merges whole, by its id, like a place. A deleted crate
   stays as `deleted`, so an older copy elsewhere does not bring
   it back. A file with no crates writes no `crates` key.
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

// A crate needs a name and string items, unless it is a deletion.
function crate(v) {
  if (!isObject(v) || typeof v.at !== "string") return null;
  if (v.deleted !== undefined && v.deleted !== null && typeof v.deleted !== "boolean") return null;
  if (v.deleted === true) return { at: v.at, deleted: true };
  if (typeof v.name !== "string" || !Array.isArray(v.items)) return null;
  if (!v.items.every((i) => typeof i === "string")) return null;
  const c = { at: v.at, name: v.name, items: [...v.items] };
  if (v.deleted === false) c.deleted = false;
  return c;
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
  const crates = {};
  if (isObject(raw.crates)) {
    for (const [k, v] of Object.entries(raw.crates)) {
      const c = crate(v);
      if (c) crates[k] = c;
    }
  }
  return {
    format: typeof raw.format === "string" ? raw.format : FORMAT,
    device: name.slice(0, -5), // the file name is the device, whatever the file says
    client: typeof raw.client === "string" ? raw.client : "",
    places,
    settings: { reader: reader(raw.settings?.reader) },
    crates,
  };
}

export function empty(device, client = "web") {
  return { format: FORMAT, device, client, places: {}, settings: { reader: null }, crates: {} };
}

/**
 * For each key, the newest entry of all the files. Deleted crates are
 * kept in `crates`; `liveCrates` leaves them out.
 */
export function merge(states) {
  const out = { places: {}, reader: null, crates: {} };
  const wins = {};
  const crateWins = {};
  let readerWin = null;
  const beats = (t, dev, w) => !w || t > w.t || (t === w.t && dev > w.device);
  for (const s of states) {
    for (const [k, p] of Object.entries(s.places)) {
      const t = time(p.at);
      if (t === null || !beats(t, s.device, wins[k])) continue;
      wins[k] = { t, device: s.device };
      out.places[k] = p;
    }
    for (const [k, c] of Object.entries(s.crates || {})) {
      const t = time(c.at);
      if (t === null || !beats(t, s.device, crateWins[k])) continue;
      crateWins[k] = { t, device: s.device };
      out.crates[k] = c;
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
  const { crates, ...rest } = state;
  const out = crates && Object.keys(crates).length ? { ...rest, crates } : rest;
  return JSON.stringify(sort(out), null, 2) + "\n";
}

/** The crates that are not deleted, by id. */
export const liveCrates = (merged) =>
  Object.fromEntries(Object.entries(merged.crates || {}).filter(([, c]) => !c.deleted));

export const samePlace = (a, b) =>
  !!a && !!b && a.chapter === b.chapter && a.sentence === b.sentence && a.track === b.track && a.ms === b.ms;

export const sameReader = (a, b) =>
  !!a && !!b && a.font === b.font && a.size === b.size && a.leading === b.leading && a.rate === b.rate;
