import { Pool } from 'pg';
import type { SignageObjectStorage } from './objectStorage.ts';
import {
  POSTGRES_SIGNAGE_INDEXES_SQL,
  POSTGRES_SIGNAGE_SCHEMA_SQL,
  buildPgPoolConfig,
  type SignageStore,
  type SqliteDeviceCacheRow,
  type SqliteMediaRow,
  type SqliteMigrationRow,
  type SqlitePlaylistItemRow,
  type SqlitePlaylistRow,
  type SqliteScreenRow,
  type SqliteSignageSnapshot,
  type SqliteWorkspaceRow,
} from './signageDatabase.ts';
import type { SignageDbProvider, SignageStorageProvider } from './signageTypes.ts';

export interface PgQueryResult<T extends Record<string, unknown> = Record<string, unknown>> {
  rows: T[];
  rowCount: number | null;
}

export interface PgClientLike {
  query<T extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: unknown[]
  ): Promise<PgQueryResult<T>>;
  release(): void;
}

export interface PgPoolLike {
  connect(): Promise<PgClientLike>;
  query<T extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: unknown[]
  ): Promise<PgQueryResult<T>>;
  end(): Promise<void>;
}

export type PgPoolFactory = (connectionString: string) => PgPoolLike;

export interface TableCountSummary {
  migrations: number;
  workspaces: number;
  media: number;
  playlists: number;
  playlistItems: number;
  screens: number;
  deviceCache: number;
}

export interface MissingStorageObjectInfo {
  mediaId: string;
  displayName: string;
  storageKey: string;
  expectedProvider: string;
}

export interface StorageVerificationSummary {
  storageProvider: SignageStorageProvider;
  totalMediaCount: number;
  verifiedCount: number;
  missingCount: number;
  missingObjects: MissingStorageObjectInfo[];
}

export interface MigrationVerificationReport {
  verified: boolean;
  countsMatch: boolean;
  allPrimaryKeysPresent: boolean;
  foreignKeysValid: boolean;
  tokenHashesValid: boolean;
  booleansValid: boolean;
  screenAssignmentsValid: boolean;
  deviceCacheValid: boolean;
  migrationHistoryValid: boolean;
  failures: string[];
}

export interface MigrationExecutionReport {
  ok: true;
  dryRun: boolean;
  committed: boolean;
  rolledBack: boolean;
  startedAt: string;
  completedAt: string;
  durationMs: number;
  sourceCounts: TableCountSummary;
  insertedCounts: TableCountSummary;
  skippedIdenticalCounts: TableCountSummary;
  destinationCounts: TableCountSummary;
  storageVerification: StorageVerificationSummary;
  verification: MigrationVerificationReport;
}

export interface MigrationErrorReport {
  ok: false;
  statusCode: number;
  code:
    | 'MIGRATION_NOT_CONFIGURED'
    | 'INVALID_DB_PROVIDER'
    | 'MIGRATION_IN_PROGRESS'
    | 'MISSING_STORAGE_OBJECTS'
    | 'POSTGRES_CONNECTION_FAILED'
    | 'MIGRATION_CONFLICT'
    | 'VERIFICATION_FAILED'
    | 'MIGRATION_FAILED';
  message: string;
  rolledBack: boolean;
  missingObjects?: MissingStorageObjectInfo[];
  details?: string[];
}

export interface MigrationStatusReport {
  activeDbProvider: SignageDbProvider;
  migrationAllowed: boolean;
  migrationUrlConfigured: boolean;
  migrationSecretConfigured: boolean;
  storageProvider: SignageStorageProvider;
  inProgress: boolean;
  sourceCounts: TableCountSummary | null;
  storageVerification: StorageVerificationSummary | null;
  lastMigration: {
    ok: boolean;
    dryRun?: boolean;
    committed?: boolean;
    completedAt: string;
    code?: string;
    message?: string;
    destinationCounts?: TableCountSummary;
  } | null;
}

class MigrationExecutionError extends Error {
  readonly statusCode: number;
  readonly code: MigrationErrorReport['code'];
  readonly missingObjects?: MissingStorageObjectInfo[];
  readonly details?: string[];

  constructor(params: {
    statusCode: number;
    code: MigrationErrorReport['code'];
    message: string;
    missingObjects?: MissingStorageObjectInfo[];
    details?: string[];
  }) {
    super(params.message);
    this.statusCode = params.statusCode;
    this.code = params.code;
    this.missingObjects = params.missingObjects;
    this.details = params.details;
  }
}

export function sanitizeDatabaseErrorMessage(err: unknown): string {
  const errObj = err as { code?: string; message?: string } | null;
  const pgCode = errObj?.code;
  if (pgCode === 'ECONNREFUSED') {
    return 'Unable to reach PostgreSQL destination server (connection refused).';
  }
  if (pgCode === 'ENOTFOUND' || pgCode === 'EAI_AGAIN') {
    return 'PostgreSQL destination hostname could not be resolved.';
  }
  if (pgCode === 'ETIMEDOUT') {
    return 'PostgreSQL destination connection timed out.';
  }
  if (pgCode === '28P01' || pgCode === '28000') {
    return 'PostgreSQL destination rejected authentication credentials.';
  }
  if (pgCode === '3D000') {
    return 'PostgreSQL destination database does not exist.';
  }
  if (pgCode === '23505') {
    return 'PostgreSQL unique constraint conflict encountered.';
  }
  if (pgCode === '23503') {
    return 'PostgreSQL foreign-key constraint violation encountered.';
  }

  const rawMsg =
    err instanceof Error
      ? err.message
      : typeof errObj?.message === 'string'
        ? errObj.message
        : 'Unexpected database error';

  // Redact any embedded credentials or URLs from error strings
  return rawMsg
    .replace(/postgres(?:ql)?:\/\/[^\s'"]+/gi, 'postgresql://[REDACTED]')
    .replace(/\/\/[^/\s:@]+:[^/\s@]+@/g, '//[REDACTED]@')
    .slice(0, 300);
}

function emptyCounts(): TableCountSummary {
  return {
    migrations: 0,
    workspaces: 0,
    media: 0,
    playlists: 0,
    playlistItems: 0,
    screens: 0,
    deviceCache: 0,
  };
}

function countsFromSnapshot(snap: SqliteSignageSnapshot): TableCountSummary {
  return {
    migrations: snap.migrations.length,
    workspaces: snap.workspaces.length,
    media: snap.media.length,
    playlists: snap.playlists.length,
    playlistItems: snap.playlistItems.length,
    screens: snap.screens.length,
    deviceCache: snap.deviceCache.length,
  };
}

export function toStrictPgBoolean(value: unknown, fieldName: string): boolean {
  if (typeof value === 'boolean') return value;
  if (value === 1 || value === '1' || value === 'true' || value === 't') return true;
  if (value === 0 || value === '0' || value === 'false' || value === 'f') return false;
  throw new MigrationExecutionError({
    statusCode: 422,
    code: 'MIGRATION_FAILED',
    message: `Invalid boolean value encountered in ${fieldName}`,
  });
}

function normStr(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  return String(v);
}

function normNum(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function findMismatchedFields(
  pairs: Array<[string, unknown, unknown]>
): string[] {
  const diffs: string[] = [];
  for (const [name, a, b] of pairs) {
    if (a !== b) {
      diffs.push(name);
    }
  }
  return diffs;
}

function defaultPgPoolFactory(connectionString: string): PgPoolLike {
  const pool = new Pool(buildPgPoolConfig(connectionString, 4));
  pool.on('error', (err) => {
    console.error('[signage-migration] Idle PG client error:', sanitizeDatabaseErrorMessage(err));
  });
  return pool as unknown as PgPoolLike;
}

export interface SignageMigrationServiceOptions {
  store: SignageStore;
  storage: SignageObjectStorage;
  getMigrationDatabaseUrl?: () => string;
  getMigrationSecret?: () => string;
  poolFactory?: PgPoolFactory;
}

export class SignageMigrationService {
  private readonly store: SignageStore;
  private readonly storage: SignageObjectStorage;
  private readonly getMigrationDatabaseUrl: () => string;
  private readonly getMigrationSecret: () => string;
  private readonly poolFactory: PgPoolFactory;

  private running = false;
  private lastMigration: MigrationStatusReport['lastMigration'] = null;

  constructor(options: SignageMigrationServiceOptions) {
    this.store = options.store;
    this.storage = options.storage;
    this.getMigrationDatabaseUrl =
      options.getMigrationDatabaseUrl ??
      (() => process.env.CASTORA_MIGRATION_DATABASE_URL?.trim() ?? '');
    this.getMigrationSecret =
      options.getMigrationSecret ??
      (() => process.env.CASTORA_MIGRATION_SECRET?.trim() ?? '');
    this.poolFactory = options.poolFactory ?? defaultPgPoolFactory;
  }

  isRunning(): boolean {
    return this.running;
  }

  isSecretConfigured(): boolean {
    return Boolean(this.getMigrationSecret());
  }

  getConfiguredSecret(): string {
    return this.getMigrationSecret();
  }

  async verifyMediaStorage(mediaRows: SqliteMediaRow[]): Promise<StorageVerificationSummary> {
    const missingObjects: MissingStorageObjectInfo[] = [];
    let verifiedCount = 0;

    for (const row of mediaRows) {
      try {
        const head = await this.storage.headObject(row.storage_key);
        if (!head.exists) {
          missingObjects.push({
            mediaId: row.id,
            displayName: row.display_name,
            storageKey: row.storage_key,
            expectedProvider: row.storage_provider,
          });
        } else {
          verifiedCount += 1;
        }
      } catch {
        missingObjects.push({
          mediaId: row.id,
          displayName: row.display_name,
          storageKey: row.storage_key,
          expectedProvider: row.storage_provider,
        });
      }
    }

    return {
      storageProvider: this.storage.provider,
      totalMediaCount: mediaRows.length,
      verifiedCount,
      missingCount: missingObjects.length,
      missingObjects,
    };
  }

  async getStatus(): Promise<MigrationStatusReport> {
    const migrationUrlConfigured = Boolean(this.getMigrationDatabaseUrl());
    const migrationSecretConfigured = Boolean(this.getMigrationSecret());
    const migrationAllowed =
      this.store.dbProvider === 'sqlite' && typeof this.store.exportSnapshot === 'function';

    let sourceCounts: TableCountSummary | null = null;
    let storageVerification: StorageVerificationSummary | null = null;

    if (migrationAllowed && this.store.exportSnapshot) {
      const snapshot = await this.store.exportSnapshot();
      sourceCounts = countsFromSnapshot(snapshot);
      storageVerification = await this.verifyMediaStorage(snapshot.media);
    }

    return {
      activeDbProvider: this.store.dbProvider,
      migrationAllowed,
      migrationUrlConfigured,
      migrationSecretConfigured,
      storageProvider: this.storage.provider,
      inProgress: this.running,
      sourceCounts,
      storageVerification,
      lastMigration: this.lastMigration,
    };
  }

  async migrateToPostgres(options?: {
    dryRun?: boolean;
  }): Promise<MigrationExecutionReport | MigrationErrorReport> {
    const dryRun = options?.dryRun === true;
    const startedAtMs = Date.now();
    const startedAt = new Date(startedAtMs).toISOString();

    if (this.store.dbProvider !== 'sqlite' || typeof this.store.exportSnapshot !== 'function') {
      return {
        ok: false,
        statusCode: 409,
        code: 'INVALID_DB_PROVIDER',
        message: `Migration can only run while SQLite is active (current provider: ${this.store.dbProvider}).`,
        rolledBack: false,
      };
    }

    const migrationUrl = this.getMigrationDatabaseUrl();
    if (!migrationUrl) {
      return {
        ok: false,
        statusCode: 503,
        code: 'MIGRATION_NOT_CONFIGURED',
        message: 'CASTORA_MIGRATION_DATABASE_URL is not configured on the server.',
        rolledBack: false,
      };
    }

    if (this.running) {
      return {
        ok: false,
        statusCode: 409,
        code: 'MIGRATION_IN_PROGRESS',
        message: 'A SQLite-to-PostgreSQL migration is already executing.',
        rolledBack: false,
      };
    }

    this.running = true;
    let pool: PgPoolLike | null = null;
    let client: PgClientLike | null = null;
    let txOpen = false;
    let rolledBack = false;

    try {
      // Step 1: Take a consistent point-in-time SQLite snapshot inside a SQLite read transaction.
      const snapshot = await this.store.exportSnapshot();
      const sourceCounts = countsFromSnapshot(snapshot);

      // Step 2: Verify every media asset exists in Filebase/object storage using HeadObject only.
      const storageVerification = await this.verifyMediaStorage(snapshot.media);
      if (storageVerification.missingCount > 0) {
        const failure: MigrationErrorReport = {
          ok: false,
          statusCode: 409,
          code: 'MISSING_STORAGE_OBJECTS',
          message: `Aborted migration: ${storageVerification.missingCount} media object(s) missing in ${this.storage.provider} object storage.`,
          rolledBack: false,
          missingObjects: storageVerification.missingObjects,
        };
        this.lastMigration = {
          ok: false,
          dryRun,
          committed: false,
          completedAt: new Date().toISOString(),
          code: failure.code,
          message: failure.message,
        };
        return failure;
      }

      // Step 3: Connect to destination PostgreSQL using CASTORA_MIGRATION_DATABASE_URL.
      try {
        pool = this.poolFactory(migrationUrl);
        client = await pool.connect();
      } catch (err) {
        const failure: MigrationErrorReport = {
          ok: false,
          statusCode: 502,
          code: 'POSTGRES_CONNECTION_FAILED',
          message: sanitizeDatabaseErrorMessage(err),
          rolledBack: false,
        };
        this.lastMigration = {
          ok: false,
          dryRun,
          committed: false,
          completedAt: new Date().toISOString(),
          code: failure.code,
          message: failure.message,
        };
        return failure;
      }

      // Step 4: Execute atomic transaction on PostgreSQL (DDL + conflict check + FK-ordered inserts + verification).
      await client.query('BEGIN');
      txOpen = true;

      try {
        await client.query("SELECT pg_advisory_xact_lock(hashtext('castora_signage_migration_v1'))");
      } catch {
        // Non-PG test adapters without pg_advisory_xact_lock still run under single-process lock.
      }

      await client.query(POSTGRES_SIGNAGE_SCHEMA_SQL);
      try {
        const checkConstraints = await client.query<{ conname: string }>(
          `SELECT conname
           FROM pg_constraint
           WHERE conrelid = 'signage_screens'::regclass
             AND contype = 'c'
             AND pg_get_constraintdef(oid) ILIKE '%slot_number%'`
        );
        for (const row of checkConstraints.rows) {
          const name = String(row.conname).replace(/"/g, '""');
          await client.query(`ALTER TABLE signage_screens DROP CONSTRAINT IF EXISTS "${name}"`);
        }
      } catch {
        // Ignore pg_constraint lookup on non-Postgres mock adapters
      }
      await client.query(POSTGRES_SIGNAGE_INDEXES_SQL);

      const insertedCounts = emptyCounts();
      const skippedIdenticalCounts = emptyCounts();

      // Load existing rows inside transaction for conflict & idempotent retry checks.
      const existingWorkspaces = new Map(
        (await client.query<Record<string, unknown>>('SELECT * FROM signage_workspaces')).rows.map(
          (r) => [String(r.id), r]
        )
      );
      const existingMedia = new Map(
        (await client.query<Record<string, unknown>>('SELECT * FROM signage_media')).rows.map(
          (r) => [String(r.id), r]
        )
      );
      const existingPlaylists = new Map(
        (await client.query<Record<string, unknown>>('SELECT * FROM signage_playlists')).rows.map(
          (r) => [String(r.id), r]
        )
      );
      const existingPlaylistItems = new Map(
        (
          await client.query<Record<string, unknown>>('SELECT * FROM signage_playlist_items')
        ).rows.map((r) => [String(r.id), r])
      );
      const existingScreensRows = (
        await client.query<Record<string, unknown>>('SELECT * FROM signage_screens')
      ).rows;
      const existingScreens = new Map(existingScreensRows.map((r) => [String(r.id), r]));
      const screenByCode = new Map(
        existingScreensRows.map((r) => [String(r.screen_code), String(r.id)])
      );
      const screenByWorkspaceSlot = new Map(
        existingScreensRows.map((r) => [
          `${String(r.workspace_id)}:${Number(r.slot_number)}`,
          String(r.id),
        ])
      );
      const existingDeviceCache = new Map(
        (
          await client.query<Record<string, unknown>>('SELECT * FROM signage_device_cache')
        ).rows.map((r) => [`${String(r.screen_id)}:${String(r.media_id)}`, r])
      );
      const existingMigrations = new Map(
        (await client.query<Record<string, unknown>>('SELECT * FROM signage_migrations')).rows.map(
          (r) => [String(r.id), r]
        )
      );

      // 1. signage_workspaces
      for (const row of snapshot.workspaces) {
        const existing = existingWorkspaces.get(row.id);
        if (existing) {
          const diffs = findMismatchedFields([
            ['host_token_hash', normStr(existing.host_token_hash), row.host_token_hash],
            ['recovery_code_hash', normStr(existing.recovery_code_hash), row.recovery_code_hash],
            ['created_at', normStr(existing.created_at), row.created_at],
          ]);
          if (diffs.length > 0) {
            throw new MigrationExecutionError({
              statusCode: 409,
              code: 'MIGRATION_CONFLICT',
              message: `Conflict in signage_workspaces for id "${row.id}": differing fields [${diffs.join(', ')}]`,
              details: diffs,
            });
          }
          skippedIdenticalCounts.workspaces += 1;
          continue;
        }
        await client.query(
          `INSERT INTO signage_workspaces (id, host_token_hash, recovery_code_hash, created_at)
           VALUES ($1, $2, $3, $4)`,
          [row.id, row.host_token_hash, row.recovery_code_hash, row.created_at]
        );
        insertedCounts.workspaces += 1;
      }

      // 2. signage_media
      for (const row of snapshot.media) {
        const existing = existingMedia.get(row.id);
        if (existing) {
          const diffs = findMismatchedFields([
            ['workspace_id', normStr(existing.workspace_id), row.workspace_id],
            ['original_name', normStr(existing.original_name), row.original_name],
            ['display_name', normStr(existing.display_name), row.display_name],
            ['media_kind', normStr(existing.media_kind), row.media_kind],
            ['mime_type', normStr(existing.mime_type), row.mime_type],
            ['format', normStr(existing.format), row.format],
            ['size_bytes', normNum(existing.size_bytes), Number(row.size_bytes)],
            ['duration_sec', normNum(existing.duration_sec), normNum(row.duration_sec)],
            ['width', normNum(existing.width), normNum(row.width)],
            ['height', normNum(existing.height), normNum(row.height)],
            ['sha256', normStr(existing.sha256), row.sha256],
            ['storage_provider', normStr(existing.storage_provider), row.storage_provider],
            ['storage_key', normStr(existing.storage_key), row.storage_key],
            ['upload_status', normStr(existing.upload_status), row.upload_status],
            ['created_at', normStr(existing.created_at), row.created_at],
            ['updated_at', normStr(existing.updated_at), row.updated_at],
          ]);
          if (diffs.length > 0) {
            throw new MigrationExecutionError({
              statusCode: 409,
              code: 'MIGRATION_CONFLICT',
              message: `Conflict in signage_media for id "${row.id}": differing fields [${diffs.join(', ')}]`,
              details: diffs,
            });
          }
          skippedIdenticalCounts.media += 1;
          continue;
        }
        await client.query(
          `INSERT INTO signage_media (
             id, workspace_id, original_name, display_name, media_kind, mime_type, format,
             size_bytes, duration_sec, width, height, sha256, storage_provider, storage_key,
             upload_status, created_at, updated_at
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
          [
            row.id,
            row.workspace_id,
            row.original_name,
            row.display_name,
            row.media_kind,
            row.mime_type,
            row.format,
            Number(row.size_bytes),
            row.duration_sec === null ? null : Number(row.duration_sec),
            row.width === null ? null : Number(row.width),
            row.height === null ? null : Number(row.height),
            row.sha256,
            row.storage_provider,
            row.storage_key,
            row.upload_status,
            row.created_at,
            row.updated_at,
          ]
        );
        insertedCounts.media += 1;
      }

      // 3. signage_playlists (loop_playlist INTEGER -> BOOLEAN)
      for (const row of snapshot.playlists) {
        const loopBool = toStrictPgBoolean(row.loop_playlist, `signage_playlists(${row.id}).loop_playlist`);
        const existing = existingPlaylists.get(row.id);
        if (existing) {
          const existingLoop = toStrictPgBoolean(
            existing.loop_playlist,
            `postgres.signage_playlists(${row.id}).loop_playlist`
          );
          const diffs = findMismatchedFields([
            ['workspace_id', normStr(existing.workspace_id), row.workspace_id],
            ['name', normStr(existing.name), row.name],
            ['description', normStr(existing.description), row.description],
            ['loop_playlist', existingLoop, loopBool],
            ['created_at', normStr(existing.created_at), row.created_at],
            ['updated_at', normStr(existing.updated_at), row.updated_at],
          ]);
          if (diffs.length > 0) {
            throw new MigrationExecutionError({
              statusCode: 409,
              code: 'MIGRATION_CONFLICT',
              message: `Conflict in signage_playlists for id "${row.id}": differing fields [${diffs.join(', ')}]`,
              details: diffs,
            });
          }
          skippedIdenticalCounts.playlists += 1;
          continue;
        }
        await client.query(
          `INSERT INTO signage_playlists (id, workspace_id, name, description, loop_playlist, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [row.id, row.workspace_id, row.name, row.description, loopBool, row.created_at, row.updated_at]
        );
        insertedCounts.playlists += 1;
      }

      // 4. signage_playlist_items (play_until_end INTEGER -> BOOLEAN)
      for (const row of snapshot.playlistItems) {
        const playUntilEndBool = toStrictPgBoolean(
          row.play_until_end,
          `signage_playlist_items(${row.id}).play_until_end`
        );
        const existing = existingPlaylistItems.get(row.id);
        if (existing) {
          const existingPlayUntilEnd = toStrictPgBoolean(
            existing.play_until_end,
            `postgres.signage_playlist_items(${row.id}).play_until_end`
          );
          const diffs = findMismatchedFields([
            ['playlist_id', normStr(existing.playlist_id), row.playlist_id],
            ['media_id', normStr(existing.media_id), row.media_id],
            ['sort_order', normNum(existing.sort_order), Number(row.sort_order)],
            ['image_duration_sec', normNum(existing.image_duration_sec), Number(row.image_duration_sec)],
            ['repeat_count', normNum(existing.repeat_count), Number(row.repeat_count)],
            ['play_until_end', existingPlayUntilEnd, playUntilEndBool],
            ['created_at', normStr(existing.created_at), row.created_at],
          ]);
          if (diffs.length > 0) {
            throw new MigrationExecutionError({
              statusCode: 409,
              code: 'MIGRATION_CONFLICT',
              message: `Conflict in signage_playlist_items for id "${row.id}": differing fields [${diffs.join(', ')}]`,
              details: diffs,
            });
          }
          skippedIdenticalCounts.playlistItems += 1;
          continue;
        }
        await client.query(
          `INSERT INTO signage_playlist_items (
             id, playlist_id, media_id, sort_order, image_duration_sec, repeat_count, play_until_end, created_at
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [
            row.id,
            row.playlist_id,
            row.media_id,
            Number(row.sort_order),
            Number(row.image_duration_sec),
            Number(row.repeat_count),
            playUntilEndBool,
            row.created_at,
          ]
        );
        insertedCounts.playlistItems += 1;
      }

      // 5. signage_screens
      for (const row of snapshot.screens) {
        const ownerByCode = screenByCode.get(row.screen_code);
        if (ownerByCode && ownerByCode !== row.id) {
          throw new MigrationExecutionError({
            statusCode: 409,
            code: 'MIGRATION_CONFLICT',
            message: `Conflict in signage_screens: screen_code "${row.screen_code}" already belongs to another screen ("${ownerByCode}").`,
          });
        }
        const slotKey = `${row.workspace_id}:${Number(row.slot_number)}`;
        const ownerBySlot = screenByWorkspaceSlot.get(slotKey);
        if (ownerBySlot && ownerBySlot !== row.id) {
          throw new MigrationExecutionError({
            statusCode: 409,
            code: 'MIGRATION_CONFLICT',
            message: `Conflict in signage_screens: slot ${row.slot_number} in workspace "${row.workspace_id}" is already occupied by "${ownerBySlot}".`,
          });
        }

        const existing = existingScreens.get(row.id);
        if (existing) {
          const diffs = findMismatchedFields([
            ['workspace_id', normStr(existing.workspace_id), row.workspace_id],
            ['slot_number', normNum(existing.slot_number), Number(row.slot_number)],
            ['screen_code', normStr(existing.screen_code), row.screen_code],
            ['name', normStr(existing.name), row.name],
            ['platform', normStr(existing.platform), row.platform],
            ['device_type', normStr(existing.device_type), row.device_type],
            ['device_id', normStr(existing.device_id), row.device_id],
            ['paired_from_room_id', normStr(existing.paired_from_room_id), row.paired_from_room_id],
            ['token_hash', normStr(existing.token_hash), row.token_hash],
            ['assigned_playlist_id', normStr(existing.assigned_playlist_id), row.assigned_playlist_id],
            ['playback_command', normStr(existing.playback_command), row.playback_command],
            ['playback_state', normStr(existing.playback_state), row.playback_state],
            ['current_item_id', normStr(existing.current_item_id), row.current_item_id],
            ['current_media_id', normStr(existing.current_media_id), row.current_media_id],
            ['current_media_name', normStr(existing.current_media_name), row.current_media_name],
            ['current_position_sec', normNum(existing.current_position_sec), Number(row.current_position_sec)],
            ['total_playback_sec', normNum(existing.total_playback_sec), Number(row.total_playback_sec)],
            ['last_sync_at', normStr(existing.last_sync_at), row.last_sync_at],
            ['last_sync_error', normStr(existing.last_sync_error), row.last_sync_error],
            ['last_seen_at', normStr(existing.last_seen_at), row.last_seen_at],
            ['revision', normNum(existing.revision), Number(row.revision)],
            ['created_at', normStr(existing.created_at), row.created_at],
            ['updated_at', normStr(existing.updated_at), row.updated_at],
          ]);
          if (diffs.length > 0) {
            throw new MigrationExecutionError({
              statusCode: 409,
              code: 'MIGRATION_CONFLICT',
              message: `Conflict in signage_screens for id "${row.id}": differing fields [${diffs.join(', ')}]`,
              details: diffs,
            });
          }
          skippedIdenticalCounts.screens += 1;
          continue;
        }

        await client.query(
          `INSERT INTO signage_screens (
             id, workspace_id, slot_number, screen_code, name, platform, device_type,
             device_id, paired_from_room_id, token_hash, assigned_playlist_id,
             playback_command, playback_state, current_item_id, current_media_id,
             current_media_name, current_position_sec, total_playback_sec,
             last_sync_at, last_sync_error, last_seen_at, revision, created_at, updated_at
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24)`,
          [
            row.id,
            row.workspace_id,
            Number(row.slot_number),
            row.screen_code,
            row.name,
            row.platform,
            row.device_type,
            row.device_id,
            row.paired_from_room_id,
            row.token_hash,
            row.assigned_playlist_id,
            row.playback_command,
            row.playback_state,
            row.current_item_id,
            row.current_media_id,
            row.current_media_name,
            Number(row.current_position_sec),
            Number(row.total_playback_sec),
            row.last_sync_at,
            row.last_sync_error,
            row.last_seen_at,
            Number(row.revision),
            row.created_at,
            row.updated_at,
          ]
        );
        screenByCode.set(row.screen_code, row.id);
        screenByWorkspaceSlot.set(slotKey, row.id);
        insertedCounts.screens += 1;
      }

      // 6. signage_device_cache
      for (const row of snapshot.deviceCache) {
        const key = `${row.screen_id}:${row.media_id}`;
        const existing = existingDeviceCache.get(key);
        if (existing) {
          const diffs = findMismatchedFields([
            ['status', normStr(existing.status), row.status],
            ['sha256', normStr(existing.sha256), row.sha256],
            ['bytes_cached', normNum(existing.bytes_cached), Number(row.bytes_cached)],
            ['bytes_total', normNum(existing.bytes_total), Number(row.bytes_total)],
            ['synced_at', normStr(existing.synced_at), row.synced_at],
            ['error_message', normStr(existing.error_message), row.error_message],
          ]);
          if (diffs.length > 0) {
            throw new MigrationExecutionError({
              statusCode: 409,
              code: 'MIGRATION_CONFLICT',
              message: `Conflict in signage_device_cache for (${row.screen_id}, ${row.media_id}): differing fields [${diffs.join(', ')}]`,
              details: diffs,
            });
          }
          skippedIdenticalCounts.deviceCache += 1;
          continue;
        }
        await client.query(
          `INSERT INTO signage_device_cache (
             screen_id, media_id, status, sha256, bytes_cached, bytes_total, synced_at, error_message
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [
            row.screen_id,
            row.media_id,
            row.status,
            row.sha256,
            Number(row.bytes_cached),
            Number(row.bytes_total),
            row.synced_at,
            row.error_message,
          ]
        );
        insertedCounts.deviceCache += 1;
      }

      // 7. signage_migrations
      for (const row of snapshot.migrations) {
        const existing = existingMigrations.get(row.id);
        if (existing) {
          const diffs = findMismatchedFields([
            ['applied_at', normStr(existing.applied_at), row.applied_at],
          ]);
          if (diffs.length > 0) {
            throw new MigrationExecutionError({
              statusCode: 409,
              code: 'MIGRATION_CONFLICT',
              message: `Conflict in signage_migrations for id "${row.id}": differing applied_at`,
              details: diffs,
            });
          }
          skippedIdenticalCounts.migrations += 1;
          continue;
        }
        await client.query(
          'INSERT INTO signage_migrations (id, applied_at) VALUES ($1, $2)',
          [row.id, row.applied_at]
        );
        insertedCounts.migrations += 1;
      }

      // Step 5: Verify destination data inside the same transaction BEFORE COMMIT.
      const { destinationCounts, verification } = await this.verifyDestinationTransaction(
        client,
        snapshot
      );
      if (!verification.verified) {
        throw new MigrationExecutionError({
          statusCode: 500,
          code: 'VERIFICATION_FAILED',
          message: `Post-migration data verification failed: ${verification.failures.join('; ')}`,
          details: verification.failures,
        });
      }

      if (dryRun) {
        await client.query('ROLLBACK');
        txOpen = false;
        rolledBack = true;
      } else {
        await client.query('COMMIT');
        txOpen = false;
      }

      const completedAtMs = Date.now();
      const report: MigrationExecutionReport = {
        ok: true,
        dryRun,
        committed: !dryRun,
        rolledBack,
        startedAt,
        completedAt: new Date(completedAtMs).toISOString(),
        durationMs: Math.max(0, completedAtMs - startedAtMs),
        sourceCounts,
        insertedCounts,
        skippedIdenticalCounts,
        destinationCounts,
        storageVerification,
        verification,
      };
      this.lastMigration = {
        ok: true,
        dryRun,
        committed: !dryRun,
        completedAt: report.completedAt,
        destinationCounts,
      };
      return report;
    } catch (err) {
      if (client && txOpen) {
        try {
          await client.query('ROLLBACK');
          rolledBack = true;
        } catch {
          // Ignore rollback failure
        }
        txOpen = false;
      }

      if (err instanceof MigrationExecutionError) {
        const failure: MigrationErrorReport = {
          ok: false,
          statusCode: err.statusCode,
          code: err.code,
          message: err.message,
          rolledBack,
          ...(err.missingObjects ? { missingObjects: err.missingObjects } : {}),
          ...(err.details ? { details: err.details } : {}),
        };
        this.lastMigration = {
          ok: false,
          dryRun,
          committed: false,
          completedAt: new Date().toISOString(),
          code: failure.code,
          message: failure.message,
        };
        return failure;
      }

      const safeMessage = sanitizeDatabaseErrorMessage(err);
      const failure: MigrationErrorReport = {
        ok: false,
        statusCode: 500,
        code: 'MIGRATION_FAILED',
        message: safeMessage,
        rolledBack,
      };
      this.lastMigration = {
        ok: false,
        dryRun,
        committed: false,
        completedAt: new Date().toISOString(),
        code: failure.code,
        message: failure.message,
      };
      return failure;
    } finally {
      if (client) {
        try {
          client.release();
        } catch {
          // Ignore client release errors
        }
      }
      if (pool) {
        try {
          await pool.end();
        } catch {
          // Ignore pool close errors
        }
      }
      this.running = false;
    }
  }

  private async verifyDestinationTransaction(
    client: PgClientLike,
    snapshot: SqliteSignageSnapshot
  ): Promise<{
    destinationCounts: TableCountSummary;
    verification: MigrationVerificationReport;
  }> {
    const failures: string[] = [];

    const destMigrations = (
      await client.query<Record<string, unknown>>('SELECT * FROM signage_migrations')
    ).rows;
    const destWorkspaces = (
      await client.query<Record<string, unknown>>('SELECT * FROM signage_workspaces')
    ).rows;
    const destMedia = (
      await client.query<Record<string, unknown>>('SELECT * FROM signage_media')
    ).rows;
    const destPlaylists = (
      await client.query<Record<string, unknown>>('SELECT * FROM signage_playlists')
    ).rows;
    const destPlaylistItems = (
      await client.query<Record<string, unknown>>('SELECT * FROM signage_playlist_items')
    ).rows;
    const destScreens = (
      await client.query<Record<string, unknown>>('SELECT * FROM signage_screens')
    ).rows;
    const destDeviceCache = (
      await client.query<Record<string, unknown>>('SELECT * FROM signage_device_cache')
    ).rows;

    const destinationCounts: TableCountSummary = {
      migrations: destMigrations.length,
      workspaces: destWorkspaces.length,
      media: destMedia.length,
      playlists: destPlaylists.length,
      playlistItems: destPlaylistItems.length,
      screens: destScreens.length,
      deviceCache: destDeviceCache.length,
    };

    const sourceCounts = countsFromSnapshot(snapshot);
    const countsMatch =
      destinationCounts.migrations >= sourceCounts.migrations &&
      destinationCounts.workspaces >= sourceCounts.workspaces &&
      destinationCounts.media >= sourceCounts.media &&
      destinationCounts.playlists >= sourceCounts.playlists &&
      destinationCounts.playlistItems >= sourceCounts.playlistItems &&
      destinationCounts.screens >= sourceCounts.screens &&
      destinationCounts.deviceCache >= sourceCounts.deviceCache;

    if (!countsMatch) {
      failures.push('Destination row counts are smaller than SQLite source counts');
    }

    const wsMap = new Map(destWorkspaces.map((r) => [String(r.id), r]));
    const mediaMap = new Map(destMedia.map((r) => [String(r.id), r]));
    const playlistMap = new Map(destPlaylists.map((r) => [String(r.id), r]));
    const itemMap = new Map(destPlaylistItems.map((r) => [String(r.id), r]));
    const screenMap = new Map(destScreens.map((r) => [String(r.id), r]));
    const cacheMap = new Map(
      destDeviceCache.map((r) => [`${String(r.screen_id)}:${String(r.media_id)}`, r])
    );
    const migrationMap = new Map(destMigrations.map((r) => [String(r.id), r]));

    // 1. Primary keys & token hashes on workspaces
    let allPrimaryKeysPresent = true;
    let tokenHashesValid = true;
    for (const src of snapshot.workspaces) {
      const dst = wsMap.get(src.id);
      if (!dst) {
        allPrimaryKeysPresent = false;
        failures.push(`Missing workspace primary key "${src.id}"`);
        continue;
      }
      if (
        normStr(dst.host_token_hash) !== src.host_token_hash ||
        normStr(dst.recovery_code_hash) !== src.recovery_code_hash
      ) {
        tokenHashesValid = false;
        failures.push(`Workspace token or recovery hash mismatch for "${src.id}"`);
      }
    }

    // 2. Media PKs + workspace FK
    let foreignKeysValid = true;
    for (const src of snapshot.media) {
      const dst = mediaMap.get(src.id);
      if (!dst) {
        allPrimaryKeysPresent = false;
        failures.push(`Missing media primary key "${src.id}"`);
        continue;
      }
      if (!wsMap.has(String(dst.workspace_id))) {
        foreignKeysValid = false;
        failures.push(`Orphaned signage_media.workspace_id on "${src.id}"`);
      }
    }

    // 3. Playlists PKs + workspace FK + boolean loop_playlist
    let booleansValid = true;
    for (const src of snapshot.playlists) {
      const dst = playlistMap.get(src.id);
      if (!dst) {
        allPrimaryKeysPresent = false;
        failures.push(`Missing playlist primary key "${src.id}"`);
        continue;
      }
      if (!wsMap.has(String(dst.workspace_id))) {
        foreignKeysValid = false;
        failures.push(`Orphaned signage_playlists.workspace_id on "${src.id}"`);
      }
      const expectedLoop = toStrictPgBoolean(src.loop_playlist, 'src.loop_playlist');
      const actualLoop = toStrictPgBoolean(dst.loop_playlist, 'dst.loop_playlist');
      if (typeof dst.loop_playlist !== 'boolean' || actualLoop !== expectedLoop) {
        booleansValid = false;
        failures.push(`Invalid loop_playlist boolean conversion on "${src.id}"`);
      }
    }

    // 4. Playlist items PKs + FKs + boolean play_until_end
    for (const src of snapshot.playlistItems) {
      const dst = itemMap.get(src.id);
      if (!dst) {
        allPrimaryKeysPresent = false;
        failures.push(`Missing playlist item primary key "${src.id}"`);
        continue;
      }
      if (!playlistMap.has(String(dst.playlist_id)) || !mediaMap.has(String(dst.media_id))) {
        foreignKeysValid = false;
        failures.push(`Orphaned foreign key on signage_playlist_items "${src.id}"`);
      }
      const expectedEnd = toStrictPgBoolean(src.play_until_end, 'src.play_until_end');
      const actualEnd = toStrictPgBoolean(dst.play_until_end, 'dst.play_until_end');
      if (typeof dst.play_until_end !== 'boolean' || actualEnd !== expectedEnd) {
        booleansValid = false;
        failures.push(`Invalid play_until_end boolean conversion on "${src.id}"`);
      }
    }

    // 5. Screens PKs + FKs + assignments + token_hash
    let screenAssignmentsValid = true;
    for (const src of snapshot.screens) {
      const dst = screenMap.get(src.id);
      if (!dst) {
        allPrimaryKeysPresent = false;
        failures.push(`Missing screen primary key "${src.id}"`);
        continue;
      }
      if (!wsMap.has(String(dst.workspace_id))) {
        foreignKeysValid = false;
        failures.push(`Orphaned signage_screens.workspace_id on "${src.id}"`);
      }
      if (dst.assigned_playlist_id !== null && !playlistMap.has(String(dst.assigned_playlist_id))) {
        foreignKeysValid = false;
        failures.push(`Orphaned signage_screens.assigned_playlist_id on "${src.id}"`);
      }
      if (normStr(dst.token_hash) !== src.token_hash) {
        tokenHashesValid = false;
        failures.push(`Screen token hash mismatch for "${src.id}"`);
      }
      if (
        normStr(dst.screen_code) !== src.screen_code ||
        normNum(dst.slot_number) !== Number(src.slot_number) ||
        normStr(dst.assigned_playlist_id) !== src.assigned_playlist_id ||
        normStr(dst.playback_command) !== src.playback_command
      ) {
        screenAssignmentsValid = false;
        failures.push(`Screen assignment/code mismatch for "${src.id}"`);
      }
    }

    // 6. Device cache PKs + FKs + sha256
    let deviceCacheValid = true;
    for (const src of snapshot.deviceCache) {
      const key = `${src.screen_id}:${src.media_id}`;
      const dst = cacheMap.get(key);
      if (!dst) {
        allPrimaryKeysPresent = false;
        deviceCacheValid = false;
        failures.push(`Missing signage_device_cache key (${key})`);
        continue;
      }
      if (!screenMap.has(String(dst.screen_id)) || !mediaMap.has(String(dst.media_id))) {
        foreignKeysValid = false;
        failures.push(`Orphaned foreign key on signage_device_cache (${key})`);
      }
      if (
        normStr(dst.status) !== src.status ||
        normStr(dst.sha256) !== src.sha256 ||
        normNum(dst.bytes_cached) !== Number(src.bytes_cached) ||
        normNum(dst.bytes_total) !== Number(src.bytes_total)
      ) {
        deviceCacheValid = false;
        failures.push(`Device cache metadata mismatch for (${key})`);
      }
    }

    // 7. Migration history
    let migrationHistoryValid = true;
    for (const src of snapshot.migrations) {
      const dst = migrationMap.get(src.id);
      if (!dst || normStr(dst.applied_at) !== src.applied_at) {
        migrationHistoryValid = false;
        failures.push(`Migration history mismatch for "${src.id}"`);
      }
    }

    const verified =
      countsMatch &&
      allPrimaryKeysPresent &&
      foreignKeysValid &&
      tokenHashesValid &&
      booleansValid &&
      screenAssignmentsValid &&
      deviceCacheValid &&
      migrationHistoryValid;

    return {
      destinationCounts,
      verification: {
        verified,
        countsMatch,
        allPrimaryKeysPresent,
        foreignKeysValid,
        tokenHashesValid,
        booleansValid,
        screenAssignmentsValid,
        deviceCacheValid,
        migrationHistoryValid,
        failures,
      },
    };
  }
}
