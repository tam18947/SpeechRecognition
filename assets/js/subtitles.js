(() => {
  'use strict';

  const SIZE_MIN = 25;
  const SIZE_MAX = 500;
  const SIZE_STEP = 5;
  const AUTO_CLEAR_OPTIONS = [0, 30, 60, 120, 300];
  const BACKGROUNDS = { dark: 'bgDark', black: 'bgBlack', green: 'bgGreen', transparent: 'bgTransparent' };
  const LAYOUTS = { scroll: 'layoutScroll', telop1: 'layoutTelop1', telop2: 'layoutTelop2', telop3: 'layoutTelop3' };
  const OUTLINES = { auto: 'outlineAuto', none: 'outlineNone', thin: 'outlineThin', thick: 'outlineThick' };
  const SAVE_FORMATS = ['txt', 'srt', 'vtt'];
  const DICTIONARY_MAX_LENGTH = 20000;
  const CUE_LINGER = 2000; // 字幕ファイルで、発言の確定後も表示しておく時間
  const CUE_MIN_DURATION = 800;
  const MAX_VISIBLE_ENTRIES = 100;
  const RESTART_DELAY_MIN = 250;
  const RESTART_DELAY_MAX = 8000;
  const METER_INTERVAL = 100;
  const METER_MIN_DB = -60; // 音量バーの左端にあたる音量
  const METER_SILENT_PEAK = 1e-5; // これ未満は、静かなのではなく音が届いていないとみなす
  const METER_SILENT_DURATION = 10000;
  const TRANSLATE_TIMEOUT = 15000;
  const AVAILABILITY_TIMEOUT = 3000;
  const TRANSLATOR_READY_TIMEOUT = 5000;
  const NOTICE_DURATION = 6000;
  const PANEL_DURATION = 5000; // タップで出した操作パネルを、操作がないとき隠すまでの時間
  const STORAGE_KEY = 'speech-subtitles/settings';

  const DEFAULTS = {
    source: 'ja',
    target: 'none',
    showOriginal: false,
    size: 500,
    autoClear: 60,
    autoSave: true,
    background: 'dark',
    layout: 'scroll',
    textColor: '#f5f6f8',
    outline: 'auto',
    band: true,
    showTransientNotices: true, // false: 一時的なエラーは操作パネルの状態表示にだけ出す
    saveFormats: ['txt'],
    dictionary: '',
    engine: 'builtin', // 優先する翻訳: 'builtin' | 'gas'
    gasUrl: '',
  };

  // URL パラメータ名 → 設定キー（OBS のブラウザソースなどで固定設定にするため）
  // gasUrl は認識したテキストの送信先になるため、リンク経由で書き換えられないよう含めない
  const URL_PARAMS = {
    source: 'source',
    target: 'target',
    original: 'showOriginal',
    size: 'size',
    clear: 'autoClear',
    save: 'autoSave',
    bg: 'background',
    layout: 'layout',
    color: 'textColor',
    outline: 'outline',
    band: 'band',
    notice: 'showTransientNotices',
    format: 'saveFormats',
  };

  const $ = (id) => document.getElementById(id);
  const ui = {
    controls: $('controls'),
    toggle: $('toggle'),
    clear: $('clear'),
    download: $('download'),
    statusText: $('statusText'),
    statusNote: $('statusNote'),
    meter: $('meter'),
    meterBar: $('meterBar'),
    source: $('source'),
    target: $('target'),
    translateStatus: $('translateStatus'),
    openSettings: $('openSettings'),
    showOriginal: $('showOriginal'),
    size: $('size'),
    sizeValue: $('sizeValue'),
    autoClear: $('autoClear'),
    autoSave: $('autoSave'),
    background: $('background'),
    layout: $('layout'),
    screen: $('screen'),
    screenContent: $('screenContent'),
    lines: $('lines'),
    interim: $('interim'),
    notice: $('notice'),
    dialog: $('settingsDialog'),
    dialogForm: $('settingsForm'),
    builtinStatus: $('builtinStatus'),
    gasUrl: $('gasUrl'),
    gasTest: $('gasTest'),
    gasResult: $('gasResult'),
    dictionary: $('dictionary'),
    dictionaryResult: $('dictionaryResult'),
    textColor: $('textColor'),
    outline: $('outline'),
    band: $('band'),
    hideTransient: $('hideTransient'),
    cancelSettings: $('cancelSettings'),
  };

  const params = new URLSearchParams(location.search);
  const uiLang = resolveUiLang();
  const t = (key) => MESSAGES[uiLang][key] ?? key;
  const settings = loadSettings();

  const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  let recognition = null;
  let listening = false;
  let startedAt = 0;
  let restartDelay = RESTART_DELAY_MIN;
  let restartTimer = 0;
  let utteranceStartedAt = null; // 認識中の発言の最初の結果が届いた時刻
  let silenceTimer = 0;
  let noticeTimer = 0;
  let panelTimer = 0;
  /** 一時的なエラーの種類 → 操作パネルの状態表示に出す文 */
  const statusNotes = new Map();
  let wakeLock = null;
  let meter = null; // 音量の測定中は { stream, context, timer }

  /** 言語ペア → ブラウザ内蔵翻訳の利用可否 / Translator インスタンス（いずれも Promise） */
  const availabilityCache = new Map();
  const translatorCache = new Map();
  let downloadProgress = null;
  let lastUnavailableNotice = '';

  /** 前回の保存/リセット以降に確定した発話（ダウンロード対象） */
  let transcript = [];
  /** 字幕ファイル (SRT / VTT) で 0 秒とする時刻 */
  let transcriptOrigin = null;
  let unsaved = false;
  let applyDictionary = (text) => text;

  // ---------------------------------------------------------------------------
  // 設定
  // ---------------------------------------------------------------------------

  function resolveUiLang() {
    const requested = params.get('ui');
    if (requested in MESSAGES) return requested;
    return navigator.language.toLowerCase().startsWith('ja') ? 'ja' : 'en';
  }

  function findLanguage(code) {
    return LANGUAGES.find((lang) => lang.code === code);
  }

  function toBoolean(value, fallback) {
    if (typeof value === 'boolean') return value;
    if (value === '1' || value === 'true') return true;
    if (value === '0' || value === 'false') return false;
    return fallback;
  }

  function sanitize(s) {
    const size = Math.round(Number(s.size) / SIZE_STEP) * SIZE_STEP;
    const autoClear = Number(s.autoClear);
    return {
      source: findLanguage(s.source) ? s.source : DEFAULTS.source,
      target: s.target === 'none' || findLanguage(s.target) ? s.target : DEFAULTS.target,
      showOriginal: toBoolean(s.showOriginal, DEFAULTS.showOriginal),
      size: Number.isFinite(size) ? Math.min(SIZE_MAX, Math.max(SIZE_MIN, size)) : DEFAULTS.size,
      autoClear: AUTO_CLEAR_OPTIONS.includes(autoClear) ? autoClear : DEFAULTS.autoClear,
      autoSave: toBoolean(s.autoSave, DEFAULTS.autoSave),
      background: s.background in BACKGROUNDS ? s.background : DEFAULTS.background,
      layout: s.layout in LAYOUTS ? s.layout : DEFAULTS.layout,
      textColor: sanitizeColor(s.textColor) || DEFAULTS.textColor,
      outline: s.outline in OUTLINES ? s.outline : DEFAULTS.outline,
      band: toBoolean(s.band, DEFAULTS.band),
      showTransientNotices: toBoolean(s.showTransientNotices, DEFAULTS.showTransientNotices),
      saveFormats: sanitizeFormats(s.saveFormats),
      dictionary: String(s.dictionary ?? '').slice(0, DICTIONARY_MAX_LENGTH),
      engine: s.engine === 'gas' ? 'gas' : 'builtin',
      gasUrl: sanitizeUrl(s.gasUrl),
    };
  }

  /** "#rrggbb" / "rrggbb" / "#rgb" を "#rrggbb" にそろえる（URL では # を省略できる） */
  function sanitizeColor(value) {
    const hex = String(value ?? '').trim().replace(/^#/, '').toLowerCase();
    if (/^[0-9a-f]{6}$/.test(hex)) return `#${hex}`;
    if (/^[0-9a-f]{3}$/.test(hex)) return `#${[...hex].map((c) => c + c).join('')}`;
    return '';
  }

  /** 配列または "txt,srt" のような文字列を受け付ける */
  function sanitizeFormats(value) {
    const list = Array.isArray(value) ? value : String(value ?? '').split(',');
    const formats = SAVE_FORMATS.filter((format) => list.map((v) => String(v).trim()).includes(format));
    return formats.length ? formats : [...DEFAULTS.saveFormats];
  }

  function sanitizeUrl(value) {
    try {
      const url = new URL(String(value).trim());
      return url.protocol === 'https:' ? url.href : '';
    } catch {
      return '';
    }
  }

  function loadSettings() {
    let stored = {};
    try {
      stored = JSON.parse(localStorage.getItem(STORAGE_KEY)) || {};
    } catch {
      // 保存データが壊れている/ストレージが使えない場合は既定値を使う
    }
    const fromUrl = {};
    for (const [param, key] of Object.entries(URL_PARAMS)) {
      if (params.has(param)) fromUrl[key] = params.get(param);
    }
    return sanitize({ ...DEFAULTS, ...stored, ...fromUrl });
  }

  function updateSettings(patch) {
    Object.assign(settings, sanitize({ ...settings, ...patch }));
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
    } catch {
      // プライベートモードなどで保存できなくても動作は続ける
    }
    applySettings();
  }

  function applySettings() {
    document.body.dataset.bg = settings.background;
    document.body.dataset.layout = settings.layout;
    document.body.dataset.outline = settings.outline;
    document.body.classList.toggle('has-band', settings.band);
    document.body.classList.toggle('show-original', settings.showOriginal);
    ui.screen.style.setProperty('--font-scale', settings.size / 100);
    ui.screen.style.setProperty('--text-color', settings.textColor);
    applyDictionary = buildReplacer(parseDictionary(settings.dictionary).rules);
    ui.sizeValue.textContent = `${settings.size}%`;
    ui.showOriginal.disabled = settings.target === 'none';
  }

  // ---------------------------------------------------------------------------
  // 初期化
  // ---------------------------------------------------------------------------

  function init() {
    document.documentElement.lang = uiLang;
    document.title = t('pageTitle');
    for (const el of document.querySelectorAll('[data-i18n]')) {
      el.textContent = t(el.dataset.i18n);
    }
    for (const el of document.querySelectorAll('[data-i18n-label]')) {
      el.title = t(el.dataset.i18nLabel);
      el.setAttribute('aria-label', el.title);
    }

    fillSelect(ui.source, LANGUAGES.map((lang) => [lang.code, lang[uiLang]]));
    fillSelect(ui.target, [['none', t('none')], ...LANGUAGES.map((lang) => [lang.code, lang[uiLang]])]);
    fillSelect(ui.autoClear, AUTO_CLEAR_OPTIONS.map((sec) => [sec, sec ? `${sec}${t('seconds')}` : t('off')]));
    fillSelect(ui.background, Object.entries(BACKGROUNDS).map(([value, key]) => [value, t(key)]));
    fillSelect(ui.layout, Object.entries(LAYOUTS).map(([value, key]) => [value, t(key)]));
    fillSelect(ui.outline, Object.entries(OUTLINES).map(([value, key]) => [value, t(key)]));
    ui.dictionary.placeholder = t('dictionaryPlaceholder');

    ui.source.value = settings.source;
    ui.target.value = settings.target;
    ui.showOriginal.checked = settings.showOriginal;
    ui.size.value = settings.size;
    ui.autoClear.value = settings.autoClear;
    ui.autoSave.checked = settings.autoSave;
    ui.background.value = settings.background;
    ui.layout.value = settings.layout;
    applySettings();
    bindEvents();
    updateControls();
    refreshTranslateStatus();

    if (!Recognition) {
      ui.toggle.disabled = true;
      notify(t('unsupported'), 0);
    }
  }

  function fillSelect(select, options) {
    select.replaceChildren(...options.map(([value, label]) => new Option(label, value)));
  }

  function bindEvents() {
    ui.toggle.addEventListener('click', () => (listening ? stop() : start()));
    ui.download.addEventListener('click', saveTranscript);
    ui.clear.addEventListener('click', () => {
      if (unsaved && !confirm(t('confirmClear'))) return;
      clearScreen();
      resetTranscript();
    });

    ui.source.addEventListener('change', () => {
      updateSettings({ source: ui.source.value });
      prepareTranslation();
      // 認識言語は開始時にしか反映されないため、いったん止めて onend で再開させる
      if (listening) recognition.stop();
    });
    ui.target.addEventListener('change', () => {
      updateSettings({ target: ui.target.value });
      prepareTranslation();
    });
    ui.showOriginal.addEventListener('change', () => {
      updateSettings({ showOriginal: ui.showOriginal.checked });
      releaseHeight();
    });
    ui.size.addEventListener('input', () => {
      updateSettings({ size: ui.size.value });
      releaseHeight();
    });
    ui.autoClear.addEventListener('change', () => {
      updateSettings({ autoClear: ui.autoClear.value });
      resetSilenceTimer();
    });
    ui.autoSave.addEventListener('change', () => updateSettings({ autoSave: ui.autoSave.checked }));
    ui.background.addEventListener('change', () => updateSettings({ background: ui.background.value }));
    ui.layout.addEventListener('change', () => {
      updateSettings({ layout: ui.layout.value });
      releaseHeight();
      scrollToBottom();
    });

    ui.openSettings.addEventListener('click', openSettingsDialog);
    ui.cancelSettings.addEventListener('click', () => ui.dialog.close());
    ui.gasUrl.addEventListener('input', () => setGasResult(''));
    ui.gasTest.addEventListener('click', testGas);
    ui.dictionary.addEventListener('input', () => setResult(ui.dictionaryResult, ''));
    ui.dialogForm.addEventListener('submit', saveSettingsDialog);

    bindPanelEvents();

    // マイクをつなぎ替えたら、新しいマイクで測り直す
    navigator.mediaDevices?.addEventListener('devicechange', () => {
      if (!listening) return;
      stopMeter();
      startMeter();
    });

    // 折り返し位置が変わるので、保持していた高さはいったん手放す
    window.addEventListener('resize', releaseHeight);

    document.addEventListener('visibilitychange', () => {
      if (listening && document.visibilityState === 'visible') requestWakeLock();
    });
    window.addEventListener('beforeunload', (event) => {
      if (unsaved) event.preventDefault();
    });
  }

  // ---------------------------------------------------------------------------
  // 音声認識
  // ---------------------------------------------------------------------------

  function createRecognition() {
    const r = new Recognition();
    r.continuous = true;
    r.interimResults = true;
    r.maxAlternatives = 1;
    r.onresult = handleResult;
    r.onerror = handleError;
    // 認識を優先し、認識がマイクを使い始めてから音量を測る
    r.onaudiostart = startMeter;
    r.onend = handleEnd;
    return r;
  }

  function start() {
    if (!Recognition || listening) return;
    recognition ??= createRecognition();
    listening = true;
    restartDelay = RESTART_DELAY_MIN;
    transcriptOrigin ??= new Date();
    startRecognition();
    // ユーザー操作の直後に呼び、内蔵翻訳のモデルが必要ならここでダウンロードを始める
    prepareTranslation();
    resetSilenceTimer();
    requestWakeLock();
    updateControls();
    setPanelOpen(false);
  }

  function stop() {
    listening = false;
    clearTimeout(restartTimer);
    clearTimeout(silenceTimer);
    recognition?.stop();
    releaseWakeLock();
    stopMeter();
    statusNotes.clear();
    updateControls();
  }

  function startRecognition() {
    recognition.lang = findLanguage(settings.source).speech;
    startedAt = Date.now();
    try {
      recognition.start();
    } catch (err) {
      // 前のセッションがまだ終わっていない場合。onend で再開される。
      console.warn(err);
    }
  }

  function handleResult(event) {
    // 結果が届いた = 音声認識は回復している
    clearStatusNote('network');
    clearStatusNote('recognition');
    const now = new Date();
    utteranceStartedAt ??= now;
    let interim = '';
    let confirmed = false;
    for (let i = event.resultIndex; i < event.results.length; i++) {
      const result = event.results[i];
      if (result.isFinal) {
        const text = applyDictionary(result[0].transcript.trim());
        if (text) {
          addEntry(text, utteranceStartedAt ?? now, now);
          // 認識途中の文字は確定した字幕に置き換わっただけなので、
          // その分の高さは保持せずに消す（保持すると下に余分な空白が残る）
          setInterim('', false);
          confirmed = true;
        }
        utteranceStartedAt = null;
      } else {
        interim += result[0].transcript;
      }
    }
    interim = interim.trim();
    if (interim) utteranceStartedAt ??= now;
    setInterim(applyDictionary(interim));
    // 雑音でも途中結果は出たり消えたりするため、無音の判定は確定した字幕だけで行う
    if (confirmed) resetSilenceTimer();
  }

  function handleError(event) {
    switch (event.error) {
      case 'no-speech':
      case 'aborted':
        return; // onend で自動的に再開する
      case 'network':
        reportTransient('network', t('noteNetwork'), t('errorNetwork'));
        return;
      case 'not-allowed':
      case 'service-not-allowed':
        stop();
        notify(t('errorNotAllowed'), 0);
        return;
      case 'audio-capture':
        stop();
        notify(t('errorAudioCapture'), 0);
        return;
      case 'language-not-supported':
        stop();
        notify(t('errorLanguage'), 0);
        return;
      default:
        // 認識は onend で再開するため、一時的なエラーとして扱う
        reportTransient('recognition', t('noteUnknown') + event.error, t('errorUnknown') + event.error);
    }
  }

  function handleEnd() {
    setInterim('');
    utteranceStartedAt = null;
    if (!listening) return;
    // 開始直後に終わるような失敗が続く場合は間隔を空けて再試行する
    restartDelay = Date.now() - startedAt < 1000
      ? Math.min(restartDelay * 2, RESTART_DELAY_MAX)
      : RESTART_DELAY_MIN;
    restartTimer = setTimeout(startRecognition, restartDelay);
  }

  async function requestWakeLock() {
    try {
      wakeLock = await navigator.wakeLock?.request('screen');
    } catch {
      // 非対応・権限なしの場合は何もしない
    }
  }

  function releaseWakeLock() {
    wakeLock?.release().catch(() => {});
    wakeLock = null;
  }

  // ---------------------------------------------------------------------------
  // マイクの音量バー（認識とは別にマイクを開いて音量だけを測る。録音・送信はしない）
  // ---------------------------------------------------------------------------

  /** スマホ・タブレットでは、認識とマイクを取り合うおそれがあるため測らない */
  function isMobile() {
    return /Android|iPhone|iPad|iPod/.test(navigator.userAgent)
      || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
  }

  /** 測れないときはバーを出さないだけにして、認識には影響させない */
  async function startMeter() {
    if (!listening || meter || isMobile()) return;
    const current = { stream: null, context: null, timer: 0 };
    meter = current;
    try {
      // マイクの許可を二重に求めないよう、許可済みのときだけ使う
      const permission = await navigator.permissions.query({ name: 'microphone' });
      if (permission.state !== 'granted') throw new Error('Microphone permission is not granted');
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      });
      if (meter !== current) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      current.stream = stream;
      current.context = new AudioContext();
      const analyser = current.context.createAnalyser();
      current.context.createMediaStreamSource(stream).connect(analyser);
      const [track] = stream.getAudioTracks();
      track.onended = () => {
        if (meter !== current) return;
        stopMeter();
        reportTransient('mic', t('noteMicLost'));
      };
      ui.meter.title = `${t('micLevel')}: ${track.label}`;
      ui.meter.setAttribute('aria-label', ui.meter.title);
      ui.meter.hidden = false;
      clearStatusNote('mic');
      watchLevel(current, analyser);
    } catch (err) {
      console.warn(err);
      if (meter === current) stopMeter();
    }
  }

  function watchLevel(current, analyser) {
    const samples = new Float32Array(analyser.fftSize);
    let heardAt = Date.now();
    current.timer = setInterval(() => {
      if (current.context.state !== 'running') {
        heardAt = Date.now();
        return;
      }
      analyser.getFloatTimeDomainData(samples);
      let sum = 0;
      let peak = 0;
      for (const value of samples) {
        sum += value * value;
        peak = Math.max(peak, Math.abs(value));
      }
      if (peak >= METER_SILENT_PEAK) {
        heardAt = Date.now();
        clearStatusNote('mic');
      } else if (Date.now() - heardAt >= METER_SILENT_DURATION && !statusNotes.has('mic')) {
        reportTransient('mic', t('noteSilent'));
      }
      if (!ui.controls.matches(isTouch() ? '.is-open' : ':hover, :focus-within')) return;
      const db = 10 * Math.log10(sum / samples.length || Number.MIN_VALUE);
      const level = Math.min(1, Math.max(0, 1 - db / METER_MIN_DB));
      ui.meterBar.style.transform = `scaleX(${level.toFixed(2)})`;
    }, METER_INTERVAL);
  }

  function stopMeter() {
    if (!meter) return;
    const { stream, context, timer } = meter;
    meter = null;
    clearInterval(timer);
    stream?.getTracks().forEach((track) => track.stop());
    context?.close();
    ui.meter.hidden = true;
    ui.meterBar.style.transform = '';
  }

  // ---------------------------------------------------------------------------
  // 字幕の表示
  // ---------------------------------------------------------------------------

  function addEntry(text, start, end) {
    const needsTranslation = settings.target !== 'none' && settings.target !== settings.source;
    const entry = {
      start,
      end,
      text,
      source: settings.source,
      target: needsTranslation ? settings.target : null,
      translation: '',
      el: null,
    };

    const el = document.createElement('div');
    el.className = 'entry';
    const original = document.createElement('p');
    original.className = 'entry__original';
    original.lang = entry.source;
    original.textContent = text;
    const translation = document.createElement('p');
    translation.className = 'entry__translation';
    if (entry.target) translation.lang = entry.target;
    el.append(original, translation);
    entry.el = el;
    setEntryState(entry, needsTranslation ? 'pending' : 'plain');

    holdHeight();
    ui.lines.append(el);
    while (ui.lines.childElementCount > MAX_VISIBLE_ENTRIES) removeOldestEntry();
    transcriptOrigin ??= start;
    transcript.push(entry);
    unsaved = true;
    updateControls();
    scrollToBottom();

    if (needsTranslation) translateEntry(entry);
  }

  function setEntryState(entry, state, translation = '') {
    if (entry.el.isConnected) holdHeight();
    entry.translation = translation;
    entry.el.dataset.state = state;
    entry.el.lastElementChild.textContent = translation;
  }

  async function translateEntry(entry) {
    try {
      setEntryState(entry, 'done', await translateText(entry.text, entry.source, entry.target));
      clearStatusNote('translate');
    } catch (err) {
      if (err instanceof TranslationUnavailableError) {
        setEntryState(entry, 'plain');
        // 発話のたびに同じ通知が出ないよう、画面への通知は言語ペアごとに 1 回だけにする
        const key = pairKey(entry.source, entry.target);
        reportTransient('translate', t('noteTranslateUnavailable'), lastUnavailableNotice !== key ? t('translateUnavailable') : '');
        lastUnavailableNotice = key;
      } else {
        console.error('Translation failed:', err);
        setEntryState(entry, 'error');
        reportTransient('translate', t('noteTranslateFailed'), t('translateFailed'));
      }
    }
    scrollToBottom();
  }

  function setInterim(text, hold = true) {
    if (ui.interim.textContent === text) return;
    if (hold) holdHeight();
    ui.interim.lang = settings.source;
    ui.interim.textContent = text;
    scrollToBottom();
  }

  function scrollToBottom() {
    requestAnimationFrame(() => {
      ui.screen.scrollTo({ top: ui.screen.scrollHeight, behavior: 'smooth' });
    });
  }

  // 「全体」表示では最下部までスクロールしているため、訳文が原文より短くなるなどして
  // 中身の高さが減ると、スクロール位置が詰められて文字が下へずれてしまう。
  // そこで書き換えの直前の高さを最小の高さとして保持し、表示が下へ戻らないようにする。
  // （減った分は下側の余白になり、次の字幕で埋まっていく）
  function holdHeight() {
    if (settings.layout !== 'scroll') return;
    ui.screenContent.style.minHeight = `${ui.screenContent.offsetHeight}px`;
  }

  function releaseHeight() {
    ui.screenContent.style.minHeight = '';
  }

  // 古い字幕を上から消すときは、消した分だけ保持している高さも減らす
  // （そうしないと下側の余白がたまり続ける）
  function removeOldestEntry() {
    const first = ui.lines.firstElementChild;
    const removed = first.nextElementSibling
      ? first.nextElementSibling.offsetTop - first.offsetTop
      : first.offsetHeight;
    first.remove();
    const held = parseFloat(ui.screenContent.style.minHeight);
    if (held) ui.screenContent.style.minHeight = `${Math.max(0, held - removed)}px`;
  }

  function clearScreen() {
    releaseHeight();
    ui.lines.replaceChildren();
    // 確定しないまま残った認識途中の文字も消す
    ui.interim.textContent = '';
    updateControls();
  }

  function resetSilenceTimer() {
    clearTimeout(silenceTimer);
    if (!listening || !settings.autoClear) return;
    silenceTimer = setTimeout(() => {
      if (settings.autoSave && unsaved) {
        saveTranscript();
        resetTranscript();
      }
      clearScreen();
    }, settings.autoClear * 1000);
  }

  // ---------------------------------------------------------------------------
  // 翻訳（ブラウザ内蔵の Translator API と利用者の GAS を、設定した優先順で使う）
  // ---------------------------------------------------------------------------

  class TranslationUnavailableError extends Error {}

  const pairKey = (source, target) => `${source}>${target}`;
  const translatorCode = (code) => findLanguage(code).translator ?? code;
  const hasBuiltinTranslator = () => 'Translator' in self;
  const engineOrder = () => (settings.engine === 'gas' ? ['gas', 'builtin'] : ['builtin', 'gas']);

  /** 優先順に並べた、いま使える翻訳エンジン */
  async function usableEngines(source, target) {
    const builtinUsable = (await builtinAvailability(source, target)) !== 'unavailable';
    return engineOrder().filter((engine) => (engine === 'gas' ? Boolean(settings.gasUrl) : builtinUsable));
  }

  async function translateText(text, source, target) {
    const engines = await usableEngines(source, target);
    if (!engines.length) throw new TranslationUnavailableError();
    let lastError;
    for (const engine of engines) {
      try {
        return engine === 'gas'
          ? await translateWithGas(settings.gasUrl, text, source, target)
          : await translateWithBuiltin(text, source, target);
      } catch (err) {
        // 失敗したら次のエンジンで試す
        console.warn(`Translation with ${engine} failed:`, err);
        lastError = err;
      }
    }
    throw lastError;
  }

  async function translateWithBuiltin(text, source, target) {
    // モデルのダウンロード中などで待たされる場合は、待ち続けずに次のエンジンへ回す
    const translator = await withTimeout(getTranslator(source, target), TRANSLATOR_READY_TIMEOUT);
    return withTimeout(translator.translate(text), TRANSLATE_TIMEOUT);
  }

  /** 'available' | 'downloadable' | 'downloading' | 'unavailable' */
  function builtinAvailability(source, target) {
    if (!hasBuiltinTranslator()) return Promise.resolve('unavailable');
    const key = pairKey(source, target);
    if (!availabilityCache.has(key)) {
      const options = { sourceLanguage: translatorCode(source), targetLanguage: translatorCode(target) };
      // 環境によっては応答が返らないことがあるため、一定時間で「使えない」とみなす
      const availability = withTimeout(Translator.availability(options), AVAILABILITY_TIMEOUT);
      availabilityCache.set(key, availability.catch(() => 'unavailable'));
    }
    return availabilityCache.get(key);
  }

  function withTimeout(promise, ms) {
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Timed out after ${ms} ms`)), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
  }

  function getTranslator(source, target) {
    const key = pairKey(source, target);
    if (!translatorCache.has(key)) {
      const promise = Translator.create({
        sourceLanguage: translatorCode(source),
        targetLanguage: translatorCode(target),
        monitor(m) {
          m.addEventListener('downloadprogress', (event) => {
            downloadProgress = event.loaded;
            refreshTranslateStatus();
          });
        },
      })
        .then((translator) => {
          availabilityCache.set(key, Promise.resolve('available'));
          return translator;
        })
        .catch((err) => {
          translatorCache.delete(key);
          throw err;
        })
        .finally(() => {
          downloadProgress = null;
          refreshTranslateStatus();
        });
      translatorCache.set(key, promise);
    }
    return translatorCache.get(key);
  }

  /** 翻訳モデルのダウンロードにはユーザー操作が必要なため、操作のハンドラーから呼ぶ */
  async function prepareTranslation() {
    const { source, target } = settings;
    // 言語や翻訳の設定が変わったら、前の翻訳エラーは関係なくなる
    clearStatusNote('translate');
    refreshTranslateStatus();
    if (target === 'none' || target === source) return;
    // GAS を優先して使える状態なら、内蔵翻訳のモデルは取得しない
    if ((await usableEngines(source, target))[0] !== 'builtin') return;
    const availability = await builtinAvailability(source, target);
    if (availability === 'downloadable' || availability === 'downloading') {
      getTranslator(source, target).catch((err) => console.warn('Could not prepare translator:', err));
    }
  }

  async function translateWithGas(gasUrl, text, source, target) {
    const url = new URL(gasUrl);
    url.search = new URLSearchParams({ text, source, target });
    const response = await fetch(url, { signal: AbortSignal.timeout(TRANSLATE_TIMEOUT) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const result = (await response.text()).trim();
    if (!result || /^<(!doctype|html)/i.test(result)) throw new Error('Unexpected response');
    return result;
  }

  async function refreshTranslateStatus() {
    const { source, target } = settings;
    let state = '';
    let label = '';
    if (target !== 'none' && target !== source) {
      const [engine] = await usableEngines(source, target);
      if (settings.source !== source || settings.target !== target) return; // 待つ間に変更された
      if (engine === 'builtin' && downloadProgress !== null) {
        state = 'downloading';
        label = `${t('engineDownloading')} ${Math.round(downloadProgress * 100)}%`;
      } else if (engine === 'builtin') {
        state = 'builtin';
        label = t('engineBuiltin');
      } else if (engine === 'gas') {
        state = 'gas';
        label = t('engineGas');
      } else {
        state = 'none';
        label = t('engineNone');
      }
    }
    ui.translateStatus.dataset.state = state;
    ui.translateStatus.textContent = label;
  }

  // ---------------------------------------------------------------------------
  // 置換辞書
  // ---------------------------------------------------------------------------

  /** 1 行 1 ルール「認識結果 → 置換後」。区切りは →、=>、タブのいずれか */
  function parseDictionary(text) {
    const rules = [];
    const invalidLines = [];
    text.split(/\r?\n/).forEach((raw, index) => {
      const line = raw.trim();
      if (!line || line.startsWith('#')) return;
      const match = line.match(/^(.+?)\s*(?:→|=>|\t)\s*(.*)$/);
      if (match && match[1].trim()) rules.push([match[1].trim(), match[2].trim()]);
      else invalidLines.push(index + 1);
    });
    return { rules, invalidLines };
  }

  /**
   * 置換関数を作る。Chrome は文節ごとにスペースを入れることがあるため、
   * スペースの有無と英字の大文字・小文字を無視して照合する。長い語句を優先する。
   */
  function buildReplacer(rules) {
    const normalize = (s) => s.replace(/\s+/g, '').toLowerCase();
    const map = new Map();
    for (const [from, to] of rules) {
      const key = normalize(from);
      if (key) map.set(key, to);
    }
    if (!map.size) return (text) => text;
    const escape = (c) => c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = [...map.keys()]
      .sort((a, b) => b.length - a.length)
      .map((key) => [...key].map(escape).join('\\s*'))
      .join('|');
    const regexp = new RegExp(pattern, 'giu');
    return (text) => text.replace(regexp, (matched) => map.get(normalize(matched)) ?? matched);
  }

  // ---------------------------------------------------------------------------
  // 設定ダイアログ
  // ---------------------------------------------------------------------------

  async function openSettingsDialog() {
    const { elements } = ui.dialogForm;
    ui.gasUrl.value = settings.gasUrl;
    elements.engine.value = settings.engine;
    ui.dictionary.value = settings.dictionary;
    ui.textColor.value = settings.textColor;
    ui.outline.value = settings.outline;
    ui.band.checked = settings.band;
    ui.hideTransient.checked = !settings.showTransientNotices;
    for (const box of elements.saveFormat) box.checked = settings.saveFormats.includes(box.value);
    setGasResult('');
    setResult(ui.dictionaryResult, '');
    ui.builtinStatus.textContent = '…';
    ui.dialog.showModal();
    ui.builtinStatus.textContent = await describeBuiltin();
  }

  function saveSettingsDialog(event) {
    const { elements } = ui.dialogForm;
    const gasUrl = ui.gasUrl.value.trim();
    const { invalidLines } = parseDictionary(ui.dictionary.value);
    let valid = true;
    if (gasUrl && !sanitizeUrl(gasUrl)) {
      setGasResult(t('gasInvalidUrl'), 'error');
      valid = false;
    }
    if (invalidLines.length) {
      setResult(ui.dictionaryResult, t('dictionaryInvalid') + invalidLines.join(', ') + t('dictionaryLineSuffix'), 'error');
      valid = false;
    }
    if (!valid) {
      event.preventDefault();
      return;
    }
    updateSettings({
      gasUrl,
      engine: elements.engine.value,
      dictionary: ui.dictionary.value,
      textColor: ui.textColor.value,
      outline: ui.outline.value,
      band: ui.band.checked,
      showTransientNotices: !ui.hideTransient.checked,
      saveFormats: [...elements.saveFormat].filter((box) => box.checked).map((box) => box.value),
    });
    prepareTranslation();
  }

  async function describeBuiltin() {
    const { source, target } = settings;
    if (!hasBuiltinTranslator()) return t('builtinUnsupported');
    if (target === 'none' || target === source) return t('builtinNotNeeded');
    const availability = await builtinAvailability(source, target);
    if (availability === 'available') return t('builtinAvailable');
    if (availability === 'unavailable') return t('builtinUnavailable');
    return t('builtinDownloadable');
  }

  async function testGas() {
    const gasUrl = sanitizeUrl(ui.gasUrl.value);
    if (!gasUrl) {
      setGasResult(t('gasInvalidUrl'), 'error');
      return;
    }
    // ソース言語と別の言語で試す（日本語 UI なら日本語 → 英語）
    const [source, target, sample] = uiLang === 'ja' ? ['ja', 'en', 'こんにちは'] : ['en', 'ja', 'Hello'];
    ui.gasTest.disabled = true;
    setGasResult(t('gasTesting'));
    try {
      setGasResult(`${t('gasTestOk')}${sample} → ${await translateWithGas(gasUrl, sample, source, target)}`, 'ok');
    } catch (err) {
      setGasResult(t('gasTestFailed') + err.message, 'error');
    } finally {
      ui.gasTest.disabled = false;
    }
  }

  function setResult(el, message, state = '') {
    el.textContent = message;
    el.dataset.state = state;
  }

  const setGasResult = (message, state) => setResult(ui.gasResult, message, state);

  // ---------------------------------------------------------------------------
  // 保存
  // ---------------------------------------------------------------------------

  const FILE_BUILDERS = {
    txt: { build: buildTxt, type: 'text/plain' },
    srt: { build: buildSrt, type: 'application/x-subrip' },
    vtt: { build: buildVtt, type: 'text/vtt' },
  };

  function saveTranscript() {
    if (!transcript.length) return;
    const basename = `subtitles_${formatStamp(transcriptOrigin ?? transcript[0].start)}`;
    for (const format of settings.saveFormats) {
      const { build, type } = FILE_BUILDERS[format];
      downloadFile(build(), `${basename}.${format}`, `${type};charset=utf-8`);
    }
    unsaved = false;
    updateControls();
  }

  function downloadFile(content, filename, type) {
    const url = URL.createObjectURL(new Blob([content], { type }));
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }

  function buildTxt() {
    const indent = ' '.repeat(11); // "[hh:mm:ss] " の幅
    return transcript
      .map((entry) => {
        const line = `[${formatTime(entry.start)}] ${entry.text}`;
        return entry.translation ? `${line}\n${indent}${entry.translation}` : line;
      })
      .join('\n') + '\n';
  }

  function buildSrt() {
    return buildCues()
      .map((cue, i) => `${i + 1}\n${formatCueTime(cue.start, ',')} --> ${formatCueTime(cue.end, ',')}\n${cue.text}`)
      .join('\n\n') + '\n';
  }

  function buildVtt() {
    const escapeVtt = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const cues = buildCues()
      .map((cue) => `${formatCueTime(cue.start, '.')} --> ${formatCueTime(cue.end, '.')}\n${escapeVtt(cue.text)}`)
      .join('\n\n');
    return `WEBVTT\n\n${cues}\n`;
  }

  /** 字幕ファイル用に、各発言の表示区間（transcriptOrigin からのミリ秒）と本文を求める */
  function buildCues() {
    const origin = transcriptOrigin ?? transcript[0].start;
    return transcript.map((entry, i) => {
      const next = transcript[i + 1];
      const start = Math.max(0, entry.start - origin);
      // 確定後も少し表示を残すが、次の発言とは重ねない
      let end = entry.end - origin + CUE_LINGER;
      if (next) end = Math.min(end, next.start - origin);
      end = Math.max(end, start + CUE_MIN_DURATION);
      return { start, end, text: cueText(entry) };
    });
  }

  /** 画面の表示に合わせる: 翻訳があれば翻訳（原文も表示する設定なら原文の下に） */
  function cueText(entry) {
    const oneLine = (s) => s.replace(/\s*\n\s*/g, ' ');
    if (!entry.translation) return oneLine(entry.text);
    const translation = oneLine(entry.translation);
    return settings.showOriginal ? `${oneLine(entry.text)}\n${translation}` : translation;
  }

  function resetTranscript() {
    transcript = [];
    // 認識中にリセットした場合は、次のファイルの 0 秒をその時点にする
    transcriptOrigin = listening ? new Date() : null;
    unsaved = false;
    updateControls();
  }

  const pad = (n) => String(n).padStart(2, '0');

  function formatTime(d) {
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }

  /** ミリ秒 → "hh:mm:ss,mmm"（SRT）/ "hh:mm:ss.mmm"（VTT） */
  function formatCueTime(ms, separator) {
    const total = Math.round(ms);
    const h = Math.floor(total / 3600000);
    const m = Math.floor(total / 60000) % 60;
    const s = Math.floor(total / 1000) % 60;
    return `${pad(h)}:${pad(m)}:${pad(s)}${separator}${String(total % 1000).padStart(3, '0')}`;
  }

  function formatStamp(d) {
    return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-`
      + `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  }

  // ---------------------------------------------------------------------------
  // UI 状態
  // ---------------------------------------------------------------------------

  function updateControls() {
    document.body.classList.toggle('is-listening', listening);
    ui.toggle.textContent = t(listening ? 'stop' : 'start');
    ui.toggle.setAttribute('aria-pressed', listening);
    ui.statusText.textContent = t(listening ? 'statusListening' : 'statusIdle');
    ui.statusNote.textContent = [...statusNotes.values()].join(' / ');
    document.body.classList.toggle('has-warning', statusNotes.size > 0);
    ui.download.disabled = transcript.length === 0;
    ui.clear.disabled = transcript.length === 0 && ui.lines.childElementCount === 0;
  }

  const isTouch = () => document.body.classList.contains('is-touch');

  /** 認識中の操作パネルの表示。マウスでは CSS の :hover、タッチでは画面のタップで開閉する */
  function bindPanelEvents() {
    const setTouch = (touch) => document.body.classList.toggle('is-touch', touch);
    setTouch(matchMedia('(hover: none)').matches);
    // タッチとマウスの両方が使える端末もあるため、実際の操作に合わせて切り替える
    document.addEventListener('pointerdown', (event) => setTouch(event.pointerType !== 'mouse'), true);

    document.addEventListener('click', (event) => {
      if (!listening || !isTouch() || event.target.closest('.controls, dialog')) return;
      setPanelOpen(!ui.controls.classList.contains('is-open'));
    });

    // 操作している間は隠さない
    const extend = () => {
      if (ui.controls.classList.contains('is-open')) setPanelOpen(true);
    };
    for (const type of ['pointerdown', 'input', 'change']) ui.controls.addEventListener(type, extend);
    ui.dialog.addEventListener('close', extend);
    // 選び終わった select のフォーカスを外し、時間がたてば隠れるようにする
    ui.controls.addEventListener('change', (event) => {
      if (listening && isTouch()) event.target.blur();
    });

    // クリックしたボタンにフォーカスが残ると、マウスを離しても隠れないため外す。
    // 選択肢を開いている最中の select と、キーボードでのフォーカスはそのままにする
    ui.controls.addEventListener('pointerleave', (event) => {
      const focused = document.activeElement;
      if (event.pointerType !== 'mouse' || !ui.controls.contains(focused)) return;
      if (!focused.matches('select, :focus-visible')) focused.blur();
    });
  }

  /** タッチ操作のときの操作パネルの開閉。開いたあとは、操作がなければ自動で隠す */
  function setPanelOpen(open) {
    clearTimeout(panelTimer);
    ui.controls.classList.toggle('is-open', open);
    if (open) {
      panelTimer = setTimeout(() => {
        // 設定画面や選択肢を開いている間は待つ
        setPanelOpen(ui.dialog.open || ui.controls.contains(document.activeElement?.closest('select')));
      }, PANEL_DURATION);
    } else if (listening && isTouch() && ui.controls.contains(document.activeElement)) {
      document.activeElement.blur();
    }
  }

  /**
   * 自動で回復する（または原文で続けられる）エラー。
   * 操作パネルの状態表示には常に出し、画面への通知は設定でオフにできる。
   */
  function reportTransient(key, note, message) {
    statusNotes.set(key, note);
    updateControls();
    if (settings.showTransientNotices && message) notify(message);
  }

  function clearStatusNote(key) {
    if (statusNotes.delete(key)) updateControls();
  }

  /** duration = 0 のときは自動で閉じない */
  function notify(message, duration = NOTICE_DURATION) {
    clearTimeout(noticeTimer);
    ui.notice.textContent = message;
    ui.notice.hidden = false;
    if (duration) noticeTimer = setTimeout(() => (ui.notice.hidden = true), duration);
  }

  init();
})();
