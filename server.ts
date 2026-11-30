import dotenv from "dotenv";
dotenv.config();

import express from "express";
import path from "path";
import fs from "fs";
import { Telegraf, Markup } from "telegraf";
import * as XLSX from "xlsx";
import { Api, TelegramClient, password as telegramPassword } from "telegram";
import { StringSession } from "telegram/sessions";
import { NewMessage } from "telegram/events";
import { ConnectionTCPObfuscated, ConnectionTCPFull } from "telegram/network/connection";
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

// Safe log formatter that handles Error, BigInt, and circular objects
function formatLogArg(a: any): string {
  if (a === null) return "null";
  if (a === undefined) return "undefined";
  if (typeof a === "string") return a;
  if (typeof a === "bigint") return a.toString();
  if (a instanceof Error) return a.stack || `${a.name}: ${a.message}`;
  if (typeof a === "object") {
    try {
      const seen = new WeakSet();
      return JSON.stringify(a, (_k, v) => {
        if (typeof v === "bigint") return v.toString();
        if (typeof v === "object" && v !== null) {
          if (seen.has(v)) return "[Circular]";
          seen.add(v);
        }
        return v;
      });
    } catch {
      return String(a);
    }
  }
  return String(a);
}

// Intercept console.log and console.error safely
const originalConsoleLog = console.log;
const originalConsoleError = console.error;
const originalConsoleWarn = console.warn;

console.log = (...args: any[]) => {
  originalConsoleLog(...args);
  try {
    appendSystemLog(args.map(formatLogArg).join(' '), 'info');
  } catch {}
};

console.error = (...args: any[]) => {
  originalConsoleError(...args);
  try {
    appendSystemLog(args.map(formatLogArg).join(' '), 'error');
  } catch {}
};

console.warn = (...args: any[]) => {
  originalConsoleWarn(...args);
  try {
    appendSystemLog(args.map(formatLogArg).join(' '), 'warn');
  } catch {}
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

  // 3. Normalize common Persian phonetic spellings of English letters (in code tokens like 2جی -> 2j)
  res = res
    .replace(/ایکس/g, 'x')
    .replace(/اچ/g, 'h')
    .replace(/جی/g, 'j')
    .replace(/کی/g, 'k')
    .replace(/پی/g, 'p')
    .replace(/تی/g, 't')
    .replace(/سی/g, 'c')
    .replace(/دی/g, 'd')
    .replace(/اف/g, 'f')
    .replace(/ام/g, 'm')
    .replace(/ان/g, 'n')
    .replace(/ال/g, 'l')
    .replace(/ار/g, 'r')
    .replace(/اس/g, 's');

  // 4. Normalize letter 'o' / 'O' to '0' (zero) for automotive OEM part numbers
  res = res.replace(/o/g, '0');

  return res;
};

const sanitizeCode = (code: string | undefined | null): string => {
  if (!code) return "";
  const normalized = normalizeLettersAndNumbers(code);
  return normalized.replace(/[^a-z0-9]/g, '');
};

const getPrimaryAdminId = (): string => {
  const raw = String(state?.config?.adminId || process.env.ADMIN_ID || "").trim();
  if (!raw) return "";
  const first = raw.split(/[,;\s\n]+/).map(s => s.trim()).filter(Boolean)[0] || "";
  return first;
};

const isAdmin = (ctx: any): boolean => {
  try {
    loadState();
    if (!ctx || !ctx.from) return false;

    // Get admin config from state or env (normalize Persian/Arabic digits if pasted in Persian)
    const rawAdminConfig = normalizePersianArabicNumbers(String(state?.config?.adminId || process.env.ADMIN_ID || "")).trim();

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

    // Parse all configured admin IDs/usernames (separated by comma, semicolon, space, or newline)
    const adminList = rawAdminConfig
      .split(/[,;\s\n]+/)
      .map(item => item.trim().toLowerCase().replace(/^@/, ''))
      .filter(Boolean);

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

const compiledCodeRegexCache = new Map<string, RegExp | null>();

function getCompiledCodeRegex(cleanTarget: string): RegExp | null {
  if (compiledCodeRegexCache.has(cleanTarget)) {
    return compiledCodeRegexCache.get(cleanTarget) || null;
  }
  let regex: RegExp | null = null;
  try {
    const escapedChars = cleanTarget.split('').map(char => char.replace(/[-\/\\^$*+?.()|[\]{}]/g, '\\$&'));
    let charPattern = '';
    if (cleanTarget.length >= 9 && cleanTarget.endsWith('000')) {
      const core = cleanTarget.slice(0, -3);
      const coreEscaped = core.split('').map(c => c.replace(/[-\/\\^$*+?.()|[\]{}]/g, '\\$&')).join('[-.\\s/_]*');
      charPattern = `${coreEscaped}([-.\\s/_]*(0[-.\\s/_]*0[-.\\s/_]*0|0[-.\\s/_]*0|0))?`;
    } else {
      charPattern = escapedChars.join('[-.\\s/_]*');
    }
    const regexStr = `(?<![a-zA-Z0-9])${charPattern}(?![a-zA-Z0-9])`;
    regex = new RegExp(regexStr, 'i');
  } catch {
    regex = null;
  }
  if (compiledCodeRegexCache.size > 5000) {
    compiledCodeRegexCache.clear();
  }
  compiledCodeRegexCache.set(cleanTarget, regex);
  return regex;
}

interface PreparedMatchContext {
  normalizedText: string;
  cleanTokens: string[];
  tokenSet: Set<string>;
}

function prepareMatchContext(text: string): PreparedMatchContext {
  let normalizedText = normalizeLettersAndNumbers(text);

  normalizedText = normalizedText
    .replace(/([\u0600-\u06FF]+)([a-zA-Z0-9])/g, '$1 $2')
    .replace(/([a-zA-Z0-9])([\u0600-\u06FF]+)/g, '$1 $2');

  normalizedText = normalizedText.replace(
    /(?<=[a-zA-Z0-9\u0600-\u06FF])(اصلی|جنیون|کره|تایوان|چین|چپ|راست|جلو|عقب|استوک|نو|دست|عدد|جفت|شرکتی|وارداتی|ctr|mobis|mando|hiq|oem|lh|rh|fr|rr|fl|rl)(?=[^a-zA-Z0-9\u0600-\u06FF]|$)/gi,
    ' $1 '
  );

  const rawTokens = normalizedText.split(/[\s,;:()[\]{}<>"'\n\r\t/\\+*!?#@$%^&=~|،؛ـ]+/);
  const cleanTokens: string[] = [];
  const tokenSet = new Set<string>();

  for (const rawToken of rawTokens) {
    const clean = sanitizeCode(rawToken);
    if (clean) {
      cleanTokens.push(clean);
      tokenSet.add(clean);
    }
  }

  for (let i = 0; i < cleanTokens.length; i++) {
    let combined = cleanTokens[i];
    for (let window = 1; window <= 3 && i + window < cleanTokens.length; window++) {
      combined += cleanTokens[i + window];
      tokenSet.add(combined);
    }
  }

  return { normalizedText, cleanTokens, tokenSet };
}

function matchPreparedCode(ctx: PreparedMatchContext, code: string): boolean {
  const cleanTarget = sanitizeCode(code);
  if (!cleanTarget) return false;
  if (/^\d+$/.test(cleanTarget) && cleanTarget.length < 4) return false;
  if (cleanTarget.length < 3) return false;

  if (ctx.tokenSet.has(cleanTarget)) {
    return true;
  }

  for (const cleanToken of ctx.tokenSet) {
    if (/^\d+$/.test(cleanToken) && cleanToken.length < 4) continue;
    if (cleanTarget.length >= 7 && cleanToken.length >= 6) {
      if (cleanTarget.startsWith(cleanToken) && /^0+$/.test(cleanTarget.slice(cleanToken.length))) {
        return true;
      }
    }
    if (cleanToken.length >= 7 && cleanTarget.length >= 6) {
      if (cleanToken.startsWith(cleanTarget) && /^0+$/.test(cleanToken.slice(cleanTarget.length))) {
        return true;
      }
    }
  }

  if (cleanTarget.length <= 28) {
    const regex = getCompiledCodeRegex(cleanTarget);
    if (regex && regex.test(ctx.normalizedText)) {
      return true;
    }
  }

  return false;
}

const matchCodeInText = (text: string, code: string): boolean => {
  const ctx = prepareMatchContext(text);
  return matchPreparedCode(ctx, code);
};

function findMatchingInventoryItems(text: string, inventory: InventoryItem[], includeNames = false): InventoryItem[] {
  if (!inventory || inventory.length === 0 || !text) return [];
  const ctx = prepareMatchContext(text);
  const normPlain = normalizeLettersAndNumbers(text);
  return inventory.filter((item) => {
    if (matchPreparedCode(ctx, item.code)) return true;
    if (includeNames && item.name && item.name !== "بدون نام") {
      if (matchPreparedCode(ctx, item.name)) return true;
      const normName = normalizeLettersAndNumbers(item.name).trim();
      if (normName.length >= 4 && normPlain.includes(normName)) return true;
    }
    return false;
  });
}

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

  const primaryExists = fs.existsSync(DATA_FILE);
  try {
    if (primaryExists) {
      const stat = fs.statSync(DATA_FILE);
      if (!force && isLoaded && stat.mtimeMs === lastLoadedMtime) {
        return;
      }
      lastLoadedMtime = stat.mtimeMs;
    } else if (!force && isLoaded && lastLoadedMtime === 0 && !fs.existsSync(BACKUP_FILE)) {
      return;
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
            
            // Cache the config if it contains valid values
            if (state.config.token || state.config.adminId) {
              lastKnownValidConfig = {
                token: state.config.token || lastKnownValidConfig.token,
                adminId: state.config.adminId || lastKnownValidConfig.adminId,
                groupId: state.config.groupId || lastKnownValidConfig.groupId,
                customerMessage: state.config.customerMessage || lastKnownValidConfig.customerMessage,
                groupAccess: state.config.groupAccess || lastKnownValidConfig.groupAccess,
                botEnabled: typeof state.config.botEnabled === "boolean" ? state.config.botEnabled : lastKnownValidConfig.botEnabled,
                disableCustomerPm: typeof state.config.disableCustomerPm === "boolean" ? state.config.disableCustomerPm : lastKnownValidConfig.disableCustomerPm,
                proxyUrl: state.config.proxyUrl || lastKnownValidConfig.proxyUrl || process.env.PROXY_URL || "",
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
              try {
                lastLoadedMtime = fs.statSync(DATA_FILE).mtimeMs;
              } catch {}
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

  // 1. Try primary file if it exists
  if (primaryExists) {
    loadedSuccessfully = tryLoadFromFile(DATA_FILE);
  }

  // 2. If primary failed or is missing, try backup file only if backup exists
  const backupExists = DATA_FILE !== BACKUP_FILE && fs.existsSync(BACKUP_FILE);
  if (!loadedSuccessfully && backupExists) {
    if (primaryExists) {
      console.warn("[State Load] Primary state file load failed. Trying backup file...");
    }
    loadedSuccessfully = tryLoadFromFile(BACKUP_FILE);
  }

  // 3. If still not loaded, try distinct old/workspace fallback files that actually exist
  if (!loadedSuccessfully) {
    const fallbackFiles = Array.from(new Set([OLD_DATA_FILE, WORKSPACE_DATA_FILE]))
      .filter((p) => p && p !== DATA_FILE && p !== BACKUP_FILE && fs.existsSync(p));
    if (fallbackFiles.length > 0 && (primaryExists || backupExists)) {
      console.warn("[State Load] Backup state file load failed. Trying old/workspace fallback files...");
    }
    for (const fallbackPath of fallbackFiles) {
      if (tryLoadFromFile(fallbackPath)) {
        loadedSuccessfully = true;
        break;
      }
    }
  }

  // Fallback to .env variables if not set in state
  if (!state.config.adminId && process.env.ADMIN_ID) {
    state.config.adminId = process.env.ADMIN_ID;
  }
  if (!state.config.token && process.env.BOT_TOKEN) {
    state.config.token = process.env.BOT_TOKEN;
  }

  // Update last known valid config if we got them from .env fallbacks
  if (state.config.token || state.config.adminId) {
    lastKnownValidConfig.token = lastKnownValidConfig.token || state.config.token;
    lastKnownValidConfig.adminId = lastKnownValidConfig.adminId || state.config.adminId;
  }

  // Double guard: restore from memory cache if fields got wiped
  if (!state.config.token && lastKnownValidConfig.token) {
    state.config.token = lastKnownValidConfig.token;
  }
  if (!state.config.adminId && lastKnownValidConfig.adminId) {
    state.config.adminId = lastKnownValidConfig.adminId;
  }

  isLoaded = true;
}

// Initial load
loadState(true);

function saveState() {
  // Guard against saving an empty config if we previously had a valid one in memory
  if (!state.config.token && !state.config.adminId) {
    if (lastKnownValidConfig.token || lastKnownValidConfig.adminId) {
      console.warn("[State Save] Refusing to overwrite state with empty config. Restoring config from memory.");
      state.config = { ...state.config, ...lastKnownValidConfig };
    } else {
      console.warn("[State Save] Both token and adminId are empty, skipping save to avoid corrupting file.");
      return;
    }
  }

  // If one of them became empty but we had it in memory, restore it to be completely safe
  if (!state.config.token && lastKnownValidConfig.token) {
    state.config.token = lastKnownValidConfig.token;
  }
  if (!state.config.adminId && lastKnownValidConfig.adminId) {
    state.config.adminId = lastKnownValidConfig.adminId;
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

  } catch (e) {
    console.error("[State Save] Failed to save state atomically:", e);
    // Fallback to direct write if renameSync fails
    try {
      fs.writeFileSync(DATA_FILE, JSON.stringify(state, null, 2), "utf-8");
    } catch (err) {
      console.error("[State Save] Direct write fallback also failed:", err);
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

  // 3. Config restore (safely preserving sensitive token/adminId/userbot credentials if backup didn't specify them)
  if (backupData.config && typeof backupData.config === 'object') {
    const prevAdminId = state.config?.adminId || "";
    const prevToken = state.config?.token || "";
    const prevUserbotSession = state.config?.userbotSession || "";
    const prevUserbotApiId = state.config?.userbotApiId;
    const prevUserbotApiHash = state.config?.userbotApiHash;

    const safeConfig: any = { ...backupData.config };
    if (!String(safeConfig.token || "").trim()) {
      delete safeConfig.token;
      if (prevToken) safeConfig.token = prevToken;
    }
    if (!String(safeConfig.adminId || "").trim()) {
      delete safeConfig.adminId;
      if (prevAdminId) safeConfig.adminId = prevAdminId;
    }
    if (!String(safeConfig.userbotSession || "").trim()) {
      delete safeConfig.userbotSession;
      delete safeConfig.userbotApiId;
      delete safeConfig.userbotApiHash;
      if (prevUserbotSession) {
        safeConfig.userbotSession = prevUserbotSession;
        safeConfig.userbotApiId = prevUserbotApiId;
        safeConfig.userbotApiHash = prevUserbotApiHash;
      }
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
      // Small delay only between tasks that actually send Telegram messages to avoid 429 rate limits
      if (groupMessageQueue.length > 0) {
        await new Promise(resolve => setTimeout(resolve, 200));
      }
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
let startUserbotPromise: Promise<boolean> | null = null;
const userbotChatCache = new Map<string, { chat: any; cachedAt: number }>();
const userbotSenderCache = new Map<string, { sender: any; cachedAt: number }>();
const CACHE_TTL_MS = 10 * 60 * 1000;

function isUserbotAuthRevokedError(err: any): boolean {
  const combined = `${err?.errorMessage || ""} ${err?.message || ""} ${String(err || "")}`.toUpperCase();
  return (
    combined.includes("AUTH_KEY_UNREGISTERED") ||
    combined.includes("AUTH_KEY_INVALID") ||
    combined.includes("SESSION_REVOKED") ||
    combined.includes("SESSION_EXPIRED") ||
    combined.includes("USER_DEACTIVATED") ||
    combined.includes("UNAUTHORIZED")
  );
}

function isUserbotAuthDuplicatedError(err: any): boolean {
  const combined = `${err?.errorMessage || ""} ${err?.message || ""} ${String(err || "")}`.toUpperCase();
  return combined.includes("AUTH_KEY_DUPLICATED");
}

async function destroyTelegramClientSafely(client: TelegramClient | null | undefined) {
  if (!client) return;
  try {
    await Promise.race([
      client.destroy(),
      new Promise(resolve => setTimeout(resolve, 2500))
    ]);
  } catch {
    try {
      await client.disconnect();
    } catch {}
  }
}

async function connectGramJsClientWithFallback(
  sessionString: string,
  apiId: number,
  apiHash: string,
  opts: {
    proxyConfig?: ReturnType<typeof getGramJsProxyConfig>;
    forAuth?: boolean;
    preferredObfuscated?: boolean;
  } = {}
): Promise<{ client: TelegramClient; useObfuscated: boolean }> {
  const { proxyConfig, forAuth = false, preferredObfuscated = true } = opts;
  const transports: Array<{ useObfuscated: boolean; label: string }> = preferredObfuscated
    ? [
        { useObfuscated: true, label: "TCPObfuscated" },
        { useObfuscated: false, label: "TCPFull" },
      ]
    : [
        { useObfuscated: false, label: "TCPFull" },
        { useObfuscated: true, label: "TCPObfuscated" },
      ];

  let lastError: any = null;

  for (const transport of transports) {
    const client = new TelegramClient(
      new StringSession(sessionString),
      apiId,
      apiHash,
      {
        connection: transport.useObfuscated ? ConnectionTCPObfuscated : ConnectionTCPFull,
        connectionRetries: forAuth ? 2 : 4,
        retryDelay: forAuth ? 400 : 1000,
        timeout: forAuth ? 8 : 12,
        floodSleepThreshold: forAuth ? 0 : 10,
        autoReconnect: !forAuth,
        deviceModel: "Desktop",
        systemVersion: "Windows 10",
        appVersion: "4.16.6",
        langCode: "en",
        systemLangCode: "en",
        ...(proxyConfig ? { proxy: proxyConfig } : {})
      }
    );

    try {
      const connectTimeoutMs = forAuth ? 11000 : 15000;
      const connectedOk = await Promise.race([
        client.connect(),
        new Promise<boolean>((_, reject) =>
          setTimeout(() => reject(new Error(`مهلت زمانی اتصال به سرور تلگرام (${Math.round(connectTimeoutMs / 1000)} ثانیه) به پایان رسید.`)), connectTimeoutMs)
        )
      ]);

      if (connectedOk && client.connected) {
        return { client, useObfuscated: transport.useObfuscated };
      }

      lastError = new Error(`اتصال از طریق ${transport.label} برقرار نشد.`);
    } catch (err: any) {
      lastError = err;
      console.warn(`[Userbot] ${transport.label} connect attempt failed:`, err?.message || err);
    }

    await destroyTelegramClientSafely(client);
  }

  throw lastError || new Error("امکان اتصال به سرور تلگرام برقرار نشد. در صورت استفاده از پروکسی آدرس پروکسی را بررسی کنید یا اتصال مستقیم را امتحان کنید.");
}

async function invalidateDeadUserbotSession(reason: string) {
  console.warn(`⚠️ Userbot session is invalid/logged out (${reason}). Clearing session so re-login is available.`);
  await stopUserbot();
  userbotChatCache.clear();
  userbotSenderCache.clear();
  cachedDialogsResult = null;
  if (state.config) {
    state.config.userbotSession = undefined;
    state.config.userbotEnabled = false;
  }
  saveState();
}

async function stopUserbot() {
  if (userbotClient) {
    const clientToStop = userbotClient;
    userbotClient = null;
    await destroyTelegramClientSafely(clientToStop);
  }
}

async function startUserbot(): Promise<boolean> {
  if (startUserbotPromise) {
    return startUserbotPromise;
  }
  startUserbotPromise = (async () => {
    await stopUserbot();

    if (!state.config.userbotSession || !state.config.userbotApiId || !state.config.userbotApiHash) {
      return false;
    }

    if (state.config.userbotEnabled === false) {
      return false;
    }

    let client: TelegramClient | null = null;
    try {
      const proxyConfig = getGramJsProxyConfig(state.config.proxyUrl);
      const connectedResult = await connectGramJsClientWithFallback(
        state.config.userbotSession,
        Number(state.config.userbotApiId),
        state.config.userbotApiHash,
        { proxyConfig, forAuth: false, preferredObfuscated: true }
      );
      client = connectedResult.client;

      // Verify that the saved session (e.g. from backup or previous run) is still authorized by Telegram
      let me: any = null;
      try {
        me = await client.getMe();
      } catch (authErr: any) {
        if (isUserbotAuthDuplicatedError(authErr)) {
          console.warn("⚠️ Userbot transient AUTH_KEY_DUPLICATED during startup; keeping saved session and retrying on next supervisor cycle.");
          await destroyTelegramClientSafely(client);
          return false;
        }
        if (isUserbotAuthRevokedError(authErr)) {
          await destroyTelegramClientSafely(client);
          await invalidateDeadUserbotSession(authErr?.errorMessage || authErr?.message || "AUTH_REVOKED");
          return false;
        }
        console.warn("Userbot getMe check failed transiently:", authErr);
      }
      if (!me) {
        const isAuth = await client.isUserAuthorized().catch(() => null);
        if (isAuth === false) {
          await destroyTelegramClientSafely(client);
          await invalidateDeadUserbotSession("NOT_AUTHORIZED");
          return false;
        }
      }

      userbotClient = client;

      client.addEventHandler(async (event: any) => {
        try {
          const message = event.message;
          if (!message || !message.text) return;

          // Skip userbot functions if userbot is disabled
          if (state.config.userbotEnabled === false) return;

          // CRITICAL: Never scan private chats (DMs, Saved Messages, or bot chats like Dastyarbot) or outgoing self messages
          if (event.isPrivate) return;
          if (message.out) return;

          // Skip bot's own notification templates to prevent feedback loops
          if (
            message.text.includes("اطلاع‌رسانی ویژه: پیام از شخص تحت پایش") ||
            message.text.includes("ثبت درخواست خرید جدید") ||
            message.text.includes("ربات در گروه جدیدی") ||
            message.text.includes("مدیر گرامی، برای مدیریت از دکمه‌های شیشه‌ای")
          ) {
            return;
          }

          // Fast pre-check: if there are no enabled user rules AND this isn't a purchase request, skip all RPCs
          const hasEnabledRules = (state.config.userRules || []).some(r => r.enabled);
          const looksLikePurchase = isPurchaseRequest(message.text);
          if (!hasEnabledRules && !looksLikePurchase) {
            return;
          }

          // 1. Get chat details (cached by chatId to avoid hammering MTProto getChat)
          const rawChatId = message.chatId ? String(message.chatId) : "";
          let chat: any = null;
          if (rawChatId) {
            const cached = userbotChatCache.get(rawChatId);
            if (cached && (Date.now() - cached.cachedAt < CACHE_TTL_MS)) {
              chat = cached.chat;
            }
          }
          if (!chat) {
            try {
              chat = await message.getChat();
              if (chat && rawChatId) {
                if (userbotChatCache.size > 1000) userbotChatCache.clear();
                userbotChatCache.set(rawChatId, { chat, cachedAt: Date.now() });
              }
            } catch (e) {
              console.warn("getChat failed inside Userbot event handler, using peer details", e);
            }
          }

          // Double-check chat is not a private User chat
          if (chat?.className === "User" || (!event.isGroup && !event.isChannel && chat?.className !== "Chat" && chat?.className !== "Channel")) {
            return;
          }

          const chatIdObject = message.chatId || (chat ? chat.id : null);
          if (!chatIdObject) return;

          const chatId = String(chatIdObject);
          const chatTitle = chat ? (chat.title || "گروه") : "گروه تحت پایش سلف";
          const chatUsername = chat?.username ? String(chat.username) : "";

          // Skip if chat title indicates deleted, deactivated, or inactive group
          const lowerTitle = (chatTitle || "").toLowerCase();
          if (
            lowerTitle.includes("deleted account") || 
            lowerTitle.includes("deactivated") || 
            lowerTitle.includes("حذف شده") || 
            lowerTitle.includes("حذفی")
          ) {
            return; // Skip deleted/inactive groups
          }

          // Check if targeted to specific userbot groups (Watchlist)
          if (state.config.userbotGroups && state.config.userbotGroups.trim() !== "") {
            const watched = state.config.userbotGroups.split(",")
              .map(x => x.trim().toLowerCase())
              .filter(Boolean);
            if (watched.length > 0) {
              const normalizeId = (id: string) => id.trim().toLowerCase().replace(/^-100/, "").replace(/^-/, "");
              const normChatId = normalizeId(chatId);
              
              const cleanStringForMatch = (s: string) => {
                const normalized = normalizePersianArabicNumbers(s).toLowerCase();
                return normalized.replace(/[^a-zA-Z0-9\u0600-\u06FF]/g, "");
              };
              const normChatTitle = cleanStringForMatch(chatTitle || "");

              const isMatch = watched.some(w => {
                const normW = normalizeId(w);
                if (normChatId === normW) return true;
                if (chatUsername) {
                  const cleanU = chatUsername.toLowerCase().replace(/^@/, "");
                  const cleanW = w.replace(/^@/, "");
                  if (cleanU === cleanW) return true;
                }
                const normWTitle = cleanStringForMatch(w);
                if (normWTitle && (normChatTitle.includes(normWTitle) || normWTitle.includes(normChatTitle))) {
                  return true;
                }
                return false;
              });

              if (!isMatch) return; // ignore unwatched chat
            }
          }

          // 2. Identify sender details (cached by senderId to prevent repeated getSender RPCs)
          const rawSenderId = message.senderId ? String(message.senderId) : "";
          let sender: any = null;
          if (rawSenderId) {
            const cachedS = userbotSenderCache.get(rawSenderId);
            if (cachedS && (Date.now() - cachedS.cachedAt < CACHE_TTL_MS)) {
              sender = cachedS.sender;
            }
          }
          if (!sender) {
            sender = await message.getSender().catch(() => null);
            if (sender && rawSenderId) {
              if (userbotSenderCache.size > 3000) userbotSenderCache.clear();
              userbotSenderCache.set(rawSenderId, { sender, cachedAt: Date.now() });
            }
          }
          if (sender?.bot) return; // Ignore messages sent by bots
          const senderId = sender ? String(sender.id) : rawSenderId;
          if (botMe?.id && senderId === String(botMe.id)) return;
          const senderFirstName = sender ? (sender.firstName || "") : "";
          const senderLastName = sender ? (sender.lastName || "") : "";
          const senderFullName = (senderFirstName + " " + senderLastName).trim();
          const senderUsername = sender ? (sender.username || "") : "";

          // 3. Check specific person rules (قوانین افراد خاص: VIP اطلاع‌رسانی اجباری یا بلاک‌لیست)
          const matchedUserRule = findMatchingUserRule(senderId, senderUsername, state.config.userRules);

          if (matchedUserRule) {
            // Rule Action A: NEVER_NOTIFY (نادیده گرفتن کامل پیام این شخص حتی در صورت وجود کالا)
            if (matchedUserRule.action === "NEVER_NOTIFY") {
              console.log(`[Userbot] Muted/Ignored message from ${senderId} (@${senderUsername}) per rule: ${matchedUserRule.name || matchedUserRule.target}`);
              return; // Completely drop this message
            }

            // Rule Action B: ALWAYS_NOTIFY (اطلاع‌رسانی تحت هر شرایطی - حتی اگر کالا در لیست انبار نباشد)
            if (matchedUserRule.action === "ALWAYS_NOTIFY") {
              console.log(`[Userbot] ALWAYS_NOTIFY triggered for ${senderId} (@${senderUsername}) per rule: ${matchedUserRule.name || matchedUserRule.target}`);
              
              const matchedItems = findMatchingInventoryItems(message.text, state.inventory, false);

              let vipNotifyMsg = `🌟 <b>اطلاع‌رسانی ویژه: پیام از شخص تحت پایش اختصاصی (VIP)</b>\n\n`;
              if (matchedUserRule.name) {
                vipNotifyMsg += `🏷️ <b>عنوان قانون:</b> ${escapeHtml(matchedUserRule.name)}\n`;
              }
            vipNotifyMsg += `👥 <b>گروه:</b> ${escapeHtml(chatTitle)}\n`;
            vipNotifyMsg += `🆔 <b>آیدی گروه:</b> <code>\u200E${escapeHtml(chatId)}</code>\n\n`;

            vipNotifyMsg += `👤 <b>مشخصات فرستنده:</b>\n`;
            vipNotifyMsg += `🔹 <b>نام:</b> <a href="tg://user?id=${senderId}">${escapeHtml(senderFullName || "ناشناس")}</a>\n`;
            vipNotifyMsg += `🔹 <b>نام کاربری:</b> ${senderUsername ? `<a href="https://t.me/${escapeHtml(senderUsername)}">@${escapeHtml(senderUsername)}</a>` : "ندارد"}\n`;
            vipNotifyMsg += `🆔 <b>آیدی عددی:</b> <code>\u200E${escapeHtml(senderId)}</code>\n\n`;

            if (matchedItems.length > 0) {
              vipNotifyMsg += `📦 <b>کالاهای تطبیق‌یافته در انبار:</b>\n\n`;
              for (const item of matchedItems) {
                if (!state.customers) state.customers = [];
                state.customers.push({
                  userId: senderId,
                  username: senderUsername || "بدون‌نام",
                  chatId: chatId,
                  chatTitle: chatTitle,
                  itemCode: String(item.code),
                  itemName: String(item.name),
                  date: new Date().toISOString()
                });

                vipNotifyMsg += `✅ <b>کد محصول:</b> <code>\u200E${escapeHtml(item.code)}</code>\n`;
                vipNotifyMsg += `🔸 <b>نام محصول:</b> ${escapeHtml(item.name)}\n`;
                vipNotifyMsg += `🔢 <b>موجودی در انبار:</b> <b>${escapeHtml(String(item.stock))}</b>\n\n`;
              }
            } else {
              vipNotifyMsg += `ℹ️ <i>کدهای این پیام در انبار نبود، اما طبق قانون شخص ویژه (VIP) برای شما ارسال شد.</i>\n\n`;
            }

            vipNotifyMsg += `📝 <b>متن کامل پیام فرستنده:</b>\n« ${escapeHtml(message.text)} »`;
            saveState();

            const targetAdminId = getPrimaryAdminId();
            let notifiedAdminByBot = false;
            if (bot && targetAdminId) {
              try {
                await bot.telegram.sendMessage(targetAdminId, vipNotifyMsg, { parse_mode: 'HTML', link_preview_options: { is_disabled: true } });
                notifiedAdminByBot = true;
              } catch (notifyErr) {
                console.error("Failed to notify admin via main Bot:", notifyErr);
              }
            }

            // Fallback: Notify admin directly via Userbot PV
            if (!notifiedAdminByBot && targetAdminId && userbotClient) {
              try {
                const target = (botMe && botMe.username) ? botMe.username : targetAdminId;
                await userbotClient.sendMessage(target, {
                  message: vipNotifyMsg,
                  parseMode: 'html'
                });
              } catch (uErr) {
                console.error("Failed to notify admin via Userbot client:", uErr);
              }
            }

            // Forward original message to admin for full context (if not explicitly disabled in rule)
            if (matchedUserRule.forwardMessage !== false && targetAdminId && userbotClient) {
              try {
                const forwardTarget = (botMe && botMe.username) ? botMe.username : targetAdminId;
                await userbotClient.forwardMessages(forwardTarget, {
                  messages: [message.id],
                  fromPeer: chatIdObject
                });
              } catch (forwardErr) {
                console.error("Failed userbot message forwarding to admin:", forwardErr);
              }
            }

            return; // Finished handling VIP rule!
          }
        }

        // 4. Standard Message Processing (Check purchase intent and inventory items)
        if (!looksLikePurchase) return;

        const matchedItems = findMatchingInventoryItems(message.text, state.inventory, false);
        if (matchedItems.length === 0) return;

        const foundItems = matchedItems;

        if (foundItems.length > 0) {
          let adminNotifyMsg = `📥 <b>ثبت درخواست خرید جدید از طریق ربات کاربر (سلف)</b>\n\n`;
          adminNotifyMsg += `👥 <b>گروه:</b> ${escapeHtml(chatTitle)}\n`;
          adminNotifyMsg += `🆔 <b>آیدی گروه:</b> <code>\u200E${escapeHtml(chatId)}</code>\n\n`;

          adminNotifyMsg += `👤 <b>مشخصات خریدار:</b>\n`;
          adminNotifyMsg += `🔹 <b>نام:</b> <a href="tg://user?id=${senderId}">${escapeHtml((senderFirstName + " " + senderLastName).trim() || "ناشناس")}</a>\n`;
          adminNotifyMsg += `🔹 <b>نام کاربری:</b> ${senderUsername ? `<a href="https://t.me/${escapeHtml(senderUsername)}">@${escapeHtml(senderUsername)}</a>` : "ندارد"}\n`;
          adminNotifyMsg += `🆔 <b>آیدی عددی:</b> <code>\u200E${escapeHtml(senderId)}</code>\n\n`;
          adminNotifyMsg += `📦 <b>کالاهای اسکن‌شده:</b>\n\n`;

          let hasAvailable = false;
          for (const item of foundItems) {
            if (Number(item.stock) > 0) {
              hasAvailable = true;

              if (!state.customers) state.customers = [];
              state.customers.push({
                 userId: senderId,
                 username: senderUsername || "بدون‌نام",
                 chatId: chatId,
                 chatTitle: chatTitle,
                 itemCode: String(item.code),
                 itemName: String(item.name),
                 date: new Date().toISOString()
              });

              adminNotifyMsg += `✅ <b>کد محصول:</b> <code>\u200E${escapeHtml(item.code)}</code>\n`;
              adminNotifyMsg += `🔸 <b>نام محصول:</b> ${escapeHtml(item.name)}\n`;
              adminNotifyMsg += `🔢 <b>موجودی در انبار:</b> <b>${escapeHtml(String(item.stock))}</b>\n\n`;

              // Send private alert template to customer
              if (state.config.disableCustomerPm !== true && senderId) {
                let pmText = state.config.customerMessage && state.config.customerMessage.trim() !== ""
                  ? state.config.customerMessage
                  : `سلام دوست گرامی، درخواست شما برای خرید کالای «<b>{name}</b>» با کد «<b>{code}</b>» با موفقیت ثبت شد.\nمدیریت ربات به زودی برای هماهنگی‌های لازم با شما ارتباط می‌گیرد.🌸`;
                pmText = pmText.replace(/{code}/g, item.code).replace(/{name}/g, item.name);

                let customerNotifiedByBot = false;
                if (bot) {
                  try {
                    await bot.telegram.sendMessage(senderId, pmText, { parse_mode: 'HTML' });
                    customerNotifiedByBot = true;
                  } catch (e) {
                    console.warn(`Main bot failed to PM client ${senderId}. Trying via Userbot...`, e);
                  }
                }

                if (!customerNotifiedByBot && userbotClient) {
                  try {
                    await userbotClient.sendMessage(senderId, { message: pmText, parseMode: 'html' });
                  } catch (ue) {
                    console.error("Userbot failed to PM client:", ue);
                  }
                }
              }
            }
          }

          if (hasAvailable) {
            saveState();
            adminNotifyMsg += `📝 <b>متن پیام خریدار:</b>\n« ${escapeHtml(message.text)} »`;

            const targetAdminId = getPrimaryAdminId();
            let notifiedAdminByBot = false;
            if (bot && targetAdminId) {
              try {
                await bot.telegram.sendMessage(targetAdminId, adminNotifyMsg, { parse_mode: 'HTML', link_preview_options: { is_disabled: true } });
                notifiedAdminByBot = true;
              } catch (notifyErr) {
                console.error("Failed to notify admin via main Bot:", notifyErr);
              }
            }

            // Fallback: Notify admin directly via Userbot PV!
            if (!notifiedAdminByBot && targetAdminId && userbotClient) {
              try {
                const target = (botMe && botMe.username) ? botMe.username : targetAdminId;
                await userbotClient.sendMessage(target, {
                  message: adminNotifyMsg,
                  parseMode: 'html'
                });
              } catch (uErr) {
                console.error("Failed to notify admin via Userbot client:", uErr);
              }
            }

            // Forward the original post to admin for context
            if (targetAdminId && userbotClient) {
              try {
                const forwardTarget = (botMe && botMe.username) ? botMe.username : targetAdminId;
                await userbotClient.forwardMessages(forwardTarget, {
                  messages: [message.id],
                  fromPeer: chatIdObject
                });
              } catch (forwardErr) {
                console.error("Failed userbot message forwarding to admin:", forwardErr);
              }
            }
          }
        }
      } catch (evtErr) {
        console.error("Error inside Userbot message handler", evtErr);
      }
    }, new NewMessage({}));

    console.log("🚀 Userbot successfully connected and listening to target groups.");
    return true;
  } catch (err) {
    console.error("Failed to start Userbot client", err);
    if (client && client !== userbotClient) {
      await destroyTelegramClientSafely(client);
    }
    return false;
  } finally {
    startUserbotPromise = null;
  }
  })();
  return startUserbotPromise;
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

  let text = `📦 *لیست کالاهای موجود* (صفحه ${safePage + 1} از ${totalPages})\n\n`;
  const buttons: any[][] = [];

  items.forEach((item) => {
    text += `🔹 *کد:* \`${item.code}\`\n`;
    text += `📝 *نام:* ${item.name}\n`;
    text += `📦 *موجودی:* ${item.stock}\n\n`;
    
    // Add inline buttons for this item with style fields (Telegram Bot API 9.4+)
    buttons.push([
      { text: `🗑️ حذف ${item.code}`, callback_data: `inv_del_${item.code}`, style: 'danger' },
      { text: `✏️ ویرایش ${item.code}`, callback_data: `inv_edit_${item.code}`, style: 'primary' },
      { text: `➕ موجودی ${item.code}`, callback_data: `inv_addstock_${item.code}`, style: 'success' }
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
    parse_mode: 'Markdown',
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

let botLaunchPromise: Promise<void> | null = null;
let startBotPromise: Promise<boolean> | null = null;
let isStoppingBot = false;

async function stopBotCleanly(reason = "restart") {
  const prevBot = bot;
  const prevLaunch = botLaunchPromise;
  if (!prevBot) return;
  isStoppingBot = true;
  bot = null;
  try {
    prevBot.stop(reason);
  } catch {}
  if (prevLaunch) {
    await Promise.race([
      prevLaunch.catch(() => {}),
      new Promise(resolve => setTimeout(resolve, 1500))
    ]);
  }
  botLaunchPromise = null;
  isStoppingBot = false;
}

async function startBot(): Promise<boolean> {
  if (startBotPromise) {
    return startBotPromise;
  }
  startBotPromise = (async () => {
    await stopBotCleanly('restart');

    if (!state.config.token || !state.config.adminId) {
      state.isRunning = false;
      saveState();
      return false;
    }

    try {
      const agent = getTelegrafProxyAgent(state.config.proxyUrl);
      const newBot = new Telegraf(state.config.token, agent ? { telegram: { agent } } : undefined);
      bot = newBot;

      // Middleware to hot-reload state on every bot request to stay synced across processes
      newBot.use(async (ctx: any, next: any) => {
        loadState();
        return await next();
      });

      // Retrieve bot details quickly; configure commands asynchronously so polling is never delayed
      try {
        botMe = await newBot.telegram.getMe();
        const adminCommands = [
          { command: 'start', description: '🏠 شروع و پنل مدیریت' },
          { command: 'settings', description: '⚙️ تنظیمات ربات' },
          { command: 'rules', description: '👥 اشخاص و قوانین مانیتورینگ' },
          { command: 'backup', description: '💾 پشتیبان‌گیری و بازگردانی' },
          { command: 'add', description: '➕ افزودن دستی کالا' },
          { command: 'delete', description: '🗑️ حذف دستی کالا' },
          { command: 'setmsg', description: '📝 تغییر پیام خریدار' },
          { command: 'help', description: '💡 راهنمای کامل' }
        ];
        newBot.telegram.setMyCommands([]).then(() => {
          return newBot.telegram.setMyCommands(adminCommands, { scope: { type: 'all_private_chats' } });
        }).catch((cmdErr) => {
          console.warn("Background setMyCommands warning:", cmdErr);
        });
        console.log(`Bot @${botMe.username} is connected.`);
      } catch (cmdErr) {
        console.error("Failed to get bot details", cmdErr);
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
        const code = ctx.match[1];
        const querySanitized = sanitizeCode(code);
        const existingItems = state.inventory.filter(item => {
          return item.code === code || sanitizeCode(item.code) === querySanitized || sanitizeCode(item.name) === querySanitized;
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
        const code = ctx.match[1];
        adminSessions[ctx.from.id] = { step: 'awaiting_product_name', data: { code: code } };
        await ctx.answerCbQuery();
        ctx.reply(`✍️ ویرایش کالای ${code}\n\nلطفاً **نام جدید کالا** را وارد کنید:`, {
          parse_mode: 'Markdown',
          reply_markup: { inline_keyboard: [[{ text: "❌ انصراف", callback_data: "cancel_add_product", style: "danger" }]] }
        });
      }
    });

    bot.action(/^inv_addstock_(.+)$/, async (ctx: any) => {
      if (isAdmin(ctx)) {
        const code = ctx.match[1];
        adminSessions[ctx.from.id] = { step: 'awaiting_add_stock', data: { code: code } };
        await ctx.answerCbQuery();
        ctx.reply(`➕ تغییر موجودی کالای ${code}\n\nلطفاً **تعداد موجودی جدید** را به صورت عدد وارد کنید:`, {
          parse_mode: 'Markdown',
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
        const stockStr = parts[2] ? parts[2].trim() : "1";
        const stock = isNaN(Number(stockStr)) ? 1 : Number(stockStr);

        if (!state.inventory) state.inventory = [];
        const existingIdx = state.inventory.findIndex(item => sanitizeCode(item.code) === sanitizeCode(code));

        if (existingIdx !== -1) {
          state.inventory[existingIdx] = { code, name, stock };
          ctx.reply(`✅ کالا با موفقیت ویرایش شد:\nکد: \`${code}\`\nنام: ${name}\nموجودی جدید: ${stock}`);
        } else {
          state.inventory.push({ code, name, stock });
          ctx.reply(`✅ کالا با موفقیت افزوده شد:\nکد: \`${code}\`\nنام: ${name}\nموجودی: ${stock}`);
        }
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
      const senderId = String(ctx.from.id);
      const adminId = state.config.adminId;

      if (ctx.chat.type === "private") {
        ctx.reply(`🆔 آیدی عددی شما: \`${ctx.from.id}\``, { parse_mode: 'Markdown' });
        return;
      }

      // In group/supergroup: Only answer if sender is the bot admin to prevent regular members access
      if (adminId && senderId === adminId) {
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

        // Inform admin about newly joined group ID securely in PV
        const primaryAdminId = getPrimaryAdminId();
        if (primaryAdminId) {
          try {
            await bot.telegram.sendMessage(primaryAdminId, 
              `🔔 *ربات به گروه جدیدی اضافه شد!*\n\n` +
              `👥 نام گروه: *${grpTitle}*\n` +
              `🆔 آیدی عددی گروه (Group ID): \`\u200E${grpId}\` ${grpUsername ? `\n🔗 یوزرنیم گروه: @${grpUsername}` : ""}\n\n` +
              `💡 برای اسکن کالاها فقط در این گروه خاص، می‌توانید این آیدی عددی را کپی کرده و در بخش تنظیمات پنل مدیریت ذخیره کنید تا فعال شود.`,
              { parse_mode: 'Markdown' }
            );
          } catch (err) {
            console.error("Failed to notify admin on new_chat_members", err);
          }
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

            const restoringSenderId = String(ctx.from.id || "").trim();
            const result = restoreFromBackupData(parsedData);
            if (!result.success) {
              return ctx.reply("❌ خطا در بازگردانی فایل پشتیبان: " + (result.error || "فرمت فایل نامعتبر است."));
            }

            // Never lock out the admin who just restored this backup from inside Telegram
            if (restoringSenderId && !isAdmin(ctx)) {
              const existingAdmins = String(state.config?.adminId || "")
                .split(/[,;\s\n]+/)
                .map(s => s.trim())
                .filter(Boolean);
              if (!existingAdmins.includes(restoringSenderId)) {
                state.config.adminId = [restoringSenderId, ...existingAdmins].join(", ");
                saveState();
              }
            }

            // Re-validate any userbot session after backup restore so dead sessions auto-clear
            let userbotClearedNote = "";
            if (state.config?.userbotSession && state.config.userbotEnabled !== false) {
              const hadSession = !!state.config.userbotSession;
              const okUserbot = await startUserbot().catch(() => false);
              if (hadSession && !okUserbot && !state.config.userbotSession) {
                userbotClearedNote = "\n\n⚠️ نشست قبلی سلف‌بات در تلگرام منقضی یا خارج شده بود و به صورت خودکار پاک شد تا بتوانید از پنل وب مجدداً وارد شوید.";
              }
            }

            let successReport = `🎉 *پشتیبان با موفقیت بازگردانی (Restore) شد!*\n\n`;
            successReport += `📅 *تاریخ فایل نسخه پشتیبان:* \`\u200E${result.summary.backupTimestamp}\`\n`;
            successReport += `📦 *تعداد اقلام انبار بازیابی‌شده:* *${result.summary.inventoryCount} کالا*\n`;
            successReport += `👥 *تعداد قوانین اشخاص بازیابی‌شده:* *${result.summary.userRulesCount} شخص*\n`;
            successReport += `📋 *سوابق مشتریان بازیابی‌شده:* *${result.summary.customersCount} مورد*\n\n`;
            successReport += `✅ تمام تنظیمات، قوانین اشخاص و کالاهای انبار با موفقیت روی ربات و سرور اعمال گردید.${userbotClearedNote}`;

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
                  const numValue = Number(row[stockIdx]);
                  itemStock = isNaN(numValue) ? 0 : numValue;
                }

                const sanitizedInputCode = sanitizeCode(rawCode);
                const existingIdx = existingInventory.findIndex(item => sanitizeCode(item.code) === sanitizedInputCode);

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
              const existingIdx = state.inventory.findIndex(item => sanitizeCode(item.code) === sanitizeCode(code));

              if (existingIdx !== -1) {
                state.inventory[existingIdx] = { code, name, stock };
                ctx.reply(`✅ کالا با موفقیت ویرایش شد:\nکد: \`${code}\`\nنام: ${name}\nموجودی جدید: ${stock}`, { parse_mode: 'Markdown' });
              } else {
                state.inventory.push({ code, name, stock });
                ctx.reply(`✅ کالا با موفقیت افزوده شد:\nکد: \`${code}\`\nنام: ${name}\nموجودی: ${stock}`, { parse_mode: 'Markdown' });
              }
              saveState();
              delete adminSessions[ctx.from.id];
              return;
            } else if (session.step === 'awaiting_add_stock') {
              const stockToAdd = parseInt(normalizePersianArabicNumbers(text.trim()), 10);
              if (isNaN(stockToAdd)) {
                return ctx.reply("❌ لطفا تعداد موجودی جدید را به صورت عدد وارد کنید:");
              }
              const { code } = session.data;
              const existingIdx = state.inventory.findIndex(item => sanitizeCode(item.code) === sanitizeCode(code));
              if (existingIdx !== -1) {
                state.inventory[existingIdx].stock = stockToAdd;
                saveState();
                ctx.reply(`✅ موجودی کالا بروز شد.\nکد: \`${code}\`\nموجودی جدید: ${state.inventory[existingIdx].stock}`, { parse_mode: 'Markdown' });
              } else {
                ctx.reply("❌ کالا یافت نشد.");
              }
              delete adminSessions[ctx.from.id];
              return;
            } else if (session.step === 'awaiting_search_query') {
              const queryRaw = text.trim();
              const queryNormalized = normalizePersianArabicNumbers(queryRaw).toLowerCase();
              const querySanitized = sanitizeCode(queryRaw);

              const results = state.inventory.filter(item => {
                const codeRaw = String(item.code || "");
                const codeNormalized = normalizePersianArabicNumbers(codeRaw).toLowerCase();
                const codeSanitized = sanitizeCode(codeRaw);

                const nameRaw = String(item.name || "");
                const nameNormalized = normalizePersianArabicNumbers(nameRaw).toLowerCase();

                return codeNormalized.includes(queryNormalized) || 
                       nameNormalized.includes(queryNormalized) || 
                       (querySanitized && codeSanitized.includes(querySanitized));
              }).slice(0, 20);

              if (results.length === 0) {
                ctx.reply(`❌ کالایی با مشخصات "${queryRaw}" یافت نشد.`);
              } else {
                let replyText = `🔎 نتایج جستجو برای "${queryRaw}":\n\n`;
                const buttons: any[][] = [];
                results.forEach(item => {
                  replyText += `🔹 *کد:* \`${item.code}\`\n📝 *نام:* ${item.name}\n📦 *موجودی:* ${item.stock}\n\n`;
                  buttons.push([
                    { text: `🗑️ حذف ${item.code}`, callback_data: `inv_del_${item.code}`, style: 'danger' },
                    { text: `✏️ ویرایش ${item.code}`, callback_data: `inv_edit_${item.code}`, style: 'primary' },
                    { text: `➕ موجودی ${item.code}`, callback_data: `inv_addstock_${item.code}`, style: 'success' }
                  ]);
                });
                ctx.reply(replyText, {
                  parse_mode: 'Markdown',
                  reply_markup: { inline_keyboard: buttons }
                });
              }
              delete adminSessions[ctx.from.id];
              return;
            } else if (session.step === 'awaiting_delete_search') {
              const queryRaw = text.trim();
              const queryNormalized = normalizePersianArabicNumbers(queryRaw).toLowerCase();
              const querySanitized = sanitizeCode(queryRaw);

              const results = state.inventory.filter(item => {
                const codeRaw = String(item.code || "");
                const codeNormalized = normalizePersianArabicNumbers(codeRaw).toLowerCase();
                const codeSanitized = sanitizeCode(codeRaw);

                const nameRaw = String(item.name || "");
                const nameNormalized = normalizePersianArabicNumbers(nameRaw).toLowerCase();

                return codeNormalized.includes(queryNormalized) || 
                       nameNormalized.includes(queryNormalized) || 
                       (querySanitized && codeSanitized.includes(querySanitized));
              }).slice(0, 20);

              if (results.length === 0) {
                ctx.reply(`❌ کالایی با مشخصات "${queryRaw}" برای حذف یافت نشد.`);
              } else {
                let replyText = `🗑️ نتایج یافت‌شده برای حذف کالا "${queryRaw}":\n\n`;
                const buttons: any[][] = [];
                results.forEach(item => {
                   replyText += `🔹 *کد:* \`${item.code}\`\n📝 *نام:* ${item.name}\n📦 *موجودی:* ${item.stock}\n\n`;
                   buttons.push([
                     { text: `🗑️ حذف قطعی ${item.code}`, callback_data: `inv_del_${item.code}`, style: 'danger' }
                   ]);
                });
                ctx.reply(replyText, {
                  parse_mode: 'Markdown',
                  reply_markup: { inline_keyboard: buttons }
                });
              }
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

          // Silently ignore forwarded messages in private chat (e.g., messages forwarded by the userbot to the bot)
          const isForwardedMsg = Boolean(
            ctx.message?.forward_origin ||
            ctx.message?.forward_date ||
            ctx.message?.forward_from ||
            ctx.message?.forward_from_chat ||
            ctx.message?.forward_sender_name
          );
          if (isForwardedMsg) {
            return;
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

      // Automatically register group for auto-discovery (non-blocking)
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

          const primaryAdminId = getPrimaryAdminId();
          if (primaryAdminId) {
            enqueueGroupMessageTask(async () => {
              try {
                await bot?.telegram.sendMessage(primaryAdminId, 
                  `🔔 *ربات در گروه جدیدی فعالیت خود را آغاز کرد!*\n\n` +
                  `👥 نام گروه: *${grpTitle}*\n` +
                  `🆔 آیدی عددی گروه (Group ID): \`\u200E${grpId}\` ${grpUsername ? `\n🔗 یوزرنیم گروه: @${grpUsername}` : ""}\n\n` +
                  `💡 برای محدود کردن اسکن کالاها به همین گروه، می‌توانید هم‌اکنون این آیدی را در تنظیمات پنل کپی و ذخیره کنید.`,
                  { parse_mode: 'Markdown' }
                );
              } catch (err) {
                console.error("Failed to notify admin on group text detection", err);
              }
            });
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

          let vipNotifyMsg = `🌟 <b>اطلاع‌رسانی ویژه: پیام از شخص تحت پایش اختصاصی (VIP)</b>\n\n`;
          if (matchedUserRule.name) {
            vipNotifyMsg += `🏷️ <b>عنوان قانون:</b> ${escapeHtml(matchedUserRule.name)}\n`;
          }
          vipNotifyMsg += `👥 <b>گروه:</b> ${escapeHtml(ctx.chat.title || "بدون نام")}\n`;
          vipNotifyMsg += `🆔 <b>آیدی گروه:</b> <code>\u200E${escapeHtml(String(ctx.chat.id))}</code>\n\n`;
          vipNotifyMsg += `👤 <b>مشخصات فرستنده:</b>\n`;
          vipNotifyMsg += `🔹 <b>نام:</b> <a href="tg://user?id=${senderId}">${escapeHtml(senderFullName || "ناشناس")}</a>\n`;
          vipNotifyMsg += `🔹 <b>نام کاربری:</b> ${senderUsername ? `<a href="https://t.me/${escapeHtml(senderUsername)}">@${escapeHtml(senderUsername)}</a>` : "ندارد"}\n`;
          vipNotifyMsg += `🆔 <b>آیدی عددی:</b> <code>\u200E${escapeHtml(senderId)}</code>\n\n`;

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
              vipNotifyMsg += `✅ <b>کد:</b> <code>\u200E${escapeHtml(item.code)}</code> | <b>نام:</b> ${escapeHtml(item.name)} | <b>موجودی:</b> <b>${escapeHtml(String(item.stock))}</b>\n`;
            }
          } else {
            vipNotifyMsg += `ℹ️ <i>کدهای این پیام در انبار نبود، اما طبق قانون شخص ویژه (VIP) برای شما ارسال شد.</i>\n\n`;
          }

          vipNotifyMsg += `\n📝 <b>متن کامل پیام فرستنده:</b>\n« ${escapeHtml(text)} »`;
          saveState();

          const targetAdminId = getPrimaryAdminId();
          const chatIdForFwd = ctx.chat.id;
          const msgIdForFwd = ctx.message?.message_id;
          if (targetAdminId) {
            enqueueGroupMessageTask(async () => {
              try {
                await bot?.telegram.sendMessage(targetAdminId, vipNotifyMsg, { parse_mode: 'HTML', link_preview_options: { is_disabled: true } });
                if (matchedUserRule.forwardMessage !== false && msgIdForFwd) {
                  try {
                    await bot?.telegram.forwardMessage(targetAdminId, chatIdForFwd, msgIdForFwd);
                  } catch (fe) {
                    console.warn("Could not forward VIP message to admin", fe);
                  }
                }
              } catch (err) {
                console.error("Failed to notify admin via bot on VIP rule", err);
              }
            });
          }
          return;
        }
      }

      // Fast in-memory purchase intent and inventory check (no 300ms queue sleep on ignored messages!)
      if (!isPurchaseRequest(text)) {
        return;
      }

      const foundItems = findMatchingInventoryItems(text, state.inventory, true);
      if (foundItems.length === 0) {
        return;
      }

      const availableItems = foundItems.filter(item => Number(item.stock) > 0);
      if (availableItems.length === 0) {
        return;
      }

      let adminNotifyMsg = `📥 <b>ثبت درخواست خرید جدید در گروه!</b>\n\n`;
      adminNotifyMsg += `👥 <b>مشخصات گروه:</b> ${escapeHtml(ctx.chat.title || "بدون نام")}\n`;
      adminNotifyMsg += `🆔 <b>آیدی گروه:</b> <code>\u200E${escapeHtml(String(ctx.chat.id))}</code>\n\n`;
      adminNotifyMsg += `👤 <b>مشخصات خریدار:</b>\n`;
      adminNotifyMsg += `🔹 <b>نام:</b> <a href="tg://user?id=${ctx.from.id}">${escapeHtml(senderFullName || "ناشناس")}</a>\n`;
      adminNotifyMsg += `🔹 <b>نام کاربری:</b> ${senderUsername ? `<a href="https://t.me/${escapeHtml(senderUsername)}">@${escapeHtml(senderUsername)}</a>` : "ندارد"}\n`;
      adminNotifyMsg += `🆔 <b>آیدی عددی خریدار:</b> <code>\u200E${escapeHtml(senderId)}</code>\n\n`;
      adminNotifyMsg += `📦 <b>کالاهای اسکن‌شده:</b>\n\n`;

      const pmPayloads: Array<{ userId: number | string; text: string }> = [];
      for (const item of availableItems) {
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

        adminNotifyMsg += `✅ <b>کد محصول:</b> <code>\u200E${escapeHtml(item.code)}</code>\n`;
        adminNotifyMsg += `🔸 <b>نام محصول:</b> ${escapeHtml(item.name)}\n`;
        adminNotifyMsg += `🔢 <b>موجودی در انبار:</b> <b>${escapeHtml(String(item.stock))}</b>\n\n`;

        if (state.config.disableCustomerPm !== true) {
          let pmText = state.config.customerMessage && state.config.customerMessage.trim() !== ""
            ? state.config.customerMessage
            : `سلام دوست گرامی، درخواست شما برای خرید کالای «<b>{name}</b>» با کد «<b>{code}</b>» با موفقیت ثبت شد.\nمدیریت ربات به زودی برای هماهنگی‌های لازم با شما ارتباط می‌گیرد.🌸`;
          pmText = pmText.replace(/{code}/g, item.code).replace(/{name}/g, item.name);
          pmPayloads.push({ userId: ctx.from.id, text: pmText });
        }
      }

      saveState();
      adminNotifyMsg += `📝 <b>متن پیام خریدار:</b>\n« ${escapeHtml(text)} »\n\n`;

      const targetAdminId = getPrimaryAdminId();
      const chatIdForFwd = ctx.chat.id;
      const msgIdForFwd = ctx.message?.message_id;

      enqueueGroupMessageTask(async () => {
        for (const pm of pmPayloads) {
          try {
            await bot?.telegram.sendMessage(pm.userId, pm.text, { parse_mode: 'HTML' });
          } catch (pvError: any) {
            console.warn("Failed to send PM directly to user, completely silent in group per admin preference.", pvError);
          }
        }
        if (targetAdminId) {
          try {
            await bot?.telegram.sendMessage(targetAdminId, adminNotifyMsg, { parse_mode: 'HTML', link_preview_options: { is_disabled: true } });
            if (msgIdForFwd) {
              try {
                await bot?.telegram.forwardMessage(targetAdminId, chatIdForFwd, msgIdForFwd);
              } catch (fwdErr) {
                console.warn("Could not forward original message", fwdErr);
              }
            }
          } catch (err) {
            console.error("Failed to forward requesting message to admin", err);
          }
        }
      });
    });

    newBot.catch((err: any) => {
      if (isStoppingBot) return;
      console.error("Bot Error", err);
      const errMsg = String(err?.message || err || "");
      if (errMsg.includes("Unauthorized") || errMsg.includes("401")) {
        console.warn("Fatal unauthorized bot error. Stopping bot permanently...");
        try { newBot.stop('unauthorized'); } catch(e){}
        if (bot === newBot) bot = null;
        state.isRunning = false;
        saveState();
      } else {
        console.warn("Transient or conflict bot connection error detected. Resetting bot instance for supervisor recovery...");
        try { newBot.stop('transient'); } catch(e){}
        if (bot === newBot) bot = null;
        if (state.isRunning) {
          setTimeout(() => { checkAndRecoverBot().catch(console.error); }, 3500);
        }
      }
    });

    if (!botMe) {
      botMe = await newBot.telegram.getMe();
    }
    await newBot.telegram.deleteWebhook({ drop_pending_updates: false }).catch(() => {});

    // NOTE: In Telegraf v4, bot.launch() awaits startPolling() indefinitely until bot.stop() is called!
    // Do NOT await bot.launch() directly or HTTP endpoints (/api/config, /api/bot/start) will hang forever.
    const launchPromise = newBot.launch({ dropPendingUpdates: false }, () => {
      console.log(`Bot @${botMe?.username || ''} long polling started.`);
    }).catch((launchErr: any) => {
      if (isStoppingBot) return;
      const errMsg = String(launchErr?.message || launchErr || "");
      if (errMsg.includes("409") || errMsg.toLowerCase().includes("conflict")) {
        console.error("⚠️ Bot polling conflict (409): Another instance or process may be polling this same bot token.", launchErr);
      } else {
        console.error("Bot polling exited with error:", launchErr);
      }
      if (bot === newBot) {
        try { newBot.stop('launch-error'); } catch (e) {}
        bot = null;
      }
      if (errMsg.includes("401") || errMsg.includes("Unauthorized")) {
        state.isRunning = false;
        saveState();
      } else if (state.isRunning) {
        setTimeout(() => { checkAndRecoverBot().catch(console.error); }, 4000);
      }
    });
    botLaunchPromise = launchPromise;

    state.isRunning = true;
    saveState();
    console.log("Bot started successfully");
    return true;
  } catch (e: any) {
    console.error("Failed to start bot", e);
    bot = null;
    
    // Check if it is a fatal token error (like 401 Unauthorized)
    if (e?.message && (e.message.includes("401") || e.message.includes("Unauthorized"))) {
      state.isRunning = false;
      saveState();
    }
    return false;
  } finally {
    startBotPromise = null;
  }
  })();
  return startBotPromise;
}

// Reconnection supervisor
let isReconnecting = false;
let lastUserbotStartAttempt = 0;

async function checkAndRecoverBot() {
  if (isReconnecting || isStoppingBot) return;
  isReconnecting = true;
  try {
    // 1. Recover main Telegraf bot if active but instance is null/stopped
    if (state.isRunning && !bot && !startBotPromise) {
      console.log("🔄 Background Supervisor: Bot was supposed to be running but is inactive. Recovering...");
      await startBot();
    }
    
    // 2. Recover userbot client if it gets disconnected (rate-limited so we don't fight GramJS autoReconnect)
    if (state.config.userbotSession && state.config.userbotEnabled !== false && !startUserbotPromise) {
      const now = Date.now();
      if (!userbotClient) {
        if (now - lastUserbotStartAttempt > 45000) {
          console.log("🔄 Background Supervisor: Userbot client is null. Re-initializing...");
          lastUserbotStartAttempt = now;
          await startUserbot();
        }
      } else if (!userbotClient.connected && (now - lastUserbotStartAttempt > 45000)) {
        lastUserbotStartAttempt = now;
        console.log("🔄 Background Supervisor: Userbot is disconnected. Attempting safe .connect()...");
        try {
          await userbotClient.connect();
          if (userbotClient.connected) {
            await userbotClient.getMe();
          }
          console.log("🔄 Background Supervisor: Safe .connect() succeeded!");
        } catch (connErr: any) {
          if (isUserbotAuthRevokedError(connErr)) {
            await invalidateDeadUserbotSession(connErr?.errorMessage || connErr?.message || "SESSION_REVOKED");
          } else {
            console.error("🔄 Background Supervisor: Safe .connect() failed. Attempting full startUserbot...", connErr);
            await startUserbot();
          }
        }
      }
    }
  } catch (err) {
    console.error("🔄 Background Supervisor: Error trying to recover bots:", err);
  } finally {
    isReconnecting = false;
  }
}

// Check every 30 seconds to make sure the bot is up and running if intended
setInterval(checkAndRecoverBot, 30000);

// Auto-start on boot if configured and wasn't explicitly shut down by user
if (state.isRunning !== false && state.config.token && state.config.adminId) {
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
  res.json({
    success: true,
    status: state.isRunning ? "running" : "stopped",
    botActive: !!bot,
    timestamp: new Date().toISOString()
  });
});

app.get("/api/state", (req, res) => {
  loadState(false);
  res.json({
    config: state.config,
    inventory: state.inventory,
    customers: state.customers || [],
    groups: state.groups || [],
    isRunning: state.isRunning,
    userbotConnected: !!(userbotClient && userbotClient.connected),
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
  const prevToken = state.config.token;
  const prevProxy = state.config.proxyUrl || "";
  const prevUserbotSession = state.config.userbotSession || "";
  const prevUserbotEnabled = state.config.userbotEnabled;
  const currentRules = state.config.userRules || [];
  const reqUserRules = req.body?.userRules;

  state.config = { ...state.config, ...req.body };

  // Safeguard: Do not overwrite existing userRules if req.body did not include userRules or provided empty rules while server had existing rules
  if (!reqUserRules && currentRules.length > 0) {
    state.config.userRules = currentRules;
  } else if (Array.isArray(reqUserRules) && reqUserRules.length === 0 && currentRules.length > 0) {
    state.config.userRules = currentRules;
  }

  if (state.config.adminId) state.config.adminId = String(state.config.adminId).trim();
  if (state.config.groupId) state.config.groupId = String(state.config.groupId).trim();
  if (state.config.proxyUrl !== undefined) state.config.proxyUrl = String(state.config.proxyUrl).trim();
  
  // If token and adminId are supplied and it wasn't explicitly disabled, let's target to run
  if (state.isRunning !== false && state.config.token && state.config.adminId) {
    state.isRunning = true;
  }
  
  saveState();
  
  let started = !!bot && state.isRunning;
  const botNeedsRestart = state.isRunning && (!bot || prevToken !== state.config.token || prevProxy !== (state.config.proxyUrl || ""));
  if (botNeedsRestart) {
    started = await startBot();
  }

  // Only restart userbot if session, enabled state, or proxy changed, or if enabled and disconnected
  const userbotChanged =
    prevUserbotSession !== (state.config.userbotSession || "") ||
    prevUserbotEnabled !== state.config.userbotEnabled ||
    prevProxy !== (state.config.proxyUrl || "");

  if (state.config.userbotSession) {
    if (state.config.userbotEnabled === false) {
      await stopUserbot().catch(console.error);
    } else if (userbotChanged || !userbotClient || !userbotClient.connected) {
      await startUserbot().catch(console.error);
    }
  }
  
  res.json({ success: true, isRunning: started });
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
  const raw = String(errorStr || "").trim();
  const upperError = raw.toUpperCase();

  if (upperError.includes("AUTH_USER_CANCEL") || upperError.includes("USER_CANCEL")) {
    return "ورود تایید نشد. درخواست ورود در تلگرام لغو شد. لطفاً مجدداً دکمه ارسال کد را بزنید.";
  }
  if (upperError.includes("PHONE_CODE_EXPIRED")) {
    return "کد تایید تلگرام منقضی شده است. لطفاً دکمه «بازگشت» را بزنید و دوباره کد جدید درخواست کنید.";
  }
  if (upperError.includes("PHONE_CODE_HASH_EMPTY")) {
    return "کد درخواست‌شده معتبر نیست یا منقضی شده است. لطفاً دکمه «بازگشت» را زده و کد جدید بگیرید.";
  }
  if (upperError.includes("PHONE_CODE_INVALID") || upperError.includes("CODE_INVALID") || upperError.includes("PHONE_CODE_EMPTY")) {
    return "کد تایید وارد شده از نظر تلگرام نادرست است (یا مربوط به درخواست قبلی است). لطفاً آخرین کد ۵ رقمی ارسال‌شده را با دقت وارد کنید.";
  }
  if (upperError.includes("PASSWORD_HASH_INVALID") || upperError.includes("PASSWORD_INVALID")) {
    return "رمز عبور دو مرحله‌ای (گذرواژه ابری) نادرست است. لطفاً دوباره وارد کنید.";
  }
  if (upperError.includes("PHONE_NUMBER_FLOOD")) {
    return "به دلیل درخواست‌های مکرر کد برای این شماره، تلگرام موقتاً ارسال کد به این شماره را محدود کرده است. لطفاً چند ساعت بعد یا با شماره دیگری امتحان کنید.";
  }
  if (upperError.includes("FLOOD_WAIT") || upperError.includes("A WAIT OF") || /\bFLOOD\b/.test(upperError)) {
    const secMatch = raw.match(/(\d+)\s*seconds/i) || raw.match(/FLOOD_WAIT_(\d+)/i);
    const secNote = secMatch ? ` (حدود ${secMatch[1]} ثانیه)` : "";
    return `محدودیت زمانی موقت تلگرام${secNote}. تعداد دفعات تلاش بیش از حد مجاز بوده است. لطفاً کمی صبر کرده و دوباره تلاش کنید.`;
  }
  if (upperError.includes("PHONE_NUMBER_BANNED")) {
    return "این شماره تلفن توسط تلگرام مسدود (Ban) شده است.";
  }
  if (upperError.includes("PHONE_NUMBER_INVALID")) {
    return "شماره تلفن وارد شده صحیح نیست یا فرمت آن اشتباه است (مثال صحیح: +989195727274).";
  }
  if (upperError.includes("SESSION_PASSWORD_NEEDED")) {
    return "رمز دو مرحله‌ای (گذرواژه ابری) برای این حساب تلگرام فعال است. لطفاً آن را وارد کنید.";
  }
  if (upperError.includes("API_ID_PUBLISHED_FLOOD")) {
    return "شناسه پیش‌فرض اتصال سریع موقتاً با محدودیت تلگرام مواجه شده است. لطفاً گزینه «وارد کردن دستی api_id و api_hash» را انتخاب کرده و اطلاعات my.telegram.org خود را وارد کنید.";
  }
  if (upperError.includes("SEND_CODE_UNAVAILABLE")) {
    return "تلگرام امکان ارسال کد از این روش را موقتاً محدود کرده است. لطفاً با روش دستی (api_id شخصی) یا چند دقیقه بعد تلاش کنید.";
  }
  if (upperError.includes("API_ID_INVALID") || upperError.includes("API_HASH_INVALID") || upperError.includes("API_ID_PUBLISHED_LIMIT")) {
    return "مشخصات API ID یا API Hash اشتباه است یا به حد لیمیت رسیده است. لطفاً اطلاعات معتبر وارد کنید.";
  }
  if (upperError.includes("EMAIL_NOT_ALLOWED") || upperError.includes("EMAIL_HASH_EXPIRED")) {
    return "تایید ایمیل برای این شماره مجاز نیست یا منقضی شده است. لطفاً مجدداً کد درخواست کنید.";
  }
  if (
    upperError.includes("CANNOT SEND REQUESTS WHILE DISCONNECTED") ||
    upperError.includes("NOT CONNECTED") ||
    upperError.includes("ECONNREFUSED") ||
    upperError.includes("ETIMEDOUT") ||
    upperError.includes("TIMEOUT") ||
    upperError.includes("CONNECTION CLOSED")
  ) {
    return "اتصال به سرورهای تلگرام برقرار نشد یا قطع شد. در صورت استفاده از پروکسی آدرس پروکسی را بررسی کنید، یا بدون پروکسی امتحان نمایید.";
  }

  return raw || "خطای نامشخص در احراز هویت تلگرام.";
}

function normalizePhoneNumber(phone: string): string {
  let clean = normalizePersianArabicNumbers(String(phone || "")).replace(/[\s\-()]+/g, "").trim();
  if (/^09\d{9}$/.test(clean)) {
    clean = "+98" + clean.slice(1);
  } else if (/^98\d{10}$/.test(clean)) {
    clean = "+" + clean;
  }
  return clean;
}

interface PendingUserbotAuth {
  client: TelegramClient | null;
  apiId: number;
  apiHash: string;
  phoneCodeHash: string;
  tempSession: string;
  useObfuscated: boolean;
  awaitingPassword: boolean;
  sentCodeType?: string;
  emailPattern?: string;
  codeLength?: number;
  createdAt: number;
}

const pendingUserbots = new Map<string, PendingUserbotAuth>();

function resolveApiCredentials(apiId: any, apiHash: any): { finalApiId: number; finalApiHash: string } {
  const cleanApiIdStr = normalizePersianArabicNumbers(String(apiId || "")).trim();
  const finalApiId = cleanApiIdStr && !isNaN(Number(cleanApiIdStr)) && Number(cleanApiIdStr) > 0 ? Number(cleanApiIdStr) : 2040;
  const finalApiHash = apiHash && String(apiHash).trim() ? String(apiHash).trim() : "b18441a1ff607e10a989891a5462e627";
  return { finalApiId, finalApiHash };
}

// 1. Send authentication code (direct MTProto Api.auth.SendCode with transport fallback & zero silent flood sleep)
app.post("/api/userbot/send-code", async (req, res) => {
  const { apiId, apiHash, phoneNumber } = req.body || {};
  if (!phoneNumber) {
    res.status(400).json({ error: "شماره تلفن الزامی است." });
    return;
  }

  const { finalApiId, finalApiHash } = resolveApiCredentials(apiId, apiHash);
  const cleanPhone = normalizePhoneNumber(String(phoneNumber));
  let client: TelegramClient | null = null;

  try {
    if (!state.config.userbotSession) {
      await stopUserbot();
    }

    const existing = pendingUserbots.get(cleanPhone);
    if (existing) {
      await destroyTelegramClientSafely(existing.client);
      pendingUserbots.delete(cleanPhone);
    }

    const proxyConfig = getGramJsProxyConfig(state.config.proxyUrl);
    const connected = await connectGramJsClientWithFallback("", finalApiId, finalApiHash, {
      proxyConfig,
      forAuth: true,
      preferredObfuscated: true,
    });
    client = connected.client;
    const useObfuscated = connected.useObfuscated;

    const invokeSendCode = async () => {
      return await Promise.race([
        client!.invoke(
          new Api.auth.SendCode({
            phoneNumber: cleanPhone,
            apiId: finalApiId,
            apiHash: finalApiHash,
            settings: new Api.CodeSettings({}),
          })
        ),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error("مهلت زمانی دریافت پاسخ ارسال کد از تلگرام (۲۵ ثانیه) به پایان رسید.")), 25000)
        )
      ]);
    };

    let sendResult: any;
    try {
      sendResult = await invokeSendCode();
    } catch (sendErr: any) {
      const errCode = String(sendErr?.errorMessage || sendErr?.message || "");
      if (errCode.includes("AUTH_RESTART")) {
        sendResult = await invokeSendCode();
      } else {
        throw sendErr;
      }
    }

    if (sendResult instanceof Api.auth.SentCodeSuccess) {
      const sessionString = (client.session as any).save() as string;
      state.config.userbotApiId = String(finalApiId);
      state.config.userbotApiHash = finalApiHash;
      state.config.userbotSession = sessionString;
      state.config.userbotEnabled = true;
      saveState();
      await destroyTelegramClientSafely(client);
      await new Promise(resolve => setTimeout(resolve, 350));
      await startUserbot().catch(console.error);
      res.json({ success: true, alreadyAuthorized: true, message: "ربات کاربر با موفقیت متصل و فعال شد!" });
      return;
    }

    if (!sendResult || !sendResult.phoneCodeHash) {
      throw new Error("پاسخ معتبری از تلگرام برای ارسال کد دریافت نشد.");
    }

    const tempSession = (client.session as any).save() as string;
    const sentCodeType = sendResult.type?.className;
    const emailPattern = sendResult.type?.emailPattern;
    const codeLength = sendResult.type?.length;

    pendingUserbots.set(cleanPhone, {
      client,
      apiId: finalApiId,
      apiHash: finalApiHash,
      phoneCodeHash: sendResult.phoneCodeHash,
      tempSession,
      useObfuscated,
      awaitingPassword: false,
      sentCodeType,
      emailPattern,
      codeLength,
      createdAt: Date.now(),
    });

    console.log(`[Userbot] SendCode success for ${cleanPhone} via ${useObfuscated ? "TCPObfuscated" : "TCPFull"} (type=${sentCodeType || "unknown"}, dc=${client.session?.dcId})`);

    res.json({
      success: true,
      message: "کد تایید با موفقیت ارسال شد.",
      sentCodeType,
      emailPattern,
      codeLength,
      phoneCodeHash: sendResult.phoneCodeHash,
      tempSession,
      normalizedPhone: cleanPhone,
    });
  } catch (err: any) {
    console.error("Failed to setup userbot code send:", err);
    await destroyTelegramClientSafely(client);
    pendingUserbots.delete(cleanPhone);
    const errText = `${err?.errorMessage || ""} ${err?.message || ""} ${String(err || "")}`.trim();
    const friendlyError = translateTelegramError(errText);
    res.status(400).json({ error: friendlyError });
  }
});

// 2. Verify authentication code (and optional 2FA password)
app.post("/api/userbot/verify-code", async (req, res) => {
  const {
    phoneNumber,
    code,
    password,
    phoneCodeHash: fallbackPhoneCodeHash,
    tempSession: fallbackTempSession,
    apiId: fallbackApiId,
    apiHash: fallbackApiHash,
  } = req.body || {};

  const cleanPhone = normalizePhoneNumber(String(phoneNumber || ""));
  const cleanCode = normalizePersianArabicNumbers(String(code || "")).replace(/[\s\-_]+/g, "").trim();
  const cleanPassword = String(password || "").trim();

  let sessionData = pendingUserbots.get(cleanPhone);
  if (!sessionData && cleanPhone && fallbackPhoneCodeHash && fallbackTempSession) {
    const { finalApiId, finalApiHash } = resolveApiCredentials(fallbackApiId, fallbackApiHash);
    sessionData = {
      client: null,
      apiId: finalApiId,
      apiHash: finalApiHash,
      phoneCodeHash: String(fallbackPhoneCodeHash),
      tempSession: String(fallbackTempSession),
      useObfuscated: true,
      awaitingPassword: false,
      createdAt: Date.now(),
    };
    pendingUserbots.set(cleanPhone, sessionData);
    console.log(`[Userbot] Reconstructed pending auth session for ${cleanPhone} from client fallback token.`);
  }

  if (!sessionData) {
    res.status(400).json({ error: "جلسه منقضی شده یا یافت نشد. لطفاً دکمه بازگشت را زده و کد تایید را مجدداً درخواست کنید." });
    return;
  }

  if (!cleanPhone || (!cleanCode && !sessionData.awaitingPassword)) {
    res.status(400).json({ error: "شماره تلفن و کد تایید الزامی هستند." });
    return;
  }

  const ensureAuthClient = async (forceRebuild = false): Promise<TelegramClient> => {
    const existing = sessionData!.client as any;
    const isExistingHealthy =
      !forceRebuild &&
      existing &&
      existing.connected &&
      !existing._sender?.isReconnecting &&
      !existing._sender?.userDisconnected;

    if (isExistingHealthy) {
      existing.floodSleepThreshold = 0;
      return existing;
    }

    if (sessionData!.client) {
      await destroyTelegramClientSafely(sessionData!.client);
      sessionData!.client = null;
    }

    const proxyConfig = getGramJsProxyConfig(state.config.proxyUrl);
    const reconnected = await connectGramJsClientWithFallback(
      sessionData!.tempSession,
      sessionData!.apiId,
      sessionData!.apiHash,
      {
        proxyConfig,
        forAuth: true,
        preferredObfuscated: sessionData!.useObfuscated,
      }
    );
    sessionData!.client = reconnected.client;
    sessionData!.useObfuscated = reconnected.useObfuscated;
    return reconnected.client;
  };

  try {
    let client = await ensureAuthClient(false);

    if (!sessionData.awaitingPassword) {
      const performSignIn = async (activeClient: TelegramClient) => {
        return await Promise.race([
          activeClient.invoke(
            new Api.auth.SignIn({
              phoneNumber: cleanPhone,
              phoneCodeHash: sessionData!.phoneCodeHash,
              phoneCode: cleanCode,
            })
          ),
          new Promise((_, reject) =>
            setTimeout(() => reject(new Error("مهلت زمانی تایید کد از تلگرام (۲۰ ثانیه) به پایان رسید.")), 20000)
          )
        ]);
      };

      try {
        let signInResult: any;
        try {
          signInResult = await performSignIn(client);
        } catch (firstErr: any) {
          const msg = `${firstErr?.errorMessage || ""} ${firstErr?.message || ""}`.toUpperCase();
          if (
            msg.includes("DISCONNECTED") ||
            msg.includes("NOT CONNECTED") ||
            msg.includes("CONNECTION CLOSED")
          ) {
            console.warn("[Userbot] SignIn socket dropped; rebuilding clean connection from tempSession and retrying...");
            client = await ensureAuthClient(true);
            signInResult = await performSignIn(client);
          } else {
            throw firstErr;
          }
        }

        if (signInResult instanceof Api.auth.AuthorizationSignUpRequired) {
          throw new Error("این شماره تلفن هنوز در تلگرام ثبت‌نام نشده است.");
        }
      } catch (signErr: any) {
        const errText = `${signErr?.errorMessage || ""} ${signErr?.message || ""}`.toUpperCase();
        if (errText.includes("SESSION_PASSWORD_NEEDED")) {
          sessionData.awaitingPassword = true;
          try {
            sessionData.tempSession = (client.session as any).save() as string;
          } catch {}
          if (!cleanPassword) {
            res.json({ success: false, requiresPassword: true, message: "رمز عبور دو مرحله‌ای (2FA) الزامی است." });
            return;
          }
        } else {
          throw signErr;
        }
      }
    }

    if (sessionData.awaitingPassword) {
      if (!cleanPassword) {
        res.json({ success: false, requiresPassword: true, message: "رمز عبور دو مرحله‌ای (2FA) الزامی است." });
        return;
      }
      client = await ensureAuthClient(false);
      const passwordSrpResult = await client.invoke(new Api.account.GetPassword());
      const passwordSrpCheck = await telegramPassword.computeCheck(passwordSrpResult, cleanPassword);
      await client.invoke(new Api.auth.CheckPassword({ password: passwordSrpCheck }));
    }

    const sessionString = (client.session as any).save() as string;
    state.config.userbotApiId = String(sessionData.apiId);
    state.config.userbotApiHash = sessionData.apiHash;
    state.config.userbotSession = sessionString;
    state.config.userbotEnabled = true;

    saveState();
    pendingUserbots.delete(cleanPhone);
    await destroyTelegramClientSafely(client);

    // Brief pause so Telegram finishes tearing down the auth socket before persistent listener connects
    await new Promise(resolve => setTimeout(resolve, 400));
    await startUserbot().catch(console.error);
    res.json({ success: true, message: "ربات کاربر با موفقیت متصل و فعال شد!" });
  } catch (err: any) {
    console.error("Failed to verify userbot code:", err);
    const errText = `${err?.errorMessage || ""} ${err?.message || ""} ${String(err || "")}`.trim();
    const upperErr = errText.toUpperCase();
    const friendlyError = translateTelegramError(errText);

    const isTerminalAuthError =
      upperErr.includes("PHONE_CODE_EXPIRED") ||
      upperErr.includes("PHONE_CODE_HASH_EMPTY") ||
      upperErr.includes("AUTH_USER_CANCEL") ||
      upperErr.includes("ثبت‌نام نشده");

    if (isTerminalAuthError) {
      await destroyTelegramClientSafely(sessionData?.client);
      pendingUserbots.delete(cleanPhone);
    }

    res.status(400).json({ error: friendlyError, requiresPassword: sessionData?.awaitingPassword || false });
  }
});

// 3. Logout/Disconnect userbot
app.post("/api/userbot/logout", async (req, res) => {
  try {
    await stopUserbot();
    for (const [, pending] of pendingUserbots) {
      await destroyTelegramClientSafely(pending.client);
    }
    pendingUserbots.clear();
    userbotChatCache.clear();
    userbotSenderCache.clear();
    cachedDialogsResult = null;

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

let cachedDialogsResult: { groups: any[]; cachedAt: number } | null = null;
const DIALOGS_CACHE_TTL_MS = 60 * 1000;

// 4. List userbot groups/dialogs
app.get("/api/userbot/dialogs", async (req, res) => {
  const forceRefresh = req.query?.refresh === "1" || req.query?.refresh === "true";
  if (!forceRefresh && cachedDialogsResult && (Date.now() - cachedDialogsResult.cachedAt < DIALOGS_CACHE_TTL_MS)) {
    return res.json({ success: true, groups: cachedDialogsResult.groups });
  }

  if (!userbotClient) {
    if (state.config.userbotSession && state.config.userbotApiId && state.config.userbotApiHash) {
      console.log("Userbot client is null but session exists. Attempting to start userbot...");
      const started = await startUserbot().catch(() => false);
      if (!started) {
        if (!state.config.userbotSession) {
          res.status(401).json({
            sessionExpired: true,
            error: "نشست قبلی ربات کاربر در تلگرام منقضی یا خارج شده است. لطفاً مجدداً شماره تلفن خود را وارد کرده و تایید کنید."
          });
          return;
        }
        res.status(400).json({ error: "ربات کاربر متصل نیست و تلاش برای راه‌اندازی خودکار با خطا مواجه شد." });
        return;
      }
    } else {
      res.status(400).json({ error: "ربات کاربر متصل نیست. لطفا ابتدا وارد حساب کاربری خود شوید." });
      return;
    }
  }

  try {
    if (userbotClient && !userbotClient.connected) {
      await userbotClient.connect();
    }
    
    // GramJS getDialogs retrieves active chats
    const dialogs = await userbotClient!.getDialogs({});
    const groups = [];
    
    for (const d of dialogs) {
      if (d.isGroup || d.isChannel) {
        let username = "";
        const entity = d.entity as any;
        if (entity && entity.username) {
          username = String(entity.username);
        }
        
        // Skip deleted, left, kicked, or empty/forbidden groups/channels
        if (entity) {
          if (entity.left || entity.kicked || entity.deactivated) continue;
          const className = entity.className || "";
          if (className.includes("Forbidden") || className.includes("Empty")) continue;
        }
        
        const title = d.title || "";
        const lowerTitle = title.toLowerCase();
        if (
          lowerTitle.includes("deleted account") || 
          lowerTitle.includes("deactivated") || 
          lowerTitle.includes("حذف شده") || 
          lowerTitle.includes("حذفی")
        ) {
          continue;
        }
        
        groups.push({
          id: String(d.id),
          title: title || "بدون نام",
          username: username,
          isChannel: !!d.isChannel
        });
      }
    }
    
    cachedDialogsResult = { groups, cachedAt: Date.now() };
    res.json({ success: true, groups });
  } catch (err: any) {
    console.error("Failed to fetch userbot dialogs", err);
    if (isUserbotAuthRevokedError(err)) {
      await invalidateDeadUserbotSession(err?.errorMessage || err?.message || "DIALOGS_AUTH_REVOKED");
      return res.status(401).json({
        sessionExpired: true,
        error: "نشست قبلی ربات کاربر در تلگرام منقضی یا خارج شده است. لطفاً مجدداً شماره تلفن خود را وارد کرده و تایید کنید."
      });
    }
    res.status(500).json({ error: err.message || "خطا در دریافت لیست گروه‌ها از تلگرام." });
  }
});

app.post("/api/bot/stop", async (req, res) => {
  loadState(true);
  await stopBotCleanly('manual-stop');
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

// JSON Backup Restore from Web Panel
app.post("/api/backup/restore-json", async (req, res) => {
  try {
    const prevToken = state.config?.token || "";
    const prevProxy = state.config?.proxyUrl || "";
    const prevUserbotSession = state.config?.userbotSession || "";
    const prevUserbotEnabled = state.config?.userbotEnabled;

    const result = restoreFromBackupData(req.body);
    if (!result.success) {
      return res.status(400).json({ success: false, error: result.error || "فرمت فایل پشتیبان نامعتبر است." });
    }

    const tokenChanged = prevToken !== (state.config?.token || "");
    const proxyChanged = prevProxy !== (state.config?.proxyUrl || "");
    const userbotChanged =
      prevUserbotSession !== (state.config?.userbotSession || "") ||
      prevUserbotEnabled !== state.config?.userbotEnabled ||
      proxyChanged;

    if (state.isRunning && state.config?.token && state.config?.adminId) {
      if (!bot || tokenChanged || proxyChanged) {
        await startBot().catch(console.error);
      }
    }
    let userbotSessionCleared = false;
    if (state.config?.userbotSession) {
      if (state.config.userbotEnabled === false) {
        await stopUserbot().catch(console.error);
      } else if (userbotChanged || !userbotClient || !userbotClient.connected) {
        const hadSession = !!state.config.userbotSession;
        await startUserbot().catch(console.error);
        if (hadSession && !state.config.userbotSession) {
          userbotSessionCleared = true;
        }
      }
    }

    return res.json({ success: true, summary: result.summary, userbotSessionCleared });
  } catch (err: any) {
    console.error("Failed to restore JSON backup from web:", err);
    return res.status(500).json({ success: false, error: "خطا در بازگردانی فایل پشتیبان: " + (err?.message || String(err)) });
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
  const envRepo = process.env.GITHUB_REPO_URL || "https://github.com/meh732/dastyarnew2.git";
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

    // 2. Build assets
    addLog("کامپایل و بهینه‌سازی دارایی‌های وب و سرور (npm run build)...");
    try {
      execSync("npm run build", { stdio: "inherit" });
      addLog("✅ بیلد و کامپایل با موفقیت پایان یافت.");
    } catch (buildErr: any) {
      addLog(`نکته بیلد: ${buildErr.message}`);
    }

    addLog("🎉 فرآیند بروزرسانی کامل شد. سرویس در حال راه‌اندازی مجدد با نسخه جدید است...");

    res.json({
      success: true,
      message: "بروزرسانی از گیت‌هاب با موفقیت انجام شد! سرویس در حال راه‌اندازی مجدد است...",
      logs,
      updatedAt: new Date().toISOString()
    });

    // If running under systemd on Linux, restart the service 800ms after sending the HTTP response so dist/server.cjs reloads in memory
    if (process.platform === "linux" && process.env.NODE_ENV === "production") {
      setTimeout(() => {
        try {
          execSync("systemctl restart inventory-bot", { stdio: "ignore" });
        } catch {
          process.exit(0); // systemd Restart=always will respawn the process with the new bundle
        }
      }, 800);
    }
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
      await stopBotCleanly('restart');
      await stopUserbot();

      state.isRunning = true;
      saveState();

      await startBot().catch(console.error);
      if (state.config.userbotEnabled && state.config.userbotSession) {
        await startUserbot().catch(console.error);
      }

      res.json({ success: true, message: "سرویس‌های ربات و مانیتورینگ با موفقیت مجدداً راه‌اندازی شدند." });
    } else if (action === "stop") {
      console.log("[Service Action] Stopping services...");
      loadState(true);
      await stopBotCleanly('manual-stop');
      await stopUserbot();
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
    app.use(express.static(distPath));
    // Support Vue/React router proxy to index.html
    app.get("*", (req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  if (typeof PORT === "string" && (PORT.startsWith("/") || PORT.startsWith("\\") || !/^\d+$/.test(PORT))) {
    // Unix domain socket for cPanel / Phusion Passenger (or named socket)
    const server = app.listen(PORT, () => {
      console.log(`Server running on Unix socket: ${PORT}`);
    });
    server.on("error", (err: any) => {
      if (err?.code === "EADDRINUSE") {
        console.error(`Socket ${PORT} is already in use. Exiting to prevent duplicate process conflict.`);
        process.exit(1);
      }
      console.error("HTTP Server error:", err);
    });
  } else {
    // Standard TCP port
    const numericPort = Number(PORT) || 3000;
    const server = app.listen(numericPort, "0.0.0.0", () => {
      console.log(`Server running on http://localhost:${numericPort}`);
    });
    server.on("error", (err: any) => {
      if (err?.code === "EADDRINUSE") {
        console.error(`Port ${numericPort} is already in use. Exiting to prevent duplicate bot/userbot conflict.`);
        process.exit(1);
      }
      console.error("HTTP Server error:", err);
    });
  }
}

startServer();
