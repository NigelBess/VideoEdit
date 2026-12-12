// A minimal ZIP reader and writer for project files.
//
// Entries are stored, not compressed: nearly all the bytes are video and audio, which are compressed
// already. Nothing is ever held in memory whole: the written archive is a Blob that points at the
// source files, and reading hands back slices of the archive. ZIP64 is used when the archive or a
// file in it passes 4 GB, which a few long recordings easily do.

export interface ZipEntry { name: string; data: Blob }

const MAX32 = 0xffffffff;
const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
  return n >>> 0;
});

async function crc32(data: Blob) {
  let crc = MAX32;
  const reader = data.stream().getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    for (let i = 0; i < value.length; i++) crc = CRC_TABLE[(crc ^ value[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ MAX32) >>> 0;
}

/** A little-endian byte buffer that is written front to back. */
class Bytes {
  readonly buf: ArrayBuffer;
  private view: DataView;
  private at = 0;
  constructor(size: number) { this.buf = new ArrayBuffer(size); this.view = new DataView(this.buf); }
  u16(v: number) { this.view.setUint16(this.at, v, true); this.at += 2; return this; }
  u32(v: number) { this.view.setUint32(this.at, v, true); this.at += 4; return this; }
  u64(v: number) { this.view.setBigUint64(this.at, BigInt(v), true); this.at += 8; return this; }
  raw(b: Uint8Array) { new Uint8Array(this.buf, this.at, b.length).set(b); this.at += b.length; return this; }
}

const UTF8_NAMES = 0x0800;

/** `forceZip64` is for tests: it writes the large-archive records even when they are not needed. */
export async function writeZip(entries: ZipEntry[], forceZip64 = false): Promise<Blob> {
  const now = new Date();
  const time = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
  const date = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
  const parts: BlobPart[] = [];
  const central: ArrayBuffer[] = [];
  let offset = 0;

  for (const { name, data } of entries) {
    const nm = new TextEncoder().encode(name);
    const crc = await crc32(data);
    const size = data.size;
    const bigSize = forceZip64 || size >= MAX32;
    const bigEntry = bigSize || offset >= MAX32;

    const local = new Bytes(30 + nm.length + (bigSize ? 20 : 0))
      .u32(0x04034b50).u16(bigSize ? 45 : 20).u16(UTF8_NAMES).u16(0).u16(time).u16(date).u32(crc)
      .u32(bigSize ? MAX32 : size).u32(bigSize ? MAX32 : size).u16(nm.length).u16(bigSize ? 20 : 0).raw(nm);
    if (bigSize) local.u16(1).u16(16).u64(size).u64(size);
    parts.push(local.buf, data);

    const dir = new Bytes(46 + nm.length + (bigEntry ? 28 : 0))
      .u32(0x02014b50).u16(45).u16(bigEntry ? 45 : 20).u16(UTF8_NAMES).u16(0).u16(time).u16(date).u32(crc)
      .u32(bigEntry ? MAX32 : size).u32(bigEntry ? MAX32 : size).u16(nm.length).u16(bigEntry ? 28 : 0)
      .u16(0).u16(0).u16(0).u32(0).u32(bigEntry ? MAX32 : offset).raw(nm);
    if (bigEntry) dir.u16(1).u16(24).u64(size).u64(size).u64(offset);
    central.push(dir.buf);

    offset += local.buf.byteLength + size;
  }

  const dirSize = central.reduce((n, b) => n + b.byteLength, 0);
  parts.push(...central);
  if (forceZip64 || offset >= MAX32 || dirSize >= MAX32 || entries.length >= 0xffff) {
    parts.push(new Bytes(56 + 20)
      .u32(0x06064b50).u64(44).u16(45).u16(45).u32(0).u32(0).u64(entries.length).u64(entries.length).u64(dirSize).u64(offset)
      .u32(0x07064b50).u32(0).u64(offset + dirSize).u32(1).buf);
    parts.push(new Bytes(22).u32(0x06054b50).u16(0).u16(0).u16(0xffff).u16(0xffff).u32(MAX32).u32(MAX32).u16(0).buf);
  } else {
    parts.push(new Bytes(22).u32(0x06054b50).u16(0).u16(0).u16(entries.length).u16(entries.length).u32(dirSize).u32(offset).u16(0).buf);
  }
  return new Blob(parts, { type: 'application/zip' });
}

const view = async (b: Blob) => new DataView(await b.arrayBuffer());
const u64 = (v: DataView, at: number) => Number(v.getBigUint64(at, true));

/** The files in an archive, by name. Each is a slice of `zip`, read only when it is used. */
export async function readZip(zip: Blob): Promise<Map<string, Blob>> {
  const bad = () => new Error('not a zip archive');
  // the end record is the last thing in the file, bar an optional comment of up to 64 KB
  const tailAt = Math.max(0, zip.size - 22 - 0xffff - 20);
  const tail = await view(zip.slice(tailAt));
  let end = tail.byteLength - 22;
  while (end >= 0 && tail.getUint32(end, true) !== 0x06054b50) end--;
  if (end < 0) throw bad();
  let count = tail.getUint16(end + 10, true), dirSize = tail.getUint32(end + 12, true), dirAt = tail.getUint32(end + 16, true);
  if (end >= 20 && tail.getUint32(end - 20, true) === 0x07064b50) { // a ZIP64 archive keeps the real numbers elsewhere
    const rec = await view(zip.slice(u64(tail, end - 12), u64(tail, end - 12) + 56));
    if (rec.getUint32(0, true) !== 0x06064b50) throw bad();
    count = u64(rec, 32); dirSize = u64(rec, 40); dirAt = u64(rec, 48);
  }

  const dir = await view(zip.slice(dirAt, dirAt + dirSize));
  const files = new Map<string, Blob>();
  for (let at = 0, i = 0; i < count; i++) {
    if (dir.getUint32(at, true) !== 0x02014b50) throw bad();
    const method = dir.getUint16(at + 10, true);
    let packed = dir.getUint32(at + 20, true), size = dir.getUint32(at + 24, true), offset = dir.getUint32(at + 42, true);
    const nameLen = dir.getUint16(at + 28, true), extraLen = dir.getUint16(at + 30, true), commentLen = dir.getUint16(at + 32, true);
    const name = new TextDecoder().decode(new Uint8Array(dir.buffer, at + 46, nameLen));
    for (let x = at + 46 + nameLen, xEnd = x + extraLen; x + 4 <= xEnd; x += 4 + dir.getUint16(x + 2, true)) {
      if (dir.getUint16(x, true) !== 1) continue; // ZIP64: holds, in this order, whichever fields overflowed
      let f = x + 4;
      if (size === MAX32) { size = u64(dir, f); f += 8; }
      if (packed === MAX32) { packed = u64(dir, f); f += 8; }
      if (offset === MAX32) offset = u64(dir, f);
    }
    at += 46 + nameLen + extraLen + commentLen;

    const local = await view(zip.slice(offset, offset + 30));
    if (local.getUint32(0, true) !== 0x04034b50) throw bad();
    const dataAt = offset + 30 + local.getUint16(26, true) + local.getUint16(28, true);
    const body = zip.slice(dataAt, dataAt + packed);
    if (method === 0) files.set(name, body);
    else if (method === 8) { // deflated, e.g. after the archive was unpacked and zipped again by another tool
      files.set(name, await new Response(body.stream().pipeThrough(new DecompressionStream('deflate-raw'))).blob());
    } else throw new Error(`"${name}" uses a compression this app can't read`);
  }
  return files;
}
