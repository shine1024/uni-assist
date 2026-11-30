// webm 에 전체 길이(Duration) 써 넣기 (tools/test-webm-duration.mjs)
//
// 크롬 MediaRecorder 가 만든 webm 에는 길이 정보가 없다(녹음하면서 쓰므로 끝을 모른다).
// 그래서 <audio> 재생바가 오른쪽 끝에서 시작해 왼쪽으로 줄어들고, 다른 플레이어에서도 탐색이 느리다.
// 파일 앞부분의 Segment > Info 에 Duration 요소를 넣어 고친다. 앞부분(수십 바이트)만 다시 쓰고 나머지는 그대로 이어 붙인다.
//
// EBML: 요소 = ID(1~4바이트) + 크기(가변 길이 정수 1~8바이트) + 내용
const ID_EBML = 0x1a45dfa3;
const ID_SEGMENT = 0x18538067;
const ID_INFO = 0x1549a966;
const ID_TIMECODE_SCALE = 0x2ad7b1;
const ID_DURATION = 0x4489;

function vintLength(first) {
  let len = 1;
  let mask = 0x80;
  while (len <= 8 && !(first & mask)) {
    len++;
    mask >>= 1;
  }
  if (len > 8) throw new Error("bad vint");
  return { len, mask };
}

function readId(buf, pos) {
  if (pos >= buf.length) throw new Error("eof");
  const { len } = vintLength(buf[pos]);
  if (len > 4 || pos + len > buf.length) throw new Error("bad id");
  let id = 0;
  for (let i = 0; i < len; i++) id = id * 256 + buf[pos + i];
  return { id, len };
}

function readSize(buf, pos) {
  if (pos >= buf.length) throw new Error("eof");
  const { len, mask } = vintLength(buf[pos]);
  if (pos + len > buf.length) throw new Error("eof");
  let val = buf[pos] & (mask - 1);
  let unknown = val === mask - 1;
  for (let i = 1; i < len; i++) {
    val = val * 256 + buf[pos + i];
    if (buf[pos + i] !== 0xff) unknown = false;
  }
  return { val, len, unknown };
}

function readUint(buf, pos, len) {
  let v = 0;
  for (let i = 0; i < len; i++) v = v * 256 + buf[pos + i];
  return v;
}

/** 8바이트 크기 필드 (0x01 + 7바이트) */
function size8(n) {
  const out = new Uint8Array(8);
  out[0] = 0x01;
  for (let i = 7; i >= 1; i--) {
    out[i] = n % 256;
    n = Math.floor(n / 256);
  }
  return out;
}

function float64(v) {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setFloat64(0, v, false);
  return out;
}

function concat(parts) {
  const total = parts.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

/**
 * 파일 앞부분(head)에서 Info 를 찾아 Duration 을 넣은 새 Info 를 만든다.
 * @returns {null | { before: Uint8Array, info: Uint8Array, afterOffset: number }}
 *   null = webm 이 아니거나, 이미 길이가 있거나, 앞부분에서 Info 를 못 찾음 → 원본을 그대로 쓴다
 */
export function patchWebmHeader(head, durationMs) {
  if (!(durationMs > 0)) return null;
  try {
    return patch(head, durationMs);
  } catch (_) {
    return null; // 앞부분이 잘렸거나 webm 이 아님
  }
}

function patch(head, durationMs) {
  let pos = 0;
  let el = readId(head, pos);
  if (el.id !== ID_EBML) return null;
  let sz = readSize(head, pos + el.len);
  pos += el.len + sz.len + sz.val;

  el = readId(head, pos);
  if (el.id !== ID_SEGMENT) return null;
  sz = readSize(head, pos + el.len);
  pos += el.len + sz.len; // Segment 내용 시작

  while (pos < head.length) {
    const c = readId(head, pos);
    const cs = readSize(head, pos + c.len);
    const dataStart = pos + c.len + cs.len;
    if (c.id === ID_INFO) {
      if (cs.unknown) return null;
      const end = dataStart + cs.val;
      if (end > head.length) return null;
      let scale = 1e6; // 기본 TimecodeScale = 1ms
      for (let p = dataStart; p < end; ) {
        const i = readId(head, p);
        const s = readSize(head, p + i.len);
        const d = p + i.len + s.len;
        if (i.id === ID_DURATION) return null; // 이미 있음
        if (i.id === ID_TIMECODE_SCALE) scale = readUint(head, d, s.val) || 1e6;
        p = d + s.val;
      }
      const durationEl = concat([Uint8Array.of(0x44, 0x89, 0x88), float64((durationMs * 1e6) / scale)]);
      const body = concat([head.subarray(dataStart, end), durationEl]);
      const info = concat([Uint8Array.of(0x15, 0x49, 0xa9, 0x66), size8(body.length), body]);
      return { before: head.subarray(0, pos), info, afterOffset: end };
    }
    if (cs.unknown) return null; // Info 전에 크기 모르는 요소(Cluster) → 포기
    pos = dataStart + cs.val;
  }
  return null;
}

/** 길이를 넣은 Blob (못 넣으면 원본 그대로) */
export async function withWebmDuration(blob, durationMs) {
  if (!blob || !/webm/i.test(blob.type || "") || !(durationMs > 0)) return blob;
  try {
    const head = new Uint8Array(await blob.slice(0, 65536).arrayBuffer());
    const r = patchWebmHeader(head, durationMs);
    if (!r) return blob;
    return new Blob([r.before, r.info, blob.slice(r.afterOffset)], { type: blob.type });
  } catch (_) {
    return blob;
  }
}

export { ID_DURATION, ID_INFO };
