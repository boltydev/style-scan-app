// The data we get back from on-device face detection (ML Kit).
export interface FaceGeometry {
  bounds: { x: number; y: number; width: number; height: number };
  rollAngle: number;
  yawAngle: number;
  smilingProbability?: number;
}

export type FaceShape = "Oval" | "Round" | "Square" | "Heart" | "Diamond" | "Oblong" | "Unknown";

// Face proportions measured from the ML Kit contour, relative to cheekbone width.
export interface FaceMeasurements {
  lengthToWidth: number;
  foreheadToCheek: number;
  jawToCheek: number;
}

export interface FaceShapeEstimate {
  shape: FaceShape;
  confidence: "High" | "Medium" | "Low";
  runnerUp: FaceShape;
  notes: string;
  measurements: FaceMeasurements;
}

export type SkinTone = "Fair" | "Light" | "Medium" | "Tan" | "Deep";

// Skin color measured from cheek and forehead pixels (see skinTone.ts).
export interface SkinToneReading {
  hex: string;
  lab: { l: number; a: number; b: number };
  // Individual Typology Angle in degrees: higher is lighter skin.
  ita: number;
  // CIELAB hue angle in degrees: higher is yellower (warmer).
  hue: number;
  tone: SkinTone;
  undertone: "Warm" | "Cool" | "Neutral";
  confidence: "High" | "Medium" | "Low";
  notes: string;
}

// Everything the phone can tell about the face before anything is sent to OpenAI.
export interface FaceReading {
  geometry: FaceGeometry;
  faceShape: FaceShapeEstimate | null;
  skinTone: SkinToneReading | null;
  pitchAngle: number;
  leftEyeOpenProbability?: number;
  rightEyeOpenProbability?: number;
  // Face width as a fraction of the photo width.
  frameCoverage: number | null;
}

// The structured result we ask the AI to return.
// This is designed to be easy to hand to OpenAI afterward
// for hairstyle + beard style recommendations.
export interface ScanResult {
  faceShape: {
    shape: FaceShape;
    confidence: "High" | "Medium" | "Low";
    notes: string;
  };
  // Optional because scans saved before this field existed (and rows loaded
  // back from Supabase, which has no column for it) won't include it.
  hairLength?: {
    length: string;      // e.g. "Bald", "Buzzed", "Short", "Medium", "Long"
    notes: string;
  };
  skinTone: {
    tone: string;        // e.g. "Fair", "Light", "Medium", "Tan", "Deep"
    undertone: "Warm" | "Cool" | "Neutral";
    notes: string;
    // Measured skin color from the on-device reading, when one was taken.
    hex?: string;
  };
  facialHair: {
    present: boolean;
    type: string;        // e.g. "Full beard", "Stubble", "Mustache only", "Clean shaven"
    notes: string;
  };
  summary: string;
}

// What we send onward to an AI assistant for style recommendations.
export interface RecommendationRequest {
  scan: ScanResult;
}

export interface PaletteColor {
  name: string;
  hex: string;
  reason?: string;
}

// Clothing colors chosen for the scanned skin tone and undertone.
export interface ColorPalette {
  season: string;
  bestColors: PaletteColor[];
  neutrals: PaletteColor[];
  avoidColors: PaletteColor[];
  metals: "Gold" | "Silver" | "Both";
  tip: string;
}

export interface RecommendationResult {
  hairstyles: { name: string; reason: string }[];
  beardStyles: { name: string; reason: string }[];
  // Optional because recommendations saved before this existed won't have it.
  colorPalette?: ColorPalette;
  summary: string;
}
