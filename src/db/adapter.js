const fs = require("fs");
const path = require("path");

const SCHEMA_VERSION = 2;

function createEmptyDatabase() {
  return {
    schemaVersion: SCHEMA_VERSION,
    movies: [],
    series: [],
    genres: [],
    updatedAt: null
  };
}

function normalizeDatabaseShape(raw) {
  const data = raw && typeof raw === "object" ? raw : {};
  return {
    schemaVersion: Number.isFinite(Number(data.schemaVersion)) ? Number(data.schemaVersion) : 1,
    movies: Array.isArray(data.movies) ? data.movies : [],
    series: Array.isArray(data.series) ? data.series : [],
    genres: Array.isArray(data.genres) ? data.genres : [],
    updatedAt: data.updatedAt || null
  };
}

class DatabaseAdapter {
  async init() {
    throw new Error("init() must be implemented by database adapter.");
  }
  read() {
    throw new Error("read() must be implemented by database adapter.");
  }
  write() {
    throw new Error("write() must be implemented by database adapter.");
  }
  async withWriteLock(fn) {
    return fn();
  }
  createBackup() {
    throw new Error("createBackup() must be implemented by database adapter.");
  }
  listBackups() {
    throw new Error("listBackups() must be implemented by database adapter.");
  }
  restoreBackup() {
    throw new Error("restoreBackup() must be implemented by database adapter.");
  }
  getInfo() {
    return { adapter: "abstract", persistentAcrossRestarts: false };
  }
}

class JsonDatabaseAdapter extends DatabaseAdapter {
  constructor(options = {}) {
    super();
    this.dataFile = path.resolve(options.dataFile || process.env.DATA_FILE || "./data/db.json");
    this.backupDir = path.resolve(
      options.backupDir || process.env.BACKUP_DIR || path.join(path.dirname(this.dataFile), "backups")
    );
    this._writeChain = Promise.resolve();
  }

  ensureDB() {
    fs.mkdirSync(path.dirname(this.dataFile), { recursive: true });
    fs.mkdirSync(this.backupDir, { recursive: true });
    if (!fs.existsSync(this.dataFile)) {
      this._atomicWriteRaw(this.dataFile, JSON.stringify(createEmptyDatabase(), null, 2));
    }
  }

  async init() {
    this.ensureDB();
    return this.read();
  }

  _atomicWriteRaw(targetFile, content) {
    fs.mkdirSync(path.dirname(targetFile), { recursive: true });
    const tmp = `${targetFile}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
    let fd = null;
    try {
      fd = fs.openSync(tmp, "w", 0o600);
      fs.writeFileSync(fd, content, "utf8");
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = null;
      fs.renameSync(tmp, targetFile);
    } catch (err) {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch { /* ignore */ }
      }
      if (fs.existsSync(tmp)) {
        try { fs.unlinkSync(tmp); } catch { /* ignore */ }
      }
      throw err;
    }
  }

  read() {
    this.ensureDB();
    const raw = fs.readFileSync(this.dataFile, "utf8");
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new Error(`Database JSON file is corrupted (${path.basename(this.dataFile)}): ${err.message}`);
    }
    return normalizeDatabaseShape(parsed);
  }

  write(data) {
    this.ensureDB();
    const normalized = normalizeDatabaseShape(data);
    normalized.schemaVersion = SCHEMA_VERSION;
    normalized.updatedAt = new Date().toISOString();
    const serialized = JSON.stringify(normalized, null, 2);
    // Validate JSON round-trip before touching disk
    JSON.parse(serialized);
    this._atomicWriteRaw(this.dataFile, serialized);
    return normalized;
  }

  withWriteLock(fn) {
    const run = this._writeChain.then(() => fn());
    this._writeChain = run.catch(() => {});
    return run;
  }

  createBackup(reason = "manual") {
    this.ensureDB();
    const current = this.read();
    const safeReason = String(reason || "manual").replace(/[^a-zA-Z0-9_-]+/g, "-").slice(0, 32) || "manual";
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const fileName = `db-${safeReason}-${stamp}.json`;
    const targetPath = path.resolve(this.backupDir, fileName);
    if (!targetPath.startsWith(this.backupDir + path.sep)) {
      throw new Error("Invalid backup path.");
    }
    const serialized = JSON.stringify(current, null, 2);
    this._atomicWriteRaw(targetPath, serialized);
    const stat = fs.statSync(targetPath);
    return {
      fileName,
      createdAt: new Date().toISOString(),
      sizeBytes: stat.size,
      counts: {
        movies: current.movies.length,
        series: current.series.length,
        genres: current.genres.length
      }
    };
  }

  listBackups() {
    this.ensureDB();
    const files = fs.readdirSync(this.backupDir)
      .filter((name) => /^[a-zA-Z0-9._-]+\.json$/.test(name))
      .map((name) => {
        const fullPath = path.resolve(this.backupDir, name);
        if (!fullPath.startsWith(this.backupDir + path.sep)) return null;
        const stat = fs.statSync(fullPath);
        return {
          fileName: name,
          sizeBytes: stat.size,
          modifiedAt: stat.mtime.toISOString()
        };
      })
      .filter(Boolean)
      .sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));
    return files;
  }

  restoreBackup(fileName) {
    if (!fileName || typeof fileName !== "string") {
      throw new Error("backupFile is required.");
    }
    const base = path.basename(fileName.trim());
    if (base !== fileName.trim() || !/^[a-zA-Z0-9._-]+\.json$/.test(base)) {
      throw new Error("Invalid backup filename.");
    }
    const resolved = path.resolve(this.backupDir, base);
    if (!resolved.startsWith(this.backupDir + path.sep)) {
      throw new Error("Invalid backup path.");
    }
    if (!fs.existsSync(resolved)) {
      throw new Error("Backup file not found.");
    }

    const raw = fs.readFileSync(resolved, "utf8");
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error("Backup file contains invalid JSON.");
    }
    if (!parsed || typeof parsed !== "object" || (!Array.isArray(parsed.movies) && !Array.isArray(parsed.series))) {
      throw new Error("Backup file does not match catalog database format.");
    }

    // Safety snapshot before restoring
    const preRestoreBackup = this.createBackup("pre-restore");
    const restored = this.write(parsed);
    return {
      restoredFrom: base,
      preRestoreBackup: preRestoreBackup.fileName,
      counts: {
        movies: restored.movies.length,
        series: restored.series.length,
        genres: restored.genres.length
      },
      updatedAt: restored.updatedAt
    };
  }

  getInfo() {
    return {
      adapter: "json",
      schemaVersion: SCHEMA_VERSION,
      dataFile: path.basename(this.dataFile),
      persistentAcrossRestarts: false,
      note: "Local JSON file storage with atomic writes and backups. Ephemeral on free Render instances unless backed by a persistent disk or external database."
    };
  }
}

/**
 * Future-ready database adapter stub for PostgreSQL / Supabase.
 * Intentionally unimplemented until a real pg/Supabase client and schema are provisioned.
 */
class PostgresDatabaseAdapter extends DatabaseAdapter {
  constructor(options = {}) {
    super();
    this.connectionString = options.connectionString || process.env.DATABASE_URL || "";
  }

  async init() {
    throw new Error(
      "PostgreSQL/Supabase adapter is not implemented in this runtime yet. Use DB_ADAPTER=json or wire a real pg client with migrations."
    );
  }

  read() {
    throw new Error("PostgreSQL/Supabase adapter is not implemented.");
  }

  write() {
    throw new Error("PostgreSQL/Supabase adapter is not implemented.");
  }

  createBackup() {
    throw new Error("PostgreSQL/Supabase adapter is not implemented.");
  }

  listBackups() {
    throw new Error("PostgreSQL/Supabase adapter is not implemented.");
  }

  restoreBackup() {
    throw new Error("PostgreSQL/Supabase adapter is not implemented.");
  }

  getInfo() {
    return {
      adapter: "postgres",
      implemented: false,
      persistentAcrossRestarts: true
    };
  }
}

function createDatabaseAdapter(options = {}) {
  const mode = String(options.adapter || process.env.DB_ADAPTER || "json").toLowerCase();
  if (mode === "json") {
    return new JsonDatabaseAdapter(options);
  }
  if (mode === "postgres" || mode === "postgresql" || mode === "supabase") {
    return new PostgresDatabaseAdapter(options);
  }
  throw new Error(`Unsupported DB_ADAPTER "${mode}". Supported: json (active), postgres (future stub).`);
}

module.exports = {
  SCHEMA_VERSION,
  DatabaseAdapter,
  JsonDatabaseAdapter,
  PostgresDatabaseAdapter,
  createDatabaseAdapter,
  createEmptyDatabase,
  normalizeDatabaseShape
};
