'use strict';
const { app, BrowserWindow, Tray, Menu, nativeImage, powerMonitor, ipcMain, dialog, systemPreferences, shell, Notification, screen, safeStorage } = require('electron');
const path = require('path');
const fs = require('fs');
const Store = require('./src/store');
const engine = require('./src/engine');
const projectsLib = require('./src/projects');
const learnLib = require('./src/learn');
const calendarLib = require('./src/calendar');
const meetingsLib = require('./src/meetings');
const sheetsLib = require('./src/sheets');
const projSheetLib = require('./src/projectSheet');
const recoruLib = require('./src/recoru');
const recoruPostLib = require('./src/recoruPost');
const recoruBotLib = require('./src/recoruBot');
const recoruPunchLib = require('./src/recoruPunch');
const collisionsLib = require('./src/collisions');
const policyLib = require('./src/policy');
const restoreLib = require('./src/restore');
const keywordsLib = require('./src/keywords');
const projectEditLib = require('./src/projectEdit');
const folderCheckLib = require('./src/folderCheck');
const reassignLib = require('./src/reassign');
const Watcher = require('./src/watcher');
const { Sync } = require('./src/sync');
const { seedTeam } = require('./src/demo');

let win = null;
let tray = null;
let store = null;
let quitting = false;

// ---- 稼働トラッカー(実データ検知) ------------------------------------
// powerMonitor.getSystemIdleTime() をポーリングして稼働区間を組み立てる。
// 生のサンプルはメモリ内のみ。永続化は「稼働区間(何時〜何時)」だけ。
const SAMPLE_MS = 15 * 1000;
const SAMPLE_MIN = SAMPLE_MS / 60000;
let currentKey = null;
let currentInterval = null; // {s,e} 進行中の稼働区間
let sampleTimer = null;
let forcedIdle = false;     // スリープ/ロック中
let sampling = false;

// ---- 案件トラッキング(オプトイン) ------------------------------------
// 前面ウィンドウのタイトルはメモリ上で案件判定に使うのみで、原文は保存しない。
let activeWinFn = null;
let activeWinTried = false;
let currentWork = null;     // {projectId, code, name, via, app} | null
let curUnc = null;          // 進行中の未分類ブロック {s, e, tokenCounts}
let teamStatsCache = [];    // チームメンバーの学習統計(同期で取得、メモリのみ)
let sync = null;            // Firebase同期
let watcher = null;         // フォルダ監視
let recentFolderHit = null; // { folder, pid, ts } 直近のファイル更新による案件検知
let lastPrivateWhy = null;
let recentHit = null;       // { pid, ts } 直近に案件を判定できた時刻(手段を問わない)。AIツール操作中の継続計上に使う

// AIツール(デスクトップアプリ名 / ブラウザのタブタイトル)
const AI_APP = /^(ChatGPT|Claude|Antigravity|Cursor|Codex|Gemini|Perplexity|Copilot|Windsurf|Microsoft Copilot)\b/i;
const AI_TITLE = /(ChatGPT|Claude|Gemini|Perplexity|Copilot|NotebookLM|Antigravity|Google AI Studio)/i;
function isAiFg(fg) {
  if (!fg) return false;
  return AI_APP.test(fg.app || '') || AI_TITLE.test(fg.title || '');
}

/** macOSの画面収録権限。granted以外のときはactive-winを呼ばない(権限アラート連発防止) */
function screenPermission() {
  if (process.platform !== 'darwin') return 'granted';
  try { return systemPreferences.getMediaAccessStatus('screen'); } catch (e) { return 'unknown'; }
}

async function getForeground() {
  // タイトル判定がオフの場合、active-winを一切呼ばない(権限ダイアログを出さない)
  if (settings().titleDetect !== true) return null;
  if (screenPermission() !== 'granted') return null; // 権限未反映の間は取得しない
  if (!activeWinTried) {
    activeWinTried = true;
    try { activeWinFn = require('active-win'); } catch (e) { activeWinFn = null; }
  }
  if (!activeWinFn) return null;
  try {
    const w = await activeWinFn();
    if (!w) return null;
    return { title: w.title || '', app: (w.owner && w.owner.name) || '' };
  } catch (e) { return null; }
}

/** フォルダ監視: 案件フォルダ内のファイル更新を検知して案件を対応づける */
function onFolderHit(folder0) {
  // 「ikiiki0008_名称」のような小文字・混在のフォルダも、コード部分を大文字にして案件コードと照合する
  const folder = folderCheckLib.normalizeFolderName(folder0);
  const hit = projectsLib.matchText(folder, store.data.projects);
  if (hit) {
    recentFolderHit = { folder, pid: hit.id, ts: Date.now() };
  } else {
    // フォルダは検知したが未登録の案件コード → 案内(頻度を抑えて1時間に1回)
    const now = Date.now();
    if (now - (onFolderHit.lastWarn || 0) > 3600000) {
      onFolderHit.lastWarn = now;
      const code = (folder0.match(/^([A-Z]+\d+)_/) || [])[1]; // 小文字のフォルダ(img2_ など)は案件と限らないので案内しない
      if (code) notify('未登録の案件フォルダを検知', `${folder} を検知しましたが、案件コード ${code} が未登録です。案件タブで登録すると計上されます。`);
    }
  }
}

function startWatcher() {
  if (watcher) watcher.stop();
  watcher = new Watcher(onFolderHit);
  const roots = (settings().watchRoots || []).filter(Boolean);
  if (roots.length) watcher.start(roots);
}

function syncUnc(day) {
  if (!curUnc) return;
  const rec = { s: curUnc.s, e: curUnc.e, tokens: projectsLib.topTokens(curUnc.tokenCounts), hint: curUnc.hint || null };
  const last = day.unclassified[day.unclassified.length - 1];
  if (last && last.s === curUnc.s) day.unclassified[day.unclassified.length - 1] = rec;
  else day.unclassified.push(rec);
}

function flushUnclassified(day) {
  if (curUnc) { syncUnc(day); curUnc = null; }
}

// オンライン会議の判定(アプリ名 or タイトル)
const MEETING_APP = /\b(zoom|teams|webex|around|whereby|discord)\b/i;
const MEETING_TITLE = /(google meet|meet\.google|zoom meeting|microsoft teams|オンライン会議|ビデオ会議|ウェビナー|webinar|会議中|ミーティング|打ち合わせ|打合せ|定例|mtg\b)/i;
function isMeetingFg(fg) {
  if (!fg) return false;
  return MEETING_APP.test(fg.app || '') || MEETING_TITLE.test(fg.title || '');
}
function isMeetingCal(combinedCal, now) {
  return (combinedCal || []).some(ev => ev.s <= now && now < ev.e && (ev.kind === 'internal' ||
    /(会議|ミーティング|mtg|打ち合わせ|打合せ|定例|meeting|オンライン)/i.test(ev.summary || '')));
}

/** 案件外の予定(社内会議・撮影/ロケハン)中なら、その区分の時間として day.categoryMin に計上。計上したら区分を返す */
function addCategoryMin(day, now, combinedCal) {
  const kind = calendarLib.activeKindAt(combinedCal || dayCalendar(day, day.date), now);
  if (!kind) return null;
  day.categoryMin = day.categoryMin || {};
  day.categoryMin[kind] = (day.categoryMin[kind] || 0) + SAMPLE_MIN;
  return kind;
}

let lastLearnMin = 0;
let lastMeetingLog = 0;

function trackWork(day, now, fg) {
  const combinedCal = dayCalendar(day, day.date);

  // オンライン会議の記録(実働=タイトル検知を優先、カレンダー予定を補足)
  if (settings().detectMeetings !== false && (isMeetingFg(fg) || isMeetingCal(combinedCal, now))) {
    day.meetingMin = (day.meetingMin || 0) + SAMPLE_MIN;
    if (now - lastMeetingLog > 10 * 60000) {
      lastMeetingLog = now;
      logEvent(day, `オンライン会議を検知(${engine.fmtTime(now)})`);
    }
  }

  const text = (fg && fg.title) || '';
  let hit = projectsLib.classify({
    title: text, calendar: combinedCal, now, projects: store.data.projects, userName: settings().userName
  });
  // タイトルで判定できない場合、直近のファイル更新で検知した案件を「継続」計上する。
  // 最後のファイル更新から stickyMin 分以内は同じ案件とみなし、別案件のファイルが
  // 更新されると自動で切り替わる(フォルダ監視の継続方式)。
  const stickyMs = (settings().folderStickyMin || 30) * 60000;
  let viaFolder = false;
  if (!hit && recentFolderHit && now - recentFolderHit.ts <= stickyMs) {
    const p = store.data.projects.find(p => p.id === recentFolderHit.pid);
    if (p && p.active !== false) { hit = { id: p.id, code: p.code, name: p.name, via: 'folder' }; viaFolder = true; }
  }
  // AIツール(ChatGPT/Claude/Antigravity等)操作中:
  //  タイトルに案件コードがあればそれで判定済み。無ければ直前に判定できた案件を継続計上
  //  (AIへの相談・生成は、直前まで作業していた案件の続きであることが多いため)
  const ai = isAiFg(fg);
  if (ai) day.aiMin = (day.aiMin || 0) + SAMPLE_MIN;
  if (!hit && ai && recentHit && now - recentHit.ts <= (settings().aiStickyMin || 30) * 60000) {
    const p = store.data.projects.find(p => p.id === recentHit.pid);
    if (p && p.active !== false) hit = { id: p.id, code: p.code, name: p.name, via: 'ai-tool' };
  }
  if (hit) {
    if (hit.via !== 'ai-tool') recentHit = { pid: hit.id, ts: now };
    day.projectMin[hit.id] = (day.projectMin[hit.id] || 0) + SAMPLE_MIN;
    currentWork = { projectId: hit.id, code: hit.code, name: hit.name, via: hit.via, app: fg ? fg.app : '' };
    flushUnclassified(day);
    // 確定判定から動向を弱く学習(1分に1回)。フォルダ判定時はタイトル語句を学習して精度向上
    const nowMin = Math.floor(now / 60000);
    if (fg && text && hit.via !== 'ai-tool' && nowMin !== lastLearnMin) {
      lastLearnMin = nowMin;
      learnLib.learn(store.data.learnStats, {
        tokens: projectsLib.tokenize(text), ts: now, projectId: hit.id, weight: viaFolder ? 2 : 1
      });
    }
    return;
  }
  // 案件が判定できず、案件外の予定(社内会議・撮影/ロケハン)中 → その区分として計上(推論より予定を優先)
  const kind = addCategoryMin(day, now, combinedCal);
  if (kind) {
    currentWork = { projectId: null, category: kind, app: fg ? fg.app : '' };
    flushUnclassified(day);
    return;
  }
  currentWork = { projectId: null, app: fg ? fg.app : '' };
  if (!fg || (!fg.title && !fg.app)) return; // 権限なし・取得失敗
  const tokens = projectsLib.tokenize(text);

  // 動向学習による推論(個人+チーム統計、会議の余韻を加味)
  const carryPid = learnLib.carryProject(combinedCal, now,
    (t) => projectsLib.matchText(t, store.data.projects));
  const guess = learnLib.infer(
    [store.data.learnStats, ...teamStatsCache],
    { tokens, ts: now, carryPid, projects: store.data.projects }
  );
  if (guess && guess.p >= learnLib.AUTO_THRESHOLD && guess.p - guess.second >= 0.3) {
    const p = store.data.projects.find(p => p.id === guess.pid);
    if (p) {
      day.projectMin[p.id] = (day.projectMin[p.id] || 0) + SAMPLE_MIN;
      currentWork = { projectId: p.id, code: p.code, name: p.name, via: 'ai', app: fg.app, pct: Math.round(guess.p * 100) };
      flushUnclassified(day);
      return;
    }
  }

  // 未分類ブロックへ(AI候補があればヒントとして保持)
  if (curUnc && now - curUnc.e <= 5 * engine.MIN) {
    curUnc.e = now;
  } else {
    flushUnclassified(day);
    curUnc = { s: now, e: now, tokenCounts: {} };
  }
  for (const t of tokens) curUnc.tokenCounts[t] = (curUnc.tokenCounts[t] || 0) + 1;
  curUnc.hint = guess ? { pid: guess.pid, pct: Math.round(guess.p * 100) } : (curUnc.hint || null);
  syncUnc(day);
}

function settings() { return store.data.settings; }

/** デスクトップ通知(設定でオフ可) */
function notify(title, body) {
  if (settings().notifications === false) return;
  try {
    if (Notification.isSupported()) new Notification({ title, body }).show();
  } catch (e) { /* 通知不可環境では無視 */ }
}

/** 未提出リマインド(今日以外でpendingの日) */
function remindPending() {
  const n = Object.values(store.data.days).filter(d =>
    d.date !== currentKey && d.status === 'pending' && d.estimation && d.estimation.start).length;
  if (n > 0) notify('未提出の勤怠があります', `${n}日分が未提出です。履歴タブから確認・提出してください。`);
}

/** 予算工数アラート: 消化80% / 100%で1回ずつ通知 */
function consumedMinOf(pid) {
  let total = 0;
  for (const d of Object.values(store.data.days)) total += (d.projectMin || {})[pid] || 0;
  const myId = (settings().sync || {}).memberId;
  const rt = store.data.remoteTeam;
  if (rt) for (const m of rt.members || []) {
    if (m.id === myId) continue;
    for (const d of Object.values(m.days || {})) total += (d.projectMin || {})[pid] || 0;
  }
  return total;
}

function checkBudgets() {
  let changed = false;
  for (const p of store.data.projects) {
    if (p.active === false || (p.status || 'active') !== 'active' || !p.budgetHours) continue;
    const pct = consumedMinOf(p.id) / 60 / p.budgetHours;
    if (pct >= 1 && !p.alert100) {
      p.alert100 = true; changed = true;
      notify('⚠ 予算工数を超過しました', `${p.code} ${p.name}: 消化率 ${Math.round(pct * 100)}%(予算 ${p.budgetHours}h)`);
    } else if (pct >= 0.8 && !p.alert80) {
      p.alert80 = true; changed = true;
      notify('予算工数の消化が80%に達しました', `${p.code} ${p.name}: 消化率 ${Math.round(pct * 100)}%(予算 ${p.budgetHours}h)`);
    }
  }
  if (changed) { store.save(); pushUpdate(); }
}

/**
 * 監視フォルダの点検: 未登録 / 見つからない(外付け・NAS未接続) / 制作担当の案件フォルダが監視範囲に無い
 * 監視範囲内のフォルダ名(CODE_名称)は30分ごとに走査(深さ3まで)してキャッシュする。
 * フォルダの登録・作成・制作から外れた直後は rescanFolders() で即再走査する。
 */
let folderScan = { at: 0, codes: new Set() };
function existingRoots() {
  return (settings().watchRoots || []).filter(r => { try { return r && fs.existsSync(r); } catch (_) { return false; } });
}
function rescanFolders() { folderScan = { at: Date.now(), codes: folderCheckLib.scanCodes(existingRoots()) }; }
function folderStatus({ maxAgeMs = 30 * 60000 } = {}) {
  const roots = (settings().watchRoots || []).filter(Boolean);
  const existing = existingRoots();
  const missing = roots.filter(r => !existing.includes(r));
  if (Date.now() - folderScan.at > maxAgeMs) rescanFolders();
  const s = settings();
  if (folderCheckLib.migrateSnooze(s)) store.save();
  const all = folderCheckLib.missingFolderProjects(store.data.projects, s.userName, folderScan.codes, { snooze: s.folderSnooze, includeSnoozed: true });
  const unregistered = all.filter(p => !p.snoozed);
  return {
    noRoots: roots.length === 0, missing, unregistered,
    snoozedCount: all.length - unregistered.length,
    allMissingCodes: all.map(p => p.code),
    // 一部の監視フォルダが未接続のときは「無い」と断定できない(そのドライブ内にあるかもしれない)
    reliable: roots.length > 0 && missing.length === 0,
    defaultParent: existing[0] || '',
    trackWork: !!s.trackWork
  };
}
/** 案件の追加・同期で制作担当の案件が増えたときに、少し待ってから点検(新規分の個別通知) */
function scheduleFolderCheck(ms = 15000) {
  clearTimeout(scheduleFolderCheck.t);
  scheduleFolderCheck.t = setTimeout(() => { try { checkFolders(); } catch (_) {} }, ms);
}
function checkFolders() {
  let st = folderStatus();
  const s = settings();
  const today = engine.dayKey(Date.now(), s.dayStartHour);
  // 1) 新たに「フォルダなし」になった制作担当の案件を1件ずつ通知(最大3件+ほかN件)。再起動しても同じ案件は再通知しない
  let sentNew = false;
  if (st.reliable && s.userName) {
    let plan = folderCheckLib.planNotifications(st.unregistered, s.folderNotified, today);
    if (plan.toNotify.length && Date.now() - folderScan.at > 60000) { // 通知の前に最新の状態で確認
      st = folderStatus({ maxAgeMs: 0 });
      plan = folderCheckLib.planNotifications(st.unregistered, s.folderNotified, today);
    }
    for (const p of plan.toNotify) {
      notify(`案件フォルダがありません: ${p.code} ${p.name}`.slice(0, 80),
        `制作にあなたの名前がありますが、案件フォルダ(${p.code}_…)が監視フォルダ内に見つかりません。「今日の勤務」からフォルダを登録・作成するか、制作から外れてください。`);
    }
    if (plan.more) notify('案件フォルダがありません', `ほか${plan.more}件の制作担当の案件にもフォルダがありません。「今日の勤務」で確認してください。`);
    sentNew = plan.toNotify.length > 0;
    if (JSON.stringify(plan.notified) !== JSON.stringify(s.folderNotified || {})) { s.folderNotified = plan.notified; store.save(); }
  }
  // 2) 1日1回のまとめ通知(未登録・未接続・未作成が続いている状態)
  if (s.folderNoticeDay === today) return;
  let msg = null;
  if (st.noRoots) msg = '監視する案件フォルダが未登録です。このままでは案件ごとの作業時間(工数)が記録されません。設定してください。';
  else if (st.missing.length) msg = `監視フォルダが見つかりません(外付けドライブ・NASが未接続?): ${st.missing.map(r => path.basename(r)).join(', ')}。接続するまで工数が記録されません。`;
  else if (st.unregistered.length && !sentNew) msg = `制作担当の案件のフォルダが監視範囲にありません: ${st.unregistered.slice(0, 5).map(p => p.code).join(', ')}${st.unregistered.length > 5 ? ` ほか${st.unregistered.length - 5}件` : ''}。工数が記録されない可能性があります。`;
  if (!msg && !sentNew) return;
  s.folderNoticeDay = today;
  store.save();
  if (msg) notify('案件フォルダの登録をお願いします', msg);
}

// ---- 会社ポリシー・総管理者 ------------------------------------------------
function pol() { return policyLib.effective(store.data.policy); }

/** ポリシーの検知パラメータを設定へ強制反映(各自は変更不可) */
function applyPolicyParams() {
  const p = pol().params;
  const s = settings();
  let changed = false;
  for (const k of Object.keys(p)) if (s[k] !== p[k]) { s[k] = p[k]; changed = true; }
  if (changed && currentKey) reestimate(currentKey);
  return changed;
}

let adminUntil = 0;                 // 総管理者モードの有効期限(メモリのみ。再起動でロック)
let adminFails = { n: 0, until: 0 }; // 連続失敗のロックアウト
const ADMIN_SESSION_MS = 30 * 60000;
function adminUnlocked() { return Date.now() < adminUntil; }

/** ポリシーを保存(同期中はチーム全体へ) */
async function savePolicy(next) {
  store.data.policy = { ...(store.data.policy || {}), ...next, updatedAt: Date.now(), updatedBy: settings().userName };
  applyPolicyParams();
  store.save();
  if (sync && sync.enabled()) await sync.setDoc('meta/policy', store.data.policy);
  pushUpdate();
}

/** 私用判定(A+B+C)。私用ならその理由、仕事なら null */
function privateReason(now, key, fg, day) {
  const p = pol();
  if ((settings().privateUntil || 0) > now) return 'mode';                // C) 私用モード
  if (day && meetingsLib.openMeeting(day.calendar)) return null;          // 社内会議を記録中は仕事(明示操作を優先)
  if (policyLib.privateAppHit(fg, p)) return 'app';                       // B) 私用アプリ・サイト
  if (policyLib.inWorkWindow(now, key, p)) return null;                   // 勤務時間帯は従来どおり
  // A) 時間外・休日は「仕事の証拠」がある時だけ稼働
  return hasWorkEvidence(now, key, fg, day) ? null : 'offhours';
}

/** 仕事の証拠: 仕事用アプリ / AIツール / 会議 / 案件の判定 / 案件フォルダの更新 */
function hasWorkEvidence(now, key, fg, day) {
  const p = pol();
  if (policyLib.isWorkApp(fg, p) || isAiFg(fg) || isMeetingFg(fg)) return true;
  const cal = dayCalendar(day, key);
  if (isMeetingCal(cal, now)) return true;
  if (projectsLib.classify({ title: (fg && fg.title) || '', calendar: cal, now, projects: store.data.projects, userName: settings().userName })) return true;
  if (recentFolderHit && now - recentFolderHit.ts <= (settings().folderStickyMin || 30) * 60000) return true;
  return false;
}

/**
 * 勤務時間内でも「仕事の証拠がない稼働」が60分以上続いた区間を記録(マウス自動操作ツール等の検知)。
 * 前面ウィンドウを取得できる時(タイトル判定オン)だけ判定する。勤怠からは差し引かず、管理者に表示する。
 */
const NO_EVIDENCE_MIN = 60;
let noEv = null; // { s, e } 進行中の「証拠なし」区間
function trackNoEvidence(day, now, key, fg, counted) {
  const judgeable = counted && fg;
  if (judgeable && !hasWorkEvidence(now, key, fg, day)) {
    if (!noEv || now - noEv.e > settings().mergeGapMin * engine.MIN) noEv = { s: now, e: now };
    else noEv.e = now;
    if (noEv.e - noEv.s >= NO_EVIDENCE_MIN * 60000) {
      day.noEvidence = day.noEvidence || [];
      const last = day.noEvidence[day.noEvidence.length - 1];
      if (last && last.s === noEv.s) last.e = noEv.e;
      else { day.noEvidence.push({ s: noEv.s, e: noEv.e }); logEvent(day, `仕事の証拠がない操作が${NO_EVIDENCE_MIN}分以上続いています(${engine.fmtTime(noEv.s)}〜)`); }
      day.noEvidenceMin = Math.round(day.noEvidence.reduce((a, b) => a + (b.e - b.s) / 60000, 0));
    }
  } else if (counted) {
    noEv = null; // 証拠あり → 区間リセット(判定不能時は維持)
  }
}

// ---- 工数の付け替え指示 -------------------------------------------------
async function applyReassignOrders() {
  if (!sync || !sync.enabled()) return;
  const myId = (settings().sync || {}).memberId;
  const doc = (await sync.getDoc('meta/reassign')) || { orders: [] };
  const orders = doc.orders || [];
  const s = settings();
  const todo = reassignLib.pendingFor(orders, myId, s.appliedReassign);
  if (todo.length) {
    const report = (await sync.getDoc(`reassignDone/${myId}`)) || {};
    const byId = Object.fromEntries(store.data.projects.map(p => [p.id, p]));
    const lbl = (pid) => pid ? `${(byId[pid] || {}).code || pid}` : '工数から外す';
    for (const o of todo) {
      const moved = reassignLib.applyOrder(store.data.days, o);
      s.appliedReassign = [...(s.appliedReassign || []), o.id];
      report[o.id] = { min: moved, at: Date.now() };
      const day = store.day(currentKey || engine.dayKey(Date.now(), s.dayStartHour));
      logEvent(day, `総管理者の指示で工数を付け替えました: ${lbl(o.fromPid)} → ${lbl(o.toPid)}(${o.from}〜${o.to}・${engine.fmtDur(moved)})`);
    }
    store.save();
    await sync.setDoc(`reassignDone/${myId}`, report);
    await sync.pushSummary(store.data.days, null, store.data.rules);
    notify('工数が付け替えられました', `総管理者の指示で ${todo.length}件の工数の付け替えを反映しました。`);
  }
  // 総管理者の画面用(指示一覧と各メンバーの反映状況)
  const done = {};
  for (const r of await sync.listDocs('reassignDone')) done[r.id] = r.data;
  store.data.reassign = { orders, done };
}

/** みなし残業(既定45h)に対する当月の残業状況 */
function overtimeStatus(days = store.data.days) {
  const today = currentKey || engine.dayKey(Date.now(), settings().dayStartHour);
  const ym = today.slice(0, 7);
  const limitMin = (settings().minashiHours || 45) * 60;
  const ot = recoruLib.monthOvertime(days, ym, today);
  return { ...ot, ym, limitMin, level: recoruLib.overtimeLevel(ot, limitMin) };
}

/** 段階が上がったときだけ通知(月ごと・段階ごとに1回) */
function checkOvertime() {
  const st = overtimeStatus();
  if (st.level === 'ok') return;
  const s = settings();
  if (!s.otAlert || s.otAlert.ym !== st.ym) s.otAlert = { ym: st.ym, sent: [] };
  if (s.otAlert.sent.includes(st.level)) return;
  s.otAlert.sent.push(st.level);
  store.save();
  const h = (m) => engine.fmtDur(m);
  const msg = {
    pace: ['残業が多めのペースです', `今月の残業 ${h(st.overtimeMin)}。このペースだと月末に約${h(st.forecastMin)}となり、みなし残業${h(st.limitMin)}を超える見込みです。`],
    warn: ['みなし残業の80%に達しました', `今月の残業 ${h(st.overtimeMin)} / ${h(st.limitMin)}。月末予測 ${h(st.forecastMin)}。`],
    over: ['⚠ みなし残業を超えました', `今月の残業 ${h(st.overtimeMin)} がみなし残業${h(st.limitMin)}を超えています。上長に相談してください。`]
  }[st.level];
  notify(msg[0], msg[1]);
}

function logEvent(day, msg) {
  day.events.push({ t: Date.now(), msg });
  if (day.events.length > 200) day.events.shift();
}

function persistInterval(day) {
  if (!currentInterval) return;
  const last = day.intervals[day.intervals.length - 1];
  if (last && last.s === currentInterval.s) last.e = currentInterval.e;
  else day.intervals.push({ ...currentInterval });
}

/** この端末の利用者ID(チーム未設定時の予定作成者ID)。初回に生成して保存 */
function localUserId() {
  const s = settings();
  if (!s.localUserId) { s.localUserId = 'u' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8); store.save(); }
  return s.localUserId;
}
/** 予定の作成者情報: チーム同期中はそのチームの memberId、未設定ならローカルID */
function calCreator() {
  const sy = settings().sync || {};
  const id = (sy.enabled && sy.memberId) || localUserId();
  const used = settings().calCreatorIds = settings().calCreatorIds || [];
  if (!used.includes(id)) used.push(id); // チーム脱退後も自分の予定を本人として扱えるよう記録
  return { id, name: settings().userName };
}
/** 本人判定用: ローカルID + 参加した全チームの memberId(チーム参加前に作った予定も本人として編集できる) */
function calMe() {
  const s = settings();
  const ids = [localUserId(), (s.sync || {}).memberId, ...(s.teamProfiles || []).map(t => t.memberId), ...(s.calCreatorIds || [])].filter(Boolean);
  return { ids: [...new Set(ids)], name: s.userName };
}

/** ICSインポート分・突発の社内会議(記録中は終了=今) + 共有カレンダー(自分に関係する予定)を結合 */
function dayCalendar(day, key) {
  return [
    ...meetingsLib.forEngine(day.calendar, Date.now(), meetingsLib.MAX_MIN, SAMPLE_MS),
    ...calendarLib.eventsForEngine(store.data.calEvents, key, settings().userName, store.data.projects)
  ];
}

function reestimate(key) {
  const day = store.day(key);
  const prev = day.estimation;
  const calendar = dayCalendar(day, key);
  // 突発の社内会議がPC稼働の範囲の外へはみ出す分(会議から直帰した等)も勤務に含める
  const nowTs = Date.now();
  const spans = calendar.filter(meetingsLib.isAdhoc).map(ev => ({ s: ev.s, e: Math.min(ev.e, nowTs) }));
  const extra = meetingsLib.extraIntervals(spans, day.intervals);
  day.estimation = engine.estimate(
    { ...day, intervals: [...(day.intervals || []), ...extra], calendar }, store.data.rules, settings());
  if (!prev && day.estimation.start) logEvent(day, `始業を検知(${engine.fmtTime(day.estimation.start)} PC稼働)`);
  return day.estimation;
}

function pushUpdate() {
  if (win && !win.isDestroyed()) win.webContents.send('state:update', buildState());
}

/**
 * 1日分を確定。
 * @param stale true = アプリ終了・再起動などで「記録中」のまま残っていた過去日(自動提出しない)
 */
function finalizeDay(key, stale = false) {
  const day = store.day(key);
  if (day.status !== 'recording') return;
  autoCloseMeeting(day, key, '日付が変わったため自動終了'); // 念のため(通常は closeStaleMeetings で終了済み)
  reestimate(key);
  day.status = 'pending';
  const est = day.estimation;
  const conf = est ? est.confidence : 'LOW';
  // 休日・長時間の日は、人が確認してから提出する(本人の設定で自動提出にもできる)。
  // 「記録中のまま残っていた日」(PCを閉じた・スリープしたまま日付が変わった日)は記録自体は揃っているため、通常どおり判定する
  const reasons = recoruLib.reviewReasons(key, est, autoSubmitReviewOpts());
  day.reviewReasons = reasons;
  if (est && est.start && !reasons.length && engine.shouldAutoSubmit(settings().submitMode, conf)) {
    submitDay(key, true);
  }
  logEvent(day, `${stale ? '記録中のまま残っていた日を' : '本日分を'}確定(信頼度: ${conf}${reasons.length ? ' / 要確認: ' + reasons.join('・') : ''})`);
  if (est && est.start && !stale) {
    notify(
      day.status === 'submitted' ? '勤怠を自動提出しました' : '勤怠の確認をお願いします',
      `${key} ${engine.fmtTime(est.start)}〜${engine.fmtTime(est.end)} 実働${engine.fmtDur(est.workMin)}` +
      (day.status === 'submitted' ? '' : `(${reasons.length ? reasons.join('・') : '信頼度: ' + conf} — 履歴タブから確認して提出してください)`)
    );
  }
}

/** 自動提出の前に人の確認を求める条件(本人の設定)。reviewHolidays=false で休日も自動、reviewLongMin=0 で長時間チェックなし */
function autoSubmitReviewOpts() {
  const s = settings();
  return { holiday: s.reviewHolidays !== false, longMin: s.reviewLongMin === 0 ? 0 : (s.reviewLongMin || 720) };
}

/** 今日より前で「記録中」のまま残っている日をすべて確定(アプリ終了・PC再起動で日付を跨いだ場合の取りこぼし対策) */
function finalizeStaleDays(todayKey) {
  const stale = Object.keys(store.data.days).filter(k => k < todayKey && store.data.days[k].status === 'recording');
  for (const k of stale) finalizeDay(k, true);
  if (stale.length) {
    store.save();
    const left = stale.filter(k => store.data.days[k].status !== 'submitted');
    if (left.length) notify('勤怠の確認をお願いします', `${left.map(k => k.slice(5).replace('-', '/')).join('、')} の勤怠が未提出です。履歴タブで確認して提出してください。`);
  }
}

/**
 * 推定ロジック修正(v0.12: マイルール/予定が空白全体を稼働扱いにしていた不具合)後の再計算。
 * 自動提出された日(承認前)だけを対象に、差が15分以上あれば「未提出」に戻して確認を促す。
 * 手動で提出・修正した日、承認済みの日は変更しない。
 */
function recheckAutoSubmitted() {
  if (settings().engineFixV12) return;
  let n = 0;
  for (const [key, day] of Object.entries(store.data.days)) {
    if (day.status !== 'submitted' || !day.submitted || !day.submitted.auto || day.correction) continue;
    const before = day.submitted.workMin || 0;
    const est = reestimate(key);
    if (!est || est.start == null || Math.abs((est.workMin || 0) - before) < 15) continue;
    day.status = 'pending';
    day.reviewReasons = ['推定ロジック修正で再計算'];
    logEvent(day, `推定ロジックの修正により再計算しました(実働 ${engine.fmtDur(before)} → ${engine.fmtDur(est.workMin)})。確認して再提出してください`);
    n++;
  }
  settings().engineFixV12 = true;
  store.save();
  if (n) notify('勤怠を再計算しました', `マイルールの適用範囲の不具合を修正し、自動提出済みの${n}日分を再計算しました。履歴タブで確認して再提出してください。`);
}

function submitDay(key, auto = false) {
  const day = store.day(key);
  const est = day.correction || day.estimation;
  if (!est || est.start == null) return { ok: false, error: '提出できる推定結果がありません' };
  day.status = 'submitted';
  day.submittedAt = Date.now();
  delete day.reviewReasons;
  // 本人修正で実働が30分以上増えた場合は総管理者の承認が必要(承認までは集計にPCログの推定値を使う)
  const delta = day.correction && day.estimation ? Math.round((day.correction.workMin || 0) - (day.estimation.workMin || 0)) : 0;
  const needsApproval = delta >= 30;
  day.submitted = {
    start: est.start, end: est.end,
    workMin: est.workMin, breakMin: est.breakMin, auto,
    breaks: (est.breaks || []).map(b => ({ s: b.s, e: b.e, kind: b.kind })), // 休憩時刻の書き出し用
    ...(day.correction ? { corrDeltaMin: delta } : {}),
    ...(needsApproval ? { needsApproval: true } : {})
  };
  if (needsApproval) {
    logEvent(day, `実働を${delta}分増やす修正のため、総管理者の承認待ちです(承認まではPCログの推定値で集計)`);
    notify('修正した勤怠は承認待ちです', `${key} 実働 +${engine.fmtDur(delta)} の修正は総管理者の承認後に反映されます。`);
  }
  logEvent(day, auto ? '自動提出しました' : '手動で提出しました');
  store.save();
  return { ok: true };
}

async function sample() {
  if (sampling) return;
  sampling = true;
  try {
    const now = Date.now();
    const idleSec = forcedIdle ? Infinity : powerMonitor.getSystemIdleTime();
    const inputActive = idleSec < settings().idleThresholdSec;
    const key = engine.dayKey(now, settings().dayStartHour);
    // 前面ウィンドウ(タイトル判定オン時のみ取得)。私用判定と案件判定の両方に使う
    const fg = inputActive ? await getForeground() : null;

    // 日付ロールオーバー: 前日を確定して自動提出判定
    if (currentKey && key !== currentKey) {
      const prev = store.day(currentKey);
      if (currentInterval) { persistInterval(prev); currentInterval = null; }
      flushUnclassified(prev);
      closeStaleMeetings(key, now, false); // 終了し忘れの社内会議は前日のうちに閉じる(翌日へまたがせない)
      finalizeDay(currentKey);
    }
    if (key !== currentKey) {
      if (!currentKey) closeStaleMeetings(key, now, true); // 起動直後: 前回から残っている社内会議を整理
      finalizeStaleDays(key); // 起動直後・日付変更時に取りこぼしを確定
    }
    currentKey = key;
    const day = store.day(key);

    // 私用判定: 私用モード / 私用アプリ / 時間外・休日で仕事の証拠なし → 稼働に数えない
    const why = inputActive ? privateReason(now, key, fg, day) : null;
    const active = inputActive && !why;
    if (why) {
      day.privateMin = (day.privateMin || 0) + SAMPLE_MIN;
      day.privateBy = day.privateBy || {};
      day.privateBy[why] = (day.privateBy[why] || 0) + SAMPLE_MIN;
      if (lastPrivateWhy !== why) logEvent(day, { mode: '私用モード中', app: '私用アプリ・サイトを検知', offhours: '時間外・休日で仕事の証拠がないため私用扱い' }[why] + `(${engine.fmtTime(now)}〜)`);
    }
    lastPrivateWhy = why;
    trackNoEvidence(day, now, key, fg, active);
    // 打刻は私用判定(時間外・休日の証拠なし)に関係なく実際の操作で判定する。私用モード中だけは除く
    recoruPunchTick(now, inputActive && !((settings().privateUntil || 0) > now));

    if (active) {
      if (currentInterval && now - currentInterval.e <= settings().mergeGapMin * engine.MIN) {
        currentInterval.e = now;
      } else {
        if (currentInterval) persistInterval(day);
        currentInterval = { s: now, e: now };
        if (day.intervals.length > 0) logEvent(day, `稼働を再検知(${engine.fmtTime(now)})`);
      }
      persistInterval(day);
    } else if (currentInterval && now - currentInterval.e > settings().mergeGapMin * engine.MIN) {
      persistInterval(day);
      currentInterval = null;
      logEvent(day, `操作の空白を検知(${engine.fmtTime(now)}〜)`);
    }

    // 案件トラッキング(オプトイン時のみ前面ウィンドウを参照)
    if (active && settings().trackWork) {
      trackWork(day, now, fg);
    } else if (!active) {
      flushUnclassified(day);
      currentWork = null;
      // 無操作(私用判定ではない)でも、案件外の予定中はPCを離れて会議・撮影している時間として区分に計上
      // (突発の社内会議を記録中は trackAdhocMeeting が計上するので二重に数えない)
      if (!inputActive && settings().trackWork && !meetingsLib.openMeeting(day.calendar)) addCategoryMin(day, now);
    }
    trackAdhocMeeting(day, now, active);

    reestimate(key);
    store.save();
    pushUpdate();
    updateTray();
  } finally { sampling = false; }
}

function startTracker() {
  sample();
  sampleTimer = setInterval(sample, SAMPLE_MS);
  powerMonitor.on('suspend', () => { forcedIdle = true; noteSystem('スリープを検知'); recoruPunchAway('suspend'); });
  // シャットダウン: 退勤を打刻(夜間は確認)してから終了(macOS/Linux。打刻が済むまで終了を少し待ってもらう)
  powerMonitor.on('shutdown', (e) => {
    const p = recoruPunchAway('shutdown');
    if (!p) return;
    try { e.preventDefault(); } catch (_) {}
    Promise.race([p, new Promise(r => setTimeout(r, 90000))]).finally(() => { quitting = true; app.quit(); });
  });
  powerMonitor.on('resume', () => { forcedIdle = false; noteSystem('復帰を検知'); sample(); });
  powerMonitor.on('lock-screen', () => { forcedIdle = true; noteSystem('画面ロックを検知'); recoruPunchAway('lock'); });
  powerMonitor.on('unlock-screen', () => { forcedIdle = false; noteSystem('ロック解除を検知'); sample(); });
}

function noteSystem(msg) {
  if (!currentKey) return;
  logEvent(store.day(currentKey), msg);
}

// ---- レコル自動転記 -------------------------------------------------------
// 前日までの勤怠を、ワンクリックでレコルの勤務表へ転記する。
// 起動30秒後・スリープ復帰/ロック解除(1分デバウンス)・毎日の時刻(既定9:30)に候補があれば確認を出し、
// 「レコルに転記する」ボタン = 本人の確認として、非表示ウィンドウでレコルを操作する(src/recoruBot.js)。
// パスワードは safeStorage で暗号化して保存し、画面(renderer)には一切渡さない。
let recoruSessionPw = '';  // safeStorage が使えない環境では、このセッションの間だけメモリに保持
let recoruPosting = false;
let recoruPromptState = { open: false, at: 0 };
let recoruNotif = null;    // GCで click が失われないよう保持
let recoruTrig = { lastAt: 0, timeFiredDate: '' };
const RECORU_PROMPT_TTL = 30 * 60000;

function recoruCred() {
  const c = settings().recoruCred || {};
  return { contractId: c.contractId || '', authId: c.authId || '', passwordEnc: c.passwordEnc || '' };
}
function recoruEncryptionOk() {
  try { return safeStorage.isEncryptionAvailable(); } catch (_) { return false; }
}
function recoruPassword() {
  const c = recoruCred();
  if (c.passwordEnc && recoruEncryptionOk()) {
    try { return safeStorage.decryptString(Buffer.from(c.passwordEnc, 'base64')); } catch (_) { /* 別PCからの移行などで復号できない */ }
  }
  return recoruSessionPw || '';
}
function recoruHasCred() {
  const c = recoruCred();
  return !!(c.contractId && c.authId && (c.passwordEnc || recoruSessionPw));
}
function recoruCandidates() {
  return recoruPostLib.candidateKeys(store.data.days, todayKeyNow(), settings().recoruPosted || {});
}
function recoruPreview(keys) {
  return keys.map(k => {
    const d = store.data.days[k];
    const v = recoruPostLib.dayValues(k, d);
    return v && { ...v, status: d.status };
  }).filter(Boolean);
}
/** 画面用(パスワードは送らない) */
function recoruState() {
  const s = settings(), c = recoruCred();
  const keys = s.recoruEnabled && !s.recoruPunchEnabled ? recoruCandidates() : [];
  return {
    enabled: !!s.recoruEnabled,
    postTime: s.recoruPostTime || '09:30',
    skipFilled: s.recoruSkipFilled !== false,
    showWindow: !!s.recoruShowWindow,
    cred: { contractId: c.contractId, authId: c.authId, hasPassword: !!(c.passwordEnc || recoruSessionPw), sessionOnly: !c.passwordEnc && !!recoruSessionPw },
    encryption: recoruEncryptionOk(),
    ready: recoruHasCred(),
    posting: recoruPosting,
    candidates: recoruPreview(keys),
    log: s.recoruLog || [],
    lastOkDay: recoruPostLib.lastOkDay(s.recoruPosted),
    punch: {
      enabled: !!s.recoruPunchEnabled,
      busy: recoruPunchBusy,
      status: recoruStatusToday(),
      idleMin: recoruPunchLib.IDLE_MIN, promptWaitMin: recoruPunchLib.PROMPT_WAIT_MIN,
      days: recoruPunchLib.summary(punchState(), Array.from({ length: 7 }, (_, i) => recoruPostLib.addDays(recoruPunchLib.punchKey(Date.now()), -i)))
    }
  };
}

/** 起動・復帰・時刻のトリガー。候補があり確認が出ていなければ、通知(またはウィンドウ表示中ならその場)で確認を出す */
function recoruTrigger(reason) {
  if (!store || !settings().recoruEnabled || settings().recoruPunchEnabled) return; // 打刻モード中は転記の確認を出さない
  const d = recoruPostLib.triggerDecision(reason, Date.now(), recoruTrig, { postTime: settings().recoruPostTime || '09:30' });
  if (!d.fire) return;
  recoruTrig = d.st;
  if (recoruPosting || !recoruHasCred()) return;
  if (recoruPromptState.open && Date.now() - recoruPromptState.at < RECORU_PROMPT_TTL) return;
  const keys = recoruCandidates();
  if (!keys.length) return;
  recoruPrompt(keys.length);
}
function recoruPrompt(n) {
  recoruPromptState = { open: true, at: Date.now() };
  buildTrayMenu();
  const openModal = () => {
    if (!win || win.isDestroyed()) return;
    win.show(); win.focus();
    win.webContents.send('recoru:prompt');
  };
  const shown = win && !win.isDestroyed() && win.isVisible() && !win.isMinimized();
  if (shown && win.isFocused()) { openModal(); return; }
  // 表示中(背面)なら確認画面を先に開いておく(フォーカスは奪わない)
  if (shown) win.webContents.send('recoru:prompt');
  // レコル連携は本人が有効にした機能のため、通知設定がオフでもこの確認は出す
  try {
    if (Notification.isSupported()) {
      recoruNotif = new Notification({ title: '昨日の勤怠をレコルに転記しますか？', body: `${n}日分の勤怠があります。クリックして内容を確認し、「レコルに転記する」を押してください。` });
      recoruNotif.on('click', openModal);
      recoruNotif.on('close', () => { recoruPromptState.open = false; });
      recoruNotif.show();
      return;
    }
  } catch (_) {}
  openModal();
}

/**
 * 転記の実行(ボタン = 本人の確認)。未提出・差し戻しの日は先に提出してアプリとレコルを一致させる。
 * @param keys 対象の日(省略時は候補すべて。候補に無い日は無視)
 */
async function recoruPostNow(keys) {
  if (recoruPosting) return { ok: false, error: 'レコルへの転記を実行中です' };
  if (!recoruHasCred()) return { ok: false, error: 'レコルのログイン情報(契約ID・ログインID・パスワード)を設定してください' };
  const cands = recoruCandidates();
  keys = Array.isArray(keys) ? keys.filter(k => cands.includes(k)).sort() : cands;
  if (!keys.length) return { ok: false, error: '転記する日がありません' };
  recoruPosting = true;
  recoruPromptState.open = false;
  buildTrayMenu(); pushUpdate();
  const pre = []; // 転記前に判明した失敗(値を作れない日)
  try {
    const out = await recoruBotLib.run({
      mode: 'post',
      cred: { ...recoruCred(), password: recoruPassword() },
      overwrite: settings().recoruSkipFilled === false,
      show: !!settings().recoruShowWindow,
      log: (m) => console.log('[recoru]', m),
      prepare: async () => {
        // ログインできてから提出する(ログイン失敗で提出だけ進むのを避ける)
        let submitted = 0;
        for (const k of keys) {
          const d = store.data.days[k];
          if (d && (d.status === 'pending' || d.status === 'rejected')) {
            const r = submitDay(k);
            if (r.ok) { submitted++; logEvent(d, 'レコルへの転記のため提出しました'); }
          }
        }
        if (submitted) { store.save(); pushUpdate(); }
        const items = [];
        for (const k of keys) {
          const v = recoruPostLib.dayValues(k, store.data.days[k]);
          if (!v) pre.push({ key: k, status: 'fail', reason: '記録がありません' });
          else if (v.error) pre.push({ key: k, status: 'fail', reason: v.error });
          else items.push(v);
        }
        return items;
      }
    });
    const results = [...pre, ...(out.results || [])].sort((a, b) => a.key.localeCompare(b.key));
    const s = settings();
    s.recoruPosted = recoruPostLib.applyResults(s.recoruPosted || {}, results, Date.now(), { todayKey: todayKeyNow() });
    s.recoruLog = recoruPostLib.appendLog(s.recoruLog, results, Date.now());
    for (const r of results) {
      const d = store.data.days[r.key];
      if (d) logEvent(d, `レコル転記: ${{ ok: '転記しました', skip: 'スキップ', fail: '失敗' }[r.status]}${r.reason ? '(' + r.reason + ')' : ''}${r.rk && r.rk.work ? ` レコル 休憩${r.rk.break} 労働${r.rk.work}` : ''}`);
    }
    store.save();
    const summary = results.length ? recoruPostLib.summaryText(results) : '';
    if (!(win && win.isVisible())) {
      notify(out.error ? 'レコルへの転記ができませんでした' : 'レコルへの転記が終わりました', out.error || summary);
    }
    return { ok: !out.error && results.every(r => r.status !== 'fail'), error: out.error || '', login: !!out.login, results, summary };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e).slice(0, 200), results: [] };
  } finally {
    recoruPosting = false;
    buildTrayMenu(); pushUpdate();
  }
}

// ---- レコル リアルタイム打刻 -------------------------------------------------
// レコルで本人が勤務表を編集できない(打刻のみの)運用向け。操作を検知したその時刻に、ホームの「出勤」「退勤」を押す。
// 時刻はさかのぼらない。打刻メモは入力しない(判定は src/recoruPunch.js)。
let recoruPunchBusy = false;
let recoruPunchMissKey = '';
function punchState() {
  const s = settings();
  if (!s.recoruPunch || typeof s.recoruPunch !== 'object') s.recoruPunch = recoruPunchLib.emptyState();
  return s.recoruPunch;
}
function recoruPunchOn() { return !!(store && settings().recoruPunchEnabled && recoruHasCred()); }
function recoruPunchTick(now, active) {
  if (!recoruPunchOn()) return;
  const key = recoruPunchLib.punchKey(now);
  if (recoruPunchMissKey !== key) { recoruPunchMissKey = key; recoruPunchNotifyMissed(key); }
  const a = recoruPunchLib.tick(punchState(), { now, active, inFlight: recoruPunchBusy || recoruPosting });
  if (!a) return;
  if (a.kind === 'in') { recoruPunchConfirmIn(a); return; } // 出勤は毎回確認してから打刻
  if (a.kind === 'prompt') recoruPunchPrompt(a, now);
  else {
    if (a.reason === 'noanswer' && recoruPunchDialog) { try { recoruPunchDialog.abort(); } catch (_) {} }
    recoruPunchDo(a, now);
  }
}
/** 画面ロック・スリープ・シャットダウン。打刻(または夜間のシャットダウン確認)をする場合は Promise を返す */
function recoruPunchAway(reason) {
  if (!recoruPunchOn() || recoruPunchBusy || recoruPosting) return null;
  const a = recoruPunchLib.away(punchState(), { now: Date.now(), reason });
  if (!a) return null;
  if (a.kind === 'confirm') return recoruPunchConfirmShutdown(a);
  return recoruPunchDo(a, Date.now());
}

/**
 * 出勤を打刻する前に確認(押した時刻で打刻)。
 * 「打刻しない」: 平日は1時間後に操作があれば再び確認、土日・祝日はその日はもう確認しない
 */
const RECORU_IN_REASK_MIN = 60;
let recoruPunchAskingIn = '';
function recoruPunchConfirmIn(a) {
  if (recoruPunchAskingIn === a.key) return;
  const cur = recoruStatusToday();
  if (cur && cur.state !== 'off') { // レコルで既に出勤している(手動・スマホなど)
    recoruPunchLib.record(punchState(), { kind: 'in', key: a.key, now: Date.now(), status: 'ok', reason: `レコルで出勤済み(${cur.time} ${cur.kind})` });
    store.save(); pushUpdate();
    return;
  }
  recoruPunchAskingIn = a.key;
  const holiday = recoruLib.dayType(a.key) !== 'work';
  try { if (process.platform === 'darwin') app.focus({ steal: true }); } catch (_) {}
  dialog.showMessageBox({
    type: 'question', title: '全自動勤怠管理くん',
    message: holiday ? '今日は休日です。レコルに出勤を打刻しますか？' : 'レコルに出勤を打刻しますか？',
    detail: '仕事を始める場合は「出勤を打刻する」を押してください(押した時刻で打刻します)。\n' +
      (holiday ? '「打刻しない」を選ぶと、今日は自動では確認しません。' : `「打刻しない」を選ぶと、${RECORU_IN_REASK_MIN}分後に操作があれば再び確認します。`) +
      '\n後から打刻する場合は、画面左の「⏱ レコルの打刻」から打刻できます。',
    buttons: ['出勤を打刻する', '打刻しない'], defaultId: 0, cancelId: 1, noLink: true
  }).then(({ response }) => {
    if (response === 0) return recoruPunchDo({ kind: 'in', key: a.key }, Date.now());
    const now = Date.now();
    recoruPunchLib.record(punchState(), { kind: 'in', key: a.key, now, status: 'declined',
      reason: holiday ? '休日のため打刻しない' : '打刻しないを選択', retryAt: holiday ? 0 : now + RECORU_IN_REASK_MIN * 60000 });
    store.save(); pushUpdate();
  }).catch(() => {}).finally(() => { recoruPunchAskingIn = ''; });
}

/** 深夜(0〜5時)の1時間おきの確認。30分答えがなければ次のサンプリングで退勤(recoruPunchLib.tick) */
let recoruPunchDialog = null;
function recoruPunchPrompt(a, now) {
  recoruPunchLib.promptShown(punchState(), { key: a.key, now });
  store.save();
  const ctl = new AbortController();
  recoruPunchDialog = ctl;
  try { if (process.platform === 'darwin') app.focus({ steal: true }); } catch (_) {}
  dialog.showMessageBox({
    type: 'question', title: '全自動勤怠管理くん',
    message: '深夜残業となりますが作業を続けますか？',
    detail: `「いいえ」を押すと、今の時刻でレコルに退勤を打刻します。\n${recoruPunchLib.PROMPT_WAIT_MIN}分以内に答えがない場合も退勤を打刻します。`,
    buttons: ['はい(作業を続ける)', 'いいえ(退勤する)'], defaultId: 0, cancelId: 0, noLink: true, signal: ctl.signal
  }).then(({ response }) => {
    if (ctl.signal.aborted) return;
    const b = recoruPunchLib.promptAnswer(punchState(), { key: a.key, now: Date.now(), answer: response === 1 ? 'no' : 'yes' });
    store.save();
    if (b) recoruPunchDo(b, Date.now());
  }).catch(() => {}).finally(() => { if (recoruPunchDialog === ctl) recoruPunchDialog = null; });
}

/** シャットダウン: 退勤するか確認(1分答えがなければ退勤) */
async function recoruPunchConfirmShutdown(a) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 60 * 1000);
  let out = true;
  try {
    try { app.focus({ steal: true }); } catch (_) {}
    const { response } = await dialog.showMessageBox({
      type: 'question', title: '全自動勤怠管理くん',
      message: 'レコルに退勤を打刻しますか？',
      detail: 'PCを終了します。今の時刻で退勤を打刻します(1分以内に答えがない場合も打刻します)。',
      buttons: ['退勤を打刻する', '打刻しない(この後も作業する)'], defaultId: 0, cancelId: 0, noLink: true, signal: ctl.signal
    });
    out = ctl.signal.aborted || response === 0;
  } catch (_) { out = true; } finally { clearTimeout(timer); }
  if (!out) return { ok: true, skipped: true };
  return recoruPunchDo({ kind: 'out', key: a.key, reason: 'shutdown' }, Date.now());
}
/** 退勤を打刻できないまま日が変わった日を知らせる(レコルで修正の申請が必要) */
function recoruPunchNotifyMissed(todayKey) {
  for (const m of recoruPunchLib.missedOuts(punchState(), todayKey)) {
    punchState().days[m.key].missNotified = true;
    notify('レコルの退勤打刻ができていません', `${m.key.slice(5).replace('-', '/')} は退勤を打刻できないまま終了しました(最後の操作 ${recoruPunchLib.hm(m.lastActiveAt)})。レコルで打刻修正を申請してください。`);
  }
}
async function recoruPunchDo(a, now, { manual = false } = {}) {
  if (recoruPunchBusy || recoruPosting) return { ok: false, error: 'レコルを操作中です' };
  const label = a.kind === 'in' ? '出勤' : '退勤';
  recoruPunchBusy = true;
  buildTrayMenu(); pushUpdate();
  let r;
  const runBot = async (at, force) => {
    try {
      const out = await recoruBotLib.run({
        mode: 'punch', punch: { kind: a.kind, memo: '', now: at, force }, // 打刻メモは空のまま
        cred: { ...recoruCred(), password: recoruPassword() },
        show: !!settings().recoruShowWindow, timeoutMs: 90 * 1000,
        log: (m) => console.log('[recoru]', m)
      });
      return out.punch || { status: 'fail', reason: out.error || '打刻できませんでした' };
    } catch (e) {
      return { status: 'fail', reason: String((e && e.message) || e).slice(0, 200) };
    }
  };
  try {
    r = await runBot(now, false);
    if (r.status === 'exists') {
      // 今日すでに同じ打刻がある → 上書きするか確認(自動打刻は1分答えがなければ上書きしない)
      const over = await recoruConfirmOverwrite(label, r.existing, manual);
      if (over) { now = Date.now(); r = await runBot(now, true); }
      else r = { status: 'ok', reason: `レコルにはすでに今日の${label}(${r.existing})が記録されているため、上書きしませんでした`, log: r.log };
    }
  } finally { recoruPunchBusy = false; buildTrayMenu(); }
  recoruPunchLib.record(punchState(), { kind: a.kind, key: a.key, now, status: r.status, reason: r.reason || '', rk: r.rk || null });
  if (r.log) recoruSetStatus(recoruPunchLib.statusFromLog(r.log, Date.now()));
  else if (r.status !== 'fail') {
    const kindLabel = a.kind === 'in' ? '出勤' : '退勤';
    recoruSetStatus(recoruPunchLib.statusFromLog([{ m: new Date(now).getMonth() + 1, d: new Date(now).getDate(), time: recoruPunchLib.hm(now), kind: kindLabel }], Date.now()));
  }
  const t = recoruPunchLib.hm(now);
  const d = store.data.days[a.key];
  if (d) logEvent(d, `レコル${label}打刻 ${t}${manual ? '(手動)' : ''}: ${{ ok: '完了', unverified: '押したが記録を確認できず', fail: '失敗' }[r.status]}${r.reason ? '(' + r.reason + ')' : ''}`);
  store.save();
  pushUpdate();
  // レコル連携は本人が有効にした機能のため、通知設定に関係なく結果を知らせる
  const body = r.status === 'fail'
    ? `${t} の${label}打刻に失敗しました: ${r.reason}。${manual ? '' : '少し後に自動でやり直します。'}続けて失敗する場合はレコルで手動で打刻してください。`
    : r.status === 'unverified' ? `${t} に${label}ボタンを押しましたが、記録を確認できませんでした。レコルの勤務表を確認してください。`
      : r.reason ? `${r.reason}。` : `${t} にレコルへ${label}を打刻しました。`;
  try { if (Notification.isSupported()) new Notification({ title: `レコル ${label}打刻`, body, silent: r.status === 'ok' }).show(); } catch (_) {}
  return { ok: r.status !== 'fail', status: r.status, reason: r.reason || '', time: t };
}
/** 今日すでに出勤/退勤の記録がある場合に、上書きするか確認。手動は答えるまで待つ、自動は1分で「上書きしない」 */
async function recoruConfirmOverwrite(label, existing, manual) {
  const ctl = new AbortController();
  const timer = manual ? null : setTimeout(() => ctl.abort(), 60 * 1000);
  try {
    try { if (process.platform === 'darwin') app.focus({ steal: true }); } catch (_) {}
    const { response } = await dialog.showMessageBox({
      type: 'warning', title: '全自動勤怠管理くん',
      message: `レコルにはすでに今日の${label}(${existing})が記録されています。上書きしますか？`,
      detail: `「上書きする」を押すと、押した時刻で${label}を打刻し直します。\n「上書きしない」を選ぶと、${existing} の記録をそのまま残します。` +
        (manual ? '' : '\n1分以内に答えがない場合は上書きしません。'),
      buttons: ['上書きする', '上書きしない'], defaultId: 1, cancelId: 1, noLink: true, signal: ctl.signal
    });
    return !ctl.signal.aborted && response === 0;
  } catch (_) { return false; } finally { if (timer) clearTimeout(timer); }
}
/** レコルのホーム(出勤・退勤・休憩・戻りのボタン)を開く。ログインは自動打刻と共有 */
let recoruHomeWin = null;
function recoruOpenHome() {
  if (recoruHomeWin && !recoruHomeWin.isDestroyed()) { recoruHomeWin.show(); recoruHomeWin.focus(); return; }
  recoruHomeWin = new BrowserWindow({
    width: 560, height: 480, title: 'レコルの打刻',
    webPreferences: { partition: recoruBotLib.PARTITION, contextIsolation: true, sandbox: true, nodeIntegration: false }
  });
  recoruHomeWin.webContents.setWindowOpenHandler(({ url }) => { shell.openExternal(url); return { action: 'deny' }; });
  // ホームでは打刻ボタン(出勤・退勤・休憩・戻り)の部分だけを残す。ログイン画面などはそのまま表示
  let loginTries = 0, goHome = false;
  recoruHomeWin.webContents.on('did-finish-load', async () => {
    const w = recoruHomeWin;
    if (!w || w.isDestroyed()) return;
    // レコルの再ログイン(時間切れ)は、自動打刻と同じ保存済みのログイン情報で自動ログインする
    try {
      if (loginTries < 2 && await recoruHomeAutoLogin(w)) { loginTries++; goHome = true; return; }
    } catch (_) {}
    if (goHome && !/\/ap\/home\/?/.test(w.webContents.getURL())) { goHome = false; w.loadURL(recoruBotLib.HOME_URL).catch(() => {}); return; }
    goHome = false;
    // 打刻ログから今の状態(出勤中・休憩中・退勤中)を求め、押せるボタンだけを残す(隠す前に読む)
    let status = null;
    const existing = {}; // 今日すでにある出勤・退勤の時刻(押す前に上書きの確認を出す)
    try {
      const log = await w.webContents.executeJavaScript(`(function(){ if (!window.__dk) (${recoruBotLib.pageLib.toString()})(); return __dk.punchLog(); })()`);
      if (log) {
        const now = Date.now();
        status = recoruSetStatus(recoruPunchLib.statusFromLog(log, now));
        for (const k of ['出勤', '退勤']) { const ex = recoruPunchLib.existingPunch(log, now, k); if (ex) existing[k] = ex.time; }
      }
    } catch (_) {}
    if (w.isDestroyed()) return;
    w.webContents.executeJavaScript(`(${recoruPunchOnly.toString()})(${JSON.stringify(status)}, ${JSON.stringify(existing)})`).then((ok) => {
      if (w.isDestroyed()) return;
      if (ok) { w.setTitle('レコルの打刻'); w.setContentSize(560, 440); }
      else { const [cw, ch] = w.getContentSize(); if (cw < 1000) w.setContentSize(1100, 800); w.center(); }
    }).catch(() => {});
  });
  recoruHomeWin.on('closed', () => { recoruHomeWin = null; });
  recoruHomeWin.loadURL(recoruBotLib.HOME_URL).catch(() => {});
  try { if (process.platform === 'darwin') app.focus({ steal: true }); } catch (_) {}
}
/** 打刻画面のウィンドウがログイン画面なら、保存済みのログイン情報を入れてログインする。ログインを始めたら true */
async function recoruHomeAutoLogin(w) {
  const wc = w.webContents;
  const ev = (expr) => wc.executeJavaScript(`(function(){ if (!window.__dk) (${recoruBotLib.pageLib.toString()})(); return (${expr}); })()`);
  if (!(await ev('__dk.loginForm()')) || !recoruHasCred()) return false;
  const err = await ev(`__dk.fillLogin(${JSON.stringify({ ...recoruCred(), password: recoruPassword() })})`);
  if (err !== '') return false;
  const r = await ev("__dk.target('loginSubmit', null)");
  if (r && r.w && r.h) {
    const x = Math.round(r.x), y = Math.round(r.y);
    wc.sendInputEvent({ type: 'mouseMove', x, y });
    wc.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
    await new Promise(res => setTimeout(res, 40));
    wc.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
  } else {
    await ev("(() => { const b = document.querySelector('input.common-btn.submit') || document.getElementById('submit'); if (b) b.click(); return !!b; })()");
  }
  return true;
}
/** レコルのページ内で実行: 打刻ボタンの部分(日付の見出し付き)だけを残して他を隠す。見つからなければ false */
function recoruPunchOnly(status, existing) {
  const btns = [...document.querySelectorAll('.punch-btn, [onclick*="doPunch"]')];
  const btn = btns[0];
  if (!btn) return false;
  const label = (b) => String(b.value || b.innerText || '').trim();
  // 今日すでに出勤・退勤の記録がある場合は、押したときに上書きするか確認する(レコルの処理より先に動くよう capture で受ける)
  window.__dkExisting = existing || {};
  if (!window.__dkOverwriteHooked) {
    window.__dkOverwriteHooked = true;
    document.addEventListener('click', (e) => {
      const b = e.target && e.target.closest && e.target.closest('.punch-btn, [onclick*="doPunch"]');
      if (!b) return;
      const l = String(b.value || b.innerText || '').trim();
      const t = (window.__dkExisting || {})[l];
      if (t && !window.confirm(`レコルにはすでに今日の${l}(${t})が記録されています。\n上書きしますか？\n\n「OK」で今の時刻で${l}を打刻し直します。`)) {
        e.preventDefault(); e.stopImmediatePropagation();
      }
    }, true);
  }
  // ボタンの表から親をたどり、日付の見出しを含む範囲まで広げる(打刻ログなど他の部品は含めない)
  let keep = btn.closest('table') || btn;
  for (let a = keep.parentElement; a && a !== document.body; a = a.parentElement) {
    const t = a.innerText || '';
    if (/打刻ログ|勤務チェック|お知らせ/.test(t) || a.querySelectorAll('table').length > 3) break;
    keep = a;
    if (/\d{4}年\s*\d{1,2}月\s*\d{1,2}日/.test(t)) break;
  }
  for (let c = keep; c && c !== document.documentElement; c = c.parentElement) {
    const p = c.parentElement;
    if (!p) break;
    for (const s of p.children) if (s !== c && !['SCRIPT', 'STYLE', 'LINK'].includes(s.tagName)) s.style.setProperty('display', 'none', 'important');
    if (c !== keep) for (const [k, v] of [['margin', '0'], ['padding', '0'], ['width', 'auto'], ['min-width', '0'], ['max-width', 'none'], ['float', 'none'], ['position', 'static'], ['transform', 'none']]) c.style.setProperty(k, v, 'important');
  }
  Object.assign(keep.style, { margin: '16px auto', maxWidth: '520px', width: 'auto', float: 'none', position: 'static' });
  if (status && status.allowed) {
    // 今の状態で押せるボタンだけ(出勤中: 退勤・休憩 / 休憩中: 戻り / 退勤中: 出勤)
    for (const b of btns) {
      if (status.allowed.includes(label(b))) continue;
      const cell = b.closest('td');
      const el = cell && cell.querySelectorAll('.punch-btn, [onclick*="doPunch"]').length === 1 ? cell : b;
      el.style.setProperty('display', 'none', 'important');
    }
    const color = { working: '#28a745', break: '#3b6fd4', off: '#666' }[status.state] || '#666';
    const bar = document.createElement('div');
    bar.id = 'dk-status';
    bar.style.cssText = `margin:0 0 10px;padding:10px 14px;border-radius:10px;background:${color};color:#fff;font:700 18px sans-serif;text-align:center`;
    bar.textContent = `現在: ${status.label}` + (status.time ? `(${status.time} ${status.kind})` : '(今日はまだ打刻していません)');
    const old = document.getElementById('dk-status');
    if (old) old.remove();
    keep.insertBefore(bar, keep.firstChild);
    // 打刻後は画面を読み直して状態を更新(レコルが自分で読み直す場合はそちらが先に動く)
    for (const b of btns) b.addEventListener('click', () => setTimeout(() => location.reload(), 3500));
  }
  document.documentElement.style.setProperty('overflow', 'auto', 'important');
  window.scrollTo(0, 0);
  return true;
}
/** レコルの今の状態(打刻ログから。打刻画面を開いた時・自動打刻の時に更新) */
let recoruStatus = null;
function recoruSetStatus(st) {
  recoruStatus = st ? { ...st, at: Date.now() } : null;
  buildTrayMenu(); pushUpdate();
  return recoruStatus;
}
/** 今日(朝5時区切り)の状態が分かっていれば返す */
function recoruStatusToday() {
  return recoruStatus && recoruStatus.key === recoruPunchLib.punchKey(Date.now()) ? recoruStatus : null;
}
/** 手動の打刻(設定画面・トレイ) */
async function recoruPunchManual(kind) {
  if (!recoruHasCred()) return { ok: false, error: 'レコルのログイン情報を設定してください' };
  if (kind !== 'in' && kind !== 'out') return { ok: false, error: '不明な打刻です' };
  const st = punchState();
  const key = kind === 'out' && st.lastKey ? st.lastKey : recoruPunchLib.punchKey(Date.now());
  return recoruPunchDo({ kind, key }, Date.now(), { manual: true });
}

async function recoruTestLogin() {
  if (recoruPosting) return { ok: false, error: 'レコルへの転記を実行中です' };
  if (!recoruHasCred()) return { ok: false, error: '契約ID・ログインID・パスワードを入力して保存してください' };
  recoruPosting = true;
  try {
    const out = await recoruBotLib.run({ mode: 'test', cred: { ...recoruCred(), password: recoruPassword() }, show: !!settings().recoruShowWindow, timeoutMs: 60 * 1000 });
    return { ok: !!out.ok, error: out.error || '', message: out.message || '', login: !!out.login };
  } finally { recoruPosting = false; }
}

function recoruSaveCred({ contractId, authId, password } = {}) {
  const s = settings();
  const c = recoruCred();
  const next = { contractId: String(contractId || '').trim().slice(0, 100), authId: String(authId || '').trim().slice(0, 100), passwordEnc: c.passwordEnc };
  let message = '';
  if (password) {
    if (recoruEncryptionOk()) {
      next.passwordEnc = safeStorage.encryptString(String(password)).toString('base64');
      recoruSessionPw = '';
    } else {
      next.passwordEnc = '';
      recoruSessionPw = String(password);
      message = 'このPCではパスワードを安全に保存できないため、アプリを終了するまでの間だけ記憶します(再起動後はもう一度入力してください)';
    }
  }
  s.recoruCred = next;
  // ログイン情報がそろったら有効にする(最初の保存時のみ)
  if (s.recoruEnabled == null && recoruHasCred()) s.recoruEnabled = true;
  store.save();
  return { ok: true, message };
}

function recoruClearCred() {
  settings().recoruCred = { contractId: '', authId: '', passwordEnc: '' };
  recoruSessionPw = '';
  settings().recoruEnabled = false;
  store.save();
  // ログイン状態(Cookie)も消す
  try { require('electron').session.fromPartition(recoruBotLib.PARTITION).clearStorageData().catch(() => {}); } catch (_) {}
  return { ok: true };
}

function startRecoru() {
  setTimeout(() => recoruTrigger('start'), 30 * 1000);
  // 復帰直後はネットワークが戻るまで少し待つ
  powerMonitor.on('resume', () => setTimeout(() => recoruTrigger('resume'), 5000));
  powerMonitor.on('unlock-screen', () => setTimeout(() => recoruTrigger('unlock'), 3000));
  let trayN = -1;
  setInterval(() => {
    recoruTrigger('tick');
    // 日付が変わって候補が増えたらトレイの「レコルに転記(N日分)」を更新
    const n = settings().recoruEnabled ? recoruCandidates().length : 0;
    if (n !== trayN) { trayN = n; buildTrayMenu(); }
  }, 60 * 1000);
}

// ---- 突発の社内会議(今日の勤務 / トレイの 開始・終了) -----------------------
// 記録は本人の day.calendar に {adhoc:true} の予定として保存(チーム共有カレンダーには載せない)。
// 記録中(open)は終了=今として推定エンジン・会議判定・区分計上に効く。詳細は src/meetings.js
const MEETING_MAX_MS = meetingsLib.MAX_MIN * 60000;

function todayKeyNow() { return currentKey || engine.dayKey(Date.now(), settings().dayStartHour); }
/** 今日の記録中の社内会議(日データを新規作成しない) */
function todayOpenMeeting() {
  const d = store && store.data.days[todayKeyNow()];
  return d ? meetingsLib.openMeeting(d.calendar) : null;
}
function meetingProject(mt) {
  return mt.projectId ? store.data.projects.find(p => p.id === mt.projectId) || null : null;
}
function meetingLabel(mt) {
  const p = meetingProject(mt);
  return p ? `社内会議[${p.code}]` : '社内会議';
}

/**
 * この会議のために計上した分数を delta 分だけ増減(削除・時刻修正用)。減らすのは計上済みの分まで。
 * 計上先: 会議時間(meetingMin) と、案件(projectMin) または 社内会議（案件外）(categoryMin.internal)
 */
function adjustMeetingCredit(day, mt, delta) {
  const c = mt.credit = mt.credit || { meetingMin: 0, min: 0 };
  const dm = Math.max(-c.meetingMin, delta);
  c.meetingMin += dm;
  day.meetingMin = Math.max(0, (day.meetingMin || 0) + dm);
  const db = Math.max(-c.min, delta);
  c.min += db;
  const p = meetingProject(mt);
  if (p) {
    day.projectMin = day.projectMin || {};
    day.projectMin[p.id] = Math.max(0, (day.projectMin[p.id] || 0) + db);
  } else {
    day.categoryMin = day.categoryMin || {};
    day.categoryMin.internal = Math.max(0, (day.categoryMin.internal || 0) + db);
  }
}

/** 会議を end で終了して記録。1分未満は記録せず取り消す。記録したエントリ(取り消し時は null)を返す */
function closeMeeting(day, mt, end, how) {
  mt.e = Math.max(mt.s, end);
  delete mt.open; delete mt.seenAt;
  if (!meetingsLib.recordable(mt.s, mt.e)) {
    adjustMeetingCredit(day, mt, -Infinity);
    day.calendar = (day.calendar || []).filter(ev => ev !== mt);
    logEvent(day, `${meetingLabel(mt)}(${engine.fmtTime(mt.s)}〜)は${meetingsLib.MIN_RECORD_MIN}分未満のため記録しませんでした`);
    return null;
  }
  const min = Math.round((mt.e - mt.s) / 60000);
  logEvent(day, `${meetingLabel(mt)} ${engine.fmtTime(mt.s)}〜${engine.fmtTime(mt.e)}（${min}分）を記録${how ? `(${how})` : ''}`);
  return mt;
}

/** 終了し忘れの会議を「もっともらしい時刻」(開始+上限 / 最後の記録・稼働 / 勤務日の終わり の早い方)で閉じる */
function autoCloseMeeting(day, key, how) {
  const mt = meetingsLib.openMeeting(day.calendar);
  if (!mt) return null;
  const end = meetingsLib.plausibleEnd(mt, day.intervals, meetingsLib.dayBounds(key, settings().dayStartHour).end);
  return { mt, rec: closeMeeting(day, mt, end, how) };
}

/**
 * 起動直後・日付変更時: 記録中のまま残った社内会議を閉じる。
 * 今日の会議は、アップデート等の短い再起動(最後の記録から RESUME_GRACE_MIN 分以内)なら継続する。
 */
function closeStaleMeetings(todayKey, now, startup) {
  const closed = [];
  for (const [k, d] of Object.entries(store.data.days)) {
    const mt = meetingsLib.openMeeting(d.calendar);
    if (!mt || k > todayKey) continue;
    if (k === todayKey) {
      if (!startup) continue;
      if (now - (mt.seenAt || mt.s) <= meetingsLib.RESUME_GRACE_MIN * 60000 && now - mt.s < MEETING_MAX_MS) {
        logEvent(d, `${meetingLabel(mt)}(${engine.fmtTime(mt.s)}〜)の記録を継続します(アプリ再起動)`);
        continue;
      }
    }
    const r = autoCloseMeeting(d, k, k === todayKey ? 'アプリ再起動のため自動終了' : '日付が変わったため自動終了');
    if (k !== todayKey && d.status !== 'recording') reestimate(k); // 確定済みの日も推定を更新(記録中の日は確定処理で再計算)
    if (r && r.rec) closed.push(r.rec);
  }
  if (closed.length) {
    const m = closed[0];
    notify('社内会議を自動で終了しました',
      `終了し忘れの社内会議を ${engine.fmtTime(m.s)}〜${engine.fmtTime(m.e)} として記録しました。実際と違う場合は修正してください。`);
    store.save();
    if (tray) buildTrayMenu();
  }
}

/** サンプルごと: 記録中の会議の時間を会議・区分(または選んだ案件)に計上。上限を超えたら自動終了 */
function trackAdhocMeeting(day, now, active) {
  const mt = meetingsLib.openMeeting(day.calendar);
  if (!mt) return;
  if (now - mt.s >= MEETING_MAX_MS) {
    const rec = closeMeeting(day, mt, mt.s + MEETING_MAX_MS, `${meetingsLib.MAX_MIN / 60}時間を超えたため自動終了`);
    if (rec) notify('社内会議を自動で終了しました',
      `${engine.fmtTime(rec.s)}に開始した社内会議が${meetingsLib.MAX_MIN / 60}時間を超えたため、${engine.fmtTime(rec.e)}で終了として記録しました。実際の終了時刻と違う場合は「今日の勤務」で修正してください。`);
    buildTrayMenu();
    return;
  }
  mt.seenAt = now;
  const c = mt.credit = mt.credit || { meetingMin: 0, min: 0 };
  const s = settings();
  if (active && s.trackWork) {
    // trackWork() が予定(会議・社内会議区分/案件)として計上済み。会議に入った分だけ控えておく
    // (画面のタイトル等で別の案件が判定された分は、その案件の作業として計上される = 案件優先のルール)
    if (s.detectMeetings === false) day.meetingMin = (day.meetingMin || 0) + SAMPLE_MIN; // 明示の会議は設定に関係なく会議時間に含める
    c.meetingMin += SAMPLE_MIN;
    const w = currentWork;
    if (w && (mt.projectId ? w.projectId === mt.projectId : w.category === 'internal')) c.min += SAMPLE_MIN;
    return;
  }
  // 無操作(会議室などでPCを離れている)/ 案件トラッキングがオフ → ここで計上
  day.meetingMin = (day.meetingMin || 0) + SAMPLE_MIN;
  c.meetingMin += SAMPLE_MIN;
  const p = meetingProject(mt);
  if (p) {
    day.projectMin[p.id] = (day.projectMin[p.id] || 0) + SAMPLE_MIN;
    if (!active) currentWork = { projectId: p.id, code: p.code, name: p.name, via: 'calendar', app: '' };
  } else {
    day.categoryMin = day.categoryMin || {};
    day.categoryMin.internal = (day.categoryMin.internal || 0) + SAMPLE_MIN;
    if (!active) currentWork = { projectId: null, category: 'internal', app: '' };
  }
  c.min += SAMPLE_MIN;
}

function afterMeetingChange(key) {
  reestimate(key);
  store.save();
  buildTrayMenu(); updateTray(); pushUpdate();
}

/** 開始(今の時刻)。projectId を選んだ場合はその案件の会議として計上 */
function startMeeting(projectId) {
  const now = Date.now();
  const key = todayKeyNow();
  const day = store.day(key);
  day.calendar = day.calendar || [];
  const cur = meetingsLib.openMeeting(day.calendar);
  if (cur) return { ok: false, error: `社内会議はすでに記録中です(${engine.fmtTime(cur.s)}〜)` };
  let p = null;
  if (projectId) {
    p = store.data.projects.find(x => x.id === projectId && x.active !== false && (x.status || 'active') === 'active');
    if (!p) return { ok: false, error: '選んだ案件が見つかりません(削除・納品完了の可能性があります)' };
  }
  if ((settings().privateUntil || 0) > now) { // 会議 = 仕事なので私用モードは終了
    settings().privateUntil = 0;
    logEvent(day, '私用モードを解除(社内会議を開始)');
  }
  const mt = meetingsLib.createMeeting(now, p);
  day.calendar.push(mt);
  logEvent(day, `${meetingLabel(mt)}を開始(${engine.fmtTime(now)}〜)`);
  afterMeetingChange(key);
  return { ok: true, s: mt.s };
}

/** 終了(今の時刻)。記録した時間帯を返す */
function endMeeting() {
  const key = todayKeyNow();
  const day = store.data.days[key];
  const mt = day && meetingsLib.openMeeting(day.calendar);
  if (!mt) return { ok: false, error: '記録中の社内会議はありません' };
  const rec = closeMeeting(day, mt, meetingsLib.effectiveEnd(mt, Date.now()), '');
  afterMeetingChange(key);
  return rec ? { ok: true, recorded: true, s: rec.s, e: rec.e, min: Math.round((rec.e - rec.s) / 60000) } : { ok: true, recorded: false };
}

/** 今日の会議だけ、本人が削除/時刻修正できる */
function findTodayMeeting(key, id) {
  if (key !== todayKeyNow()) return { error: '修正・削除できるのは今日の社内会議だけです(過去の日は履歴タブの「修正」を使ってください)' };
  const day = store.data.days[key];
  const mt = day && (day.calendar || []).find(ev => meetingsLib.isAdhoc(ev) && ev.id === id);
  if (!mt) return { error: '社内会議の記録が見つかりません' };
  return { day, mt };
}
function deleteMeeting(key, id) {
  const f = findTodayMeeting(key, id);
  if (f.error) return { ok: false, error: f.error };
  const { day, mt } = f;
  adjustMeetingCredit(day, mt, -Infinity);
  day.calendar = day.calendar.filter(ev => ev !== mt);
  logEvent(day, `${meetingLabel(mt)} ${engine.fmtTime(mt.s)}〜${mt.open ? '(記録中)' : engine.fmtTime(mt.e)} の記録を削除`);
  afterMeetingChange(key);
  return { ok: true };
}
function updateMeeting(key, id, sMin, eMin) {
  const f = findTodayMeeting(key, id);
  if (f.error) return { ok: false, error: f.error };
  const { day, mt } = f;
  if (mt.open) return { ok: false, error: '記録中の会議は「社内会議 終了」を押してから修正してください' };
  const v = meetingsLib.validateEdit(key, sMin, eMin, Date.now(), settings().dayStartHour);
  if (v.error) return { ok: false, error: v.error };
  const before = `${engine.fmtTime(mt.s)}〜${engine.fmtTime(mt.e)}`;
  // 長さの差分だけ 会議時間・区分(案件) の計上も増減(短くする場合は計上済みの分まで)
  adjustMeetingCredit(day, mt, Math.round((v.e - v.s) / 60000) - Math.round((mt.e - mt.s) / 60000));
  mt.s = v.s; mt.e = v.e;
  logEvent(day, `${meetingLabel(mt)}の時刻を修正(${before} → ${engine.fmtTime(mt.s)}〜${engine.fmtTime(mt.e)})`);
  afterMeetingChange(key);
  return { ok: true };
}

// ---- Firebaseチーム同期(複数チーム対応) --------------------------------
function activeProfile() {
  const s = settings();
  return (s.teamProfiles || []).find(t => t.id === s.activeTeamId) || null;
}

/** アクティブなチームプロファイルを settings.sync に反映(同期モジュールはsyncを参照) */
function applyActiveProfile() {
  const s = settings();
  const p = activeProfile();
  s.sync = p
    ? { enabled: true, projectId: p.projectId, apiKey: p.apiKey, teamId: p.teamId, memberId: p.memberId }
    : { enabled: false, projectId: '', apiKey: '', teamId: '', memberId: '' };
}

function syncCfg() {
  const s = settings().sync || {};
  return {
    ...s, userName: settings().userName, recoruUserId: settings().recoruUserId || '',
    appVersion: app.getVersion(), platform: process.platform, arch: process.arch,
    tracking: { ...trackingStatus(), recoruPost: { enabled: !!settings().recoruEnabled, lastOkDay: recoruPostLib.lastOkDay(settings().recoruPosted), punch: !!settings().recoruPunchEnabled } }
  };
}

/** 案件記録の設定状況(チーム同期で管理者へ共有。パスは送らず件数のみ) */
function trackingStatus() {
  const roots = (settings().watchRoots || []).filter(Boolean);
  const missing = roots.filter(r => { try { return !fs.existsSync(r); } catch (_) { return true; } }).length;
  return {
    trackWork: !!settings().trackWork,
    titleDetect: settings().titleDetect === true,
    watchRoots: roots.length,
    rootsMissing: missing,
    ...missingFoldersStatus()
  };
}
/** 制作担当なのに案件フォルダが無い件数(スヌーズ中も含む実数)。監視フォルダが未接続のときは判定不能なので送らない */
function missingFoldersStatus() {
  try {
    const st = folderStatus();
    if (st.noRoots || st.missing.length) return {};
    return { missingFolders: st.allMissingCodes.length, missingFolderCodes: st.allMissingCodes.slice(0, 20) };
  } catch (_) { return {}; }
}

/** 招待コード(base64のJSON)を作成/解析 */
function makeInvite(p) {
  const payload = { v: 1, label: p.label, projectId: p.projectId, apiKey: p.apiKey, teamId: p.teamId };
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
}
function parseInvite(code) {
  try {
    const o = JSON.parse(Buffer.from(String(code).trim(), 'base64').toString('utf8'));
    if (!o.projectId || !o.apiKey || !o.teamId) return null;
    return { label: o.label || o.teamId, projectId: o.projectId, apiKey: o.apiKey, teamId: o.teamId };
  } catch (e) { return null; }
}

/** チームを切り替え(前チームのリモート情報を破棄して再同期) */
async function switchTeam(id) {
  settings().activeTeamId = id || '';
  applyActiveProfile();
  store.data.remoteTeam = null;
  teamStatsCache = [];
  if (sync) { sync._tok = null; sync.status = { state: 'idle', lastSync: null, error: null, members: 0, auth: 'none' }; }
  store.save();
  pushUpdate();
  if (sync && sync.enabled()) return runSync();
  return { ok: true };
}

async function runSync(force) {
  if (!sync || !sync.enabled()) return { ok: false, error: 'チーム同期が未設定です' };
  if (runSync.busy) return { ok: false, error: '同期中です' };
  // 無料枠の上限に当たった直後はしばらく待機(手動「今すぐ同期」時はforceで即試行)
  if (!force && runSync.quotaUntil && Date.now() < runSync.quotaUntil) {
    return { ok: false, error: '無料枠の上限のため待機中', quota: true };
  }
  runSync.busy = true;
  sync.status.state = 'syncing';
  pushUpdate();
  try {
    // 1) 案件マスターをマージ(コード基準でユニオン。idはチームで統一される)
    for (const p of store.data.projects) p.updatedAt = p.updatedAt || p.createdAt || Date.now();
    const localByCode = {};
    for (const p of store.data.projects) {
      const c = String(p.code || '').trim().toUpperCase();
      if (c) localByCode[c] = p.id;
    }
    const merged = await sync.syncProjects(store.data.projects);
    scheduleFolderCheck();
    // コード同一でidが変わった案件は、工数/予定/学習の参照を新idへ付け替え(データ保全)
    const remapTo = {}; // 旧id -> 新idの集合
    for (const m of merged) {
      const c = String(m.code || '').trim().toUpperCase();
      const oldId = c ? localByCode[c] : null;
      if (oldId && oldId !== m.id) (remapTo[oldId] = remapTo[oldId] || new Set()).add(m.id);
    }
    const remap = {}, ambiguous = {};
    for (const [oid, set] of Object.entries(remapTo)) {
      if (set.size === 1) remap[oid] = [...set][0];
      else ambiguous[oid] = [...set]; // 1つの旧idが複数案件に分かれた → 根拠で付け替え/要確認へ
    }
    if (Object.keys(remap).length) {
      for (const d of Object.values(store.data.days)) {
        if (!d.projectMin) continue;
        for (const [oid, nid] of Object.entries(remap)) {
          if (d.projectMin[oid] != null) {
            d.projectMin[nid] = (d.projectMin[nid] || 0) + d.projectMin[oid];
            delete d.projectMin[oid];
          }
        }
      }
      for (const ev of store.data.calEvents || []) {
        if (ev.projectId && remap[ev.projectId]) ev.projectId = remap[ev.projectId];
      }
      const ls = store.data.learnStats;
      if (ls && ls.totals) for (const [oid, nid] of Object.entries(remap)) {
        if (ls.totals[oid] != null) { ls.totals[nid] = (ls.totals[nid] || 0) + ls.totals[oid]; delete ls.totals[oid]; }
      }
    }
    store.data.projects = merged.map(p => ({ keywords: [], active: true, ...p }));
    if (Object.keys(ambiguous).length) {
      const r = store.repairIdCollisions(ambiguous);
      if (r && r.review) notify('案件工数の確認をお願いします', `案件IDの重複を修復しました。${r.review}分の工数は案件タブの「要確認の工数」で振り分けてください。`);
    }
    // 2) 共有カレンダーをマージ(変化があるときだけ書き込む)
    const remoteCal = (await sync.getDoc('meta/calendar')) || { events: [] };
    store.data.calEvents = calendarLib.mergeEvents(store.data.calEvents, remoteCal.events || []);
    if (sync._changed('calendar', store.data.calEvents)) {
      await sync.setDoc('meta/calendar', { events: store.data.calEvents, updatedAt: Date.now() });
    }
    // 3) 自分の勤怠サマリー・学習統計をpush
    await sync.pushSummary(store.data.days, null, store.data.rules);
    await sync.pushDict(store.data.learnStats);
    // 3) チーム全体をpull
    const pulled = await sync.pullAll();
    teamStatsCache = pulled.teamStats;
    // 工数の付け替え指示(総管理者 → 各メンバー): 自分宛てで未反映のものを反映して報告
    await applyReassignOrders();
    // 会社ポリシー: チームにあれば採用。無く端末側に総管理者設定があれば初回だけチームへ登録
    const remotePolicy = await sync.getDoc('meta/policy');
    if (remotePolicy) store.data.policy = remotePolicy;
    else if (store.data.policy && store.data.policy.adminHash) await sync.setDoc('meta/policy', store.data.policy);
    applyPolicyParams();
    // チーム共有のスプレッドシート書き出し先(未設定ならnull)
    const teamSheets = await sync.getDoc('meta/sheets');
    store.data.remoteTeam = { members: pulled.members, pulledAt: Date.now(), sheets: teamSheets };
    // 4) 自分宛の承認/差し戻しを反映
    for (const [k, v] of Object.entries(pulled.myReview)) {
      if (k === 'updatedAt') continue;
      const d = store.data.days[k];
      if (!d) continue;
      if (v === 'approved' && d.status === 'submitted') {
        d.status = 'approved'; logEvent(d, '管理者が承認しました(同期)');
        notify('勤怠が承認されました', `${k} の勤怠が承認されました`);
      }
      if (v === 'rejected' && d.status !== 'rejected') {
        d.status = 'rejected'; logEvent(d, '管理者が差し戻しました(同期)');
        notify('勤怠が差し戻されました', `${k} の勤怠を確認して再提出してください`);
      }
    }
    sync.status.state = 'ok';
    sync.status.lastSync = Date.now();
    sync.status.error = null;
    runSync.quotaUntil = 0;
    checkBudgets();
    store.save();
    pushUpdate();
    maybeAutoExport(); // チーム共有の書き出し設定を初めて受け取った直後にも前月分を出す
    return { ok: true, members: pulled.members.length };
  } catch (e) {
    sync.status.state = 'error';
    sync.status.error = String(e.message || e).slice(0, 200);
    // 無料枠の上限(429)に当たったら翌日の朝まで自動待機(無駄な再試行で枠を消費しない)
    if (e && e.quota) {
      runSync.quotaUntil = Date.now() + 6 * 60 * 60 * 1000; // 6時間待機
      notify('チーム同期を一時停止しました', 'Firebase無料枠の1日の上限に達したため、しばらく同期を控えます。翌日の上限リセットで自動回復します。');
    }
    pushUpdate();
    return { ok: false, error: sync.status.error };
  } finally { runSync.busy = false; }
}

// ---- Googleスプレッドシート書き出し ------------------------------------
const STATUS_LABEL = { recording: '記録中', pending: '未提出', submitted: '提出済み', approved: '承認済み', rejected: '差し戻し' };

/**
 * 実際に使う書き出し設定。チームで共有された設定(Firestore meta/sheets)があればそれを優先し、
 * 無ければこの端末だけの設定を使う。
 */
function sheetsConfig() {
  const s = settings();
  const team = store.data.remoteTeam && store.data.remoteTeam.sheets;
  if (team && team.url) {
    return { url: team.url, token: team.token || '', autoExport: !!team.autoExport, shared: true, by: team.updatedBy || '' };
  }
  return { url: s.sheetsUrl, token: s.sheetsToken, autoExport: !!s.autoExportSheets, shared: false, by: '' };
}

/** 案件番号の参照先(WEB案件進行一覧のGAS /exec)。チーム共有(meta/sheets.projUrl)を優先。合言葉は書き出しと共通 */
function projSheetConfig() {
  const team = store.data.remoteTeam && store.data.remoteTeam.sheets;
  const url = (team && team.projUrl) || settings().projSheetUrl || '';
  return { url, token: sheetsConfig().token || '', shared: !!(team && team.projUrl) };
}
/** 案件一覧(シート)を取得。短時間のキャッシュあり */
let projSheetCache = null;
async function loadProjSheet(force) {
  const cfg = projSheetConfig();
  if (!cfg.url) return { ok: false, error: '案件番号の参照URLが未設定です。設定 → 「案件番号の参照(WEB案件進行一覧)」で設定してください', notConfigured: true };
  if (!force && projSheetCache && projSheetCache.url === cfg.url && Date.now() - projSheetCache.at < 60 * 1000) return { ok: true, resp: projSheetCache.resp };
  try {
    const resp = await googleFetchJson(projSheetLib.requestUrl(cfg.url, cfg.token));
    projSheetCache = { url: cfg.url, at: Date.now(), resp };
    return { ok: true, resp };
  } catch (err) {
    if (err && err.needLogin) return { ok: false, needLogin: true, error: err.message };
    throw err;
  }
}

/*
 * Googleのログイン状態(社内=qlea.net のアカウント)で、組織内限定のGASウェブアプリを読む。
 * ログイン情報はアプリ専用の保存領域(persist:google)に残り、PCのブラウザとは別。パスワードは本人が画面で入力する。
 */
const GOOGLE_PARTITION = 'persist:google';
/** 組み込みブラウザだとGoogleのログインが拒否されることがあるため、通常のChromeと同じ形のUser-Agentにする */
function googleUA() {
  const os = process.platform === 'darwin' ? 'Macintosh; Intel Mac OS X 10_15_7' : 'Windows NT 10.0; Win64; x64';
  return `Mozilla/5.0 (${os}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${process.versions.chrome} Safari/537.36`;
}
function googleWindow(show) {
  const w = new BrowserWindow({
    show, width: 480, height: 680, title: 'Googleにログイン(案件番号の参照)',
    webPreferences: { partition: GOOGLE_PARTITION, contextIsolation: true, sandbox: true, nodeIntegration: false }
  });
  w.webContents.setUserAgent(googleUA());
  w.webContents.setWindowOpenHandler(({ url }) => { shell.openExternal(url); return { action: 'deny' }; });
  return w;
}
/** ページを読み込むたびに本文を確かめ、JSONが返ったら(またはログイン画面なら)結果を返す */
function googleWatch(w, url, { timeoutMs, untilJson }) {
  return new Promise((resolve, reject) => {
    let done = false;
    const finish = (fn, v) => { if (done) return; done = true; clearTimeout(timer); fn(v); };
    const timer = timeoutMs ? setTimeout(() => finish(reject, new Error('案件一覧の取得がタイムアウトしました')), timeoutMs) : null;
    const check = async () => {
      if (done || w.isDestroyed()) return;
      let text = '';
      try { text = await w.webContents.executeJavaScript('document.body ? document.body.innerText : ""'); } catch (_) {}
      const pageUrl = w.isDestroyed() ? '' : w.webContents.getURL();
      try { finish(resolve, projSheetLib.parseResponse(text, pageUrl)); }
      catch (err) { if (!untilJson || !err.needLogin && /^https:\/\/script\./.test(pageUrl)) finish(reject, err); }
    };
    w.webContents.on('did-finish-load', check);
    w.on('closed', () => finish(reject, Object.assign(new Error('ログインの画面が閉じられました'), { canceled: true })));
    w.loadURL(url).catch(() => {});
  });
}
async function googleFetchJson(url) {
  if (!url) throw new Error('案件番号の参照URLが未設定です(設定 → 案件番号の参照)');
  const w = googleWindow(false);
  try { return await googleWatch(w, url, { timeoutMs: 30000, untilJson: false }); }
  finally { if (!w.isDestroyed()) w.destroy(); }
}
/** ログイン画面を開き、ログインが終わって案件一覧が読めたら閉じる */
let googleLoginWin = null;
async function googleLogin() {
  const cfg = projSheetConfig();
  const url = projSheetLib.requestUrl(cfg.url, cfg.token);
  if (!url) return { ok: false, error: '先に案件番号の参照URLを設定してください' };
  if (googleLoginWin && !googleLoginWin.isDestroyed()) { googleLoginWin.focus(); return { ok: false, error: 'ログインの画面を開いています' }; }
  const w = googleLoginWin = googleWindow(true);
  try {
    const resp = await googleWatch(w, url, { timeoutMs: 0, untilJson: true });
    projSheetCache = { url: cfg.url, at: Date.now(), resp };
    return { ok: true };
  } catch (err) {
    return { ok: false, canceled: !!err.canceled, error: String(err.message || err).slice(0, 200) };
  } finally { if (!w.isDestroyed()) w.destroy(); googleLoginWin = null; }
}

/** 指定月(YYYY-MM)の「自分の」履歴・工数を個人タブへ書き出し(チーム集計タブはGASが再構成) */
/** 案件の登録者(工数按分で「制作が空の案件」の配分先に使う) */
function projectCreator() {
  return { createdBy: settings().userName, createdById: (settings().sync || {}).memberId || '' };
}

/** 担当者名の照合用: 自分の表示名 + 同期中チームメンバーの表示名(空白区切りのフルネームを1名として扱うため) */
function teamMemberNames() {
  const names = [settings().userName, ...((store.data.remoteTeam && store.data.remoteTeam.members) || []).map(m => m.name)];
  return [...new Set(names.map(n => String(n || '').trim()).filter(Boolean))];
}

async function exportSheets(ym) {
  const cfg = sheetsConfig();
  if (!cfg.url) return { ok: false, error: 'スプレッドシート連携URLが未設定です' };
  const me = { name: settings().userName, days: store.data.days };
  const projById = Object.fromEntries((store.data.projects || []).map(p => [p.id, p]));
  const { sheets, summaries } = sheetsLib.personalExport(me, ym, projById, (st) => STATUS_LABEL[st] || st);
  sheets.push(sheetsLib.projectListSheet(store.data.projects)); // 案件リスト(制作・登録者)も毎回最新に
  const res = await sheetsLib.post(cfg.url, cfg.token, sheets, summaries);
  const r = { ok: true, months: [ym], historyRows: sheets[0].rows.length, reportRows: sheets[1].rows.length };
  if (!res || !(res.v >= sheetsLib.GAS_MIN_VERSION)) {
    r.warning = 'スプレッドシート側のGASスクリプトが古いため、チーム全員分のタブが更新されません。設定画面の最新スクリプトに貼り替えて再デプロイしてください。';
  }
  return r;
}

/**
 * 総管理者: チーム全員分をまとめて書き出す(各メンバーの最終同期時点のデータ)。
 * 各PCの書き出しを待たずに、管理者のPCから全員の個人タブとチーム集計タブを作り直す
 */
async function exportTeamSheets(ym) {
  if (!adminUnlocked()) return { ok: false, error: '総管理者モードでのみ実行できます' };
  const cfg = sheetsConfig();
  if (!cfg.url) return { ok: false, error: 'スプレッドシート連携URLが未設定です' };
  if (sync && sync.enabled()) await runSync(true).catch(() => {}); // 最新のサマリーを取得
  const rt = store.data.remoteTeam;
  const myId = (settings().sync || {}).memberId;
  // 自分の分は手元の詳しいデータを使う
  const members = [{ name: settings().userName, days: store.data.days },
    ...((rt && rt.members) || []).filter(m => m.id !== myId && m.name !== settings().userName)];
  const projById = Object.fromEntries((store.data.projects || []).map(p => [p.id, p]));
  const sheets = [];
  let summaries = [], people = 0, historyRows = 0;
  for (const m of members) {
    const x = sheetsLib.personalExport(m, ym, projById, (st) => STATUS_LABEL[st] || st);
    if (!x.sheets[0].rows.length && !x.sheets[1].rows.length) continue; // その月の記録がない人(旧メンバーなど)は送らない
    sheets.push(...x.sheets);
    summaries = x.summaries;
    people++; historyRows += x.sheets[0].rows.length;
  }
  if (!people) return { ok: false, error: `${ym} の記録がある人がいません` };
  sheets.push(sheetsLib.projectListSheet(store.data.projects));
  const res = await sheetsLib.post(cfg.url, cfg.token, sheets, summaries);
  const r = { ok: true, month: ym, people, historyRows };
  if (!res || !(res.v >= sheetsLib.GAS_MIN_VERSION)) {
    r.warning = 'スプレッドシート側のGASスクリプトが古いため、チーム全員分のタブが更新されません。設定画面の最新スクリプトに貼り替えて再デプロイしてください。';
  }
  return r;
}

/**
 * 総管理者: 工数調整済み(工数調整_YYYY-MM)の全員分をCSVで保存。
 * refresh なら 全員分を書き出し → スプレッドシートの工数調整で作り直し → 読み出し の順に行う
 */
async function downloadAdjustedCsv(ym, refresh, kind) {
  const detail = kind !== 'daily'; // 既定は内訳(ユーザ×案件の月合計)
  if (!adminUnlocked()) return { ok: false, error: '総管理者モードでのみ実行できます' };
  if (!/^\d{4}-\d{2}$/.test(String(ym || ''))) return { ok: false, error: '月を選んでください' };
  const cfg = sheetsConfig();
  if (!cfg.url) return { ok: false, error: 'スプレッドシート連携URLが未設定です' };
  let exported = null;
  if (refresh) {
    exported = await exportTeamSheets(ym);
    if (!exported.ok) return { ok: false, error: `全員分の書き出しでエラー: ${exported.error}` };
  }
  const resp = await sheetsLib.postAction(cfg.url, cfg.token, { action: 'adjusted', month: ym, recalc: !!refresh, kind: detail ? 'detail' : 'daily' });
  if (!resp || !(resp.v >= (detail ? 6 : 5))) return { ok: false, error: 'スプレッドシート側の書き出し用スクリプトが古いため読み出せません。設定画面の最新のGASスクリプトに貼り替え、「新バージョン」でデプロイし直してください' };
  if (!resp.ok) {
    const hint = resp.notFound && !resp.hasAdjust ? '(工数調整スクリプトが同じApps Scriptプロジェクトにありません)' : '';
    return { ok: false, error: `${resp.error || '読み出せませんでした'}${hint}` };
  }
  const values = resp.values || [];
  const def = path.join(app.getPath('downloads'), `${detail ? '工数調整内訳' : '工数調整'}_${ym}.csv`);
  const opts = { title: '工数調整済みCSVを保存', defaultPath: def, filters: [{ name: 'CSV', extensions: ['csv'] }] };
  const { canceled, filePath } = win && !win.isDestroyed() ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts);
  if (canceled || !filePath) return { ok: false, canceled: true };
  fs.writeFileSync(filePath, sheetsLib.toCsv(values), 'utf8');
  shell.showItemInFolder(filePath);
  return { ok: true, path: filePath, rows: Math.max(0, values.length - 1), message: resp.message || '', people: exported ? exported.people : null };
}

function prevMonthKey(d = new Date()) {
  const m = new Date(d.getFullYear(), d.getMonth() - 1, 1);
  return `${m.getFullYear()}-${String(m.getMonth() + 1).padStart(2, '0')}`;
}

/**
 * 自動書き出し(チーム共有またはこの端末の設定で autoExport がオンのときだけ):
 *  1) 前月分: 月が替わって最初の1回(月初〜いつ起動しても取りこぼさない)
 *  2) 前月分の再書き出し: 月初10日間は、前回書き出し後に内容(履歴・工数)が変わっていれば再送
 *     (月初の修正・承認・復元を反映するため。期間を絞って送信量を抑える)
 *  3) 当月分: 1日1回(途中経過を管理者がシートで確認できるように)
 */
async function maybeAutoExport() {
  const s = settings();
  const cfg = sheetsConfig();
  if (!cfg.autoExport || !cfg.url) return;
  if (maybeAutoExport.busy) return;
  maybeAutoExport.busy = true;
  try {
    const now = new Date();
    const prev = prevMonthKey(now);
    const cur = sheetsLib.monthKey(now);
    const today = `${cur}-${String(now.getDate()).padStart(2, '0')}`;
    if (!s.lastExportHash || typeof s.lastExportHash !== 'object') s.lastExportHash = {};
    let dirty = false;
    const run = async (ym) => {
      const hash = exportContentHash(ym);
      await exportSheets(ym);
      s.lastExportHash[ym] = hash;
      dirty = true;
    };
    // 1) 2) 前月分
    try {
      const first = s.lastExportMonth !== prev;
      const changed = !first && now.getDate() <= 10 && s.lastExportHash[prev] !== exportContentHash(prev);
      if (first || changed) {
        await run(prev);
        s.lastExportMonth = prev;
        if (first) notify('スプレッドシートへ自動書き出し', `${prev} の履歴・工数レポートを書き出しました。`);
      }
    } catch (e) { console.error('auto export (prev month) error', e); }
    // 3) 当月分(1日1回)
    try {
      if (s.lastCurrentExportDay !== today) {
        await run(cur);
        s.lastCurrentExportDay = today;
      }
    } catch (e) { console.error('auto export (current month) error', e); }
    if (dirty) {
      // ハッシュは直近3か月分だけ保持
      for (const k of Object.keys(s.lastExportHash).sort().slice(0, -3)) delete s.lastExportHash[k];
      store.save(); pushUpdate();
    }
  } finally { maybeAutoExport.busy = false; }
}

/** 指定月の書き出し内容(自分の履歴・工数の行)のハッシュ。内容が変わったかの判定に使う */
function exportContentHash(ym) {
  const me = { name: settings().userName, days: store.data.days };
  const projById = Object.fromEntries((store.data.projects || []).map(p => [p.id, p]));
  const { sheets } = sheetsLib.personalExport(me, ym, projById, (st) => STATUS_LABEL[st] || st);
  return sheetsLib.contentHash(sheets.map(sh => sh.rows));
}

// ---- 状態のシリアライズ -----------------------------------------------
/**
 * 他メンバーの勤怠詳細は総管理者モードの間だけ画面へ渡す。
 * ロック中は案件の工数(projectMin)だけ渡す(案件の消化状況・予算アラートに必要なため)。
 */
function gatedRemoteTeam() {
  const rt = store.data.remoteTeam;
  if (!rt || adminUnlocked()) return rt;
  return {
    ...rt,
    members: (rt.members || []).map(m => ({
      id: m.id, name: m.name,
      days: Object.fromEntries(Object.entries(m.days || {}).map(([k, d]) => [k, { projectMin: d.projectMin || {} }]))
    }))
  };
}

/** 要確認の工数を「旧ID×候補」ごとにまとめる(全期間) */
function reviewItems() {
  const groups = {};
  for (const [key, d] of Object.entries(store.data.days)) {
    for (const r of d.reviewMin || []) {
      const g = groups[r.from + '|' + r.candidates.join(',')] =
        groups[r.from + '|' + r.candidates.join(',')] || { from: r.from, candidates: r.candidates, total: 0, days: [] };
      g.total += r.min;
      g.days.push({ key, min: r.min });
    }
  }
  const byId = Object.fromEntries(store.data.projects.map(p => [p.id, p]));
  return Object.values(groups).map(g => ({
    ...g,
    days: g.days.sort((a, b) => a.key.localeCompare(b.key)),
    candidates: g.candidates.map(id => byId[id]).filter(Boolean).map(p => ({ id: p.id, code: p.code, name: p.name }))
  }));
}

function buildState() {
  const days = {};
  const keys = Object.keys(store.data.days).sort().slice(-62);
  for (const k of keys) days[k] = store.data.days[k];
  return {
    settings: (() => { const { recoruCred, ...rest } = settings(); return rest; })(), // レコルのログイン情報は画面に渡さない(state.recoru.cred を使う)
    recoru: recoruState(),
    todayKey: currentKey || engine.dayKey(Date.now(), settings().dayStartHour),
    days,
    rules: store.data.rules,
    projects: store.data.projects,
    calEvents: (() => { const me = calMe(); return (store.data.calEvents || []).filter(ev => !ev.deleted)
      .map(ev => ({ ...ev, canEdit: calendarLib.canEdit(ev, me) })); })(),
    currentWork,
    learnN: store.data.learnStats ? store.data.learnStats.n : 0,
    team: store.data.team,
    remoteTeam: gatedRemoteTeam(),
    sheetsConfig: sheetsConfig(),
    reviewItems: reviewItems(),
    overtime: overtimeStatus(),
    policy: (() => { const p = pol(); return { params: p.params, workStartMin: p.workStartMin, workEndMin: p.workEndMin, workApps: p.workApps, privateApps: p.privateApps, updatedBy: p.updatedBy || '', updatedAt: p.updatedAt || 0 }; })(),
    adminConfigured: !!pol().adminHash,
    adminUnlocked: adminUnlocked(),
    keywordDuplicates: adminUnlocked() ? keywordsLib.findDuplicates(store.data.projects) : [],
    reassign: adminUnlocked() ? (store.data.reassign || { orders: [], done: {} }) : null,
    adminUntil,
    privateUntil: settings().privateUntil || 0,
    meetingMaxMin: meetingsLib.MAX_MIN,
    appVersion: app.getVersion(),
    update: updateState,
    holidays: [...recoruLib.HOLIDAYS],
    holidayNames: require('./src/holidays').HOLIDAY_NAMES,
    folderStatus: folderStatus(),
    gasScript: sheetsLib.gasScript(sheetsConfig().token),
    projSheetConfig: projSheetConfig(),
    projSheetScript: projSheetLib.gasScript(sheetsConfig().token),
    syncReady: !!(sync && sync.enabled()),
    syncStatus: sync ? sync.status : null,
    teamProfiles: (settings().teamProfiles || []).map(t => ({ id: t.id, label: t.label, teamId: t.teamId, projectId: t.projectId })),
    activeTeamId: settings().activeTeamId || '',
    screenPermission: screenPermission(),
    watchRoots: settings().watchRoots || [],
    watchStatus: watcher ? watcher.status() : { mode: 'idle', roots: 0, lastHitAt: 0 },
    recording: !!currentInterval,
    platform: process.platform,
    arch: process.arch
  };
}

// ---- ウィンドウ / トレイ ------------------------------------------------
function createWindow() {
  // 画面の作業領域に合わせて大きめに開く(13インチMacBook ≒1440x900 でも収まる)
  let width = 1280, height = 840;
  try {
    const wa = screen.getPrimaryDisplay().workAreaSize;
    width = Math.max(960, Math.min(1400, Math.round(wa.width * 0.92)));
    height = Math.max(640, Math.min(920, Math.round(wa.height * 0.92)));
  } catch (e) { /* 取得できない場合は既定値 */ }
  win = new BrowserWindow({
    width, height, minWidth: 960, minHeight: 640, center: true,
    title: '全自動勤怠管理くん',
    backgroundColor: '#f5f7f6',
    icon: path.join(__dirname, 'assets/icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true, nodeIntegration: false, sandbox: true
    }
  });
  // Windows はシステム終了を待たせられない(powerMonitor の shutdown が無い)ため、確認なしで退勤の打刻を試みる
  win.on('session-end', () => {
    if (!recoruPunchOn() || recoruPunchBusy) return;
    const a = recoruPunchLib.away(punchState(), { now: Date.now(), reason: 'shutdown' });
    if (a) recoruPunchDo({ kind: 'out', key: a.key, reason: 'shutdown' }, Date.now());
  });
  win.loadFile(path.join(__dirname, 'renderer/index.html'));
  win.on('close', (e) => {
    if (!quitting) { e.preventDefault(); win.hide(); } // 常駐して記録継続
  });
}

function updateTray() {
  if (!tray) return;
  const day = currentKey ? store.day(currentKey) : null;
  const est = day && day.estimation;
  if (settings().privateUntil && settings().privateUntil <= Date.now()) {
    settings().privateUntil = 0;
    if (currentKey) logEvent(store.day(currentKey), '私用モードが終了しました(自動)');
    buildTrayMenu();
  }
  const status = (settings().privateUntil || 0) > Date.now() ? '私用モード' : todayOpenMeeting() ? '社内会議中' : currentInterval ? '記録中' : '待機中';
  tray.setToolTip(`全自動勤怠管理くん ${status}` + (est && est.start ? ` | ${engine.fmtTime(est.start)}〜 稼働 ${engine.fmtDur(est.workMin)}` : ''));
}

// ---- 自動アップデート(GitHub Releases / electron-updater) ----------------
// 新しい版を見つけたら裏でダウンロードし、PCを10分以上使っていない時(または画面ロック中・アプリ終了時)に
// 自動で入れ替えて再起動する。作業中に突然再起動しないよう、操作中はインストールしない。
let updater = null;
const updateState = { status: 'idle', version: null, error: null, checkedAt: 0 };
function installUpdateNow() {
  if (!updater || updateState.status !== 'downloaded') return;
  try {
    if (currentKey && currentInterval) persistInterval(store.day(currentKey));
    store.save();
  } catch (_) {}
  quitting = true;
  updater.quitAndInstall(true, true); // サイレントで入れ替え → 自動で再起動
}
function setupAutoUpdater() {
  if (!app.isPackaged) return; // 開発中(npm start)は無効
  try { updater = require('electron-updater').autoUpdater; } catch (e) { return; }
  updater.autoDownload = true;
  updater.autoInstallOnAppQuit = true;
  updater.on('checking-for-update', () => { updateState.status = 'checking'; updateState.checkedAt = Date.now(); });
  updater.on('update-not-available', () => { updateState.status = 'latest'; pushUpdate(); });
  updater.on('update-available', (info) => { updateState.status = 'downloading'; updateState.version = info.version; pushUpdate(); });
  updater.on('error', (err) => { updateState.status = 'error'; updateState.error = String((err && err.message) || err).slice(0, 200); pushUpdate(); });
  updater.on('update-downloaded', (info) => {
    updateState.status = 'downloaded'; updateState.version = info.version;
    buildTrayMenu(); pushUpdate();
    notify('アップデートの準備ができました', `v${info.version} をダウンロードしました。PCを使っていない時に自動で更新・再起動します(作業は中断されません)。`);
  });
  const check = () => updater.checkForUpdates().catch(() => {});
  setTimeout(check, 20 * 1000);
  setInterval(check, 3 * 60 * 60 * 1000);
  // スリープ中はタイマーが止まるため、復帰・ロック解除時にも確認(直近30分以内に確認済みなら省略)
  const checkOnWake = () => setTimeout(() => {
    if (updateState.status === 'downloaded' || updateState.status === 'downloading') return;
    if (Date.now() - (updateState.checkedAt || 0) < 30 * 60 * 1000) return;
    check();
  }, 15 * 1000);
  powerMonitor.on('resume', checkOnWake);
  powerMonitor.on('unlock-screen', checkOnWake);
  // ダウンロード済みなら、操作していない時に入れ替える
  setInterval(() => {
    if (updateState.status !== 'downloaded') return;
    let idle = 0; try { idle = powerMonitor.getSystemIdleTime(); } catch (_) {}
    if (forcedIdle || idle >= 10 * 60) installUpdateNow();
  }, 60 * 1000);
}

// ---- 過去の工数の復元(ファイルの更新時刻から) ----------------------------
/**
 * roots 以下の「CODE_名称」フォルダ内で、[fromTs, toTs) に更新されたファイルの {t, path} を集める。
 * ファイルの中身は読まない(パスと更新時刻のみ)。案件フォルダの外のファイルは stat もしない。
 */
async function scanFileTimes(roots, fromTs, toTs) {
  const fsp = fs.promises;
  const SKIP = /^(\.|node_modules$|__MACOSX$|\$RECYCLE\.BIN$|System Volume Information$)/;
  const out = [];
  let visited = 0;
  const walk = async (dir, depth, inCase) => {
    if (depth > 10 || visited > 400000) return;
    let ents;
    try { ents = await fsp.readdir(dir, { withFileTypes: true }); } catch (_) { return; }
    for (const e of ents) {
      visited++;
      if (SKIP.test(e.name)) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) await walk(full, depth + 1, inCase || /^[A-Za-z]+\d+_/.test(e.name));
      else if (inCase && e.isFile()) {
        try {
          const st = await fsp.stat(full);
          const t = st.mtimeMs;
          if (t >= fromTs && t < toTs) out.push({ t, path: full });
        } catch (_) {}
      }
    }
  };
  for (const r of roots) {
    if (!r || !fs.existsSync(r)) continue;
    await walk(r, 0, !!restoreLib.codeInPath(r));
  }
  return { files: out, visited };
}

let restoreCache = null; // { ym, rootsKey, plan, files }
async function restorePlan(ym, roots) {
  const [y, m] = ym.split('-').map(Number);
  const from = new Date(y, m - 1, 1).getTime() - 3600000;   // 前後1時間の余裕(月初・月末の継続計上用)
  const to = new Date(y, m, 1).getTime() + 3600000 + settings().dayStartHour * 3600000;
  const { files, visited } = await scanFileTimes(roots, from, to);
  const saves = restoreLib.savesFromFiles(files);
  const p = restoreLib.plan({ days: store.data.days, saves, projects: store.data.projects, ym, stickyMin: settings().folderStickyMin || 30 });
  restoreCache = { ym, rootsKey: roots.join('\n'), plan: p };
  const byId = Object.fromEntries(store.data.projects.map(x => [x.id, x]));
  return {
    ok: true, ym, files: saves.length, visited,
    beforeMin: p.beforeMin, addMin: p.addMin, days: p.days,
    byProject: Object.entries(p.byProject).sort((a, b) => b[1] - a[1])
      .map(([pid, min]) => ({ code: (byId[pid] || {}).code || pid, name: (byId[pid] || {}).name || '', min })),
    unregistered: Object.entries(p.unregistered).sort((a, b) => b[1] - a[1]).map(([code, min]) => ({ code, min })),
    alreadyRestored: Object.entries(store.data.days).some(([k, d]) => k.slice(0, 7) === ym && d.restoredMin)
  };
}

/** 私用モードを minutes 分オン(0で解除) */
function setPrivate(minutes) {
  const s = settings();
  const day = currentKey ? store.day(currentKey) : null;
  if (minutes > 0) {
    // 私用モード = 仕事ではない → 記録中の社内会議は今の時刻で終了
    const mt = day && meetingsLib.openMeeting(day.calendar);
    if (mt) { closeMeeting(day, mt, meetingsLib.effectiveEnd(mt, Date.now()), '私用モードを開始したため終了'); reestimate(currentKey); }
    s.privateUntil = Date.now() + minutes * 60000;
    if (day) logEvent(day, `私用モードを開始(${engine.fmtTime(s.privateUntil)}まで)`);
  } else {
    s.privateUntil = 0;
    if (day) logEvent(day, '私用モードを解除');
  }
  store.save(); buildTrayMenu(); pushUpdate();
}

function buildTrayMenu() {
  if (!tray) return;
  const until = settings().privateUntil || 0;
  const on = until > Date.now();
  const mt = todayOpenMeeting();
  const punchBusy = recoruPunchBusy || recoruPosting;
  const curSt = recoruStatusToday();
  tray.setContextMenu(Menu.buildFromTemplate([
    // 手動で打刻する時に探しやすいよう一番上に置く
    ...(store && recoruHasCred() ? [{ label: punchBusy ? 'レコルの打刻(打刻中…)' : 'レコルの打刻' + (curSt ? `(${curSt.label})` : ''), submenu: [
      // 状態が分かっていれば押せるものだけ(休憩・戻りは打刻画面から)
      ...(!curSt || curSt.allowed.includes('出勤') ? [{ label: '出勤を打刻(今の時刻)', enabled: !punchBusy, click: () => recoruPunchManual('in') }] : []),
      ...(!curSt || curSt.allowed.includes('退勤') ? [{ label: '退勤を打刻(今の時刻)', enabled: !punchBusy, click: () => recoruPunchManual('out') }] : []),
      ...(curSt && curSt.state !== 'off' ? [{ label: curSt.state === 'break' ? '戻りを打刻(打刻画面を開く)' : '休憩を打刻(打刻画面を開く)', click: recoruOpenHome }] : []),
      { type: 'separator' },
      { label: 'レコルの打刻画面を開く', click: recoruOpenHome }
    ] }, { type: 'separator' }] : []),
    { label: '全自動勤怠管理くんを開く', click: () => { win.show(); win.focus(); } },
    { type: 'separator' },
    on
      ? { label: `私用モード中(${engine.fmtTime(until)}まで)— 解除する`, click: () => setPrivate(0) }
      : { label: '私用モード(この間は記録しない)', submenu: [30, 60, 120, 240].map(m => ({ label: `${m < 60 ? m + '分' : m / 60 + '時間'}`, click: () => setPrivate(m) })) },
    mt
      ? { label: `社内会議を終了(${engine.fmtTime(mt.s)}〜)`, click: () => {
        const r = endMeeting();
        if (r.ok) notify('社内会議を終了しました', r.recorded ? `${engine.fmtTime(r.s)}〜${engine.fmtTime(r.e)}(${r.min}分)を勤務として記録しました。` : '1分未満のため記録しませんでした。');
      } }
      : { label: '社内会議を開始', click: () => {
        const r = startMeeting(null);
        if (r.ok) notify('社内会議を開始しました', `終わったらトレイメニューか「今日の勤務」の「社内会議 終了」を押してください(${meetingsLib.MAX_MIN / 60}時間で自動終了)。`);
        else notify('社内会議を開始できません', r.error);
      } },
    { type: 'separator' },
    { label: '今日の分を今すぐ提出', click: () => { if (currentKey) { submitDay(currentKey); pushUpdate(); } } },
    ...(() => {
      if (!store || !settings().recoruEnabled || settings().recoruPunchEnabled) return [];
      const n = recoruCandidates().length;
      if (recoruPosting) return [{ label: 'レコルに転記中…', enabled: false }];
      return n ? [{ label: `レコルに転記(${n}日分)`, click: () => { win.show(); win.focus(); win.webContents.send('recoru:prompt'); } }] : [];
    })(),
    ...(updateState.status === 'downloaded'
      ? [{ type: 'separator' }, { label: `今すぐ v${updateState.version} に更新して再起動`, click: installUpdateNow }] : []),
    { type: 'separator' },
    { label: `終了(v${app.getVersion()})`, click: () => { quitting = true; app.quit(); } }
  ]));
}

function createTray() {
  const img = nativeImage.createFromPath(path.join(__dirname, 'assets/tray.png'));
  tray = new Tray(img.isEmpty() ? nativeImage.createEmpty() : img.resize({ width: 16, height: 16 }));
  buildTrayMenu();
  tray.on('click', () => { win.show(); win.focus(); });
  updateTray();
}

// ---- IPC ----------------------------------------------------------------
function registerIpc() {
  ipcMain.handle('state:get', () => buildState());

  ipcMain.handle('settings:update', (e, patch) => {
    patch = { ...patch };
    // 検知パラメータは会社ポリシーで固定(総管理者モードでも、ここではなくポリシー保存で変更する)
    for (const k of Object.keys(policyLib.DEFAULT_PARAMS)) delete patch[k];
    delete patch.privateUntil;
    delete patch.localUserId; delete patch.calCreatorIds; delete patch.appliedReassign; // 予定の本人判定に使うIDは画面から変更させない
    delete patch.lastExportMonth; delete patch.lastCurrentExportDay; delete patch.lastExportHash; // 自動書き出しの記録は画面から上書きさせない
    delete patch.folderSnooze; delete patch.folderNotified; delete patch.folderNoticeDay; delete patch.folderHintDismissed; // 案件フォルダ通知の記録は専用IPCでのみ変更
    delete patch.recoruCred; delete patch.recoruPosted; delete patch.recoruLog; delete patch.recoruPunch; // レコル連携のログイン情報・転記/打刻の記録は専用IPCでのみ変更
    if (patch.recoruPunchEnabled === true && !recoruHasCred()) delete patch.recoruPunchEnabled;
    if ('recoruPostTime' in patch && !/^([01]\d|2[0-3]):[0-5]\d$/.test(String(patch.recoruPostTime))) delete patch.recoruPostTime;
    if (patch.recoruEnabled === true && !recoruHasCred()) delete patch.recoruEnabled; // ログイン情報が無いうちは有効にしない
    Object.assign(store.data.settings, patch);
    if ('autoLaunch' in patch) {
      try { app.setLoginItemSettings({ openAtLogin: !!patch.autoLaunch }); } catch (_) {}
    }
    if ('watchRoots' in patch) { startWatcher(); rescanFolders(); }
    if (currentKey) reestimate(currentKey);
    store.save();
    return buildState();
  });

  // フォルダ監視の対象フォルダを選択(署名不要・アクセシビリティ不要)
  ipcMain.handle('watch:addRoot', async () => {
    const res = await dialog.showOpenDialog(win, {
      title: '案件フォルダが並んでいる親フォルダを選択',
      properties: ['openDirectory']
    });
    if (res.canceled || !res.filePaths[0]) return { ok: false, canceled: true };
    const roots = new Set(settings().watchRoots || []);
    roots.add(res.filePaths[0]);
    settings().watchRoots = [...roots];
    rescanFolders();
    startWatcher();
    store.save(); pushUpdate();
    return { ok: true, state: buildState() };
  });
  // C) 私用モード(minutes=0で解除)
  // 過去の工数の復元(当月より前の月のみ)
  ipcMain.handle('restore:preview', async (e, { ym, roots }) => {
    const cur = (currentKey || engine.dayKey(Date.now(), settings().dayStartHour)).slice(0, 7);
    if (!/^\d{4}-\d{2}$/.test(ym || '') || ym >= cur) return { ok: false, error: '復元できるのは先月以前の月です' };
    const list = (roots && roots.length ? roots : settings().watchRoots || []).filter(r => fs.existsSync(r));
    if (!list.length) return { ok: false, error: '案件フォルダが見つかりません。フォルダを選択してください(外付けドライブ・NASは接続してから)' };
    try { return await restorePlan(ym, list); } catch (err) { return { ok: false, error: String(err.message || err).slice(0, 200) }; }
  });
  ipcMain.handle('restore:apply', async (e, { ym, roots }) => {
    const list = (roots && roots.length ? roots : settings().watchRoots || []).filter(r => fs.existsSync(r));
    if (!restoreCache || restoreCache.ym !== ym || restoreCache.rootsKey !== list.join('\n')) {
      return { ok: false, error: '先にプレビューを実行してください' };
    }
    const n = restoreLib.apply(store.data.days, ym, restoreCache.plan);
    const day = store.day(currentKey || engine.dayKey(Date.now(), settings().dayStartHour));
    logEvent(day, `${ym} の工数をファイル記録から復元しました(+${engine.fmtDur(n)})`);
    restoreCache = null;
    store.save(); pushUpdate();
    if (sync && sync.enabled()) runSync();
    return { ok: true, addMin: n, state: buildState() };
  });
  ipcMain.handle('restore:undo', (e, { ym }) => {
    const n = restoreLib.undo(store.data.days, ym);
    if (n) logEvent(store.day(currentKey || engine.dayKey(Date.now(), settings().dayStartHour)), `${ym} の復元した工数を取り消しました(-${engine.fmtDur(n)})`);
    store.save(); pushUpdate();
    if (sync && sync.enabled()) runSync();
    return { ok: true, removedMin: n, state: buildState() };
  });
  ipcMain.handle('restore:pickFolder', async () => {
    const res = await dialog.showOpenDialog(win, { title: '案件フォルダが入っているフォルダを選択', properties: ['openDirectory', 'multiSelections'] });
    return res.canceled ? [] : res.filePaths;
  });

  // ① キーワード整理(総管理者)
  ipcMain.handle('keywords:apply', async (e, decisions) => {
    if (!adminUnlocked()) return { ok: false, error: '総管理者モードでのみ実行できます' };
    const r = keywordsLib.applyCleanup(store.data.projects, decisions || []);
    store.save(); pushUpdate();
    if (sync && sync.enabled()) await runSync(true);
    return { ok: true, changed: r.changed.length, state: buildState() };
  });

  // ② 工数の付け替え指示(総管理者)
  ipcMain.handle('reassign:preview', (e, o) => {
    const myId = (settings().sync || {}).memberId || 'self';
    const m = o.memberId === myId || o.memberId === 'self'
      ? { days: store.data.days, local: true }
      : (((store.data.remoteTeam || {}).members || []).find(x => x.id === o.memberId) || { days: {} });
    return { ...reassignLib.preview(m.days, o), local: !!m.local };
  });
  ipcMain.handle('reassign:create', async (e, input) => {
    if (!adminUnlocked()) return { ok: false, error: '総管理者モードでのみ実行できます' };
    const err = reassignLib.validate(input || {});
    if (err) return { ok: false, error: err };
    const myId = (settings().sync || {}).memberId;
    const o = reassignLib.newOrder({ ...input, memberId: input.memberId === 'self' ? (myId || 'self') : input.memberId }, settings().userName);
    if (!sync || !sync.enabled()) {
      // チーム同期なし: 自分の分だけ即時反映
      const moved = reassignLib.applyOrder(store.data.days, o);
      store.save(); pushUpdate();
      return { ok: true, moved, state: buildState() };
    }
    try {
      const doc = (await sync.getDoc('meta/reassign')) || { orders: [] };
      doc.orders = [...(doc.orders || []), o];
      await sync.setDoc('meta/reassign', { orders: doc.orders, updatedAt: Date.now() });
      await runSync(true); // 自分宛てならここで反映される
      adminUntil = Date.now() + ADMIN_SESSION_MS;
      return { ok: true, state: buildState() };
    } catch (err) { return { ok: false, error: String(err.message || err).slice(0, 200) }; }
  });
  ipcMain.handle('reassign:delete', async (e, id) => {
    if (!adminUnlocked()) return { ok: false, error: '総管理者モードでのみ実行できます' };
    if (!sync || !sync.enabled()) return { ok: false, error: 'チーム同期が未設定です' };
    const doc = (await sync.getDoc('meta/reassign')) || { orders: [] };
    await sync.setDoc('meta/reassign', { orders: (doc.orders || []).filter(o => o.id !== id), updatedAt: Date.now() });
    await runSync(true);
    return { ok: true, state: buildState() };
  });

  ipcMain.handle('update:install', () => { installUpdateNow(); return { ok: true }; });
  ipcMain.handle('private:set', (e, minutes) => { setPrivate(minutes); return buildState(); });
  // 突発の社内会議(開始/終了/削除/時刻修正)。記録は本人の day.calendar のみ(チーム共有カレンダーには載せない)
  ipcMain.handle('meeting:start', (e, { projectId } = {}) => ({ ...startMeeting(projectId || null), state: buildState() }));
  ipcMain.handle('meeting:end', () => ({ ...endMeeting(), state: buildState() }));
  ipcMain.handle('meeting:delete', (e, { key, id } = {}) => ({ ...deleteMeeting(key, id), state: buildState() }));
  ipcMain.handle('meeting:update', (e, { key, id, sMin, eMin } = {}) => ({ ...updateMeeting(key, id, sMin, eMin), state: buildState() }));

  // 総管理者
  ipcMain.handle('admin:setup', async (e, password) => {
    if (pol().adminHash) return { ok: false, error: '総管理者パスワードは設定済みです' };
    if (String(password || '').length < 8) return { ok: false, error: 'パスワードは8文字以上にしてください' };
    const { hash, salt } = policyLib.hashPassword(password);
    try { await savePolicy({ adminHash: hash, adminSalt: salt }); } catch (err) { return { ok: false, error: String(err.message || err) }; }
    adminUntil = Date.now() + ADMIN_SESSION_MS;
    return { ok: true, state: buildState() };
  });
  ipcMain.handle('admin:unlock', (e, password) => {
    if (Date.now() < adminFails.until) return { ok: false, error: `入力の失敗が続いたため、${Math.ceil((adminFails.until - Date.now()) / 60000)}分後に再試行してください` };
    if (!policyLib.verifyPassword(password, pol())) {
      adminFails.n++;
      if (adminFails.n >= 5) { adminFails = { n: 0, until: Date.now() + 5 * 60000 }; }
      return { ok: false, error: 'パスワードが違います' };
    }
    adminFails = { n: 0, until: 0 };
    adminUntil = Date.now() + ADMIN_SESSION_MS;
    pushUpdate();
    return { ok: true, state: buildState() };
  });
  ipcMain.handle('admin:lock', () => { adminUntil = 0; pushUpdate(); return buildState(); });
  ipcMain.handle('admin:change', async (e, { oldPassword, newPassword }) => {
    if (!adminUnlocked() || !policyLib.verifyPassword(oldPassword, pol())) return { ok: false, error: '現在のパスワードが違います' };
    if (String(newPassword || '').length < 8) return { ok: false, error: 'パスワードは8文字以上にしてください' };
    const { hash, salt } = policyLib.hashPassword(newPassword);
    try { await savePolicy({ adminHash: hash, adminSalt: salt }); } catch (err) { return { ok: false, error: String(err.message || err) }; }
    return { ok: true, state: buildState() };
  });
  ipcMain.handle('admin:savePolicy', async (e, input) => {
    if (!adminUnlocked()) return { ok: false, error: '総管理者モードでのみ変更できます' };
    try { await savePolicy(policyLib.sanitize(input)); } catch (err) { return { ok: false, error: String(err.message || err) }; }
    adminUntil = Date.now() + ADMIN_SESSION_MS; // 操作したら延長
    return { ok: true, state: buildState() };
  });

  // 制作担当の案件フォルダが無いアラート: 7日間通知しない(旧 folder:dismiss も同じ扱い)
  const snoozeFolder = (e, code) => {
    const s = settings();
    folderCheckLib.migrateSnooze(s);
    const k = String(code || '').toUpperCase();
    if (k) s.folderSnooze[k] = Date.now() + folderCheckLib.SNOOZE_MS;
    store.save(); pushUpdate(); return buildState();
  };
  ipcMain.handle('folder:snooze', snoozeFolder);
  ipcMain.handle('folder:dismiss', snoozeFolder);
  const addRoot = (dir) => {
    const roots = settings().watchRoots || [];
    if (roots.includes(dir)) return false;
    settings().watchRoots = [...roots, dir];
    startWatcher();
    return true;
  };
  const codeFound = (code) => folderScan.codes.has(String(code || '').toUpperCase());
  const projectByCode = (code) => store.data.projects.find(p => String(p.code).toUpperCase() === String(code || '').toUpperCase());
  // a) 既存の案件フォルダ(またはその親)を選んで監視フォルダに追加
  ipcMain.handle('folder:register', async (e, code) => {
    const p = projectByCode(code);
    const res = await dialog.showOpenDialog(win, {
      title: p ? `${p.code} ${p.name} の案件フォルダ(または親フォルダ)を選択` : '案件フォルダを選択',
      defaultPath: existingRoots()[0] || undefined,
      properties: ['openDirectory']
    });
    if (res.canceled || !res.filePaths[0]) return { ok: false, canceled: true };
    const dir = res.filePaths[0];
    // 既存の監視範囲内で、しかも案件フォルダが見つかる(=もう解決している)なら重ねて登録しない
    rescanFolders();
    const inside = (settings().watchRoots || []).some(r => folderCheckLib.isInside(r, dir));
    const added = inside && (!p || codeFound(p.code)) ? false : addRoot(dir);
    if (added) rescanFolders();
    store.save(); pushUpdate();
    const found = !p || codeFound(p.code);
    let warning = '';
    if (!found) warning = `選んだフォルダ内に「${p.code}_…」のフォルダが見つかりませんでした(深さ3まで確認)。フォルダ名を「${p.code}_名称」にしてください。`;
    else if (!added) warning = 'このフォルダは既に監視範囲に入っています。';
    return { ok: true, added, found, warning, state: buildState() };
  });
  // b) 「CODE_案件名」フォルダを作成(既定は最初の監視フォルダ。無ければ親フォルダを選ぶ)。上書きはしない
  ipcMain.handle('folder:create', async (e, code) => {
    const p = projectByCode(code);
    if (!p) return { ok: false, error: '案件が見つかりません' };
    const name = folderCheckLib.folderNameFor(p.code, p.name);
    const pickParent = async () => {
      const r = await dialog.showOpenDialog(win, { title: `「${name}」を作成する親フォルダを選択`, properties: ['openDirectory', 'createDirectory'] });
      return r.canceled || !r.filePaths[0] ? '' : r.filePaths[0];
    };
    let parent = existingRoots()[0] || await pickParent();
    for (;;) {
      if (!parent) return { ok: false, canceled: true };
      const full = path.join(parent, name);
      const watched = (settings().watchRoots || []).some(r => folderCheckLib.isInside(r, parent));
      const c = await dialog.showMessageBox(win, {
        type: 'question', buttons: ['作成する', '別の場所を選ぶ…', 'キャンセル'], defaultId: 0, cancelId: 2,
        message: '案件フォルダを作成します', detail: `${full}${watched ? '' : '\n\n(この場所は監視フォルダに追加されます)'}`
      });
      if (c.response === 2) return { ok: false, canceled: true };
      if (c.response === 1) { parent = await pickParent(); continue; }
      if (fs.existsSync(full)) return { ok: false, error: `同じ名前のフォルダが既にあります: ${full}` };
      try { fs.mkdirSync(full); } catch (err) { return { ok: false, error: `フォルダを作成できませんでした: ${String(err.message || err).slice(0, 160)}` }; }
      rescanFolders();
      if (!codeFound(p.code)) { addRoot(parent); rescanFolders(); } // 監視範囲外(または深すぎる場所)なら親を監視に追加
      store.save(); pushUpdate();
      return { ok: true, path: full, state: buildState() };
    }
  });
  // c) 制作から自分の名前だけを外す(applyEdit で updatedAt を進めて同期で勝たせる。制作が空になる場合は不可)
  ipcMain.handle('folder:leaveMakers', (e, projectId) => {
    const p = store.data.projects.find(x => x.id === projectId);
    if (!p) return { ok: false, error: '案件が見つかりません' };
    const r = folderCheckLib.removeMeFromMakers(p, settings().userName);
    if (r.error) return { ok: false, error: r.error, onlyMaker: !!r.onlyMaker };
    const ed = projectEditLib.applyEdit(p, { makers: r.makers }, { userName: settings().userName, knownNames: teamMemberNames() });
    if (ed.error) return { ok: false, error: ed.error };
    rescanFolders();
    store.save(); pushUpdate();
    if (sync && sync.enabled()) runSync();
    return { ok: true, state: buildState() };
  });
  ipcMain.handle('watch:removeRoot', (e, root) => {
    settings().watchRoots = (settings().watchRoots || []).filter(r => r !== root);
    rescanFolders();
    startWatcher();
    store.save(); pushUpdate();
    return buildState();
  });

  // ユーザー修正(HITL): 修正を保存し、差分からマイルール候補を返す
  ipcMain.handle('day:correct', (e, { key, correction }) => {
    const day = store.day(key);
    const proposals = engine.diffToRuleProposals(day.estimation, correction);
    const workMin = Math.max(0, (correction.end - correction.start) / engine.MIN -
      (correction.breaks || []).reduce((a, b) => a + (b.e - b.s) / engine.MIN, 0));
    const breakMin = (correction.breaks || []).reduce((a, b) => a + (b.e - b.s) / engine.MIN, 0);
    day.correction = { ...correction, workMin: Math.round(workMin), breakMin: Math.round(breakMin), correctedAt: Date.now() };
    if (day.status === 'submitted' || day.status === 'approved') day.status = 'pending';
    logEvent(day, '勤怠を手動修正しました');
    store.save();
    pushUpdate();
    return { proposals, state: buildState() };
  });

  ipcMain.handle('rules:add', (e, rule) => {
    if (rule && rule.treatAs === 'work' && engine.ruleSpan(rule) > engine.MAX_WORK_RULE_MIN) {
      return { ...buildState(), error: `「稼働扱い」のルールは${engine.MAX_WORK_RULE_MIN}分以内にしてください(長い不在を稼働に見せかけることを防ぐため)` };
    }
    store.addRule(rule);
    if (currentKey) reestimate(currentKey);
    store.save(); pushUpdate();
    return buildState();
  });
  ipcMain.handle('rules:toggle', (e, id) => {
    const r = store.data.rules.find(r => r.id === id);
    if (r) r.enabled = !r.enabled;
    if (currentKey) reestimate(currentKey);
    store.save(); pushUpdate();
    return buildState();
  });
  ipcMain.handle('rules:delete', (e, id) => {
    store.data.rules = store.data.rules.filter(r => r.id !== id);
    if (currentKey) reestimate(currentKey);
    store.save(); pushUpdate();
    return buildState();
  });

  ipcMain.handle('day:submit', (e, key) => { const r = submitDay(key); pushUpdate(); return r; });

  // レコル連携(パスワードは main 側で暗号化保存し、画面には返さない)
  ipcMain.handle('recoru:saveCred', (e, cred) => ({ ...recoruSaveCred(cred), state: buildState() }));
  ipcMain.handle('recoru:clearCred', () => ({ ...recoruClearCred(), state: buildState() }));
  ipcMain.handle('recoru:test', async () => ({ ...(await recoruTestLogin()), state: buildState() }));
  ipcMain.handle('recoru:post', async (e, keys) => ({ ...(await recoruPostNow(keys)), state: buildState() }));
  ipcMain.handle('recoru:open-home', () => {
    if (!recoruHasCred()) return { ok: false, error: '設定の「レコル連携」でログイン情報を設定してください' };
    recoruOpenHome();
    return { ok: true };
  });
  ipcMain.handle('recoru:punch', async (e, kind) => ({ ...(await recoruPunchManual(kind)), state: buildState() }));
  ipcMain.handle('recoru:snooze', () => { recoruPromptState.open = false; buildTrayMenu(); return { ok: true }; });

  // 案件マスター CRUD(コード形式: 大文字英字+数字。例 F000, T123)
  ipcMain.handle('projects:add', (e, p) => {
    const code = String(p.code || '').trim();
    if (!projectsLib.CODE_FORMAT.test(code)) {
      return { error: '案件コードは「大文字英字+数字」(例: F000, T123)で入力してください' };
    }
    if (store.data.projects.some(x => x.code === code)) {
      return { error: `案件コード ${code} は既に登録されています` };
    }
    // 担当営業・制作は必須(名前は区切り文字で分割・重複除去して保存)
    const known = teamMemberNames();
    const sales = projectEditLib.splitNames(p.sales, known), makers = projectEditLib.splitNames(p.makers, known);
    const staffErr = projectEditLib.validateStaff(sales, makers);
    if (staffErr) return { error: staffErr };
    store.addProject({ ...p, code, sales, makers, ...projectCreator() });
    scheduleFolderCheck();
    pushUpdate(); return buildState();
  });
  // 案件の編集(誰でも可)。sales/makers を含むパッチは必須チェック+正規化。updatedAt を必ず進めて同期で勝たせる
  ipcMain.handle('projects:update', (e, { id, patch }) => {
    const p = store.data.projects.find(p => p.id === id);
    if (p) {
      const r = projectEditLib.applyEdit(p, patch, { userName: settings().userName, knownNames: teamMemberNames() });
      if (r.error) return { error: r.error };
    }
    store.save(); pushUpdate(); return buildState();
  });
  ipcMain.handle('projects:delete', (e, id) => {
    store.data.projects = store.data.projects.filter(p => p.id !== id);
    store.save(); pushUpdate(); return buildState();
  });

  // レコル取込用CSV(提出・承認済みの日のみ)。範囲 [from,to] は YYYY-MM-DD
  ipcMain.handle('recoru:csv', (e, { from, to }) => {
    const rows = [recoruLib.IMPORT_HEADERS];
    // 名前 = 表示名、ユーザID = レコルのユーザID(未設定なら空欄。メモに「ユーザID未設定」が付く)
    const add = (name, uid, days) => {
      for (const k of Object.keys(days).sort()) {
        if (k < from || k > to) continue;
        const d = days[k];
        if (!['submitted', 'approved'].includes(d.status)) continue;
        const est = recoruLib.recordOf(d);
        if (!est || est.start == null) continue;
        const reasons = recoruLib.reviewReasons(k, est, { longMin: settings().reviewLongMin || 720 });
        rows.push(recoruLib.importRow(name, uid, k, est, ['全自動勤怠管理くん', ...reasons].join(' / '), recoruLib.breaksOf(d, est)));
      }
    };
    add(settings().userName, (settings().recoruUserId || '').trim(), store.data.days);
    const myId = (settings().sync || {}).memberId;
    for (const m of ((store.data.remoteTeam && store.data.remoteTeam.members) || [])) {
      if (m.id !== myId) add(m.name, (m.recoruUserId || '').trim(), m.days || {});
    }
    return { rows: rows.length - 1, csv: recoruLib.toCSV(rows) };
  });

  // 勤怠履歴CSV(履歴タブ)。本人の全日付から [from,to](YYYY-MM-DD、空なら制限なし)を出力。
  // レンダラーは直近62日しか持たないため、メインプロセスで全データから作る
  ipcMain.handle('history:csv', (e, { from, to } = {}) => {
    const data = recoruLib.historyRows(store.data.days, { from: from || '', to: to || '', statusLabel: STATUS_LABEL });
    const csv = recoruLib.toCSV([recoruLib.HISTORY_HEADERS, ...data]);
    const keyOf = (r) => r[0].replace(/\//g, '-');
    return {
      rows: data.length, csv, name: settings().userName || '',
      from: from || (data.length ? keyOf(data[0]) : ''), to: to || (data.length ? keyOf(data[data.length - 1]) : '')
    };
  });

  // 要確認の工数(ID衝突修復で振り分けできなかった分)を案件へ割り当て
  // keys: 対象日の配列, from: 旧ID → 該当する要確認をまとめて projectId へ
  ipcMain.handle('review:resolve', (e, { keys, from, projectId }) => {
    if (!store.data.projects.some(p => p.id === projectId)) return buildState();
    let total = 0;
    for (const key of keys || []) {
      const day = store.data.days[key];
      if (!day || !day.reviewMin) continue;
      day.reviewMin = day.reviewMin.filter(r => {
        if (r.from !== from || !r.candidates.includes(projectId)) return true;
        day.projectMin[projectId] = (day.projectMin[projectId] || 0) + r.min;
        total += r.min;
        return false;
      });
      if (!day.reviewMin.length) delete day.reviewMin;
    }
    const p = store.data.projects.find(p => p.id === projectId);
    if (total && p) logEvent(store.day(currentKey || engine.dayKey(Date.now(), settings().dayStartHour)), `要確認の工数 ${total}分を「${p.code} ${p.name}」に振り分けました`);
    store.save(); pushUpdate();
    if (sync && sync.enabled()) runSync();
    return buildState();
  });

  // 未分類ブロックを案件に割り当て(HITL: キーワード学習+動向学習)
  ipcMain.handle('day:assign', (e, { key, idx, projectId, keywords }) => {
    const day = store.day(key);
    const b = day.unclassified[idx];
    if (b && projectId) {
      day.projectMin[projectId] = (day.projectMin[projectId] || 0) + Math.round((b.e - b.s) / engine.MIN);
      day.unclassified.splice(idx, 1);
      if (curUnc && curUnc.s === b.s) curUnc = null;
      const p = store.data.projects.find(p => p.id === projectId);
      if (p) {
        for (const k of (keywords || [])) {
          if (k && !p.keywords.includes(k)) p.keywords.push(k);
        }
        p.updatedAt = Date.now();
        logEvent(day, `未分類の作業を「${p.name}」に割り当てました` +
          ((keywords || []).length ? `(キーワード学習: ${keywords.join(', ')})` : ''));
      }
      // 手動割り当ては強い教師信号として動向学習
      learnLib.learn(store.data.learnStats, {
        tokens: b.tokens || [], ts: Math.round((b.s + b.e) / 2), projectId, weight: 3
      });
      store.save();
    }
    pushUpdate(); return buildState();
  });

  // Firebaseチーム同期
  ipcMain.handle('sync:now', async () => {
    const r = await runSync(true); // 手動同期は待機を無視して即実行
    return { ...r, state: buildState() };
  });

  // Googleスプレッドシート書き出し
  ipcMain.handle('sheets:save', (e, patch) => {
    Object.assign(settings(), patch);
    store.save(); pushUpdate();
    return buildState();
  });
  // 案件番号の参照(WEB案件進行一覧)
  ipcMain.handle('projsheet:get', async (e, force) => {
    try {
      const r = await loadProjSheet(!!force);
      if (!r.ok) return r;
      return { ok: true, tabs: projSheetLib.summarize(r.resp, store.data.projects.map(p => p.code)), at: r.resp.at || '' };
    } catch (err) { return { ok: false, error: String(err.message || err).slice(0, 200) }; }
  });
  ipcMain.handle('projsheet:login', async () => googleLogin());
  ipcMain.handle('projsheet:check', async (e, { code, name }) => {
    try {
      const r = await loadProjSheet(true);
      if (!r.ok) return r;
      return { ok: true, ...projSheetLib.findDuplicates(code, name, r.resp, store.data.projects) };
    } catch (err) { return { ok: false, error: String(err.message || err).slice(0, 200) }; }
  });
  // 案件登録時に、WEB案件進行一覧の「番号だけ振ってある行」へ案件名・Dev(顧客)・営業担当を書き込む
  ipcMain.handle('projsheet:add', async (e, p) => {
    const cfg = projSheetConfig();
    const url = projSheetLib.addUrl(cfg.url, cfg.token, p || {});
    if (!url) return { ok: false, skipped: true, error: '書き込み先のタブ(T/F)に当てはまらない案件番号です' };
    try {
      const resp = await googleFetchJson(url);
      projSheetCache = null;
      if (!resp.v || resp.v < 2 || !(resp.row || resp.already)) return { ok: false, oldScript: true, error: 'WEB案件進行一覧のスクリプトが古いため書き込めません。設定 →「案件番号の参照」から新しいスクリプトをコピーして貼り替え、デプロイを「新バージョン」で更新してください' };
      return { ok: true, tab: resp.tab, row: resp.row, already: !!resp.already, wrote: resp.wrote || [] };
    } catch (err) {
      return { ok: false, needLogin: !!(err && err.needLogin), dupName: !!(err && err.resp && err.resp.dupName), error: String((err && err.message) || err).slice(0, 200) };
    }
  });
  // 参照URLの保存。チーム同期中は総管理者がチーム全員に配る(meta/sheets.projUrl)、それ以外はこの端末だけ
  ipcMain.handle('projsheet:save', async (e, url) => {
    const u = String(url || '').trim();
    if (u && !/^https:\/\/script\.google\.com\/.+\/exec$/.test(u)) return { ok: false, error: 'URLは https://script.google.com/…/exec の形式で入力してください' };
    projSheetCache = null;
    if (sync && sync.enabled()) {
      if (!adminUnlocked()) return { ok: false, error: 'チームの設定は総管理者モードで変更してください(管理者ビューでロック解除)' };
      try {
        const cur = (await sync.getDoc('meta/sheets')) || {};
        await sync.setDoc('meta/sheets', { ...cur, projUrl: u, updatedBy: settings().userName, updatedAt: Date.now() });
        await runSync(true);
      } catch (err) { return { ok: false, error: String(err.message || err).slice(0, 200) }; }
    } else { settings().projSheetUrl = u; store.save(); pushUpdate(); }
    return { ok: true, state: buildState() };
  });
  // チームで書き出し先を共有/解除(meta/sheets)。同期中の全メンバーに次回同期で反映される
  ipcMain.handle('sheets:share', async (e, cfg) => {
    if (!adminUnlocked()) return { ok: false, error: 'チーム共有の変更は総管理者モードで行ってください(管理者ビューでロック解除)' };
    if (!sync || !sync.enabled()) return { ok: false, error: '先にチーム同期を設定してください' };
    try {
      const doc = cfg
        ? { url: String(cfg.url || '').trim(), token: String(cfg.token || '').trim(), autoExport: !!cfg.autoExport }
        : { url: '', token: '', autoExport: false };
      if (cfg && !/^https:\/\/script\.google\.com\/.+\/exec$/.test(doc.url)) {
        return { ok: false, error: '連携URLは https://script.google.com/…/exec の形式で入力してください' };
      }
      const prevProj = (store.data.remoteTeam && store.data.remoteTeam.sheets && store.data.remoteTeam.sheets.projUrl) || '';
      await sync.setDoc('meta/sheets', { ...doc, projUrl: prevProj, updatedBy: settings().userName, updatedAt: Date.now() });
      await runSync(true);
      return { ok: true, state: buildState() };
    } catch (err) { return { ok: false, error: String(err.message || err).slice(0, 200) }; }
  });
  ipcMain.handle('sheets:export-team', async (e, ym) => {
    try { return await exportTeamSheets(ym || prevMonthKey()); }
    catch (err) { return { ok: false, error: String(err.message || err).slice(0, 200) }; }
  });
  ipcMain.handle('sheets:adjusted-csv', async (e, { ym, refresh, kind }) => {
    try { return await downloadAdjustedCsv(ym, !!refresh, kind); }
    catch (err) { return { ok: false, error: String(err.message || err).slice(0, 200) }; }
  });
  ipcMain.handle('sheets:export', async (e, ym) => {
    try {
      const r = await exportSheets(ym || prevMonthKey());
      return r;
    } catch (err) { return { ok: false, error: String(err.message || err).slice(0, 200) }; }
  });

  // 複数チーム管理
  ipcMain.handle('team:add', (e, { label, projectId, apiKey, teamId, activate }) => {
    if (!projectId || !apiKey || !teamId) return { ok: false, error: 'Project ID / API Key / チームID を入力してください' };
    const s = settings();
    const prof = {
      id: 'tp' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5),
      label: (label || teamId).trim(),
      projectId: projectId.trim(), apiKey: apiKey.trim(), teamId: teamId.trim(),
      memberId: 'm' + Math.random().toString(36).slice(2, 10)
    };
    s.teamProfiles.push(prof);
    store.save();
    if (activate !== false) { switchTeam(prof.id); }
    else { pushUpdate(); }
    return { ok: true, id: prof.id, state: buildState() };
  });

  ipcMain.handle('team:join', (e, code) => {
    const inv = parseInvite(code);
    if (!inv) return { ok: false, error: '招待コードが正しくありません' };
    const s = settings();
    // 同じ projectId+teamId の重複参加は既存を有効化
    const dup = s.teamProfiles.find(t => t.projectId === inv.projectId && t.teamId === inv.teamId);
    if (dup) { switchTeam(dup.id); return { ok: true, id: dup.id, dup: true, state: buildState() }; }
    const prof = {
      id: 'tp' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5),
      label: inv.label, projectId: inv.projectId, apiKey: inv.apiKey, teamId: inv.teamId,
      memberId: 'm' + Math.random().toString(36).slice(2, 10)
    };
    s.teamProfiles.push(prof);
    store.save();
    switchTeam(prof.id);
    return { ok: true, id: prof.id, state: buildState() };
  });

  ipcMain.handle('team:switch', async (e, id) => {
    const r = await switchTeam(id);
    return { ...r, state: buildState() };
  });

  ipcMain.handle('team:remove', (e, id) => {
    const s = settings();
    s.teamProfiles = s.teamProfiles.filter(t => t.id !== id);
    if (s.activeTeamId === id) { switchTeam(''); }
    else { store.save(); pushUpdate(); }
    return buildState();
  });

  ipcMain.handle('team:invite', (e, id) => {
    const p = settings().teamProfiles.find(t => t.id === id);
    return p ? makeInvite(p) : null;
  });

  ipcMain.handle('team:rename', (e, { id, label }) => {
    const p = settings().teamProfiles.find(t => t.id === id);
    if (p) { p.label = String(label || '').trim() || p.teamId; applyActiveProfile(); store.save(); pushUpdate(); }
    return buildState();
  });

  // 共有カレンダー(編集・削除は登録者本人のみ。UIだけでなくここでも検証する)
  ipcMain.handle('cal:add', (e, ev) => {
    const f0 = calendarLib.sanitizeInput(ev, store.data.projects.map(p => p.id));
    if (f0.error) return { ok: false, error: f0.error };
    // 休暇・申請は登録者の名前をタイトルに付け、本人の予定にする
    const f = calendarLib.withRegistrant(f0, calCreator().name);
    // 繰り返し(期間・毎週・毎月): 日付ごとに個別の予定を作り、seriesId で束ねる
    const rep = ev && ev.repeat && ev.repeat.type && ev.repeat.type !== 'none' ? ev.repeat : null;
    const x = calendarLib.expandRepeat(f.date, rep);
    if (x.error) return { ok: false, error: x.error };
    const creator = calCreator();
    const now = Date.now();
    const series = rep ? { seriesId: 's' + now.toString(36) + Math.random().toString(36).slice(2, 6), seriesLabel: calendarLib.repeatLabel(f.date, rep) } : {};
    x.dates.forEach((date, i) => {
      store.data.calEvents.push({ ...calendarLib.createEvent({ ...f, date }, creator, now + i), ...series });
    });
    if (currentKey) reestimate(currentKey);
    store.save(); pushUpdate();
    return buildState();
  });
  ipcMain.handle('cal:update', (e, { id, patch }) => {
    const idx = store.data.calEvents.findIndex(ev => ev.id === id && !ev.deleted);
    if (idx < 0) return { ok: false, error: '予定が見つかりません(削除された可能性があります)' };
    const cur = store.data.calEvents[idx];
    if (!calendarLib.canEdit(cur, calMe())) return { ok: false, error: '予定を修正できるのは登録者本人だけです' };
    const f0 = calendarLib.sanitizeInput({ ...cur, ...(patch || {}) }, store.data.projects.map(p => p.id));
    if (f0.error) return { ok: false, error: f0.error };
    const f = calendarLib.withRegistrant(f0, cur.createdByName || cur.createdBy || calCreator().name);
    store.data.calEvents[idx] = calendarLib.applyEdit(cur, f, calCreator());
    if (currentKey) reestimate(currentKey);
    store.save(); pushUpdate();
    return buildState();
  });
  // scope: 'one'(この予定だけ) / 'future'(この日以降の繰り返し) / 'all'(繰り返しすべて)
  ipcMain.handle('cal:delete', (e, id, scope) => {
    const ev = store.data.calEvents.find(ev => ev.id === id);
    // 削除も登録者本人のみ(作成者不明の旧データ整理用に、総管理者モード中は削除可)
    const allowed = (x) => calendarLib.canEdit(x, calMe()) || adminUnlocked();
    if (ev && !allowed(ev)) {
      return { ok: false, error: '予定を削除できるのは登録者本人だけです' };
    }
    const targets = !ev ? [] : (ev.seriesId && (scope === 'future' || scope === 'all'))
      ? store.data.calEvents.filter(x => !x.deleted && x.seriesId === ev.seriesId && (scope === 'all' || x.date >= ev.date) && allowed(x))
      : [ev];
    for (const t of targets) { t.deleted = true; t.updatedAt = Math.max(Date.now(), (t.updatedAt || 0) + 1); t.updatedBy = settings().userName; }
    if (currentKey) reestimate(currentKey);
    store.save(); pushUpdate();
    return buildState();
  });
  ipcMain.handle('misc:openUrl', (e, url) => {
    if (/^https?:\/\//.test(String(url))) shell.openExternal(url);
    return true;
  });

  // フォルダから案件マスターを一括インポート(F599_案件名 形式のフォルダ名を読み取り)
  // staff = { sales, makers }: 取り込む全案件に付ける担当(必須。レンダラーのモーダルで入力)
  ipcMain.handle('projects:importFolder', async (e, staff = {}) => {
    const known = teamMemberNames();
    const sales = projectEditLib.splitNames(staff.sales, known), makers = projectEditLib.splitNames(staff.makers, known);
    const staffErr = projectEditLib.validateStaff(sales, makers);
    if (staffErr) return { ok: false, error: staffErr };
    const res = await dialog.showOpenDialog(win, {
      title: '案件フォルダが並んでいる親フォルダを選択',
      properties: ['openDirectory']
    });
    if (res.canceled || !res.filePaths[0]) return { ok: false, canceled: true };
    let added = 0, skipped = 0;
    try {
      for (const ent of fs.readdirSync(res.filePaths[0], { withFileTypes: true })) {
        if (!ent.isDirectory()) continue;
        const m = ent.name.match(/^([A-Za-z]+\d+)_(.+)$/);
        if (!m) continue;
        const code = m[1].toUpperCase(), name = m[2].trim(); // ikiiki0008_ → IKIIKI0008
        if (store.data.projects.some(p => p.code === code)) { skipped++; continue; }
        store.addProject({ code, name, keywords: [name], sales: [...sales], makers: [...makers], ...projectCreator() });
        added++;
      }
    } catch (e) { return { ok: false, error: String(e.message || e) }; }
    store.save(); pushUpdate();
    return { ok: true, added, skipped };
  });

  // macOS権限まわり(画面収録のみ。アクセシビリティは使用しません)
  ipcMain.handle('perm:openSettings', (e, pane) => {
    shell.openExternal('x-apple.systempreferences:com.apple.preference.security?' + (pane || 'Privacy_ScreenCapture'));
    return true;
  });
  ipcMain.handle('app:relaunch', () => {
    quitting = true;
    app.relaunch();
    app.exit(0);
  });

  // ICSインポート(カレンダー連携)
  ipcMain.handle('calendar:import', async () => {
    const res = await dialog.showOpenDialog(win, {
      title: 'カレンダー(.ics)をインポート',
      filters: [{ name: 'iCalendar', extensions: ['ics'] }],
      properties: ['openFile']
    });
    if (res.canceled || !res.filePaths[0]) return { ok: false, canceled: true };
    const events = engine.parseICS(fs.readFileSync(res.filePaths[0], 'utf8'));
    let count = 0;
    for (const ev of events) {
      const key = engine.dayKey(ev.s, settings().dayStartHour);
      const day = store.day(key);
      if (!day.calendar.some(x => x.s === ev.s && x.e === ev.e)) { day.calendar.push(ev); count++; }
      day.estimation = engine.estimate(day, store.data.rules, settings());
    }
    store.save(); pushUpdate();
    return { ok: true, count };
  });

  // 管理者: 承認 / 差し戻し(本人・同期メンバー・デモメンバー)
  ipcMain.handle('team:setStatus', async (e, { memberId, dateKey, status }) => {
    if (!adminUnlocked()) return buildState(); // 承認/差し戻しは総管理者モードのみ
    if (memberId === 'self') {
      const day = store.day(dateKey);
      day.status = status;
      logEvent(day, status === 'approved' ? '管理者が承認しました' : '管理者が差し戻しました');
    } else if (store.data.remoteTeam &&
               store.data.remoteTeam.members.some(m => m.id === memberId)) {
      // 同期メンバー: Firestoreのreviewsに書き、相手のアプリが次回pullで反映
      const m = store.data.remoteTeam.members.find(m => m.id === memberId);
      if (m.days[dateKey]) m.days[dateKey].status = status; // 手元の表示も即時更新
      if (sync && sync.enabled()) {
        try { await sync.pushReview(memberId, dateKey, status); } catch (err) { /* 次回同期で再試行可 */ }
      }
    } else if (store.data.team) {
      const m = store.data.team.members.find(m => m.id === memberId);
      if (m && m.days[dateKey]) m.days[dateKey].status = status;
    }
    store.save(); pushUpdate();
    return buildState();
  });

  ipcMain.handle('demo:reseed', () => {
    store.data.team = seedTeam();
    store.save(); pushUpdate();
    return buildState();
  });
}

// ---- ライフサイクル -------------------------------------------------------
app.whenReady().then(() => {
  store = new Store(app.getPath('userData'));
  if (!store.data.team) store.data.team = seedTeam();
  applyPolicyParams(); store.save();
  registerIpc();
  createWindow();
  createTray();
  startTracker();
  startRecoru();
  startWatcher();
  setTimeout(recheckAutoSubmitted, 3000);
  setupAutoUpdater();
  setTimeout(() => { checkFolders(); checkOvertime(); }, 60 * 1000);
  setInterval(() => { checkFolders(); checkOvertime(); }, 60 * 60 * 1000);
  if (store.lastRepair && store.lastRepair.review) {
    setTimeout(() => notify('案件工数の確認をお願いします',
      `案件IDの重複(同じ時間が複数案件に表示される不具合)を修復しました。${store.lastRepair.review}分の工数は案件タブの「要確認の工数」で振り分けてください。`), 8000);
  }
  applyActiveProfile();
  sync = new Sync(syncCfg);
  setInterval(() => { if (sync.enabled()) runSync(); }, 10 * 60 * 1000); // 無料枠節約のため10分間隔
  setTimeout(() => { if (sync.enabled()) runSync(); }, 10 * 1000);
  // スリープ復帰・ロック解除時も同期(10分以内に同期済みなら省略)。管理者ビューが古い情報のままになるのを防ぐ
  const syncOnWake = () => setTimeout(() => {
    if (sync.enabled() && Date.now() - (sync.status.lastSync || 0) >= 10 * 60 * 1000) runSync();
  }, 10 * 1000);
  powerMonitor.on('resume', syncOnWake);
  powerMonitor.on('unlock-screen', syncOnWake);
  setTimeout(remindPending, 30 * 1000);
  setInterval(remindPending, 6 * 60 * 60 * 1000);
  setInterval(checkBudgets, 10 * 60 * 1000);
  // 月次の自動書き出し(起動30秒後 + 6時間ごとにチェック。前月分を1回だけ書き出す)
  setTimeout(maybeAutoExport, 30 * 1000);
  setInterval(maybeAutoExport, 6 * 60 * 60 * 1000);

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
    else win.show();
  });
});

app.on('before-quit', () => {
  quitting = true;
  if (sampleTimer) clearInterval(sampleTimer);
  if (watcher) watcher.stop();
  if (currentKey && currentInterval) persistInterval(store.day(currentKey));
  if (currentKey) flushUnclassified(store.day(currentKey));
  if (store) store.save();
});

app.on('window-all-closed', () => { /* トレイ常駐のため終了しない */ });
