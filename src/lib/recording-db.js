// 회의 녹음 저장소 — 이 PC 의 IndexedDB (확장 출처 하나를 오프스크린 문서·사이드 패널이 같이 쓴다)
//
//   meta   : { id, name, createdAt, status: "recording"|"done", mime, durationMs, size, deviceLabel, recovered? }
//   chunks : { id, seq, blob }   녹음 중 CHUNK_MS 마다 쌓는 조각 (크롬이 꺼져도 여기까지는 남는다)
//   audio  : { id, blob }        녹음이 끝나면 조각을 이어 붙인 파일 하나
//
// 동기화·백업에는 넣지 않는다. 「데이터 지우기」(이 PC / 전체)는 DB 를 통째로 지운다.

export const DB_NAME = "ua_recordings";
const DB_VERSION = 1;

let dbPromise = null;

function req(r) {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

function done(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = tx.onerror = () => reject(tx.error || new Error("저장 실패"));
  });
}

export function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const r = indexedDB.open(DB_NAME, DB_VERSION);
    r.onupgradeneeded = () => {
      const db = r.result;
      if (!db.objectStoreNames.contains("meta")) db.createObjectStore("meta", { keyPath: "id" });
      if (!db.objectStoreNames.contains("chunks")) db.createObjectStore("chunks", { keyPath: ["id", "seq"] });
      if (!db.objectStoreNames.contains("audio")) db.createObjectStore("audio", { keyPath: "id" });
    };
    r.onsuccess = () => {
      const db = r.result;
      // 다른 화면이 DB 를 지우려 하면(데이터 지우기) 연결을 닫아 막지 않는다
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
      };
      resolve(db);
    };
    r.onerror = () => {
      dbPromise = null;
      reject(r.error);
    };
  });
  return dbPromise;
}

const chunkRange = (id) => IDBKeyRange.bound([id, 0], [id, Number.MAX_SAFE_INTEGER]);

export async function putMeta(meta) {
  const db = await openDb();
  const tx = db.transaction("meta", "readwrite");
  tx.objectStore("meta").put(meta);
  await done(tx);
}

export async function getMeta(id) {
  const db = await openDb();
  return req(db.transaction("meta").objectStore("meta").get(id));
}

/** 최근 녹음이 위로 */
export async function listMeta() {
  const db = await openDb();
  const all = await req(db.transaction("meta").objectStore("meta").getAll());
  return all.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

/** 조각 하나와 진행 상황(길이·크기)을 함께 저장 */
export async function putChunk(id, seq, blob, progress) {
  const db = await openDb();
  const tx = db.transaction(["chunks", "meta"], "readwrite");
  tx.objectStore("chunks").put({ id, seq, blob });
  if (progress) {
    const store = tx.objectStore("meta");
    const r = store.get(id);
    r.onsuccess = () => {
      if (r.result) store.put({ ...r.result, ...progress, updatedAt: Date.now() });
    };
  }
  await done(tx);
}

/**
 * 조각을 이어 붙여 파일 하나로 만들고 조각은 지운다. 조각이 하나도 없으면 녹음 기록을 지운다.
 * @returns {Promise<object|null>} 완성된 meta (조각이 없었으면 null)
 */
export async function finalizeRecording(id, patch = {}) {
  const db = await openDb();
  const tx = db.transaction(["meta", "chunks", "audio"], "readwrite");
  const metaStore = tx.objectStore("meta");
  const chunkStore = tx.objectStore("chunks");
  let result = null;
  const metaReq = metaStore.get(id);
  const chunksReq = chunkStore.getAll(chunkRange(id));
  chunksReq.onsuccess = () => {
    const meta = metaReq.result;
    if (!meta || meta.status !== "recording") return; // 이미 마무리됨(다른 창의 패널 등)
    const parts = (chunksReq.result || []).sort((a, b) => a.seq - b.seq).map((c) => c.blob);
    chunkStore.delete(chunkRange(id));
    if (!parts.length) {
      metaStore.delete(id);
      return;
    }
    const blob = new Blob(parts, { type: (meta.mime || "audio/webm").split(";")[0] });
    tx.objectStore("audio").put({ id, blob });
    result = { ...meta, ...patch, status: "done", size: blob.size, updatedAt: Date.now() };
    metaStore.put(result);
  };
  await done(tx);
  return result;
}

/** 이 시간 넘게 새 조각이 없으면 끝나지 않은 녹음으로 본다 (조각은 10초마다 쌓인다) */
const STALE_MS = 60000;

/** 끝나지 않은 녹음(크롬 종료·오류)을 남은 조각으로 마무리한다. activeId 는 지금 녹음 중인 것 */
export async function recoverUnfinished(activeId, now = Date.now()) {
  const list = await listMeta();
  let n = 0;
  for (const m of list) {
    const last = m.updatedAt || m.createdAt || 0;
    if (m.status === "recording" && m.id !== activeId && now - last > STALE_MS) {
      if (await finalizeRecording(m.id, { recovered: true })) n++;
    }
  }
  return n;
}

export async function getAudio(id) {
  const db = await openDb();
  const r = await req(db.transaction("audio").objectStore("audio").get(id));
  return r ? r.blob : null;
}

export async function renameRecording(id, name) {
  const db = await openDb();
  const tx = db.transaction("meta", "readwrite");
  const store = tx.objectStore("meta");
  const r = store.get(id);
  r.onsuccess = () => {
    if (r.result) store.put({ ...r.result, name });
  };
  await done(tx);
}

export async function deleteRecording(id) {
  const db = await openDb();
  const tx = db.transaction(["meta", "chunks", "audio"], "readwrite");
  tx.objectStore("meta").delete(id);
  tx.objectStore("chunks").delete(chunkRange(id));
  tx.objectStore("audio").delete(id);
  await done(tx);
}

/** DB 통째로 지우기 (데이터 지우기) */
export async function deleteAllRecordings() {
  if (dbPromise) {
    const db = await dbPromise.catch(() => null);
    if (db) db.close();
    dbPromise = null;
  }
  await new Promise((resolve, reject) => {
    const r = indexedDB.deleteDatabase(DB_NAME);
    r.onsuccess = () => resolve();
    r.onerror = () => reject(r.error);
    r.onblocked = () => resolve(); // 다른 연결이 닫히면 이어서 지워진다
  });
}

/** 실시간 자막 한 줄 추가 — { t: 녹음 시작부터 ms, text } (meta.transcript 배열) */
export async function appendTranscript(id, line) {
  const db = await openDb();
  const tx = db.transaction("meta", "readwrite");
  const store = tx.objectStore("meta");
  const r = store.get(id);
  r.onsuccess = () => {
    if (r.result) store.put({ ...r.result, transcript: [...(r.result.transcript || []), line] });
  };
  await done(tx);
}
