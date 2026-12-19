import { deflateSync, inflateSync } from "node:zlib"

/**
 * QQ Music QRC decryption. QRC is zlib data encrypted with triple DES under a fixed key, but QQ's
 * DES is not the standard one: it reads key and block bits in little-endian 32-bit words, and two
 * of its S-boxes differ from the standard tables. Node's crypto cannot decrypt it.
 *
 * Ported from Lyricify Lyrics Helper (Decrypter/Qrc/DESHelper.cs), Apache License 2.0,
 * https://github.com/WXRIW/Lyricify-Lyrics-Helper — itself based on Brad Conte's public-domain DES.
 */

const QRC_KEY = new TextEncoder().encode("!@#)(*$%123ZXC!@!@#)(NHL")
const ENCRYPT = 1
const DECRYPT = 0

const bitnum = (a: Uint8Array, b: number, c: number) =>
  (((a[Math.floor(b / 32) * 4 + 3 - Math.floor((b % 32) / 8)]! >> (7 - (b % 8))) & 1) << c) >>> 0
const bitnumintr = (a: number, b: number, c: number) => ((a >>> (31 - b)) & 1) << c
const bitnumintl = (a: number, b: number, c: number) => (((a << b) & 0x80000000) >>> c) >>> 0
const sboxbit = (a: number) => (a & 0x20) | ((a & 0x1f) >> 1) | ((a & 0x01) << 4)

// QQ's tables: sbox2 and sbox4 each carry one value that differs from standard DES.
const SBOX = [
  [14, 4, 13, 1, 2, 15, 11, 8, 3, 10, 6, 12, 5, 9, 0, 7, 0, 15, 7, 4, 14, 2, 13, 1, 10, 6, 12, 11, 9, 5, 3, 8, 4, 1, 14, 8, 13, 6, 2, 11, 15, 12, 9, 7, 3, 10, 5, 0, 15, 12, 8, 2, 4, 9, 1, 7, 5, 11, 3, 14, 10, 0, 6, 13],
  [15, 1, 8, 14, 6, 11, 3, 4, 9, 7, 2, 13, 12, 0, 5, 10, 3, 13, 4, 7, 15, 2, 8, 15, 12, 0, 1, 10, 6, 9, 11, 5, 0, 14, 7, 11, 10, 4, 13, 1, 5, 8, 12, 6, 9, 3, 2, 15, 13, 8, 10, 1, 3, 15, 4, 2, 11, 6, 7, 12, 0, 5, 14, 9],
  [10, 0, 9, 14, 6, 3, 15, 5, 1, 13, 12, 7, 11, 4, 2, 8, 13, 7, 0, 9, 3, 4, 6, 10, 2, 8, 5, 14, 12, 11, 15, 1, 13, 6, 4, 9, 8, 15, 3, 0, 11, 1, 2, 12, 5, 10, 14, 7, 1, 10, 13, 0, 6, 9, 8, 7, 4, 15, 14, 3, 11, 5, 2, 12],
  [7, 13, 14, 3, 0, 6, 9, 10, 1, 2, 8, 5, 11, 12, 4, 15, 13, 8, 11, 5, 6, 15, 0, 3, 4, 7, 2, 12, 1, 10, 14, 9, 10, 6, 9, 0, 12, 11, 7, 13, 15, 1, 3, 14, 5, 2, 8, 4, 3, 15, 0, 6, 10, 10, 13, 8, 9, 4, 5, 11, 12, 7, 2, 14],
  [2, 12, 4, 1, 7, 10, 11, 6, 8, 5, 3, 15, 13, 0, 14, 9, 14, 11, 2, 12, 4, 7, 13, 1, 5, 0, 15, 10, 3, 9, 8, 6, 4, 2, 1, 11, 10, 13, 7, 8, 15, 9, 12, 5, 6, 3, 0, 14, 11, 8, 12, 7, 1, 14, 2, 13, 6, 15, 0, 9, 10, 4, 5, 3],
  [12, 1, 10, 15, 9, 2, 6, 8, 0, 13, 3, 4, 14, 7, 5, 11, 10, 15, 4, 2, 7, 12, 9, 5, 6, 1, 13, 14, 0, 11, 3, 8, 9, 14, 15, 5, 2, 8, 12, 3, 7, 0, 4, 10, 1, 13, 11, 6, 4, 3, 2, 12, 9, 5, 15, 10, 11, 14, 1, 7, 6, 0, 8, 13],
  [4, 11, 2, 14, 15, 0, 8, 13, 3, 12, 9, 7, 5, 10, 6, 1, 13, 0, 11, 7, 4, 9, 1, 10, 14, 3, 5, 12, 2, 15, 8, 6, 1, 4, 11, 13, 12, 3, 7, 14, 10, 15, 6, 8, 0, 5, 9, 2, 6, 11, 13, 8, 1, 4, 10, 7, 9, 5, 0, 15, 14, 2, 3, 12],
  [13, 2, 8, 4, 6, 15, 11, 1, 10, 9, 3, 14, 5, 0, 12, 7, 1, 15, 13, 8, 10, 3, 7, 4, 12, 5, 6, 11, 0, 14, 9, 2, 7, 11, 4, 1, 9, 12, 14, 2, 0, 6, 10, 13, 15, 3, 5, 8, 2, 1, 14, 7, 4, 10, 8, 13, 15, 12, 9, 0, 3, 5, 6, 11],
] as const

const KEY_RND_SHIFT = [1, 1, 2, 2, 2, 2, 2, 2, 1, 2, 2, 2, 2, 2, 2, 1]
const KEY_PERM_C = [56, 48, 40, 32, 24, 16, 8, 0, 57, 49, 41, 33, 25, 17, 9, 1, 58, 50, 42, 34, 26, 18, 10, 2, 59, 51, 43, 35]
const KEY_PERM_D = [62, 54, 46, 38, 30, 22, 14, 6, 61, 53, 45, 37, 29, 21, 13, 5, 60, 52, 44, 36, 28, 20, 12, 4, 27, 19, 11, 3]
const KEY_COMPRESSION = [
  13, 16, 10, 23, 0, 4, 2, 27, 14, 5, 20, 9, 22, 18, 11, 3, 25, 7, 15, 6, 26, 19, 12, 1, 40, 51, 30, 36, 46, 54, 29, 39, 50, 44,
  32, 47, 43, 48, 38, 55, 33, 52, 45, 41, 49, 35, 28, 31,
]

type Schedule = Uint8Array[] // 16 round keys of 6 bytes

function keySchedule(key: Uint8Array, mode: number): Schedule {
  const schedule = Array.from({ length: 16 }, () => new Uint8Array(6))
  let c = 0
  let d = 0
  for (let i = 0, j = 31; i < 28; i++, j--) c = (c | bitnum(key, KEY_PERM_C[i]!, j)) >>> 0
  for (let i = 0, j = 31; i < 28; i++, j--) d = (d | bitnum(key, KEY_PERM_D[i]!, j)) >>> 0
  for (let i = 0; i < 16; i++) {
    const s = KEY_RND_SHIFT[i]!
    c = (((c << s) | (c >>> (28 - s))) & 0xfffffff0) >>> 0
    d = (((d << s) | (d >>> (28 - s))) & 0xfffffff0) >>> 0
    const round = schedule[mode === DECRYPT ? 15 - i : i]!
    let j = 0
    for (; j < 24; j++) round[Math.floor(j / 8)]! |= bitnumintr(c, KEY_COMPRESSION[j]!, 7 - (j % 8))
    for (; j < 48; j++) round[Math.floor(j / 8)]! |= bitnumintr(d, KEY_COMPRESSION[j]! - 27, 7 - (j % 8))
  }
  return schedule
}

// Initial permutation: bit sources for state[0] and state[1], most significant bit first.
const IP0 = [57, 49, 41, 33, 25, 17, 9, 1, 59, 51, 43, 35, 27, 19, 11, 3, 61, 53, 45, 37, 29, 21, 13, 5, 63, 55, 47, 39, 31, 23, 15, 7]
const IP1 = [56, 48, 40, 32, 24, 16, 8, 0, 58, 50, 42, 34, 26, 18, 10, 2, 60, 52, 44, 36, 28, 20, 12, 4, 62, 54, 46, 38, 30, 22, 14, 6]

function ip(input: Uint8Array): [number, number] {
  let s0 = 0
  let s1 = 0
  for (let i = 0; i < 32; i++) {
    s0 = (s0 | bitnum(input, IP0[i]!, 31 - i)) >>> 0
    s1 = (s1 | bitnum(input, IP1[i]!, 31 - i)) >>> 0
  }
  return [s0, s1]
}

// Output byte i takes bits (k, k+8, k+16, k+24) of both halves, k = INV_IP_BASE[i].
const INV_IP_BASE = [4, 5, 6, 7, 0, 1, 2, 3]

function invIp(s0: number, s1: number, out: Uint8Array) {
  for (let i = 0; i < 8; i++) {
    const k = INV_IP_BASE[i]!
    out[i] =
      bitnumintr(s1, k, 7) | bitnumintr(s0, k, 6) | bitnumintr(s1, k + 8, 5) | bitnumintr(s0, k + 8, 4) |
      bitnumintr(s1, k + 16, 3) | bitnumintr(s0, k + 16, 2) | bitnumintr(s1, k + 24, 1) | bitnumintr(s0, k + 24, 0)
  }
}

const P = [15, 6, 19, 20, 28, 11, 27, 16, 0, 14, 22, 25, 4, 17, 30, 9, 1, 7, 23, 13, 31, 26, 2, 8, 18, 12, 29, 5, 21, 10, 3, 24]

function f(state: number, key: Uint8Array): number {
  const t1 =
    (bitnumintl(state, 31, 0) | ((state & 0xf0000000) >>> 1) | bitnumintl(state, 4, 5) | bitnumintl(state, 3, 6) |
      ((state & 0x0f000000) >>> 3) | bitnumintl(state, 8, 11) | bitnumintl(state, 7, 12) | ((state & 0x00f00000) >>> 5) |
      bitnumintl(state, 12, 17) | bitnumintl(state, 11, 18) | ((state & 0x000f0000) >>> 7) | bitnumintl(state, 16, 23)) >>> 0
  const t2 =
    (bitnumintl(state, 15, 0) | ((state & 0x0000f000) << 15) | bitnumintl(state, 20, 5) | bitnumintl(state, 19, 6) |
      ((state & 0x00000f00) << 13) | bitnumintl(state, 24, 11) | bitnumintl(state, 23, 12) | ((state & 0x000000f0) << 11) |
      bitnumintl(state, 28, 17) | bitnumintl(state, 27, 18) | ((state & 0x0000000f) << 9) | bitnumintl(state, 0, 23)) >>> 0

  const l = [
    ((t1 >>> 24) & 0xff) ^ key[0]!,
    ((t1 >>> 16) & 0xff) ^ key[1]!,
    ((t1 >>> 8) & 0xff) ^ key[2]!,
    ((t2 >>> 24) & 0xff) ^ key[3]!,
    ((t2 >>> 16) & 0xff) ^ key[4]!,
    ((t2 >>> 8) & 0xff) ^ key[5]!,
  ] as const

  const s =
    ((SBOX[0][sboxbit(l[0] >> 2)]! << 28) |
      (SBOX[1][sboxbit(((l[0] & 0x03) << 4) | (l[1] >> 4))]! << 24) |
      (SBOX[2][sboxbit(((l[1] & 0x0f) << 2) | (l[2] >> 6))]! << 20) |
      (SBOX[3][sboxbit(l[2] & 0x3f)]! << 16) |
      (SBOX[4][sboxbit(l[3] >> 2)]! << 12) |
      (SBOX[5][sboxbit(((l[3] & 0x03) << 4) | (l[4] >> 4))]! << 8) |
      (SBOX[6][sboxbit(((l[4] & 0x0f) << 2) | (l[5] >> 6))]! << 4) |
      SBOX[7][sboxbit(l[5] & 0x3f)]!) >>> 0

  let out = 0
  for (let i = 0; i < 32; i++) out = (out | bitnumintl(s, P[i]!, i)) >>> 0
  return out
}

function crypt(input: Uint8Array, out: Uint8Array, key: Schedule) {
  let [s0, s1] = ip(input)
  for (let i = 0; i < 15; i++) {
    const t = s1
    s1 = (f(s1, key[i]!) ^ s0) >>> 0
    s0 = t
  }
  s0 = (f(s1, key[15]!) ^ s0) >>> 0
  invIp(s0, s1, out)
}

// Decrypt mode: schedules run key 3 (decrypt), key 2 (encrypt), key 1 (decrypt).
const SCHEDULE: Schedule[] = [
  keySchedule(QRC_KEY.subarray(16), DECRYPT),
  keySchedule(QRC_KEY.subarray(8), ENCRYPT),
  keySchedule(QRC_KEY.subarray(0), DECRYPT),
]

const ENCRYPT_SCHEDULE: Schedule[] = [
  keySchedule(QRC_KEY.subarray(0), ENCRYPT),
  keySchedule(QRC_KEY.subarray(8), DECRYPT),
  keySchedule(QRC_KEY.subarray(16), ENCRYPT),
]

function tripleDes(data: Uint8Array, schedules: Schedule[]): Buffer {
  const out = Buffer.alloc(data.length - (data.length % 8))
  const block = new Uint8Array(8)
  for (let i = 0; i + 8 <= data.length; i += 8) {
    crypt(data.subarray(i, i + 8), block, schedules[0]!)
    crypt(block, block, schedules[1]!)
    crypt(block, block, schedules[2]!)
    out.set(block, i)
  }
  return out
}

/** The reverse of decryptQrc, for tests: zlib, zero-padded to 8 bytes, encrypted, hex. */
export function encryptQrc(text: string): string {
  const z = deflateSync(Buffer.from(text, "utf8"))
  const padded = Buffer.concat([z, Buffer.alloc((8 - (z.length % 8)) % 8)])
  return tripleDes(padded, ENCRYPT_SCHEDULE).toString("hex").toUpperCase()
}

/** Decrypts QQ Music's hex-encoded QRC to its text. */
export function decryptQrc(hex: string): string {
  let text = inflateSync(tripleDes(Buffer.from(hex.trim(), "hex"), SCHEDULE)).toString("utf8")
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
  return text
}
