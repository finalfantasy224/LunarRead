// web/js/reader/tts.js — 朗读：把当前章节文本切成句子，用浏览器原生 speechSynthesis 逐句播报
// 零依赖；不支持的浏览器返回 supported=false，由视图层隐藏入口。

/** 把正文切成适合朗读的短句：按中文/英文句末标点切，过短的相邻句合并，避免气口太碎。 */
export function splitSegments(text, { maxLen = 140, minLen = 24 } = {}) {
  // 注意：不折叠空白——分段结果要在原文里能按 indexOf 定位（用于朗读高亮）
  const source = String(text || '');
  if (!source.trim()) return [];
  const pieces = source.split(/(?<=[。！？!?；;…])|(?<=[.]\s)/).map((item) => item.trim()).filter(Boolean);
  const segments = [];
  for (const piece of pieces) {
    const last = segments[segments.length - 1];
    if (last && (last.length < minLen || piece.length < minLen) && last.length + piece.length <= maxLen) {
      segments[segments.length - 1] = `${last} ${piece}`.trim();
      continue;
    }
    if (piece.length <= maxLen) {
      segments.push(piece);
      continue;
    }
    // 超长句（古文/无标点）按长度硬切，别让 utterance 太长被浏览器截断
    for (let at = 0; at < piece.length; at += maxLen) segments.push(piece.slice(at, at + maxLen));
  }
  return segments;
}

/** 中文书优先选中文嗓音；否则用系统默认。 */
export function pickVoice(voices, { lang = 'zh', name = '' } = {}) {
  const list = Array.isArray(voices) ? voices : [];
  if (!list.length) return null;
  if (name) {
    const exact = list.find((voice) => voice.name === name);
    if (exact) return exact;
  }
  const zh = list.filter((voice) => /^zh|chinese|中文|普通话/i.test(`${voice.lang} ${voice.name}`));
  if (lang === 'zh' && zh.length) {
    // 优先带 "Natural/Google/晓/美" 这类质量更好的嗓音
    return zh.find((voice) => /natural|google|晓|美|女/i.test(voice.name)) || zh[0];
  }
  return null;
}

/**
 * 朗读控制器。
 * @param {object} options
 * @param {Document} [options.doc]
 * @param {(state: 'idle'|'playing'|'paused') => void} [options.onState]
 * @param {(index: number, text: string) => void} [options.onSegment]
 * @param {() => void} [options.onEnd] 全部读完
 */
export function createTts({ doc = document, onState = () => {}, onSegment = () => {}, onEnd = () => {} } = {}) {
  const win = doc.defaultView || globalThis;
  const synth = win.speechSynthesis;
  const Utterance = win.SpeechSynthesisUtterance;
  const supported = Boolean(synth && Utterance);

  let segments = [];
  let index = 0;
  let state = 'idle';
  let rate = 1;
  let voiceName = '';
  let lang = 'zh';
  let generation = 0; // 每次 stop/load 递增，用来丢弃过期的 onend 回调

  const setState = (next) => {
    if (state === next) return;
    state = next;
    try {
      onState(state);
    } catch {
      /* 视图层错误不影响朗读 */
    }
  };

  function voices() {
    try {
      return synth ? synth.getVoices() : [];
    } catch {
      return [];
    }
  }

  function speakFrom(at) {
    if (!supported) return;
    if (at >= segments.length) {
      setState('idle');
      index = 0;
      try {
        onEnd();
      } catch {
        /* 忽略 */
      }
      return;
    }
    const token = generation;
    index = at;
    const text = segments[at];
    const utterance = new Utterance(text);
    utterance.rate = rate;
    utterance.lang = /[\u4e00-\u9fa5]/.test(text) ? 'zh-CN' : 'en-US';
    const voice = pickVoice(voices(), { lang: lang, name: voiceName });
    if (voice) {
      utterance.voice = voice;
      utterance.lang = voice.lang || utterance.lang;
    }
    utterance.onend = () => {
      if (token !== generation) return;
      speakFrom(at + 1);
    };
    utterance.onerror = (event) => {
      if (token !== generation) return;
      // 用户取消时会走到这里（interrupted/canceled）：不要当成结束处理
      if (event?.error === 'interrupted' || event?.error === 'canceled') return;
      setState('idle');
    };
    try {
      onSegment(at, text);
    } catch {
      /* 忽略 */
    }
    synth.speak(utterance);
    setState('playing');
  }

  return {
    supported,
    get state() {
      return state;
    },
    get index() {
      return index;
    },
    get total() {
      return segments.length;
    },
    setLang(next) {
      lang = next || 'zh';
    },
    /** 换一章文本：先停掉旧的，再从第一句开始 */
    load(text) {
      this.stop();
      segments = splitSegments(text);
      index = 0;
      return segments.length;
    },
    get segments() {
      return segments.slice();
    },
    play() {
      if (!supported || !segments.length) return false;
      if (state === 'paused') {
        synth.resume();
        setState('playing');
        return true;
      }
      speakFrom(index >= segments.length ? 0 : index);
      return true;
    },
    pause() {
      if (!supported || state !== 'playing') return false;
      synth.pause();
      setState('paused');
      return true;
    },
    toggle() {
      return state === 'playing' ? this.pause() : this.play();
    },
    stop() {
      if (!supported) return;
      generation += 1;
      try {
        synth.cancel();
      } catch {
        /* 忽略 */
      }
      index = 0;
      setState('idle');
    },
    setRate(next) {
      rate = Math.min(1.8, Math.max(0.6, Number(next) || 1));
      // 播放中改语速：重播当前句才会生效
      if (state === 'playing') {
        generation += 1;
        try {
          synth.cancel();
        } catch {
          /* 忽略 */
        }
        speakFrom(index);
      }
      return rate;
    },
    getRate() {
      return rate;
    },
    setVoice(name) {
      voiceName = name || '';
    },
    getVoice() {
      return voiceName;
    },
    voices,
    destroy() {
      this.stop();
      segments = [];
    },
  };
}
