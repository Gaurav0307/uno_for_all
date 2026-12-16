'use strict';

// Lightweight ISO/IEC 18004 QR Code (Byte mode, EC Level L, Versions 1..6) SVG generator.
(function (root, factory) {
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = factory();
  } else {
    root.UnoQR = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const EXP = new Uint8Array(512);
  const LOG = new Uint8Array(256);
  let v = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = v;
    LOG[v] = i;
    v <<= 1;
    if (v & 0x100) v ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];

  function gfMul(a, b) {
    return a === 0 || b === 0 ? 0 : EXP[LOG[a] + LOG[b]];
  }

  function rsGeneratorPoly(ecLen) {
    let poly = [1];
    for (let i = 0; i < ecLen; i++) {
      const next = new Array(poly.length + 1).fill(0);
      const factor = EXP[i];
      for (let j = 0; j < poly.length; j++) {
        next[j] ^= poly[j];
        next[j + 1] ^= gfMul(poly[j], factor);
      }
      poly = next;
    }
    return poly;
  }

  function rsEncode(data, ecLen) {
    const gen = rsGeneratorPoly(ecLen);
    const res = new Uint8Array(data.length + ecLen);
    res.set(data, 0);
    for (let i = 0; i < data.length; i++) {
      const coef = res[i];
      if (coef !== 0) {
        for (let j = 0; j < gen.length; j++) {
          res[i + j] ^= gfMul(gen[j], coef);
        }
      }
    }
    return res.slice(data.length);
  }

  // EC Level L table for Versions 1..6
  const VERSIONS = [
    null,
    { size: 21, totalData: 19, ecPerBlock: 7, blocks: 1, align: [] },
    { size: 25, totalData: 34, ecPerBlock: 10, blocks: 1, align: [6, 18] },
    { size: 29, totalData: 55, ecPerBlock: 15, blocks: 1, align: [6, 22] },
    { size: 33, totalData: 80, ecPerBlock: 20, blocks: 1, align: [6, 26] },
    { size: 37, totalData: 108, ecPerBlock: 26, blocks: 1, align: [6, 30] },
    { size: 41, totalData: 136, ecPerBlock: 18, blocks: 2, align: [6, 34] },
  ];

  function encodeBytes(text) {
    if (typeof TextEncoder !== 'undefined') {
      return Array.from(new TextEncoder().encode(String(text)));
    }
    return Array.from(Buffer.from(String(text), 'utf8'));
  }

  function pickVersion(byteLen) {
    for (let ver = 1; ver < VERSIONS.length; ver++) {
      // Overhead: 4-bit mode + 8-bit count + 4-bit terminator ~= 2 bytes
      if (byteLen + 2 <= VERSIONS[ver].totalData) return ver;
    }
    return 6;
  }

  function buildCodewords(bytes, spec) {
    const bits = [];
    const pushBits = (val, len) => {
      for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1);
    };

    pushBits(0b0100, 4); // Byte mode
    const maxBytes = Math.min(bytes.length, spec.totalData - 2);
    pushBits(maxBytes, 8);
    for (let i = 0; i < maxBytes; i++) pushBits(bytes[i], 8);

    const maxBits = spec.totalData * 8;
    const termLen = Math.min(4, maxBits - bits.length);
    pushBits(0, termLen);
    while (bits.length % 8 !== 0) bits.push(0);

    const data = [];
    for (let i = 0; i < bits.length; i += 8) {
      let b = 0;
      for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j];
      data.push(b);
    }
    let padIdx = 0;
    const pads = [0xec, 0x11];
    while (data.length < spec.totalData) {
      data.push(pads[padIdx % 2]);
      padIdx++;
    }

    const blockLen = spec.totalData / spec.blocks;
    const dataBlocks = [];
    const ecBlocks = [];
    for (let b = 0; b < spec.blocks; b++) {
      const slice = data.slice(b * blockLen, (b + 1) * blockLen);
      dataBlocks.push(slice);
      ecBlocks.push(rsEncode(slice, spec.ecPerBlock));
    }

    const out = [];
    for (let i = 0; i < blockLen; i++) {
      for (let b = 0; b < spec.blocks; b++) out.push(dataBlocks[b][i]);
    }
    for (let i = 0; i < spec.ecPerBlock; i++) {
      for (let b = 0; b < spec.blocks; b++) out.push(ecBlocks[b][i]);
    }
    return out;
  }

  function makeMatrix(size) {
    return Array.from({ length: size }, () => new Int8Array(size).fill(-1));
  }

  function placeFinder(mat, fixed, r0, c0) {
    const size = mat.length;
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = r0 + dr;
        const c = c0 + dc;
        if (r < 0 || r >= size || c < 0 || c >= size) continue;
        const on =
          dr >= 0 &&
          dr <= 6 &&
          dc >= 0 &&
          dc <= 6 &&
          (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
        mat[r][c] = on ? 1 : 0;
        fixed[r][c] = 1;
      }
    }
  }

  function placeAlignment(mat, fixed, r0, c0) {
    if (fixed[r0][c0]) return;
    for (let dr = -2; dr <= 2; dr++) {
      for (let dc = -2; dc <= 2; dc++) {
        const r = r0 + dr;
        const c = c0 + dc;
        const on = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
        mat[r][c] = on ? 1 : 0;
        fixed[r][c] = 1;
      }
    }
  }

  function formatBits(mask) {
    // EC Level L = 01
    let data = (1 << 3) | mask;
    let d = data << 10;
    const poly = 0x537;
    for (let i = 14; i >= 10; i--) {
      if ((d >> i) & 1) d ^= poly << (i - 10);
    }
    return ((data << 10) | d) ^ 0x5412;
  }

  function writeFormat(mat, mask) {
    const size = mat.length;
    const bits = formatBits(mask);
    for (let i = 0; i <= 5; i++) mat[8][i] = (bits >> (14 - i)) & 1;
    mat[8][7] = (bits >> 8) & 1;
    mat[8][8] = (bits >> 7) & 1;
    mat[7][8] = (bits >> 6) & 1;
    for (let i = 9; i <= 14; i++) mat[14 - i][8] = (bits >> (14 - i)) & 1;

    for (let i = 0; i <= 6; i++) mat[size - 1 - i][8] = (bits >> (14 - i)) & 1;
    for (let i = 7; i <= 14; i++) mat[8][size - 15 + i] = (bits >> (14 - i)) & 1;
  }

  function penaltyScore(mat) {
    const n = mat.length;
    let score = 0;
    for (let r = 0; r < n; r++) {
      let run = 1;
      for (let c = 1; c < n; c++) {
        if (mat[r][c] === mat[r][c - 1]) {
          run++;
          if (run === 5) score += 3;
          else if (run > 5) score += 1;
        } else {
          run = 1;
        }
      }
    }
    for (let c = 0; c < n; c++) {
      let run = 1;
      for (let r = 1; r < n; r++) {
        if (mat[r][c] === mat[r - 1][c]) {
          run++;
          if (run === 5) score += 3;
          else if (run > 5) score += 1;
        } else {
          run = 1;
        }
      }
    }
    for (let r = 0; r < n - 1; r++) {
      for (let c = 0; c < n - 1; c++) {
        const s = mat[r][c] + mat[r][c + 1] + mat[r + 1][c] + mat[r + 1][c + 1];
        if (s === 0 || s === 4) score += 3;
      }
    }
    return score;
  }

  function generateMatrix(text) {
    const bytes = encodeBytes(text);
    const ver = pickVersion(bytes.length);
    const spec = VERSIONS[ver];
    const size = spec.size;
    const codewords = buildCodewords(bytes, spec);

    const base = makeMatrix(size);
    const fixed = makeMatrix(size).map((row) => row.fill(0));

    placeFinder(base, fixed, 0, 0);
    placeFinder(base, fixed, 0, size - 7);
    placeFinder(base, fixed, size - 7, 0);

    for (let i = 8; i < size - 8; i++) {
      base[6][i] = i % 2 === 0 ? 1 : 0;
      fixed[6][i] = 1;
      base[i][6] = i % 2 === 0 ? 1 : 0;
      fixed[i][6] = 1;
    }

    for (const r of spec.align) {
      for (const c of spec.align) placeAlignment(base, fixed, r, c);
    }

    // Reserve format strips + dark module
    for (let i = 0; i <= 8; i++) {
      fixed[8][i] = 1;
      fixed[i][8] = 1;
    }
    for (let i = 0; i < 8; i++) {
      fixed[8][size - 1 - i] = 1;
      fixed[size - 1 - i][8] = 1;
    }
    base[size - 8][8] = 1;
    fixed[size - 8][8] = 1;

    // Place data bits
    let bitIdx = 0;
    const totalBits = codewords.length * 8;
    let upward = true;
    for (let right = size - 1; right > 0; right -= 2) {
      if (right === 6) right--;
      for (let step = 0; step < size; step++) {
        const r = upward ? size - 1 - step : step;
        for (let k = 0; k < 2; k++) {
          const c = right - k;
          if (!fixed[r][c]) {
            let bit = 0;
            if (bitIdx < totalBits) {
              bit = (codewords[bitIdx >> 3] >> (7 - (bitIdx & 7))) & 1;
              bitIdx++;
            }
            base[r][c] = bit;
          }
        }
      }
      upward = !upward;
    }

    let bestMat = null;
    let bestScore = Infinity;
    for (let mask = 0; mask < 8; mask++) {
      const m = base.map((row) => Int8Array.from(row));
      for (let r = 0; r < size; r++) {
        for (let c = 0; c < size; c++) {
          if (fixed[r][c]) continue;
          let inv = false;
          switch (mask) {
            case 0: inv = (r + c) % 2 === 0; break;
            case 1: inv = r % 2 === 0; break;
            case 2: inv = c % 3 === 0; break;
            case 3: inv = (r + c) % 3 === 0; break;
            case 4: inv = (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0; break;
            case 5: inv = ((r * c) % 2) + ((r * c) % 3) === 0; break;
            case 6: inv = (((r * c) % 2) + ((r * c) % 3)) % 2 === 0; break;
            case 7: inv = (((r + c) % 2) + ((r * c) % 3)) % 2 === 0; break;
          }
          if (inv) m[r][c] ^= 1;
        }
      }
      writeFormat(m, mask);
      const s = penaltyScore(m);
      if (s < bestScore) {
        bestScore = s;
        bestMat = m;
      }
    }
    return bestMat;
  }

  function toSVG(text, pixelSize = 148) {
    const mat = generateMatrix(text);
    const n = mat.length;
    const quiet = 3;
    const total = n + quiet * 2;
    let d = '';
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) {
        if (mat[r][c] === 1) {
          d += `M${c + quiet},${r + quiet}h1v1h-1z`;
        }
      }
    }
    return (
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" ` +
      `width="${pixelSize}" height="${pixelSize}" shape-rendering="crispEdges" role="img" aria-label="Room QR Code">` +
      `<rect width="${total}" height="${total}" fill="#ffffff" rx="2"/>` +
      `<path d="${d}" fill="#0f172a"/>` +
      `</svg>`
    );
  }

  return { generateMatrix, toSVG };
});
