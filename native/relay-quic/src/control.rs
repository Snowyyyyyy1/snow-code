//! Lines a parent writes to stdin after the configuration line, one command per line.

/// The host's network changed or the machine woke from sleep.
pub const NETWORK_CHANGED: &str = "network-changed";

#[derive(Debug, PartialEq, Eq)]
pub enum Command {
    /// Move to a fresh UDP socket, end any wait between dials, and forget past dial failures.
    NetworkChanged,
}

/// `None` for a line this build does not know; the caller ignores it, so a newer parent can send
/// commands an older sidecar skips.
pub fn parse(line: &str) -> Option<Command> {
    match line.trim() {
        NETWORK_CHANGED => Some(Command::NetworkChanged),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_network_changed_with_or_without_the_newline() {
        assert_eq!(parse("network-changed"), Some(Command::NetworkChanged));
        assert_eq!(parse("network-changed\n"), Some(Command::NetworkChanged));
        assert_eq!(parse("network-changed\r\n"), Some(Command::NetworkChanged));
    }

    #[test]
    fn ignores_unknown_and_empty_lines() {
        assert_eq!(parse(""), None);
        assert_eq!(parse("network-changed now"), None);
        assert_eq!(parse("{\"role\":\"host\"}"), None);
    }
}
