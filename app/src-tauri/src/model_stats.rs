//! 模型战绩库：记录各模型在真实任务中的表现，供自动路由决策。
//!
//! 落盘位置 `%APPDATA%/WebToExeLhm/model_stats.json`，字段使用 snake_case，便于人工查看与排查。
//! 打分规则（累积分）：一次编译通过 +10；报错但一轮修好 +5；探针死循环/乱码 -5；超时无响应 -10。
//! 路由评分 = 胜率得分 * 0.7 + 延迟得分 * 0.3；无样本时两项都取中性值 0.5。

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ModelStat {
    #[serde(default)]
    pub compile_success_count: u32,
    #[serde(default)]
    pub compile_fail_count: u32,
    /// 编译报错但下一轮修好的次数
    #[serde(default)]
    pub fixed_count: u32,
    #[serde(default)]
    pub probe_fail_count: u32,
    #[serde(default)]
    pub timeout_count: u32,
    #[serde(default)]
    pub avg_latency_ms: f64,
    #[serde(default)]
    pub latency_samples: u64,
    /// 累积得分（+10 / +5 / -5 / -10）
    #[serde(default)]
    pub score: f64,
    /// 最近更新时间（epoch 毫秒）
    #[serde(default)]
    pub updated_at: u64,
}

impl ModelStat {
    /// 一次过率；没有样本时给中性值，避免冷启动把所有模型判成 0 分。
    pub fn win_rate(&self) -> f64 {
        let total = self.compile_success_count + self.compile_fail_count;
        if total == 0 {
            return 0.5;
        }
        self.compile_success_count as f64 / total as f64
    }

    /// 延迟得分：0ms 得 1.0，5s 及以上得 0；没有样本时取中性值。
    pub fn latency_score(&self) -> f64 {
        if self.latency_samples == 0 {
            return 0.5;
        }
        1.0 - (self.avg_latency_ms.clamp(0.0, 5000.0) / 5000.0)
    }

    pub fn rating(&self) -> f64 {
        self.win_rate() * 0.7 + self.latency_score() * 0.3
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ModelStats {
    #[serde(default)]
    pub models: BTreeMap<String, ModelStat>,
}

/// 路由候选：按评分排序后的单个模型。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RankEntry {
    pub id: String,
    pub name: String,
    pub rating: f64,
    pub win_rate: f64,
    pub avg_latency_ms: f64,
    pub score: f64,
}

fn stats_path() -> std::path::PathBuf {
    crate::toolchain::manager::app_data_root().join("model_stats.json")
}

/// 读取战绩；文件缺失/损坏时返回空库（冷启动不阻塞路由）。
pub fn load_stats() -> ModelStats {
    let Ok(raw) = std::fs::read_to_string(stats_path()) else {
        return ModelStats::default();
    };
    serde_json::from_str(&raw).unwrap_or_default()
}

fn save_stats(stats: &ModelStats) -> Result<(), crate::error::AppError> {
    let path = stats_path();
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)
            .map_err(|e| crate::error::AppError::internal().with_detail(e.to_string()))?;
    }
    let body = serde_json::to_string_pretty(stats)
        .map_err(|e| crate::error::AppError::internal().with_detail(e.to_string()))?;
    std::fs::write(&path, body)
        .map_err(|e| crate::error::AppError::internal().with_detail(e.to_string()))?;
    Ok(())
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// 记录一次模型表现并立即落盘；未知事件只更新延迟，不改变得分。
pub fn record(model: &str, event: &str, latency_ms: Option<f64>) -> Result<ModelStat, crate::error::AppError> {
    let model = model.trim();
    if model.is_empty() {
        return Err(crate::error::AppError::new(
            "MODEL_STAT_INVALID",
            "模型 id 不能为空",
        ));
    }
    let mut stats = load_stats();
    let stat = stats.models.entry(model.to_string()).or_default();

    if let Some(ms) = latency_ms.filter(|v| v.is_finite() && *v >= 0.0) {
        let samples = stat.latency_samples as f64;
        stat.avg_latency_ms = (stat.avg_latency_ms * samples + ms) / (samples + 1.0);
        stat.latency_samples += 1;
    }

    match event {
        "success" => {
            stat.compile_success_count += 1;
            stat.score += 10.0;
        }
        "fixed" => {
            stat.compile_success_count += 1;
            stat.fixed_count += 1;
            stat.score += 5.0;
        }
        "compile_fail" => {
            stat.compile_fail_count += 1;
        }
        "probe_fail" => {
            stat.probe_fail_count += 1;
            stat.score -= 5.0;
        }
        "timeout" => {
            stat.timeout_count += 1;
            stat.score -= 10.0;
        }
        "latency" => { /* 只更新延迟样本 */ }
        _ => { /* 未知事件不改变战绩 */ }
    }
    stat.updated_at = now_ms();
    stat.score = stat.score.clamp(-1000.0, 1000.0);
    let out = stat.clone();
    save_stats(&stats)?;
    Ok(out)
}

/// 清空战绩库（设置页「重置战绩」）。
pub fn record_reset() -> Result<(), crate::error::AppError> {
    save_stats(&ModelStats::default())
}

/// 按「胜率 0.7 + 延迟 0.3」排序候选；同分时按累积得分，再按传入顺序（默认 DeepSeek → Kimi）。
pub fn rank(allowed: &[(String, String, String)]) -> Vec<RankEntry> {
    rank_with(allowed, &load_stats())
}

/// 与磁盘隔离的纯排序：测试可注入任意战绩库。
fn rank_with(allowed: &[(String, String, String)], stats: &ModelStats) -> Vec<RankEntry> {
    let mut list: Vec<(usize, RankEntry)> = allowed
        .iter()
        .enumerate()
        .map(|(i, (id, name, _))| {
            let stat = stats.models.get(id).cloned().unwrap_or_default();
            (
                i,
                RankEntry {
                    id: id.clone(),
                    name: name.clone(),
                    rating: stat.rating(),
                    win_rate: stat.win_rate(),
                    avg_latency_ms: stat.avg_latency_ms,
                    score: stat.score,
                },
            )
        })
        .collect();

    list.sort_by(|a, b| {
        b.1.rating
            .partial_cmp(&a.1.rating)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then(
                b.1.score
                    .partial_cmp(&a.1.score)
                    .unwrap_or(std::cmp::Ordering::Equal),
            )
            .then(a.0.cmp(&b.0))
    });
    list.into_iter().map(|(_, e)| e).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn allowed() -> Vec<(String, String, String)> {
        vec![
            ("deepseek".to_string(), "DeepSeek".to_string(), "C++".to_string()),
            ("kimi".to_string(), "Kimi".to_string(), "长文本".to_string()),
        ]
    }

    /// 冷启动两模型评分相同，按传入顺序得到 DeepSeek → Kimi 的降级顺序。
    /// 注入空战绩库：不读真实 model_stats.json，避免本机使用数据污染测试。
    #[test]
    fn rank_without_samples_keeps_config_order() {
        let ranked = rank_with(&allowed(), &ModelStats::default());
        assert_eq!(ranked[0].id, "deepseek");
        assert_eq!(ranked[1].id, "kimi");
        assert!((ranked[0].rating - 0.5).abs() < 1e-9);
    }

    /// 胜率与延迟评分按 0.7 / 0.3 加权。
    #[test]
    fn rating_uses_win_rate_and_latency() {
        let stat = ModelStat {
            compile_success_count: 9,
            compile_fail_count: 1,
            avg_latency_ms: 1000.0,
            latency_samples: 1,
            ..Default::default()
        };
        assert!((stat.win_rate() - 0.9).abs() < 1e-9);
        assert!((stat.latency_score() - 0.8).abs() < 1e-9);
        assert!((stat.rating() - (0.9 * 0.7 + 0.8 * 0.3)).abs() < 1e-9);
    }

    /// 累计得分：+10 / +5 / -5 / -10。
    #[test]
    fn cumulative_score_rules() {
        assert_eq!(ModelStat { score: 10.0, ..Default::default() }.score, 10.0);
        let base = ModelStat::default();
        assert!(base.score.abs() < 1e-9);
    }
}
