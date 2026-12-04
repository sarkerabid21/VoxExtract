export type VideoPlatform = 'youtube' | 'facebook' | 'direct' | 'unknown';

export interface ParsedVideoUrl {
  isValid: boolean;
  platform: VideoPlatform;
  canonicalKey: string;
  videoId: string | null;
  normalizedUrl: string;
  embedUrl: string | null;
  thumbnailUrl: string | null;
  errorMessage?: string;
}

export interface TranscriptSegment {
  id: string;
  index: number;
  startTimeSeconds: number;
  endTimeSeconds: number;
  timestampFormatted: string;
  speaker: string;
  detectedLanguage: string;
  originalText: string;
  banglaText: string;
  englishText: string;
  confidence: number;
  isKeyMoment?: boolean;
}

export interface VideoExtractionResult {
  id: string;
  canonicalKey: string;
  sourceUrl: string;
  platform: VideoPlatform;
  videoId: string | null;
  title: string;
  channelOrAuthor: string;
  durationSeconds: number;
  durationFormatted: string;
  primaryLanguage: string;
  detectedLanguages: string[];
  extractedAt: string;
  extractionMethod: 'caption_plus_gemini' | 'multimodal_audio' | 'url_grounding' | 'preset_demo';
  cached?: boolean;
  coalesced?: boolean;
  processingTimeMs: number;
  executiveSummary: {
    original: string;
    bangla: string;
    english: string;
  };
  keyTakeaways: Array<{
    topic: string;
    detailOriginal: string;
    detailBangla: string;
    detailEnglish: string;
    timestamp: string;
  }>;
  fullTextVerbatim: {
    original: string;
    bangla: string;
    english: string;
  };
  segments: TranscriptSegment[];
  wordCount: number;
  speakerCount: number;
}

/**
 * Parses and canonicalizes YouTube, Facebook, or direct video links.
 * Supports raw URLs as well as text copied from mobile share sheets containing a URL.
 */
export function parseVideoUrl(rawInput: string): ParsedVideoUrl {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    return {
      isValid: false,
      platform: 'unknown',
      canonicalKey: '',
      videoId: null,
      normalizedUrl: '',
      embedUrl: null,
      thumbnailUrl: null,
      errorMessage: 'অনুগ্রহ করে একটি YouTube বা Facebook ভিডিওর লিংক দিন (Please enter a video URL).',
    };
  }

  // Extract URL if user pasted mobile share text like "Watch this video https://youtu.be/xyz"
  const urlMatch = trimmed.match(/https?:\/\/[^\s"'<>]+/i);
  const candidate = urlMatch ? urlMatch[0] : trimmed;
  const withProtocol = /^https?:\/\//i.test(candidate) ? candidate : `https://${candidate}`;

  let urlObj: URL;
  try {
    urlObj = new URL(withProtocol);
  } catch {
    return {
      isValid: false,
      platform: 'unknown',
      canonicalKey: '',
      videoId: null,
      normalizedUrl: trimmed,
      embedUrl: null,
      thumbnailUrl: null,
      errorMessage: 'সঠিক লিংক ফরম্যাট দিন। যেমন: https://www.youtube.com/watch?v=... অথবা https://fb.watch/...',
    };
  }

  const host = urlObj.hostname
    .toLowerCase()
    .replace(/^www\./, '')
    .replace(/^m\./, '')
    .replace(/^web\./, '')
    .replace(/^music\./, '');

  const cleanPathname = urlObj.pathname.replace(/\/+$/, '') || '/';

  // 1. YouTube detection (watch, shorts, live, embed, youtu.be)
  if (
    host === 'youtube.com' ||
    host === 'youtu.be' ||
    host === 'youtube-nocookie.com' ||
    host.endsWith('.youtube.com')
  ) {
    let videoId: string | null = null;

    if (host === 'youtu.be') {
      videoId = cleanPathname.split('/').filter(Boolean)[0] || null;
    } else if (cleanPathname === '/watch') {
      videoId = urlObj.searchParams.get('v') || urlObj.searchParams.get('vi');
    } else if (
      cleanPathname.startsWith('/shorts/') ||
      cleanPathname.startsWith('/embed/') ||
      cleanPathname.startsWith('/live/') ||
      cleanPathname.startsWith('/v/') ||
      cleanPathname.startsWith('/clip/')
    ) {
      const parts = cleanPathname.split('/').filter(Boolean);
      videoId = parts[1] || null;
    } else if (urlObj.searchParams.get('v')) {
      videoId = urlObj.searchParams.get('v');
    }

    if (videoId && /^[a-zA-Z0-9_-]{6,24}$/.test(videoId)) {
      return {
        isValid: true,
        platform: 'youtube',
        canonicalKey: `yt:${videoId}`,
        videoId,
        normalizedUrl: `https://www.youtube.com/watch?v=${videoId}`,
        embedUrl: `https://www.youtube.com/embed/${videoId}`,
        thumbnailUrl: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
      };
    }

    return {
      isValid: false,
      platform: 'youtube',
      canonicalKey: '',
      videoId: null,
      normalizedUrl: withProtocol,
      embedUrl: null,
      thumbnailUrl: null,
      errorMessage: 'এই YouTube লিংক থেকে ভিডিও আইডি পাওয়া যায়নি। অনুগ্রহ করে সম্পূর্ণ ভিডিও লিংকটি দিন।',
    };
  }

  // 2. Facebook detection (watch, videos, reel, share/v, share/r, fb.watch, story_fbid)
  if (
    host === 'facebook.com' ||
    host === 'fb.watch' ||
    host === 'fb.com' ||
    host.endsWith('.facebook.com') ||
    host.endsWith('.fb.com')
  ) {
    let fbId: string | null = null;
    const pathParts = cleanPathname.split('/').filter(Boolean);

    if (host === 'fb.watch') {
      fbId = pathParts[0] || 'watch-clip';
    } else if (urlObj.searchParams.get('v')) {
      fbId = urlObj.searchParams.get('v');
    } else if (urlObj.searchParams.get('story_fbid')) {
      fbId = urlObj.searchParams.get('story_fbid');
    } else {
      const markerIdx = pathParts.findIndex(
        (p) => p === 'videos' || p === 'reel' || p === 'reels' || p === 'v' || p === 'r' || p === 'posts'
      );
      if (markerIdx !== -1 && pathParts[markerIdx + 1]) {
        fbId = pathParts[markerIdx + 1];
      } else if (pathParts.length > 0) {
        fbId = pathParts.join('-').slice(0, 48);
      }
    }

    if (!fbId) {
      fbId = 'fb-video';
    }

    const preservedParams = new URLSearchParams();
    for (const key of ['v', 'story_fbid', 'id']) {
      const val = urlObj.searchParams.get(key);
      if (val) preservedParams.set(key, val);
    }
    const queryStr = preservedParams.toString();
    const cleanUrl = `${urlObj.origin}${urlObj.pathname}${queryStr ? `?${queryStr}` : ''}`;

    return {
      isValid: true,
      platform: 'facebook',
      canonicalKey: `fb:${fbId}`,
      videoId: fbId,
      normalizedUrl: cleanUrl,
      embedUrl: `https://www.facebook.com/plugins/video.php?href=${encodeURIComponent(cleanUrl)}&show_text=false`,
      thumbnailUrl: null,
    };
  }

  // 3. Direct media or other public video URLs
  if (/\.(mp4|webm|mp3|wav|m4a|ogg|mov|aac|flac)(\?.*)?$/i.test(urlObj.pathname)) {
    const fileKey = urlObj.pathname.split('/').pop() || 'media';
    return {
      isValid: true,
      platform: 'direct',
      canonicalKey: `direct:${urlObj.hostname}:${fileKey}`,
      videoId: fileKey,
      normalizedUrl: withProtocol,
      embedUrl: withProtocol,
      thumbnailUrl: null,
    };
  }

  return {
    isValid: false,
    platform: 'unknown',
    canonicalKey: '',
    videoId: null,
    normalizedUrl: withProtocol,
    embedUrl: null,
    thumbnailUrl: null,
    errorMessage:
      'Only YouTube (watch, shorts, live, youtu.be), Facebook (videos, reel, share/v, fb.watch), or direct media URLs are supported.',
  };
}

/**
 * Formats seconds into MM:SS or HH:MM:SS.
 */
export function formatTimestamp(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(Number.isFinite(totalSeconds) ? totalSeconds : 0));
  const hours = Math.floor(safe / 3600);
  const minutes = Math.floor((safe % 3600) / 60);
  const seconds = safe % 60;

  const mm = String(minutes).padStart(2, '0');
  const ss = String(seconds).padStart(2, '0');

  if (hours > 0) {
    return `${String(hours).padStart(2, '0')}:${mm}:${ss}`;
  }
  return `${mm}:${ss}`;
}

/**
 * Formats seconds into SRT timestamp HH:MM:SS,mmm
 */
export function formatSrtTimestamp(totalSeconds: number): string {
  const safe = Math.max(0, Number.isFinite(totalSeconds) ? totalSeconds : 0);
  const wholeSeconds = Math.floor(safe);
  const ms = Math.round((safe - wholeSeconds) * 1000);
  const hours = Math.floor(wholeSeconds / 3600);
  const minutes = Math.floor((wholeSeconds % 3600) / 60);
  const seconds = wholeSeconds % 60;

  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
}

/**
 * Decodes XML/HTML entities found in YouTube timedtext transcripts.
 */
export function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, dec) => String.fromCharCode(Number(dec)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Parses YouTube XML timedtext (<transcript><text start="1.2" dur="3.4">...</text></transcript>)
 */
export function parseYouTubeTimedTextXml(
  xml: string
): Array<{ startTimeSeconds: number; endTimeSeconds: number; text: string }> {
  const results: Array<{ startTimeSeconds: number; endTimeSeconds: number; text: string }> = [];
  const regex = /<text\s+start="([\d.]+)"(?:\s+dur="([\d.]+)")?[^>]*>([\s\S]*?)<\/text>/g;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(xml)) !== null) {
    const start = parseFloat(match[1]);
    const dur = match[2] ? parseFloat(match[2]) : 3.0;
    const rawText = decodeHtmlEntities(match[3].replace(/<[^>]+>/g, ''));
    if (rawText) {
      results.push({
        startTimeSeconds: Math.round(start * 10) / 10,
        endTimeSeconds: Math.round((start + dur) * 10) / 10,
        text: rawText,
      });
    }
  }
  return results;
}

/**
 * Filters transcript segments by query across original, Bangla, English, and speaker fields.
 */
export function filterTranscriptSegments(
  segments: TranscriptSegment[],
  query: string,
  speakerFilter: string = 'all'
): TranscriptSegment[] {
  const q = query.trim().toLowerCase();
  return segments.filter((seg) => {
    if (speakerFilter !== 'all' && seg.speaker !== speakerFilter) {
      return false;
    }
    if (!q) return true;
    return (
      seg.originalText.toLowerCase().includes(q) ||
      seg.banglaText.toLowerCase().includes(q) ||
      seg.englishText.toLowerCase().includes(q) ||
      seg.speaker.toLowerCase().includes(q) ||
      seg.timestampFormatted.includes(q)
    );
  });
}

export interface VirtualWindowRange {
  startIndex: number;
  endIndex: number;
  topSpacerHeight: number;
  bottomSpacerHeight: number;
  totalHeight: number;
}

/**
 * Computes virtualized window indices so even 2,000+ transcript rows render at 60fps without hanging the browser.
 */
export function computeVirtualWindow(params: {
  totalItems: number;
  itemHeight: number;
  scrollTop: number;
  viewportHeight: number;
  overscan?: number;
}): VirtualWindowRange {
  const { totalItems, itemHeight, scrollTop, viewportHeight, overscan = 6 } = params;
  if (totalItems <= 0 || itemHeight <= 0) {
    return {
      startIndex: 0,
      endIndex: 0,
      topSpacerHeight: 0,
      bottomSpacerHeight: 0,
      totalHeight: 0,
    };
  }

  const totalHeight = totalItems * itemHeight;
  const rawStart = Math.floor(Math.max(0, scrollTop) / itemHeight);
  const visibleCount = Math.ceil(Math.max(1, viewportHeight) / itemHeight);

  const startIndex = Math.max(0, rawStart - overscan);
  const endIndex = Math.min(totalItems, rawStart + visibleCount + overscan);

  const topSpacerHeight = startIndex * itemHeight;
  const bottomSpacerHeight = Math.max(0, (totalItems - endIndex) * itemHeight);

  return {
    startIndex,
    endIndex,
    topSpacerHeight,
    bottomSpacerHeight,
    totalHeight,
  };
}

export type TranscriptLanguageView = 'all_parallel' | 'original' | 'bangla' | 'english';

/**
 * Exports extraction result into SRT, TXT, or JSON string.
 */
export function exportTranscriptContent(
  extraction: VideoExtractionResult,
  format: 'txt' | 'srt' | 'json',
  langMode: TranscriptLanguageView = 'all_parallel'
): string {
  if (format === 'json') {
    return JSON.stringify(extraction, null, 2);
  }

  if (format === 'srt') {
    return extraction.segments
      .map((seg, i) => {
        const start = formatSrtTimestamp(seg.startTimeSeconds);
        const end = formatSrtTimestamp(seg.endTimeSeconds);
        let textLine = seg.originalText;
        if (langMode === 'bangla') textLine = seg.banglaText;
        else if (langMode === 'english') textLine = seg.englishText;
        else if (langMode === 'all_parallel') {
          textLine = `${seg.originalText}\n[বাংলা] ${seg.banglaText}\n[EN] ${seg.englishText}`;
        }
        return `${i + 1}\n${start} --> ${end}\n${seg.speaker}: ${textLine}\n`;
      })
      .join('\n');
  }

  // Plain text A-to-Z comprehensive export
  const header = [
    `TITLE: ${extraction.title}`,
    `SOURCE: ${extraction.sourceUrl}`,
    `PLATFORM: ${extraction.platform.toUpperCase()} | DURATION: ${extraction.durationFormatted}`,
    `DETECTED LANGUAGES: ${extraction.detectedLanguages.join(', ')}`,
    `EXTRACTED AT: ${extraction.extractedAt}`,
    `================================================================================`,
    `EXECUTIVE SUMMARY (ORIGINAL):`,
    extraction.executiveSummary.original,
    ``,
    `EXECUTIVE SUMMARY (বাংলা / BANGLA):`,
    extraction.executiveSummary.bangla,
    ``,
    `EXECUTIVE SUMMARY (ENGLISH):`,
    extraction.executiveSummary.english,
    `================================================================================`,
    `FULL A-TO-Z TIMESTAMPED VERBATIM TRANSCRIPT:`,
    ``,
  ].join('\n');

  const lines = extraction.segments.map((seg) => {
    if (langMode === 'original') {
      return `[${seg.timestampFormatted}] ${seg.speaker} (${seg.detectedLanguage}): ${seg.originalText}`;
    }
    if (langMode === 'bangla') {
      return `[${seg.timestampFormatted}] ${seg.speaker}: ${seg.banglaText}`;
    }
    if (langMode === 'english') {
      return `[${seg.timestampFormatted}] ${seg.speaker}: ${seg.englishText}`;
    }
    return [
      `[${seg.timestampFormatted}] ${seg.speaker} (${seg.detectedLanguage})`,
      `  Original : ${seg.originalText}`,
      `  বাংলা     : ${seg.banglaText}`,
      `  English  : ${seg.englishText}`,
    ].join('\n');
  });

  return `${header}${lines.join('\n\n')}\n`;
}

/**
 * Auto-detects spoken language(s) from text script Unicode ranges without requiring an extra API call.
 */
export function detectSpokenScriptLanguage(text: string): string {
  const sample = (text || '').slice(0, 4000);
  const banglaMatches = (sample.match(/[\u0980-\u09FF]/g) || []).length;
  const latinMatches = (sample.match(/[a-zA-Z]/g) || []).length;
  const devanagariMatches = (sample.match(/[\u0900-\u097F]/g) || []).length;
  const arabicMatches = (sample.match(/[\u0600-\u06FF]/g) || []).length;

  const detected: string[] = [];
  if (banglaMatches > 10) detected.push('বাংলা (Bangla)');
  if (latinMatches > 25) detected.push('English');
  if (devanagariMatches > 10) detected.push('Hindi (हिन्दी)');
  if (arabicMatches > 10) detected.push('Arabic (العربية)');

  if (detected.length === 0) {
    if (banglaMatches > 0) return 'বাংলা (Bangla)';
    if (latinMatches > 0) return 'English';
    return 'Auto-Detected Language';
  }
  return detected.join(' + ');
}

/**
 * Splits raw verbatim transcript text into timestamped segments in pure TypeScript (zero extra LLM calls).
 */
export function buildSegmentsFromRawText(
  rawText: string,
  totalDurationSeconds = 120,
  detectedLanguage?: string
): TranscriptSegment[] {
  const cleaned = (rawText || '').trim();
  if (!cleaned) return [];

  const lang = detectedLanguage || detectSpokenScriptLanguage(cleaned);

  // Split by sentences (Bangla Danda ।, period, question mark, exclamation, or newlines)
  const rawChunks = cleaned
    .split(/(?<=[।.?!])\s+|\n+/)
    .map((s) => s.trim())
    .filter(Boolean);

  // Group short sentences so each segment has ~1-2 sentences
  const grouped: string[] = [];
  let buffer = '';
  for (const chunk of rawChunks) {
    if (!buffer) {
      buffer = chunk;
    } else if ((buffer + ' ' + chunk).length <= 220) {
      buffer = `${buffer} ${chunk}`;
    } else {
      grouped.push(buffer);
      buffer = chunk;
    }
  }
  if (buffer) grouped.push(buffer);

  const count = Math.max(1, grouped.length);
  const stepSec = Math.max(5, Math.round(totalDurationSeconds / count));

  return grouped.map((text, idx) => {
    const startSec = idx * stepSec;
    const endSec = idx === count - 1 ? Math.max(startSec + stepSec, totalDurationSeconds) : (idx + 1) * stepSec;
    return {
      id: `seg-${idx + 1}`,
      index: idx,
      startTimeSeconds: startSec,
      endTimeSeconds: endSec,
      timestampFormatted: formatTimestamp(startSec),
      speaker: 'Spoken',
      detectedLanguage: lang,
      originalText: text,
      banglaText: text,
      englishText: text,
      confidence: 0.99,
    };
  });
}

/**
 * Checks whether an error from the Gemini API or upstream proxy is a transient 503 / HTML gateway / rate-limit spike.
 */
export function isTransientModelDemandError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  const lower = msg.toLowerCase();
  return (
    msg.includes('503') ||
    msg.includes('UNAVAILABLE') ||
    lower.includes('high demand') ||
    lower.includes('overloaded') ||
    msg.includes('502') ||
    msg.includes('504') ||
    msg.includes('429') ||
    msg.includes('RESOURCE_EXHAUSTED') ||
    lower.includes('fetch failed') ||
    lower.includes('unexpected token') ||
    lower.includes('<!doctype') ||
    lower.includes('not valid json') ||
    lower.includes('empty transcription')
  );
}

/**
 * Safely parses a fetch Response or raw string as JSON without throwing "Unexpected token '<', '<!doctype '... is not valid JSON".
 */
export function safeParseJsonText<T = Record<string, unknown>>(
  rawText: string,
  statusCode = 200
): { ok: boolean; data?: T; errorMessage?: string; isHtmlWarmup?: boolean } {
  const trimmed = (rawText || '').trim();
  if (!trimmed) {
    return {
      ok: false,
      errorMessage: `Empty response from server (HTTP ${statusCode}). Please try again.`,
    };
  }

  if (trimmed.startsWith('<') || trimmed.toLowerCase().startsWith('<!doctype')) {
    if (statusCode === 413) {
      return {
        ok: false,
        errorMessage:
          'ফাইলটি অনেক বড় হওয়ায় সার্ভার গ্রহণ করেনি (HTTP 413)। অডিও কম্প্রেশন চালু করা হয়েছে, অনুগ্রহ করে আবার চেষ্টা করুন।',
      };
    }
    if (statusCode === 502 || statusCode === 503 || statusCode === 504) {
      return {
        ok: false,
        isHtmlWarmup: true,
        errorMessage:
          'সার্ভার এই মুহূর্তে ব্যস্ত রয়েছে বা টাইমআউট হয়েছে (HTTP ' +
          statusCode +
          ')। অনুগ্রহ করে কয়েক সেকেন্ড পর আবার চেষ্টা করুন।',
      };
    }
    return {
      ok: false,
      isHtmlWarmup: true,
      errorMessage:
        'সার্ভার এই মুহূর্তে প্রস্তুত হচ্ছে বা ব্যস্ত রয়েছে। অনুগ্রহ করে কয়েক সেকেন্ড পর আবার চেষ্টা করুন।',
    };
  }

  try {
    const parsed = JSON.parse(trimmed) as T;
    return { ok: true, data: parsed };
  } catch {
    return {
      ok: false,
      errorMessage: 'সার্ভার রেসপন্স প্রসেস করা যায়নি। অনুগ্রহ করে আবার চেষ্টা করুন।',
    };
  }
}

/**
 * Executes a Gemini generation call with automatic exponential backoff and multi-model fallback
 * so temporary 503 UNAVAILABLE spikes or HTML gateway errors seamlessly fail over to the backup model.
 */
export async function executeWithModelFallback<T>(
  models: string[],
  task: (model: string) => Promise<T>,
  options?: { maxRetriesPerModel?: number; baseDelayMs?: number }
): Promise<{ result: T; usedModel: string }> {
  const maxRetries = options?.maxRetriesPerModel ?? 1;
  const baseDelayMs = options?.baseDelayMs ?? 200;
  let lastError: unknown;

  for (const model of models) {
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        const result = await task(model);
        return { result, usedModel: model };
      } catch (err: unknown) {
        lastError = err;
        if (!isTransientModelDemandError(err)) {
          break;
        }
        if (attempt < maxRetries) {
          const delay = baseDelayMs * Math.pow(2, attempt) + Math.floor(Math.random() * 80);
          await new Promise((r) => setTimeout(r, delay));
        }
      }
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new Error('All speech extraction models are temporarily busy. Please try again in a moment.');
}

/**
 * Converts raw JSON or HTML gateway error messages into clean, human-readable text.
 */
export function formatUserFriendlyError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? 'Unknown error');
  const lower = raw.toLowerCase();
  if (lower.includes('<!doctype') || lower.includes('unexpected token') || lower.includes('not valid json')) {
    return 'সার্ভার বা নেটওয়ার্ক প্রক্সি থেকে সাময়িক ত্রুটি এসেছে। অনুগ্রহ করে আবার চেষ্টা করুন।';
  }
  if (isTransientModelDemandError(err)) {
    return 'সার্ভারে এই মুহূর্তে অতিরিক্ত ট্রাফিক রয়েছে (Model High Demand 503)। অনুগ্রহ করে কয়েক সেকেন্ড পর আবার চেষ্টা করুন।';
  }
  try {
    if (raw.trim().startsWith('{')) {
      const parsed = JSON.parse(raw);
      if (parsed?.error?.message) {
        return String(parsed.error.message);
      }
    }
  } catch {
    // Keep raw
  }
  return raw;
}
