'use client';

import React, { useState, useMemo } from 'react';
import {
  Play,
  Upload,
  Loader2,
  AlertCircle,
  Copy,
  Check,
  Download,
  Link2,
} from 'lucide-react';
import {
  VideoExtractionResult,
  parseVideoUrl,
  safeParseJsonText,
  detectSpokenScriptLanguage,
  buildSegmentsFromRawText,
  formatTimestamp,
} from '@/lib/video-parser';
import { SAMPLE_VIDEO_PRESETS } from '@/lib/sample-extractions';
import { PWAInstallButton, OfflineIndicator } from '@/components/pwa-controls';

interface CompactAudioChunk {
  blob: Blob;
  chunkIndex: number;
  totalChunks: number;
  totalDurationSeconds: number;
}

/**
 * Encodes a mono Float32Array PCM buffer into a compact 16-bit RIFF WAV Blob.
 */
function encodeMonoPcmToWavBlob(samples: Float32Array, sampleRate: number): Blob {
  const numSamples = samples.length;
  const buffer = new ArrayBuffer(44 + numSamples * 2);
  const view = new DataView(buffer);

  const writeAscii = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeAscii(0, 'RIFF');
  view.setUint32(4, 36 + numSamples * 2, true);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // format = 1 (PCM)
  view.setUint16(22, 1, true); // channels = 1 (mono)
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // 16-bit
  writeAscii(36, 'data');
  view.setUint32(40, numSamples * 2, true);

  let offset = 44;
  for (let i = 0; i < numSamples; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(offset, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
    offset += 2;
  }

  return new Blob([buffer], { type: 'audio/wav' });
}

/**
 * Extracts and compresses the audio track from ANY uploaded video (.mp4, .webm, .mov) or audio file
 * in the browser into compact 12kHz mono WAV chunks (~1.3 MB per 60s chunk).
 */
async function extractCompactAudioChunksFromFile(file: File): Promise<CompactAudioChunk[]> {
  try {
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) {
      return [{ blob: file, chunkIndex: 0, totalChunks: 1, totalDurationSeconds: 120 }];
    }

    const audioCtx = new AudioCtx();
    const arrayBuffer = await file.arrayBuffer();
    const decodedBuffer = await audioCtx.decodeAudioData(arrayBuffer);
    await audioCtx.close().catch(() => {});

    const targetRate = 12000; // 12kHz mono = crystal clear speech at only 24 KB/sec
    const totalDuration = Math.max(1, Math.ceil(decodedBuffer.duration));
    const totalTargetSamples = Math.ceil(decodedBuffer.duration * targetRate);

    const numChannels = decodedBuffer.numberOfChannels;
    const sourceRate = decodedBuffer.sampleRate;
    const ratio = sourceRate / targetRate;
    const monoSamples = new Float32Array(totalTargetSamples);

    const channelData: Float32Array[] = [];
    for (let ch = 0; ch < numChannels; ch++) {
      channelData.push(decodedBuffer.getChannelData(ch));
    }

    for (let i = 0; i < totalTargetSamples; i++) {
      const srcIdx = Math.min(decodedBuffer.length - 1, Math.floor(i * ratio));
      let sum = 0;
      for (let ch = 0; ch < numChannels; ch++) {
        sum += channelData[ch][srcIdx];
      }
      monoSamples[i] = sum / numChannels;
    }

    const chunkDurationSec = 60;
    const samplesPerChunk = chunkDurationSec * targetRate;
    const totalChunks = Math.max(1, Math.ceil(monoSamples.length / samplesPerChunk));
    const chunks: CompactAudioChunk[] = [];

    for (let idx = 0; idx < totalChunks; idx++) {
      const start = idx * samplesPerChunk;
      const end = Math.min(monoSamples.length, start + samplesPerChunk);
      const slice = monoSamples.subarray(start, end);
      const wavBlob = encodeMonoPcmToWavBlob(slice, targetRate);
      chunks.push({
        blob: wavBlob,
        chunkIndex: idx,
        totalChunks,
        totalDurationSeconds: totalDuration,
      });
    }

    return chunks;
  } catch {
    return [{ blob: file, chunkIndex: 0, totalChunks: 1, totalDurationSeconds: 120 }];
  }
}

/**
 * Fetches an API endpoint and automatically retries if the Nginx proxy returns
 * an HTML warmup page (`<!doctype html>`) while the server is warming up.
 */
async function fetchJsonWithWarmupRetry<T>(
  url: string,
  init: RequestInit,
  maxRetries = 3
): Promise<{ ok: boolean; status: number; data?: T; errorMessage?: string }> {
  let lastParsed: { ok: boolean; data?: T; errorMessage?: string; isHtmlWarmup?: boolean } = {
    ok: false,
    errorMessage: 'Request failed',
  };
  let lastStatus = 500;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const res = await fetch(url, init);
    lastStatus = res.status;
    const rawText = await res.text();
    const parsed = safeParseJsonText<T>(rawText, res.status);
    lastParsed = parsed;

    if (parsed.ok) {
      return { ok: true, status: res.status, data: parsed.data };
    }

    if (parsed.isHtmlWarmup && attempt < maxRetries) {
      await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
      continue;
    }

    break;
  }

  return {
    ok: false,
    status: lastStatus,
    data: lastParsed.data,
    errorMessage: lastParsed.errorMessage,
  };
}

export default function HomePage() {
  const [urlInput, setUrlInput] = useState<string>('');
  const [isExtracting, setIsExtracting] = useState<boolean>(false);
  const [uploadingFileName, setUploadingFileName] = useState<string | null>(null);
  const [uploadProgressText, setUploadProgressText] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [copied, setCopied] = useState<boolean>(false);
  const [showTimestamps, setShowTimestamps] = useState<boolean>(false);

  const [extraction, setExtraction] = useState<VideoExtractionResult>(
    SAMPLE_VIDEO_PRESETS[0].extraction
  );

  const handleExtractFromUrl = async (e?: React.FormEvent, overrideUrl?: string) => {
    if (e) e.preventDefault();
    const targetUrl = (overrideUrl ?? urlInput).trim();
    setErrorMsg(null);

    const parsed = parseVideoUrl(targetUrl);
    if (!parsed.isValid) {
      setErrorMsg(
        parsed.errorMessage ||
          'অনুগ্রহ করে একটি সঠিক YouTube, Facebook বা ভিডিও/অডিও লিংক দিন (Please enter a valid video or audio URL).'
      );
      return;
    }

    setIsExtracting(true);

    try {
      const response = await fetchJsonWithWarmupRetry<{
        extraction?: VideoExtractionResult;
        error?: string;
      }>('/api/extract', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: targetUrl }),
      });

      if (!response.ok || response.data?.error) {
        throw new Error(
          response.data?.error ||
            response.errorMessage ||
            'Failed to extract spoken text from the link.'
        );
      }

      if (response.data?.extraction) {
        setExtraction(response.data.extraction);
      }
    } catch (err: unknown) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Unable to extract text from this video link.'
      );
    } finally {
      setIsExtracting(false);
    }
  };

  const handleMediaFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    setErrorMsg(null);
    if (file.size > 150 * 1024 * 1024) {
      setErrorMsg('অনুগ্রহ করে ১৫০ মেগাবাইটের (150 MB) নিচের ভিডিও বা অডিও ফাইল নির্বাচন করুন।');
      e.target.value = '';
      return;
    }

    setUploadingFileName(file.name);
    setUploadProgressText('ভিডিও/অডিও ফাইল থেকে অডিও ট্র্যাক প্রস্তুত করা হচ্ছে...');
    setIsExtracting(true);

    try {
      const chunks = await extractCompactAudioChunksFromFile(file);
      const accumulatedTexts: string[] = [];
      let totalDur = chunks[0]?.totalDurationSeconds || 120;

      for (const chunk of chunks) {
        totalDur = chunk.totalDurationSeconds;
        if (chunk.totalChunks > 1) {
          setUploadProgressText(
            `অডিও অংশ ${chunk.chunkIndex + 1} / ${chunk.totalChunks} থেকে টেক্সট বের করা হচ্ছে...`
          );
        } else {
          setUploadProgressText('অটোমেটিক ভাষা ডিটেক্ট করে সম্পূর্ণ কথা লেখা হচ্ছে...');
        }

        const formData = new FormData();
        formData.append('file', chunk.blob, `${file.name}.wav`);
        formData.append('fileName', file.name);
        formData.append('durationSeconds', String(totalDur));

        const response = await fetchJsonWithWarmupRetry<{
          extraction?: VideoExtractionResult;
          error?: string;
        }>('/api/extract/upload', {
          method: 'POST',
          body: formData,
        });

        if (!response.ok || response.data?.error) {
          throw new Error(
            response.data?.error ||
              response.errorMessage ||
              'Failed to transcribe uploaded file.'
          );
        }

        if (response.data?.extraction) {
          const chunkText = response.data.extraction.fullTextVerbatim.original;
          if (chunkText) {
            accumulatedTexts.push(chunkText);
          }

          const combinedText = accumulatedTexts.join(' ');
          const detectedLang = detectSpokenScriptLanguage(combinedText);
          const segments = buildSegmentsFromRawText(combinedText, totalDur, detectedLang);

          setExtraction({
            ...response.data.extraction,
            title: file.name,
            durationSeconds: totalDur,
            durationFormatted: formatTimestamp(totalDur),
            primaryLanguage: detectedLang,
            detectedLanguages: [detectedLang],
            executiveSummary: {
              original: combinedText,
              bangla: combinedText,
              english: combinedText,
            },
            fullTextVerbatim: {
              original: combinedText,
              bangla: combinedText,
              english: combinedText,
            },
            segments,
            wordCount: combinedText.split(/\s+/).filter(Boolean).length,
          });
        }
      }

      setUrlInput('');
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : 'File upload transcription failed.');
    } finally {
      setIsExtracting(false);
      setUploadingFileName(null);
      setUploadProgressText(null);
      e.target.value = '';
    }
  };

  // Full spoken text output (either pure continuous text or timestamped lines)
  const displayedText = useMemo(() => {
    if (showTimestamps && extraction.segments.length > 0) {
      return extraction.segments
        .map((seg) => `[${seg.timestampFormatted}] ${seg.originalText}`)
        .join('\n\n');
    }
    return (
      extraction.fullTextVerbatim.original ||
      extraction.segments.map((seg) => seg.originalText).join(' ')
    );
  }, [extraction, showTimestamps]);

  const handleCopyText = async () => {
    try {
      await navigator.clipboard.writeText(displayedText);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Ignore clipboard failure
    }
  };

  const handleDownloadTxt = () => {
    const blob = new Blob([displayedText], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const safeSlug = extraction.title
      .toLowerCase()
      .replace(/[^a-z0-9\u0980-\u09ff]+/g, '-')
      .slice(0, 48);
    a.href = url;
    a.download = `${safeSlug || 'extracted-speech'}.txt`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  return (
    <div className="min-h-screen flex flex-col bg-slate-50 text-slate-900">
      <OfflineIndicator />

      {/* Clean Minimal Top Bar */}
      <header className="sticky top-0 z-30 bg-white/95 backdrop-blur-xs border-b border-slate-200 px-4 sm:px-8 py-3.5 flex items-center justify-between gap-4">
        <a
          href="#top"
          className="text-lg font-bold tracking-tight text-slate-900 whitespace-nowrap shrink-0 font-display"
        >
          VoxExtract
        </a>
        <div className="flex items-center shrink-0">
          <PWAInstallButton />
        </div>
      </header>

      {/* Focused Single-Column Main Container */}
      <main id="top" className="flex-1 w-full max-w-4xl mx-auto px-4 sm:px-6 py-6 sm:py-10 space-y-6">
        {/* 1. Link Input OR Video/Audio Upload Box */}
        <section
          aria-label="Video or Audio Input"
          className="bg-white border border-slate-200 rounded-xl p-5 sm:p-7 space-y-5"
        >
          <div className="space-y-1.5">
            <h1 className="text-xl sm:text-2xl font-bold tracking-tight text-slate-900 font-display">
              Video &amp; Audio Speech-to-Text Extractor
            </h1>
            <p className="text-sm text-slate-600">
              YouTube বা Facebook ভিডিওর লিংক দিন অথবা যেকোনো ভিডিও/অডিও ফাইল আপলোড করুন—যে ভাষাতেই কথা বলা হোক না কেন, ভাষা অটো-ডিটেক্ট করে শুরু থেকে শেষ পর্যন্ত সব কথা নিচে লিখে দেবে।
            </p>
          </div>

          <form onSubmit={(e) => handleExtractFromUrl(e)} className="space-y-3">
            <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2.5">
              <div className="relative flex-1">
                <Link2 className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <label htmlFor="video-url-input" className="sr-only">
                  YouTube or Facebook Video Link
                </label>
                <input
                  id="video-url-input"
                  type="text"
                  value={urlInput}
                  onChange={(e) => {
                    setUrlInput(e.target.value);
                    if (errorMsg) setErrorMsg(null);
                  }}
                  placeholder="YouTube বা Facebook ভিডিওর লিংক এখানে পেস্ট করুন..."
                  className="w-full pl-10 pr-4 py-3 text-sm bg-slate-50 border border-slate-300 rounded-lg text-slate-900 placeholder:text-slate-400 focus:outline-none focus:bg-white focus:border-sky-600"
                />
              </div>

              <button
                type="submit"
                disabled={isExtracting}
                className="inline-flex items-center justify-center gap-2 px-5 py-3 text-sm font-semibold text-white bg-slate-900 hover:bg-slate-800 disabled:opacity-50 rounded-lg transition-colors whitespace-nowrap shrink-0"
              >
                {isExtracting && !uploadingFileName ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    <span>Extracting Text...</span>
                  </>
                ) : (
                  <>
                    <Play className="w-4 h-4" />
                    <span>Extract Text from Link</span>
                  </>
                )}
              </button>
            </div>

            {/* Or Upload Video / Audio File */}
            <div className="pt-2 flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-t border-slate-100">
              <div className="flex items-center gap-2">
                <label
                  htmlFor="media-file-upload"
                  className="inline-flex items-center gap-2 px-4 py-2.5 text-xs sm:text-sm font-semibold text-slate-800 bg-slate-100 hover:bg-slate-200/80 border border-slate-200 rounded-lg cursor-pointer transition-colors whitespace-nowrap shrink-0"
                >
                  {uploadingFileName ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin text-sky-600" />
                      <span>Extracting from {uploadingFileName}...</span>
                    </>
                  ) : (
                    <>
                      <Upload className="w-4 h-4 text-sky-600" />
                      <span>Upload Video or Audio File</span>
                    </>
                  )}
                  <input
                    id="media-file-upload"
                    type="file"
                    accept="video/*,audio/*"
                    onChange={handleMediaFileUpload}
                    disabled={isExtracting}
                    className="sr-only"
                  />
                </label>
                <span className="text-xs text-slate-500">
                  MP4, WebM, MP3, WAV, M4A (Up to 150 MB · Auto audio extraction)
                </span>
              </div>

              {/* Quick Sample Links */}
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-xs text-slate-400 mr-1">Try sample:</span>
                {SAMPLE_VIDEO_PRESETS.map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    onClick={() => {
                      setUrlInput(preset.url);
                      setErrorMsg(null);
                      setExtraction(preset.extraction);
                    }}
                    className="px-2.5 py-1 text-xs font-medium text-slate-600 bg-slate-50 hover:bg-slate-100 border border-slate-200 rounded-md transition-colors whitespace-nowrap"
                  >
                    {preset.languageTag}
                  </button>
                ))}
              </div>
            </div>

            {errorMsg && (
              <div
                role="alert"
                className="flex items-center gap-2 p-3 text-xs font-medium text-red-700 bg-red-50 border border-red-200 rounded-lg"
              >
                <AlertCircle className="w-4 h-4 shrink-0" />
                <span>{errorMsg}</span>
              </div>
            )}
          </form>
        </section>

        {/* 2. Extracted Verbatim Spoken Text Directly Below */}
        <section
          aria-label="Extracted Spoken Text Output"
          className="bg-white border border-slate-200 rounded-xl overflow-hidden"
        >
          {/* Output Header Bar: Auto-Detected Language + Copy / Download */}
          <div className="p-4 sm:px-6 border-b border-slate-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3 bg-slate-50/60">
            <div className="space-y-0.5 min-w-0">
              <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500">
                <span className="font-semibold text-slate-900">
                  Detected Language: {extraction.primaryLanguage}
                </span>
                <span aria-hidden="true">·</span>
                <span className="font-mono tabular-nums">
                  {extraction.wordCount} words
                </span>
                {extraction.durationFormatted && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="font-mono tabular-nums">
                      {extraction.durationFormatted}
                    </span>
                  </>
                )}
              </div>
              <h2 className="text-sm font-semibold text-slate-800 truncate">
                {extraction.title}
              </h2>
            </div>

            <div className="flex flex-wrap items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => setShowTimestamps((prev) => !prev)}
                className={`px-3 py-1.5 text-xs font-semibold rounded-lg border transition-colors whitespace-nowrap ${
                  showTimestamps
                    ? 'bg-slate-900 text-white border-slate-900'
                    : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
                }`}
              >
                {showTimestamps ? 'Hide Timestamps' : 'Show Timestamps'}
              </button>

              <button
                type="button"
                onClick={handleCopyText}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg border border-slate-200 bg-white text-slate-800 hover:bg-slate-50 transition-colors whitespace-nowrap"
              >
                {copied ? (
                  <>
                    <Check className="w-3.5 h-3.5 text-emerald-600" />
                    <span className="text-emerald-700">Copied All Text</span>
                  </>
                ) : (
                  <>
                    <Copy className="w-3.5 h-3.5" />
                    <span>Copy Text</span>
                  </>
                )}
              </button>

              <button
                type="button"
                onClick={handleDownloadTxt}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg bg-slate-900 text-white hover:bg-slate-800 transition-colors whitespace-nowrap"
              >
                <Download className="w-3.5 h-3.5" />
                <span>Download .TXT</span>
              </button>
            </div>
          </div>

          {/* Complete A-to-Z Verbatim Spoken Text Body */}
          <div className="p-5 sm:p-7">
            {isExtracting ? (
              <div className="py-16 flex flex-col items-center justify-center text-center space-y-3">
                <Loader2 className="w-7 h-7 animate-spin text-sky-600" />
                <p className="text-sm font-semibold text-slate-800">
                  {uploadProgressText || 'ভিডিও/অডিও থেকে সম্পূর্ণ কথা এক্সট্র্যাক্ট করা হচ্ছে...'}
                </p>
                <p className="text-xs text-slate-500">
                  Auto-detecting language and writing out every spoken word from start to finish.
                </p>
              </div>
            ) : (
              <div
                data-testid="extracted-verbatim-text"
                className="text-base sm:text-lg text-slate-900 leading-relaxed whitespace-pre-line select-text"
              >
                {displayedText}
              </div>
            )}
          </div>
        </section>
      </main>
    </div>
  );
}
