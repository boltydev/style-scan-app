import { FileSystem } from 'react-native-file-access';
import type { FaceReading, ScanResult } from './types';
import { postToBackend } from './backendConfig';

export async function scanFace(
  photoUri: string,
  reading: FaceReading | null
): Promise<ScanResult> {
  // Convert the captured photo to Base64.
  const imageBase64 = await FileSystem.readFile(photoUri, 'base64');

  // Send the photo and the on-device face reading to the backend,
  // which runs the OpenAI analysis.
  const result = await postToBackend<ScanResult>(
    '/api/scan',
    { imageBase64, reading },
    'Face scan failed'
  );

  // Keep the measured skin color so the stylist can match clothing colors
  // to it, and so the app can show it as a swatch.
  if (reading?.skinTone) {
    result.skinTone.hex = reading.skinTone.hex;
  }

  return result;
}
