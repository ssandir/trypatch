//! Whether a failed request is worth sending again, and when.
use crate::steps::HttpReply;
use http::{HeaderMap, StatusCode};
use rig_core::ProviderResponseError;
use rig_core::error::ProviderError;
use std::time::{Duration, SystemTime};

const DEFAULT_DELAY_BEFORE_EACH_RETRY: [Duration; 2] =
    [Duration::from_secs(2), Duration::from_secs(4)];
const LONGEST_ACCEPTED_DELAY: Duration = Duration::from_secs(60);

/// `None` when sending the same request again wouldn't help, or it was sent often enough.
pub fn delay_before_retry(failed_reply: &HttpReply, retries_made: usize) -> Option<Duration> {
    let default_delay = *DEFAULT_DELAY_BEFORE_EACH_RETRY.get(retries_made)?;
    let HttpReply::Response {
        status,
        headers,
        body,
    } = failed_reply
    else {
        return Some(default_delay);
    };
    let response = ProviderResponseError::new(StatusCode::from_u16(*status).ok()?, body)
        .with_headers(Some(to_header_map(headers)));
    if !response.is_retryable() {
        return None;
    }
    // The core can't read the clock. Counted from 1970, a delay given as a date is too long, so the default applies.
    let requested_delay = ProviderError::ProviderResponse(response)
        .report()
        .retry_after(SystemTime::UNIX_EPOCH)
        .filter(|delay| *delay <= LONGEST_ACCEPTED_DELAY);
    Some(requested_delay.unwrap_or(default_delay))
}

fn to_header_map(headers: &[(String, String)]) -> HeaderMap {
    let valid_headers = headers
        .iter()
        .filter_map(|(name, value)| Some((name.parse().ok()?, value.parse().ok()?)));
    valid_headers.collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn overloaded(header: Option<(&str, &str)>) -> HttpReply {
        let headers = header.map(|(name, value)| (name.to_owned(), value.to_owned()));
        HttpReply::Response {
            status: 529,
            headers: headers.into_iter().collect(),
            body: "overloaded".to_owned(),
        }
    }

    #[test]
    fn uses_the_delay_the_provider_asks_for_unless_it_is_too_long_or_a_date() {
        for (header, expected_seconds) in [
            (None, 2.0),
            (Some(("Retry-After", "0")), 0.0),
            (Some(("retry-after", "60")), 60.0),
            (Some(("retry-after", "61")), 2.0),
            (Some(("retry-after", "Sat, 26 Dec 2026 10:00:00 GMT")), 2.0),
            (Some(("retry-after-ms", "500")), 0.5),
        ] {
            let delay = delay_before_retry(&overloaded(header), 0);
            assert_eq!(
                delay,
                Some(Duration::from_secs_f64(expected_seconds)),
                "{header:?}"
            );
        }
    }
}
