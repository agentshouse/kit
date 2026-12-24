export function lines(each: (line: string) => void): (chunk: string) => void {
  let buffer = '';
  return (chunk) => {
    buffer += chunk;
    let start = 0;
    for (let index = buffer.indexOf('\n'); index >= 0; index = buffer.indexOf('\n', start)) {
      each(buffer.slice(start, index + 1));
      start = index + 1;
    }
    buffer = buffer.slice(start);
  };
}
