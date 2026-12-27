use std::fmt::Write;
use std::sync::Mutex;
use std::time::{Duration, Instant};

const VALID_FOR: Duration = Duration::from_secs(300);

struct Request {
    id: String,
    expires_at: Instant,
}

impl Request {
    fn authorizes(&self, id: &str) -> bool {
        self.id == id && Instant::now() < self.expires_at
    }
}

#[derive(Default)]
pub struct QuitAuthorization(Mutex<Option<Request>>);

impl QuitAuthorization {
    pub fn issue(&self) -> Result<String, &'static str> {
        let mut bytes = [0; 16];
        getrandom::fill(&mut bytes).map_err(|_| "无法生成安全退出确认")?;
        let mut id = String::with_capacity(32);
        for byte in bytes {
            write!(&mut id, "{byte:02x}").map_err(|_| "无法生成安全退出确认")?;
        }
        *self.0.lock().map_err(|_| "暂时无法发起退出确认")? = Some(Request {
            id: id.clone(),
            expires_at: Instant::now() + VALID_FOR,
        });
        Ok(id)
    }

    pub fn is_pending(&self, id: &str) -> bool {
        self.0.lock().is_ok_and(|slot| slot.as_ref().is_some_and(|request| request.authorizes(id)))
    }

    pub fn consume(&self, id: &str) -> Result<(), &'static str> {
        let mut slot = self.0.lock().map_err(|_| "暂时无法确认退出")?;
        let authorized = slot.as_ref().is_some_and(|request| request.authorizes(id));
        if !authorized {
            return Err("退出请求已失效，请重新发起");
        }
        slot.take();
        Ok(())
    }

    pub fn cancel(&self, id: &str) {
        if let Ok(mut slot) = self.0.lock() {
            if slot.as_ref().is_some_and(|request| request.id == id) {
                slot.take();
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_current_unexpired_request_works_once() {
        let auth = QuitAuthorization::default();
        assert!(auth.consume("no-request").is_err());
        let old = auth.issue().unwrap();
        let new = auth.issue().unwrap();
        assert_ne!(old, new);
        assert!(!auth.is_pending(&old));
        assert!(auth.is_pending(&new));
        assert!(auth.consume(&old).is_err());
        auth.cancel(&old);
        auth.consume(&new).unwrap();
        assert!(auth.consume(&new).is_err());
        let cancelled = auth.issue().unwrap();
        auth.cancel(&cancelled);
        assert!(!auth.is_pending(&cancelled));
        assert!(auth.consume(&cancelled).is_err());
        let expired = auth.issue().unwrap();
        auth.0.lock().unwrap().as_mut().unwrap().expires_at = Instant::now();
        assert!(!auth.is_pending(&expired));
        assert!(auth.consume(&expired).is_err());
    }
}
