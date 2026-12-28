export type EntityCategory = 'coop' | 'farmer_group';

export interface FinancialItem {
  id: string;
  rawName: string;
  cleanName: string;
  category: EntityCategory;
  categoryLabel: 'สหกรณ์' | 'กลุ่มเกษตรกร';
  yearBE: number;
  yearFolderName: string;
  district: string;
  subtype?: string;
  sizeBytes: number;
  lastModifiedDateTime: string;
  createdDateTime: string;
  eTag?: string;
  webUrl: string;
  fileType: 'pdf' | 'images';
  imageChildren?: Array<{ id: string; name: string; size: number }>;
  views: number;
  hasCachedCamels?: boolean;
}

export interface YearInfo {
  yearBE: number;
  label: string;
  totalCount: number;
  coopCount: number;
  farmerGroupCount: number;
}

export interface DirectoryPayload {
  items: FinancialItem[];
  years: YearInfo[];
  districts: string[];
  oneDriveSourceUrl: string;
  lastSyncedAt: string;
  syncStatus: 'ok' | 'syncing' | 'error';
  syncError?: string;
  appVersion?: string;
}

export interface CamelsExtractedFigures {
  totalAssets: number | null;
  currentAssets: number | null;
  totalLiabilities: number | null;
  currentLiabilities: number | null;
  equity: number | null;
  reserveFund: number | null;
  netProfit: number | null;
}

export interface CamelsRatioItem {
  key: 'deRatio' | 'reserveToAssets' | 'roe' | 'roa' | 'currentRatio';
  label: string;
  englishName: string;
  formula: string;
  value: number | null;
  unit: string;
  status: 'strong' | 'moderate' | 'watch' | 'na';
  statusLabel: string;
  benchmark: string;
}

export interface CamelsAnalysisResult {
  itemId: string;
  cooperativeName: string;
  yearBE: number;
  fiscalPeriodNote: string;
  figures: CamelsExtractedFigures;
  balanceCheckDiff: number | null;
  isBalanced: boolean;
  schemaVersion?: number;
  confidenceNote: string;
  aiSummary: string;
  camelsHighlights: {
    capital: string;
    asset: string;
    management: string;
    earning: string;
    liquidity: string;
  };
  analyzedAt: string;
  modelUsed: string;
  fromCache?: boolean;
}
