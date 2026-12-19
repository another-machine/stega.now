/* ==========================================================
   stegassette/library — a folder of stegassettes, in a browser.

   The web side of the stegassette app. The same folder, the
   same formats, the same grouping (catalog.js ports the app's
   Catalog). Nothing is uploaded and nothing is hosted: the
   folder is read where it sits.

   Chrome and Edge open a folder with showDirectoryPicker and
   remember it between visits. Safari and Firefox take it from
   an <input webkitdirectory>, for one visit.

   Each file is decoded once. Its summary and thumbnail stay
   in IndexedDB on this device, keyed by path, size and time,
   as the app keeps its index in its own caches folder. The
   index is never written into the folder: two devices writing
   one file in a synced folder make conflicted copies.
   ========================================================== */

import { catalog, counts } from "./catalog.js";
import { normalizeLoop, keyLabel, fmtBpm } from "../loop/format.js";
import { bookKey, albumKey, fileKey, time } from "./state.js";
import { createStore } from "./folder-store.js";

const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...kids) => {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...kids.filter((k) => k != null));
  return e;
};
const clock = (sec) => {
  sec = Math.max(0, Math.floor(sec || 0));
  const h = Math.floor(sec / 3600),
    m = Math.floor((sec % 3600) / 60),
    s = String(sec % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
};
const bytes = (n) =>
  n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`;
const plural = (n, one, many = one + "s") => `${n.toLocaleString()} ${n === 1 ? one : many}`;

// ---- workers ----------------------------------------------------------------
// Two: the scan never waits behind playback, and playback never waits
// behind the scan.

function worker() {
  const w = new Worker("worker.js");
  const pending = new Map();
  let next = 0;
  w.onmessage = ({ data }) => {
    const p = pending.get(data.id);
    pending.delete(data.id);
    if (data.ok) p.resolve(data.result);
    else p.reject(new Error(data.error));
  };
  return (op, args) =>
    new Promise((resolve, reject) => {
      const id = next++;
      pending.set(id, { resolve, reject });
      w.postMessage({ id, op, ...args });
    });
}
const scanWorker = worker();
const playWorker = worker();

// ---- IndexedDB: the index cache and the remembered folder --------------------

const db = new Promise((resolve) => {
  try {
    const req = indexedDB.open("stega-library", 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore("items");
      req.result.createObjectStore("folders");
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => resolve(null);
  } catch (_) {
    resolve(null);
  }
});

async function idb(store, mode, fn) {
  const d = await db;
  if (!d) return null;
  return new Promise((resolve) => {
    try {
      const tx = d.transaction(store, mode);
      const req = fn(tx.objectStore(store));
      tx.oncomplete = () => resolve(req ? req.result : null);
      tx.onerror = tx.onabort = () => resolve(null);
    } catch (_) {
      resolve(null);
    }
  });
}
const idbGet = (store, key) => idb(store, "readonly", (s) => s.get(key));
const idbPut = (store, key, value) => idb(store, "readwrite", (s) => s.put(value, key));
const idbAllKeys = (store) => idb(store, "readonly", (s) => s.getAllKeys());
const idbDelete = (store, key) => idb(store, "readwrite", (s) => s.delete(key));

// ---- the folder -------------------------------------------------------------

const state = {
  folderName: "",
  files: new Map(), // path → () => Promise<File>
  items: [], // indexed files
  catalog: null,
  section: "albums",
  open: null, // { type: "album", id } | { type: "file", path }
  thumbUrls: new Map(), // path → object URL
  scanGen: 0,
};

// Places and reader settings, kept in the folder for every device.
const store = createStore(() => showPlacesButton());

async function showPlacesButton() {
  const b = $("places");
  if (!store.unsaved || (await store.canWrite())) return (b.hidden = true);
  b.hidden = false;
  if (state.handle) {
    b.textContent = "Keep Places in the Folder";
    b.onclick = () => store.allowWrites();
  } else {
    b.textContent = "Save Places…";
    b.onclick = () => {
      store.download();
      setStatus("Put the file in the folder's .stega/state folder. Other devices then start where you stopped.");
    };
  }
}

// One button, two ways in: the picker where there is one, else the input.
const hasPicker = () => "showDirectoryPicker" in window;

$("pick").addEventListener("click", async () => {
  if (!hasPicker()) return $("pickInput").click();
  let handle;
  try {
    // edit, so places can be kept in the folder; the pictures are never changed
    handle = await window.showDirectoryPicker({ id: "stega-library", mode: "readwrite" });
  } catch (_) {
    return; // cancelled
  }
  await idbPut("folders", "last", handle);
  await openHandle(handle);
});

$("pickInput").addEventListener("change", (e) => {
  const list = [...e.target.files];
  if (!list.length) return;
  const files = new Map();
  const stateFiles = [];
  for (const f of list) {
    const parts = (f.webkitRelativePath || f.name).split("/");
    const rel = parts.slice(1).join("/") || f.name;
    if (rel.startsWith(".stega/state/") && rel.split("/").length === 3) {
      stateFiles.push({ name: f.name, text: () => f.text() });
      continue;
    }
    if (!/\.png$/i.test(rel) || parts.some((p) => p.startsWith("."))) continue;
    files.set(rel, () => Promise.resolve(f));
  }
  const name = list[0].webkitRelativePath.split("/")[0] || "folder";
  state.handle = null;
  store.open(name, stateFiles).then(afterState);
  setFolder(name, files);
});

// Another device may have moved on while this tab was away.
document.addEventListener("visibilitychange", async () => {
  if (document.visibilityState !== "visible" || !state.handle) return;
  await store.open(state.handle.name, await stateFilesIn(state.handle), state.handle);
  afterState();
});
addEventListener("pagehide", () => store.flush());

function afterState() {
  showPlacesButton();
  if (state.open && !np.playing) render();
}

async function stateFilesIn(handle) {
  try {
    const d = await (await handle.getDirectoryHandle(".stega")).getDirectoryHandle("state");
    const out = [];
    for await (const [name, h] of d.entries()) {
      if (h.kind === "file") out.push({ name, text: async () => (await h.getFile()).text() });
    }
    return out;
  } catch (_) {
    return []; // no state yet
  }
}

$("rescan").addEventListener("click", () => (state.handle ? openHandle(state.handle) : scan()));

// A remembered folder needs the user's say-so again on each visit.
(async () => {
  if (!hasPicker()) return;
  const handle = await idbGet("folders", "last");
  if (!handle) return;
  if ((await handle.queryPermission({ mode: "read" })) === "granted") return openHandle(handle);
  const b = $("reopen");
  b.textContent = `Open ${handle.name} Again`;
  b.hidden = false;
  b.onclick = async () => {
    // asking to edit asks to read too; a refusal to edit still may read
    const p = await handle.requestPermission({ mode: "readwrite" }).catch(() => "denied");
    if (p === "granted" || (await handle.requestPermission({ mode: "read" })) === "granted") {
      b.hidden = true;
      openHandle(handle);
    }
  };
})();

async function openHandle(handle) {
  state.handle = handle;
  $("reopen").hidden = true;
  setStatus("Looking for pictures…");
  const files = new Map();
  async function walk(dir, prefix) {
    for await (const [name, h] of dir.entries()) {
      if (name.startsWith(".")) continue; // .stega and other hidden files
      if (h.kind === "directory") await walk(h, prefix + name + "/");
      else if (/\.png$/i.test(name)) files.set(prefix + name, () => h.getFile());
    }
  }
  try {
    await walk(handle, "");
  } catch (e) {
    setStatus(`The folder could not be read. ${e.message}`);
    return;
  }
  await store.open(handle.name, await stateFilesIn(handle), handle);
  afterState();
  setFolder(handle.name, files);
}

function setFolder(name, files) {
  state.folderName = name;
  state.files = files;
  $("folder").textContent = `${name} · ${plural(files.size, "picture")}`;
  $("rescan").hidden = false;
  scan();
}

function setStatus(msg) {
  $("status").textContent = msg || "";
  $("status").hidden = !msg;
}

// ---- the scan ---------------------------------------------------------------

const cacheKey = (path) => `${state.folderName}\n${path}`;
// Bump to read every file again when a summary's shape changes.
const INDEX_VERSION = 1;

async function scan() {
  const gen = ++state.scanGen;
  const items = [];
  const work = [];
  for (const [path, getFile] of state.files) {
    const file = await getFile();
    const hit = await idbGet("items", cacheKey(path));
    if (hit && hit.v === INDEX_VERSION && hit.size === file.size && hit.modified === file.lastModified) items.push(hit);
    else work.push({ path, file });
  }
  state.items = items;
  render();
  // newest first: what was just added is what you are looking for
  work.sort((a, b) => b.file.lastModified - a.file.lastModified);
  const prog = $("progress");
  prog.hidden = !work.length;
  prog.max = work.length || 1;
  for (let i = 0; i < work.length; i++) {
    if (gen !== state.scanGen) return;
    const { path, file } = work[i];
    setStatus(`Reading ${i + 1} of ${work.length}: ${path}`);
    prog.value = i;
    let r;
    try {
      r = await scanWorker("index", { file });
    } catch (e) {
      r = { width: 0, height: 0, kind: "failed", summary: e.message };
    }
    if (r.kind === "loops") r.summary = r.summary.map(loopSummary);
    const item = { v: INDEX_VERSION, path, size: file.size, modified: file.lastModified, ...r };
    await idbPut("items", cacheKey(path), item);
    state.items.push(item);
    state.thumbUrls.delete(path);
    if (i % 4 === 3 || i === work.length - 1) render();
  }
  if (gen !== state.scanGen) return;
  prog.hidden = true;
  setStatus(work.length ? `Read ${plural(work.length, "file")}.` : "");
  // forget the cached files this folder no longer has
  const keys = (await idbAllKeys("items")) || [];
  const prefix = state.folderName + "\n";
  for (const k of keys) if (k.startsWith(prefix) && !state.files.has(k.slice(prefix.length))) idbDelete("items", k);
  render();
}

// LoopSummary in the app: the loop's record as normalizeLoop settles it.
function loopSummary({ raw, frames, sampleRate, index }) {
  const l = normalizeLoop(raw, { frames, sampleRate });
  return {
    title: l.title || "Untitled loop",
    artist: l.artist || "",
    key: keyLabel(l),
    bpm: l.bpm,
    beats: l.beats,
    frames: l.frames,
    sampleRate: l.sampleRate,
    index,
  };
}

function thumbUrl(item) {
  if (!item?.thumb) return "";
  let u = state.thumbUrls.get(item.path);
  if (!u) state.thumbUrls.set(item.path, (u = URL.createObjectURL(item.thumb)));
  return u;
}

// ---- the views --------------------------------------------------------------

const SECTIONS = [
  ["albums", "Albums"],
  ["books", "Books"],
  ["loops", "Loops"],
  ["recordings", "Recordings"],
  ["other", "Other"],
  ["problems", "Problems"],
];

function render() {
  state.catalog = catalog(state.items);
  const n = counts(state.catalog);
  const nav = $("sections");
  nav.replaceChildren(
    ...SECTIONS.map(([id, label]) => {
      const b = el("button", { type: "button", textContent: `${label} ${n[id]}` });
      b.setAttribute("aria-pressed", String(state.section === id));
      b.onclick = () => {
        state.section = id;
        state.open = null;
        render();
      };
      return b;
    }),
  );
  nav.hidden = false;
  if (state.open) renderDetail();
  else renderGrid();
}

function card(img, name, sub, onclick, problem) {
  const b = el(
    "button",
    { type: "button", className: "card" + (problem ? " card--problem" : "") },
    el("img", { src: img, alt: "", loading: "lazy" }),
    el("span", { className: "card__name", textContent: name }),
    sub ? el("span", { className: "u-faint ht-type-small", textContent: sub }) : null,
  );
  b.onclick = onclick;
  return b;
}

const openFile = (path) => () => {
  state.open = { type: "file", path };
  render();
  scrollTo(0, 0);
};

function renderGrid() {
  $("detail").hidden = true;
  const c = state.catalog;
  const grid = $("grid");
  const cards = [];
  const s = state.section;
  if (s === "albums" || s === "problems") {
    for (const a of c.albums) {
      if (s === "problems" && !a.problems.length) continue;
      const art = a.cover || a.tracks.flatMap((t) => t.parts).find(Boolean);
      const sub = [a.artist, plural(a.tracks.length, "track")].filter(Boolean).join(" · ");
      cards.push(
        card(thumbUrl(art), a.title, sub, () => {
          state.open = { type: "album", id: a.id };
          render();
          scrollTo(0, 0);
        }, a.problems.length),
      );
    }
  }
  if (s === "books") {
    for (const b of c.books) {
      const m = b.summary;
      cards.push(card(thumbUrl(b), m.title || b.path, [m.author, plural(m.words, "word")].filter(Boolean).join(" · "), openFile(b.path)));
    }
  }
  if (s === "loops") {
    for (const p of c.loopPacks) {
      const first = p.summary[0];
      const name = p.summary.length === 1 ? first.title : fileTitle(p.path);
      cards.push(card(thumbUrl(p), name, p.summary.length === 1 ? `${first.key} · ${fmtBpm(first.bpm)} bpm` : plural(p.summary.length, "loop"), openFile(p.path)));
    }
  }
  if (s === "recordings") {
    for (const r of c.recordings) {
      const m = r.summary;
      cards.push(card(thumbUrl(r), fileTitle(r.path), [m.video ? "video" : null, clock(m.frames / m.rate)].filter(Boolean).join(" · "), openFile(r.path)));
    }
  }
  if (s === "other") {
    for (const p of c.plain) cards.push(card(thumbUrl(p), fileTitle(p.path), plural(p.summary.length, "entry", "entries"), openFile(p.path)));
    for (const p of c.pictures) cards.push(card(thumbUrl(p), fileTitle(p.path), "a picture", openFile(p.path)));
  }
  if (s === "problems") {
    for (const f of c.failed) cards.push(card(thumbUrl(f), fileTitle(f.path), f.summary, openFile(f.path), true));
  }
  if (!cards.length && state.files.size) cards.push(el("p", { className: "u-faint", textContent: emptyText[s] }));
  grid.replaceChildren(...cards);
  grid.hidden = !cards.length;
}

const emptyText = {
  albums: "No albums in this folder.",
  books: "No books in this folder.",
  loops: "No loops in this folder.",
  recordings: "No recordings in this folder.",
  other: "Nothing else in this folder.",
  problems: "No problems.",
};

const fileTitle = (path) => path.split("/").pop().replace(/\.png$/i, "");

function back() {
  return el("button", {
    type: "button",
    textContent: "← " + SECTIONS.find(([id]) => id === state.section)[1],
    onclick: () => {
      state.open = null;
      render();
    },
  });
}

function renderDetail() {
  $("grid").hidden = true;
  const d = $("detail");
  d.hidden = false;
  if (state.open.type === "album") {
    const a = state.catalog.albums.find((x) => x.id === state.open.id);
    if (!a) return d.replaceChildren(back(), el("p", { textContent: "This album is no longer in the folder." }));
    return d.replaceChildren(back(), albumDetail(a));
  }
  const item = state.items.find((i) => i.path === state.open.path);
  if (!item) return d.replaceChildren(back(), el("p", { textContent: "This file is no longer in the folder." }));
  d.replaceChildren(back(), fileDetail(item));
}

function facts(...lines) {
  return lines.filter(Boolean).map((t) => el("p", { className: "u-dim", textContent: t }));
}

function albumDetail(a) {
  const art = a.cover || a.tracks.flatMap((t) => t.parts).find(Boolean);
  const total = a.tracks.reduce((n, t) => n + t.durationMs, 0);
  const list = el("ol", { className: "tracks" });
  a.tracks.forEach((t, i) => {
    const playable = t.isComplete && (a.cover || !a.encryptedParts);
    const li = el(
      "li",
      {},
      el("span", { className: "tracks__n u-faint", textContent: t.n }),
      el("span", { className: "tracks__title", textContent: t.title }),
      el("span", {
        className: "u-faint ht-type-small",
        textContent: [t.hasLyrics ? "lyrics" : null, t.parts.length > 1 ? `${t.parts.length} parts` : null, t.durationMs ? clock(t.durationMs / 1000) : null]
          .filter(Boolean)
          .join(" · "),
      }),
    );
    li.dataset.album = a.id;
    li.dataset.n = t.n;
    if (!playable) li.setAttribute("aria-disabled", "true");
    else li.onclick = () => playAlbum(a, i);
    list.append(li);
  });
  const body = el(
    "div",
    { className: "detail__body" },
    el("h2", { textContent: a.title }),
    ...facts(
      [a.artist, a.summary?.year].filter(Boolean).join(" · "),
      [plural(a.tracks.length, "track"), total ? clock(total / 1000) : null, a.summary?.encrypted ? "locked with the cover's key" : null].filter(Boolean).join(" · "),
    ),
    a.problems.length ? el("ul", { className: "problems" }, ...a.problems.map((p) => el("li", { textContent: p }))) : null,
    a.duplicates.length ? el("p", { className: "u-faint ht-type-small", textContent: `${plural(a.duplicates.length, "copy", "copies")} of files already here: ${a.duplicates.map((d) => d.path).join(", ")}` }) : null,
    (() => {
      const can = a.tracks.some((t) => t.isComplete) && (a.cover || !a.encryptedParts);
      const first = Math.max(0, a.tracks.findIndex((t) => t.isComplete));
      const r = albumResume(a);
      const row = el("div", { className: "row" });
      if (r) {
        row.append(
          el("button", { type: "button", textContent: "Resume", disabled: !can, onclick: () => playAlbum(a, r.i, r.ms) }),
          el("button", { type: "button", textContent: "Play from the Start", disabled: !can, onclick: () => playAlbum(a, first) }),
          el("span", { className: "u-faint ht-type-small", textContent: `At track ${r.n}, ${clock(r.ms / 1000)}` }),
        );
      } else {
        row.append(el("button", { type: "button", textContent: "Play", disabled: !can, onclick: () => playAlbum(a, first) }));
      }
      return row;
    })(),
    list,
  );
  queueMicrotask(markCurrent);
  return el("div", { className: "detail" }, el("img", { src: thumbUrl(art), alt: "" }), body);
}

function fileDetail(item) {
  const img = el("img", { src: thumbUrl(item), alt: "" });
  const body = el("div", { className: "detail__body" });
  const where = el("p", { className: "u-faint ht-type-small", textContent: `${item.path} · ${item.width} × ${item.height} · ${bytes(item.size)}` });
  const m = item.summary;
  switch (item.kind) {
    case "book":
      body.append(
        el("h2", { textContent: m.title || fileTitle(item.path) }),
        ...facts(m.subtitle, [m.author, m.year].filter(Boolean).join(" · "), `${plural(m.chapters.length, "chapter")} · ${plural(m.words, "word")}${m.plates ? ` · ${plural(m.plates, "plate")}` : ""}`),
        (() => {
          const p = store.place(bookKey(m.id));
          const here = p?.chapter ? m.chapters.find((c) => c.id === p.chapter) : null;
          return el(
            "div",
            { className: "row" },
            el("button", { type: "button", textContent: here ? "Resume" : "Read", onclick: () => openIn("books", item) }),
            here ? el("span", { className: "u-faint ht-type-small", textContent: `At “${here.title}”` }) : null,
          );
        })(),
        el("ol", {}, ...m.chapters.map((c) => el("li", { textContent: `${c.title} — ${plural(c.words, "word")}` }))),
      );
      break;
    case "loops":
      body.append(
        el("h2", { textContent: m.length === 1 ? m[0].title : fileTitle(item.path) }),
        el(
          "ol",
          { className: "tracks" },
          ...m.map((l, i) => {
            const li = el(
              "li",
              {},
              el("span", { className: "tracks__n u-faint", textContent: i + 1 }),
              el("span", { className: "tracks__title", textContent: l.title }),
              el("span", { className: "u-faint ht-type-small", textContent: `${l.key} · ${fmtBpm(l.bpm)} bpm · ${l.beats} beats` }),
            );
            li.onclick = () => playFile(item, { index: l.index, title: l.title, sub: l.artist || fileTitle(item.path), loop: true, ms: (l.frames / l.sampleRate) * 1000 });
            return li;
          }),
        ),
        el("p", { className: "u-faint ht-type-small", textContent: "A loop plays round until you stop it. The mixer plays loops together." }),
      );
      break;
    case "recording":
      body.append(
        el("h2", { textContent: fileTitle(item.path) }),
        ...facts([m.title, clock(m.frames / m.rate), m.video ? `video, ${m.video.count} frames` : null].filter(Boolean).join(" · ")),
        el(
          "div",
          { className: "row" },
          ...(() => {
            const total = (m.frames / m.rate) * 1000;
            const play = (at) => playFile(item, { title: fileTitle(item.path), sub: m.title, ms: total, at });
            const at = store.place(fileKey(item.path))?.ms || 0;
            return at >= 5000 && at < total - 1000
              ? [
                  el("button", { type: "button", textContent: `Resume at ${clock(at / 1000)}`, onclick: () => play(at) }),
                  el("button", { type: "button", textContent: "Play from the Start", onclick: () => play(0) }),
                ]
              : [el("button", { type: "button", textContent: "Play", onclick: () => play(0) })];
          })(),
          el("button", { type: "button", textContent: m.video ? "Watch in the Player" : "Open in the Player", onclick: () => openIn("home", item) }),
        ),
        entryList(m.entries),
      );
      break;
    case "plain":
      body.append(
        el("h2", { textContent: fileTitle(item.path) }),
        el("div", { className: "row" }, el("button", { type: "button", textContent: "Open in the Player", onclick: () => openIn("home", item) })),
        entriesView(item),
      );
      break;
    case "notStegassette":
      body.append(el("h2", { textContent: fileTitle(item.path) }), ...facts("An ordinary picture. Nothing is hidden in it."));
      break;
    default:
      body.append(el("h2", { textContent: fileTitle(item.path) }), ...facts(item.summary || "This file could not be read."));
  }
  body.append(where);
  return el("div", { className: "detail" }, img, body);
}

function entryList(entries) {
  return el("ul", { className: "u-faint ht-type-small" }, ...entries.map((e) => el("li", { textContent: `${e.name} — ${e.mimetype}, ${bytes(e.bytes)}` })));
}

// A plain stegassette, entry by entry: text as text, pictures as pictures,
// the rest to download. HTML never runs here; the player sandboxes it.
function entriesView(item) {
  const box = el("div", { className: "entries" }, el("p", { className: "u-faint", textContent: "Reading…" }));
  (async () => {
    try {
      const { entries } = await playWorker("entries", { file: await state.files.get(item.path)() });
      const out = [];
      for (const e of entries) {
        const url = URL.createObjectURL(e.blob);
        const head = el("p", { className: "u-faint ht-type-small" }, `${e.name} — ${e.mimetype}, ${bytes(e.blob.size)} · `, el("a", { href: url, download: e.name, textContent: "Save" }));
        if (/^text\/html/i.test(e.mimetype)) out.push(head);
        else if (/^text\//i.test(e.mimetype) || /json/i.test(e.mimetype)) out.push(head, el("pre", { textContent: await e.blob.text() }));
        else if (/^image\//i.test(e.mimetype)) out.push(head, el("img", { src: url, alt: e.name }));
        else if (/^audio\//i.test(e.mimetype) && !/^audio\/L\d/i.test(e.mimetype)) out.push(head, el("audio", { src: url, controls: true }));
        else out.push(head);
      }
      box.replaceChildren(...out);
    } catch (e) {
      box.replaceChildren(el("p", { textContent: e.message }));
    }
  })();
  return box;
}

// The books reader and the player fetch ?src=. A blob URL made here is
// good in any tab of this site for as long as this page stays open, and
// the reader holds the whole file once it has fetched it. The tab opens
// during the click, before anything is awaited, or a browser blocks it.
function openIn(page, item) {
  if (page === "books") handBook(item.summary.id);
  const w = window.open("", "_blank");
  if (!w) return setStatus("The browser blocked the new tab. Allow pop-ups for this site, then try again.");
  state.files
    .get(item.path)()
    .then((file) => {
      const src = URL.createObjectURL(file);
      w.location.href = new URL(`../${page}/?src=${encodeURIComponent(src)}`, location.href).href;
    })
    .catch((e) => {
      w.close();
      setStatus(e.message);
    });
}

// ---- the books reader and the folder state --------------------------------
// The reader keeps its place and settings in localStorage, which this page
// shares. So the place from the folder goes in before the reader opens,
// and each change the reader makes comes back as a storage event, to go
// into the folder. The reader itself knows nothing of folders.

const BOOK_POS = "stega-book:pos:";
const BOOK_SETTINGS = "stega-book:settings";
const READER_AT = "stega-library:reader-at"; // the reader settings' time here
const REM = 16; // the app's size is in points, the reader's in rem

function handBook(id) {
  const p = store.place(bookKey(id));
  if (p?.chapter) localStorage.setItem(BOOK_POS + id, JSON.stringify({ chapter: p.chapter, sentence: p.sentence || 0 }));
  const r = store.reader();
  if (r && time(r.at) > (time(localStorage.getItem(READER_AT)) ?? -1)) {
    let s = {};
    try {
      s = JSON.parse(localStorage.getItem(BOOK_SETTINGS) || "{}");
    } catch (_) {}
    Object.assign(s, { font: r.font, size: r.size / REM, leading: r.leading, rate: r.rate });
    localStorage.setItem(BOOK_SETTINGS, JSON.stringify(s));
    localStorage.setItem(READER_AT, r.at);
  }
}

addEventListener("storage", (e) => {
  if (!e.key || e.newValue == null) return;
  try {
    if (e.key.startsWith(BOOK_POS)) {
      const v = JSON.parse(e.newValue);
      if (typeof v.chapter === "string")
        store.setPlace(bookKey(e.key.slice(BOOK_POS.length)), { chapter: v.chapter, sentence: v.sentence | 0 });
    } else if (e.key === BOOK_SETTINGS) {
      const v = JSON.parse(e.newValue);
      if (!["mono", "serif", "sans"].includes(v.font)) return;
      store.setReader({ font: v.font, size: Math.round(v.size * REM * 100) / 100, leading: Number(v.leading), rate: Number(v.rate) });
      const r = store.reader();
      if (r) localStorage.setItem(READER_AT, r.at);
    }
  } catch (_) {}
});

// ---- the player -------------------------------------------------------------
// A queue of tracks; a track is one or more parts, each one image. The
// parts are known in advance (frames and rate come from part.json), so the
// timeline is whole before anything decodes. Two parts are held at most:
// the one playing and the one after it, scheduled to start on the sample
// the first one ends.

let actx = null;
const ctx = () => {
  if (!actx) actx = new AudioContext();
  if (actx.state === "suspended") actx.resume();
  return actx;
};

const np = {
  queue: [], // { title, sub, art, lyrics, ms, segs: [{ path, ms, key, index }], loop, albumId, n }
  t: -1, // track index
  seg: 0, // part index within the track
  playing: false,
  base: 0, // seconds into the current part when it last started
  startedAt: 0, // context time at that start
  sources: [], // { src, seg }
  buffers: new Map(), // "t:seg" → AudioBuffer | Promise
  gen: 0,
  waiting: false,
};

async function playAlbum(a, t, ms = 0) {
  let record = null,
    art = thumbUrl(a.cover);
  if (a.cover) {
    try {
      const c = await playWorker("cover", { file: await state.files.get(a.cover.path)() });
      record = c.record;
      if (c.artwork) art = URL.createObjectURL(c.artwork);
    } catch (e) {
      setStatus(e.message);
      return;
    }
  }
  const key = record?.encrypted ? record.key : null;
  const queue = a.tracks
    .filter((tr) => tr.isComplete)
    .map((tr) => {
      const rec = record?.tracks?.find((x) => x.n === tr.n);
      return {
        title: tr.title,
        sub: [a.artist, a.title].filter(Boolean).join(" — "),
        art,
        lyrics: rec?.lyrics?.length ? rec.lyrics : null,
        albumId: a.id,
        n: tr.n,
        segs: tr.parts.map((p) => ({ path: p.path, ms: (p.summary.frames / p.summary.rate) * 1000, key })),
      };
    });
  const start = queue.findIndex((q) => q.n === a.tracks[t].n);
  load(queue, Math.max(0, start), ms);
}

// A loop is not a place to come back to; a recording is, by its path.
function playFile(item, { index, title, sub, loop, ms, at = 0 }) {
  const path = loop ? null : item.path;
  load([{ title, sub, art: thumbUrl(item), lyrics: null, loop, path, segs: [{ path: item.path, ms, index }] }], 0, at);
}

function load(queue, t, ms = 0) {
  savePlace();
  stopSources();
  np.queue = queue;
  np.buffers.clear();
  np.ended = false;
  const q = queue[t];
  // the part that holds `ms`, and how far into it
  let rest = Math.max(0, Math.min(ms, trackMs(q) - 50)),
    seg = 0;
  while (seg < q.segs.length - 1 && rest >= q.segs[seg].ms) rest -= q.segs[seg++].ms;
  startTrack(t, seg, rest / 1000);
}

const trackMs = (q) => q.segs.reduce((n, s) => n + s.ms, 0);
const segStartMs = (q, seg) => q.segs.slice(0, seg).reduce((n, s) => n + s.ms, 0);

function bufferFor(t, seg) {
  const k = `${t}:${seg}`;
  if (np.buffers.has(k)) return np.buffers.get(k);
  const s = np.queue[t].segs[seg];
  const p = (async () => {
    const file = await state.files.get(s.path)();
    const { mimetype, pcm } = await playWorker("audio", { file, key: s.key, index: s.index });
    const buf = toAudioBuffer(new Uint8Array(pcm), mimetype);
    if (np.buffers.get(k) === p) np.buffers.set(k, buf);
    return buf;
  })();
  np.buffers.set(k, p);
  p.catch(() => np.buffers.delete(k));
  return p;
}

// STGC PCM straight into the AudioBuffer's channels: the same formulas as
// the codec's toFloat32, and releases.js pcmToAudioBuffer.
function toAudioBuffer(data, mimetype) {
  const m = Stegassette_parseMime(mimetype);
  const B = m.bits >> 3,
    M = m.channels;
  const frames = Math.floor(data.length / B / M);
  const buf = ctx().createBuffer(M, Math.max(1, frames), m.rate);
  for (let c = 0; c < M; c++) {
    const out = buf.getChannelData(c);
    for (let s = 0; s < frames; s++) {
      const o = (m.layout === "interleaved" ? s * M + c : c * frames + s) * B;
      out[s] =
        B === 1
          ? (data[o] - 128) / 128
          : B === 2
            ? (data[o] * 256 + data[o + 1]) / 32767.5 - 1
            : (data[o] * 65536 + data[o + 1] * 256 + data[o + 2]) / 8388607.5 - 1;
    }
  }
  return buf;
}

// parseAudioMime, from the codec; kept here so the page needs no codec.
function Stegassette_parseMime(s) {
  return {
    bits: parseInt((s.match(/audio\/L(\d+)/i) || [])[1] || "16"),
    rate: parseInt((s.match(/rate=(\d+)/i) || [])[1] || "44100"),
    channels: parseInt((s.match(/channels=(\d+)/i) || [])[1] || "1"),
    layout: (s.match(/layout=([\w-]+)/i) || [])[1] || "planar",
  };
}

function stopSources() {
  np.gen++;
  for (const { src } of np.sources) {
    src.onended = null;
    try {
      src.stop();
    } catch (_) {}
  }
  np.sources = [];
  np.playing = false;
  np.waiting = false;
}

/** Seconds into the current track. */
function position() {
  const q = np.queue[np.t];
  if (!q) return 0;
  const inSeg = np.playing && !np.waiting ? np.base + ctx().currentTime - np.startedAt : np.base;
  const dur = q.segs[np.seg].ms / 1000;
  return segStartMs(q, np.seg) / 1000 + (q.loop ? inSeg % dur : Math.min(inSeg, dur));
}

async function startTrack(t, seg, offset) {
  stopSources();
  np.ended = false;
  const gen = np.gen;
  np.t = t;
  np.seg = seg;
  np.base = offset;
  np.playing = true;
  np.waiting = true;
  showNowPlaying();
  prune(t, seg);
  let buf;
  try {
    buf = await bufferFor(t, seg);
  } catch (e) {
    if (gen !== np.gen) return;
    np.playing = false;
    np.waiting = false;
    $("barSub").textContent = e.message;
    tick();
    return;
  }
  if (gen !== np.gen) return;
  np.waiting = false;
  np.startedAt = ctx().currentTime + 0.05;
  schedule(t, seg, buf, np.startedAt, offset, gen);
}

/** Holds two decoded parts at most: this one and the one after it. */
function prune(t, seg) {
  const n = after(t, seg);
  const keep = new Set([`${t}:${seg}`, n ? `${n[0]}:${n[1]}` : ""]);
  for (const k of [...np.buffers.keys()]) if (!keep.has(k)) np.buffers.delete(k);
}

/** The part after (t, seg) in the queue, or null at the end. */
function after(t, seg) {
  const q = np.queue[t];
  if (seg + 1 < q.segs.length) return [t, seg + 1];
  if (t + 1 < np.queue.length) return [t + 1, 0];
  return null;
}

function schedule(t, seg, buf, when, offset, gen) {
  const q = np.queue[t];
  const src = ctx().createBufferSource();
  src.buffer = buf;
  src.loop = !!q.loop;
  src.connect(ctx().destination);
  src.start(when, offset);
  const entry = { src, t, seg, when, offset };
  np.sources.push(entry);
  // this part is now the current one once its start time comes
  const begin = () => {
    if (gen !== np.gen) return;
    np.t = t;
    np.seg = seg;
    np.base = offset;
    np.startedAt = when;
    prune(t, seg);
    showNowPlaying();
  };
  const lead = (when - ctx().currentTime) * 1000;
  if (lead > 10) setTimeout(begin, lead);
  else begin();
  if (q.loop) return;
  const end = when + buf.duration - offset;
  const next = after(t, seg);
  src.onended = () => {
    if (gen !== np.gen) return;
    np.sources = np.sources.filter((s) => s !== entry);
    if (np.sources.length) return; // the next part is already going
    // nothing scheduled after this one: the end, or a decode still running
    if (!next) {
      // the end: next time, it starts over
      savePlace(q.albumId ? 0 : t, 0);
      np.ended = true;
      np.playing = false;
      np.base = 0;
      np.seg = 0;
      tick();
      return;
    }
    startTrack(next[0], next[1], 0);
  };
  if (!next) return;
  bufferFor(next[0], next[1]).then((nb) => {
    if (gen !== np.gen) return;
    if (ctx().currentTime < end - 0.02) schedule(next[0], next[1], nb, end, 0, gen);
    // else: onended starts it, late, with a gap the decode caused
  }, () => {});
}

function pause() {
  if (!np.playing) return;
  const q = np.queue[np.t];
  const pos = position();
  stopSources();
  np.base = pos - segStartMs(q, np.seg) / 1000;
  savePlace();
  tick();
}

// ---- places: where an album or a recording was left, for every device ----

let lastSaved = 0;
function savePlace(t = np.t, ms = null) {
  const q = np.queue[t];
  if (!q || np.ended) return;
  lastSaved = Date.now();
  ms = ms ?? Math.round(position() * 1000);
  if (q.albumId) store.setPlace(albumKey(q.albumId), { track: q.n, ms });
  else if (q.path) store.setPlace(fileKey(q.path), { ms });
}

/** Where an album was left, past the first seconds of its first track. */
function albumResume(a) {
  const p = store.place(albumKey(a.id));
  if (!p || !Number.isInteger(p.track)) return null;
  const i = a.tracks.findIndex((t) => t.n === p.track && t.isComplete);
  if (i < 0) return null;
  const ms = p.ms || 0;
  const first = a.tracks.find((t) => t.isComplete)?.n;
  return p.track === first && ms < 5000 ? null : { i, n: p.track, ms };
}

function seekTo(sec) {
  const q = np.queue[np.t];
  if (!q) return;
  let ms = Math.max(0, Math.min(sec * 1000, trackMs(q) - 50));
  let seg = 0;
  while (seg < q.segs.length - 1 && ms >= q.segs[seg].ms) ms -= q.segs[seg++].ms;
  if (np.playing) startTrack(np.t, seg, ms / 1000);
  else {
    np.seg = seg;
    np.base = ms / 1000;
    tick();
  }
}

$("barToggle").onclick = () => {
  if (np.t < 0) return;
  if (np.playing) pause();
  else startTrack(np.t, np.seg, np.base);
};
$("barPrev").onclick = () => {
  if (np.t < 0) return;
  if (position() > 3 || np.t === 0) startTrack(np.t, 0, 0);
  else startTrack(np.t - 1, 0, 0);
};
$("barNext").onclick = () => {
  if (np.t >= 0 && np.t + 1 < np.queue.length) startTrack(np.t + 1, 0, 0);
};
let dragging = false;
$("barSeek").addEventListener("pointerdown", () => (dragging = true));
$("barSeek").addEventListener("input", () => {
  const q = np.queue[np.t];
  if (q) $("barTime").textContent = `${clock(($("barSeek").value / 1000) * (trackMs(q) / 1000))} / ${clock(trackMs(q) / 1000)}`;
});
$("barSeek").addEventListener("change", () => {
  dragging = false;
  const q = np.queue[np.t];
  if (q) seekTo(($("barSeek").value / 1000) * (trackMs(q) / 1000));
});

function showNowPlaying() {
  const q = np.queue[np.t];
  if (!q) return;
  $("bar").hidden = false;
  $("barArt").src = q.art || "";
  $("barTitle").textContent = q.title;
  $("barSub").textContent = q.sub || "";
  $("barPrev").disabled = false;
  $("barNext").disabled = np.t + 1 >= np.queue.length;
  if ("mediaSession" in navigator) {
    navigator.mediaSession.metadata = new MediaMetadata({ title: q.title, artist: q.sub || "", artwork: q.art ? [{ src: q.art }] : [] });
  }
  markCurrent();
  tick();
}

function markCurrent() {
  const q = np.queue[np.t];
  for (const li of document.querySelectorAll(".tracks li[data-album]")) {
    li.setAttribute("aria-current", String(!!q && li.dataset.album === q.albumId && Number(li.dataset.n) === q.n));
  }
}

// lyrics: the line whose time has come, as the app's Player.lyric
function lyricAt(lines, ms) {
  let ans = null;
  for (const l of lines) {
    if (l.t <= ms) ans = l;
    else break;
  }
  return ans;
}

function tick() {
  const q = np.queue[np.t];
  if (!q) return;
  const pos = position();
  const total = trackMs(q) / 1000;
  if (!dragging) {
    $("barSeek").value = total ? Math.round((pos / total) * 1000) : 0;
    $("barTime").textContent = `${clock(pos)} / ${clock(total)}`;
  }
  $("barToggle").textContent = np.playing ? (np.waiting ? "Loading…" : "Pause") : "Play";
  const line = q.lyrics ? lyricAt(q.lyrics, pos * 1000) : null;
  $("barLyric").textContent = line ? line.line : "";
  $("barLyric").hidden = !q.lyrics;
  if (np.playing && !np.waiting && Date.now() - lastSaved > 5000) savePlace();
}
setInterval(tick, 100);

if ("mediaSession" in navigator) {
  const ms = navigator.mediaSession;
  ms.setActionHandler("play", () => $("barToggle").click());
  ms.setActionHandler("pause", () => pause());
  ms.setActionHandler("previoustrack", () => $("barPrev").click());
  ms.setActionHandler("nexttrack", () => $("barNext").click());
}
