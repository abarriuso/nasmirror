//! The last lines a program wrote, where it says how it ended.

use std::collections::VecDeque;

/// Keeps the last `keep` lines pushed. The oldest is dropped without moving
/// the rest, which a copy of a million files does a million times.
pub(super) struct Tail {
    lines: VecDeque<String>,
    keep: usize,
}

impl Tail {
    pub(super) fn new(keep: usize) -> Self {
        Self {
            lines: VecDeque::with_capacity(keep),
            keep,
        }
    }

    pub(super) fn push(&mut self, line: String) {
        if self.lines.len() == self.keep {
            self.lines.pop_front();
        }
        self.lines.push_back(line);
    }

    /// The lines kept, oldest first.
    pub(super) fn into_lines(self) -> Vec<String> {
        self.lines.into()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn kept(keep: usize, pushed: usize) -> Vec<String> {
        let mut tail = Tail::new(keep);
        for n in 0..pushed {
            tail.push(n.to_string());
        }
        tail.into_lines()
    }

    #[test]
    fn keeps_the_last_lines_in_order() {
        assert_eq!(kept(3, 0), Vec::<String>::new());
        assert_eq!(kept(3, 2), ["0", "1"]);
        assert_eq!(kept(3, 3), ["0", "1", "2"]);
        assert_eq!(kept(3, 10), ["7", "8", "9"]);
    }
}
