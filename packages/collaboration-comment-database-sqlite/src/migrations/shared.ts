import Database from "libsql";

// Opens an existing SQLite database and runs `work` inside one immediate transaction.
export function runMigration(filename: string, work: (database: Database.Database) => void): void {
  const database = new Database(filename, { fileMustExist: true });
  let transaction = false;
  try {
    database.exec("BEGIN IMMEDIATE;");
    transaction = true;
    work(database);
    database.exec("COMMIT;");
    transaction = false;
  } finally {
    try {
      if (transaction) database.exec("ROLLBACK;");
    } finally {
      database.close();
    }
  }
}

export function readComponentVersion(database: Database.Database, component: string): number | undefined {
  const row = database
    .prepare("SELECT version FROM collaboration_schema_versions WHERE component = ?")
    .get(component) as { version: number } | undefined;
  return row?.version;
}

export function requireColumns(
  database: Database.Database,
  table: string,
  columns: readonly string[],
): void {
  const present = (database.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map(
    (column) => column.name,
  );
  if (present.length === 0 || columns.some((column) => !present.includes(column))) {
    throw new Error(`Table ${table} differs from the supported schema; refusing a potentially lossy migration`);
  }
}
