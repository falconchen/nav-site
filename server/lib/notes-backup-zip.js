/**
 * 记事本全量备份归档生成器
 *
 * 负责将记事本快照整理为跨平台安全路径的 STORE ZIP：
 * - 根目录 manifest.json + notes/（含空文件夹条目、归档/未归档原始正文）
 * - 统一的名称清洗（NFC、非法/双向控制符过滤、Windows 保留名、码点+UTF-8 字节截断）
 * - 大小写不敏感防冲突与路径纵深断言
 * - 整包一次原生 SHA-256 计算
 */

import { assertSafeZipPath, createStoreZip } from './zip-store.js';

export { assertSafeZipPath };

const SCHEMA_VERSION = 1;
const FALLBACK_NOTE_NAME = '无标题';
const FALLBACK_FOLDER_NAME = '未命名文件夹';
const MAX_SEGMENT_CODE_POINTS = 80;
const MAX_SEGMENT_UTF8_BYTES = 180;

// 替换路径分隔符、文件系统非法字符、ASCII 控制符及 Unicode 双向排版控制符
const UNSAFE_CHARS_PATTERN = /[<>:"/\\|?*\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g;
// Windows 保留设备名（不区分大小写，含带扩展名形式如 CON.txt）
const WINDOWS_RESERVED_PATTERN = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

const textEncoder = new TextEncoder();

/**
 * 按 Unicode 码点边界截断，同时满足最大码点数与最大 UTF-8 字节长度，不截断多字节字符或代理对
 */
function truncateByCodePointsAndUtf8Bytes(str, maxCodePoints, maxBytes) {
    let result = '';
    let codePoints = 0;
    let bytes = 0;

    for (const ch of str) {
        if (codePoints >= maxCodePoints) break;
        const cp = ch.codePointAt(0);
        const charBytes = cp <= 0x7F ? 1 : cp <= 0x7FF ? 2 : cp <= 0xFFFF ? 3 : 4;
        if (bytes + charBytes > maxBytes) break;
        result += ch;
        codePoints += 1;
        bytes += charBytes;
    }

    return result;
}

/**
 * 清洗单段路径名（同时用于文件夹名与笔记标题）
 *
 * @param {string} raw
 * @param {string} [fallback='无标题']
 * @returns {string}
 */
export function sanitizeSegment(raw, fallback = FALLBACK_NOTE_NAME) {
    const safeFallback = typeof fallback === 'string' && fallback.length > 0
        ? fallback
        : FALLBACK_NOTE_NAME;

    // a) Unicode NFC 规范化
    let name = String(raw ?? '').normalize('NFC');
    // b) 替换非法字符与控制符为 _，并将连续空白折叠为单个空格
    name = name.replace(UNSAFE_CHARS_PATTERN, '_').replace(/\s+/g, ' ');
    // c) 去除首尾点号与空白；为空或 . / .. 则回退
    name = name.replace(/^[.\s]+|[.\s]+$/g, '');
    if (!name || name === '.' || name === '..') {
        name = safeFallback;
    }
    // d) Windows 保留名加 _ 前缀
    if (WINDOWS_RESERVED_PATTERN.test(name)) {
        name = `_${name}`;
    }
    // e) 按码点边界截断（≤80 码点且 ≤180 UTF-8 字节），再清理尾部点号与空白
    name = truncateByCodePointsAndUtf8Bytes(name, MAX_SEGMENT_CODE_POINTS, MAX_SEGMENT_UTF8_BYTES);
    name = name.replace(/^[.\s]+|[.\s]+$/g, '');
    if (!name || name === '.' || name === '..') {
        name = safeFallback;
    }
    if (WINDOWS_RESERVED_PATTERN.test(name)) {
        name = `_${name}`;
    }

    return name;
}

function compareAscii(a, b) {
    if (a < b) return -1;
    if (a > b) return 1;
    return 0;
}

function compareByCreatedAtAndId(a, b) {
    return compareAscii(String(a?.createdAt || ''), String(b?.createdAt || ''))
        || compareAscii(String(a?.id || ''), String(b?.id || ''));
}

function toValidDate(value, fallback) {
    if (value instanceof Date && !Number.isNaN(value.getTime())) return value;
    if (typeof value === 'string' || typeof value === 'number') {
        const parsed = new Date(value);
        if (!Number.isNaN(parsed.getTime())) return parsed;
    }
    return fallback;
}

function formatBackupFilename(date) {
    const pad = (n) => String(n).padStart(2, '0');
    const y = date.getUTCFullYear();
    const m = pad(date.getUTCMonth() + 1);
    const d = pad(date.getUTCDate());
    const hh = pad(date.getUTCHours());
    const mm = pad(date.getUTCMinutes());
    const ss = pad(date.getUTCSeconds());
    return `notes-backup-${y}${m}${d}-${hh}${mm}${ss}Z.zip`;
}

function bytesToHex(bytes) {
    let hex = '';
    for (let i = 0; i < bytes.length; i++) {
        hex += bytes[i].toString(16).padStart(2, '0');
    }
    return hex;
}

/**
 * 构建记事本全量备份 ZIP 归档、manifest 与 SHA-256 摘要
 *
 * @param {{ notes?: Array<Object>, folders?: Array<Object>, exportedAt?: Date | string | number }} [options]
 * @returns {Promise<{ bytes: Uint8Array, sha256: string, manifest: Object, filename: string, notesCount: number, foldersCount: number }>}
 */
export async function buildNotesBackupArchive({
    notes = [],
    folders = [],
    exportedAt = new Date()
} = {}) {
    const exportDate = toValidDate(exportedAt, new Date());
    const exportedAtIso = exportDate.toISOString();

    // 确定性排序：不修改调用方入参数组
    const sortedFolders = [...folders].sort(compareByCreatedAtAndId);
    const sortedNotes = [...notes].sort(compareByCreatedAtAndId);

    // notes/ 根下共享同一套小写去重集合，防止文件夹名（如 foo.md/）与未归档文件名（foo.md）冲突
    const usedRootNames = new Set();
    const folderMap = new Map();
    const archiveEntries = [
        { name: 'notes/', isDirectory: true, date: exportDate }
    ];

    const manifestFolders = [];

    for (const folder of sortedFolders) {
        const baseName = sanitizeSegment(folder?.name, FALLBACK_FOLDER_NAME);
        let segment = baseName;
        let suffix = 2;
        while (usedRootNames.has(segment.toLowerCase())) {
            segment = `${baseName} (${suffix++})`;
        }
        usedRootNames.add(segment.toLowerCase());

        const path = `notes/${segment}/`;
        assertSafeZipPath(path);

        const manifestEntry = {
            id: folder?.id ?? null,
            name: typeof folder?.name === 'string' ? folder.name : '',
            createdAt: folder?.createdAt ?? null,
            path,
            noteCount: 0
        };
        manifestFolders.push(manifestEntry);

        if (folder?.id !== undefined && folder?.id !== null) {
            folderMap.set(folder.id, {
                folder,
                path,
                usedNames: new Set(),
                manifestEntry
            });
        }

        // 即使文件夹内有 0 条笔记，也显式写入空目录条目
        archiveEntries.push({
            name: path,
            isDirectory: true,
            date: toValidDate(folder?.createdAt, exportDate)
        });
    }

    const manifestNotes = [];
    let unfiledNotes = 0;
    let publicNotes = 0;

    for (const note of sortedNotes) {
        const folderInfo = note?.folderId ? folderMap.get(note.folderId) : null;
        const syntax = note?.syntax === 'markdown' ? 'markdown' : (note?.syntax || 'plain');
        const ext = syntax === 'markdown' ? '.md' : '.txt';
        const stem = sanitizeSegment(note?.title, FALLBACK_NOTE_NAME);

        const usedSet = folderInfo ? folderInfo.usedNames : usedRootNames;
        let fileName = `${stem}${ext}`;
        let suffix = 2;
        while (usedSet.has(fileName.toLowerCase())) {
            fileName = `${stem} (${suffix++})${ext}`;
        }
        usedSet.add(fileName.toLowerCase());

        const path = folderInfo ? `${folderInfo.path}${fileName}` : `notes/${fileName}`;
        assertSafeZipPath(path);

        if (folderInfo) {
            folderInfo.manifestEntry.noteCount += 1;
        } else {
            unfiledNotes += 1;
        }

        const isPublic = Boolean(note?.publicId);
        if (isPublic) {
            publicNotes += 1;
        }

        const contentText = typeof note?.content === 'string'
            ? note.content
            : String(note?.content ?? '');
        const contentBytes = textEncoder.encode(contentText);

        archiveEntries.push({
            name: path,
            data: contentBytes,
            isDirectory: false,
            date: toValidDate(note?.updatedAt, exportDate)
        });

        manifestNotes.push({
            id: note?.id ?? null,
            title: typeof note?.title === 'string' ? note.title : '',
            folderId: note?.folderId ?? null,
            folderName: folderInfo ? folderInfo.manifestEntry.name : null,
            syntax,
            createdAt: note?.createdAt ?? null,
            updatedAt: note?.updatedAt ?? null,
            isPublic,
            publicId: note?.publicId || null,
            length: typeof note?.length === 'number' ? note.length : contentText.length,
            path
        });
    }

    const totalNotes = manifestNotes.length;
    const totalFolders = manifestFolders.length;
    const manifest = {
        schemaVersion: SCHEMA_VERSION,
        exportedAt: exportedAtIso,
        stats: {
            totalNotes,
            totalFolders,
            unfiledNotes,
            publicNotes,
            privateNotes: totalNotes - publicNotes
        },
        folders: manifestFolders,
        notes: manifestNotes
    };

    const manifestBytes = textEncoder.encode(`${JSON.stringify(manifest, null, 2)}\n`);
    const entries = [
        { name: 'manifest.json', data: manifestBytes, isDirectory: false, date: exportDate },
        ...archiveEntries
    ];

    const bytes = createStoreZip(entries);
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    const sha256 = bytesToHex(new Uint8Array(digest));
    const filename = formatBackupFilename(exportDate);

    return {
        bytes,
        sha256,
        manifest,
        filename,
        notesCount: totalNotes,
        foldersCount: totalFolders
    };
}
