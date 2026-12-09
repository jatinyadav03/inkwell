import { pino } from 'pino';

export const logger = pino({
  level: process.env.LOG_LEVEL ?? 'info',
  base: undefined, // server.ts adds the instance id via a child logger
});

export type Logger = typeof logger;
