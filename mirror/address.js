'use strict';
/** Solana address validation (spec §4 P0, §12.3): base58 → exactly 32 bytes. */
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

function base58Decode(str) {
  let n = 0n;
  for (const ch of str) {
    const i = B58.indexOf(ch);
    if (i < 0) return null;
    n = n * 58n + BigInt(i);
  }
  const bytes = [];
  while (n > 0n) { bytes.unshift(Number(n & 0xffn)); n >>= 8n; }
  for (const ch of str) { if (ch === '1') bytes.unshift(0); else break; }
  return Uint8Array.from(bytes);
}

/** Returns true only for a base58 string that decodes to 32 bytes. */
function isSolanaAddress(addr) {
  if (typeof addr !== 'string' || addr.length < 32 || addr.length > 44) return false;
  if (!/^[1-9A-HJ-NP-Za-km-z]+$/.test(addr)) return false;
  const b = base58Decode(addr);
  return Boolean(b) && b.length === 32;
}

module.exports = { isSolanaAddress, base58Decode };
