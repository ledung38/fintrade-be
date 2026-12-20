import * as buffer from 'buffer';

// Node.js 25+ removed SlowBuffer, which buffer-equal-constant-time (used by jsonwebtoken) still accesses.
const bufferModule = buffer as unknown as Record<string, unknown>;
if (!bufferModule.SlowBuffer) {
  bufferModule.SlowBuffer = buffer.Buffer;
}
