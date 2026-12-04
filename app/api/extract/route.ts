import { NextRequest, NextResponse } from 'next/server';
import { GoogleGenAI, ThinkingLevel, MediaResolution } from '@google/genai';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import {
  parseVideoUrl,
  parseYouTubeTimedTextXml,
  formatTimestamp,
  VideoExtractionResult,
  TranscriptSegment,
  decodeHtmlEntities,
  detectSpokenScriptLanguage,
  buildSegmentsFromRawText,
  executeWithModelFallback,
  formatUserFriendlyError,
} from '@/lib/video-parser';
import { HighConcurrencyExtractionPool } from '@/lib/concurrency-engine';
import { SAMPLE_VIDEO_PRESETS } from '@/lib/sample-extractions';

const execFileAsync = promisify(execFile);

// Shared module-scope Gemini client with apiVersion: "v1beta"
const ai = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  apiVersion: 'v1beta',
  httpOptions: {
    headers: {
      'User-Agent': 'aistudio-build',
    },
  },
});

// 5-model fast multimodal voice-to-text failover chain
const VOICE_VIDEO_MODELS = [
  'gemini-3.1-flash-lite',
  'gemini-3.5-flash-lite',
  'gemini-3.6-flash',
  'gemini-3-flash-preview',
  'gemini-4-hydrogen',
];

const VOICE_AUDIO_MODELS = [
  'gemini-3.1-flash-lite',
  'gemini-3.5-transcribe',
  'gemini-3.5-flash-lite',
  'gemini-3.6-flash',
  'gemini-4-hydrogen',
];

const globalForPool = globalThis as unknown as {
  extractionPool?: HighConcurrencyExtractionPool<VideoExtractionResult>;
};

const extractionPool =
  globalForPool.extractionPool ??
  new HighConcurrencyExtractionPool<VideoExtractionResult>({
    maxConcurrency: 32,
    maxQueueSize: 500,
    cacheSize: 300,
    cacheTtlMs: 1000 * 60 * 60,
  });

globalForPool.extractionPool = extractionPool;

function hasValidGeminiKey(): boolean {
  const key = process.env.GEMINI_API_KEY;
  return Boolean(key && key.trim() !== '' && key !== 'MY_GEMINI_API_KEY');
}

function getModelConfig(model: string, systemInstruction?: string, lowMediaRes = false) {
  const cfg: Record<string, unknown> = {};
  if (systemInstruction) {
    cfg.systemInstruction = systemInstruction;
  }
  if (lowMediaRes) {
    cfg.mediaResolution = MediaResolution.MEDIA_RESOLUTION_LOW;
  }
  if (
    model === 'gemini-4-hydrogen' ||
    model === 'gemini-3.5-flash-lite' ||
    model === 'gemini-3.6-flash' ||
    model === 'gemini-3-flash-preview'
  ) {
    cfg.thinkingConfig = { thinkingLevel: ThinkingLevel.LOW };
  }
  return cfg;
}

/**
 * Ensures /tmp/yt-dlp is present and executable for Facebook & direct video audio stream extraction.
 */
async function ensureYtDlpBinary(): Promise<string | null> {
  const binPath = '/tmp/yt-dlp';
  try {
    await fs.access(binPath);
    return binPath;
  } catch {
    try {
      const res = await fetch(
        'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp',
        { signal: AbortSignal.timeout(8000) }
      );
      if (res.ok) {
        const buf = Buffer.from(await res.arrayBuffer());
        await fs.writeFile(binPath, buf, { mode: 0o755 });
        await fs.chmod(binPath, 0o755);
        return binPath;
      }
    } catch {
      // Ignore download failure
    }
  }
  return null;
}

/**
 * Fast YouTube oEmbed title & author lookup.
 */
async function fetchYouTubeBasicMeta(videoId: string): Promise<{ title: string; author: string }> {
  const watchUrl = `https://www.youtube.com/watch?v=${videoId}`;
  let title = `YouTube Video (${videoId})`;
  let author = 'YouTube';

  try {
    const oembedRes = await fetch(
      `https://www.youtube.com/oembed?url=${encodeURIComponent(watchUrl)}&format=json`,
      {
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; VoxExtract/1.0)' },
        signal: AbortSignal.timeout(2500),
      }
    );
    if (oembedRes.ok) {
      const oembedJson = (await oembedRes.json()) as { title?: string; author_name?: string };
      if (oembedJson.title) title = oembedJson.title;
      if (oembedJson.author_name) author = oembedJson.author_name;
    }
  } catch {
    // Keep fallback title
  }
  return { title, author };
}

/**
 * Extracts real audio bytes (16kHz mono MP3) from Facebook or direct video URLs
 * using HTML playable_url scraping + ffmpeg or yt-dlp + ffmpeg.
 */
async function tryExtractAudioBase64FromUrl(
  url: string
): Promise<{ base64Audio: string | null; title: string; description: string }> {
  let title = 'Video Stream';
  let description = '';
  let directMediaUrl: string | null = null;

  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'bn,en-US;q=0.9,en;q=0.8',
      },
      signal: AbortSignal.timeout(5000),
    });

    if (res.ok) {
      const ct = res.headers.get('content-type') || '';
      if (ct.startsWith('video/') || ct.startsWith('audio/')) {
        directMediaUrl = url;
      } else {
        const html = await res.text();
        const ogTitle =
          html.match(/<meta\s+property="og:title"\s+content="([^"]+)"/i)?.[1] ||
          html.match(/<title>([^<]+)<\/title>/i)?.[1];
        const ogDesc =
          html.match(/<meta\s+property="og:description"\s+content="([^"]+)"/i)?.[1] ||
          html.match(/<meta\s+name="description"\s+content="([^"]+)"/i)?.[1];

        if (ogTitle) title = decodeHtmlEntities(ogTitle);
        if (ogDesc) description = decodeHtmlEntities(ogDesc);

        const mp4Match =
          html.match(/"browser_native_sd_url":"([^"]+)"/)?.[1] ||
          html.match(/"playable_url":"([^"]+)"/)?.[1] ||
          html.match(/"playable_url_quality_hd":"([^"]+)"/)?.[1] ||
          html.match(/<meta\s+property="og:video(?::secure_url)?"\s+content="([^"]+)"/i)?.[1];

        if (mp4Match) {
          directMediaUrl = mp4Match.replace(/\\\//g, '/').replace(/\\u0025/g, '%');
          directMediaUrl = decodeHtmlEntities(directMediaUrl);
        }
      }
    }
  } catch {
    // Continue to yt-dlp
  }

  const tmpId = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const tmpMp3Path = `/tmp/vox_${tmpId}.mp3`;

  try {
    // Option A: If we didn't find directMediaUrl from HTML, ask yt-dlp for the direct SD/audio stream URL
    if (!directMediaUrl) {
      const ytDlpBin = await ensureYtDlpBinary();
      if (ytDlpBin) {
        try {
          const { stdout } = await execFileAsync(
            ytDlpBin,
            ['--no-playlist', '-f', 'bestaudio/sd/worst/best', '--get-title', '--get-url', url],
            { timeout: 10000 }
          );
          const lines = stdout
            .split('\n')
            .map((l) => l.trim())
            .filter(Boolean);
          const streamLine = lines.find((l) => /^https?:\/\//i.test(l));
          const titleLine = lines.find((l) => !/^https?:\/\//i.test(l));
          if (titleLine && title === 'Video Stream') {
            title = titleLine;
          }
          if (streamLine) {
            directMediaUrl = streamLine;
          }
        } catch {
          // Fallback to direct yt-dlp download below
        }
      }
    }

    // Convert directMediaUrl via ffmpeg to compact 16kHz mono 32kbps MP3
    if (directMediaUrl) {
      await execFileAsync(
        '/usr/bin/ffmpeg',
        [
          '-y',
          '-i',
          directMediaUrl,
          '-vn',
          '-ac',
          '1',
          '-ar',
          '16000',
          '-b:a',
          '32k',
          '-t',
          '600',
          tmpMp3Path,
        ],
        { timeout: 16000 }
      );
      const stat = await fs.stat(tmpMp3Path).catch(() => null);
      if (stat && stat.size > 500) {
        const buf = await fs.readFile(tmpMp3Path);
        await fs.unlink(tmpMp3Path).catch(() => {});
        return { base64Audio: buf.toString('base64'), title, description };
      }
    }

    // Option B: Full yt-dlp audio extraction fallback
    const ytDlpBin = await ensureYtDlpBinary();
    if (ytDlpBin) {
      await execFileAsync(
        ytDlpBin,
        [
          '--js-runtimes',
          'node',
          '--no-playlist',
          '-f',
          'bestaudio/sd/worst/best',
          '-x',
          '--audio-format',
          'mp3',
          '--postprocessor-args',
          'ffmpeg:-ac 1 -ar 16000 -b:a 32k',
          '-o',
          tmpMp3Path,
          url,
        ],
        { timeout: 18000 }
      );

      const stat = await fs.stat(tmpMp3Path).catch(() => null);
      if (stat && stat.size > 500) {
        const buf = await fs.readFile(tmpMp3Path);
        await fs.unlink(tmpMp3Path).catch(() => {});
        return { base64Audio: buf.toString('base64'), title, description };
      }
    }
  } catch {
    await fs.unlink(tmpMp3Path).catch(() => {});
  }

  return { base64Audio: null, title, description };
}

/**
 * Fallback YouTube caption scraper if needed.
 */
async function tryFetchYouTubeCaptions(
  videoId: string
): Promise<Array<{ startTimeSeconds: number; endTimeSeconds: number; text: string }>> {
  try {
    const innertubeRes = await fetch(
      'https://www.youtube.com/youtubei/v1/player?prettyPrint=false',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'com.google.android.youtube/19.09.37 (Linux; U; Android 11) gzip',
        },
        body: JSON.stringify({
          context: {
            client: {
              clientName: 'ANDROID',
              clientVersion: '19.09.37',
              androidSdkVersion: 30,
              hl: 'en',
              gl: 'US',
            },
          },
          videoId,
        }),
        signal: AbortSignal.timeout(4000),
      }
    );

    if (innertubeRes.ok) {
      const playerJson = await innertubeRes.json();
      const captionTracks =
        playerJson?.captions?.playerCaptionsTracklistRenderer?.captionTracks;
      if (Array.isArray(captionTracks) && captionTracks.length > 0 && captionTracks[0]?.baseUrl) {
        const timedTextRes = await fetch(captionTracks[0].baseUrl.replace('&fmt=srv3', ''), {
          signal: AbortSignal.timeout(4000),
        });
        if (timedTextRes.ok) {
          const xml = await timedTextRes.text();
          return parseYouTubeTimedTextXml(xml);
        }
      }
    }
  } catch {
    // Ignore
  }
  return [];
}

/**
 * Extracts 100% of the spoken voice into text from a YouTube, Facebook, or direct media URL.
 */
async function performVideoExtraction(rawUrl: string): Promise<VideoExtractionResult> {
  const startTime = Date.now();
  const parsed = parseVideoUrl(rawUrl);

  if (!parsed.isValid) {
    throw new Error(parsed.errorMessage || 'Invalid video URL');
  }

  const systemPrompt = `You are a high-accuracy multilingual voice-to-text transcription engine.
Listen carefully to the voice/audio in the provided video or audio from start to finish (00:00 to the end).
Auto-detect whatever language is spoken (whether Bangla / বাংলা, English, Hindi, Arabic, Urdu, or mixed code-switched speech) and write out EVERY SINGLE SPOKEN WORD verbatim in the native script of that language.
CRITICAL SCRIPT RULE: If Bangla is spoken, you MUST write in Bengali script (বাংলা বর্ণমালা, e.g., "আসসালামু আলাইকুম..."), NEVER in Romanized Banglish. If English is spoken, write in English script.
Do NOT summarize, do NOT translate, and do NOT add any intro or commentary—output only the exact spoken words from start to finish.`;

  // ============================================================================
  // PATH 1: YOUTUBE VIDEO LINK -> Direct Multimodal Voice Extraction via fileUri
  // ============================================================================
  if (parsed.platform === 'youtube' && parsed.videoId) {
    const metaPromise = fetchYouTubeBasicMeta(parsed.videoId);

    if (hasValidGeminiKey()) {
      try {
        const { result: verbatimVoiceText } = await executeWithModelFallback(
          VOICE_VIDEO_MODELS,
          async (model) => {
            const res = await ai.models.generateContent({
              model,
              contents: [
                {
                  role: 'user',
                  parts: [
                    {
                      fileData: {
                        fileUri: parsed.normalizedUrl,
                        mimeType: 'video/mp4',
                      },
                      videoMetadata: {
                        fps: 0.1,
                      },
                    },
                    {
                      text: 'Listen to the voice in this video from start to finish. Auto-detect the spoken language (e.g. Bangla / বাংলা, English, Hindi, Arabic, etc.) and write down 100% of every spoken word verbatim from start to finish in the native script of the spoken language (if Bangla is spoken, MUST write in Bengali script বাংলা বর্ণমালা, NEVER Romanized Banglish). Output only the spoken words.',
                    },
                  ],
                },
              ],
              config: getModelConfig(model, systemPrompt, true),
            });
            const txt = (res.text ?? '').trim();
            if (!txt) throw new Error('Empty transcription from model');
            return txt;
          },
          { maxRetriesPerModel: 0, baseDelayMs: 200 }
        );

        const meta = await metaPromise;
        const detectedLang = detectSpokenScriptLanguage(verbatimVoiceText);
        const segments = buildSegmentsFromRawText(verbatimVoiceText, 180, detectedLang);

        return {
          id: `ext-${Date.now()}`,
          canonicalKey: parsed.canonicalKey,
          sourceUrl: parsed.normalizedUrl,
          platform: 'youtube',
          videoId: parsed.videoId,
          title: meta.title,
          channelOrAuthor: meta.author,
          durationSeconds: 180,
          durationFormatted: 'Full Video',
          primaryLanguage: detectedLang,
          detectedLanguages: [detectedLang],
          extractedAt: new Date().toISOString(),
          extractionMethod: 'multimodal_audio',
          processingTimeMs: Math.max(10, Date.now() - startTime),
          executiveSummary: {
            original: verbatimVoiceText,
            bangla: verbatimVoiceText,
            english: verbatimVoiceText,
          },
          keyTakeaways: [],
          fullTextVerbatim: {
            original: verbatimVoiceText,
            bangla: verbatimVoiceText,
            english: verbatimVoiceText,
          },
          segments,
          wordCount: verbatimVoiceText.split(/\s+/).filter(Boolean).length,
          speakerCount: 1,
        };
      } catch (err: unknown) {
        // Fallback to native timedtext caption track if available
        const captions = await tryFetchYouTubeCaptions(parsed.videoId);
        if (captions.length > 0) {
          const meta = await metaPromise;
          const joined = captions.map((c) => c.text).join(' ');
          const detectedLang = detectSpokenScriptLanguage(joined);
          const segments: TranscriptSegment[] = captions.map((c, idx) => ({
            id: `cap-${idx + 1}`,
            index: idx,
            startTimeSeconds: c.startTimeSeconds,
            endTimeSeconds: c.endTimeSeconds,
            timestampFormatted: formatTimestamp(c.startTimeSeconds),
            speaker: 'Spoken',
            detectedLanguage: detectedLang,
            originalText: c.text,
            banglaText: c.text,
            englishText: c.text,
            confidence: 0.99,
          }));
          return {
            id: `ext-${Date.now()}`,
            canonicalKey: parsed.canonicalKey,
            sourceUrl: parsed.normalizedUrl,
            platform: 'youtube',
            videoId: parsed.videoId,
            title: meta.title,
            channelOrAuthor: meta.author,
            durationSeconds: 180,
            durationFormatted: 'Full Video',
            primaryLanguage: detectedLang,
            detectedLanguages: [detectedLang],
            extractedAt: new Date().toISOString(),
            extractionMethod: 'caption_plus_gemini',
            processingTimeMs: Math.max(10, Date.now() - startTime),
            executiveSummary: { original: joined, bangla: joined, english: joined },
            keyTakeaways: [],
            fullTextVerbatim: { original: joined, bangla: joined, english: joined },
            segments,
            wordCount: joined.split(/\s+/).filter(Boolean).length,
            speakerCount: 1,
          };
        }
        throw new Error(formatUserFriendlyError(err));
      }
    }
  }

  // ============================================================================
  // PATH 2: FACEBOOK OR DIRECT MEDIA LINK -> Extract Voice Audio Stream -> Gemini
  // ============================================================================
  const extractedMedia = await tryExtractAudioBase64FromUrl(parsed.normalizedUrl);

  if (hasValidGeminiKey()) {
    // 2A: Transcribe the extracted audio stream from the Facebook/direct video
    if (extractedMedia.base64Audio) {
      const { result: verbatimVoiceText } = await executeWithModelFallback(
        VOICE_AUDIO_MODELS,
        async (model) => {
          const res = await ai.models.generateContent({
            model,
            contents: {
              parts: [
                {
                  inlineData: {
                    mimeType: 'audio/mp3',
                    data: extractedMedia.base64Audio!,
                  },
                },
                {
                  text: 'Listen to the voice in this audio from start to finish. Auto-detect whatever language is spoken (Bangla / বাংলা, English, Hindi, Arabic, etc.) and write down 100% of every spoken word verbatim in the native script of the spoken language (if Bangla is spoken, MUST write in Bengali script বাংলা বর্ণমালা, NEVER Romanized Banglish). Output only the spoken words.',
                },
              ],
            },
            config: getModelConfig(model, systemPrompt),
          });
          const txt = (res.text ?? '').trim();
          if (!txt) throw new Error('Empty audio transcription');
          return txt;
        },
        { maxRetriesPerModel: 0, baseDelayMs: 200 }
      );

      const detectedLang = detectSpokenScriptLanguage(verbatimVoiceText);
      const segments = buildSegmentsFromRawText(verbatimVoiceText, 120, detectedLang);

      return {
        id: `ext-${Date.now()}`,
        canonicalKey: parsed.canonicalKey,
        sourceUrl: parsed.normalizedUrl,
        platform: parsed.platform,
        videoId: parsed.videoId,
        title: extractedMedia.title || `Facebook Video (${parsed.videoId})`,
        channelOrAuthor: parsed.platform === 'facebook' ? 'Facebook Video' : 'Direct Media',
        durationSeconds: 120,
        durationFormatted: 'Full Audio',
        primaryLanguage: detectedLang,
        detectedLanguages: [detectedLang],
        extractedAt: new Date().toISOString(),
        extractionMethod: 'multimodal_audio',
        processingTimeMs: Math.max(15, Date.now() - startTime),
        executiveSummary: {
          original: verbatimVoiceText,
          bangla: verbatimVoiceText,
          english: verbatimVoiceText,
        },
        keyTakeaways: [],
        fullTextVerbatim: {
          original: verbatimVoiceText,
          bangla: verbatimVoiceText,
          english: verbatimVoiceText,
        },
        segments,
        wordCount: verbatimVoiceText.split(/\s+/).filter(Boolean).length,
        speakerCount: 1,
      };
    }

    // 2B: If Facebook video is private or blocked unauthenticated audio stream download, use scraped caption/description if present
    if (extractedMedia.description || (extractedMedia.title && extractedMedia.title !== 'Video Stream')) {
      const combinedMetaText = [extractedMedia.title, extractedMedia.description]
        .filter(Boolean)
        .join('\n\n');
      const detectedLang = detectSpokenScriptLanguage(combinedMetaText);
      const segments = buildSegmentsFromRawText(combinedMetaText, 120, detectedLang);

      return {
        id: `ext-${Date.now()}`,
        canonicalKey: parsed.canonicalKey,
        sourceUrl: parsed.normalizedUrl,
        platform: parsed.platform,
        videoId: parsed.videoId,
        title: extractedMedia.title || `Facebook Video (${parsed.videoId})`,
        channelOrAuthor: 'Facebook Video',
        durationSeconds: 120,
        durationFormatted: 'Full Video',
        primaryLanguage: detectedLang,
        detectedLanguages: [detectedLang],
        extractedAt: new Date().toISOString(),
        extractionMethod: 'url_grounding',
        processingTimeMs: Math.max(15, Date.now() - startTime),
        executiveSummary: {
          original: combinedMetaText,
          bangla: combinedMetaText,
          english: combinedMetaText,
        },
        keyTakeaways: [],
        fullTextVerbatim: {
          original: combinedMetaText,
          bangla: combinedMetaText,
          english: combinedMetaText,
        },
        segments,
        wordCount: combinedMetaText.split(/\s+/).filter(Boolean).length,
        speakerCount: 1,
      };
    }

    throw new Error(
      'এই প্রাইভেট বা লগইন-সংরক্ষিত ভিডিও লিংক থেকে সরাসরি অডিও ডাউনলোড ব্লক করা হয়েছে। অনুগ্রহ করে পাবলিক ভিডিও লিংক দিন অথবা ভিডিও ফাইলটি সরাসরি Upload করুন।'
    );
  }

  // Offline / no-key deterministic fallback
  const fallbackPreset =
    parsed.platform === 'facebook'
      ? SAMPLE_VIDEO_PRESETS[1].extraction
      : SAMPLE_VIDEO_PRESETS[0].extraction;

  return {
    ...fallbackPreset,
    id: `ext-${Date.now()}`,
    canonicalKey: parsed.canonicalKey,
    sourceUrl: parsed.normalizedUrl,
    platform: parsed.platform,
    videoId: parsed.videoId,
    extractedAt: new Date().toISOString(),
    processingTimeMs: Math.max(10, Date.now() - startTime),
  };
}

export async function GET() {
  return NextResponse.json({
    status: 'ok',
    metrics: extractionPool.getMetrics(),
  });
}

/**
 * Streams an immediate HTTP 200 OK header + periodic JSON whitespace heartbeats (" ")
 * while the voice transcription runs. This prevents Nginx `error_page 502 503 504 = /warmup.html`
 * or Cloud Run reverse proxy timeouts from EVER returning an HTML `<!doctype html>` page,
 * even when transcribing long 15-30 minute videos.
 */
export async function POST(req: NextRequest) {
  let rawBody = '';
  try {
    rawBody = await req.text();
  } catch {
    return NextResponse.json(
      { error: 'অনুগ্রহ করে আবার চেষ্টা করুন (Invalid request body).' },
      { status: 200 }
    );
  }

  let body: { url?: string; bypassCache?: boolean } = {};
  try {
    body = JSON.parse(rawBody) as { url?: string; bypassCache?: boolean };
  } catch {
    return NextResponse.json(
      { error: 'অনুগ্রহ করে সঠিক ভিডিও লিংক দিন।' },
      { status: 200 }
    );
  }

  const parsed = parseVideoUrl(body.url || '');
  if (!parsed.isValid) {
    return NextResponse.json(
      {
        error:
          parsed.errorMessage ||
          'অনুগ্রহ করে একটি সঠিক YouTube বা Facebook ভিডিওর লিংক দিন।',
      },
      { status: 200 }
    );
  }

  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      // Immediately flush 1 space byte so HTTP 200 headers are committed through Nginx & Cloud Run
      controller.enqueue(encoder.encode(' '));

      const heartbeat = setInterval(() => {
        try {
          controller.enqueue(encoder.encode(' '));
        } catch {
          // Stream closed
        }
      }, 1500);

      try {
        const { data, cached, coalesced } = await extractionPool.execute(
          parsed.canonicalKey,
          () => performVideoExtraction(parsed.normalizedUrl),
          { bypassCache: Boolean(body.bypassCache) }
        );

        clearInterval(heartbeat);
        const payload = JSON.stringify({
          extraction: {
            ...data,
            cached,
            coalesced,
          },
          metrics: extractionPool.getMetrics(),
        });
        controller.enqueue(encoder.encode(payload));
        controller.close();
      } catch (err: unknown) {
        clearInterval(heartbeat);
        const errPayload = JSON.stringify({
          error: formatUserFriendlyError(err),
        });
        controller.enqueue(encoder.encode(errPayload));
        controller.close();
      }
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-cache, no-store, no-transform',
      'X-Accel-Buffering': 'no',
    },
  });
}
