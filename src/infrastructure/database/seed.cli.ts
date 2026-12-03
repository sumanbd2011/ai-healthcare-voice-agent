/**
 * Development seed data command line:
 *
 *   npm run db:seed     insert the fictional sample doctors into DB_NAME (skips ones that exist)
 *
 * Refuses to run in production and when migrations are pending. Safe to run repeatedly:
 * the second run inserts nothing. The data is fictional; never seed real people.
 */
import { SqlServerDoctorRepository } from "../../modules/doctors/doctor.sqlserver.repository.js";
import { seedDoctors } from "../../modules/doctors/doctor.seed.js";
import { loadSqlServerSettings } from "./database-cli.js";
import { createDatabase, pingDatabase } from "./database.js";
import { DatabaseConnectionError, describeDatabaseError, type DatabaseTarget } from "./database-errors.js";
import { waitForDatabase } from "./database-startup.js";
import { createMigrator } from "./migrator.js";

async function main(): Promise<number> {
  if (process.argv.length > 2) {
    console.error("Usage: seed.cli (no arguments; seeds DB_NAME)");
    return 2;
  }

  const loaded = loadSqlServerSettings(false);
  if (loaded === undefined) return 1;
  const { appConfig, settings } = loaded;
  if (appConfig.isProduction) {
    console.error("Refusing to seed sample data when NODE_ENV=production.");
    return 1;
  }

  const target: DatabaseTarget = settings;
  console.log(`Database: ${settings.database} on ${settings.host}:${settings.port} as ${settings.user}`);

  const db = createDatabase(settings);
  try {
    await waitForDatabase({ ping: () => pingDatabase(db), maxAttempts: 1, describe: (error) => describeDatabaseError(error, target) });

    const pending = (await createMigrator(db).getMigrations()).filter((migration) => migration.executedAt === undefined);
    if (pending.length > 0) {
      console.error(`${pending.length} migration(s) pending. Run \`npm run db:migrate\` first.`);
      return 1;
    }

    const inserted = await seedDoctors(new SqlServerDoctorRepository(db));
    console.log(inserted === 0 ? "Sample doctors already present; nothing inserted." : `Inserted ${inserted} sample doctors.`);
    return 0;
  } catch (error) {
    console.error(error instanceof DatabaseConnectionError ? error.message : describeDatabaseError(error, target).message);
    return 1;
  } finally {
    await db.destroy();
  }
}

process.exitCode = await main();
