/**
 * 轻量零依赖标准 ZIP32 STORE（无压缩）打包器
 *
 * 面向 Cloudflare Workers Free 套餐（10ms CPU 上限）设计：
 * - 压缩方法固定为 0（STORE），无 DEFLATE CPU 开销
 * - slice-by-4 查表法计算标准 IEEE 802.3 CRC-32
 * - 统一置位 General Purpose Bit Flag bit 11（0x0800），声明 UTF-8 文件名
 * - 预计算总字节数，一次性分配单个 Uint8Array 顺序写入，减少内存拷贝
 */

const LOCAL_FILE_HEADER_SIG = 0x04034b50;
const CENTRAL_DIR_HEADER_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;

const VERSION_MADE_BY = 0x0314; // UNIX (0x03) + ZIP 2.0 (20)
const VERSION_NEEDED = 20;
const FLAG_UTF8 = 0x0800;
const METHOD_STORE = 0;

// 外部属性：高 16 位 UNIX 权限，低 16 位 DOS 属性（目录置 0x10）
const EXT_ATTR_DIR = ((0o040755 << 16) | 0x10) >>> 0;
const EXT_ATTR_FILE = (0o100644 << 16) >>> 0;

const LOCAL_HEADER_FIXED_SIZE = 30;
const CENTRAL_HEADER_FIXED_SIZE = 46;
const EOCD_SIZE = 22;

const MAX_ZIP32_ENTRIES = 0xFFFF;
const MAX_ZIP32_NAME_BYTES = 0xFFFF;
const MAX_ZIP32_SIZE = 0xFFFFFFFF;

const EMPTY_BYTES = new Uint8Array(0);
const textEncoder = new TextEncoder();

// 预生成 slice-by-4 CRC-32 查找表（IEEE 802.3 反转多项式 0xEDB88320）
const [CRC_T0, CRC_T1, CRC_T2, CRC_T3] = (() => {
    const t0 = new Uint32Array(256);
    const t1 = new Uint32Array(256);
    const t2 = new Uint32Array(256);
    const t3 = new Uint32Array(256);

    for (let i = 0; i < 256; i++) {
        let c = i;
        for (let k = 0; k < 8; k++) {
            c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
        }
        t0[i] = c >>> 0;
    }

    for (let i = 0; i < 256; i++) {
        const c1 = (t0[t0[i] & 0xFF] ^ (t0[i] >>> 8)) >>> 0;
        const c2 = (t0[c1 & 0xFF] ^ (c1 >>> 8)) >>> 0;
        const c3 = (t0[c2 & 0xFF] ^ (c2 >>> 8)) >>> 0;
        t1[i] = c1;
        t2[i] = c2;
        t3[i] = c3;
    }

    return [t0, t1, t2, t3];
})();

function toUint8Array(input) {
    if (input === undefined || input === null) return EMPTY_BYTES;
    if (input instanceof Uint8Array) return input;
    if (ArrayBuffer.isView(input)) {
        return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    }
    if (input instanceof ArrayBuffer) {
        return new Uint8Array(input);
    }
    throw new TypeError('ZIP 条目数据必须是 Uint8Array 或 ArrayBuffer');
}

/**
 * 使用 slice-by-4 查表法计算标准 IEEE 802.3 CRC-32（返回无符号 32 位整数）
 *
 * @param {Uint8Array} bytes
 * @returns {number}
 */
export function crc32(bytes) {
    const buf = toUint8Array(bytes);
    const len = buf.length;
    let crc = 0xFFFFFFFF;
    let i = 0;

    // 每次处理 4 字节，降低循环开销
    const limit = len - 3;
    while (i < limit) {
        const b0 = buf[i];
        const b1 = buf[i + 1];
        const b2 = buf[i + 2];
        const b3 = buf[i + 3];
        crc = (
            CRC_T3[(crc ^ b0) & 0xFF]
            ^ CRC_T2[((crc >>> 8) ^ b1) & 0xFF]
            ^ CRC_T1[((crc >>> 16) ^ b2) & 0xFF]
            ^ CRC_T0[((crc >>> 24) ^ b3) & 0xFF]
        ) >>> 0;
        i += 4;
    }

    while (i < len) {
        crc = (CRC_T0[(crc ^ buf[i++]) & 0xFF] ^ (crc >>> 8)) >>> 0;
    }

    return (crc ^ 0xFFFFFFFF) >>> 0;
}

/**
 * 严格断言 ZIP 内部路径安全，防止绝对路径与路径穿越
 *
 * 规则：非空字符串、不以 / 或 \ 开头、不含 \、不含 NUL (\0)、
 * 不含 . 或 .. 路径段、不含连续 //（目录允许且仅允许末尾单个 /）。
 *
 * @param {string} path
 */
export function assertSafeZipPath(path) {
    if (typeof path !== 'string' || path.length === 0) {
        throw new Error('ZIP 路径必须是非空字符串');
    }
    if (path.includes('\0')) {
        throw new Error('ZIP 路径不能包含 NUL 字符');
    }
    if (path.includes('\\')) {
        throw new Error('ZIP 路径不能包含反斜杠');
    }
    if (path.startsWith('/')) {
        throw new Error('ZIP 路径不能以 / 开头');
    }
    if (path.includes('//')) {
        throw new Error('ZIP 路径不能包含连续斜杠');
    }

    const trimmed = path.endsWith('/') ? path.slice(0, -1) : path;
    if (trimmed.length === 0) {
        throw new Error('ZIP 路径不能为空');
    }

    const segments = trimmed.split('/');
    for (const seg of segments) {
        if (seg === '' || seg === '.' || seg === '..') {
            throw new Error(`ZIP 路径包含非法段: ${path}`);
        }
    }
}

/**
 * 将 Date 转为 DOS 时间与日期字段（按 UTC 编码，年份夹在 1980–2107）
 *
 * @param {Date} [date]
 * @returns {{ dosTime: number, dosDate: number }}
 */
function encodeDosDateTime(date) {
    const valid = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
    const year = valid.getUTCFullYear();

    if (year < 1980) {
        return {
            dosTime: 0,
            dosDate: (1 << 5) | 1 // 1980-01-01
        };
    }
    if (year > 2107) {
        return {
            dosTime: (23 << 11) | (59 << 5) | 29, // 23:59:58
            dosDate: ((2107 - 1980) << 9) | (12 << 5) | 31 // 2107-12-31
        };
    }

    const month = valid.getUTCMonth() + 1;
    const day = valid.getUTCDate();
    const hours = valid.getUTCHours();
    const minutes = valid.getUTCMinutes();
    const seconds = valid.getUTCSeconds();

    const dosTime = ((hours & 0x1F) << 11) | ((minutes & 0x3F) << 5) | ((seconds >> 1) & 0x1F);
    const dosDate = (((year - 1980) & 0x7F) << 9) | ((month & 0x0F) << 5) | (day & 0x1F);
    return { dosTime, dosDate };
}

/**
 * 将条目列表打包为标准 ZIP32 STORE 字节流
 *
 * @param {Array<{ name: string, data?: Uint8Array, isDirectory?: boolean, date?: Date }>} entries
 * @returns {Uint8Array}
 */
export function createStoreZip(entries) {
    if (!Array.isArray(entries)) {
        throw new TypeError('entries 必须是数组');
    }
    if (entries.length > MAX_ZIP32_ENTRIES) {
        throw new RangeError(`ZIP32 条目数量超过上限 (${MAX_ZIP32_ENTRIES})`);
    }

    const prepared = new Array(entries.length);
    let localSectionSize = 0;
    let centralDirSize = 0;

    for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        if (!entry || typeof entry !== 'object') {
            throw new TypeError(`ZIP 第 ${i} 个条目格式无效`);
        }

        assertSafeZipPath(entry.name);

        const isDirectory = entry.isDirectory ?? entry.name.endsWith('/');
        if (!isDirectory && entry.name.endsWith('/')) {
            throw new Error(`普通文件 ZIP 路径不能以 / 结尾: ${entry.name}`);
        }

        const normalizedName = isDirectory && !entry.name.endsWith('/')
            ? `${entry.name}/`
            : entry.name;
        if (normalizedName !== entry.name) {
            assertSafeZipPath(normalizedName);
        }

        const nameBytes = textEncoder.encode(normalizedName);
        if (nameBytes.length > MAX_ZIP32_NAME_BYTES) {
            throw new RangeError(`ZIP 文件名超过长度上限: ${normalizedName}`);
        }

        const data = isDirectory ? EMPTY_BYTES : toUint8Array(entry.data);
        const checksum = data.length === 0 ? 0 : crc32(data);
        const { dosTime, dosDate } = encodeDosDateTime(entry.date);

        prepared[i] = {
            nameBytes,
            data,
            isDirectory,
            checksum,
            dosTime,
            dosDate,
            localOffset: localSectionSize
        };

        localSectionSize += LOCAL_HEADER_FIXED_SIZE + nameBytes.length + data.length;
        centralDirSize += CENTRAL_HEADER_FIXED_SIZE + nameBytes.length;
    }

    const totalSize = localSectionSize + centralDirSize + EOCD_SIZE;
    if (totalSize > MAX_ZIP32_SIZE) {
        throw new RangeError('ZIP32 归档体积超过 4GB 上限');
    }

    const out = new Uint8Array(totalSize);
    const view = new DataView(out.buffer);
    let offset = 0;

    // 1. 顺序写入全部 Local File Header 与文件原始字节
    for (let i = 0; i < prepared.length; i++) {
        const item = prepared[i];
        const nameLen = item.nameBytes.length;
        const dataLen = item.data.length;

        view.setUint32(offset, LOCAL_FILE_HEADER_SIG, true);
        view.setUint16(offset + 4, VERSION_NEEDED, true);
        view.setUint16(offset + 6, FLAG_UTF8, true);
        view.setUint16(offset + 8, METHOD_STORE, true);
        view.setUint16(offset + 10, item.dosTime, true);
        view.setUint16(offset + 12, item.dosDate, true);
        view.setUint32(offset + 14, item.checksum, true);
        view.setUint32(offset + 18, dataLen, true);
        view.setUint32(offset + 22, dataLen, true);
        view.setUint16(offset + 26, nameLen, true);
        view.setUint16(offset + 28, 0, true); // extra field length
        offset += LOCAL_HEADER_FIXED_SIZE;

        out.set(item.nameBytes, offset);
        offset += nameLen;

        if (dataLen > 0) {
            out.set(item.data, offset);
            offset += dataLen;
        }
    }

    const centralDirOffset = offset;

    // 2. 顺序写入全部 Central Directory Header
    for (let i = 0; i < prepared.length; i++) {
        const item = prepared[i];
        const nameLen = item.nameBytes.length;
        const dataLen = item.data.length;

        view.setUint32(offset, CENTRAL_DIR_HEADER_SIG, true);
        view.setUint16(offset + 4, VERSION_MADE_BY, true);
        view.setUint16(offset + 6, VERSION_NEEDED, true);
        view.setUint16(offset + 8, FLAG_UTF8, true);
        view.setUint16(offset + 10, METHOD_STORE, true);
        view.setUint16(offset + 12, item.dosTime, true);
        view.setUint16(offset + 14, item.dosDate, true);
        view.setUint32(offset + 16, item.checksum, true);
        view.setUint32(offset + 20, dataLen, true);
        view.setUint32(offset + 24, dataLen, true);
        view.setUint16(offset + 28, nameLen, true);
        view.setUint16(offset + 30, 0, true); // extra field length
        view.setUint16(offset + 32, 0, true); // file comment length
        view.setUint16(offset + 34, 0, true); // disk number start
        view.setUint16(offset + 36, 0, true); // internal file attributes
        view.setUint32(offset + 38, item.isDirectory ? EXT_ATTR_DIR : EXT_ATTR_FILE, true);
        view.setUint32(offset + 42, item.localOffset, true);
        offset += CENTRAL_HEADER_FIXED_SIZE;

        out.set(item.nameBytes, offset);
        offset += nameLen;
    }

    // 3. 写入 End of Central Directory (EOCD)
    view.setUint32(offset, EOCD_SIG, true);
    view.setUint16(offset + 4, 0, true); // number of this disk
    view.setUint16(offset + 6, 0, true); // disk where central directory starts
    view.setUint16(offset + 8, prepared.length, true);
    view.setUint16(offset + 10, prepared.length, true);
    view.setUint32(offset + 12, centralDirSize, true);
    view.setUint32(offset + 16, centralDirOffset, true);
    view.setUint16(offset + 20, 0, true); // comment length

    return out;
}
