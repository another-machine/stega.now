/* ==========================================================
   stegassette/library — the catalog.

   The library, grouped. A pure function of the indexed files,
   so it is rebuilt whole after every scan. This is a port of
   StegaKit's Catalog.swift in the stegassette app: the same
   folder must group the same way in both.

   An item is { path, size, modified, width, height, kind,
   summary }. Kinds: albumCover, albumPart, book, loops,
   recording, plain, notStegassette, failed.
   ========================================================== */

const byPath = (a, b) => a.path.localeCompare(b.path, undefined, { numeric: true, sensitivity: "base" });

export function catalog(items) {
  const c = { albums: [], books: [], loopPacks: [], plain: [], recordings: [], pictures: [], failed: [] };
  const covers = new Map(),
    parts = new Map();
  const push = (m, k, v) => (m.has(k) ? m.get(k).push(v) : m.set(k, [v]));
  for (const item of [...items].sort(byPath)) {
    switch (item.kind) {
      case "albumCover": push(covers, item.summary.id, item); break;
      case "albumPart": push(parts, item.summary.albumID, item); break;
      case "book": c.books.push(item); break;
      case "loops": c.loopPacks.push(item); break;
      case "plain": c.plain.push(item); break;
      case "recording": c.recordings.push(item); break;
      case "notStegassette": c.pictures.push(item); break;
      default: c.failed.push(item);
    }
  }
  const ids = new Set([...covers.keys(), ...parts.keys()]);
  c.albums = [...ids]
    .map((id) => albumGroup(id, covers.get(id) || [], parts.get(id) || []))
    .sort((a, b) => cmp(a.artist, b.artist) || cmp(a.title, b.title) || cmp(a.id, b.id));
  return c;
}

const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** Every file that carries one album id: its cover, and its parts by track. */
export function albumGroup(id, covers, parts) {
  const cover = covers[0] || null;
  const summary = cover ? cover.summary : null;
  const duplicates = covers.slice(1);

  // parts by track, then by part number; the first file for a slot wins
  const byTrack = new Map(),
    of = new Map(),
    partTitle = new Map();
  for (const item of parts) {
    const p = item.summary;
    of.set(p.track, Math.max(of.get(p.track) || 0, p.of));
    if (!partTitle.has(p.track) && p.title) partTitle.set(p.track, p.title);
    if (!byTrack.has(p.track)) byTrack.set(p.track, new Map());
    const slots = byTrack.get(p.track);
    if (slots.has(p.part)) duplicates.push(item);
    else slots.set(p.part, item);
  }
  const encryptedParts = parts.some((i) => i.summary.encrypted);

  // The cover's track list is the authority on what should exist. With no
  // cover, the parts say what they can.
  const ofKeys = [...of.keys()].sort((a, b) => a - b);
  const listed = summary
    ? summary.tracks.map((t) => ({ n: t.n, title: t.title, parts: t.parts, ms: t.durationMs, hasLyrics: t.hasLyrics }))
    : ofKeys.map((n) => ({ n, title: partTitle.get(n) || `Track ${n}`, parts: of.get(n) || 1, ms: 0, hasLyrics: false }));
  const seen = new Set();
  const tracks = [];
  const slotsFor = (n, count) => Array.from({ length: count }, (_, i) => byTrack.get(n)?.get(i + 1) || null);
  for (const l of listed) {
    seen.add(l.n);
    const count = Math.max(l.parts, of.get(l.n) || 0, 1);
    tracks.push(track(l.n, l.title, l.ms, l.hasLyrics, slotsFor(l.n, count)));
  }
  // parts for a track the cover does not list: keep them visible
  for (const n of ofKeys) {
    if (seen.has(n)) continue;
    tracks.push(track(n, partTitle.get(n) || `Track ${n}`, 0, false, slotsFor(n, Math.max(of.get(n) || 1, 1))));
  }
  tracks.sort((a, b) => a.n - b.n);

  const problems = [];
  if (!cover) {
    problems.push(
      encryptedParts
        ? "No cover. The cover holds the key, so these tracks cannot play."
        : "No cover. The tracks play, but the album has no title or track list.",
    );
  }
  for (const t of tracks) {
    if (t.parts.every((p) => !p)) problems.push(`Track ${t.n} has no files.`);
    else if (t.missingParts.length) problems.push(`Track ${t.n} is missing part ${t.missingParts.join(", ")}.`);
  }

  return {
    id,
    cover,
    summary,
    tracks,
    duplicates,
    encryptedParts,
    problems,
    title: summary?.title || "Unknown album",
    artist: summary?.artist || "",
  };
}

function track(n, title, durationMs, hasLyrics, parts) {
  const missingParts = parts.map((p, i) => (p ? 0 : i + 1)).filter(Boolean);
  return { n, title, durationMs, hasLyrics, parts, missingParts, isComplete: missingParts.length === 0 };
}

/** Section counts, as the app's sidebar shows them. */
export function counts(c) {
  return {
    albums: c.albums.length,
    books: c.books.length,
    loops: c.loopPacks.length,
    recordings: c.recordings.length,
    other: c.plain.length + c.pictures.length,
    problems: c.albums.filter((a) => a.problems.length).length + c.failed.length,
  };
}
