import * as v from "valibot";
import type {
  KVNamespace,
  R2Bucket,
  R2Object,
  R2ObjectBody,
} from "@cloudflare/workers-types/experimental";
import {
  MAX_OFFICIAL_RESPONSE_BYTES,
  OFFICIAL_NEWS_ORIGIN,
  NewsDataError,
  mergeValidatedNewsDocument,
  serializeSortedNewsDocument,
  validateParsedOfficialNewsDocumentStructure,
  validateParsedStoredNewsDocumentStructure,
} from "./news-data";
import type { JsonInput, JsonObject, StoredNewsDocument } from "./schema";
import {
  NEWS_ARCHIVE_SNAPSHOT_CACHE_KEY,
  NEWS_CACHE_KEY,
  NEWS_REFRESH_STATE_KEY,
} from "./news-cache-keys";

export const OFFICIAL_NEWS_URL = `${OFFICIAL_NEWS_ORIGIN}/info/all/entries.txt`;
export const OFFICIAL_FETCH_TIMEOUT_MS = 10_000;
export const CURRENT_ARCHIVE_KEY = "archive/current.json";
export const OFFICIAL_FETCH_STATE_KEY = "archive/official-fetch-state.json";
export const OFFICIAL_CHECK_STATE_KEY = "archive/official-check-state.json";
export const LEGACY_ARCHIVE_KEY = "entries_merged_20241107.json";
export { MAX_OFFICIAL_RESPONSE_BYTES } from "./news-data";

const OFFICIAL_FETCH_STATE_VERSION = 2;
const OFFICIAL_CHECK_STATE_VERSION = 1;
const MAX_OFFICIAL_ETAG_LENGTH = 1024;

export type NewsFetcher = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export class NewsArchiveError extends Error {
  readonly stage: string;
  readonly details: JsonObject;

  constructor(stage: string, message: string, details: JsonObject = {}) {
    super(message);
    this.name = "NewsArchiveError";
    this.stage = stage;
    this.details = details;
  }
}

export type ArchiveReadResult = {
  document: StoredNewsDocument;
  text: string;
  sourceKey: string;
  etag: string | null;
  currentExists: boolean;
};

export type ArchiveDocumentReadResult = {
  document: StoredNewsDocument;
  sourceKey: string;
  etag: string | null;
  currentExists: boolean;
};

type LegacyOfficialFetchState = {
  version: 1;
  officialEtag: string;
  currentEtag: string;
};

export type OfficialFetchState = {
  version: 2;
  officialEtag: string;
  currentEtag: string;
  checkedAt: string;
};

export type OfficialCheckState = {
  version: 1;
  checkedAt: string;
};

type ReadableOfficialFetchState = LegacyOfficialFetchState | OfficialFetchState;

type OfficialFetchStateRead = {
  state: ReadableOfficialFetchState | null;
  objectEtag: string | null;
  status: "valid" | "missing" | "invalid" | "unavailable";
};

export type OfficialCheckStateRead = {
  state: OfficialCheckState | null;
  objectEtag: string | null;
  status: "valid" | "missing" | "invalid" | "unavailable";
};

export type OfficialFetchEligibility = {
  state: ReadableOfficialFetchState | null;
  officialCheckedAt: string | null;
  stateObjectEtag: string | null;
  stateStatus: OfficialFetchStateRead["status"];
  currentEtag: string | null;
  currentExists: boolean;
  currentEtagMatchedState: boolean;
  ifNoneMatch: string | null;
};

const strongOfficialEtagSchema = v.pipe(
  v.string(),
  v.check((value: string) => {
    if (
      value.length < 2 ||
      value.length > MAX_OFFICIAL_ETAG_LENGTH ||
      !value.startsWith('"') ||
      !value.endsWith('"') ||
      value.startsWith("W/")
    ) {
      return false;
    }

    for (const character of value.slice(1, -1)) {
      const codePoint = character.codePointAt(0);
      if (
        codePoint === undefined ||
        (codePoint !== 0x21 &&
          (codePoint < 0x23 || codePoint > 0x7e) &&
          (codePoint < 0x80 || codePoint > 0xff))
      ) {
        return false;
      }
    }
    return true;
  }),
);
const currentEtagSchema = v.pipe(v.string(), v.minLength(1));
const timestampSchema = v.pipe(
  v.string(),
  v.check((value: string) => {
    const timestamp = Date.parse(value);
    return Number.isFinite(timestamp) && new Date(timestamp).toISOString() === value;
  }),
);

const isStrongOfficialEtag = (value: JsonInput): value is string =>
  v.safeParse(strongOfficialEtagSchema, value).success;

const isValidCurrentEtag = (value: JsonInput): value is string =>
  v.safeParse(currentEtagSchema, value).success;

const isValidTimestamp = (value: JsonInput): value is string =>
  v.safeParse(timestampSchema, value).success;

const legacyOfficialFetchStateSchema = v.object({
  version: v.literal(1),
  officialEtag: strongOfficialEtagSchema,
  currentEtag: currentEtagSchema,
});
const officialFetchStateSchema = v.object({
  version: v.literal(OFFICIAL_FETCH_STATE_VERSION),
  officialEtag: strongOfficialEtagSchema,
  currentEtag: currentEtagSchema,
  checkedAt: timestampSchema,
});
const officialCheckStateSchema = v.object({
  version: v.literal(OFFICIAL_CHECK_STATE_VERSION),
  checkedAt: timestampSchema,
});

const ORIGINAL_ERROR_NAME_MAX_LENGTH = 100;
const ORIGINAL_ERROR_MESSAGE_MAX_LENGTH = 500;
const REDACTED_VALUE = "[REDACTED]";
const REDACTED_TOKEN = "[REDACTED_TOKEN]";
const REDACTED_URL = "[REDACTED_URL]";

const truncateLogValue = (value: string, maxLength: number) =>
  value.length <= maxLength ? value : `${value.slice(0, maxLength - 1)}…`;

const sanitizeLogValue = (value: string, maxLength: number, fallback: string) => {
  const normalized = value
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  const sanitized = normalized
    .replace(/\b(?:https?|wss?):\/\/[^\s]+/giu, REDACTED_URL)
    .replace(
      /\b(proxy-authorization|authorization)\s*[:=]\s*(?:bearer\s+)?[^\s,;]+/giu,
      `$1: ${REDACTED_VALUE}`,
    )
    .replace(/\bbearer\s+[a-z0-9._~+/-]+=*/giu, `Bearer ${REDACTED_VALUE}`)
    .replace(
      /\b(api[-_]?key|access[-_]?token|refresh[-_]?token|id[-_]?token|auth[-_]?token|client[-_]?secret|token|secret|password|passwd)\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/giu,
      `$1=${REDACTED_VALUE}`,
    )
    .replace(/\b[a-z0-9_-]{8,}\.[a-z0-9_-]{8,}\.[a-z0-9_-]{8,}\b/giu, REDACTED_TOKEN)
    .replace(/\b(?:github_pat_|gh[pousr]_|xox[baprs]-|sk-)[a-z0-9_-]+\b/giu, REDACTED_TOKEN);
  return truncateLogValue(sanitized || fallback, maxLength);
};

const asLoggableError = <T>(error: T): Error | JsonInput => (error instanceof Error ? error : null);

const readErrorText = (error: Error, key: "name" | "message", fallback: string): string => {
  try {
    const result = v.safeParse(v.string(), error[key]);
    return result.success ? result.output : fallback;
  } catch {
    return fallback;
  }
};

export const serializeArchiveErrorForLog = (error: Error | JsonInput) => {
  if (!(error instanceof Error)) {
    return {
      name: "NonErrorThrown",
      message: "A non-Error value was thrown",
    };
  }

  return {
    name: sanitizeLogValue(
      readErrorText(error, "name", "Error"),
      ORIGINAL_ERROR_NAME_MAX_LENGTH,
      "Error",
    ),
    message: sanitizeLogValue(
      readErrorText(error, "message", "Error message unavailable"),
      ORIGINAL_ERROR_MESSAGE_MAX_LENGTH,
      "Error message unavailable",
    ),
  };
};
const createArchiveReadError = (error: Error | JsonInput, details: JsonObject = {}) => {
  if (error instanceof NewsArchiveError) return error;
  if (error instanceof NewsDataError) {
    return new NewsArchiveError("archive-read", error.message, {
      ...details,
      dataStage: error.stage,
      dataDetails: error.details,
    });
  }
  return new NewsArchiveError("archive-read", "アーカイブの読み込みに失敗しました", {
    ...details,
    originalError: serializeArchiveErrorForLog(asLoggableError(error)),
  });
};

const readObjectText = async (object: R2ObjectBody, sourceKey: string) => {
  try {
    return await object.text();
  } catch (error) {
    throw createArchiveReadError(asLoggableError(error), { sourceKey });
  }
};

type ArchiveSource = {
  text: string;
  sourceKey: string;
  etag: string | null;
  currentExists: boolean;
};

const readArchiveSource = async (bucket: R2Bucket): Promise<ArchiveSource> => {
  let currentObject;
  try {
    currentObject = await bucket.get(CURRENT_ARCHIVE_KEY);
  } catch (error) {
    throw createArchiveReadError(asLoggableError(error), { sourceKey: CURRENT_ARCHIVE_KEY });
  }

  if (currentObject) {
    return {
      text: await readObjectText(currentObject, CURRENT_ARCHIVE_KEY),
      sourceKey: CURRENT_ARCHIVE_KEY,
      etag: currentObject.etag,
      currentExists: true,
    };
  }

  let legacyObject;
  try {
    legacyObject = await bucket.get(LEGACY_ARCHIVE_KEY);
  } catch (error) {
    throw createArchiveReadError(asLoggableError(error), { sourceKey: LEGACY_ARCHIVE_KEY });
  }
  if (!legacyObject) {
    throw new NewsArchiveError("archive-read", "累積アーカイブが見つかりません", {
      sourceKey: LEGACY_ARCHIVE_KEY,
    });
  }

  return {
    text: await readObjectText(legacyObject, LEGACY_ARCHIVE_KEY),
    sourceKey: LEGACY_ARCHIVE_KEY,
    etag: null,
    currentExists: false,
  };
};

const parseArchiveText = (text: string, sourceKey: string) => {
  let parsed: JsonInput;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new NewsArchiveError("archive-read", "アーカイブJSONの解析に失敗しました", { sourceKey });
  }

  try {
    return validateParsedStoredNewsDocumentStructure(parsed);
  } catch (error) {
    throw createArchiveReadError(asLoggableError(error), { sourceKey });
  }
};

export const readArchive = async (bucket: R2Bucket): Promise<ArchiveReadResult> => {
  const source = await readArchiveSource(bucket);
  return {
    document: parseArchiveText(source.text, source.sourceKey),
    text: source.text,
    sourceKey: source.sourceKey,
    etag: source.etag,
    currentExists: source.currentExists,
  };
};

export const readNewsArchive = readArchive;

export const readArchiveDocument = async (bucket: R2Bucket): Promise<ArchiveDocumentReadResult> => {
  const archive = await readArchive(bucket);
  return {
    document: archive.document,
    sourceKey: archive.sourceKey,
    etag: archive.etag,
    currentExists: archive.currentExists,
  };
};

const readOfficialFetchState = async (bucket: R2Bucket): Promise<OfficialFetchStateRead> => {
  let object: R2ObjectBody | null;
  try {
    object = await bucket.get(OFFICIAL_FETCH_STATE_KEY);
  } catch {
    return { state: null, objectEtag: null, status: "unavailable" };
  }
  if (!object) return { state: null, objectEtag: null, status: "missing" };

  let parsed: JsonInput;
  try {
    parsed = JSON.parse(await object.text());
  } catch {
    return { state: null, objectEtag: object.etag, status: "invalid" };
  }

  const legacy = v.safeParse(legacyOfficialFetchStateSchema, parsed);
  if (legacy.success) {
    return { state: legacy.output, objectEtag: object.etag, status: "valid" };
  }
  const current = v.safeParse(officialFetchStateSchema, parsed);
  return current.success
    ? { state: current.output, objectEtag: object.etag, status: "valid" }
    : { state: null, objectEtag: object.etag, status: "invalid" };
};

export const readOfficialCheckState = async (bucket: R2Bucket): Promise<OfficialCheckStateRead> => {
  let object: R2ObjectBody | null;
  try {
    object = await bucket.get(OFFICIAL_CHECK_STATE_KEY);
  } catch {
    return { state: null, objectEtag: null, status: "unavailable" };
  }
  if (!object) return { state: null, objectEtag: null, status: "missing" };

  let parsed: JsonInput;
  try {
    parsed = JSON.parse(await object.text());
  } catch {
    return { state: null, objectEtag: object.etag, status: "invalid" };
  }

  const result = v.safeParse(officialCheckStateSchema, parsed);
  return result.success
    ? { state: result.output, objectEtag: object.etag, status: "valid" }
    : { state: null, objectEtag: object.etag, status: "invalid" };
};

export const readOfficialFetchEligibility = async (
  bucket: R2Bucket,
): Promise<OfficialFetchEligibility> => {
  const [stateResult, currentResult] = await Promise.allSettled([
    readOfficialFetchState(bucket),
    bucket.head(CURRENT_ARCHIVE_KEY),
  ]);
  const stateRead =
    stateResult.status === "fulfilled"
      ? stateResult.value
      : { state: null, objectEtag: null, status: "unavailable" as const };
  const currentObject = currentResult.status === "fulfilled" ? currentResult.value : null;
  const currentEtag = currentObject?.etag ?? null;
  const currentEtagMatchedState =
    stateRead.state !== null &&
    currentObject !== null &&
    stateRead.state.currentEtag === currentEtag;
  return {
    state: stateRead.state,
    officialCheckedAt:
      currentEtagMatchedState && stateRead.state?.version === OFFICIAL_FETCH_STATE_VERSION
        ? stateRead.state.checkedAt
        : null,
    stateObjectEtag: stateRead.objectEtag,
    stateStatus: stateRead.status,
    currentEtag,
    currentExists: currentObject !== null,
    currentEtagMatchedState,
    ifNoneMatch: currentEtagMatchedState ? (stateRead.state?.officialEtag ?? null) : null,
  };
};

const isR2ObjectBody = (object: R2Object | R2ObjectBody | null): object is R2ObjectBody =>
  object !== null && "body" in object;

export type CurrentArchiveReadBreakdown = {
  archiveBodyReadDurationMs: number;
  archiveJsonParseDurationMs: number;
  archiveValidationDurationMs: number;
};

export const readCurrentArchiveDocumentIfEtag = async (
  bucket: R2Bucket,
  etag: string,
  breakdown?: CurrentArchiveReadBreakdown,
): Promise<ArchiveDocumentReadResult | null> => {
  let object: R2Object | R2ObjectBody | null;
  try {
    object = await bucket.get(CURRENT_ARCHIVE_KEY, { onlyIf: { etagMatches: etag } });
  } catch (error) {
    throw createArchiveReadError(asLoggableError(error), { sourceKey: CURRENT_ARCHIVE_KEY });
  }
  if (!isR2ObjectBody(object) || object.etag !== etag) return null;
  if (!breakdown) {
    const text = await readObjectText(object, CURRENT_ARCHIVE_KEY);
    return {
      document: parseArchiveText(text, CURRENT_ARCHIVE_KEY),
      sourceKey: CURRENT_ARCHIVE_KEY,
      etag: object.etag,
      currentExists: true,
    };
  }
  const bodyReadStartedAt = performance.now();
  let text: string;
  try {
    text = await readObjectText(object, CURRENT_ARCHIVE_KEY);
  } finally {
    breakdown.archiveBodyReadDurationMs += performance.now() - bodyReadStartedAt;
  }
  let parsed: JsonInput;
  const parseStartedAt = performance.now();
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new NewsArchiveError("archive-read", "アーカイブJSONの解析に失敗しました", {
      sourceKey: CURRENT_ARCHIVE_KEY,
    });
  } finally {
    breakdown.archiveJsonParseDurationMs += performance.now() - parseStartedAt;
  }
  const validationStartedAt = performance.now();
  try {
    const document = validateParsedStoredNewsDocumentStructure(parsed);
    return {
      document,
      sourceKey: CURRENT_ARCHIVE_KEY,
      etag: object.etag,
      currentExists: true,
    };
  } catch (error) {
    throw createArchiveReadError(asLoggableError(error), { sourceKey: CURRENT_ARCHIVE_KEY });
  } finally {
    breakdown.archiveValidationDurationMs += performance.now() - validationStartedAt;
  }
};

export const readCurrentArchiveBodyIfEtag = async (
  bucket: R2Bucket,
  etag: string,
): Promise<R2ObjectBody | null> => {
  let object: R2Object | R2ObjectBody | null;
  try {
    object = await bucket.get(CURRENT_ARCHIVE_KEY, { onlyIf: { etagMatches: etag } });
  } catch (error) {
    throw createArchiveReadError(asLoggableError(error), { sourceKey: CURRENT_ARCHIVE_KEY });
  }
  return isR2ObjectBody(object) && object.etag === etag ? object : null;
};

const parseContentLength = (value: string | null): number | null => {
  if (value === null) return null;
  if (!/^\d+$/.test(value)) {
    throw new NewsArchiveError("official-fetch", "Content-Lengthが不正です");
  }
  const length = Number(value);
  if (!Number.isSafeInteger(length)) {
    throw new NewsArchiveError("official-fetch", "Content-Lengthが大きすぎます");
  }
  if (length > MAX_OFFICIAL_RESPONSE_BYTES) {
    throw new NewsArchiveError("official-fetch", "公式レスポンスがサイズ上限を超えています", {
      contentLength: length,
      maxBytes: MAX_OFFICIAL_RESPONSE_BYTES,
    });
  }
  return length;
};

export type OfficialFetchResult =
  | {
      status: "modified";
      document: StoredNewsDocument;
      byteLength: number;
      officialEtag: string | null;
      conditionalRequestUsed: boolean;
      checkedAt: string;
    }
  | {
      status: "not-modified";
      byteLength: 0;
      officialEtag: string;
      conditionalRequestUsed: true;
      checkedAt: string;
    };

export type OfficialFetchOptions = {
  ifNoneMatch?: string;
  clock?: () => number;
};

const getOfficialCheckedAt = (clock?: () => number) => {
  const date = new Date(clock?.() ?? Date.now());
  if (!Number.isFinite(date.getTime())) {
    throw new NewsArchiveError("official-fetch", "公式確認日時が不正です");
  }
  return date.toISOString();
};

const readResponseBody = async (
  response: Response,
): Promise<{ text: string; byteLength: number }> => {
  const contentLength = parseContentLength(response.headers.get("content-length"));
  if (!response.body) {
    throw new NewsArchiveError("official-fetch", "公式レスポンス本文がありません");
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let byteLength = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      byteLength += value.byteLength;
      if (byteLength > MAX_OFFICIAL_RESPONSE_BYTES) {
        await reader.cancel();
        throw new NewsArchiveError("official-fetch", "公式レスポンスがサイズ上限を超えています", {
          actualBytes: byteLength,
          maxBytes: MAX_OFFICIAL_RESPONSE_BYTES,
          contentLength,
        });
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return { text, byteLength };
  } catch (error) {
    if (error instanceof NewsArchiveError) throw error;
    throw new NewsArchiveError("official-fetch", "公式レスポンスの読み込みに失敗しました", {
      byteLength,
    });
  } finally {
    reader.releaseLock();
  }
};

export const fetchOfficialNews = async (
  fetcher: NewsFetcher,
  options: OfficialFetchOptions = {},
): Promise<OfficialFetchResult> => {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), OFFICIAL_FETCH_TIMEOUT_MS);
  const conditionalEtag = isStrongOfficialEtag(options.ifNoneMatch) ? options.ifNoneMatch : null;
  const conditionalRequestUsed = conditionalEtag !== null;
  try {
    let response: Response;
    try {
      const headers = conditionalEtag
        ? new Headers({ "If-None-Match": conditionalEtag })
        : undefined;
      const requestInit: RequestInit = { signal: controller.signal };
      if (headers) requestInit.headers = headers;
      response = await fetcher(OFFICIAL_NEWS_URL, requestInit);
    } catch {
      throw new NewsArchiveError(
        "official-fetch",
        controller.signal.aborted
          ? "公式お知らせの取得がタイムアウトしました"
          : "公式お知らせの取得に失敗しました",
      );
    }

    if (response.status === 304) {
      if (!conditionalRequestUsed) {
        throw new NewsArchiveError("official-fetch", "条件なしリクエストが304を返しました");
      }
      const responseEtag = response.headers.get("etag");
      if (responseEtag !== null && responseEtag !== conditionalEtag) {
        throw new NewsArchiveError("official-fetch", "304レスポンスのETagが一致しません");
      }
      const officialEtag = responseEtag ?? conditionalEtag;
      if (!isStrongOfficialEtag(officialEtag)) {
        throw new NewsArchiveError("official-fetch", "304レスポンスのETagが不正です");
      }
      return {
        status: "not-modified",
        byteLength: 0,
        officialEtag,
        conditionalRequestUsed: true,
        checkedAt: getOfficialCheckedAt(options.clock),
      };
    }
    if (response.status !== 200) {
      throw new NewsArchiveError("official-fetch", "公式お知らせのHTTPステータスが不正です", {
        status: response.status,
      });
    }

    let text: string;
    let byteLength: number;
    try {
      ({ text, byteLength } = await readResponseBody(response));
    } catch (error) {
      if (controller.signal.aborted) {
        throw new NewsArchiveError("official-fetch", "公式お知らせの取得がタイムアウトしました");
      }
      throw error;
    }
    let parsed: JsonInput;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new NewsArchiveError("official-parse", "公式お知らせJSONの解析に失敗しました", {
        byteLength,
      });
    }
    let document: StoredNewsDocument;
    try {
      document = validateParsedOfficialNewsDocumentStructure(parsed);
    } catch (error) {
      if (error instanceof NewsDataError && error.stage === "document-validation") {
        throw new NewsArchiveError("official-parse", "公式お知らせの構造が無効です", {
          byteLength,
        });
      }
      if (error instanceof NewsDataError) throw error;
      throw new NewsArchiveError("official-parse", "公式お知らせの検証に失敗しました", {
        byteLength,
      });
    }
    return {
      status: "modified",
      document,
      byteLength,
      officialEtag: response.headers.get("etag"),
      conditionalRequestUsed,
      checkedAt: getOfficialCheckedAt(options.clock),
    };
  } finally {
    clearTimeout(timeout);
  }
};

export const fetchNewsSource = fetchOfficialNews;

const getJapaneseDateParts = (timeMs: number) => {
  if (!Number.isFinite(timeMs)) {
    throw new NewsArchiveError("key-builder", "バックアップキーの日時が不正です");
  }
  const date = new Date(timeMs + 9 * 60 * 60 * 1000);
  if (!Number.isFinite(date.getTime())) {
    throw new NewsArchiveError("key-builder", "バックアップキーの日時が不正です");
  }
  return {
    year: String(date.getUTCFullYear()).padStart(4, "0"),
    month: String(date.getUTCMonth() + 1).padStart(2, "0"),
    day: String(date.getUTCDate()).padStart(2, "0"),
  };
};

export type BackupKeys = {
  dailyKey: string;
  monthlyKey: string;
};

export const buildBackupKeys = (timeMs: number): BackupKeys => {
  const { year, month, day } = getJapaneseDateParts(timeMs);
  const utcTimestamp = new Date(timeMs)
    .toISOString()
    .replace(/\.\d{3}Z$/, "Z")
    .replaceAll(":", "-");
  return {
    dailyKey: `daily/${year}/${month}/${day}/${utcTimestamp}.json`,
    monthlyKey: `monthly/${year}-${month}.json`,
  };
};

export const getBackupKeys = buildBackupKeys;

export type ArchiveLogger = {
  log: (event: JsonObject) => void;
  error: (event: JsonObject) => void;
};

export type NewsArchiveUpdateTrigger = "scheduled" | "queue" | "manual";

export type NewsArchiveUpdateDependencies = {
  dataBucket: R2Bucket;
  backupBucket: R2Bucket;
  cache: KVNamespace;
  fetcher?: NewsFetcher;
  nowMs: number;
  clock?: () => number;
  logger?: ArchiveLogger;
  trigger?: NewsArchiveUpdateTrigger;
  invalidateDisplayCache?: boolean;
};

export type MonthlyBackupStatus = "created" | "existing" | "not-checked";
export type EtagStateStatus = "saved" | "unchanged" | "unavailable" | "conflicted";
export type OfficialCheckStateStatus = EtagStateStatus;

export type NewsArchiveUpdateResult = {
  updated: boolean;
  sourceKey: string;
  beforeCount: number | null;
  officialCount: number | null;
  addedCount: number | null;
  updatedCount: number | null;
  mergedCount: number | null;
  officialResponseBytes: number;
  dailyBackupKey: string | null;
  monthlyBackupKey: string;
  monthlyBackupStatus: MonthlyBackupStatus;
  officialFetchStatus: "modified" | "not-modified";
  officialCheckedAt: string;
  conditionalRequestUsed: boolean;
  currentEtagMatchedState: boolean;
  officialBodyProcessed: boolean;
  etagStateStatus: EtagStateStatus;
  officialCheckStateStatus: OfficialCheckStateStatus;
  readEtag: string | null;
  updatedEtag: string | null;
  processingMs: number;
};

const defaultLogger: ArchiveLogger = {
  log: (event) => console.log(event),
  error: (event) => console.error(event),
};

const asArchiveError = (
  error: Error | JsonInput,
  fallbackStage: string,
  message: string,
  details: JsonObject = {},
) => {
  if (error instanceof NewsArchiveError) return error;
  if (error instanceof NewsDataError) {
    return new NewsArchiveError(error.stage || fallbackStage, error.message, {
      ...details,
      dataStage: error.stage,
      dataDetails: error.details,
    });
  }
  return new NewsArchiveError(fallbackStage, message, {
    ...details,
    originalError: serializeArchiveErrorForLog(asLoggableError(error)),
  });
};

const contentType = "application/json; charset=utf-8";
const createIfAbsentCondition = () => ({ etagDoesNotMatch: "*" });
const isObjectLockedByBucketPolicy = (error: Error | JsonInput) =>
  error instanceof Error && /\(10069\)\s*$/.test(error.message);

const putDailyBackup = async (bucket: R2Bucket, key: string, archiveText: string) => {
  let result: R2Object | null;
  try {
    result = await bucket.put(key, archiveText, {
      onlyIf: createIfAbsentCondition(),
      httpMetadata: { contentType },
    });
  } catch (error) {
    throw asArchiveError(
      asLoggableError(error),
      "daily-backup",
      "日次バックアップの保存に失敗しました",
    );
  }
  if (!result) {
    throw new NewsArchiveError("daily-backup", "日次バックアップキーが競合しました", {
      key,
    });
  }
};

const putCurrentArchive = async (
  bucket: R2Bucket,
  archive: ArchiveReadResult,
  mergedJson: string,
  newsCount: number,
) => {
  const onlyIf =
    archive.currentExists && archive.etag !== null
      ? { etagMatches: archive.etag }
      : createIfAbsentCondition();
  let result: R2Object | null;
  try {
    result = await bucket.put(CURRENT_ARCHIVE_KEY, mergedJson, {
      onlyIf,
      httpMetadata: { contentType },
      customMetadata: { newsCount: String(newsCount) },
    });
  } catch (error) {
    throw asArchiveError(
      asLoggableError(error),
      "archive-write",
      "累積アーカイブの更新に失敗しました",
    );
  }
  if (!result) {
    throw new NewsArchiveError("etag-conflict", "累積アーカイブの更新が競合しました");
  }
  return result.etag;
};

const hasMonthlyBackup = async (bucket: R2Bucket, key: string): Promise<boolean> => {
  try {
    return (await bucket.head(key)) !== null;
  } catch (error) {
    throw asArchiveError(
      asLoggableError(error),
      "monthly-backup",
      "月次バックアップの確認に失敗しました",
      {
        key,
      },
    );
  }
};

const putMonthlyBackup = async (
  bucket: R2Bucket,
  key: string,
  archiveValue: string | R2ObjectBody["body"],
  options: { monthlyMissingChecked?: boolean } = {},
): Promise<MonthlyBackupStatus> => {
  if (!options.monthlyMissingChecked && (await hasMonthlyBackup(bucket, key))) {
    return "existing";
  }

  let result: R2Object | null;
  try {
    result = await bucket.put(key, archiveValue, {
      onlyIf: createIfAbsentCondition(),
      httpMetadata: { contentType },
    });
  } catch (error) {
    if (isObjectLockedByBucketPolicy(asLoggableError(error))) return "existing";
    throw asArchiveError(
      asLoggableError(error),
      "monthly-backup",
      "月次バックアップの保存に失敗しました",
      {
        key,
      },
    );
  }
  return result ? "created" : "existing";
};

const saveOfficialFetchState = async (
  bucket: R2Bucket,
  officialEtag: string | null,
  currentEtag: string | null,
  checkedAt: string,
  previous: OfficialFetchStateRead,
): Promise<EtagStateStatus> => {
  if (
    !isStrongOfficialEtag(officialEtag) ||
    !isValidCurrentEtag(currentEtag) ||
    !isValidTimestamp(checkedAt)
  ) {
    return "unavailable";
  }
  if (
    previous.state?.version === OFFICIAL_FETCH_STATE_VERSION &&
    previous.state.officialEtag === officialEtag &&
    previous.state.currentEtag === currentEtag &&
    previous.state.checkedAt === checkedAt
  ) {
    return "unchanged";
  }
  if (previous.status === "unavailable" && previous.objectEtag === null) return "unavailable";

  const state: OfficialFetchState = {
    version: OFFICIAL_FETCH_STATE_VERSION,
    officialEtag,
    currentEtag,
    checkedAt,
  };
  const onlyIf = previous.objectEtag
    ? { etagMatches: previous.objectEtag }
    : { etagDoesNotMatch: "*" as const };
  try {
    const result = await bucket.put(OFFICIAL_FETCH_STATE_KEY, JSON.stringify(state), {
      onlyIf,
      httpMetadata: { contentType },
    });
    return result ? "saved" : "conflicted";
  } catch {
    return "unavailable";
  }
};

const trySaveOfficialCheckState = async (
  bucket: R2Bucket,
  checkedAt: string,
  previous: OfficialCheckStateRead,
): Promise<OfficialCheckStateStatus> => {
  if (!isValidTimestamp(checkedAt)) return "unavailable";
  const checkedAtMs = Date.parse(checkedAt);
  if (previous.state && Date.parse(previous.state.checkedAt) >= checkedAtMs) return "unchanged";
  if (previous.status === "unavailable" && previous.objectEtag === null) return "unavailable";

  const state: OfficialCheckState = {
    version: OFFICIAL_CHECK_STATE_VERSION,
    checkedAt,
  };
  const onlyIf = previous.objectEtag
    ? { etagMatches: previous.objectEtag }
    : { etagDoesNotMatch: "*" as const };
  try {
    const result = await bucket.put(OFFICIAL_CHECK_STATE_KEY, JSON.stringify(state), {
      onlyIf,
      httpMetadata: { contentType },
    });
    return result ? "saved" : "conflicted";
  } catch {
    return "unavailable";
  }
};

const OFFICIAL_CHECK_STATE_SAVE_ATTEMPTS = 3;

const saveOfficialCheckState = async (
  bucket: R2Bucket,
  checkedAt: string,
  previous: OfficialCheckStateRead,
): Promise<OfficialCheckStateStatus> => {
  let current = previous;
  for (let attempt = 0; attempt < OFFICIAL_CHECK_STATE_SAVE_ATTEMPTS; attempt += 1) {
    const result = await trySaveOfficialCheckState(bucket, checkedAt, current);
    if (result !== "conflicted" || attempt + 1 === OFFICIAL_CHECK_STATE_SAVE_ATTEMPTS) {
      return result;
    }
    current = await readOfficialCheckState(bucket);
  }
  return "conflicted";
};

export const updateOfficialCheckState = async (
  bucket: R2Bucket,
  checkedAt: string,
): Promise<OfficialCheckStateStatus> =>
  saveOfficialCheckState(bucket, checkedAt, await readOfficialCheckState(bucket));

export const updateNewsArchive = async (
  dependencies: NewsArchiveUpdateDependencies,
): Promise<NewsArchiveUpdateResult> => {
  const startedAt = dependencies.clock?.() ?? Date.now();
  const logger = dependencies.logger ?? defaultLogger;
  const fetcher = dependencies.fetcher ?? fetch;
  const backupKeys = buildBackupKeys(dependencies.nowMs);
  let archive: ArchiveReadResult | undefined;
  const [eligibility, initialCheckState] = await Promise.all([
    readOfficialFetchEligibility(dependencies.dataBucket),
    readOfficialCheckState(dependencies.dataBucket),
  ]);
  let previousState: OfficialFetchStateRead = {
    state: eligibility.state,
    objectEtag: eligibility.stateObjectEtag,
    status: eligibility.stateStatus,
  };
  let previousCheckState = initialCheckState;
  const refreshPreviousState = async () => {
    const [latest, latestCheckState] = await Promise.all([
      readOfficialFetchEligibility(dependencies.dataBucket),
      readOfficialCheckState(dependencies.dataBucket),
    ]);
    previousState = {
      state: latest.state,
      objectEtag: latest.stateObjectEtag,
      status: latest.stateStatus,
    };
    previousCheckState = latestCheckState;
  };

  const logResult = (result: NewsArchiveUpdateResult) => {
    logger.log({
      event: "news_archive_update",
      trigger: dependencies.trigger ?? "manual",
      executedAtUtc: new Date(dependencies.nowMs).toISOString(),
      updateStatus: result.updated ? "updated" : "unchanged",
      updated: result.updated,
      sourceKey: result.sourceKey,
      beforeCount: result.beforeCount,
      officialCount: result.officialCount,
      addedCount: result.addedCount,
      updatedCount: result.updatedCount,
      mergedCount: result.mergedCount,
      officialResponseBytes: result.officialResponseBytes,
      dailyBackupKey: result.dailyBackupKey,
      monthlyBackupKey: result.monthlyBackupKey,
      monthlyBackupStatus: result.monthlyBackupStatus,
      officialFetchStatus: result.officialFetchStatus,
      officialCheckedAt: result.officialCheckedAt,
      conditionalRequestUsed: result.conditionalRequestUsed,
      currentEtagMatchedState: result.currentEtagMatchedState,
      officialCheckStateStatus: result.officialCheckStateStatus,
      officialBodyProcessed: result.officialBodyProcessed,
      etagStateStatus: result.etagStateStatus,
      processingMs: result.processingMs,
    });
  };

  const completeNotModified = async (
    official: Extract<OfficialFetchResult, { status: "not-modified" }>,
  ): Promise<NewsArchiveUpdateResult | null> => {
    if (!eligibility.state || !eligibility.currentEtagMatchedState) return null;
    const currentStillMatches = async () => {
      try {
        return (
          ((await dependencies.dataBucket.head(CURRENT_ARCHIVE_KEY))?.etag ?? null) ===
          eligibility.currentEtag
        );
      } catch {
        return false;
      }
    };
    const deleteCreatedMonthly = async (status: MonthlyBackupStatus) => {
      if (status !== "created") return;
      try {
        await dependencies.backupBucket.delete(backupKeys.monthlyKey);
      } catch (error) {
        throw asArchiveError(
          asLoggableError(error),
          "monthly-backup",
          "月次バックアップの削除に失敗しました",
          {
            key: backupKeys.monthlyKey,
          },
        );
      }
    };
    const monthlyExists = await hasMonthlyBackup(dependencies.backupBucket, backupKeys.monthlyKey);
    if (monthlyExists) {
      if (!(await currentStillMatches())) return null;
      const etagStateStatus = await saveOfficialFetchState(
        dependencies.dataBucket,
        official.officialEtag,
        eligibility.currentEtag,
        official.checkedAt,
        previousState,
      );
      const officialCheckStateStatus = await saveOfficialCheckState(
        dependencies.dataBucket,
        official.checkedAt,
        previousCheckState,
      );
      if (!(await currentStillMatches())) return null;
      const processingMs = Math.max(0, (dependencies.clock?.() ?? Date.now()) - startedAt);
      const result: NewsArchiveUpdateResult = {
        updated: false,
        sourceKey: CURRENT_ARCHIVE_KEY,
        beforeCount: null,
        officialCount: null,
        addedCount: null,
        updatedCount: null,
        mergedCount: null,
        officialResponseBytes: official.byteLength,
        dailyBackupKey: null,
        monthlyBackupKey: backupKeys.monthlyKey,
        monthlyBackupStatus: "existing",
        officialFetchStatus: "not-modified",
        officialCheckedAt: official.checkedAt,
        conditionalRequestUsed: true,
        currentEtagMatchedState: true,
        officialBodyProcessed: false,
        etagStateStatus,
        officialCheckStateStatus,
        readEtag: eligibility.currentEtag,
        updatedEtag: eligibility.currentEtag,
        processingMs,
      };
      logResult(result);
      return result;
    }

    const currentObject = await readCurrentArchiveBodyIfEtag(
      dependencies.dataBucket,
      eligibility.state.currentEtag,
    );
    if (!currentObject || !(await currentStillMatches())) return null;
    const monthlyBackupStatus = await putMonthlyBackup(
      dependencies.backupBucket,
      backupKeys.monthlyKey,
      currentObject.body,
      { monthlyMissingChecked: true },
    );
    if (!(await currentStillMatches())) {
      await deleteCreatedMonthly(monthlyBackupStatus);
      return null;
    }
    const etagStateStatus = await saveOfficialFetchState(
      dependencies.dataBucket,
      official.officialEtag,
      eligibility.currentEtag,
      official.checkedAt,
      previousState,
    );
    const officialCheckStateStatus = await saveOfficialCheckState(
      dependencies.dataBucket,
      official.checkedAt,
      previousCheckState,
    );
    if (!(await currentStillMatches())) {
      await deleteCreatedMonthly(monthlyBackupStatus);
      return null;
    }
    const processingMs = Math.max(0, (dependencies.clock?.() ?? Date.now()) - startedAt);
    const result: NewsArchiveUpdateResult = {
      updated: false,
      sourceKey: CURRENT_ARCHIVE_KEY,
      beforeCount: null,
      officialCount: null,
      addedCount: null,
      updatedCount: null,
      mergedCount: null,
      officialResponseBytes: official.byteLength,
      dailyBackupKey: null,
      monthlyBackupKey: backupKeys.monthlyKey,
      monthlyBackupStatus,
      officialFetchStatus: "not-modified",
      officialCheckedAt: official.checkedAt,
      conditionalRequestUsed: true,
      currentEtagMatchedState: true,
      officialBodyProcessed: false,
      etagStateStatus,
      officialCheckStateStatus,
      readEtag: eligibility.currentEtag,
      updatedEtag: eligibility.currentEtag,
      processingMs,
    };
    logResult(result);
    return result;
  };

  const completeModified = async (
    official: Extract<OfficialFetchResult, { status: "modified" }>,
    archiveOverride?: ArchiveReadResult,
  ): Promise<NewsArchiveUpdateResult> => {
    archive = archiveOverride ?? (await readArchive(dependencies.dataBucket));
    const merged = mergeValidatedNewsDocument(archive.document, official.document, {
      officialOrigin: OFFICIAL_NEWS_ORIGIN,
      validateOfficialEntries: true,
    });
    const updated =
      !archive.currentExists || merged.stats.addedCount > 0 || merged.stats.updatedCount > 0;
    let dailyBackupKey: string | null = null;
    let updatedEtag: string | null = archive.currentExists ? archive.etag : null;
    let mergedJson: string | null = null;

    if (updated) {
      mergedJson = serializeSortedNewsDocument(merged.document).json;
      dailyBackupKey = backupKeys.dailyKey;
      await putDailyBackup(dependencies.backupBucket, dailyBackupKey, archive.text);
      updatedEtag = await putCurrentArchive(
        dependencies.dataBucket,
        archive,
        mergedJson,
        merged.stats.mergedCount,
      );
      const cacheDeletions = [
        Promise.resolve().then(() => dependencies.cache.delete(NEWS_ARCHIVE_SNAPSHOT_CACHE_KEY)),
      ];
      if (dependencies.invalidateDisplayCache !== false) {
        cacheDeletions.push(
          Promise.resolve().then(() => dependencies.cache.delete(NEWS_CACHE_KEY)),
          Promise.resolve().then(() => dependencies.cache.delete(NEWS_REFRESH_STATE_KEY)),
        );
      }
      const deletionResults = await Promise.allSettled(cacheDeletions);
      const failedDeletion = deletionResults.find(
        (result): result is PromiseRejectedResult => result.status === "rejected",
      );
      if (failedDeletion) {
        throw asArchiveError(
          asLoggableError(failedDeletion.reason),
          "cache-delete",
          "お知らせキャッシュの削除に失敗しました",
        );
      }
    }

    const monthlyBackupStatus = await putMonthlyBackup(
      dependencies.backupBucket,
      backupKeys.monthlyKey,
      mergedJson ?? archive.text,
    );
    const etagStateStatus = await saveOfficialFetchState(
      dependencies.dataBucket,
      official.officialEtag,
      updatedEtag,
      official.checkedAt,
      previousState,
    );
    const officialCheckStateStatus = await saveOfficialCheckState(
      dependencies.dataBucket,
      official.checkedAt,
      previousCheckState,
    );
    const processingMs = Math.max(0, (dependencies.clock?.() ?? Date.now()) - startedAt);
    const result: NewsArchiveUpdateResult = {
      updated,
      sourceKey: archive.sourceKey,
      beforeCount: merged.stats.beforeCount,
      officialCount: merged.stats.officialCount,
      addedCount: merged.stats.addedCount,
      updatedCount: merged.stats.updatedCount,
      mergedCount: merged.stats.mergedCount,
      officialResponseBytes: official.byteLength,
      dailyBackupKey,
      monthlyBackupKey: backupKeys.monthlyKey,
      monthlyBackupStatus,
      officialFetchStatus: "modified",
      officialCheckedAt: official.checkedAt,
      conditionalRequestUsed: official.conditionalRequestUsed,
      currentEtagMatchedState: eligibility.currentEtagMatchedState,
      officialBodyProcessed: true,
      etagStateStatus,
      officialCheckStateStatus,
      readEtag: archive.etag,
      updatedEtag,
      processingMs,
    };
    logResult(result);
    return result;
  };

  try {
    let official: OfficialFetchResult;
    if (eligibility.ifNoneMatch) {
      official = await fetchOfficialNews(fetcher, {
        ifNoneMatch: eligibility.ifNoneMatch,
        clock: dependencies.clock,
      });
      if (official.status === "not-modified") {
        const result = await completeNotModified(official);
        if (result) return result;
        await refreshPreviousState();
        const fullResults = await Promise.allSettled([
          readArchive(dependencies.dataBucket),
          fetchOfficialNews(fetcher, { clock: dependencies.clock }),
        ]);
        if (fullResults[0].status === "rejected") throw fullResults[0].reason;
        if (fullResults[1].status === "rejected") throw fullResults[1].reason;
        if (fullResults[1].value.status !== "modified") {
          throw new NewsArchiveError("official-fetch", "公式お知らせの応答形式が不正です");
        }
        return await completeModified(fullResults[1].value, fullResults[0].value);
      }
      return await completeModified(official);
    }

    const [archiveResult, officialResult] = await Promise.allSettled([
      readArchive(dependencies.dataBucket),
      fetchOfficialNews(fetcher, { clock: dependencies.clock }),
    ]);
    if (archiveResult.status === "rejected") throw archiveResult.reason;
    if (officialResult.status === "rejected") throw officialResult.reason;
    if (officialResult.value.status !== "modified") {
      throw new NewsArchiveError("official-fetch", "公式お知らせの応答形式が不正です");
    }
    return await completeModified(officialResult.value, archiveResult.value);
  } catch (error) {
    const archiveError = asArchiveError(
      asLoggableError(error),
      "archive-validation",
      "お知らせアーカイブの更新に失敗しました",
    );
    logger.error({
      event: "news_archive_update_failed",
      trigger: dependencies.trigger ?? "manual",
      stage: archiveError.stage,
      error: archiveError.message,
      details: archiveError.details,
      beforeCount: archive?.document.news.length ?? null,
    });
    throw archiveError;
  }
};

export const runNewsArchiveUpdate = updateNewsArchive;
