import { PgBoss } from 'pg-boss';
import { Pool } from 'pg';
import { readEnvironment } from '../src/environment';
import { databaseTimeouts } from '../src/database-timeouts';

async function main() {
  const environment = readEnvironment();
  const boss = new PgBoss({
    connectionString: environment.MIGRATION_DATABASE_URL,
    schema: 'pgboss',
    supervise: false,
    schedule: false,
    ...databaseTimeouts,
  });
  boss.on('error', () =>
    console.error('Queue migration failed; connection details withheld.'),
  );
  const pool = new Pool({
    connectionString: environment.MIGRATION_DATABASE_URL,
    ...databaseTimeouts,
  });
  try {
    await boss.start();
    await boss.createQueue('foundation.probe');
    await boss.createQueue('private_file.scan');
    await boss.createQueue('notification.deliver');
    await pool.query(
      'REVOKE ALL ON SCHEMA pgboss FROM PUBLIC; REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA pgboss FROM PUBLIC; GRANT USAGE ON SCHEMA pgboss TO aegis_worker; GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA pgboss TO aegis_worker; GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA pgboss TO aegis_worker; GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA pgboss TO aegis_worker;',
    );
    console.log(
      'Queue schema prepared using migration identity; runtime DDL remains disabled.',
    );
  } finally {
    await boss.stop();
    await pool.end();
  }
}

void main().catch(() => {
  console.error('Local queue preparation failed.');
  process.exitCode = 1;
});
