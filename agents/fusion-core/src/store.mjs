// 快照与会话持久化：把文件写入前的原始内容落盘，支持撤销；会话 transcript 落盘支持恢复。
// 存储根：<dataDir>/snapshots | <dataDir>/sessions（JSON 文件）。

import { mkdir, readFile, writeFile, readdir, unlink } from 'node:fs/promises';
import { join, resolve, relative, isAbsolute } from 'node:path';
import { createHash } from 'node:crypto';
import { lineDiff } from './diff.mjs';

function safeId(s) {
  return String(s || '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || 'x';
}

function withinCwd(cwd, filePath) {
  if (!cwd || !filePath) return false;
  const root = resolve(cwd);
  const target = isAbsolute(filePath) ? resolve(filePath) : resolve(root, filePath);
  const rel = relative(root, target);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

export function createStore(dataDir, { cwd } = {}) {
  const root = dataDir ? resolve(dataDir) : null;
  const snapDir = root ? join(root, 'snapshots') : null;
  const sessDir = root ? join(root, 'sessions') : null;

  async function ensure(dir) {
    if (!dir) throw new Error('store requires dataDir');
    await mkdir(dir, { recursive: true });
  }

  return {
    async saveSnapshot({ filePath, oldContent, newContent, cwd: c } = {}) {
      const work = c || cwd;
      if (!withinCwd(work, filePath)) return { ok: false, error: '文件不在当前工作区内，拒绝快照' };
      await ensure(snapDir);
      const id = `snap_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
      const diff = lineDiff(oldContent ?? '', newContent ?? '');
      const rec = {
        id,
        filePath: resolve(work, filePath),
        oldContent: oldContent ?? '',
        newContent: newContent ?? '',
        diff,
        createdAt: new Date().toISOString(),
        cwd: work,
      };
      await writeFile(join(snapDir, `${id}.json`), JSON.stringify(rec), 'utf8');
      return { ok: true, id, added: diff.added, removed: diff.removed };
    },

    async listSnapshots({ limit = 50 } = {}) {
      await ensure(snapDir);
      const files = (await readdir(snapDir)).filter(f => f.endsWith('.json')).sort().reverse();
      const out = [];
      for (const f of files.slice(0, limit)) {
        try {
          const rec = JSON.parse(await readFile(join(snapDir, f), 'utf8'));
          out.push({ id: rec.id, filePath: rec.filePath, added: rec.diff?.added, removed: rec.diff?.removed, createdAt: rec.createdAt });
        } catch { /* skip corrupt */ }
      }
      return out;
    },

    async undoSnapshot(id, { cwd: c } = {}) {
      const work = c || cwd;
      await ensure(snapDir);
      let rec;
      try { rec = JSON.parse(await readFile(join(snapDir, `${safeId(id)}.json`), 'utf8')); }
      catch { return { ok: false, error: '快照不存在' }; }
      if (!withinCwd(work, rec.filePath)) return { ok: false, error: '文件不在当前工作区内' };
      const { writeFile } = await import('node:fs/promises');
      await writeFile(rec.filePath, rec.oldContent, 'utf8');
      await unlink(join(snapDir, `${safeId(id)}.json`)).catch(() => {});
      return { ok: true, filePath: rec.filePath, restored: true };
    },

    async saveSession({ sessionId, transcript, meta } = {}) {
      await ensure(sessDir);
      const id = safeId(sessionId || `sess_${Date.now().toString(36)}`);
      const rec = { id, transcript: transcript ?? [], meta: meta ?? {}, savedAt: new Date().toISOString() };
      await writeFile(join(sessDir, `${id}.json`), JSON.stringify(rec), 'utf8');
      return { ok: true, id };
    },

    async listSessions({ limit = 50 } = {}) {
      await ensure(sessDir);
      const files = (await readdir(sessDir)).filter(f => f.endsWith('.json')).sort().reverse();
      const out = [];
      for (const f of files.slice(0, limit)) {
        try {
          const rec = JSON.parse(await readFile(join(sessDir, f), 'utf8'));
          out.push({ id: rec.id, savedAt: rec.savedAt, count: (rec.transcript || []).length, meta: rec.meta });
        } catch { /* skip */ }
      }
      return out;
    },

    async loadSession(id) {
      await ensure(sessDir);
      try {
        return JSON.parse(await readFile(join(sessDir, `${safeId(id)}.json`), 'utf8'));
      } catch {
        return null;
      }
    },
  };
}

export default { createStore };
