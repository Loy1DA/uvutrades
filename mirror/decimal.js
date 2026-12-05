'use strict';
/**
 * Decimal-safe arithmetic for ledger values (spec §4 P3).
 * A value is { n: BigInt, s: scale } meaning n / 10^s. Add, subtract and
 * multiply are exact. Division rounds half away from zero at `scale`
 * decimal places (default ENGINEER.MIRROR_DIV_SCALE = 40).
 * No parseFloat / Number() on raw strings: toNumber() is the only exit and
 * is used only at the flag-engine boundary.
 */
const { ENGINEER } = require('./config');

const DEC_RE = /^(-?)(\d+)(?:\.(\d+))?$/;

function parse(str) {
  if (typeof str !== 'string' || !DEC_RE.test(str)) {
    throw new TypeError(`not a decimal string: ${JSON.stringify(String(str).slice(0, 40))}`);
  }
  const [, sign, int, frac = ''] = str.match(DEC_RE);
  let n = BigInt(int + frac);
  if (sign) n = -n;
  return { n, s: frac.length };
}

const P10 = (k) => 10n ** BigInt(k);
function align(a, b) {
  if (a.s === b.s) return [a.n, b.n, a.s];
  if (a.s > b.s) return [a.n, b.n * P10(a.s - b.s), a.s];
  return [a.n * P10(b.s - a.s), b.n, b.s];
}

const add = (a, b) => { const [x, y, s] = align(a, b); return { n: x + y, s }; };
const sub = (a, b) => { const [x, y, s] = align(a, b); return { n: x - y, s }; };
const mul = (a, b) => ({ n: a.n * b.n, s: a.s + b.s });
const cmp = (a, b) => { const [x, y] = align(a, b); return x < y ? -1 : x > y ? 1 : 0; };
const isZero = (a) => a.n === 0n;
const abs = (a) => ({ n: a.n < 0n ? -a.n : a.n, s: a.s });

function div(a, b, scale = ENGINEER.MIRROR_DIV_SCALE) {
  if (b.n === 0n) throw new RangeError('division by zero');
  // result = a.n/10^a.s ÷ b.n/10^b.s, wanted as q/10^scale
  // q = a.n * 10^(scale - a.s + b.s) / b.n
  let num = a.n;
  let den = b.n;
  const e = scale - a.s + b.s;
  if (e >= 0) num *= P10(e); else den *= P10(-e);
  const neg = (num < 0n) !== (den < 0n);
  if (num < 0n) num = -num;
  if (den < 0n) den = -den;
  let q = num / den;
  const r = num % den;
  if (r * 2n >= den) q += 1n; // half away from zero
  return { n: neg ? -q : q, s: scale };
}

function toString(a) {
  const neg = a.n < 0n;
  let digits = (neg ? -a.n : a.n).toString();
  if (a.s > 0) {
    digits = digits.padStart(a.s + 1, '0');
    let int = digits.slice(0, digits.length - a.s);
    let frac = digits.slice(digits.length - a.s).replace(/0+$/, '');
    digits = frac ? `${int}.${frac}` : int;
  }
  return (neg && digits !== '0' ? '-' : '') + digits;
}

// Flag-engine boundary only.
const toNumber = (a) => Number(toString(a));

module.exports = { parse, add, sub, mul, div, cmp, isZero, abs, toString, toNumber };
