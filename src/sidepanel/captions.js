// 실시간 자막 — 크롬 내장 음성 인식(Web Speech API, 한국어)
// ⚠ 크롬 음성 인식은 소리를 구글 서버로 보내 글자로 바꾼다. 패널이 열려 있는 동안만 동작한다(녹음 자체는 패널과 상관없이 계속).
// 크롬 음성 인식은 말이 끊기거나 1분 남짓 지나면 스스로 끝나므로, 켜져 있는 동안 계속 다시 시작한다.
import { STT_LANG, sttError } from "../lib/recorder.js";

const getRecognition = () => window.SpeechRecognition || window.webkitSpeechRecognition;

export const captionsSupported = !!getRecognition();

/**
 * @param {{ onFinal:(text:string)=>void, onInterim:(text:string)=>void, onMessage:(text:string)=>void, onStopped:()=>void }} cb
 */
export function createCaptions(cb) {
  let rec = null;
  let wanted = false;
  let retryTimer = null;
  let failures = 0;

  function launch() {
    clearTimeout(retryTimer);
    const Recognition = getRecognition();
    if (!wanted || !Recognition) return;
    const r = new Recognition();
    rec = r;
    r.lang = STT_LANG;
    r.continuous = true;
    r.interimResults = true;
    r.maxAlternatives = 1;
    r.onresult = (e) => {
      failures = 0;
      let interim = "";
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const res = e.results[i];
        const text = res[0] ? res[0].transcript.trim() : "";
        if (!text) continue;
        if (res.isFinal) cb.onFinal(text);
        else interim += (interim ? " " : "") + text;
      }
      cb.onInterim(interim);
      cb.onMessage("");
    };
    r.onerror = (e) => {
      const { stop, message } = sttError(e.error);
      if (message) cb.onMessage(message);
      if (stop) {
        wanted = false;
        cb.onStopped();
      } else if (e.error !== "no-speech" && e.error !== "aborted") {
        failures++;
      }
    };
    r.onend = () => {
      if (rec !== r) return;
      rec = null;
      cb.onInterim("");
      // 계속 실패하면 점점 늦게 다시 시도 (최대 10초)
      if (wanted) retryTimer = setTimeout(launch, failures ? Math.min(10000, 1000 * 2 ** (failures - 1)) : 150);
    };
    try {
      r.start();
    } catch (_) {
      rec = null;
      retryTimer = setTimeout(launch, 1000);
    }
  }

  return {
    start() {
      if (wanted) return;
      wanted = true;
      failures = 0;
      launch();
    },
    stop() {
      wanted = false;
      clearTimeout(retryTimer);
      const r = rec;
      rec = null;
      if (r) {
        try {
          r.stop(); // 말하던 마지막 문장은 onresult(isFinal) 로 들어온다
        } catch (_) {
          /* 이미 끝남 */
        }
        // stop() 뒤에도 마지막 결과를 받도록 onresult 는 그대로 두고, 다시 시작만 막는다
      }
      cb.onInterim("");
    },
    get running() {
      return wanted;
    },
  };
}
