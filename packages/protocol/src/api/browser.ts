/**
 * Track 4 (Browser Golden Loop + Vision/OCR) <-> Track 1 (Frontend) API contract.
 */

export type OcrEngineKind = 'auto' | 'windows_ocr' | 'tesseract' | 'paddle_ocr';

export interface OcrEngineSettings {
  engine: OcrEngineKind;
  language: string;
  availableEngines: OcrEngineKind[];
  paddleCommand?: string;
}

export interface BrowserElementRef {
  ref: string;
  role: string;
  tag: string;
  label: string;
  x: number;
  y: number;
}

export interface BrowserProfileOption {
  mode: 'ephemeral' | 'persistent';
  profileKey?: string;
  hasStoredData?: boolean;
}

export interface BrowserOpenProposal {
  url: string;
  origins?: string[];
  profileMode?: 'ephemeral' | 'persistent';
  reason?: string;
}

export interface BrowserCheckProposal {
  url: string;
  expected: string[];
  requireVisible?: boolean;
  noConsoleErrors?: boolean;
  noFailedRequests?: boolean;
}
