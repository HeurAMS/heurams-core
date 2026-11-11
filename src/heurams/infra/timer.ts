/**
 * 时间服务
 *
 * 由 Python 版移植 (已舍弃 logger), 保留可覆盖的时间戳 / 日戳以支持可复现操作:
 * 覆盖值取 -1 时表示"不覆盖", 使用系统时间。
 *
 * 与原实现保持一致的两处语义:
 * - 日戳只受 daystamp_override 影响, 不会从 timestamp_override 推导;
 * - 日戳按 (Unix 秒 + timezone_offset) 向下取整到天, 即"本地日"。
 */

/** 时间服务配置 */
export interface TimerConfig {
  /** 日戳覆盖值, -1 表示按当前时间计算 */
  daystamp_override: number;
  /** UNIX 时间戳覆盖值 (秒, 可为小数), -1 表示使用系统时间 */
  timestamp_override: number;
  /** 计算日戳时叠加的时区偏移 (秒), 例如 UTC+8 为 28800 */
  timezone_offset: number;
}

/** 无覆盖的默认配置 */
export const DEFAULT_TIMER_CONFIG: Readonly<TimerConfig> = Object.freeze({
  daystamp_override: -1,
  timestamp_override: -1,
  timezone_offset: 0,
});

const SECONDS_PER_DAY = 24 * 3600;
const MS_PER_DAY = SECONDS_PER_DAY * 1000;

let active_config: TimerConfig = { ...DEFAULT_TIMER_CONFIG };

/** 读取当前生效的时间服务配置 */
export function get_timer_config(): Readonly<TimerConfig> {
  return active_config;
}

/**
 * 局部更新当前配置, 未给出的字段保持不变
 * 供启动流程 / 测试注入覆盖值使用; 传入 -1 可撤销某个覆盖
 */
export function set_timer_config(
  patch: Partial<TimerConfig>,
): Readonly<TimerConfig> {
  active_config = { ...active_config, ...patch };
  return active_config;
}

/** 恢复默认配置 (全部覆盖关闭, 时区偏移归零) */
export function reset_timer_config(): Readonly<TimerConfig> {
  active_config = { ...DEFAULT_TIMER_CONFIG };
  return active_config;
}

/**
 * 获取当前日戳 (以天为单位的整数时间戳, 按 timezone_offset 切日)
 * 日戳覆盖优先, 与原实现一样不受 timestamp_override 影响
 */
export function get_daystamp(
  config: Readonly<TimerConfig> = active_config,
): number {
  const override = config.daystamp_override;
  if (override !== -1) return Math.trunc(override);

  const local_seconds = Date.now() / 1000 + config.timezone_offset;
  return Math.floor(local_seconds / SECONDS_PER_DAY);
}

/** 获取 UNIX 时间戳 (秒, 浮点), 覆盖值优先 */
export function get_timestamp(
  config: Readonly<TimerConfig> = active_config,
): number {
  const override = config.timestamp_override;
  if (override !== -1) return override;

  return Date.now() / 1000;
}

/** 获取当前毫秒级 UNIX 时间戳 */
export function get_timestamp_ms(
  config: Readonly<TimerConfig> = active_config,
): number {
  return Math.trunc(get_timestamp(config) * 1000);
}

/** 将日戳转换为 UTC 当日午夜的 Date */
export function daystamp_to_datetime(daystamp: number): Date {
  return new Date(daystamp * MS_PER_DAY);
}

/**
 * 将 Date 转换为日戳 (自 1970-01-01Z 起的整天数)
 * Date 本身是绝对时刻, 无需处理"无时区"情形; 不足一天按向下取整
 */
export function datetime_to_daystamp(dt: Date): number {
  return Math.floor(dt.getTime() / MS_PER_DAY);
}

/** 获取当前时间的 UTC Date (遵守时间戳覆盖) */
export function get_now_datetime(
  config: Readonly<TimerConfig> = active_config,
): Date {
  return new Date(get_timestamp(config) * 1000);
}
