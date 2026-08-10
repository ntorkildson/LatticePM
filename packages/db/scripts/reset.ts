import { createPool } from '../src/client.js';
import { migrate, resetSchema } from '../src/migrate.js';

const url = process.env.DATABASE_URL;
if (!url) {
  console.error('DATABASE_URL is not set. See .env.example.');
  process.exit(1);
}

if (/\b(prod|production)\b/i.test(url)) {
  console.error('Refusing to reset a database whose URL looks like production.');
  process.exit(1);
}

const pool = createPool({ connectionString: url });
try {
  console.log('dropping schema public');
  await resetSchema(pool);
  const result = await migrate(pool, { onApply: (name) => console.log(`applied ${name}`) });
  console.log(`reset complete, ${result.applied.length} migration(s) applied`);
} finally {
  await pool.end();
}
