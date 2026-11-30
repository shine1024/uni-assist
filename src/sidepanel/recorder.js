// 사이드 패널: 회의 녹음 화면
// 녹음은 오프스크린 문서(src/offscreen/recorder.js)가 한다. 패널은 시작·정지를 보내고 상태를 받아 그린다.
// 패널을 닫았다 열어도 REC_STATUS 로 진행 중인 녹음을 다시 보여 준다.
import { icon } from "./icons.js";
import {
  cleanName,
  fileNameFor,
  formatDuration,
  formatSize,
  L_REC_MIC,
  L_REC_STT,
  levelToMeter,
  recorderMessage,
  transcriptToText,
} from "../lib/recorder.js";
import { captionsSupported, createCaptions } from "./captions.js";
import { withWebmDuration } from "../lib/webm-duration.js";
import {
  appendTranscript,
  deleteRecording,
  getMeta,
  getAudio,
  listMeta,
  recoverUnfinished,
  renameRecording,
} from "../lib/recording-db.js";

const $ = (s) => document.querySelector(s);

let toast = () => {};
let visible = false;
let status = { state: "idle" };
let loopTimer = null;
let busy = false; // 시작·정지 요청 중
let playing = null; // { id, url }
let sttOn = false; // 「실시간 자막」 체크
let captionId = null; // 자막을 받아 적는 녹음 id
let captionLines = []; // [{ t, text }]
let captionLoading = false;

const ACTIVE = new Set(["recording", "paused", "saving"]);

const toOffscreen = (type, extra = {}) =>
  chrome.runtime.sendMessage({ target: "offscreen", type, ...extra }).catch(() => null);

async function fetchStatus() {
  const r = await toOffscreen("REC_STATUS");
  // 오프스크린 문서가 없으면(아직 한 번도 안 띄움) 응답이 없다 → 녹음 중 아님
  return r && r.ok ? r : { state: "idle" };
}

// ---- 상태 표시 -----------------------------------------------------------------

function showMsg(text, isError = false) {
  const el = $("#rec-msg");
  el.textContent = text || "";
  el.classList.toggle("hidden", !text);
  el.classList.toggle("err", !!isError);
}

function render() {
  const st = status.state;
  const active = ACTIVE.has(st);
  const card = $(".rec-card");
  card.classList.toggle("recording", st === "recording");
  card.classList.toggle("paused", st === "paused");

  const label = { idle: "대기", recording: "● 녹음 중", paused: "일시정지", saving: "저장 중…" }[st] || "대기";
  $("#rec-state").textContent = label;
  $("#rec-state").classList.toggle("rec-on", st === "recording");
  $("#rec-time").textContent = formatDuration(active ? status.elapsedMs : 0);

  const meter = $("#rec-meter");
  const level = st === "recording" ? status.level : 0;
  meter.classList.toggle("off", level === null || st !== "recording");
  $("#rec-meter-bar").style.width = `${Math.round(levelToMeter(level || 0) * 100)}%`;

  $("#rec-sub").textContent = active
    ? [
        status.name,
        status.deviceLabel,
        status.size ? formatSize(status.size) : "",
        status.reconnecting ? "⚠ 마이크 다시 연결 중…" : status.reconnects ? `마이크 재연결 ${status.reconnects}회` : "",
      ]
        .filter(Boolean)
        .join(" · ")
    : "";
  if (status.storeError) showMsg(recorderMessage(status.storeError), true);

  $("#rec-setup").classList.toggle("hidden", active);
  $("#btn-rec-start").classList.toggle("hidden", active);
  $("#btn-rec-stop").classList.toggle("hidden", !active);
  $("#btn-rec-pause").classList.toggle("hidden", !active || st === "saving");
  $("#btn-rec-pause").textContent = st === "paused" ? "이어서 녹음" : "일시정지";
  $("#btn-rec-start").disabled = busy;
  $("#btn-rec-stop").disabled = busy || st === "saving";
  $("#btn-rec-pause").disabled = busy;

  // 다른 메뉴를 보고 있어도 녹음 중인 걸 알 수 있게 메뉴 버튼에 표시
  const nav = document.querySelector('.nav-btn[data-view="recorder"]');
  if (nav) nav.classList.toggle("rec-live", st === "recording" || st === "paused");
  syncCaptions();
}

// ---- 실시간 자막 -----------------------------------------------------------------

const captions = createCaptions({
  onFinal(text) {
    if (!captionId) return;
    const line = { t: status.elapsedMs || 0, text };
    captionLines.push(line);
    appendTranscript(captionId, line).catch(() => {});
    renderCaptions();
  },
  onInterim(text) {
    $("#rec-interim").textContent = text;
    scrollCaptions();
  },
  onMessage(text) {
    $("#rec-stt-msg").textContent = text;
    $("#rec-stt-msg").classList.toggle("hidden", !text);
  },
  onStopped() {
    // 권한·언어 문제로 더 시도하지 않는다 → 이번 녹음에서는 끈 것으로
    captionBlocked = true;
  },
});
let captionBlocked = false;

function scrollCaptions() {
  const box = $("#rec-captions");
  box.scrollTop = box.scrollHeight;
}

function renderCaptions() {
  const wrap = $("#rec-captions-lines");
  wrap.replaceChildren(
    ...captionLines.slice(-300).map((l) => {
      const p = document.createElement("p");
      const time = document.createElement("time");
      time.textContent = formatDuration(l.t);
      p.append(time, document.createTextNode(l.text));
      return p;
    })
  );
  scrollCaptions();
}

/** 녹음 중이고 자막이 켜져 있으면 받아 적고, 아니면 멈춘다 */
async function syncCaptions() {
  const st = status.state;
  const active = ACTIVE.has(st);
  $("#rec-captions").classList.toggle("hidden", !(sttOn && active) && !(active && captionLines.length));
  if (!active) {
    if (captions.running) captions.stop();
    captionId = null;
    captionLines = [];
    captionBlocked = false;
    return;
  }
  // 새 녹음(또는 패널을 다시 연 경우): 지금까지 저장된 자막을 불러온다
  if (status.id && captionId !== status.id && !captionLoading) {
    captionLoading = true;
    captions.stop();
    captionId = status.id;
    captionBlocked = false;
    const meta = await getMeta(captionId).catch(() => null);
    captionLines = (meta && meta.transcript) || [];
    captionLoading = false;
    renderCaptions();
  }
  if (captionLoading) return;
  const want = sttOn && captionsSupported && !captionBlocked && st === "recording";
  if (want && !captions.running) captions.start();
  else if (!want && captions.running) captions.stop();
}

/** 녹음 중일 때만 상태를 받아 온다. 화면에 보일 때는 자주, 아닐 때는 가끔 */
function scheduleLoop() {
  clearTimeout(loopTimer);
  if (!ACTIVE.has(status.state)) return;
  loopTimer = setTimeout(tick, visible ? 250 : 2000);
}

async function tick() {
  const prev = status;
  status = await fetchStatus();
  render();
  if (ACTIVE.has(prev.state) && !ACTIVE.has(status.state)) onEnded(status.last);
  scheduleLoop();
}

function onEnded(last) {
  renderList();
  if (!last) return;
  if (last.error) showMsg(recorderMessage(last.error), true);
  else if (last.endReason === "MIC_LOST")
    showMsg(
      "마이크가 끊겼고 다시 연결하지 못해 거기까지 저장했어요." + (last.endDetail ? `\n(오류: ${last.endDetail})` : ""),
      true
    );
  else if (last.endReason) showMsg("녹음 중 문제가 생겨 거기까지 저장했어요." + (last.endDetail ? `\n(오류: ${last.endDetail})` : ""), true);
  else if (last.saved) {
    toast(`저장했어요 (${formatDuration(last.durationMs)})`);
    if (last.reconnects) showMsg(`녹음 중 마이크가 ${last.reconnects}번 끊겼다가 다시 연결됐어요. 끊긴 동안(1~2초씩)은 소리가 비어 있어요.`);
  }
}

// ---- 마이크 ---------------------------------------------------------------------

async function micPermission() {
  try {
    return (await navigator.permissions.query({ name: "microphone" })).state;
  } catch (_) {
    return "unknown";
  }
}

function openPermissionTab() {
  chrome.tabs.create({ url: chrome.runtime.getURL("src/recorder/mic-permission.html") });
}

async function loadMics() {
  const sel = $("#rec-mic");
  const { [L_REC_MIC]: saved } = await chrome.storage.local.get(L_REC_MIC);
  let devices = [];
  try {
    devices = (await navigator.mediaDevices.enumerateDevices()).filter(
      (d) => d.kind === "audioinput" && d.deviceId && d.deviceId !== "default" && d.deviceId !== "communications"
    );
  } catch (_) {
    /* 목록을 못 읽으면 기본 마이크만 */
  }
  const opts = [new Option("기본 마이크", "")];
  devices.forEach((d, i) => opts.push(new Option(d.label || `마이크 ${i + 1}`, d.deviceId)));
  sel.replaceChildren(...opts);
  sel.value = devices.some((d) => d.deviceId === saved) ? saved : "";
  const granted = (await micPermission()) === "granted";
  $("#btn-rec-perm").classList.toggle("hidden", granted);
}

// ---- 시작·정지 ------------------------------------------------------------------

async function start() {
  if (busy) return;
  showMsg("");
  // 오프스크린 문서는 권한 창을 띄울 수 없다 → 아직 허용 전이면 권한 탭을 연다
  const perm = await micPermission();
  if (perm === "prompt" || perm === "denied") {
    $("#btn-rec-perm").classList.remove("hidden");
    openPermissionTab();
    showMsg("새 탭에서 마이크를 허용한 뒤 다시 「녹음 시작」을 누르세요.");
    return;
  }
  busy = true;
  render();
  try {
    await chrome.runtime.sendMessage({ type: "REC_ENSURE" });
    const r = await toOffscreen("REC_START", { deviceId: $("#rec-mic").value || "", name: $("#rec-name").value });
    if (!r || !r.ok) {
      const code = (r && r.code) || "MIC_ERROR";
      // 원인을 알 수 있게 크롬이 준 오류도 함께 보여 준다
      showMsg(recorderMessage(code) + (r && r.detail ? `\n(오류: ${r.detail})` : r ? "" : "\n(오류: 녹음 문서가 응답하지 않아요 — chrome://extensions 에서 확장을 새로고침하세요)"), true);
      if (code === "NEED_PERMISSION" || code === "SYSTEM_DENIED") $("#btn-rec-perm").classList.remove("hidden");
      return;
    }
    status = r;
    $("#rec-name").value = "";
    renderList();
  } finally {
    busy = false;
    render();
    scheduleLoop();
  }
}

async function stop() {
  if (busy) return;
  busy = true;
  status = { ...status, state: "saving" };
  render();
  try {
    const r = await toOffscreen("REC_STOP");
    status = { state: "idle" };
    onEnded(r && r.last);
  } finally {
    busy = false;
    render();
  }
}

async function togglePause() {
  if (busy) return;
  const r = await toOffscreen(status.state === "paused" ? "REC_RESUME" : "REC_PAUSE");
  if (r && r.ok) status = r;
  render();
  scheduleLoop();
}

// ---- 목록 -----------------------------------------------------------------------

function fmtDate(ts) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function stopPlaying() {
  if (!playing) return;
  URL.revokeObjectURL(playing.url);
  document.querySelectorAll(".rec-item audio").forEach((a) => a.remove());
  playing = null;
}

/** 녹음 파일 — 크롬 녹음기는 길이 정보를 안 넣으므로 저장해 둔 길이를 써 넣는다(재생바·다른 플레이어 탐색) */
async function audioFile(meta) {
  const blob = await getAudio(meta.id);
  return blob && withWebmDuration(blob, meta.durationMs);
}

async function play(meta, li) {
  const id = meta.id;
  const wasThis = playing && playing.id === id;
  stopPlaying();
  if (wasThis) return; // 같은 버튼을 다시 누르면 닫기
  const blob = await audioFile(meta);
  if (!blob) return toast("녹음 파일을 찾지 못했어요");
  const url = URL.createObjectURL(blob);
  playing = { id, url };
  const audio = document.createElement("audio");
  audio.controls = true;
  audio.src = url;
  li.appendChild(audio);
  audio.play().catch(() => {});
}

async function download(meta) {
  const blob = await audioFile(meta);
  if (!blob) return toast("녹음 파일을 찾지 못했어요");
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = fileNameFor(meta.name, meta.mime);
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

function toggleTranscript(meta, li) {
  const open = li.querySelector(".rec-transcript");
  if (open) return open.remove();
  const text = transcriptToText(meta.transcript);
  const box = document.createElement("div");
  box.className = "rec-transcript";
  const pre = document.createElement("pre");
  pre.textContent = text;
  const actions = document.createElement("div");
  actions.className = "result-actions";
  const copy = document.createElement("button");
  copy.className = "btn btn-ghost btn-sm";
  copy.innerHTML = `${icon("copy")}<span>복사</span>`;
  copy.addEventListener("click", () =>
    navigator.clipboard.writeText(text).then(() => toast("자막을 복사했어요"), () => toast("복사하지 못했어요"))
  );
  const save = document.createElement("button");
  save.className = "btn btn-ghost btn-sm";
  save.innerHTML = `${icon("download")}<span>텍스트 파일</span>`;
  save.addEventListener("click", () => {
    const url = URL.createObjectURL(new Blob([text + "\n"], { type: "text/plain;charset=utf-8" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = fileNameFor(meta.name, "").replace(/\.webm$/, ".txt");
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  });
  actions.append(copy, save);
  box.append(pre, actions);
  li.appendChild(box);
}

async function rename(meta) {
  const next = prompt("녹음 이름", meta.name);
  if (next === null) return;
  await renameRecording(meta.id, cleanName(next, new Date(meta.createdAt)));
  renderList();
}

async function remove(meta) {
  if (!confirm(`「${meta.name}」 녹음을 지울까요?\n\n지운 녹음은 되돌릴 수 없어요.`)) return;
  if (playing && playing.id === meta.id) stopPlaying();
  await deleteRecording(meta.id);
  renderList();
  toast("지웠어요");
}

function iconButton(name, title, onClick, danger = false) {
  const b = document.createElement("button");
  b.className = `btn btn-icon btn-sm${danger ? " btn-danger" : ""}`;
  b.title = title;
  b.setAttribute("aria-label", title);
  b.innerHTML = icon(name);
  b.addEventListener("click", onClick);
  return b;
}

async function renderList() {
  let list = [];
  try {
    list = await listMeta();
  } catch (e) {
    $("#rec-usage").textContent = "녹음 목록을 읽지 못했어요: " + e.message;
    return;
  }
  stopPlaying();
  const ul = $("#rec-list");
  ul.replaceChildren(
    ...list.map((m) => {
      const li = document.createElement("li");
      li.className = "rec-item";
      const head = document.createElement("div");
      head.className = "rec-item-head";
      const name = document.createElement("span");
      name.className = "rec-item-name";
      name.textContent = m.name;
      name.title = m.name;
      head.appendChild(name);

      const meta = document.createElement("div");
      meta.className = "rec-item-meta";
      const live = m.status === "recording";
      meta.textContent = [m.name.includes(fmtDate(m.createdAt)) ? "" : fmtDate(m.createdAt), live ? "녹음 중" : formatDuration(m.durationMs), m.size ? formatSize(m.size) : ""]
        .filter(Boolean)
        .join(" · ");
      if (m.transcript && m.transcript.length) meta.append(` · 자막 ${m.transcript.length}줄`);
      const note = [
        m.recovered ? "중간 저장분 복구" : m.endReason === "MIC_LOST" ? "마이크 끊김으로 종료" : "",
        m.drops ? `마이크 끊김 ${m.drops}회` : "",
      ]
        .filter(Boolean)
        .join(" · ");
      if (note) {
        const w = document.createElement("span");
        w.className = "warn";
        w.textContent = ` · ${note}`;
        meta.appendChild(w);
      }

      if (!live) {
        const actions = document.createElement("span");
        actions.className = "rec-item-actions";
        if (m.transcript && m.transcript.length) actions.append(iconButton("extract", "자막 보기", () => toggleTranscript(m, li)));
        actions.append(
          iconButton("play", "재생", () => play(m, li)),
          iconButton("download", "파일로 받기", () => download(m)),
          iconButton("edit", "이름 바꾸기", () => rename(m)),
          iconButton("trash", "지우기", () => remove(m), true)
        );
        head.appendChild(actions);
      }
      li.append(head, meta);
      return li;
    })
  );
  const done = list.filter((m) => m.status !== "recording");
  $("#rec-empty").classList.toggle("hidden", list.length > 0);
  $("#rec-count").textContent = done.length ? `${done.length}개` : "";
  const total = done.reduce((s, m) => s + (m.size || 0), 0);
  $("#rec-usage").textContent = done.length ? `이 PC 에 ${formatSize(total)} 저장됨` : "";
}

// ---- 시작 -----------------------------------------------------------------------

export function onRecorderShown(isShown) {
  visible = isShown;
  if (!isShown) {
    stopPlaying();
    scheduleLoop(); // 보이지 않으면 느리게
    return;
  }
  loadMics();
  tick();
}

export function initRecorderUI(deps) {
  toast = deps.toast || toast;
  $("#btn-rec-start").addEventListener("click", () => start().catch((e) => showMsg(e.message, true)));
  $("#btn-rec-stop").addEventListener("click", () => stop().catch((e) => showMsg(e.message, true)));
  $("#btn-rec-pause").addEventListener("click", () => togglePause().catch((e) => showMsg(e.message, true)));
  $("#btn-rec-perm").addEventListener("click", openPermissionTab);
  $("#btn-rec-mics").addEventListener("click", () => loadMics());
  const stt = $("#rec-stt");
  if (!captionsSupported) {
    stt.disabled = true;
    stt.closest("label").title = "이 크롬에서는 음성 인식을 쓸 수 없어요";
  }
  chrome.storage.local.get(L_REC_STT).then((bag) => {
    sttOn = captionsSupported && bag[L_REC_STT] !== false; // 기본 켬
    stt.checked = sttOn;
    render();
  });
  stt.addEventListener("change", () => {
    sttOn = stt.checked;
    captionBlocked = false;
    chrome.storage.local.set({ [L_REC_STT]: sttOn });
    render();
  });
  $("#rec-mic").addEventListener("change", (e) => chrome.storage.local.set({ [L_REC_MIC]: e.target.value }));
  navigator.mediaDevices?.addEventListener?.("devicechange", () => loadMics());
  // 권한 탭에서 허용하고 돌아오면 버튼·마이크 이름을 갱신
  window.addEventListener("focus", () => visible && loadMics());

  // 패널을 열 때: 진행 중인 녹음을 이어서 보여 주고, 크롬 종료 등으로 끝나지 않은 녹음은 남은 조각으로 마무리
  (async () => {
    status = await fetchStatus();
    render();
    scheduleLoop();
    if (status.state !== "saving") {
      const n = await recoverUnfinished(ACTIVE.has(status.state) ? status.id : null).catch(() => 0);
      if (n) toast(`끝나지 않은 녹음 ${n}개를 저장했어요`);
    }
    renderList();
  })();
}
