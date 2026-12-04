import 'dotenv/config';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { ZipArchive } from 'archiver';
import express from 'express';
import type {
  BatchExtractRequest,
  BatchExtractResponse,
  CapabilitiesResponse,
  ExtractionJob,
  InstagramFetchScope,
  MediaItem,
  ZipDownloadRequest,
} from './src/types.ts';
import { classifyUrl } from './src/utils/urlParser.ts';
import { extractInstagramUrl } from './server/extractors/instagram.ts';
import {
  detectInstaloaderRuntime,
  ensureInstaloaderRuntime,
  verifyInstagramSession,
} from './server/extractors/instaloaderBridge.ts';
import { extractRedditUrl } from './server/extractors/reddit.ts';
import {
  extractRedgifsClipUrlsById,
  extractRedgifsIdFromUrl,
  extractRedgifsUrl,
} from './server/extractors/redgifs.ts';
import {
  safeFetch,
  sanitizeFilename,
  sanitizeFolderSegment,
} from './server/security.ts';

const PORT = Number(process.env.PORT) || 3000;
const MAX_BATCH_URLS = 25;
const MAX_ZIP_ITEMS = 150;
const MAX_ZIP_VIDEO_ITEMS = 12;
const MAX_PROFILE_LIMIT = 500;
const PLATFORM_OPTIMAL_PAGE_SIZE = {
  reddit: 100,
  redgifs: 80,
  instagram: 30,
} as const;
const EXTRACT_CONCURRENCY = 4;
const ZIP_FETCH_CONCURRENCY = 6;
const ALREADY_COMPRESSED_EXT_RE = /\.(mp4|webm|jpg|jpeg|png|webp|gif)$/i;
const ALLOWED_PROXY_CONTENT_TYPES = [
  'image/',
  'video/',
  'application/octet-stream',
];

function sanitizeInstagramSessionHeader(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  let val = raw.trim();
  if (val.toLowerCase().startsWith('sessionid=')) {
    val = val.slice(10).trim();
  }
  if (val.includes(';')) {
    val = val.split(';', 1)[0].trim();
  }
  if (!val || val.length > 512 || /[\r\n\0\s]/.test(val)) {
    return undefined;
  }
  return val;
}

function buildUpstreamMediaHeaders(mediaUrl: string): Record<string, string> {
  const headers: Record<string, string> = {
    'User-Agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
    Accept: 'image/avif,image/webp,image/apng,image/*,video/*,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9',
  };
  try {
    const host = new URL(mediaUrl).hostname.toLowerCase();
    if (host === 'redgifs.com' || host.endsWith('.redgifs.com')) {
      headers.Referer = 'https://www.redgifs.com/';
      headers.Origin = 'https://www.redgifs.com';
    } else if (
      host === 'cdninstagram.com' ||
      host.endsWith('.cdninstagram.com') ||
      host === 'fbcdn.net' ||
      host.endsWith('.fbcdn.net') ||
      host === 'instagram.com' ||
      host.endsWith('.instagram.com')
    ) {
      headers.Referer = 'https://www.instagram.com/';
    } else if (
      host === 'redd.it' ||
      host.endsWith('.redd.it') ||
      host === 'redditmedia.com' ||
      host.endsWith('.redditmedia.com') ||
      host === 'reddit.com' ||
      host.endsWith('.reddit.com')
    ) {
      headers.Referer = 'https://www.reddit.com/';
    }
  } catch {
    // ignore
  }
  return headers;
}

function inferExtensionFromContentType(
  contentType: string,
  fallbackExt: string,
): string {
  const mime = contentType.split(';', 1)[0].trim().toLowerCase();
  if (mime === 'video/mp4') return 'mp4';
  if (mime === 'video/webm') return 'webm';
  if (mime === 'image/jpeg' || mime === 'image/jpg') return 'jpg';
  if (mime === 'image/png') return 'png';
  if (mime === 'image/webp') return 'webp';
  if (mime === 'image/gif') return 'gif';
  return fallbackExt;
}

function alignFilenameWithContentType(
  rawFilename: string,
  contentType: string,
  fallbackExt: string,
): string {
  const inferred = inferExtensionFromContentType(contentType, '');
  const safeBase = sanitizeFilename(rawFilename, inferred || fallbackExt);
  if (!inferred) return safeBase;
  const currentExt = safeBase.split('.').pop()?.toLowerCase() || '';
  if (
    currentExt === inferred ||
    (currentExt === 'jpeg' && inferred === 'jpg')
  ) {
    return safeBase;
  }
  const stem = safeBase.replace(/\.[^.]+$/, '');
  return sanitizeFilename(`${stem}.${inferred}`, inferred);
}

function getAlternateRedditImageExtUrl(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.hostname.toLowerCase() !== 'i.redd.it') return null;
    if (/\.jpg$/i.test(parsed.pathname)) {
      parsed.pathname = parsed.pathname.replace(/\.jpg$/i, '.jpeg');
      return parsed.toString();
    }
    if (/\.jpeg$/i.test(parsed.pathname)) {
      parsed.pathname = parsed.pathname.replace(/\.jpeg$/i, '.jpg');
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

function getLowerResRedditVideoUrls(rawUrl: string): string[] {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.hostname.toLowerCase() !== 'v.redd.it') return [];
    const match = parsed.pathname.match(/^(.*\/)(CMAF|DASH)_(\d+)\.mp4$/i);
    if (!match) return [];
    const [, prefix, variant, resStr] = match;
    const currentRes = Number(resStr);
    const ladder = [1080, 720, 480, 360];
    const altVariant = variant.toUpperCase() === 'CMAF' ? 'DASH' : 'CMAF';
    const candidates: string[] = [];

    // Try alternate container at same resolution first (handles CMAF<->DASH mismatch)
    const sameResAlt = new URL(parsed.toString());
    sameResAlt.pathname = `${prefix}${altVariant}_${currentRes}.mp4`;
    candidates.push(sameResAlt.toString());

    for (const nextRes of ladder) {
      if (nextRes >= currentRes) continue;
      const sameVar = new URL(parsed.toString());
      sameVar.pathname = `${prefix}${variant.toUpperCase()}_${nextRes}.mp4`;
      candidates.push(sameVar.toString());

      const altVar = new URL(parsed.toString());
      altVar.pathname = `${prefix}${altVariant}_${nextRes}.mp4`;
      candidates.push(altVar.toString());
    }
    return candidates;
  } catch {
    return [];
  }
}

async function runWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let cursor = 0;

  async function next() {
    while (cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      results[idx] = await worker(items[idx]);
    }
  }

  const workers = Array.from({ length: Math.min(limit, items.length) }, () => next());
  await Promise.all(workers);
  return results;
}

async function startServer() {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '1mb' }));

  // 1. Server Connector Capabilities (Booleans only, never exposes secrets)
  app.get('/api/capabilities', (_req, res) => {
    const instaloaderRuntime = detectInstaloaderRuntime();
    const payload: CapabilitiesResponse = {
      redditPublic: true,
      redgifsPublic: true,
      instagramPublic: true,
      instagramInstaloaderAvailable: instaloaderRuntime.available,
      instagramInstaloaderVersion: instaloaderRuntime.version,
      maxBatchUrls: MAX_BATCH_URLS,
      maxZipItems: MAX_ZIP_ITEMS,
      maxZipVideoItems: MAX_ZIP_VIDEO_ITEMS,
      maxProfileLimit: MAX_PROFILE_LIMIT,
    };
    res.setHeader('Cache-Control', 'no-store');
    res.json(payload);
  });

  // 1b. Ephemeral Instagram Session Verification (never stored, never logged, never echoed)
  app.post('/api/instagram/session/verify', async (req, res) => {
    const sessionId = sanitizeInstagramSessionHeader(req.header('x-instagram-session'));
    if (!sessionId) {
      res.status(400).json({ ok: false, error: 'Provide a valid Instagram sessionid cookie value.' });
      return;
    }

    try {
      const verified = await verifyInstagramSession(sessionId);
      res.setHeader('Cache-Control', 'no-store');
      if (!verified.ok) {
        res.status(401).json({
          ok: false,
          error:
            verified.error ||
            'Instagram rejected or expired this sessionid cookie.',
        });
        return;
      }
      res.json({ ok: true, username: verified.username });
    } catch {
      res.status(502).json({
        ok: false,
        error: 'Unable to verify Instagram session right now.',
      });
    }
  });

  // 2. Single, Profile (Paginated) & Bulk URL Extraction
  app.post('/api/extract/batch', async (req, res) => {
    const body = req.body as Partial<BatchExtractRequest> | undefined;
    if (!body || !Array.isArray(body.urls) || body.urls.length === 0) {
      res.status(400).json({ error: 'Provide at least one Instagram, Reddit, or RedGIFs URL.' });
      return;
    }

    const rawUrls = body.urls
      .filter((u): u is string => typeof u === 'string' && u.trim().length > 0)
      .slice(0, MAX_BATCH_URLS);

    if (rawUrls.length === 0) {
      res.status(400).json({ error: 'No valid URL strings provided.' });
      return;
    }

    const explicitLimit =
      typeof body.subredditLimit === 'number' && Number.isFinite(body.subredditLimit)
        ? Math.min(Math.max(Math.floor(body.subredditLimit), 1), MAX_PROFILE_LIMIT)
        : undefined;
    const profileSort =
      body.subredditSort === 'top' || body.subredditSort === 'hot'
        ? body.subredditSort
        : 'new';
    const cursor =
      typeof body.cursor === 'string' && body.cursor.length <= 16384
        ? body.cursor
        : undefined;
    const pageNumber =
      typeof body.pageNumber === 'number' &&
      Number.isInteger(body.pageNumber) &&
      body.pageNumber >= 1 &&
      body.pageNumber <= 500
        ? body.pageNumber
        : 1;

    const instagramSessionId = sanitizeInstagramSessionHeader(
      req.header('x-instagram-session'),
    );
    const ALLOWED_IG_SCOPES = new Set<InstagramFetchScope>([
      'all',
      'photo',
      'video',
      'reel',
      'dp',
      'highlight',
      'story',
    ]);
    const instagramScope: InstagramFetchScope =
      typeof body.instagramScope === 'string' &&
      ALLOWED_IG_SCOPES.has(body.instagramScope as InstagramFetchScope)
        ? (body.instagramScope as InstagramFetchScope)
        : 'all';

    const results = await runWithConcurrency(
      rawUrls,
      EXTRACT_CONCURRENCY,
      async (rawUrl): Promise<{ job: ExtractionJob; items: MediaItem[] }> => {
        const jobId = crypto.randomUUID();
        const classified = classifyUrl(rawUrl);

        if (!classified.valid || !classified.platform) {
          return {
            job: {
              id: jobId,
              sourceUrl: rawUrl,
              platform: classified.platform,
              contentType: classified.contentType,
              contentLabel: classified.label,
              status: 'error',
              message: classified.reason || 'Unsupported URL format.',
              itemCount: 0,
            },
            items: [],
          };
        }

        const effectiveCursor = rawUrls.length === 1 ? cursor : undefined;
        const pageLimit =
          explicitLimit ?? PLATFORM_OPTIMAL_PAGE_SIZE[classified.platform];

        if (classified.platform === 'reddit') {
          return extractRedditUrl(
            classified.normalized,
            classified.contentType,
            jobId,
            pageLimit,
            profileSort,
            effectiveCursor,
            pageNumber,
          );
        }

        if (classified.platform === 'redgifs') {
          return extractRedgifsUrl(
            classified.normalized,
            classified.contentType,
            jobId,
            pageLimit,
            profileSort,
            effectiveCursor,
            pageNumber,
          );
        }

        return extractInstagramUrl(
          classified.normalized,
          classified.contentType,
          jobId,
          pageLimit,
          effectiveCursor,
          pageNumber,
          instagramSessionId,
          instagramScope,
        );
      },
    );

    const responsePayload: BatchExtractResponse = {
      jobs: results.map((r) => r.job),
      items: results.flatMap((r) => r.items),
      processedAt: new Date().toISOString(),
    };

    res.setHeader('Cache-Control', 'no-store');
    res.json(responsePayload);
  });

  // 3. Stateless Media Stream Proxy (for thumbnail previews & direct single-file downloads)
  app.get('/api/proxy', async (req, res) => {
    const rawUrl = typeof req.query.url === 'string' ? req.query.url : '';
    const isDownload = req.query.download === '1' || req.query.download === 'true';
    const requestedName =
      typeof req.query.filename === 'string' ? req.query.filename : 'pulldeck_media';

    if (!rawUrl) {
      res.status(400).json({ error: 'Missing media URL.' });
      return;
    }

    try {
      let { response } = await safeFetch(
        rawUrl,
        'media',
        {
          headers: buildUpstreamMediaHeaders(rawUrl),
        },
        15000,
      );

      if (response.status === 404) {
        const altRedditUrl = getAlternateRedditImageExtUrl(rawUrl);
        if (altRedditUrl) {
          await response.body?.cancel().catch(() => {});
          ({ response } = await safeFetch(
            altRedditUrl,
            'media',
            {
              headers: buildUpstreamMediaHeaders(altRedditUrl),
            },
            15000,
          ));
        }
      }

      if (!response.ok || !response.body) {
        res.status(502).json({ error: `Upstream media host returned HTTP ${response.status}.` });
        return;
      }

      const contentType = (
        response.headers.get('content-type') || 'application/octet-stream'
      ).toLowerCase();

      const allowedType = ALLOWED_PROXY_CONTENT_TYPES.some((prefix) =>
        contentType.startsWith(prefix),
      );
      if (!allowedType) {
        await response.body.cancel().catch(() => {});
        res.status(415).json({ error: 'Upstream host did not return a valid media stream.' });
        return;
      }

      const contentLength = Number(response.headers.get('content-length') || 0);
      if (contentLength > 80 * 1024 * 1024) {
        await response.body.cancel().catch(() => {});
        res.status(413).json({ error: 'Media asset exceeds the 80 MB single-file proxy limit.' });
        return;
      }

      res.setHeader('Content-Type', contentType);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', isDownload ? 'no-store' : 'private, max-age=300');

      if (contentLength > 0) {
        res.setHeader('Content-Length', String(contentLength));
      }

      if (isDownload) {
        const safeName = alignFilenameWithContentType(
          requestedName,
          contentType,
          inferExtensionFromContentType(contentType, 'jpg'),
        );
        res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
      }

      const nodeStream = Readable.fromWeb(
        response.body as unknown as WebReadableStream,
      );
      nodeStream.on('error', () => {
        if (!res.headersSent) {
          res.status(502).end();
        } else {
          res.end();
        }
      });
      nodeStream.pipe(res);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Unable to stream media asset.',
      });
    }
  });

  // 4. On-the-Fly Stateless ZIP Bundle Streamer
  app.post('/api/download/zip', async (req, res) => {
    const body = req.body as Partial<ZipDownloadRequest> | undefined;
    if (!body || !Array.isArray(body.items) || body.items.length === 0) {
      res.status(400).json({ error: 'Select at least one media item to bundle.' });
      return;
    }

    // Prevent Node/Express idle timeout during multi-video HD ZIP assembly
    req.setTimeout(5 * 60 * 1000);
    res.setTimeout(5 * 60 * 1000);

    const items = body.items.slice(0, MAX_ZIP_ITEMS);
    const organizeByFolder = body.options?.organizeByFolder !== false;
    const includeMetadataJson = Boolean(body.options?.includeMetadataJson);
    const safePartLabel =
      typeof body.partLabel === 'string'
        ? body.partLabel.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32)
        : '';

    const extractCleanUser = (
      item: Pick<ZipDownloadRequest['items'][number], 'author' | 'sourceContainer'>,
    ): string => {
      for (const candidate of [item.author, item.sourceContainer]) {
        const raw = (candidate || '').trim();
        if (!raw) continue;
        const stripped = raw
          .replace(/^@+/, '')
          .replace(/^u\//i, '')
          .replace(/^r\//i, '');
        if (
          !stripped ||
          /^\[?deleted\]?$/i.test(stripped) ||
          stripped.toLowerCase() === 'unknown'
        ) {
          continue;
        }
        const cleaned = stripped
          .replace(/[^a-zA-Z0-9._-]+/g, '_')
          .replace(/_+/g, '_')
          .replace(/^[._-]+|[._-]+$/g, '')
          .slice(0, 32);
        if (cleaned) return cleaned;
      }
      return '';
    };

    const seenNames = new Set<string>();
    const uniqueNames: string[] = [];
    for (const item of items) {
      const cleaned = extractCleanUser(item);
      if (!cleaned) continue;
      const lower = cleaned.toLowerCase();
      if (!seenNames.has(lower)) {
        seenNames.add(lower);
        uniqueNames.push(cleaned);
      }
    }
    const userSlug =
      uniqueNames.length === 0
        ? 'pulldeck'
        : uniqueNames.length === 1
          ? uniqueNames[0]
          : uniqueNames.length === 2
            ? `${uniqueNames[0]}_${uniqueNames[1]}`.slice(0, 56)
            : `${uniqueNames[0]}_${uniqueNames[1]}_plus${uniqueNames.length - 2}`.slice(0, 56);

    const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const archiveFilename = safePartLabel
      ? `${userSlug}-${safePartLabel}-${timestamp}.zip`
      : `${userSlug}-bundle-${timestamp}.zip`;

    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${archiveFilename}"`);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');

    const archive = new ZipArchive({ zlib: { level: 3 } });
    archive.on('error', () => {
      if (!res.headersSent) {
        res.status(500).json({ error: 'Failed while packaging ZIP stream.' });
      } else {
        res.end();
      }
    });
    archive.pipe(res);

    const instagramSessionId = sanitizeInstagramSessionHeader(
      req.header('x-instagram-session'),
    );
    const zipAbort = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) {
        zipAbort.abort();
      }
    });

    const usedPaths = new Set<string>();
    const manifestEntries: Array<Record<string, unknown>> = [];
    const skippedNotes: string[] = [];
    const MAX_SINGLE_ZIP_FILE_BYTES = 200 * 1024 * 1024;
    const MAX_TOTAL_ZIP_BYTES = 750 * 1024 * 1024;
    let totalBundledBytes = 0;

    // Share one Instagram post re-hydration promise per sourceUrl across slides in the same ZIP
    const instagramRefreshCache = new Map<string, Promise<MediaItem[]>>();

    async function refreshInstagramPostItems(sourceUrl: string): Promise<MediaItem[]> {
      if (!sourceUrl) return [];
      const classified = classifyUrl(sourceUrl);
      if (
        !classified.valid ||
        classified.platform !== 'instagram' ||
        (classified.contentType !== 'ig_post' && classified.contentType !== 'ig_reel')
      ) {
        return [];
      }
      const cacheKey = classified.normalized;
      let pending = instagramRefreshCache.get(cacheKey);
      if (!pending) {
        pending = extractInstagramUrl(
          classified.normalized,
          classified.contentType,
          'zip-refresh',
          10,
          undefined,
          1,
          instagramSessionId,
          'all',
        )
          .then((res) => res.items)
          .catch(() => []);
        instagramRefreshCache.set(cacheKey, pending);
      }
      return pending;
    }

    function pickRefreshedInstagramUrl(
      refreshedItems: MediaItem[],
      item: ZipDownloadRequest['items'][number],
    ): string | null {
      if (refreshedItems.length === 0) return null;
      if (typeof item.indexInGroup === 'number' && item.indexInGroup >= 1) {
        const byIndex = refreshedItems.find(
          (r) => r.indexInGroup === item.indexInGroup && r.mediaType === item.mediaType,
        );
        if (byIndex?.mediaUrl) return byIndex.mediaUrl;
        const byIndexAny = refreshedItems.find(
          (r) => r.indexInGroup === item.indexInGroup,
        );
        if (byIndexAny?.mediaUrl) return byIndexAny.mediaUrl;
      }
      // Fallback: match slide index encoded in filename (e.g. user_shortcode_02.jpg)
      const slideMatch = item.filename.match(/_(\d{2})\.[^.]+$/);
      if (slideMatch) {
        const slideIdx = Number(slideMatch[1]);
        const bySlide = refreshedItems.find((r) => r.indexInGroup === slideIdx);
        if (bySlide?.mediaUrl) return bySlide.mediaUrl;
      }
      const byType = refreshedItems.find((r) => r.mediaType === item.mediaType);
      return byType?.mediaUrl || refreshedItems[0]?.mediaUrl || null;
    }

    async function fetchMediaBufferWithRetry(
      item: ZipDownloadRequest['items'][number],
    ): Promise<
      | { ok: true; buffer: Buffer; contentType: string }
      | { ok: false; reason: string }
    > {
      let targetUrl = item.mediaUrl;
      let refreshedRedgifs = false;
      let redgifsSdFallbackUrl: string | null = null;
      let triedRedgifsSd = false;
      let refreshedInstagram = false;
      let triedAltRedditExt = false;
      const redditVideoFallbacks = getLowerResRedditVideoUrls(item.mediaUrl);
      let redditVideoFallbackIdx = 0;

      for (let attempt = 0; attempt < 3; attempt += 1) {
        if (zipAbort.signal.aborted || res.destroyed) {
          return { ok: false, reason: 'cancelled' };
        }
        try {
          const { response, finalUrl } = await safeFetch(
            targetUrl,
            'media',
            {
              headers: buildUpstreamMediaHeaders(targetUrl),
            },
            45000,
            4,
            zipAbort.signal,
          );

          // Skip Imgur deleted placeholder redirects
          if (finalUrl.toLowerCase().includes('/removed.')) {
            await response.body?.cancel().catch(() => {});
            return { ok: false, reason: 'removed upstream' };
          }

          // Reddit gallery images on i.redd.it may live at .jpeg instead of .jpg (or vice versa)
          if (response.status === 404 && !triedAltRedditExt) {
            const altUrl = getAlternateRedditImageExtUrl(targetUrl);
            if (altUrl) {
              await response.body?.cancel().catch(() => {});
              triedAltRedditExt = true;
              targetUrl = altUrl;
              attempt -= 1;
              continue;
            }
          }

          // Reddit v.redd.it video fallback ladder (CMAF<->DASH, 1080->720->480->360)
          if (
            (response.status === 403 || response.status === 404) &&
            redditVideoFallbackIdx < redditVideoFallbacks.length
          ) {
            await response.body?.cancel().catch(() => {});
            targetUrl = redditVideoFallbacks[redditVideoFallbackIdx];
            redditVideoFallbackIdx += 1;
            attempt -= 1;
            continue;
          }

          // RedGIFs CDN URLs have signed expiring tokens; refresh via API and allow HD -> SD fallback
          const isRedgifsMedia =
            item.platform === 'redgifs' ||
            /redgifs\.com/i.test(item.sourceUrl || '') ||
            /redgifs\.com/i.test(targetUrl);
          if (
            !response.ok &&
            (response.status === 401 ||
              response.status === 403 ||
              response.status === 404 ||
              response.status === 410) &&
            isRedgifsMedia
          ) {
            await response.body?.cancel().catch(() => {});
            if (!refreshedRedgifs) {
              refreshedRedgifs = true;
              const gifId =
                extractRedgifsIdFromUrl(item.sourceUrl || '') ||
                extractRedgifsIdFromUrl(targetUrl);
              if (gifId) {
                const fresh = await extractRedgifsClipUrlsById(gifId, zipAbort.signal);
                if (fresh) {
                  if (fresh.sd) redgifsSdFallbackUrl = fresh.sd;
                  const nextUrl =
                    fresh.hd && fresh.hd !== targetUrl ? fresh.hd : fresh.sd;
                  if (nextUrl && nextUrl !== targetUrl) {
                    if (nextUrl === fresh.sd) triedRedgifsSd = true;
                    targetUrl = nextUrl;
                    attempt -= 1;
                    continue;
                  }
                }
              }
            }
            if (!triedRedgifsSd && redgifsSdFallbackUrl && redgifsSdFallbackUrl !== targetUrl) {
              triedRedgifsSd = true;
              targetUrl = redgifsSdFallbackUrl;
              attempt -= 1;
              continue;
            }
          }

          // Instagram signed CDN URLs expire during long scans or multi-part ZIPs; refresh once on demand
          if (
            !response.ok &&
            !refreshedInstagram &&
            item.platform === 'instagram' &&
            (response.status === 401 ||
              response.status === 403 ||
              response.status === 404 ||
              response.status === 410)
          ) {
            await response.body?.cancel().catch(() => {});
            refreshedInstagram = true;
            const refreshedItems = await refreshInstagramPostItems(item.sourceUrl);
            const freshUrl = pickRefreshedInstagramUrl(refreshedItems, item);
            if (freshUrl && freshUrl !== targetUrl) {
              targetUrl = freshUrl;
              attempt -= 1;
              continue;
            }
          }

          if (!response.ok || !response.body) {
            await response.body?.cancel().catch(() => {});
            const retryable = response.status === 429 || response.status >= 500;
            if (retryable && attempt < 2) {
              await new Promise((r) => setTimeout(r, attempt === 0 ? 700 : 1600));
              continue;
            }
            return { ok: false, reason: `upstream returned HTTP ${response.status}` };
          }

          const contentType = (response.headers.get('content-type') || '').toLowerCase();
          const allowedType = ALLOWED_PROXY_CONTENT_TYPES.some((prefix) =>
            contentType.startsWith(prefix),
          );
          if (!allowedType) {
            await response.body?.cancel().catch(() => {});
            return { ok: false, reason: 'unsupported upstream content-type' };
          }

          const declaredBytes = Number(response.headers.get('content-length') || 0);
          if (declaredBytes > MAX_SINGLE_ZIP_FILE_BYTES) {
            await response.body?.cancel().catch(() => {});
            if (redditVideoFallbackIdx < redditVideoFallbacks.length) {
              targetUrl = redditVideoFallbacks[redditVideoFallbackIdx];
              redditVideoFallbackIdx += 1;
              attempt -= 1;
              continue;
            }
            if (isRedgifsMedia && !triedRedgifsSd) {
              triedRedgifsSd = true;
              if (!redgifsSdFallbackUrl) {
                const gifId =
                  extractRedgifsIdFromUrl(item.sourceUrl || '') ||
                  extractRedgifsIdFromUrl(targetUrl);
                if (gifId) {
                  const fresh = await extractRedgifsClipUrlsById(gifId, zipAbort.signal);
                  if (fresh?.sd) redgifsSdFallbackUrl = fresh.sd;
                }
              }
              if (redgifsSdFallbackUrl && redgifsSdFallbackUrl !== targetUrl) {
                targetUrl = redgifsSdFallbackUrl;
                attempt -= 1;
                continue;
              }
            }
            return { ok: false, reason: 'exceeded 200 MB single-file limit' };
          }

          const arrayBuf = await response.arrayBuffer();
          if (arrayBuf.byteLength === 0) {
            if (attempt < 2) {
              await new Promise((r) => setTimeout(r, 500));
              continue;
            }
            return { ok: false, reason: 'upstream returned empty body' };
          }
          if (arrayBuf.byteLength > MAX_SINGLE_ZIP_FILE_BYTES) {
            if (redditVideoFallbackIdx < redditVideoFallbacks.length) {
              targetUrl = redditVideoFallbacks[redditVideoFallbackIdx];
              redditVideoFallbackIdx += 1;
              attempt -= 1;
              continue;
            }
            return { ok: false, reason: 'exceeded 200 MB single-file limit' };
          }
          return { ok: true, buffer: Buffer.from(arrayBuf), contentType };
        } catch (err) {
          if (zipAbort.signal.aborted || res.destroyed) {
            return { ok: false, reason: 'cancelled' };
          }
          if (attempt < 2) {
            await new Promise((r) => setTimeout(r, attempt === 0 ? 700 : 1500));
            continue;
          }
          return {
            ok: false,
            reason: err instanceof Error ? err.message : 'fetch error',
          };
        }
      }

      return { ok: false, reason: 'upstream fetch failed' };
    }

    // Continuous 6-worker sliding-window pool so slow videos never block faster downloads
    let itemCursor = 0;

    async function zipWorker() {
      while (itemCursor < items.length) {
        if (zipAbort.signal.aborted || res.destroyed) break;
        const item = items[itemCursor];
        itemCursor += 1;

        const result = await fetchMediaBufferWithRetry(item);
        if (zipAbort.signal.aborted || res.destroyed) break;

        if (!result.ok) {
          if (result.reason !== 'cancelled') {
            skippedNotes.push(`${item.filename}: ${result.reason}`);
          }
          continue;
        }

        if (totalBundledBytes + result.buffer.byteLength > MAX_TOTAL_ZIP_BYTES) {
          skippedNotes.push(`${item.filename}: exceeded 750 MB ZIP part limit`);
          continue;
        }

        const fallbackExt = item.mediaType === 'video' ? 'mp4' : 'jpg';
        const safeName = alignFilenameWithContentType(
          item.filename,
          result.contentType,
          fallbackExt,
        );
        const userFolder = sanitizeFolderSegment(
          extractCleanUser(item) || item.sourceContainer,
          'media',
        );
        const folderPrefix = organizeByFolder
          ? `${sanitizeFolderSegment(item.platform)}/${userFolder}/`
          : '';

        let entryPath = `${folderPrefix}${safeName}`;
        let dedupeIndex = 2;
        while (usedPaths.has(entryPath.toLowerCase())) {
          const extMatch = safeName.match(/(\.[^.]+)$/);
          const ext = extMatch ? extMatch[1] : '';
          const stem = ext ? safeName.slice(0, -ext.length) : safeName;
          entryPath = `${folderPrefix}${stem}_${dedupeIndex}${ext}`;
          dedupeIndex += 1;
        }
        usedPaths.add(entryPath.toLowerCase());

        totalBundledBytes += result.buffer.byteLength;
        // Store already-compressed video/image formats uncompressed for ~8x faster ZIP streaming
        archive.append(result.buffer, {
          name: entryPath,
          store: ALREADY_COMPRESSED_EXT_RE.test(entryPath),
        });

        manifestEntries.push({
          archivePath: entryPath,
          platform: item.platform,
          sourceContainer: item.sourceContainer,
          author: item.author,
          title: item.title,
          mediaType: item.mediaType,
          sourceUrl: item.sourceUrl,
        });
      }
    }

    const poolWorkers = Array.from(
      { length: Math.min(ZIP_FETCH_CONCURRENCY, items.length) },
      () => zipWorker(),
    );
    await Promise.all(poolWorkers);

    if (zipAbort.signal.aborted || res.destroyed) {
      archive.abort();
      return;
    }

    if (includeMetadataJson) {
      archive.append(
        JSON.stringify(
          {
            exportedBy: 'PullDeck (Stateless Session)',
            exportedAt: new Date().toISOString(),
            totalPackaged: manifestEntries.length,
            files: manifestEntries,
          },
          null,
          2,
        ),
        { name: 'metadata.json' },
      );
    }

    if (skippedNotes.length > 0) {
      archive.append(
        `Some remote media links could not be bundled:\n\n${skippedNotes.join('\n')}\n`,
        { name: 'download-notes.txt' },
      );
    }

    await archive.finalize();
  });

  const httpServer = http.createServer(app);

  // 5. Frontend Serving (Vite middleware in dev, dist/ static in prod)
  const isProduction = process.env.NODE_ENV === 'production';
  if (!isProduction) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        ws: { server: httpServer },
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      const indexHtml = path.join(distDir, 'index.html');
      if (fs.existsSync(indexHtml)) {
        res.sendFile(indexHtml);
      } else {
        res.status(404).send('Build output not found.');
      }
    });
  }

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`PullDeck server listening on http://0.0.0.0:${PORT}`);
    // Automatically prepare Python Instaloader venv in background on fresh containers
    void ensureInstaloaderRuntime();
  });
}

startServer().catch((err) => {
  console.error('Failed to start PullDeck server:', err);
  process.exit(1);
});
