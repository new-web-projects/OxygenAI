/**
 * Frontend-only type definitions. Runtime validation (formerly Zod here)
 * now happens once, server-side, in apps/api/app/schemas.py (Pydantic) --
 * the actual API Gateway per Passage 1 §3. These are plain TypeScript
 * types for rendering the response the frontend receives over HTTP; they
 * describe the same contract, they don't re-validate it.
 *
 * P5 (defect 20): this file used to omit everything the API added after the
 * first slice — regime, structure, risk, contradicting evidence, validation
 * warnings, knowledge sources, transport, latency, `reasonCode` — and its
 * `source` union lacked "fallback"/"cache", so the UI could neither type nor
 * render them. The additive fields are optional here because
 * apps/api/app/schemas.py declares them optional-with-defaults "so the
 * frontend's current rendering keeps working": a response from an older API
 * simply lacks them, and every consumer must tolerate that.
 */

export interface IndicatorBundle {
  sma20: number | null;
  sma50: number | null;
  rsi14: number | null;
  atr14: number | null;
  lastClose: number;
  trend: "up" | "down" | "flat";
}

// Passage 4 §4 (G06b) — the regime classifier's output.
export type RegimeName = "trending_up" | "trending_down" | "ranging" | "high_volatility" | "unknown";

export interface RegimeInfo {
  regime: RegimeName;
  adx?: number | null;
  atrPercentile?: number | null;
  relevantSignalFamilies?: string[];
  rationale?: string;
}

export interface BreakoutInfo {
  direction: "up" | "down";
  level: number;
  close: number;
  volumeRatio: number;
  confirmed: boolean;
  reason: string;
}

export interface LevelInfo {
  price: number;
  kind: "support" | "resistance";
  touches: number;
  strength: number;
}

// Passage 4 §4 (G06) — market structure / support-resistance / breakout.
export type StructureBias = "higher_highs" | "lower_lows" | "sideways" | "unknown";

export interface StructureInfo {
  structureBias: StructureBias;
  nearestSupport?: number | null;
  nearestResistance?: number | null;
  support?: LevelInfo[];
  resistance?: LevelInfo[];
  breakout?: BreakoutInfo | null;
}

export interface PositionSizeInfo {
  quantity: number;
  notional: number;
  riskAmount: number;
  riskPctOfEquity: number;
  method: string;
  rejectedReason?: string | null;
}

// Passage 4 §4 (G06) Risk Engine — R:R, max-risk enforcement, position size.
export interface RiskInfo {
  riskPerUnit: number;
  rewardPerUnit: number;
  riskReward: number;
  minRiskReward: number;
  maxRiskPerTradePct: number;
  passesMinRiskReward: boolean;
  passesMaxRisk: boolean;
  targetBasis?: string;
  position?: PositionSizeInfo | null;
  rejectedReason?: string | null;
}

// Where a TradeAnalysis came from. "fallback" = the requested provider could
// not answer and the offline mock did; "cache" = served from a stored result.
export type AnalysisSource = "mock" | "hosted_api" | "local_model" | "cache" | "fallback";

// Which transport answered (Passage 4 §3.6's hosted-vs-local model badge).
export type AnalysisTransport = "hosted_api" | "local_model" | "mock" | "cache" | "fallback";

export interface TradeAnalysis {
  status: "SETUP_FOUND" | "NO_VALID_SETUP";
  direction: "LONG" | "SHORT" | null;
  entry: number | null;
  stopLoss: number | null;
  targets: number[];
  confidence: number | null;
  riskReward: number | null;
  reasoningSummary: string;
  supportingEvidence: string[];
  source: AnalysisSource;
  provider: string;
  model: string;
  indicatorsUsed: IndicatorBundle;
  generatedAt: string;
  persisted: boolean;
  dataTimestamp: string;
  isStale: boolean;
  timeframe: "1d";

  // Additive fields (see the header note) — always sent by the current API.
  contradictingEvidence?: string[];
  regime?: RegimeInfo | null;
  structure?: StructureInfo | null;
  risk?: RiskInfo | null;
  // Passage 1 §7: the labelled sources that fed the reasoning.
  knowledgeSources?: string[];
  transport?: AnalysisTransport | null;
  // Single-provider mode: set when a different provider answered than the one asked for.
  requestedProvider?: string | null;
  validationWarnings?: string[];
}

// A data-dependent axis renders "not enough data" until outcome history exists
// (Passage 4 §3.4, G10); the API sends the literal, or a number once it can.
export type ScoreAxis = number | "not_enough_data";

export interface ScoreBreakdown {
  dataCompleteness: number | null;
  indicatorAgreement: number | null;
  riskRewardQuality: number | null;
  ruleCompliance: number | null;
  explanationConsistency: number | null;
  historicalValidation: ScoreAxis;
  predictionOutcome: ScoreAxis;
  confidenceCalibration: ScoreAxis;
}

// Why a comparison slot has no analysis — the UI shows a different
// affordance for each (schemas.py `ComparisonSlotUnavailable.reasonCode`).
export type SlotReasonCode =
  | "not_configured"
  | "circuit_open"
  | "call_failed"
  | "unknown_provider"
  | "disabled"
  | "no_model"
  | "runtime_unreachable";

export type ComparisonSlot =
  | {
      outcome: "ok";
      providerId: string;
      analysis: TradeAnalysis;
      scores: ScoreBreakdown;
      latencyMs?: number | null;
    }
  | {
      outcome: "unavailable";
      providerId: string;
      reason: string;
      reasonCode?: SlotReasonCode;
      retryAfterSeconds?: number | null;
    };

export interface ComparisonResponse {
  mode: "multi";
  symbol: string;
  results: ComparisonSlot[];
  persisted: boolean;
  generatedAt: string;
  comparisonId: string | null;
  // Passage 4 §3.3 (G11): concurrent providers → total ≈ max, not the sum.
  totalLatencyMs?: number | null;
  maxProviderLatencyMs?: number | null;
  sumProviderLatencyMs?: number | null;
}

// Passage 4 §3.6's mutating footer actions — User rating and Select
// preferred result — both PATCH /api/ai/comparisons/{id}.
export interface ComparisonFeedback {
  comparisonId: string;
  providerSet: string[];
  userChoiceProviderId: string | null;
  userRating: number | null;
}

// Passage 4 §6.2: authentication is required. Shapes mirror the API's
// `TokenResponse` / `UserResponse` (apps/api/app/schemas.py).
export interface AuthUser {
  id: string;
  email: string;
  role: string;
  status: string;
}

export interface AuthTokenResponse {
  accessToken: string;
  tokenType: "bearer";
  expiresIn: number;
  user: AuthUser;
}

// Subset of GET /health the login gate needs.
export interface ApiHealth {
  status: string;
  authConfigured: boolean;
  authRequired: boolean;
}
