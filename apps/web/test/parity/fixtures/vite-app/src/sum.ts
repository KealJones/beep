export const sum = (...n: number[]): number => n.reduce((a, b) => a + b, 0);
export function slow(ms: number): Promise<string> {
  return new Promise((r) => setTimeout(() => r("done"), ms));
}
