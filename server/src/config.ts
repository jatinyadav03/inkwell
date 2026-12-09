import { z } from 'zod';

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().nonnegative().default(4000),
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().min(1),
  JWT_SECRET: z.string().min(16, 'JWT_SECRET must be at least 16 characters'),
  ALLOWED_ORIGINS: z
    .string()
    .default('http://localhost:5173,http://localhost:4000')
    .transform((s) => s.split(',').map((o) => o.trim()).filter(Boolean)),
  /** How long buffered updates may sit in memory before being written to Postgres. */
  PERSIST_FLUSH_MS: z.coerce.number().int().positive().default(250),
  /** Compact a document's update log into a snapshot once it has this many rows. */
  COMPACT_THRESHOLD: z.coerce.number().int().positive().default(200),
  /** How long an empty room stays in memory before it is unloaded. */
  ROOM_IDLE_MS: z.coerce.number().int().nonnegative().default(30_000),
  LOG_LEVEL: z.string().default('info'),
});

export type Config = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid configuration:\n${issues}`);
  }
  return parsed.data;
}
