// Work on bounded ISO BMFF metadata only. Each view starts at the box payload.
// A prefix may end in an incomplete box (normally mdat). Never scan its bytes
// for a FourCC or interpret a sibling as part of a short box.
function* boxes(parent: DataView, type: string) {
  for (let start = 0; start + 8 <= parent.byteLength;) {
    let size = parent.getUint32(start);
    const name = String.fromCharCode(...new Uint8Array(parent.buffer, parent.byteOffset + start + 4, 4));
    let header = 8;
    if (size === 1) {
      if (start + 16 > parent.byteLength) return;
      size = Number(parent.getBigUint64(start + 8));
      header = 16;
    } else if (!size) size = parent.byteLength - start;
    if (size < header || size > parent.byteLength - start) return;
    if (name === type) yield new DataView(parent.buffer, parent.byteOffset + start + header, size - header);
    start += size;
  }
}

function child(parent: DataView | undefined, name: string): DataView | undefined {
  if (parent) return boxes(parent, name).next().value ?? undefined;
}

function videoTrack(data: Uint8Array) {
  const movie = child(new DataView(data.buffer, data.byteOffset, data.byteLength), 'moov');
  if (!movie) return;
  for (const track of boxes(movie, 'trak')) {
    const handler = child(child(track, 'mdia'), 'hdlr');
    if (handler && handler.byteLength >= 12 && handler.getUint32(8) === 0x76696465 /* vide */) return track;
  }
}

function headerField(box?: DataView) {
  if (!box || !box.byteLength) return;
  const offset = box.getUint8(0) === 1 ? 20 : 12;
  if (box.byteLength >= offset + 4) return box.getUint32(offset);
}

/** Match the nonnegative decode timeline used by the reference HLS remux.
 * In signed runs a reordered frame can have PTS before DTS. Determine the
 * required decoder lead in the source track's clock, independent of FPS. */
export function fragmentVideoLead(init: Uint8Array, segment: Uint8Array): number {
  const track = videoTrack(init);
  const id = headerField(child(track, 'tkhd'));
  const scale = headerField(child(child(track, 'mdia'), 'mdhd'));
  const fragment = child(new DataView(segment.buffer, segment.byteOffset, segment.byteLength), 'moof');
  if (!id || !scale || !fragment) return 0;
  let minimum = 0;
  for (const traf of boxes(fragment, 'traf')) {
    const header = child(traf, 'tfhd');
    if (!header || header.byteLength < 8 || header.getUint32(4) !== id) continue;
    for (const run of boxes(traf, 'trun')) {
      if (run.byteLength < 8 || run.getUint8(0) !== 1) continue;
      const flags = run.getUint32(0);
      if (!(flags & 0x800)) continue;
      const count = run.getUint32(4);
      // Optional data offset and first-sample flags precede all sample rows.
      const base = 8 + (flags & 1 ? 4 : 0) + (flags & 4 ? 4 : 0);
      const stride = 4 + (flags & 0x100 ? 4 : 0) + (flags & 0x200 ? 4 : 0) + (flags & 0x400 ? 4 : 0);
      if (base + stride * count > run.byteLength) throw Error('Invalid or truncated media packet');
      for (let i = 1; i <= count; i++) minimum = Math.min(minimum, run.getInt32(base + i * stride - 4));
    }
  }
  return -minimum / scale;
}

/** Windows Media Foundation can apply an empty edit to just some frames
 * when composition offsets are negative. Translate the table and its media
 * origin together. This preserves every presentation time and box size. */
export function normalizeMovieTiming(data: Uint8Array): boolean {
  const track = videoTrack(data);
  const edits = child(child(track, 'edts'), 'elst');
  const offsets = child(child(child(child(track, 'mdia'), 'minf'), 'stbl'), 'ctts');
  if (!edits || !offsets || offsets.getUint8(0) !== 1) return false;
  const count = offsets.getUint32(4);
  if (8 + count * 8 !== offsets.byteLength) throw Error('Invalid or truncated media packet');
  let shift = 0;
  for (let i = 0; i < count; i++) shift = Math.max(shift, -offsets.getInt32(12 + 8 * i));
  if (!shift) return false;
  const wide = edits.getUint8(0) === 1;
  const width = wide ? 8 : 4;
  const entries = edits.getUint32(4);
  if (8 + entries * (2 * width + 4) !== edits.byteLength) throw Error('Invalid or truncated media packet');
  for (let i = 0; i < entries; i++) {
    const pos = 8 + i * (2 * width + 4) + width;
    const time = wide ? edits.getBigInt64(pos) : BigInt(edits.getInt32(pos));
    if (time === -1n) continue; // Empty edit is in movie time. Leave it unchanged.
    const adjusted = time + BigInt(shift);
    if (adjusted > (wide ? 0x7fffffffffffffffn : 0x7fffffffn)) throw Error('Invalid or truncated media packet');
    if (wide) edits.setBigInt64(pos, adjusted);
    else edits.setInt32(pos, Number(adjusted));
  }
  offsets.setUint8(0, 0);
  for (let i = 0; i < count; i++) {
    const pos = 12 + 8 * i;
    offsets.setUint32(pos, offsets.getInt32(pos) + shift);
  }
  return true;
}
