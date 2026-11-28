/**
 * Shared thresholds for extremely large levels.
 *
 * 这些数值只决定"走哪条内存/耗时更优的实现"，不改变普通谱面的行为。
 */
export const HUGE_TILE_THRESHOLD = 8_000_000;
export const SPATIAL_INDEX_TILE_LIMIT = 2_000_000;
/** 超过该砖数时跳过逐砖打拍音预合成（67M 砖逐个合成既慢又无实际听感意义）。 */
export const HITSOUND_SYNTH_TILE_LIMIT = 20_000_000;
