import crypto from 'node:crypto';
import type { ContentType, ExtractionJob, MediaItem } from '../../src/types.ts';
import { safeFetch, sanitizeFilename } from '../security.ts';
import {
  extractRedgifsClipById,
  extractRedgifsIdFromUrl,
} from './redgifs.ts';

const REDDIT_USER_AGENT =
  'web:pulldeck-media-studio:v1.0 (stateless bulk media archiver)';
const MEDIA_PROBE_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const PROBEABLE_MEDIA_HOST_RE =
  /(^|\.)(i\.redd\.it|v\.redd\.it|preview\.redd\.it|external-preview\.redd\.it|i\.imgur\.com|imgur\.com|redditmedia\.com)$/i;

async function probeMediaHead(
  url: string,
): Promise<{ status: number; contentType: string; finalUrl: string } | null> {
  try {
    const { response, finalUrl } = await safeFetch(
      url,
      'media',
      {
        method: 'HEAD',
        headers: {
          'User-Agent': MEDIA_PROBE_UA,
          Accept: 'image/*,video/*,*/*;q=0.8',
        },
      },
      2800,
    );
    await response.body?.cancel().catch(() => {});
    return {
      status: response.status,
      contentType: (response.headers.get('content-type') || '').toLowerCase(),
      finalUrl,
    };
  } catch {
    return null;
  }
}

function getAlternateRedditProbeUrls(
  rawUrl: string,
  explicitFallbackUrl?: string,
): string[] {
  const candidates: string[] = [];
  const pushUnique = (u?: string | null) => {
    if (u && u !== rawUrl && !candidates.includes(u)) {
      candidates.push(u);
    }
  };

  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    if (host === 'i.redd.it') {
      if (/\.jpg$/i.test(parsed.pathname)) {
        const alt = new URL(parsed.toString());
        alt.pathname = alt.pathname.replace(/\.jpg$/i, '.jpeg');
        pushUnique(alt.toString());
      } else if (/\.jpeg$/i.test(parsed.pathname)) {
        const alt = new URL(parsed.toString());
        alt.pathname = alt.pathname.replace(/\.jpeg$/i, '.jpg');
        pushUnique(alt.toString());
      }
      pushUnique(explicitFallbackUrl);
    } else if (host === 'preview.redd.it') {
      const m = parsed.pathname.match(/^\/([a-zA-Z0-9_-]+\.(?:jpg|jpeg|png|webp|gif))$/i);
      if (m) pushUnique(`https://i.redd.it/${m[1]}`);
      pushUnique(explicitFallbackUrl);
    } else if (host === 'v.redd.it') {
      const match = parsed.pathname.match(/^(.*\/)(CMAF|DASH)_(\d+)\.mp4$/i);
      if (match) {
        const [, prefix, variant, resStr] = match;
        const currentRes = Number(resStr);
        const ladder = [1080, 720, 480, 360];
        const altVariant = variant.toUpperCase() === 'CMAF' ? 'DASH' : 'CMAF';

        const sameResAlt = new URL(parsed.toString());
        sameResAlt.pathname = `${prefix}${altVariant}_${currentRes}.mp4`;
        pushUnique(sameResAlt.toString());

        for (const nextRes of ladder) {
          if (nextRes >= currentRes) continue;
          const sameVar = new URL(parsed.toString());
          sameVar.pathname = `${prefix}${variant.toUpperCase()}_${nextRes}.mp4`;
          pushUnique(sameVar.toString());

          const altVar = new URL(parsed.toString());
          altVar.pathname = `${prefix}${altVariant}_${nextRes}.mp4`;
          pushUnique(altVar.toString());
        }
      }
      pushUnique(explicitFallbackUrl);
    } else {
      pushUnique(explicitFallbackUrl);
    }
  } catch {
    pushUnique(explicitFallbackUrl);
  }
  return candidates;
}

/**
 * Verifies Reddit/Imgur media URLs with fast parallel HEAD probes so deleted
 * Arctic Shift posts (HTTP 404/410, expired 403 previews, or Imgur removed.png)
 * never inflate the staging deck or ZIP download button count.
 */
async function filterReachableRedditItems(
  items: MediaItem[],
  fallbackUrlByItemId: Map<string, string>,
): Promise<MediaItem[]> {
  if (items.length === 0) return items;

  const CONCURRENCY = 16;
  const keepFlags = new Array<boolean>(items.length).fill(true);
  let cursor = 0;

  async function worker() {
    while (cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      const item = items[idx];
      let parsed: URL;
      try {
        parsed = new URL(item.mediaUrl);
      } catch {
        continue;
      }
      if (!PROBEABLE_MEDIA_HOST_RE.test(parsed.hostname)) {
        continue;
      }

      const probe = await probeMediaHead(item.mediaUrl);
      // Fail-open on network timeouts or transient errors
      if (!probe) continue;

      if (probe.status >= 200 && probe.status < 300) {
        if (
          probe.finalUrl.toLowerCase().includes('/removed.') ||
          probe.contentType.startsWith('text/html')
        ) {
          keepFlags[idx] = false;
        }
        continue;
      }

      const host = parsed.hostname.toLowerCase();
      const isDefinitivelyDead =
        probe.status === 404 ||
        probe.status === 410 ||
        (probe.status === 403 &&
          (host === 'preview.redd.it' ||
            host === 'external-preview.redd.it' ||
            host === 'v.redd.it' ||
            host === 'i.redd.it'));

      if (!isDefinitivelyDead) {
        continue;
      }

      const altUrls = getAlternateRedditProbeUrls(
        item.mediaUrl,
        fallbackUrlByItemId.get(item.id),
      ).slice(0, 5);

      let recovered = false;
      for (const altUrl of altUrls) {
        const altProbe = await probeMediaHead(altUrl);
        if (
          altProbe &&
          altProbe.status >= 200 &&
          altProbe.status < 300 &&
          !altProbe.finalUrl.toLowerCase().includes('/removed.') &&
          !altProbe.contentType.startsWith('text/html')
        ) {
          if (item.thumbnailUrl === item.mediaUrl) {
            item.thumbnailUrl = altUrl;
          }
          item.mediaUrl = altUrl;
          recovered = true;
          break;
        }
      }

      if (!recovered) {
        keepFlags[idx] = false;
      }
    }
  }

  const workers = Array.from(
    { length: Math.min(CONCURRENCY, items.length) },
    () => worker(),
  );
  await Promise.all(workers);

  return items.filter((_, i) => keepFlags[i]);
}

interface RedditPostData {
  id?: string;
  title?: string;
  author?: string;
  subreddit?: string;
  subreddit_name_prefixed?: string;
  permalink?: string;
  url?: string;
  url_overridden_by_dest?: string;
  post_hint?: string;
  score?: number;
  is_self?: boolean;
  is_gallery?: boolean;
  is_video?: boolean;
  created_utc?: number;
  gallery_data?: {
    items?: Array<{ media_id: string; caption?: string }>;
  };
  media_metadata?: Record<
    string,
    {
      status?: string;
      e?: string;
      m?: string;
      s?: {
        u?: string;
        gif?: string;
        mp4?: string;
        x?: number;
        y?: number;
      };
      p?: Array<{ u?: string; x?: number; y?: number }>;
    }
  >;
  secure_media?: {
    reddit_video?: {
      fallback_url?: string;
      height?: number;
      width?: number;
      duration?: number;
      has_audio?: boolean;
    };
  };
  media?: {
    reddit_video?: {
      fallback_url?: string;
      height?: number;
      width?: number;
      duration?: number;
      has_audio?: boolean;
    };
  };
  preview?: {
    images?: Array<{
      source?: { url?: string; width?: number; height?: number };
      resolutions?: Array<{ url?: string; width?: number; height?: number }>;
      variants?: {
        mp4?: { source?: { url?: string; width?: number; height?: number } };
        gif?: { source?: { url?: string; width?: number; height?: number } };
      };
    }>;
    reddit_video_preview?: {
      fallback_url?: string;
      width?: number;
      height?: number;
      duration?: number;
    };
  };
  crosspost_parent_list?: RedditPostData[];
}

function decodeHtmlUrl(url?: string): string {
  if (!url) return '';
  return url.replace(/&amp;/g, '&');
}

function inferExtensionFromUrl(url: string, fallback: string): string {
  try {
    const pathname = new URL(url).pathname.toLowerCase();
    const match = pathname.match(/\.(jpg|jpeg|png|webp|gif|mp4|webm)$/i);
    if (match) return match[1].toLowerCase();
  } catch {
    // ignore
  }
  return fallback;
}

function slugifyTitle(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 42);
}

function computeCanonicalMediaKey(rawUrl: string, explicitRedgifsId?: string): string {
  if (explicitRedgifsId) {
    return `redgifs:${explicitRedgifsId.toLowerCase()}`;
  }
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    const pathname = parsed.pathname.replace(/\/+$/, '');

    // Direct & preview Reddit images (i.redd.it/<id>.jpg, preview.redd.it/<id>.jpg?...)
    if (host === 'i.redd.it' || host === 'preview.redd.it' || host === 'external-preview.redd.it') {
      const filePart = pathname.split('/').pop() || '';
      const stem = filePart.replace(/\.(jpg|jpeg|png|webp|gif|mp4)$/i, '').toLowerCase();
      if (stem && /^[a-z0-9_-]{5,}$/i.test(stem)) {
        return `ireddit:${stem}`;
      }
    }

    // Reddit-hosted video (v.redd.it/<videoId>/DASH_720.mp4?...)
    if (host === 'v.redd.it') {
      const videoId = pathname.split('/').filter(Boolean)[0]?.toLowerCase();
      if (videoId) {
        return `vreddit:${videoId}`;
      }
    }

    // Imgur direct media (i.imgur.com/<id>.<ext>)
    if (host === 'i.imgur.com' || host === 'imgur.com') {
      const filePart = pathname.split('/').pop() || '';
      const stem = filePart.replace(/\.(jpg|jpeg|png|webp|gif|gifv|mp4)$/i, '').toLowerCase();
      if (stem && /^[a-z0-9]{5,}$/i.test(stem)) {
        return `imgur:${stem}`;
      }
    }

    // RedGIFs media CDN URLs (media.redgifs.com/<ClipName>.mp4)
    if (host.endsWith('redgifs.com')) {
      const filePart = pathname.split('/').pop() || '';
      const stem = filePart
        .replace(/-(mobile|silent|poster|large|hd)$/i, '')
        .replace(/\.(mp4|jpg|jpeg|webp|webm)$/i, '')
        .toLowerCase();
      if (stem) {
        return `redgifs:${stem}`;
      }
    }

    return `url:${host}${pathname.toLowerCase()}`;
  } catch {
    return `url:${rawUrl.trim().toLowerCase()}`;
  }
}

function pickValidRedditAuthor(
  primary?: string,
  fallback?: string,
): string {
  for (const raw of [primary, fallback]) {
    const trimmed = (raw || '').trim();
    if (
      trimmed &&
      !/^\[?(?:deleted|removed)\]?$/i.test(trimmed) &&
      trimmed.toLowerCase() !== 'unknown'
    ) {
      return `u/${trimmed.replace(/^u\//i, '')}`;
    }
  }
  return 'u/unknown';
}

async function extractMediaFromPost(
  post: RedditPostData,
  jobId: string,
  strictMediaOnly = false,
  fallbackUrlByItemId?: Map<string, string>,
  redgifsCache?: Map<string, Promise<MediaItem | null>>,
): Promise<MediaItem[]> {
  const crosspostParent =
    post.crosspost_parent_list && post.crosspost_parent_list.length > 0
      ? post.crosspost_parent_list[0]
      : undefined;
  const effectivePost = crosspostParent
    ? {
        ...crosspostParent,
        title: post.title || crosspostParent.title,
        subreddit: post.subreddit || crosspostParent.subreddit,
        permalink: post.permalink || crosspostParent.permalink,
      }
    : post;

  const submissionPostId = post.id || effectivePost.id;
  const crosspostBaseRootId = crosspostParent?.id || undefined;

  const title = (effectivePost.title || 'Reddit Media Post').trim();
  const author = pickValidRedditAuthor(post.author, effectivePost.author);
  const subreddit = effectivePost.subreddit
    ? `r/${effectivePost.subreddit}`
    : 'r/reddit';
  const sourceUrl = effectivePost.permalink
    ? `https://www.reddit.com${effectivePost.permalink}`
    : effectivePost.url || 'https://www.reddit.com';
  // Prefer the submission's own timestamp so an original post always predates its crosspost
  const submissionUtc = post.created_utc ?? effectivePost.created_utc;
  const createdAt = submissionUtc
    ? new Date(submissionUtc * 1000).toISOString()
    : undefined;
  const slug = slugifyTitle(title) || submissionPostId || 'reddit_post';
  const items: MediaItem[] = [];

  // 0. Embedded RedGIFs clip inside Reddit post
  const destCandidate = decodeHtmlUrl(
    effectivePost.url_overridden_by_dest || effectivePost.url,
  );
  const redgifsId = extractRedgifsIdFromUrl(destCandidate);
  if (redgifsId) {
    let resolvedRedgif: MediaItem | null = null;
    if (redgifsCache) {
      let pending = redgifsCache.get(redgifsId);
      if (!pending) {
        pending = extractRedgifsClipById(redgifsId, jobId);
        redgifsCache.set(redgifsId, pending);
      }
      resolvedRedgif = await pending;
    } else {
      resolvedRedgif = await extractRedgifsClipById(redgifsId, jobId);
    }
    if (resolvedRedgif) {
      return [
        {
          ...resolvedRedgif,
          id: crypto.randomUUID(),
          jobId,
          title,
          sourceUrl,
          sourceContainer: subreddit,
          author,
          createdAt: createdAt ?? resolvedRedgif.createdAt,
          postId: submissionPostId,
          crosspostRootId: crosspostBaseRootId,
          canonicalMediaKey: computeCanonicalMediaKey(resolvedRedgif.mediaUrl, redgifsId),
        },
      ];
    }
  }

  // 1. Multi-image / animated Reddit Gallery
  if (
    effectivePost.is_gallery &&
    effectivePost.gallery_data?.items &&
    effectivePost.media_metadata
  ) {
    const galleryOrder = effectivePost.gallery_data.items;
    const resolvedSlides: Array<{
      mediaUrl: string;
      fallbackUrl?: string;
      thumbnailUrl: string;
      mediaType: 'image' | 'video';
      ext: string;
      width?: number;
      height?: number;
    }> = [];

    for (const slide of galleryOrder) {
      const meta = effectivePost.media_metadata[slide.media_id];
      if (!meta || meta.status !== 'valid' || !meta.s) continue;

      const mp4 = decodeHtmlUrl(meta.s.mp4);
      const gif = decodeHtmlUrl(meta.s.gif);
      const signedImg = decodeHtmlUrl(meta.s.u);
      const signedExt = signedImg ? inferExtensionFromUrl(signedImg, '') : '';
      const rawMimeExt = meta.m?.split('/')[1]?.toLowerCase() || '';
      const exactExt = signedExt || rawMimeExt || 'jpg';
      const directGalleryImg =
        /^[a-zA-Z0-9_-]+$/.test(slide.media_id) &&
        /^(jpg|jpeg|png|gif|webp)$/.test(exactExt)
          ? `https://i.redd.it/${slide.media_id}.${exactExt}`
          : signedImg;
      const mimeExt = exactExt;

      if (mp4) {
        resolvedSlides.push({
          mediaUrl: mp4,
          thumbnailUrl: signedImg || directGalleryImg || mp4,
          mediaType: 'video',
          ext: 'mp4',
          width: meta.s.x,
          height: meta.s.y,
        });
      } else if (gif) {
        resolvedSlides.push({
          mediaUrl: gif,
          fallbackUrl: signedImg || undefined,
          thumbnailUrl: gif,
          mediaType: 'image',
          ext: 'gif',
          width: meta.s.x,
          height: meta.s.y,
        });
      } else if (directGalleryImg || signedImg) {
        const chosen = directGalleryImg || signedImg;
        const altFallback =
          directGalleryImg && signedImg && directGalleryImg !== signedImg
            ? signedImg
            : undefined;
        resolvedSlides.push({
          mediaUrl: chosen,
          fallbackUrl: altFallback,
          thumbnailUrl: chosen,
          mediaType: 'image',
          ext: inferExtensionFromUrl(chosen, mimeExt),
          width: meta.s.x,
          height: meta.s.y,
        });
      }
    }

    resolvedSlides.forEach((slide, idx) => {
      const itemId = crypto.randomUUID();
      if (slide.fallbackUrl && fallbackUrlByItemId) {
        fallbackUrlByItemId.set(itemId, slide.fallbackUrl);
      }
      items.push({
        id: itemId,
        jobId,
        platform: 'reddit',
        contentType: 'reddit_post',
        mediaType: slide.mediaType,
        title,
        author,
        sourceContainer: subreddit,
        sourceUrl,
        mediaUrl: slide.mediaUrl,
        thumbnailUrl: slide.thumbnailUrl,
        filename: sanitizeFilename(
          `${subreddit.replace('r/', '')}_${slug}_${String(idx + 1).padStart(2, '0')}`,
          slide.ext,
        ),
        extension: slide.ext,
        width: slide.width,
        height: slide.height,
        indexInGroup: idx + 1,
        groupSize: resolvedSlides.length,
        createdAt,
        postId: submissionPostId,
        crosspostRootId: crosspostBaseRootId
          ? `${crosspostBaseRootId}:slide_${idx + 1}`
          : undefined,
        canonicalMediaKey: computeCanonicalMediaKey(slide.mediaUrl),
      });
    });

    if (items.length > 0) return items;
  }

  // 2. Reddit-hosted Video (v.redd.it)
  const redditVideo =
    effectivePost.secure_media?.reddit_video ||
    effectivePost.media?.reddit_video ||
    effectivePost.preview?.reddit_video_preview;

  if (redditVideo?.fallback_url) {
    const videoUrl = decodeHtmlUrl(redditVideo.fallback_url);
    const previewImg = decodeHtmlUrl(
      effectivePost.preview?.images?.[0]?.source?.url,
    );

    items.push({
      id: crypto.randomUUID(),
      jobId,
      platform: 'reddit',
      contentType: 'reddit_post',
      mediaType: 'video',
      title,
      author,
      sourceContainer: subreddit,
      sourceUrl,
      mediaUrl: videoUrl,
      thumbnailUrl: previewImg || videoUrl,
      filename: sanitizeFilename(`${subreddit.replace('r/', '')}_${slug}`, 'mp4'),
      extension: 'mp4',
      width: redditVideo.width,
      height: redditVideo.height,
      durationSec: redditVideo.duration,
      indexInGroup: 1,
      groupSize: 1,
      createdAt,
      hasAudioTrack:
        'has_audio' in redditVideo ? Boolean(redditVideo.has_audio) : undefined,
      postId: submissionPostId,
      crosspostRootId: crosspostBaseRootId,
      canonicalMediaKey: computeCanonicalMediaKey(videoUrl),
    });
    return items;
  }

  // 3. Animated MP4 preview variant
  const previewVariantMp4 = decodeHtmlUrl(
    effectivePost.preview?.images?.[0]?.variants?.mp4?.source?.url,
  );
  if (previewVariantMp4) {
    const previewImg = decodeHtmlUrl(
      effectivePost.preview?.images?.[0]?.source?.url,
    );
    const vSource = effectivePost.preview?.images?.[0]?.variants?.mp4?.source;
    items.push({
      id: crypto.randomUUID(),
      jobId,
      platform: 'reddit',
      contentType: 'reddit_post',
      mediaType: 'video',
      title,
      author,
      sourceContainer: subreddit,
      sourceUrl,
      mediaUrl: previewVariantMp4,
      thumbnailUrl: previewImg || previewVariantMp4,
      filename: sanitizeFilename(`${subreddit.replace('r/', '')}_${slug}`, 'mp4'),
      extension: 'mp4',
      width: vSource?.width,
      height: vSource?.height,
      indexInGroup: 1,
      groupSize: 1,
      createdAt,
      postId: submissionPostId,
      crosspostRootId: crosspostBaseRootId,
      canonicalMediaKey: computeCanonicalMediaKey(previewVariantMp4),
    });
    return items;
  }

  // 4. Direct image URL (i.redd.it, i.imgur.com) or high-res Reddit preview image
  const destUrl = decodeHtmlUrl(
    effectivePost.url_overridden_by_dest || effectivePost.url,
  );
  const previewSource = effectivePost.preview?.images?.[0]?.source;
  const previewUrl = decodeHtmlUrl(previewSource?.url);

  const isDirectImage =
    /\.(jpg|jpeg|png|webp|gif)(\?.*)?$/i.test(destUrl) &&
    /(i\.redd\.it|preview\.redd\.it|i\.imgur\.com|redditmedia\.com)/i.test(destUrl);

  if (strictMediaOnly && !isDirectImage && effectivePost.post_hint !== 'image') {
    return items;
  }

  const chosenImage = isDirectImage ? destUrl : previewUrl;
  if (chosenImage) {
    const ext = inferExtensionFromUrl(chosenImage, 'jpg');
    items.push({
      id: crypto.randomUUID(),
      jobId,
      platform: 'reddit',
      contentType: 'reddit_post',
      mediaType: 'image',
      title,
      author,
      sourceContainer: subreddit,
      sourceUrl,
      mediaUrl: chosenImage,
      thumbnailUrl: isDirectImage ? chosenImage : previewUrl || chosenImage,
      filename: sanitizeFilename(`${subreddit.replace('r/', '')}_${slug}`, ext),
      extension: ext,
      width: previewSource?.width,
      height: previewSource?.height,
      indexInGroup: 1,
      groupSize: 1,
      createdAt,
      postId: submissionPostId,
      crosspostRootId: crosspostBaseRootId,
      canonicalMediaKey: computeCanonicalMediaKey(chosenImage),
    });
  }

  return items;
}

async function fetchDirectRedditJson(jsonUrl: string): Promise<unknown | null> {
  const candidates = [jsonUrl];
  if (jsonUrl.includes('www.reddit.com')) {
    candidates.push(jsonUrl.replace('www.reddit.com', 'old.reddit.com'));
  }

  for (const target of candidates) {
    try {
      const { response } = await safeFetch(
        target,
        'extract',
        {
          headers: {
            'User-Agent': REDDIT_USER_AGENT,
            Accept: 'application/json, text/plain, */*',
          },
        },
        4500,
      );

      if (response.ok) {
        return await response.json();
      }
      if (response.status === 404) {
        return null;
      }
    } catch {
      // Fall through to public index fallback
    }
  }

  return null;
}

async function fetchArcticShiftPage(
  query:
    | { kind: 'subreddit'; name: string }
    | { kind: 'user'; name: string }
    | { kind: 'id'; id: string },
  pageSize: number,
  beforeUtc?: number,
): Promise<RedditPostData[]> {
  let endpoint = '';
  const safePageSize = Math.min(Math.max(pageSize, 1), 100);
  const beforeParam =
    beforeUtc && Number.isFinite(beforeUtc) && beforeUtc > 0
      ? `&before=${Math.floor(beforeUtc)}`
      : '';

  if (query.kind === 'id') {
    endpoint = `https://arctic-shift.photon-reddit.com/api/posts/ids?ids=${encodeURIComponent(query.id)}`;
  } else if (query.kind === 'subreddit') {
    endpoint = `https://arctic-shift.photon-reddit.com/api/posts/search?subreddit=${encodeURIComponent(query.name)}&limit=${safePageSize}&sort=desc${beforeParam}`;
  } else {
    endpoint = `https://arctic-shift.photon-reddit.com/api/posts/search?author=${encodeURIComponent(query.name)}&limit=${safePageSize}&sort=desc${beforeParam}`;
  }

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const { response } = await safeFetch(
      endpoint,
      'extract',
      {
        headers: {
          'User-Agent': REDDIT_USER_AGENT,
          Accept: 'application/json',
        },
      },
      10000,
    );

    if ((response.status === 429 || response.status >= 500) && attempt === 0) {
      await response.body?.cancel().catch(() => {});
      await sleep(1000);
      continue;
    }

    if (!response.ok) {
      throw new Error(`Reddit archive mirror returned HTTP ${response.status}.`);
    }

    const payload = (await response.json()) as { data?: RedditPostData[] };
    return Array.isArray(payload.data) ? payload.data : [];
  }

  return [];
}

function parseRedditTarget(
  rawUrl: string,
  contentType: ContentType,
): {
  kind: 'subreddit' | 'user' | 'id' | 'unknown';
  value: string;
} {
  const parsed = new URL(rawUrl);
  const host = parsed.hostname.toLowerCase();
  const cleanPath = parsed.pathname.replace(/\/+$/, '');

  if (host === 'redd.it' || host === 'www.redd.it') {
    const id = cleanPath.replace(/^\//, '').split('/')[0];
    return id ? { kind: 'id', value: id } : { kind: 'unknown', value: '' };
  }

  const galleryMatch = cleanPath.match(/^\/gallery\/([a-zA-Z0-9]+)/i);
  if (galleryMatch) return { kind: 'id', value: galleryMatch[1] };

  const commentMatch = cleanPath.match(/\/comments\/([a-zA-Z0-9]+)/i);
  if (commentMatch) return { kind: 'id', value: commentMatch[1] };

  const userMatch = cleanPath.match(/^\/(?:u|user)\/([^/]+)/i);
  if (contentType === 'reddit_user' || userMatch) {
    return userMatch
      ? { kind: 'user', value: userMatch[1] }
      : { kind: 'unknown', value: '' };
  }

  const subMatch = cleanPath.match(/^\/r\/([^/]+)/i);
  if (contentType === 'reddit_subreddit' || subMatch) {
    return subMatch
      ? { kind: 'subreddit', value: subMatch[1] }
      : { kind: 'unknown', value: '' };
  }

  return { kind: 'unknown', value: '' };
}

export async function extractRedditUrl(
  sourceUrl: string,
  contentType: ContentType,
  jobId: string,
  subredditLimit = 25,
  subredditSort: 'hot' | 'top' | 'new' = 'new',
  cursor?: string,
  pageNumber = 1,
): Promise<{ job: ExtractionJob; items: MediaItem[] }> {
  const safeLimit = Math.min(Math.max(Number(subredditLimit) || 25, 1), 500);

  try {
    const parsed = new URL(sourceUrl);
    const host = parsed.hostname.toLowerCase();

    if (host === 'i.redd.it') {
      const ext = inferExtensionFromUrl(sourceUrl, 'jpg');
      const item: MediaItem = {
        id: crypto.randomUUID(),
        jobId,
        platform: 'reddit',
        contentType: 'reddit_post',
        mediaType: ext === 'mp4' ? 'video' : 'image',
        title: 'Direct Reddit Media',
        author: 'u/reddit',
        sourceContainer: 'r/direct',
        sourceUrl,
        mediaUrl: sourceUrl,
        thumbnailUrl: sourceUrl,
        filename: sanitizeFilename(parsed.pathname.replace('/', ''), ext),
        extension: ext,
        indexInGroup: 1,
        groupSize: 1,
      };
      return {
        job: {
          id: jobId,
          sourceUrl,
          platform: 'reddit',
          contentType: 'reddit_post',
          contentLabel: 'Reddit Direct Media',
          status: 'ready',
          message: 'Extracted 1 direct media asset.',
          itemCount: 1,
          resolverUsed: 'Reddit Direct CDN',
          hasMore: false,
          pageNumber,
        },
        items: [item],
      };
    }

    let canonicalUrl = sourceUrl;
    if (host === 'v.redd.it' || /\/s\/[^/]+/i.test(parsed.pathname)) {
      try {
        const { finalUrl } = await safeFetch(
          sourceUrl,
          'extract',
          {
            method: 'GET',
            headers: { 'User-Agent': REDDIT_USER_AGENT },
          },
          5000,
        );
        canonicalUrl = finalUrl;
      } catch {
        // Continue with original URL
      }
    }

    const canon = new URL(canonicalUrl);
    const cleanPath = canon.pathname.replace(/\/+$/, '');
    const target = parseRedditTarget(canonicalUrl, contentType);
    const isFeed =
      contentType === 'reddit_subreddit' || contentType === 'reddit_user';

    // Parse optional pagination cursor safely
    const redditAfterCursor = cursor?.startsWith('reddit:')
      ? cursor.slice(7).replace(/[^a-zA-Z0-9_]/g, '')
      : undefined;
    const arcticBeforeCursor = cursor?.startsWith('arctic:')
      ? Number(cursor.slice(7))
      : undefined;

    const items: MediaItem[] = [];
    const seenPostIds = new Set<string>();
    const fallbackUrlByItemId = new Map<string, string>();
    const redgifsCache = new Map<string, Promise<MediaItem | null>>();
    let mediaPostCount = 0;
    let resolverUsed = 'Reddit Public JSON';
    let nextCursor: string | undefined;
    let hasMore = false;
    let directSucceeded = false;

    const prewarmRedgifsBatch = async (batch: RedditPostData[]) => {
      const pendingIds: string[] = [];
      for (const post of batch) {
        const effective =
          post.crosspost_parent_list && post.crosspost_parent_list.length > 0
            ? post.crosspost_parent_list[0]
            : post;
        const dest = decodeHtmlUrl(
          effective.url_overridden_by_dest || effective.url,
        );
        const gifId = extractRedgifsIdFromUrl(dest);
        if (gifId && !redgifsCache.has(gifId) && !pendingIds.includes(gifId)) {
          pendingIds.push(gifId);
        }
      }
      if (pendingIds.length === 0) return;

      const CONCURRENCY = 6;
      let cursorIdx = 0;
      async function prewarmWorker() {
        while (cursorIdx < pendingIds.length) {
          const gifId = pendingIds[cursorIdx];
          cursorIdx += 1;
          if (!redgifsCache.has(gifId)) {
            const p = extractRedgifsClipById(gifId, jobId);
            redgifsCache.set(gifId, p);
            await p;
          }
        }
      }
      await Promise.all(
        Array.from(
          { length: Math.min(CONCURRENCY, pendingIds.length) },
          () => prewarmWorker(),
        ),
      );
    };

    const processPostsBatch = async (
      batch: RedditPostData[],
      enforceLimit: boolean,
    ): Promise<{ hitLimit: boolean; lastProcessedPost?: RedditPostData; hadRemaining: boolean }> => {
      await prewarmRedgifsBatch(batch);

      let lastProcessedPost: RedditPostData | undefined;
      for (let i = 0; i < batch.length; i += 1) {
        const post = batch[i];
        lastProcessedPost = post;
        if (post.id && seenPostIds.has(post.id)) continue;
        if (post.id) seenPostIds.add(post.id);

        const extracted = await extractMediaFromPost(
          post,
          jobId,
          isFeed,
          fallbackUrlByItemId,
          redgifsCache,
        );
        if (extracted.length > 0) {
          items.push(...extracted);
          mediaPostCount += 1;
          if (enforceLimit && mediaPostCount >= safeLimit) {
            return {
              hitLimit: true,
              lastProcessedPost,
              hadRemaining: i < batch.length - 1,
            };
          }
        }
      }
      return { hitLimit: false, lastProcessedPost, hadRemaining: false };
    };

    // Tier 1: Direct Reddit JSON (multi-page walk for safeLimit > 100; skip if cursor belongs to Arctic Shift)
    if (!arcticBeforeCursor) {
      let currentAfter = redditAfterCursor;
      const maxDirectPages = isFeed ? Math.min(Math.ceil(safeLimit / 80) + 2, 8) : 1;

      for (let step = 0; step < maxDirectPages; step += 1) {
        if (step > 0) await sleep(200);
        let jsonEndpoint = '';
        const afterParam = currentAfter
          ? `&after=${encodeURIComponent(currentAfter)}`
          : '';
        const reqLimit = isFeed ? Math.min(Math.max(safeLimit - mediaPostCount, 25), 100) : 1;

        if (target.kind === 'id') {
          jsonEndpoint = `https://www.reddit.com/comments/${encodeURIComponent(target.value)}.json?raw_json=1`;
        } else if (contentType === 'reddit_subreddit') {
          const hasSort = /\/(hot|new|top|rising)$/i.test(cleanPath);
          const sortSegment = hasSort ? '' : `/${subredditSort}`;
          const topParam =
            subredditSort === 'top' || cleanPath.endsWith('/top') ? '&t=month' : '';
          jsonEndpoint = `https://www.reddit.com${cleanPath}${sortSegment}.json?limit=${reqLimit}&raw_json=1${topParam}${afterParam}`;
        } else if (contentType === 'reddit_user') {
          const userPath = /\/submitted$/i.test(cleanPath)
            ? cleanPath
            : `${cleanPath}/submitted`;
          const topParam = subredditSort === 'top' ? '&t=all' : '';
          jsonEndpoint = `https://www.reddit.com${userPath}.json?sort=${subredditSort}&limit=${reqLimit}&raw_json=1${topParam}${afterParam}`;
        } else {
          jsonEndpoint = `https://www.reddit.com${cleanPath}.json?raw_json=1`;
        }

        const directPayload = await fetchDirectRedditJson(jsonEndpoint);
        if (!directPayload) break;
        directSucceeded = true;

        if (Array.isArray(directPayload)) {
          const children = (
            directPayload[0] as {
              data?: { children?: Array<{ data?: RedditPostData }> };
            }
          )?.data?.children;
          const postData = children?.[0]?.data;
          if (postData) {
            await processPostsBatch([postData], false);
          }
          break;
        }

        if (typeof directPayload === 'object') {
          const listingData = (
            directPayload as {
              data?: {
                after?: string | null;
                children?: Array<{ data?: RedditPostData }>;
              };
            }
          )?.data;

          const pagePosts = Array.isArray(listingData?.children)
            ? listingData.children
                .map((c) => c?.data)
                .filter((p): p is RedditPostData => Boolean(p))
            : [];

          if (pagePosts.length === 0) {
            hasMore = false;
            nextCursor = undefined;
            break;
          }

          const { hitLimit, lastProcessedPost, hadRemaining } =
            await processPostsBatch(pagePosts, isFeed);

          // If we stopped mid-page at safeLimit, resume right after the last processed post
          if (hitLimit && hadRemaining && lastProcessedPost?.id) {
            nextCursor = `reddit:t3_${lastProcessedPost.id}`;
            hasMore = true;
            break;
          }

          if (listingData?.after) {
            currentAfter = listingData.after;
            nextCursor = `reddit:${listingData.after}`;
            hasMore = true;
          } else {
            nextCursor = undefined;
            hasMore = false;
            break;
          }

          if (hitLimit) break;
        } else {
          break;
        }
      }
    }

    // Tier 2: Resilient Arctic Shift Public Index with lossless multi-page walking & cursor pagination
    if (!directSucceeded && target.kind !== 'unknown' && target.value) {
      resolverUsed = 'Reddit Public Index';

      if (target.kind === 'id') {
        const idPosts = await fetchArcticShiftPage({ kind: 'id', id: target.value }, 1);
        await processPostsBatch(idPosts, false);
      } else {
        const batchSize = 100;
        const maxWalkPages = Math.min(Math.max(Math.ceil(safeLimit / 60) + 2, 4), 10);
        let beforeUtc =
          arcticBeforeCursor && Number.isFinite(arcticBeforeCursor)
            ? arcticBeforeCursor
            : undefined;
        let lastReturnedCount = 0;

        for (let step = 0; step < maxWalkPages; step += 1) {
          if (step > 0) await sleep(220);
          let pagePosts: RedditPostData[];
          try {
            pagePosts = await fetchArcticShiftPage(
              target.kind === 'subreddit'
                ? { kind: 'subreddit', name: target.value }
                : { kind: 'user', name: target.value },
              batchSize,
              beforeUtc,
            );
          } catch (stepErr) {
            // Preserve all already-collected items & cursor if a later sub-page hits rate limit
            if (items.length > 0 && beforeUtc) {
              nextCursor = `arctic:${Math.floor(beforeUtc)}`;
              hasMore = true;
              break;
            }
            throw stepErr;
          }
          lastReturnedCount = pagePosts.length;
          if (pagePosts.length === 0) {
            hasMore = false;
            nextCursor = undefined;
            break;
          }

          const { hitLimit, lastProcessedPost, hadRemaining } =
            await processPostsBatch(pagePosts, true);

          // Compute exact lossless chronological cursor from the last post we actually processed
          const pageOldestUtc = pagePosts.reduce<number | undefined>((min, p) => {
            if (typeof p.created_utc !== 'number') return min;
            return min === undefined ? p.created_utc : Math.min(min, p.created_utc);
          }, undefined);

          const cursorAnchorUtc =
            hitLimit &&
            hadRemaining &&
            typeof lastProcessedPost?.created_utc === 'number'
              ? lastProcessedPost.created_utc
              : pageOldestUtc;

          const anchorSec =
            typeof cursorAnchorUtc === 'number' && Number.isFinite(cursorAnchorUtc)
              ? Math.floor(cursorAnchorUtc)
              : undefined;

          if (!anchorSec) {
            hasMore = false;
            nextCursor = undefined;
            break;
          }

          // Advance cursor without skipping same-second posts; only decrement by 1s if an entire batch shared the same timestamp
          if (beforeUtc !== undefined && anchorSec >= beforeUtc) {
            beforeUtc = beforeUtc - 1;
          } else {
            beforeUtc = anchorSec;
          }

          if (hitLimit) {
            if (hadRemaining || lastReturnedCount >= 10) {
              nextCursor = `arctic:${Math.floor(beforeUtc)}`;
              hasMore = true;
            }
            break;
          }

          if (lastReturnedCount < batchSize) {
            // Reached the end of available archived posts
            hasMore = false;
            nextCursor = undefined;
            break;
          }

          // Still have more pages available on Arctic Shift
          nextCursor = `arctic:${Math.floor(beforeUtc)}`;
          hasMore = true;
        }
      }
    }

    const reachableItems = await filterReachableRedditItems(
      items,
      fallbackUrlByItemId,
    );
    items.length = 0;
    items.push(...reachableItems);

    if (items.length === 0) {
      return {
        job: {
          id: jobId,
          sourceUrl,
          platform: 'reddit',
          contentType,
          contentLabel:
            contentType === 'reddit_subreddit'
              ? 'Reddit Subreddit'
              : contentType === 'reddit_user'
                ? 'Reddit Public Profile'
                : 'Reddit Post',
          status: hasMore && nextCursor ? 'ready' : 'error',
          message:
            hasMore && nextCursor
              ? 'This page contained text-only posts. Click Load more to continue scanning.'
              : cursor
                ? 'No additional downloadable media found on the next page.'
                : 'No downloadable photo, gallery, or video assets were found in this Reddit link (it may be text-only or private).',
          itemCount: 0,
          resolverUsed,
          hasMore: isFeed ? hasMore : false,
          nextCursor: isFeed ? nextCursor : undefined,
          pageNumber,
        },
        items: [],
      };
    }

    return {
      job: {
        id: jobId,
        sourceUrl,
        platform: 'reddit',
        contentType,
        contentLabel:
          contentType === 'reddit_subreddit'
            ? 'Reddit Subreddit'
            : contentType === 'reddit_user'
              ? 'Reddit Public Profile'
              : items.length > 1
                ? 'Reddit Gallery'
                : 'Reddit Post',
        status: 'ready',
        message: `Extracted ${items.length} media ${items.length === 1 ? 'file' : 'files'}.`,
        itemCount: items.length,
        resolverUsed,
        hasMore: isFeed ? hasMore : false,
        nextCursor: isFeed ? nextCursor : undefined,
        pageNumber,
      },
      items,
    };
  } catch (err) {
    return {
      job: {
        id: jobId,
        sourceUrl,
        platform: 'reddit',
        contentType,
        contentLabel: 'Reddit Link',
        status: 'error',
        message:
          err instanceof Error
            ? err.message
            : 'Failed to extract media from Reddit.',
        itemCount: 0,
        hasMore: false,
        pageNumber,
      },
      items: [],
    };
  }
}
