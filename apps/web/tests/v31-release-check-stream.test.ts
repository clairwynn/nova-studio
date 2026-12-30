import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { hashInstaller } from '../src/pages/ReleaseCheck.js';

it('matches the local reference SHA-256 across independent chunk and padding boundaries', async () => {
  for (const size of [0, 1, 55, 56, 63, 64, 65, 119, 120, 257, 65_537]) {
    const bytes = Uint8Array.from({ length: size }, (_, index) => index * 73 + 53);
    const input = {
      size,
      stream() {
        return new ReadableStream<Uint8Array>({
          start(controller) {
            for (let i = 0; i < size; i += 97) controller.enqueue(bytes.subarray(i, i + 97));
            controller.close();
          },
        });
      },
    };
    expect(await hashInstaller(input)).toBe(createHash('sha256').update(bytes).digest('hex'));
  }
});
