//! flare-redact's bundled detectors, along with the consumer's own patterns.
use crate::options::{RedactOptions, RedactPattern};
use flare_redact::{CORE_PACK_JSON, Detector, Error, Pack, SPEC_REVISION, core_pack, load_pack};
use serde::Deserialize;
use serde_json::json;
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, LazyLock, Mutex, PoisonError};

/// Reports mistakes in `redactConfig` when the function is decorated, instead of at the first failed call. It only reads
/// the names of flare-redact's detectors, because loading their patterns would make every program start 100 ms slower.
pub fn check_redact_options(options: &RedactOptions) -> Result<(), String> {
    let bundled_names = read_bundled_detector_names()?;
    let selected_names = [&options.only, &options.enable, &options.disable];
    for name in selected_names.into_iter().flatten() {
        if !bundled_names.contains(name) {
            return Err(format!(
                "There is no redaction detector or tag named {name}"
            ));
        }
    }
    for RedactPattern { id, .. } in &options.patterns {
        // Turning off the bundled detector would also turn off the pattern.
        if bundled_names.contains(id) {
            return Err(format!(
                "A redaction pattern can't be named {id}, like a bundled detector or tag"
            ));
        }
    }
    compile_patterns(&options.patterns)
        .map(|_| ())
        .map_err(|error| format!("Invalid redaction pattern: {error}"))
}

/// Compiling the bundled detectors takes over 100 ms and many megabytes, so functions with the same patterns share them.
pub fn get_or_compile_detectors(patterns: &[RedactPattern]) -> Result<Arc<Pack>, Error> {
    static DETECTORS_BY_PATTERNS: LazyLock<Mutex<HashMap<Vec<RedactPattern>, Arc<Pack>>>> =
        LazyLock::new(Mutex::default);
    if patterns.is_empty() {
        return core_pack();
    }
    let mut detectors_by_patterns = DETECTORS_BY_PATTERNS
        .lock()
        .unwrap_or_else(PoisonError::into_inner);
    if let Some(pack) = detectors_by_patterns.get(patterns) {
        return Ok(Arc::clone(pack));
    }
    let mut pack = load_pack(CORE_PACK_JSON)?;
    pack.detectors.extend(compile_patterns(patterns)?);
    let pack = Arc::new(pack);
    detectors_by_patterns.insert(patterns.to_vec(), Arc::clone(&pack));
    Ok(pack)
}

fn compile_patterns(patterns: &[RedactPattern]) -> Result<Vec<Detector>, Error> {
    if patterns.is_empty() {
        return Ok(Vec::new());
    }
    let detectors = patterns.iter().map(|RedactPattern { id, pattern }| {
        json!({
            "id": id,
            "label": id,
            "why": "",
            "pattern": pattern,
            "mask": { "type": "fixed" },
            "default": true,
            "confidence": 1,
            // The pattern wins when a bundled detector finds the same text.
            "risk": "critical",
            "priority": 100,
        })
    });
    let pack = json!({ "spec": SPEC_REVISION, "detectors": detectors.collect::<Vec<_>>() });
    Ok(load_pack(&pack.to_string())?.detectors)
}

/// The ids and tags that `only`, `enable` and `disable` can list.
fn read_bundled_detector_names() -> Result<HashSet<String>, String> {
    #[derive(Deserialize)]
    struct BundledDetectors {
        detectors: Vec<BundledDetector>,
    }
    #[derive(Deserialize)]
    struct BundledDetector {
        id: String,
        #[serde(default)]
        tags: Vec<String>,
    }
    let bundled: BundledDetectors =
        serde_json::from_str(CORE_PACK_JSON).map_err(|error| error.to_string())?;
    let names = bundled.detectors.into_iter().flat_map(|detector| {
        let BundledDetector { id, mut tags } = detector;
        tags.push(id);
        tags
    });
    Ok(names.collect())
}
