import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseVideoUrl,
  formatTimestamp,
  formatSrtTimestamp,
  decodeHtmlEntities,
  parseYouTubeTimedTextXml,
  filterTranscriptSegments,
  computeVirtualWindow,
  exportTranscriptContent,
} from './video-parser';
import { LRUCache, HighConcurrencyExtractionPool } from './concurrency-engine';
import { SAMPLE_VIDEO_PRESETS } from './sample-extractions';

test('parseVideoUrl handles YouTube watch, short, live, and youtu.be URLs', () => {
  const watch = parseVideoUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=15s');
  assert.equal(watch.isValid, true);
  assert.equal(watch.platform, 'youtube');
  assert.equal(watch.videoId, 'dQw4w9WgXcQ');
  assert.equal(watch.canonicalKey, 'yt:dQw4w9WgXcQ');

  const shortUrl = parseVideoUrl('https://youtu.be/M7lc1UVf-VE');
  assert.equal(shortUrl.isValid, true);
  assert.equal(shortUrl.platform, 'youtube');
  assert.equal(shortUrl.videoId, 'M7lc1UVf-VE');

  const shortsPath = parseVideoUrl('https://www.youtube.com/shorts/abc123XYZ89');
  assert.equal(shortsPath.isValid, true);
  assert.equal(shortsPath.platform, 'youtube');
  assert.equal(shortsPath.videoId, 'abc123XYZ89');
});

test('parseVideoUrl handles Facebook watch, videos, and reel URLs', () => {
  const fbWatch = parseVideoUrl('https://www.facebook.com/watch/?v=10156049485672318');
  assert.equal(fbWatch.isValid, true);
  assert.equal(fbWatch.platform, 'facebook');
  assert.equal(fbWatch.videoId, '10156049485672318');
  assert.equal(fbWatch.canonicalKey, 'fb:10156049485672318');

  const fbReel = parseVideoUrl('https://www.facebook.com/reel/998877665544');
  assert.equal(fbReel.isValid, true);
  assert.equal(fbReel.platform, 'facebook');
  assert.equal(fbReel.videoId, '998877665544');

  const fbShort = parseVideoUrl('https://fb.watch/xYz987AbC/');
  assert.equal(fbShort.isValid, true);
  assert.equal(fbShort.platform, 'facebook');
  assert.equal(fbShort.videoId, 'xYz987AbC');
});

test('parseVideoUrl rejects invalid or unsupported URLs cleanly', () => {
  const empty = parseVideoUrl('   ');
  assert.equal(empty.isValid, false);

  const unsupported = parseVideoUrl('https://example.com/some-article');
  assert.equal(unsupported.isValid, false);
});

test('formatTimestamp and formatSrtTimestamp format durations accurately', () => {
  assert.equal(formatTimestamp(0), '00:00');
  assert.equal(formatTimestamp(65), '01:05');
  assert.equal(formatTimestamp(3661), '01:01:01');
  assert.equal(formatSrtTimestamp(65.5), '00:01:05,500');
});

test('parseYouTubeTimedTextXml decodes Bangla & English XML timedtext accurately', () => {
  const sampleXml = `<?xml version="1.0" encoding="utf-8" ?>
    <transcript>
      <text start="0.5" dur="4.2">সবাইকে স্বাগতম &amp; hello world!</text>
      <text start="4.7" dur="3.1">We support &#39;Bangla&#39; &amp; English A to Z.</text>
    </transcript>`;
  const parsed = parseYouTubeTimedTextXml(sampleXml);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].startTimeSeconds, 0.5);
  assert.equal(parsed[0].endTimeSeconds, 4.7);
  assert.equal(parsed[0].text, 'সবাইকে স্বাগতম & hello world!');
  assert.equal(parsed[1].text, "We support 'Bangla' & English A to Z.");
  assert.equal(decodeHtmlEntities('A &amp; B &#39;C&#39;'), "A & B 'C'");
});

test('filterTranscriptSegments searches across Bangla, English, and Speaker fields', () => {
  const segments = SAMPLE_VIDEO_PRESETS[0].extraction.segments;
  const banglaMatch = filterTranscriptSegments(segments, 'ভার্চুয়াল উইন্ডোয়িং');
  assert.equal(banglaMatch.length, 1);
  assert.equal(banglaMatch[0].id, 'seg-5');

  const englishMatch = filterTranscriptSegments(segments, 'Singleflight');
  assert.ok(englishMatch.length >= 1);

  const speakerFiltered = filterTranscriptSegments(segments, '', 'Speaker 2 (Systems Engineer)');
  assert.equal(speakerFiltered.length, 2);
});

test('computeVirtualWindow calculates 60fps window slice for large transcripts', () => {
  const win = computeVirtualWindow({
    totalItems: 2000,
    itemHeight: 100,
    scrollTop: 5000,
    viewportHeight: 600,
    overscan: 4,
  });
  assert.equal(win.totalHeight, 200000);
  assert.equal(win.startIndex, 46); // 50 - 4
  assert.equal(win.endIndex, 60); // 50 + 6 + 4
  assert.equal(win.topSpacerHeight, 4600);
  assert.equal(win.bottomSpacerHeight, (2000 - 60) * 100);
});

test('HighConcurrencyExtractionPool handles 200 concurrent requests with Singleflight coalescing and LRU cache', async () => {
  let upstreamExecutions = 0;
  const pool = new HighConcurrencyExtractionPool<string>({
    maxConcurrency: 25,
    maxQueueSize: 500,
    cacheSize: 100,
  });

  // Simulate 150 concurrent users requesting the exact same viral video at the same millisecond
  const burstPromises = Array.from({ length: 150 }, () =>
    pool.execute('yt:viral_bangla_video', async () => {
      upstreamExecutions += 1;
      await new Promise((r) => setTimeout(r, 15));
      return 'EXTRACTED_A_TO_Z_TRANSCRIPT';
    })
  );

  const results = await Promise.all(burstPromises);
  assert.equal(results.length, 150);
  // Singleflight guarantees upstream job ran ONLY ONCE for all 150 users!
  assert.equal(upstreamExecutions, 1);
  assert.equal(results.filter((r) => r.coalesced).length, 149);

  // Subsequent 50 requests hit the O(1) LRU Cache immediately
  const cachedResults = await Promise.all(
    Array.from({ length: 50 }, () =>
      pool.execute('yt:viral_bangla_video', async () => {
        upstreamExecutions += 1;
        return 'SHOULD_NOT_RUN';
      })
    )
  );
  assert.equal(upstreamExecutions, 1);
  assert.equal(cachedResults.every((r) => r.cached), true);

  const metrics = pool.getMetrics();
  assert.equal(metrics.totalProcessed, 200);
  assert.equal(metrics.coalescedHits, 149);
  assert.equal(metrics.cacheHits, 50);
  assert.equal(metrics.activeWorkers, 0);
});

test('LRUCache evicts oldest entry when capacity is exceeded', () => {
  const cache = new LRUCache<string, number>(2, 60000);
  cache.set('a', 1);
  cache.set('b', 2);
  assert.equal(cache.get('a'), 1); // refreshes 'a', making 'b' oldest
  cache.set('c', 3); // should evict 'b'
  assert.equal(cache.get('b'), undefined);
  assert.equal(cache.get('a'), 1);
  assert.equal(cache.get('c'), 3);
});

test('exportTranscriptContent generates valid SRT, JSON, and TXT formats', () => {
  const sample = SAMPLE_VIDEO_PRESETS[0].extraction;
  const srt = exportTranscriptContent(sample, 'srt', 'bangla');
  assert.ok(srt.includes('00:00:00,000 --> 00:00:28,000'));
  assert.ok(srt.includes('সবাইকে স্বাগতম'));

  const txt = exportTranscriptContent(sample, 'txt', 'all_parallel');
  assert.ok(txt.includes('FULL A-TO-Z TIMESTAMPED VERBATIM TRANSCRIPT'));
  assert.ok(txt.includes('বাংলা'));
});

test('executeWithModelFallback automatically retries and fails over when primary model returns 503 UNAVAILABLE', async () => {
  const {
    executeWithModelFallback,
    detectSpokenScriptLanguage,
    buildSegmentsFromRawText,
  } = await import('./video-parser');

  let attempts = 0;
  const { result, usedModel } = await executeWithModelFallback(
    ['gemini-4-hydrogen', 'gemini-3.1-flash-lite'],
    async (model) => {
      attempts += 1;
      if (model === 'gemini-4-hydrogen') {
        throw new Error(
          '{"error":{"code":503,"message":"This model is currently experiencing high demand. Spikes in demand are usually temporary. Please try again later.","status":"UNAVAILABLE"}}'
        );
      }
      return `SUCCESS_FROM_${model}`;
    },
    { maxRetriesPerModel: 1, baseDelayMs: 5 }
  );

  assert.equal(result, 'SUCCESS_FROM_gemini-3.1-flash-lite');
  assert.equal(usedModel, 'gemini-3.1-flash-lite');
  assert.equal(attempts, 3); // 2 tries on gemini-4-hydrogen + 1 try on gemini-3.1-flash-lite

  assert.equal(
    detectSpokenScriptLanguage('সবাইকে স্বাগতম আমাদের আজকের সিস্টেম আর্কিটেকচার সেশনে।'),
    'বাংলা (Bangla)'
  );
  const segs = buildSegmentsFromRawText(
    'সবাইকে স্বাগতম। আজকে আমরা ভিডিও থেকে টেক্সট বের করব।',
    60
  );
  assert.ok(segs.length >= 1);
  assert.equal(segs[0].detectedLanguage, 'বাংলা (Bangla)');
});

test('safeParseJsonText gracefully handles HTML <!doctype html> error pages without throwing SyntaxError', async () => {
  const { safeParseJsonText, formatUserFriendlyError } = await import('./video-parser');

  const html413 = safeParseJsonText('<!doctype html><html><body>413 Payload Too Large</body></html>', 413);
  assert.equal(html413.ok, false);
  assert.ok(html413.errorMessage?.includes('413'));

  const html502 = safeParseJsonText('<!DOCTYPE html><html><head><title>502 Bad Gateway</title></head></html>', 502);
  assert.equal(html502.ok, false);
  assert.ok(html502.errorMessage?.includes('502'));

  const validJson = safeParseJsonText<{ status: string }>('{"status":"ok"}', 200);
  assert.equal(validJson.ok, true);
  assert.equal(validJson.data?.status, 'ok');

  const formattedErr = formatUserFriendlyError(
    new Error(`Unexpected token '<', "<!doctype "... is not valid JSON`)
  );
  assert.ok(!formattedErr.includes('Unexpected token'));
});


