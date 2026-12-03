'use strict';
/**
 * Google スプレッドシート連携(Google Apps Script ウェブアプリ経由)。
 * OAuth不要。ユーザーは対象シートにGASを貼り付けてウェブアプリ公開し、その/exec URLを設定するだけ。
 * アプリは月ごとのタブに「履歴」「工数」を書き出す(タブ内容を置き換える冪等な書き込み)。
 *
 * 送信ペイロード: { token, sheets: [ { tab, headers:[...], rows:[[...],...] }, ... ], summaries: [ { tab, from }, ... ] }
 *
 * v0.12〜: 各メンバーは「自分の分だけ」を個人タブ(履歴_2026-09_山田)に書く。
 * チーム全員分のタブ(履歴_2026-09)はGAS側が個人タブを連結して作り直す(summaries)。
 * これにより、複数人が同じスプレッドシートへ書き込んでも互いに上書きし合わない。
 */
const GAS_VERSION = 6; // 3: 列数の違う個人タブ(旧版の書き出し)も揃えて連結 / 4: 見出しの違う個人タブ(旧形式の工数)は連結しない / 5: 工数調整タブの読み出し(action=adjusted) / 6: 工数調整内訳タブの読み出し(kind=detail)
const GAS_MIN_VERSION = 4; // 下記 GAS_SCRIPT が返す v。古いスクリプトの検出に使う(v2 以前は列数の違う個人タブの連結で失敗する)
const recoru = require('./recoru');
const WD = ['日', '月', '火', '水', '木', '金', '土'];

function fmtTime(ts) {
  if (ts == null) return '';
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}
function hhmm(min) {
  min = Math.round(min || 0);
  return `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;
}
function inMonth(key, ym) { return String(key).slice(0, 7) === ym; }
/** 日時 → 'YYYY-MM'(ローカル時刻) */
function monthKey(d = new Date()) {
  d = new Date(d);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}
/** 書き出し内容の簡易ハッシュ(JSON長 + 32bit FNV-1a)。内容が変わったかの判定用 */
function contentHash(obj) {
  const str = JSON.stringify(obj);
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `${str.length}:${h.toString(16)}`;
}

/** 履歴タブの行: [ユーザ,日付,曜日,始業,終業,休憩,実働,会議,状態] */
function historyRows(members, ym, statusLabel) {
  // 末尾に時刻・区分の列を追加(旧版の列並びと揃うよう、既存列の後ろに足す)
  const headers = ['ユーザ', '日付', '曜日', '始業', '終業', '休憩', '実働', '会議', '状態', ...recoru.TIME_HEADERS];
  const rows = [];
  for (const m of members) {
    for (const k of Object.keys(m.days || {}).sort()) {
      if (!inMonth(k, ym)) continue;
      const d = m.days[k];
      // 提出済みは提出値(承認待ちの水増し修正は推定値)、未提出・差し戻しは最新の推定/修正値。
      // (以前は未提出に戻した日も古い提出値を書き出していた)
      const est = d.estimation || d.submitted || d.correction ? recoru.historyRecord(d).rec : d;
      if (!est || est.start == null) continue;
      const wd = WD[new Date(k).getDay()];
      rows.push([
        m.name, k, wd, recoru.clock(k, est.start), recoru.clock(k, est.end),
        hhmm(recoru.breakMinOf(est, recoru.breaksOf(d, est))), hhmm(est.workMin), hhmm(d.meetingMin || 0),
        statusLabel(d.status) || d.status || '',
        ...recoru.timeColumns(k, est, recoru.breaksOf(d, est))
      ]);
    }
  }
  return { tab: `履歴_${ym}`, headers, rows };
}

/**
 * 工数タブの行(1行 = 1日 × 1人 × 1案件): [年月日, ユーザ, 案件コード, 案件名, 楽楽販売の案件ID, 合計(h)]
 * 楽楽販売の案件IDは案件の編集で入力したもの(未入力は空欄)。合計(h)は小数2桁(時刻と誤認されないよう)
 */
const REPORT_HEADERS = ['年月日', 'ユーザ', '案件コード', '案件名', '楽楽販売の案件ID', '合計(h)'];
function reportRows(members, ym, projById) {
  const rows = [];
  for (const m of members) {
    for (const k of Object.keys(m.days || {}).sort()) {
      if (!inMonth(k, ym)) continue;
      for (const [pid, raw] of Object.entries(m.days[k].projectMin || {})) {
        const h = Math.round((Number(raw) || 0) / 60 * 100) / 100;
        if (h <= 0) continue; // 0.3分未満は出さない
        const p = projById[pid];
        rows.push([k.replace(/-/g, '/'), m.name, p ? p.code : pid, p ? p.name : '(削除済み)', (p && p.rakurakuId) || '', h]);
      }
    }
  }
  // 日付 → 案件コード → ユーザの順
  rows.sort((a, b) => String(a[0]).localeCompare(String(b[0])) || String(a[2]).localeCompare(String(b[2])) || String(a[1]).localeCompare(String(b[1])));
  return { tab: `工数_${ym}`, headers: REPORT_HEADERS, rows };
}

/** シート名に使えない文字を除去(Googleスプレッドシートの制約: []*?:/\\ 不可・100文字以内) */
function safeTabName(name) {
  return String(name || '').replace(/[\[\]*?:\/\\]/g, '').trim().slice(0, 40) || '名称未設定';
}

/**
 * 1人分の書き出し内容: 個人タブ2つ + GASに作らせるチーム集計タブ2つ
 * @returns {{ sheets: Array, summaries: Array }}
 */
function personalExport(member, ym, projById, statusLabel) {
  const who = safeTabName(member.name);
  const hist = historyRows([member], ym, statusLabel);
  const rep = reportRows([member], ym, projById);
  const sheets = [
    { ...hist, tab: `${hist.tab}_${who}` },
    { ...rep, tab: `${rep.tab}_${who}` }
  ];
  const summaries = [
    { tab: hist.tab, from: `${hist.tab}_` },
    { tab: rep.tab, from: `${rep.tab}_` }
  ];
  return { sheets, summaries };
}

/** スプレッドシートに貼り付けるGASコード(アプリの設定画面に表示する) */
function gasScript(token) {
  return `const TOKEN = ${JSON.stringify(token || '')}; // 合言葉(任意)。アプリの合言葉と同じ文字列に

function doPost(e) {
  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(30000); // 複数人の同時書き込みを順番に処理
    const body = JSON.parse(e.postData.contents);
    if (TOKEN && body.token !== TOKEN) return out({ ok:false, error:'合言葉が一致しません' });
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    // 工数調整済み(工数調整_YYYY-MM)の読み出し。recalc なら同じプロジェクトの工数調整スクリプト(adjustMonth)で作り直してから返す
    if (body.action === 'adjusted') {
      const ym = String(body.month || '');
      if (!/^\\d{4}-\\d{2}$/.test(ym)) return out({ ok:false, v:${GAS_VERSION}, error:'月の指定が正しくありません' });
      const hasAdjust = typeof adjustMonth === 'function';
      const msg = body.recalc && hasAdjust ? String(adjustMonth(ym)) : '';
      const tabName = (body.kind === 'detail' ? '工数調整内訳_' : '工数調整_') + ym; // detail: ユーザ×案件の月合計(実測・按分・根拠)
      const sh = ss.getSheetByName(tabName);
      if (!sh) return out({ ok:false, v:${GAS_VERSION}, notFound:true, hasAdjust:hasAdjust, error: msg || ('「' + tabName + '」タブがありません') });
      return out({ ok:true, v:${GAS_VERSION}, tab:sh.getName(), values:sh.getDataRange().getDisplayValues(), message:msg, hasAdjust:hasAdjust });
    }
    (body.sheets || []).forEach(function(s) { writeTab(ss, s.tab, s.headers, s.rows || []); });
    // チーム全員分: 「履歴_2026-09_〇〇」などの個人タブを連結して作り直す
    (body.summaries || []).forEach(function(sum) {
      // 一番列の多い見出しに揃える。見出しがその先頭部分と一致しない個人タブ(旧形式・更新前のアプリ)は混ぜない
      const tabs = [];
      ss.getSheets().forEach(function(sh) {
        if (sh.getName().indexOf(sum.from) !== 0) return;
        const v = sh.getDataRange().getDisplayValues(); // 表示どおりの文字列で連結(時刻の型変換を避ける)
        if (v.length) tabs.push(v);
      });
      let headers = null, rows = [];
      tabs.forEach(function(v){ if (!headers || v[0].length > headers.length) headers = v[0]; });
      tabs.forEach(function(v){
        if (v[0].join('\\t') !== headers.slice(0, v[0].length).join('\\t')) return;
        rows = rows.concat(v.slice(1).filter(function(r){ return r.join('') !== ''; }));
      });
      if (headers) writeTab(ss, sum.tab, headers, rows);
    });
    return out({ ok:true, v:${GAS_VERSION} });
  } catch (err) {
    return out({ ok:false, error:String(err) });
  } finally {
    lock.releaseLock();
  }
}
function writeTab(ss, tab, headers, rows) {
  const sh = ss.getSheetByName(tab) || ss.insertSheet(tab);
  sh.clearContents();
  const n = headers.length;
  const values = [headers].concat(rows.map(function(r){ r = r.slice(0, n); while (r.length < n) r.push(''); return r; }));
  sh.getRange(1, 1, values.length, n).setValues(values);
}
function out(o){ return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }`;
}

/** 「案件リスト」タブ: 工数按分スクリプトが制作・登録者を読む */
function projectListSheet(projects) {
  const ymd = (t) => { if (!t) return ''; const d = new Date(t); return `${d.getFullYear()}/${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}`; };
  const rows = (projects || []).filter(p => p.code)
    .sort((a, b) => String(a.code).localeCompare(String(b.code)))
    .map(p => [p.code, p.name || '', (p.makers || []).join(', '), (p.sales || []).join(', '), p.createdBy || '',
      (p.status || 'active') === 'active' ? '稼働中' : '納品完了', ymd(p.createdAt), p.rakurakuId || '']);
  return { tab: '案件リスト', headers: ['案件コード', '案件名', '制作', '担当営業', '登録者', 'ステータス', '登録日', '楽楽販売の案件ID'], rows };
}

/** GASウェブアプリへPOST */
/** GASに任意の操作を送る(工数調整タブの読み出しなど)。応答のJSONをそのまま返す */
async function postAction(url, token, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...body, token: token || '' }),
    redirect: 'follow'
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`スプレッドシートの読み出し失敗: HTTP ${res.status} ${text.slice(0, 150)}`);
  try { return JSON.parse(text); } catch (e) { throw new Error('スプレッドシートの応答を読めませんでした(書き出し用URL・スクリプトのデプロイを確認してください)'); }
}

/** 2次元配列 → CSV(Excelで文字化けしないようBOM付き・CRLF) */
function toCsv(values) {
  const cell = (v) => { const t = String(v == null ? '' : v); return /[",\r\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; };
  return '\ufeff' + (values || []).map(r => r.map(cell).join(',')).join('\r\n') + '\r\n';
}

async function post(url, token, sheets, summaries) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: token || '', sheets, summaries: summaries || [] }),
    redirect: 'follow'
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`スプレッドシート書き込み失敗: HTTP ${res.status} ${text.slice(0, 150)}`);
  let json; try { json = JSON.parse(text); } catch (e) { json = null; }
  if (json && json.ok === false) {
    const e = String(json.error || '不明');
    // v2 以前のGASは、旧版(9列)と新版(14列)の個人タブを連結できない
    if (/列数|number of columns/i.test(e)) throw new Error('スプレッドシート側のGASスクリプトが古いため書き出せません。設定画面の「スプレッドシート連携」にある最新のスクリプトに貼り替えて、新しいバージョンとしてデプロイし直してください(URLは変わりません)。' + `(${e})`);
    throw new Error(`スプレッドシート側エラー: ${e}`);
  }
  return json || { ok: true };
}

module.exports = { postAction, toCsv, GAS_MIN_VERSION, historyRows, reportRows, monthKey, contentHash, personalExport, projectListSheet, safeTabName, gasScript, post, hhmm, fmtTime, GAS_VERSION };
