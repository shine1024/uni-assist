// 회의 녹음 — 크롬 API 비의존 도우미 (tools/test-recorder.mjs)
//
// 녹음은 오프스크린 문서(src/offscreen/offscreen.js)에서 한다 → 사이드 패널을 닫아도 계속된다.
// 녹음 파일은 이 PC 의 IndexedDB(src/lib/recording-db.js)에만 둔다. 동기화·백업에는 넣지 않는다(크기가 크다).

/** 마이크 선택은 PC 마다 다르므로 `ua_device_` 접두사(동기화·백업 제외)로 storage.local 에 둔다 */
export const L_REC_MIC = "ua_device_rec_mic";

/** 말소리 위주라 32kbps opus 면 충분하다 (1시간 ≈ 14MB) */
export const AUDIO_BITS_PER_SECOND = 32000;

/** 이 간격(ms)마다 녹음 조각을 저장한다 → 크롬이 꺼져도 그때까지는 남는다 */
export const CHUNK_MS = 10000;

const MIME_CANDIDATES = ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus", "audio/mp4"];

/** 브라우저가 지원하는 첫 형식. isSupported 는 MediaRecorder.isTypeSupported */
export function pickMimeType(isSupported) {
  for (const m of MIME_CANDIDATES) {
    try {
      if (isSupported(m)) return m;
    } catch (_) {
      /* 다음 후보 */
    }
  }
  return "";
}

/** 파일 확장자 (형식 문자열 → webm/ogg/m4a) */
export function extensionFor(mime) {
  const m = String(mime || "").toLowerCase();
  if (m.startsWith("audio/ogg")) return "ogg";
  if (m.startsWith("audio/mp4")) return "m4a";
  return "webm";
}

const pad = (n) => String(n).padStart(2, "0");

/** 기본 이름: 「회의 녹음 2026-11-30 14:05」 */
export function defaultRecordingName(date = new Date()) {
  const d = date;
  return `회의 녹음 ${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 이름 정리 — 빈 값이면 기본 이름, 앞뒤 공백 제거, 100자 제한 */
export function cleanName(name, date) {
  const s = String(name == null ? "" : name).replace(/\s+/g, " ").trim().slice(0, 100);
  return s || defaultRecordingName(date);
}

/** 다운로드 파일 이름 — 윈도우·맥에서 못 쓰는 글자를 바꾼다 */
export function fileNameFor(name, mime) {
  const base =
    String(name || "")
      .replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_")
      .replace(/\s+/g, " ")
      .replace(/^[.\s]+|[.\s]+$/g, "")
      .slice(0, 120) || "recording";
  return `${base}.${extensionFor(mime)}`;
}

/** 01:02:03 / 02:03 */
export function formatDuration(ms) {
  const total = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

/** 1.2 MB / 340 KB */
export function formatSize(bytes) {
  const b = Math.max(0, Number(bytes) || 0);
  if (b >= 1024 * 1024 * 1024) return `${(b / 1024 / 1024 / 1024).toFixed(1)} GB`;
  if (b >= 1024 * 1024) return `${(b / 1024 / 1024).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(b / 1024))} KB`;
}

/**
 * 녹음 시간 계산 — 일시정지한 시간은 뺀다.
 * @param {{ accumulatedMs:number, segmentStart:number|null }} t segmentStart 는 지금 녹음 중인 구간의 시작(일시정지면 null)
 */
export function elapsedMs(t, now = Date.now()) {
  return (t.accumulatedMs || 0) + (t.segmentStart ? Math.max(0, now - t.segmentStart) : 0);
}

/** getUserMedia 오류 → 패널이 안내할 코드 */
export function micErrorCode(err) {
  const name = err && err.name;
  // Mac 에서 크롬 자체에 마이크 권한이 없으면 "Permission denied by system"
  if (name === "NotAllowedError" && /system/i.test(String(err.message || ""))) return "SYSTEM_DENIED";
  if (name === "NotAllowedError" || name === "SecurityError" || name === "PermissionDeniedError") return "NEED_PERMISSION";
  if (name === "NotFoundError" || name === "OverconstrainedError" || name === "DevicesNotFoundError") return "NO_DEVICE";
  if (name === "NotReadableError" || name === "AbortError") return "MIC_BUSY";
  return "MIC_ERROR";
}

export function recorderMessage(code) {
  return (
    {
      NEED_PERMISSION:
        "마이크 권한이 필요해요. 「마이크 권한 허용」을 눌러 허용한 뒤 다시 시작하세요. 크롬 권한 창에서 「이번에만 허용」을 고르면 녹음에는 적용되지 않으니 「사이트 방문 시 허용」을 고르세요.",
      SYSTEM_DENIED:
        "크롬에 마이크 권한이 꺼져 있어요. Mac 「시스템 설정 → 개인정보 보호 및 보안 → 마이크」에서 Google Chrome 을 켜고 크롬을 다시 시작하세요.",
      NO_DEVICE: "마이크를 찾지 못했어요. 마이크 연결을 확인하고 목록을 새로고침하세요.",
      MIC_BUSY: "마이크를 열 수 없어요. 다른 프로그램이 마이크를 쓰고 있는지 확인하세요.",
      MIC_ERROR: "마이크를 열지 못했어요.",
      NO_FORMAT: "이 브라우저에서 녹음 형식을 지원하지 않아요.",
      BUSY: "이미 녹음 중이에요.",
      NOT_RECORDING: "녹음 중이 아니에요.",
      STORE_ERROR: "녹음을 저장하지 못했어요. 디스크 공간을 확인하세요.",
    }[code] || "녹음 중 문제가 생겼어요."
  );
}

/** 0~1 신호 크기(RMS) → 막대 표시용 0~1 (말소리가 보이도록 로그 눈금) */
export function levelToMeter(rms) {
  const r = Number(rms) || 0;
  if (r <= 0) return 0;
  const db = 20 * Math.log10(r); // -60dB(조용) ~ 0dB
  return Math.min(1, Math.max(0, (db + 60) / 60));
}

// ---- 실시간 자막 ----------------------------------------------------------------

/** 자막 켜기/끄기 (PC 마다) */
export const L_REC_STT = "ua_device_rec_stt";
export const STT_LANG = "ko-KR";

/** 자막 줄 → 「[00:12] 안녕하세요」 텍스트 */
export function transcriptToText(lines) {
  return (Array.isArray(lines) ? lines : [])
    .filter((l) => l && String(l.text || "").trim())
    .map((l) => `[${formatDuration(l.t)}] ${String(l.text).trim()}`)
    .join("\n");
}

/** 음성 인식 오류 → { stop: 다시 시도하지 않음, message } (no-speech·aborted 는 조용히 다시 시작) */
export function sttError(code) {
  switch (code) {
    case "no-speech":
    case "aborted":
      return { stop: false, message: "" };
    case "not-allowed":
    case "service-not-allowed":
      return { stop: true, message: "자막: 음성 인식을 쓸 수 없어요 (마이크 권한 또는 크롬 설정 확인). 녹음은 계속됩니다." };
    case "network":
      return { stop: false, message: "자막: 네트워크 문제로 잠시 끊겼어요. 다시 연결하는 중…" };
    case "audio-capture":
      return { stop: false, message: "자막: 마이크 소리를 받지 못했어요. 다시 시도하는 중…" };
    case "language-not-supported":
      return { stop: true, message: "자막: 이 크롬에서 한국어 인식을 지원하지 않아요." };
    default:
      return { stop: false, message: code ? `자막 오류: ${code}` : "" };
  }
}
