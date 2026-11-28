/**
 * 记事本只读备份令牌（Notes Backup Token）
 *
 * 专用于定时自动备份记事本（GET /api/backup/notes），与个人访问令牌（navpat_）、
 * 网页登录 JWT、OAuth 令牌和分享令牌完全隔离：
 * - 独立前缀 navnbk_，仅授予只读范围 notes:backup:read，不能访问 /api/v1、/mcp、/api/notes 或令牌管理接口
 * - 不过期，靠用户手动吊销；网页登出不影响它
 * - KV 里只存 SHA-256 摘要，明文只在创建时返回一次，泄露 KV 也拿不到可用令牌
 *
 * KV 布局（USER_SESSIONS 命名空间，键前缀不与 pat_、share:、user: 重叠）：
 * - nbk_<sha256>            → { id, userId, name, prefix, scope, createdAt }
 * - nbk_used_<sha256>       → 最后使用时间（ISO 字符串）
 * - nbk_list_<userId>       → [{ id, hash }]  用来列出和吊销
 *
 * 最后使用时间单独存一个键：如果回写到 nbk_<sha256>，吊销和回写并发时会把刚删掉的令牌写回来。
 *
 * 注意 KV 是最终一致的，吊销后其它边缘节点最长约 60 秒内仍可能认这个令牌。
 */

import { hashToken } from './personal-tokens.js';

export const BACKUP_TOKEN_PREFIX = 'navnbk_';
export const MAX_BACKUP_TOKENS_PER_USER = 5;
export const BACKUP_TOKEN_SCOPE = 'notes:backup:read';
const MAX_NAME_LENGTH = 50;
// lastUsedAt 不必每次请求都写，KV 写入有配额，精确到小时足够用户判断备份任务是否正常运行
const LAST_USED_WRITE_INTERVAL_MS = 60 * 60 * 1000;
const LAST_USED_TTL_SECONDS = 400 * 24 * 60 * 60;

function toBase64Url(bytes) {
    let binary = '';
    for (const b of bytes) binary += String.fromCharCode(b);
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function isBackupToken(token) {
    return typeof token === 'string' && token.startsWith(BACKUP_TOKEN_PREFIX);
}

function listKey(userId) {
    return `nbk_list_${userId}`;
}

async function readList(kv, userId) {
    const raw = await kv.get(listKey(userId));
    if (!raw) return [];
    try {
        const list = JSON.parse(raw);
        return Array.isArray(list) ? list : [];
    } catch {
        return [];
    }
}

function publicView(record, lastUsedAt = null) {
    return {
        id: record.id,
        name: record.name,
        prefix: record.prefix,
        scope: record.scope,
        createdAt: record.createdAt,
        lastUsedAt
    };
}

export function normalizeBackupTokenName(name) {
    if (typeof name !== 'string') return '';
    return name.trim().slice(0, MAX_NAME_LENGTH);
}

/**
 * 列出用户的只读备份令牌（不含明文和摘要）
 */
export async function listBackupTokens(kv, userId) {
    const list = await readList(kv, userId);
    const records = await Promise.all(list.map(async ({ hash }) => {
        const [raw, lastUsedAt] = await Promise.all([
            kv.get(`nbk_${hash}`),
            kv.get(`nbk_used_${hash}`)
        ]);
        if (!raw) return null;
        try {
            return publicView(JSON.parse(raw), lastUsedAt);
        } catch {
            return null;
        }
    }));
    return records.filter(Boolean);
}

/**
 * 创建只读备份令牌，返回 { token, record }；超出数量上限返回 { error: 'limit' }
 */
export async function createBackupToken(kv, userId, name) {
    const list = await readList(kv, userId);
    if (list.length >= MAX_BACKUP_TOKENS_PER_USER) {
        return { error: 'limit' };
    }

    const token = BACKUP_TOKEN_PREFIX + toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
    const hash = await hashToken(token);
    const record = {
        id: crypto.randomUUID(),
        userId,
        name,
        // 只留前缀方便用户在列表里对应是哪个令牌，不足以还原明文
        prefix: token.slice(0, BACKUP_TOKEN_PREFIX.length + 4),
        scope: BACKUP_TOKEN_SCOPE,
        createdAt: new Date().toISOString()
    };

    await kv.put(`nbk_${hash}`, JSON.stringify(record));
    list.push({ id: record.id, hash });
    await kv.put(listKey(userId), JSON.stringify(list));

    return { token, record: publicView(record) };
}

/**
 * 吊销只读备份令牌，找不到返回 false
 */
export async function revokeBackupToken(kv, userId, id) {
    const list = await readList(kv, userId);
    const entry = list.find((item) => item.id === id);
    if (!entry) return false;

    await Promise.all([
        kv.delete(`nbk_${entry.hash}`),
        kv.delete(`nbk_used_${entry.hash}`)
    ]);
    await kv.put(listKey(userId), JSON.stringify(list.filter((item) => item.id !== id)));
    return true;
}

/**
 * 校验只读备份令牌，有效时返回记录，否则 null
 */
export async function verifyBackupToken(kv, token, { waitUntil } = {}) {
    if (!isBackupToken(token)) return null;

    const hash = await hashToken(token);
    const raw = await kv.get(`nbk_${hash}`);
    if (!raw) return null;

    let record;
    try {
        record = JSON.parse(raw);
    } catch {
        return null;
    }

    if (!record?.userId || record.scope !== BACKUP_TOKEN_SCOPE) {
        return null;
    }

    // 放到响应之后做，不给备份请求多加一次 KV 往返
    const touch = touchLastUsed(kv, hash).catch((error) => {
        console.error('更新备份令牌最后使用时间失败:', error);
    });
    if (waitUntil) waitUntil(touch); else await touch;

    return record;
}

async function touchLastUsed(kv, hash) {
    const key = `nbk_used_${hash}`;
    const lastUsed = Date.parse(await kv.get(key) || '') || 0;
    if (Date.now() - lastUsed < LAST_USED_WRITE_INTERVAL_MS) return;
    await kv.put(key, new Date().toISOString(), { expirationTtl: LAST_USED_TTL_SECONDS });
}
