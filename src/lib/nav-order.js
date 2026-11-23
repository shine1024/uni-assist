// 사이드 패널 메뉴(탭) 순서 — 드래그로 바꾼 순서를 저장한다.
// 크롬 API 비의존 → 단위 테스트 가능 (tools/test-nav-order.mjs)
//
// storage.sync 에 `ua_` 접두사로 저장 → PC 간 동기화되고 백업(backup.js 의 SYNC_PREFIX)에도 자동 포함된다.
export const K_NAV_ORDER = "ua_nav_order"; // ["extract", "login", ...]

/**
 * 저장된 순서를 현재 메뉴 목록에 맞춘다.
 * - 모르는 값·중복은 버리고, 저장 이후 새로 생긴 메뉴는 기본 순서 위치대로 뒤에 붙인다.
 */
export function normalizeOrder(saved, views) {
  const out = [];
  if (Array.isArray(saved)) {
    for (const v of saved) if (views.includes(v) && !out.includes(v)) out.push(v);
  }
  for (const v of views) if (!out.includes(v)) out.push(v);
  return out;
}

/** `item` 을 `target` 의 앞(before=true) 또는 뒤로 옮긴 새 배열 */
export function moveItem(order, item, target, before) {
  if (item === target || !order.includes(item) || !order.includes(target)) return order.slice();
  const rest = order.filter((v) => v !== item);
  const i = rest.indexOf(target) + (before ? 0 : 1);
  rest.splice(i, 0, item);
  return rest;
}

// ---- 시작 화면 -----------------------------------------------------------------
// 패널을 열었을 때 처음 보일 메뉴. storage.sync(`ua_start_view`) → PC 간 동기화·백업 포함.
//  "first" = 메뉴 첫 번째(기본, 드래그로 맨 앞에 둔 메뉴) / "last" = 마지막으로 본 메뉴 / 그 밖 = 그 메뉴
// 마지막으로 본 메뉴는 PC 마다 다르므로 storage.local(`ua_device_` → 동기화·백업 제외)에 둔다.
export const K_START_VIEW = "ua_start_view";
export const L_LAST_VIEW = "ua_device_last_view";
export const START_FIRST = "first";
export const START_LAST = "last";

export function resolveStartView(pref, order, last, views) {
  if (pref === START_LAST && views.includes(last)) return last;
  if (pref !== START_FIRST && pref !== START_LAST && views.includes(pref)) return pref;
  return normalizeOrder(order, views)[0];
}

/** 메뉴 순서에서 `cur` 기준 delta 칸 이동 (양 끝에서 반대편으로 넘어간다) */
export function stepView(order, cur, delta) {
  if (!order.length) return cur;
  const i = order.indexOf(cur);
  if (i < 0) return order[0];
  return order[(((i + delta) % order.length) + order.length) % order.length];
}

// ---- 메뉴 이동 단축키 (패널에 포커스가 있을 때만) ----------------------------------
//  Windows 등: Alt+1~9 = n번째 메뉴, Alt+←/→ = 이전/다음
//  Mac       : ⌃1~9   = n번째 메뉴, ⌥←/→   = 이전/다음
//  Ctrl+1~8·Ctrl+Tab(Windows), ⌘1~9(Mac) 은 크롬이 브라우저 탭 전환에 쓰므로 피한다.
/** @returns {{ index:number } | { step:number } | null} */
export function navKeyAction(e, isMac) {
  if (!e || e.repeat || e.shiftKey || e.metaKey) return null;
  const m = /^Digit([1-9])$/.exec(e.code || "");
  if (m) {
    const ok = isMac ? e.ctrlKey && !e.altKey : e.altKey && !e.ctrlKey;
    return ok ? { index: Number(m[1]) - 1 } : null;
  }
  if (e.altKey && !e.ctrlKey && (e.code === "ArrowLeft" || e.code === "ArrowRight")) {
    return { step: e.code === "ArrowLeft" ? -1 : 1 };
  }
  return null;
}

/** 메뉴 버튼 안내용 표기 (n 은 1부터) */
export function navKeyLabel(n, isMac) {
  return isMac ? `⌃${n}` : `Alt+${n}`;
}
