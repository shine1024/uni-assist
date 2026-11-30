// 마이크 권한 받기 — 확장 출처(chrome-extension://…)에 한 번 허용받으면 오프스크린 문서도 마이크를 쓸 수 있다.
// 여기서는 녹음하지 않는다. 허용을 확인하면 마이크를 바로 닫는다.
const $ = (s) => document.querySelector(s);

function show(text, ok) {
  $("#msg").textContent = text;
  $("#msg").className = ok ? "ok" : "err";
}

async function allow() {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    stream.getTracks().forEach((t) => t.stop());
    // 「이번에만 허용」은 이 탭에서만 통하고 녹음 문서에는 적용되지 않는다 → 저장된 허용인지 확인
    const state = await navigator.permissions.query({ name: "microphone" }).then((p) => p.state).catch(() => "granted");
    if (state !== "granted") {
      show("「이번에만 허용」으로 허용돼서 녹음에는 쓸 수 없어요. 이 탭을 새로고침하고 다시 눌러 「사이트 방문 시 허용」을 고르세요.");
      return;
    }
    show("허용됐어요. 이 탭은 곧 닫힙니다 — 패널에서 「녹음 시작」을 누르세요.", true);
    $("#btn-allow").disabled = true;
    setTimeout(() => window.close(), 1800);
  } catch (e) {
    if (e && e.name === "NotAllowedError" && /system/i.test(e.message || "")) {
      show("크롬에 마이크 권한이 꺼져 있어요. Mac 「시스템 설정 → 개인정보 보호 및 보안 → 마이크」에서 Google Chrome 을 켜고 크롬을 다시 시작하세요.");
    } else if (e && (e.name === "NotAllowedError" || e.name === "SecurityError")) {
      show(
        "마이크가 차단돼 있어요. 주소창 왼쪽의 아이콘(사이트 설정)을 눌러 마이크를 「허용」으로 바꾼 뒤 다시 누르세요."
      );
    } else if (e && e.name === "NotFoundError") {
      show("마이크를 찾지 못했어요. 마이크 연결을 확인하세요.");
    } else {
      show("마이크를 열지 못했어요: " + ((e && e.message) || e));
    }
  }
}

$("#btn-allow").addEventListener("click", allow);

// 이미 허용돼 있으면 알려 준다
navigator.permissions
  ?.query({ name: "microphone" })
  .then((p) => {
    if (p.state === "granted") show("이미 허용돼 있어요. 이 탭을 닫고 패널에서 녹음을 시작하세요.", true);
  })
  .catch(() => {});
