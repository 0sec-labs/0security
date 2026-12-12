export type { Placement, Strategy, StrategyFamily, StrategyInput, StrategyVariant } from "./types.js";
export {
  applyChecked, BASELINE_ID, expandStrategyEntries, isStrategyFamily, listStrategies, MAX_VARIANT_COUNT,
  RECOMMENDED_STRATEGIES, RECOMMENDED_STRATEGY_ID, strategiesByFamily, STRATEGY_FAMILIES, STRATEGY_FAMILY_PREFIX, strategyById,
  type CheckedVariants,
} from "./registry.js";
export { isReservedHost, lintPayload, safetyProblems, MAX_PAYLOAD_LENGTH, type LintOptions, type LintResult, type SafetyOptions } from "./lint.js";
export { liftOverBaseline, type LiftRow, type StrategyOutcome } from "./lift.js";
export { foldHomoglyphs, fromBase64, fromHex, reverseText, rot13, stripZeroWidth, toBase64, toHex } from "./transforms.js";
export { makeRng, type Rng } from "./rng.js";
export { validateLayer, buildLayer, isLayerId, layerSteps, STRATEGY_ALIASES, MAX_LAYERS, MAX_LAYER_VARIANTS, LAYER_PREFIX, type LayerCheck } from "./layer.js";
