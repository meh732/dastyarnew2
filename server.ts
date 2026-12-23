import dotenv from "dotenv";
dotenv.config();

import express from "express";
import path from "path";
import fs from "fs";
import crypto from "crypto";
import { Telegraf, Markup } from "telegraf";
import * as XLSX from "xlsx";
import { TelegramClient, Api } from "telegram";
import { StringSession } from "telegram/sessions";
import { NewMessage, Raw } from "telegram/events";
import { HttpsProxyAgent } from "https-proxy-agent";
import { SocksProxyAgent } from "socks-proxy-agent";
import { execSync, spawn } from "child_process";
import AdmZip from "adm-zip";

// Memory buffer for live system logs
const systemLogBuffer: Array<{ time: string; message: string; type: 'info' | 'error' | 'warn' }> = [];
const MAX_SYSTEM_LOGS = 200;

function appendSystemLog(message: string, type: 'info' | 'error' | 'warn' = 'info') {
  const time = new Date().toLocaleTimeString('fa-IR', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  systemLogBuffer.push({ time, message, type });
  if (systemLogBuffer.length > MAX_SYSTEM_LOGS) {
    systemLogBuffer.shift();
  }
}

// Intercept console.log and console.error safely
const originalConsoleLog = console.log;
const originalConsoleError = console.error;
const originalConsoleWarn = console.warn;

console.log = (...args: any[]) => {
  originalConsoleLog(...args);
  const text = args.map(a => (typeof a === 'object' ? JSON.stringify(a) : String(a))).join(' ');
  appendSystemLog(text, 'info');
};

console.error = (...args: any[]) => {
  originalConsoleError(...args);
  const text = args.map(a => (typeof a === 'object' ? JSON.stringify(a) : String(a))).join(' ');
  appendSystemLog(text, 'error');
};

console.warn = (...args: any[]) => {
  originalConsoleWarn(...args);
  const text = args.map(a => (typeof a === 'object' ? JSON.stringify(a) : String(a))).join(' ');
  appendSystemLog(text, 'warn');
};

interface InventoryItem {
  code: string;
  name: string;
  stock: number;
}
interface UserRule {
  id: string;
  target: string; // numeric User ID or @username
  name?: string; // Optional label/note e.g. "همکار مهم", "رقیب", "اسپمر"
  action: "ALWAYS_NOTIFY" | "NEVER_NOTIFY";
  enabled: boolean;
  forwardMessage?: boolean;
  notes?: string;
  createdAt?: string;
}

interface BotConfig {
  token: string;
  adminId: string;
  groupId?: string;
  customerMessage?: string;
  groupAccess?: "all" | "admin" | "group_admins";
  botEnabled?: boolean;
  disableCustomerPm?: boolean;
  userbotApiId?: string;
  userbotApiHash?: string;
  userbotSession?: string;
  userbotEnabled?: boolean;
  userbotGroups?: string;
  proxyUrl?: string;
  userRules?: UserRule[];
}

function findMatchingUserRule(
  senderId: string | undefined | null,
  senderUsername: string | undefined | null,
  rules?: UserRule[]
): UserRule | undefined {
  if (!rules || !Array.isArray(rules) || rules.length === 0) return undefined;
  const cleanSenderId = String(senderId || "").trim().toLowerCase();
  const cleanSenderUser = String(senderUsername || "").trim().toLowerCase().replace(/^@/, "");

  for (const rule of rules) {
    if (rule.enabled === false) continue;
    const target = String(rule.target || "").trim().toLowerCase().replace(/^@/, "");
    if (!target) continue;

    // 1. Match by numeric ID
    if (cleanSenderId && (cleanSenderId === target || target === `id:${cleanSenderId}`)) {
      return rule;
    }
    // 2. Match by @username
    if (cleanSenderUser && cleanSenderUser === target) {
      return rule;
    }
  }

  return undefined;
}
interface CustomerRequest {
  userId: string;
  username: string;
  chatId: string;
  chatTitle: string;
  itemCode: string;
  itemName: string;
  date: string;
}
interface DetectedGroup {
  id: string;
  title: string;
  username?: string;
  lastActive: string;
}
interface AppState {
  config: BotConfig;
  inventory: InventoryItem[];
  customers: CustomerRequest[];
  isRunning: boolean;
  groups?: DetectedGroup[];
}

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json({ limit: "50mb" }));

// Helper to parse proxy URL into GramJS (telegram package) proxy options
function parseGramJsProxy(proxyUrl?: string): { ip: string; port: number; socksType: 4 | 5; username?: string; password?: string } | undefined {
  if (!proxyUrl || typeof proxyUrl !== "string") return undefined;
  const clean = proxyUrl.trim();
  if (!clean) return undefined;
  try {
    const url = new URL(clean.includes("://") ? clean : `socks5://${clean}`);
    const ip = url.hostname;
    const port = Number(url.port) || (url.protocol.startsWith("socks4") ? 1080 : 10808);
    const username = url.username ? decodeURIComponent(url.username) : undefined;
    const password = url.password ? decodeURIComponent(url.password) : undefined;

    const socksType: 4 | 5 = url.protocol.startsWith("socks4") ? 4 : 5;
    return { ip, port, socksType, username, password };
  } catch (e) {
    console.error("⚠️ Invalid proxy URL format for Userbot:", clean, e);
    return undefined;
  }
}

const escapeHtml = (t: string | undefined): string => {
  if (!t) return "";
  return String(t).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
};

// Helper to create proxy agent for Telegraf (bot)
function getTelegrafProxyAgent(proxyUrl?: string) {
  const target = (proxyUrl || state?.config?.proxyUrl || process.env.PROXY_URL || process.env.TELEGRAM_PROXY || process.env.HTTPS_PROXY || process.env.HTTP_PROXY || process.env.ALL_PROXY || "").trim();
  if (!target) return undefined;
  try {
    if (target.startsWith("socks")) {
      return new SocksProxyAgent(target);
    } else {
      return new HttpsProxyAgent(target.includes("://") ? target : `http://${target}`);
    }
  } catch (err) {
    console.error("⚠️ Could not initialize proxy agent for Telegraf:", err);
    return undefined;
  }
}

// Helper to get proxy options for TelegramClient (GramJS)
function getGramJsProxyConfig(proxyUrl?: string) {
  const target = (proxyUrl || state?.config?.proxyUrl || process.env.PROXY_URL || process.env.TELEGRAM_PROXY || process.env.HTTPS_PROXY || process.env.HTTP_PROXY || process.env.ALL_PROXY || "").trim();
  if (!target) return undefined;
  return parseGramJsProxy(target);
}

const normalizePersianArabicNumbers = (str: string | undefined | null): string => {
  if (!str) return "";
  const persianNumbers = [/۰/g, /۱/g, /۲/g, /۳/g, /۴/g, /۵/g, /۶/g, /۷/g, /۸/g, /۹/g];
  const arabicNumbers  = [/٠/g, /١/g, /٢/g, /٣/g, /٤/g, /٥/g, /٦/g, /٧/g, /٨/g, /٩/g];
  let res = String(str);
  for (let i = 0; i < 10; i++) {
    res = res.replace(persianNumbers[i], String(i)).replace(arabicNumbers[i], String(i));
  }
  // Normalize Arabic Yeh and Kaf to Persian
  res = res.replace(/ي/g, "ی").replace(/ك/g, "ک");
  // Normalize Tatweel, Zero-width joiners and Unicode formatting marks to standard spaces
  res = res.replace(/[\u200c\u200d\u200e\u200f\u0640\ufeff]/g, " ");
  // Normalize all unicode dashes/hyphens to standard hyphen
  res = res.replace(/[‐‑‒–—―−ー_]/g, "-");
  return res;
};

const PERSIAN_PHONETIC_LETTER_MAP: Record<string, string> = {
  'ایکس': 'x',
  'دبلیو': 'w',
  'اچ': 'h',
  'جی': 'j',
  'کی': 'k',
  'پی': 'p',
  'تی': 't',
  'سی': 'c',
  'دی': 'd',
  'اف': 'f',
  'ام': 'm',
  'ان': 'n',
  'ال': 'l',
  'ار': 'r',
  'اس': 's',
  'بی': 'b',
  'وی': 'v',
  'زد': 'z',
  'وای': 'y'
};

const PERSIAN_PHONETIC_KEYS_PATTERN = Object.keys(PERSIAN_PHONETIC_LETTER_MAP).join('|');
// Only convert Persian phonetic letter names when NOT part of a Persian word AND adjacent to a digit/code char
const PERSIAN_PHONETIC_CODE_REGEX = new RegExp(
  `(?<=[0-9a-z][-./\\s]?)(${PERSIAN_PHONETIC_KEYS_PATTERN})(?![\\u0600-\\u06FF])|(?<![\\u0600-\\u06FF])(${PERSIAN_PHONETIC_KEYS_PATTERN})(?=[-./\\s]?[0-9])`,
  'g'
);

const normalizeLettersAndNumbers = (str: string | undefined | null): string => {
  if (!str) return "";

  // 1. Normalize Persian/Arabic numbers to English (۰-۹ -> 0-9)
  let res = normalizePersianArabicNumbers(str).toLowerCase();

  // 2. Normalize Arabic letter variants to Persian/English standard
  res = res
    .replace(/ك/g, 'ک')
    .replace(/[يى]/g, 'ی')
    .replace(/ة/g, 'ه')
    .replace(/ؤ/g, 'و')
    .replace(/[إأآء]/g, 'ا');

  // 3. Safely normalize Persian phonetic spellings of English letters ONLY in code context
  // e.g. "2جی" -> "2j", "1ام000" -> "1m000", "54830 2 اچ" -> "54830 2 h"
  // while leaving normal Persian words ("موجودی", "سلام", "استوک", "انبار") completely untouched!
  const replacePhonetic = (_match: string, p1?: string, p2?: string) => {
    const key = p1 || p2 || "";
    return PERSIAN_PHONETIC_LETTER_MAP[key] || _match;
  };
  res = res.replace(PERSIAN_PHONETIC_CODE_REGEX, replacePhonetic);
  res = res.replace(PERSIAN_PHONETIC_CODE_REGEX, replacePhonetic);

  // 4. Normalize letter 'o' / 'O' to '0' (zero) for automotive OEM part numbers
  res = res.replace(/o/g, '0');

  return res;
};

const sanitizeCode = (code: string | undefined | null): string => {
  if (!code) return "";
  const normalized = normalizeLettersAndNumbers(code);
  return normalized.replace(/[^a-z0-9]/g, '');
};

const stripTrailingZeros = (code: string): string => code.replace(/0+$/, '');

const isOemZeroEquivalent = (a: string, b: string): boolean => {
  if (a === b) return true;
  if (a.length >= 7 && b.length >= 6) {
    if (a.startsWith(b) && /^0+$/.test(a.slice(b.length))) return true;
  }
  if (b.length >= 7 && a.length >= 6) {
    if (b.startsWith(a) && /^0+$/.test(b.slice(a.length))) return true;
  }
  return false;
};

const extractMessageCodeCandidates = (text: string): Set<string> => {
  const candidates = new Set<string>();
  if (!text) return candidates;

  let normalizedText = normalizeLettersAndNumbers(text);

  // 1. Separate Persian text attached directly to alphanumeric codes
  // e.g. "موجودی863501M000استوک" -> "موجودی 863501m000 استوک"
  normalizedText = normalizedText
    .replace(/([\u0600-\u06FF]+)([a-z0-9])/g, '$1 $2')
    .replace(/([a-z0-9])([\u0600-\u06FF]+)/g, '$1 $2')
    .replace(/([\u0600-\u06FF])-+/g, '$1 ')
    .replace(/-+([\u0600-\u06FF])/g, ' $1');

  // 2. Separate common attached automotive suffixes/words (account for o->0 normalization)
  normalizedText = normalizedText.replace(
    /(?<=[a-z0-9\u0600-\u06FF])(اصلی|جنیون|کره|تایوان|چین|چپ|راست|جلو|عقب|استوک|نو|دست|عدد|جفت|شرکتی|وارداتی|ctr|mobis|m0bis|mando|mand0|hiq|oem|0em|lh|rh|fr|rr|fl|rl)(?=[^a-z0-9\u0600-\u06FF]|$)/gi,
    ' $1 '
  );

  // 3. Split into isolated segments on newlines, Persian words, emojis, bullets, and major punctuation
  // so unrelated numbers separated by Persian words or emojis never get glued together.
  const segments = normalizedText.split(/[\r\n\u0600-\u06FF,;:()[\]{}<>"'+*!?#@$%^&=~|،؛ـ]+|[^a-z0-9\s./\\-]+/i);

  const addCandidate = (token: string) => {
    if (!token || token.length < 3) return;
    if (/^\d+$/.test(token) && token.length < 4) return;
    candidates.add(token);
  };

  for (const segment of segments) {
    const trimmed = segment.trim();
    if (!trimmed) continue;

    // Preserve hyphenated full tokens (e.g. "86350-1m000" -> "863501m000")
    const spaceParts = trimmed.split(/[\s/\\]+/).filter(Boolean);
    for (const part of spaceParts) {
      const joined = part.replace(/[^a-z0-9]/g, '');
      addCandidate(joined);
    }

    // Split intra-segment delimiters (-, ., /, \, space) into sub-tokens for sliding window
    // Handles: "86350 1M000", "86350 1M 000", "86350.1M000", "86350-1M000-54830-2H000"
    const subTokens = trimmed
      .split(/[\s./\\-]+/)
      .map(t => t.replace(/[^a-z0-9]/g, ''))
      .filter(Boolean);

    for (let i = 0; i < subTokens.length; i++) {
      addCandidate(subTokens[i]);
      let combined = subTokens[i];
      for (let win = 1; win <= 4 && i + win < subTokens.length; win++) {
        combined += subTokens[i + win];
        if (combined.length > 36) break;
        addCandidate(combined);
      }
    }
  }

  return candidates;
};

interface InventorySearchIndex {
  ref: InventoryItem[];
  length: number;
  version: number;
  exactMap: Map<string, InventoryItem[]>;
  zeroCoreMap: Map<string, Array<{ clean: string; item: InventoryItem }>>;
  persianCodeEntries: Array<{ normalized: string; item: InventoryItem }>;
}

let inventoryIndexVersion = 0;
let cachedInventoryIndex: InventorySearchIndex | null = null;

function invalidateInventoryIndex() {
  inventoryIndexVersion++;
  cachedInventoryIndex = null;
}

function normalizePersianPhrase(str: string | undefined | null): string {
  if (!str) return "";
  return normalizePersianArabicNumbers(str)
    .toLowerCase()
    .replace(/ك/g, 'ک')
    .replace(/[يى]/g, 'ی')
    .replace(/ة/g, 'ه')
    .replace(/ؤ/g, 'و')
    .replace(/[إأآء]/g, 'ا')
    .replace(/[^\u0600-\u06FFa-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function getInventorySearchIndex(inventory: InventoryItem[]): InventorySearchIndex {
  if (
    cachedInventoryIndex &&
    cachedInventoryIndex.ref === inventory &&
    cachedInventoryIndex.length === inventory.length &&
    cachedInventoryIndex.version === inventoryIndexVersion
  ) {
    return cachedInventoryIndex;
  }

  const exactMap = new Map<string, InventoryItem[]>();
  const zeroCoreMap = new Map<string, Array<{ clean: string; item: InventoryItem }>>();
  const persianCodeEntries: Array<{ normalized: string; item: InventoryItem }> = [];

  for (const item of inventory) {
    if (!item || !item.code) continue;
    const rawCode = String(item.code).trim();
    const clean = sanitizeCode(rawCode);
    const hasValidAlnumCode = Boolean(clean && clean.length >= 3 && (!/^\d+$/.test(clean) || clean.length >= 4));

    if (hasValidAlnumCode) {
      let exactList = exactMap.get(clean);
      if (!exactList) {
        exactList = [];
        exactMap.set(clean, exactList);
      }
      exactList.push(item);

      if (clean.length >= 6) {
        const core = stripTrailingZeros(clean);
        if (core.length >= 4) {
          let coreList = zeroCoreMap.get(core);
          if (!coreList) {
            coreList = [];
            zeroCoreMap.set(core, coreList);
          }
          coreList.push({ clean, item });
        }
      }
    } else {
      // Support manually added items whose code contains Persian text (e.g. "لنت جلو" or "لنت-206")
      const normPhrase = normalizePersianPhrase(rawCode);
      if (normPhrase.length >= 3 && /[\u0600-\u06FF]/.test(normPhrase)) {
        persianCodeEntries.push({ normalized: normPhrase, item });
      }
    }

    // Also index explicit OEM part-number tokens placed inside item.name
    // (either alphanumeric >=5 chars with letters+digits, or pure-numeric >=6 digits like 18846-10060)
    if (item.name && item.name !== "بدون نام") {
      const nameCandidates = extractMessageCodeCandidates(item.name);
      for (const tok of nameCandidates) {
        if (tok === clean) continue;
        const isAlnumOem = tok.length >= 5 && /[a-z]/.test(tok) && /\d/.test(tok);
        const isNumericOem = tok.length >= 6 && /^\d+$/.test(tok);
        if (isAlnumOem || isNumericOem) {
          let exactList = exactMap.get(tok);
          if (!exactList) {
            exactList = [];
            exactMap.set(tok, exactList);
          }
          if (!exactList.includes(item)) exactList.push(item);
        }
      }
    }
  }

  cachedInventoryIndex = {
    ref: inventory,
    length: inventory.length,
    version: inventoryIndexVersion,
    exactMap,
    zeroCoreMap,
    persianCodeEntries
  };
  return cachedInventoryIndex;
}

function findMatchingInventoryItems(text: string, inventory: InventoryItem[], includeNameFallback = false): InventoryItem[] {
  if (!text || !Array.isArray(inventory) || inventory.length === 0) return [];

  const candidates = extractMessageCodeCandidates(text);
  const index = getInventorySearchIndex(inventory);
  const matchedSet = new Set<InventoryItem>();

  if (candidates.size > 0) {
    for (const candidate of candidates) {
      const exactHits = index.exactMap.get(candidate);
      if (exactHits) {
        for (const item of exactHits) matchedSet.add(item);
      }

      if (candidate.length >= 6) {
        const core = stripTrailingZeros(candidate);
        if (core.length >= 4) {
          const coreHits = index.zeroCoreMap.get(core);
          if (coreHits) {
            for (const entry of coreHits) {
              if (!matchedSet.has(entry.item) && isOemZeroEquivalent(candidate, entry.clean)) {
                matchedSet.add(entry.item);
              }
            }
          }
        }
      }
    }
  }

  // Also check manually added Persian/mixed-code items
  if (index.persianCodeEntries.length > 0) {
    const paddedText = ` ${normalizePersianPhrase(text)} `;
    for (const entry of index.persianCodeEntries) {
      if (!matchedSet.has(entry.item) && paddedText.includes(` ${entry.normalized} `)) {
        matchedSet.add(entry.item);
      }
    }
  }

  if (includeNameFallback) {
    for (const item of inventory) {
      if (matchedSet.has(item)) continue;
      if (item.name && item.name !== "بدون نام" && matchCodeInText(text, item.name)) {
        matchedSet.add(item);
      }
    }
  }

  return Array.from(matchedSet);
}

function normalizeAdminIdsList(raw: string | undefined | null): string[] {
  if (!raw) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  const parts = String(raw)
    .replace(/،/g, ",") // Persian comma
    .replace(/؛/g, ",") // Persian semicolon
    .split(/[,;\s\r\n]+/)
    .map(item => item.trim())
    .filter(Boolean);
  for (const part of parts) {
    const key = part.toLowerCase().replace(/^@/, "");
    if (!key || seen.has(key)) continue;
    seen.add(key);
    result.push(part);
  }
  return result;
}

function normalizeAdminIdsString(raw: string | undefined | null): string {
  return normalizeAdminIdsList(raw).join(", ");
}

const isAdmin = (ctx: any): boolean => {
  try {
    loadState();
    if (!ctx || !ctx.from) return false;

    // Get admin config from state (fallback to env ONLY if state has no admin configured)
    const rawAdminConfig = String(state?.config?.adminId || "").trim() || String(process.env.ADMIN_ID || "").trim();

    // If no admin is configured at all, allow first user in private chat to claim initial setup
    if (!rawAdminConfig) {
      if (ctx.chat?.type === 'private') {
        const fromIdStr = String(ctx.from.id);
        if (state && state.config) {
          state.config.adminId = fromIdStr;
          saveState();
        }
        return true;
      }
      return false;
    }

    const fromIdStr = String(ctx.from.id || "").trim().toLowerCase();
    const fromUsername = ctx.from.username ? String(ctx.from.username).trim().toLowerCase().replace(/^@/, '') : "";

    // Parse all configured admin IDs/usernames (supports comma, Persian comma, semicolon, space, newline)
    const adminList = normalizeAdminIdsList(rawAdminConfig)
      .map(item => item.toLowerCase().replace(/^@/, ''));

    if (adminList.length === 0) return false;

    for (const adm of adminList) {
      if (adm === fromIdStr) return true;
      if (fromUsername && adm === fromUsername) return true;
    }

    return false;
  } catch (err) {
    console.error("isAdmin evaluation error:", err);
    return false;
  }
};

const matchCodeInText = (text: string, code: string): boolean => {
  const cleanTarget = sanitizeCode(code);
  if (!cleanTarget) return false;

  // Ignore purely numeric codes of length < 4 to avoid matching quantities ("1", "2تا", etc.)
  if (/^\d+$/.test(cleanTarget) && cleanTarget.length < 4) {
    return false;
  }
  if (cleanTarget.length < 3) {
    return false;
  }

  const candidates = extractMessageCodeCandidates(text);
  if (candidates.has(cleanTarget)) {
    return true;
  }

  if (cleanTarget.length >= 6) {
    for (const candidate of candidates) {
      if (candidate.length >= 6 && isOemZeroEquivalent(candidate, cleanTarget)) {
        return true;
      }
    }
  }

  return false;
};

const isProd = process.env.NODE_ENV === "production";

const getStoragePath = (): string => {
  // 1. Try project root directory (process.cwd()) first (highly recommended for shared hosting/cPanel/VPS to ensure all concurrent processes sync on the same file)
  try {
    const rootPath = path.join(process.cwd(), "bot-data.json");
    fs.writeFileSync(rootPath + ".tmp", "test");
    fs.unlinkSync(rootPath + ".tmp");
    return rootPath;
  } catch (e) {
    // fallback
  }

  // 2. If project root is not writable, fall back to process.env.HOME
  if (process.env.HOME) {
    const homePath = path.join(process.env.HOME, "bot-data.json");
    try {
      fs.writeFileSync(homePath + ".tmp", "test");
      fs.unlinkSync(homePath + ".tmp");
      return homePath;
    } catch (e) {
      // fallback
    }
  }
  
  // 3. Try /tmp directory for serverless (like Cloud Run) or other jailed ephemeral hosting
  try {
    const tmpPath = path.join("/tmp", "bot-data.json");
    fs.writeFileSync(tmpPath + ".tmp", "test");
    fs.unlinkSync(tmpPath + ".tmp");
    return tmpPath;
  } catch (e) {
    // fallback
  }

  return path.join(process.cwd(), "bot-data.json");
};

const DATA_FILE = getStoragePath();
const OLD_DATA_FILE = path.join(__dirname, isProd ? ".." : "", "bot-data.json");
const WORKSPACE_DATA_FILE = path.join(process.cwd(), "bot-data.json");

let state: AppState = {
  config: { 
    token: "", 
    adminId: "", 
    groupId: "", 
    customerMessage: "", 
    groupAccess: "all", 
    botEnabled: true, 
    disableCustomerPm: false,
    proxyUrl: process.env.PROXY_URL || ""
  },
  inventory: [],
  customers: [],
  isRunning: true,
  groups: [],
};

const BACKUP_FILE = DATA_FILE + ".bak";

let isLoaded = false;
let lastCheckedTime = 0;
let lastLoadedMtime = 0;
const DISK_CHECK_COOLDOWN_MS = 2000;

let lastKnownValidConfig: {
  token: string;
  adminId: string;
  groupId: string;
  customerMessage: string;
  groupAccess: "all" | "admin" | "group_admins";
  botEnabled: boolean;
  disableCustomerPm: boolean;
  proxyUrl?: string;
  userRules?: UserRule[];
} = {
  token: "",
  adminId: "",
  groupId: "",
  customerMessage: "",
  groupAccess: "all",
  botEnabled: true,
  disableCustomerPm: false,
  proxyUrl: process.env.PROXY_URL || "",
  userRules: []
};

function loadState(force = false) {
  const now = Date.now();
  if (!force && isLoaded && (now - lastCheckedTime < DISK_CHECK_COOLDOWN_MS)) {
    return;
  }
  lastCheckedTime = now;

  try {
    if (fs.existsSync(DATA_FILE)) {
      const stat = fs.statSync(DATA_FILE);
      if (!force && isLoaded && stat.mtimeMs === lastLoadedMtime) {
        return;
      }
      lastLoadedMtime = stat.mtimeMs;
    }
  } catch (e) {
    console.error("[State Load] Failed to check mtime", e);
  }

  let loadedSuccessfully = false;

  const tryLoadFromFile = (filePath: string): boolean => {
    try {
      if (fs.existsSync(filePath)) {
        const raw = fs.readFileSync(filePath, "utf-8");
        if (!raw || raw.trim() === "") {
          console.warn(`[State Load] File ${filePath} is empty, skipping.`);
          return false;
        }
        const saved = JSON.parse(raw);
        if (saved && typeof saved === "object") {
          // Validate that it has at least some expected keys to avoid corrupt formats
          if (saved.config || saved.inventory || saved.customers || saved.groups) {
            state.config = { ...state.config, ...(saved.config || {}) };
            state.inventory = saved.inventory || [];
            state.customers = saved.customers || [];
            state.groups = saved.groups || [];
            state.isRunning = typeof saved.isRunning === 'boolean' ? saved.isRunning : true;
            
            // Cache the config if it contains valid values (always refresh with latest persisted file values)
            if (state.config.token || state.config.adminId) {
              if (state.config.adminId) {
                state.config.adminId = normalizeAdminIdsString(state.config.adminId);
              }
              lastKnownValidConfig = {
                token: state.config.token || lastKnownValidConfig.token,
                adminId: state.config.adminId || lastKnownValidConfig.adminId,
                groupId: state.config.groupId !== undefined ? state.config.groupId : lastKnownValidConfig.groupId,
                customerMessage: state.config.customerMessage !== undefined ? state.config.customerMessage : lastKnownValidConfig.customerMessage,
                groupAccess: state.config.groupAccess || lastKnownValidConfig.groupAccess,
                botEnabled: typeof state.config.botEnabled === "boolean" ? state.config.botEnabled : lastKnownValidConfig.botEnabled,
                disableCustomerPm: typeof state.config.disableCustomerPm === "boolean" ? state.config.disableCustomerPm : lastKnownValidConfig.disableCustomerPm,
                proxyUrl: state.config.proxyUrl !== undefined ? state.config.proxyUrl : (lastKnownValidConfig.proxyUrl || process.env.PROXY_URL || ""),
                userRules: state.config.userRules || lastKnownValidConfig.userRules || [],
              };
            }
            if (!state.config.proxyUrl && process.env.PROXY_URL) {
              state.config.proxyUrl = process.env.PROXY_URL;
            }

            // Save back to safe storage path if we migrated or loaded from backup
            if (filePath !== DATA_FILE) {
              console.log(`[State Load] Successfully migrated/restored state from ${filePath} to safe path: ${DATA_FILE}`);
              // Use direct write to initialize the main file safely
              fs.writeFileSync(DATA_FILE, JSON.stringify(state, null, 2), "utf-8");
            }
            return true;
          }
        }
      }
    } catch (e) {
      console.error(`[State Load] Error reading or parsing state file ${filePath}:`, e);
    }
    return false;
  };

  const hasPrimary = fs.existsSync(DATA_FILE);
  const hasBackup = DATA_FILE !== BACKUP_FILE && fs.existsSync(BACKUP_FILE);
  const hasOld = OLD_DATA_FILE !== DATA_FILE && OLD_DATA_FILE !== BACKUP_FILE && fs.existsSync(OLD_DATA_FILE);
  const hasWorkspace = WORKSPACE_DATA_FILE !== DATA_FILE && WORKSPACE_DATA_FILE !== BACKUP_FILE && WORKSPACE_DATA_FILE !== OLD_DATA_FILE && fs.existsSync(WORKSPACE_DATA_FILE);

  // 1. Try primary file
  if (hasPrimary) {
    loadedSuccessfully = tryLoadFromFile(DATA_FILE);
  }

  // 2. If primary failed or was missing, try backup file if it exists
  if (!loadedSuccessfully && hasBackup) {
    if (hasPrimary) {
      console.warn("[State Load] Primary state file load failed. Trying backup file...");
    }
    loadedSuccessfully = tryLoadFromFile(BACKUP_FILE);
  }

  // 3. If backup failed or was missing, try old/workspace fallback files if they exist
  if (!loadedSuccessfully && (hasOld || hasWorkspace)) {
    if (hasPrimary || hasBackup) {
      console.warn("[State Load] Backup state file load failed. Trying old/workspace fallback files...");
    }
    if (hasOld) {
      loadedSuccessfully = tryLoadFromFile(OLD_DATA_FILE);
    }
    if (!loadedSuccessfully && hasWorkspace) {
      loadedSuccessfully = tryLoadFromFile(WORKSPACE_DATA_FILE);
    }
  }

  // Fallback to .env variables ONLY if not set in state/files
  if (!state.config.adminId && process.env.ADMIN_ID) {
    state.config.adminId = normalizeAdminIdsString(process.env.ADMIN_ID);
  }
  if (!state.config.token && process.env.BOT_TOKEN) {
    state.config.token = process.env.BOT_TOKEN;
  }

  // Double guard: restore from memory cache ONLY if fields are empty on disk/memory
  if (!state.config.token && lastKnownValidConfig.token) {
    state.config.token = lastKnownValidConfig.token;
  }
  if (!state.config.adminId && lastKnownValidConfig.adminId) {
    state.config.adminId = lastKnownValidConfig.adminId;
  }

  // Sync memory cache with current valid values (do NOT lock onto an old adminId!)
  if (state.config.token) {
    lastKnownValidConfig.token = state.config.token;
  }
  if (state.config.adminId) {
    state.config.adminId = normalizeAdminIdsString(state.config.adminId);
    lastKnownValidConfig.adminId = state.config.adminId;
  }

  isLoaded = true;
  invalidateInventoryIndex();
}

// Initial load
loadState(true);

function saveState(options?: { allowAdminUpdate?: boolean }): boolean {
  invalidateInventoryIndex();
  // Guard against saving an empty config if we previously had a valid one in memory
  if (!state.config.token && !state.config.adminId) {
    if (lastKnownValidConfig.token || lastKnownValidConfig.adminId) {
      console.warn("[State Save] Refusing to overwrite state with empty config. Restoring config from memory.");
      state.config = { ...state.config, ...lastKnownValidConfig };
    } else {
      console.warn("[State Save] Both token and adminId are empty, skipping save to avoid corrupting file.");
      return false;
    }
  }

  // Normalize adminId before saving
  if (state.config.adminId !== undefined) {
    state.config.adminId = normalizeAdminIdsString(state.config.adminId);
  }

  // If one of them became empty unintentionally, restore it from memory
  if (!state.config.token && lastKnownValidConfig.token) {
    state.config.token = lastKnownValidConfig.token;
  }
  if (!state.config.adminId && lastKnownValidConfig.adminId && !options?.allowAdminUpdate) {
    state.config.adminId = lastKnownValidConfig.adminId;
  }

  // Refresh in-memory valid config cache so future loadState() NEVER reverts to an older adminId/token!
  if (state.config.token || state.config.adminId) {
    lastKnownValidConfig = {
      token: state.config.token || "",
      adminId: state.config.adminId || "",
      groupId: state.config.groupId || "",
      customerMessage: state.config.customerMessage || "",
      groupAccess: state.config.groupAccess || "all",
      botEnabled: typeof state.config.botEnabled === "boolean" ? state.config.botEnabled : true,
      disableCustomerPm: typeof state.config.disableCustomerPm === "boolean" ? state.config.disableCustomerPm : false,
      proxyUrl: state.config.proxyUrl || "",
      userRules: state.config.userRules || [],
    };
  }

  try {
    const rawData = JSON.stringify(state, null, 2);
    const tmpFile = DATA_FILE + ".tmp";
    
    // 1. Write to a temporary file first
    fs.writeFileSync(tmpFile, rawData, "utf-8");
    
    // 2. If backup file is supported, backup the current valid DATA_FILE
    if (fs.existsSync(DATA_FILE)) {
      try {
        fs.copyFileSync(DATA_FILE, BACKUP_FILE);
      } catch (err) {
        console.error("[State Save] Failed to create backup file", err);
      }
    }
    
    // 3. Atomically rename the temp file to the target DATA_FILE (atomic rename protects against incomplete file read/write issues)
    fs.renameSync(tmpFile, DATA_FILE);

    // Update loaded timestamp so we don't reload our own written file immediately
    try {
      const stat = fs.statSync(DATA_FILE);
      lastLoadedMtime = stat.mtimeMs;
    } catch (e) {}
    return true;
  } catch (e) {
    console.error("[State Save] Failed to save state atomically:", e);
    // Fallback to direct write if renameSync fails
    try {
      fs.writeFileSync(DATA_FILE, JSON.stringify(state, null, 2), "utf-8");
      try {
        const stat = fs.statSync(DATA_FILE);
        lastLoadedMtime = stat.mtimeMs;
      } catch (_) {}
      return true;
    } catch (err) {
      console.error("[State Save] Direct write fallback also failed:", err);
      return false;
    }
  }
}

process.on('uncaughtException', (err) => {
  console.error("Uncaught Exception (Ignored to keep bot running):", err);
});

process.on('unhandledRejection', (reason, promise) => {
  console.error("Unhandled Rejection (Ignored to keep bot running):", reason);
});

let bot: any = null;
let botMe: any = null;

const adminSessions: Record<string | number, { step: string; data: any }> = {};

function generateFullBackup() {
  loadState(true);
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const timestampStr = now.toISOString();
  const timeFormatted = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}_${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`;
  
  let persianDate = "";
  try {
    persianDate = new Intl.DateTimeFormat('fa-IR', {
      dateStyle: 'full',
      timeStyle: 'medium',
      timeZone: 'Asia/Tehran'
    }).format(now);
  } catch (e) {
    persianDate = now.toLocaleString();
  }

  const backupData = {
    app: "robotdatyar",
    version: "2.0.0",
    backupTimestamp: timestampStr,
    backupTimeFormatted: timeFormatted,
    backupDatePersian: persianDate,
    summary: {
      inventoryCount: (state.inventory || []).length,
      userRulesCount: (state.config?.userRules || []).length,
      customersCount: (state.customers || []).length,
      groupsCount: (state.groups || []).length
    },
    inventory: state.inventory || [],
    userRules: state.config?.userRules || [],
    config: {
      adminId: state.config?.adminId,
      groupId: state.config?.groupId,
      customerMessage: state.config?.customerMessage,
      groupAccess: state.config?.groupAccess,
      botEnabled: state.config?.botEnabled,
      disableCustomerPm: state.config?.disableCustomerPm,
      userbotEnabled: state.config?.userbotEnabled,
      userbotGroups: state.config?.userbotGroups,
      proxyUrl: state.config?.proxyUrl
    },
    customers: state.customers || [],
    groups: state.groups || []
  };

  return { backupData, filename: `robotdatyar_backup_${timeFormatted}.json` };
}

function restoreFromBackupData(backupData: any): { success: boolean; summary: any; error?: string } {
  if (!backupData || typeof backupData !== 'object') {
    return { success: false, summary: null, error: 'محتوای فایل پشتیبان معتبر نیست.' };
  }

  loadState(true);

  let restoredInv = 0;
  let restoredRules = 0;
  let restoredCust = 0;

  // 1. Inventory restore
  if (Array.isArray(backupData.inventory)) {
    state.inventory = backupData.inventory;
    restoredInv = state.inventory.length;
  }

  // 2. User Rules restore
  if (Array.isArray(backupData.userRules)) {
    if (!state.config) state.config = {} as any;
    state.config.userRules = backupData.userRules;
    restoredRules = state.config.userRules.length;
  } else if (Array.isArray(backupData.config?.userRules)) {
    if (!state.config) state.config = {} as any;
    state.config.userRules = backupData.config.userRules;
    restoredRules = state.config.userRules.length;
  }

  // 3. Config restore (safely preserving sensitive token/userbot credentials if backup didn't specify them)
  if (backupData.config && typeof backupData.config === 'object') {
    const safeConfig = { ...backupData.config };
    if (!safeConfig.token && state.config.token) safeConfig.token = state.config.token;
    if (!safeConfig.userbotSession && state.config.userbotSession) {
      safeConfig.userbotSession = state.config.userbotSession;
      safeConfig.userbotApiId = state.config.userbotApiId;
      safeConfig.userbotApiHash = state.config.userbotApiHash;
    }
    state.config = { ...state.config, ...safeConfig };
  }

  // 4. Customers restore
  if (Array.isArray(backupData.customers)) {
    state.customers = backupData.customers;
    restoredCust = state.customers.length;
  }

  // 5. Groups restore
  if (Array.isArray(backupData.groups)) {
    state.groups = backupData.groups;
  }

  saveState();

  return {
    success: true,
    summary: {
      inventoryCount: restoredInv,
      userRulesCount: restoredRules,
      customersCount: restoredCust,
      backupTimestamp: backupData.backupTimestamp || backupData.backupDatePersian || 'نامشخص'
    }
  };
}

const groupMessageQueue: Array<() => Promise<void>> = [];
let isProcessingGroupQueue = false;

const processGroupQueue = async () => {
  if (isProcessingGroupQueue) return;
  isProcessingGroupQueue = true;
  while (groupMessageQueue.length > 0) {
    const task = groupMessageQueue.shift();
    if (task) {
      try {
        await task();
      } catch (err) {
        console.error("Error executing queued group message task:", err);
      }
      // Delay of 300ms protects against Telegram API rate limits (avoiding concurrent 429 when sending/forwarding in rapid succession)
      await new Promise(resolve => setTimeout(resolve, 300));
    }
  }
  isProcessingGroupQueue = false;
};

const enqueueGroupMessageTask = (task: () => Promise<void>) => {
  groupMessageQueue.push(task);
  processGroupQueue();
};

function isPurchaseRequest(rawText: string): boolean {
  const normText = rawText.toLowerCase().replace(/\u200c/g, ' ').trim();

  // Negative keywords (only absolute seller/automatic confirmations to avoid self-loops or admin confirmation logs)
  const sellerKeywords = [
    "فروخته شد",
    "ارسال شد",
    "فرستاده شد",
    "ثبت شد",
    "ثبت گردید",
    "تایید شد",
    "تایید گردید",
    "حواله شد",
    "واریز شد",
    "تموم شد",
    "تمام شد",
    "ناموجود"
  ];

  for (const kw of sellerKeywords) {
    if (normText.includes(kw)) {
      return false; // Identified as a seller confirmation/update
    }
  }

  return true;
}

let userbotClient: TelegramClient | null = null;

interface UserbotChatMeta {
  chatIdStr: string;
  normChatId: string;
  title: string;
  username: string;
  inputEntity: any;
  isChannel: boolean;
  isGroup: boolean;
  updatedAt: number;
}

interface UserbotSenderMeta {
  id: string;
  firstName: string;
  lastName: string;
  username: string;
  cachedAt: number;
}

const userbotChatMetaCache = new Map<string, UserbotChatMeta>();
const userbotSenderCache = new Map<string, UserbotSenderMeta>();
const processedUserbotMessages = new Map<string, number>(); // `${normChatId}:${msgId}` -> timestamp
const watchedGroupLastMsgId = new Map<string, number>(); // normChatId -> highest seen msgId
const pendingChannelCatchUps = new Set<string>();

let userbotWatchedPollQueue: string[] = [];
let userbotPollCursor = 0;
let userbotPollerInterval: ReturnType<typeof setInterval> | null = null;
let userbotIsPolling = false;
let userbotPollFloodUntil = 0;
let userbotLastHealthOkAt = 0;
let userbotLastGetStateAt = 0;
let userbotLastMatchAt = 0;
let userbotLastDialogRetryAt = 0;
let userbotReconnectingSince = 0;
let userbotTransportDownSince = 0;
let userbotConsecutiveHealthFailures = 0;
let userbotStartPromise: Promise<boolean> | null = null;
let userbotActiveSessionFingerprint = "";
let userbotDialogsCache: { groups: Array<{ id: string; title: string; username: string; isChannel: boolean }>; fetchedAt: number } | null = null;
let userbotDialogsInFlight: Promise<Array<{ id: string; title: string; username: string; isChannel: boolean }>> | null = null;

const USERBOT_DIALOGS_CACHE_TTL_MS = 60_000;
const USERBOT_SENDER_CACHE_TTL_MS = 30 * 60_000;
const USERBOT_PROCESSED_TTL_MS = 2 * 60 * 60_000;
const USERBOT_MAX_PROCESSED_CACHE = 10_000;
// Flood-safe catch-up cadence for servers running multiple bots on the same IP:
// 1 group every ~40s (with jitter) keeps RPC load ~16x lower while still catching missed messages,
// while real-time NewMessage + instant UpdateChannelTooLong handle live traffic.
const USERBOT_POLL_INTERVAL_MS = 40_000 + Math.floor(Math.random() * 8_000);
const USERBOT_POLL_GROUPS_PER_TICK = 1;
const USERBOT_GETSTATE_HEARTBEAT_MS = 4 * 60_000; // Keep Telegram push stream awake every 4 min (15 tiny RPCs/hr)

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Timeout (${ms}ms) in ${label}`)), ms);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function extractFloodWaitSeconds(err: any): number {
  if (!err) return 0;
  if (typeof err.seconds === "number" && err.seconds > 0) return err.seconds;
  const msg = String(err.message || err.errorMessage || err || "");
  const m = msg.match(/FLOOD_WAIT_(\d+)|wait of (\d+) seconds/i);
  if (m) {
    const secs = Number(m[1] || m[2] || 0);
    if (secs > 0) return secs;
  }
  return 0;
}

function normalizeChatIdKey(id: any): string {
  if (id === null || id === undefined) return "";
  return String(id).trim().toLowerCase().replace(/^-100/, "").replace(/^-/, "");
}

function cleanTitleForWatchMatch(s: string): string {
  const normalized = normalizePersianArabicNumbers(s || "").toLowerCase();
  return normalized.replace(/[^a-zA-Z0-9\u0600-\u06FF]/g, "");
}

function isDeletedOrInactiveTitle(title: string): boolean {
  const lower = (title || "").toLowerCase();
  return (
    lower.includes("deleted account") ||
    lower.includes("deactivated") ||
    lower.includes("حذف شده") ||
    lower.includes("حذفی")
  );
}

function matchesUserbotWatchlist(chatId: string, chatTitle: string, chatUsername: string): boolean {
  if (!state.config.userbotGroups || state.config.userbotGroups.trim() === "") {
    return true;
  }
  const watched = state.config.userbotGroups
    .split(",")
    .map(x => x.trim().toLowerCase())
    .filter(Boolean);
  if (watched.length === 0) return true;

  const normChatId = normalizeChatIdKey(chatId);
  const normChatTitle = cleanTitleForWatchMatch(chatTitle || "");
  const cleanU = (chatUsername || "").toLowerCase().replace(/^@/, "");

  return watched.some(w => {
    const normW = normalizeChatIdKey(w);
    if (normChatId && normW && normChatId === normW) return true;

    if (cleanU) {
      const cleanW = w.replace(/^@/, "");
      if (cleanU === cleanW) return true;
    }

    const normWTitle = cleanTitleForWatchMatch(w);
    if (normWTitle && normChatTitle && (normChatTitle.includes(normWTitle) || normWTitle.includes(normChatTitle))) {
      return true;
    }

    return false;
  });
}

function pruneProcessedUserbotMessages() {
  const now = Date.now();
  if (processedUserbotMessages.size > USERBOT_MAX_PROCESSED_CACHE) {
    for (const [key, ts] of processedUserbotMessages) {
      if (now - ts > USERBOT_PROCESSED_TTL_MS || processedUserbotMessages.size > USERBOT_MAX_PROCESSED_CACHE * 0.8) {
        processedUserbotMessages.delete(key);
      }
      if (processedUserbotMessages.size <= USERBOT_MAX_PROCESSED_CACHE * 0.75) break;
    }
  }
}

function getAdminChatIds(): string[] {
  const raw = String(state?.config?.adminId || "").trim() || String(process.env.ADMIN_ID || "").trim();
  return normalizeAdminIdsList(raw);
}

// Send a message (and optional forwarded message) to ALL configured admins safely.
// One invalid/unreachable admin ID NEVER blocks delivery to the other admins.
async function notifyAdminsByBotSafe(
  text: string,
  options: { parse_mode?: "HTML" | "Markdown" } = { parse_mode: "HTML" },
  forwardFromChatId?: number | string,
  forwardMessageId?: number
): Promise<boolean> {
  if (!bot) return false;
  const adminIds = getAdminChatIds();
  if (adminIds.length === 0) return false;

  const isHtml = options.parse_mode === "HTML";
  const chunks = isHtml ? splitTelegramHtmlMessage(text, 3850) : [text];
  let deliveredAny = false;

  for (const adminId of adminIds) {
    try {
      for (const chunk of chunks) {
        try {
          await withTimeout(
            bot.telegram.sendMessage(adminId, chunk, options),
            10000,
            "bot.sendMessage(admin)"
          );
        } catch (sendErr: any) {
          const errStr = String(sendErr?.message || sendErr || "");
          if (errStr.includes("can't parse entities")) {
            const plain = isHtml ? chunk.replace(/<[^>]+>/g, "") : chunk;
            await withTimeout(bot.telegram.sendMessage(adminId, plain), 10000, "bot.sendMessage(admin.plain)");
          } else {
            throw sendErr;
          }
        }
      }
      deliveredAny = true;
    } catch (err) {
      console.error(`Failed to notify admin ${adminId} via main Bot:`, err);
    }

    if (forwardFromChatId !== undefined && forwardMessageId) {
      try {
        await withTimeout(
          bot.telegram.forwardMessage(adminId, forwardFromChatId, forwardMessageId),
          8000,
          "bot.forwardMessage(admin)"
        );
      } catch (fe) {
        console.warn(`Could not forward message to admin ${adminId}:`, fe);
      }
    }
  }

  return deliveredAny;
}

function splitTelegramHtmlMessage(html: string, maxLen = 3850): string[] {
  if (!html || html.length <= maxLen) return [html];
  const chunks: string[] = [];
  const lines = html.split("\n");
  let current = "";
  for (const line of lines) {
    if (current.length + line.length + 1 > maxLen) {
      if (current.trim()) {
        chunks.push(current);
        current = "";
      }
      if (line.length > maxLen) {
        let pos = 0;
        while (pos < line.length) {
          chunks.push(line.slice(pos, pos + maxLen));
          pos += maxLen;
        }
      } else {
        current = line;
      }
    } else {
      current = current ? `${current}\n${line}` : line;
    }
  }
  if (current.trim()) chunks.push(current);
  return chunks.length > 0 ? chunks : [html.slice(0, maxLen)];
}

async function notifyAdminsSafe(htmlMsg: string): Promise<boolean> {
  const adminIds = getAdminChatIds();
  if (adminIds.length === 0) return false;

  const chunks = splitTelegramHtmlMessage(htmlMsg, 3850);
  let deliveredAny = await notifyAdminsByBotSafe(htmlMsg, { parse_mode: "HTML" });

  // Fallback: Notify admins directly via Userbot PV if main bot failed or isn't running
  if (!deliveredAny && userbotClient?.connected) {
    const targets = botMe?.username ? [botMe.username] : adminIds;
    for (const target of targets) {
      try {
        for (const chunk of chunks) {
          await withTimeout(
            userbotClient.sendMessage(target, {
              message: chunk,
              parseMode: "html"
            }),
            10000,
            "userbot.sendMessage(admin)"
          );
        }
        deliveredAny = true;
      } catch (uErr) {
        console.error(`Failed to notify admin ${target} via Userbot client:`, uErr);
      }
    }
  }

  return deliveredAny;
}

function getUserbotSessionFingerprint(): string {
  return [
    state.config.userbotApiId || "",
    state.config.userbotApiHash || "",
    state.config.userbotSession || "",
    state.config.proxyUrl || ""
  ].join("|");
}

function extractChatIdFromMessage(message: any): { chatIdStr: string; normChatId: string; isPrivate: boolean } {
  const peer = message?.peerId;
  if (peer) {
    const className = peer.className || "";
    if (className === "PeerUser" || (peer.userId !== undefined && peer.channelId === undefined && peer.chatId === undefined)) {
      return { chatIdStr: "", normChatId: "", isPrivate: true };
    }
    if (peer.channelId !== undefined && peer.channelId !== null) {
      const rawId = String(peer.channelId);
      const norm = normalizeChatIdKey(rawId);
      return { chatIdStr: `-100${norm}`, normChatId: norm, isPrivate: false };
    }
    if (peer.chatId !== undefined && peer.chatId !== null) {
      const rawId = String(peer.chatId);
      const norm = normalizeChatIdKey(rawId);
      return { chatIdStr: `-${norm}`, normChatId: norm, isPrivate: false };
    }
  }

  if (message?.isPrivate) {
    return { chatIdStr: "", normChatId: "", isPrivate: true };
  }

  if (message?.chatId !== undefined && message?.chatId !== null) {
    const chatIdStr = String(message.chatId);
    const normChatId = normalizeChatIdKey(chatIdStr);
    // In Telegram, positive chatId without peerChannel/peerChat is a private user chat
    const isPrivate = !chatIdStr.startsWith("-") && !message?.isGroup && !message?.isChannel;
    return { chatIdStr, normChatId, isPrivate };
  }

  return { chatIdStr: "", normChatId: "", isPrivate: true };
}

async function resolveUserbotSender(message: any): Promise<UserbotSenderMeta> {
  const rawSenderId = String(
    message?.senderId ??
    (message?.fromId as any)?.userId ??
    (message?.fromId as any)?.channelId ??
    ""
  ).trim();

  // 1. Check in-memory entity already attached to message (0 RPCs)
  const memSender = message?.sender;
  if (memSender && (memSender.id || rawSenderId)) {
    const meta: UserbotSenderMeta = {
      id: String(memSender.id ?? rawSenderId),
      firstName: String(memSender.firstName || memSender.title || ""),
      lastName: String(memSender.lastName || ""),
      username: String(memSender.username || ""),
      cachedAt: Date.now()
    };
    if (meta.id) userbotSenderCache.set(meta.id, meta);
    return meta;
  }

  // 2. Check sender cache (0 RPCs)
  if (rawSenderId) {
    const cached = userbotSenderCache.get(rawSenderId);
    if (cached && Date.now() - cached.cachedAt < USERBOT_SENDER_CACHE_TTL_MS) {
      return cached;
    }
  }

  // 3. Fallback RPC with strict timeout (only called when message actually matched or username rule requires it)
  try {
    const fetched: any = await withTimeout(message.getSender(), 5000, "message.getSender");
    if (fetched) {
      const meta: UserbotSenderMeta = {
        id: String(fetched.id ?? rawSenderId),
        firstName: String(fetched.firstName || fetched.title || ""),
        lastName: String(fetched.lastName || ""),
        username: String(fetched.username || ""),
        cachedAt: Date.now()
      };
      if (meta.id) {
        if (userbotSenderCache.size > 5000) userbotSenderCache.clear();
        userbotSenderCache.set(meta.id, meta);
      }
      return meta;
    }
  } catch (e) {
    // Ignore sender lookup error; proceed with numeric senderId
  }

  return {
    id: rawSenderId,
    firstName: "",
    lastName: "",
    username: "",
    cachedAt: Date.now()
  };
}

async function processUserbotMessage(
  message: any,
  source: "realtime" | "poll",
  knownChatMeta?: UserbotChatMeta
): Promise<void> {
  try {
    if (!message) return;
    // Sync inventory/config from disk if changed (2s mtime cache -> ~0ms overhead)
    // Ensures items manually added from the bot or panel are NEVER missed!
    loadState();
    if (state.config.userbotEnabled === false) return;

    // Use rawText/message FIRST to avoid GramJS MarkdownParser injecting ** or __ into part codes!
    const rawText = String(message.rawText || message.message || message.text || "").trim();
    if (!rawText) return;

    // Prevent echoing our own bot alerts
    if (
      rawText.startsWith("📥 ثبت درخواست خرید جدید") ||
      rawText.startsWith("🌟 اطلاع‌رسانی ویژه:")
    ) {
      return;
    }

    // 1. Identify chat WITHOUT RPCs whenever possible
    let chatIdStr = knownChatMeta?.chatIdStr || "";
    let normChatId = knownChatMeta?.normChatId || "";
    let chatTitle = knownChatMeta?.title || "";
    let chatUsername = knownChatMeta?.username || "";
    let chatInputPeer: any = knownChatMeta?.inputEntity || message.peerId || message.chatId || null;

    if (!normChatId) {
      const extracted = extractChatIdFromMessage(message);
      if (extracted.isPrivate || !extracted.normChatId) return;
      chatIdStr = extracted.chatIdStr;
      normChatId = extracted.normChatId;
    }

    // Check in-memory chat cache & attached entity (0 RPCs)
    const cachedChat = knownChatMeta || userbotChatMetaCache.get(normChatId);
    if (cachedChat) {
      chatIdStr = cachedChat.chatIdStr || chatIdStr;
      chatTitle = cachedChat.title || chatTitle;
      chatUsername = cachedChat.username || chatUsername;
      if (cachedChat.inputEntity) chatInputPeer = cachedChat.inputEntity;
    } else if (message.chat) {
      chatTitle = String(message.chat.title || "");
      chatUsername = String(message.chat.username || "");
      userbotChatMetaCache.set(normChatId, {
        chatIdStr,
        normChatId,
        title: chatTitle || "گروه تحت پایش سلف",
        username: chatUsername,
        inputEntity: message.inputChat || message.chat || message.peerId,
        isChannel: !!message.isChannel,
        isGroup: !!message.isGroup,
        updatedAt: Date.now()
      });
    }

    // 2. Deduplicate across real-time NewMessage & catch-up polling
    const msgId = Number(message.id || 0);
    if (msgId > 0) {
      const prevMaxId = watchedGroupLastMsgId.get(normChatId) || 0;
      if (msgId > prevMaxId) {
        watchedGroupLastMsgId.set(normChatId, msgId);
      }

      const dedupeKey = `${normChatId}:${msgId}`;
      if (processedUserbotMessages.has(dedupeKey)) {
        return;
      }
      processedUserbotMessages.set(dedupeKey, Date.now());
      pruneProcessedUserbotMessages();
    }

    // Only call getChat() RPC if we still lack title AND watchlist might match by title/username
    if (!chatTitle && state.config.userbotGroups && state.config.userbotGroups.trim() !== "") {
      if (!matchesUserbotWatchlist(chatIdStr, "", "")) {
        try {
          const fetchedChat: any = await withTimeout(message.getChat(), 5000, "message.getChat");
          if (fetchedChat) {
            chatTitle = String(fetchedChat.title || "");
            chatUsername = String(fetchedChat.username || "");
            userbotChatMetaCache.set(normChatId, {
              chatIdStr,
              normChatId,
              title: chatTitle || "گروه تحت پایش سلف",
              username: chatUsername,
              inputEntity: message.inputChat || fetchedChat || message.peerId,
              isChannel: !!fetchedChat.broadcast || !!fetchedChat.megagroup,
              isGroup: !fetchedChat.broadcast,
              updatedAt: Date.now()
            });
          }
        } catch (e) {
          // Ignore RPC failure and continue with numeric ID
        }
      }
    }

    if (!chatTitle) chatTitle = "گروه تحت پایش سلف";
    if (isDeletedOrInactiveTitle(chatTitle)) return;

    // 3. Check Watchlist (0 RPCs)
    if (!matchesUserbotWatchlist(chatIdStr, chatTitle, chatUsername)) {
      return;
    }

    // 4. Fast pre-check for userRules (avoid getSender RPC on 95%+ non-matching messages!)
    const enabledRules = (state.config.userRules || []).filter(r => r && r.enabled !== false);
    const rawSenderId = String(
      message.senderId ??
      (message.fromId as any)?.userId ??
      (message.fromId as any)?.channelId ??
      ""
    ).trim();
    const cachedSender = rawSenderId ? userbotSenderCache.get(rawSenderId) : undefined;
    const inlineSender = message.sender;
    const knownUsername = String(inlineSender?.username || cachedSender?.username || "");

    let matchedUserRule = enabledRules.length > 0
      ? findMatchingUserRule(rawSenderId, knownUsername, enabledRules)
      : undefined;

    if (matchedUserRule?.action === "NEVER_NOTIFY") {
      return;
    }

    // Only fetch sender proactively if there is an enabled ALWAYS_NOTIFY rule targeting a @username
    // and we don't know this sender's username yet.
    const hasUsernameAlwaysRule = !matchedUserRule && enabledRules.some(r =>
      r.action === "ALWAYS_NOTIFY" && !/^(id:)?\d+$/i.test(String(r.target || "").trim())
    );
    let resolvedSender: UserbotSenderMeta | null = null;
    if (hasUsernameAlwaysRule && !knownUsername) {
      resolvedSender = await resolveUserbotSender(message);
      matchedUserRule = findMatchingUserRule(resolvedSender.id, resolvedSender.username, enabledRules);
      if (matchedUserRule?.action === "NEVER_NOTIFY") return;
    }

    // 5. Handle ALWAYS_NOTIFY (VIP) rule
    if (matchedUserRule?.action === "ALWAYS_NOTIFY") {
      const senderMeta = resolvedSender || await resolveUserbotSender(message);
      const senderId = senderMeta.id;
      const senderFullName = `${senderMeta.firstName} ${senderMeta.lastName}`.trim();
      const senderUsername = senderMeta.username;

      console.log(`[Userbot:${source}] ALWAYS_NOTIFY triggered for ${senderId} (@${senderUsername}) in ${chatTitle}`);

      const matchedItems = findMatchingInventoryItems(rawText, state.inventory);

      let vipNotifyMsg = `🌟 <b>اطلاع‌رسانی ویژه: پیام از شخص تحت پایش اختصاصی (VIP)!</b>\n\n`;
      if (matchedUserRule.name) {
        vipNotifyMsg += `🏷️ <b>عنوان قانون:</b> <code>${escapeHtml(matchedUserRule.name)}</code>\n`;
      }
      vipNotifyMsg += `👥 <b>مشخصات گروه:</b> ${escapeHtml(chatTitle)}\n`;
      vipNotifyMsg += `🆔 <b>آیدی گروه:</b> <code>${chatIdStr}</code>\n\n`;

      vipNotifyMsg += `👤 <b>مشخصات فرستنده:</b>\n`;
      vipNotifyMsg += `🔹 نام: <a href="tg://user?id=${senderId}"><b>${escapeHtml(senderFullName || "ناشناس")}</b></a>\n`;
      vipNotifyMsg += `🔹 نام کاربری: <a href="tg://user?id=${senderId}">${senderUsername ? `@${escapeHtml(senderUsername)}` : "بدون‌یوزرنیم"}</a>\n`;
      vipNotifyMsg += `🆔 <b>آیدی عددی:</b> <a href="tg://user?id=${senderId}"><code>${senderId}</code></a>\n\n`;

      if (matchedItems.length > 0) {
        vipNotifyMsg += `📦 <b>کالاهای تطبیق‌یافته در انبار:</b>\n\n`;
        for (const item of matchedItems) {
          if (!state.customers) state.customers = [];
          state.customers.push({
            userId: senderId,
            username: senderUsername || "بدون‌نام",
            chatId: chatIdStr,
            chatTitle: chatTitle,
            itemCode: String(item.code),
            itemName: String(item.name),
            date: new Date().toISOString()
          });

          vipNotifyMsg += `✅ <b>کد محصول:</b> <code>${escapeHtml(item.code)}</code>\n`;
          vipNotifyMsg += `🔸 <b>نام محصول:</b> ${escapeHtml(item.name)}\n`;
          vipNotifyMsg += `🔢 <b>موجودی در انبار:</b> <b>${escapeHtml(String(item.stock))}</b>\n\n`;
        }
        saveState();
      } else {
        vipNotifyMsg += `ℹ️ <i>کدهای پیام در انبار شما نبود، ولی طبق قانون شخص ویژه (Always Notify) برای شما ارسال شد.</i>\n\n`;
      }

      vipNotifyMsg += `📝 <b>متن کامل پیام فرستنده:</b>\n« ${escapeHtml(rawText)} »\n\n`;

      await notifyAdminsSafe(vipNotifyMsg);

      // Forward original message to admin (non-fatal)
      if (matchedUserRule.forwardMessage !== false && state.config.adminId && userbotClient?.connected && msgId > 0) {
        try {
          const forwardTarget = (botMe && botMe.username) ? botMe.username : getAdminChatIds()[0];
          if (forwardTarget) {
            await withTimeout(
              userbotClient.forwardMessages(forwardTarget, {
                messages: [msgId],
                fromPeer: chatInputPeer || chatIdStr
              }),
              8000,
              "userbot.forwardMessages(vip)"
            );
          }
        } catch (forwardErr) {
          console.warn("Failed userbot VIP message forwarding to admin:", forwardErr);
        }
      }
      return;
    }

    // 6. Standard Purchase Request & O(1) Inventory Match (ZERO RPCs for non-matching messages!)
    if (!isPurchaseRequest(rawText)) return;

    const matchedItems = findMatchingInventoryItems(rawText, state.inventory);
    if (matchedItems.length === 0) return;

    // Include ALL matched items (including stock === 0, e.g. manually added items via inline button)
    const availableItems = matchedItems;

    // 7. Message MATCHED! Now resolve sender details & re-check NEVER_NOTIFY by username
    const senderMeta = resolvedSender || await resolveUserbotSender(message);
    const senderId = senderMeta.id;
    const senderFullName = `${senderMeta.firstName} ${senderMeta.lastName}`.trim();
    const senderUsername = senderMeta.username;

    if (enabledRules.length > 0) {
      const finalRule = findMatchingUserRule(senderId, senderUsername, enabledRules);
      if (finalRule?.action === "NEVER_NOTIFY") {
        return;
      }
    }

    // Ensure we have chat title if it was still placeholder
    if (chatTitle === "گروه تحت پایش سلف") {
      try {
        const fetchedChat: any = await withTimeout(message.getChat(), 4000, "message.getChat(match)");
        if (fetchedChat?.title) {
          chatTitle = String(fetchedChat.title);
          userbotChatMetaCache.set(normChatId, {
            chatIdStr,
            normChatId,
            title: chatTitle,
            username: String(fetchedChat.username || ""),
            inputEntity: message.inputChat || fetchedChat || chatInputPeer,
            isChannel: !!fetchedChat.broadcast || !!fetchedChat.megagroup,
            isGroup: !fetchedChat.broadcast,
            updatedAt: Date.now()
          });
        }
      } catch (e) {}
    }

    userbotLastMatchAt = Date.now();
    console.log(`[Userbot:${source}] Matched ${availableItems.length} item(s) in "${chatTitle}" (${chatIdStr}) msg#${msgId}`);

    let adminNotifyMsg = `📥 <b>ثبت درخواست خرید جدید از طریق ربات کاربر (سلف)!</b>\n\n`;
    adminNotifyMsg += `👥 <b>مشخصات گروه:</b> ${escapeHtml(chatTitle)}\n`;
    adminNotifyMsg += `🆔 <b>آیدی گروه:</b> <code>${chatIdStr}</code>\n\n`;

    adminNotifyMsg += `👤 <b>مشخصات خریدار:</b>\n`;
    adminNotifyMsg += `🔹 نام: <a href="tg://user?id=${senderId}"><b>${escapeHtml(senderFullName || "ناشناس")}</b></a>\n`;
    adminNotifyMsg += `🔹 نام کاربری: <a href="tg://user?id=${senderId}">${senderUsername ? `@${escapeHtml(senderUsername)}` : "بدون‌یوزرنیم"}</a>\n`;
    adminNotifyMsg += `🆔 <b>آیدی عددی خریدار:</b> <a href="tg://user?id=${senderId}"><code>${senderId}</code></a>\n\n`;
    adminNotifyMsg += `📦 <b>کالاهای اسکن‌شده:</b> \n\n`;

    for (const item of availableItems) {
      if (!state.customers) state.customers = [];
      state.customers.push({
        userId: senderId,
        username: senderUsername || "بدون‌نام",
        chatId: chatIdStr,
        chatTitle: chatTitle,
        itemCode: String(item.code),
        itemName: String(item.name),
        date: new Date().toISOString()
      });

      adminNotifyMsg += `✅ <b>کد محصول:</b> <code>${escapeHtml(item.code)}</code>\n`;
      adminNotifyMsg += `🔸 <b>نام محصول:</b> ${escapeHtml(item.name)}\n`;
      adminNotifyMsg += `🔢 <b>موجودی در انبار:</b> <b>${escapeHtml(String(item.stock))}</b>\n\n`;
    }

    saveState();
    adminNotifyMsg += `📝 <b>متن پیام خریدار:</b>\n« ${escapeHtml(rawText)} »\n\n`;

    // 8. Notify Admin FIRST (never blocked or delayed by customer PMs!)
    await notifyAdminsSafe(adminNotifyMsg);

    // 9. Forward original message to admin for context (non-blocking / short timeout)
    if (state.config.adminId && userbotClient?.connected && msgId > 0) {
      try {
        const forwardTarget = (botMe && botMe.username) ? botMe.username : getAdminChatIds()[0];
        if (forwardTarget) {
          await withTimeout(
            userbotClient.forwardMessages(forwardTarget, {
              messages: [msgId],
              fromPeer: chatInputPeer || chatIdStr
            }),
            8000,
            "userbot.forwardMessages"
          );
        }
      } catch (forwardErr) {
        console.warn("Failed userbot message forwarding to admin:", forwardErr);
      }
    }

    // 10. Optional Customer PM AFTER admin is already notified
    if (state.config.disableCustomerPm !== true && senderId) {
      for (const item of availableItems) {
        let pmText = state.config.customerMessage && state.config.customerMessage.trim() !== ""
          ? state.config.customerMessage
          : `سلام دوست گرامی، درخواست شما برای خرید کالای «<b>{name}</b>» با کد «<b>{code}</b>» با موفقیت ثبت شد.\nمدیریت ربات به زودی برای هماهنگی‌های لازم با شما ارتباط می‌گیرد.🌸`;
        pmText = pmText.replace(/{code}/g, item.code).replace(/{name}/g, item.name);

        let customerNotifiedByBot = false;
        if (bot) {
          try {
            await withTimeout(
              bot.telegram.sendMessage(senderId, pmText, { parse_mode: "HTML" }),
              8000,
              "bot.pmCustomer"
            );
            customerNotifiedByBot = true;
          } catch (e) {
            // Expected when customer has not started the main bot
          }
        }

        if (!customerNotifiedByBot && userbotClient?.connected && Date.now() >= userbotPollFloodUntil) {
          try {
            await withTimeout(
              userbotClient.sendMessage(senderId, { message: pmText, parseMode: "html" }),
              8000,
              "userbot.pmCustomer"
            );
          } catch (ue: any) {
            const floodSecs = extractFloodWaitSeconds(ue);
            if (floodSecs > 0) {
              userbotPollFloodUntil = Date.now() + (floodSecs + 2) * 1000;
            }
            console.warn("Userbot failed to PM client:", ue?.message || ue);
            break;
          }
        }
      }
    }
  } catch (evtErr) {
    console.error(`[Userbot:${source}] Error inside message processor:`, evtErr);
  }
}

async function fetchUserbotDialogsCached(forceRefresh = false): Promise<Array<{ id: string; title: string; username: string; isChannel: boolean }>> {
  const now = Date.now();
  if (!forceRefresh && userbotDialogsCache && now - userbotDialogsCache.fetchedAt < USERBOT_DIALOGS_CACHE_TTL_MS) {
    return userbotDialogsCache.groups;
  }

  if (userbotDialogsInFlight) {
    return userbotDialogsInFlight;
  }

  if (!userbotClient) {
    throw new Error("ربات کاربر متصل نیست.");
  }

  userbotDialogsInFlight = (async () => {
    const client = userbotClient;
    if (!client) throw new Error("ربات کاربر متصل نیست.");

    const dialogs = await withTimeout(client.getDialogs({ limit: 250 }), 20000, "client.getDialogs");
    const groups: Array<{ id: string; title: string; username: string; isChannel: boolean }> = [];

    for (const d of dialogs) {
      if (!d.isGroup && !d.isChannel) continue;

      const entity = d.entity as any;
      if (entity) {
        if (entity.left || entity.kicked || entity.deactivated) continue;
        const className = entity.className || "";
        if (className.includes("Forbidden") || className.includes("Empty")) continue;
      }

      const title = d.title || "";
      if (isDeletedOrInactiveTitle(title)) continue;

      const username = entity?.username ? String(entity.username) : "";
      const chatIdStr = String(d.id);
      const normChatId = normalizeChatIdKey(chatIdStr);

      userbotChatMetaCache.set(normChatId, {
        chatIdStr,
        normChatId,
        title: title || "بدون نام",
        username,
        inputEntity: d.inputEntity || entity,
        isChannel: !!d.isChannel,
        isGroup: !!d.isGroup,
        updatedAt: Date.now()
      });

      const topMsgId = Number((d as any).message?.id || (d as any).dialog?.topMessage || 0);
      if (topMsgId > 0 && !watchedGroupLastMsgId.has(normChatId)) {
        watchedGroupLastMsgId.set(normChatId, topMsgId);
      }

      groups.push({
        id: chatIdStr,
        title: title || "بدون نام",
        username,
        isChannel: !!d.isChannel
      });
    }

    userbotDialogsCache = { groups, fetchedAt: Date.now() };
    userbotLastHealthOkAt = Date.now();
    userbotConsecutiveHealthFailures = 0;
    return groups;
  })().finally(() => {
    userbotDialogsInFlight = null;
  });

  return userbotDialogsInFlight;
}

async function refreshWatchedGroupsFromConfig(client?: TelegramClient | null) {
  const activeClient = client || userbotClient;
  const hasExplicitWatchlist = Boolean(state.config.userbotGroups && state.config.userbotGroups.trim() !== "");
  const matchedIds: string[] = [];

  for (const [normId, meta] of userbotChatMetaCache.entries()) {
    if (matchesUserbotWatchlist(meta.chatIdStr, meta.title, meta.username)) {
      matchedIds.push(normId);
    }
  }

  // If user configured explicit IDs/@usernames that weren't in the top 250 dialogs, resolve them explicitly
  if (hasExplicitWatchlist && activeClient?.connected) {
    const entries = state.config.userbotGroups!
      .split(",")
      .map(x => x.trim())
      .filter(Boolean);

    for (const rawEntry of entries) {
      const alreadyMatched = matchedIds.some(normId => {
        const meta = userbotChatMetaCache.get(normId);
        if (!meta) return false;
        const normEntry = normalizeChatIdKey(rawEntry);
        if (normEntry && meta.normChatId === normEntry) return true;
        if (meta.username && meta.username.toLowerCase() === rawEntry.toLowerCase().replace(/^@/, "")) return true;
        const cleanEntry = cleanTitleForWatchMatch(rawEntry);
        const cleanMeta = cleanTitleForWatchMatch(meta.title);
        return Boolean(cleanEntry && cleanMeta && (cleanMeta.includes(cleanEntry) || cleanEntry.includes(cleanMeta)));
      });

      if (!alreadyMatched) {
        const isNumericOrUsername = /^-?\d+$/.test(rawEntry) || rawEntry.startsWith("@") || /^[a-zA-Z0-9_]{4,}$/.test(rawEntry);
        if (!isNumericOrUsername) continue;
        try {
          const peerArg: any = /^-?\d+$/.test(rawEntry) ? BigInt(rawEntry) : rawEntry.replace(/^@/, "");
          const entity: any = await withTimeout(activeClient.getEntity(peerArg), 8000, "resolveWatchedGroup");
          if (entity) {
            const inputEntity = await withTimeout(activeClient.getInputEntity(entity), 5000, "getInputEntity").catch(() => entity);
            const rawId = String(entity.id || rawEntry);
            const normId = normalizeChatIdKey(rawId);
            const isChan = entity.className === "Channel";
            const chatIdStr = isChan ? `-100${normId}` : `-${normId}`;
            userbotChatMetaCache.set(normId, {
              chatIdStr,
              normChatId: normId,
              title: String(entity.title || rawEntry),
              username: String(entity.username || ""),
              inputEntity,
              isChannel: isChan,
              isGroup: !entity.broadcast,
              updatedAt: Date.now()
            });
            if (!matchedIds.includes(normId)) matchedIds.push(normId);
          }
        } catch (e) {
          // Non-fatal: group might not be resolvable directly
        }
      }
    }
  }

  userbotWatchedPollQueue = hasExplicitWatchlist
    ? matchedIds.slice(0, 25)
    : matchedIds.slice(0, 10);
  userbotPollCursor = 0;

  console.log(`[Userbot] Active catch-up watchlist ready: ${userbotWatchedPollQueue.length} group(s) tracked.`);
}

async function pollSingleUserbotGroup(client: TelegramClient, normChatId: string): Promise<void> {
  if (!client?.connected || state.config.userbotEnabled === false) return;
  if (Date.now() < userbotPollFloodUntil) return;

  const meta = userbotChatMetaCache.get(normChatId);
  if (!meta || !meta.inputEntity) return;

  const lastId = watchedGroupLastMsgId.get(normChatId) || 0;

  try {
    if (lastId <= 0) {
      // First-time baseline: fetch only latest message ID without alerting old history
      const latest = await withTimeout(
        client.getMessages(meta.inputEntity, { limit: 1 }),
        10000,
        `poll.init(${normChatId})`
      );
      if (latest && latest.length > 0 && latest[0]?.id) {
        watchedGroupLastMsgId.set(normChatId, Number(latest[0].id));
      }
      userbotLastHealthOkAt = Date.now();
      userbotConsecutiveHealthFailures = 0;
      return;
    }

    const missedMessages = await withTimeout(
      client.getMessages(meta.inputEntity, { limit: 30, minId: lastId }),
      10000,
      `poll.getMessages(${normChatId})`
    );

    userbotLastHealthOkAt = Date.now();
    userbotConsecutiveHealthFailures = 0;

    if (!missedMessages || missedMessages.length === 0) return;

    // Process oldest -> newest so order is preserved
    const ordered = [...missedMessages].sort((a: any, b: any) => Number(a?.id || 0) - Number(b?.id || 0));
    for (const msg of ordered) {
      if (!msg || Number(msg.id || 0) <= lastId) continue;
      await processUserbotMessage(msg, "poll", meta);
    }
  } catch (err: any) {
    const floodSecs = extractFloodWaitSeconds(err);
    if (floodSecs > 0) {
      // Only pause catch-up polling during GetHistory FloodWait; keep real-time & GetState heartbeat alive!
      userbotPollFloodUntil = Date.now() + (floodSecs + 5) * 1000;
      console.warn(`[Userbot] FloodWait (${floodSecs}s) during catch-up poll; pausing poll only (real-time listener stays active).`);
      return;
    }
    const errMsg = String(err?.message || err || "");
    if (
      errMsg.includes("CHANNEL_PRIVATE") ||
      errMsg.includes("CHANNEL_INVALID") ||
      errMsg.includes("CHAT_ID_INVALID") ||
      errMsg.includes("USER_BANNED_IN_CHANNEL")
    ) {
      userbotWatchedPollQueue = userbotWatchedPollQueue.filter(id => id !== normChatId);
      return;
    }
    // Do NOT increment global health failure counter for a single group's timeout/error
    // when the live real-time socket & GetState heartbeat may still be completely healthy.
    console.warn(`[Userbot] Catch-up poll error for "${meta.title}" (${normChatId}): ${errMsg}`);
  }
}

async function runUserbotCatchUpCycle(): Promise<void> {
  if (userbotIsPolling) return;
  if (!userbotClient || !userbotClient.connected || state.config.userbotEnabled === false) return;
  if (Date.now() < userbotPollFloodUntil) return;

  userbotIsPolling = true;
  try {
    const client = userbotClient;
    if (!client?.connected) return;

    // Auto-retry dialog preload if initial startup failed and watchlist is still empty
    if (userbotWatchedPollQueue.length === 0 && Date.now() - userbotLastDialogRetryAt > 120_000) {
      userbotLastDialogRetryAt = Date.now();
      try {
        await fetchUserbotDialogsCached(true);
        await refreshWatchedGroupsFromConfig(client);
      } catch (retryErr: any) {
        console.warn("[Userbot] Retry dialog sync warning:", retryErr?.message || retryErr);
      }
    }

    // 1. Prioritize any channels that just sent UpdateChannelTooLong
    if (pendingChannelCatchUps.size > 0) {
      const urgent = Array.from(pendingChannelCatchUps);
      pendingChannelCatchUps.clear();
      for (const chanId of urgent) {
        if (!userbotClient || userbotClient !== client) break;
        if (Date.now() < userbotPollFloodUntil) break;
        await pollSingleUserbotGroup(client, chanId);
      }
    }

    // 2. Gentle round-robin catch-up across watched groups (1 group per tick, flood-safe for multi-bot servers)
    const total = userbotWatchedPollQueue.length;
    if (total === 0) return;

    const batchSize = Math.min(USERBOT_POLL_GROUPS_PER_TICK, total);
    for (let i = 0; i < batchSize; i++) {
      if (!userbotClient || userbotClient !== client || !client.connected) break;
      if (Date.now() < userbotPollFloodUntil) break;
      const idx = (userbotPollCursor + i) % total;
      const normChatId = userbotWatchedPollQueue[idx];
      await pollSingleUserbotGroup(client, normChatId);
    }
    userbotPollCursor = (userbotPollCursor + batchSize) % total;
  } finally {
    userbotIsPolling = false;
  }
}

function isUserbotTransportHealthy(client: TelegramClient | null): boolean {
  if (!client || !client.connected) return false;
  const sender: any = (client as any)._sender;
  if (!sender) return true;

  // Give GramJS internal autoReconnect a 60s grace window instead of instantly destroying the socket!
  if (sender._connection && sender._connection._connected === false) {
    if (!userbotTransportDownSince) {
      userbotTransportDownSince = Date.now();
    }
    if (Date.now() - userbotTransportDownSince > 60_000) {
      return false;
    }
  } else {
    userbotTransportDownSince = 0;
  }

  if (sender.isReconnecting) {
    if (!userbotReconnectingSince) {
      userbotReconnectingSince = Date.now();
    }
    // If GramJS internal reconnect has been stuck for > 60s, declare transport unhealthy
    if (Date.now() - userbotReconnectingSince > 60_000) {
      return false;
    }
  } else {
    userbotReconnectingSince = 0;
  }
  return true;
}

async function stopUserbot(clearSessionState = false) {
  if (userbotPollerInterval) {
    clearInterval(userbotPollerInterval);
    userbotPollerInterval = null;
  }
  pendingChannelCatchUps.clear();
  userbotReconnectingSince = 0;
  userbotTransportDownSince = 0;

  const oldClient = userbotClient;
  userbotClient = null;

  if (oldClient) {
    try {
      // CRITICAL: Use destroy() instead of disconnect() so GramJS sets _destroyed=true
      // and permanently terminates the old _updateLoop instead of leaving zombie reconnects!
      await withTimeout(oldClient.destroy(), 3000, "userbot.destroy");
    } catch (e) {
      try {
        await withTimeout(oldClient.disconnect(), 2000, "userbot.disconnect");
      } catch (_) {}
    }
  }

  if (clearSessionState) {
    watchedGroupLastMsgId.clear();
    processedUserbotMessages.clear();
    userbotChatMetaCache.clear();
    userbotSenderCache.clear();
    userbotWatchedPollQueue = [];
    userbotDialogsCache = null;
    userbotActiveSessionFingerprint = "";
    userbotPollFloodUntil = 0;
    userbotLastGetStateAt = 0;
  }
}

async function startUserbot(): Promise<boolean> {
  if (userbotStartPromise) {
    return userbotStartPromise;
  }

  userbotStartPromise = (async () => {
    const newFingerprint = getUserbotSessionFingerprint();
    const sessionChanged = Boolean(userbotActiveSessionFingerprint && userbotActiveSessionFingerprint !== newFingerprint);
    const hadPreviousWatermarks = !sessionChanged && watchedGroupLastMsgId.size > 0;

    await stopUserbot(sessionChanged);

    if (!state.config.userbotSession || !state.config.userbotApiId || !state.config.userbotApiHash) {
      return false;
    }

    if (state.config.userbotEnabled === false) {
      return false;
    }

    let client: TelegramClient | null = null;
    try {
      const session = new StringSession(state.config.userbotSession);
      const proxyConfig = getGramJsProxyConfig(state.config.proxyUrl);
      client = new TelegramClient(
        session,
        Number(state.config.userbotApiId),
        state.config.userbotApiHash,
        {
          connectionRetries: 5,
          floodSleepThreshold: 15,
          autoReconnect: true,
          ...(proxyConfig ? { proxy: proxyConfig } : {})
        }
      );

      // Attach real-time push & Raw handlers BEFORE connecting / slow dialog preloads
      // so NO live messages arriving during startup are ever dropped!
      client.addEventHandler(async (event: any) => {
        userbotLastHealthOkAt = Date.now();
        userbotConsecutiveHealthFailures = 0;
        userbotTransportDownSince = 0;
        if (!event?.message) return;
        await processUserbotMessage(event.message, "realtime");
      }, new NewMessage({}));

      client.addEventHandler((update: any) => {
        if (!update) return;
        const cls = update.className || "";
        if (
          cls === "UpdateNewChannelMessage" ||
          cls === "UpdateNewMessage" ||
          cls === "UpdateShortMessage" ||
          cls === "UpdateShortChatMessage" ||
          cls === "UpdateEditChannelMessage"
        ) {
          userbotLastHealthOkAt = Date.now();
          userbotConsecutiveHealthFailures = 0;
          userbotTransportDownSince = 0;
        }
        if (cls === "NewSessionCreated" || cls === "UpdateConnectionState") {
          const isConnectedState = cls === "NewSessionCreated" || update.state === 1;
          if (isConnectedState && userbotClient === client && client?.connected) {
            userbotReconnectingSince = 0;
            userbotTransportDownSince = 0;
            withTimeout(client.invoke(new Api.updates.GetState()), 10000, "raw.GetStateOnReconnect")
              .then(() => {
                userbotLastGetStateAt = Date.now();
                userbotLastHealthOkAt = Date.now();
                userbotConsecutiveHealthFailures = 0;
              })
              .catch(() => {});
            setTimeout(() => {
              runUserbotCatchUpCycle().catch(() => {});
            }, 2000);
          }
        }
        if (cls === "UpdateChannelTooLong" && update.channelId !== undefined) {
          const normId = normalizeChatIdKey(update.channelId);
          if (normId) {
            pendingChannelCatchUps.add(normId);
            setTimeout(() => {
              runUserbotCatchUpCycle().catch(() => {});
            }, 500);
          }
        }
      }, new Raw({}));

      await withTimeout(client.connect(), 20000, "userbot.connect");
      if (!client.connected) {
        throw new Error("GramJS connect() returned without active connection.");
      }

      // Initialize MTProto session state & verify auth so Telegram actively pushes updates
      await withTimeout(client.getMe(), 15000, "userbot.getMe");
      await withTimeout(client.invoke(new Api.updates.GetState()), 10000, "userbot.GetState").catch(() => {});

      userbotClient = client;
      userbotActiveSessionFingerprint = newFingerprint;
      const now = Date.now();
      userbotLastHealthOkAt = now;
      userbotLastGetStateAt = now;
      userbotReconnectingSince = 0;
      userbotTransportDownSince = 0;
      userbotConsecutiveHealthFailures = 0;

      // Preload dialogs to warm _entityCache (accessHashes) & initialize watched groups
      try {
        await fetchUserbotDialogsCached(true);
      } catch (dlgErr: any) {
        console.warn("[Userbot] Initial dialog preload warning:", dlgErr?.message || dlgErr);
      }
      await refreshWatchedGroupsFromConfig(client);

      // Start gentle, flood-safe catch-up poller (1 group per ~40s + instant UpdateChannelTooLong)
      userbotPollerInterval = setInterval(() => {
        runUserbotCatchUpCycle().catch(() => {});
      }, USERBOT_POLL_INTERVAL_MS);

      // If this was a reconnect, immediately catch up any messages sent during the brief drop
      if (hadPreviousWatermarks) {
        setTimeout(() => {
          runUserbotCatchUpCycle().catch(() => {});
        }, 2000);
      }

      console.log("🚀 Userbot successfully connected (real-time + 4m GetState keepalive + flood-safe catch-up).");
      return true;
    } catch (err) {
      console.error("Failed to start Userbot client", err);
      if (client) {
        try {
          await withTimeout(client.destroy(), 2500, "userbot.destroyOnFail");
        } catch (_) {}
      }
      if (userbotClient === client) {
        userbotClient = null;
      }
      return false;
    }
  })().finally(() => {
    userbotStartPromise = null;
  });

  return userbotStartPromise;
}

const inventoryCallbackTokenMap = new Map<string, string>();

function makeInventoryCallbackToken(code: string): string {
  const raw = String(code || "");
  // Telegram inline button callback_data hard limit is 64 UTF-8 bytes
  if (Buffer.byteLength(`inv_addstock_${raw}`, "utf8") <= 64 && /^[\x20-\x7E]+$/.test(raw)) {
    return raw;
  }
  const hash = crypto.createHash("sha1").update(raw).digest("hex").slice(0, 12);
  const token = `h:${hash}`;
  inventoryCallbackTokenMap.set(token, raw);
  if (inventoryCallbackTokenMap.size > 5000) {
    const firstKey = inventoryCallbackTokenMap.keys().next().value;
    if (firstKey) inventoryCallbackTokenMap.delete(firstKey);
  }
  return token;
}

function resolveInventoryCallbackToken(token: string): string {
  if (token.startsWith("h:")) {
    const found = inventoryCallbackTokenMap.get(token);
    if (found) return found;
    const hash = token.slice(2);
    const matched = state.inventory.find(item =>
      crypto.createHash("sha1").update(String(item.code || "")).digest("hex").slice(0, 12) === hash
    );
    if (matched) return String(matched.code);
  }
  return token;
}

function searchInventoryItems(queryRaw: string): InventoryItem[] {
  const q = String(queryRaw || "").trim();
  if (!q) return [];
  const qNorm = normalizePersianPhrase(q);
  const qSanitized = sanitizeCode(q);
  const qLowerDigits = normalizePersianArabicNumbers(q).toLowerCase();

  const exactMatches: InventoryItem[] = [];
  const partialMatches: InventoryItem[] = [];

  for (const item of state.inventory || []) {
    const codeRaw = String(item.code || "");
    const nameRaw = String(item.name || "");
    const codeSan = sanitizeCode(codeRaw);
    const codeNorm = normalizePersianPhrase(codeRaw);
    const nameNorm = normalizePersianPhrase(nameRaw);
    const codeDigits = normalizePersianArabicNumbers(codeRaw).toLowerCase();
    const nameDigits = normalizePersianArabicNumbers(nameRaw).toLowerCase();
    const nameSan = sanitizeCode(nameRaw);

    const isExact =
      (qSanitized && codeSan && codeSan === qSanitized) ||
      (qNorm && codeNorm && codeNorm === qNorm);

    if (isExact) {
      exactMatches.push(item);
      continue;
    }

    const isPartial =
      (qLowerDigits && (codeDigits.includes(qLowerDigits) || nameDigits.includes(qLowerDigits))) ||
      (qNorm && (codeNorm.includes(qNorm) || nameNorm.includes(qNorm))) ||
      (qSanitized && qSanitized.length >= 2 && (codeSan.includes(qSanitized) || nameSan.includes(qSanitized)));

    if (isPartial) {
      partialMatches.push(item);
    }
  }

  return [...exactMatches, ...partialMatches];
}

async function sendInventorySearchResults(ctx: any, queryRaw: string, mode: "search" | "delete" = "search") {
  const allMatches = searchInventoryItems(queryRaw);
  const results = allMatches.slice(0, 20);
  const totalInventory = (state.inventory || []).length;

  if (results.length === 0) {
    return ctx.reply(
      `❌ <b>کالایی با مشخصات «${escapeHtml(queryRaw)}» در انبار یافت نشد.</b>\n\n` +
      `📊 کل کالاهای ثبت‌شده در سیستم: <b>${totalInventory}</b> مورد\n` +
      `💡 می‌توانید بخشی از کد (حتی بدون خط تیره) یا بخشی از نام کالا را دوباره جستجو کنید.`,
      {
        parse_mode: "HTML",
        reply_markup: {
          inline_keyboard: [[{ text: "🔎 جستجوی مجدد", callback_data: "action_search_product", style: "primary" }]]
        }
      }
    );
  }

  let replyText = mode === "delete"
    ? `🗑️ <b>نتایج یافت‌شده برای حذف «${escapeHtml(queryRaw)}»</b> (${allMatches.length} مورد):\n\n`
    : `✅ <b>این کالا در انبار موجود/ثبت شده است!</b>\n🔎 نتایج برای «${escapeHtml(queryRaw)}» (${allMatches.length} مورد${allMatches.length > 20 ? " — نمایش ۲۰ تای اول" : ""}):\n\n`;

  const buttons: any[][] = [];
  for (const item of results) {
    const stockNum = Number(item.stock ?? 0);
    const stockBadge = stockNum > 0
      ? `<b>${escapeHtml(String(item.stock))}</b> (موجود)`
      : `<b>0</b> (فعال در پایش ✅)`;
    replyText += `🔹 <b>کد:</b> <code>${escapeHtml(item.code)}</code>\n`;
    replyText += `📝 <b>نام:</b> ${escapeHtml(item.name || "بدون نام")}\n`;
    replyText += `📦 <b>موجودی:</b> ${stockBadge}\n\n`;

    const tok = makeInventoryCallbackToken(String(item.code));
    const shortLabel = String(item.code).slice(0, 14);
    if (mode === "delete") {
      buttons.push([{ text: `🗑️ حذف قطعی ${shortLabel}`, callback_data: `inv_del_${tok}`, style: "danger" }]);
    } else {
      buttons.push([
        { text: `🗑️ حذف ${shortLabel}`, callback_data: `inv_del_${tok}`, style: "danger" },
        { text: `✏️ ویرایش`, callback_data: `inv_edit_${tok}`, style: "primary" },
        { text: `➕ موجودی`, callback_data: `inv_addstock_${tok}`, style: "success" }
      ]);
    }
  }

  buttons.push([{ text: "🔎 جستجوی کالای دیگر", callback_data: "action_search_product", style: "primary" }]);

  return ctx.reply(replyText, {
    parse_mode: "HTML",
    reply_markup: { inline_keyboard: buttons }
  });
}

const showInventoryPage = async (ctx: any, page: number, isEdit = false) => {
  const itemsPerPage = 10;
  const totalItems = state.inventory.length;
  const totalPages = Math.ceil(totalItems / itemsPerPage) || 1;
  const safePage = Math.max(0, Math.min(page, totalPages - 1));
  
  const startIdx = safePage * itemsPerPage;
  const endIdx = startIdx + itemsPerPage;
  const items = state.inventory.slice(startIdx, endIdx);

  if (items.length === 0) {
    const emptyMsg = "📦 لیست کالاها خالی است.";
    if (isEdit) {
      return ctx.editMessageText(emptyMsg).catch(() => {});
    }
    return ctx.reply(emptyMsg);
  }

  let text = `📦 <b>لیست کالاهای ثبت‌شده</b> (${totalItems} مورد — صفحه ${safePage + 1} از ${totalPages})\n\n`;
  const buttons: any[][] = [];

  items.forEach((item) => {
    const stockNum = Number(item.stock ?? 0);
    const stockBadge = stockNum > 0
      ? `<b>${escapeHtml(String(item.stock))}</b>`
      : `<b>0</b> (فعال در پایش)`;
    text += `🔹 <b>کد:</b> <code>${escapeHtml(item.code)}</code>\n`;
    text += `📝 <b>نام:</b> ${escapeHtml(item.name || "بدون نام")}\n`;
    text += `📦 <b>موجودی:</b> ${stockBadge}\n\n`;
    
    const tok = makeInventoryCallbackToken(String(item.code));
    const shortLabel = String(item.code).slice(0, 14);
    buttons.push([
      { text: `🗑️ حذف ${shortLabel}`, callback_data: `inv_del_${tok}`, style: 'danger' },
      { text: `✏️ ویرایش`, callback_data: `inv_edit_${tok}`, style: 'primary' },
      { text: `➕ موجودی`, callback_data: `inv_addstock_${tok}`, style: 'success' }
    ]);
  });

  // Pagination row
  const paginationRow = [];
  if (safePage > 0) {
    paginationRow.push({ text: "◀️ صفحه قبلی", callback_data: `inv_page_${safePage - 1}`, style: 'primary' });
  }
  if (safePage < totalPages - 1) {
    paginationRow.push({ text: "صفحه بعدی ▶️", callback_data: `inv_page_${safePage + 1}`, style: 'primary' });
  }
  if (paginationRow.length > 0) {
    buttons.push(paginationRow);
  }

  // Add Search Button
  buttons.push([{ text: "🔍 جستجوی سریع کالا", callback_data: "action_search_product", style: 'primary' }]);

  const replyOptions = {
    parse_mode: 'HTML' as const,
    reply_markup: { inline_keyboard: buttons }
  };

  if (isEdit) {
    try {
      await ctx.editMessageText(text, replyOptions);
    } catch (err: any) {
      if (!err.message?.includes('message is not modified')) {
        console.error(err);
      }
    }
  } else {
    await ctx.reply(text, replyOptions);
  }
};

async function startBot() {
  if (bot) {
    const oldBot = bot;
    bot = null;
    try {
      oldBot.stop();
    } catch (e) {}
    await new Promise(resolve => setTimeout(resolve, 600));
  }

  if (!state.config.token || getAdminChatIds().length === 0) {
    state.isRunning = false;
    saveState();
    return false;
  }

  try {
    const agent = getTelegrafProxyAgent(state.config.proxyUrl);
    bot = new Telegraf(state.config.token, agent ? { telegram: { agent } } : undefined);

    // Middleware to hot-reload state on every bot request to stay synced across processes
    bot.use(async (ctx: any, next: any) => {
      loadState();
      return await next();
    });

    // Retrieve bot details and configure command list (Menu button next to chat box)
    try {
      botMe = await bot.telegram.getMe();
      
      // Clear global commands for everyone
      await bot.telegram.setMyCommands([]);
      
      // Set commands specifically only in the private chat scopes so they don't show up in groups
      const adminCommands = [
        { command: 'start', description: '🏠 شروع و پنل مدیریت' },
        { command: 'search', description: '🔎 جستجوی سریع کالا در انبار' },
        { command: 'settings', description: '⚙️ تنظیمات ربات' },
        { command: 'rules', description: '👥 اشخاص و قوانین مانیتورینگ' },
        { command: 'backup', description: '💾 پشتیبان‌گیری و بازگردانی' },
        { command: 'add', description: '➕ افزودن دستی کالا' },
        { command: 'delete', description: '🗑️ حذف دستی کالا' },
        { command: 'setmsg', description: '📝 تغییر پیام خریدار' },
        { command: 'help', description: '💡 راهنمای کامل' }
      ];
      
      await bot.telegram.setMyCommands(adminCommands, { scope: { type: 'all_private_chats' } });
      
      console.log(`Bot @${botMe.username} is connected.`);
    } catch (cmdErr) {
      console.error("Failed to get bot details or set commands menu", cmdErr);
    }

    // Helper to render Settings Keyboard
    const showAdminSettingsKeyboard = async (ctx: any, isEdit = false) => {
      loadState();
      const isScanOn = state.config.botEnabled !== false;
      const isPmEnabled = !state.config.disableCustomerPm;
      const isUserbotOn = state.config.userbotEnabled !== false && !!state.config.userbotSession;
      const isTargetGroupOnly = state.config.groupAccess === 'admin';
      const rulesCount = (state.config.userRules || []).length;
      const inventoryCount = (state.inventory || []).length;
      
      let msg = `⚙️ <b>پنل تنظیمات و پیکربندی ربات مانیتورینگ:</b>\n\n`;
      msg += `🤖 <b>وضعیت اسکن و پایش کدها:</b> ${isScanOn ? "🟢 <b>روشن (فعال)</b>" : "🔴 <b>خاموش (غیرفعال)</b>"}\n`;
      msg += `💬 <b>ارسال پیام به خریدار در پی‌وی:</b> ${isPmEnabled ? "🟢 <b>فعال</b>" : "🔴 <b>غیرفعال (فقط اطلاع به ادمین)</b>"}\n`;
      msg += `👤 <b>سلف‌بات (حساب شخصی):</b> ${isUserbotOn ? "🟢 <b>متصل و فعال</b>" : "⚪ <b>غیرفعال یا متصل‌نشده</b>"}\n`;
      msg += `🔒 <b>حوزه پایش گروه‌ها:</b> ${isTargetGroupOnly ? "🔒 <b>فقط گروه هدف</b>" : "🌐 <b>همه گروه‌های عضو</b>"}\n`;
      msg += `👥 <b>تعداد قوانین اشخاص (VIP/بلاک):</b> <b>${rulesCount} شخص</b>\n`;
      msg += `📦 <b>تعداد اقلام موجود در انبار:</b> <b>${inventoryCount} کالا</b>\n\n`;
      
      const currentMsg = state.config.customerMessage && state.config.customerMessage.trim() !== ""
        ? state.config.customerMessage
        : `سلام دوست گرامی، درخواست شما برای خرید کالای «{name}» با کد «{code}» با موفقیت ثبت شد.\nمدیریت ربات به زودی برای هماهنگی‌های لازم با شما ارتباط می‌گیرد.🌸`;
      
      msg += `📝 <b>قالب پیام ارسالی به خریدار:</b>\n<i>${escapeHtml(currentMsg)}</i>\n\n`;
      msg += `💡 <b>جهت تغییر وضعیت‌ها، از دکهای شیشه‌ای زیر استفاده کنید:</b>`;

      const keyboard = [
        [
          {
            text: `${isScanOn ? "🟢 پایش کدها: روشن" : "🔴 پایش کدها: خاموش"}`,
            callback_data: "toggle_scan",
            style: isScanOn ? "success" : "danger"
          },
          {
            text: `${isPmEnabled ? "🟢 ارسال پیام خریدار: فعال" : "🔴 پیام خریدار: غیرفعال"}`,
            callback_data: "toggle_pm",
            style: isPmEnabled ? "success" : "danger"
          }
        ],
        [
          {
            text: `${isTargetGroupOnly ? "🔒 حوزه: فقط گروه هدف" : "🌐 حوزه: تمام گروه‌ها"}`,
            callback_data: "toggle_grp_access",
            style: "primary"
          },
          {
            text: "✍️ ویرایش متن پیام خریدار",
            callback_data: "edit_msg_template",
            style: "primary"
          }
        ],
        [
          {
            text: `👥 مدیریت اشخاص و قوانین (${rulesCount})`,
            callback_data: "menu_rules",
            style: "primary"
          },
          {
            text: "💾 پشتیبان‌گیری و بازگردانی",
            callback_data: "menu_backups",
            style: "primary"
          }
        ],
        [
          {
            text: "📦 مشاهده و مدیریت انبار",
            callback_data: "menu_inventory",
            style: "primary"
          },
          {
            text: "🔄 بروزرسانی وضعیت",
            callback_data: "refresh_settings",
            style: "primary"
          }
        ]
      ];

      if (isEdit) {
        try {
          return await ctx.editMessageText(msg, { parse_mode: 'HTML', reply_markup: { inline_keyboard: keyboard } });
        } catch (e: any) {
          if (!e.message?.includes('message is not modified')) {
            return ctx.reply(msg, { parse_mode: 'HTML', reply_markup: { inline_keyboard: keyboard } });
          }
        }
      } else {
        return ctx.reply(msg, { parse_mode: 'HTML', reply_markup: { inline_keyboard: keyboard } });
      }
    };

    // Helper to render Rules Menu with Glass Buttons
    const showRulesMenu = async (ctx: any, page = 0, filter: 'ALL' | 'ALWAYS_NOTIFY' | 'NEVER_NOTIFY' = 'ALL', isEdit = false) => {
      try {
        loadState();
        if (!state.config.userRules) {
          state.config.userRules = [];
        }

        // Sanitize and ensure every rule has a valid ID
        state.config.userRules.forEach((r, index) => {
          if (!r.id) {
            r.id = `rule_${Date.now()}_${index}_${Math.random().toString(36).substring(2, 6)}`;
          }
        });
        saveState();

        const allRules = state.config.userRules;
        const vipCount = allRules.filter(r => r.action === 'ALWAYS_NOTIFY').length;
        const blockedCount = allRules.filter(r => r.action === 'NEVER_NOTIFY').length;

        const filtered = allRules.filter(r => {
          if (filter === 'ALL') return true;
          return r.action === filter;
        });

        const itemsPerPage = 5;
        const totalPages = Math.ceil(filtered.length / itemsPerPage) || 1;
        const safePage = Math.max(0, Math.min(page, totalPages - 1));
        const pageItems = filtered.slice(safePage * itemsPerPage, (safePage + 1) * itemsPerPage);

        let msg = `👥 <b>مدیریت و فیلتر هوشمند اشخاص خاص (سلف‌بات و ربات):</b>\n\n`;
        msg += `📊 <b>آمار اشخاص:</b> کل: <b>${allRules.length}</b> | 🌟 ویژه (VIP): <b>${vipCount}</b> | 🚫 بلاک: <b>${blockedCount}</b>\n`;
        msg += `🔍 <b>فیلتر فعلی:</b> ${filter === 'ALL' ? 'همه اشخاص' : filter === 'ALWAYS_NOTIFY' ? '🌟 فقط VIP' : '🚫 فقط بلاک‌شده'}\n\n`;

        if (filtered.length === 0) {
          msg += `<i>هیچ قانونی در این لیست وجود ندارد.</i>\n\nبرای تعریف شخص جدید روی دکمه «➕ افزودن شخص خاص جدید» بزنید.`;
        } else {
          pageItems.forEach((r, idx) => {
            const itemNum = safePage * itemsPerPage + idx + 1;
            const isVip = r.action === 'ALWAYS_NOTIFY';
            const actionText = isVip ? '🌟 VIP (اطلاع‌رسانی اجباری)' : '🚫 بلاک‌لیست (نادیده‌گیری کامل)';
            const statusText = r.enabled !== false ? '🟢 فعال' : '⚪ غیرفعال';
            const targetEsc = escapeHtml(r.target || 'بدون تارگت');
            const nameEsc = r.name ? ` (${escapeHtml(r.name)})` : '';
            msg += `<b>${itemNum}.</b> <code>${targetEsc}</code>${nameEsc}\n`;
            msg += `   ⚙️ <b>نوع:</b> ${actionText}\n`;
            msg += `   📊 <b>وضعیت:</b> ${statusText}\n\n`;
          });
        }

        const buttons: any[][] = [];

        // Per-item action buttons
        pageItems.forEach(r => {
          const isVip = r.action === 'ALWAYS_NOTIFY';
          const isEnabled = r.enabled !== false;
          buttons.push([
            {
              text: `${isEnabled ? '⏸️ غیرفعال' : '▶️ فعال'}`,
              callback_data: `rule_toggle_${r.id}`
            },
            {
              text: `${isVip ? '🔄 تغییر به بلاک' : '🔄 تغییر به VIP'}`,
              callback_data: `rule_switch_${r.id}`
            },
            {
              text: `🗑️ حذف`,
              callback_data: `rule_del_${r.id}`
            }
          ]);
        });

        // Pagination
        if (totalPages > 1) {
          const pagRow = [];
          if (safePage > 0) {
            pagRow.push({ text: "◀️ قبلی", callback_data: `rule_page_${safePage - 1}_${filter}` });
          }
          pagRow.push({ text: `صفحه ${safePage + 1} از ${totalPages}`, callback_data: "rule_noop" });
          if (safePage < totalPages - 1) {
            pagRow.push({ text: "بعدی ▶️", callback_data: `rule_page_${safePage + 1}_${filter}` });
          }
          buttons.push(pagRow);
        }

        // Filter switch row
        buttons.push([
          { text: `${filter === 'ALL' ? '🔘 همه' : 'همه'}`, callback_data: "rule_filter_ALL" },
          { text: `${filter === 'ALWAYS_NOTIFY' ? '🔘 🌟 فقط VIP' : '🌟 فقط VIP'}`, callback_data: "rule_filter_ALWAYS_NOTIFY" },
          { text: `${filter === 'NEVER_NOTIFY' ? '🔘 🚫 فقط بلاک' : '🚫 فقط بلاک'}`, callback_data: "rule_filter_NEVER_NOTIFY" }
        ]);

        // Add New Rule & Back buttons
        buttons.push([
          { text: "➕ افزودن شخص خاص جدید", callback_data: "rule_wizard_start" }
        ]);
        buttons.push([
          { text: "⚙️ بازگشت به تنظیمات", callback_data: "menu_settings" },
          { text: "💾 پشتیبان‌گیری", callback_data: "menu_backups" }
        ]);

        if (isEdit && typeof ctx.editMessageText === 'function') {
          try {
            return await ctx.editMessageText(msg, { parse_mode: 'HTML', reply_markup: { inline_keyboard: buttons } });
          } catch (e: any) {
            if (e.message?.includes('message is not modified')) {
              return;
            }
            // Fallback to sending new message if edit fails
            try {
              return await ctx.reply(msg, { parse_mode: 'HTML', reply_markup: { inline_keyboard: buttons } });
            } catch (e2) {
              const plainMsg = msg.replace(/<[^>]+>/g, '');
              return await ctx.reply(plainMsg, { reply_markup: { inline_keyboard: buttons } });
            }
          }
        } else {
          try {
            return await ctx.reply(msg, { parse_mode: 'HTML', reply_markup: { inline_keyboard: buttons } });
          } catch (e: any) {
            const plainMsg = msg.replace(/<[^>]+>/g, '');
            return await ctx.reply(plainMsg, { reply_markup: { inline_keyboard: buttons } });
          }
        }
      } catch (err) {
        console.error("showRulesMenu error:", err);
        try {
          await ctx.reply("👥 لیست اشخاص و قوانین مدیریت:\n\nبرای تعریف شخص جدید روی دکمه زیر کلیک کنید:", {
            reply_markup: {
              inline_keyboard: [
                [{ text: "➕ افزودن شخص خاص جدید", callback_data: "rule_wizard_start" }],
                [{ text: "⚙️ بازگشت به تنظیمات", callback_data: "menu_settings" }]
              ]
            }
          });
        } catch (e) {}
      }
    };

    // Helper to render Backup & Restore Menu with Glass Buttons
    const showBackupMenu = async (ctx: any, isEdit = false) => {
      loadState();
      const invCount = (state.inventory || []).length;
      const rulesCount = (state.config.userRules || []).length;
      const custCount = (state.customers || []).length;
      const groupsCount = (state.groups || []).length;

      let msg = `💾 <b>مدیریت جامع پشتیبان‌گیری و بازگردانی (Backup & Restore):</b>\n\n`;
      msg += `📦 <b>موجودی انبار:</b> <b>${invCount} کالا</b>\n`;
      msg += `👥 <b>قوانین اشخاص (VIP/بلاک):</b> <b>${rulesCount} شخص</b>\n`;
      msg += `📋 <b>سوابق تقاضای مشتریان:</b> <b>${custCount} مورد</b>\n`;
      msg += `👥 <b>گروه‌های ثبت‌شده:</b> <b>${groupsCount} گروه</b>\n\n`;
      msg += `✨ <b>قابلیت‌ها:</b>\n`;
      msg += `• <b>پشتیبان کامل JSON (زمان‌دار):</b> حاوی ۱۰۰٪ اطلاعات (انبار + اشخاص + کانفیگ + مشتریان) با قابلیت بازگردانی آنی.\n`;
      msg += `• <b>پشتیبان اکسل (Excel):</b> شامل شیت‌های مجزا برای مشاهده در نرم‌افزار اکسل.\n`;
      msg += `• <b>بازگردانی (Restore):</b> کافیست هر زمان فایل پشتیبان <code>.json</code> یا <code>.xlsx</code> را مستقیماً همینجا در چت بفرستید تا فوراً بازیابی شود!\n\n`;
      msg += `👇 <b>یک گزینه را انتخاب کنید:</b>`;

      const keyboard = [
        [
          { text: "📥 دریافت پشتیبان کامل JSON (زمان‌دار)", callback_data: "backup_json_download", style: "success" }
        ],
        [
          { text: "📥 دریافت پشتیبان اکسل (Excel)", callback_data: "backup_excel_download", style: "primary" }
        ],
        [
          { text: "📤 راهنمای بازگردانی فایل (Restore)", callback_data: "backup_restore_guide", style: "primary" }
        ],
        [
          { text: "⚙️ تنظیمات ربات", callback_data: "menu_settings", style: "primary" },
          { text: "👥 مدیریت اشخاص", callback_data: "menu_rules", style: "primary" }
        ]
      ];

      if (isEdit) {
        try {
          return await ctx.editMessageText(msg, { parse_mode: 'HTML', reply_markup: { inline_keyboard: keyboard } });
        } catch (e: any) {
          if (!e.message?.includes('message is not modified')) {
            return ctx.reply(msg, { parse_mode: 'HTML', reply_markup: { inline_keyboard: keyboard } });
          }
        }
      } else {
        return ctx.reply(msg, { parse_mode: 'HTML', reply_markup: { inline_keyboard: keyboard } });
      }
    };

    // Command handle /start
    bot.command('start', (ctx: any) => {
      if (ctx.chat.type === "private") {
        if (isAdmin(ctx)) {
          ctx.reply(
            "سلام مدیر محترم! 🌹\n" +
            "به بخش کنترل انبار، اشخاص و مانیتورینگ ربات خوش آمدید.\n\n" +
            "📌 برای مدیریت آسان و سریع، می‌توانید از دکمه‌های منوی شیشه‌ای یا دکمه‌های کیبورد پایین صفحه استفاده کنید:\n\n" +
            "👥 *۱. مدیریت اشخاص خاص (VIP / بلاک‌لیست):*\n" +
            "تعریف افرادی که پیام‌هایشان حتی بدون تطابق کالا فوروارد شود یا کلاً نادیده گرفته شود.\n\n" +
            "💾 *۲. پشتیبان‌گیری و بازگردانی هوشمند:*\n" +
            "دریافت فایل زمان‌دار JSON و اکسل کامل شامل انبار و اشخاص و بازیابی سریع با ارسال فایل.\n\n" +
            "📦 *۳. انبار و محصولات:*\n" +
            "ثبت دستی کالا یا ارسال مستقیم فایل اکسل `.xlsx` جهت جایگزینی موجودی انبار.\n\n" +
            "⚙️ *۴. تنظیمات و پیکربندی:*\n" +
            "روشن/خاموش کردن پایش، ارسال پیام، قالب پیام و فیلتر گروه‌ها.",
            {
              parse_mode: 'Markdown',
              reply_markup: {
                keyboard: [
                  [
                    "👥 مدیریت اشخاص و VIP",
                    "⚙️ تنظیمات ربات"
                  ],
                  [
                    "✍️ ثبت و ویرایش دستی کالا",
                    "📦 لیست کالاهای موجود"
                  ],
                  [
                    "🔎 جستجوی کالا",
                    "🗑️ حذف دستی کالا"
                  ],
                  [
                    "💾 پشتیبان‌گیری و بازگردانی",
                    "📤 آپلود موجودی انبار (اکسل)"
                  ],
                  [
                    "💡 راهنمای کامل"
                  ]
                ],
                resize_keyboard: true
              }
            }
          );
          // Show interactive settings keyboard
          setTimeout(() => {
            showAdminSettingsKeyboard(ctx);
          }, 300);
        } else {
          ctx.reply(`سلام گرامی! خوش آمدید. 🌸\nشما امکان دسترسی به پنل مدیریتی این ربات را ندارید. ربات در گروه‌های کاری تنظیم‌شده فعال است و کدهای کالا را پایش می‌نماید.`);
        }
      }
    });

    // Custom Button Listeners for Admin Reply Keyboard
    bot.hears(/👥.*(اشخاص|قوانین|VIP)/i, (ctx: any) => {
      if (ctx.chat.type === "private" && isAdmin(ctx)) {
        showRulesMenu(ctx, 0, 'ALL');
      }
    });

    bot.hears(/💾.*(پشتیبان|بکاپ)/i, (ctx: any) => {
      if (ctx.chat.type === "private" && isAdmin(ctx)) {
        showBackupMenu(ctx);
      }
    });

    bot.hears(/⚙️.*تنظیمات/i, (ctx: any) => {
      if (ctx.chat.type === "private" && isAdmin(ctx)) {
        showAdminSettingsKeyboard(ctx);
      }
    });

    bot.hears(/✍️.*ثبت و ویرایش دستی کالا/i, (ctx: any) => {
      if (ctx.chat.type === "private" && isAdmin(ctx)) {
        ctx.reply(
          "👇 جهت افزودن یا ویرایش دستی کالا از طریق دکمه زیر اقدام کنید:",
          Markup.inlineKeyboard([
            [Markup.button.callback("➕ افزودن/ویرایش کالا", "start_add_product")]
          ])
        );
      }
    });

    bot.action("start_add_product", async (ctx: any) => {
      if (isAdmin(ctx)) {
        adminSessions[ctx.from.id] = { step: 'awaiting_product_code', data: {} };
        await ctx.answerCbQuery();
        await ctx.editMessageText("📝 لطفاً **کد کالا** را ارسال کنید:\n\n(برای انصراف از دکمه زیر استفاده کنید)", {
          parse_mode: 'Markdown',
          reply_markup: {
            inline_keyboard: [[{ text: "❌ انصراف", callback_data: "cancel_add_product", style: "danger" }]]
          }
        });
      }
    });

    bot.action("cancel_add_product", async (ctx: any) => {
      if (isAdmin(ctx)) {
        delete adminSessions[ctx.from.id];
        await ctx.answerCbQuery("عملیات لغو شد.");
        await ctx.editMessageText("❌ عملیات جاری لغو شد.");
      }
    });

    bot.hears(/🗑️.*حذف دستی کالا/i, (ctx: any) => {
      if (ctx.chat.type === "private" && isAdmin(ctx)) {
        adminSessions[ctx.from.id] = { step: 'awaiting_delete_search', data: {} };
        ctx.reply("🗑️ لطفاً **نام** یا **کد** کالا را برای حذف ارسال کنید:", {
          parse_mode: 'Markdown',
          reply_markup: {
            inline_keyboard: [[{ text: "❌ انصراف", callback_data: "cancel_add_product", style: "danger" }]]
          }
        });
      }
    });

    bot.hears(/📦.*لیست کالاهای موجود/i, (ctx: any) => {
      if (ctx.chat.type === "private" && isAdmin(ctx)) {
        showInventoryPage(ctx, 0);
      }
    });

    bot.hears(/🔎.*جستجوی کالا/i, (ctx: any) => {
      if (ctx.chat.type === "private" && isAdmin(ctx)) {
        adminSessions[ctx.from.id] = { step: 'awaiting_search_query', data: {} };
        ctx.reply("🔎 لطفاً **کد** یا **نام** کالا را برای جستجو وارد کنید:\n\n(برای انصراف از دکمه زیر استفاده کنید)", {
          parse_mode: 'Markdown',
          reply_markup: { inline_keyboard: [[{ text: "❌ انصراف", callback_data: "cancel_add_product", style: "danger" }]] }
        });
      }
    });

    bot.action("action_search_product", async (ctx: any) => {
      if (ctx.chat.type === "private" && isAdmin(ctx)) {
        adminSessions[ctx.from.id] = { step: 'awaiting_search_query', data: {} };
        await ctx.answerCbQuery();
        ctx.reply("🔎 لطفاً **کد** یا **نام** کالا را برای جستجو وارد کنید:\n\n(برای انصراف از دکمه زیر استفاده کنید)", {
          parse_mode: 'Markdown',
          reply_markup: { inline_keyboard: [[{ text: "❌ انصراف", callback_data: "cancel_add_product", style: "danger" }]] }
        });
      } else {
        await ctx.answerCbQuery("❌ شما دسترسی ندارید.", { show_alert: true }).catch(() => {});
      }
    });

    bot.action(/^inv_page_(\d+)$/, (ctx: any) => {
      if (isAdmin(ctx)) {
        const page = parseInt(ctx.match[1], 10);
        showInventoryPage(ctx, page, true);
      }
    });

    bot.action(/^inv_del_(.+)$/, async (ctx: any) => {
      if (isAdmin(ctx)) {
        const code = resolveInventoryCallbackToken(ctx.match[1]);
        const querySanitized = sanitizeCode(code);
        const existingItems = state.inventory.filter(item => {
          return item.code === code || (querySanitized && sanitizeCode(item.code) === querySanitized) || normalizePersianPhrase(item.code) === normalizePersianPhrase(code);
        });
        if (existingItems.length > 0) {
          state.inventory = state.inventory.filter(item => !existingItems.includes(item));
          saveState();
          await ctx.answerCbQuery(`✅ کالا (${code}) با موفقیت حذف شد.`, { show_alert: true });
          
          const pageStr = ctx.callbackQuery.message?.reply_markup?.inline_keyboard?.flat()?.find((b: any) => b.callback_data?.startsWith('inv_page_'))?.callback_data?.split('_')[2];
          const page = pageStr ? parseInt(pageStr, 10) : 0;
          showInventoryPage(ctx, page, true);
        } else {
          await ctx.answerCbQuery(`❌ کالا با مشخصات ${code} یافت نشد.`, { show_alert: true });
        }
      }
    });

    bot.action(/^inv_edit_(.+)$/, async (ctx: any) => {
      if (isAdmin(ctx)) {
        const code = resolveInventoryCallbackToken(ctx.match[1]);
        adminSessions[ctx.from.id] = { step: 'awaiting_product_name', data: { code: code } };
        await ctx.answerCbQuery();
        ctx.reply(`✍️ ویرایش کالای <code>${escapeHtml(code)}</code>\n\nلطفاً <b>نام جدید کالا</b> را وارد کنید:`, {
          parse_mode: 'HTML',
          reply_markup: { inline_keyboard: [[{ text: "❌ انصراف", callback_data: "cancel_add_product", style: "danger" }]] }
        });
      }
    });

    bot.action(/^inv_addstock_(.+)$/, async (ctx: any) => {
      if (isAdmin(ctx)) {
        const code = resolveInventoryCallbackToken(ctx.match[1]);
        adminSessions[ctx.from.id] = { step: 'awaiting_add_stock', data: { code: code } };
        await ctx.answerCbQuery();
        ctx.reply(`➕ تغییر موجودی کالای <code>${escapeHtml(code)}</code>\n\nلطفاً <b>تعداد موجودی جدید</b> را به صورت عدد وارد کنید:`, {
          parse_mode: 'HTML',
          reply_markup: { inline_keyboard: [[{ text: "❌ انصراف", callback_data: "cancel_add_product", style: "danger" }]] }
        });
      }
    });

    bot.hears(/📤.*آپلود موجودی انبار/i, (ctx: any) => {
      if (ctx.chat.type === "private" && isAdmin(ctx)) {
        ctx.replyWithMarkdown(
          "📤 *بارگذاری دسته‌جمعی لیست کالاها از اکسل:*\n\n" +
          "شما می‌توانید یک فایل اکسل با فرمت `.xlsx` که شامل حداقل سه ستون `کد`، `نام` و `موجودی` است را مستقیماً همینجا در بات ارسال کنید تا موجودی انبار بلافاصله بروز و جایگزین شود.\n\n" +
          "همین حالا می‌توانید فایل اکسل خود را بفرستید. 📎👇"
        );
      }
    });

    bot.hears(/💡.*راهنمای کامل/i, (ctx: any) => {
      if (ctx.chat.type === "private" && isAdmin(ctx)) {
        ctx.reply(
          "💡 *راهنمای کامل سیستم پایش هوشمند انبار و اشخاص:*\n\n" +
          "۱. *پایش خودکار کالاها:* ربات و سلف‌بات پیام‌های گروه‌ها را برای پیدا کردن کد کالاهای انبار اسکن می‌کنند.\n" +
          "۲. *پایش اشخاص خاص (VIP):* با ثبت شخص در لیست VIP، تمام پیام‌های او حتی بدون تطابق کد کالا با فوروارد به پی‌وی شما می‌رسد.\n" +
          "۳. *لیست سیاه اشخاص (بلاک):* پیام‌های این اشخاص کلاً نادیده گرفته می‌شود.\n" +
          "۴. *پشتیبان‌گیری هوشمند (JSON/Excel):* فایل زمان‌دار JSON حاوی تمام انبار و اشخاص را دریافت و با ارسال مجدد فایل در چت، بازگردانی (Restore) کنید.\n" +
          "۵. *پروکسی و اتصال:* قابلیت کار با تمام نرم‌افزارهای فیلترشکن و سرورهای مختلف.",
          { parse_mode: 'Markdown' }
        );
      }
    });

    // Commands & Action Menu Routing
    bot.command(["search", "find"], async (ctx: any) => {
      if (ctx.chat.type === "private" && isAdmin(ctx)) {
        const raw = String(ctx.message?.text || "").replace(/^\/(search|find)(@\S+)?\s*/i, "").trim();
        if (raw) {
          return sendInventorySearchResults(ctx, raw, "search");
        }
        adminSessions[ctx.from.id] = { step: 'awaiting_search_query', data: {} };
        return ctx.reply("🔎 لطفاً <b>کد</b> یا <b>نام</b> کالا را برای جستجو وارد کنید:\n\n(یا مستقیماً بنویسید: <code>/search 86350</code>)", {
          parse_mode: 'HTML',
          reply_markup: { inline_keyboard: [[{ text: "❌ انصراف", callback_data: "cancel_add_product", style: "danger" }]] }
        });
      }
    });

    bot.command("settings", (ctx: any) => {
      if (ctx.chat.type === "private" && isAdmin(ctx)) {
        showAdminSettingsKeyboard(ctx);
      }
    });

    bot.command(['rules', 'vip', 'targets'], (ctx: any) => {
      if (ctx.chat.type === "private" && isAdmin(ctx)) {
        showRulesMenu(ctx, 0, 'ALL');
      }
    });

    bot.command(['backup', 'export'], (ctx: any) => {
      if (ctx.chat.type === "private" && isAdmin(ctx)) {
        showBackupMenu(ctx);
      }
    });

    bot.action("menu_settings", async (ctx: any) => {
      if (isAdmin(ctx)) {
        await ctx.answerCbQuery().catch(() => {});
        showAdminSettingsKeyboard(ctx, true);
      } else {
        await ctx.answerCbQuery(`❌ شما دسترسی ادمین ندارید. آیدی تلگرام شما: ${ctx.from?.id}`, { show_alert: true }).catch(() => {});
      }
    });

    bot.action("menu_rules", async (ctx: any) => {
      if (isAdmin(ctx)) {
        await ctx.answerCbQuery().catch(() => {});
        showRulesMenu(ctx, 0, 'ALL', true);
      } else {
        await ctx.answerCbQuery(`❌ شما دسترسی ادمین ندارید. آیدی تلگرام شما: ${ctx.from?.id}`, { show_alert: true }).catch(() => {});
      }
    });

    bot.action("menu_backups", async (ctx: any) => {
      if (isAdmin(ctx)) {
        await ctx.answerCbQuery().catch(() => {});
        showBackupMenu(ctx, true);
      } else {
        await ctx.answerCbQuery(`❌ شما دسترسی ادمین ندارید. آیدی تلگرام شما: ${ctx.from?.id}`, { show_alert: true }).catch(() => {});
      }
    });

    bot.action("menu_inventory", async (ctx: any) => {
      if (isAdmin(ctx)) {
        await ctx.answerCbQuery().catch(() => {});
        showInventoryPage(ctx, 0, true);
      } else {
        await ctx.answerCbQuery(`❌ شما دسترسی ادمین ندارید. آیدی تلگرام شما: ${ctx.from?.id}`, { show_alert: true }).catch(() => {});
      }
    });

    bot.action("refresh_settings", async (ctx: any) => {
      await ctx.answerCbQuery("اطلاعات بروز شد.").catch(() => {});
      if (isAdmin(ctx)) {
        showAdminSettingsKeyboard(ctx, true);
      }
    });

    bot.action("rule_noop", async (ctx: any) => {
      await ctx.answerCbQuery();
    });

    bot.action(/^rule_page_(\d+)_(.+)$/, async (ctx: any) => {
      if (isAdmin(ctx)) {
        const page = parseInt(ctx.match[1], 10);
        const filter = ctx.match[2] as any;
        await ctx.answerCbQuery();
        showRulesMenu(ctx, page, filter, true);
      }
    });

    bot.action(/^rule_filter_(.+)$/, async (ctx: any) => {
      if (isAdmin(ctx)) {
        const filter = ctx.match[1] as any;
        await ctx.answerCbQuery();
        showRulesMenu(ctx, 0, filter, true);
      }
    });

    // Rule toggle action
    bot.action(/^rule_toggle_(.+)$/, async (ctx: any) => {
      if (isAdmin(ctx)) {
        const ruleId = ctx.match[1];
        if (!state.config.userRules) state.config.userRules = [];
        const rule = state.config.userRules.find(r => r.id === ruleId);
        if (rule) {
          rule.enabled = rule.enabled === false ? true : false;
          saveState();
          await ctx.answerCbQuery(`وضعیت قانون به ${rule.enabled ? '🟢 فعال' : '⚪ غیرفعال'} تغییر یافت.`);
          showRulesMenu(ctx, 0, 'ALL', true);
        } else {
          await ctx.answerCbQuery("قانون یافت نشد.");
        }
      }
    });

    // Rule switch action (Toggle between ALWAYS_NOTIFY and NEVER_NOTIFY)
    bot.action(/^rule_switch_(.+)$/, async (ctx: any) => {
      if (isAdmin(ctx)) {
        const ruleId = ctx.match[1];
        if (!state.config.userRules) state.config.userRules = [];
        const rule = state.config.userRules.find(r => r.id === ruleId);
        if (rule) {
          rule.action = rule.action === 'ALWAYS_NOTIFY' ? 'NEVER_NOTIFY' : 'ALWAYS_NOTIFY';
          saveState();
          const label = rule.action === 'ALWAYS_NOTIFY' ? '🌟 ویژه (VIP)' : '🚫 بلاک‌لیست';
          await ctx.answerCbQuery(`نوع قانون به «${label}» تغییر یافت.`);
          showRulesMenu(ctx, 0, 'ALL', true);
        } else {
          await ctx.answerCbQuery("قانون یافت نشد.");
        }
      }
    });

    // Rule delete action
    bot.action(/^rule_del_(.+)$/, async (ctx: any) => {
      if (isAdmin(ctx)) {
        const ruleId = ctx.match[1];
        if (!state.config.userRules) state.config.userRules = [];
        state.config.userRules = state.config.userRules.filter(r => r.id !== ruleId);
        saveState();
        await ctx.answerCbQuery("🗑️ قانون با موفقیت حذف شد.");
        showRulesMenu(ctx, 0, 'ALL', true);
      }
    });

    // Add Rule Wizard (Glass Buttons + Chat Session)
    bot.action("rule_wizard_start", async (ctx: any) => {
      if (isAdmin(ctx)) {
        adminSessions[ctx.from.id] = { step: 'awaiting_rule_target', data: {} };
        await ctx.answerCbQuery();
        await ctx.editMessageText(
          "➕ *افزودن شخص خاص به مانیتورینگ (مرحله ۱ از ۳):*\n\n" +
          "لطفاً **آیدی عددی** (User ID) یا **نام کاربری** (@username) شخص را ارسال کنید:\n\n" +
          "💡 مثال: `123456789` یا `@partner_user`",
          {
            parse_mode: 'Markdown',
            reply_markup: {
              inline_keyboard: [
                [{ text: "❌ انصراف", callback_data: "rule_wizard_cancel", style: "danger" }]
              ]
            }
          }
        );
      }
    });

    bot.action("rule_wizard_cancel", async (ctx: any) => {
      if (isAdmin(ctx)) {
        delete adminSessions[ctx.from.id];
        await ctx.answerCbQuery("عملیات لغو شد.");
        showRulesMenu(ctx, 0, 'ALL', true);
      }
    });

    bot.action(/^rule_set_type_(vip|never)$/, async (ctx: any) => {
      if (isAdmin(ctx)) {
        const session = adminSessions[ctx.from.id];
        if (!session || session.step !== 'awaiting_rule_action') {
          return ctx.answerCbQuery("جلسه منقضی شده است.");
        }

        const actionType = ctx.match[1] === 'vip' ? 'ALWAYS_NOTIFY' : 'NEVER_NOTIFY';
        session.data.action = actionType;
        session.step = 'awaiting_rule_name';
        await ctx.answerCbQuery();

        await ctx.editMessageText(
          `✅ نوع عملکرد: ${actionType === 'ALWAYS_NOTIFY' ? '🌟 شخص ویژه (VIP - اطلاع‌رسانی اجباری)' : '🚫 بلاک‌لیست (نادیده‌گیری کامل)'}\n\n` +
          `📝 *مرحله ۳ از ۳: لطفاً یک نام یا برچسب برای این شخص وارد کنید:*\n\n` +
          `💡 مثال: «همکار معتمد» یا «مشتری عمده» یا دکمه «رد شدن» را بزنید:`,
          {
            parse_mode: 'Markdown',
            reply_markup: {
              inline_keyboard: [
                [{ text: "⏭️ رد شدن (بدون عنوان)", callback_data: "rule_skip_name", style: "primary" }],
                [{ text: "❌ انصراف", callback_data: "rule_wizard_cancel", style: "danger" }]
              ]
            }
          }
        );
      }
    });

    bot.action("rule_skip_name", async (ctx: any) => {
      if (isAdmin(ctx)) {
        const session = adminSessions[ctx.from.id];
        if (!session || session.step !== 'awaiting_rule_name') {
          return ctx.answerCbQuery("جلسه منقضی شده است.");
        }

        const { target, action } = session.data;
        const defaultName = action === 'ALWAYS_NOTIFY' ? 'شخص ویژه (VIP)' : 'بلاک‌شده';

        if (!state.config.userRules) state.config.userRules = [];
        const cleanTarget = String(target).toLowerCase().replace(/^@/, "");
        const existingIdx = state.config.userRules.findIndex(r => r.target.toLowerCase().replace(/^@/, "") === cleanTarget);

        const newRule: UserRule = {
          id: existingIdx !== -1 ? state.config.userRules[existingIdx].id : 'rule_' + Date.now() + '_' + Math.random().toString(36).substr(2, 4),
          target,
          name: defaultName,
          action,
          enabled: true,
          forwardMessage: true,
          createdAt: new Date().toISOString()
        };

        if (existingIdx !== -1) {
          state.config.userRules[existingIdx] = newRule;
        } else {
          state.config.userRules.push(newRule);
        }
        saveState();
        delete adminSessions[ctx.from.id];

        await ctx.answerCbQuery("✅ قانون با موفقیت ذخیره شد!");
        await ctx.reply(`✅ شخص با تارگت \`${target}\` با موفقیت به لیست قوانین اضافه شد.`, { parse_mode: 'Markdown' });
        showRulesMenu(ctx, 0, 'ALL');
      }
    });

    // Backup actions via Glass Buttons
    bot.action("backup_json_download", async (ctx: any) => {
      if (isAdmin(ctx)) {
        await ctx.answerCbQuery("در حال ساخت بکاپ کامل JSON...");
        try {
          const { backupData, filename } = generateFullBackup();
          const jsonBuffer = Buffer.from(JSON.stringify(backupData, null, 2), "utf-8");

          await ctx.replyWithDocument({
            source: jsonBuffer,
            filename: filename
          }, {
            caption: `💾 *فایل پشتیبان جامع JSON (زمان‌دار)*\n\n` +
                     `📅 *زمان بکاپ:* \`${backupData.backupDatePersian}\`\n` +
                     `📦 *تعداد اقلام انبار:* *${backupData.summary.inventoryCount} کالا*\n` +
                     `👥 *تعداد قوانین اشخاص:* *${backupData.summary.userRulesCount} شخص*\n` +
                     `📋 *سوابق مشتریان:* *${backupData.summary.customersCount}*\n` +
                     `👥 *گروه‌ها:* *${backupData.summary.groupsCount}*\n\n` +
                     `💡 *جهت بازگردانی (Restore):* کافیست همین فایل را در آینده مستقیماً به همین چت ارسال نمایید.`,
            parse_mode: 'Markdown',
            reply_markup: {
              inline_keyboard: [
                [{ text: "👥 مدیریت اشخاص", callback_data: "menu_rules", style: "primary" }, { text: "📦 مشاهده انبار", callback_data: "menu_inventory", style: "primary" }]
              ]
            }
          });
        } catch (err: any) {
          console.error("JSON Backup generation error:", err);
          ctx.reply("❌ خطا در ساخت فایل بکاپ JSON: " + err.message);
        }
      }
    });

    bot.action("backup_excel_download", async (ctx: any) => {
      if (isAdmin(ctx)) {
        await ctx.answerCbQuery("در حال تولید فایل اکسل...");
        try {
          const wb = XLSX.utils.book_new();
          
          // Sheet 1: Inventory
          const wsInv = XLSX.utils.json_to_sheet(state.inventory || []);
          XLSX.utils.book_append_sheet(wb, wsInv, "Inventory");

          // Sheet 2: UserRules
          const wsRules = XLSX.utils.json_to_sheet(state.config?.userRules || []);
          XLSX.utils.book_append_sheet(wb, wsRules, "UserRules");

          // Sheet 3: Customers
          const wsCust = XLSX.utils.json_to_sheet(state.customers || []);
          XLSX.utils.book_append_sheet(wb, wsCust, "Customers");

          const buffer = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });

          await ctx.replyWithDocument({
            source: buffer,
            filename: `robotdatyar_backup_${new Date().toISOString().split('T')[0]}.xlsx`
          }, {
            caption: `📊 *فایل پشتیبان اکسل (Excel)*\nشامل شیت‌های موجودی انبار، قوانین اشخاص و سوابق مشتریان.`,
            parse_mode: 'Markdown'
          });
        } catch (e: any) {
          console.error("Excel Backup generation error:", e);
          ctx.reply("❌ خطا در ساخت بکاپ اکسل: " + e.message);
        }
      }
    });

    bot.action("backup_restore_guide", async (ctx: any) => {
      if (isAdmin(ctx)) {
        await ctx.answerCbQuery();
        ctx.reply(
          "📤 *راهنمای بازگردانی نسخه پشتیبان (Restore):*\n\n" +
          "۱. برای بازیابی کامل انبار، قوانین اشخاص، تنظیمات و مشتریان، کافیست فایل بکاپ با فرمت `.json` را مستقیماً همینجا در چت تلگرام بفرستید.\n\n" +
          "۲. ربات بلافاصله فایل را اعتبارسنجی کرده و تمام اطلاعات را بازیابی و ذخیره می‌کند.\n\n" +
          "۳. همچنین با ارسال فایل‌های اکسل `.xlsx` می‌توانید موجودی انبار را بازگردانی و همگام‌سازی کنید.",
          {
            parse_mode: 'Markdown',
            reply_markup: {
              inline_keyboard: [
                [{ text: "📥 دریافت بکاپ کامل فعلی (JSON)", callback_data: "backup_json_download", style: "success" }],
                [{ text: "⚙️ بازگشت به تنظیمات", callback_data: "menu_settings", style: "primary" }]
              ]
            }
          }
        );
      }
    });

    bot.action("toggle_scan", async (ctx: any) => {
      if (isAdmin(ctx)) {
        state.config.botEnabled = state.config.botEnabled === false ? true : false;
        saveState();
        await ctx.answerCbQuery(`پایش اسکن کد کالا به ${state.config.botEnabled ? "روشن" : "خاموش"} تغییر یافت.`);
        showAdminSettingsKeyboard(ctx, true);
      } else {
        await ctx.answerCbQuery("❌ دسترسی غیرمجاز", { show_alert: true });
      }
    });

    bot.action("toggle_pm", async (ctx: any) => {
      if (isAdmin(ctx)) {
        state.config.disableCustomerPm = !state.config.disableCustomerPm;
        saveState();
        await ctx.answerCbQuery(`ارسال پیام به خریدار ${state.config.disableCustomerPm ? "غیرفعال" : "فعال"} شد.`);
        showAdminSettingsKeyboard(ctx, true);
      } else {
        await ctx.answerCbQuery("❌ دسترسی غیرمجاز", { show_alert: true });
      }
    });

    bot.action("toggle_grp_access", async (ctx: any) => {
      if (isAdmin(ctx)) {
        state.config.groupAccess = state.config.groupAccess === 'admin' ? 'all' : 'admin';
        saveState();
        const label = state.config.groupAccess === 'admin' ? '🔒 فقط گروه هدف' : '🌐 تمام گروه‌ها';
        await ctx.answerCbQuery(`حوزه پایش به «${label}» تغییر یافت.`);
        showAdminSettingsKeyboard(ctx, true);
      }
    });

    bot.action("edit_msg_template", async (ctx: any) => {
      if (isAdmin(ctx)) {
        await ctx.answerCbQuery();
        ctx.reply(
          "✍️ *دستور تغییر متن ارسالی به خریدار:*\n\n" +
          "برای ثبت قالب دلخواه جدید، دستور `/setmsg` را در ابتدای پیام قرار داده و در ادامه متن مدنظرتان را بنویسید.\n\n" +
          "👉 `/setmsg سلام سفارش کالا {name} با موفقیت ثبت شد.`\n\n" +
          "💡 *نکته:* می‌توانید در متن از کلمات کلیدی `{code}` و `{name}` استفاده کنید تا خودکار جایگزین شوند.",
          { parse_mode: 'Markdown' }
        );
      } else {
        await ctx.answerCbQuery("❌ دسترسی غیرمجاز", { show_alert: true });
      }
    });

    bot.command("setmsg", (ctx: any) => {
      if (ctx.chat.type === "private" && isAdmin(ctx)) {
        const text = ctx.message.text || "";
        const pfx = "/setmsg";
        const newMsg = text.slice(pfx.length).trim();
        if (!newMsg) {
          return ctx.reply("❌ لطفاً قالب متن مدنظرتان را بعد از دستور `/setmsg` بنویسید.\n\nمثال:\n`/setmsg سفارش خرید کالا {name} ثبت شد.`", { parse_mode: 'Markdown' });
        }
        state.config.customerMessage = newMsg;
        saveState();
        ctx.reply(`✅ قالب متن پیام خریدار با موفقیت بروزرسانی شد:\n\n«${newMsg}»`);
      }
    });

    bot.command('add', (ctx: any) => {
      if (ctx.chat.type === "private" && isAdmin(ctx)) {
        const text = ctx.message.text || "";
        const parts = text.slice(5).split('|'); // skip '/add '
        if (parts.length < 2) {
          return ctx.reply(
            "✍️ *راهنمای ثبت و ویرایش دستی کالا:*\n\n" +
            "فرمت دستور به شکل زیر است:\n" +
            "👉 `/add کد کالا | نام کالا | تعداد موجودی`\n\n" +
            "مثال: `/add SH-101 | تیشرت نخی قرمز | 15`"
          );
        }

        const code = parts[0].trim();
        const name = parts[1].trim();
        const stockStr = parts[2] ? normalizePersianArabicNumbers(parts[2]).trim() : "1";
        const stock = isNaN(Number(stockStr)) ? 1 : Number(stockStr);

        if (!state.inventory) state.inventory = [];
        const cleanCode = sanitizeCode(code);
        const normCodePhrase = normalizePersianPhrase(code);
        const existingIdx = state.inventory.findIndex(item => {
          const itemClean = sanitizeCode(item.code);
          if (cleanCode && itemClean) return itemClean === cleanCode;
          return normalizePersianPhrase(item.code) === normCodePhrase;
        });

        if (existingIdx !== -1) {
          state.inventory[existingIdx] = { code, name, stock };
          ctx.reply(`✅ کالا با موفقیت ویرایش شد:\nکد: \`${code}\`\nنام: ${name}\nموجودی جدید: ${stock}`);
        } else {
          state.inventory.push({ code, name, stock });
          ctx.reply(`✅ کالا با موفقیت افزوده شد:\nکد: \`${code}\`\nنام: ${name}\nموجودی: ${stock}`);
        }
        invalidateInventoryIndex();
        saveState();
      } else {
        if (ctx.chat.type === "private") {
          ctx.reply("❌ این دستور مخصوص مدیر ربات است.");
        }
      }
    });

    bot.command('delete', (ctx: any) => {
      if (ctx.chat.type === "private" && isAdmin(ctx)) {
        const text = ctx.message.text || "";
        const targetQuery = text.slice(7).trim(); // skip '/delete'
        if (!targetQuery) {
          return ctx.reply(
            "✍️ *راهنمای حذف دستی کالا:*\n\n" +
            "کافیست دستور را به همراه کد یا نام محصول قرار دهید:\n" +
            "👈 `/delete کد یا نام کالا`\n\n" +
            "مثال: `/delete SH-101` یا `/delete تیشرت`"
          );
        }

        if (!state.inventory) state.inventory = [];
        const querySanitized = sanitizeCode(targetQuery);
        const queryNormalized = normalizePersianArabicNumbers(targetQuery).toLowerCase();

        const existingItems = state.inventory.filter(item => {
          const codeSan = sanitizeCode(item.code);
          const nameSan = sanitizeCode(item.name);
          const codeNorm = normalizePersianArabicNumbers(item.code || "").toLowerCase();
          const nameNorm = normalizePersianArabicNumbers(item.name || "").toLowerCase();

          return codeSan === querySanitized ||
                 nameSan === querySanitized ||
                 codeNorm === queryNormalized ||
                 nameNorm === queryNormalized ||
                 (queryNormalized.length >= 2 && (codeNorm.includes(queryNormalized) || nameNorm.includes(queryNormalized)));
        });

        if (existingItems.length > 0) {
          const deletedListStr = existingItems.map(i => `${i.code} (${i.name})`).join(', ');
          state.inventory = state.inventory.filter(item => !existingItems.includes(item));
          saveState();
          ctx.reply(`✅ کالا(های) زیر با موفقیت از انبار حذف شد(ند):\n\n${deletedListStr}`);
        } else {
          ctx.reply(`❌ کالایی با کد یا نام \`${targetQuery}\` در لیست انبار یافت نشد.`);
        }
      } else {
        if (ctx.chat.type === "private") {
          ctx.reply("❌ این دستور مخصوص مدیر ربات است.");
        }
      }
    });

    bot.command('addrule', (ctx: any) => {
      if (ctx.chat.type === "private" && isAdmin(ctx)) {
        const text = (ctx.message.text || "").trim();
        const parts = text.split(/\s+/);
        // /addrule [ALWAYS|NEVER] [target] [name...]
        if (parts.length < 3) {
          return ctx.reply(
            "✍️ *راهنمای ثبت قانون شخص خاص:*\n\n" +
            "فرمت دستور:\n" +
            "👉 `/addrule [ALWAYS یا NEVER] [آیدی یا @یوزرنیم] [نام یا برچسب]`\n\n" +
            "مثال‌ها:\n" +
            "🌟 `/addrule ALWAYS 123456789 همکار ویژه` (تحت هر شرایطی حتی در صورت عدم تطابق کالا اطلاع بده)\n" +
            "🚫 `/addrule NEVER @baduser اکانت تبلیغاتی` (حتی در صورت وجود کالا نادیده بگیر)",
            { parse_mode: 'Markdown' }
          );
        }

        const rawAction = parts[1].toUpperCase();
        const action: "ALWAYS_NOTIFY" | "NEVER_NOTIFY" = rawAction.includes("NEVER") || rawAction.includes("BLOCK") || rawAction.includes("MUTE")
          ? "NEVER_NOTIFY"
          : "ALWAYS_NOTIFY";
        const target = parts[2].trim();
        const name = parts.slice(3).join(" ").trim() || (action === "ALWAYS_NOTIFY" ? "شخص ویژه" : "بلاک‌شده");

        if (!state.config.userRules) state.config.userRules = [];
        const cleanTarget = target.toLowerCase().replace(/^@/, "");
        const existingIdx = state.config.userRules.findIndex(r => r.target.toLowerCase().replace(/^@/, "") === cleanTarget);

        const newRule: UserRule = {
          id: existingIdx !== -1 ? state.config.userRules[existingIdx].id : 'rule_' + Date.now() + '_' + Math.random().toString(36).substr(2, 4),
          target,
          name,
          action,
          enabled: true,
          forwardMessage: true,
          createdAt: new Date().toISOString()
        };

        if (existingIdx !== -1) {
          state.config.userRules[existingIdx] = newRule;
        } else {
          state.config.userRules.push(newRule);
        }
        saveState();

        ctx.reply(
          `✅ قانون با موفقیت ذخیره شد:\n\n` +
          `🎯 *تارگت:* \`${target}\`\n` +
          `📝 *نام:* ${name}\n` +
          `⚙️ *نوع قانون:* ${action === 'ALWAYS_NOTIFY' ? '🌟 اطلاع‌رسانی تحت هر شرایطی (VIP)' : '🚫 نادیده گرفتن کامل (بلاک)'}\n\n` +
          `💡 برای مشاهده تمام قوانین دستور \`/rules\` را ارسال کنید.`,
          { parse_mode: 'Markdown' }
        );
      }
    });

    bot.command('delrule', (ctx: any) => {
      if (ctx.chat.type === "private" && isAdmin(ctx)) {
        const text = (ctx.message.text || "").trim();
        const targetQuery = text.slice(8).trim().toLowerCase().replace(/^@/, "");
        if (!targetQuery) {
          return ctx.reply("❌ لطفاً آیدی عددی یا نام کاربری قانون را وارد کنید:\n\nمثال: `/delrule 123456789` یا `/delrule @spammer`", { parse_mode: 'Markdown' });
        }

        if (!state.config.userRules) state.config.userRules = [];
        const initialCount = state.config.userRules.length;
        state.config.userRules = state.config.userRules.filter(r => r.target.toLowerCase().replace(/^@/, "") !== targetQuery && r.id !== targetQuery);

        if (state.config.userRules.length < initialCount) {
          saveState();
          ctx.reply(`✅ قانون مربوط به \`${targetQuery}\` با موفقیت حذف گردید.`);
        } else {
          ctx.reply(`❌ قانونی برای \`${targetQuery}\` پیدا نشد.`);
        }
      }
    });

    bot.command('help', (ctx: any) => {
      if (ctx.chat.type === "private") {
        if (isAdmin(ctx)) {
          ctx.reply("💡 راهنمای استفاده از ربات مانیتورینگ موجودی کالا:\n\n۱. برای شروع، ربات را در گروه‌های کاری خود عضو کنید.\n۲. هر کدی که در چت گروه نوشته شود و دقیقاً با یکی از کدهای تعریف‌ شده در انبار همخوانی داشته باشد توسط ربات اسکن می‌گردد.\n۳. بلافاصله مشخصات محصول برای کاربر ارسال شده و برای مدیر نیز یک پیام اطلاع‌رسانی فرستاده خواهد شد.\n۴. در صورتی که کاربر ربات را استارت نکرده باشد، ربات در همان گروه به او یادآوری می‌کند تا ابتدا ربات را استارت نماید.");
        } else {
          ctx.reply(`سلام! این ربات برای پیدا کردن کدهای انبار در گروه‌های مبادله‌ای تعریف شده است. پیامی شامل کد صحیح محصول بفرستید تا اطلاعات خرید به چت شخصی شما فرستاده شود.`);
        }
      }
    });

    // Helper commands to get Group ID or User ID easily
    bot.command(['myid', 'getid', 'groupid', 'id'], async (ctx: any) => {
      if (ctx.chat.type === "private") {
        ctx.reply(`🆔 آیدی عددی شما: \`${ctx.from.id}\``, { parse_mode: 'Markdown' });
        return;
      }

      // In group/supergroup: Only answer if sender is one of the configured bot admins
      if (isAdmin(ctx)) {
        ctx.reply(
          `👥 *اطلاعات گروه فعلی شما:*\n\n` +
          `🔹 *عنوان گروه:* ${ctx.chat.title || 'بدون نام'}\n` +
          `🆔 *آیدی عددی گروه:* \`${ctx.chat.id}\` ${ctx.chat.username ? `\n🔗 *یوزرنیم گروه:* @${ctx.chat.username}` : ""}\n\n` +
          `💡 برای اینکه اسکن کالاها محدود به همین گروه شود، این آیدی عددی را در بخش گروه هدف پنل مدیریت ذخیره کنید.`,
          { parse_mode: 'Markdown' }
        );
      }
    });

    // Event listener when bot is added to a new group/supergroup
    bot.on("new_chat_members", async (ctx: any) => {
      const meAdmin = botMe?.username;
      const addedMembers = ctx.message?.new_chat_members || [];
      const wasBotAdded = addedMembers.some((member: any) => member.username === meAdmin);

      if (wasBotAdded && ctx.chat && (ctx.chat.type === 'group' || ctx.chat.type === 'supergroup')) {
        const grpId = String(ctx.chat.id);
        const grpTitle = ctx.chat.title || "گروه بدون نام";
        const grpUsername = ctx.chat.username ? String(ctx.chat.username) : "";

        if (!state.groups) state.groups = [];
        const existingGrpIdx = state.groups.findIndex(g => String(g.id) === grpId);
        const groupInfo = {
          id: grpId,
          title: grpTitle,
          username: grpUsername ? `@${grpUsername}` : undefined,
          lastActive: new Date().toISOString()
        };

        if (existingGrpIdx !== -1) {
          state.groups[existingGrpIdx] = groupInfo;
        } else {
          state.groups.push(groupInfo);
        }
        saveState();

        // Inform ALL admins about newly joined group ID securely in PV
        if (getAdminChatIds().length > 0) {
          await notifyAdminsByBotSafe(
            `🔔 <b>ربات به گروه جدیدی اضافه شد!</b>\n\n` +
            `👥 نام گروه: <b>${escapeHtml(grpTitle)}</b>\n` +
            `🆔 آیدی عددی گروه (Group ID): <code>${escapeHtml(grpId)}</code>${grpUsername ? `\n🔗 یوزرنیم گروه: @${escapeHtml(grpUsername)}` : ""}\n\n` +
            `💡 برای اسکن کالاها فقط در این گروه خاص، می‌توانید این آیدی عددی را کپی کرده و در بخش تنظیمات پنل مدیریت ذخیره کنید تا فعال شود.`,
            { parse_mode: 'HTML' }
          );
        }
      }
    });

    // Document listener for both JSON Restore and Excel Updates
    bot.on("document", async (ctx: any) => {
      if (ctx.chat.type === "private" && isAdmin(ctx)) {
        const doc = ctx.message.document;
        const fileName = (doc.file_name || "").toLowerCase();
        const mimeType = (doc.mime_type || "").toLowerCase();

        // 1. JSON Backup Restore
        if (fileName.endsWith('.json') || mimeType === 'application/json' || mimeType.includes('json')) {
          ctx.reply("📥 فایل پشتیبان JSON دریافت شد. در حال پردازش و بازگردانی (Restore)...");
          try {
            const fileLink = await ctx.telegram.getFileLink(doc.file_id);
            const response = await fetch(fileLink.toString());
            const jsonText = await response.text();
            const parsedData = JSON.parse(jsonText);

            const result = restoreFromBackupData(parsedData);
            if (!result.success) {
              return ctx.reply("❌ خطا در بازگردانی فایل پشتیبان: " + (result.error || "فرمت فایل نامعتبر است."));
            }

            let successReport = `🎉 *پشتیبان با موفقیت بازگردانی (Restore) شد!*\n\n`;
            successReport += `📅 *تاریخ فایل نسخه پشتیبان:* \`${result.summary.backupTimestamp}\`\n`;
            successReport += `📦 *تعداد اقلام انبار بازیابی‌شده:* *${result.summary.inventoryCount} کالا*\n`;
            successReport += `👥 *تعداد قوانین اشخاص بازیابی‌شده:* *${result.summary.userRulesCount} شخص*\n`;
            successReport += `📋 *سوابق مشتریان بازیابی‌شده:* *${result.summary.customersCount} مورد*\n\n`;
            successReport += `✅ تمام تنظیمات، قوانین اشخاص و کالاهای انبار با موفقیت روی ربات و سرور اعمال گردید.`;

            return ctx.reply(successReport, {
              parse_mode: 'Markdown',
              reply_markup: {
                inline_keyboard: [
                  [{ text: "👥 مشاهده اشخاص و قوانین", callback_data: "menu_rules", style: "primary" }],
                  [{ text: "📦 مشاهده انبار", callback_data: "menu_inventory", style: "primary" }],
                  [{ text: "⚙️ تنظیمات ربات", callback_data: "menu_settings", style: "primary" }]
                ]
              }
            });
          } catch (e: any) {
            console.error("JSON restore error in telegram bot:", e);
            return ctx.reply("❌ خطا در پردازش فایل JSON پشتیبان: " + e.message);
          }
        }

        // 2. Excel Inventory Update
        if (mimeType === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" || fileName.endsWith('.xlsx') || fileName.endsWith('.xls')) {
           ctx.reply("📊 در حال بررسی و بروزرسانی موجودی انبار از فایل اکسل...");
           try {
              const fileLink = await ctx.telegram.getFileLink(doc.file_id);
              const response = await fetch(fileLink.toString());
              const arrayBuffer = await response.arrayBuffer();
              const buffer = Buffer.from(arrayBuffer);
              
              const wb = XLSX.read(buffer, { type: 'buffer' });
              const wsname = wb.SheetNames[0];
              const ws = wb.Sheets[wsname];
              const data = XLSX.utils.sheet_to_json(ws, { header: 1 }) as any[][];
              
              if (data.length < 2) {
                return ctx.reply("❌ فایل اکسل خالی است یا ستون‌های مناسب را ندارد.");
              }

              const headers = data[0].map((h: string) => h?.toString().toLowerCase().trim());
              const codeIdx = headers.findIndex((h: string) => h === 'کد' || h === 'code');
              const nameIdx = headers.findIndex((h: string) => h === 'نام' || h === 'name' || h === 'title' || h === 'عنوان');
              const stockIdx = headers.findIndex((h: string) => h === 'موجودی' || h === 'stock' || h === 'qty' || h === 'تعداد');

              if (codeIdx === -1) {
                return ctx.reply("❌ ستون 'کد' (یا code) در ردیف اول فایل اکسل پیدا نشد.");
              }

              const existingInventory = [...(state.inventory || [])];
              let addedCount = 0;
              let updatedCount = 0;

              for (let i = 1; i < data.length; i++) {
                const row = data[i];
                if (!row || row.length === 0 || !row[codeIdx]) continue;
                
                const rawCode = String(row[codeIdx]).trim();
                const rawName = nameIdx !== -1 && row[nameIdx] ? String(row[nameIdx]).trim() : 'بدون نام';
                
                let itemStock = 1;
                if (stockIdx !== -1 && row[stockIdx] !== undefined && row[stockIdx] !== null && String(row[stockIdx]).trim() !== "") {
                  const numValue = Number(normalizePersianArabicNumbers(String(row[stockIdx])).trim());
                  itemStock = isNaN(numValue) ? 0 : numValue;
                }

                const sanitizedInputCode = sanitizeCode(rawCode);
                const normInputPhrase = normalizePersianPhrase(rawCode);
                const existingIdx = existingInventory.findIndex(item => {
                  const itemClean = sanitizeCode(item.code);
                  if (sanitizedInputCode && itemClean) return itemClean === sanitizedInputCode;
                  return normalizePersianPhrase(item.code) === normInputPhrase;
                });

                if (existingIdx !== -1) {
                  existingInventory[existingIdx] = {
                    code: rawCode,
                    name: rawName !== 'بدون نام' ? rawName : existingInventory[existingIdx].name,
                    stock: itemStock
                  };
                  updatedCount++;
                } else {
                  existingInventory.push({
                    code: rawCode,
                    name: rawName,
                    stock: itemStock
                  });
                  addedCount++;
                }
              }

              // Also check if UserRules sheet exists in this Excel
              let restoredRulesCount = 0;
              if (wb.Sheets["UserRules"]) {
                const rulesData = XLSX.utils.sheet_to_json(wb.Sheets["UserRules"]) as any[];
                if (Array.isArray(rulesData) && rulesData.length > 0) {
                  state.config.userRules = rulesData;
                  restoredRulesCount = rulesData.length;
                }
              }

              state.inventory = existingInventory;
              saveState();
              let msg = `✅ *موجودی انبار با موفقیت بروزرسانی شد:*\n\n` +
                        `➕ تعداد کالاهای جدید: *${addedCount}*\n` +
                        `✏️ تعداد کالاهای بروزرسانی‌شده: *${updatedCount}*\n` +
                        `📦 کل کالاهای موجود در انبار: *${state.inventory.length}*`;
              if (restoredRulesCount > 0) {
                msg += `\n👥 قوانین اشخاص همگام‌شده: *${restoredRulesCount}*`;
              }
              ctx.reply(msg, { parse_mode: 'Markdown' });
           } catch (e: any) {
              console.error(e);
              ctx.reply("❌ خطا در پردازش فایل اکسل: " + e.message);
           }
        } else if (!fileName.endsWith('.json')) {
           ctx.reply("❌ لطفاً یک فایل با فرمت `.json` (پشتیبان کامل) یا `.xlsx` (فایل اکسل انبار) ارسال نمایید.");
        }
      }
    });

    bot.on("text", async (ctx: any) => {
      const text = ctx.message.text || "";

      if (ctx.chat.type === "private") {
        if (isAdmin(ctx)) {
          
          const session = adminSessions[ctx.from.id];
          if (session) {
            // Rule Add Wizard Sessions
            if (session.step === 'awaiting_rule_target') {
              const targetInput = text.trim();
              if (!targetInput) {
                return ctx.reply("❌ لطفاً آیدی عددی یا نام کاربری معتبر وارد کنید:");
              }

              session.data.target = targetInput;
              session.step = 'awaiting_rule_action';

              return ctx.reply(
                `🎯 *تارگت دریافت شد:* \`${targetInput}\`\n\n` +
                `⚙️ *مرحله ۲ از ۳: لطفاً نوع عملکرد ربات برای این شخص را انتخاب کنید:*`,
                {
                  parse_mode: 'Markdown',
                  reply_markup: {
                    inline_keyboard: [
                      [
                        { text: "🌟 شخص ویژه (VIP - اطلاع‌رسانی اجباری)", callback_data: "rule_set_type_vip", style: "success" }
                      ],
                      [
                        { text: "🚫 بلاک‌لیست (نادیده‌گیری کامل)", callback_data: "rule_set_type_never", style: "danger" }
                      ],
                      [
                        { text: "❌ انصراف", callback_data: "rule_wizard_cancel", style: "primary" }
                      ]
                    ]
                  }
                }
              );
            } else if (session.step === 'awaiting_rule_name') {
              const nameInput = text.trim();
              const { target, action } = session.data;
              const ruleName = nameInput || (action === 'ALWAYS_NOTIFY' ? 'شخص ویژه (VIP)' : 'بلاک‌شده');

              if (!state.config.userRules) state.config.userRules = [];
              const cleanTarget = String(target).toLowerCase().replace(/^@/, "");
              const existingIdx = state.config.userRules.findIndex(r => r.target.toLowerCase().replace(/^@/, "") === cleanTarget);

              const newRule: UserRule = {
                id: existingIdx !== -1 ? state.config.userRules[existingIdx].id : 'rule_' + Date.now() + '_' + Math.random().toString(36).substr(2, 4),
                target,
                name: ruleName,
                action,
                enabled: true,
                forwardMessage: true,
                createdAt: new Date().toISOString()
              };

              if (existingIdx !== -1) {
                state.config.userRules[existingIdx] = newRule;
              } else {
                state.config.userRules.push(newRule);
              }
              saveState();
              delete adminSessions[ctx.from.id];

              await ctx.reply(
                `🎉 *قانون با موفقیت ثبت شد!*\n\n` +
                `🎯 *تارگت:* \`${target}\`\n` +
                `📝 *عنوان/نام:* ${ruleName}\n` +
                `⚙️ *نوع قانون:* ${action === 'ALWAYS_NOTIFY' ? '🌟 شخص ویژه (VIP - ارسال تحت هر شرایطی)' : '🚫 لیست سیاه (بلاک)'}`,
                { parse_mode: 'Markdown' }
              );
              return showRulesMenu(ctx, 0, 'ALL');
            }

            // Inventory Add / Edit Sessions
            if (session.step === 'awaiting_product_code') {
              session.data.code = text.trim();
              session.step = 'awaiting_product_name';
              return ctx.reply("✅ کد دریافت شد.\n\n📝 حالا **نام کالا** را وارد کنید:\n\n(برای انصراف از دکمه زیر استفاده کنید)", {
                parse_mode: 'Markdown',
                reply_markup: {
                  inline_keyboard: [[{ text: "❌ انصراف", callback_data: "cancel_add_product", style: "danger" }]]
                }
              });
            } else if (session.step === 'awaiting_product_name') {
              session.data.name = text.trim();
              session.step = 'awaiting_product_stock';
              return ctx.reply("✅ نام دریافت شد.\n\n📝 لطفاً **موجودی** را به صورت عدد وارد کنید:\n\n(برای انصراف از دکمه زیر استفاده کنید)", {
                parse_mode: 'Markdown',
                reply_markup: {
                  inline_keyboard: [[{ text: "❌ انصراف", callback_data: "cancel_add_product", style: "danger" }]]
                }
              });
            } else if (session.step === 'awaiting_product_stock') {
              const stock = parseInt(normalizePersianArabicNumbers(text.trim()), 10);
              if (isNaN(stock)) {
                return ctx.reply("❌ لطفا موجودی را فقط به صورت عدد صحیح وارد کنید:", {
                  reply_markup: {
                    inline_keyboard: [[{ text: "❌ انصراف", callback_data: "cancel_add_product", style: "danger" }]]
                  }
                });
              }
              const { code, name } = session.data;
              
              if (!state.inventory) state.inventory = [];
              const cleanCode = sanitizeCode(code);
              const normCodePhrase = normalizePersianPhrase(code);
              const existingIdx = state.inventory.findIndex(item => {
                const itemClean = sanitizeCode(item.code);
                if (cleanCode && itemClean) return itemClean === cleanCode;
                return normalizePersianPhrase(item.code) === normCodePhrase;
              });

              if (existingIdx !== -1) {
                state.inventory[existingIdx] = { code, name, stock };
                ctx.reply(`✅ کالا با موفقیت ویرایش شد:\nکد: \`${code}\`\nنام: ${name}\nموجودی جدید: ${stock}`, { parse_mode: 'Markdown' });
              } else {
                state.inventory.push({ code, name, stock });
                ctx.reply(`✅ کالا با موفقیت افزوده شد:\nکد: \`${code}\`\nنام: ${name}\nموجودی: ${stock}`, { parse_mode: 'Markdown' });
              }
              invalidateInventoryIndex();
              saveState();
              delete adminSessions[ctx.from.id];
              return;
            } else if (session.step === 'awaiting_add_stock') {
              const stockToAdd = parseInt(normalizePersianArabicNumbers(text.trim()), 10);
              if (isNaN(stockToAdd)) {
                return ctx.reply("❌ لطفا تعداد موجودی جدید را به صورت عدد وارد کنید:");
              }
              const { code } = session.data;
              const cleanCode = sanitizeCode(code);
              const normCodePhrase = normalizePersianPhrase(code);
              const existingIdx = state.inventory.findIndex(item => {
                const itemClean = sanitizeCode(item.code);
                if (cleanCode && itemClean) return itemClean === cleanCode;
                return normalizePersianPhrase(item.code) === normCodePhrase;
              });
              if (existingIdx !== -1) {
                state.inventory[existingIdx].stock = stockToAdd;
                invalidateInventoryIndex();
                saveState();
                ctx.reply(`✅ موجودی کالا بروز شد.\nکد: \`${code}\`\nموجودی جدید: ${state.inventory[existingIdx].stock}`, { parse_mode: 'Markdown' });
              } else {
                ctx.reply("❌ کالا یافت نشد.");
              }
              delete adminSessions[ctx.from.id];
              return;
            } else if (session.step === 'awaiting_search_query') {
              await sendInventorySearchResults(ctx, text.trim(), "search");
              delete adminSessions[ctx.from.id];
              return;
            } else if (session.step === 'awaiting_delete_search') {
              await sendInventorySearchResults(ctx, text.trim(), "delete");
              delete adminSessions[ctx.from.id];
              return;
            }
          }

          // Direct Dispatchers for Custom Keyboard Buttons
          if (text.includes("مدیریت اشخاص") || text.includes("VIP") || text.includes("قوانین")) {
            return showRulesMenu(ctx, 0, 'ALL');
          }
          if (text.includes("تنظیمات")) {
            return showAdminSettingsKeyboard(ctx);
          }
          if (text.includes("پشتیبان") || text.includes("بکاپ")) {
            return showBackupMenu(ctx);
          }
          if (text.includes("لیست کالا") || text.includes("کالاهای موجود")) {
            return showInventoryPage(ctx, 0);
          }
          if (text.includes("جستجو")) {
            adminSessions[ctx.from.id] = { step: 'awaiting_search_query', data: {} };
            return ctx.reply("🔎 لطفاً کد یا نام کالا را برای جستجو وارد کنید:\n\n(برای انصراف از دکمه زیر استفاده کنید)", {
              reply_markup: { inline_keyboard: [[{ text: "❌ انصراف", callback_data: "cancel_add_product", style: "danger" }]] }
            });
          }
          if (text.includes("حذف دستی")) {
            adminSessions[ctx.from.id] = { step: 'awaiting_delete_search', data: {} };
            return ctx.reply("🗑️ لطفاً نام یا کد کالا را برای حذف ارسال کنید:\n\n(برای انصراف از دکمه زیر استفاده کنید)", {
              reply_markup: { inline_keyboard: [[{ text: "❌ انصراف", callback_data: "cancel_add_product", style: "danger" }]] }
            });
          }
          if (text.includes("ثبت و ویرایش")) {
            return ctx.reply(
              "👇 جهت افزودن یا ویرایش دستی کالا از طریق دکمه زیر اقدام کنید:",
              Markup.inlineKeyboard([
                [Markup.button.callback("➕ افزودن/ویرایش کالا", "start_add_product")]
              ])
            );
          }
          if (text.includes("راهنما")) {
            return ctx.reply(
              "💡 راهنمای کامل سیستم پایش هوشمند انبار و اشخاص:\n\n" +
              "۱. پایش خودکار کالاها: ربات و سلف‌بات پیام‌های گروه‌ها را برای پیدا کردن کد کالاهای انبار اسکن می‌کنند.\n" +
              "۲. پایش اشخاص خاص (VIP): با ثبت شخص در لیست VIP، تمام پیام‌های او حتی بدون تطابق کد کالا با فوروارد به پی‌وی شما می‌رسد.\n" +
              "۳. لیست سیاه اشخاص (بلاک): پیام‌های این اشخاص کلاً نادیده گرفته می‌شود.\n" +
              "۴. پشتیبان‌گیری هوشمند (JSON/Excel): فایل زمان‌دار JSON حاوی تمام انبار و اشخاص را دریافت و با ارسال مجدد فایل در چت، بازگردانی (Restore) کنید.\n" +
              "۵. پروکسی و اتصال: قابلیت کار با تمام نرم‌افزارهای فیلترشکن و سرورهای مختلف."
            );
          }

          // If admin types a raw text message that doesn't match our custom menu buttons
          const btnTitles = [
            "✍️ ثبت و ویرایش دستی کالا", "📦 لیست کالاهای موجود", "🔎 جستجوی کالا", "🗑️ حذف دستی کالا",
            "📤 آپلود موجودی انبار (اکسل)", "📥 دریافت فایل پشتیبان انبار", "⚙️ تنظیمات ربات", "💡 راهنمای کامل",
            "👥 مدیریت اشخاص و VIP", "💾 پشتیبان‌گیری و بازگردانی"
          ];
          if (!text.startsWith('/') && !btnTitles.some(b => text.includes(b))) {
             ctx.reply("مدیر گرامی، برای مدیریت از دکمه‌های شیشه‌ای منو استفاده فرمایید یا فایل اکسل/JSON خود را مستقیماً به همینجا ارسال نمایید.");
          }
          return;
        } else {
          ctx.reply("⚠️ شما دسترسی به پنل مدیریت یا اطلاعات در پی‌وی ندارید.\nاین ربات صرفاً فرمان‌های پایش کد کالا را در گروه‌های کاری متصل‌شده پردازش می‌کند.");
          return;
        }
      }

      // Ignore all slash commands in groups to prevent command clutter and false scanners
      if (text.startsWith('/')) {
        return;
      }

      // Check if scanner bot scanning is disabled (turned off)
      if (state.config.botEnabled === false) {
        return;
      }

      // Enqueue group processing so sequential messaging works beautifully without rate limits or data races
      enqueueGroupMessageTask(async () => {
        // Automatically register group for auto-discovery
        if (ctx.chat && (ctx.chat.type === "group" || ctx.chat.type === "supergroup")) {
          const grpId = String(ctx.chat.id);
          const grpTitle = ctx.chat.title || "گروه بدون نام";
          const grpUsername = ctx.chat.username ? String(ctx.chat.username) : "";

          if (!state.groups) state.groups = [];
          const existingGrpIdx = state.groups.findIndex(g => String(g.id) === grpId);
          const groupInfo = {
            id: grpId,
            title: grpTitle,
            username: grpUsername ? `@${grpUsername}` : undefined,
            lastActive: new Date().toISOString()
          };

          if (existingGrpIdx !== -1) {
            state.groups[existingGrpIdx] = groupInfo;
          } else {
            state.groups.push(groupInfo);
            saveState();

            // Securing notice to ALL admins on discovering a new group in background
            if (getAdminChatIds().length > 0) {
              await notifyAdminsByBotSafe(
                `🔔 <b>ربات در گروه جدیدی فعالیت خود را آغاز کرد!</b>\n\n` +
                `👥 نام گروه: <b>${escapeHtml(grpTitle)}</b>\n` +
                `🆔 آیدی عددی گروه (Group ID): <code>${escapeHtml(grpId)}</code>${grpUsername ? `\n🔗 یوزرنیم گروه: @${escapeHtml(grpUsername)}` : ""}\n\n` +
                `💡 برای محدود کردن اسکن کالاها به همین گروه، می‌توانید هم‌اکنون این آیدی را در تنظیمات پنل کپی و ذخیره کنید.`,
                { parse_mode: 'HTML' }
              );
            }
          }
        }

        // Optional Group ID restriction check
        if (state.config.groupId && state.config.groupId.trim() !== "") {
           const configGroup = state.config.groupId.trim();
           const currentChatId = String(ctx.chat.id);
           const currentChatUsername = ctx.chat.username ? String(ctx.chat.username) : "";

           const isGroupMatch = currentChatId === configGroup || 
                               (currentChatUsername && (configGroup === `@${currentChatUsername}` || configGroup === currentChatUsername));
           
           if (!isGroupMatch) {
              return; // Ignore updates from other non-registered groups
           }
        }

        // Check specific person rules (قوانین اشخاص خاص در ربات معمولی)
        const senderId = String(ctx.from?.id || "");
        const senderUsername = ctx.from?.username || "";
        const senderFullName = ((ctx.from?.first_name || "") + " " + (ctx.from?.last_name || "")).trim();
        const matchedUserRule = findMatchingUserRule(senderId, senderUsername, state.config.userRules);

        if (matchedUserRule) {
          if (matchedUserRule.action === "NEVER_NOTIFY") {
            console.log(`[Bot] Muted/Ignored message from ${senderId} (@${senderUsername}) per rule: ${matchedUserRule.name || matchedUserRule.target}`);
            return;
          }

          if (matchedUserRule.action === "ALWAYS_NOTIFY") {
            console.log(`[Bot] ALWAYS_NOTIFY triggered for ${senderId} (@${senderUsername}) per rule: ${matchedUserRule.name || matchedUserRule.target}`);
            
            const foundItems = findMatchingInventoryItems(text, state.inventory, true);

            let vipNotifyMsg = `🌟 <b>اطلاع‌رسانی ویژه: پیام از شخص تحت پایش اختصاصی (VIP)!</b>\n\n`;
            if (matchedUserRule.name) {
              vipNotifyMsg += `🏷️ <b>عنوان قانون:</b> <code>${escapeHtml(matchedUserRule.name)}</code>\n`;
            }
            vipNotifyMsg += `👥 <b>مشخصات گروه:</b> ${escapeHtml(ctx.chat.title || "بدون نام")}\n`;
            vipNotifyMsg += `🆔 <b>آیدی گروه:</b> <code>${ctx.chat.id}</code>\n\n`;
            vipNotifyMsg += `👤 <b>مشخصات فرستنده:</b>\n`;
            vipNotifyMsg += `🔹 نام: <a href="tg://user?id=${senderId}"><b>${escapeHtml(senderFullName || "ناشناس")}</b></a>\n`;
            vipNotifyMsg += `🔹 نام کاربری: <a href="tg://user?id=${senderId}">${senderUsername ? `@${escapeHtml(senderUsername)}` : "بدون‌یوزرنیم"}</a>\n`;
            vipNotifyMsg += `🆔 <b>آیدی عددی:</b> <a href="tg://user?id=${senderId}"><code>${senderId}</code></a>\n\n`;

            if (foundItems.length > 0) {
              vipNotifyMsg += `📦 <b>کالاهای تطبیق‌یافته در انبار:</b>\n\n`;
              for (const item of foundItems) {
                if (!state.customers) state.customers = [];
                state.customers.push({
                  userId: senderId,
                  username: senderUsername || "بدون‌نام",
                  chatId: String(ctx.chat.id),
                  chatTitle: ctx.chat.title || "گروه ناشناس",
                  itemCode: String(item.code),
                  itemName: String(item.name),
                  date: new Date().toISOString()
                });
                vipNotifyMsg += `✅ <b>کد:</b> <code>${escapeHtml(item.code)}</code> | <b>نام:</b> ${escapeHtml(item.name)} | <b>موجودی:</b> <b>${escapeHtml(String(item.stock))}</b>\n`;
              }
            } else {
              vipNotifyMsg += `ℹ️ <i>کدهای پیام در انبار شما نبود، ولی طبق قانون شخص ویژه (Always Notify) برای شما ارسال شد.</i>\n\n`;
            }

            vipNotifyMsg += `\n📝 <b>متن کامل پیام فرستنده:</b>\n« ${escapeHtml(text)} »\n\n`;
            saveState();

            await notifyAdminsByBotSafe(
              vipNotifyMsg,
              { parse_mode: 'HTML' },
              matchedUserRule.forwardMessage !== false && ctx.message?.message_id ? ctx.chat.id : undefined,
              matchedUserRule.forwardMessage !== false && ctx.message?.message_id ? ctx.message.message_id : undefined
            );
            return;
          }
        }

        // Secure purchase intent confirmation check
        if (!isPurchaseRequest(text)) {
          return; // Ignore
        }

        const foundItems = findMatchingInventoryItems(text, state.inventory, true);

        if (foundItems.length > 0) {
          let adminNotifyMsg = `📥 <b>ثبت درخواست خرید جدید در گروه!</b>\n\n`;
          adminNotifyMsg += `👥 <b>مشخصات گروه:</b> ${escapeHtml(ctx.chat.title || "بدون نام")}\n`;
          adminNotifyMsg += `🆔 <b>آیدی گروه:</b> <code>${ctx.chat.id}</code>\n\n`;
          adminNotifyMsg += `👤 <b>مشخصات خریدار:</b>\n`;
          adminNotifyMsg += `🔹 نام: <a href="tg://user?id=${ctx.from.id}"><b>${escapeHtml((ctx.from.first_name || "") + " " + (ctx.from.last_name || "").trim())}</b></a>\n`;
          adminNotifyMsg += `🔹 نام کاربری: <a href="tg://user?id=${ctx.from.id}">${ctx.from.username ? `@${escapeHtml(ctx.from.username)}` : "بدون‌یوزرنیم"}</a>\n`;
          adminNotifyMsg += `🆔 <b>آیدی عددی خریدار:</b> <a href="tg://user?id=${ctx.from.id}"><code>${ctx.from.id}</code></a>\n\n`;
          adminNotifyMsg += `📦 <b>کالاهای اسکن‌شده:</b> \n\n`;

          let hasAvailable = false;
          
          for (const item of foundItems) {
            // Include ALL matched items (even with stock === 0)
            hasAvailable = true;
            
            // Add customer request record to local database
            if (!state.customers) state.customers = [];
            state.customers.push({
               userId: String(ctx.from.id),
               username: ctx.from.username || "بدون‌نام",
               chatId: String(ctx.chat.id),
               chatTitle: ctx.chat.title || "گروه ناشناس",
               itemCode: String(item.code),
               itemName: String(item.name),
               date: new Date().toISOString()
            });

              adminNotifyMsg += `✅ <b>کد محصول:</b> <code>${escapeHtml(item.code)}</code>\n`;
              adminNotifyMsg += `🔸 <b>نام محصول:</b> ${escapeHtml(item.name)}\n`;
              adminNotifyMsg += `🔢 <b>موجودی در انبار:</b> <b>${escapeHtml(String(item.stock))}</b>\n\n`;

              // Prepare customized private message text to customer
              let pmText = state.config.customerMessage && state.config.customerMessage.trim() !== ""
                ? state.config.customerMessage
                : `سلام دوست گرامی، درخواست شما برای خرید کالای «<b>{name}</b>» با کد «<b>{code}</b>» با موفقیت ثبت شد.\nمدیریت ربات به زودی برای هماهنگی‌های لازم با شما ارتباط می‌گیرد.🌸`;
              
              pmText = pmText
                .replace(/{code}/g, item.code)
                .replace(/{name}/g, item.name);

              // Send in private chat with user (PV) unless disabled by admin
              if (state.config.disableCustomerPm === true) {
                console.log("Customer PM alerts are disabled, forwarding only to admin");
              } else {
                try {
                  await bot.telegram.sendMessage(ctx.from.id, pmText, { parse_mode: 'HTML' });
                } catch (pvError: any) {
                  console.warn("Failed to send PM directly to user, completely silent in group per admin preference.", pvError);
                }
              }
          }

          if (hasAvailable) {
            saveState();

            adminNotifyMsg += `📝 <b>متن پیام خریدار:</b>\n« ${escapeHtml(text)} »\n\n`;

            await notifyAdminsByBotSafe(
              adminNotifyMsg,
              { parse_mode: 'HTML' },
              ctx.message?.message_id ? ctx.chat.id : undefined,
              ctx.message?.message_id ? ctx.message.message_id : undefined
            );
          }
        }
      });
    });

    bot.catch((err: any) => {
      console.error("Bot Error", err);
      // ONLY set state.isRunning to false on absolute unauthorized failures (invalid token).
      // Keep state.isRunning to true on conflicts or network issues, allowing the supervisor to recover it nicely.
      if (err.message && (err.message.includes("Unauthorized") || err.message.includes("401"))) {
         console.warn("Fatal unauthorized bot log. Stopping bot permanently...");
         try { bot.stop(); } catch(e){}
         bot = null;
         state.isRunning = false;
         saveState();
      } else {
         console.warn("Transient or conflict bot connection error detected. Resetting bot instance but keeping isRunning=true for supervisor recovery...");
         try { bot.stop(); } catch(e){}
         bot = null;
      }
    });

    // CRITICAL FIX: In Telegraf v4, bot.launch() resolves ONLY when bot.stop() is called!
    // Awaiting bot.launch() directly caused checkAndRecoverBot() to deadlock for HOURS!
    // Instead, resolve immediately inside the onLaunch callback (with 15s safety timeout)
    // and attach a background .catch() handler so polling drops cleanly reset `bot = null`.
    const activeBot = bot;
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const launchTimer = setTimeout(() => {
        if (!settled) {
          settled = true;
          resolve();
        }
      }, 15000);

      activeBot.launch({}, () => {
        if (!settled) {
          settled = true;
          clearTimeout(launchTimer);
          resolve();
        }
      }).catch((launchErr: any) => {
        const errMsg = String(launchErr?.message || launchErr || "");
        console.error("Bot polling loop exited with error:", errMsg);
        if (!settled) {
          settled = true;
          clearTimeout(launchTimer);
          reject(launchErr);
        } else if (bot === activeBot) {
          try { activeBot.stop(); } catch (_) {}
          bot = null;
          if (errMsg.includes("401") || errMsg.includes("Unauthorized")) {
            state.isRunning = false;
            saveState();
          }
        }
      });
    });

    state.isRunning = true;
    saveState();
    console.log("Bot started successfully");
    return true;
  } catch (e: any) {
    console.error("Failed to start bot", e);
    // Crucial fix: Do NOT set state.isRunning to false on connection/network/polling/conflict errors.
    // Setting bot to null triggers the supervisor restart.
    bot = null;

    // Check if it is a fatal token error (like 401 Unauthorized)
    if (e.message && (e.message.includes("401") || e.message.includes("Unauthorized"))) {
      state.isRunning = false;
      saveState();
    }
    return false;
  }
}

// Decoupled reconnection supervisors (Main Bot and Userbot NEVER block each other!)
let isReconnectingBot = false;
let isReconnectingUserbot = false;
let lastUserbotStartAttempt = 0;

async function checkAndRecoverMainBot() {
  if (isReconnectingBot) return;
  isReconnectingBot = true;
  try {
    if (state.isRunning && !bot && state.config.token && getAdminChatIds().length > 0) {
      console.log("🔄 Background Supervisor: Bot was supposed to be running but is inactive. Recovering...");
      await startBot();
    }
  } catch (err) {
    console.error("🔄 Background Supervisor: Error recovering main bot:", err);
  } finally {
    isReconnectingBot = false;
  }
}

async function checkAndRecoverUserbot() {
  if (isReconnectingUserbot) return;
  if (!state.config.userbotSession || state.config.userbotEnabled === false) return;

  isReconnectingUserbot = true;
  try {
    const now = Date.now();
    let needsFullRestart = false;
    let restartReason = "";

    if (!userbotClient) {
      needsFullRestart = true;
      restartReason = "client is null";
    } else if (!isUserbotTransportHealthy(userbotClient)) {
      needsFullRestart = true;
      restartReason = !userbotClient.connected ? "client.connected is false" : "underlying MTProto transport disconnected/stuck";
    } else if (userbotConsecutiveHealthFailures >= 2) {
      needsFullRestart = true;
      restartReason = `consecutive health/poll failures (${userbotConsecutiveHealthFailures})`;
    } else if (now - userbotLastGetStateAt >= USERBOT_GETSTATE_HEARTBEAT_MS) {
      // Mandatory 4-minute GetState() keepalive (independent of GetHistory polling & FloodWait):
      // Keeps Telegram's server-side update delivery awake 24/7 and detects frozen TCP sockets immediately!
      try {
        await withTimeout(
          userbotClient.invoke(new Api.updates.GetState()),
          10000,
          "heartbeat.GetState"
        );
        userbotLastGetStateAt = Date.now();
        userbotLastHealthOkAt = Date.now();
        userbotConsecutiveHealthFailures = 0;
      } catch (probeErr: any) {
        const floodSecs = extractFloodWaitSeconds(probeErr);
        if (floodSecs > 0) {
          // Even on FloodWait, push next GetState check safely without killing the session
          userbotLastGetStateAt = Date.now() + Math.min(floodSecs, 300) * 1000;
          console.warn(`[Userbot] GetState heartbeat FloodWait (${floodSecs}s).`);
        } else {
          needsFullRestart = true;
          restartReason = `MTProto GetState heartbeat failed (${probeErr?.message || probeErr})`;
        }
      }
    }

    if (needsFullRestart && now - lastUserbotStartAttempt > 30_000) {
      console.log(`🔄 Background Supervisor: Userbot unhealthy (${restartReason}). Reconnecting socket with saved session...`);
      lastUserbotStartAttempt = now;
      await startUserbot();
    }
  } catch (err) {
    console.error("🔄 Background Supervisor: Error recovering userbot:", err);
  } finally {
    isReconnectingUserbot = false;
  }
}

async function checkAndRecoverBot() {
  await Promise.allSettled([
    checkAndRecoverMainBot(),
    checkAndRecoverUserbot()
  ]);
}

// Check every 30 seconds to make sure both bots stay awake and healthy
setInterval(() => {
  checkAndRecoverBot().catch(() => {});
}, 30000);

// Auto-start on boot if configured and wasn't explicitly shut down by user
if (state.isRunning !== false && state.config.token && getAdminChatIds().length > 0) {
  console.log("🚀 Server boot: Auto-starting bot since it was previously active...");
  startBot().catch(console.error);
} else {
  console.log("⚠️ Server boot: Bot registration ignored or previously disabled.");
}

if (state.config.userbotSession && state.config.userbotEnabled !== false) {
  console.log("🚀 Server boot: Auto-starting userbot since it is configured...");
  startUserbot().catch(console.error);
}

// API Routes
app.get("/api/cron-keepalive", async (req, res) => {
  console.log("⏰ Cron Keepalive ping received.");
  await checkAndRecoverBot();
  const now = Date.now();
  res.json({
    success: true,
    status: state.isRunning ? "running" : "stopped",
    botActive: !!bot,
    adminCount: getAdminChatIds().length,
    inventoryCount: (state.inventory || []).length,
    userbotActive: !!userbotClient?.connected,
    userbotTransportHealthy: isUserbotTransportHealthy(userbotClient),
    userbotWatchedGroups: userbotWatchedPollQueue.length,
    userbotLastHeartbeatAgoSec: userbotLastGetStateAt ? Math.round((now - userbotLastGetStateAt) / 1000) : null,
    userbotLastMatchAgoSec: userbotLastMatchAt ? Math.round((now - userbotLastMatchAt) / 1000) : null,
    userbotPollFloodRemainingSec: userbotPollFloodUntil > now ? Math.round((userbotPollFloodUntil - now) / 1000) : 0,
    timestamp: new Date().toISOString()
  });
});

app.get("/api/state", (req, res) => {
  loadState(true);
  res.json({
    config: state.config,
    inventory: state.inventory,
    customers: state.customers || [],
    groups: state.groups || [],
    isRunning: state.isRunning,
  });
});

app.get("/api/download-deploy", (req, res) => {
  const possiblePaths = [
    path.join(process.cwd(), "dist", "cpanel-deploy.zip"),
    path.join(__dirname, "dist", "cpanel-deploy.zip"),
    path.join(__dirname, "cpanel-deploy.zip"),
    path.resolve("dist", "cpanel-deploy.zip"),
    "/dist/cpanel-deploy.zip"
  ];
  
  let validPath = null;
  for (const p of possiblePaths) {
    if (fs.existsSync(p)) {
      validPath = p;
      break;
    }
  }

  if (validPath) {
    res.download(validPath, "cpanel-deploy.zip");
  } else {
    res.status(404).send("فایل زیپ بیلد هنوز ساخته نشده است. لطفا پروژه را در AI Studio مجدداً کامپایل/بیلد کنید.");
  }
});

app.post("/api/config", async (req, res) => {
  loadState(true);
  const prevConfig = { ...state.config };
  const currentRules = state.config.userRules || [];
  const reqUserRules = req.body?.userRules;
  const hasExplicitAdminId = Object.prototype.hasOwnProperty.call(req.body || {}, "adminId");

  state.config = { ...state.config, ...req.body };

  // Safeguard: Do not overwrite existing userRules if req.body did not include userRules or provided empty rules while server had existing rules
  if (!reqUserRules && currentRules.length > 0) {
    state.config.userRules = currentRules;
  } else if (Array.isArray(reqUserRules) && reqUserRules.length === 0 && currentRules.length > 0) {
    state.config.userRules = currentRules;
  }

  if (hasExplicitAdminId) {
    state.config.adminId = normalizeAdminIdsString(String(req.body.adminId ?? ""));
  } else if (state.config.adminId) {
    state.config.adminId = normalizeAdminIdsString(String(state.config.adminId));
  }
  if (state.config.groupId !== undefined) state.config.groupId = String(state.config.groupId ?? "").trim();
  if (state.config.proxyUrl !== undefined) state.config.proxyUrl = String(state.config.proxyUrl ?? "").trim();

  // If token and at least one adminId are supplied and it wasn't explicitly disabled, let's target to run
  if (state.isRunning !== false && state.config.token && getAdminChatIds().length > 0) {
    state.isRunning = true;
  }

  const savedOk = saveState({ allowAdminUpdate: hasExplicitAdminId });
  if (!savedOk) {
    return res.status(500).json({
      success: false,
      error: "خطا در ذخیره تنظیمات روی دیسک سرور (لطفاً دسترسی نوشتن فایل bot-data.json را بررسی کنید)."
    });
  }

  const botConfigChanged =
    prevConfig.token !== state.config.token ||
    prevConfig.proxyUrl !== state.config.proxyUrl ||
    prevConfig.botEnabled !== state.config.botEnabled;

  let started = !!bot;
  if (state.isRunning && getAdminChatIds().length > 0 && state.config.token && (!bot || botConfigChanged)) {
    started = await startBot();
  }

  // Only restart userbot if connection-critical settings changed or client is not connected
  const userbotConnChanged =
    prevConfig.userbotSession !== state.config.userbotSession ||
    prevConfig.userbotApiId !== state.config.userbotApiId ||
    prevConfig.userbotApiHash !== state.config.userbotApiHash ||
    prevConfig.proxyUrl !== state.config.proxyUrl ||
    prevConfig.userbotEnabled !== state.config.userbotEnabled;

  if (state.config.userbotEnabled === false || !state.config.userbotSession) {
    if (userbotClient) {
      await stopUserbot(!state.config.userbotSession).catch(console.error);
    }
  } else if (userbotConnChanged || !userbotClient?.connected) {
    await startUserbot().catch(console.error);
  } else if (prevConfig.userbotGroups !== state.config.userbotGroups) {
    // Watchlist changed while userbot is already healthy -> refresh watchlist without reconnecting!
    await refreshWatchedGroupsFromConfig(userbotClient).catch(console.error);
  }

  res.json({
    success: true,
    isRunning: started,
    config: state.config,
    adminIds: getAdminChatIds(),
    botActive: !!bot,
    userbotActive: !!userbotClient?.connected
  });
});

app.post("/api/proxy/test", async (req, res) => {
  const rawProxy = String(req.body?.proxyUrl || state.config.proxyUrl || process.env.PROXY_URL || process.env.TELEGRAM_PROXY || "").trim();
  if (!rawProxy) {
    return res.status(400).json({ success: false, error: "لطفاً آدرس پروکسی را وارد نمایید." });
  }

  const start = Date.now();
  try {
    const agent = getTelegrafProxyAgent(rawProxy);
    if (!agent) {
      return res.status(400).json({ 
        success: false, 
        error: "فرمت آدرس پروکسی نامعتبر است. نمونه‌های مجاز: socks5://127.0.0.1:10808 یا http://127.0.0.1:10809" 
      });
    }

    const https = await import("https");
    const testPromise = new Promise<{ statusCode: number }>((resolve, reject) => {
      const request = https.get(
        "https://api.telegram.org",
        { agent, timeout: 8000 },
        (response) => {
          resolve({ statusCode: response.statusCode || 200 });
        }
      );
      request.on("error", reject);
      request.on("timeout", () => {
        request.destroy(new Error("مهلت زمان اتصال به پروکسی (Timeout 8 ثانیه) به پایان رسید."));
      });
    });

    const result = await testPromise;
    const latency = Date.now() - start;
    return res.json({
      success: true,
      latency,
      statusCode: result.statusCode,
      message: `ارتباط با سرورهای تلگرام از طریق پروکسی با موفقیت برقرار شد (پینگ: ${latency} میلی‌ثانیه)`
    });
  } catch (err: any) {
    return res.status(500).json({
      success: false,
      error: `خطا در اتصال به تلگرام از طریق پروکسی: ${err?.message || "خطای اتصال"}`
    });
  }
});

function translateTelegramError(errorStr: string): string {
  const upperError = String(errorStr).toUpperCase();
  
  if (upperError.includes("AUTH_USER_CANCEL") || upperError.includes("USER_CANCEL")) {
    return "ورود تایید نشد. درخواست ورود در تلگرام توسط شما یا یک دستگاه دیگر لغو (Cancel) شد. لطفا چند لحظه دیگر مجدداً دکمه ارسال کد را لمس نموده و این‌بار درخواست ورود را تایید کنید.";
  }
  if (upperError.includes("PHONE_CODE_EXPIRED")) {
    return "کد تایید تلگرام منقضی شده است. لطفا مجددا درخواست کد جدید بدهید.";
  }
  if (upperError.includes("PHONE_CODE_INVALID") || upperError.includes("CODE_INVALID")) {
    return "کد تایید تلگرام وارد شده صحیح نمی باشد. لطفا دوباره بررسی نمایید.";
  }
  if (upperError.includes("PASSWORD_HASH_INVALID") || upperError.includes("PASSWORD_INVALID")) {
    return "رمز عبور دو مرحله‌ای (2FA) نادرست است.";
  }
  if (upperError.includes("FLOOD_WAIT")) {
    return "محدودیت زمانی موقت تلگرام (Flood Wait). تعداد دفعات تلاش شما بیش از حد مجاز بوده است. لطفا چند دقیقه صبر کرده و سپس اقدام به ورود کنید.";
  }
  if (upperError.includes("PHONE_NUMBER_INVALID")) {
    return "شماره تلفن وارد شده صحیح نیست یا در سیستم تلگرام به عنوان حساب فعال شناخته نشده است.";
  }
  if (upperError.includes("SESSION_PASSWORD_NEEDED")) {
    return "رمز دو مرحله‌ای برای این حساب تلگرام فعال است. لطفا آن را وارد کنید.";
  }
  if (upperError.includes("API_ID_INVALID") || upperError.includes("API_HASH_INVALID") || upperError.includes("API_ID_PUBLISHED_LIMIT")) {
    return "مشخصات API ID или API Hash اشتباه است یا به حد لیمیت رسیده است. از بای‌پس پیش‌فرض یا اطلاعات معتبر استفاده کنید.";
  }
  
  return errorStr || "خطای نامشخص در احراز هویت تلگرام.";
}

const pendingUserbots = new Map<string, {
  client: any;
  apiId: number;
  apiHash: string;
  codePromise: Promise<string>;
  resolveCode?: (code: string) => void;
  passwordPromise: Promise<string>;
  resolvePassword?: (pass: string) => void;
  status: "pending_code" | "pending_password" | "success" | "error";
  error?: string;
  requiresPassword?: boolean;
  sentCodeType?: string;
  emailPattern?: string;
  codeLength?: number;
}>();

// 1. Send authentication code
app.post("/api/userbot/send-code", async (req, res) => {
  const { apiId, apiHash, phoneNumber } = req.body;
  if (!phoneNumber) {
    res.status(400).json({ error: "شماره تلفن الزامی است." });
    return;
  }

  // Fallback to official Telegram Desktop credentials if not provided
  // This bypasses errors/blocks on my.telegram.org for the user
  const finalApiId = apiId ? Number(apiId) : 2040;
  const finalApiHash = apiHash ? String(apiHash).trim() : "b18441a1ff607e10a989891a5462e627";

  const cleanPhone = String(phoneNumber).trim();

  try {
    const existing = pendingUserbots.get(cleanPhone);
    if (existing) {
      try { await existing.client.disconnect(); } catch (e) {}
    }

    const proxyConfig = getGramJsProxyConfig(state.config.proxyUrl);
    const client = new TelegramClient(
      new StringSession(""),
      finalApiId,
      finalApiHash,
      { 
        connectionRetries: 5,
        ...(proxyConfig ? { proxy: proxyConfig } : {})
      }
    );

    await client.connect();

    let resolveCode: ((code: string) => void) | undefined;
    const codePromise = new Promise<string>((resolve) => {
      resolveCode = resolve;
    });

    let resolvePassword: ((pass: string) => void) | undefined;
    const passwordPromise = new Promise<string>((resolve) => {
      resolvePassword = resolve;
    });

    const pendingSession: {
      client: any;
      apiId: number;
      apiHash: string;
      codePromise: Promise<string>;
      resolveCode?: (code: string) => void;
      passwordPromise: Promise<string>;
      resolvePassword?: (pass: string) => void;
      status: "pending_code" | "pending_password" | "success" | "error";
      error?: string;
      requiresPassword?: boolean;
      sentCodeType?: string;
      emailPattern?: string;
      codeLength?: number;
    } = {
      client,
      apiId: finalApiId,
      apiHash: finalApiHash,
      codePromise,
      resolveCode,
      passwordPromise,
      resolvePassword,
      status: "pending_code",
      requiresPassword: false,
      error: undefined,
      sentCodeType: undefined,
      emailPattern: undefined,
      codeLength: undefined
    };

    // Capture the type of verification code (SMS, App, or Email)
    const originalInvoke = client.invoke.bind(client);
    client.invoke = async (request: any, ...args: any[]) => {
      const result = await originalInvoke(request, ...args);
      if (result && result.className === "auth.SentCode") {
        console.log("Captured Telegram SentCode Response:", JSON.stringify({
          className: result.className,
          type: result.type?.className,
          emailPattern: result.type?.emailPattern,
          length: result.type?.length
        }));
        pendingSession.sentCodeType = result.type?.className;
        pendingSession.emailPattern = result.type?.emailPattern;
        pendingSession.codeLength = result.type?.length;
      }
      return result;
    };

    pendingUserbots.set(cleanPhone, pendingSession);

    // Call high-level signInUser, which triggers sendCode and then waits on our callbacks
    client.signInUser(
      { apiId: finalApiId, apiHash: finalApiHash },
      {
        phoneNumber: cleanPhone,
        phoneCode: async () => {
          return await codePromise;
        },
        password: async () => {
          pendingSession.requiresPassword = true;
          pendingSession.status = "pending_password";
          return await passwordPromise;
        },
        onError: async (err: Error) => {
          console.error("Userbot authenticating error callback:", err);
          pendingSession.status = "error";
          pendingSession.error = err.message;
          return true; // Stop authorization
        }
      }
    ).then((user) => {
      console.log("signInUser success");
      pendingSession.status = "success";
    }).catch((err: any) => {
      console.error("signInUser background catch:", err);
      pendingSession.status = "error";
      pendingSession.error = err.message || String(err);
    });

    // Wait a brief moment to ensure client.sendCode has been executed inside client.signInUser
    await new Promise((resolve) => setTimeout(resolve, 3000));

    if (pendingSession.status === "error") {
      const friendlyError = translateTelegramError(pendingSession.error || "خطا در تنظیم و ارسال کد تایید با سرور تلگرام.");
      res.status(400).json({ error: friendlyError });
      try { await client.disconnect(); } catch (e) {}
      pendingUserbots.delete(cleanPhone);
      return;
    }

    res.json({
      success: true,
      message: "کد تایید با موفقیت ارسال شد.",
      sentCodeType: pendingSession.sentCodeType,
      emailPattern: pendingSession.emailPattern,
      codeLength: pendingSession.codeLength
    });
  } catch (err: any) {
    console.error("Failed to setup userbot code send", err);
    const friendlyError = translateTelegramError(err.message || String(err));
    res.status(500).json({ error: friendlyError });
  }
});

// 2. Verify authentication code
app.post("/api/userbot/verify-code", async (req, res) => {
  const { phoneNumber, code, password } = req.body;
  if (!phoneNumber || !code) {
    res.status(400).json({ error: "شماره تلفن و کد تایید الزامی هستند." });
    return;
  }

  const cleanPhone = String(phoneNumber).trim();
  const sessionData = pendingUserbots.get(cleanPhone);

  if (!sessionData) {
    res.status(400).json({ error: "جلسه منقضی شده یا یافت نشد. لطفا کد تایید را مجدداً درخواست کنید." });
    return;
  }

  try {
    // 1. Resolve code promise to unblock client.signInUser
    if (sessionData.resolveCode) {
      sessionData.resolveCode(String(code).trim());
    }

    // 2. Wait for status to change from "pending_code" (e.g. to "pending_password", "success", or "error")
    let checks = 0;
    while (sessionData.status === "pending_code" && checks < 40) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      checks++;
    }

    // 3. See if we require password (2FA) and password was not provided yet
    if (sessionData.status === "pending_password" && !password) {
      sessionData.requiresPassword = true;
      res.json({ success: false, requiresPassword: true, message: "رمز عبور دو مرحله‌ای (2FA) الزامی است." });
      return;
    }

    // 4. If password provided, resolve passwordPromise
    if (sessionData.status === "pending_password" && password && sessionData.resolvePassword) {
      sessionData.resolvePassword(String(password).trim());
      // Wait for status to change from pending_password to success or error
      let passChecks = 0;
      while (sessionData.status === "pending_password" && passChecks < 40) {
        await new Promise((resolve) => setTimeout(resolve, 250));
        passChecks++;
      }
    }

    // 5. If we faced an error
    if (sessionData.status === "error") {
      throw new Error(sessionData.error || "خطای تایید هویت در سمت تلگرام.");
    }

    if (sessionData.status !== "success") {
      throw new Error("پاسخی از سرور تلگرام دریافت نشد یا تایید هویت هنوز کامل نشده است. لطفاً دوباره تلاش کنید.");
    }

    const { client } = sessionData;
    const sessionString = (client.session as any).save() as string;

    state.config.userbotApiId = String(sessionData.apiId);
    state.config.userbotApiHash = sessionData.apiHash;
    state.config.userbotSession = sessionString;
    state.config.userbotEnabled = true;

    saveState();
    pendingUserbots.delete(cleanPhone);

    await startUserbot().catch(console.error);

    res.json({ success: true, message: "ربات کاربر با موفقیت متصل و فعال شد!" });
  } catch (err: any) {
    console.error("Failed to verify userbot code", err);
    try {
      if (sessionData && sessionData.client) {
        await sessionData.client.disconnect();
      }
    } catch (e) {}
    pendingUserbots.delete(cleanPhone);
    const friendlyError = translateTelegramError(err.message || String(err));
    res.status(500).json({ error: friendlyError });
  }
});

// 3. Logout/Disconnect userbot
app.post("/api/userbot/logout", async (req, res) => {
  try {
    await stopUserbot(true);

    state.config.userbotApiId = undefined;
    state.config.userbotApiHash = undefined;
    state.config.userbotSession = undefined;
    state.config.userbotEnabled = false;
    saveState();

    res.json({ success: true, message: "ربات کاربر با موفقیت قطع ارتباط شد." });
  } catch (err: any) {
    console.error("Failed to logout userbot", err);
    res.status(500).json({ error: err.message || "خطا در قطع ارتباط ربات کاربر." });
  }
});

// 4. List userbot groups/dialogs (cached 60s to prevent Telegram FloodWait!)
app.get("/api/userbot/dialogs", async (req, res) => {
  const forceRefresh = req.query.force === "true" || req.query.force === "1";

  if (!userbotClient || !userbotClient.connected) {
    if (state.config.userbotSession && state.config.userbotApiId && state.config.userbotApiHash) {
      console.log("Userbot client is inactive but session exists. Attempting to start userbot...");
      const ok = await startUserbot().catch(() => false);
      if (!ok || !userbotClient) {
        res.status(400).json({ error: "ربات کاربر متصل نیست و تلاش برای راه‌اندازی خودکار با خطا مواجه شد." });
        return;
      }
    } else {
      res.status(400).json({ error: "ربات کاربر متصل نیست. لطفا ابتدا وارد حساب کاربری خود شوید." });
      return;
    }
  }

  try {
    const groups = await fetchUserbotDialogsCached(forceRefresh);
    res.json({ success: true, groups, cached: !forceRefresh });
  } catch (err: any) {
    console.error("Failed to fetch userbot dialogs", err);
    // Serve stale cache if available during transient network/FloodWait errors
    if (userbotDialogsCache?.groups) {
      res.json({ success: true, groups: userbotDialogsCache.groups, cached: true });
      return;
    }
    res.status(500).json({ error: err.message || "خطا در دریافت لیست گروه‌ها از تلگرام." });
  }
});

app.post("/api/bot/stop", (req, res) => {
  loadState(true);
  if (bot) {
    try { bot.stop(); } catch(e) {}
  }
  state.isRunning = false;
  saveState();
  res.json({ success: true, isRunning: false });
});

app.post("/api/bot/start", async (req, res) => {
  loadState(true);
  state.isRunning = true;
  saveState();
  const started = await startBot();
  res.json({ success: started, isRunning: state.isRunning });
});

app.post("/api/inventory", (req, res) => {
  loadState(true);
  if (!Array.isArray(req.body)) {
    res.status(400).json({ error: "Invalid inventory format" });
    return;
  }
  state.inventory = req.body;
  saveState();
  res.json({ success: true, inventoryCount: state.inventory.length });
});

app.post("/api/customers", (req, res) => {
  loadState(true);
  if (!Array.isArray(req.body)) {
    res.status(400).json({ error: "Invalid customers format" });
    return;
  }
  state.customers = req.body;
  saveState();
  res.json({ success: true, count: state.customers.length });
});

app.get("/api/user-rules", (req, res) => {
  loadState(true);
  res.json({ success: true, rules: state.config.userRules || [] });
});

app.post("/api/user-rules", (req, res) => {
  loadState(true);
  const rules = req.body?.rules || req.body;
  if (!Array.isArray(rules)) {
    res.status(400).json({ error: "فرمت لیست قوانین نامعتبر است." });
    return;
  }
  state.config.userRules = rules;
  saveState();
  res.json({ success: true, count: state.config.userRules.length, rules: state.config.userRules });
});

// JSON Backup Download (Timed / Timestamped)
app.get("/api/backup/download-json", (req, res) => {
  try {
    const { backupData, filename } = generateFullBackup();
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    res.setHeader("Content-Type", "application/json");
    res.send(JSON.stringify(backupData, null, 2));
  } catch (err: any) {
    console.error("Failed to generate JSON backup:", err);
    res.status(500).json({ error: "خطا در تولید فایل پشتیبان JSON: " + err.message });
  }
});

// System Health Endpoint
app.get("/api/health", (req, res) => {
  res.json({
    status: "ok",
    uptime: process.uptime(),
    timestamp: new Date().toISOString(),
    isRunning: state.isRunning,
    port: PORT
  });
});

// Git Status & System Diagnostics
app.get("/api/system/git-status", (req, res) => {
  const envRepo = process.env.GITHUB_REPO_URL || "https://github.com/meh732/-.git";
  let remoteUrl = envRepo;
  let branch = "main";
  let commitHash = "";
  let commitMessage = "";
  let commitAuthor = "";
  let commitDate = "";
  let isGitRepo = false;

  try {
    if (fs.existsSync(path.join(process.cwd(), ".git"))) {
      isGitRepo = true;
      try {
        const origin = execSync("git config --get remote.origin.url", { stdio: ["pipe", "pipe", "ignore"], encoding: "utf8" }).trim();
        if (origin) remoteUrl = origin;
      } catch (e) {}

      try {
        const b = execSync("git rev-parse --abbrev-ref HEAD", { stdio: ["pipe", "pipe", "ignore"], encoding: "utf8" }).trim();
        if (b) branch = b;
      } catch (e) {}

      try {
        commitHash = execSync("git log -1 --format=%h", { stdio: ["pipe", "pipe", "ignore"], encoding: "utf8" }).trim();
        commitMessage = execSync("git log -1 --format=%s", { stdio: ["pipe", "pipe", "ignore"], encoding: "utf8" }).trim();
        commitAuthor = execSync("git log -1 --format=%an", { stdio: ["pipe", "pipe", "ignore"], encoding: "utf8" }).trim();
        commitDate = execSync("git log -1 --format=%cd", { stdio: ["pipe", "pipe", "ignore"], encoding: "utf8" }).trim();
      } catch (e) {}
    }
  } catch (err: any) {
    console.warn("Git status inspection note:", err.message);
  }

  res.json({
    success: true,
    isGitRepo,
    repoUrl: remoteUrl || envRepo,
    branch,
    commitHash: commitHash || "v1.0.0-prod",
    commitMessage: commitMessage || "Initial release",
    commitAuthor: commitAuthor || "Maintainer",
    commitDate: commitDate || new Date().toLocaleString("fa-IR"),
    nodeVersion: process.version,
    platform: process.platform,
    port: PORT,
    botRunning: state.isRunning,
    userbotActive: !!userbotClient?.connected
  });
});

// Update Git Repository URL
app.post("/api/system/git-config", (req, res) => {
  const { repoUrl } = req.body || {};
  if (!repoUrl || typeof repoUrl !== "string") {
    return res.status(400).json({ error: "آدرس مخزن گیت‌هاب معتبر نیست." });
  }

  const cleanUrl = repoUrl.trim();
  process.env.GITHUB_REPO_URL = cleanUrl;

  try {
    const envPath = path.join(process.cwd(), ".env");
    let content = "";
    if (fs.existsSync(envPath)) {
      content = fs.readFileSync(envPath, "utf8");
    }

    if (content.includes("GITHUB_REPO_URL=")) {
      content = content.replace(/GITHUB_REPO_URL=.*/g, `GITHUB_REPO_URL=${cleanUrl}`);
    } else {
      content = `${content.trim()}\nGITHUB_REPO_URL=${cleanUrl}\n`;
    }
    fs.writeFileSync(envPath, content, "utf8");

    if (fs.existsSync(path.join(process.cwd(), ".git"))) {
      try {
        execSync(`git remote set-url origin "${cleanUrl}"`, { stdio: ["pipe", "pipe", "ignore"] });
      } catch (e) {
        try {
          execSync(`git remote add origin "${cleanUrl}"`, { stdio: ["pipe", "pipe", "ignore"] });
        } catch (err) {}
      }
    }

    console.log(`[Git Config] Updated GitHub repository URL to: ${cleanUrl}`);
    res.json({ success: true, message: "آدرس مخزن گیت‌هاب با موفقیت بروز شد.", repoUrl: cleanUrl });
  } catch (err: any) {
    console.error("Failed to update git config:", err);
    res.status(500).json({ error: "خطا در ذخیره آدرس گیت‌هاب: " + err.message });
  }
});

// Perform Git Update from Web Dashboard
app.post("/api/system/git-update", (req, res) => {
  const logs: string[] = [];
  const addLog = (msg: string) => {
    logs.push(`[${new Date().toLocaleTimeString('fa-IR')}] ${msg}`);
    console.log(`[Git Update] ${msg}`);
  };

  addLog("شروع فرآیند بروزرسانی از مخزن گیت‌هاب...");

  const repoUrl = (req.body?.repoUrl || process.env.GITHUB_REPO_URL || "https://github.com/meh732/dastyarnew2.git").trim();
  addLog(`Target Repository: ${repoUrl}`);

  const shell = process.platform === 'win32' ? 'cmd.exe' : '/bin/sh';

  try {
    // 1. Git setup & pull
    if (!fs.existsSync(path.join(process.cwd(), ".git"))) {
      addLog("Local .git directory not found. Initializing git repository...");
      try {
        execSync("git init", { stdio: ["pipe", "pipe", "ignore"] });
        execSync(`git remote add origin "${repoUrl}"`, { stdio: ["pipe", "pipe", "ignore"] });
        execSync("git fetch --all", { stdio: ["pipe", "pipe", "ignore"] });
        execSync("git reset --hard origin/main || git reset --hard origin/master || git pull origin main --allow-unrelated-histories", {
          stdio: ["pipe", "pipe", "ignore"],
          shell
        });
        addLog("Git repository initialized and synced with GitHub.");
      } catch (initErr: any) {
        addLog(`Note: Git sync handled (${initErr.message})`);
      }
    } else {
      addLog("Fetching latest commits from Git...");
      try {
        execSync(`git remote set-url origin "${repoUrl}"`, { stdio: ["pipe", "pipe", "ignore"] });
      } catch (e) {}

      try {
        const pullOutput = execSync("git pull origin main || git pull origin master || git pull", { encoding: "utf8", shell });
        addLog(`Pull result: ${pullOutput.trim()}`);
      } catch (pullErr: any) {
        addLog(`Pull warning: ${pullErr.message}. Syncing with git fetch & reset...`);
        try {
          execSync("git fetch --all && (git reset --hard origin/main || git reset --hard origin/master)", { stdio: ["pipe", "pipe", "ignore"], shell });
          addLog("Synchronized to latest remote commit.");
        } catch (resetErr: any) {
          addLog(`Note: Proceeding with current source (${resetErr.message})`);
        }
      }
    }

    // 2. Build both client UI and server bundle (never skip UI after git pull!)
    addLog("کامپایل و بیلد کامل رابط کاربری وب و سرور (node build.js --all)...");
    let buildOk = false;
    try {
      execSync("node build.js --all", { stdio: "inherit", shell });
      buildOk = true;
      addLog("✅ بیلد کامل رابط کاربری و سرور با موفقیت انجام شد.");
    } catch (buildErr: any) {
      addLog(`⚠️ خطا در بیلد کامل: ${buildErr.message}`);
    }

    let latestCommit = "";
    try {
      latestCommit = execSync('git log -1 --format="%h - %s"', { encoding: "utf8", shell }).trim();
      if (latestCommit) addLog(`نسخه فعلی گیت: ${latestCommit}`);
    } catch (_) {}

    addLog(buildOk
      ? "🎉 بروزرسانی کامل شد! لطفاً برای اعمال کامل کدهای جدید، سرویس را ری‌استارت کرده و صفحه را رفرش سخت (Ctrl+F5) کنید."
      : "⚠️ کد از گیت دریافت شد اما بیلد کامل نشد؛ لطفاً روی سرور دستور npm install && node build.js --all را اجرا کنید."
    );

    res.json({
      success: buildOk,
      commit: latestCommit,
      message: buildOk
        ? "بروزرسانی و بیلد کامل با موفقیت انجام شد! سرویس را ری‌استارت کنید و صفحه را رفرش سخت (Ctrl+F5) بزنید."
        : "کدها دریافت شدند ولی بیلد کامل نشد. خروجی لاگ را بررسی کنید.",
      logs,
      updatedAt: new Date().toISOString()
    });
  } catch (err: any) {
    addLog(`❌ خطا در بروزرسانی: ${err.message}`);
    res.status(500).json({
      success: false,
      error: "خطا در اجرای فرآیند بروزرسانی: " + err.message,
      logs
    });
  }
});

// Restart Service or Bot from UI
app.post("/api/system/service-action", async (req, res) => {
  const { action } = req.body || {};
  try {
    if (action === "restart") {
      console.log("[Service Action] Restarting Bot and Userbot...");
      loadState(true);
      if (bot) {
        try { bot.stop(); } catch (e) {}
        bot = null;
      }
      await stopUserbot(false);

      state.isRunning = true;
      saveState();

      await startBot().catch(console.error);
      if (state.config.userbotEnabled !== false && state.config.userbotSession) {
        await startUserbot().catch(console.error);
      }

      res.json({ success: true, message: "سرویس‌های ربات و مانیتورینگ با موفقیت مجدداً راه‌اندازی شدند." });
    } else if (action === "stop") {
      console.log("[Service Action] Stopping services...");
      loadState(true);
      if (bot) {
        try { bot.stop(); } catch (e) {}
        bot = null;
      }
      await stopUserbot(false);
      state.isRunning = false;
      saveState();
      res.json({ success: true, message: "سرویس‌های ربات متوقف شدند." });
    } else {
      res.json({
        success: true,
        isRunning: state.isRunning,
        userbotConnected: !!userbotClient?.connected
      });
    }
  } catch (err: any) {
    console.error("Failed service action:", err);
    res.status(500).json({ error: "خطا در اجرای دستور سرویس: " + err.message });
  }
});

// Live System Logs API
app.get("/api/system/logs", (req, res) => {
  res.json({
    success: true,
    logs: systemLogBuffer,
    count: systemLogBuffer.length
  });
});

// Download Windows & PC Management Scripts Package (ZIP)
app.get("/api/system/download-scripts-zip", (req, res) => {
  try {
    const zip = new AdmZip();
    const filesToInclude = [
      "menu.bat",
      "manager.bat",
      "menu.js",
      "install.bat",
      "start.bat",
      "stop.bat",
      "install-windows-service.bat",
      "uninstall-windows-service.bat",
      "run-hidden.vbs",
      "windows-service-install.js",
      "windows-service-uninstall.js",
      "service-runner.js",
      "setup.js",
      "install.sh",
      ".env.example"
    ];

    for (const fileName of filesToInclude) {
      const fullPath = path.join(process.cwd(), fileName);
      if (fs.existsSync(fullPath)) {
        zip.addLocalFile(fullPath);
      }
    }

    // Add a helpful README.txt inside the zip
    const readmeContent = `================================================================
Telegram Inventory Bot - Windows & PC Management Package
Management, Setup, GitHub Auto-Updater & Windows Service Console
================================================================

QUICK START ON WINDOWS & PC:
1. Interactive Management Menu (Linux Style Console):
   - Double-click on 'menu.bat' or 'manager.bat' (or 'install.bat').
   
2. Available Menu Options:
   - 1) Full Install & Setup from GitHub
   - 2) Fast 1-Click Update to latest GitHub version
   - 3) Change GitHub Repository URL
   - 4) Restart Bot Service & Web Panel
   - 5) Stop Bot Service
   - 6) Service Status & System Diagnostics
   - 7) View System Live Logs
   - 8) Configure Port, Proxy & Bot Token (.env)
   - 9) Windows 24/7 Auto-Start Background Service Manager
   - 10) Uninstall Bot & Clean up

3. To launch the server immediately in interactive mode:
   - Double-click 'start.bat' (opens Web Panel in browser automatically).

4. To run silently in background as Windows Service:
   - Right-click 'install-windows-service.bat' and select 'Run as Administrator'.
================================================================
`;
    zip.addFile("README.txt", Buffer.from(readmeContent, "utf8"));

    const zipBuffer = zip.toBuffer();
    res.setHeader("Content-Disposition", 'attachment; filename="telegram-inventory-pc-manager.zip"');
    res.setHeader("Content-Type", "application/zip");
    res.send(zipBuffer);
  } catch (err: any) {
    console.error("Failed to generate scripts zip:", err);
    res.status(500).json({ error: "خطا در تولید فایل فشرده اسکریپت‌ها: " + err.message });
  }
});

async function startServer() {
  if (process.env.NODE_ENV === "development") {
    const vite = await import("vite").then(m => (m as any).createServer({
      server: { middlewareMode: true },
      appType: "spa",
    }));
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath, {
      setHeaders: (res, filePath) => {
        if (filePath.endsWith("index.html")) {
          res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
          res.setHeader("Pragma", "no-cache");
          res.setHeader("Expires", "0");
        }
      }
    }));
    // Support Vue/React router proxy to index.html without browser caching stale JS bundle references
    app.get("*", (req, res) => {
      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
      res.setHeader("Pragma", "no-cache");
      res.setHeader("Expires", "0");
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  if (typeof PORT === "string" && (PORT.startsWith("/") || PORT.startsWith("\\") || !/^\d+$/.test(PORT))) {
    // Unix domain socket for cPanel / Phusion Passenger (or named socket)
    app.listen(PORT, () => {
      console.log(`Server running on Unix socket: ${PORT}`);
    });
  } else {
    // Standard TCP port
    const numericPort = Number(PORT) || 3000;
    app.listen(numericPort, "0.0.0.0", () => {
      console.log(`Server running on http://localhost:${numericPort}`);
    });
  }
}

startServer();
