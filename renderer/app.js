'use strict';
/* 全自動勤怠管理くん renderer */
let state = null;
let activeTab = 'today';

const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const CONF = { STABLE: '安定', UNSURE: '微妙', LOW: '不安定' };
const STATUS = { recording: '記録中', pending: '未提出', submitted: '提出済み', approved: '承認済み', rejected: '差し戻し' };
const MODES = [
  { id: 'auto', name: 'オート', desc: 'すべて自動提出。推定結果をそのまま提出します。' },
  { id: 'moderate', name: 'ほどほど', desc: '不安定な日だけ手動確認。それ以外は自動提出。', pop: '一番人気' },
  { id: 'strict', name: 'きっちり', desc: '安定した日のみ自動提出。微妙な日は確認します。' },
  { id: 'manual', name: 'マニュアル', desc: 'すべて確認してから提出。自動提出しません。' }
];
/** 案件外の予定区分(src/calendar.js の EVENT_KINDS と揃える)。カレンダー登録・今日の工数内訳で共通利用 */
const EVENT_KINDS = { internal: '社内会議（案件外）', shoot: '撮影・ロケハン' };
/** 休暇・申請の区分(src/calendar.js の LEAVE_KINDS と揃える)。勤怠推定には使わず、登録者の名前が自動で付く */
const LEAVE_KINDS = {
  lv_paid: '有休申請', lv_special: '特別休暇申請', lv_maternity: '産前産後休業',
  lv_childcare_f: '育児休業（女性）', lv_childcare_m: '育児休業（男性）', lv_care: '介護休業',
  lv_nursing: '介護・看護休暇', lv_confirm: '確定処理依頼'
};
const KIND_COLORS = { internal: '#3577d4', shoot: '#8a5cd0', ...Object.fromEntries(Object.keys(LEAVE_KINDS).map(k => [k, '#d0563b'])) };
const kindLabel = (k) => EVENT_KINDS[k] || LEAVE_KINDS[k] || '';
const isLeaveKind = (k) => Object.prototype.hasOwnProperty.call(LEAVE_KINDS, k);
const WD = ['日', '月', '火', '水', '木', '金', '土'];

function fmtTime(ts) {
  if (ts == null) return '--:--';
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}
function fmtDur(min) {
  if (min == null || isNaN(min)) return '-';
  // 工数は小数(15秒単位)のことがあるため先に分へ丸める(丸めないと 59.6分 → 0:60 になる)
  const m = Math.round(min);
  return `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}`;
}
function fmtDate(key) {
  const [y, m, d] = key.split('-').map(Number);
  const wd = WD[new Date(y, m - 1, d).getDay()];
  return `${m}/${d} (${wd})`;
}
/** ms タイムスタンプ → YYYY/MM/DD(未設定は '-') */
function fmtYMD(ts) {
  if (!ts) return '-';
  const d = new Date(ts);
  if (isNaN(d)) return '-';
  return `${d.getFullYear()}/${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}`;
}
function hm(min) { return `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`; }
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg; t.classList.add('show');
  clearTimeout(t._h); t._h = setTimeout(() => t.classList.remove('show'), 2600);
}
function effective(day) { return day && (day.correction || day.estimation); }

/* ---------- 今日 ---------- */
function segmentsFromCorrection(c) {
  const segs = [];
  let cur = c.start;
  const brs = [...(c.breaks || [])].sort((a, b) => a.s - b.s);
  for (const b of brs) {
    if (b.s > cur) segs.push({ s: cur, e: b.s, kind: 'work' });
    segs.push({ s: b.s, e: b.e, kind: 'break' });
    cur = b.e;
  }
  if (c.end > cur) segs.push({ s: cur, e: c.end, kind: 'work' });
  return segs;
}

/** est.segments が無い/空でも、start・end・breaks から帯を再構成する */
function timelineSegs(est) {
  if (est.segments && est.segments.length) return est.segments;
  const brs = [...(est.breaks || [])].filter(b => b.e > b.s).sort((a, b) => a.s - b.s);
  const segs = [];
  let cur = est.start;
  for (const b of brs) {
    if (b.s > cur) segs.push({ s: cur, e: b.s, kind: 'work', label: '稼働' });
    const kind = b.kind === 'exclude' ? 'exclude' : 'break';
    segs.push({ s: Math.max(b.s, cur), e: b.e, kind, label: kind === 'exclude' ? '対象外' : '休憩' });
    cur = Math.max(cur, b.e);
  }
  if (est.end > cur) segs.push({ s: cur, e: est.end, kind: 'work', label: '稼働' });
  return segs;
}

/** marks: 帯の上に重ねて表示する時間帯 [{s,e,label}](突発の社内会議) */
function timelineHTML(est, marks = []) {
  if (!est || est.start == null) return '<div class="muted">まだ稼働が検知されていません</div>';
  const segs = timelineSegs(est);
  const d0 = new Date(est.start);
  const base = new Date(d0.getFullYear(), d0.getMonth(), d0.getDate()).getTime();
  const fromH = Math.min(8, d0.getHours());
  const toH = Math.max(19, new Date(est.end).getHours() + 1);
  const span = (toH - fromH) * 3600000;
  const x = ts => Math.max(0, Math.min(100, ((ts - base - fromH * 3600000) / span) * 100));
  let bars = '';
  for (const s of segs) {
    const l = x(s.s), w = Math.max(0.4, x(s.e) - l);
    bars += `<div class="tl-seg ${esc(s.kind)}" style="left:${l}%;width:${w}%" title="${esc(s.label || s.kind)} ${fmtTime(s.s)}〜${fmtTime(s.e)}"></div>`;
  }
  for (const m of marks) {
    const l = x(m.s), w = Math.max(0.4, x(m.e) - l);
    bars += `<div style="position:absolute;top:2px;height:5px;left:${l}%;width:${w}%;background:${KIND_COLORS.internal};border-radius:3px" title="${esc(m.label)} ${fmtTime(m.s)}〜${fmtTime(m.e)}"></div>`;
  }
  const ticks = [];
  for (let h = fromH; h <= toH; h += Math.ceil((toH - fromH) / 5)) ticks.push(`<span>${h}:00</span>`);
  return `<div class="timeline">${bars}</div><div class="tl-axis">${ticks.join('')}</div>
    <div class="legend">
      <span><i style="background:var(--green)"></i>稼働</span>
      <span><i style="background:#c3cdc6"></i>休憩</span>
      <span><i style="background:var(--amber)"></i>微妙な空白</span>
      <span><i style="background:repeating-linear-gradient(45deg,#c3cdc6,#c3cdc6 3px,#aab6ad 3px,#aab6ad 6px)"></i>対象外(移動等)</span>
      ${marks.length ? `<span><i style="background:${KIND_COLORS.internal}"></i>社内会議(ボタンで記録)</span>` : ''}
    </div>`;
}

/* 突発の社内会議(main.js の startMeeting/endMeeting。記録は本人の day.calendar の adhoc 予定) */
function adhocMeetings(day) {
  return ((day && day.calendar) || []).filter(ev => ev.adhoc).sort((a, b) => a.s - b.s);
}
function meetingProj(m) {
  return m.projectId ? (state.projects || []).find(p => p.id === m.projectId) || null : null;
}
function meetingTagHTML(m) {
  const p = meetingProj(m);
  return p ? `<span class="tag work">${esc(p.code)}</span> ${esc(p.name)}`
    : `<span class="tag" style="background:#eef3fb;color:${KIND_COLORS.internal}">${esc(kindLabel('internal'))}</span>`;
}
/** タイムラインに重ねる会議の時間帯(記録中は今まで) */
function meetingMarks(day) {
  return adhocMeetings(day).map(m => ({ s: m.s, e: m.open ? Math.max(m.s, Date.now()) : m.e, label: '社内会議' }))
    .filter(m => m.e > m.s);
}
function meetingCardHTML(day) {
  const list = adhocMeetings(day);
  const open = list.find(m => m.open);
  const maxH = (state.meetingMaxMin || 240) / 60;
  let head;
  if (open) {
    const el = Math.max(0, Math.floor((Date.now() - open.s) / 60000));
    head = `<div class="grow"><b>🗣 社内会議中（${fmtTime(open.s)}〜、経過 ${el}分）</b> ${meetingTagHTML(open)}
        <div class="muted">PCを離れていても、この間は勤務(会議)として記録します。終了を押し忘れても${maxH}時間で自動終了します。</div></div>
      <button class="btn sm ghost danger" data-act="meeting-del" data-id="${esc(open.id)}" title="間違えて開始した場合">取り消し</button>
      <button class="btn primary" data-act="meeting-end">社内会議 終了</button>`;
  } else {
    const actives = (state.projects || []).filter(p => p.active !== false && (p.status || 'active') === 'active');
    const sel = actives.some(p => p.id === renderToday.meetingPid) ? renderToday.meetingPid : '';
    head = `<div class="grow"><b>突然始まった社内会議も、ボタンで勤務として記録</b>
        <div class="muted">始まったら「開始」、終わったら「終了」。PCを離れている間も会議の時間として記録します(トレイメニューからも操作できます)。</div></div>
      <select id="mt-proj" style="width:190px;margin:0" title="会議の時間を計上する先(案件の会議なら案件を選択)">
        <option value="">${esc(kindLabel('internal'))}</option>
        ${actives.map(p => `<option value="${esc(p.id)}"${p.id === sel ? ' selected' : ''}>${esc(p.code)} ${esc(p.name)}</option>`).join('')}
      </select>
      <button class="btn primary" data-act="meeting-start">社内会議 開始</button>`;
  }
  const done = list.filter(m => !m.open);
  const rows = done.map(m => `<div class="rule-item">
      <div class="grow"><b>${fmtTime(m.s)}〜${fmtTime(m.e)}</b>(${Math.round((m.e - m.s) / 60000)}分) ${meetingTagHTML(m)}</div>
      <button class="btn sm" data-act="meeting-edit" data-id="${esc(m.id)}">時刻を修正</button>
      <button class="btn sm ghost danger" data-act="meeting-del" data-id="${esc(m.id)}">削除</button>
    </div>`).join('');
  return `<div class="card" ${open ? `style="border-color:#b9cff0;background:#f3f7fd"` : ''}>
    <div class="row">${head}</div>
    ${rows ? `<div class="mt8"><div class="muted">今日記録した社内会議</div>${rows}</div>` : ''}
  </div>`;
}

function openMeetingEditModal(id) {
  const key = state.todayKey;
  const m = adhocMeetings(state.days[key]).find(x => x.id === id && !x.open);
  if (!m) return;
  const root = $('#modal-root');
  root.innerHTML = `<div class="overlay"><div class="modal">
    <h2>社内会議の時刻を修正</h2>
    <div class="muted">${meetingTagHTML(m)}</div>
    <div class="field-row mt8">
      <label class="field">開始<input type="time" id="mt-s" value="${fmtTime(m.s)}"></label>
      <label class="field">終了<input type="time" id="mt-e" value="${fmtTime(m.e)}"></label>
    </div>
    <div class="foot">
      <button class="btn" data-act="modal-close">キャンセル</button>
      <button class="btn primary" data-act="mt-save">修正を保存</button>
    </div>
  </div></div>`;
  // 勤務日は dayStartHour 時から翌日の同時刻まで(それより前の時刻は翌日の深夜として扱う)
  const ds = (state.settings.dayStartHour ?? 4) * 60;
  const toMin = (v) => { const [h, mm] = String(v || '').split(':').map(Number); const t = h * 60 + mm; return t < ds ? t + 1440 : t; };
  root.onclick = async (e) => {
    const act = e.target.dataset.act;
    if (act === 'modal-close' || e.target.classList.contains('overlay')) { root.innerHTML = ''; root.onclick = null; return; }
    if (act === 'mt-save') {
      const sMin = toMin($('#mt-s').value), eMin = toMin($('#mt-e').value);
      if (!Number.isFinite(sMin) || !Number.isFinite(eMin)) { toast('時刻を入力してください'); return; }
      const r = await window.api.updateMeeting(key, id, sMin, eMin);
      if (!r.ok) { toast(r.error); return; }
      state = r.state;
      root.innerHTML = ''; root.onclick = null;
      renderToday(); toast('社内会議の時刻を修正しました');
    }
  };
}

function suggestionHTML(sug, key, idx) {
  return `<div class="suggestion" data-key="${esc(key)}" data-idx="${idx}">
    <div class="who">全自動勤怠管理くん AI</div>
    <div>${esc(sug.text)}</div>
    <div class="actions">
      <button class="btn primary sm" data-act="sug-add">マイルールに追加</button>
      <button class="btn sm" data-act="sug-once">今回だけ</button>
    </div>
    <div class="muted mt8">次回の似た時間帯から、自動でこのルールを適用します</div>
  </div>`;
}

/** 監視フォルダの登録を促すバナー + 制作担当の案件フォルダが無い案件のアラート(1件ずつ) */
function folderBannerHTML() {
  const f = state.folderStatus;
  if (!f) return '';
  let title = '', body = '';
  if (f.noRoots) {
    title = '監視する案件フォルダが未登録です';
    body = 'このままでは<b>案件ごとの作業時間(工数)が記録されません</b>(出退勤は記録されます)。案件フォルダ(F000_名称)が並んでいる<b>親フォルダ</b>を登録してください。親フォルダごと登録すると、今後追加される案件も自動で対象になります。';
  } else if ((f.missing || []).length) {
    title = '監視フォルダが見つかりません';
    body = `外付けドライブやNASが接続されていない可能性があります。接続するまで工数が記録されません: ${f.missing.map(esc).join(', ')}`;
  }
  const banner = title ? `<div class="suggestion" style="background:var(--amber-bg);border-color:#f3ddb0;margin-bottom:12px">
    <div class="who" style="color:var(--amber)">📁 ${title}</div><div>${body}</div>
    <div class="actions"><button class="btn sm primary" data-act="watch-add">監視フォルダを追加</button></div>
  </div>` : '';
  // 監視フォルダが未接続のときは「無い」と断定できないので個別アラートは出さない
  return banner + ((f.missing || []).length ? '' : missingFolderCardHTML(f));
}

/** 制作にあなたの名前がある案件で、案件フォルダ(CODE_名称)が監視フォルダ内に無いもの(1件ずつ・対処ボタン付き) */
function missingFolderCardHTML(f) {
  const list = f.unregistered || [];
  if (!list.length) return '';
  const MAX = 10;
  const where = f.defaultParent ? `作成先: ${f.defaultParent}` : '作成先の親フォルダを選びます';
  const rows = list.slice(0, MAX).map(p => `<div style="border-top:1px solid #f3ddb0;padding:8px 0">
      <div><b>${esc(p.code)} ${esc(p.name)}</b> — 制作にあなたの名前がありますが、案件フォルダ(${esc(p.code)}_…)が監視フォルダ内に見つかりません</div>
      <div class="actions" style="margin-top:6px;flex-wrap:wrap;align-items:center">
        <button class="btn sm primary" data-act="folder-register" data-code="${esc(p.code)}" title="既にある案件フォルダ(またはその親フォルダ)を選んで監視対象にします">フォルダを登録</button>
        <button class="btn sm" data-act="folder-create" data-code="${esc(p.code)}" title="「${esc(p.folderName || p.code + '_')}」を作成します(${esc(where)})。作成前に確認します">フォルダを作成</button>
        <button class="btn sm ghost" data-act="folder-leave" data-id="${esc(p.id)}" data-code="${esc(p.code)}" data-name="${esc(p.name)}" title="この案件の制作からあなたの名前だけを外します">制作から外れる</button>
        <a href="#" class="muted" style="font-size:12px" data-act="folder-snooze" data-code="${esc(p.code)}" title="この案件のアラートと通知を7日間止めます">今は通知しない(7日)</a>
      </div></div>`).join('');
  return `<div class="suggestion" style="background:var(--amber-bg);border-color:#f3ddb0;margin-bottom:12px">
    <div class="who" style="color:var(--amber)">📁 制作担当の案件フォルダがありません(${list.length}件)</div>
    <div class="muted">フォルダが無いと、その案件の作業時間(工数)が記録されない可能性があります。フォルダを登録・作成するか、担当でなければ制作から外れてください。</div>
    <div class="mt8">${rows}</div>
    ${list.length > MAX ? `<div class="muted">ほか${list.length - MAX}件(上から順に対処すると表示されます)</div>` : ''}
    ${f.snoozedCount ? `<div class="muted" style="font-size:12px">7日間通知しない設定中: ${f.snoozedCount}件</div>` : ''}
  </div>`;
}

/** 私用モード・私用として除外した時間 */
function privateCardHTML(day) {
  const on = (state.privateUntil || 0) > Date.now();
  const by = (day && day.privateBy) || {};
  const total = Math.round((day && day.privateMin) || 0);
  const detail = [['mode', '私用モード'], ['app', '私用アプリ'], ['offhours', '時間外・休日(仕事の証拠なし)']]
    .filter(([k]) => by[k]).map(([k, l]) => `${l} ${fmtDur(Math.round(by[k]))}`).join(' / ');
  return `<div class="card" ${on ? 'style="border-color:#c9b8f0;background:#f7f4ff"' : ''}>
    <div class="row">
      <div class="grow"><b>${on ? `🔕 私用モード中(${fmtTime(state.privateUntil)}まで)— この間は勤怠に記録しません` : '私用で使うときは「私用モード」'}</b>
        <div class="muted">${total ? `今日 私用として除外: ${fmtDur(total)}(${detail})` : '時間外・休日は仕事のアプリ/案件フォルダ/会議など「仕事の証拠」がある時間だけ記録します。'}</div></div>
      ${on ? '<button class="btn sm" data-act="private-set" data-min="0">解除</button>'
        : [30, 60, 120].map(m => `<button class="btn sm ghost" data-act="private-set" data-min="${m}">${m < 60 ? m + '分' : m / 60 + '時間'}</button>`).join('')}
    </div></div>`;
}

/** みなし残業メーター */
function overtimeCardHTML() {
  const o = state.overtime;
  if (!o) return '';
  const pct = Math.min(100, Math.round(o.overtimeMin / o.limitMin * 100));
  const fpct = Math.min(100, Math.round(o.forecastMin / o.limitMin * 100));
  const color = { over: '#d9534f', warn: '#f0a92e', pace: '#f0a92e', ok: 'var(--green, #3aa76d)' }[o.level];
  const msg = {
    over: `⚠ みなし残業(${fmtDur(o.limitMin)})を超えています。上長に相談してください。`,
    warn: `みなし残業の${pct}%に達しました。月末予測 ${fmtDur(o.forecastMin)}。`,
    pace: `このペースだと月末に約${fmtDur(o.forecastMin)}となり、みなし残業を超える見込みです。`,
    ok: `月末予測 ${fmtDur(o.forecastMin)}`
  }[o.level];
  return `<div class="card">
    <div class="row"><h2 class="grow">今月の残業 <span style="color:${color}">${fmtDur(o.overtimeMin)}</span> <span class="muted">/ みなし ${fmtDur(o.limitMin)}</span></h2>
      ${o.legalHolidayMin ? `<span class="tag" title="日曜(法定休日)の労働は残業とは別に集計">休日労働 ${fmtDur(o.legalHolidayMin)}</span>` : ''}</div>
    <div style="position:relative;background:#eef2ef;border-radius:6px;height:14px;overflow:hidden;margin-top:6px">
      <div style="position:absolute;left:0;top:0;bottom:0;width:${fpct}%;background:${color};opacity:.25"></div>
      <div style="position:absolute;left:0;top:0;bottom:0;width:${pct}%;background:${color}"></div>
    </div>
    <div class="muted mt8">${msg}(残業 = 平日8時間超 + 土曜・祝日の労働。PC稼働からの推定値です)</div>
  </div>`;
}

/* ---------- レコル自動転記 ---------- */
const RECORU_RESULT = { ok: ['STABLE', '転記しました'], skip: ['UNSURE', 'スキップ'], fail: ['LOW', '失敗'] };
function recoruBreaksText(c) {
  if (c.breaksUnknown) return '<span class="muted">区間不明</span>';
  if (!c.breaks.length) return '<span class="muted">なし</span>';
  return c.breaks.map(b => `${esc(b.s)}-${esc(b.e)}`).join('<br>');
}
function recoruCandidatesTableHTML(cands, withCheck) {
  return `<div class="table-wrap"><table><thead><tr>${withCheck ? '<th></th>' : ''}<th>日付</th><th>開始</th><th>終了</th><th>休憩(区間)</th><th>実働</th><th>メモ</th></tr></thead>
    <tbody>${cands.map(c => `<tr>
      ${withCheck ? `<td><input type="checkbox" class="rc-day" value="${esc(c.key)}" checked></td>` : ''}
      <td style="white-space:nowrap">${esc(fmtDate(c.key))}</td><td>${esc(c.start)}</td><td>${esc(c.end)}</td>
      <td style="white-space:nowrap">${recoruBreaksText(c)}<div class="muted">計 ${hm(c.breakMin)}</div></td><td><b>${hm(c.workMin)}</b></td>
      <td class="muted" style="font-size:12px">${[
        c.status === 'pending' || c.status === 'rejected' ? `<span class="chip status-${esc(c.status)}">${STATUS[c.status]}</span> 転記の前に提出します` : '',
        c.error ? `<span class="chip LOW">${esc(c.error)}</span>` : '',
        ...c.notes.map(esc)].filter(Boolean).join('<br>')}</td></tr>`).join('')}</tbody></table></div>`;
}
function recoruResultsHTML(res) {
  const rows = (res.results || []).map(r => {
    const [cls, label] = RECORU_RESULT[r.status] || ['LOW', r.status];
    return `<tr><td style="white-space:nowrap">${esc(fmtDate(r.key))}</td><td><span class="chip ${cls}">${label}</span></td>
      <td>${r.rk && r.rk.break ? esc(r.rk.break) : '-'}</td><td>${r.rk && r.rk.work ? esc(r.rk.work) : '-'}</td><td class="muted" style="font-size:12px">${esc(r.reason || '')}</td></tr>`;
  }).join('');
  return `${res.error ? `<div class="card" style="border-color:#f0c4c2;background:#fff6f5"><b>${esc(res.error)}</b>
      ${res.login ? '<div class="muted mt8">レコルのログイン画面を別ウィンドウで表示しました。ログインしてからそのウィンドウを閉じ、もう一度「レコルに転記する」を押してください。</div>' : ''}</div>` : ''}
    ${rows ? `<div class="table-wrap"><table class="mt8"><thead><tr><th>日付</th><th>結果</th><th>レコルの休憩</th><th>レコルの労働時間</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>` : ''}
    <div class="muted mt8">休憩・労働時間はレコルが計算した値です(保存後に読み戻して確認)。確定・申請はレコルで行ってください。</div>`;
}

/** 転記の確認画面。autoStart = 今日の勤務カードのボタンから(押した時点で転記を始める) */
function openRecoruModal({ autoStart = false } = {}) {
  const r = state.recoru;
  const root = $('#modal-root');
  if (root.innerHTML) return; // 別の画面を開いている間は出さない(今日の勤務のカード・トレイから後で開ける)
  if (!r || !r.enabled) return;
  if (!r.ready) { toast('レコルのログイン情報を設定してください'); showTab('settings'); return; }
  if (!r.candidates.length) { toast('レコルに転記する日はありません'); window.api.recoruSnooze(); return; }
  let posting = false;
  const close = () => { root.innerHTML = ''; root.onclick = null; renderAll(); };
  root.innerHTML = `<div class="overlay"><div class="modal" style="width:760px">
    <h2>レコルに転記しますか？</h2>
    <div id="rc-body">
      <div class="muted">次の${r.candidates.length}日分を、レコルの勤務表(勤務区分=出勤・開始・終了・休憩)に入力します。${r.skipFilled ? 'レコルに入力済みの日は上書きしません。' : '<b>レコルに入力済みの日も上書きします。</b>'}確定・申請は行いません。</div>
      <div class="mt8">${recoruCandidatesTableHTML(r.candidates, !autoStart)}</div>
    </div>
    <div class="foot" id="rc-foot">
      <button class="btn" data-act="rc-snooze">今はしない</button>
      <button class="btn primary" data-act="rc-post">レコルに転記する</button>
    </div>
  </div></div>`;
  const run = async () => {
    const keys = autoStart ? null : [...root.querySelectorAll('.rc-day:checked')].map(x => x.value);
    if (keys && !keys.length) { toast('転記する日を選んでください'); return; }
    posting = true;
    $('#rc-foot').innerHTML = '<span class="muted">レコルに転記しています…(最大3分・この画面のままお待ちください)</span>';
    let res;
    try { res = await window.api.recoruPost(keys); } catch (e) { res = { ok: false, error: String(e && e.message || e) }; }
    posting = false;
    if (res.state) state = res.state;
    $('.modal h2', root).textContent = res.error && !(res.results || []).length ? 'レコルに転記できませんでした' : `レコルへの転記結果${res.summary ? '(' + res.summary + ')' : ''}`;
    $('#rc-body').innerHTML = recoruResultsHTML(res);
    $('#rc-foot').innerHTML = '<button class="btn primary" data-act="modal-close">閉じる</button>';
  };
  root.onclick = async (e) => {
    if (posting) return;
    const act = e.target.dataset.act;
    if (act === 'modal-close' || e.target.classList.contains('overlay')) { window.api.recoruSnooze(); close(); return; }
    if (act === 'rc-snooze') { window.api.recoruSnooze(); close(); return; }
    if (act === 'rc-post') run();
  };
  if (autoStart) run();
}

/** 今日の勤務: 未転記の日があるときのカード */
function recoruCardHTML() {
  const r = state.recoru;
  if (!r || !r.enabled || !r.candidates.length) return '';
  const list = r.candidates.map(c => `${fmtDate(c.key)} ${c.start}〜${c.end} 実働${hm(c.workMin)}`).map(esc).join(' ／ ');
  return `<div class="card" style="border-color:#bcd7f5;background:#f4f9ff">
    <div class="row"><div class="grow"><b>レコルに未転記の勤怠が${r.candidates.length}日分あります</b>
      <div class="muted">${list}${r.candidates.some(c => c.status === 'pending' || c.status === 'rejected') ? '(未提出の日は提出してから転記します)' : ''}</div></div>
      ${!r.ready ? '<button class="btn" data-act="recoru-settings">ログイン情報を設定</button>'
        : `<button class="btn primary" data-act="recoru-post" ${r.posting ? 'disabled' : ''}>${r.posting ? '転記中…' : 'レコルに転記する'}</button>`}
    </div></div>`;
}

/** 設定: レコル連携 → リアルタイム打刻(勤務表を本人が編集できない運用向け) */
function recoruPunchHTML(r) {
  const p = r.punch;
  if (!p) return '';
  const st = { ok: ['STABLE', '完了'], unverified: ['UNSURE', '要確認'], fail: ['LOW', '失敗'], declined: ['UNSURE', '打刻しない'] };
  const cell = (x) => x ? `${esc(x.time)} <span class="chip ${st[x.status][0]}">${st[x.status][1]}</span>${x.count > 1 ? ` <span class="muted">(${x.count}回目)</span>` : ''}${x.reason ? `<div class="muted" style="font-size:11px">${esc(x.reason)}</div>` : ''}` : '<span class="muted">-</span>';
  const rows = p.days.filter(d => d.in || d.out || d.lastFail).map(d => `<tr><td style="white-space:nowrap">${esc(fmtDate(d.key))}</td><td>${cell(d.in)}</td>
    <td>${cell(d.out)}${!d.out && d.lastFail ? cell({ time: new Date(d.lastFail.at).toTimeString().slice(0, 5), status: 'fail', reason: d.lastFail.reason }) : ''}${d.in && d.needOut ? '<div class="muted" style="font-size:11px">作業中(離れたら退勤を打刻)</div>' : ''}</td></tr>`).join('');
  return `<h3 class="mt16">リアルタイム打刻</h3>
    <div class="row">
      <div class="toggle ${p.enabled ? 'on' : ''}" data-act="recoru-punch-toggle"></div>
      <div class="grow"><b>出勤・退勤をレコルに自動で打刻する</b>
        <div class="muted">レコルで勤務表を編集できない(打刻のみの)場合に使います。オンの間は転記の確認は出ません。<br>
        出勤: その日(朝5時区切り)の最初の操作の時に「出勤を打刻しますか？」を出し、押した時刻で打刻します。<br>
        退勤: 5〜24時はPCのシステム終了時に「退勤を打刻しますか？」を出します(画面ロック・スリープでは打刻しません。終業時はシステム終了してください)。0〜5時は1時間おきに「深夜残業となりますが作業を続けますか？」を出し、「いいえ」または${p.promptWaitMin}分答えがない場合、${p.idleMin}分操作がない場合に退勤(夜に作業を終えてPCをつけたままにした場合は0時に退勤)。休憩は打刻しません。<br>
        打刻はその時刻にレコルのホームの「出勤」「退勤」ボタンを押すもので、時刻をさかのぼることはありません。</div></div>
    </div>
    <div class="row mt8">
      ${p.status ? `<span class="chip ${{ working: 'STABLE', break: 'UNSURE', off: '' }[p.status.state]}">現在: ${esc(p.status.label)}${p.status.time ? `(${esc(p.status.time)} ${esc(p.status.kind)})` : ''}</span>` : ''}
      ${!p.status || p.status.allowed.includes('出勤') ? `<button class="btn sm" data-act="recoru-punch" data-id="in" ${r.ready && !p.busy && !r.posting ? '' : 'disabled'}>今すぐ出勤を打刻</button>` : ''}
      ${!p.status || p.status.allowed.includes('退勤') ? `<button class="btn sm" data-act="recoru-punch" data-id="out" ${r.ready && !p.busy && !r.posting ? '' : 'disabled'}>今すぐ退勤を打刻</button>` : ''}
      ${p.status && p.status.state !== 'off' ? `<button class="btn sm" data-act="recoru-home">${p.status.state === 'break' ? '戻り' : '休憩'}を打刻(打刻画面)</button>` : ''}
      ${p.busy ? '<span class="muted">打刻中…</span>' : ''}
    </div>
    ${rows ? `<div class="table-wrap"><table class="mt8"><thead><tr><th>日付</th><th>出勤</th><th>退勤(最後)</th></tr></thead><tbody>${rows}</tbody></table></div>` : ''}`;
}

/** 設定: レコル連携 */
function recoruSettingsCardHTML() {
  const r = state.recoru;
  if (!r) return '';
  const c = r.cred || {};
  const log = (r.log || []).map(l => {
    const [cls, label] = RECORU_RESULT[l.status] || ['LOW', l.status];
    return `<tr><td style="white-space:nowrap">${esc(fmtDate(l.key))}</td><td><span class="chip ${cls}">${label}</span></td>
      <td>${l.rk && l.rk.break ? esc(l.rk.break) : '-'}</td><td>${l.rk && l.rk.work ? esc(l.rk.work) : '-'}</td>
      <td class="muted" style="font-size:12px">${esc(l.reason || '')}</td><td class="muted" style="white-space:nowrap">${l.at ? new Date(l.at).toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : ''}</td></tr>`;
  }).join('');
  return `<div class="card">
    <h2>レコル連携 <span class="tag">自動転記</span></h2>
    <div class="row">
      <div class="toggle ${r.enabled ? 'on' : ''}" data-act="recoru-toggle"></div>
      <div class="grow"><b>前日までの勤怠をレコルに転記する</b>
        <div class="muted">PCの起動時・スリープ復帰/ロック解除時・毎日の時刻に、まだ転記していない日(直近7日)があれば確認を出します。「レコルに転記する」を押すと、未提出の日は提出してから、レコルの勤務表に勤務区分(出勤)・開始・終了・休憩を入力します。確定・申請は行いません。</div>
        ${r.ready ? '' : '<div class="muted mt8">⚠ 下のログイン情報を保存すると有効にできます。</div>'}</div>
    </div>
    <div class="field-row mt8">
      <label class="field">毎日の確認時刻(PCを付けたままの日用)<input type="time" id="rc-time" value="${esc(r.postTime)}"></label>
      <span class="grow"></span>
    </div>
    <div class="row mt8">
      <div class="toggle ${r.skipFilled ? 'on' : ''}" data-act="recoru-skip-toggle"></div>
      <div class="grow"><b>既に入力がある日は上書きしない</b><div class="muted">レコルで開始・終了が入っている日はスキップします(推奨)。</div></div>
    </div>
    <div class="row mt8">
      <div class="toggle ${r.showWindow ? 'on' : ''}" data-act="recoru-show-toggle"></div>
      <div class="grow"><b>転記中のレコル画面を表示する</b><div class="muted">動作確認用。通常はオフ(画面を出さずに入力します)。</div></div>
    </div>
    ${recoruPunchHTML(r)}
    <h3 class="mt16">ログイン情報</h3>
    <div class="field-row">
      <label class="field">契約ID<input type="text" id="rc-contract" value="${esc(c.contractId || '')}" autocomplete="off"></label>
      <label class="field">ログインID<input type="text" id="rc-auth" value="${esc(c.authId || '')}" autocomplete="off"></label>
      <label class="field">パスワード<input type="password" id="rc-pw" value="" autocomplete="new-password" placeholder="${c.hasPassword ? '保存済み(変更するときだけ入力)' : ''}"></label>
    </div>
    <div class="muted">パスワードはこのPCの${state.platform === 'darwin' ? 'キーチェーン' : '資格情報'}で暗号化して保存し、画面やチームには送りません。ログイン状態はアプリ専用のブラウザに保持されるため、通常は毎回ログインしません。
      ${r.encryption ? '' : '<br><b>⚠ このPCでは暗号化保存が使えないため、パスワードはアプリを終了するまでの間だけ記憶します。</b>'}
      ${c.sessionOnly ? '<br>(パスワードは今回の起動中のみ記憶しています)' : ''}</div>
    <div class="row mt8">
      <button class="btn primary" data-act="recoru-save-cred">保存</button>
      <button class="btn" data-act="recoru-test" ${r.ready && !r.posting ? '' : 'disabled'}>ログインを確認</button>
      ${c.contractId || c.authId || c.hasPassword ? '<button class="btn ghost" data-act="recoru-clear">ログイン情報を削除</button>' : ''}
      <span class="grow"></span>
      ${r.lastOkDay ? `<span class="muted">最後に転記した日: ${esc(fmtDate(r.lastOkDay))}</span>` : ''}
    </div>
    <div class="muted mt8" id="rc-msg"></div>
    ${log ? `<h3 class="mt16">最近の結果</h3><div class="table-wrap"><table><thead><tr><th>日付</th><th>結果</th><th>休憩</th><th>労働時間</th><th></th><th>実行</th></tr></thead><tbody>${log}</tbody></table></div>` : ''}
  </div>`;
}

function renderToday() {
  const key = state.todayKey;
  const day = state.days[key];
  const est = effective(day);
  const raw = day && day.estimation;
  const conf = raw ? raw.confidence : 'LOW';
  const status = day ? day.status : 'recording';
  const canSubmit = est && est.start != null && status !== 'submitted' && status !== 'approved';
  const sugs = (raw && raw.suggestions) || [];

  $('#tab-today').innerHTML = `
    <h1>今日の勤務</h1>
    <div class="page-sub">${fmtDate(key)} ｜ ただ仕事に集中するだけで、出退勤ログをそっと整えます。</div>
    ${folderBannerHTML()}
    ${recoruCardHTML()}
    ${privateCardHTML(day)}
    ${meetingCardHTML(day)}
    ${overtimeCardHTML()}

    <div class="card">
      <div class="row">
        <span class="rec-badge ${state.recording ? '' : 'idle'}"><span class="pulse"></span>${state.recording ? '記録中 — PC稼働を自動記録' : '待機中 — 操作の空白を検知'}</span>
        <span class="grow"></span>
        <span class="chip ${esc(conf)}">推定: ${CONF[conf]}</span>
        <span class="chip status-${esc(status)}">${STATUS[status] || status}</span>
      </div>
      ${workLineHTML()}
      <div class="big-time">${fmtTime(est && est.start)} — ${fmtTime(est && est.end)}
        <small>／ 休憩 ${fmtDur(est ? est.breakMin : null)} ／ 実働 ${fmtDur(est ? est.workMin : null)}${day && day.meetingMin ? ` ／ <span style="color:#3577d4">会議 ${fmtDur(day.meetingMin)}</span>` : ''}</small></div>
      ${day && day.correction ? '<div class="muted">✎ 手動修正が適用されています(HITL: この修正はAIの次回推定に反映されます)</div>' : ''}
      ${timelineHTML(est, meetingMarks(day))}
      <div class="row mt16">
        <button class="btn primary" data-act="submit-today" ${canSubmit ? '' : 'disabled'}>勤怠を確定・提出</button>
        <button class="btn" data-act="correct-today" ${est && est.start != null ? '' : 'disabled'}>修正する</button>
        <span class="grow"></span>
        <span class="muted">提出モード: ${MODES.find(m => m.id === state.settings.submitMode).name}</span>
      </div>
    </div>

    ${sugs.length ? `<div class="card"><h2>AIからの確認 <span class="tag exclude">HITL</span></h2>
      ${sugs.map((s, i) => suggestionHTML(s, key, i)).join('')}</div>` : ''}

    <div class="card">
      <h2>検知イベント</h2>
      <ul class="events">
        ${(day && day.events ? [...day.events].reverse().slice(0, 12) : [])
          .map(ev => `<li><b>${fmtTime(ev.t)}</b>${esc(ev.msg)}</li>`).join('') || '<li class="muted">まだイベントはありません</li>'}
      </ul>
      ${raw && raw.notes && raw.notes.length ? `<div class="muted mt8">推定メモ: ${raw.notes.map(esc).join(' ／ ')}</div>` : ''}
    </div>`;
}

/* ---------- ダッシュボード ---------- */
function consumedMinR(pid, sinceTs = 0) {
  // 日付キー(ローカル日付)同士で比較する。new Date('YYYY-MM-DD') はUTC 0時(=日本時間9時)になり境界の日がずれるため
  const sinceKey = sinceTs ? keyOfTs(sinceTs) : '';
  let total = 0;
  for (const [k, d] of Object.entries(state.days)) {
    if (k >= sinceKey) total += (d.projectMin || {})[pid] || 0;
  }
  const myId = (state.settings.sync || {}).memberId || '';
  for (const m of ((state.remoteTeam && state.remoteTeam.members) || [])) {
    if (m.id === myId) continue;
    for (const [k, d] of Object.entries(m.days || {})) {
      if (k >= sinceKey) total += (d.projectMin || {})[pid] || 0;
    }
  }
  return total;
}

const yen = (n) => '¥' + Math.round(n).toLocaleString('ja-JP');

function barRowHTML(label, min, max, color, right) {
  const pct = max > 0 ? Math.min(100, Math.round(min / max * 100)) : 0;
  return `<div class="bar-row">
    <div class="bar-label">${label}</div>
    <div class="bar-track"><div class="bar-fill" style="width:${pct}%;background:${color}"></div></div>
    <div class="bar-val">${right}</div>
  </div>`;
}

function renderDashboard() {
  const rate = state.settings.hourlyRate || 5000;
  const today = state.days[state.todayKey];
  const todayEst = effective(today);
  const now = new Date();
  const monday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - ((now.getDay() + 6) % 7)).getTime();
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1).getTime();

  const STD_MIN = 420; // 標準労働 7時間
  let weekMin = 0;
  const daily = []; // 直近14日: 実働(規定内+超過)と休憩
  for (let i = 13; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
    const k = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const est = effective(state.days[k]);
    const work = est ? (est.workMin || 0) : 0;
    const brk = est ? (est.breakMin || 0) : 0;
    const reg = Math.min(work, STD_MIN);
    const over = Math.max(0, work - STD_MIN);
    daily.push({ k, wd: d.getDay(), work, brk, reg, over });
    if (d.getTime() >= monday) weekMin += work;
  }
  const maxDaily = Math.max(STD_MIN, ...daily.map(d => d.work + d.brk));

  const actives = (state.projects || []).filter(p => p.active !== false && (p.status || 'active') === 'active');
  const withBudget = actives.filter(p => p.budgetHours > 0);
  const alerts = withBudget.filter(p => consumedMinR(p.id) / 60 / p.budgetHours >= 0.8);

  // 案件別 今月の工数(納品完了の案件も今月の作業分は含める。上位8件+残りは「ほかN案件」にまとめる)
  const MONTH_TOP = 8;
  const monthAll = (state.projects || []).filter(p => p.active !== false)
    .map(p => ({ p, min: Math.round(consumedMinR(p.id, monthStart)) }))
    .filter(r => r.min >= 1).sort((a, b) => b.min - a.min);
  const monthRows = monthAll.slice(0, MONTH_TOP);
  const monthRest = monthAll.slice(MONTH_TOP);
  const monthRestMin = monthRest.reduce((a, r) => a + r.min, 0);
  const maxMonth = Math.max(60, ...monthRows.map(r => r.min));

  // 収益性
  const profitRows = actives.filter(p => p.estimateAmount > 0).map(p => {
    const h = consumedMinR(p.id) / 60;
    const cost = h * rate;
    const profit = p.estimateAmount - cost;
    return { p, h, cost, profit, margin: p.estimateAmount > 0 ? profit / p.estimateAmount : 0 };
  }).sort((a, b) => a.margin - b.margin);

  $('#tab-dashboard').innerHTML = `
    <h1>ダッシュボード</h1>
    <div class="page-sub">今日のあなたと、チームと案件のいま。${state.settings.sync.enabled ? 'チーム同期の実データを含みます。' : ''}</div>

    <div class="kpis">
      <div class="kpi accent"><div class="num">${fmtDur(todayEst ? todayEst.workMin : 0)}</div><div class="lbl">今日の実働</div></div>
      <div class="kpi"><div class="num">${fmtDur(weekMin)}</div><div class="lbl">今週の実働</div></div>
      <div class="kpi"><div class="num">${actives.length}</div><div class="lbl">稼働中の案件</div></div>
      <div class="kpi"><div class="num" style="color:${alerts.length ? 'var(--red)' : 'inherit'}">${alerts.length}</div><div class="lbl">予算アラート(80%超)</div></div>
    </div>

    <div class="card">
      <div class="row"><h2 class="grow">直近14日の実働(1日=7時間基準)</h2>
        <span class="legend" style="margin:0">
          <span><i style="background:#3577d4"></i>実労働</span>
          <span><i style="background:var(--amber)"></i>超過(7h超)</span>
          <span><i style="background:var(--green)"></i>休憩</span>
        </span>
      </div>
      <div class="spark mt8">
        ${daily.map(d => {
          const h = (v) => Math.round(v / maxDaily * 100);
          const t = `${d.k} 実働${fmtDur(d.work)}` + (d.over ? `(内 超過${fmtDur(d.over)})` : '') + ` / 休憩${fmtDur(d.brk)}`;
          return `<div class="spark-col" title="${t}">
            <div class="spark-stack">
              <div class="seg brk" style="height:${h(d.brk)}%"></div>
              <div class="seg over" style="height:${h(d.over)}%"></div>
              <div class="seg reg" style="height:${h(d.reg)}%"></div>
            </div>
            <div class="spark-lbl ${d.wd === 0 || d.wd === 6 ? 'wknd-lbl' : ''}">${+d.k.split('-')[2]}</div>
          </div>`;
        }).join('')}
      </div>
    </div>

    <div class="card">
      <h2>今月の案件別工数${state.settings.sync.enabled ? '(チーム計)' : ''}</h2>
      ${monthRows.map(r => barRowHTML(
        `<b>${esc(r.p.code)}</b> ${esc(r.p.name)}${(r.p.status || 'active') !== 'active' ? ' <span class="tag">納品完了</span>' : ''}`, r.min, maxMonth, 'var(--green)', fmtDur(r.min)
      )).join('') || '<div class="muted">今月の計測データがまだありません。案件タブで計測をONにしてください。</div>'}
      ${monthRest.length ? `<div class="muted mt8" title="${esc(monthRest.map(r => `${r.p.code} ${r.p.name} ${fmtDur(r.min)}`).join('\n'))}">ほか${monthRest.length}案件 ${fmtDur(monthRestMin)}</div>` : ''}
    </div>

    ${withBudget.length ? `<div class="card">
      <h2>予算消化状況</h2>
      ${withBudget.map(p => {
        const used = consumedMinR(p.id) / 60;
        const pct = used / p.budgetHours;
        const color = pct >= 1 ? 'var(--red)' : pct >= 0.8 ? 'var(--amber)' : 'var(--green)';
        return barRowHTML(`<b>${esc(p.code)}</b> ${esc(p.name)}`, used, p.budgetHours, color,
          `${used.toFixed(1)}h / ${p.budgetHours}h(${Math.round(pct * 100)}%)${pct >= 1 ? ' ⚠超過' : ''}`);
      }).join('')}
    </div>` : ''}

    <div class="card">
      <h2>収益性(見積金額 − 実績工数 × 原価単価 ${yen(rate)}/h)</h2>
      ${profitRows.length ? `<table>
        <thead><tr><th>案件</th><th>見積金額</th><th>実績工数</th><th>原価</th><th>粗利</th><th>粗利率</th></tr></thead>
        <tbody>${profitRows.map(r => `<tr>
          <td><b>${esc(r.p.code)}</b> ${esc(r.p.name)}</td>
          <td>${yen(r.p.estimateAmount)}</td>
          <td>${r.h.toFixed(1)}h</td>
          <td>${yen(r.cost)}</td>
          <td style="color:${r.profit < 0 ? 'var(--red)' : 'var(--green-dark)'};font-weight:700">${yen(r.profit)}</td>
          <td><span class="chip ${r.margin < 0 ? 'LOW' : r.margin < 0.3 ? 'UNSURE' : 'STABLE'}">${Math.round(r.margin * 100)}%</span></td>
        </tr>`).join('')}</tbody>
      </table>` : '<div class="muted">見積金額が入力された案件がありません。案件追加時に見積金額と予算工数を入力すると、ここに粗利が表示されます。</div>'}
      <p class="muted mt8">原価単価は設定タブで変更できます。</p>
    </div>`;
}

/* ---------- 履歴 ---------- */
/** 履歴の期間フィルタ状態 */
function historyRange() {
  const r = renderHistory.range || { preset: 'all', from: '', to: '' };
  renderHistory.range = r;
  const now = new Date();
  const day = (y, m, d) => new Date(y, m, d).getTime();
  let fromTs = 0, toTs = Date.now(), label = '全期間';
  switch (r.preset) {
    case 'thisMonth': fromTs = day(now.getFullYear(), now.getMonth(), 1); label = '今月'; break;
    case 'lastMonth': fromTs = day(now.getFullYear(), now.getMonth() - 1, 1); toTs = day(now.getFullYear(), now.getMonth(), 1) - 1; label = '先月'; break;
    case '30d': fromTs = Date.now() - 30 * 86400000; label = '直近30日'; break;
    case '90d': fromTs = Date.now() - 90 * 86400000; label = '直近90日'; break;
    case 'custom':
      fromTs = r.from ? new Date(r.from).getTime() : 0;
      toTs = r.to ? new Date(r.to).getTime() + 86399999 : Date.now();
      label = `${r.from || '…'}〜${r.to || '…'}`; break;
  }
  // 日付キーで比較(期間指定は入力値そのもの。new Date('YYYY-MM-DD') はUTC基準で端の日がずれるため使わない)
  const fromKey = r.preset === 'custom' ? (r.from || '') : fromTs ? keyOfTs(fromTs) : '';
  const toKey = r.preset === 'custom' && r.to ? r.to : keyOfTs(toTs);
  return { fromTs, toTs, fromKey, toKey, label, preset: r.preset };
}

function renderHistory() {
  const hr = historyRange();
  const inRange = (k) => k >= hr.fromKey && k <= hr.toKey;
  const keys = Object.keys(state.days).filter(inRange).sort().reverse();
  let sumWork = 0, sumBreak = 0, sumMeeting = 0, nDays = 0, nPending = 0;
  const rows = keys.map(k => {
    const day = state.days[k];
    const est = effective(day);
    if (!est || est.start == null) return '';
    sumWork += est.workMin || 0; sumBreak += est.breakMin || 0; sumMeeting += day.meetingMin || 0; nDays++;
    const conf = day.estimation ? day.estimation.confidence : 'LOW';
    const canSubmit = day.status === 'pending' || day.status === 'rejected';
    if (canSubmit) nPending++;
    return `<tr>
      <td>${canSubmit ? `<input type="checkbox" class="hist-sel" value="${esc(k)}" checked style="width:auto;margin:0 6px 0 0">` : ''}${fmtDate(k)}${k === state.todayKey ? ' <span class="tag work">今日</span>' : ''}</td>
      <td>${fmtTime(est.start)}</td><td>${fmtTime(est.end)}</td>
      <td>${fmtDur(est.breakMin)}</td><td><b>${fmtDur(est.workMin)}</b></td>
      <td><span class="chip ${esc(conf)}">${CONF[conf]}</span></td>
      <td><span class="chip status-${esc(day.status)}">${STATUS[day.status] || day.status}</span>${(day.reviewReasons || []).length && canSubmit ? ` <span class="tag" title="${esc(day.reviewReasons.join('・'))}">要確認</span>` : ''}
          ${day.submitted && day.submitted.auto ? '<span class="tag">自動</span>' : ''}</td>
      <td>${canSubmit ? `<button class="btn sm" data-act="submit-day" data-key="${esc(k)}">提出</button>` : ''}
          <button class="btn sm ghost" data-act="correct-day" data-key="${esc(k)}">修正</button></td>
    </tr>`;
  }).join('');
  const rr = renderHistory.range;
  $('#tab-history').innerHTML = `
    <h1>履歴</h1>
    <div class="page-sub">推定・修正・提出の記録。修正はAIの次回推定に反映されます。</div>
    <div class="card">
      <div class="row">
        <span class="grow"><b>${hr.label}</b> ／ ${nDays}日 ・ 実働計 ${fmtDur(sumWork)}${sumMeeting ? ` ・ 会議 ${fmtDur(sumMeeting)}` : ''}</span>
        <select id="hist-preset" style="width:130px;margin:0">
          <option value="all" ${hr.preset === 'all' ? 'selected' : ''}>全期間</option>
          <option value="thisMonth" ${hr.preset === 'thisMonth' ? 'selected' : ''}>今月</option>
          <option value="lastMonth" ${hr.preset === 'lastMonth' ? 'selected' : ''}>先月</option>
          <option value="30d" ${hr.preset === '30d' ? 'selected' : ''}>直近30日</option>
          <option value="90d" ${hr.preset === '90d' ? 'selected' : ''}>直近90日</option>
          <option value="custom" ${hr.preset === 'custom' ? 'selected' : ''}>期間指定</option>
        </select>
        ${hr.preset === 'custom' ? `
          <input type="date" id="hist-from" value="${esc(rr.from || '')}" style="width:150px;margin:0">
          <span class="muted">〜</span>
          <input type="date" id="hist-to" value="${esc(rr.to || '')}" style="width:150px;margin:0">` : ''}
        <button class="btn sm" data-act="csv-history" title="選択中の期間の勤怠履歴をCSVで保存">CSVダウンロード</button>
      </div>
      ${nPending ? `<div class="row mt8">
        <span class="grow muted">未提出・差し戻しの日が ${nPending}日 あります。内容を確認し、チェックした日をまとめて提出できます。</span>
        <button class="btn sm primary" data-act="submit-bulk">チェックした日をまとめて提出</button>
      </div>` : ''}
      <table class="mt8">
      <thead><tr><th>日付</th><th>始業</th><th>終業</th><th>休憩</th><th>実働</th><th>信頼度</th><th>状態</th><th></th></tr></thead>
      <tbody>${rows || '<tr><td colspan="8" class="muted">この期間の記録はありません</td></tr>'}</tbody>
    </table></div>`;
}

/** ms → YYYY-MM-DD(ローカル日付) */
function keyOfTs(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** 履歴CSV: 履歴タブで選択中の期間を出力(生成はメインプロセス。レンダラーは直近62日しか持たないため) */
async function exportHistoryCSV() {
  const hr = historyRange();
  const rr = renderHistory.range;
  // 全期間は制限なし、期間指定は入力値そのまま、それ以外はプリセットの開始〜終了日
  const from = hr.preset === 'all' ? '' : hr.preset === 'custom' ? (rr.from || '') : keyOfTs(hr.fromTs);
  const to = hr.preset === 'all' ? '' : hr.preset === 'custom' ? (rr.to || '') : keyOfTs(hr.toTs);
  if (from && to && from > to) { toast('開始日が終了日より後になっています'); return; }
  if (!window.api.historyCSV) { toast('ブラウザデモではCSVダウンロードは無効です'); return; }
  const r = await window.api.historyCSV({ from, to });
  if (!r || !r.rows) { toast('この期間の記録はありません'); return; }
  const safeName = String(r.name || '').replace(/[\\/:*?"<>|\s]+/g, '_') || 'user';
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob(['\ufeff' + r.csv], { type: 'text/csv' }));
  a.download = `勤怠履歴_${safeName}_${r.from || 'all'}_${r.to || 'all'}.csv`;
  a.click();
  URL.revokeObjectURL(a.href);
  toast(`勤怠履歴をCSVで保存しました(${r.rows}日分)`);
}

/* ---------- 案件 ---------- */
function projName(id) {
  const p = (state.projects || []).find(p => p.id === id);
  return p ? `[${p.code}] ${p.name}` : '(削除済み案件)';
}

function workLineHTML() {
  if (!state.settings.trackWork) return '';
  const w = state.currentWork;
  let label;
  if (!w) label = '<span class="muted">計測待機中</span>';
  else if (w.projectId) label = `<b>${esc(projName(w.projectId))}</b> <span class="muted">(${{ code: 'コード', keyword: 'キーワード', calendar: '会議', folder: 'フォルダ', ai: 'AI', 'ai-tool': 'AIツール操作中・直前の案件を継続' }[w.via] || ''}判定${w.app ? ' ・ ' + esc(w.app) : ''})</span>`;
  else if (w.category) label = `<b>${esc(kindLabel(w.category))}</b> <span class="muted">(カレンダー予定より${w.app ? ' ・ ' + esc(w.app) : ''})</span>`;
  else label = `<span class="muted">案件未判定${w.app ? '(' + esc(w.app) + ')' : ''}</span>`;
  return `<div class="mt8">現在の作業: ${label}</div>`;
}

function projBarsHTML(projectMin, unclassifiedMin, categoryMin) {
  const rows = Object.entries(projectMin || {})
    .map(([id, min]) => ({ id, min: Math.round(min) }))
    .filter(r => r.min > 0).sort((a, b) => b.min - a.min);
  const cats = Object.keys(EVENT_KINDS)
    .map(k => ({ k, min: Math.round((categoryMin || {})[k] || 0) })).filter(r => r.min > 0);
  const total = rows.reduce((a, r) => a + r.min, 0) + cats.reduce((a, r) => a + r.min, 0) + (unclassifiedMin || 0);
  if (total === 0) return '<div class="muted">まだ計測データがありません</div>';
  const bar = (label, min, cls) => `
    <div class="row" style="margin-bottom:8px">
      <div style="width:220px;font-size:12.5px">${label}</div>
      <div class="grow" style="background:#eef2ef;border-radius:6px;height:18px;overflow:hidden">
        <div style="width:${Math.round(min / total * 100)}%;height:100%;border-radius:6px;background:${cls}"></div>
      </div>
      <div style="width:56px;text-align:right;font-variant-numeric:tabular-nums"><b>${fmtDur(min)}</b></div>
    </div>`;
  return rows.map(r => bar(esc(projName(r.id)), r.min, 'var(--green)')).join('') +
    cats.map(r => bar(esc(kindLabel(r.k)), r.min, KIND_COLORS[r.k])).join('') +
    (unclassifiedMin > 0 ? bar('未分類', unclassifiedMin, 'var(--amber)') : '');
}

/* ---- 案件リスト(共有・フィルタ・ソート) ---- */
/** 担当(営業・制作)に自分が含まれるか。「井上」と「井上さくら」のような部分一致を許容(src/collisions.js isMaker と同じ規則) */
function isMyProject(p) {
  const me = String(state.settings.userName || '').replace(/\s/g, '');
  if (!me) return false;
  return [...(p.sales || []), ...(p.makers || [])].some(n => {
    const x = String(n || '').replace(/\s/g, '');
    return x && (me.includes(x) || x.includes(me));
  });
}

/* ---- 担当(担当営業・制作)の入力補助。規則は src/projectEdit.js と同じ(main.js 側でも再検証) ---- */
const staffKey = (n) => String(n || '').replace(/\s/g, '');
const staffLoose = (a, b) => { const x = staffKey(a), y = staffKey(b); return !!x && !!y && (x.includes(y) || y.includes(x)); };
/** 候補にする名前: 自分 + 同期中のチームメンバー(ブラウザデモではデモチーム) */
function teamMemberNames() {
  const members = (state.remoteTeam && state.remoteTeam.members) || (state.platform === 'demo' && state.team && state.team.members) || [];
  const names = [state.settings.userName, ...members.map(m => m.name)].map(n => String(n || '').trim()).filter(Boolean);
  return [...new Set(names)];
}
/** カンマ・読点・空白で分割→空白除去・重複除去。チームメンバーのフルネーム(「山岡 潤」)は1名として扱う */
function splitStaffNames(v) {
  const known = new Map(teamMemberNames().map(n => [staffKey(n), n]));
  const out = [], seen = new Set();
  const push = (n) => { const t = n.trim(), k = staffKey(t); if (k && !seen.has(k)) { seen.add(k); out.push(t); } };
  for (const c of String(v || '').split(/[,、，;；\n]+/)) {
    const t = c.trim();
    if (!t) continue;
    if (/\s/.test(t) && !known.has(staffKey(t))) t.split(/\s+/).forEach(push);
    else push(known.get(staffKey(t)) || t);
  }
  return out;
}
const missingStaff = (p) => !(p.sales && p.sales.length) || !(p.makers && p.makers.length);
/** 担当営業・制作の入力欄(候補datalist + 名前チップ + 必須/表記ゆれメッセージ)。id は `${prefix}-sales` / `${prefix}-makers` */
function staffFieldsHTML(prefix, sales = [], makers = []) {
  const names = teamMemberNames();
  const field = (k, label, ph, vals) => `<div class="staff-field">
      <label class="field">${label} <span class="req">必須</span>(複数はカンマ区切り)
        <input type="text" id="${prefix}-${k}" data-staff="${k}" list="${prefix}-names" placeholder="${ph}" value="${esc(vals.join(', '))}"></label>
      <div class="name-chips">${names.map(n => `<button type="button" class="name-chip" data-act="name-chip" data-target="${prefix}-${k}" data-name="${esc(n)}">+ ${esc(n)}</button>`).join('')}</div>
      <div class="staff-msg" id="${prefix}-${k}-msg"></div></div>`;
  return `<div class="field-row">
      ${field('sales', '担当営業', '例: 佐藤, 鈴木', sales)}
      ${field('makers', '制作', '例: 田中, 高橋', makers)}
    </div>
    <datalist id="${prefix}-names">${names.map(n => `<option value="${esc(n)}">`).join('')}</datalist>`;
}
/** 入力欄の下に「必須」エラー/「チームメンバーにいない名前」警告を出す。showRequired=false なら未入力でもエラーにしない */
function updateStaffMsg(input, showRequired) {
  const msg = document.getElementById(input.id + '-msg');
  if (!msg) return [];
  const names = splitStaffNames(input.value);
  const label = input.dataset.staff === 'sales' ? '担当営業' : '制作';
  const members = teamMemberNames();
  const unknown = names.filter(n => !members.some(m => staffLoose(n, m)));
  if (!names.length) {
    msg.className = 'staff-msg' + (showRequired ? ' err' : '');
    msg.textContent = showRequired ? `${label}を1名以上入力してください` : '';
  } else if (unknown.length) {
    msg.className = 'staff-msg warn';
    msg.textContent = `チームメンバーに見つからない名前: ${unknown.join('、')}(表記ゆれでなければそのままで登録できます)`;
  } else { msg.className = 'staff-msg'; msg.textContent = ''; }
  return names;
}
/** 担当欄2つを読み取り検証。エラーがあればメッセージを表示して null */
function readStaffFields(prefix) {
  const sales = updateStaffMsg($(`#${prefix}-sales`), true), makers = updateStaffMsg($(`#${prefix}-makers`), true);
  return sales.length && makers.length ? { sales, makers } : null;
}
/** 名前チップ: 入力欄に名前を追加(重複は追加しない) */
function addNameChip(btn) {
  const input = document.getElementById(btn.dataset.target);
  if (!input) return;
  input.value = splitStaffNames(input.value + ', ' + btn.dataset.name).join(', ');
  updateStaffMsg(input, false);
}
document.addEventListener('input', (e) => {
  if (e.target && e.target.dataset && e.target.dataset.staff) updateStaffMsg(e.target, false);
});

function nextEventLabel(pid) {
  const list = (state.calEvents || [])
    .filter(ev => ev.projectId === pid && ev.date >= state.todayKey)
    .sort((a, b) => a.date === b.date ? a.sMin - b.sMin : a.date.localeCompare(b.date));
  const ev = list[0];
  if (!ev) return '<span class="muted">-</span>';
  const [, m, d] = ev.date.split('-').map(Number);
  return `${m}/${d} ${hm(ev.sMin)} ${esc(ev.title)}`;
}

function budgetBadge(p) {
  if (!p.budgetHours) return '';
  const pct = consumedMinR(p.id) / 60 / p.budgetHours;
  if (pct < 0.8) return '';
  return ` <span class="tag" style="background:${pct >= 1 ? 'var(--red-bg)' : 'var(--amber-bg)'};color:${pct >= 1 ? 'var(--red)' : 'var(--amber)'}">予算${Math.round(pct * 100)}%</span>`;
}

function projListCardHTML() {
  const f = renderProjects.filter || 'all';
  const sort = renderProjects.sort || { key: 'code', dir: 1 };
  const showDone = !!renderProjects.showDone;
  let list = (state.projects || []).filter(p => p.active !== false);
  if (!showDone) list = list.filter(p => (p.status || 'active') === 'active');
  const missingN = list.filter(missingStaff).length;
  if (f === 'mine') list = list.filter(isMyProject);
  if (f === 'missing') list = list.filter(missingStaff);
  if (f === 'team') list = list.filter(p => !isMyProject(p));
  list.sort((a, b) => (sort.key === 'createdAt'
    ? (a.createdAt || 0) - (b.createdAt || 0) // 登録日は数値比較(未設定は最古扱い)
    : String(a[sort.key] || '').localeCompare(String(b[sort.key] || ''), 'ja')) * sort.dir);
  const arrow = (k) => sort.key === k ? (sort.dir === 1 ? ' ▲' : ' ▼') : '';
  const rows = list.map(p => `
    <tr>
      <td class="nowrap"><b>${esc(p.code)}</b></td>
      <td>${esc(p.name)}${(p.status || 'active') !== 'active' ? ' <span class="tag">納品完了</span>' : ''}${missingStaff(p) ? ' <span class="tag missing" title="担当営業または制作が未入力です。「編集」から入力してください">担当未入力</span>' : ''}${p.keywordsReview ? ' <span class="tag" title="ID重複の修復対象でした。キーワードが他案件と混ざっている可能性があります。編集して保存すると消えます">キーワード要確認</span>' : ''}${budgetBadge(p)}</td>
      <td>${esc(p.client || '-')}</td>
      <td>${(p.sales || []).map(esc).join('、') || '-'}</td>
      <td>${(p.makers || []).map(esc).join('、') || '-'}</td>
      <td class="nowrap">${fmtYMD(p.createdAt)}</td>
      <td>${nextEventLabel(p.id)}</td>
      <td>${p.boxUrl ? `<button class="btn sm" data-act="box-open" data-url="${esc(p.boxUrl)}">Box</button>` : '-'}</td>
      <td>
        ${(p.status || 'active') === 'active'
          ? `<button class="btn sm" data-act="proj-done" data-id="${esc(p.id)}">納品完了</button>`
          : `<button class="btn sm" data-act="proj-reopen" data-id="${esc(p.id)}">再開</button>`}
        <button class="btn sm ghost" data-act="proj-edit" data-id="${esc(p.id)}">編集</button>
        <button class="btn sm ghost" data-act="proj-kw" data-id="${esc(p.id)}">キーワード</button>
        <button class="btn sm ghost danger" data-act="proj-del" data-id="${esc(p.id)}">削除</button>
      </td>
    </tr>`).join('');
  return `<div class="card">
    <div class="row">
      <h2 class="grow">案件リスト(納品完了までの稼働中案件)${state.settings.sync.enabled ? ' <span class="tag work">チーム共有</span>' : ''}</h2>
      <div class="filter-chips">
        <button class="fchip ${f === 'all' ? 'on' : ''}" data-act="plist-filter" data-f="all">すべて表示</button>
        <button class="fchip ${f === 'mine' ? 'on' : ''}" data-act="plist-filter" data-f="mine">自分の案件</button>
        <button class="fchip ${f === 'team' ? 'on' : ''}" data-act="plist-filter" data-f="team">チーム案件</button>
        <button class="fchip ${f === 'missing' ? 'on' : ''}" data-act="plist-filter" data-f="missing">担当未入力${missingN ? `(${missingN})` : ''}</button>
      </div>
    </div>
    ${missingN && f !== 'missing' ? `<div class="staff-summary mt8">担当営業・制作が未入力の案件が ${missingN}件あります →
      <button class="btn sm" data-act="plist-filter" data-f="missing">未入力のみ表示</button></div>` : ''}
    <div class="table-wrap mt8"><table>
      <thead><tr>
        <th class="sortable" data-act="plist-sort" data-k="code">コード${arrow('code')}</th>
        <th class="sortable" data-act="plist-sort" data-k="name">案件名${arrow('name')}</th>
        <th class="sortable" data-act="plist-sort" data-k="client">顧客${arrow('client')}</th>
        <th>担当営業</th><th>制作</th>
        <th class="sortable" data-act="plist-sort" data-k="createdAt">登録日${arrow('createdAt')}</th>
        <th>次の予定</th><th>データ</th><th></th>
      </tr></thead>
      <tbody>${rows || `<tr><td colspan="9" class="muted">${f === 'mine' ? '担当に自分(' + esc(state.settings.userName) + ')が含まれる案件がありません' : f === 'missing' ? '担当未入力の案件はありません' : '該当する案件がありません'}</td></tr>`}</tbody>
    </table></div>
    <div class="row mt8">
      <span class="muted">「自分の案件」= 担当営業/制作に自分の表示名を含む案件。担当の変更は各行の「編集」から(チームの誰でも編集できます)。</span>
      <span class="grow"></span>
      <button class="btn sm ghost" data-act="plist-done">${showDone ? '納品完了を隠す' : '納品完了も表示'}</button>
    </div>
  </div>`;
}

/** ID重複の修復で振り分けできなかった工数(本人が選ぶ) */
/** 過去の工数をファイル記録から復元 */
function restoreCardHTML() {
  const r = renderProjects.restore = renderProjects.restore || {};
  const now = new Date();
  const months = [1, 2, 3].map(i => { const d = new Date(now.getFullYear(), now.getMonth() - i, 1); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; });
  if (!r.ym) r.ym = months[0];
  if (!r.roots) r.roots = [...(state.watchRoots || [])];
  const p = r.preview && r.preview.ym === r.ym ? r.preview : null;
  return `<div class="card">
    <h2>過去の工数をファイル記録から復元</h2>
    <p class="muted">案件フォルダ(F000_名称)内のファイルの<b>更新時刻</b>と、記録済みの<b>PC操作時間</b>を突き合わせて、取りこぼした工数を復元します
    (保存の前後${state.settings.folderStickyMin || 30}分をその案件の作業とみなす、フォルダ監視と同じルール)。ファイルの中身は読みません。
    すでに記録されている工数とは二重に数えず、先に結果を確認してから反映します。</p>
    <div class="row mt8">
      <span class="muted">対象月:</span>
      <select id="rs-month" style="width:130px;margin:0">${months.map(m => `<option value="${m}" ${m === r.ym ? 'selected' : ''}>${m.replace('-', '年')}月</option>`).join('')}</select>
    </div>
    <div class="mt8"><b>調べるフォルダ</b> <span class="muted">(外付けドライブ・NASは接続した状態で。親フォルダを選ぶと中の案件フォルダをすべて調べます)</span>
      ${r.roots.length ? r.roots.map((x, i) => `<div class="rule-item"><div class="grow meta">${esc(x)}</div>
        <button class="btn sm ghost" data-act="rs-root-del" data-i="${i}">外す</button></div>`).join('') : '<div class="muted">未選択</div>'}
      <button class="btn sm mt8" data-act="rs-root-add">📁 フォルダを追加</button>
    </div>
    <div class="row mt8">
      <button class="btn primary" data-act="rs-preview" ${r.roots.length && !r.busy ? '' : 'disabled'}>${r.busy ? '調べています…' : '結果を確認(まだ反映しません)'}</button>
      ${p && p.alreadyRestored ? '<button class="btn ghost" data-act="rs-undo">この月の復元を取り消す</button>' : ''}
    </div>
    ${p ? `<div class="suggestion mt8">
      <div><b>${esc(p.ym.replace('-', '年'))}月</b> 案件フォルダ内の更新ファイル ${p.files}件から計算しました${p.alreadyRestored ? '(この月は復元済み。反映すると今回の結果に置き換えます)' : ''}</div>
      <div class="mt8">工数: <b>${fmtDur(p.beforeMin)}</b> → <b>${fmtDur(p.beforeMin + p.addMin)}</b>(<b style="color:var(--green,#3aa76d)">+${fmtDur(p.addMin)}</b>・${p.days}日分)</div>
      ${p.byProject.length ? `<div class="mt8">${p.byProject.map(x => `<span class="tag">${esc(x.code)} ${esc(x.name)} +${fmtDur(x.min)}</span>`).join(' ')}</div>` : '<div class="muted mt8">追加できる工数はありませんでした</div>'}
      ${p.unregistered.length ? `<div class="muted mt8">⚠ 案件リストに未登録のコード(復元できません。案件追加してから再実行してください): ${p.unregistered.map(x => `${esc(x.code)}(${fmtDur(x.min)})`).join('、')}</div>` : ''}
      <div class="muted mt8">ファイルは最後に保存した時刻しか残らないため、実際より少なめになります。Figma・ブラウザ・会議など、ファイルが残らない作業は復元できません。</div>
      ${p.addMin ? '<div class="actions"><button class="btn sm primary" data-act="rs-apply">この内容で反映する</button></div>' : ''}
    </div>` : ''}
  </div>`;
}

function reviewCardHTML() {
  const items = state.reviewItems || [];
  if (!items.length) return '';
  const total = items.reduce((a, g) => a + g.total, 0);
  return `<div class="card" style="border-color:#f3ddb0">
    <h2>要確認の工数 <span class="tag">${fmtDur(total)}</span></h2>
    <p class="muted">以前のバージョンの不具合で、別々の案件が同じIDになり、同じ時間が複数案件に重複表示されていました。
    重複は解消済みです。下の工数は記録時にどの案件だったか自動では判別できなかった分です。該当する案件を選んでください(まとめて、または日ごと)。</p>
    ${items.map((g, gi) => `<div class="rule-item mt8"><div class="grow">
        <div><b>${fmtDur(g.total)}</b> <span class="muted">(${g.days.length}日分 / ${esc(g.days[0].key)}〜${esc(g.days[g.days.length - 1].key)})</span></div>
        <div class="actions mt8">まとめて振り分け:
          ${g.candidates.map(c => `<button class="btn sm" data-act="review-resolve" data-g="${gi}" data-pid="${esc(c.id)}">${esc(c.code)} ${esc(c.name)}</button>`).join(' ')}
        </div>
        <details class="mt8"><summary class="muted" style="cursor:pointer">日ごとに振り分ける</summary>
          ${g.days.map(d => `<div class="row mt8"><span style="min-width:150px">${esc(d.key)} ${fmtDur(d.min)}</span>
            ${g.candidates.map(c => `<button class="btn sm ghost" data-act="review-resolve" data-g="${gi}" data-key="${esc(d.key)}" data-pid="${esc(c.id)}">${esc(c.code)}</button>`).join(' ')}
          </div>`).join('')}
        </details>
      </div></div>`).join('')}
  </div>`;
}

function renderProjects() {
  const s = state.settings;
  const day = state.days[state.todayKey] || {};
  const unc = (day.unclassified || []).filter(b => b.e - b.s >= 3 * 60000);
  const uncMin = unc.reduce((a, b) => a + Math.round((b.e - b.s) / 60000), 0);

  $('#tab-projects').innerHTML = `
    <h1>案件トラッキング</h1>
    <div class="page-sub">誰が・何の案件を・どれだけ。カレンダー → 案件コード → キーワードの順で自動判定します。</div>

    ${reviewCardHTML()}
    ${restoreCardHTML()}
    ${projListCardHTML()}

    <div class="card">
      <div class="row">
        <div class="toggle ${s.trackWork ? 'on' : ''}" data-act="track-toggle"></div>
        <div class="grow"><b>作業内容の計測</b>
          <div class="muted">前面ウィンドウのタイトルをメモリ上で判定に使い、原文は保存しません。残るのは「案件×分数」だけです。
          ${state.platform === 'darwin' ? 'macOSでは初回に「画面収録」権限の許可が必要です。' : ''}</div></div>
      </div>
      ${s.trackWork && state.platform === 'darwin' && state.screenPermission !== 'granted' ? `
      <div class="suggestion mt8" style="background:var(--amber-bg);border-color:#f3ddb0">
        <div class="who" style="color:var(--amber)">画面収録の権限が未反映です(現在: ${esc(state.screenPermission)})</div>
        <div>① 下のボタンからシステム設定を開き、全自動勤怠管理くんを許可(一覧になければ「+」で /Applications/全自動勤怠管理くん.app を追加)<br>
        ② <b>許可後は必ずアプリを再起動</b>してください。反映されるまで計測は自動的に一時停止しています(アラートは出ません)。</div>
        <div class="actions">
          <button class="btn sm" data-act="perm-open">システム設定を開く</button>
          <button class="btn sm primary" data-act="app-relaunch">アプリを再起動</button>
        </div>
      </div>` : ''}
      ${workLineHTML()}
    </div>

    <div class="card">
      <h2>フォルダ監視(案件フォルダ内の作業を自動計上)</h2>
      <p class="muted">案件フォルダが並んでいる親フォルダ(または案件フォルダ自体)を登録すると、F599_案件名 内のファイルを
      保存・更新したときに、その時間をF599の作業として自動計上します。
      <b>特別な許可は不要</b>で権限ダイアログも出ません(ファイルの中身は読みません)。
      NAS・共有サーバー・クラウド同期(Dropbox/Box/Drive)にも対応(定期スキャン併用)。</p>
      ${(() => {
        const ws = state.watchStatus || {};
        if (!(state.watchRoots || []).length) return '';
        const mode = { 'watch+poll': '監視中(即時+定期スキャン)', 'poll': '監視中(定期スキャン)', 'idle': '停止中' }[ws.mode] || ws.mode;
        const last = ws.lastHitAt ? `最終検知 ${fmtTime(ws.lastHitAt)}` : 'まだ検知なし';
        const warn = !s.trackWork ? '<div class="disc-warn mt8">⚠ 「作業内容の計測」がオフです。上部のトグルをオンにしてください(オフだと監視結果は計上されません)。</div>' : '';
        return `<div class="row mt8"><span class="chip ${ws.lastHitAt ? 'STABLE' : 'UNSURE'}">${mode} ／ ${last}</span></div>${warn}`;
      })()}
      ${(state.watchRoots || []).length ? `<div class="mt8">
        ${(state.watchRoots || []).map(r => `<div class="rule-item">
          <div class="grow"><b>監視中</b> <span class="meta">${esc(r)}</span></div>
          <button class="btn sm ghost danger" data-act="watch-remove" data-root="${esc(r)}">解除</button>
        </div>`).join('')}</div>` : '<div class="muted mt8">まだ監視フォルダはありません。</div>'}
      <button class="btn primary mt8" data-act="watch-add">📁 監視フォルダを追加</button>
      <div class="field-row mt16">
        <label class="field">継続計上する時間(分) ― 最後のファイル更新からこの間は同じ案件に計上し続けます
          <input type="number" id="wt-sticky" value="${s.folderStickyMin || 30}" disabled></label>
        <div style="flex:1"></div>
      </div>
      <div class="muted">🔒 継続計上する時間は会社ポリシーで決まっています(変更は総管理者のみ: 管理者ビュー →「会社ポリシー」)。</div>
      <p class="muted mt8">継続方式: F599のファイルを保存すると、その後は別案件のファイルを更新するか、${s.folderStickyMin || 30}分ファイル更新が途切れるまで、稼働時間をF599に継続計上します。デザイン作業のように長時間保存しない場合でも取りこぼしません。<br>
      動かない時のチェック: ①「作業内容の計測」がオン ②案件コード(F599等)が案件マスターに登録済み ③対象フォルダ名が「F599_名称」形式。試しに対象フォルダ内のファイルを保存し、上の「最終検知」が更新されるか確認してください。</p>
    </div>

    <div class="card">
      <h2>ウィンドウタイトル判定(任意)</h2>
      <div class="row">
        <div class="toggle ${s.titleDetect ? 'on' : ''}" data-act="title-toggle"></div>
        <div class="grow"><b>ウィンドウのタイトルからも判定する</b>
          <div class="muted">Figmaのタブ名やファイル名からも案件を判定します。オンにすると
          ${state.platform === 'darwin' ? 'macOSでは「画面収録/アクセシビリティ」の許可ダイアログが出ます' : '追加の許可が必要な場合があります'}。
          <b>オフのままでもフォルダ監視だけで案件計測は動作します</b>(こちらは許可不要・ダイアログなし)。</div></div>
      </div>
      ${!s.titleDetect ? '<div class="muted mt8">現在は「フォルダ監視のみ」で計測中です(権限ダイアログは出ません)。Figma中心の方など、タブ名からも取りたい場合だけオンにしてください。</div>' : ''}
    </div>

    <div class="card">
      <h2>今日の案件別作業時間</h2>
      ${projBarsHTML(day.projectMin, uncMin, day.categoryMin)}
    </div>

    ${unc.length ? `<div class="card"><h2>未分類の作業 <span class="tag exclude">HITL</span></h2>
      <p class="muted">割り当てると語句・時間帯の傾向を学習し、次回から自動判定されます(学習データ: ${Math.round(state.learnN || 0)}件)。</p>
      ${unc.map((b) => `
        <div class="rule-item">
          <div class="grow"><b>${fmtTime(b.s)}〜${fmtTime(b.e)}</b>(${fmtDur(Math.round((b.e - b.s) / 60000))})
            <div class="meta">検出語句: ${(b.tokens || []).map(esc).join('、 ') || 'なし'}
            ${b.hint ? `<br>AI候補: <b>${esc(projName(b.hint.pid))}</b>(確度${b.hint.pct}%)` : ''}</div></div>
          ${b.hint ? `<button class="btn sm primary" data-act="assign-hint" data-idx="${(day.unclassified || []).indexOf(b)}" data-pid="${esc(b.hint.pid)}">候補で割り当て</button>` : ''}
          <button class="btn sm ${b.hint ? '' : 'primary'}" data-act="assign" data-idx="${(day.unclassified || []).indexOf(b)}">選んで割り当て</button>
        </div>`).join('')}</div>` : ''}

    <div class="row">
      <button class="btn" data-act="goto-tab" data-tab="projadd">＋ 案件を追加</button>
      <span class="muted">案件の新規登録・フォルダからの一括インポートは「案件追加」メニューから行えます。</span>
    </div>`;
}

/* ---------- 案件追加 ---------- */
function renderProjAdd() {
  $('#tab-projadd').innerHTML = `
    <h1>案件追加</h1>
    <div class="page-sub">新しい案件を登録します。登録した案件は「案件」タブの案件リストに表示されます。</div>

    <div class="card">
      <h2>案件を追加</h2>
      <div id="pj-next" class="rule-item" style="flex-wrap:wrap;gap:8px">${projNextHTML()}</div>
      <div class="field-row">
        <label class="field">案件コード(大文字英字+数字)<input type="text" id="pj-code" placeholder="例: F000, T123"></label>
        <label class="field">案件名<input type="text" id="pj-name" placeholder="例: 在庫管理システム刷新"></label>
        <label class="field">顧客<input type="text" id="pj-client" placeholder="例: 山田商事"></label>
      </div>
      ${staffFieldsHTML('pj')}
      <div class="field-row">
        <label class="field">制作データ(Box URL)<input type="text" id="pj-box" placeholder="https://app.box.com/folder/..."></label>
        <label class="field">キーワード(読点・カンマ区切り)<input type="text" id="pj-kw" placeholder="例: 山田商事, 在庫管理"></label>
      </div>
      <div class="field-row">
        <label class="field">見積金額(円)<input type="number" id="pj-est" placeholder="例: 1500000" min="0"></label>
        <label class="field">予算工数(h) ― 80%消化で自動アラート<input type="number" id="pj-budget" placeholder="例: 120" min="0"></label>
      </div>
      <div class="field-row">
        <label class="field">楽楽販売の案件ID(スプレッドシートの工数に書き出し)<input type="text" id="pj-raku" placeholder="例: 12345"></label>
      </div>
      ${(state.projSheetConfig || {}).url ? `<label class="check mt8" style="display:flex;gap:6px;align-items:center">
        <input type="checkbox" id="pj-tosheet" ${renderProjAdd.noSheet ? '' : 'checked'}>
        WEB案件進行一覧にも書き込む(番号の行に 案件名・Dev(顧客)・営業担当 を記入。T/Fの番号のみ・入力済みのセルは上書きしません)
      </label>` : ''}
      <div class="row">
        <button class="btn primary" data-act="proj-add">案件を追加</button>
        <button class="btn" data-act="proj-import">📁 フォルダから一括インポート</button>
        <span class="grow"></span>
        <button class="btn ghost" data-act="goto-tab" data-tab="projects">案件リストを見る →</button>
      </div>
      ${renderProjAdd.last ? `<div class="suggestion mt16">
        <div class="who">追加しました</div>
        <div>${renderProjAdd.last}</div>
        <div class="actions"><button class="btn sm primary" data-act="goto-tab" data-tab="projects">案件タブで確認する</button></div>
      </div>` : ''}
      <p class="muted mt8">一括インポート: 「F599_D&Dホールディングス」のような案件フォルダが並ぶ親フォルダを選ぶと、
      コード=F599、案件名・キーワード=D&Dホールディングス として自動登録します(登録済みコードはスキップ)。<br>
      運用のコツ: カレンダーの予定名・新規フォルダ・主要ファイル名の先頭に「F000_」のように<b>コード+アンダースコア</b>を付けてください(大文字必須)。macOSでアクセシビリティを許可すると、案件フォルダ内のファイルはファイル名を問わず自動判定されます。</p>
    </div>`;
  loadProjNext(false);
}

/** 案件番号(WEB案件進行一覧)の「次の番号」表示 */
let projNext = null; // {ok, tabs:[{label,prefix,last,next,error}], error, loading}
function projNextHTML() {
  const cfg = state.projSheetConfig || {};
  if (!cfg.url) return `<span class="muted grow">案件番号の参照(WEB案件進行一覧)が未設定です。設定 →「案件番号の参照」で設定すると、次の案件番号を自動で入れられます。</span>`;
  if (!projNext || projNext.loading) return '<span class="muted grow">WEB案件進行一覧から次の案件番号を読み込み中…</span>';
  if (!projNext.ok && projNext.needLogin) return `<span class="grow">次の案件番号を表示するには、WEB案件進行一覧を見られる Google アカウント(qlea.net)で一度ログインしてください。</span>
    <button class="btn sm primary" data-act="ps-login">Googleにログイン</button>`;
  if (!projNext.ok) return `<span class="grow" style="color:var(--red)">案件番号を読み込めませんでした: ${esc(projNext.error || '')}</span>
    <button class="btn sm" data-act="pj-next-reload">再読み込み</button>`;
  return `<span class="muted">次の案件番号:</span>` + projNext.tabs.map(t => t.error
    ? `<span class="tag" title="${esc(t.error)}">${esc(t.label)}: 取得できません</span>`
    : `<button class="btn sm" data-act="pj-next-use" data-code="${esc(t.next)}" title="シートの最後の案件: ${esc(t.last ? t.last.code + ' ' + t.last.name : 'なし')}">${esc(t.label)} <b>${esc(t.next)}</b> を使う</button>
       <span class="muted" style="font-size:12px">(最後: ${esc(t.last ? t.last.code + ' ' + t.last.name : 'なし')})</span>`).join('') +
    `<span class="grow"></span><button class="btn sm ghost" data-act="pj-next-reload">再読み込み</button>`;
}
async function loadProjNext(force) {
  if (!(state.projSheetConfig || {}).url) return;
  if (!force && projNext && projNext.ok && Date.now() - projNext.at < 60 * 1000) return;
  projNext = { loading: true };
  const el = $('#pj-next'); if (el) el.innerHTML = projNextHTML();
  const r = await window.api.projSheetGet(!!force);
  projNext = { ...r, at: Date.now() };
  const el2 = $('#pj-next'); if (el2) el2.innerHTML = projNextHTML();
}

/** 登録前に、案件番号・案件名がシート(WEB案件進行一覧)やアプリの案件と重複していないか確認。続けてよければ true */
async function confirmProjDuplicates(code, name) {
  if (!(state.projSheetConfig || {}).url) {
    const same = (state.projects || []).filter(p => p.code !== code && String(p.name).replace(/\s/g, '') === name.replace(/\s/g, ''));
    return !same.length || confirm(`同じ案件名の案件がアプリに登録されています:\n${same.map(p => `${p.code} ${p.name}`).join('\n')}\n\nそれでも登録しますか？`);
  }
  toast('WEB案件進行一覧と重複を確認しています…');
  const r = await window.api.projSheetCheck(code, name);
  if (!r.ok && r.needLogin) {
    if (confirm('WEB案件進行一覧で重複を確認するには、Google(qlea.net)へのログインが必要です。\n今ログインしますか？\n(「キャンセル」で、確認せずに登録へ進むか選べます)')) {
      const lg = await window.api.projSheetLogin();
      if (lg.ok) return confirmProjDuplicates(code, name);
      toast(lg.canceled ? 'ログインを中止しました' : `ログインできませんでした: ${lg.error}`);
    }
    return confirm('重複を確認せずに登録しますか？');
  }
  if (!r.ok) return confirm(`WEB案件進行一覧を確認できませんでした(${r.error})。\n重複を確認せずに登録しますか？`);
  const msgs = [];
  if (r.codeInSheet && !r.sameAsSheet) msgs.push(`・案件番号 ${code} は、WEB案件進行一覧(${r.codeInSheet.tab})で「${r.codeInSheet.name}」に使われています。`);
  if (r.nameInSheet.length) msgs.push(`・同じ案件名がWEB案件進行一覧にあります: ${r.nameInSheet.map(x => `${x.code} ${x.name}`).join('、')}`);
  if (r.nameInApp.length) msgs.push(`・同じ案件名がアプリに登録されています: ${r.nameInApp.map(x => `${x.code} ${x.name}`).join('、')}`);
  if (!msgs.length) return true;
  return confirm(`重複の可能性があります。\n\n${msgs.join('\n')}\n\nそれでも ${code} ${name} を登録しますか？`);
}

/** 登録した案件をWEB案件進行一覧に書き込み、結果の文(HTML)を返す。重複確認は登録前に済んでいるので force */
async function writeProjToSheet(p) {
  let r = await window.api.projSheetAdd({ ...p, force: true });
  if (!r.ok && r.needLogin && confirm('WEB案件進行一覧に書き込むには、Google(qlea.net)へのログインが必要です。今ログインしますか？')) {
    const lg = await window.api.projSheetLogin();
    if (lg.ok) r = await window.api.projSheetAdd({ ...p, force: true });
  }
  if (r.ok && r.already) return `WEB案件進行一覧(${esc(r.tab)} ${r.row}行目)には既に同じ案件名が入っていました。`;
  if (r.ok) return `WEB案件進行一覧(${esc(r.tab)} ${r.row}行目)に ${esc((r.wrote || []).join('・'))} を書き込みました。`;
  if (r.skipped) return '';
  return `<span style="color:var(--red)">WEB案件進行一覧には書き込めませんでした: ${esc(r.error || '')}</span>(アプリへの登録は完了しています。必要ならシートに手で入力してください)`;
}

/** 設定: 案件番号の参照(WEB案件進行一覧) */
function projSheetCardHTML() {
  const cfg = state.projSheetConfig || {};
  const canEdit = !state.syncReady || state.adminUnlocked;
  return `<div class="card">
    <h2>案件番号の参照(WEB案件進行一覧)</h2>
    <p class="muted">案件追加のときに、スプレッドシート「WEB案件進行一覧」の「東京」(T000)・「福岡・大阪」(F000)タブのA列を見て、
    <b>案件名が入っている最後の行の次の番号</b>を「次の案件番号」として表示します。登録時には案件番号・案件名が重複していないかも確認し、チェックを入れておけば<b>番号の行に 案件名・Dev(顧客)・営業担当 を書き込みます</b>(入力済みのセルは上書きせず、行の追加もしません)。</p>
    ${cfg.url ? `<div class="rule-item mt8"><div class="grow">${cfg.shared ? '<span class="tag work">チーム共有中</span> ' : ''}<span class="meta" style="word-break:break-all">${esc(cfg.url)}</span></div></div>` : ''}
    ${canEdit ? `<div class="row mt8">
      <input type="text" id="ps-url" value="${esc(cfg.url || '')}" placeholder="https://script.google.com/macros/s/..../exec" class="grow" style="margin:0">
      <button class="btn primary" data-act="ps-save">${state.syncReady ? 'チームで共有' : '保存'}</button>
    </div>` : '<div class="muted mt8">設定の変更は総管理者モード(管理者ビューでロック解除)で行えます。</div>'}
    ${cfg.url ? `<div class="row mt8">
      <button class="btn" data-act="ps-login">Googleにログイン</button>
      <span class="muted">各自が1回だけ。WEB案件進行一覧を見られる qlea.net のアカウントでログインします(ログイン状態はこのアプリの中だけに保存され、パスワードはアプリに保存しません)</span>
    </div>` : ''}
    <div class="row mt8">
      <button class="btn" data-act="ps-copy">スクリプトをコピー</button>
      <span class="muted">合言葉は上の「Googleスプレッドシートへ書き出し」と共通です</span>
    </div>
    <details class="mt8"><summary class="muted" style="cursor:pointer">セットアップ手順(管理者が1回だけ)</summary>
      <div class="muted mt8" style="line-height:1.7">
        1. 「WEB案件進行一覧」のスプレッドシートを開き、「拡張機能」→「Apps Script」<br>
        2. 左の「ファイル」の「＋」→「スクリプト」で新しいファイルを作り、名前を「案件番号参照」にする(既存のスクリプトは消さないでください)<br>
        3. 上の「参照用スクリプトをコピー」を押し、新しいファイルの中身を全部消してから貼り付け → 保存<br>
        4. 右上「デプロイ」→「新しいデプロイ」→ 種類「ウェブアプリ」→ 実行ユーザー「自分」、アクセスできるユーザー「qlea.net 内の全員」(「全員」でも可)→ デプロイ(初回はGoogleの承認画面で「許可」)<br>
        5. 表示された「ウェブアプリのURL(/exec)」を上の欄に貼り付けて「${state.syncReady ? 'チームで共有' : '保存'}」<br>
        6. 各メンバーは「Googleにログイン」で qlea.net のアカウントに1回ログイン(案件追加の画面からもログインできます)<br>
        ※ 書き込むのは、案件追加で「WEB案件進行一覧にも書き込む」にチェックしたときだけです(番号の行の 案件名・Dev・営業担当 の空欄のみ。上書き・行の追加はしません)。スクリプトを更新したときや合言葉を変えたときは、貼り直して「デプロイ」→「デプロイを管理」→ 鉛筆(編集)→ バージョン「新バージョン」→「デプロイ」で更新してください(URLは変わりません)。
      </div>
    </details>
  </div>`;
}

/* ---------- カレンダー ---------- */
function renderCalendarTab() {
  const st = renderCalendarTab.ym || (() => { const d = new Date(); return { y: d.getFullYear(), m: d.getMonth() }; })();
  renderCalendarTab.ym = st;
  const first = new Date(st.y, st.m, 1);
  const start = new Date(st.y, st.m, 1 - first.getDay());
  const evByDate = {};
  for (const ev of state.calEvents || []) (evByDate[ev.date] = evByDate[ev.date] || []).push(ev);
  const byId = Object.fromEntries((state.projects || []).map(p => [p.id, p]));

  let cells = '';
  for (let i = 0; i < 42; i++) {
    const d = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i);
    const k = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const evs = (evByDate[k] || []).sort((a, b) => a.sMin - b.sMin);
    const shown = evs.slice(0, 3).map(ev => {
      const pre = calEvPrefix(ev, byId);
      const kindStyle = ev.kind ? ` style="background:${isLeaveKind(ev.kind) ? '#fdeceb' : '#eef3fb'};color:${KIND_COLORS[ev.kind] || 'var(--sub)'}"` : '';
      return `<div class="cal-ev ${pre ? '' : 'noproj'}"${kindStyle} title="${esc(pre + ev.title)}">${hm(ev.sMin)} ${esc(pre)}${esc(ev.title)}</div>`;
    }).join('');
    const hol = (state.holidayNames || {})[k];
    cells += `<div class="cal-cell ${d.getMonth() !== st.m ? 'other' : ''} ${k === state.todayKey ? 'today-cell' : ''} ${hol ? 'holiday-cell' : ''}"
      data-act="cal-day" data-date="${k}"${hol ? ` title="${esc(hol)}"` : ''}>
      <div class="dnum">${d.getDate()}${hol ? ` <span class="hol-name">${esc(hol)}</span>` : ''}</div>${shown}
      ${evs.length > 3 ? `<div class="cal-ev noproj">+${evs.length - 3}件</div>` : ''}
    </div>`;
  }

  $('#tab-calendar').innerHTML = `
    <h1>カレンダー${state.settings.sync.enabled ? ' <span class="tag work">チーム共有</span>' : ''}</h1>
    <div class="page-sub">案件の予定を書き込めます。予定は勤怠推定にも反映されます(会議中の無操作=稼働扱い、コード付き予定は案件工数に自動計上)。</div>
    <div class="card">
      <div class="cal-nav">
        <button class="btn sm" data-act="cal-prev">‹ 前月</button>
        <h2 class="grow" style="text-align:center">${st.y}年 ${st.m + 1}月</h2>
        <button class="btn sm" data-act="cal-next">翌月 ›</button>
      </div>
      <div class="cal-grid mt8">
        ${WD.map(w => `<div class="cal-head">${w}</div>`).join('')}
        ${cells}
      </div>
      <p class="muted mt8">日付をクリックすると予定の確認・追加ができます。${state.settings.sync.enabled ? '' : 'チーム同期(設定タブ)を有効にすると、チーム全員のアプリに共有されます。'}</p>
    </div>`;
}

/** 予定の表示ラベル(案件コード or 案件外区分を前置) */
function calEvPrefix(ev, byId) {
  if (isLeaveKind(ev.kind)) return ''; // 休暇・申請はタイトルに区分と名前が入っている
  const p = !ev.kind && ev.projectId ? byId[ev.projectId] : null;
  if (p) return p.code + '_';
  return ev.kind ? kindLabel(ev.kind) + '_' : '';
}

/**
 * 案件の部分一致検索(コード・案件名・顧客)。全角/半角・大文字/小文字・ひらがな/カタカナを区別しない。
 * 並び順: コード前方一致 → コード部分一致 → 案件名(前の方で一致するほど上) → 顧客 → コード順
 */
function searchProjects(projects, q) {
  const norm = (v) => String(v || '').normalize('NFKC').toLowerCase()
    .replace(/[\u3041-\u3096]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0x60)).replace(/\s+/g, '');
  const byCode = (a, b) => String(a.code).localeCompare(String(b.code));
  const nq = norm(q);
  if (!nq) return projects.slice().sort(byCode);
  return projects.map(p => {
    const code = norm(p.code), name = norm(p.name), client = norm(p.client);
    let score = -1;
    if (code.startsWith(nq)) score = 0;
    else if (code.includes(nq)) score = 1000;
    else if (name.includes(nq)) score = 2000 + name.indexOf(nq);
    else if (client.includes(nq)) score = 3000 + client.indexOf(nq);
    return { p, score };
  }).filter(x => x.score >= 0).sort((a, b) => a.score - b.score || byCode(a.p, b.p)).map(x => x.p);
}

function openDayModal(dateKey, editId) {
  const byId = Object.fromEntries((state.projects || []).map(p => [p.id, p]));
  const evs = (state.calEvents || []).filter(ev => ev.date === dateKey).sort((a, b) => a.sMin - b.sMin);
  const root = $('#modal-root');
  const actives = (state.projects || []).filter(p => p.active !== false && (p.status || 'active') === 'active');
  // 編集モード: 登録者本人の予定だけ(main側でも検証)
  const edit = editId ? evs.find(ev => ev.id === editId && ev.canEdit) : null;
  // 編集中の予定の案件が非アクティブでも選択肢から消えないようにする
  const projOpts = edit && edit.projectId && byId[edit.projectId] && !actives.some(p => p.id === edit.projectId)
    ? [...actives, byId[edit.projectId]] : actives;
  const selVal = edit ? (edit.kind ? 'kind:' + edit.kind : (edit.projectId || '')) : '';
  root.innerHTML = `<div class="overlay"><div class="modal">
    <h2>${fmtDate(dateKey)} の予定</h2>
    ${evs.map(ev => {
      const p = !ev.kind && ev.projectId ? byId[ev.projectId] : null;
      const creator = ev.createdByName || ev.createdBy || '不明';
      return `<div class="rule-item"${edit && edit.id === ev.id ? ' style="outline:2px solid var(--green);border-radius:8px"' : ''}>
        <div class="grow"><b>${hm(ev.sMin)}〜${hm(ev.eMin)}</b> ${p ? `<span class="tag work">${esc(p.code)}</span>` : ''}${ev.kind ? `<span class="tag" style="background:#eef3fb;color:${KIND_COLORS[ev.kind] || 'var(--sub)'}">${esc(kindLabel(ev.kind))}</span>` : ''} ${esc(ev.title)}${ev.seriesId ? ` <span class="tag" title="繰り返し登録した予定">🔁 ${esc(ev.seriesLabel || '繰り返し')}</span>` : ''}
          <div class="meta">${ev.members && ev.members.length ? '参加: ' + ev.members.map(esc).join('、') : '全員'} ／ 登録: ${esc(creator)}${ev.updatedBy && ev.updatedAt && ev.createdAt && ev.updatedAt > ev.createdAt ? ` ／ 修正: ${esc(ev.updatedBy)} ${new Date(ev.updatedAt).toLocaleString('ja-JP')}` : ''}${ev.canEdit ? '' : ' ／ <span class="muted">閲覧のみ(修正は登録者のみ)</span>'}</div></div>
        ${ev.canEdit ? `<span class="ce-btns"><button class="btn sm" data-act="cal-edit" data-id="${esc(ev.id)}">編集</button>
        <button class="btn sm ghost danger" data-act="cal-del" data-id="${esc(ev.id)}"${ev.seriesId ? ' data-series="1"' : ''}>削除</button></span>` : ''}
      </div>`;
    }).join('') || '<div class="muted">予定はありません</div>'}
    <h2 class="mt16">${edit ? '予定を修正' : '予定を追加'}</h2>
    ${edit ? `<label class="field">日付<input type="date" id="ce-date" value="${esc(edit.date)}"></label>` : ''}
    <div class="field-row">
      <label class="field">開始<input type="time" id="ce-from" value="${edit ? hm(edit.sMin) : '10:00'}"></label>
      <label class="field">終了<input type="time" id="ce-to" value="${edit ? hm(edit.eMin) : '11:00'}"></label>
    </div>
    <div class="field-row">
      <label class="field">タイトル<input type="text" id="ce-title" placeholder="例: 定例会議、納品、先方訪問" value="${edit ? esc(edit.title) : ''}"></label>
      <label class="field">案件
        <input type="search" id="ce-proj-q" placeholder="🔍 コード・案件名・顧客の一部で検索" autocomplete="off" style="margin-bottom:6px">
        <select id="ce-proj"><option value="">(案件なし)</option>
        <optgroup label="案件外">
          ${Object.entries(EVENT_KINDS).map(([k, label]) => `<option value="kind:${k}">${esc(label)}</option>`).join('')}
        </optgroup>
        <optgroup label="休暇・申請(登録者の名前が自動で付きます)">
          ${Object.entries(LEAVE_KINDS).map(([k, label]) => `<option value="kind:${k}">${esc(label)}</option>`).join('')}
        </optgroup>
        <optgroup label="案件" id="ce-proj-group">
          ${searchProjects(projOpts, '').map(p => `<option value="${esc(p.id)}">${esc(p.code)} ${esc(p.name)}</option>`).join('')}
        </optgroup></select>
        <span class="muted" id="ce-proj-hit" style="font-size:12px"></span></label>
    </div>
    ${edit ? (edit.seriesId ? '<div class="muted">※ 繰り返し予定のうち、この日の予定だけを修正します。</div>' : '') : `
    <div class="field-row">
      <label class="field">繰り返し<select id="ce-rep">
        <option value="none">なし(この日だけ)</option>
        <option value="daily">期間(連日) … 撮影・出張など</option>
        <option value="weekly">毎週 … 定例など</option>
        <option value="monthly">毎月</option>
      </select></label>
      <label class="field" id="ce-until-wrap" style="display:none">終了日<input type="date" id="ce-until" min="${dateKey}"></label>
    </div>
    <div id="ce-rep-opts" class="mt8" style="display:none"></div>
    <div class="muted" id="ce-rep-note" style="font-size:12px"></div>`}
    <label class="field">参加メンバー(カンマ区切り・空欄=チーム全員)<input type="text" id="ce-members" placeholder="例: 佐藤, 田中" value="${edit ? esc((edit.members || []).join(', ')) : ''}"></label>
    <div class="foot">
      ${edit ? '<button class="btn" data-act="ce-cancel">修正をやめる</button>' : ''}
      <button class="btn" data-act="modal-close">閉じる</button>
      <button class="btn primary" data-act="ce-save">${edit ? '修正を保存' : '予定を追加'}</button>
    </div>
  </div></div>`;
  $('#ce-proj').value = selVal;
  // 休暇・申請を選んだら、時間を勤務時間(9:00〜18:00)にし、タイトル欄を補足用にする
  $('#ce-proj').addEventListener('change', () => {
    const v = $('#ce-proj').value;
    const leave = v.startsWith('kind:') && isLeaveKind(v.slice(5));
    if (leave && !edit && $('#ce-from').value === '10:00' && $('#ce-to').value === '11:00') {
      $('#ce-from').value = '09:00'; $('#ce-to').value = '18:00';
    }
    $('#ce-title').placeholder = leave ? `空欄でOK(「${kindLabel(v.slice(5))}（${state.settings.userName}）」で登録)。補足があれば: 午前休 など` : '例: 定例会議、納品、先方訪問';
  });
  // 繰り返しの入力欄(新規追加のときだけ)
  if (!edit) {
    const WDN = ['日', '月', '火', '水', '木', '金', '土'];
    const [yy, mm, dd] = dateKey.split('-').map(Number);
    const d0 = new Date(yy, mm - 1, dd);
    const keyOf = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const nth = Math.ceil(dd / 7);
    const renderRep = () => {
      const t = $('#ce-rep').value;
      $('#ce-until-wrap').style.display = t === 'none' ? 'none' : '';
      const opts = $('#ce-rep-opts');
      opts.style.display = t === 'none' ? 'none' : '';
      if (t !== 'none' && !$('#ce-until').value) {
        const u = t === 'daily' ? new Date(yy, mm - 1, dd + 2) : new Date(yy, mm + 2, dd);
        $('#ce-until').value = keyOf(u);
      }
      if (t === 'daily') {
        opts.innerHTML = `<label style="display:inline-flex;align-items:center;gap:4px;font-size:13px"><input type="checkbox" id="ce-skipwe"> 土日を除く</label>`;
      } else if (t === 'weekly') {
        opts.innerHTML = '<span class="muted" style="font-size:13px">曜日: </span>' + WDN.map((w, i) =>
          `<label style="display:inline-flex;align-items:center;gap:3px;margin-right:10px;font-size:13px"><input type="checkbox" class="ce-wd" value="${i}" ${i === d0.getDay() ? 'checked' : ''}> ${w}</label>`).join('');
      } else if (t === 'monthly') {
        opts.innerHTML = `<label style="display:inline-flex;align-items:center;gap:4px;margin-right:14px;font-size:13px"><input type="radio" name="ce-mon" value="date" checked> 毎月 ${dd}日</label>
          <label style="display:inline-flex;align-items:center;gap:4px;font-size:13px"><input type="radio" name="ce-mon" value="nth"> 毎月 第${nth}${WDN[d0.getDay()]}曜日</label>`;
      } else opts.innerHTML = '';
      $('#ce-rep-note').textContent = t === 'none' ? '' : `${fmtDate(dateKey)} から終了日まで、まとめて登録します(最長1年・${200}件まで)。あとで1件ずつ、またはまとめて削除できます。`;
    };
    $('#ce-rep').addEventListener('change', renderRep);
  }
  // 入力するたびに案件の選択肢を部分一致で絞り込み・並べ替え(先頭の候補を自動で選択)
  $('#ce-proj-q').addEventListener('input', (e) => {
    const q = e.target.value;
    const hits = searchProjects(projOpts, q);
    const sel = $('#ce-proj');
    const cur = sel.value;
    $('#ce-proj-group').innerHTML = hits.map(p => `<option value="${esc(p.id)}">${esc(p.code)} ${esc(p.name)}</option>`).join('');
    if (q.trim() && hits.length) sel.value = hits[0].id;
    else if (!q.trim()) sel.value = cur && (cur.startsWith('kind:') || hits.some(p => p.id === cur)) ? cur : '';
    else if (!cur.startsWith('kind:')) sel.value = '';
    $('#ce-proj-hit').textContent = q.trim() ? (hits.length ? `${hits.length}件一致` : '一致する案件がありません') : '';
  });
  $('#ce-proj-q').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); $('#ce-proj').focus(); } });
  const done = (r, msg) => {
    if (r && r.error) { toast(r.error); return false; }
    state = r;
    root.innerHTML = ''; root.onclick = null;
    renderCalendarTab(); toast(msg);
    return true;
  };
  root.onclick = async (e) => {
    const act = e.target.dataset.act;
    if (act === 'modal-close' || e.target.classList.contains('overlay')) { root.innerHTML = ''; root.onclick = null; return; }
    if (act === 'cal-edit') { openDayModal(dateKey, e.target.dataset.id); return; }
    if (act === 'ce-cancel') { openDayModal(dateKey); return; }
    if (act === 'cal-del') {
      if (e.target.dataset.series) {
        // 繰り返し予定: 削除範囲を選んでもらう
        const id = e.target.dataset.id;
        e.target.closest('.ce-btns').innerHTML = `<span class="muted" style="font-size:12px">削除する範囲:</span>
          <button class="btn sm ghost danger" data-act="cal-del-scope" data-scope="one" data-id="${esc(id)}">この日だけ</button>
          <button class="btn sm ghost danger" data-act="cal-del-scope" data-scope="future" data-id="${esc(id)}">この日以降</button>
          <button class="btn sm ghost danger" data-act="cal-del-scope" data-scope="all" data-id="${esc(id)}">すべて</button>
          <button class="btn sm" data-act="cal-del-cancel">やめる</button>`;
        return;
      }
      done(await window.api.deleteCalEvent(e.target.dataset.id), '予定を削除しました');
    }
    if (act === 'cal-del-cancel') { openDayModal(dateKey); return; }
    if (act === 'cal-del-scope') {
      const scope = e.target.dataset.scope;
      const before = (state.calEvents || []).length;
      const r = await window.api.deleteCalEvent(e.target.dataset.id, scope);
      const n = r && r.calEvents ? before - r.calEvents.length : 0;
      done(r, scope === 'one' ? '予定を削除しました' : `繰り返し予定を${n}件削除しました`);
    }
    if (act === 'ce-save') {
      const toMin = (v) => { const [h, m] = v.split(':').map(Number); return h * 60 + m; };
      if (!$('#ce-from').value || !$('#ce-to').value) { toast('開始・終了を入力してください'); return; }
      const sMin = toMin($('#ce-from').value), eMin = toMin($('#ce-to').value);
      const title = $('#ce-title').value.trim();
      const sel = $('#ce-proj').value;
      const kind = sel.startsWith('kind:') ? sel.slice(5) : null;
      if (!title && !kind) { toast('タイトルを入力してください'); return; }
      if (eMin <= sMin) { toast('終了は開始より後にしてください'); return; }
      const members = $('#ce-members').value.split(/[,、]/).map(s => s.trim()).filter(Boolean);
      const date = edit ? ($('#ce-date').value || edit.date) : dateKey;
      const fields = { date, sMin, eMin, title: title || kindLabel(kind), projectId: kind ? null : (sel || null), kind, members };
      if (edit) { done(await window.api.updateCalEvent(edit.id, fields), '予定を修正しました'); return; }
      const rt = $('#ce-rep').value;
      if (rt !== 'none') {
        fields.repeat = {
          type: rt, until: $('#ce-until').value,
          skipWeekend: rt === 'daily' && !!($('#ce-skipwe') && $('#ce-skipwe').checked),
          weekdays: rt === 'weekly' ? [...root.querySelectorAll('.ce-wd:checked')].map(i => +i.value) : [],
          monthly: rt === 'monthly' ? ((root.querySelector('input[name="ce-mon"]:checked') || {}).value || 'date') : undefined
        };
        if (!fields.repeat.until) { toast('繰り返しの終了日を入力してください'); return; }
        if (rt === 'weekly' && !fields.repeat.weekdays.length) { toast('曜日を1つ以上選んでください'); return; }
      }
      const before = (state.calEvents || []).length;
      const r = await window.api.addCalEvent(fields);
      const n = r && r.calEvents ? r.calEvents.length - before : 1;
      done(r, rt === 'none' ? '予定を追加しました' : `繰り返し予定を${n}件追加しました`);
    }
  };
}

function openAssignModal(idx) {
  const day = state.days[state.todayKey];
  const b = day.unclassified[idx];
  if (!b) return;
  const root = $('#modal-root');
  root.innerHTML = `<div class="overlay"><div class="modal">
    <h2>${fmtTime(b.s)}〜${fmtTime(b.e)} の作業を割り当て</h2>
    <label class="field">案件<select id="as-proj">
      ${(state.projects || []).filter(p => p.active !== false)
        .map(p => `<option value="${esc(p.id)}">[${esc(p.code)}] ${esc(p.name)}</option>`).join('')}
    </select></label>
    <label class="field">キーワードとして学習する語句(次回から自動判定)</label>
    <div id="as-tokens">${(b.tokens || []).map(t =>
      `<label style="display:inline-flex;align-items:center;gap:4px;margin:0 10px 8px 0;font-size:13px">
        <input type="checkbox" class="as-kw" value="${esc(t)}" checked> ${esc(t)}</label>`).join('') || '<span class="muted">候補なし</span>'}</div>
    <div class="foot">
      <button class="btn" data-act="modal-close">キャンセル</button>
      <button class="btn primary" data-act="as-save">割り当てる</button>
    </div>
  </div></div>`;
  root.onclick = async (e) => {
    const act = e.target.dataset.act;
    if (act === 'modal-close' || e.target.classList.contains('overlay')) { root.innerHTML = ''; root.onclick = null; return; }
    if (act === 'as-save') {
      const pid = $('#as-proj').value;
      if (!pid) { toast('案件を選択してください'); return; }
      const kws = [...root.querySelectorAll('.as-kw:checked')].map(i => i.value);
      state = await window.api.assignBlock(state.todayKey, idx, pid, kws);
      root.innerHTML = ''; root.onclick = null;
      renderProjects();
      toast('割り当てました。キーワードを学習しました');
    }
  };
}

function openKeywordModal(pid) {
  const p = state.projects.find(p => p.id === pid);
  if (!p) return;
  const root = $('#modal-root');
  root.innerHTML = `<div class="overlay"><div class="modal">
    <h2>[${esc(p.code)}] ${esc(p.name)} のキーワード</h2>
    <label class="field">読点・カンマ区切り(タイトルにこの語句が含まれるとこの案件に計上)
      <input type="text" id="kw-input" value="${esc((p.keywords || []).join(', '))}"></label>
    <div class="foot">
      <button class="btn" data-act="modal-close">キャンセル</button>
      <button class="btn primary" data-act="kw-save">保存</button>
    </div>
  </div></div>`;
  root.onclick = async (e) => {
    const act = e.target.dataset.act;
    if (act === 'modal-close' || e.target.classList.contains('overlay')) { root.innerHTML = ''; root.onclick = null; return; }
    if (act === 'kw-save') {
      const kws = $('#kw-input').value.split(/[,、]/).map(s => s.trim()).filter(Boolean);
      state = await window.api.updateProject(pid, { keywords: kws });
      root.innerHTML = ''; root.onclick = null;
      renderProjects(); toast('キーワードを更新しました');
    }
  };
}

/** 案件の編集(案件名・顧客・担当営業・制作・Box・予算・見積・状態)。チームの誰でも編集可、保存は projects:update */
function openProjectEditModal(pid) {
  const p = state.projects.find(p => p.id === pid);
  if (!p) return;
  const root = $('#modal-root');
  const close = () => { root.innerHTML = ''; root.onclick = null; };
  root.innerHTML = `<div class="overlay"><div class="modal" style="width:620px">
    <h2>[${esc(p.code)}] 案件を編集</h2>
    <div class="field-row">
      <label class="field">案件名<input type="text" id="pe-name" value="${esc(p.name || '')}"></label>
      <label class="field">顧客<input type="text" id="pe-client" value="${esc(p.client || '')}"></label>
    </div>
    ${staffFieldsHTML('pe', p.sales || [], p.makers || [])}
    <div class="field-row">
      <label class="field">制作データ(Box URL)<input type="text" id="pe-box" value="${esc(p.boxUrl || '')}" placeholder="https://app.box.com/folder/..."></label>
      <label class="field">楽楽販売の案件ID<input type="text" id="pe-raku" value="${esc(p.rakurakuId || '')}" placeholder="例: 12345"></label>
    </div>
    <div class="field-row">
      <label class="field">予算工数(h)<input type="number" id="pe-budget" min="0" value="${+p.budgetHours || ''}"></label>
      <label class="field">見積金額(円)<input type="number" id="pe-est" min="0" value="${+p.estimateAmount || ''}"></label>
      <label class="field">状態<select id="pe-status">
        <option value="active" ${(p.status || 'active') === 'active' ? 'selected' : ''}>稼働中</option>
        <option value="delivered" ${p.status === 'delivered' ? 'selected' : ''}>納品完了</option>
      </select></label>
    </div>
    ${p.lastEditedBy ? `<div class="muted">最終編集: ${esc(p.lastEditedBy)}${p.lastEditedAt ? ' ' + fmtYMD(p.lastEditedAt) : ''}</div>` : ''}
    <div class="staff-msg err" id="pe-err"></div>
    <div class="foot">
      <button class="btn" data-act="modal-close">キャンセル</button>
      <button class="btn primary" data-act="pe-save">保存</button>
    </div>
  </div></div>`;
  ['#pe-sales', '#pe-makers'].forEach(id => updateStaffMsg($(id), true));
  root.onclick = async (e) => {
    const btn = e.target.closest('[data-act]');
    if (e.target.classList.contains('overlay')) { close(); return; }
    if (!btn) return;
    const act = btn.dataset.act;
    if (act === 'modal-close') { close(); return; }
    if (act === 'name-chip') { addNameChip(btn); return; }
    if (act === 'pe-save') {
      const name = $('#pe-name').value.trim();
      const staff = readStaffFields('pe');
      if (!name) { $('#pe-err').textContent = '案件名を入力してください'; return; }
      if (!staff) { $('#pe-err').textContent = '担当営業と制作は必須です(どちらも1名以上)'; return; }
      const res = await window.api.updateProject(pid, {
        name, client: $('#pe-client').value.trim(), sales: staff.sales, makers: staff.makers,
        boxUrl: $('#pe-box').value.trim(), rakurakuId: $('#pe-raku').value.trim(), budgetHours: +$('#pe-budget').value || 0,
        estimateAmount: +$('#pe-est').value || 0, status: $('#pe-status').value
      });
      if (res.error) { $('#pe-err').textContent = res.error; return; }
      state = res; close();
      renderProjects(); if (activeTab !== 'projects') renderTab(activeTab);
      toast('案件を更新しました');
    }
  };
}

/** フォルダ一括インポートの前に、取り込む全案件に付ける担当営業・制作を聞く(必須。制作は自分を初期値) */
function openImportStaffModal() {
  const root = $('#modal-root');
  const close = () => { root.innerHTML = ''; root.onclick = null; };
  const me = state.settings.userName;
  root.innerHTML = `<div class="overlay"><div class="modal" style="width:620px">
    <h2>フォルダから一括インポート</h2>
    <p class="muted">取り込む案件すべてに、次の担当営業・制作を設定します(あとから各案件の「編集」で個別に変更できます)。</p>
    ${staffFieldsHTML('pi', [], me ? [me] : [])}
    <div class="staff-msg err" id="pi-err"></div>
    <div class="foot">
      <button class="btn" data-act="modal-close">キャンセル</button>
      <button class="btn primary" data-act="pi-go">📁 フォルダを選んでインポート</button>
    </div>
  </div></div>`;
  updateStaffMsg($('#pi-makers'), false);
  root.onclick = async (e) => {
    const btn = e.target.closest('[data-act]');
    if (e.target.classList.contains('overlay')) { close(); return; }
    if (!btn) return;
    const act = btn.dataset.act;
    if (act === 'modal-close') { close(); return; }
    if (act === 'name-chip') { addNameChip(btn); return; }
    if (act === 'pi-go') {
      const staff = readStaffFields('pi');
      if (!staff) { $('#pi-err').textContent = '担当営業と制作は必須です(どちらも1名以上)'; return; }
      const r = await window.api.importFolderProjects(staff);
      if (r.canceled) return; // フォルダ選択をやめた → モーダルは残す
      if (!r.ok) { $('#pi-err').textContent = r.error || 'インポートできませんでした'; return; }
      close();
      state = await window.api.getState();
      if (r.added) renderProjAdd.last = `フォルダから${r.added}件の案件を登録しました(担当営業: ${esc(staff.sales.join('、'))} / 制作: ${esc(staff.makers.join('、'))})。`;
      renderTab(activeTab);
      toast(`${r.added}件の案件を登録しました` + (r.skipped ? `(既存${r.skipped}件はスキップ)` : ''));
    }
  };
}

/* ---------- マイルール ---------- */
function renderRules() {
  const items = state.rules.map(r => `
    <div class="rule-item">
      <div class="toggle ${r.enabled !== false ? 'on' : ''}" data-act="rule-toggle" data-id="${esc(r.id)}"></div>
      <div class="grow">
        <div><b>${esc(r.label)}</b> <span class="tag ${esc(r.treatAs)}">${{ work: '稼働扱い', break: '休憩扱い', exclude: '対象外' }[r.treatAs]}</span>${r.treatAs === 'work' && ((r.toMin - r.fromMin + 1440) % 1440) > 30 ? ' <span class="chip LOW" title="稼働扱いのルールは30分以内のみ有効です">無効(30分超)</span>' : ''}</div>
        <div class="meta">${hm(r.fromMin)}〜${hm(r.toMin)} ／ ${r.weekday == null ? '毎日' : WD[r.weekday] + '曜日'} ／ 追加日 ${new Date(r.createdAt).toLocaleDateString('ja-JP')}</div>
      </div>
      <button class="btn sm ghost danger" data-act="rule-del" data-id="${esc(r.id)}">削除</button>
    </div>`).join('');
  $('#tab-rules').innerHTML = `
    <h1>マイルール</h1>
    <div class="page-sub">あなた専用のルール。打刻を修正するたびにAIが候補を提案し、使うほど推定精度が高まります。</div>
    <div class="card">
      <h2>登録済みルール(${state.rules.length})</h2>
      ${items || '<div class="muted">まだルールはありません。勤怠を修正するとAIがルール化を提案します。</div>'}
    </div>
    <div class="card">
      <h2>手動でルールを追加</h2>
      <div class="field-row">
        <label class="field">ラベル<input type="text" id="rl-label" placeholder="例: 朝の移動時間"></label>
        <label class="field">扱い<select id="rl-treat">
          <option value="break">休憩扱い</option><option value="exclude">対象外(移動・私用)</option><option value="work">稼働扱い</option>
        </select></label>
      </div>
      <div class="field-row">
        <label class="field">開始<input type="time" id="rl-from" value="12:00"></label>
        <label class="field">終了<input type="time" id="rl-to" value="13:00"></label>
        <label class="field">曜日<select id="rl-wd"><option value="">毎日</option>
          ${WD.map((w, i) => `<option value="${i}">${w}曜日</option>`).join('')}</select></label>
      </div>
      <button class="btn primary" data-act="rule-add">ルールを追加</button>
    </div>`;
}

/* ---------- チーム(複数チーム対応) ---------- */
function teamCardHTML() {
  const profiles = state.teamProfiles || [];
  const active = state.activeTeamId || '';
  const rows = profiles.map(p => {
    const on = p.id === active;
    return `<div class="rule-item">
      <div class="grow">
        <div><b>${esc(p.label)}</b> ${on ? '<span class="tag work">同期中</span>' : ''}</div>
        <div class="meta">チームID: ${esc(p.teamId)} ／ Project: ${esc(p.projectId)}${on ? syncStatusHTML() : ''}</div>
      </div>
      ${on
        ? '<span class="chip STABLE">アクティブ</span>'
        : `<button class="btn sm primary" data-act="team-switch" data-id="${esc(p.id)}">切り替え</button>`}
      <button class="btn sm ghost" data-act="team-invite" data-id="${esc(p.id)}">招待コード</button>
      <button class="btn sm ghost danger" data-act="team-remove" data-id="${esc(p.id)}">削除</button>
    </div>`;
  }).join('');

  return `<div class="card">
    <h2>チーム(複数チーム切り替え対応)</h2>
    <p class="muted">案件リスト・カレンダー・工数・学習をチームで共有します。タイトルや生ログは送信されません。
    複数チームを登録して、ワンクリックで切り替えられます。</p>
    ${profiles.length ? `<div class="mt8">${rows}</div>` : '<div class="muted mt8">まだチームがありません。招待コードで参加するか、新規に作成してください。</div>'}

    <div class="row mt16">
      <button class="btn primary" data-act="team-join">🔑 招待コードで参加</button>
      <button class="btn" data-act="team-new">＋ 新しいチームを作成/追加</button>
      ${active ? '<span class="grow"></span><button class="btn" data-act="sync-now">今すぐ同期</button>' : ''}
    </div>
    <p class="muted mt8">管理者は「新しいチームを作成」でFirebaseの3値を登録 → 各案件の「招待コード」をメンバーに配布。メンバーは「招待コードで参加」に貼り付けるだけで参加できます。</p>
  </div>`;
}

function openTeamJoinModal() {
  const root = $('#modal-root');
  root.innerHTML = `<div class="overlay"><div class="modal">
    <h2>招待コードで参加</h2>
    <label class="field">管理者から受け取った招待コードを貼り付け
      <input type="text" id="tj-code" placeholder="長い英数字のコード"></label>
    <div class="foot">
      <button class="btn" data-act="modal-close">キャンセル</button>
      <button class="btn primary" data-act="tj-join">参加する</button>
    </div>
  </div></div>`;
  root.onclick = async (e) => {
    const act = e.target.dataset.act;
    if (act === 'modal-close' || e.target.classList.contains('overlay')) { root.innerHTML = ''; root.onclick = null; return; }
    if (act === 'tj-join') {
      const r = await window.api.joinTeam($('#tj-code').value);
      if (!r.ok) { toast(r.error || '参加できませんでした'); return; }
      state = r.state; root.innerHTML = ''; root.onclick = null;
      renderSettings();
      toast(r.dup ? '既存のチームに切り替えました' : 'チームに参加しました(同期中…)');
    }
  };
}

function openTeamNewModal() {
  const root = $('#modal-root');
  root.innerHTML = `<div class="overlay"><div class="modal">
    <h2>新しいチームを作成/追加</h2>
    <label class="field">チーム名(表示用)<input type="text" id="tn-label" placeholder="例: 制作部"></label>
    <label class="field">Firebase Project ID<input type="text" id="tn-pid" placeholder="例: my-team-kintai"></label>
    <label class="field">Web API Key<input type="text" id="tn-key" placeholder="AIza..."></label>
    <label class="field">チームID(全員で同じ文字列・推測されにくい値)<input type="text" id="tn-team" placeholder="例: seisaku-7h3k2p"></label>
    <p class="muted">Firebaseの作成手順は SIGNING と同様、console.firebase.google.com でプロジェクト作成 → Firestore(本番モード)→ Authenticationで匿名を有効化 → 設定からProject IDとAPI Keyを取得です。</p>
    <div class="foot">
      <button class="btn" data-act="modal-close">キャンセル</button>
      <button class="btn primary" data-act="tn-add">作成して参加</button>
    </div>
  </div></div>`;
  root.onclick = async (e) => {
    const act = e.target.dataset.act;
    if (act === 'modal-close' || e.target.classList.contains('overlay')) { root.innerHTML = ''; root.onclick = null; return; }
    if (act === 'tn-add') {
      const r = await window.api.addTeam({
        label: $('#tn-label').value, projectId: $('#tn-pid').value,
        apiKey: $('#tn-key').value, teamId: $('#tn-team').value
      });
      if (!r.ok) { toast(r.error || '追加できませんでした'); return; }
      state = r.state; root.innerHTML = ''; root.onclick = null;
      renderSettings();
      toast('チームを作成しました。招待コードを配布してください');
    }
  };
}

async function showInvite(id) {
  const code = await window.api.teamInvite(id);
  if (!code) { toast('招待コードを取得できませんでした'); return; }
  const root = $('#modal-root');
  root.innerHTML = `<div class="overlay"><div class="modal">
    <h2>招待コード</h2>
    <p class="muted">このコードをチームメンバーに共有してください。メンバーは「招待コードで参加」に貼り付けるだけで参加できます。</p>
    <textarea id="inv-code" readonly style="width:100%;height:110px;margin-top:8px;padding:10px;border:1px solid var(--line);border-radius:8px;font-size:12px;word-break:break-all">${esc(code)}</textarea>
    <div class="foot">
      <button class="btn" data-act="modal-close">閉じる</button>
      <button class="btn primary" data-act="inv-copy">コピー</button>
    </div>
  </div></div>`;
  root.onclick = (e) => {
    const act = e.target.dataset.act;
    if (act === 'modal-close' || e.target.classList.contains('overlay')) { root.innerHTML = ''; root.onclick = null; return; }
    if (act === 'inv-copy') {
      const ta = $('#inv-code'); ta.select();
      navigator.clipboard.writeText(ta.value).then(() => toast('招待コードをコピーしました'), () => {
        try { document.execCommand('copy'); toast('招待コードをコピーしました'); } catch (_) { toast('手動でコピーしてください'); }
      });
    }
  };
}

/* ---------- 設定 ---------- */
function renderSettings() {
  const s = state.settings;
  $('#tab-settings').innerHTML = `
    <h1>設定</h1>
    <div class="page-sub">自動提出も、手動チェックも。好みの提出レベルを選択できます。</div>
    ${(() => {
      const u = state.update || {};
      const st = { checking: '更新を確認中…', latest: '最新版です', downloading: `v${esc(u.version || '')} をダウンロード中…`,
        downloaded: `v${esc(u.version || '')} の準備ができました(PCを使っていない時に自動で更新します)`, error: '更新の確認に失敗しました(次回自動で再試行)', idle: '自動アップデート: 有効' }[u.status || 'idle'];
      return `<div class="card"><div class="row"><div class="grow"><b>バージョン v${esc(state.appVersion || '')}</b> <span class="muted">${st}</span></div>
        ${u.status === 'downloaded' ? '<button class="btn sm primary" data-act="update-install">今すぐ更新して再起動</button>' : ''}</div></div>`;
    })()}
    <div class="card">
      <h2>提出モード</h2>
      <div class="mode-grid">
        ${MODES.map(m => `
          <div class="mode-card ${s.submitMode === m.id ? 'selected' : ''}" data-act="mode" data-id="${m.id}">
            ${m.pop ? `<span class="pop">${m.pop}</span>` : ''}
            <h3>${m.name}</h3><p>${m.desc}</p>
          </div>`).join('')}
      </div>
      <h3 class="mt16" style="font-size:14px">自動提出の前に確認する日</h3>
      <div class="row mt8">
        <div class="toggle ${s.reviewHolidays !== false ? 'on' : ''}" data-act="review-holiday"></div>
        <span class="grow">休日・祝日に働いた日は、自分で確認してから提出する<span class="muted">(オフにすると提出モードどおり自動提出)</span></span>
      </div>
      <div class="row mt8">
        <span class="grow">長時間の日は、自分で確認してから提出する</span>
        <select id="review-long" style="width:180px;margin:0">
          ${[[720, '実働12時間以上'], [840, '実働14時間以上'], [0, '確認しない(自動提出)']].map(([v, l]) =>
            `<option value="${v}" ${(s.reviewLongMin === 0 ? 0 : (s.reviewLongMin || 720)) === v ? 'selected' : ''}>${l}</option>`).join('')}
        </select>
      </div>
      <p class="muted mt8">自動提出しても、管理者ビュー・レコル向けCSVには「休日」「長時間」の印・メモが残ります。</p>
    </div>
    <div class="card">
      <h2>検知パラメータ</h2>
      <div class="field-row">
        <label class="field">無操作とみなす秒数<input type="number" value="${s.idleThresholdSec}" disabled></label>
        <label class="field">休憩とみなす空白(分)<input type="number" value="${s.breakThresholdMin}" disabled></label>
        <label class="field">日付の切替時刻(時)<input type="number" value="${s.dayStartHour}" disabled></label>
      </div>
      <div class="muted">🔒 検知パラメータは会社ポリシーで固定されています(変更は総管理者のみ: 管理者ビュー →「会社ポリシー」)。</div>
      <div class="field-row">
        <label class="field">表示名<input type="text" id="st-name" value="${esc(s.userName)}"></label>
        <label class="field">レコル用ユーザID(社員番号など・空ならCSVのユーザID欄は空欄)<input type="text" id="st-recoru" value="${esc(s.recoruUserId || '')}" placeholder="例: 1001"></label>
      </div>
      <div class="row">
        <div class="toggle ${s.autoLaunch ? 'on' : ''}" data-act="autolaunch"></div>
        <span>ログイン時に自動起動(打刻を意識しないために推奨)</span>
      </div>
      <button class="btn primary mt16" data-act="save-settings">保存</button>
    </div>
    <div class="card">
      <h2>通知・収益性</h2>
      <div class="row">
        <div class="toggle ${s.notifications !== false ? 'on' : ''}" data-act="notif-toggle"></div>
        <span>デスクトップ通知(勤怠確定・未提出リマインド・承認/差し戻し・予算アラート)</span>
      </div>
      <div class="field-row mt8">
        <label class="field">原価単価(円/時) ― ダッシュボードの粗利計算に使用
          <input type="number" id="st-rate" value="${s.hourlyRate || 5000}" min="0" step="100"></label>
      </div>
    </div>
    <div class="card">
      <h2>会議・移動の扱い</h2>
      <div class="row">
        <div class="toggle ${s.detectMeetings !== false ? 'on' : ''}" data-act="meeting-toggle"></div>
        <div class="grow"><b>オンライン会議を記録する</b>
          <div class="muted">Teams / Zoom / Google Meet 等が前面にある時間、またはカレンダーの会議予定を「会議」として集計します(タイトル判定を使うため、精度重視ならウィンドウタイトル判定もオンに)。</div></div>
      </div>
      <div class="row mt8">
        <div class="toggle ${s.travelAsWork !== false ? 'on' : ''}" data-act="travel-toggle"></div>
        <div class="grow"><b>移動・外出を稼働として計上する</b>
          <div class="muted">カレンダーに「移動」「外出」「直行」「直帰」「出張」を含む予定を入れると、その時間を稼働に含めます(打ち合わせのための移動時間)。「通院」「私用」「中抜け」は対象外のままです。休憩の微調整は「今日の勤務 → 修正する」で行えます。</div></div>
      </div>
    </div>
    ${teamCardHTML()}

    ${recoruSettingsCardHTML()}
    ${sheetsCardHTML(s)}
    ${projSheetCardHTML()}
    <div class="card">
      <h2>データ連携</h2>
      <p class="muted">カレンダーの予定(.ics)をかけ合わせると、会議中の無操作を稼働として、移動予定を対象外として推定できます。</p>
      <div class="row mt8">
        <button class="btn" data-act="import-ics">カレンダー(.ics)をインポート</button>
        <button class="btn ghost" data-act="reseed">管理者ビューのデモデータを再生成</button>
      </div>
    </div>
    <div class="card">
      <h2>データ・プライバシー</h2>
      <p class="muted">取得された稼働サンプルはメモリ上で推論に一時利用され、ディスクに残さず即時に削除されます。
      アプリ名・ウィンドウタイトル・入力内容は一切収集しません。保存されるのは「何時から何時まで働いたか」という結果だけで、
      管理者を含め他の人が生ログを閲覧することはできません。</p>
    </div>`;
}

/* ---------- Googleスプレッドシート書き出し ---------- */
function sheetsCardHTML(s) {
  const cfg = state.sheetsConfig || { url: s.sheetsUrl, token: s.sheetsToken, autoExport: !!s.autoExportSheets, shared: false, by: '' };
  const editing = !cfg.shared || sheetsEditing;
  const url = cfg.shared ? cfg.url : (s.sheetsUrl || '');
  const token = cfg.shared ? cfg.token : (s.sheetsToken || '');
  const shareBtn = state.syncReady
    ? `<button class="btn primary" data-act="sheets-share">${cfg.shared ? 'チーム設定を更新' : 'チームで共有'}</button>`
    : '';
  return `<div class="card">
      <h2>Googleスプレッドシートへ書き出し</h2>
      <p class="muted">勤怠履歴と工数を、共有ドライブ上の1つのスプレッドシートに月ごとに書き出します。
      各メンバーは<b>自分の分だけ</b>を個人タブ(履歴_2026-09_山田 / 工数_2026-09_山田)に書き込み、
      チーム全員分のタブ(履歴_2026-09 / 工数_2026-09)はスプレッドシート側で自動的にまとめ直します。</p>
      ${cfg.shared ? `<div class="rule-item mt8"><div class="grow">
          <div><span class="tag work">チーム共有中</span> 書き出し先はチームで共通です${cfg.by ? `(設定: ${esc(cfg.by)})` : ''}</div>
          <div class="meta" style="word-break:break-all">${esc(cfg.url)}</div>
          <div class="meta">毎月自動書き出し: ${cfg.autoExport ? 'オン(前月分を月初に各自のアプリが自動出力)' : 'オフ'}</div>
        </div>
        ${sheetsEditing ? '' : '<button class="btn sm" data-act="sheets-edit">変更</button>'}
      </div>` : ''}
      ${editing ? `
      <div class="field-row mt8">
        <label class="field">連携URL(GASウェブアプリの /exec)<input type="text" id="sh-url" value="${esc(url)}" placeholder="https://script.google.com/macros/s/..../exec"></label>
        <label class="field" style="max-width:200px">合言葉(任意・GASと一致)<input type="text" id="sh-token" value="${esc(token)}" placeholder="任意の文字列"></label>
      </div>
      <div class="row">
        <div class="toggle ${cfg.autoExport ? 'on' : ''}" data-act="sheets-auto" id="sh-auto"></div>
        <span>毎月自動で書き出す(前月分を月初に自動出力)</span>
        <span class="grow"></span>
        ${cfg.shared ? '' : '<button class="btn" data-act="sheets-save">この端末だけに保存</button>'}
        ${shareBtn}
        ${cfg.shared ? '<button class="btn ghost" data-act="sheets-unshare">チーム共有を解除</button>' : ''}
      </div>
      ${state.syncReady ? '' : '<div class="muted mt8">「チームで共有」するには、先に上の「チーム同期」を設定してください。共有すると、メンバー全員のアプリに書き出し先が自動で配られます。</div>'}` : ''}
      <div class="row mt8">
        <span class="muted">今すぐ書き出す月:</span>
        <select id="sh-month" style="width:130px;margin:0">
          <option value="__prev__">先月</option>
          <option value="__this__">今月</option>
        </select>
        <button class="btn primary" data-act="sheets-export" ${cfg.url ? '' : 'disabled'}>今すぐ書き出し(自分の分)</button>
        ${state.adminUnlocked ? `<button class="btn" data-act="sheets-export-team" ${cfg.url ? '' : 'disabled'} title="総管理者のみ。各メンバーの最終同期時点のデータで全員分を書き出します">全員分を書き出し(管理者)</button>` : ''}
        ${s.lastExportMonth ? `<span class="muted">最終自動書き出し: ${esc(s.lastExportMonth)}</span>` : ''}
      </div>
      ${state.gasScript ? `<div class="row mt8">
        <button class="btn" data-act="gas-copy">最新のGASスクリプトをコピー</button>
        <span class="muted">スプレッドシートの「拡張機能」→「Apps Script」に貼り替え、「デプロイを管理」→ 編集 →「新バージョン」でデプロイ(URLは変わりません)</span>
      </div>` : ''}
      <details class="mt8"><summary class="muted" style="cursor:pointer">セットアップ手順(管理者が1回だけ・GASスクリプトを含む)</summary>
        <div class="muted mt8" style="line-height:1.7">
          1. Googleドライブの<b>共有ドライブ</b>に書き出し用フォルダを作り、その中に新しいGoogleスプレッドシートを作成<br>
          2. スプレッドシートのメニュー「拡張機能」→「Apps Script」<br>
          3. エディタの内容を全消しして、下のコードを貼り付け(<code>TOKEN</code>を上の合言葉と同じにする)→ 保存<br>
          4. 右上「デプロイ」→「新しいデプロイ」→ 種類「ウェブアプリ」→ 実行ユーザー「自分」、アクセスできるユーザー「全員」→ デプロイ(初回はGoogleの承認画面で「許可」)<br>
          5. 表示された「ウェブアプリのURL(/exec)」を上の「連携URL」に貼り付け →「毎月自動」をオン →「チームで共有」<br>
          → メンバー全員のアプリに次回同期(最大10分)で自動配布されます。メンバー側の作業は不要です。<br>
          <b>注意:</b> デプロイしたアカウントの権限で書き込まれます。退職・異動で消えない管理者アカウントでのデプロイがおすすめです。
          「全員」が選べない場合は、Google Workspaceの管理者に外部共有の制限を確認してください。
          以前のスクリプトを使っている場合は、貼り替えた後「デプロイを管理」→ 編集 →「新バージョン」で更新してください(URLは変わりません)。<br>
          ${state.gasScript ? '<button class="btn sm mt8" data-act="gas-copy">スクリプトをコピー</button>' : ''}
          <pre style="background:#f5f7f6;border:1px solid var(--line);border-radius:8px;padding:10px;overflow:auto;font-size:11px;white-space:pre-wrap;word-break:break-all">${esc(state.gasScript || '(スクリプトはデスクトップ版の設定画面に表示されます)')}</pre>
        </div>
      </details>
    </div>`;
}
let sheetsEditing = false;

/* ---------- 管理者 ---------- */
/** メンバー勤怠の「案件工数」「実働率(案件工数÷実働)」セル */
function projRateCells(r) {
  const pm = Object.values(r.projectMin || {}).reduce((a, b) => a + (Number(b) || 0), 0);
  const work = Number(r.workMin) || 0;
  if (!r.projectMin) return '<td class="muted">-</td><td class="muted">-</td>';
  const rate = work > 0 ? Math.round(pm / work * 100) : null;
  const color = rate == null ? '' : rate < 50 ? 'var(--red)' : rate < 80 ? '#b7791f' : 'inherit';
  return `<td>${pm >= 1 ? fmtDur(Math.round(pm)) : '<span class="muted">0分</span>'}</td>
    <td title="案件工数 ${fmtDur(Math.round(pm))} ÷ 実働 ${fmtDur(work)}">${rate == null ? '-' : `<b style="color:${color}">${rate}%</b>`}</td>`;
}

function selfRow(dateKey) {
  const day = state.days[dateKey];
  const est = day && (day.submitted || effective(day));
  if (!est || est.start == null) return null;
  return {
    id: 'self', name: state.settings.userName + '(あなた)', dept: '—',
    start: est.start, end: est.end, workMin: est.workMin, breakMin: est.breakMin,
    confidence: day.estimation ? day.estimation.confidence : 'LOW',
    status: day.status === 'recording' ? 'pending' : day.status,
    discrepancyMin: 0, auto: day.submitted ? day.submitted.auto : false,
    projectMin: day.projectMin || {}
  };
}

/** 総管理者: キーワード整理(複数の案件に混ざったキーワード) */
function keywordCleanupHTML() {
  const list = state.keywordDuplicates || [];
  const projOpts = (sel) => `<option value="">(付け直さない)</option>` + (state.projects || [])
    .filter(p => p.active !== false && (p.status || 'active') === 'active')
    .sort((a, b) => String(a.code).localeCompare(String(b.code)))
    .map(p => `<option value="${esc(p.id)}" ${p.id === sel ? 'selected' : ''}>${esc(p.code)} ${esc(p.name)}</option>`).join('');
  return `<div class="card"><div class="row"><h2 class="grow">キーワード整理</h2>
      ${list.length ? `<span class="chip LOW">重複 ${list.length}語</span>` : '<span class="chip STABLE">重複なし</span>'}</div>
    <p class="muted">同じキーワードが複数の案件に付いていると、最初に一致した案件に工数が入り、チーム全員の記録がずれます。
    ✓の付いた案件にだけキーワードを残します(初期値は自動の整理案)。「付け直し先」を選ぶと、その案件にキーワードを付けます。反映すると全員に配られます。</p>
    ${list.length ? `<div class="table-wrap"><table class="mt8"><thead><tr><th>キーワード</th><th>残す案件(✓)</th><th>付け直し先</th><th>整理案の理由</th></tr></thead><tbody>
      ${list.map((d, i) => `<tr data-kw="${i}"><td class="nowrap"><b>${esc(d.keyword)}</b></td>
        <td>${d.projects.map(p => `<label style="display:inline-flex;gap:4px;margin-right:10px;white-space:nowrap"><input type="checkbox" class="kw-keep" value="${esc(p.id)}" ${d.keep.includes(p.id) ? 'checked' : ''}>${esc(p.code)}${p.review ? '<span class="muted">*</span>' : ''}</label>`).join('')}</td>
        <td><select class="kw-add" style="min-width:160px;margin:0">${projOpts('')}</select></td>
        <td class="muted" style="font-size:12px">${esc(d.reason)}</td></tr>`).join('')}
    </tbody></table></div>
    <div class="muted mt8">* = 以前ID重複があった案件(混入元の可能性)</div>
    <button class="btn primary mt8" data-act="kw-apply">この内容で整理して全員に反映</button>` : '<div class="muted">複数の案件に付いているキーワードはありません。</div>'}
  </div>`;
}

/** 総管理者: 工数の付け替え指示 */
function reassignCardHTML() {
  const ra = state.reassign || { orders: [], done: {} };
  const myId = (state.settings.sync && state.settings.sync.memberId) || 'self';
  const members = [{ id: myId, name: state.settings.userName + '(あなた)' },
    ...((state.remoteTeam && state.remoteTeam.members) || []).filter(m => m.id !== myId).map(m => ({ id: m.id, name: m.name }))];
  const f = renderAdmin.ra = renderAdmin.ra || { memberId: myId, from: '2026-07-01', to: state.todayKey, fromPid: '', toPid: '' };
  const projs = (state.projects || []).slice().sort((a, b) => String(a.code).localeCompare(String(b.code)));
  const pOpts = (sel, extra) => extra + projs.map(p => `<option value="${esc(p.id)}" ${p.id === sel ? 'selected' : ''}>${esc(p.code)} ${esc(p.name)}</option>`).join('');
  const byId = Object.fromEntries(projs.map(p => [p.id, p]));
  const lbl = (pid) => pid ? `${esc((byId[pid] || {}).code || pid)} ${esc((byId[pid] || {}).name || '')}` : '<span class="muted">工数から外す</span>';
  const memName = (id) => (members.find(m => m.id === id) || {}).name || id;
  return `<div class="card"><h2>工数の付け替え</h2>
    <p class="muted">誤った案件に記録された工数を、正しい案件へ移します(例: T724 → F709)。工数の元データは各メンバーのPCにあるため、
    指示は同期で本人のアプリに届き、<b>本人のアプリが自動で反映</b>します(本人の操作は不要。古い版のアプリは更新後に反映)。勤怠時間は変わりません。</p>
    <div class="field-row mt8">
      <label class="field">メンバー<select id="ra-member">${members.map(m => `<option value="${esc(m.id)}" ${m.id === f.memberId ? 'selected' : ''}>${esc(m.name)}</option>`).join('')}</select></label>
      <label class="field">期間 開始<input type="date" id="ra-from" value="${esc(f.from)}"></label>
      <label class="field">期間 終了<input type="date" id="ra-to" value="${esc(f.to)}"></label>
    </div>
    <div class="field-row">
      <label class="field">元の案件(誤り)<select id="ra-fromPid">${pOpts(f.fromPid, '<option value="">選択してください</option>')}</select></label>
      <label class="field">付け替え先(正しい案件)<select id="ra-toPid">${pOpts(f.toPid, '<option value="">工数から外す(どの案件か不明)</option>')}</select></label>
    </div>
    <div class="row">
      <button class="btn" data-act="ra-preview">対象を確認</button>
      ${f.preview ? `<span class="muted">対象: <b>${fmtDur(f.preview.min)}</b>(${f.preview.days}日)${f.preview.local ? '' : '・同期データ(先月1日以降)からの見込み。それより前の分も本人のPCで反映されます'}</span>` : ''}
      <span class="grow"></span>
      <button class="btn primary" data-act="ra-create">付け替えを指示する</button>
    </div>
    ${(ra.orders || []).length ? `<div class="table-wrap"><table class="mt16"><thead><tr><th>メンバー</th><th>元 → 先</th><th>期間</th><th>状況</th><th></th></tr></thead><tbody>
      ${ra.orders.slice().reverse().map(o => { const d = (ra.done[o.memberId] || {})[o.id];
        return `<tr><td>${esc(o.memberName || memName(o.memberId))}</td><td>${lbl(o.fromPid)} → ${lbl(o.toPid)}</td>
        <td class="nowrap">${esc(o.from)}〜${esc(o.to)}</td>
        <td>${d ? `<span class="chip STABLE">反映済み ${fmtDur(d.min)}</span>` : '<span class="chip UNSURE">未反映(本人のアプリの同期待ち)</span>'}</td>
        <td><button class="btn sm ghost" data-act="ra-delete" data-id="${esc(o.id)}" title="指示を消します(反映済みの付け替えは元に戻りません)">削除</button></td></tr>`; }).join('')}
    </tbody></table></div>` : ''}
  </div>`;
}

/** 管理者: メンバーのアプリのバージョン(古い版の人を見つける) */
function memberVersionsHTML() {
  const myId = (state.settings.sync && state.settings.sync.memberId) || '';
  const members = ((state.remoteTeam && state.remoteTeam.members) || []).filter(m => m.id !== myId);
  if (!members.length) return '';
  const cmp = (a, b) => {
    const pa = String(a || '0').split('.').map(Number), pb = String(b || '0').split('.').map(Number);
    for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
    return 0;
  };
  // 基準 = 自分と同期メンバーの中で一番新しい版
  // (自分の端末が見つけた新しい版も含める)
  const found = state.update && state.update.version;
  const latest = members.reduce((v, m) => (m.appVersion && cmp(m.appVersion, v) > 0 ? m.appVersion : v), found && cmp(found, state.appVersion) > 0 ? found : (state.appVersion || '0'));
  // この一覧を取得した時刻(スリープ等で同期が止まると古い情報のままになる)
  const pulledAt = (state.remoteTeam && state.remoteTeam.pulledAt) || 0;
  const staleList = pulledAt && Date.now() - pulledAt > 30 * 60 * 1000;
  const hm = (t) => new Date(t).toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  const os = (m) => ({ darwin: 'Mac', win32: 'Windows' }[m.platform] || '') + (m.arch ? `(${m.arch === 'arm64' ? 'Apple シリコン' : m.arch})` : '');
  // 案件記録の設定状況(tracking: 同期で共有。null = 旧版で未送信)
  const trackHTML = (t) => {
    if (!t) return '<span class="muted">不明(旧版)</span>';
    const out = [];
    if (!t.trackWork) out.push('<span class="chip LOW" title="案件タブの「作業を計測」がオフのため、案件の工数が記録されません">計測オフ</span>');
    else {
      if (!t.watchRoots) out.push('<span class="chip UNSURE" title="案件フォルダが登録されていないため、フォルダからの案件判定ができません">フォルダ未登録</span>');
      else if (t.rootsMissing > 0) out.push(`<span class="chip UNSURE" title="登録された案件フォルダのうち${t.rootsMissing}件が見つかりません(Box未接続・パス変更など)">フォルダ未接続</span>`);
      if (t.missingFolders > 0) out.push(`<span class="chip UNSURE" title="${esc('制作担当なのに案件フォルダ(CODE_名称)が監視フォルダ内に無い案件:\n' + (t.missingFolderCodes || []).join(', ') + (t.missingFolders > (t.missingFolderCodes || []).length ? ' ほか' : ''))}">フォルダ未作成 ${t.missingFolders}件</span>`);
      if (!t.titleDetect) out.push('<span class="muted" title="ウィンドウタイトルからの案件判定がオフです">タイトル判定オフ</span>');
      if (!out.length) out.push('<span class="chip STABLE">OK</span>');
    }
    if (t.recoruPost) {
      const rp = t.recoruPost, d = rp.lastOkDay ? rp.lastOkDay.slice(5).replace('-', '/').replace(/^0/, '') : '';
      out.push(rp.punch ? '<div class="muted" style="font-size:11px">レコル: リアルタイム打刻</div>'
        : `<div class="muted" style="font-size:11px">レコル転記: ${rp.enabled ? '有効' : '無効'}${d ? '・最終 ' + esc(d) : ''}</div>`);
    }
    return out.join(' ');
  };
  const fs0 = state.folderStatus || {};
  const selfTracking = { trackWork: !!state.settings.trackWork, titleDetect: state.settings.titleDetect === true, watchRoots: (state.watchRoots || state.settings.watchRoots || []).filter(Boolean).length, rootsMissing: (fs0.missing || []).length,
    ...(fs0.reliable ? { missingFolders: (fs0.allMissingCodes || []).length, missingFolderCodes: (fs0.allMissingCodes || []).slice(0, 20) } : {}),
    ...(state.recoru ? { recoruPost: { enabled: !!state.recoru.enabled, lastOkDay: state.recoru.lastOkDay || '', punch: !!(state.recoru.punch && state.recoru.punch.enabled) } } : {}) };
  const rows = [{ name: state.settings.userName + '(あなた)', appVersion: state.appVersion, versionLabel: 'v' + state.appVersion, updatedAt: Date.now(), platform: state.platform, arch: state.arch, tracking: selfTracking }, ...members]
    .map(m => ({ ...m, old: !m.appVersion || cmp(m.appVersion, latest) < 0 }))
    .sort((a, b) => (b.old - a.old) || String(a.name).localeCompare(String(b.name)));
  const oldN = rows.filter(r => r.old).length;
  return `<div class="card"><div class="row"><h2 class="grow">メンバーのアプリ</h2>
      ${oldN ? `<span class="chip LOW">古い版 ${oldN}人</span>` : '<span class="chip STABLE">全員最新</span>'}</div>
    <div class="muted">最新: v${esc(latest)}。v0.12.6以降は自動で更新されます。「古い版」の人(特にv0.12.6より前)は手動でインストールが必要です。</div>
    ${pulledAt ? `<div class="row mt8"><span class="${staleList ? '' : 'muted'}">${staleList ? '⚠ ' : ''}この一覧は ${esc(hm(pulledAt))} 時点の情報です${staleList ? '(このPCの同期が止まっていました。最新の状態を見るには「今すぐ同期」を押してください)' : ''}</span>
      <span class="grow"></span><button class="btn sm" data-act="sync-now">今すぐ同期</button></div>` : ''}
    <div class="table-wrap"><table class="mt8"><thead><tr><th>メンバー</th><th>バージョン</th><th>PC</th><th>最終同期</th><th></th><th>計測</th></tr></thead>
    <tbody>${rows.map(r => `<tr><td>${esc(r.name)}</td><td><b>${esc(r.versionLabel || '-')}</b>${r.appVersion ? '' : ' <span class="muted">(推定)</span>'}</td>
      <td>${esc(os(r) || '-')}</td><td>${r.updatedAt ? esc(hm(r.updatedAt)) : '-'}${r.updatedAt && pulledAt - r.updatedAt > 12 * 60 * 60 * 1000 ? '<div class="muted" style="font-size:11px" title="アプリが動いていないため、更新も届いていません">半日以上同期なし(PC未起動?)</div>' : ''}</td>
      <td>${r.old ? '<span class="chip LOW">古い版</span>' : '<span class="chip STABLE">最新</span>'}</td>
      <td>${trackHTML(r.tracking)}</td></tr>`).join('')}</tbody></table></div>
    <div class="muted mt8">計測: 案件の工数を記録する設定の状況です。「計測オフ」「フォルダ未登録」の人は、勤怠はあっても案件の工数が空になります。「フォルダ未作成」は制作担当の案件のフォルダが本人の監視フォルダ内に無い件数です(本人の「今日の勤務」に対処ボタンが出ています)。</div></div>`;
}

/** 管理者: メンバー別の今月の残業(同期サマリーから試算) */
function teamOvertimeHTML(roster) {
  if (!state.overtime) return '';
  const limit = state.overtime.limitMin, ym = state.overtime.ym;
  const rows = roster.map(m => {
    let ot = 0, hol = 0;
    for (const [k, d] of Object.entries(m.days || {})) {
      if (k.slice(0, 7) !== ym) continue;
      const e = d.submitted || d.correction || d.estimation || d;
      if (!e || e.start == null) continue;
      const wd = new Date(k + 'T00:00').getDay();
      const holiday = (state.holidays || []).includes(k);
      if (wd === 0) hol += e.workMin || 0;
      else if (wd === 6 || holiday) ot += e.workMin || 0;
      else ot += Math.max(0, (e.workMin || 0) - 480);
    }
    return { name: m.name, ot, hol };
  }).sort((a, b) => b.ot - a.ot);
  const lv = (m) => m >= limit ? '<span class="chip LOW">超過</span>' : m >= limit * 0.8 ? '<span class="chip UNSURE">80%以上</span>' : '';
  return `<div class="card"><h2>今月の残業(みなし ${fmtDur(limit)})</h2>
    <table><thead><tr><th>メンバー</th><th>残業</th><th>休日労働(日曜)</th><th></th><th></th></tr></thead>
    <tbody>${rows.map(r => `<tr><td>${esc(r.name)}</td><td><b>${fmtDur(r.ot)}</b></td><td>${fmtDur(r.hol)}</td><td>${lv(r.ot)}</td>
      <td><button class="btn sm ghost" data-act="admin-member" data-name="${esc(r.name)}">詳細</button></td></tr>`).join('')}</tbody></table>
    <div class="muted mt8">PC稼働からの推定値です。各メンバーが最新版に更新すると推定の不具合修正が反映されます。</div></div>`;
}

/** 総管理者モードのロック画面 */
function adminLockHTML() {
  if (!state.adminConfigured) {
    return `<h1>管理者ビュー</h1>
      <div class="card" style="max-width:520px">
        <h2>🔐 総管理者パスワードの設定</h2>
        <p class="muted">管理者ビュー(各スタッフの勤怠詳細・承認・会社ポリシー)はパスワードで保護されます。
        まだ設定されていないため、<b>最初に設定した人が総管理者</b>になります。チーム同期中はチーム全体に適用されます。</p>
        <label class="field">新しいパスワード(8文字以上)<input type="password" id="adm-pw1" autocomplete="new-password"></label>
        <label class="field">もう一度<input type="password" id="adm-pw2" autocomplete="new-password"></label>
        <button class="btn primary mt8" data-act="admin-setup">設定してロック解除</button>
      </div>`;
  }
  return `<h1>管理者ビュー</h1>
    <div class="card" style="max-width:520px">
      <h2>🔒 総管理者モード</h2>
      <p class="muted">各スタッフの勤怠詳細の閲覧、承認・差し戻し、会社ポリシーの変更には総管理者パスワードが必要です。30分操作がないと自動でロックされます。</p>
      <label class="field">パスワード<input type="password" id="adm-pw" autocomplete="current-password"></label>
      <button class="btn primary mt8" data-act="admin-unlock">ロック解除</button>
    </div>`;
}

/** 総管理者: スタッフ別の勤怠詳細(月) */
function memberDetailHTML(roster) {
  const name = renderAdmin.member;
  if (!name) return '';
  const m = roster.find(r => r.name === name);
  if (!m) return '';
  const ym = (state.overtime && state.overtime.ym) || state.todayKey.slice(0, 7);
  const keys = Object.keys(m.days || {}).filter(k => k.slice(0, 7) === ym).sort();
  // 案件の工数チップ(コード+時間、名前はツールチップ)
  const projChip = (pid, min) => {
    const p = (state.projects || []).find(x => x.id === pid);
    return `<span class="tag" title="${esc(projName(pid))}">${esc(p ? p.code : '削除済み')} ${fmtDur(min)}</span>`;
  };
  const sortedProj = (pm) => Object.entries(pm || {}).map(([pid, min]) => [pid, Math.round(min)])
    .filter(([, min]) => min >= 1).sort((a, b) => b[1] - a[1]);
  const monthPm = {};
  let gapDays = 0;
  const rows = keys.map(k => {
    const d = m.days[k];
    const e = d.submitted || d.correction || d.estimation || d;
    if (!e || e.start == null) return '';
    const delta = d.corrDeltaMin != null ? d.corrDeltaMin : (d.submitted && d.submitted.corrDeltaMin) || 0;
    const needs = (d.needsApproval || (d.submitted && d.submitted.needsApproval)) && d.status !== 'approved';
    const noEv = Math.round(d.noEvidenceMin || 0);
    const wd = new Date(k + 'T00:00').getDay(), hol = (state.holidays || []).includes(k);
    const ot = wd === 0 ? 0 : (wd === 6 || hol) ? (e.workMin || 0) : Math.max(0, (e.workMin || 0) - 480);
    for (const [pid, min] of Object.entries(d.projectMin || {})) monthPm[pid] = (monthPm[pid] || 0) + (Number(min) || 0);
    // その日の案件(1分以上すべて。5件を超える分は「ほかN件」にまとめてツールチップで一覧)
    const dayProj = sortedProj(d.projectMin);
    const projTotal = Object.values(d.projectMin || {}).reduce((a, b) => a + (Number(b) || 0), 0);
    const gap = (e.workMin || 0) > 60 && projTotal < 1;
    if (gap) gapDays++;
    const shown = dayProj.length > 5 ? dayProj.slice(0, 4) : dayProj;
    const rest = dayProj.slice(shown.length);
    const top = gap
      ? '<span class="chip UNSURE" title="実働があるのに案件の工数が記録されていません。本人のアプリで案件の計測がオフ・フォルダ未登録などの可能性があります(表示の不具合ではありません)">工数未計測</span>'
      : shown.map(([pid, min]) => projChip(pid, min)).join(' ') +
        (rest.length ? ` <span class="tag" title="${esc(rest.map(([pid, min]) => `${projName(pid)} ${fmtDur(min)}`).join('\n'))}">ほか${rest.length}件</span>` : '');
    return `<tr><td>${fmtDate(k)}${wd === 0 || wd === 6 || hol ? ' <span class="tag">休日</span>' : ''}</td>
      <td>${fmtTime(e.start)}</td><td>${fmtTime(e.end)}</td><td>${fmtDur(e.breakMin)}</td><td><b>${fmtDur(e.workMin)}</b></td>
      <td>${ot ? fmtDur(ot) : '-'}</td><td>${d.privateMin ? fmtDur(Math.round(d.privateMin)) : '-'}</td>
      <td><span class="chip status-${esc(d.status || '')}">${STATUS[d.status] || d.status || ''}</span>
        ${delta ? ` <span class="tag" title="PCログの推定からの差">修正${delta > 0 ? '+' : '-'}${fmtDur(Math.abs(delta))}</span>` : ''}
        ${noEv ? ` <span class="chip UNSURE" title="勤務時間内で、仕事用アプリ・案件・会議などの証拠がない操作が60分以上続いた時間">証拠なし ${fmtDur(noEv)}</span>` : ''}
        ${needs ? ` <button class="btn sm primary" data-act="approve" data-id="${esc(m.id || 'self')}" data-key="${esc(k)}">修正を承認</button>` : ''}</td>
      <td class="muted" style="font-size:12px">${top || '-'}</td></tr>`;
  }).join('');
  const monthProj = sortedProj(monthPm);
  const monthProjTotal = monthProj.reduce((a, [, min]) => a + min, 0);
  return `<div class="card"><div class="row"><h2 class="grow">${esc(name)} の勤怠詳細(${esc(ym)})</h2>
      <button class="btn sm ghost" data-act="admin-member" data-name="">閉じる</button></div>
    <div class="mt8"><b>今月の案件別工数</b>(${monthProj.length}案件 ・ 計 ${fmtDur(monthProjTotal)}):
      ${monthProj.length ? monthProj.map(([pid, min]) => projChip(pid, min)).join(' ') : '<span class="muted">なし</span>'}
      ${gapDays ? ` <span class="chip UNSURE" title="実働1時間超で案件の工数が1分未満の日">工数未計測 ${gapDays}日</span>` : ''}</div>
    ${(() => {
      // 制作担当なのに案件フォルダが無い案件(同期の tracking から。自分は端末の状態)
      const fsSelf = state.folderStatus || {};
      const t = m.id === 'self' ? (fsSelf.reliable ? { missingFolders: (fsSelf.allMissingCodes || []).length, missingFolderCodes: fsSelf.allMissingCodes || [] } : null)
        : (((state.remoteTeam && state.remoteTeam.members) || []).find(x => x.id === m.id) || {}).tracking;
      if (!t || !(t.missingFolders > 0)) return '';
      const codes = (t.missingFolderCodes || []).slice(0, 20);
      return `<div class="mt8"><span class="chip UNSURE">フォルダ未作成 ${t.missingFolders}件</span> <span class="muted">制作担当なのに案件フォルダが監視フォルダ内に無い案件:</span> ${codes.map(c => { const p = (state.projects || []).find(x => String(x.code).toUpperCase() === String(c).toUpperCase()); return `<span class="tag" title="${esc(p ? projName(p.id) : c)}">${esc(c)}</span>`; }).join(' ')}${t.missingFolders > codes.length ? ` <span class="muted">ほか${t.missingFolders - codes.length}件</span>` : ''}</div>`;
    })()}
    <div class="table-wrap"><table class="mt8"><thead><tr><th>日付</th><th>始業</th><th>終業</th><th>休憩</th><th>実働</th><th>残業</th><th>私用除外</th><th>状態</th><th>案件</th></tr></thead>
    <tbody>${rows || '<tr><td colspan="9" class="muted">記録がありません</td></tr>'}</tbody></table></div>
    <div class="mt8"><b>稼働扱いのマイルール</b>: ${(() => {
      const rules = m.id === 'self' ? (state.rules || []).filter(r => r.enabled !== false && r.treatAs === 'work') : (m.workRules || []);
      const hm = (x) => `${String(Math.floor(x / 60)).padStart(2, '0')}:${String(x % 60).padStart(2, '0')}`;
      return rules.length ? rules.map(r => `<span class="tag">${esc(r.label)} ${hm(r.fromMin)}〜${hm(r.toMin)}${r.weekday != null ? '(' + '日月火水木金土'[r.weekday] + ')' : ''}</span>`).join(' ') : '<span class="muted">なし</span>';
    })()} <span class="muted">(30分以内のみ有効)</span></div>
    <div class="muted mt8">他のメンバーは同期されたデータ(先月1日以降)を表示します。「修正+」はPCログの推定から本人が増やした時間で、30分以上は承認されるまで推定値で集計します。</div></div>`;
}

/** 総管理者: 会社ポリシー(検知パラメータ・勤務時間帯・アプリ一覧・パスワード変更) */
function policyCardHTML() {
  const p = state.policy || { params: {} };
  const hm = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  return `<div class="card">
    <h2>会社ポリシー(総管理者のみ変更可・チーム全員に適用)</h2>
    ${p.updatedBy ? `<div class="muted">最終更新: ${esc(p.updatedBy)} ${p.updatedAt ? new Date(p.updatedAt).toLocaleString('ja-JP') : ''}</div>` : ''}
    <div class="field-row mt8">
      <label class="field">無操作とみなす秒数<input type="number" id="pol-idle" value="${p.params.idleThresholdSec}" min="30" max="600"></label>
      <label class="field">休憩とみなす空白(分)<input type="number" id="pol-break" value="${p.params.breakThresholdMin}" min="5" max="120"></label>
      <label class="field">日付の切替時刻(時)<input type="number" id="pol-daystart" value="${p.params.dayStartHour}" min="0" max="12"></label>
      <label class="field">継続計上する時間(分)<input type="number" id="pol-sticky" value="${p.params.folderStickyMin || 30}" min="1" max="240" title="案件フォルダのファイルを保存してから、この時間は同じ案件の作業として計上します"></label>
    </div>
    <div class="field-row">
      <label class="field">勤務時間帯 開始<input type="time" id="pol-ws" value="${hm(p.workStartMin)}"></label>
      <label class="field">勤務時間帯 終了<input type="time" id="pol-we" value="${hm(p.workEndMin)}"></label>
    </div>
    <div class="muted">平日のこの時間帯は従来どおり記録します。時間外と土日祝は、下の「仕事用アプリ」・案件フォルダ・会議など<b>仕事の証拠がある時間だけ</b>記録します。</div>
    <div class="field-row mt8">
      <label class="field">仕事用アプリ(1行に1つ。アプリ名・タブタイトルに含まれる語)<textarea id="pol-work" rows="8" style="width:100%">${esc((p.workApps || []).join('\n'))}</textarea></label>
      <label class="field">私用アプリ・サイト(1行に1つ。勤務時間内でも記録しない)<textarea id="pol-private" rows="8" style="width:100%">${esc((p.privateApps || []).join('\n'))}</textarea></label>
    </div>
    <div class="muted">5文字以下の語(Code, Word など)はアプリ名だけに一致します。YouTube・SNSは業務で使うことも多いため初期値に入れていません。</div>
    <button class="btn primary mt8" data-act="policy-save">ポリシーを保存して全員に適用</button>
    <details class="mt16"><summary class="muted" style="cursor:pointer">総管理者パスワードを変更</summary>
      <div class="field-row mt8">
        <label class="field">現在のパスワード<input type="password" id="adm-old"></label>
        <label class="field">新しいパスワード(8文字以上)<input type="password" id="adm-new"></label>
      </div>
      <button class="btn mt8" data-act="admin-change">変更</button>
    </details>
  </div>`;
}

['input', 'change'].forEach(ev => document.addEventListener(ev, (e) => {
  if (e.target.closest && e.target.closest('#tab-admin') && /^(INPUT|SELECT|TEXTAREA)$/.test(e.target.tagName)) renderAdmin.dirty = true;
}, true));

/** 管理者ビュー: 工数調整済み(全員分)のCSVダウンロード */
function adjustedCsvCardHTML() {
  const cfg = state.sheetsConfig || {};
  const p = new Date(); p.setDate(1); p.setMonth(p.getMonth() - 1);
  const ym = adjustedCsvCardHTML.month || `${p.getFullYear()}-${String(p.getMonth() + 1).padStart(2, '0')}`;
  return `<div class="card">
    <div class="row" style="flex-wrap:wrap;gap:8px"><h2 class="grow">工数調整済みCSV(全員分)</h2>
      <input type="month" id="adj-month" value="${ym}" style="width:170px;margin:0">
      <select id="adj-kind" style="width:auto;margin:0">
        <option value="detail" ${adjustedCsvCardHTML.kind === 'daily' ? '' : 'selected'}>内訳(ユーザ×案件の月合計)</option>
        <option value="daily" ${adjustedCsvCardHTML.kind === 'daily' ? 'selected' : ''}>日別(1日×1人×1案件)</option>
      </select>
      <label style="display:flex;gap:6px;align-items:center;margin:0"><input type="checkbox" id="adj-refresh" checked>最新データで作り直す</label>
      <button class="btn primary" data-act="adj-csv" ${cfg.url ? '' : 'disabled'}>CSVをダウンロード</button></div>
    <p class="muted mt8">内訳: スプレッドシートの「工数調整内訳_${esc(ym)}」(ユーザ・案件コード・案件名・実測(分)・按分(分)・合計(分)・合計(h)・按分の根拠)<br>
    日別: 「工数調整_${esc(ym)}」(年月日・ユーザ・案件コード・案件名・楽楽販売の案件ID・合計(h))<br>をCSVで保存します。
    「最新データで作り直す」がオンなら、全員分を書き出し → 工数調整を実行 → ダウンロード の順に行います(1〜2分かかることがあります)。${cfg.url ? '' : '<br>※ スプレッドシート連携(書き出し先)が未設定です。'}</p>
  </div>`;
}

function renderAdmin() {
  renderAdmin.dirty = false;
  if (!state.adminUnlocked) { $('#tab-admin').innerHTML = adminLockHTML(); return; }
  const team = state.team || { members: [] };
  const sel = renderAdmin.date || (() => {
    const d = new Date(Date.now() - 86400000);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  })();
  renderAdmin.date = sel;

  // 同期メンバーがいれば実データを優先、いなければデモデータ
  const myId = (state.settings.sync && state.settings.sync.memberId) || '';
  const remote = state.remoteTeam && state.remoteTeam.members && state.remoteTeam.members.length
    ? state.remoteTeam.members.filter(m => m.id !== myId) : null;
  const roster = remote
    ? remote.map(m => ({ id: m.id, name: m.name, dept: '同期', days: m.days }))
    : team.members;

  const rows = [];
  const self = selfRow(sel);
  if (self) rows.push(self);
  for (const m of roster) {
    const d = m.days[sel];
    rows.push(d ? { id: m.id, name: m.name, dept: m.dept, ...d } : { id: m.id, name: m.name, dept: m.dept, start: null });
  }
  const submitted = rows.filter(r => r.status === 'submitted' || r.status === 'approved').length;
  const pendingN = rows.filter(r => r.start != null && r.status === 'pending').length;
  const waiting = rows.filter(r => r.status === 'submitted').length;

  // 乖離アラート(全期間)。同期時は実データのみ(デモの擬似乖離は出さない)
  const alerts = [];
  const alertSrc = remote ? remote : (state.settings.sync && state.settings.sync.enabled ? [] : team.members);
  for (const m of alertSrc)
    for (const [k, d] of Object.entries(m.days || {}))
      if (d.discrepancyMin > 30) alerts.push({ name: m.name, key: k, min: d.discrepancyMin });
  alerts.sort((a, b) => b.key.localeCompare(a.key));

  $('#tab-admin').innerHTML = `
    <div class="row"><h1 class="grow">管理者ビュー</h1>
      <span class="tag work">総管理者モード(${fmtTime(state.adminUntil)}まで)</span>
      <button class="btn sm ghost" data-act="admin-lock">ロック</button></div>
    <div class="page-sub">催促も、言い訳も、いらない毎日へ。月末の乖離チェック業務を大幅に削減します。</div>
    <div class="kpis">
      <div class="kpi"><div class="num">${submitted}/${rows.length}</div><div class="lbl">提出済み(${fmtDate(sel)})</div></div>
      <div class="kpi"><div class="num">${pendingN}</div><div class="lbl">未提出</div></div>
      <div class="kpi"><div class="num">${waiting}</div><div class="lbl">承認待ち</div></div>
      <div class="kpi"><div class="num" style="color:${alerts.length ? 'var(--red)' : 'inherit'}">${alerts.length}</div><div class="lbl">乖離アラート(30分超)</div></div>
    </div>
    ${memberVersionsHTML()}
    ${adjustedCsvCardHTML()}
    ${teamOvertimeHTML([{ name: state.settings.userName + '(あなた)', days: state.days }, ...roster])}
    ${memberDetailHTML([{ id: 'self', name: state.settings.userName + '(あなた)', days: state.days }, ...roster.map(r => ({ ...r, workRules: ((state.remoteTeam && state.remoteTeam.members) || []).find(x => x.id === r.id)?.workRules || [] }))])}
    <div class="card">
      <div class="row"><h2 class="grow">メンバー勤怠</h2>
        <input type="date" id="adm-date" value="${sel}" style="width:170px;margin:0"></div>
      <table class="mt8">
        <thead><tr><th>メンバー</th><th>部署</th><th>始業</th><th>終業</th><th>休憩</th><th>実働</th><th title="その日に案件へ記録された工数の合計">案件工数</th><th title="案件工数 ÷ 実働">実働率</th><th>信頼度</th><th>状態</th><th></th></tr></thead>
        <tbody>${rows.map(r => r.start == null ? `
          <tr class="member-row"><td>${esc(r.name)}</td><td>${esc(r.dept)}</td>
          <td colspan="8" class="muted">記録なし(休暇・休日)</td><td></td></tr>` : `
          <tr class="member-row"><td>${esc(r.name)}</td><td>${esc(r.dept)}</td>
          <td>${fmtTime(r.start)}</td><td>${fmtTime(r.end)}</td><td>${fmtDur(r.breakMin)}</td><td><b>${fmtDur(r.workMin)}</b>
            ${r.discrepancyMin > 30 ? `<div class="disc-warn">⚠ ログ乖離 ${r.discrepancyMin}分</div>` : ''}</td>
          ${projRateCells(r)}
          <td><span class="chip ${esc(r.confidence)}">${CONF[r.confidence] || '-'}</span></td>
          <td><span class="chip status-${esc(r.status)}">${STATUS[r.status] || r.status}</span>${r.auto ? '<span class="tag">自動</span>' : ''}</td>
          <td>${r.status === 'submitted' ? `
            <button class="btn sm primary" data-act="approve" data-id="${esc(r.id)}" data-key="${sel}">承認</button>
            <button class="btn sm danger" data-act="reject" data-id="${esc(r.id)}" data-key="${sel}">差し戻し</button>` : ''}</td>
          </tr>`).join('')}</tbody>
      </table>
    </div>
    <div class="card">
      <div class="row"><h2 class="grow">工数レポート ― 誰が・どの案件を・どれだけ(${reportRange().label})</h2>
        <select id="rep-preset" style="width:130px;margin:0">
          <option value="30d" ${reportRange().preset === '30d' ? 'selected' : ''}>直近30日</option>
          <option value="90d" ${reportRange().preset === '90d' ? 'selected' : ''}>直近90日</option>
          <option value="thisMonth" ${reportRange().preset === 'thisMonth' ? 'selected' : ''}>今月</option>
          <option value="lastMonth" ${reportRange().preset === 'lastMonth' ? 'selected' : ''}>先月</option>
          <option value="custom" ${reportRange().preset === 'custom' ? 'selected' : ''}>期間指定</option>
        </select>
        ${reportRange().preset === 'custom' ? `
          <input type="date" id="rep-from" value="${esc(renderAdmin.range.from || '')}" style="width:150px;margin:0">
          <span class="muted">〜</span>
          <input type="date" id="rep-to" value="${esc(renderAdmin.range.to || '')}" style="width:150px;margin:0">` : ''}
        <button class="btn sm" data-act="csv-long">シート用CSV出力</button>
        <button class="btn sm" data-act="csv-export">CSV出力</button></div>
      ${projMatrixHTML()}
    </div>
    <div class="card">
      <div class="row"><h2 class="grow">勤怠エクスポート(レコル取込用)</h2>
        ${recoruRangeHTML()}
        <button class="btn sm primary" data-act="csv-recoru" ${recoruRange().error ? 'disabled' : ''}>レコル向けCSV出力</button></div>
      <p class="muted mt8">出力列: 名前 / ユーザID(設定タブの「レコル用ユーザID」。未設定の人は空欄になり、メモに「ユーザID未設定」が入ります) / 日付 / 勤務区分(出勤・所定休日出勤・法定休日出勤) / 開始 / 終了(翌日は25:30のような24時超え表記) / 休憩時間 / メモ。提出済み・承認済みの勤怠のみ。休日・長時間の日はメモに「要確認」理由が入ります。管理者がレコルの「打刻データCSVインポート」に取り込んでください。</p>
      <p class="muted mt8">※ 通常は各メンバーのアプリが「設定 → レコル連携」でレコルの勤務表に直接転記します(確定・申請はレコルで各自)。転記の状況は上の「メンバーのアプリ」の「レコル転記」欄で確認できます。このCSVは、自動転記を使っていないメンバーの分をまとめて取り込むときや、控えとして使ってください。</p>
    </div>
    <div class="card">
      <h2>乖離アラート一覧</h2>
      ${alerts.length ? `<table><thead><tr><th>日付</th><th>メンバー</th><th>提出とPCログの乖離</th></tr></thead>
        <tbody>${alerts.slice(0, 10).map(a => `<tr><td>${fmtDate(a.key)}</td><td>${esc(a.name)}</td>
        <td class="disc-warn">${a.min}分</td></tr>`).join('')}</tbody></table>`
      : '<div class="muted">乖離はありません。勤怠データに客観的な根拠が紐づいています。</div>'}
    </div>
    ${keywordCleanupHTML()}
    ${reassignCardHTML()}
    ${policyCardHTML()}`;
}

/**
 * レコル勤怠エクスポートの期間(工数レポートの期間とは独立)。
 * preset: thisMonth | lastMonth | 30d | custom。既定は先月(月次の取込が基本のため)
 * @returns {from, to, label, error, preset}  from/to は YYYY-MM-DD
 */
function recoruRange() {
  const r = renderAdmin.recoruRange || { preset: 'lastMonth', from: '', to: '' };
  renderAdmin.recoruRange = r;
  const now = new Date();
  let from, to;
  switch (r.preset) {
    case 'thisMonth': from = keyOfTs(new Date(now.getFullYear(), now.getMonth(), 1)); to = keyOfTs(now); break;
    case '30d': from = keyOfTs(Date.now() - 30 * 86400000); to = keyOfTs(now); break;
    case 'custom': from = r.from || ''; to = r.to || ''; break;
    default: // lastMonth
      from = keyOfTs(new Date(now.getFullYear(), now.getMonth() - 1, 1));
      to = keyOfTs(new Date(now.getFullYear(), now.getMonth(), 0));
  }
  let error = '';
  if (!from || !to) error = '開始日と終了日を指定してください';
  else if (from > to) error = '開始日が終了日より後になっています';
  const label = from && to ? `${from.replace(/-/g, '/')}〜${to.replace(/-/g, '/')}` : '';
  return { from, to, label, error, preset: r.preset };
}

function recoruRangeHTML() {
  const rr = recoruRange();
  const opt = (v, t) => `<option value="${v}" ${rr.preset === v ? 'selected' : ''}>${t}</option>`;
  return `<select id="rec-preset" style="width:130px;margin:0">
      ${opt('thisMonth', '今月')}${opt('lastMonth', '先月')}${opt('30d', '直近30日')}${opt('custom', '任意期間')}
    </select>
    ${rr.preset === 'custom' ? `
      <input type="date" id="rec-from" value="${esc(rr.from)}" title="開始日" style="width:150px;margin:0">
      <span class="muted">〜</span>
      <input type="date" id="rec-to" value="${esc(rr.to)}" title="終了日" style="width:150px;margin:0">` : ''}
    ${rr.error ? `<span style="color:var(--red)">${esc(rr.error)}</span>` : `<span class="muted">${esc(rr.label)}</span>`}`;
}

/** レコル取込用CSV: 名前,ユーザID,日付,勤務区分,開始,終了,休憩時間,メモ(生成はメインプロセスの src/recoru.js) */
async function exportRecoruCSV() {
  const { from, to, error } = recoruRange();
  if (error) { toast(error); return; }
  if (!window.api.recoruCSV) { toast('ブラウザデモではCSV出力は無効です'); return; }
  const r = await window.api.recoruCSV({ from, to });
  if (!r.rows) { toast('対象期間に提出済みの勤怠がありません'); return; }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob(['\ufeff' + r.csv], { type: 'text/csv' }));
  a.download = `レコル勤怠_${from}_${to}.csv`;
  a.click();
  URL.revokeObjectURL(a.href);
  toast(`レコル向けCSVを書き出しました(${r.rows}行)`);
}

function syncStatusHTML() {
  const st = state.syncStatus;
  if (!st || !state.settings.sync.enabled) return '';
  const map = { idle: '待機中', syncing: '同期中…', ok: '正常', error: 'エラー' };
  let s = `<br>状態: <b>${map[st.state] || st.state}</b>`;
  if (st.lastSync) s += ` ／ 最終同期 ${fmtTime(st.lastSync)} ／ メンバー${st.members}人`;
  if (st.error) s += `<br><span style="color:var(--red)">${esc(st.error)}</span>`;
  return s;
}

/* ---------- 管理者: 案件マトリクス ---------- */
function hashN(s) { let h = 7; for (const c of String(s)) h = (h * 31 + c.charCodeAt(0)) >>> 0; return h; }

/** 集計期間の状態と解決。preset: 30d | 90d | thisMonth | lastMonth | custom */
function reportRange() {
  const r = renderAdmin.range || { preset: '30d', from: '', to: '' };
  renderAdmin.range = r;
  const now = new Date();
  const day = (y, m, d) => new Date(y, m, d).getTime();
  let fromTs, toTs, label;
  switch (r.preset) {
    case 'thisMonth':
      fromTs = day(now.getFullYear(), now.getMonth(), 1);
      toTs = Date.now(); label = '今月'; break;
    case 'lastMonth':
      fromTs = day(now.getFullYear(), now.getMonth() - 1, 1);
      toTs = day(now.getFullYear(), now.getMonth(), 1) - 1; label = '先月'; break;
    case '90d':
      fromTs = Date.now() - 90 * 86400000; toTs = Date.now(); label = '直近90日'; break;
    case 'custom':
      fromTs = r.from ? new Date(r.from).getTime() : 0;
      toTs = r.to ? new Date(r.to).getTime() + 86399999 : Date.now();
      label = `${r.from || '…'}〜${r.to || '…'}`; break;
    default:
      fromTs = Date.now() - 30 * 86400000; toTs = Date.now(); label = '直近30日';
  }
  // 日付キーで比較(期間指定は入力値そのもの。new Date('YYYY-MM-DD') はUTC基準で最終日や今日の9時前が落ちるため使わない)
  const fromKey = r.preset === 'custom' ? (r.from || '') : fromTs ? keyOfTs(fromTs) : '';
  const toKey = r.preset === 'custom' && r.to ? r.to : keyOfTs(toTs);
  return { fromTs, toTs, fromKey, toKey, label, preset: r.preset };
}

/** 人×案件の期間集計(誰が・どの案件を・どれだけ)。本人+同期メンバーは実データ */
function buildMatrix() {
  const projects = (state.projects || []).filter(p => p.active !== false);
  if (!projects.length) return null;
  const { fromKey, toKey } = reportRange();
  const inRange = (k) => k >= fromKey && k <= toKey;
  const rows = [];
  // 本人(実データ)
  // 実働1時間超なのに案件の工数が1分未満の日 = 計測漏れ(表示の不具合ではない)
  const isGap = (workMin, pm) => (workMin || 0) > 60 && Object.values(pm || {}).reduce((a, b) => a + (Number(b) || 0), 0) < 1;
  // 工数は小数(同期は小数1桁)のことがあるため、期間で合計してから分へ丸める(日ごとに丸めると小さな工数が消える)
  const roundCells = (r) => { for (const pid of Object.keys(r.cells)) r.cells[pid] = Math.round(r.cells[pid]); return r; };
  const mine = { name: state.settings.userName + '(あなた)', cells: {}, unclassified: 0, gapDays: 0 };
  for (const [k, d] of Object.entries(state.days)) {
    if (!inRange(k)) continue;
    const est = effective(d);
    if (est && isGap(est.workMin, d.projectMin)) mine.gapDays++;
    for (const [pid, min] of Object.entries(d.projectMin || {}))
      mine.cells[pid] = (mine.cells[pid] || 0) + (Number(min) || 0);
    mine.unclassified += (d.unclassified || []).reduce((a, b) => a + Math.round((b.e - b.s) / 60000), 0);
  }
  rows.push(roundCells(mine));
  const myId = (state.settings.sync && state.settings.sync.memberId) || '';
  const remote = state.remoteTeam && state.remoteTeam.members && state.remoteTeam.members.length
    ? state.remoteTeam.members.filter(m => m.id !== myId) : null;
  if (remote) {
    // 同期メンバー(実データ)
    for (const m of remote) {
      const r = { name: m.name, cells: {}, unclassified: 0, gapDays: 0 };
      for (const [k, d] of Object.entries(m.days || {})) {
        if (!inRange(k)) continue;
        if (isGap(d.workMin, d.projectMin)) r.gapDays++;
        let assigned = 0;
        for (const [pid, min] of Object.entries(d.projectMin || {})) {
          r.cells[pid] = (r.cells[pid] || 0) + (Number(min) || 0);
          assigned += Number(min) || 0;
        }
        r.unclassified += Math.max(0, Math.round((d.workMin || 0) - assigned));
      }
      rows.push(roundCells(r));
    }
  } else {
    // デモメンバー(実働時間を案件へ擬似配分 ― デモ表示用)
    for (const m of (state.team ? state.team.members : [])) {
      const r = { name: m.name + ' *', cells: {}, unclassified: 0 };
      for (const [k, d] of Object.entries(m.days)) {
        if (!inRange(k) || !d.workMin) continue;
        const weights = projects.map(p => 1 + hashN(m.id + p.id) % 5);
        const wsum = weights.reduce((a, b) => a + b, 0) + 2;
        projects.forEach((p, i) => {
          r.cells[p.id] = (r.cells[p.id] || 0) + Math.round(d.workMin * weights[i] / wsum);
        });
        r.unclassified += Math.round(d.workMin * 2 / wsum);
      }
      rows.push(r);
    }
  }
  return { projects, rows, remote: !!remote };
}

function projMatrixHTML() {
  const m = buildMatrix();
  if (!m) return '<div class="muted">案件マスターが空です。「案件」タブから登録すると、ここに案件×人の工数が集計されます。</div>';
  const staff = m.rows; // 列 = スタッフ
  // 行 = 案件。期間内に工数がある案件のみ、合計の多い順に表示
  const projRows = m.projects
    .map(p => ({ p, total: staff.reduce((a, s) => a + (s.cells[p.id] || 0), 0) }))
    .filter(r => r.total > 0)
    .sort((a, b) => b.total - a.total);
  const staffTotal = (s) => m.projects.reduce((a, p) => a + (s.cells[p.id] || 0), 0) + s.unclassified;
  const uncTotal = staff.reduce((a, s) => a + s.unclassified, 0);
  if (!projRows.length && !uncTotal) return '<div class="muted">この期間の工数データがありません。</div>';
  return `<table><thead><tr><th>案件</th>
    ${staff.map(s => `<th>${esc(s.name)}</th>`).join('')}
    <th>合計</th></tr></thead>
    <tbody>
    ${projRows.map(({ p, total }) => `<tr>
      <td><b>${esc(p.code)}</b> ${esc(p.name)}</td>
      ${staff.map(s => `<td>${s.cells[p.id] ? fmtDur(s.cells[p.id]) : '-'}</td>`).join('')}
      <td><b>${fmtDur(total)}</b></td></tr>`).join('')}
    ${uncTotal ? `<tr><td>未分類</td>
      ${staff.map(s => `<td>${s.unclassified ? fmtDur(s.unclassified) : '-'}</td>`).join('')}
      <td><b>${fmtDur(uncTotal)}</b></td></tr>` : ''}
    <tr style="border-top:2px solid var(--line)"><td><b>合計</b></td>
      ${staff.map(s => `<td><b>${fmtDur(staffTotal(s))}</b></td>`).join('')}
      <td></td></tr>
    ${staff.some(s => s.gapDays) ? `<tr><td title="実働1時間超なのに案件の工数が1分未満の日。本人のアプリで案件の計測がオフ・フォルダ未登録などの計測漏れです(表示の不具合ではありません)">工数未計測の日</td>
      ${staff.map(s => `<td>${s.gapDays ? `<span class="chip UNSURE">${s.gapDays}日</span>` : '-'}</td>`).join('')}
      <td></td></tr>` : ''}
    </tbody></table>
    <p class="muted mt8">案件を行、スタッフを列に表示しています(工数のある案件のみ・多い順)。${m.remote ? 'チーム同期による実データです。' : '列にデモデータを含みます。チーム同期を有効にすると全員の実データに置き換わります。'}</p>`;
}

/** シート用CSV(縦持ち): 日付,メンバー,案件コード,案件名,分 ― 選択期間 */
function exportLongCSV() {
  const projects = state.projects || [];
  const byId = Object.fromEntries(projects.map(p => [p.id, p]));
  const { fromKey, toKey } = reportRange();
  const lines = [['日付', 'メンバー', '案件コード', '案件名', '分']];
  const pushDays = (name, days, projectMinGetter) => {
    for (const [k, d] of Object.entries(days)) {
      if (k < fromKey || k > toKey) continue;
      for (const [pid, min] of Object.entries(projectMinGetter(d) || {})) {
        const p = byId[pid];
        if (Math.round(min) > 0) lines.push([k, name, p ? p.code : pid, p ? p.name : '(削除済み)', Math.round(min)]);
      }
    }
  };
  pushDays(state.settings.userName, state.days, d => d.projectMin);
  const myId = (state.settings.sync && state.settings.sync.memberId) || '';
  for (const m of ((state.remoteTeam && state.remoteTeam.members) || [])) {
    if (m.id === myId) continue;
    pushDays(m.name, m.days || {}, d => d.projectMin);
  }
  if (lines.length === 1) { toast('出力できる工数データがありません'); return; }
  const csv = '﻿' + lines.map(l => l.map(v => `"${String(v).replace(/"/g, '""')}"`).join(',')).join('\r\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
  a.download = `工数実績_${state.todayKey}.csv`;
  a.click();
  URL.revokeObjectURL(a.href);
  toast('シート用CSVを書き出しました(案件管理シートの「工数実績」に貼り付け)');
}

function exportMatrixCSV() {
  const m = buildMatrix();
  if (!m) { toast('案件がありません'); return; }
  const staff = m.rows; // 列 = スタッフ
  const projRows = m.projects
    .map(p => ({ p, total: staff.reduce((a, s) => a + (s.cells[p.id] || 0), 0) }))
    .filter(r => r.total > 0).sort((a, b) => b.total - a.total);
  // 行 = 案件、列 = スタッフ
  const head = ['案件コード', '案件名', ...staff.map(s => s.name), '合計(分)'];
  const lines = [head];
  for (const { p, total } of projRows) {
    lines.push([p.code, p.name, ...staff.map(s => s.cells[p.id] || 0), total]);
  }
  lines.push(['', '未分類', ...staff.map(s => s.unclassified || 0), staff.reduce((a, s) => a + s.unclassified, 0)]);
  lines.push(['', '合計', ...staff.map(s => m.projects.reduce((a, p) => a + (s.cells[p.id] || 0), 0) + s.unclassified), '']);
  const csv = '﻿' + lines.map(l => l.map(v => `"${String(v).replace(/"/g, '""')}"`).join(',')).join('\r\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
  a.download = `案件工数_${state.todayKey}.csv`;
  a.click();
  URL.revokeObjectURL(a.href);
  toast('CSVを書き出しました');
}

/* ---------- 修正モーダル ---------- */
function openCorrectionModal(key) {
  const day = state.days[key];
  const est = effective(day);
  if (!est || est.start == null) return;
  const breaks = (est.breaks || []).map(b => ({ s: b.s, e: b.e }));
  const root = $('#modal-root');

  const breakRow = (b, i) => `<div class="break-edit" data-i="${i}">
      <input type="time" class="br-s" value="${fmtTime(b.s)}"> 〜 <input type="time" class="br-e" value="${fmtTime(b.e)}">
      <button class="btn sm ghost danger" data-act="br-del" data-i="${i}">✕</button></div>`;

  root.innerHTML = `<div class="overlay"><div class="modal">
    <h2>${fmtDate(key)} の勤怠を修正</h2>
    <div class="field-row">
      <label class="field">始業<input type="time" id="cr-start" value="${fmtTime(est.start)}"></label>
      <label class="field">終業<input type="time" id="cr-end" value="${fmtTime(est.end)}"></label>
    </div>
    <label class="field">休憩</label>
    <div id="cr-breaks">${breaks.map(breakRow).join('') || ''}</div>
    <button class="btn sm" data-act="br-add">+ 休憩を追加</button>
    <p class="muted mt8">修正内容はAIが学習し、次回から似た時間帯の推定に反映されます(Human-in-the-Loop)。</p>
    <div class="foot">
      <button class="btn" data-act="modal-close">キャンセル</button>
      <button class="btn primary" data-act="cr-save">修正を保存</button>
    </div>
  </div></div>`;

  const dayBase = (() => { const d = new Date(est.start); return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime(); })();
  const parseT = v => { const [h, m] = v.split(':').map(Number); return dayBase + (h * 60 + m) * 60000; };

  root.onclick = async (e) => {
    const act = e.target.dataset.act;
    if (!act) { if (e.target.classList.contains('overlay')) root.innerHTML = ''; return; }
    if (act === 'modal-close') { root.innerHTML = ''; root.onclick = null; }
    if (act === 'br-add') {
      $('#cr-breaks').insertAdjacentHTML('beforeend', breakRow({ s: dayBase + 12 * 3600000, e: dayBase + 13 * 3600000 }, Date.now()));
    }
    if (act === 'br-del') e.target.closest('.break-edit').remove();
    if (act === 'cr-save') {
      const brs = [...root.querySelectorAll('.break-edit')].map(el => ({
        s: parseT($('.br-s', el).value), e: parseT($('.br-e', el).value)
      })).filter(b => b.e > b.s);
      const correction = { start: parseT($('#cr-start').value), end: parseT($('#cr-end').value), breaks: brs };
      if (correction.end <= correction.start) { toast('終業は始業より後にしてください'); return; }
      const res = await window.api.correctDay(key, correction);
      state = res.state;
      root.innerHTML = ''; root.onclick = null;
      renderAll();
      toast('修正を保存しました');
      if (res.proposals && res.proposals.length) openProposalModal(res.proposals);
    }
  };
}

function openProposalModal(proposals) {
  const root = $('#modal-root');
  root.innerHTML = `<div class="overlay"><div class="modal">
    <h2>AIからの提案 — マイルール化しますか？</h2>
    ${proposals.map((p, i) => `<div class="suggestion" data-i="${i}">
      <div class="who">全自動勤怠管理くん AI</div><div>${esc(p.text)}</div>
      <div class="actions">
        <button class="btn primary sm" data-act="prop-add" data-i="${i}">マイルールに追加</button>
        <button class="btn sm" data-act="prop-skip" data-i="${i}">今回だけ</button>
      </div></div>`).join('')}
    <div class="foot"><button class="btn" data-act="modal-close">閉じる</button></div>
  </div></div>`;
  root.onclick = async (e) => {
    const act = e.target.dataset.act;
    if (act === 'modal-close' || e.target.classList.contains('overlay')) { root.innerHTML = ''; root.onclick = null; return; }
    if (act === 'prop-add') {
      const p = proposals[+e.target.dataset.i];
      state = await window.api.addRule({ label: p.label, treatAs: p.treatAs, fromMin: p.fromMin, toMin: p.toMin, weekday: p.weekday });
    if (state.error) { toast(state.error); delete state.error; return; }
      e.target.closest('.suggestion').remove();
      toast('マイルールに追加しました。次回から自動適用されます');
      renderAll();
    }
    if (act === 'prop-skip') e.target.closest('.suggestion').remove();
  };
}

/* ---------- 共通イベント ---------- */
document.addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-act]');
  if (!btn || btn.closest('#modal-root')) return;
  const act = btn.dataset.act;

  if (act === 'submit-today') {
    const r = await window.api.submitDay(state.todayKey);
    toast(r.ok ? '勤怠を確定・提出しました' : r.error);
  }
  if (act === 'submit-bulk') {
    const keys = [...document.querySelectorAll('.hist-sel:checked')].map(i => i.value);
    if (!keys.length) { toast('提出する日にチェックを付けてください'); return; }
    if (!confirm(`${keys.length}日分の勤怠を提出します。よろしいですか？`)) return;
    let ok = 0; const errs = [];
    for (const k of keys.sort()) {
      const r = await window.api.submitDay(k);
      if (r && r.ok) ok++; else errs.push(`${fmtDate(k)}: ${(r && r.error) || '失敗'}`);
    }
    toast(`${ok}日分を提出しました${errs.length ? `(提出できなかった日: ${errs.join('、')})` : ''}`);
    return;
  }
  if (act === 'submit-day') {
    const r = await window.api.submitDay(btn.dataset.key);
    toast(r.ok ? '提出しました' : r.error);
  }
  if (act === 'correct-today') openCorrectionModal(state.todayKey);
  if (act === 'correct-day') openCorrectionModal(btn.dataset.key);

  if (act === 'sug-add') {
    const wrap = btn.closest('.suggestion');
    const day = state.days[wrap.dataset.key];
    const p = day.estimation.suggestions[+wrap.dataset.idx];
    state = await window.api.addRule({ label: p.label, treatAs: p.treatAs, fromMin: p.fromMin, toMin: p.toMin, weekday: p.weekday });
    if (state.error) { toast(state.error); delete state.error; return; }
    toast('マイルールに追加しました'); renderAll();
  }
  if (act === 'sug-once') { btn.closest('.suggestion').remove(); toast('今回だけ適用します'); }

  if (act === 'rule-toggle') { state = await window.api.toggleRule(btn.dataset.id); renderRules(); }
  if (act === 'rule-del') { state = await window.api.deleteRule(btn.dataset.id); renderRules(); toast('ルールを削除しました'); }
  if (act === 'rule-add') {
    const [fh, fm] = $('#rl-from').value.split(':').map(Number);
    const [th, tm] = $('#rl-to').value.split(':').map(Number);
    const wd = $('#rl-wd').value;
    state = await window.api.addRule({
      label: $('#rl-label').value || '手動ルール', treatAs: $('#rl-treat').value,
      fromMin: fh * 60 + fm, toMin: th * 60 + tm, weekday: wd === '' ? null : +wd
    });
    if (state.error) { toast(state.error); delete state.error; return; }
    renderRules(); toast('ルールを追加しました');
  }

  if (act === 'track-toggle') {
    state = await window.api.updateSettings({ trackWork: !state.settings.trackWork });
    renderProjects();
    toast(state.settings.trackWork ? '作業内容の計測を開始しました' : '計測を停止しました');
  }
  if (act === 'title-toggle') {
    const next = !state.settings.titleDetect;
    state = await window.api.updateSettings({ titleDetect: next });
    renderProjects();
    toast(next ? 'タイトル判定をオンにしました(許可ダイアログが出た場合は許可→再起動)' : 'タイトル判定をオフにしました(フォルダ監視のみで計測)');
  }
  if (act === 'pj-next-use') { $('#pj-code').value = btn.dataset.code; $('#pj-name').focus(); return; }
  if (act === 'pj-next-reload') { loadProjNext(true); return; }
  if (act === 'ps-login') {
    toast('ログインの画面を開きます。WEB案件進行一覧を見られる qlea.net のアカウントでログインしてください');
    const r = await window.api.projSheetLogin();
    if (r.ok) { toast('ログインしました。案件番号を読み込みます'); projNext = null; loadProjNext(true); }
    else if (!r.canceled) toast(`ログインできませんでした: ${r.error}`);
    return;
  }
  if (act === 'ps-save') {
    const r = await window.api.projSheetSave($('#ps-url').value.trim());
    if (!r.ok) { toast(`エラー: ${r.error}`); return; }
    state = r.state; projNext = null; renderSettings(); toast('案件番号の参照先を保存しました');
    return;
  }
  if (act === 'ps-copy') {
    const text = state.projSheetScript || '';
    navigator.clipboard.writeText(text).then(() => toast('参照用スクリプトをコピーしました'), () => {
      const ta = document.createElement('textarea'); ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select();
      try { document.execCommand('copy'); toast('参照用スクリプトをコピーしました'); } catch (_) { toast('コピーできませんでした'); }
      ta.remove();
    });
    return;
  }
  if (act === 'proj-add') {
    const code = $('#pj-code').value.trim().toUpperCase(), name = $('#pj-name').value.trim();
    if (!code || !name) { toast('コードと案件名を入力してください'); return; }
    if (!/^[A-Z]+\d+$/.test(code)) { toast('案件コードは「大文字英字+数字」(例: F000, T123)にしてください'); return; }
    const staff = readStaffFields('pj');
    if (!staff) { toast('担当営業と制作は必須です(どちらも1名以上)'); return; }
    if (!(await confirmProjDuplicates(code, name))) return;
    const split = (v) => v.split(/[,、]/).map(s => s.trim()).filter(Boolean);
    const res = await window.api.addProject({
      code, name,
      client: $('#pj-client').value.trim(),
      sales: staff.sales,
      makers: staff.makers,
      boxUrl: $('#pj-box').value.trim(),
      keywords: split($('#pj-kw').value),
      estimateAmount: +$('#pj-est').value || 0,
      budgetHours: +$('#pj-budget').value || 0,
      rakurakuId: $('#pj-raku').value.trim()
    });
    if (res.error) { toast(res.error); return; }
    state = res;
    // WEB案件進行一覧にも書き込む
    const toSheet = $('#pj-tosheet');
    renderProjAdd.noSheet = !!toSheet && !toSheet.checked;
    let sheetMsg = '';
    if (toSheet && toSheet.checked && /^[TF]\d+$/.test(code)) {
      toast('WEB案件進行一覧に書き込んでいます…');
      sheetMsg = await writeProjToSheet({ code, name, client: $('#pj-client').value.trim(), sales: staff.sales });
    }
    // 同じページに留まり、フォームをクリアして続けて登録できるようにする
    renderProjAdd.last = `<b>${esc(code)}</b> ${esc(name)} を案件リストに登録しました。${sheetMsg ? `<br>${sheetMsg}` : ''}`;
    projNext = null; renderProjAdd(); toast('案件を追加しました');
  }
  if (act === 'goto-tab') { showTab(btn.dataset.tab); return; }
  if (act === 'plist-filter') { renderProjects.filter = btn.dataset.f; renderProjects(); }
  if (act === 'plist-sort') {
    const cur = renderProjects.sort || { key: 'code', dir: 1 };
    renderProjects.sort = { key: btn.dataset.k, dir: cur.key === btn.dataset.k ? -cur.dir : 1 };
    renderProjects();
  }
  if (act === 'plist-done') { renderProjects.showDone = !renderProjects.showDone; renderProjects(); }
  if (act === 'proj-done') {
    state = await window.api.updateProject(btn.dataset.id, { status: 'delivered' });
    renderProjects(); toast('納品完了にしました(リストから外れます)');
  }
  if (act === 'proj-reopen') {
    state = await window.api.updateProject(btn.dataset.id, { status: 'active' });
    renderProjects(); toast('稼働中に戻しました');
  }
  if (act === 'box-open') await window.api.openUrl(btn.dataset.url);
  if (act === 'cal-prev' || act === 'cal-next') {
    const st = renderCalendarTab.ym;
    st.m += act === 'cal-next' ? 1 : -1;
    if (st.m < 0) { st.m = 11; st.y--; }
    if (st.m > 11) { st.m = 0; st.y++; }
    renderCalendarTab();
  }
  if (act === 'cal-day') openDayModal(btn.dataset.date);
  if (act === 'proj-toggle') {
    const p = state.projects.find(p => p.id === btn.dataset.id);
    state = await window.api.updateProject(btn.dataset.id, { active: !(p.active !== false) });
    renderProjects();
  }
  if (act === 'proj-del') {
    state = await window.api.deleteProject(btn.dataset.id);
    renderProjects(); toast('案件を削除しました');
  }
  if (act === 'proj-kw') openKeywordModal(btn.dataset.id);
  if (act === 'proj-edit') openProjectEditModal(btn.dataset.id);
  if (act === 'name-chip') addNameChip(btn);
  if (act === 'perm-open') await window.api.openScreenSettings();
  if (act === 'app-relaunch') await window.api.relaunchApp();
  if (act === 'watch-add') {
    const r = await window.api.addWatchRoot();
    if (r.canceled) return;
    state = r.state || await window.api.getState();
    renderProjects(); if (activeTab !== 'projects') renderTab(activeTab);
    toast('監視フォルダを追加しました');
  }
  if (act === 'watch-remove') {
    state = await window.api.removeWatchRoot(btn.dataset.root);
    renderProjects();
    toast('監視を解除しました');
  }

  if (act === 'proj-import') openImportStaffModal();
  if (act === 'assign') openAssignModal(+btn.dataset.idx);
  if (act === 'assign-hint') {
    state = await window.api.assignBlock(state.todayKey, +btn.dataset.idx, btn.dataset.pid, []);
    renderProjects(); toast('AI候補で割り当てました(学習に反映)');
  }
  if (act === 'csv-export') exportMatrixCSV();
  if (act === 'csv-long') exportLongCSV();

  if (act === 'sheets-auto') {
    const cfg = state.sheetsConfig;
    if (cfg && cfg.shared) { btn.classList.toggle('on'); return; } // チーム設定は「チーム設定を更新」で確定
    state = await window.api.saveSheets({ autoExportSheets: !state.settings.autoExportSheets });
    renderSettings();
  }
  if (act === 'sheets-save') {
    state = await window.api.saveSheets({ sheetsUrl: $('#sh-url').value.trim(), sheetsToken: $('#sh-token').value.trim() });
    renderSettings(); toast('この端末の連携URLを保存しました');
  }
  if (act === 'kw-apply') {
    const decisions = [...document.querySelectorAll('tr[data-kw]')].map(tr => {
      const d = (state.keywordDuplicates || [])[+tr.dataset.kw];
      return { keyword: d.keyword, keep: [...tr.querySelectorAll('.kw-keep:checked')].map(c => c.value), addTo: tr.querySelector('.kw-add').value || null };
    });
    if (!confirm(`${decisions.length}語のキーワードを整理して、チーム全員に反映します。よろしいですか?`)) return;
    const r = await window.api.keywordsApply(decisions);
    if (r.ok) { state = r.state; renderAdmin(); toast(`キーワードを整理しました(${r.changed}案件)`); } else toast(`エラー: ${r.error}`);
  }
  if (act === 'ra-preview' || act === 'ra-create') {
    const f = renderAdmin.ra;
    Object.assign(f, { memberId: $('#ra-member').value, from: $('#ra-from').value, to: $('#ra-to').value, fromPid: $('#ra-fromPid').value, toPid: $('#ra-toPid').value });
    if (!f.fromPid) { toast('元の案件を選んでください'); return; }
    if (act === 'ra-preview') { f.preview = await window.api.reassignPreview(f); renderAdmin(); return; }
    const sel = $('#ra-member'); const memberName = sel.options[sel.selectedIndex].text.replace('(あなた)', '');
    if (!confirm(`${memberName} の ${f.from}〜${f.to} の工数を付け替えます。よろしいですか?(反映後は元に戻せません。逆向きの指示で戻せます)`)) return;
    const r = await window.api.reassignCreate({ ...f, memberName, toPid: f.toPid || null });
    if (r.ok) { state = r.state; f.preview = null; renderAdmin(); toast('付け替えを指示しました(本人のアプリが次回同期で反映します)'); } else toast(`エラー: ${r.error}`);
  }
  if (act === 'ra-delete') {
    if (!confirm('この指示を削除しますか?(反映済みの付け替えは元に戻りません)')) return;
    const r = await window.api.reassignDelete(btn.dataset.id);
    if (r.ok) { state = r.state; renderAdmin(); } else toast(`エラー: ${r.error}`);
  }
  if (act === 'rs-root-add') {
    const picked = await window.api.restorePickFolder();
    const r = renderProjects.restore;
    for (const x of picked || []) if (!r.roots.includes(x)) r.roots.push(x);
    r.preview = null; renderProjects();
  }
  if (act === 'rs-root-del') { const r = renderProjects.restore; r.roots.splice(+btn.dataset.i, 1); r.preview = null; renderProjects(); }
  if (act === 'rs-preview') {
    const r = renderProjects.restore;
    r.busy = true; renderProjects();
    const res = await window.api.restorePreview({ ym: r.ym, roots: r.roots });
    r.busy = false;
    if (res.ok) r.preview = res; else { r.preview = null; toast(`エラー: ${res.error}`); }
    renderProjects();
  }
  if (act === 'rs-apply') {
    const r = renderProjects.restore;
    if (!confirm(`${r.ym} の工数に +${fmtDur(r.preview.addMin)} を反映します。よろしいですか?(あとで取り消せます)`)) return;
    const res = await window.api.restoreApply({ ym: r.ym, roots: r.roots });
    if (res.ok) { state = res.state; r.preview = null; renderProjects(); toast(`工数を復元しました(+${fmtDur(res.addMin)})。スプレッドシートは「先月」を書き出し直すと反映されます`); }
    else toast(`エラー: ${res.error}`);
  }
  if (act === 'rs-undo') {
    const r = renderProjects.restore;
    if (!confirm(`${r.ym} に復元した工数を取り消します。よろしいですか?`)) return;
    const res = await window.api.restoreUndo({ ym: r.ym });
    state = res.state; r.preview = null; renderProjects(); toast(`取り消しました(-${fmtDur(res.removedMin)})`);
  }
  if (act === 'update-install') { toast('更新して再起動します…'); await window.api.installUpdate(); }
  if (act === 'private-set') {
    state = await window.api.setPrivate(+btn.dataset.min);
    renderToday(); toast(+btn.dataset.min ? '私用モードにしました(この間は記録しません)' : '私用モードを解除しました');
  }
  if (act === 'meeting-start') {
    const sel = $('#mt-proj');
    const wasPrivate = (state.privateUntil || 0) > Date.now();
    const r = await window.api.startMeeting(sel ? sel.value || null : null);
    state = r.state; renderToday();
    toast(r.ok ? `社内会議を開始しました(${fmtTime(r.s)}〜)${wasPrivate ? '。私用モードは解除しました' : ''}` : r.error);
  }
  if (act === 'meeting-end') {
    const r = await window.api.endMeeting();
    state = r.state; renderToday();
    toast(!r.ok ? r.error : r.recorded ? `社内会議 ${fmtTime(r.s)}〜${fmtTime(r.e)}(${r.min}分)を記録しました` : '1分未満のため記録しませんでした');
  }
  if (act === 'meeting-del') {
    if (!confirm('この社内会議の記録を削除しますか?')) return;
    const r = await window.api.deleteMeeting(state.todayKey, btn.dataset.id);
    state = r.state; renderToday();
    toast(r.ok ? '社内会議の記録を削除しました' : r.error);
  }
  if (act === 'meeting-edit') openMeetingEditModal(btn.dataset.id);
  if (act === 'admin-setup') {
    const a = $('#adm-pw1').value, b = $('#adm-pw2').value;
    if (a !== b) { toast('パスワードが一致しません'); return; }
    const r = await window.api.adminSetup(a);
    if (r.ok) { state = r.state; renderAdmin(); toast('総管理者パスワードを設定しました'); } else toast(`エラー: ${r.error}`);
  }
  if (act === 'admin-unlock') {
    const r = await window.api.adminUnlock($('#adm-pw').value);
    if (r.ok) { state = r.state; renderAdmin(); } else toast(r.error);
  }
  if (act === 'admin-lock') { state = await window.api.adminLock(); renderAdmin(); }
  if (act === 'admin-member') { renderAdmin.member = btn.dataset.name || null; renderAdmin(); }
  if (act === 'admin-change') {
    const r = await window.api.adminChange({ oldPassword: $('#adm-old').value, newPassword: $('#adm-new').value });
    toast(r.ok ? 'パスワードを変更しました' : `エラー: ${r.error}`);
    if (r.ok) { state = r.state; renderAdmin(); }
  }
  if (act === 'policy-save') {
    const toMin = (v) => { const [h, m] = String(v || '0:0').split(':').map(Number); return h * 60 + (m || 0); };
    const lines = (id) => $(id).value.split('\n').map(x => x.trim()).filter(Boolean);
    const r = await window.api.adminSavePolicy({
      params: { idleThresholdSec: +$('#pol-idle').value, breakThresholdMin: +$('#pol-break').value, dayStartHour: +$('#pol-daystart').value, folderStickyMin: +$('#pol-sticky').value },
      workStartMin: toMin($('#pol-ws').value), workEndMin: toMin($('#pol-we').value),
      workApps: lines('#pol-work'), privateApps: lines('#pol-private')
    });
    if (r.ok) { state = r.state; renderAdmin(); toast('会社ポリシーを保存しました(チーム全員に次回同期で反映)'); } else toast(`エラー: ${r.error}`);
  }
  if (act === 'folder-dismiss' || act === 'folder-snooze') {
    e.preventDefault();
    state = await window.api.snoozeFolderHint(btn.dataset.code);
    renderToday(); toast(`${btn.dataset.code} は7日間通知しません`);
  }
  if (act === 'folder-register') {
    const r = await window.api.registerProjectFolder(btn.dataset.code);
    if (r.canceled) return;
    if (!r.ok) { toast(`エラー: ${r.error}`); return; }
    state = r.state || await window.api.getState();
    renderToday();
    toast(r.warning || '監視フォルダに登録しました');
  }
  if (act === 'folder-create') {
    const r = await window.api.createProjectFolder(btn.dataset.code);
    if (r.canceled) return;
    if (!r.ok) { toast(`エラー: ${r.error}`); return; }
    state = r.state || await window.api.getState();
    renderToday();
    toast(`フォルダを作成しました: ${r.path}`);
  }
  if (act === 'folder-leave') {
    const { id, code, name } = btn.dataset;
    if (!confirm(`${code} ${name} の制作から、あなた(${state.settings.userName})の名前を外します。よろしいですか?\n(チーム全員の案件リストに反映されます)`)) return;
    const r = await window.api.leaveMakers(id);
    if (!r.ok) {
      if (r.onlyMaker) {
        if (confirm(`${r.error}\n\n今すぐこの案件の編集画面を開きますか?`)) openProjectEditModal(id);
      } else toast(`エラー: ${r.error}`);
      return;
    }
    state = r.state;
    renderToday(); toast(`${code} の制作から外れました`);
  }
  if (act === 'review-resolve') {
    const g = (state.reviewItems || [])[+btn.dataset.g];
    if (!g) return;
    const keys = btn.dataset.key ? [btn.dataset.key] : g.days.map(d => d.key);
    state = await window.api.resolveReview({ keys, from: g.from, projectId: btn.dataset.pid });
    renderProjects(); toast('工数を振り分けました');
  }
  if (act === 'sheets-edit') { sheetsEditing = true; renderSettings(); }
  if (act === 'sheets-share') {
    toast('チームに共有しています…');
    const r = await window.api.shareSheets({
      url: $('#sh-url').value.trim(), token: $('#sh-token').value.trim(),
      autoExport: $('#sh-auto').classList.contains('on')
    });
    if (r.ok) { state = r.state; sheetsEditing = false; renderSettings(); toast('書き出し先をチームで共有しました(メンバーには次回同期で反映)'); }
    else toast(`エラー: ${r.error}`);
  }
  if (act === 'sheets-unshare') {
    if (!confirm('チーム共有を解除しますか?メンバー全員の自動書き出しが止まります。')) return;
    const r = await window.api.shareSheets(null);
    if (r.ok) { state = r.state; sheetsEditing = false; renderSettings(); toast('チーム共有を解除しました'); }
    else toast(`エラー: ${r.error}`);
  }
  if (act === 'gas-copy') {
    const text = state.gasScript || '';
    const fallback = () => {
      const ta = document.createElement('textarea');
      ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select();
      try { document.execCommand('copy'); toast('GASスクリプトをコピーしました'); } catch (_) { toast('コピーできませんでした。セットアップ手順のコードを選択してコピーしてください'); }
      ta.remove();
    };
    navigator.clipboard.writeText(text).then(() => toast('GASスクリプトをコピーしました'), fallback);
    return;
  }
  if (act === 'sheets-export' || act === 'sheets-export-team') {
    const sel = $('#sh-month').value;
    const now = new Date();
    let ym;
    if (sel === '__this__') ym = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    else { const p = new Date(now.getFullYear(), now.getMonth() - 1, 1); ym = `${p.getFullYear()}-${String(p.getMonth() + 1).padStart(2, '0')}`; }
    if (act === 'sheets-export-team') {
      if (!confirm(`${ym} のチーム全員分の勤怠・工数を書き出します。\n各メンバーの最終同期時点のデータで、スプレッドシートの全員分のタブを上書きします。よろしいですか？`)) return;
      toast('全員分を書き出しています…');
      const r = await window.api.exportTeamSheets(ym);
      toast(r.ok ? `${ym} の全員分(${r.people}人・履歴${r.historyRows}行)を書き出しました${r.warning ? ' ※' + r.warning : ''}` : `エラー: ${r.error}`);
      return;
    }
    toast('書き出しています…');
    const r = await window.api.exportSheets(ym);
    toast(r.ok ? `${ym} を書き出しました(履歴${r.historyRows}行・工数${r.reportRows}行)${r.warning ? ' ※' + r.warning : ''}` : `エラー: ${r.error}`);
  }
  if (act === 'adj-csv') {
    const ym = $('#adj-month').value, refresh = $('#adj-refresh').checked, kind = $('#adj-kind').value;
    if (!ym) { toast('月を選んでください'); return; }
    adjustedCsvCardHTML.month = ym; adjustedCsvCardHTML.kind = kind;
    btn.disabled = true;
    toast(refresh ? `${ym} の全員分を書き出して工数調整しています…(1〜2分かかることがあります)` : `${ym} の工数調整済みデータを読み出しています…`);
    const r = await window.api.adjustedCsv(ym, refresh, kind);
    btn.disabled = false;
    if (r.canceled) { toast('保存を中止しました'); return; }
    toast(r.ok ? `工数調整済みCSV(${r.rows}行)を保存しました: ${r.path}` : `エラー: ${r.error}`);
    return;
  }
  if (act === 'team-join') openTeamJoinModal();
  if (act === 'team-new') openTeamNewModal();
  if (act === 'team-invite') showInvite(btn.dataset.id);
  if (act === 'team-switch') {
    toast('切り替えています…');
    const r = await window.api.switchTeam(btn.dataset.id);
    state = r.state; renderSettings();
    toast(r.ok ? `切り替えました(メンバー${r.members || 0}人)` : `同期エラー: ${r.error || ''}`);
  }
  if (act === 'team-remove') {
    state = await window.api.removeTeam(btn.dataset.id);
    renderSettings(); toast('チームを削除しました');
  }
  if (act === 'sync-now') {
    toast('同期しています…');
    const r = await window.api.syncNow();
    state = r.state;
    renderAll(); // 設定タブ・管理者ビューのどちらから押しても今のタブを描き直す
    toast(r.ok ? `同期完了(メンバー${r.members}人)` : `同期エラー: ${r.error}`);
  }

  if (act === 'review-holiday') {
    state = await window.api.updateSettings({ reviewHolidays: state.settings.reviewHolidays === false });
    renderSettings(); toast(state.settings.reviewHolidays === false ? '休日に働いた日も自動提出します' : '休日に働いた日は確認してから提出します');
    return;
  }
  if (act === 'mode') { state = await window.api.updateSettings({ submitMode: btn.dataset.id }); renderSettings(); toast('提出モードを変更しました'); }
  if (act === 'autolaunch') { state = await window.api.updateSettings({ autoLaunch: !state.settings.autoLaunch }); renderSettings(); }
  if (act === 'save-settings') {
    state = await window.api.updateSettings({
      userName: $('#st-name').value || 'あなた',
      hourlyRate: +($('#st-rate') ? $('#st-rate').value : 5000) || 5000,
      recoruUserId: ($('#st-recoru') ? $('#st-recoru').value : '').trim()
    });
    toast('設定を保存しました');
  }
  if (act === 'recoru-post') openRecoruModal({ autoStart: true });
  if (act === 'recoru-settings') showTab('settings');
  if (act === 'recoru-toggle') {
    if (!state.recoru.enabled && !state.recoru.ready) { toast('先にログイン情報を保存してください'); return; }
    state = await window.api.updateSettings({ recoruEnabled: !state.recoru.enabled });
    renderSettings();
  }
  if (act === 'recoru-skip-toggle') {
    state = await window.api.updateSettings({ recoruSkipFilled: !state.recoru.skipFilled });
    renderSettings();
  }
  if (act === 'recoru-punch-toggle') {
    if (!state.recoru.ready) { toast('先にレコルのログイン情報を保存してください'); return; }
    const next = !state.recoru.punch.enabled;
    if (next && !confirm('出勤・退勤をレコルに自動で打刻します。\n操作を検知したその時刻に、レコルのホームの「出勤」「退勤」ボタンを押します(出勤は毎回確認します)。\nオンにしますか？')) return;
    state = await window.api.updateSettings({ recoruPunchEnabled: next });
    renderSettings();
    toast(next ? 'リアルタイム打刻をオンにしました' : 'リアルタイム打刻をオフにしました');
  }
  if (act === 'recoru-home') {
    const r = await window.api.recoruOpenHome();
    if (r && !r.ok) toast(r.error);
    return;
  }
  if (act === 'recoru-punch') {
    const kind = btn.dataset.id, label = kind === 'in' ? '出勤' : '退勤';
    if (!confirm(`今の時刻でレコルに${label}を打刻します。よろしいですか？`)) return;
    btn.disabled = true;
    toast(`レコルに${label}を打刻しています…`);
    const r = await window.api.recoruPunch(kind);
    if (r.state) state = r.state;
    renderSettings();
    toast(r.ok ? `${r.time} に${label}を打刻しました${r.status === 'unverified' ? '(記録は未確認)' : ''}` : `打刻できませんでした: ${r.reason || r.error}`);
  }
  if (act === 'recoru-show-toggle') {
    state = await window.api.updateSettings({ recoruShowWindow: !state.recoru.showWindow });
    renderSettings();
  }
  if (act === 'recoru-save-cred') {
    const contractId = $('#rc-contract').value.trim(), authId = $('#rc-auth').value.trim(), password = $('#rc-pw').value;
    if (!contractId || !authId || (!password && !state.recoru.cred.hasPassword)) { toast('契約ID・ログインID・パスワードを入力してください'); return; }
    const r = await window.api.recoruSaveCred({ contractId, authId, password });
    if (!r.ok) { toast(r.error || '保存できませんでした'); return; }
    if (r.state) state = r.state;
    renderSettings();
    toast('レコルのログイン情報を保存しました');
    if (r.message) $('#rc-msg').textContent = r.message;
  }
  if (act === 'recoru-test') {
    btn.disabled = true;
    $('#rc-msg').textContent = 'レコルにログインしています…(最大1分)';
    const r = await window.api.recoruTest();
    if (r.state) state = r.state;
    renderSettings();
    $('#rc-msg').textContent = r.ok ? '✓ ' + (r.message || 'ログインできました')
      : '✗ ' + (r.error || 'ログインできませんでした') + (r.login ? '(レコルのログイン画面を別ウィンドウで表示しました。手動でログインして閉じてください)' : '');
  }
  if (act === 'recoru-clear') {
    if (!confirm('レコルのログイン情報(とログイン状態)を削除し、自動転記をオフにします。よろしいですか？')) return;
    const r = await window.api.recoruClearCred();
    if (r.state) state = r.state;
    renderSettings();
    toast('レコルのログイン情報を削除しました');
  }
  if (act === 'notif-toggle') {
    state = await window.api.updateSettings({ notifications: state.settings.notifications === false });
    renderSettings();
  }
  if (act === 'meeting-toggle') {
    state = await window.api.updateSettings({ detectMeetings: state.settings.detectMeetings === false });
    renderSettings();
  }
  if (act === 'travel-toggle') {
    state = await window.api.updateSettings({ travelAsWork: state.settings.travelAsWork === false });
    renderSettings();
    toast('設定を更新しました(移動の扱い)');
  }
  if (act === 'csv-recoru') exportRecoruCSV();
  if (act === 'csv-history') exportHistoryCSV();
  if (act === 'import-ics') {
    const r = await window.api.importCalendar();
    if (r.ok) toast(`予定を ${r.count} 件取り込みました`);
  }
  if (act === 'reseed') { state = await window.api.reseedDemo(); toast('デモデータを再生成しました'); if (activeTab === 'admin') renderAdmin(); }

  if (act === 'approve' || act === 'reject') {
    state = await window.api.setTeamStatus(btn.dataset.id, btn.dataset.key, act === 'approve' ? 'approved' : 'rejected');
    renderAdmin(); toast(act === 'approve' ? '承認しました' : '差し戻しました');
  }
});

document.addEventListener('change', async (e) => {
  if (e.target.id === 'rc-time' && /^\d{2}:\d{2}$/.test(e.target.value)) {
    state = await window.api.updateSettings({ recoruPostTime: e.target.value });
    toast(`毎日 ${e.target.value} に確認します`);
  }
  if (e.target.id === 'rs-month') { const r = renderProjects.restore; r.ym = e.target.value; r.preview = null; renderProjects(); }
  if (e.target.id === 'mt-proj') renderToday.meetingPid = e.target.value; // 自動更新で選択が戻らないよう保持
  if (e.target.id === 'review-long') {
    state = await window.api.updateSettings({ reviewLongMin: Number(e.target.value) });
    toast(Number(e.target.value) ? `実働${Number(e.target.value) / 60}時間以上の日は確認してから提出します` : '長時間の日も自動提出します');
  }
  if (e.target.id === 'adm-date') { renderAdmin.date = e.target.value; renderAdmin(); }
  if (e.target.id === 'rep-preset') { renderAdmin.range.preset = e.target.value; renderAdmin(); }
  if (e.target.id === 'rec-preset') {
    // 任意期間に切り替えたときは、直前のプリセットの期間を初期値にする
    const prev = recoruRange();
    const r = renderAdmin.recoruRange;
    if (e.target.value === 'custom' && (!r.from || !r.to)) { r.from = r.from || prev.from; r.to = r.to || prev.to; }
    r.preset = e.target.value; renderAdmin();
  }
  if (e.target.id === 'rec-from') { renderAdmin.recoruRange.from = e.target.value; renderAdmin(); }
  if (e.target.id === 'rec-to') { renderAdmin.recoruRange.to = e.target.value; renderAdmin(); }
  if (e.target.id === 'rep-from') { renderAdmin.range.from = e.target.value; renderAdmin(); }
  if (e.target.id === 'rep-to') { renderAdmin.range.to = e.target.value; renderAdmin(); }
  if (e.target.id === 'hist-preset') { renderHistory.range.preset = e.target.value; renderHistory(); }
  if (e.target.id === 'hist-from') { renderHistory.range.from = e.target.value; renderHistory(); }
  if (e.target.id === 'hist-to') { renderHistory.range.to = e.target.value; renderHistory(); }
});

/* ---------- ナビ / 描画 ---------- */
$('#nav').addEventListener('click', (e) => {
  const btn = e.target.closest('.nav-btn');
  if (!btn) return;
  if (btn.dataset.act === 'recoru-home') { // タブではなくレコルの打刻画面を別ウィンドウで開く
    window.api.recoruOpenHome().then(r => { if (r && !r.ok) toast(r.error); });
    return;
  }
  showTab(btn.dataset.tab);
});

/** タブ切替(サイドバー以外のボタンからも使う) */
function showTab(tab) {
  if (tab !== activeTab) renderProjAdd.last = null; // 追加完了メッセージは画面を離れたら消す
  activeTab = tab;
  document.querySelectorAll('.nav-btn').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
  document.querySelectorAll('.tab').forEach(t => t.classList.toggle('active', t.id === 'tab-' + tab));
  $('.main').scrollTop = 0;
  renderTab(tab);
}

function renderTab(tab) {
  if (tab === 'today') renderToday();
  if (tab === 'dashboard') renderDashboard();
  if (tab === 'projadd') renderProjAdd();
  if (tab === 'history') renderHistory();
  if (tab === 'projects') renderProjects();
  if (tab === 'calendar') renderCalendarTab();
  if (tab === 'rules') renderRules();
  if (tab === 'settings') renderSettings();
  if (tab === 'admin') renderAdmin();
}
function renderAll() { renderTab(activeTab); updateRecoruNav(); }
/** 画面左の「⏱ レコルの打刻」に今の状態を表示(打刻画面を開いた時・自動打刻の時点の状態) */
function updateRecoruNav() {
  const b = document.querySelector('.nav-recoru');
  if (!b) return;
  const st = state && state.recoru && state.recoru.punch && state.recoru.punch.status;
  b.innerHTML = '⏱ レコルの打刻' + (st ? `<span class="nav-recoru-st st-${esc(st.state)}">${esc(st.label)}${st.time ? ' ' + esc(st.time) + '〜' : ''}</span>` : '');
}

// レコル転記の確認(起動・復帰・毎日の時刻、トレイの「レコルに転記」)
if (window.api.onRecoruPrompt) window.api.onRecoruPrompt(async () => {
  state = await window.api.getState();
  if ($('#modal-root').innerHTML) { window.api.recoruSnooze(); renderAll(); return; }
  openRecoruModal();
});

window.api.onUpdate((s) => {
  state = s;
  // 入力中のフォームを壊さないよう、閲覧系タブのみ自動更新
  // 管理者ビューで入力・選択を始めたら、次の操作まで自動更新しない(チェックや入力が消えないように)
  if (activeTab === 'admin' && renderAdmin.dirty) return;
  updateRecoruNav();
  if (['today', 'dashboard', 'history', 'admin', 'calendar'].includes(activeTab) && !$('#modal-root').innerHTML) renderTab(activeTab);
});

(async () => { state = await window.api.getState(); renderAll(); })();
