/**
 * 记事本自动备份接口与只读备份令牌管理 API
 *
 * - /backup/tokens* 仅接受网页登录会话 JWT（requireSession），供用户生成/查看/吊销备份令牌
 * - GET /backup/notes 仅接受独立只读备份令牌（navnbk_），返回全量笔记 STORE ZIP 归档，
 *   全过程严格只读（零 Redis 写入），拒绝匿名、URL query、个人令牌（navpat_）与网页 JWT
 */

import { Hono } from 'hono';
import { getBearerToken, requireSession } from '../lib/session-auth.js';
import { isRateLimited } from '../lib/rate-limit.js';
import { RedisError } from '../lib/redis.js';
import { NoteError, exportNotesSnapshot } from '../lib/notes-store.js';
import { buildNotesBackupArchive } from '../lib/notes-backup-zip.js';
import {
    MAX_BACKUP_TOKENS_PER_USER,
    createBackupToken,
    isBackupToken,
    listBackupTokens,
    normalizeBackupTokenName,
    revokeBackupToken,
    verifyBackupToken
} from '../lib/notes-backup-tokens.js';

const BACKUP_IP_RATE_LIMIT = 20;
const BACKUP_USER_RATE_LIMIT = 6;
const BACKUP_FORMAT_VERSION = '1';
const CONCURRENT_RETRY_AFTER_SECONDS = '5';

const app = new Hono();

function getWaitUntil(c) {
    try {
        const ctx = c.executionCtx;
        return ctx.waitUntil.bind(ctx);
    } catch {
        // 单测里直接调 app.request 时可能没有 executionCtx
        return undefined;
    }
}

async function setNoStore(c, next) {
    c.header('Cache-Control', 'no-store');
    await next();
}

async function requireKv(c, next) {
    if (!c.env.USER_SESSIONS) {
        return c.json({ error: 'Token storage not available', code: 'TOKEN_STORAGE_UNAVAILABLE' }, 503);
    }
    await next();
}

// ---------- 备份令牌管理接口（仅网页登录会话 JWT） ----------

app.use('/backup/tokens', setNoStore, requireSession, requireKv);
app.use('/backup/tokens/*', setNoStore, requireSession, requireKv);

app.get('/backup/tokens', async (c) => {
    const user = c.get('user');
    const tokens = await listBackupTokens(c.env.USER_SESSIONS, user.userId);
    return c.json({ success: true, tokens, limit: MAX_BACKUP_TOKENS_PER_USER });
});

app.post('/backup/tokens', async (c) => {
    const user = c.get('user');
    let body = {};
    try {
        body = await c.req.json();
    } catch {
        // 允许空请求体，使用默认名称
    }

    const name = normalizeBackupTokenName(body?.name) || '未命名备份令牌';
    const result = await createBackupToken(c.env.USER_SESSIONS, user.userId, name);
    if (result.error === 'limit') {
        return c.json({
            error: `Backup token limit reached (${MAX_BACKUP_TOKENS_PER_USER})`,
            code: 'TOKEN_LIMIT'
        }, 409);
    }

    return c.json({ success: true, token: result.token, tokenInfo: result.record }, 201);
});

app.delete('/backup/tokens/:id', async (c) => {
    const user = c.get('user');
    const removed = await revokeBackupToken(c.env.USER_SESSIONS, user.userId, c.req.param('id'));
    if (!removed) {
        return c.json({ error: 'Backup token not found', code: 'TOKEN_NOT_FOUND' }, 404);
    }
    return c.json({ success: true });
});

// ---------- 全量笔记只读备份下载接口（仅独立备份令牌 navnbk_） ----------

app.get('/backup/notes', async (c) => {
    c.header('Cache-Control', 'no-store');
    c.header('X-Robots-Tag', 'noindex, nofollow');

    if (await isRateLimited(c, { scope: 'notes_backup_ip', limit: BACKUP_IP_RATE_LIMIT })) {
        return c.json({ error: 'Too many requests, please try again later', code: 'RATE_LIMITED' }, 429);
    }

    if (!c.env.USER_SESSIONS) {
        return c.json({ error: 'Token storage not available', code: 'TOKEN_STORAGE_UNAVAILABLE' }, 503);
    }

    // 仅从 Authorization Bearer 头读取，不接受 URL query 传参
    const token = getBearerToken(c);
    if (!token || !isBackupToken(token)) {
        return c.json({ error: 'Invalid or revoked backup token', code: 'BACKUP_TOKEN_INVALID' }, 401);
    }

    const record = await verifyBackupToken(c.env.USER_SESSIONS, token, {
        waitUntil: getWaitUntil(c)
    });
    if (!record) {
        return c.json({ error: 'Invalid or revoked backup token', code: 'BACKUP_TOKEN_INVALID' }, 401);
    }

    if (await isRateLimited(c, { scope: 'notes_backup', limit: BACKUP_USER_RATE_LIMIT, key: record.userId })) {
        return c.json({ error: 'Too many requests, please try again later', code: 'RATE_LIMITED' }, 429);
    }

    let snapshot;
    try {
        snapshot = await exportNotesSnapshot(c.env, record.userId);
    } catch (error) {
        if (error instanceof NoteError) {
            if (error.status === 409) {
                c.header('Retry-After', CONCURRENT_RETRY_AFTER_SECONDS);
            }
            return c.json({ error: error.message, code: error.code }, error.status);
        }
        if (error instanceof RedisError) {
            console.error('记事本备份存储不可用:', error.message);
            return c.json({ error: 'Note storage unavailable', code: 'STORAGE_UNAVAILABLE' }, 503);
        }
        throw error;
    }

    const archive = await buildNotesBackupArchive(snapshot);

    return new Response(archive.bytes, {
        status: 200,
        headers: {
            'Content-Type': 'application/zip',
            'Content-Disposition': `attachment; filename="${archive.filename}"`,
            'Cache-Control': 'no-store',
            'X-Robots-Tag': 'noindex, nofollow',
            'X-Backup-Format': BACKUP_FORMAT_VERSION,
            'X-Backup-Notes-Count': String(archive.notesCount),
            'X-Backup-Folders-Count': String(archive.foldersCount),
            'X-Backup-SHA256': archive.sha256
        }
    });
});

export default app;
