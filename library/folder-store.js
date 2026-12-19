/* ==========================================================
   stegassette/library — this browser's side of the folder state.

   state.js holds the format and the merge; this holds the files.
   It reads every device's .stega/state/*.json, keeps this
   browser's own entries, and writes them back:

   - Chrome and Edge, given leave to edit the folder: into
     .stega/state/<device>.json, at most every two seconds.
   - Otherwise, the file can be saved as a download, to put in
     .stega/state by hand. Until then the entries stay in this
     browser (localStorage), so nothing is lost.
   ========================================================== */

import * as S from "./state.js";

const DEVICE_KEY = "stega-library:device";
const ownKey = (folder) => `stega-library:state:${folder}`;

export function device() {
  let d = localStorage.getItem(DEVICE_KEY);
  if (!d) {
    d = crypto.randomUUID();
    localStorage.setItem(DEVICE_KEY, d);
  }
  return d;
}

export function createStore(onChange) {
  const me = device();
  let folder = ""; // the folder's name: the local copy's key
  let dir = null; // a FileSystemDirectoryHandle, when the browser gives one
  let others = []; // every other device's state
  let own = S.empty(me);
  let merged = { places: {}, reader: null };
  let timer = null;
  let unsaved = false; // own entries the folder does not have yet

  const remerge = () => {
    merged = S.merge([...others, own]);
    onChange?.();
  };

  async function canWrite() {
    if (!dir || !dir.queryPermission) return false;
    return (await dir.queryPermission({ mode: "readwrite" })) === "granted";
  }

  /**
   * files: [{ name, text: () => Promise<string> }], every file in
   * .stega/state. handle: the folder's handle, when there is one.
   */
  async function open(name, files, handle = null) {
    folder = name;
    dir = handle;
    const all = [];
    for (const f of files) {
      try {
        const s = S.parse(f.name, await f.text());
        if (s) all.push(s);
      } catch (_) {}
    }
    others = all.filter((s) => s.device !== me);
    // this browser's file in the folder, or its local copy, whichever is newer
    const inFolder = all.find((s) => s.device === me);
    let local = null;
    try {
      local = S.parse(`${me}.json`, localStorage.getItem(ownKey(folder)) || "");
    } catch (_) {}
    own = newest(inFolder, local) || S.empty(me);
    unsaved = !!local && local !== inFolder && own === local && !sameState(local, inFolder);
    remerge();
    if (unsaved && (await canWrite())) schedule();
  }

  function newest(a, b) {
    if (!a || !b) return a || b;
    const t = (s) =>
      Math.max(
        0,
        ...Object.values(s.places).map((p) => S.time(p.at) || 0),
        ...Object.values(s.crates || {}).map((c) => S.time(c.at) || 0),
        S.time(s.settings.reader?.at) || 0,
      );
    return t(b) > t(a) ? b : a;
  }
  const sameState = (a, b) => !!b && S.serialize(a) === S.serialize(b);

  function set(mutate) {
    mutate(own);
    try {
      localStorage.setItem(ownKey(folder), S.serialize(own));
    } catch (_) {}
    unsaved = true;
    remerge();
    schedule();
  }

  function schedule() {
    clearTimeout(timer);
    timer = setTimeout(flush, 2000);
  }

  async function flush() {
    clearTimeout(timer);
    if (!unsaved || !(await canWrite())) return;
    try {
      const d = await (await dir.getDirectoryHandle(".stega", { create: true })).getDirectoryHandle("state", { create: true });
      const w = await (await d.getFileHandle(`${me}.json`, { create: true })).createWritable();
      await w.write(S.serialize(own));
      await w.close();
      unsaved = false;
      onChange?.();
    } catch (_) {
      // leave it unsaved; the local copy still has it
    }
  }

  return {
    open,
    flush,
    get merged() {
      return merged;
    },
    get unsaved() {
      return unsaved;
    },
    canWrite,
    place: (key) => merged.places[key] || null,
    setPlace(key, fields) {
      const p = { at: S.stamp(), ...fields };
      if (S.samePlace(merged.places[key], p)) return;
      set((s) => (s.places[key] = p));
    },
    reader: () => merged.reader,
    setReader(fields) {
      const r = { at: S.stamp(), ...fields };
      if (S.sameReader(merged.reader, r)) return;
      set((s) => (s.settings.reader = r));
    },
    /** Asks for leave to edit the folder. Needs a click. */
    async allowWrites() {
      if (!dir?.requestPermission) return false;
      const ok = (await dir.requestPermission({ mode: "readwrite" })) === "granted";
      if (ok) await flush();
      return ok;
    },
    /** This browser's file, as a download, for a browser that cannot write. */
    download() {
      const a = document.createElement("a");
      a.href = URL.createObjectURL(new Blob([S.serialize(own)], { type: "application/json" }));
      a.download = `${me}.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
      unsaved = false;
      onChange?.();
    },
  };
}
