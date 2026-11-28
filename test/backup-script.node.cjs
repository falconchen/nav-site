const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const SCRIPT_PATH = path.join(__dirname, '../scripts/backup-notes.sh');
const BACKUP_ZIP_MODULE_URL = pathToFileURL(
    path.join(__dirname, '../server/lib/notes-backup-zip.js')
).href;

let cachedBuildArchive = null;
async function getBuildNotesBackupArchive() {
    if (!cachedBuildArchive) {
        const mod = await import(BACKUP_ZIP_MODULE_URL);
        cachedBuildArchive = mod.buildNotesBackupArchive;
    }
    return cachedBuildArchive;
}

function runCommand(cmd, args, options = {}) {
    return new Promise((resolve, reject) => {
        const child = spawn(cmd, args, {
            stdio: ['ignore', 'pipe', 'pipe'],
            ...options
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', chunk => { stdout += chunk.toString('utf8'); });
        child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
        child.on('error', reject);
        child.on('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
    });
}

async function withServer(handler, fn) {
    const server = http.createServer(handler);
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
    });
    const { port } = server.address();
    const url = `http://127.0.0.1:${port}/api/backup/notes`;
    try {
        return await fn({ url, port, server });
    } finally {
        await new Promise(resolve => server.close(resolve));
    }
}

async function withTempDir(fn) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nav-site-backup-test-'));
    try {
        return await fn(dir);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

function writeTokenFile(dir, token) {
    const tokenFile = path.join(dir, 'backup.token');
    fs.writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });
    fs.chmodSync(tokenFile, 0o600);
    return tokenFile;
}

function sendArchiveResponse(res, archive, overrides = {}) {
    const body = overrides.body ?? Buffer.from(archive.bytes);
    const headers = {
        'Content-Type': 'application/zip',
        'Content-Disposition': `attachment; filename="${archive.filename}"`,
        'Cache-Control': 'no-store',
        'X-Robots-Tag': 'noindex, nofollow',
        'X-Backup-Format': '1',
        'X-Backup-Notes-Count': String(archive.notesCount),
        'X-Backup-Folders-Count': String(archive.foldersCount),
        'X-Backup-SHA256': archive.sha256,
        ...overrides.headers
    };
    res.writeHead(overrides.status ?? 200, headers);
    res.end(body);
}

async function createSampleArchive() {
    const buildNotesBackupArchive = await getBuildNotesBackupArchive();
    const folders = [
        { id: 'f-work', name: '工作资料', createdAt: '2026-10-01T01:00:00.000Z' },
        { id: 'f-empty', name: '空文件夹', createdAt: '2026-10-02T01:00:00.000Z' }
    ];
    const notes = [
        {
            id: 'n-public-md',
            title: '周报与总结',
            content: '# 周报与总结\n\n**中文加粗。**下一句内容\n- 公开笔记测试\n',
            syntax: 'markdown',
            folderId: 'f-work',
            createdAt: '2026-10-03T01:00:00.000Z',
            updatedAt: '2026-10-05T08:30:00.000Z',
            publicId: 'pub_AbC123_-xy'
        },
        {
            id: 'n-private-txt',
            title: '私密备忘录',
            content: '这是一条私有纯文本笔记。\n包含多行与符号 <&> "引号"\n',
            syntax: 'plain',
            folderId: 'f-work',
            createdAt: '2026-10-04T01:00:00.000Z',
            updatedAt: '2026-10-06T09:00:00.000Z',
            publicId: null
        },
        {
            id: 'n-unfiled-special',
            title: '../危险:路径*? 计划',
            content: '# 未归档特殊标题\n\n用于校验路径清洗与原文保留。\n',
            syntax: 'markdown',
            folderId: null,
            createdAt: '2026-10-05T01:00:00.000Z',
            updatedAt: '2026-10-07T10:15:00.000Z',
            publicId: null
        },
        {
            id: 'n-win-reserved',
            title: 'CON',
            content: 'Windows 保留名测试正文',
            syntax: 'plain',
            folderId: null,
            createdAt: '2026-10-06T01:00:00.000Z',
            updatedAt: '2026-10-08T11:20:00.000Z',
            publicId: null
        }
    ];
    const archive = await buildNotesBackupArchive({
        folders,
        notes,
        exportedAt: '2026-11-28T08:00:00.000Z'
    });
    return { archive, folders, notes };
}

function listBackupZips(backupDir) {
    return fs.readdirSync(backupDir)
        .filter(name => /^notes-backup-.*\.zip$/.test(name))
        .sort();
}

function listTempArtifacts(backupDir) {
    return fs.readdirSync(backupDir)
        .filter(name => name.startsWith('.notes-backup.') || name === '.backup-notes.lock');
}

test('正常下载全链路：Bearer 鉴权、四层校验、原子落盘、系统 unzip 解压核对及权限脱敏', async () => {
    const { archive, notes } = await createSampleArchive();
    const token = 'navnbk_SecretBackupToken_TestOnly_0123456789';
    const receivedAuth = [];

    await withTempDir(async tmpRoot => {
        const backupDir = path.join(tmpRoot, 'backups');
        const extractDir = path.join(tmpRoot, 'extracted');
        const tokenFile = writeTokenFile(tmpRoot, token);
        const logFile = path.join(backupDir, 'backup.log');

        await withServer((req, res) => {
            receivedAuth.push(req.headers.authorization || '');
            sendArchiveResponse(res, archive);
        }, async ({ url }) => {
            const result = await runCommand(SCRIPT_PATH, [], {
                env: {
                    ...process.env,
                    ALLOW_HTTP: '1',
                    BACKUP_URL: url,
                    BACKUP_TOKEN_FILE: tokenFile,
                    BACKUP_DIR: backupDir,
                    BACKUP_LOG_FILE: logFile,
                    BACKUP_RETRY_DELAY: '0'
                }
            });

            assert.equal(result.code, 0, `脚本应成功退出，stderr=${result.stderr}`);
            assert.deepEqual(receivedAuth, [`Bearer ${token}`]);

            const zips = listBackupZips(backupDir);
            assert.equal(zips.length, 1);
            assert.match(zips[0], /^notes-backup-\d{8}-\d{6}\.zip$/);
            assert.deepEqual(listTempArtifacts(backupDir), []);

            const zipPath = path.join(backupDir, zips[0]);
            const latestPath = path.join(backupDir, 'latest.zip');
            assert.equal(fs.lstatSync(latestPath).isSymbolicLink(), true);
            assert.equal(fs.readlinkSync(latestPath), zips[0]);

            // 校验 umask 077 权限保护（组与其他用户无任何权限位）
            assert.equal(fs.statSync(zipPath).mode & 0o077, 0);
            assert.equal(fs.statSync(logFile).mode & 0o077, 0);

            // 日志记录成功信息（本地时间带时区偏移）且绝不泄露令牌明文
            const logText = fs.readFileSync(logFile, 'utf8');
            assert.match(logText, /^\[\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{4}\] \[INFO\] 备份成功:/m);
            assert.equal(logText.includes(token), false);
            assert.equal(result.stderr.includes(token), false);

            // 使用系统 unzip 真实解压并逐项核对中文文件名、空文件夹、原文与 manifest.json
            fs.mkdirSync(extractDir, { recursive: true });
            const unzipRes = await runCommand('unzip', ['-qq', zipPath, '-d', extractDir]);
            assert.equal(unzipRes.code, 0, `系统 unzip 解压失败: ${unzipRes.stderr}`);

            const manifestPath = path.join(extractDir, 'manifest.json');
            const extractedManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
            assert.deepEqual(extractedManifest, archive.manifest);

            // 空文件夹真实存在
            const emptyFolderMeta = extractedManifest.folders.find(f => f.id === 'f-empty');
            assert.ok(emptyFolderMeta);
            const emptyFolderDiskPath = path.join(extractDir, emptyFolderMeta.path);
            assert.equal(fs.statSync(emptyFolderDiskPath).isDirectory(), true);

            // 每条笔记的文件名、后缀与正文与原始数据逐字节一致
            const noteById = new Map(notes.map(n => [n.id, n]));
            for (const item of extractedManifest.notes) {
                const diskFile = path.join(extractDir, item.path);
                assert.equal(fs.statSync(diskFile).isFile(), true, `缺少解压文件: ${item.path}`);
                const diskContent = fs.readFileSync(diskFile, 'utf8');
                assert.equal(diskContent, noteById.get(item.id).content);
            }
            assert.ok(extractedManifest.notes.some(n => n.path === 'notes/工作资料/周报与总结.md'));
            assert.ok(extractedManifest.notes.some(n => n.path === 'notes/工作资料/私密备忘录.txt'));
            assert.ok(extractedManifest.notes.some(n => n.path === 'notes/_CON.txt'));
        });
    });
});

test('409 并发冲突自动退避重试并在后续成功落盘', async () => {
    const { archive } = await createSampleArchive();
    const token = 'navnbk_Retry409Token_abcdef123456';
    let hits = 0;

    await withTempDir(async tmpRoot => {
        const backupDir = path.join(tmpRoot, 'backups');
        const tokenFile = writeTokenFile(tmpRoot, token);
        const logFile = path.join(backupDir, 'backup.log');

        await withServer((req, res) => {
            hits += 1;
            if (hits === 1) {
                res.writeHead(409, {
                    'Content-Type': 'application/json',
                    'Cache-Control': 'no-store',
                    'Retry-After': '5'
                });
                res.end(JSON.stringify({
                    success: false,
                    code: 'BACKUP_CONCURRENT_MODIFICATION',
                    error: 'Notes were modified during backup, please retry'
                }));
                return;
            }
            sendArchiveResponse(res, archive);
        }, async ({ url }) => {
            const result = await runCommand(SCRIPT_PATH, [], {
                env: {
                    ...process.env,
                    ALLOW_HTTP: '1',
                    BACKUP_URL: url,
                    BACKUP_TOKEN_FILE: tokenFile,
                    BACKUP_DIR: backupDir,
                    BACKUP_LOG_FILE: logFile,
                    BACKUP_MAX_RETRIES: '3',
                    BACKUP_RETRY_DELAY: '1'
                }
            });

            assert.equal(result.code, 0, `409 重试后应成功，stderr=${result.stderr}`);
            assert.equal(hits, 2);
            assert.equal(listBackupZips(backupDir).length, 1);
            assert.deepEqual(listTempArtifacts(backupDir), []);

            const logText = fs.readFileSync(logFile, 'utf8');
            assert.match(logText, /\[WARN\].*HTTP 409/);
            assert.match(logText, /\[INFO\] 备份成功:/);
        });
    });
});

test('失败场景（401 / 500 / 损坏 ZIP / SHA256 不匹配）绝不破坏已有历史备份且不泄露令牌', async () => {
    const { archive } = await createSampleArchive();
    const token = 'navnbk_MustNeverLeakToken_987654321';

    const cases = [
        {
            name: 'HTTP 401 未授权',
            expectedHits: 1,
            respond(req, res) {
                res.writeHead(401, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                    success: false,
                    code: 'BACKUP_TOKEN_INVALID',
                    error: `Invalid token ${token}`
                }));
            },
            logPattern: /HTTP 401/
        },
        {
            name: 'HTTP 500 数据不一致',
            expectedHits: 1,
            respond(req, res) {
                res.writeHead(500, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                    success: false,
                    code: 'BACKUP_INCONSISTENT_DATA',
                    error: 'Backup data is inconsistent'
                }));
            },
            logPattern: /HTTP 500/
        },
        {
            name: '损坏的 ZIP 字节（第 3 层校验拦截）',
            expectedHits: 1,
            respond(req, res) {
                const corruptBody = Buffer.from('PK\x03\x04this-is-corrupted-zip-data');
                const corruptSha = crypto.createHash('sha256').update(corruptBody).digest('hex');
                sendArchiveResponse(res, archive, {
                    body: corruptBody,
                    headers: { 'X-Backup-SHA256': corruptSha }
                });
            },
            logPattern: /第 3 层校验失败/
        },
        {
            name: 'X-Backup-SHA256 不匹配（第 2 层校验拦截）',
            expectedHits: 1,
            respond(req, res) {
                sendArchiveResponse(res, archive, {
                    headers: { 'X-Backup-SHA256': '0'.repeat(64) }
                });
            },
            logPattern: /第 2 层校验失败：SHA-256 不一致/
        }
    ];

    for (const tc of cases) {
        await withTempDir(async tmpRoot => {
            const backupDir = path.join(tmpRoot, 'backups');
            fs.mkdirSync(backupDir, { recursive: true });
            const existingName = 'notes-backup-20260101-000000Z.zip';
            const existingPath = path.join(backupDir, existingName);
            const existingBytes = Buffer.from(archive.bytes);
            fs.writeFileSync(existingPath, existingBytes);
            const latestPath = path.join(backupDir, 'latest.zip');
            fs.symlinkSync(existingName, latestPath);

            const tokenFile = writeTokenFile(tmpRoot, token);
            const logFile = path.join(backupDir, 'backup.log');
            let hits = 0;

            await withServer((req, res) => {
                hits += 1;
                tc.respond(req, res);
            }, async ({ url }) => {
                const result = await runCommand(SCRIPT_PATH, [], {
                    env: {
                        ...process.env,
                        ALLOW_HTTP: '1',
                        BACKUP_URL: url,
                        BACKUP_TOKEN_FILE: tokenFile,
                        BACKUP_DIR: backupDir,
                        BACKUP_LOG_FILE: logFile,
                        BACKUP_KEEP_COUNT: '1',
                        BACKUP_MIN_KEEP: '1',
                        BACKUP_MAX_RETRIES: '3',
                        BACKUP_RETRY_DELAY: '0'
                    }
                });

                assert.notEqual(result.code, 0, `[${tc.name}] 应非零退出`);
                assert.equal(hits, tc.expectedHits, `[${tc.name}] 请求次数不符`);
                assert.deepEqual(listBackupZips(backupDir), [existingName], `[${tc.name}] 历史备份集合被修改`);
                assert.equal(
                    Buffer.compare(fs.readFileSync(existingPath), existingBytes),
                    0,
                    `[${tc.name}] 历史备份字节被改动`
                );
                assert.equal(fs.readlinkSync(latestPath), existingName, `[${tc.name}] latest.zip 不应变更`);
                assert.deepEqual(listTempArtifacts(backupDir), [], `[${tc.name}] 存在临时文件或锁残留`);

                const logText = fs.readFileSync(logFile, 'utf8');
                assert.match(logText, tc.logPattern, `[${tc.name}] 日志未记录预期错误`);
                assert.equal(logText.includes(token), false, `[${tc.name}] 日志泄露令牌`);
                assert.equal(result.stderr.includes(token), false, `[${tc.name}] stderr 泄露令牌`);
            });
        });
    }
});

test('历史备份保留策略：按 KEEP_COUNT 准确清理最旧备份并严格遵守 MIN_KEEP 保底', async () => {
    const { archive } = await createSampleArchive();
    const token = 'navnbk_RetentionToken_xyz987654321';

    // 场景 A：KEEP_COUNT=3, MIN_KEEP=2，预置 5 份旧备份 -> 成功后保留最新 3 份（新备份 + 0105 + 0104）
    await withTempDir(async tmpRoot => {
        const backupDir = path.join(tmpRoot, 'backups-a');
        fs.mkdirSync(backupDir, { recursive: true });
        const seeded = [
            'notes-backup-20260101-000000Z.zip',
            'notes-backup-20260102-000000Z.zip',
            'notes-backup-20260103-000000Z.zip',
            'notes-backup-20260104-000000Z.zip',
            'notes-backup-20260105-000000Z.zip'
        ];
        for (const name of seeded) {
            fs.writeFileSync(path.join(backupDir, name), Buffer.from(archive.bytes));
        }

        const tokenFile = writeTokenFile(tmpRoot, token);
        await withServer((req, res) => sendArchiveResponse(res, archive), async ({ url }) => {
            const result = await runCommand(SCRIPT_PATH, [], {
                env: {
                    ...process.env,
                    ALLOW_HTTP: '1',
                    BACKUP_URL: url,
                    BACKUP_TOKEN_FILE: tokenFile,
                    BACKUP_DIR: backupDir,
                    BACKUP_KEEP_COUNT: '3',
                    BACKUP_MIN_KEEP: '2',
                    BACKUP_RETENTION_DAYS: '0'
                }
            });

            assert.equal(result.code, 0, `场景 A 应成功，stderr=${result.stderr}`);
            const remaining = listBackupZips(backupDir);
            assert.equal(remaining.length, 3);
            assert.equal(remaining.includes('notes-backup-20260101-000000Z.zip'), false);
            assert.equal(remaining.includes('notes-backup-20260102-000000Z.zip'), false);
            assert.equal(remaining.includes('notes-backup-20260103-000000Z.zip'), false);
            assert.equal(remaining.includes('notes-backup-20260104-000000Z.zip'), true);
            assert.equal(remaining.includes('notes-backup-20260105-000000Z.zip'), true);
            assert.equal(fs.readlinkSync(path.join(backupDir, 'latest.zip')), remaining[2]);
        });
    });

    // 场景 B：KEEP_COUNT=1, MIN_KEEP=3，预置 4 份旧备份 -> 成功后按 MIN_KEEP 保底保留最新 3 份
    await withTempDir(async tmpRoot => {
        const backupDir = path.join(tmpRoot, 'backups-b');
        fs.mkdirSync(backupDir, { recursive: true });
        const seeded = [
            'notes-backup-20260201-000000Z.zip',
            'notes-backup-20260202-000000Z.zip',
            'notes-backup-20260203-000000Z.zip',
            'notes-backup-20260204-000000Z.zip'
        ];
        for (const name of seeded) {
            fs.writeFileSync(path.join(backupDir, name), Buffer.from(archive.bytes));
        }

        const tokenFile = writeTokenFile(tmpRoot, token);
        await withServer((req, res) => sendArchiveResponse(res, archive), async ({ url }) => {
            const result = await runCommand(SCRIPT_PATH, [], {
                env: {
                    ...process.env,
                    ALLOW_HTTP: '1',
                    BACKUP_URL: url,
                    BACKUP_TOKEN_FILE: tokenFile,
                    BACKUP_DIR: backupDir,
                    BACKUP_KEEP_COUNT: '1',
                    BACKUP_MIN_KEEP: '3',
                    BACKUP_RETENTION_DAYS: '0'
                }
            });

            assert.equal(result.code, 0, `场景 B 应成功，stderr=${result.stderr}`);
            const remaining = listBackupZips(backupDir);
            assert.equal(remaining.length, 3);
            assert.equal(remaining.includes('notes-backup-20260201-000000Z.zip'), false);
            assert.equal(remaining.includes('notes-backup-20260202-000000Z.zip'), false);
            assert.equal(remaining.includes('notes-backup-20260203-000000Z.zip'), true);
            assert.equal(remaining.includes('notes-backup-20260204-000000Z.zip'), true);
        });
    });
});

test('默认 ALLOW_HTTP=0 时拒绝非 HTTPS 地址且不发起网络请求', async () => {
    await withTempDir(async tmpRoot => {
        const backupDir = path.join(tmpRoot, 'backups');
        const tokenFile = writeTokenFile(tmpRoot, 'navnbk_HttpsOnlyCheck_123456');
        let hits = 0;

        await withServer((req, res) => {
            hits += 1;
            res.writeHead(200);
            res.end();
        }, async ({ url }) => {
            const result = await runCommand(SCRIPT_PATH, [], {
                env: {
                    ...process.env,
                    ALLOW_HTTP: '0',
                    BACKUP_URL: url,
                    BACKUP_TOKEN_FILE: tokenFile,
                    BACKUP_DIR: backupDir
                }
            });

            assert.notEqual(result.code, 0);
            assert.equal(hits, 0);
            assert.match(result.stderr, /必须以 https:\/\/ 开头/);
        });
    });
});
