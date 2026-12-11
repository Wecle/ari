/** Structured diagnostic logger used by host runtime primitives. */
export interface HostLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

/** Silent logger that drops all messages. */
export const noopLogger: HostLogger = {
  info() {},
  warn() {},
  error() {},
};

/** Lightweight JSON console logger suitable for CLIs and minimal servers. */
export function createConsoleLogger(service = 'ari'): HostLogger {
  const emit = (
    level: 'info' | 'warn' | 'error',
    message: string,
    meta?: Record<string, unknown>,
  ) => {
    console[level](JSON.stringify({ level, service, message, ...(meta ? { meta } : {}) }));
  };
  return {
    info: (message, meta) => emit('info', message, meta),
    warn: (message, meta) => emit('warn', message, meta),
    error: (message, meta) => emit('error', message, meta),
  };
}
