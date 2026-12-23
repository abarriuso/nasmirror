//! Numbers and sentences written as the window writes them, for the
//! reasons and notices a job gives.

/// `bytes` as the window writes them (`formatBytes`): "9.16 MB", "20.0 GB".
pub(super) fn human_bytes(bytes: u64) -> String {
    const UNITS: [&str; 5] = ["B", "KB", "MB", "GB", "TB"];
    let mut value = bytes as f64;
    let mut unit = 0;
    while value >= 1024.0 && unit < UNITS.len() - 1 {
        value /= 1024.0;
        unit += 1;
    }
    match unit {
        0 => format!("{bytes} B"),
        _ if value < 10.0 => format!("{value:.2} {}", UNITS[unit]),
        _ => format!("{value:.1} {}", UNITS[unit]),
    }
}

/// A count as the window writes it (`formatCount`): "12,345".
pub(super) fn human_count(n: u64) -> String {
    let digits = n.to_string();
    let mut out = String::new();
    for (i, c) in digits.chars().enumerate() {
        if i > 0 && (digits.len() - i) % 3 == 0 {
            out.push(',');
        }
        out.push(c);
    }
    out
}

/// "1 file", "12,345 files", as the window's `plural` writes them.
pub(super) fn plural(n: u64, one: &str, many: &str) -> String {
    format!("{} {}", human_count(n), if n == 1 { one } else { many })
}

pub(super) fn capitalize(s: &str) -> String {
    let mut chars = s.chars();
    match chars.next() {
        Some(first) => first.to_uppercase().chain(chars).collect(),
        None => String::new(),
    }
}

pub(super) fn join_notices(a: Option<String>, b: Option<String>) -> Option<String> {
    match (a, b) {
        (Some(a), Some(b)) => Some(format!("{a} {b}")),
        (a, b) => a.or(b),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn numbers_read_as_in_the_window() {
        assert_eq!(human_count(0), "0");
        assert_eq!(human_count(4_813), "4,813");
        assert_eq!(human_count(1_234_567), "1,234,567");
        assert_eq!(plural(1, "file", "files"), "1 file");
        assert_eq!(plural(4_813, "file", "files"), "4,813 files");
        assert_eq!(human_bytes(512), "512 B");
        assert_eq!(human_bytes(9_605_000), "9.16 MB");
        assert_eq!(human_bytes(20 << 30), "20.0 GB");
    }

    #[test]
    fn sizes_change_unit_at_1024() {
        assert_eq!(human_bytes(0), "0 B");
        assert_eq!(human_bytes(1023), "1023 B");
        assert_eq!(human_bytes(1024), "1.00 KB");
        assert_eq!(human_bytes(10 * 1024), "10.0 KB");
        // Past the last unit it stays there.
        assert_eq!(human_bytes(5000 << 40), "5000.0 TB");
        assert_eq!(human_count(999), "999");
        assert_eq!(human_count(1_000), "1,000");
        assert_eq!(plural(0, "file", "files"), "0 files");
    }

    #[test]
    fn sentences_are_capitalized_and_joined() {
        assert_eq!(capitalize("no access"), "No access");
        assert_eq!(capitalize("única"), "Única");
        assert_eq!(capitalize(""), "");
        let s = |t: &str| Some(t.to_string());
        assert_eq!(join_notices(s("A."), s("B.")), s("A. B."));
        assert_eq!(join_notices(s("A."), None), s("A."));
        assert_eq!(join_notices(None, s("B.")), s("B."));
        assert_eq!(join_notices(None, None), None);
    }
}
