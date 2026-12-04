import { Router } from "express";

// Keeps only well-formed swatches so the app never gets a color it can't draw.
function cleanColors(list, max) {
  if (!Array.isArray(list)) return [];

  return list
    .filter(
      (c) =>
        c &&
        typeof c.name === "string" &&
        typeof c.hex === "string" &&
        /^#[0-9A-Fa-f]{6}$/.test(c.hex)
    )
    .slice(0, max)
    .map((c) => ({
      name: c.name,
      hex: c.hex.toUpperCase(),
      ...(typeof c.reason === "string" ? { reason: c.reason } : {}),
    }));
}

function cleanPalette(palette) {
  if (!palette || typeof palette !== "object") return null;

  const bestColors = cleanColors(palette.bestColors, 8);
  if (bestColors.length === 0) return null;

  return {
    season: typeof palette.season === "string" ? palette.season : "",
    bestColors,
    neutrals: cleanColors(palette.neutrals, 4),
    avoidColors: cleanColors(palette.avoidColors, 4),
    metals: ["Gold", "Silver", "Both"].includes(palette.metals)
      ? palette.metals
      : "Both",
    tip: typeof palette.tip === "string" ? palette.tip : "",
  };
}

export function createTeamRoutes(client) {
  const router = Router();

  function sendError(error, res) {
    console.error("[TEAM API]", error.status ?? "", error.code ?? "", error.message);

    if (error.status === 401) {
      return res.status(401).json({ error: "Invalid OpenAI API key." });
    }
    if (error.status === 429) {
      return res.status(429).json({ error: "OpenAI rate limit or quota reached." });
    }

    return res.status(502).json({
      error: "AI request failed. Check backend logs.",
    });
  }

  router.post("/scan", async (req, res) => {
    const { imageBase64, reading } = req.body || {};

    if (
      typeof imageBase64 !== "string" ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(imageBase64) ||
      imageBase64.length > 7_000_000
    ) {
      return res.status(400).json({
        error: "Invalid or oversized image.",
      });
    }

    try {
      const response = await client.chat.completions.create({
        model: "gpt-4o-mini",
        response_format: { type: "json_object" },
        messages: [
          {
            role: "system",
            content: `You are Lune AI. Analyze visible grooming
features without identifying the person or inferring race,
ethnicity, or health. Respond with valid JSON only.

Return exactly this structure:
{
  "faceShape": {
    "shape": "Oval|Round|Square|Heart|Diamond|Oblong|Unknown",
    "confidence": "High|Medium|Low",
    "notes": "short explanation"
  },
  "hairLength": {
    "length": "Bald|Buzzed|Short|Medium|Long|Unknown",
    "notes": "short explanation"
  },
  "skinTone": {
    "tone": "Fair|Light|Medium|Tan|Deep|Unknown",
    "undertone": "Warm|Cool|Neutral",
    "notes": "short explanation"
  },
  "facialHair": {
    "present": false,
    "type": "Clean shaven|Stubble|Mustache only|Goatee|Short beard|Full beard|Unknown",
    "notes": "short explanation"
  },
  "summary": "two sentence summary"
}
Use Unknown when a feature cannot be determined.
Do not invent confidence scores from measurements.
If the on-device reading includes skinTone, it was measured from
cheek and forehead pixels (hex color, CIELAB values, ITA angle).
Treat it as the main evidence for skin tone and undertone, but
correct it if the photo's lighting or white balance is clearly
skewed, and say so in the notes.`,
          },
          {
            role: "user",
            content: [
              {
                type: "text",
                text: `Analyze this photo. On-device face
reading, if available: ${JSON.stringify(reading ?? null).slice(0, 3000)}`,
              },
              {
                type: "image_url",
                image_url: {
                  url: `data:image/jpeg;base64,${imageBase64}`,
                  detail: "low",
                },
              },
            ],
          },
        ],
      });

      const message = response.choices[0]?.message;

      if (message?.refusal) {
        console.error("[TEAM API] Scan refused:", message.refusal);
        return res.status(422).json({
          error: "The AI couldn't analyze this photo. Try a clear, well-lit, front-facing photo.",
        });
      }

      let result;
      try {
        result = JSON.parse(message?.content || "{}");
      } catch {
        console.error("[TEAM API] Scan returned non-JSON:", message?.content);
        return res.status(502).json({
          error: "AI returned an unreadable response. Please try again.",
        });
      }

      if (
        !result.faceShape ||
        !result.skinTone ||
        !result.facialHair ||
        typeof result.summary !== "string"
      ) {
        console.error(
          "[TEAM API] Incomplete scan (finish_reason=%s):",
          response.choices[0]?.finish_reason,
          message?.content
        );
        return res.status(502).json({
          error: "Incomplete face analysis returned.",
        });
      }

      // Keep confidence compatible with the team's ScanResult type.
      if (!["High", "Medium", "Low"].includes(result.faceShape.confidence)) {
        result.faceShape.confidence = "Low";
      }

      return res.json(result);
    } catch (error) {
      return sendError(error, res);
    }
  });

  router.post("/recommendations", async (req, res) => {
    const { scan } = req.body || {};

    if (
      !scan ||
      typeof scan !== "object" ||
      Array.isArray(scan) ||
      !scan.faceShape ||
      !scan.skinTone ||
      !scan.facialHair
    ) {
      return res.status(400).json({
        error: "Valid scan data is required.",
      });
    }

    try {
      const response = await client.chat.completions.create({
        model: "gpt-4o-mini",
        response_format: { type: "json_object" },
        messages: [
          {
            role: "system",
            content: `You are Lune AI, a grooming assistant.
Return valid JSON with exactly:
{
  "hairstyles": [
    { "name": "style", "reason": "explanation" }
  ],
  "beardStyles": [
    { "name": "style", "reason": "explanation" }
  ],
  "colorPalette": {
    "season": "color season, e.g. Warm Autumn",
    "bestColors": [
      { "name": "color name", "hex": "#RRGGBB", "reason": "why it flatters" }
    ],
    "neutrals": [
      { "name": "color name", "hex": "#RRGGBB" }
    ],
    "avoidColors": [
      { "name": "color name", "hex": "#RRGGBB", "reason": "why to avoid" }
    ],
    "metals": "Gold|Silver|Both",
    "tip": "one sentence on wearing these colors"
  },
  "summary": "friendly overall recommendation"
}
Recommend 3 hairstyles and up to 3 beard styles.
Use an empty beardStyles array if not applicable.
For colorPalette, pick clothing colors from skinTone: tone,
undertone, and the measured skin color in skinTone.hex if present.
Consider contrast between skin, hair, and clothing. Give 6
bestColors, 3 neutrals, and 3 avoidColors, each with a real hex.
Be practical, respectful, and personalized.`,
          },
          {
            role: "user",
            content: JSON.stringify(scan),
          },
        ],
      });

      const result = JSON.parse(
        response.choices[0]?.message?.content || "{}"
      );

      if (
        !Array.isArray(result.hairstyles) ||
        !Array.isArray(result.beardStyles) ||
        typeof result.summary !== "string"
      ) {
        return res.status(502).json({
          error: "Incomplete recommendations returned.",
        });
      }

      // A bad palette shouldn't sink the hairstyle picks; drop it instead.
      const palette = cleanPalette(result.colorPalette);
      if (palette) {
        result.colorPalette = palette;
      } else {
        delete result.colorPalette;
      }

      return res.json(result);
    } catch (error) {
      return sendError(error, res);
    }
  });

  return router;
}
