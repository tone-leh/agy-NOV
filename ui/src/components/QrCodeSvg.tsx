import React, { useMemo } from 'react';

/**
 * Pure zero-dependency ISO/IEC 18004 QR Code encoder (Byte mode, ECC-L, Versions 1–10).
 * Supports up to 271 UTF-8 bytes — strictly browser-safe (no `node:*` imports, no network calls).
 */

interface QrBlockGroup {
  readonly count: number;
  readonly dataCodewords: number;
}

interface QrVersionSpec {
  readonly version: number;
  readonly size: number;
  readonly totalDataCodewords: number;
  readonly ecCodewordsPerBlock: number;
  readonly groups: readonly QrBlockGroup[];
  readonly alignmentCenters: readonly number[];
}

// ISO/IEC 18004 Table 9 (Error Correction Level L, Versions 1–10) & Annex E alignment coordinates
const QR_VERSION_SPECS: readonly QrVersionSpec[] = [
  {
    version: 1,
    size: 21,
    totalDataCodewords: 19,
    ecCodewordsPerBlock: 7,
    groups: [{ count: 1, dataCodewords: 19 }],
    alignmentCenters: [],
  },
  {
    version: 2,
    size: 25,
    totalDataCodewords: 34,
    ecCodewordsPerBlock: 10,
    groups: [{ count: 1, dataCodewords: 34 }],
    alignmentCenters: [6, 18],
  },
  {
    version: 3,
    size: 29,
    totalDataCodewords: 55,
    ecCodewordsPerBlock: 15,
    groups: [{ count: 1, dataCodewords: 55 }],
    alignmentCenters: [6, 22],
  },
  {
    version: 4,
    size: 33,
    totalDataCodewords: 80,
    ecCodewordsPerBlock: 20,
    groups: [{ count: 1, dataCodewords: 80 }],
    alignmentCenters: [6, 26],
  },
  {
    version: 5,
    size: 37,
    totalDataCodewords: 108,
    ecCodewordsPerBlock: 26,
    groups: [{ count: 1, dataCodewords: 108 }],
    alignmentCenters: [6, 30],
  },
  {
    version: 6,
    size: 41,
    totalDataCodewords: 136,
    ecCodewordsPerBlock: 18,
    groups: [{ count: 2, dataCodewords: 68 }],
    alignmentCenters: [6, 34],
  },
  {
    version: 7,
    size: 45,
    totalDataCodewords: 156,
    ecCodewordsPerBlock: 20,
    groups: [{ count: 2, dataCodewords: 78 }],
    alignmentCenters: [6, 22, 38],
  },
  {
    version: 8,
    size: 49,
    totalDataCodewords: 194,
    ecCodewordsPerBlock: 24,
    groups: [{ count: 2, dataCodewords: 97 }],
    alignmentCenters: [6, 24, 42],
  },
  {
    version: 9,
    size: 53,
    totalDataCodewords: 232,
    ecCodewordsPerBlock: 30,
    groups: [{ count: 2, dataCodewords: 116 }],
    alignmentCenters: [6, 26, 46],
  },
  {
    version: 10,
    size: 57,
    totalDataCodewords: 274,
    ecCodewordsPerBlock: 18,
    groups: [
      { count: 2, dataCodewords: 68 },
      { count: 2, dataCodewords: 69 },
    ],
    alignmentCenters: [6, 28, 50],
  },
];

const MAX_BYTE_PAYLOAD = 271;
const ECC_L_FORMAT_BITS = 0b01; // ISO/IEC 18004 Table 12: L = 01
const QUIET_ZONE_MODULES = 4;

// GF(256) lookup tables with primitive polynomial 0x11d (x^8 + x^4 + x^3 + x^2 + 1)
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) {
      x ^= 0x11d;
    }
  }
  for (let i = 255; i < 512; i += 1) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
})();

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

const rsGenCache = new Map<number, Uint8Array>();

function getReedSolomonGenerator(degree: number): Uint8Array {
  const cached = rsGenCache.get(degree);
  if (cached) return cached;

  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i += 1) {
    const next = new Uint8Array(poly.length + 1);
    const root = GF_EXP[i];
    for (let j = 0; j < poly.length; j += 1) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], root);
    }
    poly = next;
  }
  rsGenCache.set(degree, poly);
  return poly;
}

function computeReedSolomonRemainder(data: Uint8Array, ecCount: number): Uint8Array {
  const gen = getReedSolomonGenerator(ecCount);
  const rem = new Uint8Array(ecCount);
  for (let i = 0; i < data.length; i += 1) {
    const factor = data[i] ^ rem[0];
    for (let j = 0; j < ecCount - 1; j += 1) {
      rem[j] = rem[j + 1];
    }
    rem[ecCount - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecCount; j += 1) {
        rem[j] ^= gfMul(gen[j + 1], factor);
      }
    }
  }
  return rem;
}

function selectVersionSpec(byteLength: number): QrVersionSpec | null {
  if (byteLength <= 0 || byteLength > MAX_BYTE_PAYLOAD) return null;
  for (const spec of QR_VERSION_SPECS) {
    const countBits = spec.version <= 9 ? 8 : 16;
    const requiredBits = 4 + countBits + byteLength * 8;
    if (requiredBits <= spec.totalDataCodewords * 8) {
      return spec;
    }
  }
  return null;
}

function appendBits(target: number[], value: number, bitCount: number): void {
  for (let i = bitCount - 1; i >= 0; i -= 1) {
    target.push((value >>> i) & 1);
  }
}

function buildDataCodewords(payload: Uint8Array, spec: QrVersionSpec): Uint8Array {
  const bits: number[] = [];
  const countBits = spec.version <= 9 ? 8 : 16;
  const totalDataBits = spec.totalDataCodewords * 8;

  // Byte mode indicator (0100) + byte length + UTF-8 payload
  appendBits(bits, 0b0100, 4);
  appendBits(bits, payload.length, countBits);
  for (let i = 0; i < payload.length; i += 1) {
    appendBits(bits, payload[i], 8);
  }

  // Terminator (up to 4 zero bits)
  const terminatorLen = Math.min(4, totalDataBits - bits.length);
  appendBits(bits, 0, terminatorLen);

  // Pad to byte boundary
  const padZeroBits = (8 - (bits.length % 8)) % 8;
  appendBits(bits, 0, padZeroBits);

  const codewords = new Uint8Array(spec.totalDataCodewords);
  let byteIdx = 0;
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0;
    for (let j = 0; j < 8; j += 1) {
      b = (b << 1) | bits[i + j];
    }
    codewords[byteIdx] = b;
    byteIdx += 1;
  }

  // Alternating pad codewords 0xEC / 0x11
  let toggle = true;
  while (byteIdx < spec.totalDataCodewords) {
    codewords[byteIdx] = toggle ? 0xec : 0x11;
    toggle = !toggle;
    byteIdx += 1;
  }

  return codewords;
}

function interleaveBlocksAndEc(dataCodewords: Uint8Array, spec: QrVersionSpec): Uint8Array {
  const dataBlocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];

  let offset = 0;
  let maxDataLen = 0;
  for (const group of spec.groups) {
    for (let i = 0; i < group.count; i += 1) {
      const block = dataCodewords.subarray(offset, offset + group.dataCodewords);
      offset += group.dataCodewords;
      dataBlocks.push(block);
      ecBlocks.push(computeReedSolomonRemainder(block, spec.ecCodewordsPerBlock));
      if (block.length > maxDataLen) {
        maxDataLen = block.length;
      }
    }
  }

  const totalBlocks = dataBlocks.length;
  const totalBytes = spec.totalDataCodewords + totalBlocks * spec.ecCodewordsPerBlock;
  const out = new Uint8Array(totalBytes);
  let outIdx = 0;

  // Interleave data codewords across blocks
  for (let i = 0; i < maxDataLen; i += 1) {
    for (let b = 0; b < totalBlocks; b += 1) {
      if (i < dataBlocks[b].length) {
        out[outIdx] = dataBlocks[b][i];
        outIdx += 1;
      }
    }
  }

  // Interleave error correction codewords across blocks
  for (let i = 0; i < spec.ecCodewordsPerBlock; i += 1) {
    for (let b = 0; b < totalBlocks; b += 1) {
      out[outIdx] = ecBlocks[b][i];
      outIdx += 1;
    }
  }

  return out;
}

function computeFormatBits(mask: number): number {
  const data = (ECC_L_FORMAT_BITS << 3) | (mask & 0b111);
  let rem = data;
  for (let i = 0; i < 10; i += 1) {
    rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function computeVersionBits(version: number): number {
  let rem = version;
  for (let i = 0; i < 12; i += 1) {
    rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
  }
  return (version << 12) | rem;
}

function createBoolMatrix(size: number): boolean[][] {
  return Array.from({ length: size }, () => Array<boolean>(size).fill(false));
}

function drawFormatBits(modules: boolean[][], isFunction: boolean[][], formatBits: number): void {
  const size = modules.length;

  const setFormat = (r: number, c: number, bit: boolean): void => {
    modules[r][c] = bit;
    isFunction[r][c] = true;
  };

  // First copy around top-left finder (ISO/IEC 18004 Fig. 25, bit 0 = LSB .. bit 14 = MSB)
  for (let i = 0; i <= 5; i += 1) {
    setFormat(i, 8, ((formatBits >>> i) & 1) !== 0);
  }
  setFormat(7, 8, ((formatBits >>> 6) & 1) !== 0);
  setFormat(8, 8, ((formatBits >>> 7) & 1) !== 0);
  setFormat(8, 7, ((formatBits >>> 8) & 1) !== 0);
  for (let i = 9; i <= 14; i += 1) {
    setFormat(8, 14 - i, ((formatBits >>> i) & 1) !== 0);
  }

  // Second copy split across top-right (bits 0..7) and bottom-left (bits 8..14)
  for (let i = 0; i <= 7; i += 1) {
    setFormat(8, size - 1 - i, ((formatBits >>> i) & 1) !== 0);
  }
  for (let i = 8; i <= 14; i += 1) {
    setFormat(size - 15 + i, 8, ((formatBits >>> i) & 1) !== 0);
  }
}

function drawFunctionPatterns(spec: QrVersionSpec): {
  modules: boolean[][];
  isFunction: boolean[][];
} {
  const { size, version, alignmentCenters } = spec;
  const modules = createBoolMatrix(size);
  const isFunction = createBoolMatrix(size);

  const setFn = (r: number, c: number, dark: boolean): void => {
    if (r < 0 || r >= size || c < 0 || c >= size) return;
    modules[r][c] = dark;
    isFunction[r][c] = true;
  };

  // 1. Finder patterns (7x7) + 1-module white separators
  const finderOrigins: readonly [number, number][] = [
    [0, 0],
    [0, size - 7],
    [size - 7, 0],
  ];
  for (const [top, left] of finderOrigins) {
    for (let dr = -1; dr <= 7; dr += 1) {
      for (let dc = -1; dc <= 7; dc += 1) {
        const inFinder = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const dark =
          inFinder &&
          (dr === 0 ||
            dr === 6 ||
            dc === 0 ||
            dc === 6 ||
            (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
        setFn(top + dr, left + dc, dark);
      }
    }
  }

  // 2. Alignment patterns (5x5) for Version >= 2
  if (alignmentCenters.length > 0) {
    const first = alignmentCenters[0];
    const last = alignmentCenters[alignmentCenters.length - 1];
    for (const cy of alignmentCenters) {
      for (const cx of alignmentCenters) {
        if (
          (cy === first && cx === first) ||
          (cy === first && cx === last) ||
          (cy === last && cx === first)
        ) {
          continue;
        }
        for (let dr = -2; dr <= 2; dr += 1) {
          for (let dc = -2; dc <= 2; dc += 1) {
            setFn(cy + dr, cx + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
          }
        }
      }
    }
  }

  // 3. Timing patterns (row 6 and column 6)
  for (let i = 8; i < size - 8; i += 1) {
    if (!isFunction[6][i]) {
      setFn(6, i, i % 2 === 0);
    }
    if (!isFunction[i][6]) {
      setFn(i, 6, i % 2 === 0);
    }
  }

  // 4. Fixed Dark Module at (4 * version + 9, 8)
  setFn(4 * version + 9, 8, true);

  // 5. Reserve format information modules (populated per mask later)
  drawFormatBits(modules, isFunction, 0);

  // 6. Version information (18-bit BCH(18, 6)) for Version 7–10
  if (version >= 7) {
    const versionBits = computeVersionBits(version);
    for (let i = 0; i < 18; i += 1) {
      const bit = ((versionBits >>> i) & 1) !== 0;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setFn(a, b, bit); // bottom-left 3x6
      setFn(b, a, bit); // top-right 6x3
    }
  }

  return { modules, isFunction };
}

function drawCodewords(
  modules: boolean[][],
  isFunction: boolean[][],
  codewords: Uint8Array,
): void {
  const size = modules.length;
  const totalBits = codewords.length * 8;
  let bitIndex = 0;
  let upward = true;

  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) {
      right = 5;
    }
    for (let step = 0; step < size; step += 1) {
      const row = upward ? size - 1 - step : step;
      for (let j = 0; j < 2; j += 1) {
        const col = right - j;
        if (!isFunction[row][col]) {
          let dark = false;
          if (bitIndex < totalBits) {
            const byteVal = codewords[bitIndex >>> 3];
            dark = ((byteVal >>> (7 - (bitIndex & 7))) & 1) !== 0;
          }
          modules[row][col] = dark;
          bitIndex += 1;
        }
      }
    }
    upward = !upward;
  }
}

function shouldInvertMask(mask: number, r: number, c: number): boolean {
  switch (mask) {
    case 0:
      return (r + c) % 2 === 0;
    case 1:
      return r % 2 === 0;
    case 2:
      return c % 3 === 0;
    case 3:
      return (r + c) % 3 === 0;
    case 4:
      return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5:
      return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6:
      return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    case 7:
      return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
    default:
      return false;
  }
}

function matchesFinderLikePattern(line: readonly boolean[], start: number): boolean {
  // 10111010000
  const forward =
    line[start] &&
    !line[start + 1] &&
    line[start + 2] &&
    line[start + 3] &&
    line[start + 4] &&
    !line[start + 5] &&
    line[start + 6] &&
    !line[start + 7] &&
    !line[start + 8] &&
    !line[start + 9] &&
    !line[start + 10];
  if (forward) return true;

  // 00001011101
  return (
    !line[start] &&
    !line[start + 1] &&
    !line[start + 2] &&
    !line[start + 3] &&
    line[start + 4] &&
    !line[start + 5] &&
    line[start + 6] &&
    line[start + 7] &&
    line[start + 8] &&
    !line[start + 9] &&
    line[start + 10]
  );
}

function evaluatePenaltyScore(modules: boolean[][]): number {
  const size = modules.length;
  let penalty = 0;

  // Rule 1: Adjacent modules in row/column of the same color (>= 5)
  for (let r = 0; r < size; r += 1) {
    let runColor = modules[r][0];
    let runLen = 1;
    for (let c = 1; c < size; c += 1) {
      if (modules[r][c] === runColor) {
        runLen += 1;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = modules[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }

  for (let c = 0; c < size; c += 1) {
    let runColor = modules[0][c];
    let runLen = 1;
    for (let r = 1; r < size; r += 1) {
      if (modules[r][c] === runColor) {
        runLen += 1;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = modules[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }

  // Rule 2: 2x2 blocks of modules in the same color
  for (let r = 0; r < size - 1; r += 1) {
    for (let c = 0; c < size - 1; c += 1) {
      const color = modules[r][c];
      if (
        color === modules[r][c + 1] &&
        color === modules[r + 1][c] &&
        color === modules[r + 1][c + 1]
      ) {
        penalty += 3;
      }
    }
  }

  // Rule 3: 1:1:3:1:1 finder-like patterns preceded or followed by 4 light modules
  const colBuffer = new Array<boolean>(size);
  for (let r = 0; r < size; r += 1) {
    const row = modules[r];
    for (let c = 0; c <= size - 11; c += 1) {
      if (matchesFinderLikePattern(row, c)) {
        penalty += 40;
      }
    }
  }
  for (let c = 0; c < size; c += 1) {
    for (let r = 0; r < size; r += 1) {
      colBuffer[r] = modules[r][c];
    }
    for (let r = 0; r <= size - 11; r += 1) {
      if (matchesFinderLikePattern(colBuffer, r)) {
        penalty += 40;
      }
    }
  }

  // Rule 4: Proportion of dark modules relative to 50%
  let darkCount = 0;
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) {
      if (modules[r][c]) darkCount += 1;
    }
  }
  const total = size * size;
  const k = Math.floor(Math.abs(darkCount * 20 - total * 10) / total);
  penalty += k * 10;

  return penalty;
}

/**
 * Encodes a UTF-8 string into an ISO/IEC 18004 QR Code boolean matrix (ECC-L, Version 1–10).
 * Returns `null` for empty strings or payloads exceeding 271 UTF-8 bytes.
 */
export function encodeQrMatrix(text: string): boolean[][] | null {
  if (typeof text !== 'string' || text.length === 0) return null;
  const payload = new TextEncoder().encode(text);
  const spec = selectVersionSpec(payload.length);
  if (!spec) return null;

  const dataCodewords = buildDataCodewords(payload, spec);
  const finalCodewords = interleaveBlocksAndEc(dataCodewords, spec);
  const { modules: baseModules, isFunction } = drawFunctionPatterns(spec);
  drawCodewords(baseModules, isFunction, finalCodewords);

  const size = spec.size;
  let bestMask = 0;
  let bestPenalty = Number.POSITIVE_INFINITY;
  let bestMatrix: boolean[][] | null = null;

  for (let mask = 0; mask < 8; mask += 1) {
    const candidate = baseModules.map((row, r) =>
      row.map((val, c) => (!isFunction[r][c] && shouldInvertMask(mask, r, c) ? !val : val)),
    );
    const fnCopy = isFunction.map((row) => row.slice());
    drawFormatBits(candidate, fnCopy, computeFormatBits(mask));
    const penalty = evaluatePenaltyScore(candidate);
    if (penalty < bestPenalty) {
      bestPenalty = penalty;
      bestMask = mask;
      bestMatrix = candidate;
    }
  }

  void bestMask;
  return bestMatrix;
}

function buildCompactSvgPath(matrix: boolean[][], quietZone: number): string {
  const size = matrix.length;
  const segments: string[] = [];

  for (let r = 0; r < size; r += 1) {
    const row = matrix[r];
    let c = 0;
    while (c < size) {
      if (!row[c]) {
        c += 1;
        continue;
      }
      const start = c;
      while (c < size && row[c]) {
        c += 1;
      }
      const runLen = c - start;
      segments.push(`M${start + quietZone} ${r + quietZone}h${runLen}v1h-${runLen}z`);
    }
  }

  return segments.join('');
}

export interface QrCodeSvgProps {
  value: string;
  size?: number;
  label?: string;
  className?: string;
}

export const QrCodeSvg: React.FC<QrCodeSvgProps> = ({
  value,
  size = 160,
  label,
  className,
}) => {
  const rendered = useMemo(() => {
    const matrix = encodeQrMatrix(value);
    if (!matrix) return null;
    const totalModules = matrix.length + QUIET_ZONE_MODULES * 2;
    const pathData = buildCompactSvgPath(matrix, QUIET_ZONE_MODULES);
    return { totalModules, pathData };
  }, [value]);

  if (!rendered) {
    return null;
  }

  const safeSize = Number.isFinite(size) && size > 0 ? Math.round(size) : 160;

  return (
    <svg
      width={safeSize}
      height={safeSize}
      viewBox={`0 0 ${rendered.totalModules} ${rendered.totalModules}`}
      role="img"
      aria-label={label || 'QR Code'}
      shapeRendering="crispEdges"
      className={className}
      style={{ display: 'block', background: '#ffffff' }}
    >
      <rect width={rendered.totalModules} height={rendered.totalModules} fill="#ffffff" />
      <path d={rendered.pathData} fill="#111827" />
    </svg>
  );
};

export default QrCodeSvg;
