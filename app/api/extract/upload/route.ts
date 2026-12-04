import { NextRequest, NextResponse } from 'next/server';
import { GoogleGenAI, ThinkingLevel } from '@google/genai';
import {
  formatTimestamp,
  VideoExtractionResult,
  detectSpokenScriptLanguage,
  buildSegmentsFromRawText,
  executeWithModelFallback,
  formatUserFriendlyError,
} from '@/lib/video-parser';
import { SAMPLE_VIDEO_PRESETS } from '@/lib/sample-extractions';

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

function hasValidGeminiKey(): boolean {
  const key = process.env.GEMINI_API_KEY;
  return Boolean(key && key.trim() !== '' && key !== 'MY_GEMINI_API_KEY');
}

export async function POST(req: NextRequest) {
  const startTime = Date.now();
  let fileName = 'Uploaded Video/Audio';
  let mimeType = 'audio/wav';
  let base64Data = '';
  let durationSeconds = 120;

  try {
    const contentType = req.headers.get('content-type') || '';

    if (contentType.includes('multipart/form-data')) {
      const formData = await req.formData();
      const filePart = formData.get('file');
      const customName = formData.get('fileName');
      const customDur = formData.get('durationSeconds');

      if (customName) fileName = String(customName);
      if (customDur) durationSeconds = Number(customDur) || 120;

      if (filePart && typeof (filePart as Blob).arrayBuffer === 'function') {
        const blob = filePart as Blob;
        mimeType = blob.type || 'audio/wav';
        const arrayBuf = await blob.arrayBuffer();
        base64Data = Buffer.from(arrayBuf).toString('base64');
      }
    } else {
      const rawBody = await req.text();
      const body = JSON.parse(rawBody) as {
        fileName?: string;
        mimeType?: string;
        base64Data?: string;
        durationSeconds?: number;
      };
      if (body.fileName) fileName = body.fileName;
      if (body.mimeType) mimeType = body.mimeType;
      if (body.base64Data) base64Data = body.base64Data;
      if (body.durationSeconds) durationSeconds = body.durationSeconds;
    }
  } catch (err: unknown) {
    return NextResponse.json(
      { error: formatUserFriendlyError(err) },
      { status: 200 }
    );
  }

  if (!base64Data) {
    return NextResponse.json(
      { error: 'Please select a valid video or audio file to upload.' },
      { status: 200 }
    );
  }

  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      // Immediately flush HTTP 200 OK + whitespace heartbeat so Nginx never substitutes warmup.html
      controller.enqueue(encoder.encode(' '));

      const heartbeat = setInterval(() => {
        try {
          controller.enqueue(encoder.encode(' '));
        } catch {
          // Stream closed
        }
      }, 1500);

      try {
        if (hasValidGeminiKey()) {
          const mediaPart = {
            inlineData: {
              mimeType,
              data: base64Data,
            },
          };

          const isAudioOnly = mimeType.startsWith('audio/');
          const modelChain = isAudioOnly
            ? [
                'gemini-3.1-flash-lite',
                'gemini-3.5-transcribe',
                'gemini-3.5-flash-lite',
                'gemini-3.6-flash',
                'gemini-4-hydrogen',
              ]
            : [
                'gemini-3.1-flash-lite',
                'gemini-3.5-flash-lite',
                'gemini-3.6-flash',
                'gemini-3-flash-preview',
                'gemini-4-hydrogen',
              ];

          const { result: rawVerbatimText } = await executeWithModelFallback(
            modelChain,
            async (model) => {
              const config: Record<string, unknown> = {};
              if (
                model === 'gemini-4-hydrogen' ||
                model === 'gemini-3.5-flash-lite' ||
                model === 'gemini-3.6-flash' ||
                model === 'gemini-3-flash-preview'
              ) {
                config.thinkingConfig = { thinkingLevel: ThinkingLevel.LOW };
              }
              const res = await ai.models.generateContent({
                model,
                contents: {
                  parts: [
                    mediaPart,
                    {
                      text: 'Listen carefully from start to finish. Auto-detect whatever language is spoken (Bangla / বাংলা, English, Hindi, Arabic, Urdu, or mixed speech) and write down EVERY SINGLE WORD that can be heard from start to finish verbatim in its native script (if Bangla is spoken, MUST write in Bengali script বাংলা বর্ণমালা, NEVER Romanized Banglish). Do not skip, translate, or summarize anything.',
                    },
                  ],
                },
                config,
              });
              const text = (res.text ?? '').trim();
              if (!text) {
                throw new Error('No audible speech detected in the uploaded media.');
              }
              return text;
            },
            { maxRetriesPerModel: 0, baseDelayMs: 200 }
          );

          const detectedLang = detectSpokenScriptLanguage(rawVerbatimText);
          const segments = buildSegmentsFromRawText(rawVerbatimText, durationSeconds, detectedLang);

          const result: VideoExtractionResult = {
            id: `upload-${Date.now()}`,
            canonicalKey: `upload:${fileName}:${Date.now()}`,
            sourceUrl: fileName,
            platform: 'direct',
            videoId: fileName,
            title: fileName,
            channelOrAuthor: 'Uploaded Media',
            durationSeconds,
            durationFormatted: formatTimestamp(durationSeconds),
            primaryLanguage: detectedLang,
            detectedLanguages: [detectedLang],
            extractedAt: new Date().toISOString(),
            extractionMethod: 'multimodal_audio',
            processingTimeMs: Math.max(15, Date.now() - startTime),
            executiveSummary: {
              original: rawVerbatimText,
              bangla: rawVerbatimText,
              english: rawVerbatimText,
            },
            keyTakeaways: [],
            fullTextVerbatim: {
              original: rawVerbatimText,
              bangla: rawVerbatimText,
              english: rawVerbatimText,
            },
            segments,
            wordCount: rawVerbatimText.split(/\s+/).filter(Boolean).length,
            speakerCount: 1,
          };

          clearInterval(heartbeat);
          controller.enqueue(encoder.encode(JSON.stringify({ extraction: result })));
          controller.close();
          return;
        }

        // Fallback demo response if API key is not configured
        const fallback: VideoExtractionResult = {
          ...SAMPLE_VIDEO_PRESETS[0].extraction,
          id: `upload-${Date.now()}`,
          canonicalKey: `upload:${fileName}`,
          sourceUrl: fileName,
          platform: 'direct',
          videoId: fileName,
          title: fileName,
          channelOrAuthor: 'Uploaded Media',
          extractionMethod: 'multimodal_audio',
          extractedAt: new Date().toISOString(),
          processingTimeMs: Math.max(12, Date.now() - startTime),
        };

        clearInterval(heartbeat);
        controller.enqueue(encoder.encode(JSON.stringify({ extraction: fallback })));
        controller.close();
      } catch (err: unknown) {
        clearInterval(heartbeat);
        controller.enqueue(
          encoder.encode(JSON.stringify({ error: formatUserFriendlyError(err) }))
        );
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
