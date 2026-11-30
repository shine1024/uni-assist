// 오프스크린 문서 — 회의 녹음 (마이크)
//
// 사이드 패널은 닫히면 같이 꺼지므로 녹음은 여기서 한다. 패널이 다시 열리면 REC_STATUS 로 상태를 받아 간다.
// 녹음 조각은 CHUNK_MS 마다 IndexedDB 에 저장 → 크롬이 꺼져도 그때까지는 남고, 다음에 패널을 열 때 마무리된다.
//
// 오프스크린 문서는 권한 창을 띄울 수 없다. 처음에는 확장 탭(src/recorder/mic-permission.html)에서 한 번 허용받는다.
import { AUDIO_BITS_PER_SECOND, CHUNK_MS, cleanName, elapsedMs, micErrorCode, pickMimeType } from "../lib/recorder.js";
import { finalizeRecording, putChunk, putMeta } from "../lib/recording-db.js";

const EXT_ORIGIN = `chrome-extension://${chrome.runtime.id}/`;

/** @type {null | object} */
let rec = null; // { id, name, mime, stream, mr, ctx, analyser, buf, seq, size, accumulatedMs, segmentStart, writes, deviceLabel }
let lastResult = null; // 마지막으로 끝난 녹음 { id, name, durationMs, error? } — 패널이 닫혀 있을 때 끝난 경우 알려 준다

function status() {
  if (!rec) return { ok: true, state: "idle", last: lastResult };
  return {
    ok: true,
    state: rec.finished || rec.mr.state === "inactive" ? "saving" : rec.mr.state === "paused" ? "paused" : "recording",
    id: rec.id,
    name: rec.name,
    elapsedMs: elapsedMs(rec),
    size: rec.size,
    deviceLabel: rec.deviceLabel,
    level: readLevel(),
    storeError: rec.storeError || null,
    reconnecting: rec.reconnecting,
    reconnects: rec.reconnects,
    canReconnect: !!rec.dest,
  };
}

function readLevel() {
  if (!rec || !rec.analyser || rec.mr.state !== "recording") return 0;
  if (rec.ctx.state !== "running") return null; // 자동 재생 정책 등으로 분석기가 멈춰 있으면 표시하지 않는다
  rec.analyser.getFloatTimeDomainData(rec.buf);
  let sum = 0;
  for (let i = 0; i < rec.buf.length; i++) sum += rec.buf[i] * rec.buf[i];
  return Math.sqrt(sum / rec.buf.length);
}

// 회의실(스피커 출력 없음): 에코 제거는 끄고, 멀리서 말하는 소리를 키우는 자동 음량과 잡음 제거만 쓴다
function micConstraints(deviceId) {
  return {
    audio: {
      deviceId: deviceId ? { exact: deviceId } : undefined,
      channelCount: 1,
      echoCancellation: false,
      noiseSuppression: true,
      autoGainControl: true,
    },
  };
}

const errText = (e) => (e ? `${e.name}: ${e.message}` : "");
const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

/** 마이크를 오디오 그래프에 꽂는다 (재연결 때 바꿔 끼운다) */
function plugMic(r, stream) {
  if (r.source) {
    try {
      r.source.disconnect();
    } catch (_) {
      /* 이미 끊김 */
    }
  }
  r.stream = stream;
  const track = stream.getAudioTracks()[0];
  r.deviceLabel = (track && track.label) || r.deviceLabel;
  if (r.ctx) {
    r.source = r.ctx.createMediaStreamSource(stream);
    r.source.connect(r.analyser);
    if (r.dest) r.source.connect(r.dest);
  }
  if (track) track.onended = () => onMicLost(r, track);
}

/**
 * 마이크가 끊기면(블루투스 전환·USB 흔들림·다른 앱이 장치를 잡음 등) 다시 열어 같은 녹음에 이어 붙인다.
 * 녹음기는 오디오 그래프의 출력(dest)을 녹음하므로 멈추지 않는다 — 끊긴 동안은 무음.
 * 다시 열지 못하면 거기까지 저장하고 끝낸다.
 */
async function onMicLost(r, track) {
  if (rec !== r || r.finished || r.stream.getAudioTracks()[0] !== track) return;
  r.drops.push({ at: elapsedMs(r), reason: track.muted ? "muted" : "ended" });
  if (!r.dest) {
    // 오디오 그래프를 못 쓰는 환경: 녹음기가 마이크를 직접 녹음하므로 이어 붙일 수 없다
    r.endReason = "MIC_LOST";
    return stopRecorder(r);
  }
  r.reconnecting = true;
  let lastErr = null;
  for (let i = 0; i < 6 && rec === r && !r.finished; i++) {
    await sleep(i === 0 ? 300 : 1500);
    try {
      // 고른 마이크가 사라졌으면(빠짐) 기본 마이크로라도 이어 간다
      let stream;
      try {
        stream = await navigator.mediaDevices.getUserMedia(micConstraints(r.deviceId));
      } catch (e) {
        if (!r.deviceId) throw e;
        stream = await navigator.mediaDevices.getUserMedia(micConstraints(""));
      }
      if (rec !== r || r.finished) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      r.stream.getTracks().forEach((t) => t.stop());
      plugMic(r, stream);
      r.reconnecting = false;
      r.reconnects++;
      return;
    } catch (e) {
      lastErr = e;
    }
  }
  r.reconnecting = false;
  if (rec !== r || r.finished) return;
  r.endReason = "MIC_LOST";
  r.endDetail = errText(lastErr);
  stopRecorder(r);
}

async function start({ deviceId, name } = {}) {
  if (rec) return { ok: false, code: "BUSY" };
  const mime = pickMimeType((m) => MediaRecorder.isTypeSupported(m));
  if (!mime) return { ok: false, code: "NO_FORMAT" };

  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia(micConstraints(deviceId));
  } catch (e) {
    return { ok: false, code: micErrorCode(e), detail: errText(e) };
  }
  if (rec) {
    // 권한을 기다리는 사이 다른 시작 요청이 먼저 끝났다
    stream.getTracks().forEach((t) => t.stop());
    return { ok: false, code: "BUSY" };
  }

  const createdAt = Date.now();
  const id = `rec_${createdAt.toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const r = {
    id,
    name: cleanName(name, new Date(createdAt)),
    mime,
    deviceId: deviceId || "",
    seq: 0,
    size: 0,
    accumulatedMs: 0,
    segmentStart: null,
    writes: Promise.resolve(),
    deviceLabel: "",
    storeError: null,
    drops: [], // 마이크가 끊긴 기록 { at(녹음 시간 ms), reason }
    reconnects: 0,
    reconnecting: false,
  };

  // 오디오 그래프: 마이크 → (입력 크기 분석기, 녹음용 출력 dest). 녹음기는 dest 를 녹음 → 마이크를 바꿔 끼워도 녹음이 이어진다
  try {
    r.ctx = new AudioContext();
    await r.ctx.resume().catch(() => {});
    r.analyser = r.ctx.createAnalyser();
    r.analyser.fftSize = 1024;
    r.buf = new Float32Array(r.analyser.fftSize);
    if (r.ctx.state === "running") {
      r.dest = r.ctx.createMediaStreamDestination();
      r.dest.channelCount = 1;
    }
  } catch (_) {
    r.ctx = r.analyser = r.dest = null;
  }
  plugMic(r, stream);

  try {
    await putMeta({ id, name: r.name, createdAt, status: "recording", mime, durationMs: 0, size: 0, deviceLabel: r.deviceLabel });
  } catch (_) {
    stream.getTracks().forEach((t) => t.stop());
    if (r.ctx) r.ctx.close().catch(() => {});
    return { ok: false, code: "STORE_ERROR" };
  }

  // 그래프를 못 쓰면(오디오 컨텍스트가 멈춤) 마이크를 직접 녹음 — 이 경우 끊기면 재연결 없이 끝난다
  r.mr = new MediaRecorder(r.dest ? r.dest.stream : stream, { mimeType: mime, audioBitsPerSecond: AUDIO_BITS_PER_SECOND });
  r.mr.ondataavailable = (e) => {
    if (!e.data || !e.data.size) return;
    const seq = r.seq++;
    r.size += e.data.size;
    const progress = { durationMs: elapsedMs(r), size: r.size, drops: r.drops.length };
    r.writes = r.writes
      .then(() => putChunk(id, seq, e.data, progress))
      .catch(() => {
        r.storeError = "STORE_ERROR";
      });
  };
  r.mr.onstop = () => finish(r);
  r.mr.onerror = (e) => {
    r.endReason = "MIC_ERROR";
    r.endDetail = errText(e && e.error);
    stopRecorder(r);
  };

  rec = r;
  r.mr.start(CHUNK_MS);
  r.segmentStart = Date.now();
  return status();
}

function stopRecorder(r) {
  if (r.segmentStart) {
    r.accumulatedMs += Date.now() - r.segmentStart;
    r.segmentStart = null;
  }
  if (r.mr.state !== "inactive") r.mr.stop(); // 남은 조각(dataavailable) → onstop → finish
  else finish(r);
}

async function finish(r) {
  if (r.finished) return;
  r.finished = true;
  r.stream.getTracks().forEach((t) => t.stop());
  if (r.ctx) r.ctx.close().catch(() => {});
  // stop() 직후 마지막 dataavailable 이 onstop 보다 먼저 오므로 그 저장까지 기다린다
  await r.writes;
  let meta = null;
  let error = r.storeError || null;
  try {
    meta = await finalizeRecording(r.id, {
      durationMs: r.accumulatedMs,
      drops: r.drops.length,
      ...(r.endReason ? { endReason: r.endReason, endDetail: r.endDetail || "" } : {}),
    });
  } catch (_) {
    error = "STORE_ERROR";
  }
  lastResult = {
    id: r.id,
    name: r.name,
    durationMs: r.accumulatedMs,
    saved: !!meta,
    endReason: r.endReason || null,
    endDetail: r.endDetail || "",
    drops: r.drops.length,
    reconnects: r.reconnects,
    error,
    at: Date.now(),
  };
  if (rec === r) rec = null;
  const waiters = r.stopWaiters || [];
  waiters.forEach((fn) => fn(lastResult));
}

function stop() {
  if (!rec) return Promise.resolve({ ok: false, code: "NOT_RECORDING" });
  const r = rec;
  return new Promise((resolve) => {
    (r.stopWaiters ||= []).push((last) => resolve({ ok: true, state: "idle", last }));
    stopRecorder(r);
  });
}

function pause() {
  if (!rec || rec.mr.state !== "recording") return { ok: false, code: "NOT_RECORDING" };
  rec.mr.pause();
  rec.accumulatedMs += Date.now() - rec.segmentStart;
  rec.segmentStart = null;
  return status();
}

function resume() {
  if (!rec || rec.mr.state !== "paused") return { ok: false, code: "NOT_RECORDING" };
  rec.mr.resume();
  rec.segmentStart = Date.now();
  return status();
}

/** 데이터 지우기 직전: 저장하지 않고 끝낸다 */
function cancel() {
  if (!rec) return { ok: true };
  const r = rec;
  rec = null;
  r.finished = true;
  r.mr.ondataavailable = null;
  r.mr.onstop = null;
  if (r.mr.state !== "inactive") r.mr.stop();
  r.stream.getTracks().forEach((t) => t.stop());
  if (r.ctx) r.ctx.close().catch(() => {});
  lastResult = null;
  return { ok: true };
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.target !== "offscreen" || typeof msg.type !== "string" || !msg.type.startsWith("REC_")) return;
  // 확장 자신의 페이지(사이드 패널·서비스 워커, 패널을 탭으로 연 경우 포함)에서만 받는다.
  // 웹페이지에 주입된 스크립트는 sender.url 이 그 페이지 주소라 거절된다 (이 확장은 웹페이지에 넣을 수 있는 페이지가 없다)
  if (sender.id !== chrome.runtime.id || !String(sender.url || "").startsWith(EXT_ORIGIN)) {
    sendResponse({ ok: false, code: "BAD_REQUEST" });
    return;
  }
  const run = {
    REC_START: () => start(msg),
    REC_STOP: stop,
    REC_PAUSE: pause,
    REC_RESUME: resume,
    REC_CANCEL: cancel,
    REC_STATUS: status,
  }[msg.type];
  if (!run) return;
  Promise.resolve()
    .then(run)
    .then(sendResponse, () => sendResponse({ ok: false, code: "MIC_ERROR" }));
  return true;
});
