// webm 길이 써 넣기 테스트 (node tools/test-webm-duration.mjs)
import assert from "node:assert/strict";
import { patchWebmHeader, withWebmDuration } from "../src/lib/webm-duration.js";

let n = 0;
const t = async (name, fn) => { await fn(); n++; console.log("✓", name); };

// 크롬 MediaRecorder 와 같은 모양: EBML 헤더 · Segment(크기 모름) · Info(TimecodeScale, MuxingApp) · Tracks · Cluster(크기 모름)
const ebml = [0x1a, 0x45, 0xdf, 0xa3, 0x84, 0x42, 0x86, 0x81, 0x01];
const segment = [0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff];
const infoBody = [0x2a, 0xd7, 0xb1, 0x83, 0x0f, 0x42, 0x40, 0x4d, 0x80, 0x84, 0x43, 0x68, 0x72, 0x6f];
const info = [0x15, 0x49, 0xa9, 0x66, 0x80 | infoBody.length, ...infoBody];
const tracks = [0x16, 0x54, 0xae, 0x6b, 0x83, 0xaa, 0xbb, 0xcc];
const cluster = [0x1f, 0x43, 0xb6, 0x75, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x11, 0x22, 0x33];
const file = Uint8Array.from([...ebml, ...segment, ...info, ...tracks, ...cluster]);

function findDuration(buf) {
  for (let i = 0; i <= buf.length - 11; i++) {
    if (buf[i] === 0x44 && buf[i + 1] === 0x89 && buf[i + 2] === 0x88) return new DataView(buf.buffer, buf.byteOffset + i + 3, 8).getFloat64(0, false);
  }
  return null;
}

await t("Info 에 Duration 을 넣고 나머지는 그대로", () => {
  const r = patchWebmHeader(file, 61_500);
  assert.ok(r);
  assert.deepEqual([...r.before], [...ebml, ...segment]);
  assert.equal(r.afterOffset, ebml.length + segment.length + info.length);
  assert.equal(findDuration(r.info), 61_500); // TimecodeScale 1ms → ms 그대로
  // 새 Info 크기 필드(8바이트) = 원래 내용 + Duration 11바이트
  const size = r.info.subarray(4, 12);
  assert.equal(size[0], 0x01);
  assert.equal(size[7], infoBody.length + 11);
});

await t("TimecodeScale 이 다르면 그 단위로", () => {
  const body = [0x2a, 0xd7, 0xb1, 0x83, 0x01, 0x86, 0xa0]; // 100000ns = 0.1ms
  const f = Uint8Array.from([...ebml, ...segment, 0x15, 0x49, 0xa9, 0x66, 0x80 | body.length, ...body, ...cluster]);
  assert.equal(findDuration(patchWebmHeader(f, 1000).info), 10000);
});

await t("이미 길이가 있거나 webm 이 아니면 손대지 않음", () => {
  const body = [...infoBody, 0x44, 0x89, 0x88, 0, 0, 0, 0, 0, 0, 0, 0];
  const f = Uint8Array.from([...ebml, ...segment, 0x15, 0x49, 0xa9, 0x66, 0x80 | body.length, ...body]);
  assert.equal(patchWebmHeader(f, 1000), null);
  assert.equal(patchWebmHeader(Uint8Array.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74]), 1000), null);
  assert.equal(patchWebmHeader(file, 0), null);
});

await t("Blob: 앞부분만 바꾸고 뒤는 이어 붙임", async () => {
  const blob = new Blob([file], { type: "audio/webm" });
  const out = await withWebmDuration(blob, 5000);
  const bytes = new Uint8Array(await out.arrayBuffer());
  assert.equal(out.type, "audio/webm");
  assert.equal(bytes.length, file.length + 7 + 11); // 크기 필드 1→8바이트(+7) + Duration 11바이트
  assert.equal(findDuration(bytes), 5000);
  assert.deepEqual([...bytes.subarray(bytes.length - cluster.length - tracks.length)], [...tracks, ...cluster]);
});

await t("깨진 파일·다른 형식은 원본 그대로", async () => {
  const broken = new Blob([file.subarray(0, 25)], { type: "audio/webm" });
  assert.equal(await withWebmDuration(broken, 5000), broken);
  const mp4 = new Blob([file], { type: "audio/mp4" });
  assert.equal(await withWebmDuration(mp4, 5000), mp4);
});

console.log(`\n${n}개 통과`);
