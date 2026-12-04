pub const BAR_COUNT: usize = 16;

/// Computes 16 smoothed voice-activity bar heights in `0.0..=1.0` from 16 kHz mono PCM chunks.
pub struct BarMeter {
    bars: [f32; BAR_COUNT],
}

impl Default for BarMeter {
    fn default() -> Self {
        Self::new()
    }
}

impl BarMeter {
    pub fn new() -> Self {
        Self {
            bars: [0.0; BAR_COUNT],
        }
    }

    pub fn push(&mut self, samples: &[f32]) -> Vec<f32> {
        if samples.is_empty() {
            for bar in &mut self.bars {
                *bar *= 0.65;
            }
            return self.bars.to_vec();
        }

        let chunk_rms = rms(samples);
        let window_size = samples.len() / BAR_COUNT;

        for (i, bar) in self.bars.iter_mut().enumerate() {
            let slice_rms = if window_size > 0 {
                let start = i * window_size;
                let end = if i + 1 == BAR_COUNT {
                    samples.len()
                } else {
                    start + window_size
                };
                rms(&samples[start..end])
            } else {
                chunk_rms
            };

            // Gentle center-weighted arch so the pill visualizer feels organic while staying responsive.
            let norm_pos = (i as f32 / (BAR_COUNT - 1) as f32) * 2.0 - 1.0; // -1.0..=1.0
            let weight = 1.05 - 0.30 * norm_pos * norm_pos;

            let scaled = if slice_rms <= 0.002 {
                0.0
            } else {
                ((slice_rms - 0.002) * 2.2 * weight)
                    .powf(0.75)
                    .clamp(0.0, 1.0)
            };

            let alpha = if scaled >= *bar { 0.65 } else { 0.35 };
            *bar = (*bar + alpha * (scaled - *bar)).clamp(0.0, 1.0);
        }

        self.bars.to_vec()
    }
}

fn rms(samples: &[f32]) -> f32 {
    if samples.is_empty() {
        return 0.0;
    }
    let sum_sq: f32 = samples.iter().map(|&s| s * s).sum();
    (sum_sq / samples.len() as f32).sqrt()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::f32::consts::PI;

    #[test]
    fn silence_yields_zero_bars_and_signal_yields_clamped_bars() {
        let mut meter = BarMeter::new();

        let silence = vec![0.0_f32; 512];
        let silent_bars = meter.push(&silence);
        assert_eq!(silent_bars.len(), 16);
        for (i, &bar) in silent_bars.iter().enumerate() {
            assert!(bar < 0.01, "expected silent bar[{i}] < 0.01, got {bar}");
        }

        let sine: Vec<f32> = (0..512)
            .map(|i| 0.5 * (2.0 * PI * 440.0 * (i as f32) / 16000.0).sin())
            .collect();
        let signal_bars = meter.push(&sine);
        assert_eq!(signal_bars.len(), 16);
        for (i, &bar) in signal_bars.iter().enumerate() {
            assert!(
                (0.1..=1.0).contains(&bar),
                "expected signal bar[{i}] in 0.1..=1.0, got {bar}"
            );
        }
    }
}
