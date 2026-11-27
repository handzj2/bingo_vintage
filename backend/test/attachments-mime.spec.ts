/** Run: npx jest test/attachments-mime.spec.ts  (no database; imports the production detector) */
import { detectMime } from '../src/modules/attachments/attachment-type.util';

describe('attachment type detection from the file bytes', () => {
  it('accepts real PDF, PNG, JPEG and WebP signatures', () => {
    expect(detectMime(Buffer.from('%PDF-1.7 ...'))).toBe('application/pdf');
    expect(detectMime(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]))).toBe('image/png');
    expect(detectMime(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0]))).toBe('image/jpeg');
    expect(detectMime(Buffer.concat([Buffer.from('RIFF'), Buffer.from([1, 2, 3, 4]), Buffer.from('WEBP')]))).toBe('image/webp');
  });
  it('refuses scripts, HTML and executables whatever they are called', () => {
    expect(detectMime(Buffer.from('<html><script>alert(1)</script>'))).toBe(null);
    expect(detectMime(Buffer.from('MZ\x90\x00'))).toBe(null);
    expect(detectMime(Buffer.from('#!/bin/sh\nrm -rf /'))).toBe(null);
    expect(detectMime(Buffer.alloc(0))).toBe(null);
  });
});
