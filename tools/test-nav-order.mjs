// 메뉴 순서 테스트
// 실행: node tools/test-nav-order.mjs
import { moveItem, navKeyAction, normalizeOrder, resolveStartView, stepView } from "../src/lib/nav-order.js";

let pass = 0;
let fail = 0;
function eq(actual, expected, name) {
  if (JSON.stringify(actual) === JSON.stringify(expected)) {
    pass++;
    console.log(`  ✓ ${name}`);
  } else {
    fail++;
    console.error(`  ✗ ${name}\n    기대: ${JSON.stringify(expected)}\n    실제: ${JSON.stringify(actual)}`);
  }
}

const V = ["extract", "login", "approval", "settings"];

eq(normalizeOrder(undefined, V), V, "저장값 없음 → 기본 순서");
eq(normalizeOrder("x", V), V, "배열 아님 → 기본 순서");
eq(normalizeOrder(["settings", "extract", "login", "approval"], V), ["settings", "extract", "login", "approval"], "저장 순서 유지");
eq(normalizeOrder(["settings", "gone", "settings", "login"], V), ["settings", "login", "extract", "approval"], "모르는 값·중복 제거, 빠진 메뉴는 뒤에");

eq(moveItem(V, "settings", "extract", true), ["settings", "extract", "login", "approval"], "맨 앞으로");
eq(moveItem(V, "extract", "settings", false), ["login", "approval", "settings", "extract"], "맨 뒤로");
eq(moveItem(V, "extract", "approval", true), ["login", "extract", "approval", "settings"], "가운데 앞에");
eq(moveItem(V, "login", "login", true), V, "자기 자신 → 그대로");
eq(moveItem(V, "nope", "login", true), V, "모르는 항목 → 그대로");

// 시작 화면
const O = ["settings", "extract", "login", "approval"];
eq(resolveStartView(undefined, undefined, undefined, V), "extract", "설정 없음 → 기본 순서 첫 메뉴");
eq(resolveStartView("first", O, "login", V), "settings", "메뉴 첫 번째 → 드래그한 순서의 맨 앞");
eq(resolveStartView("last", O, "login", V), "login", "마지막으로 본 메뉴");
eq(resolveStartView("last", O, undefined, V), "settings", "마지막 기록 없음 → 메뉴 첫 번째");
eq(resolveStartView("last", O, "gone", V), "settings", "없어진 메뉴 기록 → 메뉴 첫 번째");
eq(resolveStartView("approval", O, "login", V), "approval", "특정 메뉴 지정");
eq(resolveStartView("gone", O, "login", V), "settings", "모르는 설정값 → 메뉴 첫 번째");

eq(stepView(V, "login", 1), "approval", "다음 메뉴");
eq(stepView(V, "settings", 1), "extract", "마지막에서 다음 → 처음");
eq(stepView(V, "extract", -1), "settings", "처음에서 이전 → 마지막");

// 메뉴 이동 단축키
const k = (code, mods = {}) => ({ code, altKey: false, ctrlKey: false, metaKey: false, shiftKey: false, ...mods });
eq(navKeyAction(k("Digit2", { altKey: true }), false), { index: 1 }, "Windows Alt+2 → 두 번째");
eq(navKeyAction(k("Digit2", { ctrlKey: true }), false), null, "Windows Ctrl+2 는 크롬 탭 전환 → 무시");
eq(navKeyAction(k("Digit3", { ctrlKey: true }), true), { index: 2 }, "Mac ⌃3 → 세 번째");
eq(navKeyAction(k("Digit3", { metaKey: true }), true), null, "Mac ⌘3 은 크롬 탭 전환 → 무시");
eq(navKeyAction(k("ArrowRight", { altKey: true }), false), { step: 1 }, "Alt+→ 다음");
eq(navKeyAction(k("ArrowLeft", { altKey: true }), true), { step: -1 }, "Mac ⌥← 이전");
eq(navKeyAction(k("Digit2", { altKey: true, shiftKey: true }), false), null, "Shift 가 섞이면 무시");
eq(navKeyAction(k("Digit2"), false), null, "수정자 없음 → 무시");
eq(navKeyAction(k("Digit0", { altKey: true }), false), null, "0 은 대상 아님");

console.log(`\n${pass} 통과 / ${fail} 실패`);
process.exit(fail ? 1 : 0);
