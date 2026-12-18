/**
 * Offline receipt photo capture & gallery picker via `expo-image-picker` (ADR-0026).
 *
 * Always sets `exif: false` to strip sensitive GPS/device metadata and never uploads
 * images anywhere. Handles permission denial and user cancellation cleanly.
 */
import * as ImagePicker from 'expo-image-picker';

export interface PickedReceiptImage {
  readonly uri: string;
  readonly width: number;
  readonly height: number;
  readonly mimeType: string | null;
}

export type ReceiptCaptureResult =
  | { readonly status: 'picked'; readonly image: PickedReceiptImage }
  | { readonly status: 'cancelled' }
  | { readonly status: 'permission_denied'; readonly message: string };

export interface ReceiptImagePickerAdapter {
  captureFromCamera(): Promise<ReceiptCaptureResult>;
  pickFromLibrary(): Promise<ReceiptCaptureResult>;
}

export class ExpoReceiptImagePicker implements ReceiptImagePickerAdapter {
  async captureFromCamera(): Promise<ReceiptCaptureResult> {
    const perm = await ImagePicker.requestCameraPermissionsAsync();
    if (!perm.granted) {
      return {
        status: 'permission_denied',
        message:
          'Camera permission is needed to take a receipt photo. You can still enter details manually or pick from photos.',
      };
    }

    const result = await ImagePicker.launchCameraAsync({
      mediaTypes: ['images'],
      allowsEditing: false,
      quality: 0.92,
      exif: false,
    });

    if (result.canceled || !result.assets || result.assets.length === 0) {
      return { status: 'cancelled' };
    }

    const asset = result.assets[0]!;
    return {
      status: 'picked',
      image: Object.freeze({
        uri: asset.uri,
        width: asset.width ?? 0,
        height: asset.height ?? 0,
        mimeType: asset.mimeType ?? null,
      }),
    };
  }

  async pickFromLibrary(): Promise<ReceiptCaptureResult> {
    const perm = await ImagePicker.requestMediaLibraryPermissionsAsync();
    if (!perm.granted) {
      return {
        status: 'permission_denied',
        message: 'Photo library permission is needed to pick a receipt image.',
      };
    }

    const result = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ['images'],
      allowsEditing: false,
      quality: 0.92,
      exif: false,
    });

    if (result.canceled || !result.assets || result.assets.length === 0) {
      return { status: 'cancelled' };
    }

    const asset = result.assets[0]!;
    return {
      status: 'picked',
      image: Object.freeze({
        uri: asset.uri,
        width: asset.width ?? 0,
        height: asset.height ?? 0,
        mimeType: asset.mimeType ?? null,
      }),
    };
  }
}
