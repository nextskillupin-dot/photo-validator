/* Photo validator core: pure functions (no DOM) so they can be unit-tested in Node.
   Loaded in the browser as window.PV, in Node via require(). */
(function (root) {
  "use strict";

  // Sizes below are widely published specs, but portals change them: the UI always tells the user to confirm.
  var PRESETS = {
    us_2x2:     { label: "US passport / visa (2 x 2 in)",            wMm: 50.8, hMm: 50.8, dpi: 300, minKB: 0,  maxKB: 240, note: "Square, 51 x 51 mm; head 25-35 mm." },
    eu_35x45:   { label: "Schengen / UK / EU style (35 x 45 mm)",     wMm: 35,   hMm: 45,   dpi: 300, minKB: 0,  maxKB: 0,   note: "Most EU-style passport photos." },
    in_passport:{ label: "India passport (35 x 45 mm)",               wMm: 35,   hMm: 45,   dpi: 300, minKB: 0,  maxKB: 250, note: "Confirm size and KB limit on the Passport Seva upload page." },
    in_evisa:   { label: "India e-Visa (2 x 2 in, 10-1000 KB)",       wMm: 50.8, hMm: 50.8, dpi: 300, minKB: 10, maxKB: 1000, note: "Square JPEG; confirm pixel range on the e-Visa site." },
    cn_visa:    { label: "China visa (33 x 48 mm)",                   wMm: 33,   hMm: 48,   dpi: 300, minKB: 0,  maxKB: 0,   note: "Confirm with the embassy / online system." },
    ca_50x70:   { label: "Canada passport (50 x 70 mm)",              wMm: 50,   hMm: 70,   dpi: 300, minKB: 0,  maxKB: 0,   note: "Confirm with IRCC." },
    custom:     { label: "Custom size",                               wMm: 35,   hMm: 45,   dpi: 300, minKB: 0,  maxKB: 0,   note: "Enter the exact size the portal asks for." }
  };

  function targetPx(wMm, hMm, dpi) {
    return { w: Math.round(wMm / 25.4 * dpi), h: Math.round(hMm / 25.4 * dpi) };
  }

  // Source rectangle that covers the target aspect. zoom >= 1; pan in [-1, 1] moves within the spare area.
  function coverRect(srcW, srcH, tw, th, zoom, panX, panY) {
    zoom = Math.max(1, zoom || 1);
    var ta = tw / th, sa = srcW / srcH, cw, ch;
    if (sa > ta) { ch = srcH; cw = ch * ta; } else { cw = srcW; ch = cw / ta; }
    cw /= zoom; ch /= zoom;
    var spareX = srcW - cw, spareY = srcH - ch;
    var x = spareX / 2 + (clamp(panX || 0, -1, 1) * spareX / 2);
    var y = spareY / 2 + (clamp(panY || 0, -1, 1) * spareY / 2);
    return { x: x, y: y, w: cw, h: ch };
  }
  function clamp(v, a, b) { return Math.min(b, Math.max(a, v)); }

  // RGBA ImageData-like {data,width,height}. Looks at the outer ring (top and sides) where background should be.
  function backgroundCheck(img) {
    var d = img.data, W = img.width, H = img.height, band = Math.max(2, Math.round(Math.min(W, H) * 0.06));
    var n = 0, white = 0, sumL = 0;
    for (var y = 0; y < H; y++) {
      for (var x = 0; x < W; x++) {
        var inBand = y < band || x < band || x >= W - band;
        if (!inBand) continue;
        var i = (y * W + x) * 4, r = d[i], g = d[i + 1], b = d[i + 2];
        var mx = Math.max(r, g, b), mn = Math.min(r, g, b);
        n++; sumL += 0.2126 * r + 0.7152 * g + 0.0722 * b;
        if (mn >= 225 && mx - mn <= 22) white++;
      }
    }
    var ratio = n ? white / n : 0;
    return { whiteRatio: ratio, pass: ratio >= 0.9, warn: ratio >= 0.7 && ratio < 0.9, meanLuma: n ? sumL / n : 0 };
  }

  function luma(d, i) { return 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2]; }

  // Variance of a 4-neighbour Laplacian over the centre 60%: low value = blurry.
  function sharpness(img) {
    var d = img.data, W = img.width, H = img.height;
    var x0 = Math.floor(W * 0.2), x1 = Math.ceil(W * 0.8), y0 = Math.floor(H * 0.2), y1 = Math.ceil(H * 0.8);
    var n = 0, s = 0, s2 = 0;
    for (var y = Math.max(1, y0); y < Math.min(H - 1, y1); y++) {
      for (var x = Math.max(1, x0); x < Math.min(W - 1, x1); x++) {
        var c = luma(d, (y * W + x) * 4);
        var l = luma(d, (y * W + x - 1) * 4) + luma(d, (y * W + x + 1) * 4) + luma(d, ((y - 1) * W + x) * 4) + luma(d, ((y + 1) * W + x) * 4) - 4 * c;
        n++; s += l; s2 += l * l;
      }
    }
    if (!n) return { variance: 0, pass: false };
    var m = s / n, v = s2 / n - m * m;
    return { variance: v, pass: v >= 40 };
  }

  function centreBrightness(img) {
    var d = img.data, W = img.width, H = img.height, n = 0, s = 0;
    for (var y = Math.floor(H * 0.3); y < Math.ceil(H * 0.8); y++)
      for (var x = Math.floor(W * 0.3); x < Math.ceil(W * 0.7); x++) { s += luma(d, (y * W + x) * 4); n++; }
    var m = n ? s / n : 0;
    return { mean: m, pass: m >= 70 && m <= 210 };
  }

  function resolutionCheck(srcW, srcH, rect, tw, th) {
    var scale = Math.min(rect.w / tw, rect.h / th); // >= 1 means source has enough pixels
    return { sourcePxInCrop: Math.round(rect.w) + "x" + Math.round(rect.h), scale: scale, pass: scale >= 1, warn: scale >= 0.75 && scale < 1 };
  }

  function sizeCheck(bytes, minKB, maxKB) {
    var kb = bytes / 1024;
    return { kb: kb, pass: (!minKB || kb >= minKB) && (!maxKB || kb <= maxKB) };
  }

  // Highest JPEG quality whose output fits maxBytes. encode(q) -> byte length. Binary search, 8 steps.
  function fitQuality(encode, maxBytes) {
    if (!maxBytes) return { q: 0.92, bytes: encode(0.92), fits: true };
    var lo = 0.3, hi = 0.95, best = null, b;
    b = encode(hi);
    if (b <= maxBytes) return { q: hi, bytes: b, fits: true };
    for (var i = 0; i < 8; i++) {
      var mid = (lo + hi) / 2; b = encode(mid);
      if (b <= maxBytes) { best = { q: mid, bytes: b, fits: true }; lo = mid; } else { hi = mid; }
    }
    return best || { q: 0.3, bytes: encode(0.3), fits: encode(0.3) <= maxBytes };
  }

  // Write the DPI into the JPEG's JFIF header so print shops/portals read 300 dpi, not 72/96.
  function setJpegDpi(bytes, dpi) {
    var u = new Uint8Array(bytes);
    if (u[0] !== 0xFF || u[1] !== 0xD8) throw new Error("not a JPEG");
    var hi = (dpi >> 8) & 255, lo = dpi & 255;
    if (u[2] === 0xFF && u[3] === 0xE0 && u[6] === 0x4A && u[7] === 0x46 && u[8] === 0x49 && u[9] === 0x46) {
      u[13] = 1; u[14] = hi; u[15] = lo; u[16] = hi; u[17] = lo;
      return u;
    }
    var app0 = [0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 1, hi, lo, hi, lo, 0, 0];
    var out = new Uint8Array(u.length + app0.length);
    out.set(u.subarray(0, 2), 0); out.set(app0, 2); out.set(u.subarray(2), 2 + app0.length);
    return out;
  }
  function readJpegDpi(u) {
    if (u[2] === 0xFF && u[3] === 0xE0 && u[13] === 1) return (u[14] << 8) | u[15];
    return null;
  }

  // Razorpay Payment Link callback adds these query params after a successful payment.
  // SOFT gate: format check only (no secret on a static page), fine for a Rs 9 impulse tool; see README.
  function parseUnlock(search) {
    var p = {}; String(search || "").replace(/^\?/, "").split("&").forEach(function (kv) {
      if (!kv) return; var i = kv.indexOf("="); p[decodeURIComponent(kv.slice(0, i))] = decodeURIComponent(kv.slice(i + 1));
    });
    var ok = p.razorpay_payment_link_status === "paid" && /^pay_[A-Za-z0-9]{10,}$/.test(p.razorpay_payment_id || "");
    return ok ? { paymentId: p.razorpay_payment_id } : null;
  }

  // Razorpay's dashboard payment links have no redirect option, so the buyer pastes the payment ID from their receipt (pay_xxxxxxxxxxxxxx).
  function validPaymentId(s) { return /^pay_[A-Za-z0-9]{10,}$/.test(String(s || "").trim()); }

  var api = { validPaymentId: validPaymentId, PRESETS: PRESETS, targetPx: targetPx, coverRect: coverRect, backgroundCheck: backgroundCheck, sharpness: sharpness,
    centreBrightness: centreBrightness, resolutionCheck: resolutionCheck, sizeCheck: sizeCheck, fitQuality: fitQuality,
    setJpegDpi: setJpegDpi, readJpegDpi: readJpegDpi, parseUnlock: parseUnlock };
  if (typeof module !== "undefined" && module.exports) module.exports = api; else root.PV = api;
})(typeof window !== "undefined" ? window : this);
