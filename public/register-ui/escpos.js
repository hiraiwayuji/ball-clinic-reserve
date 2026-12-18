// ESC/POS データ生成（EPSON TM-T20II、80mm、Bluetooth Classic SPP想定）
// ブラウザのWeb BluetoothはSPPに対応しないため、ここではバイト列生成まで。
// 実印刷はネイティブAndroidラッパー（Kotlin BluetoothSocket SPP / Epson ePOS SDK）で送信する。
(function (global) {
  'use strict';
  var ESC = 0x1b, GS = 0x1d;

  // Shift_JIS変換はブラウザ標準に無いため、試作ではUTF-8で生成し注記する。
  // 本番ラッパーではプリンターの漢字モード（FS &）＋Shift_JIS変換を行うこと。
  function textBytes(s) { return Array.from(new TextEncoder().encode(s)); }

  // receipt: { lines: [{text, align:'l'|'c'|'r', bold, big}] }
  function buildEscPos(receipt) {
    var out = [];
    function push() { for (var i = 0; i < arguments.length; i++) out.push(arguments[i]); }
    push(ESC, 0x40);               // 初期化
    push(ESC, 0x74, 0x01);         // 文字コード表（要実機確認）
    receipt.lines.forEach(function (l) {
      push(ESC, 0x61, l.align === 'c' ? 1 : l.align === 'r' ? 2 : 0); // 揃え
      push(ESC, 0x45, l.bold ? 1 : 0);                                  // 太字
      push(GS, 0x21, l.big ? 0x11 : 0x00);                              // 文字サイズ
      out = out.concat(textBytes(l.text + '\n'));
    });
    push(ESC, 0x64, 4);            // 4行送り
    push(GS, 0x56, 0x42, 0x00);    // 部分カット
    return new Uint8Array(out);
  }

  function toHex(bytes) {
    return Array.from(bytes).map(function (b) {
      return b.toString(16).padStart(2, '0');
    }).join(' ');
  }

  // レシートを画像（ラスター）として印刷する方式。日本語フォントをcanvasで描くため
  // Shift_JIS変換やプリンター漢字モードに依存せず文字化けしない。80mm=576ドット。
  function buildRasterEscPos(receipt) {
    if (typeof document === 'undefined') throw new Error('canvasが使えません');
    var W = 576;
    var lines = receipt.lines;
    function lineHeight(l) { return l.big ? 52 : 38; }
    var H = lines.reduce(function (a, l) { return a + lineHeight(l); }, 16);
    var canvas = document.createElement('canvas');
    canvas.width = W; canvas.height = H;
    var ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, W, H);
    ctx.fillStyle = '#000'; ctx.textBaseline = 'top';
    var y = 8;
    lines.forEach(function (l) {
      var size = l.big ? 40 : 28;
      ctx.font = (l.bold ? 'bold ' : '') + size + 'px sans-serif';
      var w = ctx.measureText(l.text).width;
      var x = l.align === 'c' ? Math.max(0, (W - w) / 2) : l.align === 'r' ? Math.max(0, W - w) : 0;
      ctx.fillText(l.text, x, y);
      y += lineHeight(l);
    });
    var img = ctx.getImageData(0, 0, W, H).data;
    var bytesPerRow = W / 8;
    var out = [ESC, 0x40];
    // GS v 0 ラスタービットイメージ（高さは分割して送る）
    var chunkRows = 512;
    for (var y0 = 0; y0 < H; y0 += chunkRows) {
      var rows = Math.min(chunkRows, H - y0);
      out.push(GS, 0x76, 0x30, 0x00,
        bytesPerRow & 0xff, (bytesPerRow >> 8) & 0xff,
        rows & 0xff, (rows >> 8) & 0xff);
      for (var yy = y0; yy < y0 + rows; yy++) {
        for (var xb = 0; xb < bytesPerRow; xb++) {
          var byte = 0;
          for (var bit = 0; bit < 8; bit++) {
            var px = xb * 8 + bit;
            var idx = (yy * W + px) * 4;
            var lum = 0.299 * img[idx] + 0.587 * img[idx + 1] + 0.114 * img[idx + 2];
            if (lum < 160) byte |= (0x80 >> bit);
          }
          out.push(byte);
        }
      }
    }
    out.push(ESC, 0x64, 4);       // 4行送り
    out.push(GS, 0x56, 0x42, 0x00); // 部分カット
    return new Uint8Array(out);
  }

  var api = { buildEscPos: buildEscPos, buildRasterEscPos: buildRasterEscPos, toHex: toHex };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.RegisterEscPos = api;
})(typeof window !== 'undefined' ? window : globalThis);
