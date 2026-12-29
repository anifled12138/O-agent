import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { DEFAULT_PERMISSION_PROFILE } from '@harness/protocol';
import { SecretVault } from '@harness/provider';
import { HarnessStore } from '../src/store.js';
import { applyMigrations, migrations } from '../src/store-migrations.js';
import { providerApiKey } from '../src/store-providers.js';

let dir: string;
let file: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'harness-migrations-'));
  file = join(dir, 'harness.db');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function withDb<T>(read: (db: DatabaseSync) => T) {
  const db = new DatabaseSync(file);
  try {
    return read(db);
  } finally {
    db.close();
  }
}

function withStore<T>(run: (store: HarnessStore) => T) {
  const store = new HarnessStore(file);
  try {
    return run(store);
  } finally {
    store.close();
  }
}

function ledger(db: DatabaseSync) {
  return db.prepare('SELECT version, name, applied_at FROM schema_migrations ORDER BY version').all();
}

it('records every fresh migration on disk and installs working note history triggers', () => {
  const now = new Date().toISOString();
  withStore(store => {
    const note = { id: 'n', title: 'Note', tags: [], content: 'first', enabled: true, createdAt: now, updatedAt: now };
    store.saveNote(note);
    store.saveNote({ ...note, content: 'second' });
  });
  withDb(db => {
    const rows = ledger(db);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.map(({ version, name }) => ({ version, name }))).toEqual(
      migrations.map(({ version, name }) => ({ version, name })),
    );
    for (const row of rows) expect(new Date(String(row.applied_at)).toISOString()).toBe(row.applied_at);
    expect(db.prepare('SELECT version, content FROM notes').get()).toEqual({ version: 2, content: 'second' });
    expect(db.prepare("SELECT json_extract(body, '$.content') AS original FROM note_history").get())
      .toEqual({ original: 'first' });
  });
});

it('reopens sessions, compaction, messages, settings and encrypted providers without reapplying migrations', () => {
  const now = new Date().toISOString();
  const vault = new SecretVault('test-master');
  const session = {
    id: 's', title: 'persist', providerId: 'p', model: 'gpt-4o', executionNodeId: 'local',
    workspaceDir: dir, permissionProfile: 'ask_every_time' as const, status: 'idle' as const, planSteps: [],
    compressAt: 75, createdAt: now, updatedAt: now,
  };
  const message = { id: 'm', sessionId: 's', role: 'user' as const, content: 'hello', toolCalls: [], createdAt: now };
  const provider = {
    id: 'p', name: 'Provider', kind: 'openai' as const, model: 'gpt-4o',
    baseUrl: 'https://api.openai.com/v1', contextWindow: 128000,
  };
  const before = withStore(store => {
    store.saveProvider(provider, vault.encrypt('test-key'), true);
    store.saveSession(session);
    store.saveMessage(message);
    store.saveCompaction('s', 'summary', 'm');
    store.setSetting('pref', { value: [1, 2] });
    const db = store.getRawDb();
    db.exec(`CREATE TRIGGER forbid_reapplication BEFORE INSERT ON schema_migrations
      BEGIN SELECT RAISE(ABORT, 'migration repeated'); END;`);
    return { ledger: ledger(db), provider: store.getProvider('p'), session: store.getSession('s') };
  });
  withStore(store => {
    expect(ledger(store.getRawDb())).toEqual(before.ledger);
    expect(store.getSession('s')).toEqual(before.session);
    expect(store.getSession('s')).toMatchObject({
      ...session, updatedAt: expect.any(String), messageCount: 1,
      compactedSummary: 'summary', compactedUpToMessageId: 'm',
    });
    expect(store.listMessages('s')).toEqual([message]);
    expect(store.getSetting('pref', null)).toEqual({ value: [1, 2] });
    const saved = store.getProvider('p')!;
    expect(saved).toEqual(before.provider);
    expect(saved).toMatchObject({ id: provider.id, model: provider.model, isDefault: true, hasApiKey: true });
    expect(saved.encryptedApiKey).not.toBe('test-key');
    expect(providerApiKey(saved, new SecretVault('test-master'))).toBe('test-key');
  });
});

it('upgrades unversioned tables, preserving existing columns and backfilling missing ones', () => {
  withDb(db => db.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, provider_id TEXT, model TEXT, execution_node_id TEXT,
      workspace_dir TEXT, status TEXT, plan_steps_json TEXT, created_at TEXT, updated_at TEXT);
    INSERT INTO sessions VALUES ('s','old','p','gpt-4o','local','work','idle','[]','start','end');
    CREATE TABLE messages (id TEXT PRIMARY KEY, session_id TEXT, role TEXT, content TEXT, reasoning TEXT,
      tool_calls_json TEXT, checkpoint_id TEXT, usage_json TEXT, created_at TEXT);
    INSERT INTO messages VALUES ('m','s','user','existing',NULL,'[]',NULL,NULL,'start');
    CREATE TABLE providers (id TEXT PRIMARY KEY, name TEXT, kind TEXT, base_url TEXT, model TEXT,
      encrypted_api_key TEXT, context_window INTEGER, is_default INTEGER, updated_at TEXT);
    INSERT INTO providers VALUES ('p','Provider','openai','https://api.openai.com/v1','gpt-4o','cipher',128000,1,'end');
  `));
  withStore(store => {
    expect(store.getSession('s')).toMatchObject({
      title: 'old', model: 'gpt-4o', permissionProfile: DEFAULT_PERMISSION_PROFILE, compressAt: null,
    });
    expect(store.listMessages('s')[0].content).toBe('existing');
    expect(store.getProvider('p')).toMatchObject({ encryptedApiKey: 'cipher', enabledModels: ['gpt-4o'] });
    store.saveCompaction('s', 'upgraded', 'm');
  });
  withStore(store => {
    expect(store.getSession('s')?.compactedSummary).toBe('upgraded');
    expect(ledger(store.getRawDb())).toHaveLength(migrations.length);
  });
});

it('rolls back DDL and data together, keeping earlier versions committed and the failed version retryable', () => {
  const version = migrations.at(-1)!.version + 1;
  const name = 'test_failure';
  withStore(store => store.setSetting('existing', 'preserve'));
  withDb(db => {
    expect(() => applyMigrations(db, [
      ...migrations,
      { version, name, up(conn) {
        conn.exec(`ALTER TABLE sessions ADD COLUMN partial TEXT;
          UPDATE app_settings SET value_json = 'null' WHERE key = 'existing';
          CREATE TABLE sessions (id TEXT);`);
      } },
    ])).toThrow(/test_failure.*already exists/);
  });
  withDb(db => {
    expect(ledger(db)).toHaveLength(migrations.length);
    expect(ledger(db).some(row => row.version === version)).toBe(false);
    expect(db.prepare('SELECT value_json FROM app_settings WHERE key = ?').get('existing'))
      .toEqual({ value_json: JSON.stringify('preserve') });
    expect(db.prepare("SELECT * FROM pragma_table_info('sessions') WHERE name='partial'").get()).toBeUndefined();
    applyMigrations(db, [{ version, name, up(conn) { conn.exec('ALTER TABLE sessions ADD COLUMN partial TEXT'); } }]);
  });
  withDb(db => {
    expect(ledger(db).at(-1)).toMatchObject({ version, name });
    expect(db.prepare('SELECT partial FROM sessions').all()).toEqual([]);
    expect(db.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' });
  });
});

it('keeps the previous default if saving its replacement fails inside a nested write', () => {
  const provider = {
    id: 'original', name: 'Provider', kind: 'openai' as const, model: 'gpt-4o',
    baseUrl: 'https://api.openai.com/v1', contextWindow: 128000,
  };
  withStore(store => {
    store.saveProvider(provider, null, true);
    store.getRawDb().exec(`CREATE TRIGGER reject_provider BEFORE INSERT ON providers
      BEGIN SELECT RAISE(ABORT, 'rejected provider'); END;`);
    store.withSessionWrite(() => {
      store.setSetting('outer', true);
      expect(() => store.saveProvider({ ...provider, id: 'replacement' }, null, true)).toThrow('rejected provider');
    });
  });
  withStore(store => {
    expect(store.getSetting('outer', false)).toBe(true);
    expect(store.listProviders()).toMatchObject([{ id: 'original', isDefault: true }]);
  });
});

it('restores messages and checkpoints if deleting their session fails', () => {
  const now = new Date().toISOString();
  withStore(store => {
    store.saveSession({
      id: 's', title: 'saved', providerId: null, model: null, executionNodeId: 'local',
      workspaceDir: dir, permissionProfile: DEFAULT_PERMISSION_PROFILE, status: 'idle', planSteps: [],
      createdAt: now, updatedAt: now,
    });
    store.saveCheckpoint({ id: 'c', sessionId: 's', workspaceTreeHash: 'tree', snapshot: {}, createdAt: now });
    store.saveMessage({
      id: 'm', sessionId: 's', role: 'user', content: 'keep', toolCalls: [], checkpointId: 'c', createdAt: now,
    });
    store.getRawDb().exec(`CREATE TRIGGER reject_delete BEFORE DELETE ON sessions
      BEGIN SELECT RAISE(ABORT, 'rejected deletion'); END;`);
    expect(() => store.deleteSession('s')).toThrow('rejected deletion');
  });
  withStore(store => {
    expect(store.getSession('s')?.messageCount).toBe(1);
    expect(store.listMessages('s')).toMatchObject([{ id: 'm', content: 'keep', checkpointId: 'c' }]);
    expect(store.getCheckpoint('c')?.workspaceTreeHash).toBe('tree');
  });
});
