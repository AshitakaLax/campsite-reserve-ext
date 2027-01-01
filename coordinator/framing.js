// Chrome Native Messaging framing: 4-byte native-endian length + UTF-8 JSON.
import { endianness } from 'node:os';

const LE = endianness() === 'LE';
const MAX = 1024 * 1024;

export function encode(message) {
  const body = Buffer.from(JSON.stringify(message));
  const head = Buffer.alloc(4);
  if (LE) head.writeUInt32LE(body.length); else head.writeUInt32BE(body.length);
  return Buffer.concat([head, body]);
}

export function decoder(onMessage) {
  let buffer = Buffer.alloc(0);
  return (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 4) {
      const length = LE ? buffer.readUInt32LE(0) : buffer.readUInt32BE(0);
      if (length > MAX) throw new Error('native message too large');
      if (buffer.length < 4 + length) return;
      const body = buffer.subarray(4, 4 + length);
      buffer = buffer.subarray(4 + length);
      onMessage(JSON.parse(body.toString()));
    }
  };
}
