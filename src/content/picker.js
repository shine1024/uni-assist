// 콘텐츠 스크립트 — 페이지에 주입되어 요소 선택/텍스트 추출을 담당한다.
// 사이드 패널이 chrome.scripting.executeScript 로 필요할 때 주입한다.
// 중복 주입되어도 안전하도록 가드한다(리스너 1회만 등록).

(() => {
  if (window.__uaPickerLoaded) return;
  window.__uaPickerLoaded = true;

  let picking = false;
  let pickRuleId = null;
  let overlay = null;
  let label = null;
  let hint = null;
  let currentEl = null;

  // ---- 같은 출처 iframe 경로 ------------------------------------------------
  // 셀렉터 "A >>> B" = 문서에서 iframe A 를 찾고, 그 iframe 문서 안에서 B 를 찾는다(여러 단계 가능).
  // 같은 출처(contentDocument 접근 가능) iframe 만 다룬다 — 다른 출처 iframe 은 브라우저가 막는다.
  const FRAME_SEP = /\s*>>>\s*/;

  function frameDoc(el) {
    if (!el || !/^(IFRAME|FRAME)$/.test(el.tagName)) return null;
    try {
      return el.contentDocument || null;
    } catch (_) {
      return null; // 다른 출처
    }
  }

  /** 프레임 경로를 따라 마지막 조각과 맞는 요소들. 셀렉터 문법이 틀리면 예외 */
  function deepAll(selector) {
    const parts = String(selector).split(FRAME_SEP);
    let doc = document;
    for (let i = 0; i < parts.length - 1; i++) {
      doc = frameDoc(doc.querySelector(parts[i]));
      if (!doc) return [];
    }
    return Array.from(doc.querySelectorAll(parts[parts.length - 1]));
  }

  /** 문서 → 그 문서를 담은 iframe 요소 (선택 모드에서 리스너를 붙인 프레임만) */
  const frameOwner = new Map();

  /** 프레임 문서 안 요소의 화면 위치를 최상위 문서 좌표로 */
  function topRect(el) {
    const r = el.getBoundingClientRect();
    let top = r.top;
    let left = r.left;
    let doc = el.ownerDocument;
    while (doc && doc !== document && frameOwner.has(doc)) {
      const f = frameOwner.get(doc);
      const fr = f.getBoundingClientRect();
      const cs = f.ownerDocument.defaultView.getComputedStyle(f);
      top += fr.top + f.clientTop + (parseFloat(cs.paddingTop) || 0);
      left += fr.left + f.clientLeft + (parseFloat(cs.paddingLeft) || 0);
      doc = f.ownerDocument;
    }
    return { top, left, width: r.width, height: r.height, bottom: top + r.height };
  }

  // ---- 셀렉터 생성 -------------------------------------------------------
  function esc(s) {
    return window.CSS && CSS.escape ? CSS.escape(s) : String(s).replace(/[^\w-]/g, "\\$&");
  }

  // 속성 선택자 안의 값 이스케이프 ("[name=\"...\"]" 형태로 쓰기 위해)
  function attrEsc(v) {
    return String(v).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  }

  // 위치에 의존하지 않고 비교적 오래 유지되는 속성 (앞쪽이 더 안정적).
  // 로그인 입력창(아이디/비밀번호/버튼)은 name·autocomplete·type 이 거의 항상 안정적이다.
  const STABLE_ATTRS = [
    "name",
    "data-testid",
    "data-test",
    "data-qa",
    "data-cy",
    "autocomplete",
    "aria-label",
    "placeholder",
    "type",
  ];

  function attrCandidates(node) {
    const tag = node.tagName.toLowerCase();
    const out = [];
    for (const a of STABLE_ATTRS) {
      const v = node.getAttribute && node.getAttribute(a);
      if (!v || v.length > 64 || /[\r\n]/.test(v)) continue;
      out.push(`${tag}[${a}="${attrEsc(v)}"]`);
    }
    return out;
  }

  // 상태에 따라 붙었다 떨어지는 동적 클래스는 앵커로 쓰지 않는다(상태/할당/일정 등).
  function isStableClass(c) {
    if (!c || /\d/.test(c)) return false; // status-10, tracker-10, priority-2 ...
    return !/^(status|priority|tracker|behind-schedule|created-by|assigned-to|closed|open|active|selected|current|hover|hascontextmenu)/.test(
      c
    );
  }

  // 한 요소의 셀렉터 조각: 부모 안에서 '유일한' 안정 클래스가 있으면 위치 비의존으로,
  // 없으면 태그만(유일할 때), 그래도 안 되면 nth-of-type 위치로.
  function segmentFor(node) {
    const tag = node.tagName.toLowerCase();
    const parent = node.parentElement;
    if (!parent) return tag;
    for (const sel of attrCandidates(node)) {
      if (parent.querySelectorAll(`:scope > ${sel}`).length === 1) return sel;
    }
    for (const c of node.classList) {
      if (!isStableClass(c)) continue;
      const sel = `${tag}.${esc(c)}`;
      if (parent.querySelectorAll(`:scope > ${sel}`).length === 1) return sel;
    }
    const sameTag = Array.from(parent.children).filter((x) => x.tagName === node.tagName);
    if (sameTag.length === 1) return tag; // 태그만으로 유일하면 위치 생략
    return `${tag}:nth-of-type(${sameTag.indexOf(node) + 1})`;
  }

  /** iframe 안 요소면 "iframe 셀렉터 >>> 안쪽 셀렉터" */
  function buildSelector(el) {
    if (!el || el.nodeType !== 1) return null; // 다른 프레임 요소는 instanceof Element 가 거짓
    const doc = el.ownerDocument;
    const inner = buildLocalSelector(el, doc);
    const owner = doc !== document && frameOwner.get(doc);
    return owner ? buildSelector(owner) + " >>> " + inner : inner;
  }

  function buildLocalSelector(el, doc) {
    // 문서 전체에서 유일한 앵커가 있으면 짧고 안정적인 셀렉터로 끝낸다.
    const anchors = [];
    if (el.id) anchors.push("#" + esc(el.id));
    anchors.push(...attrCandidates(el));
    for (const a of anchors) {
      try {
        if (doc.querySelectorAll(a).length === 1) return a;
      } catch (_) {}
    }

    const parts = [];
    let node = el;
    while (node && node.nodeType === 1 && node !== doc.documentElement) {
      if (node.id) {
        parts.unshift("#" + esc(node.id));
        break; // id를 고유 앵커로 사용
      }
      parts.unshift(segmentFor(node));
      // 여기까지의 경로가 문서에서 이미 유일하면 더 올라가지 않는다(짧고 안정적).
      const sel = parts.join(" > ");
      try {
        if (doc.querySelectorAll(sel).length === 1) return sel;
      } catch (_) {}
      node = node.parentElement;
    }
    return parts.join(" > ");
  }

  // ---- 텍스트 추출 -------------------------------------------------------
  function isFormField(el) {
    return el && /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName);
  }

  // 비밀번호 입력창의 값은 패널/스토리지로 내보내지 않는다(평문 저장 금지).
  function isSecretField(el) {
    return !!el && el.tagName === "INPUT" && String(el.type).toLowerCase() === "password";
  }

  // source: innerText | textContent | value | attr
  function extractValue(el, source, attrName) {
    if (!el) return "";
    if (source === "value" && isSecretField(el)) return ""; // 비밀번호 필드는 항상 빈 값
    switch (source) {
      case "value":
        if (el.tagName === "SELECT") {
          return Array.from(el.selectedOptions || [])
            .map((o) => o.textContent)
            .join(", ");
        }
        return el.value != null ? String(el.value) : "";
      case "attr":
        return attrName ? el.getAttribute(attrName) || "" : "";
      case "textContent":
        return el.textContent || "";
      case "innerText":
      default:
        return el.innerText != null ? el.innerText : el.textContent || "";
    }
  }

  // 셀렉터로 요소를 찾되, 같은 셀렉터에 여러 개가 매칭되면 index로 구분
  function resolve(selector, index) {
    let list;
    try {
      list = deepAll(selector);
    } catch (e) {
      return null;
    }
    if (!list.length) return null;
    if (typeof index === "number" && list[index]) return list[index];
    return list[0];
  }

  // ---- 선택 모드 UI ------------------------------------------------------
  function ensureUI() {
    if (overlay) return;
    overlay = document.createElement("div");
    overlay.className = "__ua-overlay";
    label = document.createElement("div");
    label.className = "__ua-label";
    hint = document.createElement("div");
    hint.className = "__ua-hint";
    hint.textContent = "요소를 클릭해 선택하세요 · ESC 취소";
    document.documentElement.append(overlay, label, hint);
  }

  function removeUI() {
    [overlay, label, hint].forEach((n) => n && n.remove());
    overlay = label = hint = null;
  }

  function moveOverlay(el) {
    if (!el || !overlay) return;
    const r = topRect(el);
    overlay.style.top = `${r.top}px`;
    overlay.style.left = `${r.left}px`;
    overlay.style.width = `${r.width}px`;
    overlay.style.height = `${r.height}px`;
    const sel = buildSelector(el);
    label.textContent = sel || el.tagName.toLowerCase();
    // 라벨 위치: 요소 위쪽, 화면 벗어나면 아래쪽
    const ly = r.top - 24 < 0 ? r.bottom + 4 : r.top - 24;
    label.style.top = `${Math.max(2, ly)}px`;
    label.style.left = `${Math.max(2, r.left)}px`;
  }

  function onMove(e) {
    if (!picking) return;
    const el = e.target;
    if (el === overlay || el === label || el === hint) return;
    // 같은 출처 iframe 위에 올라가면 그 안에도 리스너를 붙인다(나중에 생긴 iframe 포함)
    if (attachFrame(el)) return;
    currentEl = el;
    moveOverlay(el);
  }

  function onClick(e) {
    if (!picking) return;
    e.preventDefault();
    e.stopPropagation();
    const el = currentEl || e.target;
    finishPick(el);
  }

  function onKey(e) {
    if (!picking) return;
    if (e.key === "Escape") {
      e.preventDefault();
      cancelPick();
    }
  }

  function listen(doc, on) {
    const fn = on ? "addEventListener" : "removeEventListener";
    doc[fn]("mousemove", onMove, true);
    doc[fn]("click", onClick, true);
    doc[fn]("keydown", onKey, true);
  }

  /** 같은 출처 iframe 이면 그 문서(와 안쪽 iframe)에 선택 리스너를 붙인다. 새로 붙였으면 true */
  function attachFrame(el) {
    const doc = frameDoc(el);
    if (!doc || frameOwner.has(doc) || !doc.documentElement) return false;
    frameOwner.set(doc, el);
    listen(doc, true);
    doc.querySelectorAll("iframe, frame").forEach(attachFrame);
    return true;
  }

  function startPick(ruleId) {
    pickRuleId = ruleId;
    picking = true;
    ensureUI();
    document.documentElement.classList.add("__ua-picking");
    listen(document, true);
    document.querySelectorAll("iframe, frame").forEach(attachFrame);
  }

  function stopPickListeners() {
    picking = false;
    document.documentElement.classList.remove("__ua-picking");
    listen(document, false);
    for (const doc of frameOwner.keys()) {
      try {
        listen(doc, false);
      } catch (_) {}
    }
    frameOwner.clear();
    removeUI();
  }

  function cancelPick() {
    const id = pickRuleId;
    stopPickListeners();
    chrome.runtime.sendMessage({ type: "PICK_CANCELLED", ruleId: id });
  }

  function finishPick(el) {
    const id = pickRuleId;
    const selector = buildSelector(el); // 프레임 경로가 필요하므로 리스너(frameOwner)를 정리하기 전에 만든다
    stopPickListeners();
    let index = 0;
    try {
      const list = deepAll(selector);
      index = list.indexOf(el);
      if (index < 0) index = 0;
    } catch (_) {}
    const source = isFormField(el) ? "value" : "innerText";
    chrome.runtime.sendMessage({
      type: "ELEMENT_PICKED",
      ruleId: id,
      selector,
      index,
      source,
      tag: el.tagName.toLowerCase(),
      inputType: el.tagName === "INPUT" ? String(el.type || "").toLowerCase() : "",
      isSecret: isSecretField(el),
      rawText: extractValue(el, source),
    });
  }

  // ---- 페이지 토스트 (단축키 복사 등 피드백) -----------------------------
  let pageToast = null;
  let pageToastTimer = null;
  function showPageToast(text, kind) {
    if (!pageToast) {
      pageToast = document.createElement("div");
      pageToast.className = "__ua-toast";
      document.documentElement.appendChild(pageToast);
    }
    pageToast.textContent = text;
    pageToast.classList.toggle("error", kind === "error");
    // reflow 후 show (애니메이션)
    void pageToast.offsetWidth;
    pageToast.classList.add("show");
    clearTimeout(pageToastTimer);
    pageToastTimer = setTimeout(() => pageToast && pageToast.classList.remove("show"), 1500);
  }

  // ---- 메시지 라우팅 -----------------------------------------------------
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    switch (msg && msg.type) {
      case "PING":
        sendResponse({ ok: true });
        return; // 동기 응답
      case "START_PICK":
        startPick(msg.ruleId);
        sendResponse({ ok: true });
        return;
      case "CANCEL_PICK":
        if (picking) cancelPick();
        sendResponse({ ok: true });
        return;
      case "EXTRACT": {
        const el = resolve(msg.selector, msg.index);
        sendResponse({
          ok: !!el,
          rawText: el ? extractValue(el, msg.source, msg.attrName) : "",
          found: !!el,
        });
        return;
      }
      case "EXTRACT_ALL": {
        const values = {};
        const missing = [];
        (msg.rules || []).forEach((d) => {
          const el = resolve(d.selector, d.index);
          if (el) {
            values[d.id] = extractValue(el, d.source, d.attrName);
          } else {
            values[d.id] = "";
            missing.push(d.id);
          }
        });
        sendResponse({ ok: true, values, missing });
        return;
      }
      case "TOAST":
        showPageToast(msg.text, msg.kind);
        sendResponse({ ok: true });
        return;
      default:
        return;
    }
  });
})();
