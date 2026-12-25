const timeout = AbortSignal.timeout.bind(AbortSignal);

// House gives up on the stop of one job after twenty seconds, so a wait shorter than that ends here within a third of a second and a longer one is waited out whole.
AbortSignal.timeout = (delay: number) => timeout(delay < 20_000 ? Math.min(delay, 300) : delay);
