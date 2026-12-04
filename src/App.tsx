import { useEffect, useMemo, useRef, useState } from 'react';
import { CheckCircle2, WifiOff, X, XCircle } from 'lucide-react';
import type {
  BatchExtractResponse,
  CapabilitiesResponse,
  ContentType,
  ExtractionJob,
  InstagramFetchScope,
  MediaItem,
  Platform,
  ZipOptions,
  ZipPartDownloadItem,
} from './types';
import { TopBar } from './components/TopBar';
import { IntakeRail, type IntakeMode } from './components/IntakeRail';
import { StagingDeck, type MediaTypeFilter } from './components/StagingDeck';
import { LightboxModal } from './components/LightboxModal';
import { buildProxyUrl } from './components/MediaThumbnail';
import { useOnlineStatus } from './hooks/usePWAInstall';
import { classifyUrl } from './utils/urlParser';
import {
  canHashItemThumbnail,
  computeThumbnailDHash,
  deduplicateRedditItems,
} from './utils/redditDedup';
import { inspectZipBlob } from './utils/zipInspector';

interface ToastState {
  tone: 'success' | 'error';
  message: string;
}

const AUTO_STREAM_PROFILE_TYPES = new Set<ContentType>([
  'ig_profile',
  'reddit_user',
  'redgifs_profile',
]);

function getAdaptiveDelayMs(platform: Platform | null, pagesWalked: number): number {
  if (platform === 'redgifs') {
    return pagesWalked >= 6 ? 700 : 350;
  }
  if (platform === 'instagram') {
    return pagesWalked >= 4 ? 1400 : 800;
  }
  // Reddit
  return pagesWalked >= 5 ? 900 : 450;
}

/**
 * Uniquely identifies an extracted media entry so retries never duplicate the same submission,
 * while separate Reddit reposts sharing the same mediaUrl still reach the earliest-original dedup engine.
 */
function itemSubmissionKey(item: MediaItem, jobPlatform: Platform | null): string {
  const effectivePlatform = jobPlatform || item.platform;
  if (effectivePlatform === 'reddit') {
    const postKey = item.postId || item.sourceUrl;
    return `reddit::${postKey}::${item.indexInGroup}::${item.mediaUrl}`;
  }
  if (effectivePlatform === 'redgifs') {
    const clipKey = item.postId || item.sourceUrl;
    return `redgifs::${clipKey}::${item.mediaUrl}`;
  }
  if (effectivePlatform === 'instagram') {
    return `instagram::${item.sourceUrl}::${item.indexInGroup}::${item.igCategory || item.mediaType}::${item.filename}`;
  }
  return item.mediaUrl;
}

/**
 * Packs selected items into video-aware ZIP parts so 600+ HD videos
 * (e.g. RedGIFs clips) never exceed the server's 300 MB per-ZIP cap.
 * Pure images pack up to maxImageItems (50/part); pure videos pack up to maxVideoItems (12/part).
 */
function buildSmartZipChunks(
  chosenItems: MediaItem[],
  maxImageItems: number,
  maxVideoItems: number,
): MediaItem[][] {
  const chunks: MediaItem[][] = [];
  let current: MediaItem[] = [];
  let weight = 0;
  const videoWeight = maxImageItems / Math.max(maxVideoItems, 1);

  for (const item of chosenItems) {
    const itemWeight = item.mediaType === 'video' ? videoWeight : 1;
    if (
      current.length > 0 &&
      (current.length >= maxImageItems || weight + itemWeight > maxImageItems + 0.01)
    ) {
      chunks.push(current);
      current = [];
      weight = 0;
    }
    current.push(item);
    weight += itemWeight;
  }

  if (current.length > 0) {
    chunks.push(current);
  }
  return chunks;
}

/**
 * Extracts a clean, filesystem-safe username slug from selected items
 * (Instagram @handle, Reddit u/username, RedGIFs @creator) so downloaded
 * ZIP archives and extracted folders always identify the user rather than subreddits.
 */
function extractCleanUsername(item: Pick<MediaItem, 'author' | 'sourceContainer'>): string {
  const candidates = [item.author, item.sourceContainer];
  for (const candidate of candidates) {
    const raw = (candidate || '').trim();
    if (!raw) continue;
    const stripped = raw
      .replace(/^@+/, '')
      .replace(/^u\//i, '')
      .replace(/^r\//i, '');
    if (!stripped || /^\[?deleted\]?$/i.test(stripped) || stripped.toLowerCase() === 'unknown') {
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
}

function buildUsernameSlug(chosenItems: MediaItem[]): string {
  const seen = new Set<string>();
  const names: string[] = [];

  for (const item of chosenItems) {
    const cleaned = extractCleanUsername(item);
    if (!cleaned) continue;
    const lower = cleaned.toLowerCase();
    if (!seen.has(lower)) {
      seen.add(lower);
      names.push(cleaned);
    }
  }

  if (names.length === 0) return 'pulldeck';
  if (names.length === 1) return names[0];
  if (names.length === 2) return `${names[0]}_${names[1]}`.slice(0, 56);
  return `${names[0]}_${names[1]}_plus${names.length - 2}`.slice(0, 56);
}

export default function App() {
  const [theme, setTheme] = useState<'dark' | 'light'>('dark');
  const [activePlatform, setActivePlatform] = useState<Platform>('instagram');
  const [intakeMode, setIntakeMode] = useState<IntakeMode>('single');
  const [inputsByPlatform, setInputsByPlatform] = useState<Record<Platform, string>>({
    instagram: '',
    reddit: '',
    redgifs: '',
  });
  const [zipOptions, setZipOptions] = useState<ZipOptions>({
    organizeByFolder: true,
    includeMetadataJson: false,
  });

  const [jobs, setJobs] = useState<ExtractionJob[]>([]);
  const [items, setItems] = useState<MediaItem[]>([]);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());

  // Multi-signal deduplication state for Reddit & RedGIFs (strictly in-memory)
  const [showDuplicatesByPlatform, setShowDuplicatesByPlatform] = useState<
    Record<'reddit' | 'redgifs', boolean>
  >({ reddit: false, redgifs: false });
  const [visualHashes, setVisualHashes] = useState<Map<string, bigint | null>>(
    () => new Map(),
  );
  const [hashScanTick, setHashScanTick] = useState(0);
  const hashedIdsRef = useRef<Set<string>>(new Set());
  const inFlightHashIdsRef = useRef<Set<string>>(new Set());
  const autoDeselectedDupIdsRef = useRef<Set<string>>(new Set());
  const activeDedupIdsRef = useRef<Set<string>>(new Set());
  const unmountedRef = useRef(false);

  const [typeFilter, setTypeFilter] = useState<MediaTypeFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [viewMode, setViewMode] = useState<'grid' | 'table'>('grid');
  const [lightboxItemId, setLightboxItemId] = useState<string | null>(null);

  const [isExtracting, setIsExtracting] = useState(false);
  const [loadingMoreJobUrl, setLoadingMoreJobUrl] = useState<string | null>(null);
  const [autoLoadingJobUrl, setAutoLoadingJobUrl] = useState<string | null>(null);
  const stopAutoLoadRef = useRef(false);
  const autoLoadRunIdRef = useRef(0);

  const [isBundlingZip, setIsBundlingZip] = useState(false);
  const [zipProgressLabel, setZipProgressLabel] = useState<string | null>(null);
  const [zipParts, setZipParts] = useState<ZipPartDownloadItem[]>([]);
  const [zipPartsPlatform, setZipPartsPlatform] = useState<Platform | null>(null);
  const stopZipRef = useRef(false);
  const zipPartsRef = useRef<ZipPartDownloadItem[]>([]);
  const [capabilities, setCapabilities] = useState<CapabilitiesResponse | null>(null);
  const [toast, setToast] = useState<ToastState | null>(null);

  // Mobile/Desktop auto-fetch on paste, before-fetch Instagram scope & ephemeral memory-only session
  const [autoFetchOnPaste, setAutoFetchOnPaste] = useState(true);
  const [instagramScope, setInstagramScope] = useState<InstagramFetchScope>('all');
  const [igSession, setIgSession] = useState<{
    sessionId: string;
    username: string;
  } | null>(null);
  const [isVerifyingIgSession, setIsVerifyingIgSession] = useState(false);
  const shareTargetConsumedRef = useRef(false);
  const isOnline = useOnlineStatus();

  const maxZipImages = capabilities?.maxZipItems ?? 150;
  const maxZipVideos = capabilities?.maxZipVideoItems ?? 12;

  useEffect(() => {
    zipPartsRef.current = zipParts;
  }, [zipParts]);

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      for (const part of zipPartsRef.current) {
        if (part.blobUrl) URL.revokeObjectURL(part.blobUrl);
      }
    };
  }, []);

  useEffect(() => {
    document.documentElement.classList.toggle('dark', theme === 'dark');
  }, [theme]);

  function showToast(tone: 'success' | 'error', message: string) {
    setToast({ tone, message });
  }

  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(null), 4200);
    return () => clearTimeout(timer);
  }, [toast]);

  useEffect(() => {
    let active = true;
    fetch('/api/capabilities')
      .then((res) => (res.ok ? res.json() : null))
      .then((data: CapabilitiesResponse | null) => {
        if (active && data) setCapabilities(data);
      })
      .catch(() => {
        // ignore transient startup error
      });
    return () => {
      active = false;
    };
  }, []);

  const jobPlatformById = useMemo(() => {
    const map = new Map<string, Platform | null>();
    for (const j of jobs) {
      map.set(j.id, j.platform);
    }
    return map;
  }, [jobs]);

  const redditItems = useMemo(
    () =>
      items.filter((item) => {
        const jobPlatform = jobPlatformById.get(item.jobId);
        return (jobPlatform || item.platform) === 'reddit';
      }),
    [items, jobPlatformById],
  );

  const redgifsItems = useMemo(
    () =>
      items.filter((item) => {
        const jobPlatform = jobPlatformById.get(item.jobId);
        return (jobPlatform || item.platform) === 'redgifs';
      }),
    [items, jobPlatformById],
  );

  const redditDedup = useMemo(
    () => deduplicateRedditItems(redditItems, visualHashes, { matchTitles: true }),
    [redditItems, visualHashes],
  );

  const redgifsDedup = useMemo(
    () => deduplicateRedditItems(redgifsItems, visualHashes, { matchTitles: false }),
    [redgifsItems, visualHashes],
  );

  const dedupEligibleItems = useMemo(
    () => [...redditItems, ...redgifsItems],
    [redditItems, redgifsItems],
  );

  // Progressive background visual thumbnail hashing (Layer 3 dHash) for Reddit & RedGIFs
  useEffect(() => {
    activeDedupIdsRef.current = new Set(dedupEligibleItems.map((item) => item.id));

    const hashable = dedupEligibleItems.filter(
      (item) =>
        canHashItemThumbnail(item) &&
        !hashedIdsRef.current.has(item.id) &&
        !inFlightHashIdsRef.current.has(item.id),
    );
    if (hashable.length === 0) return;

    let cancelled = false;
    let cursor = 0;
    const CONCURRENCY = 6;
    const pendingBatch = new Map<string, bigint | null>();

    const flushBatch = () => {
      if (pendingBatch.size === 0 || unmountedRef.current) return;
      const entries = Array.from(pendingBatch.entries()).filter(([id]) =>
        activeDedupIdsRef.current.has(id),
      );
      pendingBatch.clear();
      if (entries.length === 0) return;
      setVisualHashes((prev) => {
        const next = new Map(prev);
        for (const [id, hash] of entries) {
          next.set(id, hash);
        }
        return next;
      });
    };

    async function worker() {
      while (!cancelled && cursor < hashable.length) {
        const item = hashable[cursor];
        cursor += 1;
        if (hashedIdsRef.current.has(item.id) || inFlightHashIdsRef.current.has(item.id)) {
          continue;
        }
        inFlightHashIdsRef.current.add(item.id);
        let hash: bigint | null = null;
        try {
          hash = await computeThumbnailDHash(buildProxyUrl(item.thumbnailUrl));
        } catch {
          hash = null;
        } finally {
          inFlightHashIdsRef.current.delete(item.id);
        }
        if (unmountedRef.current) {
          return;
        }
        if (!activeDedupIdsRef.current.has(item.id)) {
          continue;
        }
        hashedIdsRef.current.add(item.id);
        pendingBatch.set(item.id, hash);
        if (pendingBatch.size >= 8) {
          flushBatch();
          if (!cancelled) {
            await new Promise((r) => setTimeout(r, 20));
          }
        }
      }
    }

    const workers = Array.from(
      { length: Math.min(CONCURRENCY, hashable.length) },
      () => worker(),
    );
    let rekickTimer: number | undefined;
    void Promise.all(workers).finally(() => {
      flushBatch();
      if (unmountedRef.current) return;
      // Self-heal if an earlier cancellation or in-flight overlap left unhashed items behind
      const stillPending = dedupEligibleItems.some(
        (item) =>
          activeDedupIdsRef.current.has(item.id) &&
          canHashItemThumbnail(item) &&
          !hashedIdsRef.current.has(item.id) &&
          !inFlightHashIdsRef.current.has(item.id),
      );
      if (stillPending) {
        rekickTimer = window.setTimeout(() => {
          if (!unmountedRef.current) {
            setHashScanTick((t) => t + 1);
          }
        }, 120);
      }
    });

    return () => {
      cancelled = true;
      if (rekickTimer !== undefined) {
        clearTimeout(rekickTimer);
      }
    };
  }, [dedupEligibleItems, hashScanTick]);

  const activeVisualScanProgress = useMemo(() => {
    const targetItems =
      activePlatform === 'reddit'
        ? redditItems
        : activePlatform === 'redgifs'
          ? redgifsItems
          : [];
    const hashableTotal = targetItems.filter(canHashItemThumbnail).length;
    if (hashableTotal <= 1) return null;
    let scanned = 0;
    for (const item of targetItems) {
      if (canHashItemThumbnail(item) && visualHashes.has(item.id)) {
        scanned += 1;
      }
    }
    if (scanned >= hashableTotal) return null;
    return { scanned, total: hashableTotal };
  }, [activePlatform, redditItems, redgifsItems, visualHashes]);

  // Guarantee single-copy earliest-original selection on BOTH Reddit and RedGIFs
  useEffect(() => {
    if (redditItems.length === 0 && redgifsItems.length === 0) return;

    setSelectedIds((prev) => {
      let changed = false;
      const next = new Set(prev);

      const syncPlatformDedup = (
        annotations: Map<string, { isDuplicate: boolean; canonicalId: string }>,
        showDups: boolean,
      ) => {
        for (const [itemId, ann] of annotations.entries()) {
          if (!ann.isDuplicate) {
            autoDeselectedDupIdsRef.current.delete(itemId);
            continue;
          }
          if (next.has(itemId)) {
            // Always keep the single earliest original selected when a repeat is grouped
            if (!next.has(ann.canonicalId)) {
              next.add(ann.canonicalId);
              changed = true;
            }
            // Deselect hidden duplicates always, and auto-deselect newly detected duplicates
            // even if Show Duplicates is toggled on (user can still opt-in manually afterwards)
            if (!showDups || !autoDeselectedDupIdsRef.current.has(itemId)) {
              next.delete(itemId);
              autoDeselectedDupIdsRef.current.add(itemId);
              changed = true;
            }
          } else {
            autoDeselectedDupIdsRef.current.add(itemId);
          }
        }
      };

      syncPlatformDedup(redditDedup.annotations, showDuplicatesByPlatform.reddit);
      syncPlatformDedup(redgifsDedup.annotations, showDuplicatesByPlatform.redgifs);

      return changed ? next : prev;
    });
  }, [
    redditDedup,
    redgifsDedup,
    redditItems.length,
    redgifsItems.length,
    showDuplicatesByPlatform,
  ]);

  const countsByPlatform = useMemo(() => {
    const counts: Record<Platform, number> = {
      instagram: 0,
      reddit: 0,
      redgifs: 0,
    };
    for (const item of items) {
      const target = jobPlatformById.get(item.jobId) || item.platform;
      if (
        target === 'reddit' &&
        !showDuplicatesByPlatform.reddit &&
        redditDedup.hiddenDuplicateIds.has(item.id)
      ) {
        continue;
      }
      if (
        target === 'redgifs' &&
        !showDuplicatesByPlatform.redgifs &&
        redgifsDedup.hiddenDuplicateIds.has(item.id)
      ) {
        continue;
      }
      counts[target] += 1;
    }
    return counts;
  }, [
    items,
    jobPlatformById,
    showDuplicatesByPlatform,
    redditDedup.hiddenDuplicateIds,
    redgifsDedup.hiddenDuplicateIds,
  ]);

  const activePlatformItems = useMemo(
    () =>
      items.filter((item) => {
        const jobPlatform = jobPlatformById.get(item.jobId);
        const resolvedPlatform = jobPlatform || item.platform;
        if (resolvedPlatform !== activePlatform) return false;
        if (
          activePlatform === 'reddit' &&
          !showDuplicatesByPlatform.reddit &&
          redditDedup.hiddenDuplicateIds.has(item.id)
        ) {
          return false;
        }
        if (
          activePlatform === 'redgifs' &&
          !showDuplicatesByPlatform.redgifs &&
          redgifsDedup.hiddenDuplicateIds.has(item.id)
        ) {
          return false;
        }
        return true;
      }),
    [
      items,
      jobPlatformById,
      activePlatform,
      showDuplicatesByPlatform,
      redditDedup.hiddenDuplicateIds,
      redgifsDedup.hiddenDuplicateIds,
    ],
  );

  const activePlatformJobs = useMemo(
    () => jobs.filter((job) => job.platform === activePlatform),
    [jobs, activePlatform],
  );

  const activeSelectedItems = useMemo(
    () => activePlatformItems.filter((item) => selectedIds.has(item.id)),
    [activePlatformItems, selectedIds],
  );

  const activeZipPartCount = useMemo(
    () =>
      buildSmartZipChunks(activeSelectedItems, maxZipImages, maxZipVideos).length,
    [activeSelectedItems, maxZipImages, maxZipVideos],
  );

  const isActivePlatformScanning = useMemo(() => {
    const isLoadingActivePages =
      isExtracting ||
      (Boolean(autoLoadingJobUrl) &&
        activePlatformJobs.some((j) => j.sourceUrl === autoLoadingJobUrl)) ||
      (Boolean(loadingMoreJobUrl) &&
        activePlatformJobs.some((j) => j.sourceUrl === loadingMoreJobUrl));
    return isLoadingActivePages || Boolean(activeVisualScanProgress);
  }, [
    isExtracting,
    autoLoadingJobUrl,
    loadingMoreJobUrl,
    activePlatformJobs,
    activeVisualScanProgress,
  ]);

  function buildExtractHeaders(includeIgSession: boolean): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (includeIgSession && igSession?.sessionId) {
      headers['X-Instagram-Session'] = igSession.sessionId;
    }
    return headers;
  }

  async function handleConnectIgSession(rawSessionId: string): Promise<boolean> {
    const trimmed = rawSessionId.trim();
    if (!trimmed || isVerifyingIgSession) return false;
    setIsVerifyingIgSession(true);
    try {
      const response = await fetch('/api/instagram/session/verify', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Instagram-Session': trimmed,
        },
        body: JSON.stringify({}),
      });
      const data = (await response.json().catch(() => ({}))) as {
        ok?: boolean;
        username?: string;
        error?: string;
      };
      if (!response.ok || !data.ok || !data.username) {
        showToast(
          'error',
          data.error || 'Could not verify Instagram sessionid cookie.',
        );
        return false;
      }
      setIgSession({ sessionId: trimmed, username: data.username });
      showToast(
        'success',
        `Session connected as @${data.username} — Stories, full Highlights & followed private profiles unlocked.`,
      );
      return true;
    } catch {
      showToast('error', 'Unable to verify Instagram session right now.');
      return false;
    } finally {
      setIsVerifyingIgSession(false);
    }
  }

  function handleDisconnectIgSession() {
    setIgSession(null);
    showToast('success', 'Instagram session disconnected (back to zero-login mode).');
  }

  async function fetchNextPageForJob(
    job: ExtractionJob,
    runId?: number,
  ): Promise<{ mergedJob: ExtractionJob; addedCount: number } | null> {
    if (!job.nextCursor) return null;
    const nextPage = (job.pageNumber || 1) + 1;

    const response = await fetch('/api/extract/batch', {
      method: 'POST',
      headers: buildExtractHeaders(job.platform === 'instagram'),
      body: JSON.stringify({
        urls: [job.sourceUrl],
        cursor: job.nextCursor,
        pageNumber: nextPage,
        instagramScope:
          job.platform === 'instagram'
            ? job.instagramScope || instagramScope
            : undefined,
      }),
    });

    if (!response.ok) {
      const errPayload = (await response.json().catch(() => ({}))) as {
        error?: string;
      };
      throw new Error(errPayload.error || `Pagination failed (${response.status})`);
    }

    const data = (await response.json()) as BatchExtractResponse;
    // If cancelled/cleared while request was in flight, discard cleanly
    if (runId !== undefined && runId !== autoLoadRunIdRef.current) {
      return null;
    }

    const updatedJob = data.jobs[0];
    let addedCount = 0;
    const addedIds: string[] = [];

    // Attach newly fetched items to the original jobId so platform scoping stays unified
    const normalizedItems = data.items.map((item) => ({
      ...item,
      jobId: job.id,
    }));

    setItems((prev) => {
      const existingKeys = new Set(
        prev.map((m) => itemSubmissionKey(m, jobPlatformById.get(m.jobId) ?? null)),
      );
      const fresh = normalizedItems.filter((m) => {
        const key = itemSubmissionKey(m, job.platform);
        if (existingKeys.has(key)) return false;
        existingKeys.add(key);
        return true;
      });
      addedCount = fresh.length;
      fresh.forEach((m) => addedIds.push(m.id));
      return [...prev, ...fresh];
    });

    if (addedIds.length > 0) {
      setSelectedIds((prev) => {
        const next = new Set(prev);
        addedIds.forEach((id) => next.add(id));
        return next;
      });
    }

    if (updatedJob?.status === 'error' && data.items.length === 0) {
      throw new Error(updatedJob.message || 'Instagram paused loading more posts.');
    }

    const mergedJob: ExtractionJob = {
      ...job,
      hasMore: Boolean(updatedJob?.hasMore && updatedJob?.nextCursor),
      nextCursor: updatedJob?.nextCursor,
      pageNumber: nextPage,
      itemCount: job.itemCount + addedCount,
      totalAvailable: updatedJob?.totalAvailable ?? job.totalAvailable,
    };

    setJobs((prev) =>
      prev.map((existing) =>
        existing.sourceUrl === job.sourceUrl ? mergedJob : existing,
      ),
    );

    return { mergedJob, addedCount };
  }

  /**
   * Adaptive Auto-Pagination Engine:
   * Streams remaining pages with platform-aware pacing, transient retry backoff,
   * and instant Stop / Clear cancellation across Instagram, Reddit, and RedGIFs.
   */
  async function streamRemainingPages(initialJob: ExtractionJob) {
    if (!initialJob.nextCursor) return;

    const runId = autoLoadRunIdRef.current + 1;
    autoLoadRunIdRef.current = runId;
    stopAutoLoadRef.current = false;
    setAutoLoadingJobUrl(initialJob.sourceUrl);

    let current: ExtractionJob = initialJob;
    let pagesWalked = 0;
    let consecutiveEmptyPages = 0;
    const MAX_AUTO_PAGES = 60;

    try {
      while (
        !stopAutoLoadRef.current &&
        runId === autoLoadRunIdRef.current &&
        current.hasMore &&
        current.nextCursor &&
        pagesWalked < MAX_AUTO_PAGES
      ) {
        await new Promise((r) =>
          setTimeout(r, getAdaptiveDelayMs(current.platform, pagesWalked)),
        );
        if (stopAutoLoadRef.current || runId !== autoLoadRunIdRef.current) {
          break;
        }

        let stepResult: { mergedJob: ExtractionJob; addedCount: number } | null = null;
        try {
          stepResult = await fetchNextPageForJob(current, runId);
        } catch {
          // Adaptive single retry with gentle backoff for transient rate limits
          if (stopAutoLoadRef.current || runId !== autoLoadRunIdRef.current) {
            break;
          }
          await new Promise((r) => setTimeout(r, 1800));
          if (stopAutoLoadRef.current || runId !== autoLoadRunIdRef.current) {
            break;
          }
          stepResult = await fetchNextPageForJob(current, runId);
        }

        if (!stepResult || runId !== autoLoadRunIdRef.current) {
          break;
        }

        pagesWalked += 1;
        current = stepResult.mergedJob;

        if (stepResult.addedCount === 0) {
          consecutiveEmptyPages += 1;
          if (consecutiveEmptyPages >= 5) break;
        } else {
          consecutiveEmptyPages = 0;
        }

        if (!current.hasMore || !current.nextCursor) {
          break;
        }
      }

      if (runId === autoLoadRunIdRef.current) {
        showToast(
          'success',
          stopAutoLoadRef.current
            ? `Paused at ${current.itemCount} fetched posts.`
            : `Loaded ${current.itemCount} posts total.`,
        );
      }
    } catch (err) {
      if (runId === autoLoadRunIdRef.current) {
        showToast(
          'error',
          err instanceof Error
            ? `${err.message} (${current.itemCount} items kept)`
            : `Paused at ${current.itemCount} items.`,
        );
      }
    } finally {
      if (runId === autoLoadRunIdRef.current) {
        setAutoLoadingJobUrl(null);
        stopAutoLoadRef.current = false;
      }
    }
  }

  async function runExtraction(urls: string[]) {
    if (urls.length === 0 || isExtracting || loadingMoreJobUrl) {
      return;
    }

    // Cancel any previous background auto-stream before starting a fresh fetch
    autoLoadRunIdRef.current += 1;
    stopAutoLoadRef.current = true;
    setAutoLoadingJobUrl(null);
    setIsExtracting(true);

    try {
      const hasInstagramUrl = urls.some((u) =>
        /(instagram\.com|instagr\.am)/i.test(u),
      );
      const activeScopeForRun = instagramScope;
      const response = await fetch('/api/extract/batch', {
        method: 'POST',
        headers: buildExtractHeaders(hasInstagramUrl),
        body: JSON.stringify({
          urls,
          instagramScope: hasInstagramUrl ? activeScopeForRun : undefined,
        }),
      });

      if (!response.ok) {
        const errPayload = (await response.json().catch(() => ({}))) as {
          error?: string;
        };
        throw new Error(errPayload.error || `Extraction failed (${response.status})`);
      }

      const data = (await response.json()) as BatchExtractResponse;

      // Auto-switch to the extracted platform if the user pasted another platform's URL
      const firstResolvedPlatform = data.jobs[0]?.platform;
      if (firstResolvedPlatform && firstResolvedPlatform !== activePlatform) {
        setActivePlatform(firstResolvedPlatform);
      }

      const incomingPlatformByJob = new Map<string, Platform | null>();
      for (const j of data.jobs) {
        incomingPlatformByJob.set(j.id, j.platform);
      }

      const replacedUrls = new Set(data.jobs.map((j) => j.sourceUrl));
      const replacedJobIds = new Set(
        jobs.filter((j) => replacedUrls.has(j.sourceUrl)).map((j) => j.id),
      );
      const removedItemIds = new Set(
        items.filter((m) => replacedJobIds.has(m.jobId)).map((m) => m.id),
      );

      setJobs((prev) => {
        return [...data.jobs, ...prev.filter((j) => !replacedUrls.has(j.sourceUrl))];
      });

      setItems((prev) => {
        const kept = prev.filter((m) => !replacedJobIds.has(m.jobId));
        const existingKeys = new Set(
          kept.map((m) => itemSubmissionKey(m, jobPlatformById.get(m.jobId) ?? null)),
        );
        const fresh = data.items.filter((m) => {
          const key = itemSubmissionKey(
            m,
            incomingPlatformByJob.get(m.jobId) ?? m.platform,
          );
          if (existingKeys.has(key)) return false;
          existingKeys.add(key);
          return true;
        });
        return [...fresh, ...kept];
      });

      setSelectedIds((prev) => {
        const next = new Set(prev);
        for (const id of removedItemIds) {
          next.delete(id);
        }
        for (const item of data.items) {
          next.add(item.id);
        }
        return next;
      });

      // Automatically continue streaming remaining pages for finite User Profiles
      // (Instagram profiles, Reddit user profiles, RedGIFs profiles)
      const autoStreamProfileJob =
        data.jobs.length === 1
          ? data.jobs.find(
              (j) =>
                j.status === 'ready' &&
                j.hasMore &&
                Boolean(j.nextCursor) &&
                AUTO_STREAM_PROFILE_TYPES.has(j.contentType),
            )
          : undefined;

      if (data.items.length > 0) {
        const privateDpOnlyJob =
          data.jobs.length === 1 &&
          data.jobs[0]?.isPrivateProfile &&
          data.items.every((item) => item.igCategory === 'dp')
            ? data.jobs[0]
            : undefined;

        if (privateDpOnlyJob) {
          setTypeFilter('all');
          showToast(
            'success',
            privateDpOnlyJob.message || 'Private profile — HD DP ready to download.',
          );
          return;
        }

        setTypeFilter('all');

        if (autoStreamProfileJob) {
          const totalHint = autoStreamProfileJob.totalAvailable
            ? ` of ${autoStreamProfileJob.totalAvailable}`
            : '';
          showToast(
            'success',
            `Loaded ${data.items.length}${totalHint} — streaming remaining pages...`,
          );
          setIsExtracting(false);
          void streamRemainingPages(autoStreamProfileJob);
          return;
        }
        showToast(
          'success',
          data.jobs.length === 1 && data.jobs[0]?.message && firstResolvedPlatform === 'instagram' && activeScopeForRun !== 'all'
            ? data.jobs[0].message
            : `Loaded ${data.items.length} ${data.items.length === 1 ? 'file' : 'files'}.`,
        );
      } else if (autoStreamProfileJob) {
        setTypeFilter('all');
        showToast(
          'success',
          'No matching media on page 1 — scanning remaining profile pages...',
        );
        setIsExtracting(false);
        void streamRemainingPages(autoStreamProfileJob);
        return;
      } else {
        const firstIssue = data.jobs.find((j) => j.status !== 'ready');
        showToast(
          'error',
          firstIssue?.message || 'No downloadable media found.',
        );
      }
    } catch (err) {
      showToast(
        'error',
        err instanceof Error ? err.message : 'Unable to fetch media.',
      );
    } finally {
      setIsExtracting(false);
    }
  }

  // Handle Android PWA Share Target (?url=... / ?text=...) & iOS Shortcut auto-fetch links on launch
  useEffect(() => {
    if (shareTargetConsumedRef.current) return;
    shareTargetConsumedRef.current = true;

    const params = new URLSearchParams(window.location.search);
    const rawCandidates = [
      params.get('url') || '',
      params.get('text') || '',
      params.get('title') || '',
    ].filter(Boolean);

    if (rawCandidates.length === 0) return;

    let extractedUrl: string | null = null;
    for (const candidate of rawCandidates) {
      const urlMatch = candidate.match(/https?:\/\/[^\s]+/i);
      const toCheck = (urlMatch ? urlMatch[0] : candidate).trim();
      const classified = classifyUrl(toCheck);
      if (classified.valid && classified.platform) {
        extractedUrl = classified.normalized;
        setActivePlatform(classified.platform);
        setIntakeMode('single');
        setInputsByPlatform((prev) => ({
          ...prev,
          [classified.platform!]: classified.normalized,
        }));
        break;
      }
    }

    // Clear query parameters cleanly without page reload
    window.history.replaceState({}, '', window.location.pathname);

    if (extractedUrl) {
      void runExtraction([extractedUrl]);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function handleLoadMore(job: ExtractionJob) {
    if (!job.nextCursor || isExtracting || loadingMoreJobUrl || autoLoadingJobUrl) {
      return;
    }
    setLoadingMoreJobUrl(job.sourceUrl);
    try {
      const result = await fetchNextPageForJob(job);
      if (result) {
        const { mergedJob, addedCount } = result;
        showToast(
          'success',
          addedCount > 0
            ? `Page ${mergedJob.pageNumber} loaded (+${addedCount} files).`
            : mergedJob.hasMore
              ? 'Page contained text-only posts — click Load more to continue.'
              : 'Reached the end of available media.',
        );
      }
    } catch (err) {
      showToast(
        'error',
        err instanceof Error ? err.message : 'Unable to load next page.',
      );
    } finally {
      setLoadingMoreJobUrl(null);
    }
  }

  async function handleLoadAll(initialJob: ExtractionJob) {
    if (!initialJob.nextCursor || isExtracting || loadingMoreJobUrl || autoLoadingJobUrl) {
      return;
    }
    await streamRemainingPages(initialJob);
  }

  function handleStopLoadAll() {
    stopAutoLoadRef.current = true;
  }

  function handleToggleSelect(id: string) {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  }

  function handleSelectVisible(visibleIds: string[]) {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      visibleIds.forEach((id) => next.add(id));
      return next;
    });
  }

  function handleDeselectPlatform() {
    const platformIdSet = new Set(activePlatformItems.map((i) => i.id));
    setSelectedIds((prev) => {
      const next = new Set(prev);
      platformIdSet.forEach((id) => next.delete(id));
      return next;
    });
  }

  function handleClearPlatform() {
    // Stop any background auto-stream running for this platform
    const activeJobMatchesPlatform = activePlatformJobs.some(
      (j) => j.sourceUrl === autoLoadingJobUrl,
    );
    if (activeJobMatchesPlatform) {
      autoLoadRunIdRef.current += 1;
      stopAutoLoadRef.current = true;
      setAutoLoadingJobUrl(null);
    }

    const allIdsForPlatform = new Set(
      items
        .filter((i) => (jobPlatformById.get(i.jobId) || i.platform) === activePlatform)
        .map((i) => i.id),
    );

    if (activePlatform === 'reddit' || activePlatform === 'redgifs') {
      setShowDuplicatesByPlatform((prev) => ({ ...prev, [activePlatform]: false }));
      allIdsForPlatform.forEach((id) => {
        hashedIdsRef.current.delete(id);
        inFlightHashIdsRef.current.delete(id);
        autoDeselectedDupIdsRef.current.delete(id);
        activeDedupIdsRef.current.delete(id);
      });
      setVisualHashes((prev) => {
        const next = new Map(prev);
        allIdsForPlatform.forEach((id) => next.delete(id));
        return next;
      });
    }

    if (zipPartsPlatform === activePlatform) {
      clearZipParts();
    }

    setInputsByPlatform((prev) => ({ ...prev, [activePlatform]: '' }));
    setJobs((prev) => prev.filter((j) => j.platform !== activePlatform));
    setItems((prev) => prev.filter((i) => !allIdsForPlatform.has(i.id)));
    setSelectedIds((prev) => {
      const next = new Set(prev);
      allIdsForPlatform.forEach((id) => next.delete(id));
      return next;
    });
    setTypeFilter('all');
    setSearchQuery('');
    setLightboxItemId(null);
    showToast('success', 'Cleared.');
  }

  function handleDownloadSingle(item: MediaItem) {
    const link = document.createElement('a');
    link.href = buildProxyUrl(item.mediaUrl, {
      download: true,
      filename: item.filename,
    });
    link.download = item.filename;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    showToast('success', `Downloading ${item.filename}`);
  }

  function handleExportUrls() {
    if (activeSelectedItems.length === 0 || isActivePlatformScanning) return;
    const lines = activeSelectedItems.map((item) => item.mediaUrl).join('\n') + '\n';
    const blob = new Blob([lines], { type: 'text/plain;charset=utf-8' });
    const blobUrl = URL.createObjectURL(blob);
    const userSlug = buildUsernameSlug(activeSelectedItems);
    const a = document.createElement('a');
    a.href = blobUrl;
    a.download = `${userSlug}-${activePlatform}-${activeSelectedItems.length}-urls.txt`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(blobUrl), 5000);
    showToast(
      'success',
      `Exported ${activeSelectedItems.length} direct media URLs.`,
    );
  }

  function triggerBlobDownload(blobUrl: string, filename: string) {
    const a = document.createElement('a');
    a.href = blobUrl;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  }

  function clearZipParts() {
    stopZipRef.current = true;
    for (const part of zipPartsRef.current) {
      if (part.blobUrl) URL.revokeObjectURL(part.blobUrl);
    }
    setZipParts([]);
    setZipPartsPlatform(null);
  }

  async function buildZipPartBlob(
    chunk: MediaItem[],
    partLabel?: string,
  ): Promise<Blob> {
    const hasInstagramItems = chunk.some((item) => item.platform === 'instagram');
    const response = await fetch('/api/download/zip', {
      method: 'POST',
      headers: buildExtractHeaders(hasInstagramItems),
      body: JSON.stringify({
        items: chunk.map((item) => ({
          id: item.id,
          platform: item.platform,
          sourceContainer: item.sourceContainer,
          author: item.author,
          title: item.title,
          mediaUrl: item.mediaUrl,
          sourceUrl: item.sourceUrl,
          filename: item.filename,
          mediaType: item.mediaType,
          indexInGroup: item.indexInGroup,
        })),
        options: zipOptions,
        partLabel,
      }),
    });

    if (!response.ok) {
      const errPayload = (await response.json().catch(() => ({}))) as {
        error?: string;
      };
      throw new Error(errPayload.error || `ZIP bundling failed (${response.status})`);
    }

    return response.blob();
  }

  function handleSaveZipPart(partNumber: number) {
    const part = zipPartsRef.current.find((p) => p.partNumber === partNumber);
    if (!part?.blobUrl) return;
    triggerBlobDownload(part.blobUrl, part.filename);
    showToast('success', `Saved ${part.filename}`);
  }

  async function handleRetryZipPart(partNumber: number) {
    const part = zipPartsRef.current.find((p) => p.partNumber === partNumber);
    if (!part || isBundlingZip) return;

    setIsBundlingZip(true);
    setZipProgressLabel(`Retrying Part ${part.partNumber}/${part.totalParts}...`);
    setZipParts((prev) =>
      prev.map((p) =>
        p.partNumber === partNumber
          ? { ...p, status: 'building', error: undefined }
          : p,
      ),
    );

    try {
      const blob = await buildZipPartBlob(
        part.items,
        `part-${part.partNumber}-of-${part.totalParts}`,
      );
      const inspected = await inspectZipBlob(blob);
      const packagedCount = inspected ? inspected.mediaCount : part.fileCount;
      const skippedCount = Math.max(0, part.fileCount - packagedCount);

      if (packagedCount === 0) {
        throw new Error('None of the files in this part could be fetched upstream.');
      }

      const blobUrl = URL.createObjectURL(blob);
      setZipParts((prev) =>
        prev.map((p) => {
          if (p.partNumber !== partNumber) return p;
          if (p.blobUrl) URL.revokeObjectURL(p.blobUrl);
          return {
            ...p,
            status: 'downloaded',
            blobUrl,
            sizeBytes: blob.size,
            packagedCount,
            skippedCount,
            error: undefined,
          };
        }),
      );
      triggerBlobDownload(blobUrl, part.filename);
      showToast(
        'success',
        skippedCount > 0
          ? `Part ${part.partNumber} downloaded (${packagedCount} of ${part.fileCount} files; ${skippedCount} unavailable upstream).`
          : `Part ${part.partNumber} ready and downloaded (${packagedCount} files).`,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Retry failed';
      setZipParts((prev) =>
        prev.map((p) =>
          p.partNumber === partNumber ? { ...p, status: 'error', error: msg } : p,
        ),
      );
      showToast('error', `Part ${part.partNumber}: ${msg}`);
    } finally {
      setIsBundlingZip(false);
      setZipProgressLabel(null);
    }
  }

  async function handleDownloadZip() {
    if (
      activeSelectedItems.length === 0 ||
      isBundlingZip ||
      isActivePlatformScanning
    ) {
      return;
    }

    const chunks = buildSmartZipChunks(
      activeSelectedItems,
      maxZipImages,
      maxZipVideos,
    );

    // Clear previous part queue and revoke old blob URLs
    clearZipParts();
    stopZipRef.current = false;
    setIsBundlingZip(true);

    // Single ZIP fast path
    if (chunks.length === 1) {
      const chunk = chunks[0];
      const userSlug = buildUsernameSlug(chunk);
      setZipProgressLabel('Packaging ZIP...');
      try {
        const blob = await buildZipPartBlob(chunk);
        const inspected = await inspectZipBlob(blob);
        const packagedCount = inspected ? inspected.mediaCount : chunk.length;
        const skippedCount = Math.max(0, chunk.length - packagedCount);

        if (packagedCount === 0) {
          showToast(
            'error',
            'None of the selected files could be fetched from the remote host.',
          );
          return;
        }

        const blobUrl = URL.createObjectURL(blob);
        const filename = `${userSlug}-${activePlatform}-${packagedCount}-files.zip`;
        triggerBlobDownload(blobUrl, filename);
        setTimeout(() => URL.revokeObjectURL(blobUrl), 60_000);
        showToast(
          'success',
          skippedCount > 0
            ? `Downloaded ${packagedCount} of ${chunk.length} files (${skippedCount} unavailable upstream — see download-notes.txt).`
            : `Downloaded ${filename} (${packagedCount} ${packagedCount === 1 ? 'file' : 'files'}).`,
        );
      } catch (err) {
        showToast(
          'error',
          err instanceof Error ? err.message : 'Failed to build ZIP bundle.',
        );
      } finally {
        setIsBundlingZip(false);
        setZipProgressLabel(null);
      }
      return;
    }

    // Multi-Part ZIP Queue: builds all parts, keeps Blobs in memory for 0ms 1-click save
    // so browser/iframe automatic multi-download blocks NEVER lose parts 3..N
    const targetPlatform = activePlatform;
    const batchUserSlug = buildUsernameSlug(activeSelectedItems);
    const initialParts: ZipPartDownloadItem[] = chunks.map((chunk, idx) => ({
      partNumber: idx + 1,
      totalParts: chunks.length,
      fileCount: chunk.length,
      filename: `${batchUserSlug}-${targetPlatform}-part-${idx + 1}-of-${chunks.length}.zip`,
      status: 'pending',
      items: chunk,
    }));

    setZipPartsPlatform(targetPlatform);
    setZipParts(initialParts);

    let completedCount = 0;
    let failedCount = 0;
    let totalPackagedFiles = 0;
    let totalSkippedFiles = 0;

    try {
      for (let partIdx = 0; partIdx < initialParts.length; partIdx += 1) {
        if (stopZipRef.current) break;
        const part = initialParts[partIdx];
        const partNumber = part.partNumber;

        setZipProgressLabel(`ZIP Part ${partNumber}/${chunks.length}...`);
        setZipParts((prev) =>
          prev.map((p) =>
            p.partNumber === partNumber ? { ...p, status: 'building' } : p,
          ),
        );

        try {
          const blob = await buildZipPartBlob(
            part.items,
            `part-${partNumber}-of-${chunks.length}`,
          );
          if (stopZipRef.current) break;

          const inspected = await inspectZipBlob(blob);
          const packagedCount = inspected ? inspected.mediaCount : part.fileCount;
          const skippedCount = Math.max(0, part.fileCount - packagedCount);

          if (packagedCount === 0) {
            throw new Error('None of the files in this part were reachable upstream.');
          }

          const blobUrl = URL.createObjectURL(blob);
          setZipParts((prev) =>
            prev.map((p) =>
              p.partNumber === partNumber
                ? {
                    ...p,
                    status: 'downloaded',
                    blobUrl,
                    sizeBytes: blob.size,
                    packagedCount,
                    skippedCount,
                  }
                : p,
            ),
          );
          triggerBlobDownload(blobUrl, part.filename);
          completedCount += 1;
          totalPackagedFiles += packagedCount;
          totalSkippedFiles += skippedCount;

          // Space out automatic downloads to avoid browser burst throttling
          if (partIdx < initialParts.length - 1 && !stopZipRef.current) {
            await new Promise((r) => setTimeout(r, 1600));
          }
        } catch (err) {
          failedCount += 1;
          const msg = err instanceof Error ? err.message : 'Packaging failed';
          setZipParts((prev) =>
            prev.map((p) =>
              p.partNumber === partNumber ? { ...p, status: 'error', error: msg } : p,
            ),
          );
        }
      }

      if (stopZipRef.current) {
        showToast(
          'success',
          `Stopped after packaging ${completedCount} of ${chunks.length} ZIP parts (${totalPackagedFiles} files).`,
        );
      } else if (failedCount > 0) {
        showToast(
          'error',
          `Packaged ${completedCount}/${chunks.length} ZIP parts (${totalPackagedFiles} files; ${failedCount} failed — click Retry on failed parts).`,
        );
      } else if (totalSkippedFiles > 0) {
        showToast(
          'success',
          `All ${chunks.length} ZIP parts ready (${totalPackagedFiles} of ${activeSelectedItems.length} files; ${totalSkippedFiles} unavailable upstream). Click any part button if your browser blocked auto-save.`,
        );
      } else {
        showToast(
          'success',
          `All ${chunks.length} ZIP parts ready (${totalPackagedFiles} files). Click any part button if your browser blocked auto-save.`,
        );
      }
    } finally {
      setIsBundlingZip(false);
      setZipProgressLabel(null);
    }
  }

  const lightboxIndex = lightboxItemId
    ? activePlatformItems.findIndex((i) => i.id === lightboxItemId)
    : -1;

  return (
    <div className="min-h-screen flex flex-col bg-[#FAFAFA] dark:bg-[#09090B] text-[#09090B] dark:text-[#FAFAFA]">
      <TopBar
        activePlatform={activePlatform}
        onPlatformChange={(p) => {
          setActivePlatform(p);
          setTypeFilter('all');
          setSearchQuery('');
        }}
        countsByPlatform={countsByPlatform}
        theme={theme}
        onToggleTheme={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
      />

      <main className="flex-1 max-w-[1200px] w-full mx-auto px-3 sm:px-8 pt-3.5 sm:py-6 pb-[calc(5.25rem+env(safe-area-inset-bottom))] sm:pb-6 flex flex-col gap-3.5 sm:gap-5">
        <IntakeRail
          platform={activePlatform}
          mode={intakeMode}
          onModeChange={setIntakeMode}
          rawInput={inputsByPlatform[activePlatform]}
          onRawInputChange={(val) =>
            setInputsByPlatform((prev) => ({ ...prev, [activePlatform]: val }))
          }
          zipOptions={zipOptions}
          onZipOptionsChange={setZipOptions}
          isExtracting={isExtracting}
          onExtract={runExtraction}
          capabilities={capabilities}
          autoFetchOnPaste={autoFetchOnPaste}
          onToggleAutoFetchOnPaste={() => setAutoFetchOnPaste((prev) => !prev)}
          instagramScope={instagramScope}
          onInstagramScopeChange={setInstagramScope}
          igSessionUsername={igSession?.username ?? null}
          isVerifyingIgSession={isVerifyingIgSession}
          onConnectIgSession={handleConnectIgSession}
          onDisconnectIgSession={handleDisconnectIgSession}
        />

        <StagingDeck
          platform={activePlatform}
          items={activePlatformItems}
          jobs={activePlatformJobs}
          selectedIds={selectedIds}
          typeFilter={typeFilter}
          onTypeFilterChange={setTypeFilter}
          searchQuery={searchQuery}
          onSearchQueryChange={setSearchQuery}
          viewMode={viewMode}
          onViewModeChange={setViewMode}
          isExtracting={isExtracting}
          loadingMoreJobUrl={loadingMoreJobUrl}
          autoLoadingJobUrl={autoLoadingJobUrl}
          isBundlingZip={isBundlingZip}
          zipProgressLabel={zipProgressLabel}
          zipPartCount={activeZipPartCount}
          zipParts={zipPartsPlatform === activePlatform ? zipParts : []}
          onSaveZipPart={handleSaveZipPart}
          onRetryZipPart={handleRetryZipPart}
          onStopZip={() => {
            stopZipRef.current = true;
          }}
          onDismissZipParts={clearZipParts}
          selectedCount={activeSelectedItems.length}
          duplicateAnnotations={
            activePlatform === 'reddit'
              ? redditDedup.annotations
              : activePlatform === 'redgifs'
                ? redgifsDedup.annotations
                : undefined
          }
          duplicateCount={
            activePlatform === 'reddit'
              ? redditDedup.duplicateCount
              : activePlatform === 'redgifs'
                ? redgifsDedup.duplicateCount
                : 0
          }
          showDuplicates={
            activePlatform === 'reddit'
              ? showDuplicatesByPlatform.reddit
              : activePlatform === 'redgifs'
                ? showDuplicatesByPlatform.redgifs
                : false
          }
          onToggleShowDuplicates={
            activePlatform === 'reddit' || activePlatform === 'redgifs'
              ? () =>
                  setShowDuplicatesByPlatform((prev) => ({
                    ...prev,
                    [activePlatform]: !prev[activePlatform],
                  }))
              : undefined
          }
          visualScanProgress={activeVisualScanProgress}
          onToggleSelect={handleToggleSelect}
          onSelectVisible={handleSelectVisible}
          onDeselectPlatform={handleDeselectPlatform}
          onClearPlatform={handleClearPlatform}
          onPreviewItem={(item) => setLightboxItemId(item.id)}
          onDownloadSingle={handleDownloadSingle}
          onDownloadZip={handleDownloadZip}
          onExportUrls={handleExportUrls}
          onRetryJob={(url) => runExtraction([url])}
          onLoadMore={handleLoadMore}
          onLoadAll={handleLoadAll}
          onStopLoadAll={handleStopLoadAll}
          hasInstagramSession={Boolean(igSession)}
        />
      </main>

      {lightboxIndex >= 0 && (
        <LightboxModal
          items={activePlatformItems}
          activeIndex={lightboxIndex}
          selectedIds={selectedIds}
          onClose={() => setLightboxItemId(null)}
          onNavigate={(idx) =>
            setLightboxItemId(activePlatformItems[idx]?.id ?? null)
          }
          onToggleSelect={handleToggleSelect}
          onDownloadSingle={handleDownloadSingle}
        />
      )}

      {!isOnline && (
        <div
          role="status"
          aria-live="polite"
          className="fixed bottom-[calc(4.5rem+env(safe-area-inset-bottom))] left-3 right-3 sm:right-auto sm:bottom-5 sm:left-5 z-50 bg-white dark:bg-[#18181B] border border-[#E4E4E7] dark:border-[#27272A] rounded-lg px-3.5 py-2.5 sm:py-2 shadow-sm flex items-center gap-2 text-xs text-[#B45309] dark:text-[#FBBF24]"
        >
          <WifiOff className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
          <span className="font-medium">Offline — reconnect to fetch new media.</span>
        </div>
      )}

      {toast && (
        <div
          role="status"
          aria-live="polite"
          className="fixed bottom-[calc(4.5rem+env(safe-area-inset-bottom))] left-3 right-3 sm:left-auto sm:bottom-5 sm:right-5 z-50 sm:max-w-sm bg-white dark:bg-[#18181B] border border-[#E4E4E7] dark:border-[#27272A] rounded-lg px-4 py-3 shadow-md sm:shadow-sm flex items-center gap-3 text-sm"
        >
          {toast.tone === 'success' ? (
            <CheckCircle2
              className="w-4 h-4 text-[#15803D] dark:text-[#4ADE80] shrink-0"
              aria-hidden="true"
            />
          ) : (
            <XCircle
              className="w-4 h-4 text-[#B91C1C] dark:text-[#F87171] shrink-0"
              aria-hidden="true"
            />
          )}
          <span className="flex-1 text-[#09090B] dark:text-[#FAFAFA] text-xs font-medium leading-snug">
            {toast.message}
          </span>
          <button
            type="button"
            onClick={() => setToast(null)}
            aria-label="Dismiss notification"
            className="min-w-[32px] min-h-[32px] -mr-1.5 inline-flex items-center justify-center text-[#71717A] dark:text-[#A1A1AA] hover:text-[#09090B] dark:hover:text-[#FAFAFA] shrink-0"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}
    </div>
  );
}
