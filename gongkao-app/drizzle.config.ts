import type { Config } from 'drizzle-kit';

export default {
  dialect: 'sqlite',
  schema: './src/main/db/schema.ts',
  out: './src/main/db/migrations',
  dbCredentials: {
    url: process.env['GONGKAO_DB_PATH'] ?? './dev.db'
  },
  strict: true,
  verbose: true
} satisfies Config;
