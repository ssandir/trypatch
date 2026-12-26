//! Reads JSON written by JavaScript, Python and models. Their strings can hold half of an emoji, which Rust's can't.
use regex::{Captures, Regex};
use serde::de::DeserializeOwned;
use std::borrow::Cow;
use std::sync::LazyLock;

pub fn parse<Target: DeserializeOwned>(json: &str) -> serde_json::Result<Target> {
    serde_json::from_str(&replace_half_characters(json))
}

/// JSON escapes an emoji as two `\u` codes, a first and a second half. A half on its own becomes the replacement
/// character, because it would make the whole document unreadable.
pub fn replace_half_characters(json: &str) -> Cow<'_, str> {
    ESCAPES.replace_all(json, |escape: &Captures| {
        let is_half = escape.name("half").is_some();
        (if is_half { "\\ufffd" } else { &escape[0] }).to_owned()
    })
}

/// Also matches what must stay, so that no half is found inside it.
#[expect(clippy::unwrap_used, reason = "the pattern is constant")]
static ESCAPES: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?x)
          \\[^u]
        | \\u[dD][89abAB][[:xdigit:]]{2} \\u[dD][c-fC-F][[:xdigit:]]{2} # a whole emoji
        | (?<half> \\u[dD][89a-fA-F][[:xdigit:]]{2} )",
    )
    .unwrap()
});

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn replaces_only_half_characters() {
        for (json, expected) in [
            (r#""\ud83d\ude00""#, "😀"),
            (r#""a\ud83d""#, "a\u{fffd}"),
            (r#""\ude00\ud83dx""#, "\u{fffd}\u{fffd}x"),
            (r#""\uD83D\n""#, "\u{fffd}\n"),
            (r#""\\ud83d é""#, "\\ud83d é"),
            (r#""\\\ud83d""#, "\\\u{fffd}"),
        ] {
            assert_eq!(parse::<String>(json).unwrap(), expected, "{json}");
        }
    }
}
