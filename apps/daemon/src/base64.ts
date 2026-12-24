const PAD_CODE = 61; // '='
const TWO_PAD_TRAILING_CHARS = new Set([65, 81, 103, 119]); // A Q g w
const ONE_PAD_TRAILING_CHARS = new Set([
  65, 69, 73, 77, 81, 85, 89, 99, 103, 107, 111, 115, 119, 48, 52, 56,
]); // A E I M Q U Y c g k o s w 0 4 8

function isBase64AlphabetCode(code: number): boolean {
  return (
    (code >= 65 && code <= 90) || // A-Z
    (code >= 97 && code <= 122) || // a-z
    (code >= 48 && code <= 57) || // 0-9
    code === 43 || // '+'
    code === 47 // '/'
  );
}

/**
 * Validates standard RFC 4648 Base64 syntax (non-empty, length divisible by 4,
 * standard alphabet with at most two trailing `=` pads) using an O(n) char-code
 * scan so multi-megabyte payloads never touch the V8 RegExp engine.
 */
export function isValidBase64(encoded: string): boolean {
  if (typeof encoded !== 'string') return false;
  const len = encoded.length;
  if (len === 0 || (len & 3) !== 0) return false;

  let end = len;
  if (encoded.charCodeAt(end - 1) === PAD_CODE) {
    end--;
    if (encoded.charCodeAt(end - 1) === PAD_CODE) {
      end--;
    }
  }
  if (end === 0) return false;

  for (let i = 0; i < end; i++) {
    if (!isBase64AlphabetCode(encoded.charCodeAt(i))) return false;
  }
  return true;
}

/**
 * Validates canonical RFC 4648 Base64 (no whitespace, valid padding, zeroed
 * trailing pad bits) in O(n) time without RegExp backtracking and returns the
 * exact decoded byte length, or `undefined` if invalid.
 */
export function exactCanonicalBase64ByteLength(encoded: string): number | undefined {
  if (!isValidBase64(encoded)) return undefined;
  const len = encoded.length;
  const padding =
    encoded.charCodeAt(len - 1) === PAD_CODE
      ? encoded.charCodeAt(len - 2) === PAD_CODE
        ? 2
        : 1
      : 0;
  if (padding === 2) {
    if (!TWO_PAD_TRAILING_CHARS.has(encoded.charCodeAt(len - 3))) return undefined;
  } else if (padding === 1) {
    if (!ONE_PAD_TRAILING_CHARS.has(encoded.charCodeAt(len - 2))) return undefined;
  }
  return (len / 4) * 3 - padding;
}
