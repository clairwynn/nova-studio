//! The WebView environment can take longer to create than the app takes to paint.
//! Count rendering from the first loaded application document and the return
//! of the native builder, whichever comes last. Reloading cannot refresh the budget.
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

const OPEN_LIMIT: Duration = Duration::from_secs(120);
const PAINT_LIMIT: Duration = Duration::from_secs(30);
const WAITING: u8 = 0;
const REVEALING: u8 = 1;
const VISIBLE: u8 = 2;
const FAILED: u8 = 3;
const REPORTED: u8 = 4;

#[derive(Default)]
pub struct FirstPaint {
    created: OnceLock<Instant>,
    document: OnceLock<Instant>,
    state: AtomicU8,
}

impl FirstPaint {
    pub fn created(&self) {
        let _ = self.created.set(Instant::now());
    }

    pub fn document_loaded(&self) {
        let _ = self.document.set(Instant::now());
    }

    pub fn visible(&self) -> bool {
        self.state.load(Ordering::Acquire) == VISIBLE
    }

    fn transition(&self, from: u8, to: u8) -> bool {
        self.state.compare_exchange(from, to, Ordering::AcqRel, Ordering::Acquire).is_ok()
    }

    // Every fatal path, including kernel exit after a successful paint, shares this claim.
    pub fn claim_report(&self) -> bool {
        self.state.swap(REPORTED, Ordering::AcqRel) != REPORTED
    }

    pub fn fail_open(&self) -> bool {
        self.transition(WAITING, FAILED)
    }

    pub fn begin_show(&self) -> bool {
        self.transition(WAITING, REVEALING)
    }

    pub fn finish_show(&self, success: bool) -> bool {
        self.transition(REVEALING, if success { VISIBLE } else { FAILED })
    }

    // A racing success and a watchdog failure must never both own the window.
    pub fn timeout(&self, requested: Instant, now: Instant) -> Option<&'static str> {
        let phase = self.state.load(Ordering::Acquire);
        if !matches!(phase, WAITING | REVEALING) {
            return None;
        }
        let reason = match (self.created.get(), self.document.get()) {
            (Some(created), Some(loaded)) => {
                if now.saturating_duration_since(*created.max(loaded)) < PAINT_LIMIT {
                    return None;
                }
                "工作台首屏加载超时。请核对 WebView2 Runtime，再重新打开 Stelaxis。"
            }
            _ if now.saturating_duration_since(requested) < OPEN_LIMIT => return None,
            (None, _) => "工作台窗口创建超时。请核对 WebView2 Runtime，再重新打开 Stelaxis。",
            _ => "工作台页面载入超时。请核对应用文件，再重新打开 Stelaxis。",
        };
        self.transition(phase, FAILED).then_some(reason)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slow_native_creation_does_not_consume_render_time() {
        let start = Instant::now();
        let at = |sec| start + Duration::from_secs(sec);
        let gate = FirstPaint::default();
        assert!(gate.timeout(start, at(31)).is_none());
        gate.created.set(at(64)).unwrap();
        assert!(gate.timeout(start, at(65)).is_none());
        gate.document.set(at(66)).unwrap();
        assert!(gate.timeout(start, at(95)).is_none());
        assert!(gate.begin_show());
        assert!(!gate.begin_show());
        assert!(gate.finish_show(true));
        assert!(gate.visible());
        assert!(gate.timeout(start, at(180)).is_none());
        assert!(!gate.fail_open());
    }

    #[test]
    fn first_load_wins_even_if_the_builder_returns_later() {
        let start = Instant::now();
        let gate = FirstPaint::default();
        gate.document.set(start + Duration::from_secs(3)).unwrap();
        gate.created.set(start + Duration::from_secs(7)).unwrap();
        assert!(gate.document.set(start + Duration::from_secs(36)).is_err());
        assert!(gate.timeout(start, start + Duration::from_secs(36)).is_none());
        assert!(gate.timeout(start, start + Duration::from_secs(37)).unwrap().contains("首屏"));
        assert!(!gate.begin_show());
        assert!(!gate.visible());
        assert!(gate.timeout(start, start + Duration::from_secs(38)).is_none());
    }

    #[test]
    fn absent_window_and_missing_document_have_bounded_distinct_failures() {
        let start = Instant::now();
        let stalled = FirstPaint::default();
        let blank = FirstPaint::default();
        blank.created.set(start + Duration::from_secs(10)).unwrap();
        assert!(stalled.timeout(start, start + OPEN_LIMIT).unwrap().contains("创建"));
        assert!(blank.timeout(start, start + OPEN_LIMIT).unwrap().contains("页面"));
        assert!(!stalled.fail_open());
        assert!(!blank.begin_show());
    }

    #[test]
    fn a_kernel_exit_and_window_failure_cannot_report_twice() {
        for scenario in 0..4 {
            let gate = FirstPaint::default();
            match scenario {
                0 => {}
                1 => assert!(gate.fail_open()),
                2 => assert!(gate.begin_show() && gate.finish_show(false)),
                _ => assert!(gate.begin_show() && gate.finish_show(true)),
            }
            std::thread::scope(|scope| {
                let left = scope.spawn(|| gate.claim_report());
                let right = scope.spawn(|| gate.claim_report());
                assert_ne!(left.join().unwrap(), right.join().unwrap());
            });
            assert!(!gate.visible() && !gate.begin_show() && !gate.fail_open());
            assert!(!gate.claim_report());
        }
    }

    #[test]
    fn native_errors_and_late_callbacks_have_only_one_outcome() {
        let now = Instant::now();
        let failed = FirstPaint::default();
        assert!(failed.fail_open());
        assert!(!failed.begin_show());
        assert!(failed.timeout(now, now + OPEN_LIMIT).is_none());
        let late = FirstPaint::default();
        late.created();
        late.document_loaded();
        assert!(late.begin_show());
        assert!(late.timeout(now, now + OPEN_LIMIT).is_some());
        assert!(!late.finish_show(true));
        assert!(!late.visible());
        let hidden = FirstPaint::default();
        assert!(hidden.begin_show());
        assert!(hidden.finish_show(false));
        assert!(!hidden.finish_show(true));
        assert!(!hidden.visible());
    }
}
