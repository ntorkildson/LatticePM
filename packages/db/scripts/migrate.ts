import { createPool } from '../src/client.js';
import { migrate } from '../src/migrate.js';

const url = process.env.DATABASE_URL;
if (!url) {
  console.error('DATABASE_URL is not set. See .env.example.');
  process.exit(1);
}

const pool = createPool({ connectionString: url });
try {
  const result = await migrate(pool, { onApply: (name) => console.log(`applied ${name}`) });
  if (result.applied.length === 0) {
    console.log(`up to date (${result.alreadyApplied.length} migrations)`);
  } else {
    console.log(`applied ${result.applied.length} migration(s)`);
  }
} finally {
  await pool.end();
}
