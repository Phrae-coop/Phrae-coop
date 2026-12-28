import 'dotenv/config';
import express from 'express';
import type { Request, Response } from 'express';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import { PDFDocument } from 'pdf-lib';
import * as XLSX from 'xlsx';
import type {
  CamelsAnalysisResult,
  CamelsExtractedFigures,
  EntityCategory,
  FinancialItem,
  YearInfo,
} from './src/types.ts';

const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = path.resolve(process.cwd(), '.data');
const STORE_PATH = path.join(DATA_DIR, 'coop-store.json');

const ONEDRIVE_SOURCE_URL =
  'https://onedrive.live.com/?id=%2Fpersonal%2Fa0b67f02bbcfad1c%2FDocuments%2F%E0%B8%81%E0%B8%9A%E0%B8%AA%E0%B9%81%E0%B8%9E%E0%B8%A3%E0%B9%88%2F%E0%B8%87%E0%B8%B2%E0%B8%99%E0%B8%81%E0%B8%9A%E0%B8%AA%2F%E0%B8%87%E0%B8%9A%E0%B8%81%E0%B8%B2%E0%B8%A3%E0%B9%80%E0%B8%87%E0%B8%B4%E0%B8%99&listurl=%2Fpersonal%2Fa0b67f02bbcfad1c%2FDocuments&ithint=folder&e=AE2crq&migratedtospo=true&redeem=aHR0cHM6Ly8xZHJ2Lm1zL2YvYy9hMGI2N2YwMmJiY2ZhZDFjL0lnQWNyYy03QW4tMklJQ2duYW9BQUFBQUFVbGlBajFWX2RaRGdKQ0hfRVU3WDg4P2U9QUUyY3Jx&ga=1';

const SHARE_SHORT_URL =
  'https://1drv.ms/f/c/a0b67f02bbcfad1c/IgAcrc-7An-2IICgnaoAAAAAAUliAj1V_dZDgJCH_EU7X88?e=AE2crq';

const ROOT_DRIVE_ID = 'a0b67f02bbcfad1c';
const ROOT_ITEM_ID = 'A0B67F02BBCFAD1C!43677';
const BADGER_APP_ID = '11411476-175e-4c4b-9e42-46d233638654';
const SYNC_INTERVAL_MS = 15_000;

interface PersistedStore {
  views: Record<string, number>;
  camelsCache: Record<
    string,
    {
      eTag?: string;
      lastModifiedDateTime?: string;
      sizeBytes?: number;
      result: CamelsAnalysisResult;
    }
  >;
  cachedItems: FinancialItem[];
  cachedYears: YearInfo[];
  lastSyncedAt: string;
}

interface OneDriveDriveItem {
  id: string;
  name: string;
  size?: number;
  eTag?: string;
  webUrl?: string;
  createdDateTime?: string;
  lastModifiedDateTime?: string;
  fileSystemInfo?: {
    createdDateTime?: string;
    lastModifiedDateTime?: string;
  };
  folder?: {
    childCount?: number;
  };
  file?: {
    mimeType?: string;
  };
  '@content.downloadUrl'?: string;
}

interface RegistryRecord {
  normalized: string;
  district: string;
  subtype?: string;
}

let store: PersistedStore = {
  views: {},
  camelsCache: {},
  cachedItems: [],
  cachedYears: [],
  lastSyncedAt: '',
};

let badgerTokenCache: { token: string; expiresAtMs: number; redeemed: boolean } | null = null;
let badgerTokenInFlight: Promise<Record<string, string>> | null = null;
const itemPathMap = new Map<string, string[]>();
const categoryFolderNames: Partial<Record<EntityCategory, string>> = {};
let currentSyncStatus: 'ok' | 'syncing' | 'error' = 'syncing';
let currentSyncError: string | undefined;
let activeSyncPromise: Promise<void> | null = null;
const sseClients = new Set<Response>();

// Fast in-memory & disk caches for OneDrive download URLs & downloaded file bytes
const FILE_CACHE_MAX_BYTES = 180 * 1024 * 1024;
const FILE_CACHE_TTL_MS = 20 * 60_000;
const DOWNLOAD_URL_TTL_MS = 25 * 60_000;
const DISK_CACHE_DIR = path.join(os.tmpdir(), 'coop-pdf-cache');
const DISK_CACHE_MAX_BYTES = 2 * 1024 * 1024 * 1024;
const DISK_CACHE_MAX_FILE_BYTES = 150 * 1024 * 1024;

interface CachedFileEntry {
  buffer: Buffer;
  mimeType: string;
  fileName: string;
  eTag?: string;
  cachedAt: number;
}

const downloadUrlCache = new Map<
  string,
  { url: string; fileName: string; mimeType: string; eTag?: string; expiresAt: number }
>();
const fileByteCache = new Map<string, CachedFileEntry>();
let fileByteCacheTotalBytes = 0;
const inFlightDownloads = new Map<
  string,
  Promise<{ buffer: Buffer; mimeType: string; fileName: string }>
>();
const inFlightCamels = new Map<string, Promise<CamelsAnalysisResult>>();
const inFlightCamelsListeners = new Map<
  string,
  Set<(percent: number, stage: string) => void>
>();
const inFlightCamelsProgress = new Map<string, { percent: number; stage: string }>();
let activeUserCamelsCount = 0;
let activeUserFileRequests = 0;
let prewarmWorkerRunning = false;
const prewarmActiveIds = new Set<string>();
let globalPrewarmCooldownUntil = 0;
let prewarmCooldownMs = 12_000;
const prewarmRetryAfter = new Map<string, number>();
const prewarmFailureCount = new Map<string, number>();
const priorityPrewarmIds: string[] = [];
let pdfPrewarmWorkerRunning = false;
const pdfPrewarmActiveIds = new Set<string>();
const pdfPrewarmRetryAfter = new Map<string, number>();
const pdfPrewarmFailureCount = new Map<string, number>();
const priorityPdfIds: string[] = [];
let cachedExcelRegistry: { signature: string; records: RegistryRecord[] } | null = null;

// ---------- Persistence ----------

async function loadStore(): Promise<void> {
  try {
    await fs.mkdir(DATA_DIR, { recursive: true });
    const raw = await fs.readFile(STORE_PATH, 'utf8');
    const parsed = JSON.parse(raw) as Partial<PersistedStore>;
    const rawCache = parsed.camelsCache ?? {};
    const camelsCache: PersistedStore['camelsCache'] = {};
    // Preserve valid non-fallback entries; promote already-complete & balanced v2 entries to v3
    for (const [id, entry] of Object.entries(rawCache)) {
      const res = entry?.result;
      if (!res || res.modelUsed === 'fallback-heuristic') {
        continue;
      }
      if (
        res.figures &&
        res.figures.totalAssets !== null &&
        res.figures.equity !== null &&
        res.figures.totalLiabilities === null &&
        Math.abs(res.figures.totalAssets - res.figures.equity) <=
          Math.max(10, res.figures.totalAssets * 0.005)
      ) {
        res.figures.totalLiabilities = 0;
        if (res.figures.currentLiabilities === null) {
          res.figures.currentLiabilities = 0;
        }
        res.balanceCheckDiff = Math.abs(res.figures.totalAssets - res.figures.equity);
        res.isBalanced = res.figures.totalAssets > 0;
      }
      if (
        res.schemaVersion === 2 &&
        res.isBalanced &&
        res.figures &&
        Object.values(res.figures).every((v) => v !== null && v !== undefined)
      ) {
        res.schemaVersion = 3;
      }
      camelsCache[id] = entry;
    }
    store = {
      views: parsed.views ?? {},
      camelsCache,
      cachedItems: parsed.cachedItems ?? [],
      cachedYears: parsed.cachedYears ?? [],
      lastSyncedAt: parsed.lastSyncedAt ?? '',
    };
  } catch {
    await fs.mkdir(DATA_DIR, { recursive: true });
  }
}

let writeQueue: Promise<void> = Promise.resolve();
function saveStore(): Promise<void> {
  writeQueue = writeQueue.then(async () => {
    try {
      await fs.mkdir(DATA_DIR, { recursive: true });
      const tmp = `${STORE_PATH}.tmp`;
      await fs.writeFile(tmp, JSON.stringify(store), 'utf8');
      await fs.rename(tmp, STORE_PATH);
    } catch (err) {
      console.error('Failed to persist store:', err);
    }
  });
  return writeQueue;
}

function broadcastSSE(event: string, payload: unknown): void {
  const frame = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(frame);
    } catch {
      sseClients.delete(res);
    }
  }
}

// ---------- Name & District Normalization ----------

const PHRAE_DISTRICTS = [
  'เมืองแพร่',
  'สูงเม่น',
  'เด่นชัย',
  'ลอง',
  'วังชิ้น',
  'สอง',
  'ร้องกวาง',
  'หนองม่วงไข่',
] as const;

const LOCALITY_TO_DISTRICT: Array<[RegExp, string]> = [
  [/หนองม่วงไข่|แม่คำมี|ตำหนักธรรม|น้ำรัด|ทุ่งแค้ว|วังหลวง/, 'หนองม่วงไข่'],
  [/วังชิ้น|สรอย|นาพูน|แม่เกิ๋ง|ป่าสัก|แม่พุง|แม่ป้าก/, 'วังชิ้น'],
  [/เด่นชัย|ไทรย้อย|แม่จั๊วะ|ห้วยไร่|ปงป่าหวาย/, 'เด่นชัย'],
  [/ร้องกวาง|ไผ่โทน|ร้องเข็ม|แม่ยางตาล|แม่ยางฮ่อ|แม่ยางร้อง|น้ำเลา|ห้วยโรง|ทุ่งศรี|กวางมงคล|ตอนิมิตร|เขื่อนแม่ยม/, 'ร้องกวาง'],
  [/สะเอียบ|เตาปูน|ห้วยหม้าย|ทุ่งน้าว|บ้านกลาง|บ้านหนุน|หัวเมือง|แดนชุมพล|อำเภอสอง|สหกรณ์.*สอง|กลุ่ม.*สอง/, 'สอง'],
  [/ห้วยอ้อ|บวกโป่ง|แม่ปาน|บ้านปิน|ต้าผามอก|หัวทุ่ง|ปากกาง|ทุ่งแล้ง|เวียงต้า|แม่ลาน|ลอง/, 'ลอง'],
  [/สูงเม่น|เวียงทอง|หัวฝาย|น้ำชำ|บ้านเหล่า|ดอนมูล|ร่องกาศ|สบสาย|บ้านปง|เวียงด้ง|พระหลวง|บ้านกวาง|บ้านกาศ|ท่าผา|บ้านปง|ดอนแก้ว/, 'สูงเม่น'],
  [/เมืองแพร่|ทุ่งโฮ้ง|ป่าแดง|นาจักร|แม่หล่าย|เหมืองหม้อ|ช่อแฮ|บ้านถิ่น|วังหงษ์|พันเชิง|ทุ่งกวาว|กาญจนา|ท่าข้าม|ร่องฟอง|แม่ยม|ป่าแมต|สวนเขื่อน|หม้อห้อม|ท่าล้อ|บ้านม้า|วังธง|ห้วยม้า|ตำรวจแพร่|สาธารณสุขแพร่|ครูแพร่|อาชีวศึกษาแพร่|เดินรถโดยสาร|เทศบาลเมืองแพร่|โรงพยาบาลแพร่|องค์การบริหารส่วนจังหวัดแพร่|ราชภัฏ|แม่โจ้|ป่าไม้แพร่/, 'เมืองแพร่'],
];

export function cleanEntityName(rawName: string): string {
  // Remove file extension (.pdf, .PDF, etc.)
  let name = rawName.replace(/\.[a-z0-9]{2,5}$/i, '').trim();
  // Remove leading year prefix like "ปี65_" or "ปี 67 "
  name = name.replace(/^ปี\s*\d{2,4}[\s_.-]*/i, '').trim();
  // Remove leading numbering like "38", "1.", "12 ", "01_", "102 "
  name = name.replace(/^\d+[\s._-]*/, '').trim();
  // Clean trailing duplicate dots before จก. or at end, e.g. "จก.." -> "จก."
  name = name.replace(/\.{2,}$/, '.').trim();
  if (name.endsWith('..')) {
    name = name.slice(0, -1);
  }
  // Remove trailing year digits appended directly to folder name like "67" if preceded by Thai letter
  name = name.replace(/([\u0E00-\u0E7F])\s*(?:25)?(?:6[5-9]|7[0-9])$/, '$1').trim();
  return name;
}

function normalizeForLookup(input: string): string {
  let s = cleanEntityName(input);
  // Remove district parentheses e.g. (อ.หนองม่วงไข่)
  s = s.replace(/\([^)]*\)/g, '');
  // Expand common Thai cooperative/group abbreviations
  s = s
    .replace(/^สอ\.?/g, 'สหกรณ์ออมทรัพย์')
    .replace(/^สกต\.?/g, 'สหกรณ์การเกษตรเพื่อการตลาดลูกค้าธกส')
    .replace(/^สกก\.?/g, 'สหกรณ์การเกษตร')
    .replace(/^สก\.?/g, 'สหกรณ์การเกษตร')
    .replace(/^สบ\.?/g, 'สหกรณ์บริการ')
    .replace(/^สค\.?/g, 'สหกรณ์เครดิตยูเนี่ยน')
    .replace(/^สร\.?/g, 'สหกรณ์ร้านค้า')
    .replace(/^สช\.?/g, 'สหกรณ์นิคม')
    .replace(/^ก\.ทำนา/g, 'กลุ่มเกษตรกรทำนา')
    .replace(/^ก\.ทำไร่/g, 'กลุ่มเกษตรกรทำไร่')
    .replace(/^ก\.ทำสวน/g, 'กลุ่มเกษตรกรทำสวน')
    .replace(/^ก\.เลี้ยงสัตว์/g, 'กลุ่มเกษตรกรเลี้ยงสัตว์')
    .replace(/^ก\.ประมง/g, 'กลุ่มเกษตรกรประมง')
    .replace(/^ก\./g, 'กลุ่มเกษตรกร')
    .replace(/^กลุ่ม(?!เกษตรกร)/g, 'กลุ่มเกษตรกร');
  // Strip จำกัด / จก. / spaces / punctuation
  s = s
    .replace(/จำกัด/g, '')
    .replace(/จก\.?/g, '')
    .replace(/ตำบล/g, '')
    .replace(/อำเภอ/g, '')
    .replace(/จังหวัดแพร่/g, 'แพร่')
    .replace(/[\s._\-"'()]/g, '');
  return s;
}

function normalizeDistrictLabel(rawDistrict: string): string {
  const d = rawDistrict.replace(/^อ\.?\s*/g, '').replace(/^อำเภอ\s*/g, '').trim();
  if (!d) return '';
  if (d === 'เมือง' || d.includes('เมืองแพร่')) return 'เมืองแพร่';
  for (const known of PHRAE_DISTRICTS) {
    if (d.includes(known)) return known;
  }
  return d;
}

function bigrams(str: string): Set<string> {
  const set = new Set<string>();
  for (let i = 0; i < str.length - 1; i++) {
    set.add(str.slice(i, i + 2));
  }
  return set;
}

function diceSimilarity(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.includes(b) || b.includes(a)) {
    const minLen = Math.min(a.length, b.length);
    const maxLen = Math.max(a.length, b.length);
    return 0.75 + 0.25 * (minLen / maxLen);
  }
  const ba = bigrams(a);
  const bb = bigrams(b);
  if (ba.size === 0 || bb.size === 0) return 0;
  let overlap = 0;
  for (const bg of ba) {
    if (bb.has(bg)) overlap++;
  }
  return (2 * overlap) / (ba.size + bb.size);
}

function resolveDistrictAndSubtype(
  rawName: string,
  cleanName: string,
  registry: RegistryRecord[],
): { district: string; subtype?: string } {
  // 1. Check explicit "(อ.XXX)" in raw filename
  const explicitMatch = rawName.match(/\(\s*อ\.?\s*([^)]+)\)/);
  if (explicitMatch) {
    const d = normalizeDistrictLabel(explicitMatch[1]);
    if (d) return { district: d };
  }

  // 2. Match against Excel master registry
  const norm = normalizeForLookup(cleanName);
  let bestScore = 0;
  let bestRecord: RegistryRecord | null = null;
  for (const rec of registry) {
    if (rec.normalized === norm) {
      return { district: rec.district, subtype: rec.subtype };
    }
    const score = diceSimilarity(norm, rec.normalized);
    if (score > bestScore) {
      bestScore = score;
      bestRecord = rec;
    }
  }
  if (bestRecord && bestScore >= 0.68) {
    return { district: bestRecord.district, subtype: bestRecord.subtype };
  }

  // 3. Fallback locality/subdistrict heuristics for Phrae Province
  const combined = `${cleanName} ${rawName}`;
  for (const [pattern, district] of LOCALITY_TO_DISTRICT) {
    if (pattern.test(combined)) {
      return { district };
    }
  }

  return { district: 'เมืองแพร่' };
}

function parseYearFromFolderName(folderName: string): number | null {
  // Match ปี66, ปี 67, ปี69, ปี70, ปี พ.ศ. 2570, 2569, etc.
  const fourDigit = folderName.match(/(25\d{2})/);
  if (fourDigit) return Number(fourDigit[1]);
  const twoDigit = folderName.match(/(?:ปี|พ\.ศ\.)\s*(\d{2})/i);
  if (twoDigit) {
    const yy = Number(twoDigit[1]);
    return yy >= 50 ? 2500 + yy : 2600 + yy;
  }
  return null;
}

// ---------- OneDrive API Client ----------

async function parseOneDriveJson<T>(
  resp: globalThis.Response,
  contextLabel: string,
): Promise<T> {
  const rawText = await resp.text();
  const trimmed = rawText.trimStart();
  if (trimmed.startsWith('<')) {
    throw new Error(`ONEDRIVE_HTML_RESPONSE:${contextLabel} (${resp.status})`);
  }
  try {
    return JSON.parse(rawText) as T;
  } catch {
    throw new Error(`${contextLabel} ได้รับข้อมูลรูปแบบไม่ถูกต้อง (${resp.status})`);
  }
}

function encodeDriveRelativePath(segments: string[]): string {
  return segments.map((s) => encodeURIComponent(s).replace(/'/g, '%27%27')).join('/');
}

function buildAnchoredItemUrl(
  segments: string[],
  suffix: '' | '/children?$top=200',
): string {
  return `https://my.microsoftpersonalcontent.com/_api/v2.0/drives/${ROOT_DRIVE_ID}/items/${encodeURIComponent(ROOT_ITEM_ID)}:/${encodeDriveRelativePath(segments)}:${suffix}`;
}

function getKnownRelativePath(itemId: string, explicitPath?: string[]): string[] | undefined {
  if (explicitPath && explicitPath.length > 0) return explicitPath;
  const cached = itemPathMap.get(itemId);
  if (cached && cached.length > 0) return cached;
  const stored = store.cachedItems.find((x) => x.id === itemId);
  if (stored) {
    const catFolder =
      categoryFolderNames[stored.category] ||
      (stored.category === 'coop' ? '1สหกรณ์' : '2กลุ่มเกษตรกร');
    if (stored.yearFolderName && stored.rawName) {
      return [catFolder, stored.yearFolderName, stored.rawName];
    }
  }
  return undefined;
}

async function getOneDriveHeaders(forceRefresh = false): Promise<Record<string, string>> {
  const now = Date.now();
  if (
    !forceRefresh &&
    badgerTokenCache &&
    badgerTokenCache.redeemed &&
    badgerTokenCache.expiresAtMs - 5 * 60_000 > now
  ) {
    return {
      Authorization: `Badger ${badgerTokenCache.token}`,
      Prefer: 'autoredeem',
      Accept: 'application/json',
    };
  }

  if (badgerTokenInFlight) {
    return badgerTokenInFlight;
  }

  badgerTokenCache = null;

  badgerTokenInFlight = (async () => {
    const tokenResp = await fetch('https://api-badgerp.svc.ms/v1.0/token', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        AppId: BADGER_APP_ID,
      },
      body: JSON.stringify({ appId: BADGER_APP_ID }),
      signal: AbortSignal.timeout(15_000),
    });

    if (!tokenResp.ok) {
      throw new Error(`OneDrive Badger token error (${tokenResp.status})`);
    }

    const tokenData = await parseOneDriveJson<{ token: string; expiryTimeUtc: string }>(
      tokenResp,
      'OneDrive Badger token',
    );
    const expiresAtMs = new Date(tokenData.expiryTimeUtc).getTime() || Date.now() + 3600_000;

    const headers: Record<string, string> = {
      Authorization: `Badger ${tokenData.token}`,
      Prefer: 'autoredeem',
      Accept: 'application/json',
    };

    const shareId =
      'u!' +
      Buffer.from(SHARE_SHORT_URL, 'utf8')
        .toString('base64')
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '');

    const redeemResp = await fetch(
      `https://my.microsoftpersonalcontent.com/_api/v2.0/shares/${shareId}/driveitem`,
      { headers, signal: AbortSignal.timeout(15_000) },
    );
    if (!redeemResp.ok) {
      throw new Error(`OneDrive share redeem failed (${redeemResp.status})`);
    }

    badgerTokenCache = {
      token: tokenData.token,
      expiresAtMs,
      redeemed: true,
    };
    return headers;
  })().finally(() => {
    badgerTokenInFlight = null;
  });

  return badgerTokenInFlight;
}

async function listOneDriveChildren(
  itemId: string,
  headers: Record<string, string>,
  relativePath?: string[],
): Promise<OneDriveDriveItem[]> {
  const items: OneDriveDriveItem[] = [];
  let activeHeaders = headers;
  const knownPath = itemId === ROOT_ITEM_ID ? [] : getKnownRelativePath(itemId, relativePath);
  const directUrl = `https://my.microsoftpersonalcontent.com/_api/v2.0/drives/${ROOT_DRIVE_ID}/items/${encodeURIComponent(itemId)}/children?$top=200`;
  const anchoredUrl =
    knownPath && knownPath.length > 0
      ? buildAnchoredItemUrl(knownPath, '/children?$top=200')
      : null;

  // OneDrive Personal SPO items with "!s..." IDs return 401 BadContextToken on direct ID lookup with Badger tokens
  let useAnchored = Boolean(anchoredUrl && itemId.includes('!s'));
  let url: string | null = useAnchored && anchoredUrl ? anchoredUrl : directUrl;

  while (url) {
    let json: {
      value?: OneDriveDriveItem[];
      '@odata.nextLink'?: string;
    } | null = null;

    for (let attempt = 0; attempt < 2; attempt++) {
      const requestUrl = url;
      const resp: globalThis.Response = await fetch(requestUrl, {
        headers: activeHeaders,
        signal: AbortSignal.timeout(20_000),
      });
      if (!resp.ok) {
        if (
          !useAnchored &&
          anchoredUrl &&
          requestUrl === directUrl &&
          (resp.status === 401 || resp.status === 403 || resp.status === 404)
        ) {
          useAnchored = true;
          url = anchoredUrl;
          continue;
        }
        if (attempt === 0 && (resp.status === 401 || resp.status === 403 || resp.status >= 500)) {
          activeHeaders = await getOneDriveHeaders(true);
          continue;
        }
        throw new Error(`OneDrive list children failed (${resp.status}) for ${itemId}`);
      }
      try {
        json = await parseOneDriveJson<{
          value?: OneDriveDriveItem[];
          '@odata.nextLink'?: string;
        }>(resp, `OneDrive list children for ${itemId}`);
        break;
      } catch (err) {
        const msg = err instanceof Error ? err.message : '';
        if (attempt === 0 && msg.startsWith('ONEDRIVE_HTML_RESPONSE:')) {
          activeHeaders = await getOneDriveHeaders(true);
          continue;
        }
        if (msg.startsWith('ONEDRIVE_HTML_RESPONSE:')) {
          throw new Error('OneDrive ส่งหน้าเว็บแทนข้อมูลรายการไฟล์ กรุณาลองซิงค์ใหม่อีกครั้ง');
        }
        throw err;
      }
    }

    if (!json) {
      throw new Error(`OneDrive list children failed for ${itemId}`);
    }

    if (json.value) {
      const now = Date.now();
      for (const entry of json.value) {
        if (knownPath) {
          itemPathMap.set(entry.id, [...knownPath, entry.name]);
        }
        const dlUrl = entry['@content.downloadUrl'];
        if (dlUrl && !entry.folder) {
          downloadUrlCache.set(entry.id, {
            url: dlUrl,
            fileName: entry.name,
            mimeType: entry.file?.mimeType || 'application/pdf',
            eTag: entry.eTag,
            expiresAt: now + DOWNLOAD_URL_TTL_MS,
          });
        }
      }
      items.push(...json.value);
    }
    url = json['@odata.nextLink'] ?? null;
  }
  return items;
}

async function getOneDriveItemMeta(
  itemId: string,
  headers: Record<string, string>,
  relativePath?: string[],
): Promise<OneDriveDriveItem> {
  const knownPath = getKnownRelativePath(itemId, relativePath);
  const directUrl = `https://my.microsoftpersonalcontent.com/_api/v2.0/drives/${ROOT_DRIVE_ID}/items/${encodeURIComponent(itemId)}`;
  const anchoredUrl =
    knownPath && knownPath.length > 0 ? buildAnchoredItemUrl(knownPath, '') : null;

  let useAnchored = Boolean(anchoredUrl && itemId.includes('!s'));
  let activeHeaders = headers;

  for (let attempt = 0; attempt < 2; attempt++) {
    const requestUrl = useAnchored && anchoredUrl ? anchoredUrl : directUrl;
    const resp = await fetch(requestUrl, {
      headers: activeHeaders,
      signal: AbortSignal.timeout(15_000),
    });
    if (!resp.ok) {
      if (
        !useAnchored &&
        anchoredUrl &&
        (resp.status === 401 || resp.status === 403 || resp.status === 404)
      ) {
        useAnchored = true;
        continue;
      }
      if (attempt === 0 && (resp.status === 401 || resp.status === 403 || resp.status >= 500)) {
        activeHeaders = await getOneDriveHeaders(true);
        continue;
      }
      throw new Error(`OneDrive item lookup failed (${resp.status}) for ${itemId}`);
    }
    try {
      return await parseOneDriveJson<OneDriveDriveItem>(
        resp,
        `OneDrive item lookup for ${itemId}`,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : '';
      if (attempt === 0 && msg.startsWith('ONEDRIVE_HTML_RESPONSE:')) {
        activeHeaders = await getOneDriveHeaders(true);
        continue;
      }
      if (msg.startsWith('ONEDRIVE_HTML_RESPONSE:')) {
        throw new Error('OneDrive ส่งหน้าเว็บแทนข้อมูลเอกสาร กรุณาลองใหม่อีกครั้ง');
      }
      throw err;
    }
  }

  throw new Error(`OneDrive item lookup failed for ${itemId}`);
}

async function buildExcelDistrictRegistry(
  excelItems: OneDriveDriveItem[],
  headers: Record<string, string>,
): Promise<RegistryRecord[]> {
  const signature = excelItems
    .map((e) => `${e.id}:${e.eTag || e.lastModifiedDateTime || ''}`)
    .sort()
    .join('|');
  if (cachedExcelRegistry && cachedExcelRegistry.signature === signature) {
    return cachedExcelRegistry.records;
  }

  const records: RegistryRecord[] = [];
  const seen = new Set<string>();

  for (const fileItem of excelItems) {
    try {
      let dlUrl = fileItem['@content.downloadUrl'];
      if (!dlUrl) {
        const meta = await getOneDriveItemMeta(fileItem.id, headers);
        dlUrl = meta['@content.downloadUrl'];
      }
      if (!dlUrl) continue;

      const resp = await fetch(dlUrl, { signal: AbortSignal.timeout(20_000) });
      if (!resp.ok) continue;
      const buf = Buffer.from(await resp.arrayBuffer());
      const wb = XLSX.read(buf, { type: 'buffer' });

      // Process sheets from newest to oldest so latest district/subtype takes precedence
      const sheetsReversed = [...wb.SheetNames].reverse();
      for (const sheetName of sheetsReversed) {
        const sheet = wb.Sheets[sheetName];
        if (!sheet) continue;
        const rows = XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, defval: '' });
        let nameIdx = -1;
        let districtIdx = -1;
        let typeIdx = -1;

        for (let r = 0; r < Math.min(rows.length, 10); r++) {
          const row = rows[r].map((c) => String(c ?? '').trim());
          const foundName = row.findIndex((c) => c.includes('ชื่อสหกรณ์') || c.includes('ชื่อกลุ่ม'));
          const foundDist = row.findIndex((c) => c.includes('อำเภอ'));
          if (foundName !== -1 && foundDist !== -1) {
            nameIdx = foundName;
            districtIdx = foundDist;
            typeIdx = row.findIndex((c) => c.includes('ประเภท'));
            break;
          }
        }

        if (nameIdx === -1 || districtIdx === -1) continue;

        for (const row of rows) {
          const rawName = String(row[nameIdx] ?? '').trim();
          const rawDist = String(row[districtIdx] ?? '').trim();
          const rawType = typeIdx !== -1 ? String(row[typeIdx] ?? '').trim() : undefined;
          if (!rawName || !rawDist) continue;
          if (rawName.includes('ชื่อสหกรณ์') || rawName.includes('ชื่อกลุ่ม') || rawName === 'กสส.1') {
            continue;
          }
          const district = normalizeDistrictLabel(rawDist);
          const normalized = normalizeForLookup(rawName);
          if (!district || !normalized || seen.has(normalized)) continue;
          seen.add(normalized);
          records.push({
            normalized,
            district,
            subtype: rawType || undefined,
          });
        }
      }
    } catch (err) {
      console.warn(`Could not parse Excel registry ${fileItem.name}:`, err);
    }
  }

  if (records.length > 0) {
    cachedExcelRegistry = { signature, records };
  }
  return records;
}

async function syncFromOneDrive(triggerSource: 'startup' | 'poll' | 'manual'): Promise<void> {
  if (activeSyncPromise) return activeSyncPromise;

  activeSyncPromise = (async () => {
    currentSyncStatus = 'syncing';
    currentSyncError = undefined;
    try {
      const headers = await getOneDriveHeaders();
      const rootChildren = await listOneDriveChildren(ROOT_ITEM_ID, headers, []);

      const coopFolder = rootChildren.find(
        (c) => c.folder && (c.name.includes('สหกรณ์') || c.name.startsWith('1')),
      );
      const groupFolder = rootChildren.find(
        (c) => c.folder && (c.name.includes('กลุ่มเกษตรกร') || c.name.startsWith('2')),
      );

      const categoryFolders: Array<{ folder: OneDriveDriveItem; category: EntityCategory }> = [];
      if (coopFolder) {
        categoryFolderNames.coop = coopFolder.name;
        categoryFolders.push({ folder: coopFolder, category: 'coop' });
      }
      if (groupFolder) {
        categoryFolderNames.farmer_group = groupFolder.name;
        categoryFolders.push({ folder: groupFolder, category: 'farmer_group' });
      }

      // Gather Excel registries + Year folders across both categories
      const excelItems: OneDriveDriveItem[] = [];
      const yearTasks: Array<{
        category: EntityCategory;
        categoryFolderName: string;
        yearBE: number;
        folder: OneDriveDriveItem;
      }> = [];

      for (const { folder, category } of categoryFolders) {
        const lvl2 = await listOneDriveChildren(folder.id, headers, [folder.name]);
        for (const entry of lvl2) {
          if (entry.folder) {
            const yearBE = parseYearFromFolderName(entry.name);
            if (yearBE) {
              yearTasks.push({
                category,
                categoryFolderName: folder.name,
                yearBE,
                folder: entry,
              });
            }
          } else if (entry.name.toLowerCase().endsWith('.xlsx')) {
            excelItems.push(entry);
          }
        }
      }

      const registry = await buildExcelDistrictRegistry(excelItems, headers);
      const discoveredYears = new Set<number>();
      const collectedItems: FinancialItem[] = [];

      // Fetch files inside all year folders in parallel batches
      await Promise.all(
        yearTasks.map(async ({ category, categoryFolderName, yearBE, folder }) => {
          discoveredYears.add(yearBE);
          const yearPath = [categoryFolderName, folder.name];
          const children = await listOneDriveChildren(folder.id, headers, yearPath);

          const subFolders = children.filter((c) => Boolean(c.folder));
          const subFolderResults = await Promise.all(
            subFolders.map(async (child) => ({
              child,
              subFiles: await listOneDriveChildren(child.id, headers, [...yearPath, child.name]),
            })),
          );

          for (const { child, subFiles } of subFolderResults) {
            const imageFiles = subFiles
              .filter((sf) => !sf.folder && /\.(jpg|jpeg|png|webp)$/i.test(sf.name))
              .sort((a, b) => a.name.localeCompare(b.name));
            const pdfFile = subFiles.find(
              (sf) => !sf.folder && sf.name.toLowerCase().endsWith('.pdf'),
            );

            if (pdfFile) {
              const cleanName = cleanEntityName(pdfFile.name || child.name);
              const { district, subtype } = resolveDistrictAndSubtype(
                pdfFile.name || child.name,
                cleanName,
                registry,
              );
              const lastMod =
                pdfFile.lastModifiedDateTime ||
                pdfFile.fileSystemInfo?.lastModifiedDateTime ||
                child.lastModifiedDateTime ||
                new Date().toISOString();
              collectedItems.push({
                id: pdfFile.id,
                rawName: pdfFile.name,
                cleanName,
                category,
                categoryLabel: category === 'coop' ? 'สหกรณ์' : 'กลุ่มเกษตรกร',
                yearBE,
                yearFolderName: folder.name,
                district,
                subtype,
                sizeBytes: pdfFile.size ?? 0,
                lastModifiedDateTime: lastMod,
                createdDateTime: pdfFile.createdDateTime || lastMod,
                eTag: pdfFile.eTag,
                webUrl: pdfFile.webUrl || ONEDRIVE_SOURCE_URL,
                fileType: 'pdf',
                views: store.views[pdfFile.id] ?? 0,
                hasCachedCamels: Boolean(store.camelsCache[pdfFile.id]),
              });
            } else if (imageFiles.length > 0) {
              const cleanName = cleanEntityName(child.name);
              const { district, subtype } = resolveDistrictAndSubtype(
                child.name,
                cleanName,
                registry,
              );
              const latestImageMod = imageFiles.reduce((max, img) => {
                const t = img.lastModifiedDateTime || '';
                return t > max ? t : max;
              }, child.lastModifiedDateTime || '');
              const totalBytes = imageFiles.reduce((sum, img) => sum + (img.size ?? 0), 0);
              collectedItems.push({
                id: child.id,
                rawName: child.name,
                cleanName,
                category,
                categoryLabel: category === 'coop' ? 'สหกรณ์' : 'กลุ่มเกษตรกร',
                yearBE,
                yearFolderName: folder.name,
                district,
                subtype,
                sizeBytes: totalBytes || child.size || 0,
                lastModifiedDateTime: latestImageMod || new Date().toISOString(),
                createdDateTime: child.createdDateTime || latestImageMod || new Date().toISOString(),
                eTag: child.eTag,
                webUrl: child.webUrl || ONEDRIVE_SOURCE_URL,
                fileType: 'images',
                imageChildren: imageFiles.map((img) => ({
                  id: img.id,
                  name: img.name,
                  size: img.size ?? 0,
                })),
                views: store.views[child.id] ?? 0,
                hasCachedCamels: Boolean(store.camelsCache[child.id]),
              });
            }
          }

          for (const child of children) {
            if (child.folder) continue;
            const lowerName = child.name.toLowerCase();
            if (!lowerName.endsWith('.pdf')) continue;

            const cleanName = cleanEntityName(child.name);
            const { district, subtype } = resolveDistrictAndSubtype(child.name, cleanName, registry);
            const lastMod =
              child.lastModifiedDateTime ||
              child.fileSystemInfo?.lastModifiedDateTime ||
              child.createdDateTime ||
              new Date().toISOString();

            collectedItems.push({
              id: child.id,
              rawName: child.name,
              cleanName,
              category,
              categoryLabel: category === 'coop' ? 'สหกรณ์' : 'กลุ่มเกษตรกร',
              yearBE,
              yearFolderName: folder.name,
              district,
              subtype,
              sizeBytes: child.size ?? 0,
              lastModifiedDateTime: lastMod,
              createdDateTime: child.createdDateTime || lastMod,
              eTag: child.eTag,
              webUrl: child.webUrl || ONEDRIVE_SOURCE_URL,
              fileType: 'pdf',
              views: store.views[child.id] ?? 0,
              hasCachedCamels: Boolean(store.camelsCache[child.id]),
            });
          }
        }),
      );

      // Sort newest -> oldest by lastModifiedDateTime strictly
      collectedItems.sort((a, b) => {
        const diff =
          new Date(b.lastModifiedDateTime).getTime() - new Date(a.lastModifiedDateTime).getTime();
        if (diff !== 0) return diff;
        return a.cleanName.localeCompare(b.cleanName, 'th');
      });

      const yearsSorted: YearInfo[] = Array.from(discoveredYears)
        .sort((a, b) => b - a)
        .map((yearBE) => {
          const yearItems = collectedItems.filter((item) => item.yearBE === yearBE);
          return {
            yearBE,
            label: `ปี พ.ศ. ${yearBE}`,
            totalCount: yearItems.length,
            coopCount: yearItems.filter((item) => item.category === 'coop').length,
            farmerGroupCount: yearItems.filter((item) => item.category === 'farmer_group').length,
          };
        });

      const computeCatalogSignature = (items: FinancialItem[]) =>
        items
          .map(
            (x) =>
              `${x.id}|${x.eTag || ''}|${x.lastModifiedDateTime}|${x.sizeBytes}|${x.cleanName}|${x.district}`,
          )
          .sort()
          .join(';');

      const getImgSig = (x?: FinancialItem) =>
        x?.imageChildren?.map((img) => `${img.id}:${img.size}`).join(',') ?? '';

      const previousById = new Map(store.cachedItems.map((x) => [x.id, x]));
      const nextById = new Map(collectedItems.map((x) => [x.id, x]));
      const changedOrRemovedIds: string[] = [];
      const changedItemIds = new Set<string>();

      for (const [prevId, prevItem] of previousById) {
        const nextItem = nextById.get(prevId);
        if (
          !nextItem ||
          (prevItem.eTag && nextItem.eTag && prevItem.eTag !== nextItem.eTag) ||
          prevItem.lastModifiedDateTime !== nextItem.lastModifiedDateTime ||
          prevItem.sizeBytes !== nextItem.sizeBytes ||
          getImgSig(prevItem) !== getImgSig(nextItem)
        ) {
          changedOrRemovedIds.push(prevId);
          if (nextItem) changedItemIds.add(prevId);
          if (prevItem.imageChildren) {
            for (const img of prevItem.imageChildren) {
              changedOrRemovedIds.push(img.id);
            }
          }
        }
      }

      if (changedOrRemovedIds.length > 0) {
        for (const staleId of changedOrRemovedIds) {
          const memEntry = fileByteCache.get(staleId);
          if (memEntry) {
            fileByteCacheTotalBytes = Math.max(
              0,
              fileByteCacheTotalBytes - memEntry.buffer.byteLength,
            );
            fileByteCache.delete(staleId);
          }
          downloadUrlCache.delete(staleId);
          delete store.camelsCache[staleId];
          prewarmFailureCount.delete(staleId);
          prewarmRetryAfter.delete(staleId);
          pdfPrewarmFailureCount.delete(staleId);
          pdfPrewarmRetryAfter.delete(staleId);
          const key = getDiskCacheKey(staleId);
          void fs.unlink(path.join(DISK_CACHE_DIR, `${key}.bin`)).catch(() => {});
          void fs.unlink(path.join(DISK_CACHE_DIR, `${key}.meta.json`)).catch(() => {});
        }
      }

      if (previousById.size > 0) {
        const newOrUpdated = collectedItems.filter(
          (item) => !previousById.has(item.id) || changedItemIds.has(item.id),
        );
        for (const item of newOrUpdated) {
          prewarmFailureCount.delete(item.id);
          prewarmRetryAfter.delete(item.id);
          pdfPrewarmFailureCount.delete(item.id);
          pdfPrewarmRetryAfter.delete(item.id);
          if (!priorityPrewarmIds.includes(item.id)) {
            priorityPrewarmIds.unshift(item.id);
          }
          if (!priorityPdfIds.includes(item.id)) {
            priorityPdfIds.unshift(item.id);
          }
        }
      }

      const previousSignature = computeCatalogSignature(store.cachedItems);
      const nextSignature = computeCatalogSignature(collectedItems);

      store.cachedItems = collectedItems;
      store.cachedYears = yearsSorted;
      store.lastSyncedAt = new Date().toISOString();
      currentSyncStatus = 'ok';

      await saveStore();

      if (triggerSource === 'manual' || previousSignature !== nextSignature) {
        broadcastSSE('directory_updated', buildDirectoryPayload());
      }
      kickPdfPrewarmWorker();
      kickCamelsPrewarmWorker();
    } catch (err) {
      currentSyncStatus = 'error';
      const rawMsg = err instanceof Error ? err.message : 'ไม่สามารถเชื่อมต่อ OneDrive ได้';
      currentSyncError = rawMsg.startsWith('ONEDRIVE_HTML_RESPONSE:')
        ? 'ระบบ OneDrive ตอบกลับไม่สมบูรณ์ชั่วคราว กรุณาลองซิงค์ใหม่อีกครั้ง'
        : rawMsg;
      console.error('OneDrive sync failed:', err);
    } finally {
      activeSyncPromise = null;
    }
  })();

  return activeSyncPromise;
}

function isItemCamelsCached(item: FinancialItem): boolean {
  const cached = store.camelsCache[item.id];
  return Boolean(
    cached &&
      cached.result?.modelUsed !== 'fallback-heuristic' &&
      cached.result?.schemaVersion === CAMELS_SCHEMA_VERSION &&
      (!item.eTag || !cached.eTag || cached.eTag === item.eTag) &&
      (!cached.lastModifiedDateTime ||
        cached.lastModifiedDateTime === item.lastModifiedDateTime) &&
      (!cached.sizeBytes || cached.sizeBytes === item.sizeBytes),
  );
}

const APP_BOOT_VERSION = String(Date.now());

function buildDirectoryPayload() {
  const itemsWithViews = store.cachedItems.map((item) => ({
    ...item,
    views: store.views[item.id] ?? 0,
    hasCachedCamels: isItemCamelsCached(item),
  }));

  const districtSet = new Set<string>(PHRAE_DISTRICTS);
  for (const item of itemsWithViews) {
    if (item.district) districtSet.add(item.district);
  }

  return {
    items: itemsWithViews,
    years: store.cachedYears,
    districts: Array.from(districtSet),
    oneDriveSourceUrl: ONEDRIVE_SOURCE_URL,
    lastSyncedAt: store.lastSyncedAt,
    syncStatus: currentSyncStatus,
    syncError: currentSyncError,
    appVersion: APP_BOOT_VERSION,
  };
}

// ---------- Gemini CAMELS Extraction ----------

let geminiClient: GoogleGenAI | null = null;
let geminiClientApiKey = '';
function getGeminiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error(
      'ยังไม่ได้ตั้งค่า GEMINI_API_KEY ใน Settings > Secrets สำหรับการวิเคราะห์งบการเงินด้วย AI',
    );
  }
  if (!geminiClient || geminiClientApiKey !== apiKey) {
    geminiClient = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
    geminiClientApiKey = apiKey;
  }
  return geminiClient;
}

function getDiskCacheKey(id: string): string {
  return id.replace(/[^a-zA-Z0-9._-]/g, '_');
}

async function readDiskFileCache(
  id: string,
  expectedETag?: string,
): Promise<CachedFileEntry | null> {
  try {
    const key = getDiskCacheKey(id);
    const metaRaw = await fs.readFile(path.join(DISK_CACHE_DIR, `${key}.meta.json`), 'utf8');
    const meta = JSON.parse(metaRaw) as {
      fileName: string;
      mimeType: string;
      eTag?: string;
      cachedAt: number;
    };
    if (expectedETag && meta.eTag && meta.eTag !== expectedETag) {
      return null;
    }
    const buffer = await fs.readFile(path.join(DISK_CACHE_DIR, `${key}.bin`));
    return {
      buffer,
      fileName: meta.fileName,
      mimeType: meta.mimeType,
      eTag: meta.eTag,
      cachedAt: meta.cachedAt,
    };
  } catch {
    return null;
  }
}

async function hasDiskFileCache(id: string, expectedETag?: string): Promise<boolean> {
  try {
    const key = getDiskCacheKey(id);
    const metaRaw = await fs.readFile(path.join(DISK_CACHE_DIR, `${key}.meta.json`), 'utf8');
    const meta = JSON.parse(metaRaw) as { eTag?: string };
    if (expectedETag && meta.eTag && meta.eTag !== expectedETag) {
      return false;
    }
    await fs.access(path.join(DISK_CACHE_DIR, `${key}.bin`));
    return true;
  } catch {
    return false;
  }
}

let diskPruneRunning = false;
async function writeDiskFileCache(id: string, entry: CachedFileEntry): Promise<void> {
  if (entry.buffer.byteLength > DISK_CACHE_MAX_FILE_BYTES) return;
  try {
    await fs.mkdir(DISK_CACHE_DIR, { recursive: true });
    const key = getDiskCacheKey(id);
    const binPath = path.join(DISK_CACHE_DIR, `${key}.bin`);
    const binTmp = `${binPath}.tmp`;
    await fs.writeFile(binTmp, entry.buffer);
    await fs.rename(binTmp, binPath);
    const metaPath = path.join(DISK_CACHE_DIR, `${key}.meta.json`);
    const metaTmp = `${metaPath}.tmp`;
    await fs.writeFile(
      metaTmp,
      JSON.stringify({
        fileName: entry.fileName,
        mimeType: entry.mimeType,
        eTag: entry.eTag,
        cachedAt: entry.cachedAt,
      }),
      'utf8',
    );
    await fs.rename(metaTmp, metaPath);
    if (!diskPruneRunning) {
      diskPruneRunning = true;
      void (async () => {
        try {
          const files = await fs.readdir(DISK_CACHE_DIR);
          const binStats: Array<{ name: string; size: number; mtimeMs: number }> = [];
          let total = 0;
          for (const f of files) {
            if (!f.endsWith('.bin')) continue;
            const st = await fs.stat(path.join(DISK_CACHE_DIR, f));
            total += st.size;
            binStats.push({ name: f, size: st.size, mtimeMs: st.mtimeMs });
          }
          if (total > DISK_CACHE_MAX_BYTES) {
            binStats.sort((a, b) => a.mtimeMs - b.mtimeMs);
            for (const victim of binStats) {
              if (total <= DISK_CACHE_MAX_BYTES * 0.8) break;
              const base = victim.name.slice(0, -4);
              await fs.unlink(path.join(DISK_CACHE_DIR, victim.name)).catch(() => {});
              await fs.unlink(path.join(DISK_CACHE_DIR, `${base}.meta.json`)).catch(() => {});
              total -= victim.size;
            }
          }
        } catch {
          // Ignore disk prune failures
        } finally {
          diskPruneRunning = false;
        }
      })();
    }
  } catch {
    // Non-fatal disk cache write failure
  }
}

function setFileByteCache(id: string, entry: CachedFileEntry): void {
  if (entry.buffer.byteLength > 45 * 1024 * 1024) return;
  const existing = fileByteCache.get(id);
  if (existing) {
    fileByteCacheTotalBytes -= existing.buffer.byteLength;
    fileByteCache.delete(id);
  }
  while (
    fileByteCacheTotalBytes + entry.buffer.byteLength > FILE_CACHE_MAX_BYTES &&
    fileByteCache.size > 0
  ) {
    const oldestKey = fileByteCache.keys().next().value;
    if (!oldestKey) break;
    const oldest = fileByteCache.get(oldestKey);
    if (oldest) {
      fileByteCacheTotalBytes -= oldest.buffer.byteLength;
    }
    fileByteCache.delete(oldestKey);
  }
  fileByteCache.set(id, entry);
  fileByteCacheTotalBytes += entry.buffer.byteLength;
}

async function fetchOneDriveFileBytes(
  itemId: string,
  expectedETag?: string,
  options?: { background?: boolean },
): Promise<{ buffer: Buffer; mimeType: string; fileName: string }> {
  const isBackground = Boolean(options?.background);
  const now = Date.now();
  const cached = fileByteCache.get(itemId);
  if (
    cached &&
    now - cached.cachedAt < FILE_CACHE_TTL_MS &&
    (!expectedETag || !cached.eTag || cached.eTag === expectedETag)
  ) {
    // Refresh LRU position
    fileByteCache.delete(itemId);
    fileByteCache.set(itemId, cached);
    return {
      buffer: cached.buffer,
      mimeType: cached.mimeType,
      fileName: cached.fileName,
    };
  }

  const existingPromise = inFlightDownloads.get(itemId);
  if (existingPromise) {
    return existingPromise;
  }

  const downloadPromise = (async () => {
    const diskCached = await readDiskFileCache(itemId, expectedETag);
    if (diskCached) {
      if (!isBackground || diskCached.buffer.byteLength <= 12 * 1024 * 1024) {
        setFileByteCache(itemId, { ...diskCached, cachedAt: Date.now() });
      }
      return {
        buffer: diskCached.buffer,
        mimeType: diskCached.mimeType,
        fileName: diskCached.fileName,
      };
    }

    const urlCached = downloadUrlCache.get(itemId);
    let dlUrl =
      urlCached &&
      urlCached.expiresAt > Date.now() &&
      (!expectedETag || !urlCached.eTag || urlCached.eTag === expectedETag)
        ? urlCached.url
        : undefined;
    let fileName = urlCached?.fileName || 'document.pdf';
    let mimeType = urlCached?.mimeType || 'application/pdf';
    let eTag = urlCached?.eTag || expectedETag;

    if (dlUrl) {
      try {
        const fastResp = await fetch(dlUrl, { signal: AbortSignal.timeout(45_000) });
        if (fastResp.ok) {
          const buffer = Buffer.from(await fastResp.arrayBuffer());
          mimeType = fastResp.headers.get('content-type') || mimeType;
          const entry: CachedFileEntry = {
            buffer,
            mimeType,
            fileName,
            eTag,
            cachedAt: Date.now(),
          };
          if (!isBackground || buffer.byteLength <= 12 * 1024 * 1024) {
            setFileByteCache(itemId, entry);
          }
          if (!isBackground || buffer.byteLength <= 60 * 1024 * 1024) {
            void writeDiskFileCache(itemId, entry);
          }
          return { buffer, mimeType, fileName };
        }
      } catch {
        // Fall through to fresh OneDrive lookup
      }
      downloadUrlCache.delete(itemId);
    }

    const headers = await getOneDriveHeaders();
    const meta = await getOneDriveItemMeta(itemId, headers);
    dlUrl = meta['@content.downloadUrl'];
    if (!dlUrl) {
      throw new Error('ไม่พบลิงก์ดาวน์โหลดไฟล์จาก OneDrive');
    }
    fileName = meta.name;
    mimeType = meta.file?.mimeType || 'application/pdf';
    eTag = meta.eTag;

    downloadUrlCache.set(itemId, {
      url: dlUrl,
      fileName,
      mimeType,
      eTag,
      expiresAt: Date.now() + DOWNLOAD_URL_TTL_MS,
    });

    const resp = await fetch(dlUrl, { signal: AbortSignal.timeout(90_000) });
    if (!resp.ok) {
      throw new Error(`ดาวน์โหลดไฟล์จาก OneDrive ไม่สำเร็จ (${resp.status})`);
    }
    const buffer = Buffer.from(await resp.arrayBuffer());
    mimeType = meta.file?.mimeType || resp.headers.get('content-type') || 'application/pdf';

    const entry: CachedFileEntry = {
      buffer,
      mimeType,
      fileName,
      eTag,
      cachedAt: Date.now(),
    };
    if (!isBackground || buffer.byteLength <= 15 * 1024 * 1024) {
      setFileByteCache(itemId, entry);
    }
    if (!isBackground || buffer.byteLength <= DISK_CACHE_MAX_FILE_BYTES) {
      void writeDiskFileCache(itemId, entry);
    }

    return { buffer, mimeType, fileName };
  })();

  inFlightDownloads.set(itemId, downloadPromise);
  try {
    return await downloadPromise;
  } finally {
    inFlightDownloads.delete(itemId);
  }
}

async function slicePrimaryPdfPages(
  buffer: Buffer,
  maxPages = 10,
): Promise<{ buffer: Buffer; wasSliced: boolean }> {
  try {
    const doc = await PDFDocument.load(buffer, { ignoreEncryption: true });
    const pageCount = doc.getPageCount();
    if (pageCount <= maxPages) {
      return { buffer, wasSliced: false };
    }
    const subDoc = await PDFDocument.create();
    const indices = Array.from({ length: maxPages }, (_, i) => i);
    const copied = await subDoc.copyPages(doc, indices);
    for (const page of copied) {
      subDoc.addPage(page);
    }
    const slicedBytes = await subDoc.save();
    return { buffer: Buffer.from(slicedBytes), wasSliced: true };
  } catch {
    return { buffer, wasSliced: false };
  }
}

async function buildGeminiMediaParts(
  ai: GoogleGenAI,
  pdfOrImages:
    | { kind: 'pdf'; buffer: Buffer; label: string }
    | { kind: 'images'; files: Array<{ buffer: Buffer; mimeType: string }> },
): Promise<{
  parts: Array<{
    inlineData?: { mimeType: string; data: string };
    fileData?: { fileUri: string; mimeType: string };
    text?: string;
  }>;
  uploadedFileName: string | null;
}> {
  const parts: Array<{
    inlineData?: { mimeType: string; data: string };
    fileData?: { fileUri: string; mimeType: string };
    text?: string;
  }> = [];
  let uploadedFileName: string | null = null;

  if (pdfOrImages.kind === 'pdf') {
    if (pdfOrImages.buffer.byteLength <= 18 * 1024 * 1024) {
      parts.push({
        inlineData: {
          mimeType: 'application/pdf',
          data: pdfOrImages.buffer.toString('base64'),
        },
      });
    } else {
      const blob = new Blob([new Uint8Array(pdfOrImages.buffer)], { type: 'application/pdf' });
      const uploaded = await Promise.race([
        ai.files.upload({
          file: blob,
          config: { mimeType: 'application/pdf', displayName: pdfOrImages.label },
        }),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('อัปโหลดไฟล์ PDF ใช้เวลานานเกินกำหนด')), 35_000),
        ),
      ]);
      if (!uploaded.uri) {
        throw new Error('อัปโหลดไฟล์ PDF ขนาดใหญ่เพื่อวิเคราะห์ไม่สำเร็จ');
      }
      uploadedFileName = uploaded.name ?? null;
      parts.push({
        fileData: {
          fileUri: uploaded.uri,
          mimeType: uploaded.mimeType || 'application/pdf',
        },
      });
    }
  } else {
    for (const { buffer, mimeType } of pdfOrImages.files) {
      parts.push({
        inlineData: {
          mimeType: mimeType.startsWith('image/') ? mimeType : 'image/jpeg',
          data: buffer.toString('base64'),
        },
      });
    }
  }

  return { parts, uploadedFileName };
}

const CAMELS_SCHEMA_VERSION = 3;

async function runGeminiStructuredExtraction(
  ai: GoogleGenAI,
  mediaParts: Array<{
    inlineData?: { mimeType: string; data: string };
    fileData?: { fileUri: string; mimeType: string };
    text?: string;
  }>,
  promptText: string,
  candidates: Array<{ model: string; thinkingLevel?: ThinkingLevel; timeoutMs: number }>,
) {
  const responseSchema = {
    type: Type.OBJECT,
    properties: {
      fiscalPeriodNote: {
        type: Type.STRING,
        description: 'งวดบัญชีและวันที่สิ้นสุดงบการเงิน เช่น ณ วันที่ 30 มิถุนายน 2569',
      },
      totalAssets: {
        type: Type.NUMBER,
        nullable: true,
        description: 'สินทรัพย์รวม (บาท) หรือ null หากอ่านไม่ได้/ไม่พบในเอกสาร',
      },
      currentAssets: {
        type: Type.NUMBER,
        nullable: true,
        description: 'สินทรัพย์หมุนเวียน (บาท) หรือ null หากอ่านไม่ได้/ไม่พบในเอกสาร',
      },
      totalLiabilities: {
        type: Type.NUMBER,
        nullable: true,
        description: 'หนี้สินรวม (บาท) หรือ null หากอ่านไม่ได้/ไม่พบในเอกสาร',
      },
      currentLiabilities: {
        type: Type.NUMBER,
        nullable: true,
        description: 'หนี้สินหมุนเวียน (บาท) หรือ null หากอ่านไม่ได้/ไม่พบในเอกสาร',
      },
      equity: {
        type: Type.NUMBER,
        nullable: true,
        description: 'ทุนของสหกรณ์/กลุ่มเกษตรกร (บาท) หรือ null หากอ่านไม่ได้/ไม่พบในเอกสาร',
      },
      reserveFund: {
        type: Type.NUMBER,
        nullable: true,
        description: 'ทุนสำรอง (บาท) หรือ null หากอ่านไม่ได้/ไม่พบในเอกสาร',
      },
      netProfit: {
        type: Type.NUMBER,
        nullable: true,
        description: 'กำไร(ขาดทุน)สุทธิ (บาท) หรือ null หากอ่านไม่ได้/ไม่พบในเอกสาร',
      },
      confidenceNote: {
        type: Type.STRING,
        description: 'หมายเหตุการตรวจสอบความสอดคล้องของยอดรวมงบดุลและงบกำไรขาดทุน',
      },
      aiSummary: {
        type: Type.STRING,
        description: 'บทวิเคราะห์ภาพรวมฐานะการเงินและผลการดำเนินงาน 2-4 ประโยค',
      },
      camelsHighlights: {
        type: Type.OBJECT,
        properties: {
          capital: { type: Type.STRING, description: 'C - ความเพียงพอของทุน (D/E และทุนสำรอง)' },
          asset: { type: Type.STRING, description: 'A - คุณภาพของสินทรัพย์และผลตอบแทน ROA' },
          management: { type: Type.STRING, description: 'M - ประสิทธิภาพการบริหารจัดการ' },
          earning: { type: Type.STRING, description: 'E - การทำกำไร ROE และผลประกอบการสุทธิ' },
          liquidity: { type: Type.STRING, description: 'L - สภาพคล่อง (Current Ratio)' },
        },
        required: ['capital', 'asset', 'management', 'earning', 'liquidity'],
      },
    },
    required: [
      'fiscalPeriodNote',
      'totalAssets',
      'currentAssets',
      'totalLiabilities',
      'currentLiabilities',
      'equity',
      'reserveFund',
      'netProfit',
      'confidenceNote',
      'aiSummary',
      'camelsHighlights',
    ],
  };

  const parts = [...mediaParts, { text: promptText }];
  let lastError: unknown = null;

  for (let i = 0; i < candidates.length; i++) {
    const candidate = candidates[i];
    if (i > 0) {
      await new Promise((r) => setTimeout(r, 700));
    }
    try {
      const response = await ai.models.generateContent({
        model: candidate.model,
        contents: { parts },
        config: {
          ...(candidate.thinkingLevel
            ? { thinkingConfig: { thinkingLevel: candidate.thinkingLevel } }
            : {}),
          httpOptions: { timeout: candidate.timeoutMs },
          responseMimeType: 'application/json',
          responseSchema,
        },
      });
      return {
        rawJson: (response.text ?? '{}').trim(),
        usedModel: candidate.model,
      };
    } catch (err) {
      lastError = err;
      const msg = err instanceof Error ? err.message : String(err);
      if (
        msg.includes('PERMISSION_DENIED') ||
        msg.includes('API_KEY_INVALID') ||
        msg.includes('API key not valid') ||
        msg.includes('403')
      ) {
        throw new Error(
          'คีย์ Gemini API ไม่ถูกต้องหรือไม่มีสิทธิ์ใช้งาน กรุณาตรวจสอบ GEMINI_API_KEY ใน Settings > Secrets',
        );
      }
      const isRetryable =
        msg.includes('429') ||
        msg.includes('RESOURCE_EXHAUSTED') ||
        msg.includes('quota') ||
        msg.includes('503') ||
        msg.includes('504') ||
        msg.includes('DEADLINE_EXCEEDED') ||
        msg.includes('UNAVAILABLE') ||
        msg.includes('high demand') ||
        msg.includes('overloaded') ||
        msg.includes('500') ||
        msg.includes('INTERNAL') ||
        msg.includes('timeout') ||
        msg.includes('AbortError') ||
        msg.includes('aborted') ||
        msg.includes('ETIMEDOUT') ||
        msg.includes('ECONNRESET');
      if (!isRetryable) {
        throw err;
      }
    }
  }

  const errMsg = lastError instanceof Error ? lastError.message : String(lastError);
  if (errMsg.includes('429') || errMsg.includes('RESOURCE_EXHAUSTED') || errMsg.includes('quota')) {
    throw new Error(
      'โควตาการใช้งาน Gemini API เต็มชั่วคราว กรุณารอสักครู่แล้วกด "ลองวิเคราะห์อีกครั้ง" หรือตรวจสอบคีย์ API ที่มี Billing ใน Settings > Secrets',
    );
  }
  if (
    errMsg.includes('503') ||
    errMsg.includes('504') ||
    errMsg.includes('DEADLINE_EXCEEDED') ||
    errMsg.includes('UNAVAILABLE') ||
    errMsg.includes('high demand') ||
    errMsg.includes('overloaded') ||
    errMsg.includes('timeout') ||
    errMsg.includes('AbortError') ||
    errMsg.includes('aborted') ||
    errMsg.includes('ETIMEDOUT')
  ) {
    throw new Error(
      'บริการ Gemini AI มีผู้ใช้งานหนาแน่นชั่วคราว กรุณารอสักครู่แล้วกด "ลองวิเคราะห์อีกครั้ง"',
    );
  }
  throw lastError instanceof Error ? lastError : new Error(errMsg);
}

async function analyzeCamelsWithGemini(
  item: FinancialItem,
  onProgress?: (percent: number, stage: string) => void,
  options?: { background?: boolean },
): Promise<CamelsAnalysisResult> {
  const ai = getGeminiClient();
  const uploadedFiles: string[] = [];
  const isBackground = Boolean(options?.background);
  const reportProgress = (percent: number, stage: string) => {
    onProgress?.(percent, stage);
  };

  const promptText = `คุณคือผู้เชี่ยวชาญการตรวจสอบบัญชีสหกรณ์และวิเคราะห์อัตราส่วน CAMELS (กรมตรวจบัญชีสหกรณ์)
อ่านเอกสารงบการเงินของ "${item.cleanName}" (${item.categoryLabel}) ปี พ.ศ. ${item.yearBE} จากงบแสดงฐานะการเงิน (งบดุล) งบกำไรขาดทุน งบแสดงการเปลี่ยนแปลงทุนของสหกรณ์ และหมายเหตุประกอบงบการเงินทุกหน้าที่แนบมาอย่างละเอียด

กฎสำคัญสูงสุด (ต้องปฏิบัติตามอย่างเคร่งครัด):
- ห้ามเดาหรือสุ่มตัวเลขเองโดยเด็ดขาด
- ห้ามใส่เลข 0 เมื่ออ่านตัวเลขไม่ออก ภาพไม่ชัด หรือไม่พบบรรทัดรายการนั้นในเอกสารที่แนบ — ให้ส่งค่า null เสมอ!
- ใส่เลข 0 ได้เฉพาะกรณีที่เห็นตัวเลข "0", "0.00" หรือขีด "-" ปรากฏจริงอย่างชัดเจนในคอลัมน์ปีปัจจุบัน หรือกรณีที่งบแสดงฐานะการเงินระบุว่าไม่มีหนี้สิน (สินทรัพย์รวม = ทุนของสหกรณ์) ให้ส่ง 0 สำหรับ totalLiabilities และ currentLiabilities
- อ่านเฉพาะคอลัมน์ "ปีปัจจุบัน" (คอลัมน์ฝั่งซ้ายในตารางเปรียบเทียบ 2 ปี ห้ามนำตัวเลขปีก่อนมาใส่) หน่วยเป็น "บาท" เต็ม (ขาดทุนสุทธิหรือทุนติดลบให้ใส่เครื่องหมายลบ)
- งบแสดงฐานะการเงินอาจอยู่ต่อเนื่องกัน 2 หน้า (เช่น หน้าหนึ่งเป็นสินทรัพย์ อีกหน้าหนึ่งเป็นหนี้สินและทุนของสหกรณ์) โปรดอ่านให้ครบทุกหน้าก่อนสรุปค่า

ตัวเลขที่ต้องการ (ดึงตรงตามบรรทัดยอดรวมในงบการเงิน):
1. totalAssets: ยอด "รวมสินทรัพย์" (หรือสินทรัพย์รวม)
2. currentAssets: ยอด "รวมสินทรัพย์หมุนเวียน"
3. totalLiabilities: ยอด "รวมหนี้สิน" (ในหมวดหนี้สินและทุนของสหกรณ์ — ไม่ใช่ "รวมหนี้สินและทุนของสหกรณ์")
4. currentLiabilities: ยอด "รวมหนี้สินหมุนเวียน"
5. equity: ยอด "รวมทุนของสหกรณ์" (หรือรวมทุนของกลุ่มเกษตรกร/ส่วนของสมาชิก — ไม่ใช่ยอดรวมหนี้สินและทุน)
6. reserveFund: ยอด "ทุนสำรอง" (หรือ "ทุนสำรองตามข้อบังคับ" / "สำรองตามกฎหมาย" ในหมวดทุนของสหกรณ์ งบแสดงการเปลี่ยนแปลงทุนของสหกรณ์ หรือหมายเหตุประกอบงบการเงิน)
7. netProfit: ยอด "กำไร(ขาดทุน)สุทธิ" ประจำปี (จากงบกำไรขาดทุน หรือในหมวดทุนของสหกรณ์)

ตรวจสอบสมการงบดุล: สินทรัพย์รวม ต้องสอดคล้องกับ หนี้สินรวม + ทุนของสหกรณ์ หากรายการใดไม่พบในเอกสารทั้งฉบับจริง ๆ ให้ส่ง null และสรุปผล CAMELS เป็นภาษาไทยกระชับ (aiSummary 1-2 ประโยค, camelsHighlights ด้านละ 1 ประโยคสั้น; ถ้าข้อมูลหลักเป็น null ให้ระบุชัดเจนใน confidenceNote ว่ารายการใดไม่สามารถดึงข้อมูลได้)`;

  const toNullableNumber = (val: unknown): number | null => {
    if (val === null || val === undefined || val === '') return null;
    const num = typeof val === 'number' ? val : Number(val);
    return Number.isFinite(num) ? num : null;
  };

  const parseResult = (rawJson: string, usedModel: string): CamelsAnalysisResult => {
    const parsed = JSON.parse(rawJson) as {
      fiscalPeriodNote: string;
      totalAssets: number | null;
      currentAssets: number | null;
      totalLiabilities: number | null;
      currentLiabilities: number | null;
      equity: number | null;
      reserveFund: number | null;
      netProfit: number | null;
      confidenceNote: string;
      aiSummary: string;
      camelsHighlights: {
        capital: string;
        asset: string;
        management: string;
        earning: string;
        liquidity: string;
      };
    };

    const figures: CamelsExtractedFigures = {
      totalAssets: toNullableNumber(parsed.totalAssets),
      currentAssets: toNullableNumber(parsed.currentAssets),
      totalLiabilities: toNullableNumber(parsed.totalLiabilities),
      currentLiabilities: toNullableNumber(parsed.currentLiabilities),
      equity: toNullableNumber(parsed.equity),
      reserveFund: toNullableNumber(parsed.reserveFund),
      netProfit: toNullableNumber(parsed.netProfit),
    };

    if (
      figures.totalAssets !== null &&
      figures.equity !== null &&
      figures.totalLiabilities === null &&
      Math.abs(figures.totalAssets - figures.equity) <=
        Math.max(10, figures.totalAssets * 0.005)
    ) {
      figures.totalLiabilities = 0;
      if (figures.currentLiabilities === null) {
        figures.currentLiabilities = 0;
      }
    }

    const hasCoreFigures =
      figures.totalAssets !== null &&
      figures.totalLiabilities !== null &&
      figures.equity !== null;

    const balanceCheckDiff = hasCoreFigures
      ? Math.abs(figures.totalAssets! - (figures.totalLiabilities! + figures.equity!))
      : null;

    const isBalanced =
      hasCoreFigures &&
      figures.totalAssets! > 0 &&
      balanceCheckDiff !== null &&
      balanceCheckDiff <= Math.max(10, figures.totalAssets! * 0.005);

    return {
      itemId: item.id,
      cooperativeName: item.cleanName,
      yearBE: item.yearBE,
      fiscalPeriodNote: parsed.fiscalPeriodNote || `ปีบัญชี พ.ศ. ${item.yearBE}`,
      figures,
      balanceCheckDiff,
      isBalanced,
      schemaVersion: CAMELS_SCHEMA_VERSION,
      confidenceNote: parsed.confidenceNote || '',
      aiSummary: parsed.aiSummary || '',
      camelsHighlights: parsed.camelsHighlights,
      analyzedAt: new Date().toISOString(),
      modelUsed: usedModel,
      fromCache: false,
    };
  };

  const scoreExtraction = (res: CamelsAnalysisResult): number => {
    const vals = Object.values(res.figures);
    const nonNullCount = vals.filter((v) => v !== null).length;
    const nonZeroCount = vals.filter((v) => v !== null && v !== 0).length;
    return (res.isBalanced ? 100 : 0) + nonNullCount * 10 + nonZeroCount * 2;
  };

  try {
    const fastCandidates: Array<{ model: string; thinkingLevel?: ThinkingLevel; timeoutMs: number }> =
      isBackground
        ? [{ model: 'gemini-3.1-flash-lite', timeoutMs: 35_000 }]
        : [
            { model: 'gemini-3.1-flash-lite', timeoutMs: 35_000 },
            { model: 'gemini-4-hydrogen', thinkingLevel: ThinkingLevel.LOW, timeoutMs: 42_000 },
          ];

    const withProgressHeartbeat = async <T>(
      startPct: number,
      maxPct: number,
      stage: string,
      fn: () => Promise<T>,
    ): Promise<T> => {
      let current = startPct;
      reportProgress(current, stage);
      const timer = setInterval(() => {
        if (current < maxPct) {
          current = Math.min(maxPct, current + 3);
          reportProgress(current, stage);
        }
      }, 2200);
      try {
        return await fn();
      } finally {
        clearInterval(timer);
      }
    };

    if (item.fileType === 'pdf') {
      reportProgress(12, 'กำลังดาวน์โหลดไฟล์งบการเงินจาก OneDrive...');
      const { buffer: fullBuffer } = await fetchOneDriveFileBytes(item.id, item.eTag, {
        background: isBackground,
      });
      reportProgress(28, 'กำลังเตรียมหน้าเอกสารงบแสดงฐานะการเงินและงบกำไรขาดทุน...');
      const primaryPages =
        fullBuffer.byteLength <= 12 * 1024 * 1024
          ? 10
          : fullBuffer.byteLength <= 25 * 1024 * 1024
            ? 8
            : 6;
      let { buffer: primaryBuffer, wasSliced } = await slicePrimaryPdfPages(
        fullBuffer,
        primaryPages,
      );
      if (primaryBuffer.byteLength > 18 * 1024 * 1024) {
        const smaller = await slicePrimaryPdfPages(fullBuffer, 4);
        if (smaller.buffer.byteLength < primaryBuffer.byteLength) {
          primaryBuffer = smaller.buffer;
          wasSliced = true;
        }
      }

      reportProgress(40, 'กำลังส่งเอกสารเข้าสู่ระบบอ่านตัวเลขทางบัญชี...');
      const primaryMedia = await buildGeminiMediaParts(ai, {
        kind: 'pdf',
        buffer: primaryBuffer,
        label: item.cleanName,
      });
      if (primaryMedia.uploadedFileName) uploadedFiles.push(primaryMedia.uploadedFileName);

      const primaryOut = await withProgressHeartbeat(
        52,
        74,
        'กำลังดึงตัวเลขสินทรัพย์ หนี้สิน ทุนสำรอง และกำไรสุทธิ...',
        () =>
          runGeminiStructuredExtraction(
            ai,
            primaryMedia.parts,
            promptText,
            fastCandidates,
          ),
      );
      reportProgress(80, 'กำลังตรวจสอบความสอดคล้องของงบดุล...');
      const primaryResult = parseResult(primaryOut.rawJson, primaryOut.usedModel);

      const hasAnyNull = Object.values(primaryResult.figures).some((v) => v === null);
      const suspiciousZeros =
        primaryResult.figures.totalLiabilities === 0 &&
        primaryResult.figures.currentLiabilities === 0 &&
        primaryResult.figures.reserveFund === 0;

      // Return immediately only if balanced, complete, and no suspicious all-zero liabilities/reserve
      if ((primaryResult.isBalanced && !hasAnyNull && !suspiciousZeros) || !wasSliced) {
        reportProgress(96, 'กำลังคำนวณอัตราส่วนทางการเงิน CAMELS...');
        return primaryResult;
      }

      // Verify against the FULL PDF (when <= 18MB inline) or up to 35 pages so multi-page reports are never cut off before Liabilities/Equity/Notes
      reportProgress(78, 'กำลังตรวจสอบเอกสารงบการเงินฉบับเต็มเพื่อความครบถ้วน...');
      let expandedBuffer: Buffer = fullBuffer;
      if (fullBuffer.byteLength > 18 * 1024 * 1024) {
        const sliced35 = await slicePrimaryPdfPages(fullBuffer, 35);
        expandedBuffer = sliced35.buffer;
        if (expandedBuffer.byteLength > 35 * 1024 * 1024) {
          const sliced22 = await slicePrimaryPdfPages(fullBuffer, 22);
          expandedBuffer = sliced22.buffer;
        }
      }
      if (expandedBuffer.byteLength > 38 * 1024 * 1024) {
        reportProgress(96, 'กำลังคำนวณอัตราส่วนทางการเงิน CAMELS...');
        return primaryResult;
      }
      const fullMedia = await buildGeminiMediaParts(ai, {
        kind: 'pdf',
        buffer: expandedBuffer,
        label: `${item.cleanName}-full`,
      });
      if (fullMedia.uploadedFileName) uploadedFiles.push(fullMedia.uploadedFileName);

      const verifyCandidates: Array<{ model: string; thinkingLevel?: ThinkingLevel; timeoutMs: number }> =
        isBackground
          ? [{ model: 'gemini-3.1-flash-lite', timeoutMs: 42_000 }]
          : [
              { model: 'gemini-3.1-flash-lite', timeoutMs: 42_000 },
              { model: 'gemini-4-hydrogen', thinkingLevel: ThinkingLevel.LOW, timeoutMs: 45_000 },
            ];
      try {
        const fullOut = await withProgressHeartbeat(
          84,
          94,
          'กำลังทวนสอบตัวเลขกับสมการงบดุล...',
          () =>
            runGeminiStructuredExtraction(
              ai,
              fullMedia.parts,
              promptText,
              verifyCandidates,
            ),
        );
        const fullResult = parseResult(fullOut.rawJson, fullOut.usedModel);
        reportProgress(96, 'กำลังคำนวณอัตราส่วนทางการเงิน CAMELS...');
        return scoreExtraction(fullResult) >= scoreExtraction(primaryResult)
          ? fullResult
          : primaryResult;
      } catch {
        reportProgress(96, 'กำลังคำนวณอัตราส่วนทางการเงิน CAMELS...');
        return primaryResult;
      }
    } else if (item.imageChildren && item.imageChildren.length > 0) {
      reportProgress(15, 'กำลังดาวน์โหลดภาพงบการเงินจาก OneDrive...');
      const pageSubset = item.imageChildren.slice(0, 8);
      const imageFiles = await Promise.all(
        pageSubset.map((img) => fetchOneDriveFileBytes(img.id, undefined, { background: isBackground })),
      );
      reportProgress(42, 'กำลังเตรียมภาพงบการเงินเข้าสู่ระบบวิเคราะห์...');
      const media = await buildGeminiMediaParts(ai, { kind: 'images', files: imageFiles });
      const out = await withProgressHeartbeat(
        52,
        88,
        'กำลังดึงตัวเลขสินทรัพย์ หนี้สิน ทุนสำรอง และกำไรสุทธิ...',
        () => runGeminiStructuredExtraction(ai, media.parts, promptText, fastCandidates),
      );
      reportProgress(94, 'กำลังตรวจสอบความสอดคล้องของงบดุลและคำนวณ CAMELS...');
      return parseResult(out.rawJson, out.usedModel);
    } else {
      throw new Error('ไม่พบไฟล์เอกสารงบการเงินสำหรับวิเคราะห์');
    }
  } finally {
    for (const name of uploadedFiles) {
      ai.files.delete({ name }).catch(() => {});
    }
  }
}

function emitCamelsProgress(id: string, percent: number, stage: string): void {
  inFlightCamelsProgress.set(id, { percent, stage });
  const listeners = inFlightCamelsListeners.get(id);
  if (listeners) {
    for (const fn of listeners) {
      try {
        fn(percent, stage);
      } catch {
        // Ignore closed listener
      }
    }
  }
}

function getNextPrewarmCandidates(limit = 2): FinancialItem[] {
  const now = Date.now();
  const eligible = store.cachedItems.filter(
    (item) =>
      !isItemCamelsCached(item) &&
      !inFlightCamels.has(item.id) &&
      !prewarmActiveIds.has(item.id) &&
      (prewarmFailureCount.get(item.id) ?? 0) < 4 &&
      (prewarmRetryAfter.get(item.id) ?? 0) <= now,
  );
  if (eligible.length === 0) return [];

  const eligibleById = new Map(eligible.map((item) => [item.id, item]));
  const picked: FinancialItem[] = [];
  const pickedIds = new Set<string>();

  // Prioritize newly uploaded or recently modified files first
  for (let i = 0; i < priorityPrewarmIds.length && picked.length < limit; i++) {
    const pid = priorityPrewarmIds[i];
    const hit = eligibleById.get(pid);
    if (hit && !pickedIds.has(hit.id)) {
      picked.push(hit);
      pickedIds.add(hit.id);
    }
  }
  if (picked.length >= limit) {
    return picked.slice(0, limit);
  }

  const candidates = eligible.filter((item) => !pickedIds.has(item.id));

  // Group by yearBE so we can interleave prewarming across all years (2569, 2568, 2567, 2566)
  const byYear = new Map<number, FinancialItem[]>();
  for (const it of candidates) {
    const list = byYear.get(it.yearBE) ?? [];
    list.push(it);
    byYear.set(it.yearBE, list);
  }

  const sortedYears = Array.from(byYear.keys()).sort((a, b) => b - a);
  for (const list of byYear.values()) {
    list.sort((a, b) => {
      if (a.category !== b.category) return a.category === 'coop' ? -1 : 1;
      return (
        new Date(b.lastModifiedDateTime).getTime() - new Date(a.lastModifiedDateTime).getTime()
      );
    });
  }

  const interleaved: FinancialItem[] = [...picked];
  let added = true;
  while (added && interleaved.length < limit * 4) {
    added = false;
    for (const yr of sortedYears) {
      const list = byYear.get(yr);
      if (list && list.length > 0) {
        interleaved.push(list.shift()!);
        added = true;
        if (interleaved.length >= limit) break;
      }
    }
  }

  if (interleaved.length === picked.length && candidates.length > 0) {
    candidates.sort((a, b) => {
      if (b.yearBE !== a.yearBE) return b.yearBE - a.yearBE;
      if (a.category !== b.category) return a.category === 'coop' ? -1 : 1;
      return (
        new Date(b.lastModifiedDateTime).getTime() - new Date(a.lastModifiedDateTime).getTime()
      );
    });
    return [...picked, ...candidates].slice(0, limit);
  }

  return interleaved.slice(0, limit);
}

async function isItemFilesDiskCached(item: FinancialItem): Promise<boolean> {
  if (item.fileType === 'pdf') {
    if (item.sizeBytes > DISK_CACHE_MAX_FILE_BYTES) return true;
    if (fileByteCache.has(item.id)) return true;
    return hasDiskFileCache(item.id, item.eTag);
  }
  if (item.imageChildren && item.imageChildren.length > 0) {
    for (const img of item.imageChildren) {
      if (!fileByteCache.has(img.id) && !(await hasDiskFileCache(img.id))) {
        return false;
      }
    }
    return true;
  }
  return true;
}

async function getNextPdfPrewarmCandidate(): Promise<FinancialItem | null> {
  const now = Date.now();
  const byId = new Map(store.cachedItems.map((x) => [x.id, x]));

  // Drain priority queue first (newly uploaded or changed OneDrive files)
  while (priorityPdfIds.length > 0) {
    const pid = priorityPdfIds[0];
    const item = byId.get(pid);
    if (!item) {
      priorityPdfIds.shift();
      continue;
    }
    if (
      pdfPrewarmActiveIds.has(item.id) ||
      (pdfPrewarmFailureCount.get(item.id) ?? 0) >= 4 ||
      (pdfPrewarmRetryAfter.get(item.id) ?? 0) > now
    ) {
      priorityPdfIds.shift();
      continue;
    }
    if (await isItemFilesDiskCached(item)) {
      priorityPdfIds.shift();
      continue;
    }
    return item;
  }

  // Otherwise pick newest items by year & modification date that are not yet cached on disk
  const ordered = [...store.cachedItems]
    .filter(
      (item) =>
        !pdfPrewarmActiveIds.has(item.id) &&
        item.sizeBytes <= DISK_CACHE_MAX_FILE_BYTES &&
        (pdfPrewarmFailureCount.get(item.id) ?? 0) < 4 &&
        (pdfPrewarmRetryAfter.get(item.id) ?? 0) <= now,
    )
    .sort((a, b) => {
      if (b.yearBE !== a.yearBE) return b.yearBE - a.yearBE;
      return (
        new Date(b.lastModifiedDateTime).getTime() - new Date(a.lastModifiedDateTime).getTime()
      );
    });

  for (const item of ordered) {
    if (!(await isItemFilesDiskCached(item))) {
      return item;
    }
  }
  return null;
}

function kickPdfPrewarmWorker(): void {
  if (pdfPrewarmWorkerRunning || store.cachedItems.length === 0) return;
  pdfPrewarmWorkerRunning = true;

  const runPdfWorker = async () => {
    while (true) {
      if (activeUserFileRequests > 0) {
        await new Promise((r) => setTimeout(r, 800));
        continue;
      }

      const item = await getNextPdfPrewarmCandidate();
      if (!item) break;

      pdfPrewarmActiveIds.add(item.id);
      try {
        if (item.fileType === 'pdf') {
          await fetchOneDriveFileBytes(item.id, item.eTag, { background: true });
        } else if (item.imageChildren && item.imageChildren.length > 0) {
          for (const img of item.imageChildren) {
            if (!(await hasDiskFileCache(img.id))) {
              await fetchOneDriveFileBytes(img.id, undefined, { background: true });
            }
          }
        }
        pdfPrewarmFailureCount.delete(item.id);
        pdfPrewarmRetryAfter.delete(item.id);
        const idx = priorityPdfIds.indexOf(item.id);
        if (idx !== -1) priorityPdfIds.splice(idx, 1);

        await new Promise((r) => setTimeout(r, 350));
      } catch {
        const fails = (pdfPrewarmFailureCount.get(item.id) ?? 0) + 1;
        pdfPrewarmFailureCount.set(item.id, fails);
        pdfPrewarmRetryAfter.set(item.id, Date.now() + fails * 120_000);
        const idx = priorityPdfIds.indexOf(item.id);
        if (idx !== -1) priorityPdfIds.splice(idx, 1);
      } finally {
        pdfPrewarmActiveIds.delete(item.id);
      }
    }
  };

  void runPdfWorker().finally(() => {
    pdfPrewarmWorkerRunning = false;
    if (priorityPdfIds.length > 0) {
      setTimeout(() => kickPdfPrewarmWorker(), 2_000);
    }
  });
}

const PREWARM_CONCURRENCY = 1;

function kickCamelsPrewarmWorker(): void {
  if (prewarmWorkerRunning || !process.env.GEMINI_API_KEY) return;
  if (getNextPrewarmCandidates(1).length === 0) return;

  prewarmWorkerRunning = true;

  const runWorkerSlot = async (slotIndex: number) => {
    if (slotIndex > 0) {
      await new Promise((r) => setTimeout(r, slotIndex * 700));
    }

    while (true) {
      if (!process.env.GEMINI_API_KEY) break;

      if (activeUserCamelsCount > 0 || Date.now() < globalPrewarmCooldownUntil) {
        await new Promise((r) => setTimeout(r, 1500));
        continue;
      }

      const [item, nextItem] = getNextPrewarmCandidates(2);
      if (!item) break;

      prewarmActiveIds.add(item.id);

      // Overlap OneDrive download of the upcoming PDF while Gemini processes the current item
      if (nextItem && nextItem.fileType === 'pdf' && nextItem.sizeBytes <= DISK_CACHE_MAX_FILE_BYTES) {
        void fetchOneDriveFileBytes(nextItem.id, nextItem.eTag, { background: true }).catch(
          () => {},
        );
      }

      try {
        let pending = inFlightCamels.get(item.id);
        if (!pending) {
          pending = analyzeCamelsWithGemini(
            item,
            (percent, stage) => {
              emitCamelsProgress(item.id, percent, stage);
            },
            { background: true },
          ).finally(() => {
            if (inFlightCamels.get(item.id) === pending) {
              inFlightCamels.delete(item.id);
            }
            inFlightCamelsProgress.delete(item.id);
          });
          inFlightCamels.set(item.id, pending);
        }

        const result = await pending;
        store.camelsCache[item.id] = {
          eTag: item.eTag,
          lastModifiedDateTime: item.lastModifiedDateTime,
          sizeBytes: item.sizeBytes,
          result,
        };
        const pIdx = priorityPrewarmIds.indexOf(item.id);
        if (pIdx !== -1) priorityPrewarmIds.splice(pIdx, 1);
        prewarmFailureCount.delete(item.id);
        prewarmRetryAfter.delete(item.id);
        prewarmCooldownMs = 12_000;
        broadcastSSE('camels_cached', { id: item.id });
        void saveStore();

        await new Promise((r) => setTimeout(r, 6_500));
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const isQuota =
          msg.includes('โควตา') ||
          msg.includes('429') ||
          msg.includes('RESOURCE_EXHAUSTED') ||
          msg.includes('quota');
        const isBusy =
          msg.includes('หนาแน่น') ||
          msg.includes('503') ||
          msg.includes('504');
        const isAuth =
          msg.includes('GEMINI_API_KEY') ||
          msg.includes('403') ||
          msg.includes('PERMISSION_DENIED') ||
          msg.includes('API_KEY_INVALID');

        if (isAuth) {
          globalPrewarmCooldownUntil = Date.now() + 3_600_000;
          break;
        } else if (isQuota) {
          globalPrewarmCooldownUntil = Date.now() + 30 * 60_000; // Pause background prewarm 30 mins when quota is reached
          prewarmCooldownMs = Math.min(3_600_000, prewarmCooldownMs * 3);
        } else if (isBusy) {
          globalPrewarmCooldownUntil = Date.now() + 180_000; // Pause 3 mins when service is temporarily busy
          prewarmCooldownMs = Math.min(600_000, prewarmCooldownMs * 2);
        } else {
          const fails = (prewarmFailureCount.get(item.id) ?? 0) + 1;
          prewarmFailureCount.set(item.id, fails);
          prewarmRetryAfter.set(item.id, Date.now() + fails * 120_000);
        }
      } finally {
        prewarmActiveIds.delete(item.id);
      }
    }
  };

  void Promise.all(
    Array.from({ length: PREWARM_CONCURRENCY }, (_, idx) => runWorkerSlot(idx)),
  ).finally(async () => {
    await saveStore();
    prewarmWorkerRunning = false;
    if (getNextPrewarmCandidates(1).length > 0) {
      setTimeout(() => kickCamelsPrewarmWorker(), 5_000);
    }
  });
}

// ---------- Express App ----------

async function startServer(): Promise<void> {
  await loadStore();

  const app = express();
  app.use(express.json({ limit: '2mb' }));

  // SSE endpoint for real-time updates (new files/folders & live view counts)
  app.get('/api/events', (req: Request, res: Response) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    sseClients.add(res);
    res.write(
      `event: connected\ndata: ${JSON.stringify({ ok: true, appVersion: APP_BOOT_VERSION })}\n\n`,
    );

    const keepAlive = setInterval(() => {
      try {
        res.write(': keepalive\n\n');
      } catch {
        clearInterval(keepAlive);
      }
    }, 25_000);

    req.on('close', () => {
      clearInterval(keepAlive);
      sseClients.delete(res);
    });
  });

  // Main directory endpoint
  app.get('/api/directory', async (_req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      if (store.cachedItems.length === 0) {
        await syncFromOneDrive('startup');
      }
      res.json(buildDirectoryPayload());
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'ไม่สามารถโหลดข้อมูลจากฐานข้อมูลได้',
      });
    }
  });

  // Manual trigger to re-sync immediately with OneDrive
  app.post('/api/sync', async (_req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      await syncFromOneDrive('manual');
      res.json(buildDirectoryPayload());
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'ซิงค์ข้อมูลจาก OneDrive ไม่สำเร็จ',
      });
    }
  });

  // Increment view count (does NOT modify lastModifiedDateTime)
  app.post('/api/items/:id/view', async (req: Request, res: Response) => {
    const id = String(req.params.id || '').trim();
    if (!id) {
      res.status(400).json({ error: 'Missing document id' });
      return;
    }
    const nextViews = (store.views[id] ?? 0) + 1;
    store.views[id] = nextViews;
    await saveStore();
    broadcastSSE('view_updated', { id, views: nextViews });
    res.json({ id, views: nextViews });
  });

  // Resolve direct OneDrive CDN source + cache status so browser can fetch directly without double-hop
  app.get('/api/items/:id/source', async (req: Request, res: Response) => {
    const id = String(req.params.id || '').trim();
    if (!id) {
      res.status(400).json({ error: 'Missing item id' });
      return;
    }

    const knownItem = store.cachedItems.find((x) => x.id === id);
    const versionTag = encodeURIComponent(knownItem?.eTag || knownItem?.lastModifiedDateTime || '1');
    const proxyUrl = `/api/items/${encodeURIComponent(id)}/content?v=${versionTag}`;

    // Handle multi-image folders by returning cached/fresh direct CDN URLs per image
    if (knownItem?.fileType === 'images' && knownItem.imageChildren?.length) {
      const imageUrls: Record<string, string> = {};
      for (const img of knownItem.imageChildren) {
        const cachedImgUrl = downloadUrlCache.get(img.id);
        if (cachedImgUrl && cachedImgUrl.expiresAt > Date.now()) {
          imageUrls[img.id] = cachedImgUrl.url;
        }
      }
      res.json({
        cached: false,
        directUrl: null,
        proxyUrl,
        imageUrls,
        sizeBytes: knownItem.sizeBytes,
      });
      return;
    }

    const memCached = fileByteCache.get(id);
    const hasMemCache = Boolean(
      memCached &&
        Date.now() - memCached.cachedAt < FILE_CACHE_TTL_MS &&
        (!knownItem?.eTag || !memCached.eTag || memCached.eTag === knownItem.eTag),
    );
    if (hasMemCache) {
      res.json({
        cached: true,
        directUrl: null,
        proxyUrl,
        sizeBytes: knownItem?.sizeBytes ?? memCached?.buffer.byteLength ?? 0,
      });
      return;
    }

    // Check disk cache existence quickly via stat (do not block reading full bytes into RAM here)
    let hasDiskCache = false;
    try {
      const key = getDiskCacheKey(id);
      const metaRaw = await fs.readFile(path.join(DISK_CACHE_DIR, `${key}.meta.json`), 'utf8');
      const meta = JSON.parse(metaRaw) as { eTag?: string };
      if (!knownItem?.eTag || !meta.eTag || meta.eTag === knownItem.eTag) {
        await fs.access(path.join(DISK_CACHE_DIR, `${key}.bin`));
        hasDiskCache = true;
      }
    } catch {
      hasDiskCache = false;
    }

    if (hasDiskCache) {
      res.json({
        cached: true,
        directUrl: null,
        proxyUrl,
        sizeBytes: knownItem?.sizeBytes ?? 0,
      });
      return;
    }

    let directUrl: string | null = null;
    const urlCached = downloadUrlCache.get(id);
    if (
      urlCached &&
      urlCached.expiresAt > Date.now() &&
      (!knownItem?.eTag || !urlCached.eTag || urlCached.eTag === knownItem.eTag)
    ) {
      directUrl = urlCached.url;
    } else {
      try {
        const headers = await getOneDriveHeaders();
        const meta = await getOneDriveItemMeta(id, headers);
        if (meta['@content.downloadUrl']) {
          directUrl = meta['@content.downloadUrl'];
          downloadUrlCache.set(id, {
            url: directUrl,
            fileName: meta.name,
            mimeType: meta.file?.mimeType || 'application/pdf',
            eTag: meta.eTag,
            expiresAt: Date.now() + DOWNLOAD_URL_TTL_MS,
          });
        }
      } catch {
        directUrl = null;
      }
    }

    // Quietly warm server cache in background for PDFs so subsequent views/CAMELS clicks are instant
    if (!knownItem?.sizeBytes || knownItem.sizeBytes <= DISK_CACHE_MAX_FILE_BYTES) {
      void fetchOneDriveFileBytes(id, knownItem?.eTag).catch(() => {});
    }

    res.json({
      cached: false,
      directUrl,
      proxyUrl,
      sizeBytes: knownItem?.sizeBytes ?? 0,
    });
  });

  // Proxy PDF / image bytes from OneDrive with HTTP Range (206) & streaming support
  app.get('/api/items/:id/content', async (req: Request, res: Response) => {
    const id = String(req.params.id || '').trim();
    const downloadMode = req.query.download === '1';
    if (!id) {
      res.status(400).json({ error: 'Missing item id' });
      return;
    }

    const rangeHeader = typeof req.headers.range === 'string' ? req.headers.range : undefined;
    const knownItem = store.cachedItems.find((x) => x.id === id);

    const parseByteRange = (
      header: string,
      totalSize: number,
    ): { start: number; end: number } | 'invalid' => {
      const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
      if (!match) return 'invalid';
      const [, rawStart, rawEnd] = match;
      if (!rawStart && !rawEnd) return 'invalid';

      let start: number;
      let end: number;
      if (!rawStart) {
        const suffixLen = Number(rawEnd);
        if (!Number.isFinite(suffixLen) || suffixLen <= 0) return 'invalid';
        start = Math.max(0, totalSize - suffixLen);
        end = totalSize - 1;
      } else {
        start = Number(rawStart);
        end = rawEnd ? Number(rawEnd) : totalSize - 1;
      }
      if (
        !Number.isFinite(start) ||
        !Number.isFinite(end) ||
        start < 0 ||
        start >= totalSize ||
        end < start
      ) {
        return 'invalid';
      }
      return { start, end: Math.min(end, totalSize - 1) };
    };

    const sendFromBuffer = (buffer: Buffer, mimeType: string, fileName: string) => {
      const total = buffer.byteLength;
      const safeFilename = encodeURIComponent(fileName);
      res.setHeader('Content-Type', mimeType);
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader(
        'Content-Disposition',
        `${downloadMode ? 'attachment' : 'inline'}; filename*=UTF-8''${safeFilename}`,
      );
      res.setHeader('Cache-Control', 'private, max-age=600');

      if (rangeHeader) {
        const parsed = parseByteRange(rangeHeader, total);
        if (parsed === 'invalid') {
          res.status(416).setHeader('Content-Range', `bytes */${total}`).end();
          return;
        }
        const chunk = buffer.subarray(parsed.start, parsed.end + 1);
        res.status(206);
        res.setHeader('Content-Range', `bytes ${parsed.start}-${parsed.end}/${total}`);
        res.setHeader('Content-Length', String(chunk.byteLength));
        res.send(chunk);
        return;
      }

      res.setHeader('Content-Length', String(total));
      res.send(buffer);
    };

    activeUserFileRequests++;
    try {
      // 1. Fast path: RAM cache or Disk cache
      const memCached = fileByteCache.get(id);
      if (
        memCached &&
        Date.now() - memCached.cachedAt < FILE_CACHE_TTL_MS &&
        (!knownItem?.eTag || !memCached.eTag || memCached.eTag === knownItem.eTag)
      ) {
        fileByteCache.delete(id);
        fileByteCache.set(id, memCached);
        sendFromBuffer(memCached.buffer, memCached.mimeType, memCached.fileName);
        return;
      }

      const diskCached = await readDiskFileCache(id, knownItem?.eTag);
      if (diskCached) {
        setFileByteCache(id, { ...diskCached, cachedAt: Date.now() });
        sendFromBuffer(diskCached.buffer, diskCached.mimeType, diskCached.fileName);
        return;
      }

      // 1b. For PDFs/files <= 18MB, coalesce through fetchOneDriveFileBytes so pdf.js never floods OneDrive with concurrent Range requests
      if (!downloadMode && (!knownItem?.sizeBytes || knownItem.sizeBytes <= 18 * 1024 * 1024)) {
        const fetched = await fetchOneDriveFileBytes(id, knownItem?.eTag);
        sendFromBuffer(fetched.buffer, fetched.mimeType, fetched.fileName);
        return;
      }

      // 2. Stream / proxy Range directly from OneDrive with instant TTFB and retry
      const resolveUrl = async (forceRefresh: boolean) => {
        if (!forceRefresh) {
          const urlCached = downloadUrlCache.get(id);
          if (
            urlCached &&
            urlCached.expiresAt > Date.now() &&
            (!knownItem?.eTag || !urlCached.eTag || urlCached.eTag === knownItem.eTag)
          ) {
            return {
              dlUrl: urlCached.url,
              fileName: urlCached.fileName,
              mimeType: urlCached.mimeType,
              eTag: urlCached.eTag,
            };
          }
        }
        const headers = await getOneDriveHeaders();
        const meta = await getOneDriveItemMeta(id, headers);
        const dlUrl = meta['@content.downloadUrl'];
        if (!dlUrl) {
          throw new Error('ไม่พบลิงก์ดาวน์โหลดไฟล์จาก OneDrive');
        }
        const info = {
          dlUrl,
          fileName: meta.name,
          mimeType: meta.file?.mimeType || 'application/pdf',
          eTag: meta.eTag,
        };
        downloadUrlCache.set(id, {
          url: info.dlUrl,
          fileName: info.fileName,
          mimeType: info.mimeType,
          eTag: info.eTag,
          expiresAt: Date.now() + DOWNLOAD_URL_TTL_MS,
        });
        return info;
      };

      const upstreamController = new AbortController();
      let clientClosed = false;
      res.on('close', () => {
        if (!res.writableEnded) {
          clientClosed = true;
          upstreamController.abort();
        }
      });

      const fetchUpstream = async (url: string) => {
        const reqHeaders: Record<string, string> = {};
        if (rangeHeader) {
          reqHeaders.Range = rangeHeader;
        }
        return fetch(url, {
          headers: reqHeaders,
          signal: AbortSignal.any([upstreamController.signal, AbortSignal.timeout(60_000)]),
        });
      };

      let target = await resolveUrl(false);
      if (rangeHeader && (!knownItem?.sizeBytes || knownItem.sizeBytes <= DISK_CACHE_MAX_FILE_BYTES)) {
        void fetchOneDriveFileBytes(id, knownItem?.eTag).catch(() => {});
      }
      let upstreamResp = await fetchUpstream(target.dlUrl);
      if (
        (!upstreamResp.ok && upstreamResp.status !== 206) &&
        !clientClosed
      ) {
        downloadUrlCache.delete(id);
        target = await resolveUrl(true);
        upstreamResp = await fetchUpstream(target.dlUrl);
      }

      if (!upstreamResp.ok && upstreamResp.status !== 206) {
        throw new Error(`ดาวน์โหลดไฟล์จาก OneDrive ไม่สำเร็จ (${upstreamResp.status})`);
      }

      const contentType = target.mimeType || upstreamResp.headers.get('content-type') || 'application/pdf';
      const safeFilename = encodeURIComponent(target.fileName);
      const upstreamLength = upstreamResp.headers.get('content-length');
      const upstreamRange = upstreamResp.headers.get('content-range');

      res.status(upstreamResp.status === 206 ? 206 : 200);
      res.setHeader('Content-Type', contentType);
      res.setHeader('Accept-Ranges', 'bytes');
      if (upstreamLength) res.setHeader('Content-Length', upstreamLength);
      if (upstreamRange) res.setHeader('Content-Range', upstreamRange);
      res.setHeader(
        'Content-Disposition',
        `${downloadMode ? 'attachment' : 'inline'}; filename*=UTF-8''${safeFilename}`,
      );
      res.setHeader('Cache-Control', 'private, max-age=600');

      if (!upstreamResp.body) {
        const buf = Buffer.from(await upstreamResp.arrayBuffer());
        res.send(buf);
        return;
      }

      const shouldCacheFullStream =
        upstreamResp.status === 200 &&
        !rangeHeader &&
        (!upstreamLength || Number(upstreamLength) <= 45 * 1024 * 1024);
      const collectedChunks: Buffer[] = [];
      let collectedBytes = 0;

      const reader = upstreamResp.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (clientClosed) break;

          const chunk = Buffer.from(value);
          if (shouldCacheFullStream) {
            if (collectedBytes + chunk.byteLength <= 45 * 1024 * 1024) {
              collectedChunks.push(chunk);
              collectedBytes += chunk.byteLength;
            }
          }

          if (!res.write(chunk)) {
            await new Promise<void>((resolve) => {
              const onDrain = () => {
                res.off('close', onClose);
                resolve();
              };
              const onClose = () => {
                res.off('drain', onDrain);
                resolve();
              };
              res.once('drain', onDrain);
              res.once('close', onClose);
            });
          }
        }
      } finally {
        reader.releaseLock();
      }

      if (!clientClosed) {
        res.end();
        if (shouldCacheFullStream && collectedChunks.length > 0 && collectedBytes <= 45 * 1024 * 1024) {
          const fullBuffer = Buffer.concat(collectedChunks, collectedBytes);
          const entry: CachedFileEntry = {
            buffer: fullBuffer,
            mimeType: contentType,
            fileName: target.fileName,
            eTag: target.eTag,
            cachedAt: Date.now(),
          };
          setFileByteCache(id, entry);
          void writeDiskFileCache(id, entry);
        }
      }
    } catch (err) {
      if (res.headersSent) {
        if (!res.writableEnded) res.end();
        return;
      }
      if (err instanceof DOMException && err.name === 'AbortError') {
        return;
      }
      const msg = err instanceof Error ? err.message : 'ไม่สามารถโหลดเอกสารได้';
      res.status(502).json({ error: msg });
    } finally {
      activeUserFileRequests = Math.max(0, activeUserFileRequests - 1);
    }
  });

  // Gemini AI CAMELS financial extraction & analysis (supports NDJSON progress when ?stream=1)
  app.post('/api/items/:id/camels', async (req: Request, res: Response) => {
    const id = String(req.params.id || '').trim();
    const forceRefresh = Boolean(req.body?.forceRefresh);
    const streamMode = req.query.stream === '1';
    const item = store.cachedItems.find((x) => x.id === id);

    if (!item) {
      res.status(404).json({ error: 'ไม่พบเอกสารสหกรณ์หรือกลุ่มเกษตรกรที่ระบุ' });
      return;
    }

    const sendLine = (payload: unknown) => {
      if (!res.writableEnded) {
        res.write(`${JSON.stringify(payload)}\n`);
      }
    };

    if (streamMode) {
      res.status(200);
      res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders?.();
    }

    const cached = store.camelsCache[id];
    if (
      cached &&
      !forceRefresh &&
      cached.result.modelUsed !== 'fallback-heuristic' &&
      cached.result.schemaVersion === CAMELS_SCHEMA_VERSION &&
      (!item.eTag || !cached.eTag || cached.eTag === item.eTag) &&
      (!cached.lastModifiedDateTime ||
        cached.lastModifiedDateTime === item.lastModifiedDateTime) &&
      (!cached.sizeBytes || cached.sizeBytes === item.sizeBytes)
    ) {
      if (streamMode) {
        sendLine({ type: 'progress', percent: 100, stage: 'ดึงข้อมูลผลวิเคราะห์เรียบร้อย' });
        sendLine({ type: 'result', data: { ...cached.result, fromCache: true } });
        res.end();
      } else {
        res.json({ ...cached.result, fromCache: true });
      }
      return;
    }

    const listener = streamMode
      ? (percent: number, stage: string) => {
          sendLine({ type: 'progress', percent, stage });
        }
      : null;

    if (listener) {
      let set = inFlightCamelsListeners.get(id);
      if (!set) {
        set = new Set();
        inFlightCamelsListeners.set(id, set);
      }
      set.add(listener);
      const latestProgress = !forceRefresh ? inFlightCamelsProgress.get(id) : undefined;
      if (latestProgress) {
        listener(latestProgress.percent, latestProgress.stage);
      } else {
        listener(6, 'กำลังเริ่มต้นวิเคราะห์งบการเงิน...');
      }
      res.on('close', () => {
        if (!res.writableEnded) {
          set?.delete(listener);
        }
      });
    }

    activeUserCamelsCount++;
    try {
      let pending = !forceRefresh ? inFlightCamels.get(id) : undefined;
      if (!pending) {
        pending = analyzeCamelsWithGemini(item, (percent, stage) => {
          emitCamelsProgress(id, percent, stage);
        }).finally(() => {
          if (inFlightCamels.get(id) === pending) {
            inFlightCamels.delete(id);
          }
          inFlightCamelsProgress.delete(id);
        });
        inFlightCamels.set(id, pending);
      }

      const result = await pending;
      store.camelsCache[id] = {
        eTag: item.eTag,
        lastModifiedDateTime: item.lastModifiedDateTime,
        sizeBytes: item.sizeBytes,
        result,
      };
      const pIdx = priorityPrewarmIds.indexOf(id);
      if (pIdx !== -1) priorityPrewarmIds.splice(pIdx, 1);
      prewarmFailureCount.delete(id);
      prewarmRetryAfter.delete(id);
      broadcastSSE('camels_cached', { id });
      void saveStore();
      if (streamMode) {
        sendLine({ type: 'progress', percent: 100, stage: 'วิเคราะห์และคำนวณเสร็จสมบูรณ์' });
        sendLine({ type: 'result', data: result });
        res.end();
      } else {
        res.json(result);
      }
    } catch (err: unknown) {
      const message =
        err instanceof Error ? err.message : 'เกิดข้อผิดพลาดในการวิเคราะห์งบการเงินด้วย Gemini AI';
      const isExpectedUpstream =
        message.includes('โควตา') ||
        message.includes('หนาแน่น') ||
        message.includes('429') ||
        message.includes('503');
      if (isExpectedUpstream) {
        console.warn('CAMELS Gemini upstream limit:', message);
      } else {
        console.error('CAMELS Gemini error:', err);
      }
      const statusCode = message.includes('โควตา') || message.includes('429')
        ? 429
        : message.includes('GEMINI_API_KEY') || message.includes('403')
          ? 403
          : message.includes('หนาแน่น') || message.includes('503')
            ? 503
            : 500;
      if (streamMode) {
        sendLine({ type: 'error', error: message });
        res.end();
      } else {
        res.status(statusCode).json({ error: message });
      }
    } finally {
      activeUserCamelsCount = Math.max(0, activeUserCamelsCount - 1);
      if (listener) {
        inFlightCamelsListeners.get(id)?.delete(listener);
      }
    }
  });

  // Pre-warm status endpoint for verification/inspection
  app.get('/api/prewarm/status', async (_req: Request, res: Response) => {
    const totalItems = store.cachedItems.length;
    const cachedCount = store.cachedItems.filter(isItemCamelsCached).length;
    const pendingCount = Math.max(0, totalItems - cachedCount);
    let pdfCachedCount = 0;
    try {
      const files = await fs.readdir(DISK_CACHE_DIR);
      pdfCachedCount = files.filter((f) => f.endsWith('.bin')).length;
    } catch {
      pdfCachedCount = 0;
    }
    res.json({
      totalItems,
      cachedCount,
      pendingCount,
      pdfCachedCount,
      pdfPrewarmRunning: pdfPrewarmWorkerRunning,
      running: prewarmWorkerRunning,
      cooldownSec: Math.max(0, Math.ceil((globalPrewarmCooldownUntil - Date.now()) / 1000)),
    });
  });

  // Ensure unmatched /api/* routes and /api/* errors always return JSON instead of HTML
  app.use('/api', (_req: Request, res: Response) => {
    res.status(404).json({ error: 'ไม่พบปลายทาง API ที่ร้องขอ' });
  });
  app.use(
    '/api',
    (
      err: unknown,
      _req: Request,
      res: Response,
      _next: (err?: unknown) => void,
    ) => {
      if (res.headersSent) return;
      res.status(500).json({
        error: err instanceof Error ? err.message : 'เกิดข้อผิดพลาดภายในเซิร์ฟเวอร์',
      });
    },
  );

  // Vite dev middleware or static dist serving
  if (process.env.NODE_ENV === 'production') {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(
      express.static(distDir, {
        setHeaders: (res, filePath) => {
          if (filePath.endsWith('index.html')) {
            res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
          }
        },
      }),
    );
    app.get('*', (_req: Request, res: Response) => {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.sendFile(path.join(distDir, 'index.html'));
    });
  } else {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server listening on http://0.0.0.0:${PORT}`);
  });

  // Start background PDF disk caching and CAMELS pre-reading immediately, then keep synced with OneDrive
  if (store.cachedItems.length > 0) {
    kickPdfPrewarmWorker();
    kickCamelsPrewarmWorker();
  }
  void syncFromOneDrive('startup');
  setInterval(() => {
    void syncFromOneDrive('poll');
  }, SYNC_INTERVAL_MS);
}

startServer().catch((err) => {
  console.error('Server failed to start:', err);
  process.exit(1);
});
