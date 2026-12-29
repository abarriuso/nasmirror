//! What runs a job: `job` puts the steps in order, and the rest of the
//! modules are one step or one tool each.

pub mod breakdown;
pub mod children;
pub mod console;
pub mod guard;
pub mod netuse;
pub mod restic;
pub mod robocopy;
pub mod types;
pub mod wol;

mod checks;
mod copy;
mod job;
mod lock;
mod paths;
mod restic_job;
mod tail;
mod text;

pub use checks::{
    deletion_guard, now_ms, preview_problem, CONFIRM_DELETIONS_FROM_BYTES,
    CONFIRM_DELETIONS_FROM_ITEMS, PREVIEW_MAX_AGE_MS,
};
pub use job::{run_job, wake_host, JobContext};
pub use paths::{local_volume_serial, share_root, validate_paths, PathError};
