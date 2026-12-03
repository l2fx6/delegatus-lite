/** The palette's waiting for the board reads time only from here, so a test can drive it with a virtual clock. */
export const paletteClock = {
  now: (): number => Date.now(),
  sleep: (ms: number): Promise<void> => new Promise<void>((resolve) => setTimeout(resolve, ms)),
};
