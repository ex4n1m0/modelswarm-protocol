// The environment for a script that must see ONE database and no other:
// `dbUrl` as DATABASE_URL, and nothing from the shell that names the account
// database. The migration runner follows ACCOUNT_DATABASE_URL (lib/
// account-database.mjs); with that exported in a shell, a test's "migrate the
// test database" would otherwise go to the real one.
export function databaseEnv(dbUrl: string | undefined): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("ACCOUNT_")) delete env[key];
  }
  env.DATABASE_URL = dbUrl;
  return env;
}
