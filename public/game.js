'use strict';

// ── Karuta data（IT用語一覧.xlsm の全790語。karuta-data.js をサーバーと共用）────
// lv: A〜D=出題レベル / 空=レベル未設定（出題せず、ダミー読みにだけ使う）
const KARUTA = window.KARUTA_DATA;
const KMAP = Object.fromEntries(KARUTA.map(k => [k.id, k]));

// ── Text-to-speech（答え合わせ TTS 用）───────────────────
let ttsVoice   = null;
let ttsUnlocked = false;

// 使用する声は Haruka（Windows標準の日本語音声）1本に固定する。
// 「読み上げます」や「そこまで」など発話ごとに違う声が選ばれてしまう
// 不具合の原因は、(1) 優先順位に複数OS由来の声（nanami/keita/kyoko/ichiro）
// が並んでいて端末によって別の声が選ばれていたことと、(2) 発話のたびに
// pickVoice() を呼び直さず、ページ読み込み直後にキャッシュした古い
// ttsVoice（＝音声一覧がまだ揃っていない時点の null）を使い回していた
// ことの2つだった。ここでは対象を1声のみにし、発話の直前に毎回
// pickVoice() を呼び直すことで両方の原因を取り除く。
const TTS_VOICE_PRIORITY = ['haruka'];

function pickVoice() {
  if (!window.speechSynthesis) return null;
  const voices = speechSynthesis.getVoices();
  const jaVoices = voices.filter(v => v.lang === 'ja-JP' || v.lang.startsWith('ja'));
  let picked = null;
  for (const name of TTS_VOICE_PRIORITY) {
    picked = jaVoices.find(v => v.name.toLowerCase().includes(name));
    if (picked) break;
  }
  ttsVoice = picked || null;
  return ttsVoice;
}

(function initTts() {
  if (!window.speechSynthesis) return;
  speechSynthesis.addEventListener('voiceschanged', pickVoice);
  pickVoice();
})();

function unlockTts() {
  if (!window.speechSynthesis || ttsUnlocked) return;
  const primer = new SpeechSynthesisUtterance('');
  primer.volume = 0;
  speechSynthesis.speak(primer);
  setTimeout(() => speechSynthesis.cancel(), 0);
  ttsUnlocked = true;
}

// 上の句・下の句をキューに積んで順番に読み上げ（答え合わせ用）

function stopSpeech() {
  if (window.speechSynthesis) speechSynthesis.cancel();
}

// ── DJ 実況（札取得・順位の実況を各自のイヤホンへ）─────────────
// サーバーから届いたコメントをキューに積み、詠み上げ・正解発表の音声が
// 完全に終わったタイミング（finishAnnouncing/finishTimeUp）でのみ再生する。
// 次の詠み上げ等が始まる瞬間は stopDjSpeech() で即座に打ち切り、絶対に
// 重ならないようにする（多少実況が途中で切れるのは許容する）。
let djQueue       = [];
let djSpeaking    = false;
// DJ実況が話し終わるまで、正解発表（そこまで／上の句／下の句）の開始を
// 待たせるための保留関数。DJ実況を最後まで再生してから次に進むため、
// 途中で打ち切ることはしない。
let pendingAfterDj = null;

// entry は文字列（ブラウザ音声）か { text, segments }（segments があり音声が揃っていれば VOICEVOX）
function enqueueDjComment(entry) {
  if (!entry) return;
  djQueue.push(entry);
  tryPlayDjQueue();
}
// DJ の文章を、部品の音声を取ってから（サーバーに無ければ生成を待ってから）順番にキューへ入れる
let djLoadChain = Promise.resolve();
function queueDj(text, segments) {
  djLoadChain = djLoadChain.then(async () => {
    if (!segments || !segments.length) return;
    const r = await Voice.preload(segments, { ensure: true });
    if (r.failed) { console.warn('[voice] 音声ファイルが揃わなかったためDJを省略:', text); return; }
    // 取得に時間がかかっている間に次の読み上げが始まっていたら、読み上げに重ならないよう捨てる
    if (currentPhase === 'reading' || currentPhase === 'decoy') return;
    enqueueDjComment({ text, segments });
  }).catch(() => {});
}

let djGeneration = 0;   // stopDjSpeech() 以前の古い発話の完了通知を無効化する

function stopDjSpeech() {
  djGeneration++;
  djQueue = [];
  djSpeaking = false;
  pendingAfterDj = null;
  if (curDjVoice) { curDjVoice.stop(); curDjVoice = null; }
  if (window.speechSynthesis) speechSynthesis.cancel();
}

// ── 「音声が完全に終わってから」実行する保留キュー ─────────────────
// 正解発表（そこまで／上の句／下の句）やDJ実況の再生中に、次の札の詠み上げや
// 試合結果画面が割り込んで音声を打ち切ってしまわないよう、それらの処理を
// 音声が空くまで待たせる。端末ごとに音声の長さが違うため、ホストの完了通知を
// 待たずに各端末が「自分の音声が終わったか」で判断する。
// 万一 onend が発火せず永久に待ち続けないよう、maxMs 経過で強制実行する。
let idleWaiters = [];   // { fn, type }

function audioIdle() {
  return !isAnnouncing && !djSpeaking && !djQueue.length && !pendingAfterDj;
}

function whenAudioIdle(fn, type, maxMs) {
  if (audioIdle()) { fn(); return; }
  const w = { fn, type };
  idleWaiters.push(w);
  setTimeout(() => {
    const i = idleWaiters.indexOf(w);
    if (i !== -1) { idleWaiters.splice(i, 1); fn(); }
  }, maxMs);
}

function flushIdleWaiters() {
  if (!audioIdle() || !idleWaiters.length) return;
  const list = idleWaiters;
  idleWaiters = [];
  list.forEach(w => w.fn());
}

// 保留中の処理のうち、種類が type のものを破棄する（すでに取られた札の詠み上げ
// を後から始めてしまわないようにするため）。
function dropIdleWaiters(type) {
  idleWaiters = idleWaiters.filter(w => w.type !== type);
}

// TTS の onend が発火しない不具合への保険。単純なタイマーだと、実際の再生が
// 予想より長い場合に「読み上げ終了」と誤判定して次の詠み上げが割り込むため、
// 予想時間を過ぎても speechSynthesis がまだ話している間は待ち続ける。

function tryPlayDjQueue() {
  if (djSpeaking || !djQueue.length) {
    // キューが空になったタイミングで、DJ実況待ちの正解発表があればそれを、
    // なければ次の読み上げの自動開始待ちを実行する（音声が重ならないようにするため）。
    if (!djSpeaking && !djQueue.length) {
      if (pendingAfterDj) {
        const fn = pendingAfterDj;
        pendingAfterDj = null;
        const myGen = djGeneration;
        setTimeout(() => { if (myGen === djGeneration) fn(); }, ANNOUNCE_PAUSE_MS);   // DJ の後、間をおいて正解発表へ
      } else {
        flushIdleWaiters();
        maybeAutoReadNext();
      }
    }
    return;
  }
  // 正解発表（そこまで／上の句／下の句）の音声が流れている間は絶対に重ねない。
  if (isAnnouncing) return;
  const entry = djQueue.shift();
  djSpeaking = true;
  const myDjGen = djGeneration;
  const h = Voice.play(entry.segments, { gapMs: 120, onDone: () => {
    if (myDjGen !== djGeneration) return;
    curDjVoice = null; djSpeaking = false; markVoiceEnd(); tryPlayDjQueue();
  } });
  curDjVoice = h;
  if (!h) { djSpeaking = false; tryPlayDjQueue(); }
}

// ── Web Audio API（精密同期再生）────────────────────────────
let audioCtx      = null;
let audioBuffers  = {};   // 数値キー: 上の句MP3 / 'intro': 読み上げますMP3
let curSource     = null;
let curIntro      = null;

// 世代カウンタ（古い onended コールバックを無効化するため）
let audioGeneration = 0;
let pendingTaken = null;   // card_taken を受けて announce_go を待っている音声（そこまで→DJ→答え合わせ）

function getAudioCtx() {
  if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
  if (audioCtx.state === 'suspended') audioCtx.resume();
  return audioCtx;
}

// 30枚の新デッキ用に収録済みのMP3が無いため、音声素材が「一部は収録音声・
// 一部はTTS」で混在しないよう、事前録音音声の読み込みは一切行わず全読み上げを
// 音声合成（speechSynthesis）に統一する。将来 {id}.mp3 等を用意した場合に
// 備え、preloadAudio 自体は残す（中身を空にするだけ）。
async function preloadAudio() {
  console.log('[Audio] 収録音声は使用せず、読み上げは全て音声合成に統一します');
}

// ── VOICEVOX 音声の再生 ───────────────────────────────────────
// サーバーPCが作って配る音声ファイル(voice.js)で、読み上げ・正解発表・DJを再生する。
// 声の割り当て（voice-defs.js）：最初の読み上げ（警告・読み上げます・上の句）とそこまでは四国めたん、
// 答え合わせ（上の句の再読み上げ・下の句）は青山龍星、DJの実況・試合結果はずんだもん。
const VD = window.VOICE_DEFS;
// 音声と音声の間の、通常の短い間（「読み上げます」→上の句、上の句→下の句など）。
const VOICE_PAUSE_MS = 800;
// 「フライングに注意してください」が終わってから、「読み上げます」が始まるまでの間（少し長めに取る）。
const WARN_PAUSE_MS = 1500;
// 結果発表の中の大きな区切り（DJの実況→答え合わせ、そこまで→答え合わせ(DJ無し)、
// 答え合わせ→次の札の「マウスを定位置に戻します」）。そこまで→DJの実況は間を空けない（ポイント表示とほぼ同時にするため）。
const ANNOUNCE_PAUSE_MS = 1500;
let voiceEndedAt = 0;   // 直前の音声（DJ・正解発表）が終わった時刻（サーバー時計）。次の読み上げはここから VOICE_PAUSE_MS あける
function markVoiceEnd() { voiceEndedAt = hiResNow() + serverOffset; }
Voice.init({ getCtx: () => getAudioCtx(), nowServer: () => hiResNow() + serverOffset,
  // この端末の出力遅延（Bluetooth等で遅い機器ほど大きい）。予約再生を前倒しして、聞こえる時刻を全端末で揃える（近似）
  latencySec: () => { const c = audioCtx; return c && typeof c.outputLatency === 'number' && isFinite(c.outputLatency) ? Math.min(0.5, Math.max(0, c.outputLatency)) : 0; } });
let curVoice = null;      // 読み上げ・正解発表の再生ハンドル
let curDjVoice = null;    // DJ の再生ハンドル
function stopVoice() { if (curVoice) { curVoice.stop(); curVoice = null; } }
function playVoiceItems(items, playAt, gen, onDone, onItemStart) {
  stopVoice();
  // 音声がまだ手元に揃っていない（先読みが間に合っていない・取得に失敗していた）まま鳴らすと、
  // その部分が無音になる（1枚目の読み上げが鳴らない原因）。足りない分を取得（サーバーに無ければ
  // 生成を依頼）してから鳴らす。揃っていれば従来どおり予約時刻ぴったりに鳴らす。
  if (!Voice.hasAll(items)) {
    loadVoiceWithRetry(items, gen).then(() => {
      if (gen !== audioGeneration) return;
      if (!Voice.hasAll(items)) {
        // 取り直してもそろわないときは、黙って無音にせず画面で知らせる（試合は止めずに進める）
        console.warn('[voice] 一部の音声が取得できませんでした');
        $('readingText').textContent = '⚠ この端末で音声を取得できませんでした（通信を確認してください）';
      }
      startVoiceItems(items, playAt, gen, onDone, onItemStart);
    });
    return true;
  }
  return startVoiceItems(items, playAt, gen, onDone, onItemStart);
}
// 音声の取得に失敗したら、少し間をあけて取り直す（最大 VOICE_LOAD_TRIES 回。時間がかかりすぎるときは打ち切る）
const VOICE_LOAD_TRIES = 3, VOICE_RETRY_GAP_MS = 1000, VOICE_RETRY_LIMIT_MS = 6000;
async function loadVoiceWithRetry(items, gen) {
  const startedAt = Date.now();
  for (let tries = 1; tries <= VOICE_LOAD_TRIES; tries++) {
    try { await Voice.preload(items, { ensure: true }); } catch (e) { /* 次の回で取り直す */ }
    if (Voice.hasAll(items) || gen !== audioGeneration || Date.now() - startedAt > VOICE_RETRY_LIMIT_MS) return;
    await new Promise(resolve => setTimeout(resolve, VOICE_RETRY_GAP_MS));
  }
}
function startVoiceItems(items, playAt, gen, onDone, onItemStart) {
  stopVoice();
  curVoice = Voice.play(items, { at: playAt, gapMs: 150, onItemStart, onDone: () => { if (gen === audioGeneration && onDone) onDone(); } });
  if (!curVoice && onDone) setTimeout(() => { if (gen === audioGeneration) onDone(); }, 0);
  return !!curVoice;
}
// 読み上げ：警告の案内 → 「読み上げます」→ 上の句
function playVoiceRead(yomi, playAt, gen, onDone) {
  const items = [{ ...VD.seg(VD.FIXED.warn), gapAfter: WARN_PAUSE_MS }, { ...VD.seg(VD.FIXED.intro), gapAfter: VOICE_PAUSE_MS }, VD.seg(yomi)];
  const ok = playVoiceItems(items, playAt, gen, onDone, i => {
    if (i === 1) armFlying();          // 「読み上げます」の発声開始：カーソルを定位置へ・フライング監視開始
    else if (i === 2) { disarmFlying(); hideScorePanel(); }  // 上の句の1文字目：監視終了。前の札の判定内訳は「読み上げます」が終わるここまで表示しておく
  });
  if (ok) setTimeout(() => { if (gen === audioGeneration && !introStarted) { introStarted = true; hideScorePanel(); syncGrabAvailability(); KGimmick.intro(cardLayout); } }, 9000);
  return ok;
}
// 時間切れ（誰も取れなかった）のときの正解発表：そこまで → 上の句 → 下の句（答え合わせ＝青山龍星）。
// ダミー読みも同じ流れで、ダミーだったという案内は読まない（どちらか分からないままにする）。
// 誰かが取ったときの実況は card_taken 側で別に組み立てる。
function voiceAnnounceItems(yomi, tori) {
  return [{ ...VD.seg(VD.FIXED.timeup), gapAfter: ANNOUNCE_PAUSE_MS }, ...VD.answerSegments(yomi, tori)];
}

// 読み上げ（警告 → 「読み上げます」→ 上の句）を、事前に用意した音声ファイルで再生する。
// 上の句が終わったら onDone() を呼ぶ（ホスト端末はこれで yomi_finished を送り、制限時間を始める）。
function scheduleReadCard(cardId, playAt, onDone) {
  playAt = Math.max(playAt, voiceEndedAt + ANNOUNCE_PAUSE_MS);
  audioGeneration++;
  const gen = audioGeneration;
  const card = KMAP[cardId];
  if (!card) return;
  playVoiceRead(card.yomi, playAt, gen, () => { if (gen === audioGeneration && onDone) onDone(); });
}

// ダミー読み（盤面に対応する札が無い読み上げ）。音声ファイルで再生し、終わったら onDone()。
function scheduleDecoyRead(decoyId, playAt, fallbackText, onDone) {
  playAt = Math.max(playAt, voiceEndedAt + ANNOUNCE_PAUSE_MS);
  audioGeneration++;
  const gen = audioGeneration;
  if (!fallbackText) return;
  playVoiceRead(fallbackText, playAt, gen, () => { if (gen === audioGeneration && onDone) onDone(); });
}

// 正解発表（上の句・下の句）を Web Audio で再生する。
// speechSynthesis を使わないことで、Web Audio ⇔ speechSynthesis 間の
// 音声デバイスのハンドオフが発生せず、ホスト機特有の遅延が起こらない。
// 対応する MP3 が無い場合は false を返し、呼び出し側で TTS にフォールバックする。
function scheduleAnnounceAudio(cardId, playAt, gen, onDone, prefixId) {
  const prefixBuf = prefixId ? audioBuffers[prefixId] : null;
  const topBuf    = audioBuffers[`${cardId}-top`];
  const bottomBuf = audioBuffers[`${cardId}-bottom`];
  if (!prefixBuf && !topBuf && !bottomBuf) return false;

  const ctx   = getAudioCtx();
  let delay = Math.max(0.05, ((playAt ?? hiResNow()) - hiResNow() - serverOffset) / 1000);

  if (prefixBuf) {
    const src = ctx.createBufferSource();
    src.buffer = prefixBuf;
    src.connect(ctx.destination);
    src.start(ctx.currentTime + delay);
    curIntro = src;
    delay += prefixBuf.duration + 0.8; // 「そこまで」の後に間を置く
  }

  if (topBuf) {
    const src = ctx.createBufferSource();
    src.buffer = topBuf;
    src.connect(ctx.destination);
    src.start(ctx.currentTime + delay);
    if (!prefixBuf) curIntro = src;
  }

  const bottomDelay = delay + (topBuf ? topBuf.duration : 0);
  if (bottomBuf) {
    const src = ctx.createBufferSource();
    src.buffer = bottomBuf;
    src.connect(ctx.destination);
    src.start(ctx.currentTime + bottomDelay);
    src.onended = () => { if (gen === audioGeneration) onDone(); };
    curSource = src;
  } else {
    setTimeout(() => { if (gen === audioGeneration) onDone(); }, bottomDelay * 1000);
  }
  return true;
}

function stopAllAudio() {
  audioGeneration++;   // 古い onended コールバックを無効化
  stopSpeech();
  if (curSource) { try { curSource.stop(); } catch(e) {} curSource = null; }
  if (curIntro)  { try { curIntro.stop();  } catch(e) {} curIntro  = null; }
  stopVoice();
  // （以前は AudioContext を suspend していたが、VOICEVOX の音声を Web Audio で再生するようになり、
  //   止めると次の再生の予約時刻がずれるため、止めない）
}

// ── Clock sync（5回計測・中央値でNTP誤差を最小化）────────
// Date.now() は Windows では ~15ms 単位でしか更新されないため、毎回呼ぶと
// 測定ごとに最大15msのジッターが乗ってしまう。起動時に一度だけ Date.now() を
// 基準点に固定し、以降は高分解能の performance.now()（monotonic）からの
// 経過時間を加算してサブミリ秒精度の「現在時刻」を得る。
const clientAnchorDate = Date.now();
const clientAnchorPerf = performance.now();
function hiResNow() {
  return clientAnchorDate + (performance.now() - clientAnchorPerf);
}

let lastRttMs = null;   // 直近の往復時間（ボットの通信診断表示に使う）
function measureOffset() {
  return new Promise(resolve => {
    const t1 = hiResNow();
    socket.emit('time_sync', { t1 });
    socket.once('time_sync', ({ t1: s1, t2 }) => {
      const t3 = hiResNow();
      resolve({ offset: t2 - (s1 + t3) / 2, rtt: t3 - s1 });
    });
  });
}

async function syncClock() {
  const results = [];
  for (let i = 0; i < 5; i++) {
    results.push(await measureOffset());
    if (i < 4) await new Promise(r => setTimeout(r, 100));
  }
  const offsets = results.map(r => r.offset).sort((a, b) => a - b);
  const rtts = results.map(r => r.rtt).sort((a, b) => a - b);
  serverOffset = offsets[2]; // 中央値を採用
  lastRttMs = rtts[2];
  console.log(`[Sync] オフセット: ${serverOffset.toFixed(1)} ms（5回中央値） / 往復: ${lastRttMs.toFixed(1)} ms`);
}

// ゲーム中も時計のずれが蓄積しないよう、30秒おきに再同期する
setInterval(syncClock, 30000);

// ── 現在のフェーズ ────────────────────────────────────────
let currentPhase = 'waiting'; // 'waiting' | 'reading' | 'decoy' | 'announcing'
// 今の読み上げで「読み上げます」の発声が始まったか。始まるまでは（警告の案内中は）札を取れない。
let introStarted = true;

// ── 取得通知（画面表示）──────────────────────────────────────
let takenNotifTimer = null;

function showTakenNotif(name, color) {
  const notif = $('takenNotif');
  if (!notif) return;
  if (takenNotifTimer) { clearTimeout(takenNotifTimer); takenNotifTimer = null; }
  notif.style.borderColor = color;
  notif.querySelector('.tn-dot').style.background = color;
  notif.querySelector('.tn-name').textContent = name;
  notif.querySelector('.tn-label').textContent = ' が獲得！';
  notif.className = 'taken-notif';
  void notif.offsetWidth;
  takenNotifTimer = setTimeout(() => {
    notif.classList.add('tn-fade');
    setTimeout(() => notif.classList.add('hidden'), 500);
  }, 2800);
}

function showTimeUpNotif() {
  const notif = $('takenNotif');
  if (!notif) return;
  if (takenNotifTimer) { clearTimeout(takenNotifTimer); takenNotifTimer = null; }
  notif.style.borderColor = '#ffcf5c';
  notif.querySelector('.tn-dot').style.background = '#ffcf5c';
  notif.querySelector('.tn-name').textContent = '⏰ そこまで';
  notif.querySelector('.tn-label').textContent = '！';
  notif.className = 'taken-notif';
  void notif.offsetWidth;
  takenNotifTimer = setTimeout(() => {
    notif.classList.add('tn-fade');
    setTimeout(() => notif.classList.add('hidden'), 500);
  }, 2800);
}

// ── ハウス得点（ハウス編成済みの場合のみ）───────────────────
function computeHouseScores(players) {
  const scores = { A: 0, B: 0, C: 0, D: 0 };
  if (!currentHouses) return scores;
  Object.entries(currentHouses).forEach(([hid, ids]) => {
    ids.forEach(id => {
      const p = players[id];
      if (p) scores[hid] = (scores[hid] || 0) + (p.score || 0);
    });
  });
  return scores;
}

function renderHouseScoreboard(players) {
  if (!currentHouses) return;
  const scores = computeHouseScores(players);
  const html = Object.entries(scores)
    .map(([hid, s]) => `<div class="house-score-chip"><span>${HOUSE_LABELS[hid] || hid}</span><span class="hs-score">${fmtPts(s)}点</span></div>`)
    .join('');
  const wrap = $('houseScoreWrap');
  const list = $('houseScoreList');
  if (list) list.innerHTML = html;
  if (wrap) wrap.classList.remove('hidden');
  const specList = $('specHouseScores');
  if (specList) specList.innerHTML = html;
}

// 点数の表記（12,345）。得点はポイント制（札1枚で最大10万点）。
const fmtPts = n => Math.round(n || 0).toLocaleString('ja-JP');
// 読み上げ用の点数表記（"12340" → "1万2340点"）。server.js の spokenPoints と同じ。
function spokenPoints(n) {
  const v = Math.round(n);
  if (v < 0) return `マイナス${spokenPoints(-v)}`;
  if (v >= 10000) {
    const man = Math.floor(v / 10000), rest = v % 10000;
    return rest ? `${man}万${rest}点` : `${man}万点`;
  }
  return `${v}点`;
}

// ── ランキング（全員分。左の縦いっぱいに表示し、入りきらない分はスクロール）─────────
// 順位は名前の先頭のアイコンだけで示す（🥇🥈🥉／4位以降は数字）。1〜3位が複数名いても
// 色は変えず、自分の行だけを青で強調する。
const RANK_ICONS = ['🥇', '🥈', '🥉'];
const rankIcon = r => (r <= 3 ? RANK_ICONS[r - 1] : String(r));
let lastRankUserScroll = 0;
(function watchRankScroll() {
  const mark = () => { lastRankUserScroll = Date.now(); };
  window.addEventListener('DOMContentLoaded', () => {
    const el = document.getElementById('top3');
    if (!el) return;
    ['wheel', 'mousedown', 'touchmove'].forEach(ev => el.addEventListener(ev, mark, { passive: true }));
  });
})();

// 大会モードでは「今の試合の参加者」だけを対象にする（別の試合の人や、CPUポイント
// デバッグ機能の残りが紛れ込んでランキングの人数が合わなくならないように）。
// 練習モードはこれまで通り、参加登録済み全員を対象にする。
function eventFilterPlayers(players) {
  return Object.entries(players).filter(([id, p]) => {
    if (id === liveHostId && isEventMode) return false;
    if (isEventMode) return eventParticipantIds.has(id);
    return p.isBot || p.joined;
  });
}

function renderTop3(players) {
  renderHouseScoreboard(players);
  const el = $('top3');
  if (!el) return;
  const all = eventFilterPlayers(players).sort(KRank.compareEntries);
  const ranks = KRank.listRanks(all);
  // 全員が同じ点数（試合開始直後の全員0点など）のときは、全員に🥇を付けず「－」にする
  const allTied = all.length > 1 && all[0][1].score === all[all.length - 1][1].score;
  const keep = el.scrollTop;
  // 大会モードは、今の試合で何人が通過するかが決まっているので、そこにボーダーを引く
  // （ランキングが更新されるたびに再描画されるので、ボーダーの位置も自動的について来る）。
  const showCutoff = isEventMode && typeof eventPassCount === 'number' && eventPassCount > 0 && eventPassCount < all.length;
  el.innerHTML = all.map(([id, p], i) => {
    const cpuTag = p.isBot ? '<span class="t3-cpu">CPU</span>' : '';
    const youTag = id === myId ? '<span class="t3-you">YOU</span>' : '';
    const cutoffDivider = (showCutoff && i === eventPassCount) ? '<div class="t3-cutoff-divider"></div>' : '';
    return `${cutoffDivider}<div class="t3-row${id === myId ? ' me' : ''}" data-id="${escHtml(id)}">
      <span class="t3-rank">${allTied ? '－' : rankIcon(ranks[i])}</span>
      <span class="t3-name">${escHtml(p.name)}${cpuTag}${youTag}</span>
      <span class="t3-score">${fmtPts(p.score)}<small>点</small></span>
    </div>`;
  }).join('');
  const cnt = $('rankCount');
  if (cnt) cnt.textContent = `（${all.length}人）`;
  el.scrollTop = keep;
  // 自分の行が画面外ならスクロールして見せる（本人が自分でスクロールして見ている間は触らない）
  if (Date.now() - lastRankUserScroll > 6000) {
    const me = el.querySelector('.t3-row.me');
    if (me) {
      const top = me.offsetTop - el.offsetTop, bottom = top + me.offsetHeight;
      if (top < el.scrollTop) el.scrollTop = top - 4;
      else if (bottom > el.scrollTop + el.clientHeight) el.scrollTop = bottom - el.clientHeight + 4;
    }
  }
}

// ── App state ─────────────────────────────────────────────
let liveTies = {};   // 同点の並び順（サーバーから届いた最新の値）
// ?host を付けて開いたブラウザだけが、大会モードの開始・管理画面などの操作ができる
// 「ホスト」になる（以前はサーバーPC自身からの接続を自動的にホスト扱いしていたが、
// それだとサーバーPC自身で参加者としてテストできなかったため、明示的な印に変更した）。
const HOST_PARAM = new URLSearchParams(location.search).has('host');
const HOST_VALUE = new URLSearchParams(location.search).get('host') || '1';   // ?host=<キー>（キー未設定のサーバーでは ?host=1）
// 同じ端末かどうかの手がかり。ブラウザの種類が違っても同じになる値だけを使う（User-Agentは使わない）
function deviceFeatures() {
  let zone = '';
  try { zone = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch (e) { /* 取れなければ空 */ }
  return [Math.max(screen.width, screen.height), Math.min(screen.width, screen.height), navigator.hardwareConcurrency || 0, zone].join('x');
}
const socket    = io({ query: { host: HOST_PARAM ? HOST_VALUE : '', device: deviceFeatures() } });

// このブラウザ専用の参加者トークン（ページを開き直しても localStorage に残る）。
// 大会モード中に切断（誤ってページを閉じた・ブラウザバックしたなど）した後、同じ
// ブラウザでページを開き直したときに、名前を入力し直さなくても自動で元の参加者に
// 戻れるようにするためのもの（rejoin_token）。ログイン機能ではなく、この端末の
// ブラウザだけで完結する簡易な仕組み。
function getOrCreatePlayerToken() {
  try {
    const key = 'karutaPlayerToken';
    let t = localStorage.getItem(key);
    if (!t) {
      t = (window.crypto && crypto.randomUUID) ? crypto.randomUUID() : (Math.random().toString(36).slice(2) + Date.now().toString(36));
      localStorage.setItem(key, t);
    }
    return t;
  } catch (e) { return null; }   // プライベートブラウジング等でlocalStorageが使えない場合は諦める
}
const PLAYER_TOKEN = getOrCreatePlayerToken();
// 管理画面・勝敗一覧へのリンクも ?host 付きで開けるよう引き継ぐ（そのページ自身のHTTPリクエストが
// ホスト判定を行うため。isHostRequest() 参照）。
if (HOST_PARAM) {
  document.addEventListener('DOMContentLoaded', () => {
    const adminLink     = document.getElementById('adminLink');
    if (adminLink)     adminLink.href     = 'admin.html?host=' + encodeURIComponent(HOST_VALUE);
    const statusLink = document.getElementById('statusLink');
    if (statusLink)    statusLink.href    = 'status.html?host=' + encodeURIComponent(HOST_VALUE);
  });
}
let myId        = null;
let myIsHost    = false;
let isServerPc  = false;   // サーバーを立ち上げているPC自身のブラウザか（大会モードの操作はここだけ）
let liveHostId  = null;   // ホスト除外フィルタ用
let liveData    = null;
let nameEntered = false;  // doJoin 済みフラグ（init 遅延対策）
let livePlayers = {};
let timerInt    = null;
let seconds     = 0;
let serverOffset = 0;
let gameStarted = false;
let isArranging = false;   // 盤面整理タイム中か（対局画面の上で行う）

// ── トーナメント状態 ──────────────────────────────────────
let currentRound    = 1;
let maxRounds       = 4;
let survivorCount   = 3;
let myIsSpectator   = false;    // 敗退して観戦中か
let liveTotalCards  = 10;       // 今試合の総札数（進捗バー計算用）
let liveEliminatedIds = new Set();

// ── 敗者復活戦状態 ────────────────────────────────────────
let isRevivalMode            = false;
let myIsRevivalSpectator     = false;
let revivalCount             = 1;
let revivalSelectedIds       = new Set();
let revivalRound             = 1;
let revivalMaxRounds         = 3;
let revivalSurvivorCount     = 3;
let revivalEliminatedIds     = new Set();

// ── グループ戦状態 ────────────────────────────────────────
let isGroupMatch         = false;
let groupTier            = null;
let humanGroups          = null;
let myIsGroupSpectator   = false;
let groupParticipantIds  = new Set();
let groupRound           = 1;
let groupMaxRounds       = 3;
let groupSurvivorCount   = 3;
let groupEliminatedIds   = new Set();
let groupHumanCount      = 0;

// ── ポストトーナメント状態 ────────────────────────────────
let postTournament       = false;
let bottomGroupWinners   = null;
let middleGroupWinners   = null;

// ── 大会モード（1/8本番用）状態 ─────────────────────────────
let isEventMode          = false;
let eventStage           = null;
let eventStageLabel      = null;
let eventRoundNumber     = 0;       // 本戦・敗者復活戦それぞれの「第〇試合」表示用
let eventIsFinalMainRound = false;  // 今の本戦が設定された最終試合かどうか
let eventPassCount       = null;    // 今の試合で何人が通過するか（ランキングのボーダー表示用）
let eventParticipantIds  = new Set();
let eventGamesPlayed     = {};
let myIsEventSpectator   = false;
let eventStarted         = false;   // 大会モードが実際に開始された（＝ラウンド間はロビーに戻る対象）かどうか
let eventShowingHub      = false;   // ラウンド結果画面で「ロビーに戻る」を押した後かどうか
let lastEventStageReady  = null;    // 直近の event_stage_ready（ホーム画面の次アクション表示に使う）
let lastEventRoundResult = null;    // 直近の event_round_finished（ホーム画面の結果表示に使う）

// ── 試合開始前の人数内訳（暗記タイムで表示）────────────────
let matchHeadcount = { humanCount: 0, cpuCount: 0, totalCount: 0 };

// 上の句読み上げ中に表示しないが TTS フォールバック用に保持するテキスト
let currentReadingYomiText = '';

// ── Utilities ─────────────────────────────────────────────
const $    = id => document.getElementById(id);
const show = id => $(id).classList.remove('hidden');
const hide = id => $(id).classList.add('hidden');

function fmtTime(s) {
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

function startTimer() {
  if (timerInt) clearInterval(timerInt);
  seconds = 0;
  $('timer').textContent = '00:00';
  timerInt = setInterval(() => { seconds++; $('timer').textContent = fmtTime(seconds); }, 1000);
}

function stopTimer() { clearInterval(timerInt); timerInt = null; }

function escHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// ── Host UI ───────────────────────────────────────────────
let lobbyMode             = null;   // null | 'practice' | 'event'（ロビーでホストが選ぶモード）
// postTournament による「練習モードへ自動遷移」は、ロビーに入り直すたびに
// 一度だけ適用する。これが無いと、自動遷移後に「← モード選択に戻る」を押しても
// updateLobbyUI() が呼ばれるたびに practice へ引き戻されてしまい、
// 大会モードを選び直せなくなる（＝大会モードのボタンが出てこない不具合）。
let modeAutoApplied       = false;
let selectedCpuDifficulty = 'normal';

function selectCpuDifficulty(d) {
  selectedCpuDifficulty = d;
  document.querySelectorAll('[data-cpudiff]').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.cpudiff === d);
  });
}

function startGame() {
  const btn = $('lobbyStartBtn');
  if (btn) btn.disabled = true;
  socket.emit('start_game', {
    cpuDifficulty: selectedCpuDifficulty,
  });
}

// 参加者が練習を開始できるか（サーバー側でも確認する。ここは表示の切り替え用）
let studentPracticeAllowed = false;
const canStartPractice = () => isServerPc || studentPracticeAllowed;
socket.on('student_practice', ({ allowed }) => {
  studentPracticeAllowed = !!allowed;
  if (!$('oLobby').classList.contains('hidden')) updateLobbyUI();
});
// 開始を断られたとき：理由を表示し、押したボタンを元に戻す
socket.on('practice_denied', () => {
  ['lobbyStartBtn', 'botWaitStartBtn'].forEach(id => { const b = $(id); if (b) b.disabled = false; });
  alert('練習モードは、いまは開始できません。（教卓PC以外で開始するには、大会設定画面で許可してください）');
});

function startNextRound() {
  socket.emit('start_next_round');
}

// ── 大会モード（1/8本番用）ホスト操作 ───────────────────────
function startEvent() {
  const btn = $('lobbyEventStartBtn');
  if (btn) btn.disabled = true;
  socket.emit('start_event');
}

// サーバーが大会モードの開始を断ったとき：理由を表示し、ボタンを押せる状態に戻す
socket.on('event_start_denied', ({ reason }) => {
  const btn = $('lobbyEventStartBtn');
  if (btn) btn.disabled = false;
  const msg = {
    not_host:        'この画面は教卓PCとして認識されていません。アドレスの ?host=… を確認して開き直してください。',
    not_joined:      'このPCが参加登録されていません。ページを再読み込みしてから、もう一度押してください。',
    not_lobby:       'ロビー以外の状態のため開始できません。ロビーに戻ってから押してください。',
    no_participants: '参加者がいません。学生が参加してから押してください。',
    no_entry:        '入場番号を入れた参加者がいません。大会設定画面の番号を知らせてから押してください。',
  }[reason] || '大会モードを開始できませんでした。';
  alert(msg);
});

function advanceEvent(which) {
  ['evMainBtn', 'evRevivalBtn'].forEach(id => { const b = $(id); if (b) b.disabled = true; });
  socket.emit('advance_event', which ? { which } : {});
}

function switchRrMode(mode) {
  const mainSec    = $('rrMainSection');
  const revivalSec = $('rrRevivalSection');
  const tabMain    = $('rrTabMain');
  const tabRevival = $('rrTabRevival');
  if (mode === 'main') {
    mainSec    && mainSec.classList.remove('hidden');
    revivalSec && revivalSec.classList.add('hidden');
    tabMain    && tabMain.classList.add('active');
    tabRevival && tabRevival.classList.remove('active');
  } else {
    mainSec    && mainSec.classList.add('hidden');
    revivalSec && revivalSec.classList.remove('hidden');
    tabMain    && tabMain.classList.remove('active');
    tabRevival && tabRevival.classList.add('active');
  }
}

function toggleRevivalUser(id) {
  if (revivalSelectedIds.has(id)) {
    revivalSelectedIds.delete(id);
  } else {
    revivalSelectedIds.add(id);
  }
  // チェックボックスの状態を更新
  const cb = document.querySelector(`#rrRevivalUsers [data-id="${id}"]`);
  if (cb) cb.checked = revivalSelectedIds.has(id);
}

function toggleAllRevivalUsers() {
  const items = document.querySelectorAll('#rrRevivalUsers [data-id]');
  const allChecked = [...items].every(cb => cb.checked);
  items.forEach(cb => {
    const id = cb.dataset.id;
    if (allChecked) {
      revivalSelectedIds.delete(id);
      cb.checked = false;
    } else {
      revivalSelectedIds.add(id);
      cb.checked = true;
    }
  });
}

function renderRevivalUserList(players) {
  const ul = $('rrRevivalUsers');
  if (!ul) return;
  ul.innerHTML = '';
  revivalSelectedIds.clear();
  const elimHumans = Object.entries(players)
    .filter(([id, p]) => liveEliminatedIds.has(id) && !p.isBot && p.joined && !(id === liveHostId && isEventMode))
    .sort(([, a], [, b]) => a.name.localeCompare(b.name, 'ja'));

  elimHumans.forEach(([id, p]) => {
    revivalSelectedIds.add(id); // デフォルト全選択
    const item = document.createElement('label');
    item.className = 'rr-user-item';
    item.innerHTML = `
      <input type="checkbox" data-id="${id}" checked onchange="toggleRevivalUser('${id}')">
      <span class="rr-user-dot" style="background:${p.color}"></span>
      <span>${escHtml(p.name)}</span>`;
    ul.appendChild(item);
  });
  if (elimHumans.length === 0) {
    ul.innerHTML = '<div style="padding:.4rem;color:var(--dim);font-size:.85rem">敗退者がいません</div>';
  }
}

// ── House assignment（ハウス編成・大会モード）───────────────
const HOUSE_LABELS = { A: '🔴 Aハウス', B: '🔵 Bハウス', C: '🟢 Cハウス', D: '🟡 Dハウス' };
let myHouse        = null;
let currentHouses  = null;

function renderHouseList(houses, players) {
  const wrap = $('lobbyHouseList');
  if (!wrap || !houses) return;
  wrap.innerHTML = Object.entries(houses).map(([hid, ids]) => {
    const rows = ids.map(id => {
      const p = players[id];
      if (!p) return '';
      return `<div class="house-member">${escHtml(p.name)} <small>（${escHtml(p.grade || '')}年 ${escHtml(p.className || '')}）</small></div>`;
    }).join('');
    return `<div class="house-block"><div class="house-block-title">${HOUSE_LABELS[hid] || hid}（${ids.length}人）</div>${rows}</div>`;
  }).join('');
}

// ── ロビーのモード選択（練習モード／大会モード）─────────────
function chooseLobbyMode(mode) {
  lobbyMode = mode;
  updateLobbyUI();
}

function backToLobbyModeSelect() {
  lobbyMode = null;
  modeAutoApplied = true;   // 明示的に戻った後は自動選択を再適用しない
  updateLobbyUI();
}

function updateLobbyUI() {
  const startBtn        = $('lobbyStartBtn');
  const waiting          = $('lobbyWaiting');
  const modeSelect        = $('lobbyModeSelect');
  const practiceSection   = $('lobbyPracticeSection');
  const eventSection      = $('lobbyEventSection');
  const eventGuestSection = $('lobbyEventGuestSection');
  const eventBtn = $('lobbyEventStartBtn');
  if (eventBtn) eventBtn.disabled = false;
  // 練習を開始できない参加者は、練習モードを選べないようにする
  const practiceBtn = $('btnModePractice');
  if (practiceBtn) {
    practiceBtn.disabled = !canStartPractice();
    $('practiceModeNote').textContent = canStartPractice() ? '個人戦・CPU対戦で自由に練習' : 'いまは使えません';
  }
  if (!canStartPractice() && lobbyMode === 'practice') lobbyMode = null;

  // 最終試合後（postTournament）に戻ってきた場合は練習モードへ自動遷移
  // （ロビーに入り直すたびに一度だけ。手動で戻った後は再適用しない）
  if (postTournament && !lobbyMode && !modeAutoApplied && canStartPractice()) {
    lobbyMode = 'practice';
    modeAutoApplied = true;
  }
  // 大会モードを実際に開始できるのはサーバーPCだけ。それ以外の参加者も大会モードを
  // 選んで待機画面を見ることはできる（表示の切り替えのみ。開始操作はできない）。
  const canEvent = isServerPc;
  // 大会モードが実際に始まっている間（ラウンド間でホームに戻ってきた状態）は、
  // 誰であっても強制的に大会モード表示にする（モード選択に戻って抜けることはできない）。
  // ただしホスト（教卓PC）が退出していて進行できない間は強制せず、モード選択へ戻れる／退室できるようにする。
  const hostGone = !liveHostId;
  if (eventStarted && !hostGone) lobbyMode = 'event';

  if (modeSelect)      modeSelect.style.display      = !lobbyMode ? '' : 'none';
  // 練習ゲームは参加登録済みの誰でも難易度を選んで開始できる（先に押した人の設定が全員に適用される）
  if (practiceSection) practiceSection.style.display = lobbyMode === 'practice' ? '' : 'none';
  if (eventSection)      eventSection.style.display      = (canEvent  && lobbyMode === 'event') ? '' : 'none';
  if (eventGuestSection) eventGuestSection.style.display  = (!canEvent && lobbyMode === 'event') ? '' : 'none';
  const evBackBtn = $('lobbyEventBackBtn');
  if (evBackBtn) evBackBtn.style.display = (eventStarted && !hostGone) ? 'none' : '';
  const evGuestBackBtn = $('lobbyEventGuestBackBtn');
  if (evGuestBackBtn) evGuestBackBtn.style.display = (eventStarted && !hostGone) ? 'none' : '';

  if (startBtn) {
    startBtn.disabled = false;
    startBtn.textContent = 'ゲームスタート（全4試合：レベルA→B→C→D）';
  }
  if (waiting) waiting.style.display = 'none';

  renderLobbyEventSection();
}

// 大会モードの結果画面に出ている「🏠 ロビーに戻る」ボタン用。結果を見終わったら
// ホーム（本戦／敗者復活戦の選択、または表彰式案内）へ進む。ホスト・非ホスト共通。
function goToEventHub() {
  eventShowingHub = true;
  renderLobbyEventSection();
}

// 大会モードの画面（結果画面／ホーム画面＝lobbyEventSection・lobbyEventGuestSection）の
// 中身を、直近の event_stage_ready / event_round_finished のデータから描画する。
// 大会モード開始前・ラウンド間（結果画面→ホーム画面）・最終試合後のすべてでここから呼ばれる。
function renderLobbyEventSection() {
  const startBtn      = $('lobbyEventStartBtn');
  const resultBox      = $('lobbyEventResult');
  const resultTitle     = $('lobbyEventResultTitle');
  const resultTable     = $('lobbyEventResultTable');
  const hubLinks       = $('lobbyEventHubLinks');   // 大会設定・勝敗一覧リンク
  const hostControls   = $('lobbyEventHostControls');
  const mainBtn         = $('evMainBtn');
  const revivalBtn      = $('evRevivalBtn');
  const ceremonyBox    = $('lobbyEventCeremony');
  const ceremonyMsg     = $('lobbyEventCeremonyMsg');
  const guestMsg       = $('lobbyEventGuestMsg');

  syncWaiting();

  if (!eventStarted) {
    // 大会モード開始前：開始ボタン＋リンクのみ（結果・ホーム切り替えは対象外）
    if (startBtn)     startBtn.classList.remove('hidden');
    if (hubLinks)      hubLinks.style.display = '';
    if (resultBox)    resultBox.classList.add('hidden');
    if (hostControls) hostControls.classList.add('hidden');
    if (ceremonyBox)  ceremonyBox.classList.add('hidden');
    if (guestMsg) {
      guestMsg.classList.remove('hidden');
      guestMsg.textContent = 'ホストが大会モードを開始するまでお待ちください。';
    }
    return;
  }

  if (startBtn) startBtn.classList.add('hidden');

  const data = lastEventRoundResult;
  const ready = lastEventStageReady;
  const stageDone = ready && ready.stage === 'done';
  // 結果を見終わって「ロビーに戻る」を押すまでは、結果画面だけを表示する
  // （ホスト・非ホスト共通。大会設定リンクや次アクションはそのあとに出す）。
  const showResult = !!data && !eventShowingHub;
  const showHub     = !eventStarted || (eventShowingHub && !stageDone);

  // ── 直前の試合結果（ホスト・非ホスト共通）。タイトル・自分の結果・通過者と
  // 敗退者のランキング・ロビーに戻るボタンを表示する────────────────────
  if (data && resultBox) {
    const players = data.players || {};
    const row = (id, badgeText, badgeCls, rankClass) => ({ id, badgeText, badgeCls, rankClass });
    let rows = [];
    if (data.isFinal) {
      if (resultTitle) resultTitle.textContent = `🏆 本戦第${data.roundNumber}試合（最終）終了！`;
      rows = (data.finalRanking || []).map((id, i) =>
        row(id, i === 0 ? '優勝' : i === 1 ? '準優勝' : i === 2 ? '3位' : `${i + 1}位`,
          i < 3 ? 'promoted' : '', i === 0 ? 'final-top1' : i === 1 ? 'final-top2' : i === 2 ? 'final-top3' : ''));
    } else if (data.stage === 'main') {
      if (resultTitle) resultTitle.textContent = `本戦第${data.roundNumber}試合終了！`;
      rows = [
        ...(data.passers || []).map(id => row(id, '通過', 'adv')),
        ...(data.losers || []).map(id => row(id, '敗者復活戦へ', 'spec')),
      ];
    } else if (data.stage === 'revival') {
      if (resultTitle) resultTitle.textContent = `敗者復活戦第${data.roundNumber}試合終了！`;
      rows = [
        ...(data.revived || []).map(id => row(id, '復活！本戦へ', 'adv')),
        ...(data.stillOut || []).map(id => row(id, '敗退', 'elim')),
      ];
    }
    // rows は通過者→敗退者（または復活者→敗退者、最終試合は得点順）の順に並んでおり、
    // 各グループ内もサーバーが決めた順のまま届くので、そのまま順位を振れる（同点でも順位は分ける）。
    const rankEntries = rows.map(r => [r.id, players[r.id] || { score: 0 }]);
    const ranks = KRank.listRanks(rankEntries);
    const medal = ['🥇', '🥈', '🥉'];
    if (resultTable) {
      resultTable.innerHTML = rows.map((r, i) => {
        const p = players[r.id];
        const rankLabel = r.rankClass && i < 3 ? medal[i] : `${ranks[i]}位`;
        return `<div class="rr-row${r.id === myId ? ' me' : ''}${r.rankClass ? ' ' + r.rankClass : ''}">
          <span class="rr-rank">${rankLabel}</span>
          <span class="rr-name">${p ? escHtml(p.name) : r.id}${r.id === myId ? ' <small>(あなた)</small>' : ''}</span>
          <span class="rr-score">${p ? fmtPts(p.score) : ''}点</span>
          ${r.badgeCls ? `<span class="rr-badge ${r.badgeCls}">${escHtml(r.badgeText)}</span>` : ''}
        </div>`;
      }).join('');
    }
    // ── ランキング一覧とは独立して、自分の順位・点数・通過の有無だけを表示する欄 ──
    const meIdx = rows.findIndex(r => r.id === myId);
    const meBox     = $('lobbyEventMeSummary');
    const meRankEl  = $('lobbyEventMeRank');
    const meScoreEl = $('lobbyEventMeScore');
    const meBadgeEl = $('lobbyEventMeBadge');
    if (meBox) {
      meBox.classList.toggle('hidden', meIdx === -1);
      if (meIdx !== -1) {
        const r = rows[meIdx];
        const p = players[r.id];
        if (meRankEl)  meRankEl.innerHTML = `${ranks[meIdx]}位 <small>/ ${rows.length}人中</small>`;
        if (meScoreEl) meScoreEl.textContent = `${p ? fmtPts(p.score) : 0}点`;
        if (meBadgeEl) {
          meBadgeEl.textContent = r.badgeText;
          meBadgeEl.className = 'rr-badge' + (r.badgeCls ? ' ' + r.badgeCls : '');
        }
      }
    }
  }
  if (resultBox) resultBox.classList.toggle('hidden', !showResult);
  const leaveBtn = $('lobbyLeaveBtn');
  if (leaveBtn) leaveBtn.classList.remove('hidden');   // 退室するボタンは常に使えるようにする

  // ── 表彰式の案内（最終試合後、ホームに戻ったら表示。ホスト・非ホスト共通）────
  if (stageDone && data && data.ceremony && ceremonyBox && eventShowingHub) {
    ceremonyBox.classList.remove('hidden');
    // 全員の大会状態を戻すボタンは、教卓PC（進行役）だけに出す
    $('lobbyEventCeremonyBack').classList.toggle('hidden', !(myIsHost || isServerPc));
    if (ceremonyMsg) ceremonyMsg.textContent = `${data.ceremony.time}から表彰式を行います。${data.ceremony.location}に集合してください。`
      // 1行に収まるよう、はみ出す間は文字を小さくする
      ceremonyMsg.style.whiteSpace = 'nowrap';
      ceremonyMsg.style.fontSize = '1.05rem';
      for (let fs = 1.05; fs > 0.5 && ceremonyMsg.scrollWidth > ceremonyMsg.clientWidth + 1; fs -= 0.05) ceremonyMsg.style.fontSize = fs.toFixed(2) + 'rem';
  } else if (ceremonyBox) {
    ceremonyBox.classList.add('hidden');
  }

  // ── ホーム画面：大会設定・勝敗一覧リンク／次アクション（ホストのみ）────────
  if (hubLinks) hubLinks.style.display = showHub ? '' : 'none';
  if (isServerPc) {
    const showControls = showHub && !stageDone && ready;
    if (hostControls) hostControls.classList.toggle('hidden', !showControls);
    if (showControls) {
      if (mainBtn) {
        mainBtn.classList.toggle('hidden', !ready.mainReady);
        mainBtn.disabled = !ready.mainReady;
        const waiting = connectedCount(ready.mainPoolIds);
        mainBtn.textContent = `本戦 第${ready.nextMainRoundNumber}試合 を行う（対象:${waiting}/${ready.mainPoolSize}人）`;
      }
      if (revivalBtn) {
        revivalBtn.classList.toggle('hidden', !ready.revivalReady);
        revivalBtn.disabled = !ready.revivalReady;
        const waiting = connectedCount(ready.revivalCandidateIds);
        revivalBtn.textContent = `敗者復活戦 第${ready.nextRevivalRoundNumber}試合 を行う（対象:${waiting}/${ready.revivalPoolSize}人）`;
      }
    }
  } else {
    if (hostControls) hostControls.classList.add('hidden');
    // 非ホスト（待機中の参加者向けの案内。結果を見てホームに戻ったあとのみ）
    const showGuestMsg = showHub && !stageDone;
    if (guestMsg) {
      guestMsg.classList.toggle('hidden', !showGuestMsg);
      if (showGuestMsg && ready) {
        if ((ready.mainPoolIds || []).includes(myId)) {
          guestMsg.textContent = `あなたは本戦 第${ready.nextMainRoundNumber}試合 に参加してください。ホストが開始するまでお待ちください。`;
        } else if ((ready.revivalCandidateIds || []).includes(myId)) {
          guestMsg.textContent = 'あなたは敗者復活戦に参加してください。ホストが開始するまでお待ちください。';
        } else {
          guestMsg.textContent = '本日の対局への参加は以上です。お疲れ様でした！観戦画面で他の参加者を応援しましょう！';
        }
      }
    }
  }
}

// 大会モード開始前に「大会モード」を選んでいる間は、ロビーを待機画面（waiting.js）に切り替える。
// この画面を開いていること＝準備完了。サーバーの記録と違っていれば知らせる（再接続後もここで元に戻る）。
function syncWaiting() {
  const choseEvent = lobbyMode === 'event' && !eventStarted;
  // 参加者は「入場番号 → ヘッドフォン確認」の順に合格するまで待機画面（準備完了）に進めない。進行役とボットは対象外
  const isGuest = choseEvent && !isServerPc && !HOST_PARAM && !BOT_LINK;
  const needsEntry = isGuest && KEntry.isRequired();
  const needsCheck = isGuest && !needsEntry && KHeadphone.isRequired();
  const canShow = nameEntered && !$('oLobby').classList.contains('hidden');
  KEntry.sync(needsEntry && canShow);
  KHeadphone.sync(needsCheck && canShow);
  const waitingNow = choseEvent && !needsEntry && !needsCheck;
  const card = document.querySelector('#oLobby .ov-card');
  card.classList.toggle('waiting-mode', waitingNow);
  $('waitingView').classList.toggle('hidden', !waitingNow);
  if (waitingNow) KWaiting.render({ players: livePlayers, hostId: liveHostId, myId, isHost: isServerPc, entryRequired: KEntry.isEnabled() });
  const me = livePlayers[myId];
  const ready = waitingNow && !$('oLobby').classList.contains('hidden');
  if (!isServerPc && me && me.joined && !!me.eventReady !== ready) socket.emit('event_ready', ready);
}

// 対象者（本戦プール／敗者復活戦候補）のうち、今実際に接続している（CPUは常に・人は
// joined の）人数。ホストが「対象:接続中/対象全体」をひと目で確認できるようにする。
function connectedCount(ids) {
  return (ids || []).filter(id => livePlayers[id] && (livePlayers[id].isBot || livePlayers[id].joined)).length;
}

// 大会モードのラウンド間（ホーム）に戻る。サーバーの大会状態はそのまま維持したまま、
// 画面だけをロビー（lobbyEventSection / lobbyEventGuestSection）に切り替える。
// go_to_lobby（requestLobby）と違い、大会そのものを中断・リセットしない。
function showEventHome() {
  if (_ceremonyTimer) { clearTimeout(_ceremonyTimer); _ceremonyTimer = null; }
  _ceremonyCallback = null;
  stopAllAudio();
  gameStarted  = false;
  syncGrabAvailability();
  isAnnouncing = false;
  currentPhase = 'waiting';
  eventStarted = true;
  lobbyMode    = 'event';
  hideScorePanel();
  clearSpectatorChat();
  renderLobbyList(livePlayers || {});
  hide('oName'); hide('oGameOver'); hide('oRoundResult'); hide('oCeremony');
  show('oLobby');
  updateLobbyUI();
  updateHostNotice();
}

function updateHostNotice() {
  const notice = $('hostNotice');
  if (!notice) return;
  notice.classList.toggle('hidden', !(myIsHost && isEventMode && gameStarted) || isArranging);
  const amSpectating = (myIsSpectator || myIsRevivalSpectator || myIsGroupSpectator || myIsEventSpectator) && !myIsHost && gameStarted;
  const grid = $('grid');
  if (grid) {
    grid.classList.toggle('host-locked', myIsHost && isEventMode && gameStarted && !isArranging);
    // 観戦者も実際の盤面（今の試合の様子）を見られるようにする。盤面は隠さず、
    // コメント・リアクション用のパネルを重ねて表示する。
  }
  const specPanel = $('specPanel');
  if (specPanel) specPanel.classList.toggle('hidden', !amSpectating || isArranging);
  // 大会モードの観戦者の画面は、読み上げ中でもコメント・リアクションがすぐに流れる（競技者の画面は読み上げの後）
  KComments.setLive(!!(isEventMode && amSpectating));
  $('commentToggleBtn').classList.toggle('hidden', !(isEventMode && gameStarted && !myIsHost && !isServerPc));
  const debugBtn    = $('debugEndBtn');
  const debugCpuBtn = $('debugCpuBtn');
  // 練習モードは誰でも使える。大会モード中はサーバーPCだけ。
  const canDebug = isServerPc || !isEventMode;
  if (debugBtn)    debugBtn.style.display    = (canDebug && gameStarted) ? '' : 'none';
  if (debugCpuBtn) debugCpuBtn.style.display = (canDebug && gameStarted && !isArranging) ? '' : 'none';
  // ラウンドバッジ・観戦バッジ・盤面整理バッジ
  const rb = $('roundBadge');
  const sb = $('spectatorBadge');
  const ab = $('arrangeBadge');
  const groupTierName = groupTier === 'top' ? '上位' : groupTier === 'middle' ? '中位' : '下位';
  const roundLabel = isEventMode
    ? (eventStage === 'revival' ? `敗者復活戦 第${eventRoundNumber}試合`
       : eventIsFinalMainRound  ? `🏆 本戦 最終試合（第${eventRoundNumber}試合）`
       : eventStage === 'main'  ? `本戦 第${eventRoundNumber}試合`
       : (eventStageLabel || '大会モード'))
    : isGroupMatch
    ? `${groupTierName}グループ戦 R${groupRound}／${groupMaxRounds}${groupHumanCount > 0 ? ` (${groupHumanCount}人)` : ''}（通過${groupSurvivorCount}人）`
    : isRevivalMode
    ? `敗者復活戦 R${revivalRound}／${revivalMaxRounds}（通過${revivalRound >= revivalMaxRounds ? revivalCount : revivalSurvivorCount}人）`
    : `第${currentRound}試合`;
  if (rb) {
    rb.textContent = roundLabel;
    rb.classList.toggle('hidden', !gameStarted || isArranging);
  }
  if (ab) ab.classList.toggle('hidden', !isArranging);
  if (sb) sb.classList.toggle('hidden', !amSpectating);
  const rl = $('roundLabel');
  if (rl) rl.textContent = roundLabel;

  // 盤面整理タイム中はカード以外の情報を出さない（即終了デバッグボタンのみ残す）
  const chips       = $('chips');
  const readingWrap  = document.querySelector('.reading-wrap');
  const sideL = $('sideLeft');
  const sideR = $('sideRight');
  if (chips)       chips.classList.toggle('hidden', isArranging);
  // 盤面整理中も場所は残して見えなくする（display:none にすると盤面の幅が変わり、札の位置関係が崩れる）
  if (readingWrap) readingWrap.classList.toggle('ghost', isArranging);
  if (sideL) sideL.classList.toggle('ghost', isArranging);
  if (sideR) sideR.classList.toggle('ghost', isArranging);
  fitAll();
  refreshDebugButtons();
  // ホスト／観戦・盤面整理タイムの状態もここでまとめて変わるため、ホバー禁止マークも同期する
  syncGrabAvailability();
}

// デバッグ用：CPUに0〜600のランダムポイントを与える（ホストのみ）
function debugGiveCpuPoints() {
  if (!(isServerPc || !isEventMode) || !gameStarted) return;
  socket.emit('debug_cpu_points');
}

// canReadNext: サーバーが「読み上げ可能（waiting フェーズ）」と通知済みか
// isAnnouncing: 正解の上の句・下の句を TTS で読み上げている最中か
// → 両方揃った瞬間、ホスト端末が自動で次の札の読み上げをサーバーへ要求する
// （手動の「読み上げ」ボタンは、万一の取りこぼし時の保険として残す）。
let canReadNext    = false;
let isAnnouncing   = false;
let autoReadPending = false;

function updateReadBtnAvailability() {
  refreshReadBtn();
  maybeAutoReadNext();
}
function refreshReadBtn() {
  const btn = $('readBtn');
  if (btn) {
    // 練習モードは自動で次の札へ進むため、手動の読み上げボタンは表示しない。
    // 全員が仮想カーソルに切り替わるまで（準備待ち）と、テスト音声の間も表示しない
    const waitingStart = (readyState && readyState.active) || soundCheckPending || soundCheckRunning;
    const visible = myIsHost && canReadNext && isEventMode && !waitingStart;
    btn.classList.toggle('hidden', !visible);
    btn.disabled = isAnnouncing;
    btn.title = isAnnouncing ? '正解の読み上げ中はお待ちください' : '次の上の句を読み上げる';
  }
}

// 読み上げ可能になり、正解発表の音声も、DJ実況もすべて終わっていれば、
// ホストの操作を待たずに自動で次の札を読み上げる。「読み上げます」と
// DJ実況の声が重ならないよう、DJがまだキューに残っている／再生中の間は
// 自動読み上げを待たせる（DJ再生完了時に tryPlayDjQueue() から呼び直される）。
// read_next は waiting フェーズでのみ有効なため、二重に届いてもサーバー側で
// 無視される（安全策として autoReadPending でも連打を防ぐ）。
function maybeAutoReadNext() {
  refreshReadBtn();
  if (!myIsHost || !canReadNext || isAnnouncing || autoReadPending || soundCheckRunning) return;
  if (djSpeaking || djQueue.length) return;
  // 試合の最初の読み上げの前に、全員で1回だけテスト音声を流す（端末ごとの音のずれを聞いて確かめられる）
  if (soundCheckPending && !(readyState && readyState.active)) {   // 全員の準備待ち(ready_wait)が終わってから
    soundCheckPending = false;
    soundCheckRunning = true;
    refreshReadBtn();
    socket.emit('sound_check_start', { bot: !!BOT_LINK });
    clearTimeout(soundCheckTimer);
    soundCheckTimer = setTimeout(() => { if (soundCheckRunning) { soundCheckRunning = false; maybeAutoReadNext(); } }, 20000);   // 保険：テスト音声が始まらなくても止まらない
    return;
  }
  autoReadPending = true;
  socket.emit('read_next');
}

// ── 試合開始時のテスト音声 ──
// 「今からテスト音声を流します。」→ テスト音（3回のビープ）→「テスト音声は終了です。では、ゲームを始めます。」
// → 3秒後に最初の「マウスを定位置に戻します」へ。全員に同じ開始時刻(playAt)が配られ、端末の出力遅延も補正して鳴らす。
let soundCheckPending = false;   // 試合が始まるたびに true（最初の読み上げの前に1回だけ実施）
let soundCheckRunning = false;
let soundCheckTimer = null;
// サーバーが断った（全員の準備待ち中など）：次の機会（ready_release）にやり直す
socket.on('sound_check_denied', () => { clearTimeout(soundCheckTimer); soundCheckRunning = false; soundCheckPending = true; });
const SOUND_CHECK_TONE = { url: 'local:soundcheck-tone' };
function ensureSoundCheckTone() {
  if (Voice.has(SOUND_CHECK_TONE)) return;
  const ctx = getAudioCtx();
  const sr = ctx.sampleRate;
  const buf = ctx.createBuffer(1, Math.round(sr * 3), sr);
  const ch = buf.getChannelData(0);
  for (let b = 0; b < 3; b++) {            // 1秒ごとに0.25秒のビープ（1000Hz）を3回
    const start = Math.round(sr * b), len = Math.round(sr * 0.25);
    for (let i = 0; i < len; i++) {
      const env = Math.min(1, i / (sr * 0.01), (len - i) / (sr * 0.01));
      ch[start + i] = 0.35 * env * Math.sin(2 * Math.PI * 1000 * i / sr);
    }
  }
  Voice.put(Voice.urlOf(SOUND_CHECK_TONE), buf);
}
socket.on('sound_check', ({ playAt }) => {
  dropIdleWaiters('read');
  stopAllAudio();
  const gen = audioGeneration;
  setCurrentPhase('announcing');
  isAnnouncing = true;
  $('readingText').textContent = '🔊 テスト音声を再生中…';
  ensureSoundCheckTone();
  const items = [
    { ...VD.seg(VD.FIXED.testIntro), gapAfter: 500 },
    { ...SOUND_CHECK_TONE, gapAfter: 500 },
    VD.seg(VD.FIXED.testOutro),
  ];
  const done = () => {
    if (gen !== audioGeneration) return;
    isAnnouncing = false;
    markVoiceEnd();
    $('readingText').textContent = '— 準備中 —';
    if (myIsHost) { clearTimeout(soundCheckTimer); setTimeout(() => { soundCheckRunning = false; maybeAutoReadNext(); }, 3000); }   // 終了の案内から3秒後に開始
  };
  if (!playVoiceItems(items, playAt, gen, done)) done();
});

function showReadBtn() {
  canReadNext = true;
  autoReadPending = false;
  setCurrentPhase('waiting');
  if (myId !== null) myIsHost = (liveHostId === myId);
  updateReadBtnAvailability();
}

function hideReadBtn() {
  canReadNext = false;
  autoReadPending = false;
  updateReadBtnAvailability();
}

function readNext() {
  if (!myIsHost || isAnnouncing) return;
  if (djSpeaking || djQueue.length) return;   // DJ実況が終わるまで次の読み上げを待つ
  socket.emit('read_next');
}

// ── Name entry ────────────────────────────────────────────
// 展示用リンク（アドレスの最後に ?practice を付けたもの）では、名前だけ入力する。
// 学年・クラスは大会モードのハウス編成にだけ使うため、練習用リンクでは聞かない。
const PRACTICE_LINK = new URLSearchParams(location.search).has('practice');
(function applyPracticeLink() {
  if (!PRACTICE_LINK) return;
  const row = document.querySelector('.grade-class-row');
  if (row) row.style.display = 'none';
})();

// ── 負荷テスト専用画面（アドレスの最後に ?mode=test を付けたもの）──────
// このページ自身は参加者として参加せず、サーバー自身が仮想参加者(ボット)を
// 生成して負荷をかける様子を見る・操作するだけの画面に切り替える。
const LOADTEST_LINK = new URLSearchParams(location.search).get('mode') === 'test';
let ltRunning = false;
let ltIsHost  = false;   // join_load_test_monitorの応答で一度だけ届く（以降の定期配信には含まれない）
(function applyLoadTestLink() {
  if (!LOADTEST_LINK) return;
  hide('oName');
  show('oLoadTest');
  socket.on('connect', () => socket.emit('join_load_test_monitor'));
  socket.on('load_test_status', renderLoadTestStatus);
})();

// ── 実機ボット自動プレイ（アドレスの最後に ?bot=番号 を付けたもの）────────
// 実機（本番で使う実際のPC）を多数リモートで同時起動し、「ボットスタート」ボタンを
// 1回押すだけで、以降の「名前・学年・クラスの入力→練習モード開始→かるたを取る」
// という一連の動作を自動で行わせるためのモード。
//
// 進行役の報告（intro_started・yomi_finished・announce_finished）や次の読み上げの
// 自動開始(maybeAutoReadNext)は、既存の音声再生ロジック（armFlying・scheduleReadCard・
// card_taken/time_upのfinishAll）にそのまま任せる。ボット側で別タイマーを持たせると、
// 実際の音声（警告→読み上げます→上の句、そこまで→DJ→答え合わせ等）より早く・短く
// 次へ進めてしまい、本番と違うタイミングで音声が途中で打ち切られてしまうため
// （Voice.play の各区切りは setTimeout による実時間ベースなので、audioCtx が
// 自動再生ポリシーで suspended のままでも正しい間隔で進む。鳴る/鳴らないに
// かかわらず、タイミングは本番と揃う）。
// ボットがここで自動化するのは、あくまで「人が手で行うはずだった操作」
// （参加・練習モード開始・次の試合へ・札を取る）だけに留める。
//
// 40台すべてに全く同じ1つのURL（?bot、番号なし）を配るだけで使えるように、
// 番号を省略した場合はこのページ自身がランダムな番号を自動で生成する
// （?bot=5 のように明示すれば、その番号がそのまま使われる＝動作確認用）。
//
// ?bot=host は特別扱い：このPCだけ「ゲームスタート」を自動で押さず、通常のロビー
// 画面（#oLobby）をそのまま表示する。練習モードは参加済みの誰でも開始できる仕組み
// だが、40台が同時に自動参加する中で誰か1台がランダムなタイミングで開始してしまうと
// 全員揃う前に始まってしまうため、進行役を人間が明示的に選べるようにする。
const BOT_PARAM  = new URLSearchParams(location.search).get('bot');
const BOT_IS_HOST = BOT_PARAM === 'host';
const BOT_LINK = (() => {
  if (BOT_PARAM === null) return null;
  if (BOT_IS_HOST) return 'host';
  const n = +BOT_PARAM;
  if (Number.isInteger(n) && n > 0) return n;
  return 100 + Math.floor(Math.random() * 900);   // 番号未指定時：100〜999のランダムな番号
})();
// ブラウザの自動再生ポリシーは「ユーザー操作（本物のクリック・タップ等）を伴わずに
// 再生を始めた音」をミュートする。以前はページ読み込み後にsetTimeoutで自動的に
// 参加〜開始まで進めていたため、このボット自身の操作はユーザー操作とみなされず、
// 音声が鳴らなかった（鳴らなくても進行自体は崩れない設計だが、本番同様に音を鳴らしたい
// というご要望のため、本物のクリックを挟む構成に変更する）。
//
// さらに、クリック直後に鳴らす最初の音は、OS/オーディオデバイスが無音状態から
// 再生を始める際の立ち上がり（最初の一瞬だけ小さく、すぐに本来の音量に達する）の
// 影響を受けやすい。これを吸収するため、実際の読み上げを始める前に一瞬だけ
// 小さなダミー音（playWarmupBlip）を鳴らしてデバイスを「鳴らし始めた状態」にしてから、
// 本番の音声再生に進む。
function playWarmupBlip() {
  try {
    const ctx = getAudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.frequency.value = 1000;
    gain.gain.value = 0.015;   // 耳にほぼ聞こえない程度の小音量
    osc.connect(gain);
    gain.connect(ctx.destination);
    const t = ctx.currentTime;
    osc.start(t);
    osc.stop(t + 0.2);
  } catch (e) { /* 再生できなくても本編の進行には影響させない */ }
}

(function applyBotLink() {
  if (!BOT_LINK) return;
  const rand = (min, max) => min + Math.random() * (max - min);
  const pick = arr => arr[Math.floor(Math.random() * arr.length)];

  const botName = BOT_IS_HOST ? 'ホストPC' : '負荷PC' + String(BOT_LINK).padStart(2, '0');

  // 参加後は、通常のロビー（学年・クラス選択やCPU強さなど）ではなく、参加人数だけが
  // わかる専用の待機画面（#oBotWait。openLobby側でBOT_LINK時に出し分けている）を見せる。
  // ホストだけ実際に機能する「ゲームスタート」ボタンを表示する。
  $('botWaitRoleLabel').textContent = BOT_IS_HOST
    ? 'あなたはホストです。参加人数が揃ったら「ゲームスタート」を押してください。'
    : 'ホストが「ゲームスタート」を押すのをお待ちください。';
  if (BOT_IS_HOST) {
    $('botWaitStartBtn').classList.remove('hidden');
    $('botWaitStartBtn').addEventListener('click', () => {
      // 練習モード・CPUなしで開始する（実機だけで負荷をかけるテストのため、
      // CPUを混ぜない）。モード選択・CPU強さ選択の手順は省略する。
      $('botWaitStartBtn').disabled = true;
      socket.emit('start_game', { noCpu: true });
    });
  }

  // ユーザー操作（ボットスタートボタンのクリック）が起こるまで、参加操作は始めない。
  hide('oName');
  $('botIdLabel').textContent = botName;
  show('oBotStart');
  $('botStartBtn').addEventListener('click', () => {
    hide('oBotStart');
    // ① 参加：名前・学年・クラスを自動入力して送信する
    //    （ダミー音の再生はdoJoin()が担う。bot/通常参加の両方で共通化している）
    $('familyNameInput').value = botName;
    $('gradeSelect').value = pick(['1', '2', '3']);
    $('classSelect').value = pick(['ITエキスパート科', 'ITビジネス科']);
    doJoin();
    // ② 練習モード開始（人が「ゲームスタート」ボタンを押す操作の代わり）。
    //    ?bot=host のPCだけが、上で登録したボタンから明示的に開始する。
    //    それ以外の番号付きボットは参加して待つだけで、自分からは開始しない。
  });

  // ③ 盤面整理：スキップしない。本番と同じく、盤面整理の時間（MEMO_SECONDS）が経つまで待つ。
  //    以前は「自分の音声の先読みが終わり次第スキップ」させていたが、誰か1台がスキップすると
  //    全員分が進むため、先読みが終わっていない他の端末では1枚目の読み上げ音声が遅れて
  //    ずれていた（本番では盤面整理の間に全端末が先読みを終えている）。

  // ④ 仮想カーソル(Pointer Lock)の準備待ち（人が仮想カーソルに移る操作の代わり）。
  //    Pointer Lockは自動再生と同様に人の操作なしでは有効化できない可能性があるため、
  //    KCursorの実際の状態を待たず、準備完了を直接サーバーへ伝える。
  socket.on('ready_wait', () => socket.emit('cursor_ready'));

  // ⑤ 札を取る（人がクリックする操作の代わり）。本番と同じく、読み上げ中にランダムな
  //    タイミング・精度で「正しい札だと思ってクリックする」動作を模擬する。
  // サーバーは「読み上げます」の発声が始まる前のクリックを無視する（grab_too_early）。
  // read_card 受信の0.3〜3秒後では発声開始（約4.7秒後）より前になり、全クリックが弾かれて
  // 誰も札を取れなかったため、発声が始まった（introStarted）時点を起点にランダムに待つ。
  let botReadSeq = 0;
  // クリック方式：ホストPC(?bot=host)の通信診断パネルで切り替える（ランダム／同時）
  let botClick = { mode: 'random', delayMs: 1500, spreadMs: 50 };
  const clickModeEl = $('botClickMode'), clickDelayEl = $('botClickDelay'), clickSpreadEl = $('botClickSpread');
  socket.on('bot_click', c => {
    botClick = c;
    clickModeEl.value = c.mode; clickDelayEl.value = c.delayMs; clickSpreadEl.value = c.spreadMs;
    $('botClickSyncOpts').classList.toggle('hidden', c.mode !== 'sync');
  });
  if (BOT_IS_HOST) {
    show('botClickCtl');
    const sendClick = () => socket.emit('set_bot_click', { mode: clickModeEl.value, delayMs: +clickDelayEl.value, spreadMs: +clickSpreadEl.value });
    [clickModeEl, clickDelayEl, clickSpreadEl].forEach(el => el.addEventListener('change', sendClick));
  }
  const botOnRead = (d, isDecoy) => {
    const seq = ++botReadSeq;
    const sync = botClick.mode === 'sync';
    if (!sync && Math.random() >= 0.6) return;   // 同時モードは全員がクリックする
    const clickWait = sync ? botClick.delayMs + rand(0, botClick.spreadMs) : rand(300, 3000);
    const cardId = isDecoy ? d.id : d.card.id;
    // 通常のread_card処理（introStarted=false）が先に走るよう、1tick後から発声開始を待つ
    setTimeout(() => {
      const startedAt = hiResNow();
      const iv = setInterval(() => {
        if (seq !== botReadSeq || hiResNow() - startedAt > 20000) { clearInterval(iv); return; }
        if (!introStarted) return;
        clearInterval(iv);
        setTimeout(() => {
          if (seq !== botReadSeq) return;
          socket.emit('grab_card', { cardId, t: hiResNow() + serverOffset, offsetMm: rand(0, 20), distMm: rand(10, 290) });
        }, clickWait);
      }, 30);
    }, 0);
  };
  socket.on('read_card', d => botOnRead(d, false));
  socket.on('decoy_read', d => botOnRead(d, true));

  // ⑥ 次の試合へ（人が結果画面で「次の試合へ」ボタンを押す操作の代わり）。
  socket.on('round_finished', () => {
    if (!myIsHost) return;
    setTimeout(() => socket.emit('start_next_round'), rand(1000, 3000));
  });

  // ⑦ 通信・スペック診断：数秒おきに自己申告し、全ボット分の一覧をリアルタイムで
  //    受け取って画面右下のパネルに表示する（どのPCの通信が詰まっているか、
  //    40台のどの画面からでもその場で確認できるようにするため）。
  let botReconnects = 0;
  socket.io.on('reconnect', () => { botReconnects++; });
  function sendBotMetrics() {
    socket.emit('bot_metrics', {
      rttMs:         lastRttMs,
      transport:     socket.io.engine && socket.io.engine.transport ? socket.io.engine.transport.name : null,
      reconnects:    botReconnects,
      hwConcurrency: navigator.hardwareConcurrency || null,
      deviceMemory:  navigator.deviceMemory || null,
      ua:            navigator.userAgent,
      audioAvgMs:    Voice.avgFetchTime(),
    });
  }
  setInterval(sendBotMetrics, 4000);
  setTimeout(sendBotMetrics, 1000);
  socket.on('bot_metrics_broadcast', renderBotMetricsPanel);
  show('botMetricsPanel');
  $('bmpHeader').addEventListener('click', () => {
    $('bmpBody').classList.toggle('collapsed');
    $('bmpToggle').textContent = $('bmpBody').classList.contains('collapsed') ? '▼' : '▲';
  });
})();

// 通信・スペック診断パネルの描画（往復時間が悪い順。1行=1台）。
function renderBotMetricsPanel(list) {
  const panel = $('botMetricsPanel');
  if (!panel || panel.classList.contains('hidden')) return;
  const worst = list.length ? list[0].rttMs : null;
  $('bmpSummary').textContent = `${list.length}台` + (worst !== null ? `／最大往復 ${worst}ms` : '');
  $('bmpTbody').innerHTML = list.map(e => {
    const bad  = (e.rttMs !== null && e.rttMs > 300) || e.transport === 'polling' || e.reconnects > 0;
    const warn = !bad && e.rttMs !== null && e.rttMs > 120;
    const cls  = bad ? 'bmp-bad' : warn ? 'bmp-warn' : '';
    const name = escHtml(e.name || e.id.slice(0, 6));
    const rtt  = e.rttMs === null ? '―' : e.rttMs + 'ms';
    const tr   = e.transport || '―';
    const rc   = e.reconnects || 0;
    const cpu  = e.hwConcurrency ?? '―';
    const mem  = e.deviceMemory ? e.deviceMemory + 'GB' : '―';
    const aud  = e.audioAvgMs === null ? '―' : e.audioAvgMs + 'ms';
    return `<tr class="${cls}"><td>${name}</td><td>${rtt}</td><td>${tr}</td><td>${rc}</td><td>${cpu}</td><td>${mem}</td><td>${aud}</td></tr>`;
  }).join('');
}

function fmtElapsed(ms) {
  const s = Math.floor((ms || 0) / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
function renderLoadTestStatus(st) {
  if (typeof st.isHost === 'boolean') ltIsHost = st.isHost;
  ltRunning = !!st.running;
  $('ltNotHost').classList.toggle('hidden', ltIsHost);
  $('ltControls').classList.toggle('hidden', !ltIsHost);
  $('ltBusy').classList.toggle('hidden', !st.lobbyBusy || ltRunning);
  $('ltStartBtn').classList.toggle('hidden', ltRunning);
  $('ltStartBtn').disabled = !!st.lobbyBusy;
  $('ltStopBtn').classList.toggle('hidden', !ltRunning);
  show('ltStatus');   // 状態欄（実行中/停止中）は常に見せておく
  $('ltRunning').textContent = ltRunning ? '実行中' : '停止中';
  if (!ltRunning) return;
  $('ltConnected').textContent = `${st.connected} / ${st.botCount}`;
  $('ltElapsed').textContent = fmtElapsed(st.elapsedMs);
  $('ltPing').textContent = (st.avgPingMs == null) ? '計測中…' : `${st.avgPingMs}ms / ${st.maxPingMs}ms`;
  $('ltCpu').textContent = (st.cpuPercent == null) ? '—' : `${st.cpuPercent}%`;
  $('ltMem').textContent = (st.rssMb == null) ? '—' : `${st.rssMb}MB`;
  $('ltClients').textContent = (st.clientsCount == null) ? '—' : st.clientsCount;
  $('ltErrors').textContent = st.errors ?? 0;
}
function startLoadTestUI() {
  const botCount = Math.max(1, Math.min(300, +$('ltBotCount').value || 100));
  const durationMinutes = Math.max(1, Math.min(60, +$('ltDuration').value || 5));
  socket.emit('start_load_test', { botCount, durationMinutes });
}
function stopLoadTestUI() {
  socket.emit('stop_load_test');
}

let lastJoinPayload = null;
let initCount = 0;   // 再接続のたびに init が届く（2回目以降＝再接続）

// ── 名前（名字・名前）の入力チェック ───────────────────────
// 参加者はひらがな（と長音「ー」）だけ。進行役（?host）と実機ボットは名前を自動で入れるので対象外。
const NAME_FIELD_IDS = ['familyNameInput', 'givenNameInput'];
const HIRAGANA_ONLY = /^[ぁ-ゖー]+$/;
const needsHiraganaName = () => !HOST_PARAM && !BOT_LINK;
// ひらがな以外が入っている欄を赤くして警告を出し、その欄の一覧を返す。空欄はここでは警告しない
function checkNameFields() {
  const bad = NAME_FIELD_IDS.map(id => $(id)).filter(el => {
    const value = el.value.trim();
    const invalid = needsHiraganaName() && value !== '' && !HIRAGANA_ONLY.test(value);
    el.classList.toggle('invalid', invalid);
    el.setAttribute('aria-invalid', String(invalid));
    return invalid;
  });
  $('nameError').classList.toggle('hidden', !bad.length);
  return bad;
}

function doJoin() {
  const parts = NAME_FIELD_IDS.map(id => $(id).value.trim());
  const bad = checkNameFields();
  if (bad.length) { bad[0].focus(); return; }
  if (needsHiraganaName()) {
    const empty = parts.findIndex(v => !v);
    if (empty >= 0) { $(NAME_FIELD_IDS[empty]).focus(); return; }
  }
  const name = parts.filter(Boolean).join(' ');
  if (!name) return;
  const gradeSel  = $('gradeSelect');
  const classSel  = $('classSelect');
  const grade  = (!PRACTICE_LINK && !HOST_PARAM && gradeSel)  ? gradeSel.value  : null;
  const className = (!PRACTICE_LINK && !HOST_PARAM && classSel) ? classSel.value : null;
  unlockTts();
  getAudioCtx();
  playWarmupBlip();   // 参加操作（＝本物のクリック）直後に一瞬だけ鳴らし、本編の音声が
                       // 立ち上がり時のフェードを受けずに最初から本来の音量で鳴るようにする
  lastJoinPayload = { name, grade, className, token: PLAYER_TOKEN, device: deviceFeatures() };   // 通信が切れて再接続したとき、同じ内容で参加し直す
  socket.emit('set_name', lastJoinPayload);
  hide('oName');
  nameEntered = true;
  if (liveData) applyInit(liveData);
}

NAME_FIELD_IDS.forEach((id, i) => {
  const el = document.getElementById(id);
  // 日本語入力の変換中は判定しない（確定した時点で判定する）
  el.addEventListener('input', e => { if (!e.isComposing) checkNameFields(); });
  el.addEventListener('compositionend', checkNameFields);
  el.addEventListener('keydown', e => {
    if (e.key !== 'Enter' || e.isComposing) return;   // 変換を確定する Enter では進まない
    const next = NAME_FIELD_IDS[i + 1];
    if (next && !document.getElementById(next).value.trim()) document.getElementById(next).focus();
    else doJoin();
  });
});

// ?host を付けて開いたPC（進行役）は、学年・クラスはもちろん名前の入力も不要にする
// （進行役は大会モードで札を取らず、学年・クラスを使わないため）。
// 名前欄は固定で「ホスト」として自動的に参加する。
(function applyHostAutoJoin() {
  if (!HOST_PARAM || BOT_LINK) return;
  document.addEventListener('DOMContentLoaded', () => {
    $('familyNameInput').value = 'ホスト';
    doJoin();
  });
})();

// ── Apply init state ──────────────────────────────────────
function applyInit(d) {
  myIsHost = (d.hostId === myId);

  // トーナメント状態を同期
  if (d.round)              currentRound  = d.round;
  if (d.maxRounds)          maxRounds     = d.maxRounds;
  if (d.survivorCount)      survivorCount = d.survivorCount;
  if (d.revivalCount)       revivalCount  = d.revivalCount;
  if (d.totalCards)         liveTotalCards = d.totalCards;
  if (d.isRevival !== undefined) isRevivalMode = d.isRevival;
  if (d.isGroupMatch !== undefined) isGroupMatch = d.isGroupMatch;
  if (d.groupTier)          groupTier    = d.groupTier;
  if (d.humanGroups)        humanGroups  = d.humanGroups;
  if (d.groupParticipantIds) groupParticipantIds = new Set(d.groupParticipantIds);
  if (d.postTournament !== undefined) postTournament = d.postTournament;
  if (d.bottomGroupWinners !== undefined) bottomGroupWinners = d.bottomGroupWinners;
  if (d.middleGroupWinners !== undefined) middleGroupWinners = d.middleGroupWinners;
  if (d.eliminatedPlayers) {
    liveEliminatedIds = new Set(d.eliminatedPlayers);
    // 練習モードでは敗退しても観戦モードにはしない（大会モードのみ観戦扱い）
    myIsSpectator = liveEliminatedIds.has(myId) && d.isEvent;
  }
  if (d.revivalRound !== undefined)        revivalRound         = d.revivalRound;
  if (d.revivalMaxRounds !== undefined)    revivalMaxRounds     = d.revivalMaxRounds;
  if (d.revivalSurvivorCount !== undefined) revivalSurvivorCount = d.revivalSurvivorCount;
  if (d.revivalEliminated)                 revivalEliminatedIds = new Set(d.revivalEliminated);
  if (d.groupRound !== undefined)          groupRound           = d.groupRound;
  if (d.groupMaxRounds !== undefined)      groupMaxRounds       = d.groupMaxRounds;
  if (d.groupSurvivorCount !== undefined)  groupSurvivorCount   = d.groupSurvivorCount;
  if (d.groupEliminated)                   groupEliminatedIds   = new Set(d.groupEliminated);
  if (d.houses !== undefined)              currentHouses        = d.houses;
  if (d.isEvent !== undefined)             isEventMode          = d.isEvent;
  if (d.eventStage !== undefined)          eventStage           = d.eventStage;
  if (d.eventStageLabel !== undefined)     eventStageLabel      = d.eventStageLabel;
  if (d.eventRoundNumber !== undefined)    eventRoundNumber     = d.eventRoundNumber;
  if (d.eventIsFinalMainRound !== undefined) eventIsFinalMainRound = d.eventIsFinalMainRound;
  if (d.eventPassCount !== undefined)      eventPassCount       = d.eventPassCount;
  if (d.eventParticipantIds)               eventParticipantIds  = new Set(d.eventParticipantIds);
  if (d.eventGamesPlayed)                  eventGamesPlayed     = d.eventGamesPlayed;
  if (d.isEvent) eventStarted = true;

  // 復活戦中なら本戦勝者は観戦扱い（復活戦で脱落済みも観戦）。練習モードでは観戦にしない。
  myIsRevivalSpectator = d.isRevival && (!liveEliminatedIds.has(myId) || revivalEliminatedIds.has(myId)) && !myIsHost && d.isEvent;
  // グループ戦中ならグループ外または脱落済みは観戦。練習モードでは観戦にしない。
  myIsGroupSpectator   = d.isGroupMatch && !myIsHost && (!groupParticipantIds.has(myId) || groupEliminatedIds.has(myId)) && d.isEvent;
  // 大会モード中は現在のステージの参加者以外は観戦
  myIsEventSpectator   = isEventMode && !myIsHost && !eventParticipantIds.has(myId);

  updateChips(d.players);

  if (d.phase === 'lobby') {
    // 通信が切れて再接続したときは、待機画面にいた人を待機画面に戻す（準備完了が取り消されないように）
    const wasWaiting = initCount > 1 && lobbyMode === 'event';
    openLobby(d.players);
    if (wasWaiting) chooseLobbyMode('event');
  } else if (d.phase === 'memorizing') {
    openArrangeScreen(d.cardOrder, d.cards, d.endsAt, d.players, d.round, d.layout);
  } else if (['waiting', 'reading', 'decoy', 'announcing'].includes(d.phase)) {
    gameStarted = true;
    isArranging = false;
    stopArrangeCountdown();
    hide('oLobby'); hide('oBotWait'); hide('oGameOver'); hide('oRoundResult');
    renderGrid(d.cardOrder, new Set(d.remaining), 'play');
    renderTop3(d.players);
    isAnnouncing = false;
    if (d.phase === 'waiting') {
      $('readingText').textContent = '— 準備中 —';
      showReadBtn();
    } else {
      introStarted = true;   // 途中参加：発声の開始は分からないので、取れる状態から始める
      setCurrentPhase((d.phase === 'reading' || d.phase === 'decoy') ? d.phase : 'announcing');
      if (d.phase === 'reading' || d.phase === 'decoy') {
        $('readingText').textContent = '📢 読み上げ中...';
      } else {
        $('readingText').textContent = d.currentCard ? d.currentCard.yomi : '—';
      }
      hideReadBtn();
    }
    startTimer();
    updateHostNotice();
  } else if (d.phase === 'round_finished' && d.isEvent) {
    // 大会モードのラウンド間に接続・再接続：ホーム画面を出す。結果・次アクションの
    // 詳細はこの直後にサーバーから個別に届く event_stage_ready / event_round_finished で埋まる。
    showEventHome();
  } else if (d.phase === 'round_finished' && d.lastRoundResult) {
    const r = d.lastRoundResult;
    if (r.humanGroups) humanGroups = r.humanGroups;
    showRoundResult(r.round, r.players, r.survivorIds, r.eliminatedIds, r.survivorCount, r.isFinal, r.isRevival, r.isGroupMatch, r.groupTier, r.isRevivalIntermediate, r.revivalRound, r.revivalMaxRounds, r.isGroupMatchIntermediate, r.groupRound, r.groupMaxRounds);
  } else if (d.phase === 'finished') {
    showGameOver(d.players);
  }
}

// ── Lobby ─────────────────────────────────────────────────
function openLobby(players) {
  // 式典が進行中の場合は途中でキャンセルする
  if (_ceremonyTimer) { clearTimeout(_ceremonyTimer); _ceremonyTimer = null; }
  _ceremonyCallback = null;

  stopAllAudio();
  KGimmick.end();
  gameStarted          = false;
  syncGrabAvailability();
  isAnnouncing         = false;
  canReadNext          = false;
  currentPhase         = 'waiting';
  currentRound         = 1;
  myIsSpectator        = false;
  myIsRevivalSpectator = false;
  isRevivalMode        = false;
  revivalSelectedIds   = new Set();
  revivalRound         = 1;
  revivalMaxRounds     = 3;
  revivalSurvivorCount = 3;
  revivalEliminatedIds = new Set();
  isGroupMatch         = false;
  groupTier            = null;
  // humanGroups / postTournament / bottomGroupWinners / middleGroupWinners は
  // back_to_lobby / applyInit で設定されるため openLobby ではリセットしない
  myIsGroupSpectator   = false;
  groupParticipantIds  = new Set();
  groupRound           = 1;
  groupMaxRounds       = 3;
  groupSurvivorCount   = 3;
  groupEliminatedIds   = new Set();
  groupHumanCount      = 0;
  liveEliminatedIds    = new Set();
  liveTotalCards       = 10;
  isEventMode          = false;
  eventStage           = null;
  eventRoundNumber     = 0;
  eventIsFinalMainRound = false;
  eventPassCount       = null;
  eventParticipantIds  = new Set();
  myIsEventSpectator   = false;
  eventStarted         = false;
  eventShowingHub      = false;
  lastEventStageReady  = null;
  lastEventRoundResult = null;
  lobbyMode            = null;
  modeAutoApplied      = false;
  hideScorePanel();
  clearSpectatorChat();
  renderLobbyList(players);
  hide('oName'); hide('oGameOver'); hide('oRoundResult'); hide('oCeremony');
  // ?bot=N / ?bot=host は、学年・クラス選択やCPU強さなど通常のロビーUIを見せず、
  // 参加人数だけがわかる専用の待機画面を表示する（ホストだけ実際の開始ボタンあり）。
  if (BOT_LINK) {
    hide('oLobby');
    show('oBotWait');
    return;
  }
  show('oLobby');
  updateLobbyUI();
  updateHostNotice();
}

// ロビーには参加者の一覧を出さない。実機ボットの待機画面の参加人数だけを更新する
function renderLobbyList(players) {
  if ($('botWaitCount')) $('botWaitCount').textContent = Object.values(players).filter(p => !p.isBot && p.joined).length;
}

function requestLobby() { socket.emit('go_to_lobby'); }

function leaveLobby() {
  if (!confirm('退室しますか？')) return;
  socket.disconnect();
  location.reload();
}

// ── 盤面整理タイム（対局画面そのものの上で行う）─────────────
// 別画面には遷移せず、対局と同じ #grid の上でカードを散らして表示する。
// 上半分（相手側・固定）は自分から見て逆さま、下半分（自分側）だけ
// ドラッグで自由に動かせる、実際の競技かるたのレイアウトを再現する。
// 決めた位置・向き（cardLayout）が、そのまま本番の対局画面に引き継がれる。
let arrangeInterval = null;
let cardLayout = {};   // id → { x, y, rot, zone: 'top'|'bottom' }（x,y は盤面の論理px・札の中心。試合ごとにリセット）
let cardSizes  = {};   // id → { w, h }（札の論理サイズ。用語の長さに合わせて横幅が変わる）

// 盤面は論理サイズ 1280×880 で作り、画面に収まるよう拡大縮小して表示する。
// 盤面整理タイムと対局で同じ論理サイズなので、画面の大きさや左右パネルの有無で札が重なることはない。
// BOARD_W / BOARD_H / HOME は server.js と一致させること（距離ポイントの計算に使う）。
const BOARD_W = 1280;
const BOARD_H = 880;
const HOME    = { x: BOARD_W / 2, y: BOARD_H - 46, r: 38 };   // マウスの定位置（盤面の下端中央）
const BOARD_FAR = Math.hypot(Math.max(HOME.x, BOARD_W - HOME.x), HOME.y);   // 定位置から一番遠い角までの距離(px)
const CARD_W = 180, CARD_H = 100;                                          // 札の大きさ(px)
// 長さの表示と判定は mm。画面の札(横180px)を実物の取り札(横 CARD_REAL_W_MM mm)に見立てた縮尺
// （キャリブレーション）で px から換算する。server.js と同じ式。
const CARD_REAL_W_MM = window.GAME_CONFIG.CARD_REAL_W_MM;
const MM_PER_PX   = CARD_REAL_W_MM / CARD_W;
const BOARD_FAR_MM = BOARD_FAR * MM_PER_PX;
const ACC_FULL_MM = Math.hypot(CARD_W / 2, CARD_H / 2) * MM_PER_PX;       // 札の中心から角まで。これ以上ズレると精度0点
let boardScale = 1;

function fitBoard() {
  const wrap = $('boardWrap'), grid = $('grid');
  if (!wrap || !grid) return;
  const w = wrap.clientWidth, h = wrap.clientHeight;
  if (!w || !h) return;
  boardScale = Math.max(0.25, Math.min(w / BOARD_W, h / BOARD_H, 1.3));
  grid.style.transform = `translate(-50%, -50%) scale(${boardScale})`;
}
function syncHeaderHeight() {
  const hd = document.querySelector('.header');
  if (hd) document.documentElement.style.setProperty('--hdr', hd.offsetHeight + 'px');
}
function fitAll() { syncHeaderHeight(); fitBoard(); fitAllCards(); }
window.addEventListener('resize', fitAll);
window.addEventListener('DOMContentLoaded', () => {
  fitAll();
  const wrap = document.getElementById('boardWrap');
  if (wrap && window.ResizeObserver) new ResizeObserver(fitBoard).observe(wrap);
});

// 札の論理サイズ。どの札も 180×100px で固定（長い用語は文字のほうを scaleX で縮める）。
function measureCardSizes(ids) {
  const sizes = {};
  ids.forEach(id => { sizes[id] = { w: CARD_W, h: CARD_H }; });
  return sizes;
}

// 札の文字を入れる。枠(幅 − 左右の余白0.5rem)に収まらない長さのときは scaleX で横に縮める。
function setCardText(el, text) {
  let t = el.querySelector('.card-text');
  if (!t) { el.textContent = ''; t = document.createElement('span'); t.className = 'card-text'; el.appendChild(t); }
  t.textContent = text;
  fitCardText(el);
}
function fitCardText(el) {
  const t = el.querySelector('.card-text');
  if (!t) return;
  t.style.transform = '';
  const cs = getComputedStyle(el);
  const inner = el.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
  const w = t.offsetWidth;
  if (inner > 0 && w > inner) t.style.transform = `scaleX(${(inner / w).toFixed(4)})`;
}
function fitAllCards() { document.querySelectorAll('#grid .card').forEach(fitCardText); }

// 回転した札の多角形（中心 cx,cy・幅 w・高さ h・角度 deg）
function cardPolygon(cx, cy, w, h, deg) {
  const a = deg * Math.PI / 180, c = Math.cos(a), sn = Math.sin(a), hw = w / 2, hh = h / 2;
  return [[-hw, -hh], [hw, -hh], [hw, hh], [-hw, hh]].map(([x, y]) => [cx + x * c - y * sn, cy + x * sn + y * c]);
}
// 2つの凸多角形が重なっているか（分離軸判定）
function polysOverlap(A, B) {
  for (const P of [A, B]) {
    for (let i = 0; i < P.length; i++) {
      const p1 = P[i], p2 = P[(i + 1) % P.length];
      const nx = p1[1] - p2[1], ny = p2[0] - p1[0];
      let minA = Infinity, maxA = -Infinity, minB = Infinity, maxB = -Infinity;
      for (const q of A) { const d = q[0] * nx + q[1] * ny; if (d < minA) minA = d; if (d > maxA) maxA = d; }
      for (const q of B) { const d = q[0] * nx + q[1] * ny; if (d < minB) minB = d; if (d > maxB) maxB = d; }
      if (maxA < minB || maxB < minA) return false;
    }
  }
  return true;
}
// 整理タイムで札を置くときの重なり判定の余裕(px)。負の値＝札どうしが少し(5px)食い込んでも置ける。
// ぴったり真横に並べたい、という使い方でも弾かれないようにするためのゆるさ。
const DROP_MARGIN = -5;
// 定位置の円の周り（札を置かない範囲）
const HOME_KEEPOUT = cardPolygon(HOME.x, HOME.y, HOME.r * 2 + 56, HOME.r * 2 + 56, 0);
const HOME_KEEPOUT_SOFT = cardPolygon(HOME.x, HOME.y, HOME.r * 2 - 10, HOME.r * 2 - 10, 0);   // ドラッグ時：円の少し内側まで許す

// id の札を (x,y,rot) に置くと、他の札や定位置の円と重なるか
function overlapsOthers(id, x, y, rot, margin) {
  const sz = cardSizes[id];
  if (!sz) return false;
  const mine = cardPolygon(x, y, sz.w + margin * 2, sz.h + margin * 2, rot);
  if (polysOverlap(mine, margin < 0 ? HOME_KEEPOUT_SOFT : HOME_KEEPOUT)) return true;
  return Object.keys(cardLayout).some(oid => {
    if (+oid === +id) return false;
    const el = $(`card-${oid}`);
    if (el && el.classList.contains('removed')) return false;
    const o = cardLayout[oid], osz = cardSizes[oid];
    if (!o || !osz) return false;
    return polysOverlap(mine, cardPolygon(o.x, o.y, osz.w + margin * 2, osz.h + margin * 2, o.rot));
  });
}

// 盤面の配置。サーバーが試合ごとに1つ作って全員に配るので、通常はここでは作らない（保険）。
function generateCardLayout(cardOrder) {
  cardSizes  = measureCardSizes(cardOrder);
  cardLayout = KLayout.generateLayout(cardOrder);
}

// サーバーから届いた配置を画面に反映する（全員同じ配置）
function setServerLayout(layout, cardOrder) {
  const clean = {};
  cardOrder.forEach(id => { if (layout && layout[id]) clean[id] = { ...layout[id] }; });
  if (Object.keys(clean).length !== cardOrder.length) return false;
  cardSizes  = measureCardSizes(cardOrder);
  cardLayout = clean;
  return true;
}

// 配置を、今画面にある札の位置に反映する（教卓PCが並べ替えたとき、他のPCの表示を合わせる）
function applyLayoutToDom() {
  document.querySelectorAll('#grid .card').forEach(el => {
    const id = +el.dataset.id, lay = cardLayout[id];
    if (!lay) return;
    el.style.left = lay.x + 'px';
    el.style.top = lay.y + 'px';
    el.style.transform = `rotate(${lay.rot}deg)`;
  });
}

// 現在の cardOrder に対応する配置が無ければ新規生成する（未整理での参加・ホストなど）
function ensureCardLayout(cardOrder) {
  const ok = cardOrder.length > 0 && cardOrder.every(id => cardLayout[id] && cardSizes[id]);
  if (!ok) generateCardLayout(cardOrder);
}

function openArrangeScreen(cardOrder, cards, endsAt, players, round, layout) {
  resetReadyState();
  setGrabLocked(false);
  myClickedThisRead = false;
  if (round) currentRound = round;
  gameStarted  = true;
  isArranging  = true;
  hide('oLobby'); hide('oBotWait'); hide('oName'); hide('oGameOver'); hide('oRoundResult');
  updateChips(players);
  const ids = cardOrder && cardOrder.length ? cardOrder : cards.map(k => k.id);
  if (!(layout && setServerLayout(layout, ids))) generateCardLayout(ids);
  renderGrid(ids, null, 'arrange');
  startArrangeCountdown(endsAt);
  updateHostNotice();
}

function startArrangeCountdown(endsAt) {
  if (arrangeInterval) clearInterval(arrangeInterval);
  const tick = () => {
    const secs = Math.max(0, Math.ceil((endsAt - Date.now()) / 1000));
    const el = $('arrangeTimer');
    if (el) el.textContent = fmtTime(secs);
  };
  tick();
  arrangeInterval = setInterval(tick, 500);
}

function stopArrangeCountdown() {
  if (arrangeInterval) { clearInterval(arrangeInterval); arrangeInterval = null; }
}

function skipMemorize() { socket.emit('skip_memorize'); }

// ヘッダーの「即終了（デバッグ）」は、盤面整理タイム中はスキップ、
// 対局中は即試合終了として働く単一のデバッグボタン。
function debugSmartSkip() {
  if (!(isServerPc || !isEventMode)) return;
  if (isArranging) {
    if (!isEventMode && !voiceReadyForSkip()) return;   // 準備中は反応しない（ボタンも薄く表示している）
    skipMemorize();
    return;
  }
  if (!gameStarted) return;
  socket.emit('debug_end_game');
}

// 下半分のカードをマウスドラッグで自由に動かせるようにする。
// 離した瞬間、正面向き（0度）に整える。他の札や定位置の円に重なる場所には置けず、元の位置に戻る。
function attachFreeDrag(el, id) {
  el.addEventListener('mousedown', e => {
    if (e.button !== 0) return;
    e.preventDefault();
    const gridEl = $('grid');
    const lay = cardLayout[id];
    const start = { x: lay.x, y: lay.y, rot: lay.rot };
    const { w, h } = cardSizes[id];
    el.classList.add('dragging');
    let moved = false;
    const onMove = mv => {
      moved = true;
      const rect = gridEl.getBoundingClientRect();
      let x = (mv.clientX - rect.left) / boardScale;
      let y = (mv.clientY - rect.top) / boardScale;
      x = Math.min(BOARD_W - w / 2 - 8, Math.max(w / 2 + 8, x));
      y = Math.min(BOARD_H - h / 2 - 8, Math.max(BOARD_H / 2 + h / 2 + 8, y));   // 自分側(下半分)にクランプ
      lay.x = x; lay.y = y; lay.rot = 0;
      el.style.left = x + 'px';
      el.style.top  = y + 'px';
      el.style.transform = 'rotate(0deg)';
      el.classList.toggle('drag-bad', overlapsOthers(id, x, y, 0, DROP_MARGIN));
    };
    const onUp = () => {
      el.classList.remove('dragging', 'drag-bad');
      if (moved && overlapsOthers(id, lay.x, lay.y, 0, DROP_MARGIN)) {   // 重なる場所には置けない
        lay.x = start.x; lay.y = start.y; lay.rot = start.rot;
        el.style.left = start.x + 'px';
        el.style.top  = start.y + 'px';
        el.style.transform = `rotate(${start.rot}deg)`;
      } else if (moved) {
        socket.emit('set_layout', { layout: cardLayout });   // 全員の配置を合わせる
      }
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
    };
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
  });
}

// ── Round Result Overlay ─────────────────────────────────
function showRoundResult(round, players, survivorIds, eliminatedIds, sc, isFinal, isRevival, isGroupMatchResult, currentGroupTier, isRevivalIntermediate, rRound, rMax, isGroupMatchIntermediate, gRound, gMax) {
  stopTimer(); stopAllAudio(); hideReadBtn();
  gameStarted = false;
  syncGrabAvailability();

  if (sc !== undefined && !isRevival) survivorCount = sc;

  // ドット（試合進行インジケーター）
  const dots = $('rrDots');
  if (dots) {
    dots.innerHTML = '';
    if (isGroupMatchIntermediate) {
      // グループ戦ラウンド進行ドット
      const totalG = gMax || groupMaxRounds;
      for (let i = 1; i <= totalG; i++) {
        const d = document.createElement('div');
        d.className = 'rr-dot' + (i < (gRound || groupRound) ? ' done' : i === (gRound || groupRound) ? ' active' : '');
        dots.appendChild(d);
      }
    } else if (isRevivalIntermediate) {
      // 復活戦ラウンド進行ドット
      const totalR = rMax || revivalMaxRounds;
      for (let i = 1; i <= totalR; i++) {
        const d = document.createElement('div');
        d.className = 'rr-dot' + (i < (rRound || revivalRound) ? ' done' : i === (rRound || revivalRound) ? ' active' : '');
        dots.appendChild(d);
      }
    } else if (!isRevival) {
      for (let i = 1; i <= maxRounds; i++) {
        const d = document.createElement('div');
        d.className = 'rr-dot' + (isFinal || i < round ? ' done' : i === round ? ' active' : '');
        dots.appendChild(d);
      }
    }
  }

  const title = $('rrTitle');
  if (title) {
    const tierLbl = currentGroupTier === 'top' ? '上位' : currentGroupTier === 'middle' ? '中位' : '下位';
    if (isGroupMatchIntermediate)    title.textContent = `${tierLbl}グループ 第${gRound || groupRound}ラウンド 終了！`;
    else if (isGroupMatchResult)     title.textContent = `${tierLbl}グループ戦 終了！`;
    else if (isRevivalIntermediate)  title.textContent = `復活戦 第${rRound}ラウンド 終了！`;
    else if (isRevival)              title.textContent = '敗者復活戦 終了！';
    else if (isFinal)                title.textContent = '最終試合終了！';
    else                             title.textContent = `第${round}試合 終了！`;
  }

  // 順位表：全参加者（survivorIds ∪ eliminatedIds）
  const promotedSet = new Set([
    ...(bottomGroupWinners || []),
    ...(middleGroupWinners || []),
  ]);
  const table = $('rrTable');
  if (table) {
    table.innerHTML = '';
    const rankEmoji = ['🥇', '🥈', '🥉'];
    const participantIds = new Set([...survivorIds, ...eliminatedIds]);
    const sorted = Object.entries(players)
      .filter(([id, p]) => !(id === liveHostId && isEventMode) && participantIds.has(id) && (p.isBot || p.joined))
      .sort(KRank.compareEntries);

    // 練習モードの通常試合結果（このどれにも当てはまらない場合）は、
    // 敗退がなく全員が survivorIds に入るため、CPUの「進出」強調表示は
    // 意味を持たない（誤解を招く）ので付けない。
    const isPracticeNormalRound = !isGroupMatchIntermediate && !isRevivalIntermediate && !isRevival && !isFinal;
    const rrRanks = KRank.listRanks(sorted);
    let dividerDrawn = false;
    sorted.forEach(([id, p], i) => {
      const isSurv = survivorIds.includes(id);
      const isElim = eliminatedIds.includes(id);
      // 通過者と敗退者の境目に、試合のボーダーがひと目でわかる区切り線を入れる
      if (isElim && !dividerDrawn) {
        dividerDrawn = true;
        const div = document.createElement('div');
        div.className = 'rr-cutoff-divider';
        table.appendChild(div);
      }
      const rank = rrRanks[i];   // 同じ枚数は同順位
      const row = document.createElement('div');
      row.className = 'rr-row'
        + (isSurv && !isGroupMatchResult && !isPracticeNormalRound && p.isBot ? ' survivor' : '')   // 人間は進出の強調表示をしない
        + (isElim ? ' eliminated' : '')
        + (id === myId ? ' me' : '');
      const rankLabel = rankEmoji[rank - 1] || `${rank}位`;
      const cpuBadge  = p.isBot ? ' <small class="rr-cpu">CPU</small>' : '';
      const youBadge  = id === myId ? ' <small>(あなた)</small>' : '';
      let badgeHtml = '';
      if (isGroupMatchIntermediate) {
        badgeHtml = isSurv
          ? '<span class="rr-badge adv">→ 次ラウンドへ</span>'
          : '<span class="rr-badge elim">脱落</span>';
      } else if (isRevivalIntermediate) {
        badgeHtml = isSurv
          ? '<span class="rr-badge adv">→ 次ラウンドへ</span>'
          : '<span class="rr-badge elim">脱落</span>';
      } else if (isRevival) {
        badgeHtml = isSurv
          ? '<span class="rr-badge adv">本戦復帰！</span>'
          : '<span class="rr-badge elim">惜しくも...</span>';
      }
      // 練習モードは敗退がなく全員が次の試合に続けて参加するため、
      // CPU・人間とも「進出」などのバッジは出さない（誤解を招くため）。
      row.innerHTML = `
        <span class="rr-rank">${rankLabel}</span>
        <span class="rr-name">${escHtml(p.name)}${cpuBadge}${youBadge}</span>
        <span class="rr-score">${fmtPts(p.score)}点<small>${p.cards || 0}枚</small></span>
        ${badgeHtml}`;
      table.appendChild(row);
    });
  }

  // 自分のステータス表示
  const myStatus = $('rrMyStatus');
  if (myStatus) {
    if (isFinal) {
      myStatus.textContent = 'お疲れ様でした！';
      myStatus.className = 'rr-my-status';
    } else if (isGroupMatchIntermediate) {
      if (survivorIds.includes(myId)) {
        myStatus.textContent = `✅ 次のラウンドへ進出！（第${(gRound || groupRound) + 1}ラウンド）`;
        myStatus.className = 'rr-my-status adv';
      } else if (eliminatedIds.includes(myId)) {
        myStatus.textContent = '😢 グループ戦から脱落しました';
        myStatus.className = 'rr-my-status elim';
      } else {
        myStatus.textContent = '👀 観戦中';
        myStatus.className = 'rr-my-status';
      }
    } else if (isRevivalIntermediate) {
      if (survivorIds.includes(myId)) {
        myStatus.textContent = `✅ 次のラウンドへ進出！（第${(rRound || revivalRound) + 1}ラウンド）`;
        myStatus.className = 'rr-my-status adv';
      } else if (eliminatedIds.includes(myId)) {
        myStatus.textContent = '😢 復活戦から脱落しました';
        myStatus.className = 'rr-my-status elim';
      } else {
        myStatus.textContent = '👀 観戦中';
        myStatus.className = 'rr-my-status';
      }
    } else if (isRevival) {
      if (survivorIds.includes(myId)) {
        myStatus.textContent = '✅ 本戦に復帰しました！';
        myStatus.className = 'rr-my-status adv';
      } else if (eliminatedIds.includes(myId)) {
        myStatus.textContent = '😢 惜しくも本戦復帰はなりませんでした';
        myStatus.className = 'rr-my-status elim';
      } else if (myIsRevivalSpectator) {
        myStatus.textContent = '👀 本戦勝者として観戦しました';
        myStatus.className = 'rr-my-status';
      } else {
        myStatus.textContent = '';
        myStatus.className = 'rr-my-status';
      }
    } else if (survivorIds.includes(myId) || eliminatedIds.includes(myId)) {
      // 練習モード：進出・敗退の表示はしない（順位と点数は上の表に出ている）
      myStatus.textContent = '';
      myStatus.className = 'rr-my-status';
    } else {
      myStatus.textContent = myIsSpectator ? '👀 観戦中' : '';
      myStatus.className = 'rr-my-status';
    }
  }

  // ── コントロール表示制御 ──────────────────────────────────
  const modeTabs      = $('rrModeTabs');
  const mainSec       = $('rrMainSection');
  const revivalSec    = $('rrRevivalSection');
  const guestWait     = $('rrGuestWait');
  const lobbyBtn      = $('rrLobbyBtn');
  const nextLabel     = $('rrNextRoundLabel');

  const revivalInterSec  = $('rrRevivalInterSection');
  const rrRevRoundLbl    = $('rrRevivalRoundLabel');
  const groupInterSec    = $('rrGroupInterSection');
  const rrGroupRoundLbl  = $('rrGroupRoundLabel');

  // 全セクションを初期化（hidden）
  [modeTabs, mainSec, revivalSec, revivalInterSec, groupInterSec].forEach(el => el && el.classList.add('hidden'));
  if (lobbyBtn) lobbyBtn.classList.add('hidden');
  if (guestWait) guestWait.classList.add('hidden');

  const tierLblForCtrl = currentGroupTier === 'top' ? '上位' : currentGroupTier === 'middle' ? '中位' : '下位';
  if (isGroupMatchIntermediate) {
    // グループ戦中間ラウンド後（通過人数は自動決定・次ラウンド開始後に表示）
    const nextR = (gRound || groupRound) + 1;
    if (rrGroupRoundLbl) rrGroupRoundLbl.textContent = `${tierLblForCtrl}グループ 第${gRound || groupRound}ラウンド終了 → 第${nextR}ラウンドへ`;
    if (myIsHost) {
      if (groupInterSec) groupInterSec.classList.remove('hidden');
    } else {
      if (guestWait) guestWait.classList.remove('hidden');
    }
  } else if (isRevivalIntermediate) {
    // 復活戦中間ラウンド後（通過人数は自動決定・次ラウンド開始後に表示）
    if (rrRevRoundLbl) rrRevRoundLbl.textContent = `復活戦 第${rRound || revivalRound}ラウンド終了 → 第${(rRound || revivalRound) + 1}ラウンドへ`;
    if (myIsHost) {
      if (revivalInterSec) revivalInterSec.classList.remove('hidden');
    } else {
      if (guestWait) guestWait.classList.remove('hidden');
    }
  } else if (isFinal || isGroupMatchResult) {
    // 最終試合後 / グループ戦後：全員にロビーボタンのみ
    if (lobbyBtn) lobbyBtn.classList.remove('hidden');

    // 上位グループ戦終了時は式典を先行表示し、完了後にランキング画面を表示
    if (isGroupMatchResult && currentGroupTier === 'top') {
      const sorted = Object.entries(players)
        .filter(([id, p]) => !(id === liveHostId && isEventMode) && survivorIds.includes(id) && !p.isBot && p.joined)
        .sort(KRank.compareEntries);
      startCeremony(sorted, players, () => {
        hide('oCeremony');
        show('oRoundResult');  // ランキング画面を表示してから手動でロビーへ
      });
      return;
    }
  } else if (isRevival) {
    // 復活戦後：次試合モードのみ（ホスト）。通過人数は自動決定・次試合開始後に表示。
    if (myIsHost) {
      if (mainSec) mainSec.classList.remove('hidden');
      if (nextLabel) nextLabel.textContent = round + 1;
    } else {
      if (guestWait) guestWait.classList.remove('hidden');
    }
  } else {
    // 通常試合後：練習の次の試合は、開始できる人にだけボタンを出す（大会モードは別画面）。
    if (isEventMode ? myIsHost : canStartPractice()) {
      const hasElim = Object.entries(players)
        .some(([id, p]) => liveEliminatedIds.has(id) && !p.isBot && p.joined && !(id === liveHostId && isEventMode));

      if (hasElim && modeTabs) modeTabs.classList.remove('hidden');
      if (mainSec) mainSec.classList.remove('hidden');
      if (nextLabel) nextLabel.textContent = round + 1;

      if (hasElim) renderRevivalUserList(players);

      const tabMain = $('rrTabMain');
      const tabRevival = $('rrTabRevival');
      if (tabMain) tabMain.classList.add('active');
      if (tabRevival) tabRevival.classList.remove('active');
    } else {
      if (guestWait) guestWait.classList.remove('hidden');
    }
  }

  hide('oLobby'); hide('oBotWait'); hide('oGameOver');
  show('oRoundResult');
}

// ── 式典（上位グループ戦結果発表）────────────────────────
let _ceremonyQueue    = [];
let _ceremonyIndex    = 0;
let _ceremonyTimer    = null;
let _ceremonyPlayers  = {};
let _ceremonyCallback = null;

function startCeremony(sortedHumans, players, onComplete) {
  _ceremonyPlayers  = players;
  _ceremonyCallback = onComplete;
  // sortedHumans は [id, player] の配列（1位〜N位順）
  // 発表は 3位→2位→1位 の順なので reverse
  _ceremonyQueue = sortedHumans.slice(0, 3).reverse();
  _ceremonyIndex = 0;

  hide('oLobby'); hide('oBotWait'); hide('oGameOver'); hide('oRoundResult');
  show('oCeremony');
  _showCeremonyStep();
}

function _showCeremonyStep() {
  if (_ceremonyIndex >= _ceremonyQueue.length) {
    _endCeremony();
    return;
  }
  const [id, p] = _ceremonyQueue[_ceremonyIndex];
  // displayRank: queue[0]は3位(total=3)、queue[1]は2位、queue[2]は1位
  const totalShown = _ceremonyQueue.length;
  const displayRank = totalShown - _ceremonyIndex;

  const rankLabel = { 1: '🥇 優勝！', 2: '🥈 第2位', 3: '🥉 第3位' }[displayRank] || `第${displayRank}位`;
  const rankCls   = { 1: 'rank-1', 2: 'rank-2', 3: 'rank-3' }[displayRank] || '';

  const step    = $('ceremonyStep');
  const place   = $('ceremonyPlace');
  const avatar  = $('ceremonyAvatar');
  const name    = $('ceremonyName');
  const score   = $('ceremonyScore');
  const promo   = $('ceremonyPromoted');
  const wrap    = $('ceremonyWrap');

  if (step)   step.textContent  = `${totalShown - _ceremonyIndex} / ${totalShown}`;
  if (place)  place.textContent = rankLabel;
  if (avatar) { avatar.style.background = p.color; avatar.textContent = p.name.charAt(0); }
  if (name)   { name.textContent = p.name; name.style.color = p.color; }
  if (score)  score.textContent = `${fmtPts(p.score)} 点`;

  const promoted = new Set([...(bottomGroupWinners || []), ...(middleGroupWinners || [])]);
  if (promo) promo.textContent = promoted.has(id) ? '⬆ 昇格参戦プレイヤー' : '';

  if (wrap) {
    wrap.className = 'ceremony-wrap ' + rankCls;
    void wrap.offsetWidth;
    wrap.classList.add('reveal');
  }

  _ceremonyIndex++;
  const delay = displayRank === 1 ? 4000 : 2800;
  _ceremonyTimer = setTimeout(_showCeremonyStep, delay);
}

function _endCeremony() {
  if (_ceremonyTimer) { clearTimeout(_ceremonyTimer); _ceremonyTimer = null; }
  if (_ceremonyCallback) { _ceremonyCallback(); _ceremonyCallback = null; }
}

function skipCeremony() { _endCeremony(); }

// ── Card grid（盤面整理タイム／対局中で共用）───────────────
// mode: 'arrange'（下半分だけドラッグ可） | 'play'（クリックで札を取る）
// cardLayout に保存された位置・向きをそのまま使うので、整理した配置が
// 対局画面にそのまま引き継がれる。
function renderGrid(cardOrder, remainingSet, mode) {
  KGimmick.end();
  const grid = $('grid');
  grid.innerHTML = '';
  const order = cardOrder && cardOrder.length ? cardOrder : KARUTA.map(k => k.id);
  ensureCardLayout(order);
  order.forEach(id => {
    const k = KMAP[id];
    if (!k) return;
    const layout = cardLayout[id] || { x: BOARD_W / 2, y: BOARD_H / 2, rot: 0, zone: 'bottom' };
    const el = document.createElement('div');
    const removed = remainingSet && !remainingSet.has(id);
    el.className   = 'card' + (removed ? ' removed' : '');
    el.id          = `card-${id}`;
    el.dataset.id  = id;
    el.style.left      = layout.x + 'px';
    el.style.top       = layout.y + 'px';
    el.style.transform = `rotate(${layout.rot}deg)`;
    if (mode === 'arrange') {
      // 盤面整理は各自が自分の画面で自由に並べ替えるもの（大会モードで札を取らない
      // 進行役だけは対象外）。ホストかどうかではなく、実際にこの試合で札を取るか
      // （canEverTake）で判定する。
      const canArrange = canEverTake();
      el.classList.add(layout.zone === 'top' || !canArrange ? 'zone-top' : 'draggable');
      if (layout.zone === 'bottom' && canArrange) attachFreeDrag(el, id);
    } else {
      el.addEventListener('click', ev => onCardClick(id, el, ev));
    }
    grid.appendChild(el);
    setCardText(el, k.tori);
  });
  const home = document.createElement('div');
  home.className = 'home-circle';
  home.id = 'homeCircle';
  home.style.left = HOME.x + 'px';
  home.style.top  = HOME.y + 'px';
  grid.appendChild(home);
  fitAll();
}

// クリック位置の「正確性」と、定位置からの「距離」を求める（どちらも mm）。
//  offsetMm: 札の中心からクリック位置までの距離
//  distMm  : 定位置の円の中心から札の中心までの距離（マウスコントロール力）
function grabGeometry(id, ev) {
  const lay = cardLayout[id];
  if (!lay || !ev || typeof ev.clientX !== 'number') return { offsetMm: ACC_FULL_MM, distMm: BOARD_FAR_MM * 0.5 };
  const rect = $('grid').getBoundingClientRect();
  const px = (ev.clientX - rect.left) / boardScale;
  const py = (ev.clientY - rect.top) / boardScale;
  return {
    offsetMm: Math.hypot(px - lay.x, py - lay.y) * MM_PER_PX,
    distMm:   Math.hypot(lay.x - HOME.x, lay.y - HOME.y) * MM_PER_PX,
  };
}

// お手付きをすると、次の札が読み上げられるまで取れない（手当たり次第のクリック対策）。
// 実際の判定はサーバー側で行う。ここでは表示と無駄な送信を止めるための状態。
let myGrabLocked = false;
// この札の読み上げ中、すでに1回クリックしたか（正解・不正解を問わない）。
// 連打すると数値表示がクリックごとに変わってしまうため、1回クリックしたら
// 判定が出るまで（次の札の読み上げが始まるまで）それ以上はクリックできないようにする。
// お手付きかどうかの合否はまだ出さない（「そこまで！」のタイミングで分かる）ため、
// ここでは専用のバナー等は出さず、通常の禁止マーク（ホバーで🚫・クリックで一瞬揺れる）だけにする。
let myClickedThisRead = false;

function setGrabLocked(locked, msg) {
  myGrabLocked = locked;
  const grid = $('grid');
  if (grid) grid.classList.toggle('grab-locked', locked);
  let banner = $('lockBanner');
  if (locked && !banner) {
    banner = document.createElement('div');
    banner.id = 'lockBanner';
    banner.className = 'lock-banner';
    document.body.appendChild(banner);
  }
  if (banner) {
    if (locked) banner.textContent = msg || '✋ お手付き！';
    banner.classList.toggle('hidden', !locked);
  }
  syncGrabAvailability();
}

// 「今、札を1枚も取れない」状態かどうか（ホバー禁止マーク・クリック禁止マーク共通の判定）。
// 盤面整理タイム中は「取る」操作自体が無い（ドラッグで並べ替えるだけ）ので対象外にする。
function cannotTakeAnyCard() {
  if (isArranging) return false;
  if (!canEverTake()) return true;
  if (myGrabLocked || myClickedThisRead) return true;
  if ((currentPhase === 'reading' || currentPhase === 'decoy') && !introStarted) return true;   // 「読み上げます」の前は取れない
  return currentPhase !== 'reading' && currentPhase !== 'decoy';
}

// この端末のユーザーが（札を取る側として）試合に参加しているか。ホスト(進行役)や観戦者は取れない。
function canEverTake() {
  return !((myIsHost && isEventMode) || myIsSpectator || myIsRevivalSpectator || myIsGroupSpectator || myIsEventSpectator);
}

// currentPhase やロック状態が変わるたびに呼び、盤面に「今は何も取れない」を反映する。
// これを .grid につけておくと、CSS の :hover だけでクリックせずに🚫を出せる
// （毎回どの札をホバーしているか JS で追跡する必要がない）。
// 仮想カーソル(Pointer Lock)にも同じ状態を伝え、取れない間は定位置に戻して動かせなくする。
function syncGrabAvailability() {
  const grid = $('grid');
  const forbidden = cannotTakeAnyCard();
  if (grid) grid.classList.toggle('grab-forbidden', forbidden);
  document.body.classList.toggle('in-game', gameStarted);   // 試合中(盤面整理を含む)は和風の見た目
  if (window.KCursor) {
    KCursor.setEnabled(gameStarted && !isArranging && canEverTake());
    KCursor.setAllowed(!forbidden);
  }
}

// currentPhase の唯一の書き込み口。代入と同時に盤面の表示を同期する。
function setCurrentPhase(p) {
  currentPhase = p;
  if (p !== 'reading' && p !== 'decoy') disarmFlying();
  syncGrabAvailability();
}

// 札の上に🚫を一瞬強調表示する（クリックしたときの合図。ホバーでは常時 CSS 側で表示される）
function flashForbidden(el) {
  el.classList.remove('host-forbidden');
  void el.offsetWidth;
  el.classList.add('host-forbidden');
  setTimeout(() => el.classList.remove('host-forbidden'), 450);
}

function onCardClick(id, el, ev) {
  if (!KCursor.canAct()) return;   // マウスを固定する前（案内の表示中）は取れない
  if (!canEverTake()) {
    if (el.classList.contains('removed')) return;
    flashForbidden(el);
    return;
  }
  if (myGrabLocked) {
    if (!el.classList.contains('removed')) flashForbidden(el);
    return;
  }
  if (myClickedThisRead) {
    // すでに1回クリック済み（正解か不正解かはまだ分からない）。連打による数値の変化を防ぐ。
    if (!el.classList.contains('removed')) flashForbidden(el);
    return;
  }
  if (el.classList.contains('removed')) return;   // 消えた札はクリック自体が届かない（保険で無視）
  if (el.classList.contains('correct-mine') ||
      el.classList.contains('correct-other') ||
      el.classList.contains('wrong')) {
    // 誰かがすでに取った直後の札（消える演出中）をクリックしたとき
    flashForbidden(el);
    return;
  }
  if ((currentPhase === 'reading' || currentPhase === 'decoy') && !introStarted) {
    // 「マウスを定位置に戻します…」の案内中。まだ「読み上げます」が始まっていないので取れない（お手付きにもならない）
    flashForbidden(el);
    return;
  }
  if (currentPhase !== 'reading' && currentPhase !== 'decoy') {
    // 誰かが札を取った後（正解発表）や、次の札の読み上げがまだ始まっていない間は、
    // そもそも誰も取れない。クリックしても何も起きないと分かりにくいので合図を出す。
    // （ダミー読み中はわざと引っかける仕掛けなので、ここでは対象にしない＝通常どおりお手付き扱い）
    flashForbidden(el);
    return;
  }
  const g = grabGeometry(id, ev);
  const t = hiResNow() + serverOffset;
  disarmFlying();
  socket.emit('grab_card', { cardId: id, t, offsetMm: g.offsetMm, distMm: g.distMm });
  myClickedThisRead = true;   // 正解・不正解を問わず、この札の読み上げ中はもう1回クリックできない
  syncGrabAvailability();
  // 自分の数値を即座に出す。ダミー読みでも同じ表示にして、「そこまで」までどちらか分からないようにする
  showPendingPanel(t - currentReadPlayAt, g);
}

// ── 仮想カーソルとの連携 ──────────────────────────────────────
function homeScreenPoint() {
  const r = $('grid').getBoundingClientRect();
  return { x: r.left + HOME.x * boardScale, y: r.top + HOME.y * boardScale };
}
// 仮想カーソルでのクリック：カーソル位置にある札（またはボタン）をクリックしたことにする
function virtualClick(x, y) {
  const t = document.elementFromPoint(x, y);
  if (!t || !t.closest) return;
  const card = t.closest('.card');
  if (card && card.dataset.id) { onCardClick(+card.dataset.id, card, { clientX: x, clientY: y }); return; }
  const btn = t.closest('button, a, input, select, label');
  if (btn) btn.click();
}
// 仮想カーソルが乗っている札を、:hover と同じように強調する
let vHoverEl = null;
function updateVHover(x, y, locked) {
  let el = null;
  if (locked && x >= 0) {
    const t = document.elementFromPoint(x, y);
    el = t && t.closest ? t.closest('.card') : null;
  }
  if (vHoverEl && vHoverEl !== el) vHoverEl.classList.remove('vhover');
  if (el) el.classList.add('vhover');
  vHoverEl = el;
}
// ── 試合で使う音声の準備（サーバーが生成 → 各クライアントが先読み）──────────
// サーバーが盤面整理の開始時に生成を始め、できたら voice_ready を送る。クライアントはそれを受けて
// 音声を取得(先読み)し、終わったら「準備完了」になる。練習モードのスキップは、これが終わってから押せる。
let voiceState = { total: 0, done: 0, ready: false, loaded: false, loading: false, items: [], waiting: false };
async function preloadMatchVoice() {
  if (voiceState.loading || voiceState.loaded) return;
  voiceState.loading = true; refreshDebugButtons();
  try {
    let r = await Voice.preload(voiceState.items, { concurrency: 6 });
    // 取得できなかった分は、サーバーに生成を依頼してもう一度取りに行く（試合中に無音になるのを防ぐ）
    if (r && r.failed) r = await Voice.preload(voiceState.items, { concurrency: 4, ensure: true });
  } catch (e) {}
  voiceState.loading = false; voiceState.loaded = true; refreshDebugButtons();
}
function applyVoiceSummary(v) {
  if (!v) return;
  voiceState = { total: v.total, done: v.done, ready: !!v.ready, loaded: false, loading: false, items: v.items || [], waiting: false };
  if (v.ready) preloadMatchVoice(); else refreshDebugButtons();
}
socket.on('voice_manifest', d => { voiceState = { total: d.total, done: 0, ready: false, loaded: false, loading: false, items: d.items || [], waiting: false }; refreshDebugButtons(); });
socket.on('voice_progress', d => { voiceState.done = d.done; voiceState.total = d.total; refreshDebugButtons(); });
socket.on('voice_ready', () => { voiceState.ready = true; voiceState.done = voiceState.total; preloadMatchVoice(); });
socket.on('voice_wait', () => { voiceState.waiting = true; refreshDebugButtons(); });
socket.on('skip_denied', () => refreshDebugButtons());

// 盤面整理中の「スキップ」ボタン（デバッグ用ボタンと兼用）。練習モードは音声が揃うまで押せない。
function voiceReadyForSkip() { return voiceState.ready && voiceState.loaded; }
function refreshDebugButtons() {
  const btn = $('debugEndBtn');
  if (!btn) return;
  if (isArranging) {
    // 練習モード（ボットを含む）は、音声の準備が終わるまでスキップできない（押せない間は薄く表示し、押しても何も起きない）。
    // 大会モード（教卓PCのみ）は準備を待たずにスキップできる。
    const gated = !isEventMode && !voiceReadyForSkip();
    btn.disabled = gated;
    btn.classList.toggle('btn-gated', gated);
    btn.setAttribute('aria-disabled', gated ? 'true' : 'false');
    btn.textContent = gated
      ? (voiceState.ready ? '🔊 音声を読み込み中…' : `🔊 音声を準備中 ${voiceState.done}/${voiceState.total}`)
      : '⏭ 盤面整理をスキップ';
    btn.title = gated ? '音声ファイル(VOICEVOX)が用意できるとスキップできます' : '盤面整理を終えて試合を始める（デバッグ用）';
  } else {
    btn.classList.remove('btn-gated');
    btn.removeAttribute('aria-disabled');
    btn.disabled = false;
    btn.textContent = '⏹ 即終了（デバッグ）';
    btn.title = 'デバッグ用：即終了／盤面整理をスキップ';
  }
}

// ── 試合開始の待ち合わせ ───────────────────────────────────────
// 札を取る側の全員が仮想カーソル（Pointer Lock。使えない端末は通常カーソル）に移るまで、
// サーバーは最初の読み上げを始めない。待っている間は、準備の状況を表示する。
const NO_READY_WAIT = { active: false, manual: false, total: 0, ready: 0, deadline: 0, pending: [] };
let readyState = { ...NO_READY_WAIT };
let readyTick = null;

function startStatusHtml() {
  if (!readyState.active) return '';
  const left = Math.max(0, readyState.total - readyState.ready);
  // 大会モードはホストが開始する。それ以外は残り秒数が過ぎると自動で始まる
  const how = readyState.manual
    ? `あと ${left} 人・全員そろったらホストが開始します`
    : `あと ${left} 人・最大 あと${Math.max(0, Math.ceil((readyState.deadline - Date.now()) / 1000))}秒で開始`;
  return `<div class="start-status">準備ができた人 ${readyState.ready} / ${readyState.total} 人（${how}）</div>
    <div class="start-note">距離・精度は、画面の札＝実物の取り札（横${CARD_REAL_W_MM}mm）の縮尺でmmに換算します。</div>`;
}
// 大会モードのホスト用：準備完了の人数・まだの人の名前・開始ボタン
function renderHostStart() {
  const box = $('hostStart');
  if (!box) return;
  const show = readyState.active && readyState.manual && myIsHost;
  box.classList.toggle('hidden', !show);
  if (!show) return;
  const { ready, total, pending } = readyState;
  $('hostStartCount').textContent = `準備完了 ${ready} / ${total} 人`;
  $('hostStartBar').max = total || 1;
  $('hostStartBar').value = total ? ready : 1;
  $('hostStartPending').textContent = pending.length ? `まだの人：${pending.join('、')}` : '全員の準備ができました';
  $('hostStartBtn').disabled = ready < total;
}
function startByHost() { socket.emit('ready_start'); }
// 待ち合わせの表示を消す（試合の中止・次の試合の盤面整理・再接続のとき）
function resetReadyState() {
  readyState = { ...NO_READY_WAIT };
  if (readyTick) { clearInterval(readyTick); readyTick = null; }
  renderStartExtras();
}
function renderStartExtras() {
  renderHostStart();
  document.querySelectorAll('.start-extra').forEach(el => { el.innerHTML = startStatusHtml(); });
  const rw = $('readyWait');
  if (rw) rw.classList.toggle('hidden', !(readyState.active && KCursor.state.enabled && (KCursor.state.locked || KCursor.state.fallback)));
}
function reportReadyIfPossible() {
  if (readyState.active) socket.emit('cursor_ready');
  renderStartExtras();
}
socket.on('ready_wait', d => {
  readyState = { ...NO_READY_WAIT, ...d };
  refreshReadBtn();
  if (readyTick) clearInterval(readyTick);
  readyTick = setInterval(renderStartExtras, 500);
  renderStartExtras();
  KCursor.notifyReady();   // すでに仮想カーソルに移っていれば、すぐ準備完了を伝える
});
socket.on('ready_progress', d => { readyState = { ...readyState, ...d }; refreshReadBtn(); renderStartExtras(); });
socket.on('ready_cancel', () => resetReadyState());
socket.on('ready_release', () => {
  readyState.active = false;
  if (readyTick) { clearInterval(readyTick); readyTick = null; }
  renderStartExtras();
  autoReadPending = false;     // 待ち合わせ中に無視された読み上げ要求をやり直す
  maybeAutoReadNext();
});

// ランキングは、Pointer Lock 中（本物のカーソルが消えている間）も、仮想カーソルを乗せてホイールでスクロールできる
document.addEventListener('wheel', e => {
  if (!KCursor.isVirtual()) return;
  const t = document.elementFromPoint(KCursor.state.x, KCursor.state.y);
  const list = t && t.closest ? t.closest('#top3') : null;
  if (!list) return;
  list.scrollTop += e.deltaY;
  lastRankUserScroll = Date.now();
  e.preventDefault();
}, { passive: false });

// フライング：「読み上げます」の最初の「よ」で全員のカーソルを定位置へ強制移動し、
// 上の句の1文字目が読み上げられる前に定位置の円から出たら反則（お手付きと同じ扱い）。
let flyArmed = false;
let flyTimer = null;
let lastRealMouse = { x: -1, y: -1 };
const outsideHome = (x, y) => { const h = homeScreenPoint(); return Math.hypot(x - h.x, y - h.y) > HOME.r * boardScale; };
function setHomeAlert(on) {
  const h = $('homeCircle');
  if (h) h.classList.toggle('alert', on);
}
function armFlying() {
  currentReadPlayAt = hiResNow() + serverOffset;   // この端末で「読み上げます」が始まった時刻（速度ポイントの基準）
  if (myIsHost) socket.emit('intro_started', { t: currentReadPlayAt });
  introStarted = true;                             // ここから札を取れる
  syncGrabAvailability();
  KGimmick.intro(cardLayout);                      // 回転の仕掛けは、取れるようになる瞬間から始める
  if (!canEverTake() || myGrabLocked || isArranging) return;
  setHomeAlert(true);                              // 定位置の円を強調（上の句の1文字目が読まれるまで）
  if (KCursor.isVirtual()) {
    KCursor.moveHome();   // 強制移動
    flyArmed = true;
  } else {
    // 本物のカーソルは強制移動できない。円の中にいる場合だけ「出たらフライング」を監視する
    flyArmed = lastRealMouse.x >= 0 && !outsideHome(lastRealMouse.x, lastRealMouse.y);
  }
  if (flyTimer) clearTimeout(flyTimer);
  flyTimer = setTimeout(disarmFlying, 8000);   // 上の句の開始通知が来なくても無期限に監視しない
}
function disarmFlying() {
  flyArmed = false;
  setHomeAlert(false);
  if (flyTimer) { clearTimeout(flyTimer); flyTimer = null; }
}
function checkFlying(x, y) {
  if (!flyArmed || !outsideHome(x, y)) return;
  flyArmed = false;
  socket.emit('flying');
}
document.addEventListener('mousemove', e => {
  lastRealMouse = { x: e.clientX, y: e.clientY };
  if (!KCursor.isVirtual()) checkFlying(e.clientX, e.clientY);
});
KCursor.init({ home: homeScreenPoint, click: virtualClick, hover: updateVHover, move: checkFlying, ready: reportReadyIfPossible });

// ── 判定の内訳パネル ──────────────────────────────────────
// 点数の計算式（server.js と同じ）：速度 + 精度 + 距離（マウスコントロール力）。
const SPEED_MAX_PTS = 200, SPEED_FULL_MS = 2500, SPEED_ZERO_MS = 8500, ACC_MAX_PTS = 200, CTRL_MAX_PTS = 100;
// ボーナス（札1枚の上限の外）：速度と精度の両方が150点以上
const BONUS_SPEED_MIN = 150, BONUS_ACC_MIN = 150, BONUS_PTS = 500;
const BONUS_RULE_TEXT = `速度と精度が両方${BONUS_ACC_MIN}点以上`;
const speedPts = ms => Math.round(SPEED_MAX_PTS * Math.min(1, Math.max(0, (SPEED_ZERO_MS - ms) / (SPEED_ZERO_MS - SPEED_FULL_MS))));
const accPts   = mm => Math.round(ACC_MAX_PTS * Math.pow(1 - Math.min(1, Math.max(0, mm / ACC_FULL_MM)), 3));
const ctrlPts  = mm => { const f = Math.min(1, Math.max(0, mm / BOARD_FAR_MM)); return Math.round(CTRL_MAX_PTS * f * f); };
const mmStr = mm => (Math.round(mm * 10) / 10).toFixed(1) + 'mm';
let currentReadPlayAt = 0;   // 今の読み上げの開始予定時刻（サーバー時計）。速度ポイントの基準

const secStr = ms => (Math.max(0, ms) / 1000).toFixed(2) + '秒';
function spRow(label, detail, sub, pts) {
  return `<div class="sp-row"><span class="sp-label">${label}</span>
    <span class="sp-detail">${detail}${sub ? `<small>${sub}</small>` : ''}</span>
    <span class="sp-pts">${pts}</span></div>`;
}
function hideScorePanel() {
  const el = $('scorePanel');
  if (el) { el.classList.add('hidden'); el.innerHTML = ''; }
}
// 自分のクリックがボーナスの条件を満たしていそうか（正式な判定はサーバー）
const bonusLooksReached = (speedMs, g) => speedPts(speedMs) >= BONUS_SPEED_MIN && accPts(g.offsetMm) >= BONUS_ACC_MIN;
// 自分が札をクリックした瞬間に出す「仮の内訳」（正式な判定は0.5秒後）
function showPendingPanel(speedMs, g) {
  const el = $('scorePanel');
  if (!el) return;
  el.className = 'score-panel';
  el.innerHTML = `<div class="sp-title">⏳ 判定中…（あなたの申告）</div>
    ${spRow('⚡ 速度', secStr(speedMs), '読み上げ開始から', fmtPts(speedPts(speedMs)))}
    ${spRow('🎯 精度', mmStr(g.offsetMm), '札の中心からの距離', fmtPts(accPts(g.offsetMm)))}
    ${spRow('🖱 距離', mmStr(g.distMm), '定位置から札の中心まで', fmtPts(ctrlPts(g.distMm)))}
    ${KGimmick.isTarget(myId) ? spRow('✨ 下半分2倍', '速度・精度・距離の点が2倍', '', '×2') : ''}
    ${bonusLooksReached(speedMs, g) ? `<div class="sp-row"><span class="sp-label">🎁 ボーナス</span><span class="sp-detail">${BONUS_RULE_TEXT}</span><span class="sp-pts">+${fmtPts(BONUS_PTS)}</span></div>` : ''}
    <div class="sp-cont">0.5秒間にクリックした全員のうち、精度の点数が一番高い人が札を取ります。<br>札を取れなくても、「そこまで」までに正しい札をクリックした人には点数が入ります。<br>mm は画面の札＝実物の取り札（横${CARD_REAL_W_MM}mm）の縮尺で換算しています。</div>`;
}
// 札を取った人の内訳（全員の画面に表示）。同時に申告した人は縦に1行ずつ並べる。
function showScorePanel(by, r, contenders) {
  const el = $('scorePanel');
  if (!el || !r) return;
  el.className = 'score-panel';
  // ボーナス・獲得ポイントは、自分に点が入っていれば自分の分、そうでなければ1位の人の分を出す
  const mc = (contenders || []).find(c => c.id === myId);
  const iWon = by.id === myId;
  const own = mc && !iWon ? mc : r;
  const totalLabel = mc ? 'あなたの獲得ポイント' : '獲得ポイント';
  const capNote = own.capped ? '<div class="sp-cont">※ 1試合の上限（2万点）に達しました。</div>' : '';
  // クリックした人は（0.5秒以内に限らず）全員、精度の高い順に並べて表示する。自分の行は目立たせる。
  const list = (contenders || []).length > 1
    ? `<div class="sp-list-title">クリックした人（${contenders.length}人）</div>
      <div class="sp-list" id="spList">
        <div class="sp-li head"><span>名前</span><span>速さ</span><span>中心から</span><span>精度点</span><span>獲得</span></div>
        ${contenders.map(c => `<div class="sp-li${c.win ? ' win' : ''}${c.id === myId ? ' me' : ''}" id="${c.id === myId ? 'spListMe' : ''}">
          <span class="n">${c.win ? '◎ ' : ''}${escHtml(c.name)}</span><span>${(c.speedMs / 1000).toFixed(2)}秒</span><span>${mmStr(c.offsetMm)}</span><span>${fmtPts(c.key)}</span><span>+${fmtPts(c.awarded + c.bonus)}</span></div>`).join('')}
      </div>`
    : '';
  // 速度・精度・距離を横並びにして、札を取った人と自分を比べる（取ったのが自分なら1行だけ）
  const win = { speedMs: r.speedMs, offsetMm: r.offsetMm, distMm: r.distMm, sp: r.speedPts, ap: r.accPts, cp: r.ctrlPts };
  const cell = (val, pts, cls) => `<span class="v${cls ? ' ' + cls : ''}">${val}<small>+${fmtPts(pts)}点</small></span>`;
  let cmp = `<div class="sp-cmp">
      <span></span><span class="c">⚡ 速度<small>短いほど有利</small></span><span class="c">🎯 精度<small>短いほど有利</small></span><span class="c">🖱 距離<small>長いほど加点（取る判定には無関係）</small></span>
      <span class="rl${iWon ? ' you' : ''}">${iWon ? 'あなた' : isEventMode ? '1位' : '取った人'}</span>${cell(secStr(win.speedMs), win.sp, iWon ? 'me' : '')}${cell(mmStr(win.offsetMm), win.ap, iWon ? 'me' : '')}${cell(mmStr(win.distMm), win.cp, iWon ? 'me' : '')}`;
  if (mc && !iWon) {
    const mine = { sp: speedPts(mc.speedMs), ap: accPts(mc.offsetMm), cp: ctrlPts(mc.distMm) };
    const diff = (txt, d) => `<span class="v diff ${d > 0 ? 'good' : d < 0 ? 'bad' : ''}">${txt}<small>${d > 0 ? '▲ +' : d < 0 ? '▼ ' : ''}${fmtPts(d)}点</small></span>`;
    const sgn = n => (n > 0 ? '+' : n < 0 ? '−' : '±');
    cmp += `<span class="rl you">あなた</span>${cell(secStr(mc.speedMs), mine.sp, 'me')}${cell(mmStr(mc.offsetMm), mine.ap, 'me')}${cell(mmStr(mc.distMm), mine.cp, 'me')}
      <span class="rl">差</span>${diff(sgn(mc.speedMs - win.speedMs) + (Math.abs(mc.speedMs - win.speedMs) / 1000).toFixed(2) + '秒', mine.sp - win.sp)}${diff(sgn(mc.offsetMm - win.offsetMm) + mmStr(Math.abs(mc.offsetMm - win.offsetMm)), mine.ap - win.ap)}${diff(sgn(mc.distMm - win.distMm) + mmStr(Math.abs(mc.distMm - win.distMm)), mine.cp - win.cp)}`;
  } else if (!mc && !iWon) {
    cmp += `<span class="rl you">あなた</span><span class="v nc">この札はクリックしていません</span>`;
  }
  cmp += '</div>';
  el.innerHTML = `<div class="sp-title"><span class="tn-dot" style="background:${by.color || '#4a9eff'}"></span>${escHtml(by.name)} <span style="color:var(--dim);font-weight:400;font-size:.75rem">が獲得</span></div>
    ${cmp}
    ${own.mult > 1 ? `<div class="sp-row"><span class="sp-label">✨ 下半分2倍</span><span class="sp-detail">速度・精度・距離の合計を${own.mult}倍</span><span class="sp-pts">×${own.mult}</span></div>` : ''}
    ${own.bonus ? `<div class="sp-row"><span class="sp-label">🎁 ボーナス</span><span class="sp-detail">${BONUS_RULE_TEXT}（別枠）</span><span class="sp-pts">+${fmtPts(own.bonus)}</span></div>` : ''}
    <div class="sp-total"><span>${totalLabel}</span><span class="sp-big">+${fmtPts(own.awarded + (own.bonus || 0))}</span></div>
    ${capNote}${list}`;
  // 一覧の中で自分の行が隠れていたら、見える位置までスクロールする（一目でわかるように）
  const me = $('spListMe');
  if (me) me.scrollIntoView({ block: 'nearest' });
}
// お手付き・フライング（自分）
function showMissPanel(penalty, title, detail) {
  const el = $('scorePanel');
  if (!el) return;
  el.className = 'score-panel miss';
  el.innerHTML = `<div class="sp-title">${title || '✋ お手付き'}</div>
    <div class="sp-total"><span>減点</span><span class="sp-miss-big">−${fmtPts(penalty)}</span></div>
    ${detail ? `<div class="sp-cont">${detail}</div>` : ''}`;
}

// ── Player chips ──────────────────────────────────────────
// 自分自身のチップのみ表示する（他プレイヤーの一覧は表示しない）
function updateChips(players) {
  livePlayers = players;
  // 取得の発表まで持っていた古い一覧を表示するときも、同点の並び順は最新にそろえる
  Object.entries(liveTies).forEach(([id, tie]) => { if (players[id]) players[id].tie = tie; });
  const wrap = $('chips');
  wrap.innerHTML = '';
  const me = players[myId];
  if (me) {
    const c = document.createElement('div');
    c.className = 'chip me';
    c.id = `chip-${myId}`;
    const rankHtml = gameStarted ? `<span class="chip-rank">${myRankLabel(players)}</span>` : '';
    c.innerHTML = `
      <span class="chip-dot" style="background:${me.color}"></span>
      <span class="chip-name">${escHtml(me.name)}</span>
      ${rankHtml}
      <span class="chip-score">${fmtPts(me.score)}点</span>`;
    wrap.appendChild(c);
  }
  if (gameStarted) renderTop3(players);
}

// 自分の現在の順位（ホストを除いた全参加者中の順位）を返す
function myRankLabel(players) {
  const sorted = eventFilterPlayers(players).sort(KRank.compareEntries);
  const idx = sorted.findIndex(([id]) => id === myId);
  if (idx === -1) return '';
  return `${KRank.listRanks(sorted)[idx]}位 / ${sorted.length}人中`;
}

// ── Float score label ─────────────────────────────────────
function showFloat(el, text, color) {
  const r = el.getBoundingClientRect();
  const d = document.createElement('div');
  d.className = 'float-score';
  d.style.cssText = `left:${r.left + r.width / 2 - 16}px;top:${r.top + window.scrollY - 6}px;color:${color}`;
  d.textContent = text;
  document.body.appendChild(d);
  setTimeout(() => d.remove(), 950);
}

// ── Game over（第3試合＝全試合終了後）──────────────────────
function showGameOver(players) {
  stopTimer();
  stopAllAudio();
  hideReadBtn();
  gameStarted = false;
  syncGrabAvailability();
  const title = document.querySelector('#oGameOver .ov-title');
  if (title) title.textContent = '🏆 全試合終了！';
  const medals = ['🥇', '🥈', '🥉'];
  const wrap = $('rankings');
  wrap.innerHTML = '';
  const sorted = Object.entries(players)
    .filter(([id]) => !(id === liveHostId && isEventMode))
    .sort(KRank.compareEntries);

  const top3 = sorted.slice(0, 3);
  const rest = sorted.slice(3);

  top3.forEach(([id, p], i) => {
    const row = document.createElement('div');
    row.className = 'rank-row';
    row.innerHTML = `
      <span class="rank-medal">${medals[i]}</span>
      <span class="rank-name">${escHtml(p.name)}${id === myId ? ' <small>(あなた)</small>' : ''}</span>
      <span class="rank-score">${fmtPts(p.score)}点</span>
      <span class="rank-miss">ミス${p.misses}</span>`;
    wrap.appendChild(row);
  });

  if (rest.length) {
    const othersWrap = document.createElement('div');
    othersWrap.className = 'rank-others';
    rest.forEach(([id, p], i) => {
      const item = document.createElement('div');
      item.className = 'rank-others-item';
      item.innerHTML = `
        <span class="rank-others-pos">${i + 4}位</span>
        <span class="rank-others-name">${escHtml(p.name)}${id === myId ? '<small>(あなた)</small>' : ''}</span>
        <span class="rank-others-score">${fmtPts(p.score)}点</span>`;
      othersWrap.appendChild(item);
    });
    wrap.appendChild(othersWrap);
  }
  hide('oLobby'); hide('oBotWait'); hide('oRoundResult');
  show('oGameOver');
}

// ── Socket events ─────────────────────────────────────────
let rejoinAttempted = false;   // ページ内で一度だけ、保存トークンでの自動復帰を試す
socket.on('init', data => {
  // 通信が切れて再接続すると、サーバーでは新しい「未参加」の接続になる（画面は参加済みのまま）。
  // そのままだと「大会モードを開始」などの操作がサーバーに無視されるので、同じ内容で参加し直す。
  initCount++;
  resetReadyState();   // 待ち合わせ中なら、この直後に ready_wait が届き直す
  if (initCount > 1 && nameEntered && lastJoinPayload) {
    socket.emit('set_name', lastJoinPayload);
    KEntry.resend();
  }
  myId       = data.myId;
  liveTies   = {};
  KComments.setQuiet(data.phase === 'reading' || data.phase === 'decoy');
  isServerPc = !!data.isServerPc;
  studentPracticeAllowed = !!data.studentPracticeAllowed;
  KHeadphone.setEnabled(data.headphoneCheckEnabled !== false);
  KEntry.setEnabled(data.entryCodeEnabled !== false);
  liveHostId = data.hostId;
  liveData   = { ...data };
  applyVoiceSummary(data.voice);
  syncClock();
  preloadAudio();
  // doJoin 済みの場合（init 遅延で applyInit が後回しになったケース）
  if (nameEntered) { applyInit(liveData); return; }
  // まだ参加前（名前未入力）なら、保存してあるトークンで自動復帰を試す。
  // ?host・?bot リンクは別の自動参加フローを持つのでここでは対象外。
  if (!rejoinAttempted && PLAYER_TOKEN && !HOST_PARAM && !BOT_LINK) {
    rejoinAttempted = true;
    socket.emit('rejoin_token', { token: PLAYER_TOKEN }, (res) => {
      if (res && res.success) {
        hide('oName');
        nameEntered = true;
        if (liveData) applyInit(liveData);
      }
      // 一致しなければ何もしない（#oName はそのまま表示され、通常の参加フローに進む）
    });
  }
});

// ロビー相当の画面（通常のロビー、またはボット専用の待機画面）が表示中か
function lobbyVisible() {
  return !$('oLobby').classList.contains('hidden') || !$('oBotWait').classList.contains('hidden');
}

socket.on('player_joined', ({ players }) => {
  if (liveData) liveData.players = players;
  updateChips(players);
  // 参加者がホーム画面に戻った（再接続した）ときも、ホストから見える待機人数を
  // その場で更新する（renderLobbyList だけでは「対象:接続中/対象」の表示が追従しない）。
  if (lobbyVisible()) { renderLobbyList(players); renderLobbyEventSection(); }
});

socket.on('player_left', ({ players }) => {
  if (liveData) liveData.players = players;
  updateChips(players);
  if (lobbyVisible()) { renderLobbyList(players); renderLobbyEventSection(); }
});

socket.on('players_updated', players => {
  if (liveData) liveData.players = players;
  updateChips(players);
  if (lobbyVisible()) { renderLobbyList(players); renderLobbyEventSection(); }
});

// 同点の人の順位の入れ替え（サーバーが一定時間おきに並び順だけを配る）。点数は書き換えない
socket.on('tie_order', ({ ties }) => {
  Object.entries(ties).forEach(([id, tie]) => { liveTies[id] = tie; });
  if (gameStarted && !isArranging && livePlayers) updateChips(livePlayers);
});

KHeadphone.init({ socket, onPass: () => syncWaiting(), onBack: () => backToLobbyModeSelect() });
KEntry.init({ socket, onPass: () => syncWaiting(), onBack: () => backToLobbyModeSelect() });
socket.on('entry_code_setting', ({ enabled }) => {
  KEntry.reset(!!enabled);
  KEntry.sync(false);   // 入力中の画面はいったん閉じて、必要なら空の状態で出し直す
  syncWaiting();
});

socket.on('headphone_check_setting', ({ enabled }) => {
  KHeadphone.setEnabled(!!enabled);
  syncWaiting();
});

// 切断していた一人練習に戻った（別のブラウザで開いた・読み込み直した）
socket.on('resume_practice', data => {
  myId       = data.myId;
  liveHostId = data.hostId;
  liveData   = { ...data };
  applyVoiceSummary(data.voice);
  applyInit(liveData);
});
// 同じ端末・同じ名前の別の画面が開かれたので、この画面は終了する（サーバーが切断する）
socket.on('session_replaced', () => {
  stopTimer();
  stopAllAudio();
  KComments.clear();
  KEntry.sync(false);
  KHeadphone.sync(false);
  KCursor.setEnabled(false);
  show('oReplaced');
});

socket.on('houses_assigned', ({ houses, players }) => {
  currentHouses = houses;
  if (liveData) liveData.players = players;
  livePlayers = players;
  myHouse = players[myId] ? players[myId].house : null;
  renderHouseList(houses, players);
});

socket.on('host_changed', ({ hostId }) => {
  if (liveData) liveData.hostId = hostId;
  liveHostId = hostId;
  myIsHost   = (hostId === myId);
  updateLobbyUI();
  renderStartExtras();
  if (gameStarted) { updateReadBtnAvailability(); }
  updateHostNotice();
});

socket.on('memorize_start', ({ cardOrder, cards, players, endsAt, round, maxRounds: mr, survivorCount: sc, isRevival: ir, revivalCount: rc, revivalRound: rRound, revivalMaxRounds: rMax, revivalSurvivorCount: rSurv, isGroupMatch: ig, groupTier: gt, groupParticipantIds: gpi, humanGroups: hg, groupRound: gRound, groupMaxRounds: gMax, groupSurvivorCount: gSurv, groupHumanCount: ghc, humanCount: hc, cpuCount: cc, totalCount: tc, layout: lay }) => {
  soundCheckPending = !!BOT_LINK;   // 通常の練習モードではテスト音声なし。ボットモード（?bot）は多数のPCで音声の同時性を確かめるため、本番同様に流す
  matchHeadcount = { humanCount: hc || 0, cpuCount: cc || 0, totalCount: tc || 0 };
  if (round)            currentRound  = round;
  if (mr)               maxRounds     = mr;
  if (ir !== undefined) isRevivalMode = ir;
  if (ig !== undefined) isGroupMatch  = ig;
  if (gt)               groupTier     = gt;
  if (hg)               humanGroups   = hg;
  // 新ゲーム開始時（第1試合、通常モード）にポストトーナメント状態をリセット
  if (round === 1 && !ir && !ig) {
    postTournament     = false;
    bottomGroupWinners = null;
    middleGroupWinners = null;
  }
  if (gpi)              groupParticipantIds = new Set(gpi);
  if (rc !== undefined) revivalCount  = rc;
  if (ghc !== undefined) groupHumanCount = ghc;
  if (ig) {
    if (gRound !== undefined)  groupRound         = gRound;
    if (gMax   !== undefined)  groupMaxRounds     = gMax;
    if (gSurv  !== undefined)  groupSurvivorCount = gSurv;
    if (gRound === 1) groupEliminatedIds = new Set();
  }
  if (ir) {
    if (rRound !== undefined)  revivalRound         = rRound;
    if (rMax   !== undefined)  revivalMaxRounds     = rMax;
    if (rSurv  !== undefined)  revivalSurvivorCount = rSurv;
    // 第1ラウンド開始時は脱落済みセットをリセット
    if (rRound === 1) revivalEliminatedIds = new Set();
  }
  if (!ir && !ig && sc !== undefined) {
    survivorCount = sc;
  }
  myIsRevivalSpectator = ir && (!liveEliminatedIds.has(myId) || revivalEliminatedIds.has(myId)) && !myIsHost && isEventMode;
  myIsGroupSpectator   = ig && !myIsHost && (!groupParticipantIds.has(myId) || groupEliminatedIds.has(myId)) && isEventMode;
  // グループ戦開始が確定した時点でボタンの一時フィルターをリセット
  ['lobbyGroupBtnTop', 'lobbyGroupBtnMiddle', 'lobbyGroupBtnBottom'].forEach(id => {
    const b = $(id); if (b) b.style.filter = '';
  });
  updateChips(players);
  openArrangeScreen(cardOrder, cards, endsAt, players, round, lay);
});

// ── 大会モード：試合開始（暗記フェーズ）───────────────────
socket.on('event_memorize_start', ({ cardOrder, cards, players, endsAt, stage, stageLabel, roundNumber, isFinalMainRound, passCount, participantIds, gamesPlayed, humanCount: hc, cpuCount: cc, totalCount: tc, layout: lay }) => {
  soundCheckPending = true; soundCheckRunning = false;   // 大会モードだけ、最初の読み上げの前にテスト音声を1回流す
  matchHeadcount      = { humanCount: hc || 0, cpuCount: cc || 0, totalCount: tc || 0 };
  isEventMode         = true;
  KEntry.sync(false);
  KHeadphone.sync(false);
  eventStarted        = true;
  eventStage          = stage;
  eventStageLabel     = stageLabel;
  eventRoundNumber    = roundNumber || 0;
  eventIsFinalMainRound = !!isFinalMainRound;
  eventPassCount      = (typeof passCount === 'number') ? passCount : null;
  eventParticipantIds = new Set(participantIds);
  eventGamesPlayed    = gamesPlayed || {};
  myIsEventSpectator  = !myIsHost && !eventParticipantIds.has(myId);
  updateChips(players);
  openArrangeScreen(cardOrder, cards, endsAt, players, currentRound, lay);
});

socket.on('game_waiting', ({ cardOrder, remaining, players, hostId, round, totalCards, isRevival: ir, isGroupMatch: ig, groupTier: gt, groupParticipantIds: gpi, groupRound: gRound, groupMaxRounds: gMax, isEvent: iev, eventStage: es, eventStageLabel: esl, eventRoundNumber: ern, eventIsFinalMainRound: efmr, eventPassCount: epc, eventParticipantIds: epi }) => {
  liveHostId = hostId;
  myIsHost   = (hostId === myId);
  if (round)            { currentRound   = round; }
  if (totalCards)       { liveTotalCards  = totalCards; }
  if (ir !== undefined) { isRevivalMode   = ir; }
  if (ig !== undefined) { isGroupMatch    = ig; }
  if (gt)               { groupTier       = gt; }
  if (gpi)              { groupParticipantIds = new Set(gpi); }
  if (gRound !== undefined) { groupRound    = gRound; }
  if (iev !== undefined) { isEventMode = iev; }
  if (es  !== undefined) { eventStage = es; }
  if (esl !== undefined) { eventStageLabel = esl; }
  if (ern !== undefined) { eventRoundNumber = ern; }
  if (efmr !== undefined) { eventIsFinalMainRound = efmr; }
  if (epc !== undefined) { eventPassCount = epc; }
  if (epi) { eventParticipantIds = new Set(epi); }
  if (isEventMode) { myIsEventSpectator = !myIsHost && !eventParticipantIds.has(myId); }
  if (gMax   !== undefined) { groupMaxRounds = gMax; }
  myIsRevivalSpectator = ir && (!liveEliminatedIds.has(myId) || revivalEliminatedIds.has(myId)) && !myIsHost && isEventMode;
  myIsGroupSpectator   = ig && !myIsHost && (!groupParticipantIds.has(myId) || groupEliminatedIds.has(myId)) && isEventMode;
  updateChips(players);
  $('readingText').textContent = '— 準備中 —';
  showReadBtn();

  if (isArranging || !gameStarted) {
    gameStarted = true;
    isArranging = false;
    stopArrangeCountdown();
    hide('oLobby'); hide('oBotWait'); hide('oGameOver'); hide('oRoundResult');
    if (cardOrder) renderGrid(cardOrder, new Set(remaining), 'play');
    startTimer();
    renderTop3(players);
  }
  updateHostNotice();
});

// イントロ（読み上げます）→ 上の句 MP3 を Web Audio で精密同期再生
// playAt = イントロ開始時刻（全 PC でハードウェアレベルで同期）
socket.on('read_card', ({ card, remaining, playAt, gimmick }) => {
  KComments.setQuiet(true);   // かるたの読み上げ中はコメントを流さない
  KGimmick.prepare(gimmick, myId);
  currentReadPlayAt = playAt;
  introStarted = false;   // 「読み上げます」が始まるまでは取れない
  // 前の札の判定内訳は、次の札の「読み上げます」が終わる（上の句が始まる）まで表示し続ける（playVoiceReadで消す）
  setGrabLocked(false);   // 次の札が読み上げられ始めたので、お手付きのロックを解除
  myClickedThisRead = false;
  setCurrentPhase('reading');
  hideReadBtn();
  currentReadingYomiText = card ? card.yomi : '';
  $('readingText').textContent = card ? '📢 読み上げ中...' : '—';
  // 自分の端末で正解発表やDJ実況がまだ再生中なら、それが終わるまで詠み上げを
  // 始めない（端末ごとに音声の長さが違うため、ホストの進行に合わせて途中で
  // 打ち切ってしまわないようにする）。
  whenAudioIdle(() => {
    isAnnouncing = false;
    stopDjSpeech();
    if (card) {
      scheduleReadCard(card.id, playAt, () => {
        if (myIsHost) socket.emit('yomi_finished', { cardId: card.id });
      });
    }
  }, 'read', 25000);
});

// ダミー読み（盤面に対応する札が無い読み上げ）。取ろうとすると全員お手付き扱い。
// 再生が終わるまで待ち、ホスト端末がその完了を decoy_finished でサーバーに通知する。
// 教卓PC（進行役）が並べ替えた配置を、全員の画面に反映する
socket.on('layout', ({ layout, by }) => {
  if (by === myId || !isArranging) return;
  if (setServerLayout(layout, Object.keys(layout))) applyLayoutToDom();
});

socket.on('decoy_read', ({ id, yomi, playAt, gimmick }) => {
  KComments.setQuiet(true);
  KGimmick.prepare(gimmick, myId);
  currentReadPlayAt = playAt;
  introStarted = false;
  setGrabLocked(false);
  myClickedThisRead = false;
  setCurrentPhase('decoy');
  hideReadBtn();
  $('readingText').textContent = '📢 読み上げ中...';
  whenAudioIdle(() => {
    isAnnouncing = false;
    stopDjSpeech();
    scheduleDecoyRead(id, playAt, yomi, () => {
      if (myIsHost) socket.emit('decoy_finished');
    });
  }, 'read', 25000);
});

// 次に読む札の音声をサーバーが準備している（waiting=true は、読める札が無くて自動でやり直しているとき）
socket.on('voice_preparing', ({ waiting }) => {
  $('readingText').textContent = waiting ? '⚠ 音声を作れないため待っています（自動でやり直します）' : '🔊 音声を準備中…';
});

// 制限時間（10秒）超過。「そこまで」と案内した後、上の句・下の句で正解を発表する。
// 音声はクライアントにまだ無ければ再生前に取得してから鳴らす（途中で無音にならないため）。
socket.on('time_up', ({ card, decoy, playAt }) => {
  KGimmick.end();
  dropIdleWaiters('read');   // まだ始められていない詠み上げは取り消す
  stopAllAudio();   // ここで世代カウンタをインクリメントする
  const gen = audioGeneration;
  setCurrentPhase('announcing');
  showTimeUpNotif();

  isAnnouncing = true;
  updateReadBtnAvailability();

  const tStart = hiResNow();
  let finished = false;
  const finishTimeUp = () => {
    if (finished) return;
    finished = true;
    KComments.setQuiet(false);
    markVoiceEnd();
    isAnnouncing = false;
    updateReadBtnAvailability();
    tryPlayDjQueue();
    if (myIsHost) socket.emit('announce_finished', { durations: { totalMs: Math.round(hiResNow() - tStart) } });
  };

  let items = null;
  if (!card) {
    // ダミー後も本物の札と同じく：そこまで → 上の句 → 下の句
    if (decoy) items = voiceAnnounceItems(decoy.yomi, decoy.tori || '');
  } else {
    items = voiceAnnounceItems(card.yomi, card.tori);
  }
  if (!items) { finishTimeUp(); return; }
  Voice.preload(items, { ensure: true }).then(() => {
    if (gen !== audioGeneration) return;
    const resumeComments = i => {
      if (i === 0) setTimeout(() => { if (gen === audioGeneration) KComments.setQuiet(false); }, Voice.durationOf(items[0]) * 1000);
    };
    if (!playVoiceItems(items, playAt, gen, finishTimeUp, resumeComments)) finishTimeUp();
  });
});

// 誰かが札を取ったときの一連の流れ。かるた自体は最後まで読み上げてから確定するため、
// この時点でもう読み上げ（警告・読み上げます・上の句）は終わっている。続けて
// 「そこまで」→（間を空けずDJの実況があれば）→（1.5秒）→ 答え合わせ（上の句の再読み上げ・下の句）の順に流す。
// 獲得ポイント・取った人の表示は「そこまで」が鳴り終わったタイミング（DJの実況とほぼ同時）まで隠す。
// DJ・答え合わせの音声は、クライアントにまだ無ければ再生前に取得してから鳴らす
// （無いまま鳴らすと、その部分だけ無音になり「途中で切れた」ように聞こえるため）。
socket.on('card_taken', ({ cardId, by, players, result, contenders, djText, djSegs, seq }) => {
  KGimmick.end();
  dropIdleWaiters('read');   // まだ始められていない詠み上げは取り消す
  stopAllAudio();   // ここで世代カウンタをインクリメントする
  const gen = audioGeneration;
  setCurrentPhase('announcing');
  hideReadBtn();

  isAnnouncing = true;
  updateReadBtnAvailability();

  const finishAll = () => {
    if (gen !== audioGeneration) return;
    markVoiceEnd();
    isAnnouncing = false;
    updateReadBtnAvailability();
    tryPlayDjQueue();
    if (myIsHost) socket.emit('announce_finished', { durations: { totalMs: Math.round(hiResNow() - t0) } });
  };
  const card = KMAP[cardId];
  const timeupSeg = VD.seg(VD.FIXED.timeup);
  const answerSegs = card ? VD.answerSegments(card.yomi, card.tori) : [];
  const hasDjOrig = !!(djSegs && djSegs.length);
  const t0 = hiResNow();

  const reveal = () => {
    if (gen !== audioGeneration) return;
    // ここで初めて「○○が獲得！」・獲得ポイント・札の演出を表示する（DJの実況とほぼ同時にするため）
    KComments.setQuiet(false);
    showTakenNotif(by.name, by.color || '#4a9eff');
    showScorePanel(by, result, contenders);
    updateChips(players);
    const myAward = (contenders || []).find(c => c.id === myId);   // 札を取れなくても点が入っていれば、自分の点を出す
    const el = $(`card-${cardId}`);
    if (el) {
      if (by.id === myId) {
        showFloat(el, '+' + fmtPts(result ? result.awarded : 0), '#00e5a0');
        el.classList.add('correct-mine');
      } else {
        if (myAward) showFloat(el, '+' + fmtPts(myAward.awarded + myAward.bonus), '#00e5a0');
        el.style.borderColor = by.color;
        el.style.color       = by.color;
        el.style.background  = `linear-gradient(160deg,${by.color}28,${by.color}0a)`;
        setCardText(el, `${by.name} が取得！`);
        el.classList.add('correct-other');
      }
      setTimeout(() => {
        el.style.cssText = '';
        el.classList.remove('correct-mine', 'correct-other');
        el.classList.add('removed');
      }, 680);
    }
  };

  // 「そこまで」→（間を空けずDJの実況があれば）→ 1.5秒 → 答え合わせ（上の句の再読み上げ・下の句）を
  // 1本の時間軸にまとめ、全員が同じ開始時刻(announce_go の playAt)から鳴らす。音声の長さは全端末で同じなので、
  // 開始さえ揃えばDJも答え合わせも完全に同時になる。
  const preloadAll = Voice.preload([timeupSeg, ...(hasDjOrig ? djSegs : []), ...answerSegs], { ensure: true }).then(() => {
    if (gen !== audioGeneration) return;
    socket.emit('announce_ready', { seq });   // 準備完了（全員分が揃うとサーバーが announce_go を配る）
  });
  pendingTaken = {
    seq, gen, t0,
    run: (playAt) => {
      if (gen !== audioGeneration) return;
      // 先読みが間に合わなかった端末は、そのDJだけ省略する（他の端末の進行は止めない）
      const useDj = hasDjOrig && Voice.hasAll(djSegs);
      const items = [{ ...timeupSeg, gapAfter: useDj ? 0 : ANNOUNCE_PAUSE_MS }];
      if (useDj) djSegs.forEach((sg, i) => items.push(i === djSegs.length - 1 ? { ...sg, gapAfter: ANNOUNCE_PAUSE_MS } : sg));
      items.push(...answerSegs);
      let revealed = false;
      const doReveal = () => { if (!revealed) { revealed = true; reveal(); } };
      const started = playVoiceItems(items, playAt, gen, finishAll, i => {
        // 「そこまで」が鳴り始めたら、その長さ分だけ待って（＝鳴り終わりと同時に）獲得表示を出す
        if (i === 0) setTimeout(doReveal, Math.max(0, Voice.durationOf(timeupSeg) * 1000));
      });
      if (!started) { doReveal(); finishAll(); }
    },
    ready: preloadAll,
  };
});
// 全員の先読みが揃った（または待ち時間切れ）ので、共通の開始時刻から鳴らす
socket.on('announce_go', ({ seq, playAt }) => {
  const p = pendingTaken;
  if (!p || p.seq !== seq) return;
  pendingTaken = null;
  p.ready.then(() => p.run(playAt));
});

// フライング（上の句の1文字目が読まれる前に定位置の円から出た）
socket.on('flying_penalty', ({ penalty }) => {
  setGrabLocked(true, '🚨 フライング！上の句の1文字目が読み上げられる前にサークルから出ました（次の札まで取れません）');
  showMissPanel(penalty || 0, '🚨 フライング', '上の句の1文字目が読み上げられる前にサークルから出ました。');
});

socket.on('wrong_grab', ({ cardId, penalty }) => {
  setGrabLocked(true);
  showMissPanel(penalty || 0);
  const el = $(`card-${cardId}`);
  if (!el) return;
  showFloat(el, '−' + fmtPts(penalty || 0), '#ff5555');
  el.classList.add('wrong');
  setTimeout(() => el.classList.remove('wrong'), 450);
});

// ロック中に取ろうとした（画面の表示が遅れていた等）場合の保険
socket.on('grab_locked', () => setGrabLocked(true));

socket.on('game_over', ({ players }) => { showGameOver(players); });

// ── 大会モード：試合終了（結果表示）─────────────────────────
// 最後の札の正解発表・DJ実況が終わってから結果画面を出す（音声が終わる前に
// 結果画面へ切り替わって打ち切られないようにする）。
socket.on('event_round_finished', data => whenAudioIdle(() => onEventRoundFinished(data), 'result', 40000));

function onEventRoundFinished(data) {
  stopTimer(); stopAllAudio(); hideReadBtn();
  lastEventRoundResult = data;
  eventShowingHub = false;   // 新しい結果が来たら、まず結果画面から見せる
  speakEventRoundResultDj(data);
  showEventHome();
}

socket.on('event_stage_ready', (data) => {
  eventStage = data.stage;
  lastEventStageReady = data;
  if (data.stage === 'done') isEventMode = false;
  // ホーム画面（lobbyEventSection/lobbyEventGuestSection）が表示中なら、その場で反映する
  if (!$('oLobby').classList.contains('hidden')) renderLobbyEventSection();
});

// 最後の札の正解発表・DJ実況が終わってから結果画面を出す。
// デバッグの「即終了」は読み上げの途中で割り込むため currentPhase が 'reading'/'decoy' の
// まま残ることがあり、それを理由に結果画面のDJ音声が読み上げ中と誤認されて省略されてしまう
// （queueDj 側の「新しい読み上げが始まっていたら重ならないよう捨てる」判定）。round_finished が
// 届いた時点でもう読み上げ中ではないので、ここで明示的にリセットしておく。
socket.on('round_finished', data => {
  setCurrentPhase('waiting');
  whenAudioIdle(() => onRoundFinished(data), 'result', 40000);
});

function onRoundFinished({ round, players, survivorIds, eliminatedIds, survivorCount: sc, isFinal, isRevival, isRevivalIntermediate, revivalRound: rRound, revivalMaxRounds: rMax, eliminatedRevivalIds, isGroupMatch: ig, isGroupMatchIntermediate, groupTier: gt, groupRound: gRound, groupMaxRounds: gMax, humanGroups: hg, cumulativeScores: cs, bottomGroupWinners: bw, middleGroupWinners: mw }) {
  if (!isGroupMatchIntermediate) eliminatedIds.forEach(id => liveEliminatedIds.add(id));
  // 練習モード（このイベントは常に練習モード）では敗退しても観戦モードには移行させない
  if (isGroupMatchIntermediate) {
    // グループ戦中間ラウンド: 脱落者を記録
    eliminatedIds.forEach(id => groupEliminatedIds.add(id));
    if (gRound !== undefined) groupRound     = gRound;
    if (gMax   !== undefined) groupMaxRounds = gMax;
  } else if (isRevivalIntermediate) {
    // 復活戦中間ラウンド: 脱落者を記録、まだ復活戦は続く
    eliminatedIds.forEach(id => revivalEliminatedIds.add(id));
    if (rRound !== undefined) revivalRound      = rRound;
    if (rMax   !== undefined) revivalMaxRounds  = rMax;
  } else if (isRevival) {
    // 復活戦最終ラウンド
    survivorIds.forEach(id => liveEliminatedIds.delete(id));
    isRevivalMode        = false;
    myIsRevivalSpectator = false;
    revivalEliminatedIds = new Set();
  }
  if (ig && !isGroupMatchIntermediate) {
    isGroupMatch        = false;
    myIsGroupSpectator  = false;
    groupParticipantIds = new Set();
    groupEliminatedIds  = new Set();
  }
  if (hg) humanGroups = hg;
  if (gt) groupTier   = gt;
  if (bw !== undefined) bottomGroupWinners = bw;
  if (mw !== undefined) middleGroupWinners = mw;
  showRoundResult(round, players, survivorIds, eliminatedIds, sc, isFinal, isRevival, ig, gt, isRevivalIntermediate, rRound, rMax, isGroupMatchIntermediate, gRound, gMax);

  // 練習モードの結果画面ではDJが各自の順位を読み上げる
  if (!isEventMode && !ig && !isRevival && !isRevivalIntermediate && !isGroupMatchIntermediate) {
    speakRoundResultDj(round, players, new Set([...survivorIds, ...eliminatedIds]));
  }
}

// 「惜しい」を流す条件：順位に関係なく、3位との点差がこの点数以内（約1枚分。server.js の NEAR_POINTS と同じ）
const DJ_CLOSE_MAX_DIFF  = 500;

// DJが名前を呼ぶときは学年・クラスのタグなしの名前を使う（サーバー側 djName と同じ）
const rawName = p => (p && (p.rawName || p.name)) || '';

// 大会モードの結果画面のDJ音声（各端末で、その端末のユーザー自身の結果に合わせて読み上げる）。
// 通過・復活・（最終試合の）3位のボーダーから何位以内なら「惜しい」扱いにするか
const DJ_EVENT_CLOSE_RANK_WINDOW = 5;
// 最終試合の結果だけは順位ではなく点差で判定する：4位以下で3位との点差がこの点数以内なら「惜しい」
const DJ_FINAL_CLOSE_MAX_DIFF = 400;

function speakEventRoundResultDj(data) {
  const players = data.players || {};
  const me = players[myId];
  const name = me ? rawName(me) : '';
  const scoreOf = id => (players[id] || {}).score || 0;
  let segs = null;

  if (data.isFinal) {
    const ranking = data.finalRanking || [];
    const idx = ranking.indexOf(myId);
    if (idx === 0)      segs = VD.eventChampionSegments(name, scoreOf(myId));
    else if (idx === 1) segs = VD.eventRunnerUpSegments(name, scoreOf(myId));
    else if (idx === 2) segs = VD.eventThirdPlaceSegments(name, scoreOf(myId));
    else if (idx !== -1) {
      const diff = ranking.length > 2 ? scoreOf(ranking[2]) - scoreOf(myId) : 0;
      segs = (diff > 0 && diff <= DJ_FINAL_CLOSE_MAX_DIFF)   // 同点（点差0）のときは点差を言わない
        ? VD.eventFinalCloseSegments(name, diff)
        : VD.eventRankedSegments(name, scoreOf(myId), idx + 1);
    }
    // 最終試合は、自分の結果（対象者のみ）に続けて、全員へ締めの案内を流す。
    // 1つの queueDj にまとめ、自分の結果の最後の部品に gapAfter を付けて
    // 締めの案内の前に1.5秒の間を取る（対象外の人は締めの案内だけを流す）。
    setTimeout(() => {
      const closing = VD.eventCeremonyClosingSegments();
      if (segs && segs.length) {
        const combined = segs.slice(0, -1).concat({ ...segs[segs.length - 1], gapAfter: 1500 }, closing);
        queueDj(combined.map(s => s.text).join(''), combined);
      } else {
        queueDj(closing.map(s => s.text).join(''), closing);
      }
    }, 300);
    return;
  }

  if (data.stage === 'main') {
    const passers = data.passers || [], losers = data.losers || [];
    if (passers.includes(myId)) {
      segs = VD.eventPassedSegments(name, data.roundNumber);
    } else {
      const closeIdx = losers.indexOf(myId);
      if (closeIdx !== -1 && closeIdx < DJ_EVENT_CLOSE_RANK_WINDOW && passers.length) {
        segs = VD.eventMainCloseSegments(name, Math.max(0, scoreOf(passers[passers.length - 1]) - scoreOf(myId)));
      } else if (closeIdx !== -1) {
        segs = VD.eventEliminatedSegments(name);
      }
    }
  } else if (data.stage === 'revival') {
    const revived = data.revived || [], stillOut = data.stillOut || [];
    if (revived.includes(myId)) {
      segs = VD.eventRevivedSegments(name);
    } else {
      const closeIdx = stillOut.indexOf(myId);
      if (closeIdx !== -1 && closeIdx < DJ_EVENT_CLOSE_RANK_WINDOW && revived.length) {
        segs = VD.eventRevivalCloseSegments(name, Math.max(0, scoreOf(revived[revived.length - 1]) - scoreOf(myId)));
      } else if (closeIdx !== -1) {
        segs = VD.eventStillOutSegments(name);
      }
    }
  }

  // showEventHome() 内の stopAllAudio() 直後に話し始めると取りこぼすことがあるため少し待つ
  if (segs) {
    const text = segs.map(s => s.text).join('');
    setTimeout(() => queueDj(text, segs), 300);
    return;
  }
  // 自分がこの試合の対象外（観戦者）なら、ラウンド終了だけ簡潔に案内する
  const stageLabel = data.stage === 'revival' ? '敗者復活戦' : '本戦';
  const specSegs = VD.eventSpectatorRoundEndSegments(stageLabel, data.roundNumber);
  setTimeout(() => queueDj(specSegs.map(s => s.text).join(''), specSegs), 300);
}

// 試合結果画面のDJ音声（各端末で、その端末のユーザー自身の順位に合わせて読み上げる）。
// 順位は結果画面のランキングと同じく、CPUを含む全参加者の中での順位。
function speakRoundResultDj(round, players, participantIds) {
  const sorted = Object.entries(players)
    .filter(([id, p]) => participantIds.has(id) && (p.isBot || p.joined))
    .sort(KRank.compareEntries);

  // 優先度：3位以内「おめでとうございます」→ 3位との点差が約1枚分(3万点)以内なら「惜しい」→「○回戦終了です」。
  // 順位そのものは問わない（何位でも、3位との差が3万点以内なら惜しいを流す）。
  // 上の条件を満たしたら、それ以降のメッセージは読み上げない（1つだけ流す）。
  let line = `${round}回戦終了です。お疲れ様でした。`;
  let lineSegs = VD.roundEndSegments(round);

  // 結果画面の順位表示と同じ数え方（同点でも順位は分ける）にする。
  const ranks = KRank.listRanks(sorted);
  const myIdx = sorted.findIndex(([id]) => id === myId);
  if (myIdx !== -1) {
    const rank  = ranks[myIdx];
    const score = sorted[myIdx][1].score;
    if (rank === 1) {
      line = `おめでとうございます。あなたは${spokenPoints(score)}で${rank}位です。`;
      lineSegs = VD.resultCongratsSegments(score, rank);
    } else if ((rank === 2 || rank === 3) && sorted[0][1].score > score) {   // 1位と同点のときは点差を言わない
      // 1位との点差を常に伝える（しきい値なし）
      const diff = sorted[0][1].score - score;
      const name = rawName(sorted[myIdx][1]);
      line = `惜しい。${name}さん。あと${spokenPoints(diff)}で優勝でした。`;
      lineSegs = VD.resultNearWinSegments(name, diff);
    } else {
      // 入賞圏内（3位以内）で一番下の人との差。順位の上限は設けない。
      let podiumIdx = -1;
      ranks.forEach((r, i) => { if (r <= 3) podiumIdx = i; });
      if (podiumIdx !== -1) {
        const diff = sorted[podiumIdx][1].score - score;
        if (diff > 0 && diff <= DJ_CLOSE_MAX_DIFF) {
          line = `惜しい。あと${spokenPoints(diff)}で${ranks[podiumIdx]}位でした。`;
          lineSegs = VD.resultCloseSegments(diff, ranks[podiumIdx]);
        }
      }
    }
  }
  // showRoundResult() 内の cancel() 直後に話し始めると取りこぼすことがあるため少し待つ
  setTimeout(() => queueDj(line, lineSegs), 300);
}

socket.on('back_to_lobby', ({ players, postTournament: pt, humanGroups: hg, bottomGroupWinners: bw, middleGroupWinners: mw }) => {
  gameStarted          = false;
  syncGrabAvailability();
  myIsSpectator        = false;
  myIsRevivalSpectator = false;
  myIsGroupSpectator   = false;
  isRevivalMode        = false;
  isGroupMatch         = false;
  groupTier            = null;
  groupParticipantIds  = new Set();
  liveEliminatedIds    = new Set();
  currentRound         = 1;
  liveTotalCards       = 10;
  // ポストトーナメント状態を同期（start_game まで保持）
  if (pt !== undefined) postTournament = pt;
  if (hg !== undefined) humanGroups    = hg;
  if (bw !== undefined) bottomGroupWinners = bw;
  if (mw !== undefined) middleGroupWinners = mw;
  updateChips(players);
  openLobby(players);
});

// ── 観戦画面のリアクション・チャット（対局中の画面には出さない）──────────
const SPEC_REACTIONS = ['👏', '🔥', '😲', '😆', '😭', '🎉', '💪', '❤️'];
let specWarnTimer = null;

function clearSpectatorChat() {
  KComments.clear();
  KComments.setQuiet(false);
  const warn = $('specChatWarn');
  if (warn) warn.textContent = '';
}

// コメント表示のオン・オフ（観戦者・競技者それぞれの端末で切り替える）
function renderCommentToggle() {
  const btn = $('commentToggleBtn');
  const on = KComments.isEnabled();
  btn.textContent = on ? '💬 コメント：オン' : '💬 コメント：オフ';
  btn.setAttribute('aria-pressed', String(on));
}
function toggleComments() {
  KComments.setEnabled(!KComments.isEnabled());
  renderCommentToggle();
}
renderCommentToggle();
function showChatWarn(msg) {
  const warn = $('specChatWarn');
  if (!warn) return;
  warn.textContent = msg;
  if (specWarnTimer) clearTimeout(specWarnTimer);
  specWarnTimer = setTimeout(() => { warn.textContent = ''; }, 4000);
}
(function initSpectatorSocial() {
  const bar = $('specReactBar');
  if (bar) {
    SPEC_REACTIONS.forEach(e => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'spec-react-btn';
      b.textContent = e;
      b.addEventListener('click', () => socket.emit('spectator_reaction', { emoji: e }));
      bar.appendChild(b);
    });
  }
  const form = $('specChatForm');
  if (form) {
    form.addEventListener('submit', ev => {
      ev.preventDefault();
      const input = $('specChatInput');
      const text = input.value.trim();
      if (!text) return;
      socket.emit('spectator_chat', { text });
    });
  }
})();

socket.on('spectator_chat', ({ id, name, color, text }) => {
  KComments.comment({ name, color, text, isMe: id === myId });
  if (id !== myId) return;
  const input = $('specChatInput');
  if (input) input.value = '';
  if (KComments.isQuiet() && KComments.isEnabled()) showChatWarn('送信しました。読み上げが終わってから流れます');
});
socket.on('chat_rejected', ({ message }) => showChatWarn(message || 'このメッセージは送信できません'));
socket.on('spectator_reaction', ({ emoji, name, color }) => KComments.effect(() => {
  const layer = $('reactFloat');
  if (!layer) return;
  const el = document.createElement('div');
  el.className = 'react-float';
  el.style.left = (8 + Math.random() * 80) + '%';
  el.innerHTML = '<span></span><small></small>';
  el.querySelector('span').textContent = emoji;
  const small = el.querySelector('small');
  small.textContent = name;
  small.style.color = color || '';
  layer.appendChild(el);
  setTimeout(() => el.remove(), 2700);
}));

socket.on('connect_error', () => {
  $('readingText').textContent = 'サーバーに接続できません。ページを更新してください。';
});

// ── 緊急停止（管理画面から）──────────────────────────────
// 停止要求があっても、いま鳴っている読み上げ・DJなどの音声が終わるまでは画面を変えない。
// サーバーが「停止中」にした時点で、自分の音声が終わっていれば（終わるのを待って）お知らせを出す。
const PAUSE_MSG_STOP   = '現在トラブル対応中です。ゲーム再開までしばらくお待ちください。';
const PAUSE_MSG_RESUME = 'まもなくゲームを再開します。席について待っていてください。';
let pauseInfo = { requested: false, active: false, resumeAt: 0 };
let pauseTick = null;
function renderPauseOverlay() {
  const ov = $('oPause');
  if (!ov) return;
  if (!pauseInfo.active) { ov.classList.add('hidden'); if (pauseTick) { clearInterval(pauseTick); pauseTick = null; } return; }
  $('pauseMsg').textContent = pauseInfo.resumeAt ? PAUSE_MSG_RESUME : PAUSE_MSG_STOP;
  ov.classList.remove('hidden');
  if (pauseTick) { clearInterval(pauseTick); pauseTick = null; }
  const cnt = $('pauseCount');
  const upd = () => {
    if (!pauseInfo.resumeAt) { cnt.textContent = ''; return; }
    cnt.textContent = Math.max(0, Math.ceil((pauseInfo.resumeAt - (hiResNow() + serverOffset)) / 1000)) + '秒';
  };
  upd();
  if (pauseInfo.resumeAt) pauseTick = setInterval(upd, 250);
}
socket.on('pause_state', (st) => {
  const wasActive = pauseInfo.active;
  pauseInfo = st || { requested: false, active: false, resumeAt: 0 };
  // 緊急停止から再開するときは、ゲーム開始時と同様に、次の読み上げの前にテスト音声を流して音を揃え直す
  // （長く止めていた間に、端末ごとの音声のタイミングがずれるため）。大会モードのみ（練習モードは流さない）。
  if (wasActive && !pauseInfo.active && (isEventMode || BOT_LINK)) { soundCheckPending = true; soundCheckRunning = false; }
  dropIdleWaiters('pause');
  if (pauseInfo.active && !wasActive) {
    // 自分の端末の音声（読み上げ・正解発表・DJ）が終わってから表示する
    whenAudioIdle(renderPauseOverlay, 'pause', 25000);
  } else {
    renderPauseOverlay();
  }
});
