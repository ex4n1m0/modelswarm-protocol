// Types of account-database.mjs, for the TypeScript code that imports it
// (lib/store.ts). The file itself is plain ESM so that the scripts in
// scripts/ — which run under node without a build step — can use it too.
export interface AccountDatabaseSsl {
  ca: string;
  rejectUnauthorized: true;
}

export interface AccountDatabaseClientOptions {
  connectionString: string;
  ssl?: AccountDatabaseSsl;
}

/** node-postgres settings for the account database, or null when none is named. */
export function accountDatabaseClientOptions(
  env?: Record<string, string | undefined>,
): AccountDatabaseClientOptions | null;
