// The shell's `download`: a line the web chat turns into a download button under the reply (ui/transcript.ts downloadCard),
// for a file, or a folder as a .zip made right here (stored, not compressed: what the model makes is small).

/** The line the shell's `download` prints; the app offers the file or folder named after it. */
export const DOWNLOAD_MARK = "Offered to the user as a download under your reply:";

/** The offered paths in a command's output. */
export const downloadsIn = (output: string) => [...output.matchAll(/^Offered to the user as a download under your reply: (\/\S+)$/gm)].map((m) => m[1]!);

const CRC = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

export function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of bytes) c = CRC[(c ^ b) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** A .zip of these files (paths inside the zip, forward slashes), each stored as is, names in UTF-8. */
export function zip(files: { path: string; bytes: Uint8Array }[], when = new Date()): Uint8Array<ArrayBuffer> {
  const time = (when.getHours() << 11) | (when.getMinutes() << 5) | (when.getSeconds() >> 1);
  const date = ((when.getFullYear() - 1980) << 9) | ((when.getMonth() + 1) << 5) | when.getDate();
  const enc = new TextEncoder();
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;
  for (const f of files) {
    const name = enc.encode(f.path);
    const crc = crc32(f.bytes);
    const head = (size: number) => {
      const b = new Uint8Array(size);
      return { b, v: new DataView(b.buffer) };
    };
    const local = head(30 + name.length);
    local.v.setUint32(0, 0x04034b50, true);
    local.v.setUint16(4, 20, true);
    local.v.setUint16(6, 0x0800, true); // names are UTF-8
    local.v.setUint16(10, time, true);
    local.v.setUint16(12, date, true);
    local.v.setUint32(14, crc, true);
    local.v.setUint32(18, f.bytes.length, true);
    local.v.setUint32(22, f.bytes.length, true);
    local.v.setUint16(26, name.length, true);
    local.b.set(name, 30);
    const central = head(46 + name.length);
    central.v.setUint32(0, 0x02014b50, true);
    central.v.setUint16(4, 20, true);
    central.v.setUint16(6, 20, true);
    central.v.setUint16(8, 0x0800, true);
    central.v.setUint16(12, time, true);
    central.v.setUint16(14, date, true);
    central.v.setUint32(16, crc, true);
    central.v.setUint32(20, f.bytes.length, true);
    central.v.setUint32(24, f.bytes.length, true);
    central.v.setUint16(28, name.length, true);
    central.v.setUint32(42, offset, true);
    central.b.set(name, 46);
    locals.push(local.b, f.bytes);
    centrals.push(central.b);
    offset += local.b.length + f.bytes.length;
  }
  const size = centrals.reduce((n, c) => n + c.length, 0);
  const end = new Uint8Array(22);
  const v = new DataView(end.buffer);
  v.setUint32(0, 0x06054b50, true);
  v.setUint16(8, files.length, true);
  v.setUint16(10, files.length, true);
  v.setUint32(12, size, true);
  v.setUint32(16, offset, true);
  const out = new Uint8Array(offset + size + 22);
  let at = 0;
  for (const part of [...locals, ...centrals, end]) (out.set(part, at), (at += part.length));
  return out;
}
