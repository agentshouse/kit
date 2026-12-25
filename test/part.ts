import { beforeEach } from 'vitest';

const [part, parts] = (process.env.KIT_TEST_PART ?? '1/1').split('/').map(Number) as [number, number];
if (!(part >= 1 && part <= parts)) throw new Error(`KIT_TEST_PART names no part: ${process.env.KIT_TEST_PART}`);
let seen = 0;

beforeEach(({ skip, task }) => {
  const place = task.file.name.length + seen++;
  skip(place % parts !== part - 1);
});
