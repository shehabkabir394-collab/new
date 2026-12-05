#!/usr/bin/env node
require("dotenv").config();

const { createDatabaseAdapter } = require("../src/db/adapter");
const { runDatabaseMigration } = require("../src/services/migrationService");

async function main() {
  const adapter = createDatabaseAdapter();
  await adapter.init();
  const report = await runDatabaseMigration(adapter, {
    createBackup: true,
    sourceSite: process.env.SOURCE_SITE || ""
  });
  console.log(JSON.stringify(report, null, 2));
}

main().catch((err) => {
  console.error("Migration failed:", err.message);
  process.exit(1);
});
