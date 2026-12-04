'use client';

import React, { useState, useDeferredValue, useMemo, useRef, useCallback } from 'react';
import {
  Search,
  Copy,
  Check,
  Download,
  FileText,
  ListOrdered,
  BookOpen,
  Clock,
  Bookmark,
} from 'lucide-react';
import {
  VideoExtractionResult,
  TranscriptLanguageView,
  filterTranscriptSegments,
  computeVirtualWindow,
  exportTranscriptContent,
} from '@/lib/video-parser';

interface VirtualizedTranscriptProps {
  extraction: VideoExtractionResult;
  activeTimestampSeconds: number | null;
  onSelectTimestamp: (seconds: number) => void;
  onSaveToOfflineLibrary?: (extraction: VideoExtractionResult) => void;
  isSavedOffline?: boolean;
}

type InspectorTab = 'timeline' | 'continuous' | 'takeaways';

export function VirtualizedTranscript({
  extraction,
  activeTimestampSeconds,
  onSelectTimestamp,
  onSaveToOfflineLibrary,
  isSavedOffline,
}: VirtualizedTranscriptProps) {
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('timeline');
  const [langView, setLangView] = useState<TranscriptLanguageView>('all_parallel');
  const [searchQuery, setSearchQuery] = useState('');
  const [speakerFilter, setSpeakerFilter] = useState('all');
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [scrollTop, setScrollTop] = useState(0);

  // Deferred search query prevents main-thread blocking even when typing fast in Bangla or English
  const deferredQuery = useDeferredValue(searchQuery);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);

  const uniqueSpeakers = useMemo(() => {
    const set = new Set<string>();
    extraction.segments.forEach((s) => set.add(s.speaker));
    return Array.from(set);
  }, [extraction.segments]);

  const filteredSegments = useMemo(() => {
    return filterTranscriptSegments(extraction.segments, deferredQuery, speakerFilter);
  }, [extraction.segments, deferredQuery, speakerFilter]);

  // Estimate row height based on language view so virtualized scroll container remains rock-solid at 60fps
  const itemHeight = langView === 'all_parallel' ? 156 : 96;
  const viewportHeight = 560;

  const virtualWindow = useMemo(() => {
    return computeVirtualWindow({
      totalItems: filteredSegments.length,
      itemHeight,
      scrollTop,
      viewportHeight,
      overscan: 6,
    });
  }, [filteredSegments.length, itemHeight, scrollTop]);

  const visibleSegments = useMemo(() => {
    return filteredSegments.slice(virtualWindow.startIndex, virtualWindow.endIndex);
  }, [filteredSegments, virtualWindow.startIndex, virtualWindow.endIndex]);

  const handleScroll = useCallback((e: React.UIEvent<HTMLDivElement>) => {
    setScrollTop(e.currentTarget.scrollTop);
  }, []);

  const handleCopyText = async (text: string, id: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      setTimeout(() => setCopiedId(null), 1800);
    } catch {
      // Fallback
    }
  };

  const handleDownloadFile = (format: 'txt' | 'srt' | 'json') => {
    const content = exportTranscriptContent(extraction, format, langView);
    const mime =
      format === 'json'
        ? 'application/json;charset=utf-8'
        : 'text/plain;charset=utf-8';
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const safeSlug = extraction.title
      .toLowerCase()
      .replace(/[^a-z0-9\u0980-\u09ff]+/g, '-')
      .slice(0, 48);
    a.href = url;
    a.download = `${safeSlug || 'transcript'}-a-to-z.${format}`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  const fullCopyText = useMemo(() => {
    return exportTranscriptContent(extraction, 'txt', langView);
  }, [extraction, langView]);

  return (
    <section
      aria-label="A-to-Z Extracted Transcript Workspace"
      className="bg-white border border-slate-200 rounded-xl overflow-hidden"
    >
      {/* Header Metadata & Primary Actions */}
      <div className="p-5 sm:p-6 border-b border-slate-200 space-y-4">
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-500">
            <span className="font-semibold text-slate-700 uppercase">
              {extraction.platform}
            </span>
            <span aria-hidden="true">·</span>
            <span>Channel: {extraction.channelOrAuthor}</span>
            <span aria-hidden="true">·</span>
            <span className="font-mono tabular-nums">
              Duration {extraction.durationFormatted}
            </span>
            <span aria-hidden="true">·</span>
            <span className="font-mono tabular-nums">
              {extraction.segments.length} segments ({extraction.wordCount} words)
            </span>
            <span aria-hidden="true">·</span>
            <span>Languages: {extraction.detectedLanguages.join(', ')}</span>
            {extraction.cached && (
              <>
                <span aria-hidden="true">·</span>
                <span className="text-emerald-700 font-medium">
                  Served from LRU Cache ({extraction.processingTimeMs}ms)
                </span>
              </>
            )}
            {extraction.coalesced && (
              <>
                <span aria-hidden="true">·</span>
                <span className="text-sky-700 font-medium">
                  Singleflight Deduplicated
                </span>
              </>
            )}
          </div>
          <h2 className="text-lg sm:text-xl font-bold text-slate-900 leading-snug">
            {extraction.title}
          </h2>
        </div>

        {/* Action Toolbar */}
        <div className="flex flex-wrap items-center gap-2">
          {onSaveToOfflineLibrary && (
            <button
              type="button"
              onClick={() => onSaveToOfflineLibrary(extraction)}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg border transition-colors whitespace-nowrap shrink-0 ${
                isSavedOffline
                  ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                  : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50'
              }`}
            >
              <Bookmark className="w-3.5 h-3.5" />
              <span>{isSavedOffline ? 'Saved Offline' : 'Save for Offline PWA'}</span>
            </button>
          )}

          <button
            type="button"
            onClick={() => handleCopyText(fullCopyText, 'full-transcript')}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg border border-slate-200 bg-white text-slate-700 hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0"
          >
            {copiedId === 'full-transcript' ? (
              <>
                <Check className="w-3.5 h-3.5 text-emerald-600" />
                <span className="text-emerald-700">Copied A-to-Z</span>
              </>
            ) : (
              <>
                <Copy className="w-3.5 h-3.5" />
                <span>Copy Full A-to-Z</span>
              </>
            )}
          </button>

          <button
            type="button"
            onClick={() => handleDownloadFile('txt')}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg border border-slate-200 bg-white text-slate-700 hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0"
          >
            <Download className="w-3.5 h-3.5" />
            <span>Export TXT</span>
          </button>

          <button
            type="button"
            onClick={() => handleDownloadFile('srt')}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg border border-slate-200 bg-white text-slate-700 hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0"
          >
            <Download className="w-3.5 h-3.5" />
            <span>Export SRT</span>
          </button>

          <button
            type="button"
            onClick={() => handleDownloadFile('json')}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg bg-slate-900 text-white hover:bg-slate-800 transition-colors whitespace-nowrap shrink-0"
          >
            <Download className="w-3.5 h-3.5" />
            <span>Export JSON</span>
          </button>
        </div>

        {/* Mode & Language Controls Bar */}
        <div className="pt-3 border-t border-slate-100 flex flex-col gap-3">
          {/* View Mode Tabs */}
          <div className="flex flex-wrap items-center gap-1 p-1 bg-slate-100 rounded-lg w-fit">
            <button
              type="button"
              onClick={() => setInspectorTab('timeline')}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-md transition-colors whitespace-nowrap shrink-0 ${
                inspectorTab === 'timeline'
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <ListOrdered className="w-3.5 h-3.5" />
              <span>Timestamped A-to-Z Segments ({filteredSegments.length})</span>
            </button>
            <button
              type="button"
              onClick={() => setInspectorTab('continuous')}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-md transition-colors whitespace-nowrap shrink-0 ${
                inspectorTab === 'continuous'
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <FileText className="w-3.5 h-3.5" />
              <span>Full Verbatim Script (Start to Finish)</span>
            </button>
            <button
              type="button"
              onClick={() => setInspectorTab('takeaways')}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-md transition-colors whitespace-nowrap shrink-0 ${
                inspectorTab === 'takeaways'
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <BookOpen className="w-3.5 h-3.5" />
              <span>Executive Summary &amp; Key Points</span>
            </button>
          </div>

          {/* Language Script Selector */}
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-medium text-slate-500 whitespace-nowrap">
              Script Output:
            </span>
            <div className="flex flex-wrap items-center gap-1 p-1 bg-slate-100 rounded-lg">
              {(
                [
                  { id: 'all_parallel', label: 'All Parallel (Original + বাংলা + EN)' },
                  { id: 'original', label: 'Original Spoken' },
                  { id: 'bangla', label: 'বাংলা (Bangla)' },
                  { id: 'english', label: 'English' },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setLangView(opt.id)}
                  className={`px-2.5 py-1 text-xs font-semibold rounded-md transition-colors whitespace-nowrap shrink-0 ${
                    langView === opt.id
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>
        </div>

        {/* Search & Speaker Filter Bar (Active in Timeline mode) */}
        {inspectorTab === 'timeline' && (
          <div className="mt-3 flex flex-col sm:flex-row items-stretch sm:items-center gap-3">
            <div className="relative flex-1">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <label htmlFor="transcript-search-input" className="sr-only">
                Search spoken words in Bangla, English, or timestamp
              </label>
              <input
                id="transcript-search-input"
                type="search"
                value={searchQuery}
                onChange={(e) => {
                  setSearchQuery(e.target.value);
                  setScrollTop(0);
                }}
                placeholder="Search any word in বাংলা, English, speaker name, or timestamp (e.g. 01:05)..."
                className="w-full pl-9 pr-3 py-2 text-sm bg-slate-50 border border-slate-200 rounded-lg text-slate-900 placeholder:text-slate-400 focus:outline-none focus:bg-white focus:border-sky-500"
              />
            </div>

            <div className="flex items-center gap-2 shrink-0">
              <label htmlFor="speaker-select" className="text-xs font-medium text-slate-500 whitespace-nowrap">
                Speaker:
              </label>
              <select
                id="speaker-select"
                value={speakerFilter}
                onChange={(e) => {
                  setSpeakerFilter(e.target.value);
                  setScrollTop(0);
                }}
                className="px-3 py-2 text-xs font-medium bg-slate-50 border border-slate-200 rounded-lg text-slate-800 focus:outline-none focus:border-sky-500"
              >
                <option value="all">All Speakers ({uniqueSpeakers.length})</option>
                {uniqueSpeakers.map((sp) => (
                  <option key={sp} value={sp}>
                    {sp}
                  </option>
                ))}
              </select>
            </div>
          </div>
        )}
      </div>

      {/* TAB 1: Virtualized Timestamped Segments */}
      {inspectorTab === 'timeline' && (
        <div>
          {filteredSegments.length === 0 ? (
            <div className="p-12 text-center space-y-3">
              <p className="text-sm font-medium text-slate-700">
                No transcript segments matched &ldquo;{searchQuery}&rdquo;.
              </p>
              <button
                type="button"
                onClick={() => {
                  setSearchQuery('');
                  setSpeakerFilter('all');
                }}
                className="px-4 py-2 text-xs font-semibold text-white bg-slate-900 rounded-lg hover:bg-slate-800"
              >
                Reset Search Filter
              </button>
            </div>
          ) : (
            <div
              ref={scrollContainerRef}
              onScroll={handleScroll}
              style={{ maxHeight: `${viewportHeight}px` }}
              className="overflow-y-auto divide-y divide-slate-100"
            >
              {virtualWindow.topSpacerHeight > 0 && (
                <div style={{ height: `${virtualWindow.topSpacerHeight}px` }} aria-hidden="true" />
              )}

              {visibleSegments.map((seg) => {
                const isSelected =
                  activeTimestampSeconds !== null &&
                  activeTimestampSeconds >= seg.startTimeSeconds &&
                  activeTimestampSeconds < seg.endTimeSeconds;

                return (
                  <article
                    key={seg.id}
                    className={`p-4 sm:px-6 transition-colors ${
                      isSelected ? 'bg-sky-50/70' : 'hover:bg-slate-50/80'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-4">
                      <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500">
                        <button
                          type="button"
                          onClick={() => onSelectTimestamp(seg.startTimeSeconds)}
                          aria-label={`Jump to timestamp ${seg.timestampFormatted}`}
                          className="inline-flex items-center gap-1 font-mono tabular-nums font-semibold text-sky-700 hover:text-sky-900 underline-offset-2 hover:underline"
                        >
                          <Clock className="w-3 h-3" />
                          <span>{seg.timestampFormatted}</span>
                        </button>
                        <span aria-hidden="true">·</span>
                        <span className="font-semibold text-slate-800">{seg.speaker}</span>
                        <span aria-hidden="true">·</span>
                        <span>{seg.detectedLanguage}</span>
                        {seg.isKeyMoment && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span className="font-medium text-amber-700">Key Point</span>
                          </>
                        )}
                      </div>

                      <button
                        type="button"
                        onClick={() =>
                          handleCopyText(
                            `[${seg.timestampFormatted}] ${seg.speaker}: ${seg.originalText}\nবাংলা: ${seg.banglaText}\nEN: ${seg.englishText}`,
                            seg.id
                          )
                        }
                        aria-label={`Copy segment at ${seg.timestampFormatted}`}
                        className="p-1.5 text-slate-400 hover:text-slate-700 rounded-md hover:bg-slate-100 transition-colors shrink-0"
                      >
                        {copiedId === seg.id ? (
                          <Check className="w-3.5 h-3.5 text-emerald-600" />
                        ) : (
                          <Copy className="w-3.5 h-3.5" />
                        )}
                      </button>
                    </div>

                    {/* Spoken Content Display */}
                    <div className="mt-2 space-y-2">
                      {(langView === 'all_parallel' || langView === 'original') && (
                        <p className="text-sm sm:text-base text-slate-900 leading-relaxed font-medium">
                          {seg.originalText}
                        </p>
                      )}

                      {(langView === 'all_parallel' || langView === 'bangla') && (
                        <div className="text-sm text-slate-700 leading-relaxed">
                          {langView === 'all_parallel' && (
                            <span className="font-semibold text-xs text-sky-800 mr-2">
                              বাংলা:
                            </span>
                          )}
                          <span>{seg.banglaText}</span>
                        </div>
                      )}

                      {(langView === 'all_parallel' || langView === 'english') && (
                        <div className="text-sm text-slate-600 leading-relaxed">
                          {langView === 'all_parallel' && (
                            <span className="font-semibold text-xs text-slate-500 mr-2">
                              English:
                            </span>
                          )}
                          <span>{seg.englishText}</span>
                        </div>
                      )}
                    </div>
                  </article>
                );
              })}

              {virtualWindow.bottomSpacerHeight > 0 && (
                <div
                  style={{ height: `${virtualWindow.bottomSpacerHeight}px` }}
                  aria-hidden="true"
                />
              )}
            </div>
          )}
        </div>
      )}

      {/* TAB 2: Continuous Start-to-Finish Verbatim Script */}
      {inspectorTab === 'continuous' && (
        <div className="p-6 space-y-6">
          {(langView === 'all_parallel' || langView === 'original') && (
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <h3 className="text-sm font-semibold text-slate-900">
                  01. Complete Original Spoken Verbatim Text ({extraction.primaryLanguage})
                </h3>
                <button
                  type="button"
                  onClick={() =>
                    handleCopyText(extraction.fullTextVerbatim.original, 'copy-orig-full')
                  }
                  className="inline-flex items-center gap-1 text-xs font-medium text-sky-700 hover:text-sky-900"
                >
                  {copiedId === 'copy-orig-full' ? (
                    <>
                      <Check className="w-3.5 h-3.5" />
                      <span>Copied</span>
                    </>
                  ) : (
                    <>
                      <Copy className="w-3.5 h-3.5" />
                      <span>Copy Original</span>
                    </>
                  )}
                </button>
              </div>
              <p className="text-base text-slate-800 leading-relaxed whitespace-pre-line">
                {extraction.fullTextVerbatim.original}
              </p>
            </div>
          )}

          {(langView === 'all_parallel' || langView === 'bangla') && (
            <div className="space-y-2 pt-4 border-t border-slate-100">
              <div className="flex items-center justify-between">
                <h3 className="text-sm font-semibold text-slate-900">
                  02. সম্পূর্ণ বাংলা ট্রান্সক্রিপশন ও অনুবাদ (Complete Bangla Verbatim Script)
                </h3>
                <button
                  type="button"
                  onClick={() =>
                    handleCopyText(extraction.fullTextVerbatim.bangla, 'copy-bn-full')
                  }
                  className="inline-flex items-center gap-1 text-xs font-medium text-sky-700 hover:text-sky-900"
                >
                  {copiedId === 'copy-bn-full' ? (
                    <>
                      <Check className="w-3.5 h-3.5" />
                      <span>Copied</span>
                    </>
                  ) : (
                    <>
                      <Copy className="w-3.5 h-3.5" />
                      <span>Copy বাংলা</span>
                    </>
                  )}
                </button>
              </div>
              <p className="text-base text-slate-800 leading-relaxed whitespace-pre-line">
                {extraction.fullTextVerbatim.bangla}
              </p>
            </div>
          )}

          {(langView === 'all_parallel' || langView === 'english') && (
            <div className="space-y-2 pt-4 border-t border-slate-100">
              <div className="flex items-center justify-between">
                <h3 className="text-sm font-semibold text-slate-900">
                  03. Complete English Verbatim Translation &amp; Script
                </h3>
                <button
                  type="button"
                  onClick={() =>
                    handleCopyText(extraction.fullTextVerbatim.english, 'copy-en-full')
                  }
                  className="inline-flex items-center gap-1 text-xs font-medium text-sky-700 hover:text-sky-900"
                >
                  {copiedId === 'copy-en-full' ? (
                    <>
                      <Check className="w-3.5 h-3.5" />
                      <span>Copied</span>
                    </>
                  ) : (
                    <>
                      <Copy className="w-3.5 h-3.5" />
                      <span>Copy English</span>
                    </>
                  )}
                </button>
              </div>
              <p className="text-base text-slate-800 leading-relaxed whitespace-pre-line">
                {extraction.fullTextVerbatim.english}
              </p>
            </div>
          )}
        </div>
      )}

      {/* TAB 3: Executive Summary & Structured Key Takeaways */}
      {inspectorTab === 'takeaways' && (
        <div className="p-6 space-y-6">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
            <div className="space-y-2">
              <h3 className="text-sm font-semibold text-slate-900">
                সারসংক্ষেপ (Bangla Executive Summary)
              </h3>
              <p className="text-sm text-slate-700 leading-relaxed">
                {extraction.executiveSummary.bangla}
              </p>
            </div>
            <div className="space-y-2">
              <h3 className="text-sm font-semibold text-slate-900">
                English Executive Summary
              </h3>
              <p className="text-sm text-slate-700 leading-relaxed">
                {extraction.executiveSummary.english}
              </p>
            </div>
          </div>

          <div className="pt-4 border-t border-slate-100 space-y-4">
            <h3 className="text-sm font-semibold text-slate-900">
              Key Moments &amp; Topic Breakdown
            </h3>
            <div className="divide-y divide-slate-100">
              {extraction.keyTakeaways.map((kt, idx) => (
                <div key={idx} className="py-3.5 first:pt-0 last:pb-0 space-y-1.5">
                  <div className="flex items-center gap-2 text-xs text-slate-500">
                    <span className="font-mono tabular-nums font-semibold text-sky-700">
                      {kt.timestamp}
                    </span>
                    <span aria-hidden="true">·</span>
                    <span className="font-semibold text-slate-900 text-sm">{kt.topic}</span>
                  </div>
                  <p className="text-sm text-slate-800">{kt.detailBangla}</p>
                  <p className="text-xs text-slate-500">{kt.detailEnglish}</p>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
