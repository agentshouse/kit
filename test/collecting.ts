const collect = (globalThis as unknown as { gc: () => void }).gc;
const fetching = globalThis.fetch;

globalThis.fetch = async (...asked: Parameters<typeof fetch>) => {
  const answer = await fetching(...asked);
  setImmediate(collect);
  return answer;
};
