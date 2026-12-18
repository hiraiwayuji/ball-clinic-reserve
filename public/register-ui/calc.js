// ボール接骨院レジ 計算ロジック（ブラウザ / Node 共用）
// 料金出典: 柔整療養費 2026-07-01改定（保発0601第4号）/ 旧版 2024-06-01改定
(function (global) {
  'use strict';

  // 料金マスタ：施術日で版切り替え。新しい改定は配列の先頭に追加する。
  var FEE_MASTERS = [
    {
      version: '2026-07-01',
      effectiveFrom: '2026-07-01',
      label: '令和8年改定（2026-07-01施術分〜）',
      shoken: 1560,        // 初検料
      saiken: 420,         // 再検料（初回・2回目の後療日）
      shiryo: 770,         // 施療料（打撲・捻挫、初回、1部位）
      koryo: 550,          // 後療料（打撲・捻挫、1部位）
      onan: 80,            // 温罨法料
      reian: 80,           // 冷罨法料
      denryo: 46,          // 電療料（骨折等は80円。試作は打撲・捻挫前提）
      meisai: 10,          // 明細書発行加算（交付のたび）
      addon: { jikangai: 540, kyujitsu: 1560, shinya: 3120 }, // 初検料加算
      // 多部位逓減（後療料・温罨法・冷罨法・電療料）：2部位目80%、3部位目60%、4部位目以降は含む
      siteFactors: [1.0, 0.8, 0.6]
    },
    {
      version: '2024-06-01',
      effectiveFrom: '2024-06-01',
      label: '令和6年改定（2024-06-01〜2026-06-30施術分）※旧版置き場所',
      shoken: 1550,
      saiken: 410,         // 初回後療日のみ
      shiryo: 760,
      koryo: 505,
      onan: 75,
      reian: 85,
      denryo: 33,
      meisai: 10,          // 明細書発行体制加算（月1回）
      addon: { jikangai: 540, kyujitsu: 1550, shinya: 3100 }, // 要確認：旧版加算額は未検証
      siteFactors: [1.0, 1.0, 0.6] // 旧版は3部位目60%のみ
    }
  ];

  function feeMasterFor(dateStr) {
    for (var i = 0; i < FEE_MASTERS.length; i++) {
      if (dateStr >= FEE_MASTERS[i].effectiveFrom) return FEE_MASTERS[i];
    }
    return FEE_MASTERS[FEE_MASTERS.length - 1];
  }

  function roundYen(x) { return Math.round(x); }        // 1円未満四捨五入（部位ごと）
  function round10(x) { return Math.round(x / 10) * 10; } // 窓口10円未満四捨五入

  // 逓減対象項目の部位合計（1〜4部位、4部位目は3部位目までに含む＝0円）
  function siteTotal(unit, sites, factors) {
    var total = 0, detail = [];
    for (var i = 0; i < sites; i++) {
      var f = i < factors.length ? factors[i] : 0;
      var amt = roundYen(unit * f);
      detail.push(amt);
      total += amt;
    }
    return { total: total, detail: detail };
  }

  // 保険計算
  // opts: { date, visit: 'shoken'|'saiken'|'koryo', sites:1-4,
  //         onan, reian, denryo, meisai: bool, addon: ''|'jikangai'|'kyujitsu'|'shinya',
  //         rate: 0|0.1|0.2|0.3 }
  function calcInsurance(opts) {
    var m = feeMasterFor(opts.date);
    var sites = Math.min(4, Math.max(1, opts.sites || 1));
    var lines = [];
    function add(name, amount, note) {
      if (amount > 0) lines.push({ name: name, amount: amount, note: note || '' });
    }
    if (opts.visit === 'shoken') {
      add('初検料', m.shoken);
      if (opts.addon && m.addon[opts.addon]) {
        var addonName = { jikangai: '時間外加算', kyujitsu: '休日加算', shinya: '深夜加算' }[opts.addon];
        add(addonName + '（初検料加算）', m.addon[opts.addon]);
      }
      // 施療料は逓減対象外（逓減は後療料・罨法・電療料）
      add('施療料（打撲・捻挫）×' + sites + '部位', m.shiryo * sites, m.shiryo + '円×' + sites);
    } else {
      if (opts.visit === 'saiken') add('再検料', m.saiken);
      var k = siteTotal(m.koryo, sites, m.siteFactors);
      add('後療料（打撲・捻挫）×' + sites + '部位', k.total,
          sites > 1 ? '部位別 ' + k.detail.join('+') + '円（逓減適用）' : '');
    }
    if (opts.onan) {
      var o = siteTotal(m.onan, sites, m.siteFactors);
      add('温罨法料×' + sites + '部位', o.total, sites > 1 ? '部位別 ' + o.detail.join('+') + '円' : '');
    }
    if (opts.reian) {
      var r = siteTotal(m.reian, sites, m.siteFactors);
      add('冷罨法料×' + sites + '部位', r.total, sites > 1 ? '部位別 ' + r.detail.join('+') + '円' : '');
    }
    if (opts.denryo) {
      var d = siteTotal(m.denryo, sites, m.siteFactors);
      add('電療料×' + sites + '部位', d.total, sites > 1 ? '部位別 ' + d.detail.join('+') + '円' : '');
    }
    if (opts.meisai) add('明細書発行加算', m.meisai);

    var total = lines.reduce(function (s, l) { return s + l.amount; }, 0);
    var copayExact = total * opts.rate;
    var copay = round10(copayExact);
    return {
      master: m, lines: lines, total: total,
      rate: opts.rate, copayExact: copayExact, copay: copay,
      claim: total - copay // 保険者請求分（窓口四捨五入後の差額）
    };
  }

  function calcChange(total, tendered) {
    if (tendered == null || tendered === '') return null;
    return tendered - total;
  }

  // 税込金額から消費税額（内税）。rateは10または8（軽減税率）
  function taxIncluded(taxInclTotal, rate) {
    rate = rate || 10;
    var tax = Math.floor(taxInclTotal * rate / (100 + rate));
    return { tax: tax, excl: taxInclTotal - tax, rate: rate };
  }

  // 税率ごとの内訳。lines: [{amount: 税込金額, taxRate: 10|8}]
  function taxBreakdown(lines) {
    var byRate = {};
    (lines || []).forEach(function (l) {
      var rate = l.taxRate || 10;
      byRate[rate] = (byRate[rate] || 0) + (l.amount || 0);
    });
    return Object.keys(byRate).map(Number).sort(function (a, b) { return b - a; })
      .filter(function (rate) { return byRate[rate] > 0; })
      .map(function (rate) {
        return { rate: rate, total: byRate[rate], tax: taxIncluded(byRate[rate], rate).tax };
      });
  }

  // 接骨院ツール連携API（POST /api/register/transactions）へ送る形に変換する。
  // clinic_id は送らない（サーバーが認証から確定する。他院混入防止）。
  // 冪等キーは端末側で会計確定前に生成したものをそのまま使う（再送でも同じキー）。
  function buildRegisterPayload(tx) {
    var lines = [];
    if (tx.insurance && tx.insurance_copay_amount > 0) {
      lines.push({
        line_type: 'hoken_copay', item_name: '保険施術一部負担金',
        quantity: 1, unit_price: tx.insurance_copay_amount,
        amount: tx.insurance_copay_amount, tax_rate: 0,
        detail: {
          lines: tx.insurance.lines, total: tx.insurance.total,
          rate: tx.insurance.rate, claim: tx.insurance.claim,
          fee_version: tx.insurance.fee_version
        }
      });
    }
    (tx.selfpay_lines || []).forEach(function (l) {
      lines.push({
        line_type: 'jihi', item_name: l.name, quantity: 1,
        unit_price: l.amount, amount: l.amount, tax_rate: 10,
        course_id: l.course_id || null
      });
    });
    (tx.goods_lines || []).forEach(function (l) {
      lines.push({
        line_type: 'goods', item_name: l.name, quantity: l.quantity,
        unit_price: l.unitPrice, amount: l.amount, tax_rate: l.taxRate
      });
    });
    return {
      idempotency_key: tx.idempotency_key,
      sale_date: tx.sale_date,
      customer_name: tx.customer_name,
      customer_id: tx.customer_id || null,
      appointment_id: tx.appointment_id || null,
      medical_record_number: tx.medical_record_number || null,
      staff_id: tx.staff_id || null,
      is_first_visit: !!tx.is_first_visit,
      total_amount: tx.total_amount,
      tender_type: tx.tender_type,
      received_amount: tx.received_amount,
      change_amount: tx.change_amount,
      device_id: tx.device_id || null,
      lines: lines
    };
  }

  var api = {
    FEE_MASTERS: FEE_MASTERS, feeMasterFor: feeMasterFor,
    round10: round10, siteTotal: siteTotal,
    calcInsurance: calcInsurance, calcChange: calcChange, taxIncluded: taxIncluded, taxBreakdown: taxBreakdown,
    buildRegisterPayload: buildRegisterPayload
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.RegisterCalc = api;
})(typeof window !== 'undefined' ? window : globalThis);
