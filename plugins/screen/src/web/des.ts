/**
 * Pure TypeScript FIPS 46-3 DES block cipher + RFC 6143 §7.2.2 VNC Authentication.
 * Zero third-party dependencies; operates exclusively in memory.
 */

// prettier-ignore
const IP = [
  58, 50, 42, 34, 26, 18, 10, 2,
  60, 52, 44, 36, 28, 20, 12, 4,
  62, 54, 46, 38, 30, 22, 14, 6,
  64, 56, 48, 40, 32, 24, 16, 8,
  57, 49, 41, 33, 25, 17, 9, 1,
  59, 51, 43, 35, 27, 19, 11, 3,
  61, 53, 45, 37, 29, 21, 13, 5,
  63, 55, 47, 39, 31, 23, 15, 7,
];

// prettier-ignore
const FP = [
  40, 8, 48, 16, 56, 24, 64, 32,
  39, 7, 47, 15, 55, 23, 63, 31,
  38, 6, 46, 14, 54, 22, 62, 30,
  37, 5, 45, 13, 53, 21, 61, 29,
  36, 4, 44, 12, 52, 20, 60, 28,
  35, 3, 43, 11, 51, 19, 59, 27,
  34, 2, 42, 10, 50, 18, 58, 26,
  33, 1, 41, 9, 49, 17, 57, 25,
];

// prettier-ignore
const PC1 = [
  57, 49, 41, 33, 25, 17, 9,
  1, 58, 50, 42, 34, 26, 18,
  10, 2, 59, 51, 43, 35, 27,
  19, 11, 3, 60, 52, 44, 36,
  63, 55, 47, 39, 31, 23, 15,
  7, 62, 54, 46, 38, 30, 22,
  14, 6, 61, 53, 45, 37, 29,
  21, 13, 5, 28, 20, 12, 4,
];

// prettier-ignore
const PC2 = [
  14, 17, 11, 24, 1, 5,
  3, 28, 15, 6, 21, 10,
  23, 19, 12, 4, 26, 8,
  16, 7, 27, 20, 13, 2,
  41, 52, 31, 37, 47, 55,
  30, 40, 51, 45, 33, 48,
  44, 49, 39, 56, 34, 53,
  46, 42, 50, 36, 29, 32,
];

// prettier-ignore
const E = [
  32, 1, 2, 3, 4, 5,
  4, 5, 6, 7, 8, 9,
  8, 9, 10, 11, 12, 13,
  12, 13, 14, 15, 16, 17,
  16, 17, 18, 19, 20, 21,
  20, 21, 22, 23, 24, 25,
  24, 25, 26, 27, 28, 29,
  28, 29, 30, 31, 32, 1,
];

// prettier-ignore
const P = [
  16, 7, 20, 21, 29, 12, 28, 17,
  1, 15, 23, 26, 5, 18, 31, 10,
  2, 8, 24, 14, 32, 27, 3, 9,
  19, 13, 30, 6, 22, 11, 4, 25,
];

const SHIFTS = [1, 1, 2, 2, 2, 2, 2, 2, 1, 2, 2, 2, 2, 2, 2, 1];

// prettier-ignore
const SBOX: readonly (readonly number[])[] = [
  [
    14, 4, 13, 1, 2, 15, 11, 8, 3, 10, 6, 12, 5, 9, 0, 7,
    0, 15, 7, 4, 14, 2, 13, 1, 10, 6, 12, 11, 9, 5, 3, 8,
    4, 1, 14, 8, 13, 6, 2, 11, 15, 12, 9, 7, 3, 10, 5, 0,
    15, 12, 8, 2, 4, 9, 1, 7, 5, 11, 3, 14, 10, 0, 6, 13,
  ],
  [
    15, 1, 8, 14, 6, 11, 3, 4, 9, 7, 2, 13, 12, 0, 5, 10,
    3, 13, 4, 7, 15, 2, 8, 14, 12, 0, 1, 10, 6, 9, 11, 5,
    0, 14, 7, 11, 10, 4, 13, 1, 5, 8, 12, 6, 9, 3, 2, 15,
    13, 8, 10, 1, 3, 15, 4, 2, 11, 6, 7, 12, 0, 5, 14, 9,
  ],
  [
    10, 0, 9, 14, 6, 3, 15, 5, 1, 13, 12, 7, 11, 4, 2, 8,
    13, 7, 0, 9, 3, 4, 6, 10, 2, 8, 5, 14, 12, 11, 15, 1,
    13, 6, 4, 9, 8, 15, 3, 0, 11, 1, 2, 12, 5, 10, 14, 7,
    1, 10, 13, 0, 6, 9, 8, 7, 4, 15, 14, 3, 11, 5, 2, 12,
  ],
  [
    7, 13, 14, 3, 0, 6, 9, 10, 1, 2, 8, 5, 11, 12, 4, 15,
    13, 8, 11, 5, 6, 15, 0, 3, 4, 7, 2, 12, 1, 10, 14, 9,
    10, 6, 9, 0, 12, 11, 7, 13, 15, 1, 3, 14, 5, 2, 8, 4,
    3, 15, 0, 6, 10, 1, 13, 8, 9, 4, 5, 11, 12, 7, 2, 14,
  ],
  [
    2, 12, 4, 1, 7, 10, 11, 6, 8, 5, 3, 15, 13, 0, 14, 9,
    14, 11, 2, 12, 4, 7, 13, 1, 5, 0, 15, 10, 3, 9, 8, 6,
    4, 2, 1, 11, 10, 13, 7, 8, 15, 9, 12, 5, 6, 3, 0, 14,
    11, 8, 12, 7, 1, 14, 2, 13, 6, 15, 0, 9, 10, 4, 5, 3,
  ],
  [
    12, 1, 10, 15, 9, 2, 6, 8, 0, 13, 3, 4, 14, 7, 5, 11,
    10, 15, 4, 2, 7, 12, 9, 5, 6, 1, 13, 14, 0, 11, 3, 8,
    9, 14, 15, 5, 2, 8, 12, 3, 7, 0, 4, 10, 1, 13, 11, 6,
    4, 3, 2, 12, 9, 5, 15, 10, 11, 14, 1, 7, 6, 0, 8, 13,
  ],
  [
    4, 11, 2, 14, 15, 0, 8, 13, 3, 12, 9, 7, 5, 10, 6, 1,
    13, 0, 11, 7, 4, 9, 1, 10, 14, 3, 5, 12, 2, 15, 8, 6,
    1, 4, 11, 13, 12, 3, 7, 14, 10, 15, 6, 8, 0, 5, 9, 2,
    6, 11, 13, 8, 1, 4, 10, 7, 9, 5, 0, 15, 14, 2, 3, 12,
  ],
  [
    13, 2, 8, 4, 6, 15, 11, 1, 10, 9, 3, 14, 5, 0, 12, 7,
    1, 15, 13, 8, 10, 3, 7, 4, 12, 5, 6, 11, 0, 14, 9, 2,
    7, 11, 4, 1, 9, 12, 14, 2, 0, 6, 10, 13, 15, 3, 5, 8,
    2, 1, 14, 7, 4, 10, 8, 13, 15, 12, 9, 0, 3, 5, 6, 11,
  ],
];

function getBit(bytes: Uint8Array, bitPos1Based: number): number {
  const idx = bitPos1Based - 1;
  return (bytes[idx >> 3] >> (7 - (idx & 7))) & 1;
}

function permuteBits(src: Uint8Array, table: readonly number[]): Uint8Array {
  const out = new Uint8Array(table.length);
  for (let i = 0; i < table.length; i++) {
    out[i] = getBit(src, table[i]);
  }
  return out;
}

function permuteBitArray(bits: Uint8Array, table: readonly number[]): Uint8Array {
  const out = new Uint8Array(table.length);
  for (let i = 0; i < table.length; i++) {
    out[i] = bits[table[i] - 1];
  }
  return out;
}

function rotateLeft28(bits: Uint8Array, offset: number, shift: number): void {
  for (let s = 0; s < shift; s++) {
    const first = bits[offset];
    for (let i = 0; i < 27; i++) {
      bits[offset + i] = bits[offset + i + 1];
    }
    bits[offset + 27] = first;
  }
}

function buildSubkeys(key8: Uint8Array): Uint8Array[] {
  const cd = permuteBits(key8, PC1); // 56 bits: C (0..27), D (28..55)
  const subkeys: Uint8Array[] = [];
  for (let round = 0; round < 16; round++) {
    const shift = SHIFTS[round];
    rotateLeft28(cd, 0, shift);
    rotateLeft28(cd, 28, shift);
    subkeys.push(permuteBitArray(cd, PC2)); // 48 bits
  }
  return subkeys;
}

function feistel(right32: Uint8Array, subkey48: Uint8Array): Uint8Array {
  const expanded = permuteBitArray(right32, E);
  for (let i = 0; i < 48; i++) {
    expanded[i] ^= subkey48[i];
  }
  const sOut = new Uint8Array(32);
  for (let box = 0; box < 8; box++) {
    const base = box * 6;
    const row = (expanded[base] << 1) | expanded[base + 5];
    const col =
      (expanded[base + 1] << 3) |
      (expanded[base + 2] << 2) |
      (expanded[base + 3] << 1) |
      expanded[base + 4];
    const val = SBOX[box][row * 16 + col];
    const outBase = box * 4;
    sOut[outBase] = (val >> 3) & 1;
    sOut[outBase + 1] = (val >> 2) & 1;
    sOut[outBase + 2] = (val >> 1) & 1;
    sOut[outBase + 3] = val & 1;
  }
  return permuteBitArray(sOut, P);
}

function desRunBlock(block8: Uint8Array, key8: Uint8Array, decrypt: boolean): Uint8Array {
  if (block8.byteLength !== 8 || key8.byteLength !== 8) {
    throw new Error('DES block and key must each be exactly 8 bytes');
  }
  const subkeys = buildSubkeys(key8);
  const permuted = permuteBits(block8, IP);
  let left = permuted.subarray(0, 32);
  let right = permuted.subarray(32, 64);

  for (let round = 0; round < 16; round++) {
    const f = feistel(right, subkeys[decrypt ? 15 - round : round]);
    const nextRight = new Uint8Array(32);
    for (let i = 0; i < 32; i++) {
      nextRight[i] = left[i] ^ f[i];
    }
    left = right;
    right = nextRight;
  }

  // Final swap (R16 || L16) before FP
  const preOutput = new Uint8Array(64);
  preOutput.set(right, 0);
  preOutput.set(left, 32);
  const finalBits = permuteBitArray(preOutput, FP);

  const out = new Uint8Array(8);
  for (let i = 0; i < 64; i++) {
    if (finalBits[i]) {
      out[i >> 3] |= 1 << (7 - (i & 7));
    }
  }
  return out;
}

/** Standard FIPS 46-3 DES ECB single 8-byte block encryption. */
export function desEncryptBlock(block8: Uint8Array, key8: Uint8Array): Uint8Array {
  return desRunBlock(block8, key8, false);
}

/** Standard FIPS 46-3 DES ECB single 8-byte block decryption. */
export function desDecryptBlock(block8: Uint8Array, key8: Uint8Array): Uint8Array {
  return desRunBlock(block8, key8, true);
}

function reverseByteBits(byte: number): number {
  let b = byte & 0xff;
  let out = 0;
  for (let i = 0; i < 8; i++) {
    out = (out << 1) | (b & 1);
    b >>= 1;
  }
  return out;
}

/** Standard fixed VNC passwd file obfuscation key (RFB / d3des convention). */
const VNC_PASSWD_FIXED_KEY = new Uint8Array([23, 82, 107, 6, 35, 78, 88, 7]);

function buildVncFixedKey(): Uint8Array {
  const key = new Uint8Array(8);
  for (let i = 0; i < 8; i++) {
    key[i] = reverseByteBits(VNC_PASSWD_FIXED_KEY[i]);
  }
  return key;
}

/** Encrypt a plaintext VNC password into the standard 8-byte `~/.vnc/passwd` format. */
export function vncObfuscatePasswd(password: string): Uint8Array {
  const plain = new Uint8Array(8);
  const len = Math.min(password.length, 8);
  for (let i = 0; i < len; i++) {
    plain[i] = password.charCodeAt(i) & 0xff;
  }
  const key = buildVncFixedKey();
  try {
    return desEncryptBlock(plain, key);
  } finally {
    plain.fill(0);
    key.fill(0);
  }
}

/** Decode the first 8 bytes of a standard `~/.vnc/passwd` file in memory. */
export function vncDeobfuscatePasswd(obfuscated: Uint8Array): string {
  if (obfuscated.byteLength < 8) {
    throw new Error('VNC passwd payload must be at least 8 bytes');
  }
  const key = buildVncFixedKey();
  const clear = desDecryptBlock(obfuscated.subarray(0, 8), key);
  try {
    let end = clear.byteLength;
    for (let i = 0; i < clear.byteLength; i++) {
      if (clear[i] === 0) {
        end = i;
        break;
      }
    }
    let out = '';
    for (let i = 0; i < end; i++) {
      out += String.fromCharCode(clear[i]);
    }
    return out;
  } finally {
    key.fill(0);
    clear.fill(0);
  }
}

/**
 * Encrypt a 16-byte RFB VNC Authentication challenge using the user password.
 * Per RFB/VNC convention, password is truncated/zero-padded to 8 bytes and each key byte is bit-reversed.
 */
export function vncEncryptChallenge(challenge16: Uint8Array, password: string): Uint8Array {
  if (challenge16.byteLength !== 16) {
    throw new Error('VNC Auth challenge must be exactly 16 bytes');
  }
  const key = new Uint8Array(8);
  const len = Math.min(password.length, 8);
  for (let i = 0; i < len; i++) {
    key[i] = reverseByteBits(password.charCodeAt(i) & 0xff);
  }
  try {
    const out = new Uint8Array(16);
    out.set(desEncryptBlock(challenge16.subarray(0, 8), key), 0);
    out.set(desEncryptBlock(challenge16.subarray(8, 16), key), 8);
    return out;
  } finally {
    key.fill(0);
  }
}
