import { Socket } from 'node:net';

const set = Socket.prototype.setTimeout;

// A Kit whose thirty seconds for a silent process holder run out within one shows what it does then without the spec waiting them out.
Socket.prototype.setTimeout = function (this: Socket, timeout: number, callback?: () => void) {
  return set.call(this, timeout === 30_000 ? 1_000 : timeout, callback);
};
