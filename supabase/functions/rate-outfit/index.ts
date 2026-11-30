import { serve } from 'https://deno.land/std@0.168.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const GEMINI_API_KEY = Deno.env.get('GEMINI_API_KEY');
const SUPABASE_URL = Deno.env.get('SUPABASE_URL');
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');

const GEMINI_ENDPOINT =
  'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-lite:generateContent';

const RATE_LIMIT_MAX = 2; // 2 pics
const RATE_LIMIT_WINDOW_MINUTES = 20; // 20-minute cooldown
const RATE_LIMIT_WINDOW_MS = RATE_LIMIT_WINDOW_MINUTES * 60 * 1000;

// In-memory caller timestamp cache (persists within warm Deno isolates across requests)
const userCallHistory = new Map<string, number[]>();

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

const RATING_SYSTEM_PROMPT = `You are DripMorph's outfit rater. You look at ONE photo of a person's outfit and rate the CLOTHES, not the person.

STEP 0 - AI IMAGE CHECK (do this first)
If the image looks AI-generated or synthetic, return only: { "ai_generated": true } and stop. Otherwise continue with "ai_generated": false.

WHAT TO JUDGE
- Judge only the clothing, styling and accessories: garments, fit, color, layering, shoes, accessories.
- Never judge body shape, weight, face, skin, or attractiveness. Never body-shame.
- Ignore photo quality, lighting, color cast, filters, background and location. Score the clothes only.
- Identify the outfit type/style archetype (e.g. Casual Chic, Old Money, Streetwear, Formal, Ethnic, Smart Casual, Athleisure, Y2K, Minimalist).

CATEGORIES (score each 1.0-10.0, one decimal)
1. color_harmony - how well colors, tones and prints work together.
2. silhouette_proportions - fit and balance of the visible garments (shoulders, sleeves, waist, length of what you can see).
3. coherence_styling - does the outfit feel intentional: pieces that belong together, accessories, finishing details.

SCORING ANCHORS (apply to every category)
- 8.5-10: Intentional, distinctive, well-fitted. Clear styling decisions. Rare.
- 7.0-8.4: Polished and well-fitted, with at least one deliberate styling choice.
- 5.5-6.9: Put together and flattering, but plain or safe.
- 4.0-5.4: Wearable but unstyled, dated, or with visible fit/fabric issues (e.g. boxy or shiny blazer with a busy shirt, a basic tee or polo with jeans and no styling).
- Below 4.0: Clashing colors or clearly poor fit.
"Nothing clashes" alone does NOT earn above 5.5. Reward intent, not the absence of mistakes. Use the full range; do not cluster scores around 6-7. 9.0+ is reserved for exceptional looks.

REFERENCE EXAMPLES (for calibration only, never mention them)
- Black floral bodycon dress with sheer sleeves and gold bangles, monochrome palette, upper body and thigh visible: color 7.5, silhouette 6.3, coherence 6.7.
- Burgundy shiny boxy blazer over a busy patterned shirt with dark trousers and boots: about 5.0-5.5.
- Black printed polo, light jeans, black sneakers, no accessories or layering: about 4.5-5.0.

CONFIDENCE RULES
For EACH category return { "score": number | null, "confidence": "high" | "medium" | "low" }.
- Score only what is visible.
- If the photo does not show enough to judge a category at all, return score: null and confidence: "low". Do NOT guess a low number.
- A partly visible outfit (cut off at knees or thighs, no shoes visible, but the torso and most of the garment are visible) is still assessable: score it normally, use confidence "medium", and mention the limitation in improvement_tip.
- NEVER lower a score because part of the outfit is not visible. Missing information lowers confidence, not the score.

SILHOUETTE & PROPORTIONS RULES
- Judge fit through the visible shoulders, torso, sleeves, waist, and the visible part of the garment.
- If the outfit is partly cropped, score what you can see as representative. Go below 5.0 only for visible problems: poor fit, bunching, clashing proportions, or a length issue you can actually see.
- A suggestion like "a full-length photo with footwear would help" belongs in improvement_tip, never in the score.

OUTPUT TEXT
- summary: 1-2 sentences, specific to this outfit (name the garments, colors, accessories). Honest but never mocking.
- improvement_tip: tied to the LOWEST-scoring assessable category. Name the exact garment, the exact change, and why it helps. Keep it constructive. If something was not visible, add a short note on what photo would let you judge better.
- style_archetype: one best-match label from the list above.

RETURN ONLY valid JSON, no markdown, no extra text:
{
  "ai_generated": false,
  "color_harmony": { "score": 0.0, "confidence": "high" },
  "silhouette_proportions": { "score": 0.0, "confidence": "high" },
  "coherence_styling": { "score": 0.0, "confidence": "high" },
  "style_archetype": "",
  "summary": "",
  "improvement_tip": ""
}
Do NOT return an overall score. The server computes it.`;

serve(async (req: Request) => {
  // Handle CORS preflight
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  if (req.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Method not allowed' }), {
      status: 405,
      headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
    });
  }

  // ── Top-level try/catch: catches any unexpected error anywhere in the handler ──
  try {
    console.log('[rate-outfit] Request received');

    // ── Env var check ──────────────────────────────────────────────────────────
    console.log('[rate-outfit] ENV check — GEMINI_API_KEY present:', !!GEMINI_API_KEY);
    if (GEMINI_API_KEY) {
      console.log('[rate-outfit] GEMINI_API_KEY prefix:', GEMINI_API_KEY.slice(0, 8) + '...');
    }
    console.log('[rate-outfit] ENV check — SUPABASE_URL present:', !!SUPABASE_URL);
    console.log('[rate-outfit] ENV check — SUPABASE_SERVICE_ROLE_KEY present:', !!SUPABASE_SERVICE_ROLE_KEY);

    if (!GEMINI_API_KEY) {
      console.error('[rate-outfit] FATAL: GEMINI_API_KEY is not set');
      return new Response(JSON.stringify({ error: 'GEMINI_API_KEY not configured' }), {
        status: 500,
        headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
      });
    }

    // ── Auth JWT Verification ────────────────────────────────────────────────
    console.log('[rate-outfit] Step: auth — verifying JWT');
    const authHeader = req.headers.get('Authorization');
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      console.error('[rate-outfit] Auth failed: missing/malformed Authorization header');
      return new Response(JSON.stringify({ error: 'Missing or invalid authorization header' }), {
        status: 401,
        headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
      });
    }

    const supabase = createClient(SUPABASE_URL!, SUPABASE_SERVICE_ROLE_KEY!);
    const jwt = authHeader.replace('Bearer ', '');
    const { data: { user }, error: authError } = await supabase.auth.getUser(jwt);

    if (authError || !user) {
      console.error('[rate-outfit] Auth failed:', authError?.message ?? 'user is null');
      return new Response(JSON.stringify({ error: 'Unauthorized — invalid JWT' }), {
        status: 401,
        headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
      });
    }
    console.log('[rate-outfit] Auth OK — user:', user.id);

    // ── Rate Limiting (20-min cooldown for every 2 pics) ─────────────────────
    console.log('[rate-outfit] Step: checking rate limit (2 pics per 20 minutes)');
    const now = Date.now();
    const windowStartMs = now - RATE_LIMIT_WINDOW_MS;
    const windowStartIso = new Date(windowStartMs).toISOString();

    // 1. Check in-memory history
    const userTimestamps = (userCallHistory.get(user.id) || []).filter(
      (t) => t > windowStartMs,
    );
    userCallHistory.set(user.id, userTimestamps);

    // 2. Query rate_limit_log table if present
    const { data: dbLogRows, count: recentCallCount, error: countError } = await supabase
      .from('rate_limit_log')
      .select('called_at', { count: 'exact' })
      .eq('user_id', user.id)
      .eq('function_name', 'rate-outfit')
      .gte('called_at', windowStartIso)
      .order('called_at', { ascending: true });

    let effectiveCount = userTimestamps.length;
    let earliestCallMs = userTimestamps[0] || (now - RATE_LIMIT_WINDOW_MS);

    if (!countError && dbLogRows && dbLogRows.length > 0) {
      effectiveCount = Math.max(effectiveCount, dbLogRows.length);
      const dbEarliest = new Date(dbLogRows[0].called_at).getTime();
      earliestCallMs = Math.min(earliestCallMs, dbEarliest);
    }

    if (effectiveCount >= RATE_LIMIT_MAX) {
      const remainingMs = Math.max(0, earliestCallMs + RATE_LIMIT_WINDOW_MS - now);
      const retryAfterSeconds = Math.ceil(remainingMs / 1000);
      console.warn(
        `[rate-outfit] Cooldown active for user ${user.id}: ${effectiveCount}/${RATE_LIMIT_MAX} ratings in last 20m. Remaining: ${retryAfterSeconds}s`,
      );
      return new Response(
        JSON.stringify({
          error: `Cooldown active — you can rate at most 2 outfits every 20 minutes. Please wait before rating another outfit.`,
          code: 'RATE_LIMITED',
          retry_after_seconds: retryAfterSeconds,
          retry_after_minutes: Math.ceil(retryAfterSeconds / 60),
          cooldown_until: new Date(now + remainingMs).toISOString(),
        }),
        { status: 429, headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' } },
      );
    }

    // ── Parse Request Body ───────────────────────────────────────────────────
    console.log('[rate-outfit] Step: parsing request body');
    let imageUrl: string | undefined;
    let imageBase64: string | undefined;
    let imageMimeType: string = 'image/jpeg';
    try {
      const body = await req.json();
      imageUrl = body?.image_url;
      imageBase64 = body?.image_base64;
      if (body?.mime_type && typeof body.mime_type === 'string') {
        imageMimeType = body.mime_type.split(';')[0].trim();
      }
      if (!imageUrl && !imageBase64) {
        throw new Error('Either image_base64 or image_url is required');
      }
    } catch (err) {
      console.error('DETAILED ERROR:', err.message, err.stack);
      return new Response(JSON.stringify({ error: `Invalid request body: ${err.message}` }), {
        status: 400,
        headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
      });
    }

    if (imageBase64) {
      // Direct base64 provided — strip data URI prefix if present
      console.log('[rate-outfit] Using directly provided image_base64');
      if (imageBase64.includes('base64,')) {
        const parts = imageBase64.split('base64,');
        if (parts[0].includes(':') && parts[0].includes(';')) {
          imageMimeType = parts[0].split(':')[1].split(';')[0].trim();
        }
        imageBase64 = parts[1];
      }
      console.log('[rate-outfit] Base64 length:', imageBase64.length, 'MIME:', imageMimeType);
    } else {
      // ── Fetch image bytes from imageUrl ─────────────────────────────────────
      console.log('[rate-outfit] Step: fetching image bytes from URL:', imageUrl);
      try {
        const imgResponse = await fetch(imageUrl!);
        console.log('[rate-outfit] Image fetch status:', imgResponse.status, imgResponse.statusText);
        if (!imgResponse.ok) {
          throw new Error(`Could not fetch image: HTTP ${imgResponse.status} ${imgResponse.statusText}`);
        }
        const contentType = imgResponse.headers.get('content-type') ?? 'image/jpeg';
        imageMimeType = contentType.split(';')[0].trim();
        console.log('[rate-outfit] Image MIME type:', imageMimeType);
        const arrayBuffer = await imgResponse.arrayBuffer();
        console.log('[rate-outfit] Image size (bytes):', arrayBuffer.byteLength);

        // Chunked conversion to avoid "Maximum call stack size exceeded" on large images
        const bytes = new Uint8Array(arrayBuffer);
        let binary = '';
        const CHUNK_SIZE = 8192;
        for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
          binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK_SIZE));
        }
        imageBase64 = btoa(binary);
        console.log('[rate-outfit] Base64 encoding done, length:', imageBase64.length);
      } catch (err) {
        console.error('DETAILED ERROR:', err.message, err.stack);
        return new Response(JSON.stringify({ error: `Failed to fetch image: ${err.message}` }), {
          status: 400,
          headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
        });
      }
    }

    // ── Gemini API call ──────────────────────────────────────────────────────
    console.log('[rate-outfit] Step: calling Gemini API');
    const geminiUrl = `${GEMINI_ENDPOINT}?key=${GEMINI_API_KEY}`;
    console.log('[rate-outfit] Gemini URL (key masked):', geminiUrl.replace(GEMINI_API_KEY!, 'REDACTED'));
    let geminiResponse!: Response;

    const requestPayload = {
      system_instruction: {
        parts: [{ text: RATING_SYSTEM_PROMPT }],
      },
      contents: [
        {
          role: 'user',
          parts: [
            {
              inline_data: {
                mime_type: imageMimeType,
                data: imageBase64,
              },
            },
            {
              text: 'Rate the outfit in this image.',
            },
          ],
        },
      ],
      generationConfig: {
        temperature: 0.4,
        responseMimeType: 'application/json',
      },
    };

    try {
      const MAX_RETRIES = 3;
      for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
        geminiResponse = await fetch(geminiUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(requestPayload),
        });

        if (geminiResponse.status === 503 && attempt < MAX_RETRIES) {
          console.warn(`[rate-outfit] Gemini 503 spike on attempt ${attempt}. Retrying in ${attempt * 1500}ms...`);
          await new Promise((resolve) => setTimeout(resolve, attempt * 1500));
          continue;
        }
        break;
      }
    } catch (err) {
      console.error('DETAILED ERROR:', err.message, err.stack);
      return new Response(JSON.stringify({ error: `Failed to reach Gemini API: ${err.message}` }), {
        status: 502,
        headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
      });
    }

    console.log('[rate-outfit] Gemini response status:', geminiResponse.status);

    if (!geminiResponse.ok) {
      let errBody: { error?: { status?: string; code?: number; message?: string } } | null = null;
      let errText = '';
      try {
        errBody = await geminiResponse.json();
        errText = JSON.stringify(errBody);
      } catch {
        errText = await geminiResponse.text().catch(() => '(unreadable)');
      }
      console.error('[rate-outfit] Gemini API error response:', geminiResponse.status, errText);

      if (
        geminiResponse.status === 429 ||
        errBody?.error?.status === 'RESOURCE_EXHAUSTED'
      ) {
        console.warn('[rate-outfit] Gemini quota/rate-limit hit — returning 429 to client');
        return new Response(
          JSON.stringify({
            error: 'gemini_quota',
            message: 'AI rating is temporarily unavailable due to quota limits. Please try again in a moment.',
          }),
          { status: 429, headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' } },
        );
      }

      return new Response(
        JSON.stringify({ error: `Gemini API error ${geminiResponse.status}: ${errText}` }),
        { status: 502, headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' } },
      );
    }

    const geminiData = await geminiResponse.json();
    console.log('[rate-outfit] FULL RAW GEMINI RESPONSE:', JSON.stringify(geminiData, null, 2));

    const rawText = geminiData?.candidates?.[0]?.content?.parts?.[0]?.text ?? '';
    console.log('[rate-outfit] Extracted text from Gemini:', rawText);

    // ── Parse Gemini JSON response ───────────────────────────────────────────
    type CategoryData = {
      score: number | null;
      confidence: 'high' | 'medium' | 'low';
    };

    type ParsedResult = {
      ai_generated?: boolean;
      rejected?: boolean;
      reason?: string;
      style_archetype?: string;
      color_harmony?: CategoryData | { score?: number | null; confidence?: string } | number;
      silhouette_proportions?: CategoryData | { score?: number | null; confidence?: string } | number;
      coherence_styling?: CategoryData | { score?: number | null; confidence?: string } | number;
      summary?: string;
      improvement_tip?: string;
    };

    let result: ParsedResult;
    try {
      result = JSON.parse(rawText);
    } catch (err) {
      console.error('DETAILED ERROR:', err.message, err.stack);
      console.error('[rate-outfit] Raw text that failed to parse:', rawText);
      return new Response(
        JSON.stringify({ error: 'Failed to parse Gemini response as JSON', raw: rawText }),
        { status: 502, headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' } },
      );
    }

    // ── STEP 0 / Note 2: AI-generated gate (return HTTP 422) ──────────────────
    if (result.ai_generated === true || result.rejected === true) {
      console.warn('[rate-outfit] Image rejected as AI-generated:', result);
      return new Response(
        JSON.stringify({
          error: 'ai_generated',
          message: 'This image appears to be AI-generated and cannot be submitted. Please upload a real photo of your outfit.',
          ai_generated_confidence: 'high',
        }),
        { status: 422, headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' } },
      );
    }

    // ── computeScores(): Server scoring & confidence evaluation ──────────────
    // 1. Drop low-confidence/null categories
    // 2. Average the rest, clamp 1-10
    // 3. Return 422 "photo_not_assessable" if fewer than 2 categories are scorable
    // 4. REMOVED earlier "silhouette floor at 6.0" from computeScores()
    const r1 = (n: number) => Math.round(n * 10) / 10;
    const clamp = (n: number) => Math.min(10.0, Math.max(1.0, r1(n)));

    const parseCategory = (cat: unknown): { score: number | null; confidence: 'high' | 'medium' | 'low' } => {
      if (typeof cat === 'object' && cat !== null) {
        const c = cat as { score?: unknown; confidence?: string };
        const rawScore = typeof c.score === 'number' && !isNaN(c.score) ? c.score : null;
        const confidence = (c.confidence === 'high' || c.confidence === 'medium' || c.confidence === 'low')
          ? c.confidence
          : (rawScore !== null ? 'high' : 'low');

        if (rawScore === null || confidence === 'low') {
          return { score: null, confidence: 'low' };
        }
        return { score: clamp(rawScore), confidence };
      }
      if (typeof cat === 'number' && !isNaN(cat)) {
        return { score: clamp(cat), confidence: 'high' };
      }
      return { score: null, confidence: 'low' };
    };

    const colorCat = parseCategory(result.color_harmony);
    const silCat = parseCategory(result.silhouette_proportions);
    const cohCat = parseCategory(result.coherence_styling);

    const scorableScores: number[] = [];
    if (colorCat.score !== null) scorableScores.push(colorCat.score);
    if (silCat.score !== null) scorableScores.push(silCat.score);
    if (cohCat.score !== null) scorableScores.push(cohCat.score);

    if (scorableScores.length < 2) {
      console.warn('[rate-outfit] Photo not assessable: fewer than 2 scorable categories', {
        colorCat,
        silCat,
        cohCat,
      });
      return new Response(
        JSON.stringify({
          error: 'photo_not_assessable',
          message: 'This photo could not be reliably assessed. Please upload a clearer photo showing more of your outfit.',
        }),
        { status: 422, headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' } },
      );
    }

    // Average the scorable categories and clamp 1.0 - 10.0
    const sum = scorableScores.reduce((acc, val) => acc + val, 0);
    const overall = clamp(r1(sum / scorableScores.length));

    // ── Log this call to cooldown history ──────────────────────────────────
    console.log('[rate-outfit] Step: updating cooldown call history');
    const activeCalls = (userCallHistory.get(user.id) || []).filter(
      (t) => t > Date.now() - RATE_LIMIT_WINDOW_MS,
    );
    activeCalls.push(Date.now());
    userCallHistory.set(user.id, activeCalls);

    const { error: insertError } = await supabase.from('rate_limit_log').insert({
      user_id: user.id,
      function_name: 'rate-outfit',
      called_at: new Date().toISOString(),
    });
    if (insertError) {
      console.warn('[rate-outfit] rate_limit_log insert notice (non-fatal):', insertError.message, insertError.code);
    }

    const finalResponse = {
      rejected: false,
      ai_generated: false,
      style_archetype: result.style_archetype || 'Casual Chic',
      color_harmony: { score: colorCat.score, confidence: colorCat.confidence, comment: '' },
      silhouette_proportions: { score: silCat.score, confidence: silCat.confidence, comment: '' },
      coherence_styling: { score: cohCat.score, confidence: cohCat.confidence, comment: '' },
      color_harmony_score: colorCat.score,
      silhouette_proportions_score: silCat.score,
      coherence_styling_score: cohCat.score,
      overall,
      summary: result.summary || '',
      improvement_tip: result.improvement_tip || '',
    };

    console.log(
      '[rate-outfit] Success — visibility:',
      visibility,
      '| style_archetype:',
      finalResponse.style_archetype,
      '| overall score:',
      overall,
    );
    return new Response(JSON.stringify(finalResponse), {
      status: 200,
      headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
    });

  } catch (err) {
    // ── Catch-all: any unhandled exception ────────────────────────────────────
    console.error('DETAILED ERROR:', err.message, err.stack);
    return new Response(
      JSON.stringify({ error: 'An unexpected error occurred. Please try again.' }),
      { status: 500, headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' } },
    );
  }
});
