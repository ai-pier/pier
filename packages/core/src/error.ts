const pierError = Symbol.for('ai-pier.error.v1');
// Recognize RuntimeExtension v1 errors emitted by previously published @ai-pier/runtime-* packages.
const v1RuntimeError = Symbol.for('agent-dialogue.error.v1');
export class PierError extends Error {
  readonly [pierError] = true;
  static [Symbol.hasInstance](value: unknown): boolean {
    return (
      value instanceof Error &&
      ((value as PierError)[pierError] === true ||
        (value as unknown as Record<symbol, unknown>)[v1RuntimeError] === true)
    );
  }
  readonly code: string;
  readonly status: number;
  constructor(code: string, message: string, status = 400) {
    super(message);
    this.name = 'PierError';
    this.code = code;
    this.status = status;
  }
}
