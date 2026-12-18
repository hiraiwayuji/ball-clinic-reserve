'use strict';
const C = window.RegisterCalc, E = window.RegisterEscPos;
// 院情報の既定値はボール接骨院。接骨院ツール連携（bootstrap）で院ごとに上書きされる。
// からだ鍼灸整骨院など他院でも、院名・住所・TEL・メニュー・グッズ価格が切り替わる。
const CLINIC = {
name: 'ボール接骨院',
address: '〒771-1253 徳島県板野郡藍住町矢上字安任140-14',
addressLine: '板野郡藍住町矢上安任140-14',
tel: '088-635-5344',
invoiceNo: localStorage.getItem('ball-register-invoice-no') || '', // 現行レシートに印字なし。設定でON/OFF
  registerNo: '0008', staffNo: '0001'
};
// 端末内の保存は院ごとに分ける（ボールとからだの名前・履歴・価格を混ぜない）
let currentClinicId = localStorage.getItem('ball-register-current-clinic') || 'local-default';
function scopedKey(base) { return base + ':' + currentClinicId; }
function loadScoped(base) {
  const scoped = localStorage.getItem(scopedKey(base));
  if (scoped !== null) return scoped;
  // 連携前の既存データ（院未確定）はそのまま引き継ぐ
  return currentClinicId === 'local-default' ? localStorage.getItem(base) : null;
}
const DEFAULT_MENU = [
  { name: '基本施術', amount: 4000 },
{ name: '部分施術 30分', amount: 3000},
{ name: '部分施術 60分', amount: 5000},
{ name: '全身施術 60分', amount: 6000},
{ name: '全身施術 90分', amount: 8000}
];
let menuItems = DEFAULT_MENU.map(m => ({ ...m }));
// グッズ（税込価格）。既定価格は2026-12-17に本人が指定（テーピング400円・プロテイン6,000円）。端末で変更・保存可
const GOODS_LS_KEY = 'ball-register-goods-v1';
const GOODS_DEFAULT = [
  { name: 'テーピング', amount: 400, taxRate: 10 },
  { name: 'プロテイン', amount: 6000, taxRate: 8 }
];
function loadGoodsPresets() {
  try {
    const saved = JSON.parse(loadScoped(GOODS_LS_KEY)) || [];
    return GOODS_DEFAULT.map(d => {
      const hit = saved.find(g => g.name === d.name);
      return hit ? { ...d, amount: hit.amount > 0 ? hit.amount : null, taxRate: hit.taxRate || d.taxRate } : { ...d };
    });
  } catch { return GOODS_DEFAULT.map(d => ({ ...d })); }
}
let goodsPresets = loadGoodsPresets();
function saveGoodsPresets() { localStorage.setItem(scopedKey(GOODS_LS_KEY), JSON.stringify(goodsPresets)); }
const PAY_LABEL = { cash:'現金', paypay:'PayPay', dbarai:'d払い', aupay:'au PAY', card:'カード', other:'その他'};
const LS_KEY = 'ball-register-transactions-v1';

const state = {
visit: 'koryo', sites: 1, onan: false, reian: false, denryo: false,
meisai: true, addon: '', rate: 0.3,
selfpay: [], goods: [], pay: 'cash', tendered: '',
selected: null // 今日の予約/患者検索で選んだ患者（customer_id等の紐付け）
};
let lastReceiptTx = null;
// 宛名の最近使った名前（端末内のみ。接骨院ツール連携後は今日の予約タップに置き換える）
const NAMES_LS_KEY = 'ball-register-recent-names-v1';
function loadRecentNames() { try { return JSON.parse(loadScoped(NAMES_LS_KEY)) || []; } catch { return []; } }
function rememberName(name) {
  if (!name) return;
  const list = [name, ...loadRecentNames().filter(n => n !== name)].slice(0, 50);
  localStorage.setItem(scopedKey(NAMES_LS_KEY), JSON.stringify(list));
  renderRecentNames();
}
function renderRecentNames() {
  const list = loadRecentNames();
  $('#recent-names').innerHTML = list.map(n => `<option value="${n.replace(/"/g,'&quot;')}">`).join('');
  $('#recent-name-chips').innerHTML = list.slice(0, 12).map(n =>
    `<button data-name-chip="${n.replace(/"/g,'&quot;')}">${n}</button>`).join('');
  document.querySelectorAll('[data-name-chip]').forEach(b => b.onclick = () => {
    selectPatient({ customer_name: b.dataset.nameChip });
  });
}

const $ = (s) => document.querySelector(s);
const yen = (n) => '¥' + n.toLocaleString('ja-JP');
function todayStr() {
const d = new Date();
return d.getFullYear() + '-' + String(d.getMonth()+1).padStart(2,'0') + '-' + String(d.getDate()).padStart(2,'0');
}
function loadTx() { try { return JSON.parse(loadScoped(LS_KEY)) || [];} catch { return [];}}
function saveTx(list) { localStorage.setItem(scopedKey(LS_KEY), JSON.stringify(list));}
function uuid() {
return (crypto.randomUUID? crypto.randomUUID():
'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
const r = Math.random()*16|0; return (c==='x'?r:(r&0x3|0x8)).toString(16);
}));
}

function insurance() {
if (state.visit === 'none') return null;
return C.calcInsurance({
date: $('#service-date').value || todayStr(),
visit: state.visit, sites: state.sites,
onan: state.onan, reian: state.reian, denryo: state.denryo,
meisai: state.meisai, addon: state.visit === 'shoken'? state.addon: '',
rate: state.rate
});
}
function selfpayTotal() { return state.selfpay.reduce((s,l)=>s+l.amount,0);}
function goodsTotal() { return state.goods.reduce((s,l)=>s+l.amount,0);}
function grandTotal() { const i = insurance(); return (i? i.copay: 0) + selfpayTotal() + goodsTotal();}
// 実費（10%）＋グッズ（品目ごとの税率）の税率別内訳
function currentTaxBreakdown() {
  return C.taxBreakdown([
    ...state.selfpay.map(l => ({ amount: l.amount, taxRate: 10 })),
    ...state.goods.map(l => ({ amount: l.amount, taxRate: l.taxRate }))
  ]);
}
function addGoods(name, unitPrice, taxRate) {
  const hit = state.goods.find(l => l.name === name && l.unitPrice === unitPrice && l.taxRate === taxRate);
  if (hit) { hit.quantity++; hit.amount = hit.unitPrice * hit.quantity; }
  else state.goods.push({ name, unitPrice, quantity: 1, taxRate, amount: unitPrice });
  render();
}
function renderGoodsPresets() {
  $('#goods-grid').innerHTML = goodsPresets.map((g,i) =>
    `<div class="goods-item"><button data-goods="${i}"><b>${g.name}${g.taxRate===8?' ※':''}</b><span>${g.amount ? yen(g.amount) + '（税込）' : '税込価格を設定'}</span></button>` +
    `<button class="price-edit" data-goods-edit="${i}">価格変更</button></div>`).join('');
  document.querySelectorAll('[data-goods]').forEach(b => b.onclick = () => {
    const g = goodsPresets[+b.dataset.goods];
    if (!g.amount) { editGoodsPrice(+b.dataset.goods, true); return; }
    addGoods(g.name, g.amount, g.taxRate);
  });
  document.querySelectorAll('[data-goods-edit]').forEach(b => b.onclick = () => editGoodsPrice(+b.dataset.goodsEdit, false));
}
function editGoodsPrice(i, addAfter) {
  const g = goodsPresets[i];
  const input = prompt(g.name + 'の税込価格を入力してください（円）', g.amount || '');
  if (input === null) return;
  const amount = Math.round(+input);
  if (!(amount > 0)) { alert('価格は1円以上で入力してください'); return; }
  g.amount = amount; saveGoodsPresets(); renderGoodsPresets(); renderRecentNames();
  if (addAfter) addGoods(g.name, g.amount, g.taxRate); else render();
}

// ── 接骨院ツール連携 ─────────────────────────────────────────
// 接続先・トークンは設定で持つ。未接続時はローカル保存＋JSON書き出しにフォールバック。
// トークンは Supabase Auth のアクセストークン。service_roleキーは入れない。
const API_LS_KEY = 'ball-register-api-v1';
function loadApiConfig() {
  try { return JSON.parse(localStorage.getItem(API_LS_KEY)) || { baseUrl: '', token: '' }; }
  catch { return { baseUrl: '', token: '' }; }
}
let apiConfig = loadApiConfig();
// 同一オリジン配信（接骨院ツールの /register 画面）では接続先は自動で自サイト、
// 認証は管理者ログインのCookieセッションを使う（トークン手貼り不要）。
if (!apiConfig.baseUrl && (location.protocol || '').startsWith('http')) apiConfig.baseUrl = location.origin;
function apiConfigured() { return !!apiConfig.baseUrl; }
function setApiStatus(msg) { const el = $('#api-status'); if (el) el.textContent = msg; }
async function apiFetch(path, options) {
  const res = await fetch(apiConfig.baseUrl.replace(/\/+$/, '') + path, {
    ...(options || {}),
    headers: {
      'Content-Type': 'application/json',
      ...(apiConfig.token ? { 'Authorization': 'Bearer ' + apiConfig.token } : {}),
      ...((options && options.headers) || {})
    }
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) throw new Error(data.error || ('HTTP ' + res.status));
  return data;
}
function selectPatient(sel) {
  state.selected = sel && sel.customer_id ? sel : null;
  $('#patient-name').value = sel ? sel.customer_name : '';
  $('#selected-patient').textContent = state.selected
    ? '選択中: ' + sel.customer_name + (sel.medical_record_number ? '（カルテ番号 ' + sel.medical_record_number + '）' : '') +
      (sel.appointment_id ? '／今日の予約と紐付け' : '')
    : '';
  render();
}
function renderReservations(appointments) {
  const el = $('#reservation-list');
  if (!appointments || appointments.length === 0) {
    el.innerHTML = '<div class="note">今日の予約はありません</div>';
    return;
  }
  el.innerHTML = appointments.map((a, i) => {
    const time = a.start_time ? new Date(a.start_time).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Tokyo' }) : '';
    const sub = [time, a.course_name, a.medical_record_number ? 'カルテ ' + a.medical_record_number : ''].filter(Boolean).join('／');
    return `<button data-reservation="${i}">${a.customer_name} 様<small>${sub}</small></button>`;
  }).join('');
  el.querySelectorAll('[data-reservation]').forEach(b => b.onclick = () => {
    selectPatient(appointments[+b.dataset.reservation]);
  });
}
function renderMenu() {
  $('#menu-grid').innerHTML = menuItems.map((m, i) =>
    `<button data-menu="${i}"><b>${m.name}</b><span>${m.amount ? yen(m.amount) : '金額を入力'}</span></button>`).join('');
  document.querySelectorAll('[data-menu]').forEach(b => b.onclick = () => {
    const m = menuItems[+b.dataset.menu];
    let amount = m.amount;
    if (!amount) {
      const input = prompt(m.name + 'の税込金額を入力してください（円）', '');
      if (input === null) return;
      amount = Math.round(+input);
      if (!(amount > 0)) { alert('金額は1円以上で入力してください'); return; }
    }
    state.selfpay.push({ name: m.name, amount, course_id: m.course_id || null });
    render();
  });
}
function applyBootstrap(data) {
  // 院が切り替わったら端末内の保存スコープも切り替える（他院と混ぜない）
  if (data.clinic && data.clinic.id && data.clinic.id !== currentClinicId) {
    currentClinicId = data.clinic.id;
    localStorage.setItem('ball-register-current-clinic', currentClinicId);
    state.selected = null; state.selfpay = []; state.goods = [];
    goodsPresets = loadGoodsPresets();
    renderRecentNames();
  }
  if (data.clinic) {
    if (data.clinic.name) { CLINIC.name = data.clinic.name; $('#clinic-title').textContent = data.clinic.name; document.title = data.clinic.name + ' レジ（試作）'; }
    if (data.clinic.address) { CLINIC.address = data.clinic.address; CLINIC.addressLine = data.clinic.address; }
    if (data.clinic.phone) CLINIC.tel = data.clinic.phone;
    if (data.clinic.register_no) CLINIC.registerNo = data.clinic.register_no;
    if (data.clinic.invoice_no) { CLINIC.invoiceNo = data.clinic.invoice_no; $('#invoice-no').value = CLINIC.invoiceNo; }
  }
  if (Array.isArray(data.menus) && data.menus.length > 0) {
    menuItems = data.menus.map(m => ({ name: m.name, amount: m.price, course_id: m.course_id }));
    renderMenu();
  }
  if (Array.isArray(data.goods) && data.goods.length > 0) {
    // 院設定のグッズ価格を優先。価格未設定の品は端末で設定済みの価格を残す
    goodsPresets = data.goods.map(g => {
      const local = goodsPresets.find(x => x.name === g.name);
      return { name: g.name, amount: g.amount || (local && local.amount) || null, taxRate: g.taxRate || 10 };
    });
    saveGoodsPresets();
  }
  renderGoodsPresets();
  renderReservations(data.appointments || []);
  setApiStatus('接続済み: ' + CLINIC.name + '／今日の予約 ' + (data.appointments || []).length + '件' +
    (data.clinic && data.clinic.sales_input_mode === 'tally' ? '（日計表モード）' : '（患者ごとモード）'));
  render();
}
async function refreshBootstrap() {
  if (!apiConfigured()) { setApiStatus('未接続です（ローカル保存のみ）'); return; }
  try {
    const date = $('#service-date').value || todayStr();
    const data = await apiFetch('/api/register/bootstrap?date=' + encodeURIComponent(date));
    applyBootstrap(data);
  } catch (e) {
    setApiStatus('接続できませんでした: ' + e.message + '（ローカル保存で続けられます）');
  }
}
function updateTx(id, patch) {
  const list = loadTx();
  const t = list.find(x => x.id === id);
  if (t) { Object.assign(t, patch); saveTx(list); }
  return t;
}
async function sendTx(tx) {
  const data = await apiFetch('/api/register/transactions', {
    method: 'POST',
    body: JSON.stringify(C.buildRegisterPayload(tx))
  });
  const updated = updateTx(tx.id, {
    sync_status: 'synced', synced: true,
    server_transaction_id: data.transaction_id,
    receipt_no: data.receipt_no || tx.receipt_no,
    sync_error: null
  });
  if (lastReceiptTx && lastReceiptTx.id === tx.id && updated) {
    lastReceiptTx = updated;
    $('#receipt-paper').innerHTML = receiptHtml(updated);
  }
  return data;
}
async function resendPending() {
  if (!apiConfigured()) { setApiStatus('未接続のため再送できません'); return; }
  const list = loadTx();
  let sent = 0, failed = 0;
  for (const tx of list) {
    try {
      if (tx.sync_status === 'pending') { await sendTx(tx); sent++; }
      const cur = loadTx().find(x => x.id === tx.id);
      if (cur && cur.void_sync_status === 'pending' && cur.server_transaction_id) {
        await apiFetch('/api/register/transactions/' + cur.server_transaction_id + '/void', {
          method: 'POST', body: JSON.stringify({ reason: cur.void_reason || null })
        });
        updateTx(tx.id, { void_sync_status: 'synced' });
        sent++;
      }
    } catch (e) {
      failed++;
      updateTx(tx.id, { sync_error: e.message });
    }
  }
  setApiStatus('再送: 成功 ' + sent + '件／失敗 ' + failed + '件');
  renderHistory();
}

function render() {
const date = $('#service-date').value || todayStr();
$('#fee-version').textContent = '料金：' + C.feeMasterFor(date).label;
const ins = insurance();
const det = $('#insurance-detail');
if (!ins) {
det.innerHTML = '<div class="note">保険なし（実費のみ）</div>';
} else {
det.innerHTML = ins.lines.map(l =>
`<div class="drow"><span>${l.name}${l.note?` <span class="note">${l.note}</span>`:''}</span><span>${yen(l.amount)}</span></div>`
).join('') +
`<div class="drow"><span>療養費 合計</span><span>${yen(ins.total)}</span></div>` +
`<div class="drow"><b>自己負担（${Math.round(ins.rate*10)}割・10円未満四捨五入）</b><b>${yen(ins.copay)}</b></div>` +
`<div class="note">保険者請求分 ${yen(ins.claim)} ／ 四捨五入前 ${yen(Math.round(ins.copayExact))}</div>`;
}
$('#selfpay-list').innerHTML = state.selfpay.map((l,i) =>
`<div class="drow"><span>${l.name}</span><span>${yen(l.amount)} <button class="del" data-del="${i}">削除</button></span></div>`
).join('') || '<div class="note">実費メニューをタップで追加</div>';
document.querySelectorAll('[data-del]').forEach(b => b.onclick = () => {
state.selfpay.splice(+b.dataset.del, 1); render();
});
$('#goods-list').innerHTML = state.goods.map((l,i) =>
`<div class="drow"><span>${l.name}${l.taxRate===8?' ※':''} ${yen(l.unitPrice)}（税込）× ${l.quantity}</span>` +
`<span><button class="qty" data-goods-minus="${i}">−</button> ${yen(l.amount)} <button class="qty" data-goods-plus="${i}">＋</button> ` +
`<button class="del" data-goods-del="${i}">削除</button></span></div>`
).join('') || '<div class="note">グッズをタップで追加（※は軽減税率8%対象）</div>';
document.querySelectorAll('[data-goods-plus]').forEach(b => b.onclick = () => {
const l = state.goods[+b.dataset.goodsPlus]; l.quantity++; l.amount = l.unitPrice * l.quantity; render();
});
document.querySelectorAll('[data-goods-minus]').forEach(b => b.onclick = () => {
const l = state.goods[+b.dataset.goodsMinus];
if (l.quantity > 1) { l.quantity--; l.amount = l.unitPrice * l.quantity; } else state.goods.splice(+b.dataset.goodsMinus, 1);
render();
});
document.querySelectorAll('[data-goods-del]').forEach(b => b.onclick = () => {
state.goods.splice(+b.dataset.goodsDel, 1); render();
});

const insCopay = ins? ins.copay: 0, sp = selfpayTotal(), gd = goodsTotal(), total = insCopay + sp + gd;
$('#t-insurance').textContent = yen(insCopay);
$('#t-selfpay').textContent = yen(sp);
$('#t-goods').textContent = yen(gd);
$('#t-total').textContent = yen(total);
const breakdown = currentTaxBreakdown();
$('#t-note').textContent = breakdown.length
  ? '税込（' + breakdown.map(b => b.rate + '%対象 ' + yen(b.total) + '・内消費税 ' + yen(b.tax)).join('／') + '）／保険分は非課税'
  : '保険分は非課税';
$('#cash-box').style.display = state.pay === 'cash'? '': 'none';
const tendered = state.tendered === ''? null: +state.tendered;
const change = C.calcChange(total, tendered);
$('#t-change').textContent = change == null? '—': yen(change);
$('#t-change').style.color = (change!= null && change < 0)? '#b91c1c': '';
$('#checkout').disabled = total <= 0 || (state.pay === 'cash' && tendered!= null && change < 0);
}

function selectRow(rowId, attr, value, apply) {
document.querySelectorAll('#'+rowId+' button').forEach(b => {
b.onclick = () => {
document.querySelectorAll('#'+rowId+' button').forEach(x => x.classList.remove('sel'));
b.classList.add('sel'); apply(b.dataset[attr]); render();
};
});
}

function receiptLines(tx) {
  // 現行レシート（2026-12-17写真）を土台にした形式
  const L = [];
  const add = (text, align='l', bold=false, big=false) => L.push({text, align, bold, big});
  add(CLINIC.name, 'c', true, true);
  add('[領収書]', 'c');
  add(CLINIC.addressLine, 'c');
  add('TEL:' + CLINIC.tel, 'c');
  if (CLINIC.invoiceNo) add('登録番号 ' + CLINIC.invoiceNo, 'c');
  add(tx.datetime);
  add('レジ:' + CLINIC.registerNo + '  担当:' + CLINIC.staffNo);
  add('取引No:' + tx.receipt_no);
  if (tx.customer_name) add(tx.customer_name + ' 様');
  add('ご来院ありがとうございました', 'c');
  add('-'.repeat(32));
  let points = 0;
  if (tx.insurance) {
    add('[保険施術]（非課税）', 'l', true);
    tx.insurance.lines.forEach(l => add('　' + l.name + '　' + yen(l.amount)));
    add('　療養費 合計　' + yen(tx.insurance.total));
    add('　自己負担（' + Math.round(tx.insurance.rate*10) + '割）　' + yen(tx.insurance.copay), 'l', true);
    points++;
  }
  tx.selfpay_lines.forEach(l => { add(l.name + '　' + yen(l.amount) + '　1点'); points++; });
  (tx.goods_lines || []).forEach(l => {
    add(l.name + (l.taxRate === 8 ? ' ※' : '') + '　' + yen(l.unitPrice) + '×' + l.quantity + '　' + yen(l.amount));
    points += l.quantity;
  });
  if ((tx.goods_lines || []).some(l => l.taxRate === 8)) add('※印は軽減税率（8%）対象です');
  add('-'.repeat(32));
  add('小計　' + points + '点　' + yen(tx.total_amount));
  add('合計　' + yen(tx.total_amount), 'r', true, true);
  const breakdown = tx.tax_breakdown || (tx.self_pay_amount > 0
    ? [{ rate: 10, total: tx.self_pay_amount, tax: tx.tax_amount }] : []);
  breakdown.forEach(b => {
    add('(' + b.rate + '%' + (b.rate === 8 ? '軽減税率' : '標準') + '対象　' + yen(b.total) + ')', 'r');
    add('( 内消費税等　' + yen(b.tax) + ')', 'r');
  });
  if (breakdown.length) add('(内消費税等 合計　' + yen(tx.tax_amount) + ')', 'r');
  if (tx.insurance) add('(保険分・非課税対象　' + yen(tx.insurance.copay) + ')', 'r');
  add(PAY_LABEL[tx.tender_type] + '　' + yen(tx.total_amount));
  if (tx.tender_type === 'cash' && tx.received_amount != null) {
    add('お預り　' + yen(tx.received_amount), 'l', true);
    add('お釣り　' + yen(tx.change_amount), 'l', true);
  }
  add('上記正に領収いたしました', 'c');
  if (tx.insurance) {
    add('明細書は施術内容に関する情報が', 'c');
    add('記載されるものです。', 'c');
  }
  return L;
}

function certificateLines(tx) {
  // 別紙・領収書（現行フォーマット準拠）
  const L = [];
  const add = (text, align='l', bold=false, big=false) => L.push({text, align, bold, big});
  add(CLINIC.name, 'c', true, true);
  add(CLINIC.registerNo + '-' + tx.receipt_no.slice(-4), 'r');
  add('会計日：' + tx.sale_date.replace(/-/g,'/'), 'r');
  add('領 収 書', 'c', true, true);
  add((tx.customer_name || '　　　　　') + ' 様', 'l', true, true);
  add('領収金額　' + yen(tx.total_amount) + '-', 'r', true, true);
  const breakdown = tx.tax_breakdown || (tx.self_pay_amount > 0
    ? [{ rate: 10, total: tx.self_pay_amount, tax: tx.tax_amount }] : []);
  breakdown.forEach(b => {
    add('(' + b.rate + '%' + (b.rate === 8 ? '軽減税率' : '標準') + '対象　' + yen(b.total) + ')', 'r');
    add('( 内消費税等　' + yen(b.tax) + ')', 'r');
  });
  if (tx.insurance) add('(保険自己負担・非課税　' + yen(tx.insurance.copay) + ')', 'r');
  if (CLINIC.invoiceNo) add('登録番号 ' + CLINIC.invoiceNo, 'r');
  add('上記正に領収いたしました', 'c');
  const hasGoods = (tx.goods_lines || []).length > 0;
  const hasTreatment = !!tx.insurance || tx.self_pay_amount > 0;
  add('但 ' + (hasGoods && hasTreatment ? '治療費・物品代' : hasGoods ? '物品代' : '治療費') + '　　　　　　　として');
  add(CLINIC.name, 'l', true);
  add(CLINIC.addressLine);
  add('TEL：' + CLINIC.tel);
  add('担当者：');
  add('領収書No:' + tx.receipt_no);
  return L;
}

function receiptHtml(tx) {
const esc = s => s.replace(/&/g,'&amp;').replace(/</g,'&lt;');
return receiptLines(tx).map(l =>
`<div class="${l.align==='c'?'c':l.align==='r'?'r':''}${l.big?' big':''}"${l.bold?' style="font-weight:bold"':''}>${esc(l.text)}</div>`
).join('');
}

function checkout() {
const ins = insurance(), sp = selfpayTotal(), gd = goodsTotal(), total = grandTotal();
const breakdown = currentTaxBreakdown();
const list = loadTx();
const date = $('#service-date').value || todayStr();
const seq = list.filter(t => t.sale_date === date).length + 1;
const tendered = state.pay === 'cash' && state.tendered!== ''? +state.tendered: null;
const now = new Date();
const tx = {
id: uuid(), idempotency_key: uuid(),
receipt_no: date.replace(/-/g,'') + '-' + String(seq).padStart(4,'0'),
sale_date: date,
datetime: now.toLocaleString('ja-JP', {hour12:false}),
customer_name: $('#patient-name').value.trim(),
customer_id: state.selected ? state.selected.customer_id : null,
appointment_id: state.selected ? (state.selected.appointment_id || null) : null,
medical_record_number: state.selected ? (state.selected.medical_record_number || null) : null,
staff_id: state.selected ? (state.selected.staff_id || null) : null,
is_first_visit: state.selected ? !!state.selected.is_first_visit : false,
clinic_id: currentClinicId,
insurance: ins? { lines: ins.lines, total: ins.total, rate: ins.rate,
copay: ins.copay, claim: ins.claim, fee_version: ins.master.version}: null,
insurance_copay_amount: ins? ins.copay: 0,
selfpay_lines: state.selfpay.slice(),
self_pay_amount: sp,
goods_lines: state.goods.map(l => ({ ...l })),
goods_amount: gd,
tax_breakdown: breakdown,
tax_amount: breakdown.reduce((s,b)=>s+b.tax,0),
total_amount: total,
tender_type: state.pay,
received_amount: tendered,
change_amount: tendered!= null? tendered - total: null,
status: 'completed', void_reason: null,
created_at: now.toISOString(), voided_at: null,
synced: false,
sync_status: apiConfigured() ? 'pending' : 'local_only',
server_transaction_id: null, sync_error: null, void_sync_status: null
};
list.push(tx); saveTx(list); rememberName(tx.customer_name);
lastReceiptTx = tx;
$('#receipt-paper').innerHTML = receiptHtml(tx);
$('#receipt-modal').hidden = false;
// 連携先へ送信（失敗しても会計は端末に残り、未送信として再送できる）
if (apiConfigured()) {
  sendTx(tx).catch(e => {
    updateTx(tx.id, { sync_error: e.message });
    setApiStatus('会計の送信に失敗しました（未送信として保存済み）: ' + e.message);
  });
}
// 次の会計へリセット
state.selfpay = []; state.goods = []; state.tendered = ''; $('#tendered').value = '';
selectPatient(null);
render();
}

function renderHistory() {
const list = loadTx();
const date = todayStr();
$('#summary-date').textContent = '（' + date + '）';
const today = list.filter(t => t.sale_date === date && t.status === 'completed');
const sum = f => today.reduce((s,t)=>s+f(t),0);
const byPay = {};
today.forEach(t => { byPay[t.tender_type] = (byPay[t.tender_type]||0) + t.total_amount;});
$('#summary').innerHTML =
`<div class="drow"><span>会計件数</span><span>${today.length}件</span></div>` +
`<div class="drow"><span>保険 自己負担</span><span>${yen(sum(t=>t.insurance_copay_amount))}</span></div>` +
`<div class="drow"><span>実費</span><span>${yen(sum(t=>t.self_pay_amount))}</span></div>` +
`<div class="drow"><span>グッズ</span><span>${yen(sum(t=>t.goods_amount||0))}</span></div>` +
`<div class="drow"><b>合計</b><b>${yen(sum(t=>t.total_amount))}</b></div>` +
Object.keys(byPay).map(k =>
`<div class="drow"><span>　${PAY_LABEL[k]||k}</span><span>${yen(byPay[k])}</span></div>`).join('');
$('#history-list').innerHTML = list.slice().reverse().map(t =>
`<div class="hrow ${t.status==='voided'?'voided':''}">
<span>${t.receipt_no}</span><span>${t.customer_name||'（宛名なし）'} 様</span>
<span>保険 ${yen(t.insurance_copay_amount)} / 実費 ${yen(t.self_pay_amount)}${t.goods_amount ? ' / グッズ ' + yen(t.goods_amount) : ''}</span>
<b>${yen(t.total_amount)}</b><span>${PAY_LABEL[t.tender_type]||t.tender_type}</span>
<span class="sync-badge ${t.sync_status==='synced'?'done':''}">${t.sync_status==='synced'?'送信済み':t.sync_status==='pending'?'未送信':'端末のみ'}</span>
${t.status==='voided'? '<span>取消済み</span>':
`<button data-reprint="${t.id}">再印刷</button><button class="void-btn" data-void="${t.id}">取消</button>`}
</div>`).join('') || '<div class="note">履歴なし</div>';
document.querySelectorAll('[data-void]').forEach(b => b.onclick = async () => {
if (!confirm('この会計を取り消しますか？（削除はされません）')) return;
const l = loadTx(); const t = l.find(x => x.id === b.dataset.void);
if (t) {
  t.status = 'voided'; t.voided_at = new Date().toISOString();
  if (t.server_transaction_id && apiConfigured()) t.void_sync_status = 'pending';
  saveTx(l);
  if (t.void_sync_status === 'pending') {
    try {
      await apiFetch('/api/register/transactions/' + t.server_transaction_id + '/void', {
        method: 'POST', body: JSON.stringify({ reason: null })
      });
      updateTx(t.id, { void_sync_status: 'synced' });
    } catch (e) {
      setApiStatus('取消の送信に失敗しました（未送信として保存済み）: ' + e.message);
    }
  }
}
renderHistory();
});
document.querySelectorAll('[data-reprint]').forEach(b => b.onclick = () => {
const t = loadTx().find(x => x.id === b.dataset.reprint);
if (t) { lastReceiptTx = t; $('#receipt-paper').innerHTML = receiptHtml(t); $('#receipt-modal').hidden = false;}
});
}

function exportJson() {
// 接骨院ツール連携 register_transactions 形式（連携設計メモはREADME）
const rows = loadTx().map(t => ({
  ...C.buildRegisterPayload(t),
  receipt_no: t.receipt_no,
  status: t.status,
  sync_status: t.sync_status || 'local_only'
}));
const blob = new Blob([JSON.stringify({ register_transactions: rows}, null, 2)],
{ type: 'application/json'});
const a = document.createElement('a');
a.href = URL.createObjectURL(blob);
a.download = 'register_transactions_' + todayStr() + '.json';
a.click(); URL.revokeObjectURL(a.href);
}

// 初期化
$('#service-date').value = todayStr();
$('#service-date').onchange = render;
renderMenu();
renderGoodsPresets();
renderRecentNames();
$('#patient-name').addEventListener('input', () => {
  // 手入力で名前が変わったら予約紐付けは外す（別人の会計に紐付けない）
  if (state.selected && $('#patient-name').value.trim() !== state.selected.customer_name) {
    state.selected = null;
    $('#selected-patient').textContent = '';
  }
});
$('#patient-search-btn').onclick = async () => {
  const q = $('#patient-search').value.trim();
  const box = $('#patient-search-results');
  if (!q) return;
  if (!apiConfigured()) { box.innerHTML = '<div class="note">患者検索には接骨院ツール接続が必要です</div>'; return; }
  try {
    const data = await apiFetch('/api/register/customers?q=' + encodeURIComponent(q));
    if (!data.customers.length) { box.innerHTML = '<div class="note">見つかりませんでした</div>'; return; }
    box.innerHTML = data.customers.map((c, i) =>
      `<button data-search-result="${i}">${c.customer_name} 様<small>${c.medical_record_number ? 'カルテ ' + c.medical_record_number : ''}</small></button>`).join('');
    box.querySelectorAll('[data-search-result]').forEach(b => b.onclick = () => {
      selectPatient(data.customers[+b.dataset.searchResult]);
      box.innerHTML = '';
    });
  } catch (e) {
    box.innerHTML = '<div class="note">検索に失敗しました: ' + e.message + '</div>';
  }
};
$('#api-base').value = apiConfig.baseUrl || '';
$('#api-token').value = apiConfig.token || '';
$('#api-save').onclick = () => {
  apiConfig = { baseUrl: $('#api-base').value.trim(), token: $('#api-token').value.trim() };
  localStorage.setItem(API_LS_KEY, JSON.stringify(apiConfig));
  refreshBootstrap();
};
$('#api-refresh').onclick = refreshBootstrap;
$('#api-resend').onclick = resendPending;
if (apiConfigured() && !location.search.includes('demo')) refreshBootstrap();
else setApiStatus(apiConfigured() ? '' : '未接続です（ローカル保存のみ）');
$('#goods-custom-add').onclick = () => {
const name = $('#goods-custom-name').value.trim() || 'その他グッズ';
const amount = Math.round(+$('#goods-custom-amount').value);
const taxRate = +$('#goods-custom-tax').value;
if (amount > 0) { addGoods(name, amount, taxRate); $('#goods-custom-name').value=''; $('#goods-custom-amount').value=''; }
};
$('#custom-add').onclick = () => {
const name = $('#custom-name').value.trim() || 'その他';
const amount = +$('#custom-amount').value;
if (amount > 0) { state.selfpay.push({ name, amount}); $('#custom-name').value=''; $('#custom-amount').value=''; render();}
};
selectRow('visit-row', 'visit', null, v => state.visit = v);
selectRow('sites-row', 'sites', null, v => state.sites = +v);
selectRow('addon-row', 'addon', null, v => state.addon = v);
selectRow('rate-row', 'rate', null, v => state.rate = +v);
selectRow('pay-row', 'pay', null, v => state.pay = v);
document.querySelectorAll('#proc-row button').forEach(b => b.onclick = () => {
const k = b.dataset.proc; state[k] =!state[k]; b.classList.toggle('sel', state[k]); render();
});
document.querySelectorAll('#tender-quick button').forEach(b => b.onclick = () => {
state.tendered = b.dataset.tender === 'exact'? String(grandTotal()): b.dataset.tender;
$('#tendered').value = state.tendered; render();
});
$('#tendered').oninput = e => { state.tendered = e.target.value; render();};
$('#checkout').onclick = checkout;
$('#clear').onclick = () => { state.selfpay = []; state.goods = []; state.tendered=''; $('#tendered').value=''; selectPatient(null); render();};
$('#receipt-close').onclick = () => $('#receipt-modal').hidden = true;
$('#receipt-print').onclick = () => {
  if (!lastReceiptTx) return;
  // Androidアプリ内ではBluetoothプリンター（TM-T20II）へ直接印刷
  const bridge = window.AndroidPrint || (window.parent && window.parent.AndroidPrint);
  if (bridge && bridge.printBase64) {
    try {
      const bytes = E.buildRasterEscPos({ lines: receiptLines(lastReceiptTx) });
      let bin = '';
      bytes.forEach(b => bin += String.fromCharCode(b));
      bridge.printBase64(btoa(bin));
      return;
    } catch (e) { alert('印刷データの作成に失敗しました: ' + e.message); return; }
  }
  window.print();
};
$('#receipt-escpos').onclick = () => {
if (!lastReceiptTx) return;
const bytes = E.buildRasterEscPos({ lines: receiptLines(lastReceiptTx)});
const blob = new Blob([bytes], { type: 'application/octet-stream'});
const a = document.createElement('a');
a.href = URL.createObjectURL(blob);
a.download = 'receipt_' + lastReceiptTx.receipt_no + '.escpos.bin';
a.click(); URL.revokeObjectURL(a.href);
};
$('#tab-register').onclick = () => {
$('#view-register').hidden = false; $('#view-history').hidden = true;
$('#tab-register').classList.add('active'); $('#tab-history').classList.remove('active');
};
$('#tab-history').onclick = () => {
$('#view-register').hidden = true; $('#view-history').hidden = false;
$('#tab-history').classList.add('active'); $('#tab-register').classList.remove('active');
renderHistory();
};
$('#export-json').onclick = exportJson;
$('#invoice-no').value = CLINIC.invoiceNo;
$('#invoice-save').onclick = () => {
  CLINIC.invoiceNo = $('#invoice-no').value.trim();
  localStorage.setItem('ball-register-invoice-no', CLINIC.invoiceNo);
  alert(CLINIC.invoiceNo ? '登録番号を印字します' : '登録番号は印字しません');
};
render();

// プレビュー用デモ（?demo でサンプル会計を表示。?demo=receipt で領収書も開く）
if (location.search.includes('demo')) {
  renderReservations([
    { appointment_id: 'demo-1', customer_id: 'demo-c1', customer_name: '山田 太郎', medical_record_number: '123', start_time: new Date().toISOString(), course_name: '基本施術（サンプル）' },
    { appointment_id: 'demo-2', customer_id: 'demo-c2', customer_name: '佐藤 花子', medical_record_number: '124', start_time: new Date().toISOString(), course_name: '保険施術（サンプル）' }
  ]);
  $('#patient-name').value = '山田 太郎';
  state.sites = 2; state.onan = true; state.denryo = true;
  document.querySelector('[data-sites="2"]').classList.add('sel');
  document.querySelector('[data-sites="1"]').classList.remove('sel');
  document.querySelector('[data-proc="onan"]').classList.add('sel');
  document.querySelector('[data-proc="denryo"]').classList.add('sel');
  state.selfpay.push({ name: '基本施術', amount: 4000 });
  state.goods.push({ name: 'テーピング', unitPrice: 400, quantity: 1, taxRate: 10, amount: 400 });
  state.tendered = '10000'; $('#tendered').value = '10000';
  render();
  if (location.search.includes('receipt')) checkout();
}
