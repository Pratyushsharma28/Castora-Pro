import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startCastoraServer } from '../server.ts';
import {
  type PgClientLike,
  type PgPoolLike,
  type PgQueryResult,
  type MigrationExecutionReport,
  type MigrationErrorReport,
  type MigrationStatusReport,
} from '../apps/server/signageMigration.ts';
import type { SignageMediaAsset, SignagePlaylist, SignageScreen } from '../apps/server/signageTypes.ts';

interface SimulatedDbState {
  migrations: Array<Record<string, unknown>>;
  workspaces: Array<Record<string, unknown>>;
  media: Array<Record<string, unknown>>;
  playlists: Array<Record<string, unknown>>;
  playlistItems: Array<Record<string, unknown>>;
  screens: Array<Record<string, unknown>>;
  deviceCache: Array<Record<string, unknown>>;
}

function emptyDbState(): SimulatedDbState {
  return {
    migrations: [],
    workspaces: [],
    media: [],
    playlists: [],
    playlistItems: [],
    screens: [],
    deviceCache: [],
  };
}

function cloneDbState(state: SimulatedDbState): SimulatedDbState {
  return structuredClone(state);
}

/**
 * Stateful PostgreSQL transaction/constraint simulator that enforces:
 * - Real BEGIN / COMMIT / ROLLBACK snapshots
 * - Real JS boolean requirement on loop_playlist and play_until_end
 * - Primary keys, UNIQUE(screen_code), UNIQUE(workspace_id, slot_number), and Foreign Keys
 */
class SimulatedPostgresPool implements PgPoolLike {
  committed: SimulatedDbState = emptyDbState();
  failOnSqlSubstring: string | null = null;
  delayMs = 0;

  async connect(): Promise<PgClientLike> {
    const pool = this;
    let txWorking: SimulatedDbState | null = null;

    const getActiveState = () => txWorking ?? pool.committed;

    return {
      async query<T extends Record<string, unknown> = Record<string, unknown>>(
        sql: string,
        params: unknown[] = []
      ): Promise<PgQueryResult<T>> {
        if (pool.delayMs > 0) {
          await new Promise((r) => setTimeout(r, pool.delayMs));
        }

        const trimmed = sql.trim();
        if (pool.failOnSqlSubstring && trimmed.includes(pool.failOnSqlSubstring)) {
          throw new Error(`Simulated PostgreSQL fault triggered on "${pool.failOnSqlSubstring}"`);
        }

        if (/^BEGIN$/i.test(trimmed)) {
          txWorking = cloneDbState(pool.committed);
          return { rows: [], rowCount: 0 };
        }
        if (/^COMMIT$/i.test(trimmed)) {
          if (txWorking) {
            pool.committed = txWorking;
            txWorking = null;
          }
          return { rows: [], rowCount: 0 };
        }
        if (/^ROLLBACK$/i.test(trimmed)) {
          txWorking = null;
          return { rows: [], rowCount: 0 };
        }

        if (
          trimmed.includes('pg_advisory_xact_lock') ||
          trimmed.includes('pg_constraint') ||
          /^CREATE\s+(?:TABLE|INDEX)/i.test(trimmed) ||
          /^ALTER\s+TABLE/i.test(trimmed)
        ) {
          return { rows: [], rowCount: 0 };
        }

        const state = getActiveState();

        if (/^SELECT \* FROM signage_migrations$/i.test(trimmed)) {
          return { rows: structuredClone(state.migrations) as T[], rowCount: state.migrations.length };
        }
        if (/^SELECT \* FROM signage_workspaces$/i.test(trimmed)) {
          return { rows: structuredClone(state.workspaces) as T[], rowCount: state.workspaces.length };
        }
        if (/^SELECT \* FROM signage_media$/i.test(trimmed)) {
          return { rows: structuredClone(state.media) as T[], rowCount: state.media.length };
        }
        if (/^SELECT \* FROM signage_playlists$/i.test(trimmed)) {
          return { rows: structuredClone(state.playlists) as T[], rowCount: state.playlists.length };
        }
        if (/^SELECT \* FROM signage_playlist_items$/i.test(trimmed)) {
          return {
            rows: structuredClone(state.playlistItems) as T[],
            rowCount: state.playlistItems.length,
          };
        }
        if (/^SELECT \* FROM signage_screens$/i.test(trimmed)) {
          return { rows: structuredClone(state.screens) as T[], rowCount: state.screens.length };
        }
        if (/^SELECT \* FROM signage_device_cache$/i.test(trimmed)) {
          return {
            rows: structuredClone(state.deviceCache) as T[],
            rowCount: state.deviceCache.length,
          };
        }

        if (/^INSERT INTO signage_workspaces/i.test(trimmed)) {
          const [id, host_token_hash, recovery_code_hash, created_at] = params;
          if (state.workspaces.some((w) => w.id === id)) {
            throw Object.assign(new Error('duplicate key value violates unique constraint'), { code: '23505' });
          }
          state.workspaces.push({ id, host_token_hash, recovery_code_hash, created_at });
          return { rows: [], rowCount: 1 };
        }

        if (/^INSERT INTO signage_media/i.test(trimmed)) {
          const [
            id,
            workspace_id,
            original_name,
            display_name,
            media_kind,
            mime_type,
            format,
            size_bytes,
            duration_sec,
            width,
            height,
            sha256,
            storage_provider,
            storage_key,
            upload_status,
            created_at,
            updated_at,
          ] = params;
          if (!state.workspaces.some((w) => w.id === workspace_id)) {
            throw Object.assign(new Error('foreign key violation on signage_media.workspace_id'), { code: '23503' });
          }
          if (state.media.some((m) => m.id === id)) {
            throw Object.assign(new Error('duplicate key value violates unique constraint'), { code: '23505' });
          }
          state.media.push({
            id,
            workspace_id,
            original_name,
            display_name,
            media_kind,
            mime_type,
            format,
            // node-postgres returns BIGINT columns as string
            size_bytes: String(size_bytes),
            duration_sec,
            width,
            height,
            sha256,
            storage_provider,
            storage_key,
            upload_status,
            created_at,
            updated_at,
          });
          return { rows: [], rowCount: 1 };
        }

        if (/^INSERT INTO signage_playlists/i.test(trimmed)) {
          const [id, workspace_id, name, description, loop_playlist, created_at, updated_at] = params;
          if (typeof loop_playlist !== 'boolean') {
            throw new Error(`column "loop_playlist" is of type boolean but expression is of type ${typeof loop_playlist}`);
          }
          if (!state.workspaces.some((w) => w.id === workspace_id)) {
            throw Object.assign(new Error('foreign key violation on signage_playlists.workspace_id'), { code: '23503' });
          }
          if (state.playlists.some((p) => p.id === id)) {
            throw Object.assign(new Error('duplicate key value violates unique constraint'), { code: '23505' });
          }
          state.playlists.push({
            id,
            workspace_id,
            name,
            description,
            loop_playlist,
            created_at,
            updated_at,
          });
          return { rows: [], rowCount: 1 };
        }

        if (/^INSERT INTO signage_playlist_items/i.test(trimmed)) {
          const [
            id,
            playlist_id,
            media_id,
            sort_order,
            image_duration_sec,
            repeat_count,
            play_until_end,
            created_at,
          ] = params;
          if (typeof play_until_end !== 'boolean') {
            throw new Error(`column "play_until_end" is of type boolean but expression is of type ${typeof play_until_end}`);
          }
          if (
            !state.playlists.some((p) => p.id === playlist_id) ||
            !state.media.some((m) => m.id === media_id)
          ) {
            throw Object.assign(new Error('foreign key violation on signage_playlist_items'), { code: '23503' });
          }
          if (state.playlistItems.some((i) => i.id === id)) {
            throw Object.assign(new Error('duplicate key value violates unique constraint'), { code: '23505' });
          }
          state.playlistItems.push({
            id,
            playlist_id,
            media_id,
            sort_order,
            image_duration_sec,
            repeat_count,
            play_until_end,
            created_at,
          });
          return { rows: [], rowCount: 1 };
        }

        if (/^INSERT INTO signage_screens/i.test(trimmed)) {
          const [
            id,
            workspace_id,
            slot_number,
            screen_code,
            name,
            platform,
            device_type,
            device_id,
            paired_from_room_id,
            token_hash,
            assigned_playlist_id,
            playback_command,
            playback_state,
            current_item_id,
            current_media_id,
            current_media_name,
            current_position_sec,
            total_playback_sec,
            last_sync_at,
            last_sync_error,
            last_seen_at,
            revision,
            created_at,
            updated_at,
          ] = params;
          if (!state.workspaces.some((w) => w.id === workspace_id)) {
            throw Object.assign(new Error('foreign key violation on signage_screens.workspace_id'), { code: '23503' });
          }
          if (
            assigned_playlist_id !== null &&
            !state.playlists.some((p) => p.id === assigned_playlist_id)
          ) {
            throw Object.assign(new Error('foreign key violation on signage_screens.assigned_playlist_id'), { code: '23503' });
          }
          if (
            state.screens.some(
              (s) =>
                s.id === id ||
                s.screen_code === screen_code ||
                (s.workspace_id === workspace_id && s.slot_number === slot_number)
            )
          ) {
            throw Object.assign(new Error('duplicate key value violates unique constraint'), { code: '23505' });
          }
          state.screens.push({
            id,
            workspace_id,
            slot_number,
            screen_code,
            name,
            platform,
            device_type,
            device_id,
            paired_from_room_id,
            token_hash,
            assigned_playlist_id,
            playback_command,
            playback_state,
            current_item_id,
            current_media_id,
            current_media_name,
            current_position_sec,
            total_playback_sec,
            last_sync_at,
            last_sync_error,
            last_seen_at,
            revision,
            created_at,
            updated_at,
          });
          return { rows: [], rowCount: 1 };
        }

        if (/^INSERT INTO signage_device_cache/i.test(trimmed)) {
          const [
            screen_id,
            media_id,
            status,
            sha256,
            bytes_cached,
            bytes_total,
            synced_at,
            error_message,
          ] = params;
          if (
            !state.screens.some((s) => s.id === screen_id) ||
            !state.media.some((m) => m.id === media_id)
          ) {
            throw Object.assign(new Error('foreign key violation on signage_device_cache'), { code: '23503' });
          }
          if (state.deviceCache.some((c) => c.screen_id === screen_id && c.media_id === media_id)) {
            throw Object.assign(new Error('duplicate key value violates unique constraint'), { code: '23505' });
          }
          state.deviceCache.push({
            screen_id,
            media_id,
            status,
            sha256,
            bytes_cached: String(bytes_cached),
            bytes_total: String(bytes_total),
            synced_at,
            error_message,
          });
          return { rows: [], rowCount: 1 };
        }

        if (/^INSERT INTO signage_migrations/i.test(trimmed)) {
          const [id, applied_at] = params;
          if (state.migrations.some((m) => m.id === id)) {
            throw Object.assign(new Error('duplicate key value violates unique constraint'), { code: '23505' });
          }
          state.migrations.push({ id, applied_at });
          return { rows: [], rowCount: 1 };
        }

        throw new Error(`Unsupported simulated SQL: ${trimmed}`);
      },
      release() {
        // No-op
      },
    };
  }

  async query<T extends Record<string, unknown> = Record<string, unknown>>(): Promise<PgQueryResult<T>> {
    return { rows: [], rowCount: 0 };
  }

  async end(): Promise<void> {
    // No-op
  }
}

function buildMinimalPngBuffer(): Buffer {
  return Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
    'hex'
  );
}

function buildMinimalMp4Buffer(): Buffer {
  const ftyp = Buffer.from('000000146674797069736f6d0000020069736f6d', 'hex');
  const mdatPayload = Buffer.from('CastoraMigrationTestMP4Payload0123456789', 'utf8');
  const mdatHeader = Buffer.alloc(8);
  mdatHeader.writeUInt32BE(8 + mdatPayload.length, 0);
  mdatHeader.write('mdat', 4, 'ascii');
  return Buffer.concat([ftyp, mdatHeader, mdatPayload]);
}

async function apiJson<T>(
  baseUrl: string,
  route: string,
  options: { method?: string; token?: string; body?: unknown } = {}
): Promise<{ status: number; data: T }> {
  const headers: Record<string, string> = {};
  if (options.token) {
    headers.Authorization = `Bearer ${options.token}`;
  }
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(`${baseUrl}${route}`, {
    method: options.method ?? 'GET',
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
  const data = (await res.json()) as T;
  return { status: res.status, data };
}

async function seedSqliteServerData(baseUrl: string) {
  const boot = await apiJson<{ workspaceId: string; hostToken: string }>(
    baseUrl,
    '/api/signage/workspace/bootstrap',
    { method: 'POST', body: {} }
  );
  assert.equal(boot.status, 201);
  const { workspaceId, hostToken } = boot.data;

  const pngBytes = buildMinimalPngBuffer();
  const mp4Bytes = buildMinimalMp4Buffer();
  const uploadForm = new FormData();
  uploadForm.append(
    'metadata',
    JSON.stringify([
      { fileName: 'poster.png', width: 1920, height: 1080 },
      { fileName: 'loop.mp4', durationSec: 15, width: 1920, height: 1080 },
    ])
  );
  uploadForm.append('files', new Blob([new Uint8Array(pngBytes)], { type: 'image/png' }), 'poster.png');
  uploadForm.append('files', new Blob([new Uint8Array(mp4Bytes)], { type: 'video/mp4' }), 'loop.mp4');

  const uploadRes = await fetch(`${baseUrl}/api/signage/media/upload`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${hostToken}` },
    body: uploadForm,
  });
  assert.equal(uploadRes.status, 201);
  const uploaded = ((await uploadRes.json()) as { uploaded: SignageMediaAsset[] }).uploaded;
  const pngAsset = uploaded.find((m) => m.format === 'PNG')!;
  const mp4Asset = uploaded.find((m) => m.format === 'MP4')!;

  // Playlist 1: loopPlaylist=true, playUntilEnd=true
  const plTrueRes = await apiJson<{ playlist: SignagePlaylist }>(baseUrl, '/api/signage/playlists', {
    method: 'POST',
    token: hostToken,
    body: {
      name: 'Looping Lobby',
      description: 'Active loop playlist',
      loopPlaylist: true,
      items: [
        { mediaId: pngAsset.id, imageDurationSec: 12, repeatCount: 1, playUntilEnd: true },
        { mediaId: mp4Asset.id, imageDurationSec: 10, repeatCount: 2, playUntilEnd: true },
      ],
    },
  });
  assert.equal(plTrueRes.status, 201);

  // Playlist 2: loopPlaylist=false, playUntilEnd=false (tests explicit boolean false preservation)
  const plFalseRes = await apiJson<{ playlist: SignagePlaylist }>(baseUrl, '/api/signage/playlists', {
    method: 'POST',
    token: hostToken,
    body: {
      name: 'Single Pass Promo',
      description: 'Non-looping playlist',
      loopPlaylist: false,
      items: [{ mediaId: mp4Asset.id, imageDurationSec: 20, repeatCount: 1, playUntilEnd: false }],
    },
  });
  assert.equal(plFalseRes.status, 201);

  // Register 2 screens, assign playlists, claim screen 1, and record device cache sync
  const scr1Res = await apiJson<{ screen: SignageScreen }>(baseUrl, '/api/signage/screens', {
    method: 'POST',
    token: hostToken,
    body: { name: 'Main Lobby TV', platform: 'android-tv', deviceType: 'TV', slotNumber: 1 },
  });
  const scr2Res = await apiJson<{ screen: SignageScreen }>(baseUrl, '/api/signage/screens', {
    method: 'POST',
    token: hostToken,
    body: { name: 'Side Lounge TV', platform: 'android-tv', deviceType: 'TV', slotNumber: 5 },
  });
  assert.equal(scr1Res.status, 201);
  assert.equal(scr2Res.status, 201);
  const scr1 = scr1Res.data.screen;
  const scr2 = scr2Res.data.screen;

  await apiJson(baseUrl, '/api/signage/screens/assign', {
    method: 'POST',
    token: hostToken,
    body: { screenIds: [scr1.id], playlistId: plTrueRes.data.playlist.id, autoPlay: true },
  });
  await apiJson(baseUrl, '/api/signage/screens/assign', {
    method: 'POST',
    token: hostToken,
    body: { screenIds: [scr2.id], playlistId: plFalseRes.data.playlist.id, autoPlay: false },
  });

  const claimRes = await apiJson<{ screen: SignageScreen; screenToken: string }>(
    baseUrl,
    '/api/signage/player/claim',
    {
      method: 'POST',
      body: {
        screenCode: scr1.screenCode,
        deviceId: 'haier-gtv-mig-1',
        deviceName: 'Haier GTV 1',
        platform: 'android-tv',
        deviceType: 'TV',
      },
    }
  );
  assert.equal(claimRes.status, 200);

  const syncRes = await apiJson<{ screen: SignageScreen }>(baseUrl, '/api/signage/player/sync', {
    method: 'POST',
    token: claimRes.data.screenToken,
    body: {
      playbackState: 'playing',
      currentItemId: plTrueRes.data.playlist.items[0].id,
      currentMediaId: pngAsset.id,
      currentMediaName: pngAsset.displayName,
      currentPositionSec: 3.5,
      totalPlaybackSec: 95,
      cacheItems: [
        {
          mediaId: pngAsset.id,
          status: 'cached',
          sha256: pngAsset.sha256,
          bytesCached: pngAsset.sizeBytes,
          bytesTotal: pngAsset.sizeBytes,
        },
        {
          mediaId: mp4Asset.id,
          status: 'downloading',
          sha256: mp4Asset.sha256,
          bytesCached: 20,
          bytesTotal: mp4Asset.sizeBytes,
        },
      ],
    },
  });
  assert.equal(syncRes.status, 200);

  return {
    workspaceId,
    hostToken,
    pngAsset,
    mp4Asset,
    playlistTrue: plTrueRes.data.playlist,
    playlistFalse: plFalseRes.data.playlist,
    screen1: scr1,
    screen2: scr2,
    screen1Token: claimRes.data.screenToken,
  };
}

async function run(): Promise<void> {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'castora-migration-test-'));
  const migrationSecret = 'mig-secret-' + crypto.randomBytes(12).toString('hex');

  try {
    console.log('1) Testing authentication failures, secret redaction & rate limiting...');
    {
      const simPool = new SimulatedPostgresPool();
      const srv = await startCastoraServer({
        port: 0,
        host: '127.0.0.1',
        signageDbPath: path.join(tmpRoot, 'auth-test.db'),
        signageStorageDir: path.join(tmpRoot, 'auth-obj'),
        migrationDatabaseUrl: 'postgresql://mig_user:top_secret_pw@pg.internal:5432/castora',
        migrationSecret,
        migrationPoolFactory: () => simPool,
        migrationAuthFailMaxAttempts: 3,
      });
      const baseUrl = `http://127.0.0.1:${srv.port}`;

      try {
        // Unauthenticated
        const noAuth = await apiJson(baseUrl, '/api/signage/admin/migration/status');
        assert.equal(noAuth.status, 401);

        // Query token rejected (only Bearer header accepted)
        const queryAuth = await apiJson(
          baseUrl,
          `/api/signage/admin/migration/status?token=${encodeURIComponent(migrationSecret)}`
        );
        assert.equal(queryAuth.status, 401);

        // Wrong secret x3 -> 403 then 429 rate limited
        for (let i = 0; i < 3; i += 1) {
          const badAuth = await apiJson(baseUrl, '/api/signage/admin/migrate-to-postgres', {
            method: 'POST',
            token: 'wrong-secret-value',
            body: {},
          });
          assert.equal(badAuth.status, 403);
        }
        const rateLimited = await apiJson<{ error: string }>(
          baseUrl,
          '/api/signage/admin/migrate-to-postgres',
          { method: 'POST', token: migrationSecret, body: {} }
        );
        assert.equal(rateLimited.status, 429);
        assert.equal(rateLimited.data.error, 'RATE_LIMITED');
      } finally {
        await srv.close();
      }
    }

    console.log('2) Testing unconfigured secret (503) & real PostgreSQL connection failure redaction...');
    {
      const srvNoSecret = await startCastoraServer({
        port: 0,
        host: '127.0.0.1',
        signageDbPath: path.join(tmpRoot, 'nosecret.db'),
        signageStorageDir: path.join(tmpRoot, 'nosecret-obj'),
        migrationDatabaseUrl: 'postgresql://u:secret@127.0.0.1:1/db',
        migrationSecret: '',
      });
      try {
        const res503 = await apiJson<{ error: string }>(
          `http://127.0.0.1:${srvNoSecret.port}`,
          '/api/signage/admin/migration/status',
          { token: 'anything' }
        );
        assert.equal(res503.status, 503);
        assert.equal(res503.data.error, 'MIGRATION_NOT_CONFIGURED');
      } finally {
        await srvNoSecret.close();
      }

      // Real pg.Pool connection failure against closed port
      const srvBadPg = await startCastoraServer({
        port: 0,
        host: '127.0.0.1',
        signageDbPath: path.join(tmpRoot, 'badpg.db'),
        signageStorageDir: path.join(tmpRoot, 'badpg-obj'),
        migrationDatabaseUrl: 'postgresql://castora_admin:SuperSecretPass999@127.0.0.1:1/castora_db',
        migrationSecret,
      });
      try {
        const failRes = await apiJson<MigrationErrorReport>(
          `http://127.0.0.1:${srvBadPg.port}`,
          '/api/signage/admin/migrate-to-postgres',
          { method: 'POST', token: migrationSecret, body: {} }
        );
        assert.equal(failRes.status, 502);
        assert.equal(failRes.data.code, 'POSTGRES_CONNECTION_FAILED');
        const serialized = JSON.stringify(failRes.data);
        assert.equal(serialized.includes('SuperSecretPass999'), false);
        assert.equal(serialized.includes('castora_admin'), false);
      } finally {
        await srvBadPg.close();
      }
    }

    console.log('3) Testing successful 7-table migration, boolean conversions, data integrity & SQLite preservation...');
    const simPool = new SimulatedPostgresPool();
    const dbPath = path.join(tmpRoot, 'main-signage.db');
    const storageDir = path.join(tmpRoot, 'main-objects');
    const srv = await startCastoraServer({
      port: 0,
      host: '127.0.0.1',
      signageDbPath: dbPath,
      signageStorageDir: storageDir,
      maxSignageFileBytes: 1024 * 1024,
      migrationDatabaseUrl: 'postgresql://mig_user:secret@pg.internal:5432/castora',
      migrationSecret,
      migrationPoolFactory: () => simPool,
    });
    const baseUrl = `http://127.0.0.1:${srv.port}`;

    try {
      const seeded = await seedSqliteServerData(baseUrl);

      // Status endpoint before migration
      const statusBefore = await apiJson<MigrationStatusReport>(
        baseUrl,
        '/api/signage/admin/migration/status',
        { token: migrationSecret }
      );
      assert.equal(statusBefore.status, 200);
      assert.equal(statusBefore.data.activeDbProvider, 'sqlite');
      assert.equal(statusBefore.data.migrationAllowed, true);
      assert.equal(statusBefore.data.migrationUrlConfigured, true);
      assert.equal(statusBefore.data.migrationSecretConfigured, true);
      assert.equal(statusBefore.data.sourceCounts?.workspaces, 1);
      assert.equal(statusBefore.data.sourceCounts?.media, 2);
      assert.equal(statusBefore.data.sourceCounts?.playlists, 2);
      assert.equal(statusBefore.data.sourceCounts?.playlistItems, 3);
      assert.equal(statusBefore.data.sourceCounts?.screens, 2);
      assert.equal(statusBefore.data.sourceCounts?.deviceCache, 2);
      assert.equal(statusBefore.data.sourceCounts?.migrations, 2);
      assert.equal(statusBefore.data.storageVerification?.verifiedCount, 2);
      assert.equal(statusBefore.data.storageVerification?.missingCount, 0);
      assert.equal(JSON.stringify(statusBefore.data).includes('mig-secret'), false);
      assert.equal(JSON.stringify(statusBefore.data).includes('pg.internal'), false);

      // Dry-run check: verifies & rolls back without leaving committed rows
      const dryRunRes = await apiJson<MigrationExecutionReport>(
        baseUrl,
        '/api/signage/admin/migrate-to-postgres',
        { method: 'POST', token: migrationSecret, body: { dryRun: true } }
      );
      assert.equal(dryRunRes.status, 200);
      assert.equal(dryRunRes.data.dryRun, true);
      assert.equal(dryRunRes.data.committed, false);
      assert.equal(dryRunRes.data.rolledBack, true);
      assert.equal(dryRunRes.data.verification.verified, true);
      assert.equal(simPool.committed.workspaces.length, 0);

      // Live migration
      const migRes = await apiJson<MigrationExecutionReport>(
        baseUrl,
        '/api/signage/admin/migrate-to-postgres',
        { method: 'POST', token: migrationSecret, body: { dryRun: false } }
      );
      assert.equal(migRes.status, 200);
      assert.equal(migRes.data.ok, true);
      assert.equal(migRes.data.committed, true);
      assert.equal(migRes.data.rolledBack, false);
      assert.equal(migRes.data.verification.verified, true);
      assert.equal(migRes.data.verification.countsMatch, true);
      assert.equal(migRes.data.verification.allPrimaryKeysPresent, true);
      assert.equal(migRes.data.verification.foreignKeysValid, true);
      assert.equal(migRes.data.verification.tokenHashesValid, true);
      assert.equal(migRes.data.verification.booleansValid, true);
      assert.equal(migRes.data.verification.screenAssignmentsValid, true);
      assert.equal(migRes.data.verification.deviceCacheValid, true);
      assert.equal(migRes.data.verification.migrationHistoryValid, true);
      assert.deepEqual(migRes.data.insertedCounts, migRes.data.sourceCounts);
      assert.deepEqual(migRes.data.destinationCounts, migRes.data.sourceCounts);

      // Inspect destination PostgreSQL records directly (booleans, token hashes, screen assignments)
      assert.equal(simPool.committed.workspaces.length, 1);
      assert.equal(simPool.committed.workspaces[0].id, seeded.workspaceId);
      const plTruePg = simPool.committed.playlists.find((p) => p.id === seeded.playlistTrue.id)!;
      const plFalsePg = simPool.committed.playlists.find((p) => p.id === seeded.playlistFalse.id)!;
      assert.strictEqual(plTruePg.loop_playlist, true);
      assert.strictEqual(plFalsePg.loop_playlist, false);
      const itemFalsePg = simPool.committed.playlistItems.find(
        (i) => i.playlist_id === seeded.playlistFalse.id
      )!;
      assert.strictEqual(itemFalsePg.play_until_end, false);
      const scr1Pg = simPool.committed.screens.find((s) => s.id === seeded.screen1.id)!;
      assert.equal(scr1Pg.assigned_playlist_id, seeded.playlistTrue.id);
      assert.ok(typeof scr1Pg.token_hash === 'string' && scr1Pg.token_hash.length === 64);

      // Verify existing SQLite app keeps working untouched after migration
      const sqliteCheck = await apiJson<{ dbProvider: string }>(
        baseUrl,
        '/api/signage/storage-status'
      );
      assert.equal(sqliteCheck.data.dbProvider, 'sqlite');

      console.log('4) Testing idempotent retry when Postgres already has identical records...');
      const retryRes = await apiJson<MigrationExecutionReport>(
        baseUrl,
        '/api/signage/admin/migrate-to-postgres',
        { method: 'POST', token: migrationSecret, body: {} }
      );
      assert.equal(retryRes.status, 200);
      assert.equal(retryRes.data.committed, true);
      assert.equal(retryRes.data.insertedCounts.workspaces, 0);
      assert.equal(retryRes.data.insertedCounts.screens, 0);
      assert.deepEqual(retryRes.data.skippedIdenticalCounts, retryRes.data.sourceCounts);
      assert.equal(retryRes.data.verification.verified, true);

      // Verify existing SQLite TV endpoints still operate and update SQLite normally after migration
      const manifestCheck = await apiJson<{ screen: SignageScreen }>(
        baseUrl,
        '/api/signage/player/manifest',
        { token: seeded.screen1Token }
      );
      assert.equal(manifestCheck.status, 200);
      assert.equal(manifestCheck.data.screen.id, seeded.screen1.id);

      console.log('5) Testing duplicate / conflicting record detection + rollback...');
      // Mutate screen name in destination to simulate conflicting record on same PK
      simPool.committed.screens[0].name = 'Conflicting Altered Screen Name';
      const conflictRes = await apiJson<MigrationErrorReport>(
        baseUrl,
        '/api/signage/admin/migrate-to-postgres',
        { method: 'POST', token: migrationSecret, body: {} }
      );
      assert.equal(conflictRes.status, 409);
      assert.equal(conflictRes.data.code, 'MIGRATION_CONFLICT');
      assert.equal(conflictRes.data.rolledBack, true);
      assert.equal(simPool.committed.screens[0].name, 'Conflicting Altered Screen Name');

      console.log('6) Testing mid-transaction rollback on SQL failure...');
      simPool.committed = emptyDbState();
      simPool.failOnSqlSubstring = 'INSERT INTO signage_screens';
      const rollbackRes = await apiJson<MigrationErrorReport>(
        baseUrl,
        '/api/signage/admin/migrate-to-postgres',
        { method: 'POST', token: migrationSecret, body: {} }
      );
      simPool.failOnSqlSubstring = null;
      assert.equal(rollbackRes.status, 500);
      assert.equal(rollbackRes.data.rolledBack, true);
      // Earlier tables (workspaces, media, playlists) must have been rolled back to 0!
      assert.equal(simPool.committed.workspaces.length, 0);
      assert.equal(simPool.committed.media.length, 0);
      assert.equal(simPool.committed.playlists.length, 0);
      assert.equal(simPool.committed.screens.length, 0);

      console.log('7) Testing concurrent migration request prevention...');
      simPool.delayMs = 35;
      const [firstReq, secondReq] = await Promise.all([
        apiJson<MigrationExecutionReport | MigrationErrorReport>(
          baseUrl,
          '/api/signage/admin/migrate-to-postgres',
          { method: 'POST', token: migrationSecret, body: {} }
        ),
        new Promise<{ status: number; data: MigrationExecutionReport | MigrationErrorReport }>(
          (resolve) =>
            setTimeout(() => {
              void apiJson<MigrationExecutionReport | MigrationErrorReport>(
                baseUrl,
                '/api/signage/admin/migrate-to-postgres',
                { method: 'POST', token: migrationSecret, body: {} }
              ).then(resolve);
            }, 25)
        ),
      ]);
      simPool.delayMs = 0;
      const statuses = [firstReq.status, secondReq.status].sort((a, b) => a - b);
      assert.deepEqual(statuses, [200, 409]);
      const conflictAttempt = firstReq.status === 409 ? firstReq.data : secondReq.data;
      assert.equal((conflictAttempt as MigrationErrorReport).code, 'MIGRATION_IN_PROGRESS');

      console.log('8) Testing missing Filebase / object storage asset detection...');
      const mp4ObjectPath = path.join(storageDir, seeded.mp4Asset.storageKey);
      fs.unlinkSync(mp4ObjectPath);

      const missingPool = new SimulatedPostgresPool();
      const srvMissingObj = await startCastoraServer({
        port: 0,
        host: '127.0.0.1',
        signageDbPath: dbPath,
        signageStorageDir: storageDir,
        migrationDatabaseUrl: 'postgresql://mig_user:secret@pg.internal:5432/castora',
        migrationSecret,
        migrationPoolFactory: () => missingPool,
      });
      try {
        const missingRes = await apiJson<MigrationErrorReport>(
          `http://127.0.0.1:${srvMissingObj.port}`,
          '/api/signage/admin/migrate-to-postgres',
          { method: 'POST', token: migrationSecret, body: {} }
        );
        assert.equal(missingRes.status, 409);
        assert.equal(missingRes.data.code, 'MISSING_STORAGE_OBJECTS');
        assert.equal(missingRes.data.missingObjects?.length, 1);
        assert.equal(missingRes.data.missingObjects?.[0].mediaId, seeded.mp4Asset.id);
        assert.equal(missingPool.committed.workspaces.length, 0);
      } finally {
        await srvMissingObj.close();
      }
    } finally {
      await srv.close();
    }

    console.log('✅ All SQLite-to-PostgreSQL migration, rollback, conflict, HeadObject, and security tests passed!');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error('❌ Migration test suite failed:', err);
  process.exitCode = 1;
});
