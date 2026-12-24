let read: number | null = null;

export function now(): number {
  return read ?? Date.now();
}

export function readAt(time: number | null): void {
  read = time;
}
