//! What the `decode` and `encode` tools do.
use crate::conversation::redaction::ConversationRedactor;
use crate::json_text;
use chrono::{DateTime, SecondsFormat, Utc};
use data_encoding::{BASE64, BASE64_NOPAD, BASE64URL_NOPAD, HEXLOWER, HEXLOWER_PERMISSIVE};
use serde::Deserialize;
use serde_json::{Map, Value, json};

pub const LONGEST_VALUE_CHARACTERS: usize = 10_000;

#[derive(Deserialize)]
pub struct EncodingInput {
    encoding: Encoding,
    value: String,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Encoding {
    Base64,
    Base64url,
    Hex,
    Jwt,
}

pub fn encode(input: EncodingInput, redactor: &mut ConversationRedactor) -> Result<Value, String> {
    let EncodingInput { encoding, value } = input;
    reject_long_value(&value)?;
    let encoded = match encoding {
        Encoding::Base64 => BASE64.encode(value.as_bytes()),
        Encoding::Base64url => BASE64URL_NOPAD.encode(value.as_bytes()),
        Encoding::Hex => HEXLOWER.encode(value.as_bytes()),
        Encoding::Jwt => return Err("A JWT can only be decoded".to_owned()),
    };
    redactor.redact_encoded_text(&value, encoded)
}

pub fn decode(input: EncodingInput, call_failed_at: DateTime<Utc>) -> Result<Value, String> {
    let EncodingInput { encoding, value } = input;
    reject_long_value(&value)?;
    // Encoded text is often wrapped over several lines.
    let value: String = value.split_whitespace().collect();
    let unpadded = value.trim_end_matches('=').as_bytes();
    let (decoded, encoding_name) = match encoding {
        Encoding::Base64 => (BASE64_NOPAD.decode(unpadded), "base64"),
        Encoding::Base64url => (BASE64URL_NOPAD.decode(unpadded), "base64url"),
        Encoding::Hex => (HEXLOWER_PERMISSIVE.decode(value.as_bytes()), "hex"),
        Encoding::Jwt => return decode_jwt(&value, call_failed_at),
    };
    let bytes = decoded.map_err(|error| format!("Not valid {encoding_name}: {error}"))?;
    let text = String::from_utf8(bytes).unwrap_or_else(|error| {
        let hex = HEXLOWER.encode(error.as_bytes());
        format!("Decoded bytes are not valid UTF-8; as hex: {hex}")
    });
    Ok(json!(text))
}

fn reject_long_value(value: &str) -> Result<(), String> {
    if value.chars().count() > LONGEST_VALUE_CHARACTERS {
        return Err(format!(
            "The value is longer than {LONGEST_VALUE_CHARACTERS} characters"
        ));
    }
    Ok(())
}

fn decode_jwt(token: &str, call_failed_at: DateTime<Utc>) -> Result<Value, String> {
    let parts: Vec<_> = token.split('.').collect();
    let [header, payload, _signature] = parts[..] else {
        let count = parts.len();
        return Err(format!(
            "A JWT has 3 dot-separated parts, this value has {count}"
        ));
    };
    let header = decode_jwt_part(header)?;
    let payload = decode_jwt_part(payload)?;
    let claimed_time = |claim: &str| {
        let seconds = payload[claim].as_f64()?;
        DateTime::from_timestamp_millis((seconds * 1000.0) as i64)
    };
    let mut times = Map::new();
    for claim in ["exp", "nbf", "iat"] {
        if let Some(time) = claimed_time(claim) {
            times.insert(claim.to_owned(), json!(format_time(time)));
        }
    }
    let mut decoded = json!({
        "header": header,
        "payload": payload,
        "times": times,
        "signatureVerified": false,
        "callFailedAt": format_time(call_failed_at),
    });
    if let Some(expires_at) = claimed_time("exp") {
        decoded["expiredWhenCallFailed"] = json!(expires_at <= call_failed_at);
    }
    if let Some(valid_from) = claimed_time("nbf") {
        decoded["notYetValidWhenCallFailed"] = json!(valid_from > call_failed_at);
    }
    Ok(decoded)
}

fn decode_jwt_part(part: &str) -> Result<Value, String> {
    let describe_error = |error: String| format!("Not a valid JWT: {error}");
    let unpadded = part.trim_end_matches('=').as_bytes();
    let json = BASE64URL_NOPAD
        .decode(unpadded)
        .map_err(|error| describe_error(error.to_string()))?;
    let json = String::from_utf8(json).map_err(|error| describe_error(error.to_string()))?;
    json_text::parse(&json).map_err(|error| describe_error(error.to_string()))
}

fn format_time(time: DateTime<Utc>) -> String {
    time.to_rfc3339_opts(SecondsFormat::Millis, true)
}

#[cfg(test)]
mod tests {
    use super::*;

    const CALL_FAILED_AT: &str = "2026-10-10T12:00:00.000Z";

    fn decode_value(encoding: &str, value: &str) -> Result<Value, String> {
        let input = json!({ "encoding": encoding, "value": value });
        let input = serde_json::from_value(input).unwrap();
        decode(input, CALL_FAILED_AT.parse().unwrap())
    }

    fn encode_value(encoding: &str, value: &str) -> Result<Value, String> {
        let input = json!({ "encoding": encoding, "value": value });
        let mut redactor = ConversationRedactor::new(None).unwrap();
        encode(serde_json::from_value(input).unwrap(), &mut redactor)
    }

    fn jwt(payload: Value) -> String {
        let encode_part = |part: Value| BASE64URL_NOPAD.encode(part.to_string().as_bytes());
        let header = encode_part(json!({ "alg": "HS256" }));
        format!("{header}.{}.c2lnbmF0dXJl", encode_part(payload))
    }

    #[test]
    fn decodes_what_it_encodes() {
        for (encoding, encoded) in [
            ("base64", "aMOpbGxvIPCfjI0="),
            ("base64url", "aMOpbGxvIPCfjI0"),
            ("hex", "68c3a96c6c6f20f09f8c8d"),
        ] {
            assert_eq!(encode_value(encoding, "héllo 🌍").unwrap(), encoded);
            assert_eq!(decode_value(encoding, encoded).unwrap(), "héllo 🌍");
        }
    }

    #[test]
    fn decodes_wrapped_text_and_bytes_that_arent_text() {
        for (encoding, encoded, expected) in [
            ("base64", "aMOpbGxv\nIPCfjI0=", "héllo 🌍"),
            (
                "hex",
                "FF00",
                "Decoded bytes are not valid UTF-8; as hex: ff00",
            ),
        ] {
            assert_eq!(decode_value(encoding, encoded).unwrap(), expected);
        }
    }

    #[test]
    fn rejects_malformed_values_instead_of_decoding_them_to_wrong_bytes() {
        let too_long = "a".repeat(10_001);
        for (encoding, value, expected) in [
            ("base64", "aGV$bG8=", "Not valid base64: "),
            ("base64url", "aGV+bG8", "Not valid base64url: "),
            ("hex", "abc", "Not valid hex: "),
            (
                "hex",
                &too_long,
                "The value is longer than 10000 characters",
            ),
            (
                "jwt",
                "a.b",
                "A JWT has 3 dot-separated parts, this value has 2",
            ),
            ("jwt", "bm90IGpzb24.e30.sig", "Not a valid JWT: "),
        ] {
            let error = decode_value(encoding, value).unwrap_err();
            assert!(error.starts_with(expected), "{error}");
        }
    }

    #[test]
    fn compares_the_times_of_a_jwt_with_when_the_call_failed() {
        let payload = json!({ "sub": "user-1", "exp": 1791633540, "nbf": 1791633660 });
        assert_eq!(
            decode_value("jwt", &jwt(payload.clone())).unwrap(),
            json!({
                "header": { "alg": "HS256" },
                "payload": payload,
                "times": { "exp": "2026-10-10T11:59:00.000Z", "nbf": "2026-10-10T12:01:00.000Z" },
                "signatureVerified": false,
                "callFailedAt": CALL_FAILED_AT,
                "expiredWhenCallFailed": true,
                "notYetValidWhenCallFailed": true,
            })
        );
        let without_times = decode_value("jwt", &jwt(json!({}))).unwrap();
        assert_eq!(without_times["times"], json!({}));
        assert_eq!(without_times.get("expiredWhenCallFailed"), None);
    }
}
