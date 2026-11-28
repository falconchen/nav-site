import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { sign } from 'hono/jwt';
import JSZip from 'jszip';
import worker from '../server/index.js';
import { MAX_BACKUP_TOKENS_PER_USER } from '../server/lib/notes-backup-tokens.js';

const REDIS_URL = 'https://redis.example.test';
const JWT_SECRET = 'test-secret';
const USER_A = 'user_aaaa1111';
const USER_B = 'user_bbbb2222';

function createKvStub() {
    const store = new Map();
    return {
        store,
        get: async (key, options) => {
            if (!store.has(key)) return null;
            const value = store.get(key);
            if (options === 'json' || options?.type === 'json') {
                return JSON.parse(value);
            }
            return value;
        },
        put: async (key, value) => { store.set(key, value); },
        delete: async (key) => { store.delete(key); },
        list: async ({ prefix = '' } = {}) => ({
            keys: [...store.keys()]
                .filter((k) => k.startsWith(prefix))
                .map((name) => ({ name })),
            list_complete: true
        })
    };
}

/**
 * 模拟 Upstash Redis REST：支持 GET / SET / DEL 与根路径 POST MGET，
 * 记录每次 Redis 操作以便做严格只读断言，并支持故障与并发修改注入。
 */
function mockRedis(fetchSpy) {
    const store = new Map();
    store.failing = false;
    store.ops = [];
    store.onOp = null;

    fetchSpy.mockImplementation(async (input, init = {}) => {
        const url = typeof input === 'string' ? input : input.url;
        if (!url.startsWith(REDIS_URL)) throw new Error(`unexpected fetch ${url}`);
        if (store.failing) return new Response('down', { status: 500 });

        const path = url.slice(REDIS_URL.length);
        // Upstash REST 批量命令：POST 根路径，请求体为 ["MGET", ...keys]
        if ((path === '' || path === '/') && (init.method || 'GET').toUpperCase() === 'POST') {
            const command = JSON.parse(init.body);
            const [cmd, ...args] = command;
            const upper = String(cmd).toUpperCase();
            store.ops.push({ op: upper, keys: args });
            if (store.onOp) await store.onOp({ op: upper, keys: args, store });
            if (upper === 'MGET') {
                return Response.json({
                    result: args.map((k) => (store.has(k) ? store.get(k) : null))
                });
            }
            throw new Error(`unexpected batch command ${upper}`);
        }

        const [, op, ...rest] = path.split('/');
        const key = decodeURIComponent(rest.join('/'));
        const upper = String(op || '').toUpperCase();
        store.ops.push({ op: upper, keys: [key] });
        if (store.onOp) await store.onOp({ op: upper, keys: [key], store });

        if (op === 'get') return Response.json({ result: store.has(key) ? store.get(key) : null });
        if (op === 'set') { store.set(key, init.body); return Response.json({ result: 'OK' }); }
        if (op === 'del') { const had = store.delete(key); return Response.json({ result: had ? 1 : 0 }); }
        throw new Error(`unexpected op ${op}`);
    });
    return store;
}

async function sha256Hex(bytes) {
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * 直接解析 ZIP32 原始二进制头，验证每个 Local File Header 与 Central Directory Header 的
 * 压缩方法（STORE=0）和通用位标志（UTF-8 bit 11 = 0x0800）
 */
function inspectRawZipHeaders(bytes) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const decoder = new TextDecoder();
    const localEntries = [];
    const centralEntries = [];

    let offset = 0;
    while (offset + 4 <= bytes.length && view.getUint32(offset, true) === 0x04034b50) {
        const flags = view.getUint16(offset + 6, true);
        const method = view.getUint16(offset + 8, true);
        const compressedSize = view.getUint32(offset + 18, true);
        const uncompressedSize = view.getUint32(offset + 22, true);
        const nameLen = view.getUint16(offset + 26, true);
        const extraLen = view.getUint16(offset + 28, true);
        const name = decoder.decode(bytes.subarray(offset + 30, offset + 30 + nameLen));
        localEntries.push({ name, flags, method, compressedSize, uncompressedSize });
        offset += 30 + nameLen + extraLen + compressedSize;
    }

    while (offset + 4 <= bytes.length && view.getUint32(offset, true) === 0x02014b50) {
        const flags = view.getUint16(offset + 8, true);
        const method = view.getUint16(offset + 10, true);
        const compressedSize = view.getUint32(offset + 20, true);
        const uncompressedSize = view.getUint32(offset + 24, true);
        const nameLen = view.getUint16(offset + 28, true);
        const extraLen = view.getUint16(offset + 30, true);
        const commentLen = view.getUint16(offset + 32, true);
        const externalAttr = view.getUint32(offset + 38, true);
        const name = decoder.decode(bytes.subarray(offset + 46, offset + 46 + nameLen));
        centralEntries.push({ name, flags, method, compressedSize, uncompressedSize, externalAttr });
        offset += 46 + nameLen + extraLen + commentLen;
    }

    const eocdSig = offset + 22 <= bytes.length ? view.getUint32(offset, true) : 0;
    return { localEntries, centralEntries, eocdSig };
}

describe('记事本自动备份 API', () => {
    let fetchSpy;
    let redisStore;
    let env;
    let jwtA;
    let jwtB;
    const ctx = () => ({ waitUntil() {}, passThroughOnException() {} });

    function call(path, { method = 'GET', token, body, headers = {}, ip = '203.0.113.10' } = {}) {
        const all = { 'CF-Connecting-IP': ip, ...headers };
        if (token) all.Authorization = `Bearer ${token}`;
        if (body !== undefined) all['Content-Type'] = 'application/json';
        return worker.fetch(new Request(`https://nav.test${path}`, {
            method,
            headers: all,
            body: body === undefined ? undefined : JSON.stringify(body)
        }), env, ctx());
    }

    async function login(userId) {
        const token = await sign({ userId, sessionId: 's1', exp: Math.floor(Date.now() / 1000) + 3600 }, JWT_SECRET);
        await env.USER_SESSIONS.put(`user_session_${userId}_s1`, JSON.stringify({ token }));
        return token;
    }

    async function createBackupTokenViaApi(jwt = jwtA, name = '定时备份') {
        const res = await call('/api/backup/tokens', {
            method: 'POST',
            token: jwt,
            body: name === undefined ? undefined : { name }
        });
        expect(res.status).toBe(201);
        return res.json();
    }

    async function createNote(body, token = jwtA) {
        const res = await call('/api/notes', { method: 'POST', token, body });
        expect(res.status).toBe(201);
        return (await res.json()).note;
    }

    async function createFolder(name, token = jwtA) {
        const res = await call('/api/notes/folders', { method: 'POST', token, body: { name } });
        expect(res.status).toBe(201);
        return (await res.json()).folder;
    }

    beforeEach(async () => {
        fetchSpy = vi.spyOn(globalThis, 'fetch');
        redisStore = mockRedis(fetchSpy);
        env = {
            JWT_SECRET,
            UPSTASH_REDIS_REST_URL: REDIS_URL,
            UPSTASH_REDIS_REST_TOKEN: 'redis-token',
            USER_SESSIONS: createKvStub(),
            OAUTH_KV: createKvStub(),
            ASSETS: {
                fetch: vi.fn(async () => new Response('not found', { status: 404 }))
            }
        };
        jwtA = await login(USER_A);
        jwtB = await login(USER_B);
    });

    afterEach(() => {
        fetchSpy.mockRestore();
    });

    describe('鉴权、最小权限隔离与令牌管理', () => {
        it('无头、无效、已吊销、URL query、个人令牌 navpat_ 和网页 JWT 均无法下载备份', async () => {
            const { token: backupToken, tokenInfo } = await createBackupTokenViaApi(jwtA, 'cron');
            const patRes = await call('/api/tokens', { method: 'POST', token: jwtA, body: { name: 'ext' } });
            const { token: pat } = await patRes.json();

            // 1. 无认证头
            let res = await call('/api/backup/notes');
            expect(res.status).toBe(401);
            expect((await res.json()).code).toBe('BACKUP_TOKEN_INVALID');
            expect(res.headers.get('Cache-Control')).toBe('no-store');
            expect(res.headers.get('X-Robots-Tag')).toBe('noindex, nofollow');

            // 2. 无效 navnbk_ 令牌
            res = await call('/api/backup/notes', { token: 'navnbk_invalid_token_value' });
            expect(res.status).toBe(401);
            expect((await res.json()).code).toBe('BACKUP_TOKEN_INVALID');

            // 3. URL query 传令牌被拒
            res = await call(`/api/backup/notes?token=${encodeURIComponent(backupToken)}`);
            expect(res.status).toBe(401);
            expect((await res.json()).code).toBe('BACKUP_TOKEN_INVALID');

            // 4. 个人令牌 navpat_ 被拒
            res = await call('/api/backup/notes', { token: pat });
            expect(res.status).toBe(401);
            expect((await res.json()).code).toBe('BACKUP_TOKEN_INVALID');

            // 5. 网页 JWT 被拒
            res = await call('/api/backup/notes', { token: jwtA });
            expect(res.status).toBe(401);
            expect((await res.json()).code).toBe('BACKUP_TOKEN_INVALID');

            // 6. 已吊销的 navnbk_ 被拒
            const revokeRes = await call(`/api/backup/tokens/${tokenInfo.id}`, { method: 'DELETE', token: jwtA });
            expect(revokeRes.status).toBe(200);
            res = await call('/api/backup/notes', { token: backupToken });
            expect(res.status).toBe(401);
            expect((await res.json()).code).toBe('BACKUP_TOKEN_INVALID');
        });

        it('备份令牌 navnbk_ 无法访问 /api/notes、/api/v1/websites、/api/tokens、/api/backup/tokens 和 /mcp', async () => {
            const { token: backupToken } = await createBackupTokenViaApi(jwtA, 'readonly');

            expect((await call('/api/notes', { token: backupToken })).status).toBe(401);
            expect((await call('/api/notes', { method: 'POST', token: backupToken, body: { content: 'hi' } })).status).toBe(401);
            expect((await call('/api/v1/websites', { token: backupToken })).status).toBe(401);
            expect((await call('/api/tokens', { token: backupToken })).status).toBe(401);
            expect((await call('/api/backup/tokens', { token: backupToken })).status).toBe(401);
            expect((await call('/api/backup/tokens', { method: 'POST', token: backupToken, body: { name: 'self' } })).status).toBe(401);

            const mcpRes = await call('/mcp', {
                method: 'POST',
                token: backupToken,
                body: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }
            });
            expect(mcpRes.status).toBe(401);
        });

        it('备份令牌的创建、默认名、列出、上限（5 个）与跨用户隔离', async () => {
            // 未登录不能管理令牌
            expect((await call('/api/backup/tokens')).status).toBe(401);
            expect((await call('/api/backup/tokens', { method: 'POST', body: { name: 'x' } })).status).toBe(401);

            // 允许空请求体，默认名称为「未命名备份令牌」
            const defaultRes = await call('/api/backup/tokens', { method: 'POST', token: jwtA });
            expect(defaultRes.status).toBe(201);
            expect(defaultRes.headers.get('Cache-Control')).toBe('no-store');
            const defaultBody = await defaultRes.json();
            expect(defaultBody.success).toBe(true);
            expect(defaultBody.token).toMatch(/^navnbk_[A-Za-z0-9_-]{43}$/);
            expect(defaultBody.tokenInfo.name).toBe('未命名备份令牌');
            expect(defaultBody.tokenInfo.scope).toBe('notes:backup:read');

            // 创建至上限 MAX_BACKUP_TOKENS_PER_USER (5)
            for (let i = 2; i <= MAX_BACKUP_TOKENS_PER_USER; i++) {
                await createBackupTokenViaApi(jwtA, `备份-${i}`);
            }

            // 第 6 个返回 409 TOKEN_LIMIT
            const overRes = await call('/api/backup/tokens', {
                method: 'POST',
                token: jwtA,
                body: { name: '超出上限' }
            });
            expect(overRes.status).toBe(409);
            expect((await overRes.json()).code).toBe('TOKEN_LIMIT');

            // 列表仅返回当前用户的令牌，不含明文与摘要
            const listA = await call('/api/backup/tokens', { token: jwtA });
            expect(listA.status).toBe(200);
            expect(listA.headers.get('Cache-Control')).toBe('no-store');
            const listABody = await listA.json();
            expect(listABody.limit).toBe(MAX_BACKUP_TOKENS_PER_USER);
            expect(listABody.tokens).toHaveLength(MAX_BACKUP_TOKENS_PER_USER);
            expect(JSON.stringify(listABody)).not.toContain(defaultBody.token);

            // 用户 B 列表为空，且无法吊销用户 A 的令牌
            const listB = await call('/api/backup/tokens', { token: jwtB });
            expect((await listB.json()).tokens).toEqual([]);

            const crossRevoke = await call(`/api/backup/tokens/${defaultBody.tokenInfo.id}`, {
                method: 'DELETE',
                token: jwtB
            });
            expect(crossRevoke.status).toBe(404);
            expect((await crossRevoke.json()).code).toBe('TOKEN_NOT_FOUND');

            // 用户 A 的数据与用户 B 的数据完全隔离
            await createNote({ content: '甲的私密笔记' }, jwtA);
            await createNote({ content: '乙的私密笔记' }, jwtB);

            const { token: tokenB } = await createBackupTokenViaApi(jwtB, 'B的备份');
            const backupResB = await call('/api/backup/notes', { token: tokenB });
            expect(backupResB.status).toBe(200);
            const zipB = await JSZip.loadAsync(new Uint8Array(await backupResB.arrayBuffer()), { checkCRC32: true });
            const manifestB = JSON.parse(await zipB.file('manifest.json').async('string'));
            expect(manifestB.stats.totalNotes).toBe(1);
            expect(manifestB.notes[0].title).toBe('乙的私密笔记');
            expect(JSON.stringify(manifestB)).not.toContain('甲的私密笔记');
        });

        it('KV 不可用时返回 503 TOKEN_STORAGE_UNAVAILABLE', async () => {
            const noKvEnv = { ...env, USER_SESSIONS: undefined };
            const resTokens = await worker.fetch(new Request('https://nav.test/api/backup/tokens', {
                headers: { Authorization: `Bearer ${jwtA}` }
            }), noKvEnv, ctx());
            expect(resTokens.status).toBe(503);
            expect((await resTokens.json()).code).toBe('TOKEN_STORAGE_UNAVAILABLE');

            const resBackup = await worker.fetch(new Request('https://nav.test/api/backup/notes', {
                headers: { Authorization: 'Bearer navnbk_anything' }
            }), noKvEnv, ctx());
            expect(resBackup.status).toBe(503);
            expect((await resBackup.json()).code).toBe('TOKEN_STORAGE_UNAVAILABLE');
        });
    });

    describe('严格只读断言', () => {
        it('下载备份全过程仅触发 Redis GET 与 MGET，零 SET/DEL 写入', async () => {
            const folder = await createFolder('工作');
            await createNote({ content: '# 周报\n本周进展顺利', syntax: 'markdown', folderId: folder.id });
            await createNote({ content: '备忘录内容', syntax: 'plain' });
            const { token: backupToken } = await createBackupTokenViaApi(jwtA, 'readonly-check');

            const snapshotBefore = new Map(redisStore);
            redisStore.ops.length = 0;

            const res = await call('/api/backup/notes', { token: backupToken });
            expect(res.status).toBe(200);

            expect(redisStore.ops.length).toBeGreaterThan(0);
            const opNames = redisStore.ops.map((item) => item.op);
            expect(opNames).toContain('GET');
            expect(opNames).toContain('MGET');
            expect(opNames.every((op) => op === 'GET' || op === 'MGET')).toBe(true);
            expect(opNames).not.toContain('SET');
            expect(opNames).not.toContain('DEL');
            expect([...redisStore.entries()]).toEqual([...snapshotBefore.entries()]);
        });
    });

    describe('ZIP 二进制规范、内容完整性与路径安全', () => {
        it('验证 STORE 压缩、UTF-8 标志位、SHA-256、公开/私有/未归档、空文件夹与 manifest.json', async () => {
            const workFolder = await createFolder('工作');
            const emptyFolder = await createFolder('空文件夹');

            const publicMdContent = '# 公开文档\n\n包含 **Markdown** 与 Emoji 🚀\r\n第二行保留原始换行';
            const privateTxtContent = '内部记录\n敏感信息不公开\n特殊符号 <>&"\'';
            const unfiledContent = '# 未归档想法\n随时记录';

            const pubNote = await createNote({ content: publicMdContent, syntax: 'markdown', folderId: workFolder.id });
            const publishRes = await call(`/api/notes/${pubNote.id}/publish`, { method: 'POST', token: jwtA });
            const publishedNote = (await publishRes.json()).note;

            const privNote = await createNote({ content: privateTxtContent, syntax: 'plain', folderId: workFolder.id });
            const unfiledNote = await createNote({ content: unfiledContent, syntax: 'markdown' });

            const { token: backupToken } = await createBackupTokenViaApi(jwtA, 'archive-check');
            const res = await call('/api/backup/notes', { token: backupToken });
            expect(res.status).toBe(200);

            // 响应头校验
            expect(res.headers.get('Content-Type')).toBe('application/zip');
            expect(res.headers.get('Content-Disposition')).toMatch(/^attachment; filename="notes-backup-\d{8}-\d{6}Z\.zip"$/);
            expect(res.headers.get('Cache-Control')).toBe('no-store');
            expect(res.headers.get('X-Robots-Tag')).toBe('noindex, nofollow');
            expect(res.headers.get('X-Backup-Format')).toBe('1');
            expect(res.headers.get('X-Backup-Notes-Count')).toBe('3');
            expect(res.headers.get('X-Backup-Folders-Count')).toBe('2');

            const bytes = new Uint8Array(await res.arrayBuffer());
            const actualSha = await sha256Hex(bytes);
            expect(res.headers.get('X-Backup-SHA256')).toBe(actualSha);

            // 直接检查 ZIP 原始二进制头：压缩方法 = 0 (STORE) 且 UTF-8 标志位 bit 11 (0x0800) 置位
            const raw = inspectRawZipHeaders(bytes);
            expect(raw.eocdSig).toBe(0x06054b50);
            expect(raw.localEntries.length).toBeGreaterThan(0);
            expect(raw.localEntries.length).toBe(raw.centralEntries.length);
            for (const entry of [...raw.localEntries, ...raw.centralEntries]) {
                expect(entry.method).toBe(0);
                expect(entry.flags & 0x0800).toBe(0x0800);
                expect(entry.compressedSize).toBe(entry.uncompressedSize);
            }

            // 用 JSZip 开启 CRC-32 校验解压
            const zip = await JSZip.loadAsync(bytes, { checkCRC32: true });

            // 目录条目（含空文件夹）显式存在
            expect(zip.files['notes/']?.dir).toBe(true);
            expect(zip.files['notes/工作/']?.dir).toBe(true);
            expect(zip.files['notes/空文件夹/']?.dir).toBe(true);

            // 后缀与正文逐字节一致
            expect(await zip.file('notes/工作/公开文档.md').async('string')).toBe(publicMdContent);
            expect(await zip.file('notes/工作/内部记录.txt').async('string')).toBe(privateTxtContent);
            expect(await zip.file('notes/未归档想法.md').async('string')).toBe(unfiledContent);

            // manifest.json 字段完整且无 userId / 令牌泄露
            const manifestText = await zip.file('manifest.json').async('string');
            expect(manifestText).not.toContain(USER_A);
            expect(manifestText).not.toContain(backupToken);
            expect(manifestText).not.toContain('navnbk_');

            const manifest = JSON.parse(manifestText);
            expect(manifest.schemaVersion).toBe(1);
            expect(typeof manifest.exportedAt).toBe('string');
            expect(manifest.stats).toEqual({
                totalNotes: 3,
                totalFolders: 2,
                unfiledNotes: 1,
                publicNotes: 1,
                privateNotes: 2
            });

            expect(manifest.folders).toEqual(expect.arrayContaining([
                expect.objectContaining({
                    id: workFolder.id,
                    name: '工作',
                    createdAt: workFolder.createdAt,
                    path: 'notes/工作/',
                    noteCount: 2
                }),
                expect.objectContaining({
                    id: emptyFolder.id,
                    name: '空文件夹',
                    createdAt: emptyFolder.createdAt,
                    path: 'notes/空文件夹/',
                    noteCount: 0
                })
            ]));

            const byId = new Map(manifest.notes.map((n) => [n.id, n]));
            expect(byId.get(pubNote.id)).toEqual({
                id: pubNote.id,
                title: '公开文档',
                folderId: workFolder.id,
                folderName: '工作',
                syntax: 'markdown',
                createdAt: pubNote.createdAt,
                updatedAt: pubNote.updatedAt,
                isPublic: true,
                publicId: publishedNote.publicId,
                length: publicMdContent.length,
                path: 'notes/工作/公开文档.md'
            });
            expect(byId.get(privNote.id)).toEqual({
                id: privNote.id,
                title: '内部记录',
                folderId: workFolder.id,
                folderName: '工作',
                syntax: 'plain',
                createdAt: privNote.createdAt,
                updatedAt: privNote.updatedAt,
                isPublic: false,
                publicId: null,
                length: privateTxtContent.length,
                path: 'notes/工作/内部记录.txt'
            });
            expect(byId.get(unfiledNote.id)).toEqual({
                id: unfiledNote.id,
                title: '未归档想法',
                folderId: null,
                folderName: null,
                syntax: 'markdown',
                createdAt: unfiledNote.createdAt,
                updatedAt: unfiledNote.updatedAt,
                isPublic: false,
                publicId: null,
                length: unfiledContent.length,
                path: 'notes/未归档想法.md'
            });
        });

        it('安全处理特殊字符、控制符、双向控制符、路径穿越、Windows 保留名、重名冲突与超长中文/Emoji', async () => {
            // 构造包含各类极端命名的文件夹与笔记
            const traversalFolder = await createFolder('../evil\\dir');
            const collisionFolder = await createFolder('foo.md');
            const reservedFolder = await createFolder('CON');

            // 路径穿越、非法字符、控制符、双向控制符（RLO \u202e / LRI \u2066）
            await createNote({ content: '../../etc/passwd\nbody1', syntax: 'plain', folderId: traversalFolder.id });
            await createNote({ content: 'a<b>c:d"e/f\\g|h?i*j\u0007\u202e\u2066\nbody2', syntax: 'plain', folderId: traversalFolder.id });
            // Windows 保留名
            await createNote({ content: 'CON\nbody3', syntax: 'plain' });
            await createNote({ content: 'nul.txt\nbody4', syntax: 'plain' });
            // 大小写冲突重名（在同一文件夹下）
            await createNote({ content: 'Report\nbody5', syntax: 'markdown', folderId: reservedFolder.id });
            await createNote({ content: 'report\nbody6', syntax: 'markdown', folderId: reservedFolder.id });
            // 文件夹名 foo.md 与未归档 Markdown 笔记 foo（生成 foo.md）同名冲突
            await createNote({ content: 'foo\nbody7', syntax: 'markdown' });
            // 超长中文与 Emoji（单个 Emoji 占 4 字节 UTF-8 + 2 UTF-16 码元）
            const longTitle = `${'测'.repeat(40)}${'🚀'.repeat(40)}`;
            await createNote({ content: `${longTitle}\nbody8`, syntax: 'plain' });

            const { token: backupToken } = await createBackupTokenViaApi(jwtA, 'edge-names');
            const res = await call('/api/backup/notes', { token: backupToken });
            expect(res.status).toBe(200);

            const bytes = new Uint8Array(await res.arrayBuffer());
            const zip = await JSZip.loadAsync(bytes, { checkCRC32: true });
            const manifest = JSON.parse(await zip.file('manifest.json').async('string'));

            expect(manifest.stats.totalNotes).toBe(8);
            expect(manifest.stats.totalFolders).toBe(3);

            const encoder = new TextEncoder();
            const seenLowerPaths = new Set();

            for (const entryName of Object.keys(zip.files)) {
                expect(entryName.startsWith('/')).toBe(false);
                expect(entryName.includes('\\')).toBe(false);
                expect(entryName.includes('\0')).toBe(false);
                expect(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(entryName)).toBe(false);

                const trimmed = entryName.endsWith('/') ? entryName.slice(0, -1) : entryName;
                const segments = trimmed.split('/');
                for (const seg of segments) {
                    expect(seg).not.toBe('');
                    expect(seg).not.toBe('.');
                    expect(seg).not.toBe('..');
                    // 每段都不含 Windows 保留裸名，且追加后缀后仍远低于 255 字节上限
                    expect(/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(seg)).toBe(false);
                    expect(encoder.encode(seg).byteLength).toBeLessThanOrEqual(200);
                    // 不含孤立 UTF-16 代理项（Emoji 不被腰斩）
                    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(seg)).toBe(false);
                }

                // 大小写不敏感路径全局唯一（去掉目录末尾 / 比较，防止 foo.md/ 与 foo.md 同名）
                const key = trimmed.toLowerCase();
                expect(seenLowerPaths.has(key)).toBe(false);
                seenLowerPaths.add(key);
            }

            // 确认文件夹 foo.md/ 与未归档文件 foo (2).md 无冲突
            expect(zip.files['notes/foo.md/']?.dir).toBe(true);
            expect(zip.file('notes/foo (2).md')).not.toBeNull();
            expect(await zip.file('notes/foo (2).md').async('string')).toBe('foo\nbody7');

            // 确认 Windows 保留名已加 _ 前缀
            expect(zip.files['notes/_CON/']?.dir).toBe(true);
            expect(zip.file('notes/_CON.txt')).not.toBeNull();
            expect(zip.file('notes/_nul.txt.txt')).not.toBeNull();

            // 确认超长标题的 stem ≤ 180 UTF-8 字节
            const longNoteMeta = manifest.notes.find((n) => n.title === longTitle.slice(0, 100));
            expect(longNoteMeta).toBeDefined();
            const longFileName = longNoteMeta.path.split('/').pop();
            const longStem = longFileName.replace(/\.txt$/, '');
            expect(encoder.encode(longStem).byteLength).toBeLessThanOrEqual(180);
            expect(await zip.file(longNoteMeta.path).async('string')).toBe(`${longTitle}\nbody8`);

            // manifest 中的每一条路径都实际存在于 ZIP 中
            for (const f of manifest.folders) {
                expect(zip.files[f.path]?.dir).toBe(true);
            }
            for (const n of manifest.notes) {
                expect(zip.file(n.path)).not.toBeNull();
            }
        });

        it('空账号返回仅含 manifest.json 与 notes/ 的有效 ZIP', async () => {
            const { token: backupToken } = await createBackupTokenViaApi(jwtA, 'empty-account');
            const res = await call('/api/backup/notes', { token: backupToken });
            expect(res.status).toBe(200);
            expect(res.headers.get('X-Backup-Notes-Count')).toBe('0');
            expect(res.headers.get('X-Backup-Folders-Count')).toBe('0');

            const bytes = new Uint8Array(await res.arrayBuffer());
            expect(res.headers.get('X-Backup-SHA256')).toBe(await sha256Hex(bytes));

            const zip = await JSZip.loadAsync(bytes, { checkCRC32: true });
            expect(Object.keys(zip.files).sort()).toEqual(['manifest.json', 'notes/']);
            const manifest = JSON.parse(await zip.file('manifest.json').async('string'));
            expect(manifest.stats).toEqual({
                totalNotes: 0,
                totalFolders: 0,
                unfiledNotes: 0,
                publicNotes: 0,
                privateNotes: 0
            });
            expect(manifest.folders).toEqual([]);
            expect(manifest.notes).toEqual([]);
        });
    });

    describe('并发一致性、故障处理与限流', () => {
        it('首次读取期间发生并发修改时重试一次成功拿到最新一致快照', async () => {
            const note = await createNote({ content: '旧版本\n初始内容', syntax: 'plain' });
            const { token: backupToken } = await createBackupTokenViaApi(jwtA, 'retry-once');

            let mgetCount = 0;
            redisStore.onOp = ({ op, store }) => {
                // 在第一次 MGET 读取正文前模拟另一请求同时更新了正文和索引
                if (op === 'MGET' && mgetCount === 0) {
                    mgetCount += 1;
                    const newContent = '新版本\n并发更新后的内容';
                    const indexKey = `notes:${USER_A}`;
                    const idx = JSON.parse(store.get(indexKey));
                    idx.notes[0].title = '新版本';
                    idx.notes[0].length = newContent.length;
                    idx.notes[0].updatedAt = new Date(Date.now() + 1000).toISOString();
                    store.set(indexKey, JSON.stringify(idx));
                    store.set(`note:${USER_A}:${note.id}`, JSON.stringify({ content: newContent }));
                }
            };

            const res = await call('/api/backup/notes', { token: backupToken });
            expect(res.status).toBe(200);
            expect(mgetCount).toBe(1);

            const zip = await JSZip.loadAsync(new Uint8Array(await res.arrayBuffer()), { checkCRC32: true });
            const manifest = JSON.parse(await zip.file('manifest.json').async('string'));
            expect(manifest.notes).toHaveLength(1);
            expect(manifest.notes[0].title).toBe('新版本');
            expect(await zip.file(manifest.notes[0].path).async('string')).toBe('新版本\n并发更新后的内容');
        });

        it('持续并发修改耗尽重试返回 409 BACKUP_CONCURRENT_MODIFICATION 且带 Retry-After: 5', async () => {
            const note = await createNote({ content: '持续变更\nv0', syntax: 'plain' });
            const { token: backupToken } = await createBackupTokenViaApi(jwtA, 'always-conflict');

            let tick = 0;
            redisStore.onOp = ({ op, store }) => {
                if (op === 'MGET') {
                    tick += 1;
                    // 每次 MGET 时只修改正文但不改索引（模拟半提交窗口）或推进索引版本号
                    const indexKey = `notes:${USER_A}`;
                    const idx = JSON.parse(store.get(indexKey));
                    const nextContent = `持续变更\nv${tick}`;
                    idx.notes[0].length = nextContent.length;
                    idx.notes[0].updatedAt = new Date(Date.now() + tick * 1000).toISOString();
                    store.set(indexKey, JSON.stringify(idx));
                    store.set(`note:${USER_A}:${note.id}`, JSON.stringify({ content: nextContent }));
                }
            };

            const res = await call('/api/backup/notes', { token: backupToken });
            expect(res.status).toBe(409);
            expect(res.headers.get('Retry-After')).toBe('5');
            expect(res.headers.get('Cache-Control')).toBe('no-store');
            expect((await res.json()).code).toBe('BACKUP_CONCURRENT_MODIFICATION');
            expect(tick).toBe(3);
        });

        it('孤儿索引（正文缺失且索引稳定）返回 500 BACKUP_INCONSISTENT_DATA', async () => {
            const note = await createNote({ content: '正文将丢失', syntax: 'plain' });
            const { token: backupToken } = await createBackupTokenViaApi(jwtA, 'orphan-check');

            // 人为制造索引存在但正文 key 缺失的异常数据
            redisStore.delete(`note:${USER_A}:${note.id}`);

            const res = await call('/api/backup/notes', { token: backupToken });
            expect(res.status).toBe(500);
            expect((await res.json()).code).toBe('BACKUP_INCONSISTENT_DATA');
        });

        it('Redis 故障返回 503 STORAGE_UNAVAILABLE', async () => {
            const { token: backupToken } = await createBackupTokenViaApi(jwtA, 'redis-down');
            redisStore.failing = true;

            const res = await call('/api/backup/notes', { token: backupToken });
            expect(res.status).toBe(503);
            expect(res.headers.get('Cache-Control')).toBe('no-store');
            expect((await res.json()).code).toBe('STORAGE_UNAVAILABLE');
        });

        it('按用户限流超过 6 次返回 429 RATE_LIMITED，且不影响其他用户', async () => {
            const { token: tokenA } = await createBackupTokenViaApi(jwtA, 'rl-a');
            const { token: tokenB } = await createBackupTokenViaApi(jwtB, 'rl-b');

            for (let i = 0; i < 6; i++) {
                const ok = await call('/api/backup/notes', { token: tokenA, ip: `198.51.100.${i + 1}` });
                expect(ok.status).toBe(200);
            }

            const blocked = await call('/api/backup/notes', { token: tokenA, ip: '198.51.100.99' });
            expect(blocked.status).toBe(429);
            expect((await blocked.json()).code).toBe('RATE_LIMITED');

            // 用户 B 不受用户 A 限流影响
            const okB = await call('/api/backup/notes', { token: tokenB, ip: '198.51.100.100' });
            expect(okB.status).toBe(200);
        });

        it('按 IP 限流超过 20 次返回 429 RATE_LIMITED', async () => {
            const { token: tokenA } = await createBackupTokenViaApi(jwtA, 'rl-ip');
            const bucket = Math.floor(Date.now() / 60000);
            await env.USER_SESSIONS.put(`rl_notes_backup_ip_203.0.113.77_${bucket}`, '20');

            const blocked = await call('/api/backup/notes', { token: tokenA, ip: '203.0.113.77' });
            expect(blocked.status).toBe(429);
            expect((await blocked.json()).code).toBe('RATE_LIMITED');
        });
    });
});
