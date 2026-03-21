/**
 * @bksystems/structured-tree-log — Winston-style levels, structured console + optional file output.
 *
 * Each log record:
 *  1. Header: `[time] [service] [LEVEL] message`
 *  2. JSON: `{ traceId, context }` — hierarchical `traceId` (`parent/child/…` per `child()`)
 *  3. History tree: `* … › …`, optional `└ result → …`, optional sub-step blocks (`subStep` in context)
 *  4. File (optional): same text as console; see `options.file` on `createLogger`
 *
 * Details: pipeline vs item alignment, `lineMessage` vs `context.result`, rotation — see README.md.
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// ——— Constants ———

export const LEVELS = {
    error: 0,
    warn: 1,
    info: 2,
    http: 3,
    verbose: 4,
    debug: 5,
    silly: 6,
};

export type StructuredTreeLogLevel = keyof typeof LEVELS;

export type StructuredTreeLogFileOptions = {
    dirname: string;
    filename?: string;
    maxSize?: string | number;
    maxsize?: string | number;
    maxFiles?: string | number | null | boolean;
};

export type CreateLoggerOptions = {
    service?: string;
    minLevel?: StructuredTreeLogLevel;
    traceId?: string;
    baseContext?: Record<string, unknown>;
    history?: Array<Record<string, unknown>>;
    file?: StructuredTreeLogFileOptions;
};

const LEVEL_BY_RANK = Object.fromEntries(
    Object.entries(LEVELS).map(([k, v]) => [v, k]),
);

const TRACE_ID_SEGMENT_SEP = '/';
const TREE_DEPTH_STEP = '  ';
const DEFAULT_LOG_FILENAME = '%{SERVICE}%-%DATE%.log';

const TREE_KNOWN_KEYS = new Set([
    'method',
    'action',
    'step',
    'stepOf',
    'itemId',
    'lineMessage',
    'result',
    'subSteps',
]);

const UNLIMITED_MAX_FILES_KEYWORDS = new Set([
    '',
    'unlimited',
    'none',
    'nocap',
    'infinity',
]);

/** @type {Map<string, { writeRecord: (block: string) => void }>} */
const fileWriterCache = new Map();

// ——— Small utilities ———

function isPlainObject(v) {
    return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function levelRank(name) {
    const n = String(name).toLowerCase();
    return LEVELS[n] ?? LEVELS.info;
}

function sinkFor(level) {
    if (level === 'error') {
        return console.error;
    }
    if (level === 'warn') {
        return console.warn;
    }
    return console.log;
}

function normalizeContext(context) {
    if (context === undefined) {
        return {};
    }
    if (isPlainObject(context)) {
        return { ...context };
    }
    return { value: context };
}

function sanitizeFilenameSegment(s) {
    return String(s).replaceAll(/[^a-zA-Z0-9._-]+/g, '_');
}

// ——— File transport ———

/**
 * @param {string | number | null | undefined} raw
 * @returns {number | null}
 */
function parseMaxSizeBytes(raw) {
    if (raw === undefined || raw === null) {
        return null;
    }
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
        return Math.floor(raw);
    }
    if (typeof raw !== 'string') {
        return null;
    }
    const m = /^(\d+(?:\.\d+)?)\s*([kmg]?)$/i.exec(raw.trim());
    if (!m) {
        return null;
    }
    let n = Number.parseFloat(m[1]);
    const unit = m[2].toLowerCase();
    let mult = 1;
    if (unit === 'k') {
        mult = 1024;
    } else if (unit === 'm') {
        mult = 1024 ** 2;
    } else if (unit === 'g') {
        mult = 1024 ** 3;
    }
    return Math.max(1, Math.floor(n * mult));
}

/**
 * @param {string} template
 * @param {string} service
 * @param {Date} [now]
 */
function resolveLogFilename(template, service, now = new Date()) {
    const ymd = now.toISOString().slice(0, 10);
    return template
        .replaceAll(/%\{SERVICE\}%/gi, sanitizeFilenameSegment(service))
        .replaceAll(/%\{DATE\}%/gi, ymd)
        .replaceAll(/%DATE%/gi, ymd);
}

/**
 * Basename of the **current** log segment: template resolves to `stem.ext`, active file is `stem.000.ext`.
 * @param {string} template
 * @param {string} service
 * @param {Date} [now]
 */
function resolveActiveLogBasename(template, service, now = new Date()) {
    const basename = resolveLogFilename(template, service, now);
    const { name, ext } = path.parse(basename);
    return ext ? `${name}.000${ext}` : `${name}.000`;
}

/**
 * @param {unknown} raw
 * @returns {number | null} positive cap, or `null` = unlimited rotated files
 */
function parseMaxFilesCap(raw) {
    if (raw === undefined) {
        return 5;
    }
    if (raw === null || raw === false || raw === Infinity) {
        return null;
    }
    if (typeof raw === 'string') {
        const s = raw.trim().toLowerCase();
        if (UNLIMITED_MAX_FILES_KEYWORDS.has(s)) {
            return null;
        }
        const n = Number.parseInt(s, 10);
        if (!Number.isFinite(n)) {
            return 5;
        }
        return n <= 0 ? null : n;
    }
    if (typeof raw === 'number') {
        if (!Number.isFinite(raw)) {
            return 5;
        }
        const n = Math.trunc(raw);
        return n <= 0 ? null : n;
    }
    return 5;
}

/**
 * @param {string} filePath Active segment path (e.g. `…/name-2026-03-21.000.log` or legacy `…/name.log`).
 * @returns {{ dir: string, stem: string, ext: string }} `stem` is the base without the numeric segment (…/stem.NNN.ext).
 */
function parseActiveLogParts(filePath) {
    const dir = path.dirname(filePath);
    const { name, ext } = path.parse(filePath);
    const m = /^(.+)\.(\d+)$/.exec(name);
    if (m) {
        return { dir, stem: m[1], ext };
    }
    return { dir, stem: name, ext };
}

/**
 * Rotation index segment: 000–999 (3 digits), then 1000, 2344, … (no extra padding).
 * @param {number} i Segment index (`0` = current file, `1+` = older segments).
 */
function formatRotationIndex(i) {
    if (i < 1000) {
        return String(i).padStart(3, '0');
    }
    return String(i);
}

/**
 * @param {string} entry Directory entry (file name only)
 * @param {string} stem `path.parse(filePath).name`
 * @param {string} ext `path.parse(filePath).ext` (e.g. `.log`, may be empty)
 * @returns {number | null}
 */
function parseBackupIndexFromEntry(entry, stem, ext) {
    const prefix = `${stem}.`;
    if (!entry.startsWith(prefix)) {
        return null;
    }
    let mid;
    if (ext) {
        if (!entry.endsWith(ext)) {
            return null;
        }
        mid = entry.slice(prefix.length, entry.length - ext.length);
    } else {
        mid = entry.slice(prefix.length);
    }
    if (!/^\d+$/.test(mid)) {
        return null;
    }
    return Number.parseInt(mid, 10);
}

/** Segment path: `stem.000.log` (current), `stem.001.log`, `stem.2344.log`, … */
function rotationBackupPath(dir, stem, ext, index) {
    const seg = formatRotationIndex(index);
    const name = ext ? `${stem}.${seg}${ext}` : `${stem}.${seg}`;
    return path.join(dir, name);
}

/** Largest archive index `>= 1` (excludes current `stem.000.ext`). */
function maxArchiveIndex(dir, stem, ext) {
    let maxI = 0;
    try {
        for (const entry of fs.readdirSync(dir)) {
            const idx = parseBackupIndexFromEntry(entry, stem, ext);
            if (idx != null && idx >= 1) {
                maxI = Math.max(maxI, idx);
            }
        }
    } catch {
        /* unreadable dir */
    }
    return maxI;
}

/** `stem.i.ext` → `stem.(i+1).ext` for i from `startDown` down to 1. */
function shiftRotationBackups(dir, stem, ext, startDown) {
    for (let i = startDown; i >= 1; i--) {
        const from = rotationBackupPath(dir, stem, ext, i);
        const to = rotationBackupPath(dir, stem, ext, i + 1);
        if (fs.existsSync(from)) {
            fs.renameSync(from, to);
        }
    }
}

/** After shifting archives, move the full current path → `stem.001.ext`. */
function renameRotatedSegmentTo001(filePath, dir, stem, ext) {
    const first = rotationBackupPath(dir, stem, ext, 1);
    if (fs.existsSync(filePath)) {
        fs.renameSync(filePath, first);
    }
}

function rotateLogFileUnlimited(filePath) {
    const { dir, stem, ext } = parseActiveLogParts(filePath);
    const maxB = maxArchiveIndex(dir, stem, ext);
    shiftRotationBackups(dir, stem, ext, maxB);
    renameRotatedSegmentTo001(filePath, dir, stem, ext);
}

/**
 * @param {number | null} maxFilesCap `null` = unlimited
 */
function rotateLogFile(filePath, maxFilesCap) {
    if (maxFilesCap == null) {
        rotateLogFileUnlimited(filePath);
        return;
    }
    const { dir, stem, ext } = parseActiveLogParts(filePath);
    const n = Math.max(1, maxFilesCap);
    const highest = rotationBackupPath(dir, stem, ext, n);
    if (fs.existsSync(highest)) {
        fs.unlinkSync(highest);
    }
    shiftRotationBackups(dir, stem, ext, n - 1);
    renameRotatedSegmentTo001(filePath, dir, stem, ext);
}

/**
 * @param {{
 *   dirname: string,
 *   filename?: string,
 *   maxSize?: string | number,
 *   maxsize?: string | number,
 *   maxFiles?: string | number | null | boolean,
 * }} fileOpts
 * @param {string} service
 */
function createFileRecordWriter(fileOpts, service) {
    const dirname = path.resolve(fileOpts.dirname);
    const filenameTemplate = fileOpts.filename ?? DEFAULT_LOG_FILENAME;
    const maxSizeBytes =
        parseMaxSizeBytes(fileOpts.maxSize ?? fileOpts.maxsize) ?? null;
    const maxFilesCap = parseMaxFilesCap(fileOpts.maxFiles);

    return {
        writeRecord(block) {
            fs.mkdirSync(dirname, { recursive: true });
            const basename = resolveActiveLogBasename(filenameTemplate, service);
            const filePath = path.join(dirname, basename);
            const data = Buffer.from(`${block}\n`, 'utf8');

            if (maxSizeBytes != null && fs.existsSync(filePath)) {
                try {
                    const st = fs.statSync(filePath);
                    if (st.size + data.length > maxSizeBytes) {
                        rotateLogFile(filePath, maxFilesCap);
                    }
                } catch {
                    /* stat failed */
                }
            }
            fs.appendFileSync(filePath, data);
        },
    };
}

function fileWriterCacheKey(fileOpts, service) {
    const dir = path.resolve(fileOpts.dirname);
    const maxSz = fileOpts.maxSize ?? fileOpts.maxsize ?? '';
    const maxF = fileOpts.maxFiles ?? '';
    return [dir, fileOpts.filename ?? '', service, String(maxSz), String(maxF)].join(
        '\0',
    );
}

/**
 * @param {object | null | undefined} fileOpts
 * @param {string} service
 */
function getFileRecordWriter(fileOpts, service) {
    if (!isPlainObject(fileOpts) || typeof fileOpts.dirname !== 'string') {
        return null;
    }
    const key = fileWriterCacheKey(fileOpts, service);
    let writer = fileWriterCache.get(key);
    if (!writer) {
        writer = createFileRecordWriter(fileOpts, service);
        fileWriterCache.set(key, writer);
    }
    return writer;
}

// ——— Message / value formatting ———

function formatMessageLine(message) {
    if (message === null || message === undefined) {
        return '';
    }
    if (typeof message === 'object') {
        try {
            return JSON.stringify(message);
        } catch {
            return String(message);
        }
    }
    return String(message);
}

function formatTreeResultValue(value) {
    if (value === undefined) {
        return 'undefined';
    }
    if (value === null) {
        return 'null';
    }
    if (typeof value === 'string') {
        return value;
    }
    if (typeof value === 'object') {
        try {
            return JSON.stringify(value);
        } catch {
            return String(value);
        }
    }
    return String(value);
}

// ——— History tree ———

function formatTreeFrameLabel(rest) {
    if (!isPlainObject(rest) || Object.keys(rest).length === 0) {
        return '(empty)';
    }
    if (Object.keys(rest).length === 1 && Object.hasOwn(rest, 'value')) {
        return `value › ${formatTreeResultValue(rest.value)}`;
    }

    const parts = [];
    if (rest.method) {
        parts.push(String(rest.method));
    }
    if (rest.action) {
        parts.push(String(rest.action));
    }
    if (rest.step != null && rest.stepOf != null) {
        parts.push(`step ${rest.step} of ${rest.stepOf}`);
    }
    if (rest.itemId) {
        parts.push(`item ${rest.itemId}`);
    }

    for (const [k, v] of Object.entries(rest)) {
        if (TREE_KNOWN_KEYS.has(k)) {
            continue;
        }
        parts.push(`${k}: ${formatTreeResultValue(v)}`);
    }

    return parts.length > 0 ? parts.join(' › ') : '(frame)';
}

function isItemBindFrame(frame) {
    return (
        isPlainObject(frame) &&
        String(frame.action) === 'item' &&
        !Object.hasOwn(frame, 'step')
    );
}

function isPipelineSiblingFrame(frame) {
    return (
        isPlainObject(frame) &&
        frame.step != null &&
        frame.stepOf != null &&
        String(frame.action) !== 'batch'
    );
}

function skipChildResultFallbackForTree(frame) {
    return (
        isPipelineSiblingFrame(frame) ||
        (isPlainObject(frame) &&
            (String(frame.action) === 'batch' ||
                String(frame.action) === 'complete'))
    );
}

function treeResultLineForFrame(frame, storedChildResult, lineMsg, isItemBind) {
    if (lineMsg !== '') {
        return lineMsg;
    }
    if (isItemBind && storedChildResult !== undefined) {
        return formatTreeResultValue(storedChildResult);
    }
    if (
        storedChildResult !== undefined &&
        !skipChildResultFallbackForTree(frame)
    ) {
        return formatTreeResultValue(storedChildResult);
    }
    return '';
}

function buildSubStepStarLabel(parentBits, subStepTag) {
    const parts = [];
    if (parentBits.method) {
        parts.push(String(parentBits.method));
    }
    if (parentBits.action) {
        parts.push(String(parentBits.action));
    }
    if (parentBits.step != null && parentBits.stepOf != null) {
        parts.push(`step ${parentBits.step} of ${parentBits.stepOf}`);
    }
    parts.push(`sub ${subStepTag}`);
    return parts.join(' › ');
}

function writeSubStepLines(out, subBasePad, parentBits, subEntries) {
    for (const s of subEntries) {
        if (!isPlainObject(s)) {
            out(`${subBasePad}* ${formatTreeResultValue(s)}`);
            continue;
        }
        const tag =
            s.subStep != null && s.subStep !== '' ? String(s.subStep) : '—';
        const msg =
            s.message != null && s.message !== '' ? String(s.message) : '—';
        out(`${subBasePad}* ${buildSubStepStarLabel(parentBits, tag)}`);
        out(`${subBasePad}${TREE_DEPTH_STEP}└ result → ${msg}`);
    }
}

/**
 * @param {{ depth: number, itemStarDepth?: number }} st
 * @param {(s: string) => void} out
 */
function writeOneHistoryFrame(st, out, raw) {
    const frame = isPlainObject(raw) ? { ...raw } : { value: raw };
    const storedChildResult = Object.hasOwn(frame, 'result')
        ? frame.result
        : undefined;
    const isItemBind = isItemBindFrame(frame);
    delete frame.result;
    delete frame.treeResult;

    let lineMsg = '';
    if (frame.lineMessage) {
        lineMsg = String(frame.lineMessage);
    }
    delete frame.lineMessage;

    const resultLineText = treeResultLineForFrame(
        frame,
        storedChildResult,
        lineMsg,
        isItemBind,
    );
    const hasResultLine = resultLineText !== '';

    const padDepth =
        isPipelineSiblingFrame(frame) && st.itemStarDepth !== undefined
            ? st.itemStarDepth
            : st.depth;
    const pad = TREE_DEPTH_STEP.repeat(padDepth);

    const subEntries = Array.isArray(frame.subSteps)
        ? frame.subSteps.slice()
        : [];
    delete frame.subSteps;

    const parentBits = {
        method: frame.method,
        action: frame.action,
        step: frame.step,
        stepOf: frame.stepOf,
    };

    out(`${pad}* ${formatTreeFrameLabel(frame)}`);
    if (hasResultLine) {
        out(`${pad}${TREE_DEPTH_STEP}└ result → ${resultLineText}`);
        st.depth += 2;
    } else {
        st.depth += 1;
    }
    if (subEntries.length > 0) {
        writeSubStepLines(
            out,
            pad + TREE_DEPTH_STEP.repeat(2),
            parentBits,
            subEntries,
        );
    }
    if (isItemBind) {
        st.itemStarDepth = padDepth;
    }
}

function writeHistoryContext(out, frames) {
    const st = { depth: 0, itemStarDepth: undefined };
    for (const raw of frames) {
        writeOneHistoryFrame(st, out, raw);
    }
}

// ——— Emit side effects on history (mutates leaf frame) ———

function maybeSetLeafLineMessage(history, msg, emitLevelRank) {
    if (!msg || history.length === 0 || emitLevelRank > LEVELS.info) {
        return;
    }
    const last = history.at(-1);
    if (!isPlainObject(last)) {
        return;
    }
    if (last.lineMessage == null || last.lineMessage === '') {
        last.lineMessage = msg;
    }
}

function maybeAppendLeafSubStep(history, callCtx, msg) {
    const id = callCtx.subStep;
    if (id == null || id === '' || history.length === 0) {
        return;
    }
    const last = history.at(-1);
    if (!isPlainObject(last)) {
        return;
    }
    if (!Array.isArray(last.subSteps)) {
        last.subSteps = [];
    }
    last.subSteps.push({ subStep: String(id), message: msg });
}

function historySnapshotForPrint(history) {
    return history.map((f) => ({ ...f }));
}

function buildChildHistFrame(part) {
    if (typeof part === 'string') {
        return {
            frame: { method: 'item', action: 'bind', result: part },
            itemId: part,
        };
    }
    const o = normalizeContext(part);
    const itemId = Object.hasOwn(o, 'itemId') ? o.itemId : undefined;
    return { frame: { ...o }, itemId };
}

// ——— Public factory ———

/** @param [options] See {@link CreateLoggerOptions}. */
export function createLogger(options: CreateLoggerOptions = {}) {
    const service = options.service ?? 'structured-tree-log';
    const fileConfig = isPlainObject(options.file) ? options.file : null;
    const fileWriter = getFileRecordWriter(fileConfig, service);
    const traceId = options.traceId ?? randomUUID();

    let minLevelName: StructuredTreeLogLevel = 'info';
    const rawLevel = String(options.minLevel ?? 'info').toLowerCase();
    if (rawLevel in LEVELS) {
        minLevelName = rawLevel as StructuredTreeLogLevel;
    }
    let minThreshold = levelRank(minLevelName);

    const baseContext = isPlainObject(options.baseContext)
        ? { ...options.baseContext }
        : {};

    const history = Array.isArray(options.history)
        ? options.history.map((f) =>
              isPlainObject(f) ? { ...f } : { value: f },
          )
        : [];

    function emit(level, message, contextArg) {
        const lr = levelRank(level);
        if (lr > minThreshold) {
            return;
        }

        const msg = formatMessageLine(message);
        const callCtx = normalizeContext(contextArg);
        maybeSetLeafLineMessage(history, msg, lr);
        maybeAppendLeafSubStep(history, callCtx, msg);

        const ts = new Date().toISOString();
        const payload = {
            traceId,
            context: { ...baseContext, ...callCtx },
        };
        const lvl = String(level).toUpperCase();
        const header = msg
            ? `[${ts}] [${service}] [${lvl}] ${msg}`
            : `[${ts}] [${service}] [${lvl}]`;

        const consoleOut = sinkFor(level);
        const fileLines = [];
        function tee(line) {
            consoleOut(line);
            if (fileWriter) {
                fileLines.push(line);
            }
        }

        tee(header);
        tee(JSON.stringify(payload, null, 2));
        writeHistoryContext(tee, historySnapshotForPrint(history));

        if (fileWriter && fileLines.length > 0) {
            fileWriter.writeRecord(fileLines.join('\n'));
        }
    }

    return {
        error: (m, c) => emit('error', m, c),
        warn: (m, c) => emit('warn', m, c),
        info: (m, c) => emit('info', m, c),
        http: (m, c) => emit('http', m, c),
        verbose: (m, c) => emit('verbose', m, c),
        debug: (m, c) => emit('debug', m, c),
        silly: (m, c) => emit('silly', m, c),

        log(level, message, context) {
            let name =
                typeof level === 'number'
                    ? LEVEL_BY_RANK[level]
                    : String(level).toLowerCase();
            if (!(name in LEVELS)) {
                name = 'info';
            }
            emit(name, message, context);
        },

        child(part) {
            const nextBase = { ...baseContext };
            const { frame: histFrame, itemId } = buildChildHistFrame(part);
            if (itemId !== undefined) {
                nextBase.itemId = itemId;
            }
            const nextTraceId = `${traceId}${TRACE_ID_SEGMENT_SEP}${randomUUID()}`;
            return createLogger({
                service,
                minLevel: minLevelName,
                traceId: nextTraceId,
                baseContext: nextBase,
                history: [...history, histFrame],
                file: fileConfig ?? undefined,
            });
        },

        setMinLevel(level: string | StructuredTreeLogLevel) {
            const n = String(level).toLowerCase();
            if (n in LEVELS) {
                minLevelName = n as StructuredTreeLogLevel;
                minThreshold = LEVELS[n as StructuredTreeLogLevel];
            }
        },

        getMinLevel() {
            return minLevelName;
        },

        getTraceId() {
            return traceId;
        },

        getHistory() {
            return history.map((f) => ({ ...f }));
        },
    };
}

/** Pre-built root logger (default `service`: `structured-tree-log`). Prefer `createLogger({ service })` in apps. */
export const structuredTreeLog = createLogger();

export default createLogger;
