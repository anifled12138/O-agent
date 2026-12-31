import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it, vi } from 'vitest';
import { collectV5Diagnostics } from '../src/ops/v5-diagnostics.js';

it.each(['wal', 'delete'])('reads %s storage without changing the database or checkpointing', mode => {
  const dir = mkdtempSync(path.join(tmpdir(), 'o-agent-doctor-'));
  const file = path.join(dir, 'doctor.db');
  const writer = new DatabaseSync(file);
  try {
    writer.exec('PRAGMA page_size = 8192');
    writer.exec(`PRAGMA journal_mode = ${mode}`);
    writer.exec('CREATE TABLE sample(data BLOB); INSERT INTO sample VALUES (zeroblob(32768))');
    const pageCount = Number(writer.prepare('PRAGMA page_count').get()!.page_count);
    const snapshot = () => [readFileSync(file), mode === 'wal' && readFileSync(file + '-wal')];
    const before = snapshot();
    const reader = new DatabaseSync(file, { readOnly: true });
    try {
      const prepare = vi.spyOn(reader, 'prepare');
      const exec = vi.spyOn(reader, 'exec');
      const result = collectV5Diagnostics(reader);
      expect(result.storage).toEqual({
        journalMode: mode, pageSizeBytes: 8192, pageCount, estimatedBytes: pageCount * 8192, walActive: mode === 'wal',
      });
      expect(result.warnings.filter(w => w.includes('PRAGMA'))).toEqual([]);
      expect(prepare.mock.calls.map(([sql]) => sql).filter(sql => /^PRAGMA/i.test(sql)))
        .toEqual(['PRAGMA journal_mode', 'PRAGMA page_size', 'PRAGMA page_count']);
      expect(exec).not.toHaveBeenCalled();
      expect(snapshot()).toEqual(before);
      expect(reader.prepare('SELECT length(data) AS bytes FROM sample').get()?.bytes).toBe(32768);
    } finally {
      reader.close();
    }
  } finally {
    writer.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('warns for unavailable pragmas and retains readable metrics', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const prepare = db.prepare.bind(db);
    const pageSizeBytes = prepare('PRAGMA page_size').get()!.page_size;
    vi.spyOn(db, 'prepare').mockImplementation(sql => {
      if (sql === 'PRAGMA journal_mode') throw Error('unavailable');
      if (sql === 'PRAGMA page_count') return prepare('SELECT 1 WHERE 0');
      return prepare(sql);
    });
    const result = collectV5Diagnostics(db);
    expect(result.storage).toEqual({ journalMode: 'unknown', walActive: false, pageSizeBytes, pageCount: 0, estimatedBytes: 0 });
    expect(result.warnings).toContainEqual(expect.stringContaining('PRAGMA journal_mode'));
    expect(result.warnings).toContainEqual(expect.stringContaining('PRAGMA page_count'));
  } finally {
    db.close();
  }
});
