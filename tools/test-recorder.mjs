// 회의 녹음 도우미 테스트 (node tools/test-recorder.mjs)
import assert from "node:assert/strict";
import {
  cleanName,
  defaultRecordingName,
  elapsedMs,
  extensionFor,
  fileNameFor,
  formatDuration,
  formatSize,
  levelToMeter,
  micErrorCode,
  pickMimeType,
  recorderMessage,
} from "../src/lib/recorder.js";

let n = 0;
const t = (name, fn) => { fn(); n++; console.log("✓", name); };

t("형식: 지원하는 첫 후보", () => {
  assert.equal(pickMimeType(() => true), "audio/webm;codecs=opus");
  assert.equal(pickMimeType((m) => m === "audio/mp4"), "audio/mp4");
  assert.equal(pickMimeType(() => false), "");
  assert.equal(pickMimeType((m) => { if (m.includes("webm")) throw new Error("x"); return true; }), "audio/ogg;codecs=opus");
});

t("확장자", () => {
  assert.equal(extensionFor("audio/webm;codecs=opus"), "webm");
  assert.equal(extensionFor("audio/ogg;codecs=opus"), "ogg");
  assert.equal(extensionFor("audio/mp4"), "m4a");
  assert.equal(extensionFor(""), "webm");
});

t("기본 이름", () => {
  assert.equal(defaultRecordingName(new Date(2026, 10, 30, 9, 5)), "회의 녹음 2026-11-30 09:05");
});

t("이름 정리", () => {
  const d = new Date(2026, 0, 2, 3, 4);
  assert.equal(cleanName("  주간   회의 ", d), "주간 회의");
  assert.equal(cleanName("", d), "회의 녹음 2026-01-02 03:04");
  assert.equal(cleanName(null, d), "회의 녹음 2026-01-02 03:04");
  assert.equal(cleanName("가".repeat(150), d).length, 100);
});

t("파일 이름: 못 쓰는 글자 바꾸기", () => {
  assert.equal(fileNameFor("회의 녹음 2026-11-30 14:05", "audio/webm"), "회의 녹음 2026-11-30 14_05.webm");
  assert.equal(fileNameFor('a/b\\c*?"<>|', "audio/mp4"), "a_b_c______.m4a");
  assert.equal(fileNameFor("..", "audio/webm"), "recording.webm");
  assert.equal(fileNameFor("", "audio/ogg"), "recording.ogg");
});

t("길이 표시", () => {
  assert.equal(formatDuration(0), "00:00");
  assert.equal(formatDuration(65_400), "01:05");
  assert.equal(formatDuration(3_723_000), "1:02:03");
  assert.equal(formatDuration(-5), "00:00");
  assert.equal(formatDuration(undefined), "00:00");
});

t("크기 표시", () => {
  assert.equal(formatSize(100), "1 KB");
  assert.equal(formatSize(340 * 1024), "340 KB");
  assert.equal(formatSize(14.4 * 1024 * 1024), "14.4 MB");
  assert.equal(formatSize(2 * 1024 ** 3), "2.0 GB");
});

t("녹음 시간: 일시정지 구간 제외", () => {
  assert.equal(elapsedMs({ accumulatedMs: 5000, segmentStart: null }, 99999), 5000);
  assert.equal(elapsedMs({ accumulatedMs: 5000, segmentStart: 1000 }, 4000), 8000);
  assert.equal(elapsedMs({ accumulatedMs: 0, segmentStart: 5000 }, 4000), 0);
});

t("마이크 오류 코드", () => {
  assert.equal(micErrorCode({ name: "NotAllowedError" }), "NEED_PERMISSION");
  assert.equal(micErrorCode({ name: "NotFoundError" }), "NO_DEVICE");
  assert.equal(micErrorCode({ name: "OverconstrainedError" }), "NO_DEVICE");
  assert.equal(micErrorCode({ name: "NotReadableError" }), "MIC_BUSY");
  assert.equal(micErrorCode(null), "MIC_ERROR");
  assert.match(recorderMessage("NEED_PERMISSION"), /권한/);
  assert.match(recorderMessage("???"), /문제/);
});

t("입력 크기 막대", () => {
  assert.equal(levelToMeter(0), 0);
  assert.equal(levelToMeter(null), 0);
  assert.equal(levelToMeter(1), 1);
  assert.equal(levelToMeter(0.001), 0);
  assert.ok(Math.abs(levelToMeter(0.1) - 2 / 3) < 1e-9);
});

console.log(`\n${n}개 통과`);

const { transcriptToText, sttError } = await import("../src/lib/recorder.js");
t("자막 텍스트", () => {
  assert.equal(transcriptToText([{ t: 12_000, text: " 안녕하세요 " }, { t: 3_725_000, text: "회의 시작" }, { t: 1, text: "  " }]), "[00:12] 안녕하세요\n[1:02:05] 회의 시작");
  assert.equal(transcriptToText(null), "");
});
t("자막 오류 분류", () => {
  assert.deepEqual(sttError("no-speech"), { stop: false, message: "" });
  assert.equal(sttError("not-allowed").stop, true);
  assert.equal(sttError("language-not-supported").stop, true);
  assert.equal(sttError("network").stop, false);
  assert.match(sttError("weird").message, /weird/);
});
console.log(`${n}개 통과 (자막 포함)`);
