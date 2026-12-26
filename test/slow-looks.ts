const now = Date.now;
let looks = 0;

Date.now = () => {
  if (looks === 0) setImmediate(() => (looks = 0)).unref();
  return now() + 20 * looks++;
};
