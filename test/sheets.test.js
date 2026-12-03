'use strict';
const assert = require('assert');
const sh = require('../src/sheets');

const members = [
  { name: '佐藤', days: {
    '2026-09-01': { estimation: { start: new Date(2026, 8, 1, 9, 0).getTime(), end: new Date(2026, 8, 1, 18, 0).getTime(), workMin: 480, breakMin: 60 }, status: 'approved', meetingMin: 30, projectMin: { p1: 300, p2: 180 } },
    '2026-08-31': { estimation: { start: 1, end: 2, workMin: 100, breakMin: 0 }, status: 'submitted', projectMin: { p1: 100 } } // 前月・対象外
  } }
];
const projById = { p1: { code: 'F001', name: 'A案件' }, p2: { code: 'T002', name: 'B案件' } };

// 履歴: 2026-09 のみ
const hist = sh.historyRows(members, '2026-09', (s) => s);
assert.strictEqual(hist.tab, '履歴_2026-09');
assert.strictEqual(hist.rows.length, 1);
assert.deepStrictEqual(hist.rows[0].slice(0, 7), ['佐藤', '2026-09-01', '火', '09:00', '18:00', '01:00', '08:00']);
assert.strictEqual(hist.rows[0][7], '00:30'); // 会議

// 工数: 1行 = 1日 × 1人 × 1案件。楽楽販売の案件IDは未入力なら空欄
const rep = sh.reportRows(members, '2026-09', { ...projById, p1: { ...projById.p1, rakurakuId: 'R-77' } });
assert.strictEqual(rep.tab, '工数_2026-09');
assert.deepStrictEqual(rep.headers, ['年月日', 'ユーザ', '案件コード', '案件名', '楽楽販売の案件ID', '合計(h)']);
assert.deepStrictEqual(rep.rows, [
  ['2026/09/01', '佐藤', 'F001', 'A案件', 'R-77', 5],
  ['2026/09/01', '佐藤', 'T002', 'B案件', '', 3]
]);

// 端数の工数: 0.4分は 0.01h として出す。0.3分未満(0.05分)は出さない
const frac = { name: '中村', days: {} };
for (let i = 1; i <= 5; i++) frac.days[`2026-09-0${i}`] = { projectMin: { p1: 0.4, p2: 0.05 } };
const fr = sh.reportRows([frac], '2026-09', projById);
assert.deepStrictEqual(fr.rows.map(r => [r[0], r[2], r[5]]), [1, 2, 3, 4, 5].map(i => [`2026/09/0${i}`, 'F001', 0.01]));

// 月ハッシュ・月キー
assert.strictEqual(sh.monthKey(new Date(2026, 9, 7)), '2026-10');
assert.strictEqual(sh.contentHash([[1, 'a']]), sh.contentHash([[1, 'a']]));
assert.notStrictEqual(sh.contentHash([[1, 'a']]), sh.contentHash([[1, 'b']]));

// 回帰: 「未提出」に戻した日は古い提出値ではなく最新の推定値を書き出す
const stale = { '2026-09-05': {
  status: 'pending',
  submitted: { start: new Date(2026, 8, 5, 4, 25).getTime(), end: new Date(2026, 8, 6, 1, 50).getTime(), workMin: 824, breakMin: 461, auto: true },
  estimation: { start: new Date(2026, 8, 5, 4, 25).getTime(), end: new Date(2026, 8, 6, 1, 50).getTime(), workMin: 400, breakMin: 885 }
} };
const hs = sh.historyRows([{ name: '福永', days: stale }], '2026-09', (s) => s);
assert.strictEqual(hs.rows[0][6], '06:40');      // 実働 = 推定値(400分)。提出値824分ではない
assert.strictEqual(hs.rows[0][4], '25:50');      // 日をまたぐ終業は24時超え表記

// 案件リストタブ(制作・登録者)
const pl = sh.projectListSheet([{ code: 'T2', name: 'B', makers: [], sales: ['営業'], createdBy: '福永', createdAt: new Date(2026, 9, 7).getTime() }, { code: 'F1', name: 'A', makers: ['田部', '宮成'] }, { name: 'コードなし' }]);
assert.strictEqual(pl.tab, '案件リスト');
assert.deepStrictEqual(pl.rows.map(r => r[0]), ['F1', 'T2']);
assert.deepStrictEqual(pl.rows[1], ['T2', 'B', '', '営業', '福永', '稼働中', '2026/10/07', '']);
assert.strictEqual(pl.rows[0][2], '田部, 宮成');

console.log('✓ all sheets tests passed');

// ---- v0.12: 個人タブ + チーム集計(GASで再構成) ----
assert.strictEqual(sh.safeTabName('山田/太郎[営業]'), '山田太郎営業');
const px = sh.personalExport(members[0], '2026-09', projById, (s) => s);
assert.deepStrictEqual(px.sheets.map(s => s.tab), ['履歴_2026-09_佐藤', '工数_2026-09_佐藤']);
assert.deepStrictEqual(px.summaries, [{ tab: '履歴_2026-09', from: '履歴_2026-09_' }, { tab: '工数_2026-09', from: '工数_2026-09_' }]);

// GASスクリプトを擬似スプレッドシートで実行し、2人が順に書いても互いに消えないことを確認
function fakeSpreadsheet() {
  const tabs = new Map();
  const mk = (name) => {
    let vals = [];
    return {
      getName: () => name,
      clearContents: () => { vals = []; },
      getRange: (r, c, nr, nc) => ({ setValues: (v) => { assert.strictEqual(v.length, nr); vals = v.map(x => x.map(String)); } }),
      getDataRange: () => ({ getDisplayValues: () => vals })
    };
  };
  return {
    tabs,
    getSheetByName: (n) => tabs.get(n) || null,
    insertSheet: (n) => { const t = mk(n); tabs.set(n, t); return t; },
    getSheets: () => [...tabs.values()]
  };
}
const ss = fakeSpreadsheet();
const gasEnv = {
  SpreadsheetApp: { getActiveSpreadsheet: () => ss },
  LockService: { getScriptLock: () => ({ waitLock() {}, releaseLock() {} }) },
  ContentService: { MimeType: { JSON: 'json' }, createTextOutput: (t) => ({ t, setMimeType() { return JSON.parse(t); } }) }
};
const doPost = new Function(...Object.keys(gasEnv), sh.gasScript('abc') + '\nreturn doPost;')(...Object.values(gasEnv));
const send = (payload) => doPost({ postData: { contents: JSON.stringify(payload) } });

assert.strictEqual(send({ token: 'wrong', sheets: [] }).ok, false);
const other = sh.personalExport({ name: '鈴木', days: members[0].days }, '2026-09', projById, (s) => s);
assert.deepStrictEqual(send({ token: 'abc', ...px }), { ok: true, v: sh.GAS_VERSION });
send({ token: 'abc', ...other });
send({ token: 'abc', ...px }); // 佐藤が再書き出ししても鈴木の分は残る
const team = ss.getSheetByName('履歴_2026-09').getDataRange().getDisplayValues();
assert.strictEqual(team[0][0], 'ユーザ');
assert.deepStrictEqual(team.slice(1).map(r => r[0]).sort(), ['佐藤', '鈴木']);
assert.strictEqual(ss.getSheetByName('工数_2026-09').getDataRange().getDisplayValues().length, 1 + 4);
// 旧形式(ユーザ,案件コード,案件名,分,時間(h))の個人タブは、新形式のチーム集計に混ぜない
send({ token: 'abc', sheets: [{ tab: '工数_2026-09_旧版さん', headers: ['ユーザ', '案件コード', '案件名', '分', '時間(h)'], rows: [['旧版さん', 'F001', 'A案件', 60, 1]] }], summaries: px.summaries });
const rep2 = ss.getSheetByName('工数_2026-09').getDataRange().getDisplayValues();
assert.strictEqual(rep2[0][0], '年月日');
assert.ok(!rep2.some(r => r.includes('旧版さん')));
// 旧版(9列)の履歴は、新版(14列)の先頭部分と同じ見出しなので引き続き連結する
send({ token: 'abc', sheets: [{ tab: '履歴_2026-09_旧版さん', headers: ['ユーザ', '日付', '曜日', '始業', '終業', '休憩', '実働', '会議', '状態'], rows: [['旧版さん', '2026-09-02', '水', '09:00', '18:00', '01:00', '08:00', '00:00', '承認済み']] }], summaries: px.summaries });
assert.ok(ss.getSheetByName('履歴_2026-09').getDataRange().getDisplayValues().some(r => r[0] === '旧版さん'));

console.log('✓ v0.12 team sheets tests passed');

// --- v5: 工数調整タブの読み出し(action=adjusted) ---
{
  const vm = require('vm');
  const S = require('../src/sheets');
  const tabs = { '工数調整内訳_2026-11': [['ユーザ', '案件コード', '案件名', '実測(分)', '按分(分)', '合計(分)', '合計(h)', '按分の根拠'], ['中村', 'F001', 'labo', '97', '120', '217', '3.62', '制作担当']], '工数調整_2026-11': [['年月日', 'ユーザ', '案件コード', '案件名', '楽楽販売の案件ID', '合計(h)'], ['2026-11-04', '福永', 'T838', 'A, B', '', '1.5']] };
  let adjusted = [];
  const ctx = {
    LockService: { getScriptLock: () => ({ waitLock() {}, releaseLock() {} }) },
    SpreadsheetApp: { getActiveSpreadsheet: () => ({ getSheetByName: (n) => tabs[n] ? { getName: () => n, getDataRange: () => ({ getDisplayValues: () => tabs[n] }) } : null, getSheets: () => [] }) },
    ContentService: { MimeType: { JSON: 'json' }, createTextOutput: (t) => ({ setMimeType() { return JSON.parse(t); } }) }
  };
  vm.createContext(ctx);
  vm.runInContext(S.gasScript('tk'), ctx);
  const call = (b) => ctx.doPost({ postData: { contents: JSON.stringify({ token: 'tk', ...b }) } });
  assert.strictEqual(call({ token: 'x', action: 'adjusted', month: '2026-11' }).ok, false);
  let r = call({ action: 'adjusted', month: '2026-11' });
  assert.ok(r.ok && r.v === 6 && r.values.length === 2 && r.values[0][0] === '年月日' && r.hasAdjust === false);
  r = call({ action: 'adjusted', month: '2026-11', kind: 'detail' });
  assert.ok(r.ok && r.tab === '工数調整内訳_2026-11' && r.values[1][7] === '制作担当');
  r = call({ action: 'adjusted', month: '2026-10' });
  assert.ok(!r.ok && r.notFound);
  assert.ok(!call({ action: 'adjusted', month: 'x' }).ok);
  // 工数調整スクリプト(adjustMonth)が同じプロジェクトにあれば、recalc で作り直してから返す
  vm.runInContext("function adjustMonth(ym){ adjustedCalls.push(ym); return '[v] ok'; }", Object.assign(ctx, { adjustedCalls: adjusted }));
  r = call({ action: 'adjusted', month: '2026-11', recalc: true });
  assert.ok(r.ok && r.message === '[v] ok'); assert.deepStrictEqual(adjusted, ['2026-11']);
  call({ action: 'adjusted', month: '2026-11' }); assert.strictEqual(adjusted.length, 1);
  // 通常の書き出しも v5
  assert.strictEqual(call({ sheets: [], summaries: [] }).v, 6);
  // CSV: BOM・CRLF・カンマ/引用符/改行のエスケープ
  assert.strictEqual(S.toCsv([['a', 'b,c'], ['"q"', 'x\ny']]), '﻿a,"b,c"\r\n"""q""","x\ny"\r\n');
  console.log('sheets v5 adjusted ok');
}
